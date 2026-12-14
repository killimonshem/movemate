import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { beforeEach, describe, test } from 'node:test';
import { checkHealth, corsHeaders, logEvent, readJsonBody, sendTrialLifecycleNotices } from '../neon/functions/http-utils.mjs';
import { createParkingHandler } from '../neon/functions/parking.mjs';

function setEnv(t, variables) {
  const original = {};
  for (const [key, value] of Object.entries(variables)) {
    original[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('CORS accepts configured origins, varies denied requests and supports public requests', t => {
  setEnv(t, { PARKING_ALLOWED_ORIGINS: 'bad URL, https://admin.example', PARKING_APP_URL: 'https://app.example/base' });
  const request = origin => new Request('https://api.example', { headers: { origin } });
  for (const origin of ['https://admin.example', 'https://app.example']) {
    const headers = corsHeaders(request(origin), { requestId: 'request-42' });
    assert.equal(headers['Access-Control-Allow-Origin'], origin);
    assert.equal(headers.Vary, 'Origin');
    assert.equal(headers['X-Request-Id'], 'request-42');
    assert.equal(headers['Cache-Control'], 'no-store');
    assert.equal(headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(headers['Referrer-Policy'], 'no-referrer');
  }
  for (const req of [request('https://admin.example.invalid'), new Request('https://api.example')]) {
    assert.equal(corsHeaders(req)['Access-Control-Allow-Origin'], undefined);
    assert.equal(corsHeaders(req).Vary, 'Origin');
  }
  assert.equal(corsHeaders(request('https://other.example'), { allowAny: true })['Access-Control-Allow-Origin'], '*');
  delete process.env.PARKING_ALLOWED_ORIGINS;
  delete process.env.PARKING_APP_URL;
  assert.equal(corsHeaders()['Access-Control-Allow-Origin'], '*');
});

test('JSON reads enforce declared and actual UTF-8 byte lengths and reject malformed input', async () => {
  const body = (raw, headers) => new Request('https://api.example', { method: 'POST', body: raw, headers });
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  assert.deepEqual(await readJsonBody(body('{"a":1}'), undefined, fail), { a: 1 });
  const declared = body('{}', { 'content-length': '20' });
  await assert.rejects(readJsonBody(declared, 5, fail), { status: 413, message: 'Request payload is too large.' });
  assert.equal(declared.bodyUsed, false);
  await assert.rejects(readJsonBody(body('"🎉"'), 5, fail), { status: 413, message: 'Request payload is too large.' });
  await assert.rejects(readJsonBody(body('{'), 5, fail), { status: 400, message: 'Invalid request.' });
});

test('structured logs recursively redact secrets and safely serialize cycles', t => {
  const logger = t.mock.method(console, 'warn', () => {});
  const fields = { nested: [{ phone: '123', TOKEN: 'abc', secretKey: 'x', authorization: 'y', apiKey: 'z', safe: 42 }] };
  fields.circular = fields;
  logEvent('warn', 'parking.test', fields);
  const [line] = logger.mock.calls[0].arguments;
  assert.equal(line.includes('\n'), false);
  const record = JSON.parse(line);
  assert.equal(record.event, 'parking.test');
  assert.equal(record.level, 'warn');
  assert.ok(Date.parse(record.ts));
  assert.deepEqual(record.nested, [{
    phone: '[REDACTED]', TOKEN: '[REDACTED]', secretKey: '[REDACTED]', authorization: '[REDACTED]', apiKey: '[REDACTED]', safe: 42,
  }]);
  assert.equal(record.circular, '[Circular]');
});

test('database failures yield 503 without exposing connection details', async t => {
  const logger = t.mock.method(console, 'error', () => {});
  const res = await checkHealth({ query() { throw new Error('private connection details'); } });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const health = await res.json();
  assert.deepEqual({ ok: health.ok, db: health.db }, { ok: false, db: 'down' });
  assert.ok(Date.parse(health.timestamp));
  assert.equal(logger.mock.callCount(), 1);
  assert.doesNotMatch(logger.mock.calls[0].arguments[0], /private connection details/);
});

describe('DVLA vehicle enquiry', () => {
  const require = createRequire(import.meta.url);
  let handler, upstream;
  beforeEach(t => {
    setEnv(t, { DVLA_API_KEY: 'test-only', PARKING_ALLOWED_ORIGINS: undefined, PARKING_APP_URL: undefined });
    require('node-fetch');
    upstream = t.mock.method(require.cache[require.resolve('node-fetch')], 'exports', async () => Response.json({ make: 'FORD' }));
    delete require.cache[require.resolve('../api/vehicle-enquiry.js')];
    handler = require('../api/vehicle-enquiry.js');
    handler.resetStateForTest();
  });
  async function call(plate = 'AB12 CDE', ip = '192.0.2.10', origin) {
    const res = {
      headers: {}, setHeader(key, value) { this.headers[key] = value; },
      status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; },
    };
    await handler({ method: 'POST', headers: { 'x-forwarded-for': ip, origin }, body: { registrationNumber: plate } }, res);
    return res;
  }

  test('caches 200 responses by normalized plate for ten minutes', async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    assert.equal((await call()).code, 200);
    now += 599_999;
    assert.deepEqual((await call('ab12cde')).body, { make: 'FORD' });
    assert.equal(upstream.mock.callCount(), 1);
    now++;
    assert.equal((await call()).code, 200);
    assert.equal(upstream.mock.callCount(), 2);
  });

  test('caches 404 for one minute and retries upstream server errors', async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    upstream.mock.mockImplementation(() => new Response('Unknown vehicle', { status: 404 }));
    assert.equal((await call()).code, 404);
    now += 59_999;
    assert.deepEqual((await call()).body, { message: 'Unknown vehicle' });
    assert.equal(upstream.mock.callCount(), 1);
    now++;
    upstream.mock.mockImplementation(() => new Response(null, { status: 503 }));
    assert.equal((await call()).code, 503);
    assert.equal((await call()).code, 503);
    assert.equal(upstream.mock.callCount(), 3);
  });

  test('evicts the oldest plate when the cache reaches 500 entries', async () => {
    for (let i = 0; i <= 500; i++) assert.equal((await call(String(i), String(i))).code, 200);
    await call('1');
    assert.equal(upstream.mock.callCount(), 501);
    await call('0');
    assert.equal(upstream.mock.callCount(), 502);
  });

  test('limits each IP to 30 requests in a sliding minute and returns Retry-After', async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    for (let i = 0; i < 30; i++) {
      assert.equal((await call('AB', '192.0.2.1, 192.0.2.' + i)).code, 200);
      now += 1000;
    }
    const limited = await call('AB', '192.0.2.1');
    assert.equal(limited.code, 429);
    assert.equal(limited.headers['Retry-After'], '30');
    assert.equal((await call('AB', '192.0.2.2')).code, 200);
    now += 30_000;
    assert.equal((await call('AB', '192.0.2.1')).code, 200);
    assert.equal((await call('AB', '192.0.2.1')).code, 429);
  });

  test('filters CORS origins and sets security headers on invalid plate errors', async () => {
    assert.equal((await call('!')).headers['Access-Control-Allow-Origin'], '*');
    process.env.PARKING_ALLOWED_ORIGINS = 'https://admin.example';
    process.env.PARKING_APP_URL = 'https://app.example/parking';
    for (const origin of ['https://admin.example', 'https://app.example', 'https://other.example']) {
      const res = await call('!', undefined, origin);
      assert.equal(res.code, 400);
      assert.deepEqual(res.body, { message: 'Invalid registration number format' });
      assert.equal(res.headers.Vary, 'Origin');
      assert.equal(res.headers['Access-Control-Allow-Origin'], origin === 'https://other.example' ? undefined : origin);
      assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
      assert.equal(res.headers['Cache-Control'], 'no-store');
    }
    assert.equal(upstream.mock.callCount(), 0);
  });

  test('aborts the upstream request after ten seconds and returns 504', async t => {
    let expire, timeout;
    t.mock.method(globalThis, 'setTimeout', (callback, delay) => { expire = callback; timeout = delay; });
    upstream.mock.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const response = call();
    assert.equal(timeout, 10_000);
    expire();
    assert.equal((await response).code, 504);
  });
});

