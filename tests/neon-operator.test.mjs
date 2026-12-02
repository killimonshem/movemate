import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { createParkingHandler } from '../neon/functions/parking.mjs';

const dbUrl = process.env.PARKING_TEST_DATABASE_URL;

test('operator console: access, accounts, plans, flags, limits, suspension and audit', {
  skip: dbUrl ? false : 'Set PARKING_TEST_DATABASE_URL to a disposable Postgres database with migrations 001-005 applied.',
}, async (t) => {
  const pool = new pg.Pool({ connectionString: dbUrl });
  t.after(() => pool.end());
  const origin = 'https://neon-auth.example';
  const adminEmail = 'boss-' + randomUUID() + '@movemate.example';
  Object.assign(process.env, {
    NEON_AUTH_BASE_URL: origin + '/neondb/auth',
    NEON_AUTH_JWKS_URL: origin + '/neondb/auth/.well-known/jwks.json',
    PARKING_APP_URL: 'https://parking.example',
    PARKING_INVITE_FROM: 'MoveMate <parking@example.com>',
    RESEND_API_KEY: 'test-only',
    TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'test-only', TWILIO_FROM_NUMBER: '+447700900000',
    PARKING_OPERATOR_EMAILS: ' ' + adminEmail.toUpperCase() + ' , ',
  });
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const key = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'EdDSA', use: 'sig' };
  let lastEmail;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { hostname } = new URL(url);
    if (hostname === 'neon-auth.example') return Response.json({ keys: [key] });
    if (hostname === 'api.resend.com') { lastEmail = JSON.parse(options.body); return Response.json({ id: 'email' }); }
    if (hostname === 'api.twilio.com') return Response.json({ sid: 'SMop' });
    throw new Error('Unexpected request: ' + url);
  });
  const handler = createParkingHandler(pool);
  const token = (id, email) => new SignJWT({ email, emailVerified: true, banned: false })
    .setProtectedHeader({ alg: 'EdDSA', kid: 'test-key' }).setSubject(id).setIssuer(origin).setAudience(origin)
    .setIssuedAt().setExpirationTime('15m').sign(privateKey);
  async function call(action, values, bearer, status = 200) {
    const response = await handler.fetch(new Request('https://parking-api.example/', {
      method: 'POST', body: JSON.stringify({ ...values, action }), headers: bearer ? { Authorization: 'Bearer ' + bearer } : {},
    }));
    const result = await response.json();
    assert.equal(response.status, status, action + ': ' + JSON.stringify(result));
    return result;
  }

  const admin = await token('admin-' + randomUUID(), adminEmail);
  const ownerEmail = 'owner-' + randomUUID() + '@example.com';
  const owner = await token('owner-' + randomUUID(), ownerEmail);
  const supportEmail = 'support-' + randomUUID() + '@movemate.example';
  const support = await token('support-' + randomUUID(), supportEmail);

  // Only operators get in; the bootstrap email becomes an admin.
  await call('op-me', {}, owner, 403);
  await call('op-overview', {}, undefined, 401);
  assert.deepEqual(await call('op-me', {}, admin), { email: adminEmail, role: 'admin' });

  // Create a customer account: venue + owner invite that grants the owner role.
  const created = await call('op-create-account', { name: 'St Mark’s Church', email: ownerEmail, tier: 'venue', status: 'trial', trialDays: 30 }, admin);
  assert.equal(created.emailed, true);
  assert.match(lastEmail.subject, /St Mark’s Church/);
  const venue = created.venue;
  const inviteToken = new URL(created.link).searchParams.get('invite');
  assert.equal(await call('accept-invite', { token: inviteToken }, owner), venue);
  assert.equal((await call('venues', {}, owner))[0].role, 'owner');
  const plan = (await call('venue', { venue }, owner)).details.plan;
  assert.equal(plan.tier, 'venue');
  assert.ok(Date.parse(plan.trial_ends_at) > Date.now() + 29 * 864e5);
  assert.equal(plan.features.driver_moves, true);

  // Support operators can read and use safe fixes, but not change plans.
  await call('op-add-operator', { email: supportEmail, role: 'support' }, admin);
  assert.equal((await call('op-me', {}, support)).role, 'support');
  await call('op-set-plan', { venue, tier: 'group', status: 'active' }, support, 403);
  await call('op-clear-screen', { venue }, support);
  await call('op-remove-operator', { email: adminEmail }, admin, 400);

  // Plan and limit overrides flow through to the owner's console.
  await call('op-set-plan', { venue, tier: 'starter', status: 'active' }, admin);
  assert.deepEqual(await call('op-set-limits', { venue, overrides: { max_staff: 40, csv_export: true, bogus: 1, max_areas: 'x' } }, admin),
    { limit_overrides: { max_staff: 40, csv_export: true } });
  const limits = (await call('venue', { venue }, owner)).details.plan.limits;
  assert.equal(limits.max_staff, 40);
  assert.equal(limits.special_events, false);

  // Feature flags: per-venue kill switches, enforced on the server.
  const registration = { venue, plate: 'OP12 ERA', phone: '+447700900321', consent: true };
  await call('register', registration);
  await call('op-set-override', { venue, key: 'driver_moves', enabled: false, note: 'abuse report' }, admin);
  assert.match((await call('driver-move', { venue, plate: 'OP12ERA' }, undefined, 403)).error, /paused/);
  await call('op-set-override', { venue, key: 'registrations', enabled: false }, admin);
  await call('register', { ...registration, plate: 'ZZ99 ZZZ' }, undefined, 403);
  await call('op-set-override', { venue, key: 'registrations', enabled: null }, admin);
  await call('op-set-flag', { key: 'staff_moves', enabled: false }, admin);
  assert.equal((await call('venue', { venue }, owner)).details.plan.features.staff_moves, false);
  await call('op-set-flag', { key: 'staff_moves', enabled: true }, admin);
  const flags = await call('op-flags', {}, support);
  assert.equal(flags.find((flag) => flag.key === 'driver_moves').forced_off >= 1, true);

  // Venue detail masks phone numbers and shows the override.
  const detail = await call('op-venue', { venue }, support);
  assert.equal(detail.visits[0].phone, '+44 ••••• 321');
  assert.equal(JSON.stringify(detail).includes('900321'), false);
  assert.equal(detail.features.find((flag) => flag.key === 'driver_moves').effective, false);
  assert.ok((await call('op-venues', { search: ownerEmail.slice(0, 20) }, support)).some((row) => row.id === venue));

  // Operators can add accounts to a venue and join it to reproduce problems.
  const staffInvite = await call('op-invite', { venue, email: 'helper@example.com', role: 'staff' }, admin);
  assert.match(staffInvite.link, /invite=/);
  await call('op-join-venue', { venue, role: 'staff' }, admin);
  assert.ok((await call('venues', {}, admin)).some((row) => row.id === venue));
  const members = (await call('op-venue', { venue }, admin)).members;
  const ownerMember = members.find((member) => member.email === ownerEmail);
  await call('op-set-member-role', { venue, user: ownerMember.user_id, role: 'staff' }, admin, 409);

  // Suspension blocks every signed-in action until restored.
  await call('op-suspend-user', { email: ownerEmail, reason: 'testing' }, admin);
  await call('venues', {}, owner, 403);
  const users = await call('op-users', { search: ownerEmail }, admin);
  assert.equal(users.users[0].suspended, 'testing');
  assert.equal(users.users[0].venues[0].role, 'owner');
  await call('op-unsuspend-user', { email: ownerEmail }, admin);
  await call('venues', {}, owner);

  // Fix-it tools.
  await pool.query('insert into public.parking_driver_move_attempts (venue_id) values ($1),($1)', [venue]);
  assert.ok((await call('op-reset-throttles', { venue }, support)).cleared >= 2);
  assert.equal((await call('op-end-visits', { venue }, admin)).ended, 1);
  assert.equal((await call('op-test-sms', { phone: '+447700900999' }, admin)).status, 'accepted');

  const activity = await call('op-activity', {}, admin);
  const actions = activity.audit.filter((row) => row.venue_id === venue || row.actor === adminEmail).map((row) => row.action);
  for (const action of ['op-create-account', 'op-set-plan', 'op-set-limits', 'op-set-override', 'op-suspend-user', 'op-end-visits']) {
    assert.ok(actions.includes(action), action + ' audited');
  }
  const overview = await call('op-overview', {}, support);
  assert.equal(overview.config.twilio, true);
  assert.ok(overview.counts.venues >= 1);
});
