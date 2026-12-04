// Church integrations: Planning Center (OAuth 2) and member-list imports.
// Tokens are encrypted here with INTEGRATION_ENCRYPTION_KEY (32 bytes, base64) before they reach
// the database, and the database never hands them to browser requests.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { sendInvite } from './communications.mjs';

export const PCO_PROVIDER = 'planning_center';
const PCO_API = 'https://api.planningcenteronline.com';
const PCO_SCOPES = 'services people';
const CALLBACK_PATH = '/integrations/planning-center/callback';
const zone = 'Europe/London';
const MAX_PEOPLE = 2000;

function encryptionKey(fail) {
  const raw = process.env.INTEGRATION_ENCRYPTION_KEY;
  const key = raw ? Buffer.from(raw, 'base64') : null;
  if (!key || key.length !== 32) fail(503, 'Integrations are unavailable. Set INTEGRATION_ENCRYPTION_KEY.');
  return key;
}

export function sealCredentials(value, fail) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(fail), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join('.');
}

export function openCredentials(sealed, fail) {
  const [version, iv, tag, body] = String(sealed).split('.');
  if (version !== 'v1') fail(500, 'Stored credentials are unreadable. Reconnect the integration.');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(fail), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8'));
}

function pcoConfig(fail) {
  const { PCO_CLIENT_ID: id, PCO_CLIENT_SECRET: secret, PARKING_FUNCTION_URL: functionUrl, PARKING_APP_URL: app } = process.env;
  if (!id || !secret || !functionUrl || !app) fail(503, 'Planning Center isn’t set up for this MoveMate install yet.');
  return { id, secret, app, redirect: functionUrl.replace(/\/$/, '') + CALLBACK_PATH };
}

export function isPcoCallback(url) {
  return url.pathname.endsWith(CALLBACK_PATH);
}

