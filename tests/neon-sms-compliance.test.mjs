import assert from 'node:assert/strict';
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  escapeXml,
  handleTwilioInboundWebhook,
  handleTwilioStatusWebhook,
  twimlMessage,
  verifyTwilioSignature,
  webhookPublicUrl,
} from '../neon/functions/twilio-webhooks.mjs';

const dbUrl = process.env.PARKING_TEST_DATABASE_URL;

function signTwilio(url, params, authToken) {
  let payload = url;
  for (const key of Object.keys(params).sort()) {
    payload += key + String(params[key] ?? '');
  }
  return createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
}

function withEnv(t, overrides) {
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function makeTwilioRequest(url, params, authToken, { signatureOverride, publicUrlOverride } = {}) {
  const body = new URLSearchParams(params).toString();
  const signature = signatureOverride !== undefined
    ? signatureOverride
    : signTwilio(publicUrlOverride || url, params, authToken);
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (signature !== null) headers['X-Twilio-Signature'] = signature;
  return new Request(url, { method: 'POST', headers, body });
}

test('verifyTwilioSignature validates official Twilio HMAC-SHA1 vector and rejects tampering', () => {
  const url = 'https://mycompany.com/myapp.php?foo=1&bar=2';
  const authToken = '12345';
  // Deliberately pass keys out of lexicographical order to verify sorting.
  const params = {
    To: '+18005551212',
    Digits: '1234',
    CallSid: 'CA1234567890ABCDE',
    From: '+14158675310',
    Caller: '+14158675310',
  };
  const expectedSig = 'GvWf1cFY/Q7PnoempGyD5oXAezc=';

  assert.equal(verifyTwilioSignature(url, params, expectedSig, authToken), true);
  assert.equal(verifyTwilioSignature(url, new URLSearchParams(params), expectedSig, authToken), true);

  // Tampered parameter value
  assert.equal(verifyTwilioSignature(url, { ...params, Digits: '9999' }, expectedSig, authToken), false);
  // Extra parameter
  assert.equal(verifyTwilioSignature(url, { ...params, Extra: '1' }, expectedSig, authToken), false);
  // Wrong URL (changed query or scheme)
  assert.equal(verifyTwilioSignature('https://mycompany.com/myapp.php?foo=1&bar=3', params, expectedSig, authToken), false);
  assert.equal(verifyTwilioSignature('http://mycompany.com/myapp.php?foo=1&bar=2', params, expectedSig, authToken), false);
  // Wrong auth token
  assert.equal(verifyTwilioSignature(url, params, expectedSig, 'wrong-token'), false);
  // Invalid base64 / wrong length / empty / non-string
  assert.equal(verifyTwilioSignature(url, params, 'not-valid-base64!!!', authToken), false);
  assert.equal(verifyTwilioSignature(url, params, expectedSig.slice(0, -1), authToken), false);
  assert.equal(verifyTwilioSignature(url, params, '', authToken), false);
  assert.equal(verifyTwilioSignature(url, params, null, authToken), false);
  assert.equal(verifyTwilioSignature('', params, expectedSig, authToken), false);
  assert.equal(verifyTwilioSignature(url, params, expectedSig, ''), false);
});

test('webhookPublicUrl combines PARKING_FUNCTION_URL without double-prefixing', (t) => {
  withEnv(t, { PARKING_FUNCTION_URL: undefined });
  assert.equal(
    webhookPublicUrl(new Request('https://parking-api.example/webhooks/twilio/status?a=1')),
    'https://parking-api.example/webhooks/twilio/status?a=1',
  );

  process.env.PARKING_FUNCTION_URL = 'https://fn.example/movemateparking';
  assert.equal(
    webhookPublicUrl(new Request('https://internal/webhooks/twilio/status')),
    'https://fn.example/movemateparking/webhooks/twilio/status',
  );
  assert.equal(
    webhookPublicUrl(new Request('https://internal/movemateparking/webhooks/twilio/status?x=2')),
    'https://fn.example/movemateparking/webhooks/twilio/status?x=2',
  );
  assert.equal(
    webhookPublicUrl(new Request('https://internal/movemateparking?foo=bar')),
    'https://fn.example/movemateparking?foo=bar',
  );
  // Path sharing a textual prefix must not skip the mount path.
  assert.equal(
    webhookPublicUrl(new Request('https://internal/movemateparking-v2/webhooks/twilio/status')),
    'https://fn.example/movemateparking/movemateparking-v2/webhooks/twilio/status',
  );

  process.env.PARKING_FUNCTION_URL = 'https://fn.example/movemateparking/';
  assert.equal(
    webhookPublicUrl(new Request('https://internal/webhooks/twilio/inbound?retry=1')),
    'https://fn.example/movemateparking/webhooks/twilio/inbound?retry=1',
  );

  process.env.PARKING_FUNCTION_URL = 'https://fn.example';
  assert.equal(
    webhookPublicUrl(new Request('https://internal/webhooks/twilio/status')),
    'https://fn.example/webhooks/twilio/status',
  );
});

test('TwiML generation safely escapes XML special characters', () => {
  assert.equal(
    escapeXml(`A < B & C > D "quoted" 'single'`),
    'A &lt; B &amp; C &gt; D &quot;quoted&quot; &apos;single&apos;',
  );
  assert.equal(
    twimlMessage('See https://example.test/privacy?a=1&b=<tag>'),
    '<?xml version="1.0" encoding="UTF-8"?><Response><Message>See https://example.test/privacy?a=1&amp;b=&lt;tag&gt;</Message></Response>',
  );
});

test('handleTwilioStatusWebhook enforces auth token, signature, required params, and calls DB updater', async (t) => {
  const token = 'test-auth-token-123';
  withEnv(t, {
    TWILIO_AUTH_TOKEN: undefined,
    PARKING_FUNCTION_URL: 'https://fn.example/movemateparking',
  });

  const queries = [];
  const mockPool = {
    async query(sql, values) {
      queries.push({ sql, values });
      return { rows: [{ update_parking_sms_delivery: true }] };
    },
  };

  // Missing TWILIO_AUTH_TOKEN -> 503
  const missingTokenRes = await handleTwilioStatusWebhook(
    mockPool,
    makeTwilioRequest('https://internal/webhooks/twilio/status', { MessageSid: 'SM1', MessageStatus: 'delivered' }, token),
  );
  assert.equal(missingTokenRes.status, 503);

  process.env.TWILIO_AUTH_TOKEN = token;

  // Invalid signature -> 403
  const badSigRes = await handleTwilioStatusWebhook(
    mockPool,
    makeTwilioRequest('https://internal/webhooks/twilio/status', { MessageSid: 'SM1', MessageStatus: 'delivered' }, token, {
      signatureOverride: 'invalid-signature',
    }),
  );
  assert.equal(badSigRes.status, 403);

  // Missing MessageStatus -> 400
  const publicUrl = 'https://fn.example/movemateparking/webhooks/twilio/status';
  const missingFieldRes = await handleTwilioStatusWebhook(
    mockPool,
    makeTwilioRequest('https://internal/webhooks/twilio/status', { MessageSid: 'SM1' }, token, {
      publicUrlOverride: publicUrl,
    }),
  );
  assert.equal(missingFieldRes.status, 400);

  // Valid delivered callback -> 204 and DB call with null errorCode
  const deliveredRes = await handleTwilioStatusWebhook(
    mockPool,
    makeTwilioRequest('https://internal/webhooks/twilio/status', {
      MessageSid: 'SM123',
      MessageStatus: 'delivered',
    }, token, { publicUrlOverride: publicUrl }),
  );
  assert.equal(deliveredRes.status, 204);
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0].values, ['SM123', 'delivered', null]);

  // Valid undelivered callback with ErrorCode -> 204
  const failedRes = await handleTwilioStatusWebhook(
    mockPool,
    makeTwilioRequest('https://internal/webhooks/twilio/status', {
      MessageSid: 'SM124',
      MessageStatus: 'undelivered',
      ErrorCode: '30005',
    }, token, { publicUrlOverride: publicUrl }),
  );
  assert.equal(failedRes.status, 204);
  assert.deepEqual(queries[1].values, ['SM124', 'undelivered', '30005']);
});

