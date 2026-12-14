import { randomUUID } from 'node:crypto';

function sendTwilio(path, params) {
  const { TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: token } = process.env;
  if (!account || !token) throw new Error('Twilio credentials unavailable');
  return fetch(path.replace('{account}', account), {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(account + ':' + token).toString('base64') },
    body: params,
    signal: AbortSignal.timeout(15000),
  });
}

export async function dispatchTwilioSms(to, body) {
  const service = process.env.TWILIO_MESSAGING_SERVICE_SID;
  const sender = process.env.TWILIO_FROM_NUMBER || process.env.TWILIO_PHONE_NUMBER;
  let status = 'failed';
  let providerId = null;
  try {
    if (service || sender) {
      const params = new URLSearchParams({ To: to, Body: body });
      params.set(service ? 'MessagingServiceSid' : 'From', service || sender);
      const fnUrl = process.env.PARKING_FUNCTION_URL?.trim().replace(/\/+$/, '');
      if (fnUrl) params.set('StatusCallback', fnUrl + '/webhooks/twilio/status');
      const response = await sendTwilio('https://api.twilio.com/2010-04-01/Accounts/{account}/Messages.json', params);
      if (response.ok) {
        status = 'accepted';
        const result = await response.json().catch(() => ({}));
        providerId = result.sid || null;
      }
    }
  } catch (error) {
    console.error('Move request provider error', error.name);
  }
  return { status, providerId };
}

async function recordAndDispatchMove(pool, request, fail) {
  const { status, providerId } = await dispatchTwilioSms(request.phone, request.message);
  await pool.query(
    'update public.parking_move_requests set status=$1, provider_id=$2 where id=$3',
    [status, providerId, request.request_id],
  );
  if (status !== 'accepted') fail(502, 'The SMS provider could not accept the request.');
  return { ok: true };
}

export async function sendMove(pool, actor, { venue, visit }, fail) {
  const { rows: [request] } = await pool.query(
    'select * from public.reserve_parking_move_request($1,$2,$3)', [actor, venue, visit],
  );
  return recordAndDispatchMove(pool, request, fail);
}

export async function sendDriverMove(pool, { venue, plate }, fail) {
  const { rows: [request] } = await pool.query(
    'select * from public.reserve_parking_driver_move($1,$2)', [venue, plate],
  );
  if (request.outcome === 'not_found') {
    fail(404, 'No active visit was found for that vehicle at this venue. Please ask venue staff for help.');
  }
  if (request.outcome === 'cooldown') fail(409, 'This driver was already notified in the last two minutes.');
  if (request.outcome === 'opted_out') {
    fail(400, 'This driver has opted out of text messages. Please ask venue staff for help.');
  }
  return recordAndDispatchMove(pool, request, fail);
}

export async function sendSavedMove(pool, actor, { venue, plate }, fail) {
  const { rows: [request] } = await pool.query(
    'select * from public.reserve_parking_saved_move($1,$2,$3)', [actor, venue, plate],
  );
  return recordAndDispatchMove(pool, request, fail);
}

export async function sendBulkMove(pool, actor, { venue, area, message, visits }, fail) {
  if (visits !== undefined && (!Array.isArray(visits) || visits.length < 1 || visits.length > 500 ||
      !visits.every((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)))) {
    fail(400, 'Choose between 1 and 500 vehicles.');
  }
  const { rows } = await pool.query(
    'select * from public.reserve_parking_bulk_move($1,$2,$3,$4,$5::uuid[])',
    [actor, venue, area || null, message, visits || null],
  );
  if (!rows.length) {
    return { ok: true, total: 0, sent: 0, failed: 0 };
  }
  let sent = 0;
  let failed = 0;
  let next = 0;
  // Send in parallel batches so large car parks finish well inside the function timeout.
  async function worker() {
    while (next < rows.length) {
      const request = rows[next];
      next += 1;
      const { status, providerId } = await dispatchTwilioSms(request.phone, request.message);
      await pool.query(
        'update public.parking_move_requests set status=$1, provider_id=$2 where id=$3',
        [status, providerId, request.request_id],
      );
      if (status === 'accepted') sent += 1;
      else failed += 1;
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, rows.length) }, worker));
  if (sent === 0 && failed > 0) {
    fail(502, 'The SMS provider could not accept the bulk message.');
  }
  return { ok: true, total: rows.length, sent, failed };
}