const database = process.env.PARKING_TEST_DATABASE_URL;
const integration = { skip: database ? false : 'Set PARKING_TEST_DATABASE_URL to a disposable migrated Postgres database.' };

test('health reports the database is up', integration, async t => {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: database });
  t.after(() => pool.end());
  const res = await checkHealth(pool);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.db, 'up');
  assert.ok(Date.parse(data.timestamp));
});

test('trial owners receive one ending-soon email and one lapsed email after expiry', integration, async t => {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: database });
  await client.connect();
  t.after(async () => { try { await client.query('rollback'); } finally { await client.end(); } });
  await client.query('begin isolation level repeatable read');
  const id = randomUUID();
  const email = id + '@example.test';
  await client.query(`insert into public.parking_venues
    (id, created_by, draft_id, name, visit_expiry, subscription_status, trial_ends_at)
    values ($1, 'test', $1, 'Test Church', 'duration', 'trial', now() + interval '2 days')`, [id]);
  await client.query(`insert into public.parking_members (venue_id, user_id, email, role)
    values ($1, 'owner1', $2, 'owner'), ($1, 'owner2', $2, 'owner'), ($1, 'staff', 'staff@example.test', 'staff')`, [id, email]);
  setEnv(t, { RESEND_API_KEY: undefined, PARKING_INVITE_FROM: 'parking@example.test', PARKING_APP_URL: 'https://app.example/' });
  const emails = [];
  const provider = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const mail = JSON.parse(options.body);
    if (!mail.to.includes(email)) return new Response(null, { status: 503 });
    emails.push({ url, mail, options });
    return Response.json({ id: 'test' });
  });
  const skipped = await sendTrialLifecycleNotices(client);
  assert.ok(skipped.checked >= 1);
  assert.equal(skipped.checked, skipped.skipped);
  assert.equal(provider.mock.callCount(), 0);
  process.env.RESEND_API_KEY = 'test-only';
  assert.equal((await sendTrialLifecycleNotices(client)).sent, 1);
  assert.equal((await sendTrialLifecycleNotices(client)).sent, 0);
  await client.query("update public.parking_venues set trial_ends_at = now() - interval '1 day' where id = $1", [id]);
  assert.equal((await sendTrialLifecycleNotices(client)).sent, 1);
  assert.equal((await sendTrialLifecycleNotices(client)).sent, 0);
  assert.equal(emails.length, 2);
  assert.match(emails[0].mail.subject, /ends soon/);
  assert.match(emails[1].mail.subject, /has ended/);
  for (const { url, mail, options } of emails) {
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(options.method, 'POST');
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(mail.to, [email]);
    assert.ok(mail.text.includes('https://app.example/admin/venues?venue=' + id));
  }
});

