import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { createParkingHandler } from '../neon/functions/parking.mjs';
import { openCredentials, platesFromField, sealCredentials, serviceTimesToDays } from '../neon/functions/integrations.mjs';

const dbUrl = process.env.PARKING_TEST_DATABASE_URL;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

test('credentials are sealed with AES-GCM and tampering is rejected', () => {
  process.env.INTEGRATION_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  const sealed = sealCredentials({ access_token: 'a', refresh_token: 'r' }, fail);
  assert.ok(!sealed.includes('refresh'));
  assert.deepEqual(openCredentials(sealed, fail), { access_token: 'a', refresh_token: 'r' });
  const parts = sealed.split('.');
  parts[3] = Buffer.from('tampered').toString('base64');
  assert.throws(() => openCredentials(parts.join('.'), fail));
});

test('service times become one window per London day', () => {
  const days = serviceTimesToDays([
    { starts_at: '2026-12-06T10:00:00Z', ends_at: '2026-12-06T11:15:00Z', name: 'Sunday AM' },
    { starts_at: '2026-12-06T18:30:00Z', ends_at: null, name: 'Sunday PM' },
    { starts_at: '2026-06-07T09:00:00Z', ends_at: '2026-06-07T10:00:00Z', name: 'Summer' }, // BST
    { starts_at: 'nonsense' },
  ], { open_before_minutes: 30, close_after_minutes: 60 });
  assert.deepEqual(days, [
    { date: '2026-06-07', name: 'Services: Summer', start_time: '09:30', end_time: '12:00' },
    { date: '2026-12-06', name: 'Services: Sunday AM, Sunday PM', start_time: '09:30', end_time: '21:00' },
  ]);
  const late = serviceTimesToDays([{ starts_at: '2026-12-06T23:00:00Z', ends_at: '2026-12-06T23:30:00Z' }]);
  assert.equal(late[0].end_time, '23:59', 'windows never spill into the next day');
});

test('custom field values split into plates', () => {
  assert.deepEqual(platesFromField('ab12 cde, XY34-ZZZ; '), ['AB12CDE', 'XY34ZZZ']);
  assert.deepEqual(platesFromField(null), []);
});

