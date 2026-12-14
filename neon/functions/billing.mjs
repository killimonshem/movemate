import { createHmac, timingSafeEqual } from 'node:crypto';

const tiers = ['starter', 'venue', 'group'];
const isVenue = (value) => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);

export function verifyStripeSignature(rawBody, signatureHeader, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof rawBody !== 'string' || typeof signatureHeader !== 'string' || !secret || !Number.isFinite(nowSeconds)) return false;
  let timestamp;
  const signatures = [];
  for (const entry of signatureHeader.split(',')) {
    const field = /^(\w+)=([^,\s]+)$/.exec(entry.trim());
    if (!field) return false;
    const [, key, value] = field;
    if (key === 't') {
      if (timestamp !== undefined || !/^\d+$/.test(value)) return false;
      timestamp = value;
    } else if (key === 'v1') {
      if (!/^[a-f0-9]{64}$/i.test(value)) return false;
      signatures.push(Buffer.from(value, 'hex'));
    }
  }
  if (!timestamp || !signatures.length || Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
  const expected = createHmac('sha256', secret).update(timestamp + '.' + rawBody).digest();
  return signatures.some((signature) => timingSafeEqual(expected, signature));
}

export function priceIdForTier(tier) {
  return tiers.includes(tier) ? process.env['STRIPE_PRICE_' + tier.toUpperCase()]?.trim() || null : null;
}

export function tierForStripePrice(priceId) {
  if (!priceId) return null;
  return tiers.find((tier) => priceIdForTier(tier) === priceId) ?? null;
}

function appUrl() {
  try {
    const url = new URL('/admin/venues', process.env.PARKING_APP_URL);
    if (['http:', 'https:'].includes(url.protocol) && process.env.STRIPE_SECRET_KEY?.trim()) return url;
  } catch {
    // Missing or invalid deployment URL.
  }
  return null;
}

async function ownerAccount(pool, user, venue, fail) {
  if (!isVenue(venue)) fail(400, 'Choose a venue.');
  const { rows: [account] } = await pool.query(
    `select v.name, v.stripe_customer_id from public.parking_venues v
     join public.parking_members m on m.venue_id = v.id
     where v.id = $1 and m.user_id = $2 and m.role = 'owner'`, [venue, user.id]);
  if (!account) fail(403, 'Only venue owners can manage billing.');
  return account;
}

async function stripePost(path, params, fail, idempotencyKey) {
  const headers = {
    Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  try {
    const response = await fetch('https://api.stripe.com/v1/' + path, {
      method: 'POST', headers, body: new URLSearchParams(params), signal: AbortSignal.timeout(15000),
    });
    if (response.ok) return await response.json();
  } catch {
    // Do not send upstream errors or credentials to the browser.
  }
  fail(502, 'Could not reach Stripe. Try again.');
}

export async function createBillingCheckout(pool, user, { venue, tier }, fail) {
  const account = await ownerAccount(pool, user, venue, fail);
  if (!tiers.includes(tier)) fail(400, 'Choose a valid venue package.');
  const price = priceIdForTier(tier);
  const url = appUrl();
  if (!price || !url) fail(503, 'Billing is not configured.');
  url.searchParams.set('venue', venue);

  let customer = account.stripe_customer_id;
  if (!customer) {
    const created = await stripePost('customers', {
      name: account.name, email: user.email, 'metadata[venue_id]': venue,
    }, fail, 'parking-customer-' + venue.toLowerCase());
    const { rows: [saved] } = await pool.query(
      `update public.parking_venues set stripe_customer_id = coalesce(stripe_customer_id, $2)
       where id = $1 returning stripe_customer_id`, [venue, created.id]);
    customer = saved.stripe_customer_id;
  }

  const session = await stripePost('checkout/sessions', {
    mode: 'subscription', customer,
    'line_items[0][price]': price, 'line_items[0][quantity]': '1',
    client_reference_id: venue, 'metadata[venue_id]': venue, 'metadata[tier]': tier,
    'subscription_data[metadata][venue_id]': venue, 'subscription_data[metadata][tier]': tier,
    success_url: url.href + '&billing=success', cancel_url: url.href + '&billing=cancel',
  }, fail);
  return { url: session.url, session_id: session.id };
}

export async function createBillingPortal(pool, user, { venue }, fail) {
  const account = await ownerAccount(pool, user, venue, fail);
  const url = appUrl();
  if (!url) fail(503, 'Billing is not configured.');
  if (!account.stripe_customer_id) fail(400, 'Set up billing for this venue first.');
  url.searchParams.set('venue', venue);
  const session = await stripePost('billing_portal/sessions', {
    customer: account.stripe_customer_id, return_url: url.href,
  }, fail);
  return { url: session.url };
}

export async function getBillingStatus(pool, user, { venue }, fail) {
  if (!isVenue(venue)) fail(400, 'Choose a venue.');
  const { rows: [status] } = await pool.query(
    `select v.package_tier as tier,
            public.parking_effective_tier(v.package_tier, v.subscription_status, v.trial_ends_at) as effective_tier,
            case when v.subscription_status = 'trial' and v.trial_ends_at <= now() then 'lapsed'
              else v.subscription_status end as subscription_status,
            v.billing_status, v.trial_ends_at, v.billing_period_end, v.cancel_at_period_end,
            v.stripe_customer_id is not null as has_billing_account
     from public.parking_venues v join public.parking_members m on m.venue_id = v.id
     where v.id = $1 and m.user_id = $2`, [venue, user.id]);
  if (!status) fail(403, 'Venue access denied.');
  return { ...status, stripe_configured: Boolean(appUrl() && tiers.some(priceIdForTier)) };
}

const subscriptionStates = new Map([
  ['active', ['active', 'active']],
  ['trialing', ['trial', 'trialing']],
  ['past_due', ['active', 'past_due']],
  ['canceled', ['lapsed', 'canceled']],
  ['unpaid', ['lapsed', 'unpaid']],
  // An expired incomplete subscription is terminal. Keep the exact status in the audit trail.
  ['incomplete_expired', ['lapsed', 'canceled']],
]);

// Stripe references can be IDs or expanded objects.
const stripeId = (value) => typeof value === 'string' ? value : value?.id;

function eventState(type, object) {
  const state = { customer: stripeId(object.customer), venue: object.metadata?.venue_id };
  switch (type) {
    case 'checkout.session.completed':
      if (object.mode && object.mode !== 'subscription') return null;
      state.venue = object.client_reference_id || state.venue;
      state.subscription = stripeId(object.subscription);
      // Payment and subscription events determine access, including delayed payments.
      if (object.payment_status !== 'unpaid') state.tier = object.metadata?.tier;
      break;
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const item = object.items?.data?.[0];
      state.subscription = object.id;
      state.price = stripeId(item?.price);
      state.periodEnd = object.current_period_end ?? item?.current_period_end;
      state.cancel = object.cancel_at_period_end;
      const status = type === 'customer.subscription.deleted' ? 'canceled' : object.status;
      const mapped = subscriptionStates.get(status);
      if (mapped) {
        [state.access, state.billing] = mapped;
        state.tier = tierForStripePrice(state.price) || object.metadata?.tier;
      }
      break;
    }
    case 'invoice.payment_failed':
    case 'invoice.paid': {
      const details = object.parent?.subscription_details ?? object.subscription_details;
      state.venue ||= details?.metadata?.venue_id;
      state.subscription = stripeId(object.subscription ?? details?.subscription);
      state.periodEnd = object.lines?.data?.[0]?.period?.end ?? object.period_end;
      state.access = 'active';
      state.billing = type === 'invoice.paid' ? 'active' : 'past_due';
      break;
    }
    default:
      return null;
  }
  return state;
}

