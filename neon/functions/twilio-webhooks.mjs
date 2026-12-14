// Twilio webhooks: delivery status callbacks and UK PECR STOP/START/HELP inbound SMS compliance.
// Uses only Node.js built-in crypto for Twilio HMAC-SHA1 signature verification.
import { createHmac, timingSafeEqual } from 'node:crypto';

const NO_STORE = { 'Cache-Control': 'no-store' };
const STOP_KEYWORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const START_KEYWORDS = new Set(['START', 'YES', 'UNSTOP']);
const HELP_KEYWORDS = new Set(['HELP', 'INFO']);

export function escapeXml(text) {
  return String(text ?? '').replace(/[<>&'"]/g, (char) => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;',
  }[char]));
}

export function twimlMessage(body) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(body)}</Message></Response>`;
}

function twimlResponse(body) {
  return new Response(twimlMessage(body), {
    status: 200,
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      ...NO_STORE,
    },
  });
}

export function verifyTwilioSignature(url, params, signatureHeader, authToken) {
  if (
    typeof url !== 'string' || !url ||
    typeof signatureHeader !== 'string' || !signatureHeader ||
    typeof authToken !== 'string' || !authToken
  ) {
    return false;
  }
  const entries = params instanceof URLSearchParams
    ? Object.fromEntries(params)
    : (params && typeof params === 'object' ? params : {});

  let payload = url;
  for (const key of Object.keys(entries).sort()) {
    payload += key + String(entries[key] ?? '');
  }

  const expected = createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(signatureHeader, 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

export function webhookPublicUrl(request) {
  const rawUrl = typeof request === 'string' ? request : request.url;
  const configured = process.env.PARKING_FUNCTION_URL?.trim();
  if (!configured) return rawUrl;
  const base = new URL(configured);
  const incoming = new URL(rawUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const reqPath = incoming.pathname;
  const path = basePath && (reqPath === basePath || reqPath.startsWith(basePath + '/'))
    ? reqPath
    : basePath + reqPath;
  return base.origin + path + incoming.search;
}

async function verifyAndParseWebhook(request) {
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!authToken) {
    return { error: new Response('Twilio webhook authentication unavailable.', { status: 503, headers: NO_STORE }) };
  }
  const signature = request.headers.get('x-twilio-signature') || '';
  const rawText = await request.text();
  const params = Object.fromEntries(new URLSearchParams(rawText));
  const publicUrl = webhookPublicUrl(request);
  if (!verifyTwilioSignature(publicUrl, params, signature, authToken)) {
    return { error: new Response('Invalid Twilio signature.', { status: 403, headers: NO_STORE }) };
  }
  return { params };
}

export async function handleTwilioStatusWebhook(pool, request) {
  const { params, error } = await verifyAndParseWebhook(request);
  if (error) return error;

  const messageSid = (params.MessageSid || '').trim();
  const messageStatus = (params.MessageStatus || '').trim();
  if (!messageSid || !messageStatus) {
    return new Response('Missing MessageSid or MessageStatus.', { status: 400, headers: NO_STORE });
  }
  const errorCode = (params.ErrorCode || '').trim() || null;

  await pool.query('select public.update_parking_sms_delivery($1, $2, $3)', [
    messageSid,
    messageStatus,
    errorCode,
  ]);
  return new Response(null, { status: 204, headers: NO_STORE });
}

export async function handleTwilioInboundWebhook(pool, request) {
  const { params, error } = await verifyAndParseWebhook(request);
  if (error) return error;

  const from = (params.From || '').trim();
  const body = (params.Body || '').trim();
  const keyword = body ? body.split(/\s+/)[0].toUpperCase() : '';

  if (STOP_KEYWORDS.has(keyword)) {
    if (from) {
      await pool.query("select public.record_parking_sms_optout($1, true, 'twilio_stop')", [from]);
    }
    return twimlResponse(
      'You have been opted out of MoveMate parking SMS alerts and your saved details have been removed. Reply START at any time to opt back in.',
    );
  }

  if (START_KEYWORDS.has(keyword)) {
    if (from) {
      await pool.query("select public.record_parking_sms_optout($1, false, 'twilio_start')", [from]);
    }
    return twimlResponse(
      'You have been opted back in to MoveMate parking SMS alerts. Reply STOP at any time to opt out.',
    );
  }

  if (HELP_KEYWORDS.has(keyword)) {
    const appOrigin = process.env.PARKING_APP_URL?.trim().replace(/\/+$/, '');
    const privacyUrl = appOrigin ? `${appOrigin}/parking/privacy` : '/parking/privacy';
    return twimlResponse(
      `MoveMate sends parking move alerts on behalf of venues where you registered your vehicle. Reply STOP to opt out. Privacy: ${privacyUrl}`,
    );
  }

  return twimlResponse(
    'This MoveMate number is automated and cannot receive replies. Reply HELP for info or STOP to opt out of parking SMS alerts.',
  );
}
