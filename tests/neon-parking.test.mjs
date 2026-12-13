import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import QRCode from 'qrcode';
import { PNG } from 'pngjs';
import jsQR from 'jsqr';
import { createParkingHandler } from '../neon/functions/parking.mjs';

const dbUrl = process.env.PARKING_TEST_DATABASE_URL;

test('a QR PNG scans into the stable public venue and area route', async () => {
  const link = 'https://parking.example/park/' + randomUUID() + '/' + randomUUID();
  const image = PNG.sync.read(await QRCode.toBuffer(link, { width: 1024, margin: 4, errorCorrectionLevel: 'M' }));
  assert.equal(jsQR(new Uint8ClampedArray(image.data), image.width, image.height)?.data, link);
});

test('owner publishes, driver registers, staff actions are scoped, and saved details outlive the visit', {
  skip: dbUrl ? false : 'Set PARKING_TEST_DATABASE_URL to a disposable Postgres database with the Neon migrations (001-007) applied.',
}, async (t) => {
  const pool = new pg.Pool({ connectionString: dbUrl });
  t.after(() => pool.end());

  const origin = 'https://neon-auth.example';
  const appOrigin = 'https://parking.example';
  const env = {
    NEON_AUTH_BASE_URL: origin + '/neondb/auth',
    NEON_AUTH_JWKS_URL: origin + '/neondb/auth/.well-known/jwks.json',
    PARKING_APP_URL: appOrigin,
    PARKING_INVITE_FROM: 'MoveMate <parking@example.com>',
    RESEND_API_KEY: 'test-only',
    TWILIO_ACCOUNT_SID: 'ACtest',
    TWILIO_AUTH_TOKEN: 'test-only',
    TWILIO_FROM_NUMBER: '+447700900000',
    TWILIO_VERIFY_SERVICE_SID: 'VAtest',
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const key = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'EdDSA', use: 'sig' };
  let inviteLink;
  let sms;
  const provider = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const hostname = new URL(url).hostname;
    if (hostname === 'neon-auth.example') return Response.json({ keys: [key] });
    if (hostname === 'api.resend.com') {
      inviteLink = JSON.parse(options.body).text.split('\n\n')[1];
      return Response.json({ id: 'email-test' });
    }
    if (hostname === 'api.twilio.com') {
      sms = Object.fromEntries(options.body);
      return Response.json({ sid: 'SMtest' });
    }
    if (hostname === 'verify.twilio.com') {
      return Response.json({ status: options.body.get('Code') === '802651' ? 'approved' : 'pending' });
    }
    throw new Error('Unexpected provider: ' + hostname);
  });
  const handler = createParkingHandler(pool);
  async function token(id, email, options = {}) {
    return new SignJWT({ email, emailVerified: options.verified ?? true, banned: false })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'test-key' })
      .setSubject(id).setIssuer(options.issuer || origin).setAudience(origin)
      .setIssuedAt().setExpirationTime('15m').sign(privateKey);
  }
  async function call(action, values = {}, bearer, status = 200) {
    const response = await handler.fetch(new Request('https://parking-api.example/', {
      method: 'POST', body: JSON.stringify({ ...values, action }),
      headers: bearer ? { Authorization: 'Bearer ' + bearer } : {},
    }));
    const result = await response.json();
    assert.equal(response.status, status, action + ': ' + JSON.stringify(result));
    return result;
  }

  const ownerId = 'owner-' + randomUUID();
  const staffId = 'staff-' + randomUUID();
  const otherId = 'other-' + randomUUID();
  const staffEmail = staffId + '@example.com';
  const owner = await token(ownerId, ownerId + '@example.com');
  const staff = await token(staffId, staffEmail);
  const other = await token(otherId, otherId + '@example.com');
  const unverified = await token(staffId, staffEmail, { verified: false });
  const wrongIssuer = await token(staffId, staffEmail, { issuer: 'https://other.example' });
  const draft = {
    draftId: randomUUID(),
    settings: { name: 'Riverside Arena', visit_expiry: 'duration', allow_saved_details: true, package_tier: 'venue' },
    areas: [{ name: 'Overflow' }],
  };

  await call('publish', draft, undefined, 401);
  await call('venues', {}, wrongIssuer, 401);
  await call('publish', draft, unverified, 403);
  await call('publish', { ...draft, areas: [{ name: ' ' }] }, owner, 400);
  assert.deepEqual(await call('venues', {}, owner), []);

  const venue = await call('publish', draft, owner);
  assert.equal(await call('publish', draft, owner), venue);
  assert.deepEqual(await call('venues', {}, owner), [{
    id: venue, name: 'Riverside Arena', package_tier: 'venue', archived_at: null, role: 'owner',
  }]);
  const { areas: [{ id: area }], details: { plan } } = await call('venue', { venue }, owner);
  assert.equal(plan.status, 'trial');
  assert.equal(plan.effective_tier, 'venue');
  assert.ok(Date.parse(plan.trial_ends_at) > Date.now() + 13 * 86400000);
  assert.equal(plan.limits.bulk_messages, true);

  const starterDraft = { ...draft, draftId: randomUUID(), settings: { ...draft.settings, package_tier: 'starter' } };
  await call('publish', { ...starterDraft, areas: ['A', 'B', 'C', 'D'].map((name) => ({ name })) }, other, 400);
  const otherVenue = await call('publish', { ...starterDraft, areas: [] }, other);
  await call('bulk-move', { venue: otherVenue, message: 'Hello' }, other, 403);
  await call('save-event', { venue: otherVenue, eventDate: '2099-01-01', name: 'Gala', isClosed: true }, other, 403);
  assert.equal((await call('analytics', { venue: otherVenue, days: 90 }, other)).days, 30);
  assert.equal(await call('resolve', { venue: otherVenue, area }), null);
  await call('venue', { venue }, other, 404);
  await call('registrations', { venue, category: 'active' }, other, 403);
  assert.equal((await call('resolve', { venue, area })).area_name, 'Overflow');

  const phone = '+447700900' + String(randomInt(1000)).padStart(3, '0');
  const registration = {
    venue,
    area,
    plate: 'AB12 CDE',
    phone,
    consent: true,
    save: true,
    vehicleData: { colour: 'BLUE', make: 'BMW', model: '320d', engineCapacity: 1995 },
  };
  const expiry = await call('register', registration);
  assert.ok(Math.abs(Date.parse(expiry) - Date.now() - 4 * 60 * 60 * 1000) < 30000);
  await call('register', registration, undefined, 409);
  const [visit] = await call('registrations', { venue, area, category: 'active', plate: 'AB12 CDE' }, owner);
  assert.equal(visit.area_id, area);
  assert.equal(visit.plate, 'AB12CDE');
  assert.deepEqual(visit.vehicle_data, { colour: 'BLUE', make: 'BMW', model: '320d', engineCapacity: 1995 });
  assert.equal(Object.hasOwn(visit, 'phone'), false);
  await call('move', { venue, visit: visit.id }, other, 403);

  // Blocked driver self-service move alert & 2-minute cooldown (on secondPlate)
  const secondPlate = { venue, area, plate: 'CD34 EFG', phone, consent: true, save: false };
  await call('register', secondPlate);
  await call('driver-move', { venue, plate: 'ZZ99ZZZ' }, undefined, 404);
  const { rows: [{ attempts }] } = await pool.query('select count(*)::int as attempts from public.parking_driver_move_attempts where venue_id=$1', [venue]);
  assert.equal(attempts, 1, 'misses count towards the public alert limit');
  await call('driver-move', { venue, plate: 'CD34 EFG' });
  assert.equal(sms.To, registration.phone);
  await call('driver-move', { venue, plate: 'CD34 EFG' }, undefined, 409);

  // Screen feed for ProPresenter Linked Text (RSS) shows plates with a live move request, never phones.
  assert.equal((await call('venue', { venue }, owner)).details.screen_feed_token, null);
  const { token: feedToken } = await call('screen-feed', { venue, enabled: true, template: 'Car {plate} please move' }, owner);
  assert.match(feedToken, /^[0-9a-f]{64}$/);
  const feed = async (query) => handler.fetch(new Request('https://parking-api.example/screen-feed?' + query));
  const rss = await feed('t=' + feedToken);
  assert.equal(rss.status, 200);
  assert.match(rss.headers.get('content-type'), /rss/);
  const rssBody = await rss.text();
  assert.match(rssBody, /<item><title>Car CD34EFG please move<\/title>/);
  assert.equal(rssBody.includes(phone), false);
  assert.equal(await (await feed('format=txt&t=' + feedToken)).text(), 'Car CD34EFG please move');
  assert.equal((await feed('t=' + 'a'.repeat(64))).status, 404);
  await call('screen-feed', { venue, enabled: true }, staff, 403);
  const recent = await call('recent-moves', { venue }, owner);
  assert.equal(recent[0].plate, 'CD34EFG');
  assert.equal(recent[0].kind, 'driver');
  assert.equal(JSON.stringify(recent).includes(phone), false);
  await call('recent-moves', { venue }, other, 403);
  await call('clear-screen', { venue }, owner);
  assert.equal(await (await feed('format=txt&t=' + feedToken)).text(), '');

  // Analytics & privacy verification (zero phone numbers)
  const analytics = await call('analytics', { venue, days: 30 }, owner);
  assert.equal(analytics.active_visits, 2);
  assert.equal(analytics.total_visits, 2);
  assert.equal(analytics.unique_vehicles, 2);
  assert.equal(analytics.move_requests.accepted, 1);
  assert.equal(JSON.stringify(analytics).includes(registration.phone), false);
  assert.match(analytics.daily[0].date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(analytics.export_visits.length, 2);

  // One number can't flood registrations (and confirmation texts).
  const floodPhone = '+447700901' + String(randomInt(1000)).padStart(3, '0');
  for (const plate of ['FL01AAA', 'FL02AAA', 'FL03AAA', 'FL04AAA', 'FL05AAA']) {
    await call('register', { venue: otherVenue, plate, phone: floodPhone, consent: true });
  }
  await call('register', { venue: otherVenue, plate: 'FL06AAA', phone: floodPhone, consent: true }, undefined, 429);

  // Bulk message deduplication across active visits sharing a phone
  const bulk = await call('bulk-move', { venue, area, message: '{venue}: Closing soon for {plate}' }, owner);
  assert.deepEqual(bulk, { ok: true, total: 1, sent: 1, failed: 0 });
  await pool.query("update public.parking_move_requests set created_at=now()-interval '3 minutes' where venue_id=$1", [venue]);

  await call('invite', { venue, email: staffEmail }, owner);
  const invitation = new URL(inviteLink).searchParams.get('invite');
  await call('accept-invite', { token: invitation }, other, 403);
  assert.equal(await call('accept-invite', { token: invitation }, staff), venue);
  await call('accept-invite', { token: invitation }, staff, 403);
  await call('team', { venue }, staff, 403);
  await call('save-venue', { ...draft, venue }, staff, 403);

  const rename = { ...draft, venue, settings: { ...draft.settings, package_tier: 'group', sms_template: '{plate} must move at {venue}.' },
    areas: [{ id: area, name: 'Overflow north' }] };
  assert.equal(await call('save-venue', rename, owner), venue);
  assert.equal((await call('resolve', { venue, area })).area_name, 'Overflow north');
  assert.equal((await call('venue', { venue }, owner)).details.plan.tier, 'venue', 'owners cannot change their own plan');

  await call('move', { venue, visit: visit.id }, staff);
  assert.equal(sms.Body, 'AB12CDE must move at Riverside Arena.');
  assert.equal(sms.To, registration.phone);
  await call('move', { venue, visit: visit.id }, staff, 409);
  const { rows: [outcome] } = await pool.query('select status,provider_id from public.parking_move_requests where visit_id=$1 order by created_at desc limit 1', [visit.id]);
  assert.deepEqual(outcome, { status: 'accepted', provider_id: 'SMtest' });
  await call('revoke', { venue, user: staffId }, owner);
  await call('move', { venue, visit: visit.id }, staff, 403);

  await pool.query("update public.parking_visits set expires_at=now()-interval '1 second' where id=$1", [visit.id]);
  const activeAfter = await call('registrations', { venue, category: 'active' }, owner);
  assert.equal(activeAfter.length, 1);
  assert.equal(activeAfter[0].plate, 'CD34EFG');
  await call('end-visit', { venue, visit: activeAfter[0].id }, owner);
  assert.deepEqual(await call('registrations', { venue, category: 'active' }, owner), []);
  assert.equal((await call('registrations', { venue, category: 'past' }, owner))[0].plate, 'CD34EFG');
  await call('move', { venue, visit: visit.id }, owner, 400);
  assert.deepEqual(await call('registrations', { venue, category: 'saved' }, owner), [{ plate: 'AB12CDE', has_active_visit: false }]);

  // Staff move request for saved regular after visit ended (with 2-minute cooldown expired in test setup)
  await pool.query("update public.parking_move_requests set created_at=now()-interval '3 minutes' where venue_id=$1", [venue]);
  await call('move-saved', { venue, plate: 'AB12CDE' }, owner);
  assert.equal(sms.To, registration.phone);

  // Special event closure override & venue archiving
  const { rows: [todayRow] } = await pool.query("select (now() at time zone 'Europe/London')::date::text as today");
  const { id: eventId } = await call('save-event', { venue, eventDate: todayRow.today, name: 'Private Hire', isClosed: true }, owner);
  assert.equal((await call('events', { venue }, owner)).length, 1);
  assert.equal((await call('resolve', { venue, area })).accepting_registrations, false);
  await call('delete-event', { venue, event: eventId }, owner);
  assert.equal((await call('resolve', { venue, area })).accepting_registrations, true);

  await call('archive-venue', { venue, archived: true }, owner);
  assert.equal(await call('resolve', { venue, area }), null);
  await call('archive-venue', { venue, archived: false }, owner);
  assert.equal((await call('resolve', { venue, area })).accepting_registrations, true);

  const unauthorizedCleanup = await handler.fetch(new Request('https://parking-api.example/cleanup', { method: 'POST' }));
  assert.equal(unauthorizedCleanup.status, 401);
  const cleanup = await handler.fetch(new Request('https://parking-api.example/cleanup', {
    method: 'POST', headers: { 'x-neon-trigger-invocation-id': 'test-1' },
    body: JSON.stringify({ version: 1, invocation_id: 'test-1', trigger: { name: 'parking-contact-cleanup', type: 'schedule' } }),
  }));
  assert.equal(cleanup.status, 200);
  assert.equal((await pool.query('select phone from public.parking_visits where id=$1', [visit.id])).rows[0].phone, null);
  await call('deletion-start', { phone: registration.phone });
  await call('deletion-start', { phone: registration.phone }, undefined, 429);
  await call('deletion-confirm', { phone: registration.phone, code: '111111' }, undefined, 400);
  assert.deepEqual(await call('registrations', { venue, category: 'saved' }, owner), [{ plate: 'AB12CDE', has_active_visit: false }]);
  const activeWithPhone = (await call('register', { ...registration, plate: 'GH56 IJK', save: false }));
  assert.ok(activeWithPhone);
  await call('deletion-confirm', { phone: registration.phone, code: '802651' });
  assert.deepEqual(await call('registrations', { venue, category: 'saved' }, owner), []);
  const { rows: [{ remaining }] } = await pool.query('select count(*)::int as remaining from public.parking_visits where phone=$1', [registration.phone]);
  assert.equal(remaining, 0, 'verified deletion clears active visits too');

  // Lapsed trial falls back to Starter limits; the operator can mark the venue paid.
  await pool.query("select public.set_parking_venue_plan($1, 'venue', 'trial', now() - interval '1 minute')", [venue]);
  assert.equal((await call('venue', { venue }, owner)).details.plan.status, 'lapsed');
  await call('bulk-move', { venue, message: 'Hello' }, owner, 403);
  const lapsed = await call('analytics', { venue, days: 90 }, owner);
  assert.equal(lapsed.days, 30);
  assert.deepEqual(lapsed.export_visits, []);
  await pool.query("select public.set_parking_venue_plan($1, 'venue', 'active')", [venue]);
  assert.equal((await call('analytics', { venue, days: 90 }, owner)).days, 90);

  const { rows: [weekday] } = await pool.query("select (extract(dow from now() at time zone 'Europe/London')::int + 1) % 7 as tomorrow");
  await call('save-venue', { ...rename, settings: {
    ...rename.settings,
    weekly_hours: [{ day_of_week: weekday.tomorrow, start_time: '09:00', end_time: '11:00' }],
    visit_expiry: 'closing',
  } }, owner);
  const closed = await call('resolve', { venue, area });
  assert.equal(closed.accepting_registrations, false);
  assert.ok(Date.parse(closed.next_opening) > Date.now());
  await call('register', registration, undefined, 400);
  assert.ok(provider.mock.callCount() >= 5);
});

