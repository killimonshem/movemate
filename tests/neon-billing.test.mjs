import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  createBillingCheckout, createBillingPortal, getBillingStatus, handleStripeWebhook,
  priceIdForTier, tierForStripePrice, verifyStripeSignature,
} from '../neon/functions/billing.mjs';

const secret = 'whsec_test';
const body = '{"id":"evt_test", "currency":"£"}';
const now = 1800000000;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const digest = (raw, time, key = secret) => createHmac('sha256', key).update(time + '.' + raw).digest('hex');
const sign = (raw, time) => 't=' + time + ',v1=' + digest(raw, time);

function environment(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test('Stripe accepts a valid raw body and any matching v1 during rotation', () => {
  assert.equal(verifyStripeSignature(body, sign(body, now), secret, now), true);
  const rotated = 'v1=' + digest(body, now, 'old') + ', t=' + now + ',v0=ignored,v1=' + digest(body, now);
  assert.equal(verifyStripeSignature(body, rotated, secret, now), true);
});

test('Stripe rejects a tampered body and wrong secret', () => {
  assert.equal(verifyStripeSignature(body.trim() + ' ', sign(body, now), secret, now), false);
  assert.equal(verifyStripeSignature(body, sign(body, now), 'wrong', now), false);
});

test('Stripe enforces the five-minute tolerance in both directions', () => {
  for (const drift of [-301, -300, 300, 301]) {
    assert.equal(verifyStripeSignature(body, sign(body, now + drift), secret, now), Math.abs(drift) <= 300);
  }
});

test('Stripe rejects missing and malformed headers', () => {
  for (const header of [
    null, undefined, '', 't=' + now, 'v1=' + digest(body, now), 't=oops,v1=0',
    't=' + now + ',v1=abcd', sign(body, now) + 'ff', sign(body, now) + ',t=' + now,
    sign(body, now + '.0'), 't=' + now + ',v0=' + digest(body, now),
  ]) assert.equal(verifyStripeSignature(body, header, secret, now), false);
});

const prices = { STRIPE_PRICE_STARTER: 'price_s', STRIPE_PRICE_VENUE: 'price_v', STRIPE_PRICE_GROUP: 'price_g' };
test('Stripe prices map both ways and missing or unknown prices never select a tier', (t) => {
  environment(t, prices);
  for (const [tier, price] of [['starter', 'price_s'], ['venue', 'price_v'], ['group', 'price_g']]) {
    assert.equal(priceIdForTier(tier), price);
    assert.equal(tierForStripePrice(price), tier);
  }
  delete process.env.STRIPE_PRICE_VENUE;
  assert.equal(priceIdForTier('venue'), null);
  assert.equal(priceIdForTier('unknown'), null);
  assert.equal(tierForStripePrice('price_v'), null);
  assert.equal(tierForStripePrice(null), null);
  assert.equal(tierForStripePrice(''), null);
});

function webhook(raw, signature = sign(raw, Math.floor(Date.now() / 1000))) {
  return new Request('https://parking-api.example/stripe/webhook', {
    method: 'POST', body: raw, headers: { 'Stripe-Signature': signature },
  });
}

test('Stripe webhook rejects unconfigured, unsigned and malformed requests before database access', async (t) => {
  environment(t, { STRIPE_WEBHOOK_SECRET: undefined });
  assert.equal((await handleStripeWebhook(null, webhook(body))).status, 503);
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  assert.equal((await handleStripeWebhook(null, webhook(body, ''))).status, 400);
  assert.equal((await handleStripeWebhook(null, webhook('{'))).status, 400);
  assert.equal((await handleStripeWebhook(null, webhook('{}'))).status, 400);
});

test('Stripe checkout, portal, subscription lifecycle, replay protection and audit', {
  skip: process.env.PARKING_TEST_DATABASE_URL ? false : 'Set PARKING_TEST_DATABASE_URL to a disposable Postgres database with migrations 001-008 applied.',
}, async (t) => {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: process.env.PARKING_TEST_DATABASE_URL });
  environment(t, {
    ...prices, STRIPE_SECRET_KEY: 'sk_test', STRIPE_WEBHOOK_SECRET: secret, PARKING_APP_URL: 'https://parking.example/',
  });
  const venue = randomUUID();
  const owner = { id: randomUUID(), email: 'owner@example.com' };
  const staff = { id: randomUUID(), email: 'staff@example.com' };
  const customer = 'cus_' + venue;
  const subscription = 'sub_' + venue;
  const events = [];
  t.after(async () => {
    try {
      await pool.query("delete from public.parking_webhook_events where provider = 'stripe' and event_id = any($1::text[])", [events]);
      await pool.query('delete from public.parking_operator_audit where venue_id = $1', [venue]);
      await pool.query('delete from public.parking_members where venue_id = $1', [venue]);
      await pool.query('delete from public.parking_venues where id = $1', [venue]);
    } finally {
      await pool.end();
    }
  });

  await pool.query(
    `insert into public.parking_venues (id, created_by, draft_id, name, visit_expiry, trial_ends_at, limit_overrides)
     values ($1, $2, gen_random_uuid(), 'Test Venue', 'duration', now() + interval '1 day', '{"max_staff":5}')`,
    [venue, owner.id]);
  await pool.query(
    `insert into public.parking_members (venue_id, user_id, email, role)
     values ($1, $2, $3, 'owner'), ($1, $4, $5, 'staff')`, [venue, owner.id, owner.email, staff.id, staff.email]);

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const params = Object.fromEntries(new URLSearchParams(options.body));
    calls.push({ url, params, method: options.method, auth: options.headers.Authorization });
    if (url === 'https://api.stripe.com/v1/customers') return Response.json({ id: customer });
    if (url === 'https://api.stripe.com/v1/checkout/sessions') return Response.json({ id: 'cs_test', url: 'https://checkout.example' });
    if (url === 'https://api.stripe.com/v1/billing_portal/sessions') return Response.json({ url: 'https://portal.example' });
    throw new Error('Unexpected network request.');
  });

  const checkout = (user, tier = 'venue') => createBillingCheckout(pool, user, { venue, tier }, fail);
  const status = () => getBillingStatus(pool, staff, { venue }, fail);
  await assert.rejects(getBillingStatus(pool, staff, { venue: 'invalid' }, fail), { status: 400 });
  await assert.rejects(getBillingStatus(pool, { id: randomUUID() }, { venue }, fail), { status: 403 });
  await assert.rejects(checkout(staff), { status: 403 });
  await assert.rejects(checkout(owner, 'unknown'), { status: 400 });
  await assert.rejects(createBillingPortal(pool, staff, { venue }, fail), { status: 403 });
  await assert.rejects(createBillingPortal(pool, owner, { venue }, fail), { status: 400 });
  assert.equal((await status()).has_billing_account, false);
  assert.equal((await status()).stripe_configured, true);
  delete process.env.STRIPE_SECRET_KEY;
  assert.equal((await status()).stripe_configured, false);
  await assert.rejects(checkout(owner), { status: 503 });
  await assert.rejects(createBillingPortal(pool, owner, { venue }, fail), { status: 503 });
  process.env.STRIPE_SECRET_KEY = 'sk_test';
  assert.equal(calls.length, 0);

  assert.deepEqual(await checkout(owner), { url: 'https://checkout.example', session_id: 'cs_test' });
  await checkout(owner);
  assert.deepEqual(await createBillingPortal(pool, owner, { venue }, fail), { url: 'https://portal.example' });
  assert.equal(calls.length, 4);
  assert.ok(calls.every((c) => c.method === 'POST' && c.auth === 'Bearer sk_test'));
  assert.equal(calls[0].params.name, 'Test Venue');
  assert.deepEqual(calls[1].params, {
    mode: 'subscription', customer, 'line_items[0][price]': 'price_v', 'line_items[0][quantity]': '1',
    client_reference_id: venue, 'metadata[venue_id]': venue, 'metadata[tier]': 'venue',
    'subscription_data[metadata][venue_id]': venue, 'subscription_data[metadata][tier]': 'venue',
    success_url: 'https://parking.example/admin/venues?venue=' + venue + '&billing=success',
    cancel_url: 'https://parking.example/admin/venues?venue=' + venue + '&billing=cancel',
  });
  assert.deepEqual(calls[2].params, calls[1].params);
  assert.deepEqual(calls[3].params, { customer, return_url: 'https://parking.example/admin/venues?venue=' + venue });
  assert.equal((await status()).has_billing_account, true);

  async function deliver(type, object, id = 'evt_' + randomUUID()) {
    events.push(id);
    const result = await handleStripeWebhook(pool, webhook(JSON.stringify({ type, id, data: { object } })));
    assert.equal(result.status, 200);
    return result.json();
  }

  await deliver('checkout.session.completed', { customer, subscription, client_reference_id: venue, metadata: { tier: 'venue' } });
  assert.equal((await status()).tier, 'venue');
  const sub = { id: subscription, customer, items: { data: [{ price: { id: 'price_g' } }] } };
  await deliver('customer.subscription.created', { ...sub, metadata: { venue_id: venue, tier: 'venue' }, status: 'trialing' });
  assert.equal((await status()).subscription_status, 'trial');
  const updated = { ...sub, status: 'active', current_period_end: now, cancel_at_period_end: true };
  assert.deepEqual(await deliver('customer.subscription.updated', updated), { received: true });
  assert.deepEqual(await deliver('customer.subscription.updated', updated, events.at(-1)), { received: true, duplicate: true });
  const active = await status();
  assert.equal(active.effective_tier, 'group');
  assert.equal(active.subscription_status, 'active');
  assert.equal(active.billing_status, 'active');
  assert.equal(active.cancel_at_period_end, true);
  assert.equal(new Date(active.billing_period_end).getTime(), now * 1000);

  await deliver('invoice.payment_failed', { customer });
  const overdue = await status();
  assert.equal(overdue.billing_status, 'past_due');
  assert.equal(overdue.subscription_status, 'active');
  assert.equal(overdue.effective_tier, 'group');
  await deliver('invoice.paid', { parent: { subscription_details: { subscription } }, period_end: now + 3600 });
  assert.equal((await status()).billing_status, 'active');
  await deliver('customer.subscription.deleted', { id: subscription, status: 'canceled', cancel_at_period_end: false });
  const canceled = await status();
  assert.equal(canceled.subscription_status, 'lapsed');
  assert.equal(canceled.effective_tier, 'starter');
  assert.equal(canceled.billing_status, 'canceled');

  const db = await pool.connect();
  try {
    await db.query('begin');
    await db.query('set local role movemate_parking_web');
    await db.query("select set_config('movemate.user_id',$1,true)", [staff.id]);
    const { rows: [{ plan }] } = await db.query('select public.parking_venue_plan($1) as plan', [venue]);
    assert.equal(plan.tier, 'group');
    assert.equal(plan.status, 'lapsed');
    assert.equal(plan.effective_tier, 'starter');
    assert.equal(plan.limits.max_staff, 5);
    assert.equal(plan.limits.max_areas, 3);
    assert.equal(typeof plan.features.staff_moves, 'boolean');
    assert.equal(plan.billing.status, 'canceled');
    assert.equal(plan.billing.has_customer, true);
    assert.equal(plan.billing.cancel_at_period_end, false);
    assert.equal(Date.parse(plan.billing.period_end), (now + 3600) * 1000);
  } finally {
    await db.query('rollback');
    db.release();
  }
  const { rows: audit } = await pool.query(
    "select actor, action, details from public.parking_operator_audit where venue_id = $1 order by id", [venue]);
  assert.equal(audit.length, 6);
  assert.ok(audit.every((row) => row.actor === 'stripe:webhook'));
  assert.equal(audit.at(-1).action, 'stripe:customer.subscription.deleted');
  assert.equal(audit.at(-1).details.event_id, events.at(-1));

  // Old invoices and subscription updates cannot restore a canceled plan.
  await deliver('invoice.paid', { subscription });
  await deliver('customer.subscription.updated', updated);
  assert.equal((await status()).billing_status, 'canceled');
  const replacement = subscription + '_new';
  await deliver('checkout.session.completed', { customer, subscription: replacement, metadata: { venue_id: venue, tier: 'venue' } });
  await deliver('customer.subscription.created', { customer, id: replacement, status: 'active', metadata: { tier: 'venue' } });
  await deliver('customer.subscription.deleted', { id: subscription, customer });
  assert.equal((await status()).effective_tier, 'venue');
  assert.equal((await status()).billing_status, 'active');
});