async function tokenRequest(params, fail) {
  const { id, secret, redirect } = pcoConfig(fail);
  const response = await fetch(PCO_API + '/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...params, client_id: id, client_secret: secret, redirect_uri: redirect }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) fail(502, 'Planning Center didn’t accept the sign-in. Reconnect and try again.');
  const token = await response.json();
  return {
    credentials: { access_token: token.access_token, refresh_token: token.refresh_token },
    expires: new Date(Date.now() + (Number(token.expires_in) || 7200) * 1000),
  };
}

// Step 1: an owner asks to connect. Returns the Planning Center consent URL.
export async function startPcoConnect(pool, user, { venue }, fail) {
  const { id, redirect } = pcoConfig(fail);
  encryptionKey(fail);
  const state = randomBytes(24).toString('base64url');
  await pool.query('select public.create_parking_oauth_state($1,$2,$3,$4)', [user.id, venue, PCO_PROVIDER, state]);
  const url = new URL(PCO_API + '/oauth/authorize');
  url.search = new URLSearchParams({ client_id: id, redirect_uri: redirect, response_type: 'code', scope: PCO_SCOPES, state });
  return { url: url.toString() };
}

// Step 2: Planning Center redirects back here (GET). Always ends with a redirect to the console.
export async function finishPcoConnect(pool, url) {
  const app = process.env.PARKING_APP_URL || url.origin;
  const back = (venue, status) => {
    const target = new URL('/admin/venues', app);
    if (venue) target.searchParams.set('venue', venue);
    target.searchParams.set('view', 'integrations');
    target.searchParams.set('pco', status);
    return new Response(null, { status: 302, headers: { Location: target.toString(), 'Cache-Control': 'no-store' } });
  };
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  const { rows: [state] } = await pool.query('select * from public.consume_parking_oauth_state($1)', [url.searchParams.get('state')]);
  if (!state) return back(null, 'expired');
  if (url.searchParams.get('error') || !url.searchParams.get('code')) return back(state.venue_id, 'cancelled');
  try {
    const { credentials, expires } = await tokenRequest({ grant_type: 'authorization_code', code: url.searchParams.get('code') }, fail);
    let organization = null;
    try {
      const org = await pcoGet(credentials.access_token, '/people/v2');
      organization = org?.data?.attributes?.name || null;
    } catch { /* The name is only a label. */ }
    await pool.query('select public.save_parking_integration($1,$2,$3,$4,$5,$6)',
      [state.user_id, state.venue_id, PCO_PROVIDER, organization, sealCredentials(credentials, fail), expires]);
    return back(state.venue_id, 'connected');
  } catch (error) {
    console.error('Planning Center connect failed', error.status || error.code || error.name);
    return back(state.venue_id, 'failed');
  }
}

// Only ever calls Planning Center: pagination links come from the API response, so an absolute URL
// is accepted only on the API's own origin, otherwise the bearer token could be sent elsewhere.
export function pcoUrl(path) {
  const url = new URL(String(path), PCO_API);
  if (url.origin !== PCO_API) throw Object.assign(new Error('Planning Center returned an unexpected link.'), { status: 502 });
  return url;
}

async function pcoGet(accessToken, path) {
  const response = await fetch(pcoUrl(path), {
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + accessToken },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 401) throw Object.assign(new Error('Planning Center sign-in expired. Reconnect it.'), { status: 401 });
  if (response.status === 429) throw Object.assign(new Error('Planning Center is busy. Try again in a minute.'), { status: 429 });
  if (!response.ok) throw Object.assign(new Error('Planning Center request failed.'), { status: 502 });
  return response.json();
}

// Opens a client for one venue, refreshing the access token when it's close to expiring.
async function pcoClient(pool, venue, row, fail) {
  if (!row) fail(404, 'Connect Planning Center first.');
  let credentials = openCredentials(row.credentials, fail);
  if (!row.access_expires_at || new Date(row.access_expires_at).getTime() < Date.now() + 5 * 60 * 1000) {
    const refreshed = await tokenRequest({ grant_type: 'refresh_token', refresh_token: credentials.refresh_token }, fail);
    credentials = refreshed.credentials;
    await pool.query('select public.record_parking_integration_sync($1,$2,$3,$4,null)',
      [venue, PCO_PROVIDER, sealCredentials(credentials, fail), refreshed.expires]);
  }
  const get = (path) => pcoGet(credentials.access_token, path);
  return {
    get,
    async all(path, limit = MAX_PEOPLE) {
      const data = [];
      const included = [];
      let next = path;
      while (next && data.length < limit) {
        const page = await get(next);
        data.push(...(page.data || []));
        included.push(...(page.included || []));
        next = page.links?.next || null;
      }
      return { data: data.slice(0, limit), included };
    },
  };
}

async function ownerClient(pool, user, venue, fail) {
  const { rows: [row] } = await pool.query('select * from public.parking_integration_credentials($1,$2,$3)', [user.id, venue, PCO_PROVIDER]);
  return { client: await pcoClient(pool, venue, row, fail), settings: row.settings || {} };
}

const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

// Groups service times by local day: open `before` minutes ahead of the first service and close
// `after` minutes past the last one, clamped to the same day.
export function serviceTimesToDays(times, { open_before_minutes: before = 30, close_after_minutes: after = 60 } = {}) {
  const days = new Map();
  for (const time of times) {
    const start = new Date(time.starts_at);
    if (Number.isNaN(start.getTime())) continue;
    const end = time.ends_at ? new Date(time.ends_at) : new Date(start.getTime() + 90 * 60 * 1000);
    const date = localDate.format(start);
    const opens = new Date(start.getTime() - before * 60 * 1000);
    const closes = new Date(end.getTime() + after * 60 * 1000);
    const day = days.get(date) || { date, names: new Set(), opens, closes };
    if (opens < day.opens) day.opens = opens;
    if (closes > day.closes) day.closes = closes;
    if (time.name) day.names.add(time.name);
    days.set(date, day);
  }
  return [...days.values()].map((day) => ({
    date: day.date,
    name: ('Services' + (day.names.size ? ': ' + [...day.names].join(', ') : '')).slice(0, 100),
    start_time: localDate.format(day.opens) === day.date ? localTime.format(day.opens) : '00:00',
    end_time: localDate.format(day.closes) === day.date ? localTime.format(day.closes) : '23:59',
  })).sort((a, b) => a.date.localeCompare(b.date));
}

async function syncServiceTimes(pool, venue, client, settings) {
  const typeIds = (settings.service_type_ids || []).slice(0, 20);
  if (!typeIds.length) return { added: 0, skipped: 0, note: 'Choose at least one service type to sync.' };
  const horizon = Date.now() + 60 * 24 * 60 * 60 * 1000;
  const times = [];
  for (const typeId of typeIds) {
    const { data: type } = await client.get('/services/v2/service_types/' + typeId);
    const plans = await client.all('/services/v2/service_types/' + typeId + '/plans?filter=future&order=sort_date&per_page=25', 25);
    for (const plan of plans.data) {
      if (plan.attributes?.sort_date && new Date(plan.attributes.sort_date).getTime() > horizon) break;
      const planTimes = await client.all('/services/v2/service_types/' + typeId + '/plans/' + plan.id + '/plan_times?per_page=25', 25);
      for (const time of planTimes.data) {
        if (time.attributes?.time_type !== 'service') continue;
        if (new Date(time.attributes.starts_at).getTime() > horizon) continue;
        times.push({ ...time.attributes, name: type?.attributes?.name });
      }
    }
  }
  const days = serviceTimesToDays(times, settings);
  const { rows: [row] } = await pool.query('select public.apply_parking_synced_hours($1,$2,$3::date,$4::jsonb) as result',
    [venue, PCO_PROVIDER, localDate.format(new Date()), JSON.stringify(days)]);
  return row.result;
}

function includedMap(included) {
  return new Map(included.map((item) => [item.type + ':' + item.id, item]));
}

function related(person, name, map) {
  return (person.relationships?.[name]?.data || []).map((ref) => map.get(ref.type + ':' + ref.id)).filter(Boolean);
}

function mobileNumber(person, map) {
  const numbers = related(person, 'phone_numbers', map).map((item) => item.attributes || {});
  const pick = numbers.find((n) => /mobile|cell/i.test(n.location || '')) || numbers.find((n) => n.primary) || numbers[0];
  return pick ? (pick.e164 || pick.number || '') : '';
}

// Splits a custom field value like "AB12 CDE, XY34ZZZ" into plates.
export function platesFromField(value) {
  return String(value || '').split(/[,;/\n]+/).map((plate) => plate.replace(/[^A-Za-z0-9]/g, '').toUpperCase()).filter(Boolean).slice(0, 5);
}

export async function runIntegrationAction(pool, user, body, fail) {
  const { venue } = body;
  switch (body.action) {
    case 'pco-connect': return startPcoConnect(pool, user, body, fail);
    case 'pco-options': {
      const { client } = await ownerClient(pool, user, venue, fail);
      const [types, lists, fields] = await Promise.all([
        client.all('/services/v2/service_types?per_page=100', 200),
        client.all('/people/v2/lists?per_page=100&order=name', 300),
        client.all('/people/v2/field_definitions?per_page=100', 300),
      ]);
      return {
        service_types: types.data.map((item) => ({ id: item.id, name: item.attributes?.name })),
        lists: lists.data.map((item) => ({ id: item.id, name: item.attributes?.name })),
        fields: fields.data.filter((item) => ['string', 'text'].includes(item.attributes?.data_type))
          .map((item) => ({ id: item.id, name: item.attributes?.name })),
      };
    }
    case 'pco-sync': {
      const { client, settings } = await ownerClient(pool, user, venue, fail);
      const result = await syncServiceTimes(pool, venue, client, settings);
      await pool.query('select public.record_parking_integration_sync($1,$2,null,null,$3)', [venue, PCO_PROVIDER, JSON.stringify(result)]);
      return result;
    }
    case 'pco-import-staff': {
      if (!/^[0-9]{1,15}$/.test(String(body.list))) fail(400, 'Choose a Planning Center list.');
      const { client } = await ownerClient(pool, user, venue, fail);
      const people = await client.all('/people/v2/lists/' + String(body.list) + '/people?include=emails&per_page=100', 50);
      const map = includedMap(people.included);
      const result = { invited: 0, skipped: 0, errors: [] };
      for (const person of people.data) {
        const emails = related(person, 'emails', map).map((item) => item.attributes || {});
        const email = (emails.find((item) => item.primary) || emails[0])?.address;
        if (!email) { result.skipped += 1; continue; }
        try {
          await sendInvite(pool, user.id, { venue, email }, fail);
          result.invited += 1;
        } catch (error) {
          result.skipped += 1;
          if (result.errors.length < 5) result.errors.push(error.message);
          if (/plan includes up to/i.test(error.message)) break;
        }
      }
      return result;
    }
    case 'pco-import-regulars': {
      if (!/^[0-9]{1,15}$/.test(String(body.field))) fail(400, 'Choose the custom field that holds number plates.');
      if (body.list != null && !/^[0-9]{1,15}$/.test(String(body.list))) fail(400, 'Choose a Planning Center list.');
      const { client } = await ownerClient(pool, user, venue, fail);
      const base = body.list ? '/people/v2/lists/' + body.list + '/people' : '/people/v2/people';
      const people = await client.all(base + '?include=phone_numbers,field_data&per_page=100');
      const map = includedMap(people.included);
      const rows = [];
      for (const person of people.data) {
        const phone = mobileNumber(person, map);
        const name = [person.attributes?.first_name, person.attributes?.last_name].filter(Boolean).join(' ');
        for (const datum of related(person, 'field_data', map)) {
          if (datum.relationships?.field_definition?.data?.id !== String(body.field)) continue;
          for (const plate of platesFromField(datum.attributes?.value)) rows.push({ plate, phone, label: name });
        }
      }
      const { rows: [row] } = await pool.query('select public.import_parking_regulars($1,$2,$3,$4::jsonb,$5) as result',
        [user.id, venue, PCO_PROVIDER, JSON.stringify(rows.slice(0, 2000)), body.consent === true]);
      return { ...row.result, people: people.data.length };
    }
    case 'import-regulars': {
      if (!Array.isArray(body.rows)) fail(400, 'Upload a list of regulars.');
      const rows = body.rows.slice(0, 2001).filter((item) => item && typeof item === 'object').map((item) => ({
        plate: String(item?.plate ?? '').slice(0, 20), phone: String(item?.phone ?? '').slice(0, 30), label: String(item?.label ?? '').slice(0, 80),
      }));
      const { rows: [row] } = await pool.query('select public.import_parking_regulars($1,$2,$3,$4::jsonb,$5) as result',
        [user.id, venue, 'import', JSON.stringify(rows), body.consent === true]);
      return row.result;
    }
    default:
      return undefined;
  }
}

// Scheduled trigger: re-syncs venues that turned on automatic sync.
export async function syncDueIntegrations(pool) {
  const { rows } = await pool.query('select * from public.parking_integrations_due($1)', [PCO_PROVIDER]);
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  let synced = 0;
  for (const row of rows) {
    let result;
    try {
      const client = await pcoClient(pool, row.venue_id, row, fail);
      result = await syncServiceTimes(pool, row.venue_id, client, row.settings || {});
      synced += 1;
    } catch (error) {
      result = { error: error.status === 401 ? 'Planning Center sign-in expired. Reconnect it.' : 'Sync failed. It will retry later.' };
    }
    await pool.query('select public.record_parking_integration_sync($1,$2,null,null,$3)', [row.venue_id, PCO_PROVIDER, JSON.stringify(result)]);
  }
  return { synced, checked: rows.length };
}

// Operator console: re-sync one venue now, whatever its auto-sync setting.
export async function runOperatorSync(pool, venue, fail) {
  const { rows: [row] } = await pool.query(
    `select venue_id, credentials, access_expires_at, settings from public.parking_integrations where venue_id=$1 and provider=$2`,
    [venue, PCO_PROVIDER]);
  if (!row) fail(404, 'This venue hasn’t connected Planning Center.');
  let result;
  try {
    const client = await pcoClient(pool, venue, row, fail);
    result = await syncServiceTimes(pool, venue, client, row.settings || {});
  } catch (error) {
    result = { error: error.status === 401 ? 'Planning Center sign-in expired. Reconnect it.' : error.message || 'Sync failed.' };
  }
  await pool.query('select public.record_parking_integration_sync($1,$2,null,null,$3)', [venue, PCO_PROVIDER, JSON.stringify(result)]);
  return result;
}