test('handleTwilioInboundWebhook handles STOP, START, HELP, and unknown keywords with XML escaping', async (t) => {
  const token = 'inbound-secret-token';
  const url = 'https://parking-api.example/webhooks/twilio/inbound';
  withEnv(t, {
    TWILIO_AUTH_TOKEN: token,
    PARKING_FUNCTION_URL: undefined,
    PARKING_APP_URL: 'https://parking.example/sub?x=1&y=2',
  });

  const queries = [];
  const mockPool = {
    async query(sql, values) {
      queries.push({ sql, values });
      return { rows: [] };
    },
  };

  // Invalid signature -> 403
  const badSig = await handleTwilioInboundWebhook(
    mockPool,
    makeTwilioRequest(url, { From: '+447700900111', Body: 'STOP' }, token, { signatureOverride: 'bad' }),
  );
  assert.equal(badSig.status, 403);

  // STOP keywords (including lowercase + trailing text + QUIT)
  for (const bodyText of ['stop', 'STOP please', 'QUIT', 'unsubscribe']) {
    const res = await handleTwilioInboundWebhook(
      mockPool,
      makeTwilioRequest(url, { From: '+447700900111', Body: bodyText }, token),
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/xml/i);
    const xml = await res.text();
    assert.match(xml, /<Response><Message>.*START.*<\/Message><\/Response>/);
  }
  assert.equal(queries.length, 4);
  for (const call of queries) {
    assert.match(call.sql, /record_parking_sms_optout\(\$1, true, 'twilio_stop'\)/);
    assert.deepEqual(call.values, ['+447700900111']);
  }

  // START keywords
  const startRes = await handleTwilioInboundWebhook(
    mockPool,
    makeTwilioRequest(url, { From: '+447700900111', Body: '  unstop  ' }, token),
  );
  assert.equal(startRes.status, 200);
  assert.match(await startRes.text(), /<Response><Message>.*opted back in.*<\/Message><\/Response>/i);
  assert.match(queries[4].sql, /record_parking_sms_optout\(\$1, false, 'twilio_start'\)/);

  // HELP keyword with special chars in PARKING_APP_URL -> XML escaped
  const helpRes = await handleTwilioInboundWebhook(
    mockPool,
    makeTwilioRequest(url, { From: '+447700900111', Body: 'help' }, token),
  );
  assert.equal(helpRes.status, 200);
  const helpXml = await helpRes.text();
  assert.match(helpXml, /https:\/\/parking\.example\/sub\?x=1&amp;y=2\/parking\/privacy/);
  assert.equal(queries.length, 5, 'HELP does not write to opt-out table');

  // HELP fallback when PARKING_APP_URL is unset
  delete process.env.PARKING_APP_URL;
  const helpFallbackRes = await handleTwilioInboundWebhook(
    mockPool,
    makeTwilioRequest(url, { From: '+447700900111', Body: 'INFO' }, token),
  );
  assert.equal(helpFallbackRes.status, 200);
  assert.match(await helpFallbackRes.text(), /\/parking\/privacy/);

  // Unknown text -> polite automated no-reply mentioning STOP and HELP
  const unknownRes = await handleTwilioInboundWebhook(
    mockPool,
    makeTwilioRequest(url, { From: '+447700900111', Body: 'Thanks, moving now!' }, token),
  );
  assert.equal(unknownRes.status, 200);
  const unknownXml = await unknownRes.text();
  assert.match(unknownXml, /STOP/);
  assert.match(unknownXml, /HELP/);
});