async function applyEvent(db, event) {
  const state = eventState(event.type, event.data.object);
  if (!state) return;
  const { customer, subscription, price, tier, access, periodEnd, cancel } = state;
  const { rows: [venue] } = await db.query(
    `select id, stripe_customer_id, stripe_subscription_id, billing_status from public.parking_venues
     where case when $1::uuid is not null then id = $1
       else stripe_subscription_id = $2 or stripe_customer_id = $3 end
     for update`, [isVenue(state.venue) ? state.venue : null, subscription, customer]);
  if (!venue || (customer && venue.stripe_customer_id && customer !== venue.stripe_customer_id)) {
    throw new Error('Stripe venue mismatch.');
  }

  // A canceled subscription is terminal even if an earlier update arrives late.
  const differentSubscription = subscription && venue.stripe_subscription_id && venue.stripe_subscription_id !== subscription;
  if (venue.billing_status === 'canceled' && !differentSubscription && access && state.billing !== 'canceled') return;
  if (event.type.startsWith('invoice.') && differentSubscription) return;
  if (differentSubscription && access === 'lapsed') return;

  // A replacement Checkout can arrive before the new subscription's status.
  const billing = state.billing ?? (differentSubscription && venue.billing_status === 'canceled' ? 'none' : null);
  const end = periodEnd == null ? null : new Date(periodEnd * 1000).toISOString();
  await db.query('select public.apply_parking_stripe_state($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [venue.id, customer, subscription, price, tier, access, billing, end, cancel]);
  await db.query(
    `insert into public.parking_operator_audit (actor, action, venue_id, details)
     values ('stripe:webhook', $1, $2, $3::jsonb)`,
    ['stripe:' + event.type, venue.id, JSON.stringify({
      event_id: event.id, stripe_status: event.data.object.status, tier,
      subscription_status: access, billing_status: billing, period_end: end, cancel_at_period_end: cancel,
    })]);
}

export async function handleStripeWebhook(pool, request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret) return Response.json({ error: 'Stripe webhooks are not configured.' }, { status: 503 });
  const raw = await request.text();
  if (!verifyStripeSignature(raw, request.headers.get('Stripe-Signature'), secret)) {
    return Response.json({ error: 'Invalid Stripe signature.' }, { status: 400 });
  }
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return Response.json({ error: 'Invalid JSON.' }, { status: 400 });
  }
  if (typeof event?.id !== 'string' || !event.id || typeof event.type !== 'string' || !event.type || !event.data?.object) {
    return Response.json({ error: 'Invalid Stripe event.' }, { status: 400 });
  }

  // Commit the receipt with the state change so Stripe can retry after a failure.
  let db;
  try {
    db = await pool.connect();
    await db.query('begin');
    const { rows: [receipt] } = await db.query(
      "select public.record_parking_webhook_event('stripe',$1,$2) as inserted", [event.id, event.type]);
    if (receipt.inserted) await applyEvent(db, event);
    await db.query('commit');
    return Response.json(receipt.inserted ? { received: true } : { received: true, duplicate: true });
  } catch (error) {
    await db?.query('rollback').catch(() => {});
    console.error('Stripe webhook failed', event.id, error.code || error.name);
    return Response.json({ error: 'Stripe event processing failed.' }, { status: 500 });
  } finally {
    db?.release();
  }
}
