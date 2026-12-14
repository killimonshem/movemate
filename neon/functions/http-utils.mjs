export function corsHeaders(request, { allowAny = false, requestId } = {}) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (requestId) headers['X-Request-Id'] = requestId;
  const { PARKING_ALLOWED_ORIGINS: origins, PARKING_APP_URL: app } = process.env;
  if (allowAny || (!origins && !app)) {
    headers['Access-Control-Allow-Origin'] = '*';
    return headers;
  }
  headers.Vary = 'Origin';
  const origin = request?.headers?.get('origin');
  for (const entry of [...(origins || '').split(','), app]) {
    if (!URL.canParse(entry)) continue;
    const url = new URL(entry);
    if (['http:', 'https:'].includes(url.protocol) && origin === url.origin) {
      headers['Access-Control-Allow-Origin'] = origin;
      break;
    }
  }
  return headers;
}

export async function readJsonBody(request, maxBytes = 1024 * 1024, fail) {
  if (Number(request.headers.get('content-length')) > maxBytes) {
    return fail(413, 'Request payload is too large.');
  }
  const raw = await request.text();
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) return fail(413, 'Request payload is too large.');
  try {
    return JSON.parse(raw);
  } catch {
    return fail(400, 'Invalid request.');
  }
}

function redact(value, ancestors = new Set()) {
  if (typeof value === 'function') return undefined;
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  const result = Array.isArray(value) ? [] : Object.create(null);
  for (const [key, field] of Object.entries(value)) {
    result[key] = /phone|token|secret|password|authorization|credential|api_?key/i.test(key)
      ? '[REDACTED]' : redact(field, ancestors);
  }
  ancestors.delete(value);
  return result;
}

export function logEvent(level, event, fields = {}) {
  const method = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log';
  console[method](JSON.stringify({ ts: new Date().toISOString(), level, event, ...redact(fields) }));
}

export async function checkHealth(pool) {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    await pool.query('select 1 as ok');
    return Response.json({ ok: true, db: 'up', timestamp: new Date().toISOString() }, { status: 200, headers });
  } catch (error) {
    // Connection errors can include the URL or credentials in their message.
    logEvent('error', 'health.database_failed', { code: error?.code });
    return Response.json({ ok: false, db: 'down', timestamp: new Date().toISOString() }, { status: 503, headers });
  }
}

export async function sendTrialLifecycleNotices(pool) {
  const { rows } = await pool.query('select * from public.parking_trials_needing_notice()');
  const { RESEND_API_KEY: key, PARKING_INVITE_FROM: from, PARKING_APP_URL: app } = process.env;
  if (!rows.length || !key || !from || !app) return { checked: rows.length, sent: 0, skipped: rows.length };

  let sent = 0;
  for (const row of rows) {
    const expires = new Date(row.trial_ends_at);
    const endingSoon = row.notice_kind === 'ending_soon';
    const subject = endingSoon ? 'Your MoveMate Parking trial ends soon' : 'Your MoveMate Parking trial has ended';
    const date = expires.toLocaleDateString('en-GB', { dateStyle: 'long', timeZone: 'Europe/London' });
    const link = new URL(app.replace(/\/+$/, '') + '/admin/venues');
    link.searchParams.set('venue', row.venue_id);
    const text = [
      `The ${row.package_tier} trial for ${row.venue_name} ${endingSoon ? 'ends' : 'ended'} on ${date}.`,
      `Review your venue and plan in MoveMate Parking:\n${link.href}`,
    ].join('\n\n');
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + key,
          'Content-Type': 'application/json',
          'Idempotency-Key': `trial/${row.venue_id}/${expires.getTime()}/${row.notice_kind}`,
        },
        body: JSON.stringify({ from, to: row.owner_emails, subject, text }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        logEvent('warn', 'trial.notice_rejected', { venue: row.venue_id, status: response.status });
        continue;
      }
    } catch {
      logEvent('warn', 'trial.notice_unavailable', { venue: row.venue_id });
      continue;
    }
    await pool.query('select public.mark_parking_trial_notified($1,$2)', [row.venue_id, row.notice_kind]);
    sent++;
  }
  return { checked: rows.length, sent, skipped: rows.length - sent };
}