test('admin redesign and backend polish: drafts, owner roles, masked phones, chosen-visit bulk and {area} templates', {
  skip: dbUrl ? false : 'Set PARKING_TEST_DATABASE_URL to a disposable Postgres database with the Neon migrations (001-007) applied.',
}, async (t) => {
  const pool = new pg.Pool({ connectionString: dbUrl });
  t.after(() => pool.end());

  const origin = 'https://neon-auth.example';
  const env = {
    NEON_AUTH_BASE_URL: origin + '/neondb/auth',
    NEON_AUTH_JWKS_URL: origin + '/neondb/auth/.well-known/jwks.json',
    PARKING_APP_URL: 'https://parking.example',
    PARKING_INVITE_FROM: 'MoveMate <parking@example.com>',
    RESEND_API_KEY: 'test-only',
    TWILIO_ACCOUNT_SID: 'ACtest',
    TWILIO_AUTH_TOKEN: 'test-only',
    TWILIO_FROM_NUMBER: '+447700900000',
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const key = { ...await exportJWK(publicKey), kid: 'test-key-2', alg: 'EdDSA', use: 'sig' };
  let inviteLink;
  const sentSms = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const hostname = new URL(url).hostname;
    if (hostname === 'neon-auth.example') return Response.json({ keys: [key] });
    if (hostname === 'api.resend.com') {
      inviteLink = JSON.parse(options.body).text.split('\n\n')[1];
      return Response.json({ id: 'email-test-2' });
    }
    if (hostname === 'api.twilio.com') {
      sentSms.push(Object.fromEntries(options.body));
      return Response.json({ sid: 'SMtest2' });
    }
    throw new Error('Unexpected provider: ' + hostname);
  });

  const handler = createParkingHandler(pool);
  async function token(id, email) {
    return new SignJWT({ email, emailVerified: true, banned: false })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'test-key-2' })
      .setSubject(id).setIssuer(origin).setAudience(origin)
      .setIssuedAt().setExpirationTime('15m').sign(privateKey);
  }
  async function call(action, values = {}, bearer, status = 200) {
    const response = await handler.fetch(new Request('https://parking-api.example/', {
      method: 'POST', body: JSON.stringify({ ...values, action }),
      headers: bearer ? { Authorization: 'Bearer ' + bearer } : {},
    }));
    const result = await response.json();
    assert.equal(response.status, status, action + ': ' + JSON.stringify(result));
    return result;
  }

  const ownerId = 'owner2-' + randomUUID();
  const ownerEmail = ownerId + '@example.com';
  const coOwnerId = 'coowner-' + randomUUID();
  const coOwnerEmail = coOwnerId + '@example.com';
  const owner = await token(ownerId, ownerEmail);
  const coOwner = await token(coOwnerId, coOwnerEmail);

  // Server-side setup drafts: save, read, isolate per user, delete, and clear on publish.
  assert.equal(await call('draft', {}, owner), null);
  const draftId = randomUUID();
  const savedDraft = await call('save-draft', {
    draftId,
    payload: { name: 'Harbour Hall', step: 2, reached: 2, areas: [{ name: 'East Lot' }] },
  }, owner);
  assert.equal(savedDraft.draft_id, draftId);
  assert.equal(savedDraft.payload.name, 'Harbour Hall');
  assert.equal((await call('draft', {}, owner)).payload.name, 'Harbour Hall');
  assert.equal(await call('draft', {}, coOwner), null, 'drafts are isolated per user');
  await call('save-draft', { payload: 'not-an-object' }, owner, 400);
  await call('delete-draft', {}, owner);
  assert.equal(await call('draft', {}, owner), null);

  await call('save-draft', { draftId, payload: { name: 'Harbour Hall', step: 3, reached: 3 } }, owner);
  const venue = await call('publish', {
    draftId,
    settings: {
      name: 'Harbour Hall',
      visit_expiry: 'duration',
      allow_saved_details: true,
      allow_driver_move_requests: true,
      package_tier: 'venue',
      sms_template: 'Move {plate} in {area} at {venue}.',
    },
    areas: [{ name: 'East Lot' }, { name: 'West Lot' }],
  }, owner);
  assert.equal(await call('draft', {}, owner), null, 'publishing clears the server-side draft');

  const venueData = await call('venue', { venue }, owner);
  const eastArea = venueData.areas.find((a) => a.name === 'East Lot').id;
  const westArea = venueData.areas.find((a) => a.name === 'West Lot').id;

  // Register two vehicles in different areas; verify phone_last3, summary.area_counts and last_visit_at.
  const phone1 = '+447700910123';
  const phone2 = '+447700910456';
  await call('register', { venue, area: eastArea, plate: 'EA11AAA', phone: phone1, consent: true, save: true });
  await call('register', { venue, area: westArea, plate: 'WE22BBB', phone: phone2, consent: true, save: false });

  const afterReg = await call('venue', { venue }, owner);
  assert.ok(afterReg.summary.last_visit_at);
  assert.equal(afterReg.summary.area_counts[eastArea], 1);
  assert.equal(afterReg.summary.area_counts[westArea], 1);

  const active = await call('registrations', { venue, category: 'active' }, owner);
  const eastVisit = active.find((v) => v.plate === 'EA11AAA');
  const westVisit = active.find((v) => v.plate === 'WE22BBB');
  assert.equal(eastVisit.phone_last3, '123');
  assert.equal(westVisit.phone_last3, '456');
  assert.equal(Object.hasOwn(eastVisit, 'phone'), false);

  // {area} substitution in staff move, driver-initiated move, bulk chosen-visits, and saved-vehicle move.
  await call('move', { venue, visit: eastVisit.id }, owner);
  assert.equal(sentSms.at(-1).Body, 'Move EA11AAA in East Lot at Harbour Hall.');

  await call('driver-move', { venue, plate: 'WE22BBB' });
  assert.equal(sentSms.at(-1).Body, 'Move WE22BBB in West Lot at Harbour Hall.');

  const bulkChosen = await call('bulk-move', {
    venue,
    visits: [westVisit.id],
    message: '{venue}: Please leave {area} ({plate}).',
  }, owner);
  assert.deepEqual(bulkChosen, { ok: true, total: 1, sent: 1, failed: 0 });
  assert.equal(sentSms.at(-1).Body, 'Harbour Hall: Please leave West Lot (WE22BBB).');

  // Saved move while active visit exists fills {area}; once visit ends, falls back to "the car park".
  await pool.query("update public.parking_move_requests set created_at=now()-interval '3 minutes' where venue_id=$1", [venue]);
  await call('move-saved', { venue, plate: 'EA11AAA' }, owner);
  assert.equal(sentSms.at(-1).Body, 'Move EA11AAA in East Lot at Harbour Hall.');

  await call('end-visit', { venue, visit: eastVisit.id }, owner);
  await pool.query("update public.parking_move_requests set created_at=now()-interval '3 minutes' where venue_id=$1", [venue]);
  await call('move-saved', { venue, plate: 'EA11AAA' }, owner);
  assert.equal(sentSms.at(-1).Body, 'Move EA11AAA in the car park at Harbour Hall.');

  // Owner invites, role changes, and last-owner protection.
  await call('set-role', { venue, user: ownerId, role: 'staff' }, owner, 400);
  await call('invite', { venue, email: coOwnerEmail, role: 'owner' }, owner);
  const ownerInviteToken = new URL(inviteLink).searchParams.get('invite');
  assert.equal(await call('accept-invite', { token: ownerInviteToken }, coOwner), venue);
  const team = await call('team', { venue }, coOwner);
  assert.equal(team.members.find((m) => m.user_id === coOwnerId).role, 'owner');
  await call('set-role', { venue, user: coOwnerId, role: 'staff' }, owner);
  assert.equal((await call('team', { venue }, owner)).members.find((m) => m.user_id === coOwnerId).role, 'staff');
  await call('set-role', { venue, user: coOwnerId, role: 'owner' }, owner);
  assert.equal((await call('team', { venue }, owner)).members.find((m) => m.user_id === coOwnerId).role, 'owner');

  // Paused by (archived_by) recorded on archive and cleared on restore.
  await call('archive-venue', { venue, archived: true }, owner);
  assert.equal((await call('venue', { venue }, owner)).details.archived_by, ownerEmail);
  await call('archive-venue', { venue, archived: false }, owner);
  assert.equal((await call('venue', { venue }, owner)).details.archived_by, null);
});