test('screen feed html and json formats, imports, synced hours and disconnect', {
  skip: dbUrl ? false : 'Set PARKING_TEST_DATABASE_URL to a disposable Postgres database with migrations 001-004 applied.',
}, async (t) => {
  const pool = new pg.Pool({ connectionString: dbUrl });
  t.after(() => pool.end());
  const origin = 'https://neon-auth.example';
  Object.assign(process.env, {
    NEON_AUTH_BASE_URL: origin + '/neondb/auth',
    NEON_AUTH_JWKS_URL: origin + '/neondb/auth/.well-known/jwks.json',
    PARKING_APP_URL: 'https://parking.example',
    PARKING_FUNCTION_URL: 'https://parking-api.example',
    PCO_CLIENT_ID: 'pco-id',
    PCO_CLIENT_SECRET: 'pco-secret',
    INTEGRATION_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  });
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const key = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'EdDSA', use: 'sig' };
  const pcoCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = new URL(url);
    if (target.hostname === 'neon-auth.example') return Response.json({ keys: [key] });
    if (target.hostname === 'api.planningcenteronline.com') {
      pcoCalls.push(target.pathname + target.search);
      if (target.pathname === '/oauth/token') {
        const body = JSON.parse(options.body);
        assert.equal(body.redirect_uri, 'https://parking-api.example/integrations/planning-center/callback');
        return Response.json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 7200 });
      }
      assert.equal(options.headers.Authorization, 'Bearer access-1');
      if (target.pathname === '/people/v2') return Response.json({ data: { attributes: { name: 'Grace Church' } } });
      if (target.pathname === '/services/v2/service_types/11') return Response.json({ data: { id: '11', attributes: { name: 'Sunday' } } });
      if (target.pathname === '/services/v2/service_types/11/plans') {
        return Response.json({ data: [{ id: '501', attributes: { sort_date: new Date(Date.now() + 3 * 864e5).toISOString() } }], links: {} });
      }
      if (target.pathname === '/services/v2/service_types/11/plans/501/plan_times') {
        const start = new Date(Date.now() + 3 * 864e5);
        start.setUTCHours(10, 0, 0, 0);
        return Response.json({ data: [
          { attributes: { time_type: 'rehearsal', starts_at: new Date(start - 7200e3).toISOString() } },
          { attributes: { time_type: 'service', starts_at: start.toISOString(), ends_at: new Date(+start + 3600e3).toISOString() } },
        ], links: {} });
      }
      if (target.pathname === '/people/v2/people') {
        return Response.json({
          data: [{
            id: 'p1', attributes: { first_name: 'Ruth', last_name: 'Ng' },
            relationships: { phone_numbers: { data: [{ type: 'PhoneNumber', id: 'n1' }] }, field_data: { data: [{ type: 'FieldDatum', id: 'f1' }] } },
          }],
          included: [
            { type: 'PhoneNumber', id: 'n1', attributes: { location: 'Mobile', number: '07700 900123' } },
            { type: 'FieldDatum', id: 'f1', attributes: { value: 'RU12 THN, NG70 CAR' }, relationships: { field_definition: { data: { id: '77' } } } },
          ],
          links: {},
        });
      }
    }
    throw new Error('Unexpected request: ' + url);
  });
  const handler = createParkingHandler(pool);
  const token = (id) => new SignJWT({ email: id + '@example.com', emailVerified: true, banned: false })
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
  const owner = await token('owner-' + randomUUID());
  const other = await token('other-' + randomUUID());
  const venue = await call('publish', {
    draftId: randomUUID(), areas: [],
    settings: { name: 'Grace Church', visit_expiry: 'duration', allow_saved_details: true, package_tier: 'venue' },
  }, owner);

  // Screen feed formats for OBS / browser sources and custom tools.
  const { token: feedToken } = await call('screen-feed', { venue, enabled: true }, owner);
  const json = await handler.fetch(new Request('https://parking-api.example/screen-feed?format=json&t=' + feedToken));
  assert.deepEqual((await json.json()).messages, []);
  const html = await handler.fetch(new Request('https://parking-api.example/screen-feed?format=html&style=full&t=' + feedToken));
  assert.match(html.headers.get('content-type'), /text\/html/);
  const page = await html.text();
  assert.match(page, /format=json/);
  assert.doesNotMatch(page, /style=full/);
  const fetchFeed = async (query) => (await handler.fetch(new Request('https://parking-api.example/screen-feed?t=' + feedToken + query))).text();
  assert.match(await fetchFeed('&format=atom'), /<feed xmlns="http:\/\/www.w3.org\/2005\/Atom">/);
  assert.match(await fetchFeed('&empty=' + encodeURIComponent('All clear <3')), /<item><title>All clear &lt;3<\/title>.*<guid isPermaLink="false">urn:movemate:/);
  assert.equal(await fetchFeed('&format=txt&empty=Nothing'), 'Nothing');
  assert.equal(JSON.parse(await fetchFeed('&format=json&empty=Nothing')).count, 0);
  await pool.query(`insert into public.parking_move_requests (venue_id, plate, kind, status) values ($1,'AA11AAA','saved','accepted'),($1,'BB22BBB','saved','accepted')`, [venue]);
  const line = await fetchFeed('&format=txt&sep=%20%E2%80%A2%20&empty=Nothing');
  assert.equal(line.split(' • ').sort().join('|'), 'Vehicle AA11AAA, please return to your car.|Vehicle BB22BBB, please return to your car.');
  await call('clear-screen', { venue }, owner);

  // CSV import: owner only, consent required, invalid rows counted, duplicates detected.
  const rows = [
    { plate: 'ab12 cde', phone: '07700 900001', label: 'Ann' },
    { plate: 'AB12CDE', phone: '+447700900001' },
    { plate: 'BAD', phone: '07700900002' },
    { plate: 'CD34EFG', phone: '0123' },
  ];
  await call('import-regulars', { venue, rows }, other, 403);
  await call('import-regulars', { venue, rows }, owner, 400);
  assert.deepEqual(await call('import-regulars', { venue, rows, consent: true }, owner), { added: 1, existing: 1, invalid: 2 });
  assert.deepEqual(await call('registrations', { venue, category: 'saved' }, owner), [{ plate: 'AB12CDE', has_active_visit: false }]);

  // Planning Center OAuth: state is single use and ties the callback to the owner and venue.
  await call('pco-connect', { venue }, other, 403);
  const { url } = await call('pco-connect', { venue }, owner);
  const state = new URL(url).searchParams.get('state');
  assert.equal(new URL(url).searchParams.get('scope'), 'services people');
  const callback = (query) => handler.fetch(new Request('https://parking-api.example/integrations/planning-center/callback?' + query));
  const connected = await callback('code=abc&state=' + state);
  assert.equal(connected.status, 302);
  assert.match(connected.headers.get('location'), /view=integrations&pco=connected/);
  assert.match((await callback('code=abc&state=' + state)).headers.get('location'), /pco=expired/);
  const { rows: [stored] } = await pool.query('select credentials from public.parking_integrations where venue_id=$1', [venue]);
  assert.doesNotMatch(stored.credentials, /access-1|refresh-1/);
  const status = await call('integrations', { venue }, owner);
  assert.equal(status.planning_center.organization, 'Grace Church');
  assert.equal(JSON.stringify(status).includes('credentials'), false);
  await call('integrations', { venue }, other, 403);

  // Sync service times: hand-set hours win; manual edits of a synced day stick.
  assert.match((await call('pco-sync', { venue }, owner)).note, /Choose at least one/);
  await call('integration-settings', { venue, settings: { service_type_ids: ['11', 'x'], open_before_minutes: 45, auto_sync: true } }, owner);
  const result = await call('pco-sync', { venue }, owner);
  assert.equal(result.added, 1);
  const [synced] = (await call('events', { venue }, owner)).filter((event) => event.source === 'planning_center');
  assert.equal(synced.name, 'Services: Sunday');
  assert.equal(synced.start_time, '09:15');
  await call('save-event', { venue, eventDate: synced.event_date, name: 'Carol service', startTime: '15:00', endTime: '20:00' }, owner);
  assert.deepEqual(await call('pco-sync', { venue }, owner), { added: 0, skipped: 1 });
  assert.equal((await call('events', { venue }, owner)).find((event) => event.event_date === synced.event_date).name, 'Carol service');

  // Regulars from a People custom field.
  await call('pco-import-regulars', { venue, field: '77' }, owner, 400);
  const imported = await call('pco-import-regulars', { venue, field: '77', consent: true }, owner);
  assert.deepEqual({ added: imported.added, invalid: imported.invalid }, { added: 2, invalid: 0 });
  assert.equal((await call('integrations', { venue }, owner)).imported_regulars, 3);
  assert.deepEqual(await call('remove-imported', { venue, source: 'planning_center' }, owner), { removed: 2 });

  // Scheduled sync requires the trigger headers.
  const unauthorized = await handler.fetch(new Request('https://parking-api.example/integrations/sync', { method: 'POST', body: '{}' }));
  assert.equal(unauthorized.status, 401);
  const scheduled = await handler.fetch(new Request('https://parking-api.example/integrations/sync', {
    method: 'POST', headers: { 'x-neon-trigger-invocation-id': 'sync-1' },
    body: JSON.stringify({ version: 1, invocation_id: 'sync-1', trigger: { name: 'parking-integration-sync', type: 'schedule' } }),
  }));
  assert.equal(scheduled.status, 200);

  await call('integration-disconnect', { venue }, owner);
  assert.equal((await call('integrations', { venue }, owner)).planning_center, null);
  assert.ok(pcoCalls.length > 0);
});