test('createParkingHandler routes /health, webhook paths, request IDs, and enforces 1MB payload cap', async t => {
  setEnv(t, {
    STRIPE_WEBHOOK_SECRET: undefined,
    TWILIO_AUTH_TOKEN: undefined,
    PARKING_APP_URL: 'https://app.example',
    PARKING_ALLOWED_ORIGINS: undefined,
  });
  const mockPool = {
    async query(sql) {
      if (/select 1 as ok/i.test(sql)) return { rows: [{ ok: 1 }] };
      throw new Error('Unexpected query: ' + sql);
    },
  };
  const handler = createParkingHandler(mockPool, null);

  const health = await handler.fetch(new Request('https://fn.example/health'));
  assert.equal(health.status, 200);
  assert.ok(health.headers.get('x-request-id'));
  assert.equal((await health.json()).db, 'up');

  const stripe = await handler.fetch(new Request('https://fn.example/webhooks/stripe', { method: 'POST', body: '{}' }));
  assert.equal(stripe.status, 503);

  const twilioStatus = await handler.fetch(new Request('https://fn.example/webhooks/twilio/status', { method: 'POST', body: '' }));
  assert.equal(twilioStatus.status, 503);

  const twilioInbound = await handler.fetch(new Request('https://fn.example/webhooks/twilio/inbound', { method: 'POST', body: '' }));
  assert.equal(twilioInbound.status, 503);

  const oversized = await handler.fetch(new Request('https://fn.example/', {
    method: 'POST',
    headers: { origin: 'https://app.example' },
    body: JSON.stringify({ action: 'resolve', padding: 'x'.repeat(1024 * 1024 + 32) }),
  }));
  assert.equal(oversized.status, 413);
  assert.equal(oversized.headers.get('access-control-allow-origin'), 'https://app.example');
  assert.ok(oversized.headers.get('x-request-id'));
});