test('SMS quotas, delivery status callbacks, opt-out compliance, and usage access control', {
  skip: dbUrl ? false : 'Set PARKING_TEST_DATABASE_URL to a disposable Postgres database with the Neon migrations (001-009) applied.',
}, async (t) => {
  const [{ exportJWK, generateKeyPair, SignJWT }, { default: pg }, { createParkingHandler }] = await Promise.all([
    import('jose'),
    import('pg'),
    import('../neon/functions/parking.mjs'),
  ]);
  const pool = new pg.Pool({ connectionString: dbUrl });
  t.after(() => pool.end());

  const origin = 'https://neon-auth.example';
  const authToken = 'twilio-integration-token';
  withEnv(t, {
    NEON_AUTH_BASE_URL: origin + '/neondb/auth',
    NEON_AUTH_JWKS_URL: origin + '/neondb/auth/.well-known/jwks.json',
    PARKING_APP_URL: 'https://parking.example',
    PARKING_FUNCTION_URL: undefined,
    TWILIO_ACCOUNT_SID: 'ACtest',
    TWILIO_AUTH_TOKEN: authToken,
    TWILIO_FROM_NUMBER: '+447700900000',
  });

  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'EdDSA', use: 'sig' };
  let sidCounter = 0;
  const sentMessages = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const hostname = new URL(url).hostname;
    if (hostname === 'neon-auth.example') return Response.json({ keys: [jwk] });
    if (hostname === 'api.twilio.com') {
      sidCounter += 1;
      const sid = `SMcompliance${sidCounter}_${randomUUID().slice(0, 8)}`;
      sentMessages.push({ sid, ...Object.fromEntries(options.body) });
      return Response.json({ sid });
    }
    throw new Error('Unexpected fetch: ' + url);
  });

  const handler = createParkingHandler(pool);
  const makeToken = (id, email) => new SignJWT({ email, emailVerified: true, banned: false })
    .setProtectedHeader({ alg: 'EdDSA', kid: 'test-key' })
    .setSubject(id).setIssuer(origin).setAudience(origin)
    .setIssuedAt().setExpirationTime('15m').sign(privateKey);

  async function call(action, values = {}, bearer, status = 200) {
    const response = await handler.fetch(new Request('https://parking-api.example/', {
      method: 'POST',
      body: JSON.stringify({ ...values, action }),
      headers: bearer ? { Authorization: 'Bearer ' + bearer } : {},
    }));
    const result = await response.json();
    assert.equal(response.status, status, action + ': ' + JSON.stringify(result));
    return result;
  }

  // Verify updated plan limits include monthly_sms while preserving all 003 keys.
  const { rows: [planLimitsRow] } = await pool.query(`
    select
      public.parking_plan_limits('starter') as starter,
      public.parking_plan_limits('venue') as venue,
      public.parking_plan_limits('group') as grp
  `);
  assert.equal(planLimitsRow.starter.monthly_sms, 300);
  assert.equal(planLimitsRow.starter.max_areas, 3);
  assert.equal(planLimitsRow.venue.monthly_sms, 2000);
  assert.equal(planLimitsRow.venue.bulk_messages, true);
  assert.equal(planLimitsRow.grp.monthly_sms, 10000);
  assert.equal(planLimitsRow.grp.confirmation_sms, true);

  const ownerId = 'owner-' + randomUUID();
  const otherId = 'other-' + randomUUID();
  const owner = await makeToken(ownerId, ownerId + '@example.com');

  const venue = await call('publish', {
    draftId: randomUUID(),
    settings: {
      name: 'Quota Test Venue',
      visit_expiry: 'duration',
      allow_saved_details: true,
      allow_driver_move_requests: true,
      package_tier: 'venue',
    },
    areas: [{ name: 'North Lot' }],
  }, owner);
  const { areas: [{ id: area }] } = await call('venue', { venue }, owner);

  // Configure venue plan + monthly_sms override of 2.
  await pool.query("select public.set_parking_venue_plan($1, 'venue', 'active')", [venue]);
  const { rows: [overrideRow] } = await pool.query(
    `update public.parking_venues
     set limit_overrides = public.parking_clean_limit_overrides('{"monthly_sms": 2, "bogus": 99}'::jsonb)
     where id = $1
     returning limit_overrides`,
    [venue],
  );
  assert.deepEqual(overrideRow.limit_overrides, { monthly_sms: 2 });

  const suffix = String(randomInt(100000)).padStart(6, '0');
  const phone1 = '+447701' + suffix;
  const phone2 = '+447702' + suffix;
  const phone3 = '+447703' + suffix;

  await call('register', { venue, area, plate: 'QT11 AAA', phone: phone1, consent: true, save: true });
  await call('register', { venue, area, plate: 'QT22 BBB', phone: phone2, consent: true, save: true });
  await call('register', { venue, area, plate: 'QT33 CCC', phone: phone3, consent: true, save: false });

  const activeVisits = await call('registrations', { venue, category: 'active' }, owner);
  const visitByPlate = Object.fromEntries(activeVisits.map((v) => [v.plate, v]));

  // 2 sends succeed, 3rd raises 429 / P0429.
  await call('move', { venue, visit: visitByPlate.QT11AAA.id }, owner);
  const firstSid = sentMessages.at(-1).sid;
  await call('move', { venue, visit: visitByPlate.QT22BBB.id }, owner);

  const overQuota = await call('move', { venue, visit: visitByPlate.QT33CCC.id }, owner, 429);
  assert.equal(overQuota.code, 'P0429');
  assert.match(overQuota.error, /Monthly SMS limit \(2 messages\) reached/);

  // Delivery webhook marking 1st send undelivered sets status='failed' and frees 1 quota slot.
  const statusUrl = 'https://parking-api.example/webhooks/twilio/status';
  const undeliveredRes = await handleTwilioStatusWebhook(
    pool,
    makeTwilioRequest(statusUrl, {
      MessageSid: firstSid,
      MessageStatus: 'undelivered',
      ErrorCode: '30005',
    }, authToken),
  );
  assert.equal(undeliveredRes.status, 204);

  const { rows: [failedMove] } = await pool.query(
    'select status, delivery_status, delivery_error_code, delivered_at from public.parking_move_requests where provider_id = $1',
    [firstSid],
  );
  assert.deepEqual(failedMove, {
    status: 'failed',
    delivery_status: 'undelivered',
    delivery_error_code: '30005',
    delivered_at: null,
  });

  const { rows: [{ usage: afterFailure }] } = await pool.query(
    'select public.parking_venue_sms_usage($1) as usage',
    [venue],
  );
  assert.equal(afterFailure.used, 1);
  assert.equal(afterFailure.monthly_limit, 2);
  assert.equal(afterFailure.remaining, 1);
  assert.ok(afterFailure.month_start);

  // Now the 3rd send succeeds, and a delivered callback records delivered_at.
  await call('move', { venue, visit: visitByPlate.QT33CCC.id }, owner);
  const thirdSid = sentMessages.at(-1).sid;
  const deliveredRes = await handleTwilioStatusWebhook(
    pool,
    makeTwilioRequest(statusUrl, { MessageSid: thirdSid, MessageStatus: 'delivered' }, authToken),
  );
  assert.equal(deliveredRes.status, 204);
  const { rows: [deliveredMove] } = await pool.query(
    'select status, delivery_status, delivery_error_code, delivered_at from public.parking_move_requests where provider_id = $1',
    [thirdSid],
  );
  assert.equal(deliveredMove.status, 'accepted');
  assert.equal(deliveredMove.delivery_status, 'delivered');
  assert.equal(deliveredMove.delivery_error_code, null);
  assert.ok(deliveredMove.delivered_at);

  // Bulk move quota enforcement: raise limit to 3 (2 used, 1 remaining) with 3 active distinct phones -> rejects with 429 and inserts 0 rows.
  await pool.query(
    `update public.parking_venues set limit_overrides = '{"monthly_sms": 3}'::jsonb where id = $1`,
    [venue],
  );
  const { rows: [{ count: beforeBulkCount }] } = await pool.query(
    'select count(*)::int as count from public.parking_move_requests where venue_id = $1',
    [venue],
  );
  const bulkOver = await call('bulk-move', { venue, message: 'Please move at {area}' }, owner, 429);
  assert.equal(bulkOver.code, 'P0429');
  const { rows: [{ count: afterBulkCount }] } = await pool.query(
    'select count(*)::int as count from public.parking_move_requests where venue_id = $1',
    [venue],
  );
  assert.equal(afterBulkCount, beforeBulkCount, 'rejected bulk move must not insert partial rows');

  // Inbound STOP webhook scrubs saved vehicle & active visit phone, blocks moves, and skips phone in bulk move.
  const inboundUrl = 'https://parking-api.example/webhooks/twilio/inbound';
  const stopRes1 = await handleTwilioInboundWebhook(
    pool,
    makeTwilioRequest(inboundUrl, { From: phone1, Body: 'STOP' }, authToken),
  );
  assert.equal(stopRes1.status, 200);
  assert.match(await stopRes1.text(), /START/);

  const { rows: [optState] } = await pool.query(
    `select
       public.parking_sms_is_opted_out($1) as opted_out,
       (select count(*)::int from public.parking_saved_vehicles where phone = $1) as saved_count,
       (select count(*)::int from public.parking_visits where phone = $1) as visit_phone_count`,
    [phone1],
  );
  assert.deepEqual(optState, { opted_out: true, saved_count: 0, visit_phone_count: 0 });

  // Also opt out phone2, then re-register a visit + saved vehicle for phone1 while opted out to verify SQL-level opt-out blocks.
  await handleTwilioInboundWebhook(pool, makeTwilioRequest(inboundUrl, { From: phone2, Body: 'QUIT' }, authToken));
  await pool.query(
    `update public.parking_venues set limit_overrides = '{"monthly_sms": 10}'::jsonb where id = $1`,
    [venue],
  );
  await call('register', { venue, area, plate: 'OP11 OUT', phone: phone1, consent: true, save: true });
  const optedOutVisits = await call('registrations', { venue, category: 'active', plate: 'OP11OUT' }, owner);
  const optedOutVisit = optedOutVisits[0];

  // Staff move and saved move reject opted-out phone with 400 / 22023.
  const staffBlocked = await call('move', { venue, visit: optedOutVisit.id }, owner, 400);
  assert.equal(staffBlocked.code, '22023');
  assert.match(staffBlocked.error, /opted out/i);

  const savedBlocked = await call('move-saved', { venue, plate: 'OP11OUT' }, owner, 400);
  assert.equal(savedBlocked.code, '22023');
  assert.match(savedBlocked.error, /opted out/i);

  // Driver move returns outcome='opted_out' and still logs anti-enumeration attempt.
  const { rows: [{ attempts: attemptsBefore }] } = await pool.query(
    'select count(*)::int as attempts from public.parking_driver_move_attempts where venue_id = $1',
    [venue],
  );
  const { rows: [driverRes] } = await pool.query(
    'select * from public.reserve_parking_driver_move($1, $2)',
    [venue, 'OP11OUT'],
  );
  assert.equal(driverRes.outcome, 'opted_out');
  assert.equal(driverRes.request_id, null);
  const { rows: [{ attempts: attemptsAfter }] } = await pool.query(
    'select count(*)::int as attempts from public.parking_driver_move_attempts where venue_id = $1',
    [venue],
  );
  assert.equal(attemptsAfter, attemptsBefore + 1, 'opted-out driver lookup must still log attempt');

  // Bulk move skips opted-out phone1 (OP11OUT) and only sends to non-opted-out phone3 (QT33CCC).
  const bulkFiltered = await call('bulk-move', { venue, message: 'Closing {area}' }, owner);
  assert.deepEqual(bulkFiltered, { ok: true, total: 1, sent: 1, failed: 0 });
  assert.equal(sentMessages.at(-1).To, phone3);

  // Inbound START re-enables SMS for phone1.
  const startRes = await handleTwilioInboundWebhook(
    pool,
    makeTwilioRequest(inboundUrl, { From: phone1, Body: 'START' }, authToken),
  );
  assert.equal(startRes.status, 200);
  const { rows: [{ opted_out: afterStart }] } = await pool.query(
    'select public.parking_sms_is_opted_out($1) as opted_out',
    [phone1],
  );
  assert.equal(afterStart, false);
  await call('move', { venue, visit: optedOutVisit.id }, owner);
  assert.equal(sentMessages.at(-1).To, phone1);

  // parking_venue_sms_usage enforces parking_has_access when called as movemate_parking_web.
  async function queryUsageAsWeb(userId) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role movemate_parking_web');
      await client.query("select set_config('movemate.user_id', $1, true)", [userId || '']);
      const { rows: [{ usage }] } = await client.query('select public.parking_venue_sms_usage($1) as usage', [venue]);
      await client.query('commit');
      return usage;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  const ownerUsage = await queryUsageAsWeb(ownerId);
  assert.equal(ownerUsage.monthly_limit, 10);
  assert.ok(ownerUsage.used >= 4);

  await assert.rejects(
    () => queryUsageAsWeb(otherId),
    (err) => err.code === '42501' && /Venue access denied/i.test(err.message),
  );
  await assert.rejects(
    () => queryUsageAsWeb(''),
    (err) => err.code === '42501' && /Venue access denied/i.test(err.message),
  );
});