export async function maybeSendConfirmationSms(pool, { venue, plate, phone }) {
  try {
    const { rows: [row] } = await pool.query(
      `select name, send_confirmation_sms and coalesce((public.parking_venue_limits(id)->>'confirmation_sms')::boolean, false) as enabled
       from public.parking_venues where id=$1`,
      [venue],
    );
    if (!row?.enabled || !phone) return false;
    const { rows: [opt] } = await pool.query('select public.parking_sms_is_opted_out($1) as opted_out', [phone]);
    if (opt?.opted_out) return false;
    await pool.query('select public.parking_check_sms_quota($1, 1)', [venue]);
    const cleanPlate = String(plate || '').replace(/\s+/g, '').toUpperCase();
    const { status } = await dispatchTwilioSms(
      phone,
      `MoveMate: Vehicle ${cleanPlate} is registered at ${row.name}. Staff can text you if it needs to move.`,
    );
    return status === 'accepted';
  } catch {
    return false;
  }
}

export async function sendInvite(pool, actor, { venue, email, role = 'staff' }, fail) {
  if (!['owner', 'staff'].includes(role)) fail(400, 'Choose staff or owner access.');
  const { RESEND_API_KEY: key, PARKING_INVITE_FROM: sender, PARKING_APP_URL: origin } = process.env;
  if (!key || !sender || !origin) fail(503, 'Invitation email is unavailable.');
  if (typeof email !== 'string') fail(400, 'Enter an email address.');
  const token = randomUUID();
  const url = new URL('/admin/venues', origin);
  url.searchParams.set('invite', token);
  const recipient = email.trim().toLowerCase();
  await pool.query('select public.create_parking_invite($1,$2,$3,$4,$5)', [actor, venue, recipient, token, role]);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: sender, to: [recipient], subject: role === 'owner' ? 'Your MoveMate owner invitation' : 'Your MoveMate staff invitation',
      text: 'A venue owner invited you to manage parking in MoveMate. Open this link and sign in with this email within seven days.\n\n' + url,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) fail(502, 'Email could not be sent. You can revoke or resend the invitation.');
  return { ok: true };
}

export async function verifyDeletion(pool, { phone, code, action }, fail) {
  const service = process.env.TWILIO_VERIFY_SERVICE_SID;
  if (!service) fail(503, 'Phone verification is unavailable.');
  const checking = action === 'deletion-confirm';
  if (typeof phone !== 'string' || !/^\+447[0-9]{9}$/.test(phone) ||
      (checking && (typeof code !== 'string' || !/^\d{4,10}$/.test(code)))) {
    fail(400, 'Enter a valid UK mobile number and verification code when prompted.');
  }
  if (!checking) await pool.query('select public.reserve_parking_verification($1)', [phone]);
  const response = await sendTwilio(
    'https://verify.twilio.com/v2/Services/' + service + '/' + (checking ? 'VerificationCheck' : 'Verifications'),
    new URLSearchParams(checking ? { To: phone, Code: code } : { To: phone, Channel: 'sms' }),
  );
  const result = await response.json();
  if (response.status === 429) fail(429, 'Too many attempts. Wait before trying again.');
  if (!response.ok || (checking && result.status !== 'approved')) {
    fail(400, checking ? 'Code incorrect or expired. Request a new code if needed.' : 'Could not send a verification code.');
  }
  if (checking) await pool.query('select public.delete_parking_saved_details($1)', [phone]);
  return { ok: true };
}
