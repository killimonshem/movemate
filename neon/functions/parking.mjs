import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { attachDatabasePool } from '@neon/functions';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import {
  maybeSendConfirmationSms,
  sendBulkMove,
  sendDriverMove,
  sendInvite,
  sendMove,
  sendSavedMove,
  verifyDeletion,
} from './communications.mjs';
import { runOperatorAction } from './operator.mjs';
import { finishPcoConnect, isPcoCallback, runIntegrationAction, syncDueIntegrations } from './integrations.mjs';
import { createBillingCheckout, createBillingPortal, getBillingStatus, handleStripeWebhook } from './billing.mjs';
import { handleTwilioInboundWebhook, handleTwilioStatusWebhook } from './twilio-webhooks.mjs';
import { checkHealth, corsHeaders, logEvent, readJsonBody, sendTrialLifecycleNotices } from './http-utils.mjs';

const integrationActions = new Set(['pco-connect', 'pco-options', 'pco-sync', 'pco-import-staff', 'pco-import-regulars', 'import-regulars']);
// Feature flag that must be on for the venue before an action runs (operator kill switches).
const actionFlags = {
  register: 'registrations', 'driver-move': 'driver_moves', move: 'staff_moves', 'move-saved': 'staff_moves',
  'bulk-move': 'bulk_messages', 'recent-moves': 'attendant_view', 'screen-feed': 'screen_feed', invite: 'staff_invites',
  'pco-connect': 'planning_center', 'pco-options': 'planning_center', 'pco-sync': 'planning_center',
  'pco-import-staff': 'planning_center', 'pco-import-regulars': 'member_import', 'import-regulars': 'member_import',
};
const flagMessages = {
  registrations: 'Registration is paused at this venue. Please ask venue staff for help.',
  driver_moves: 'Driver alerts are paused at this venue. Please ask venue staff for help.',
};

async function requireFeature(pool, action, venue) {
  const key = actionFlags[action];
  if (!key || typeof venue !== 'string' || !/^[0-9a-f-]{36}$/i.test(venue)) return;
  const { rows: [row] } = await pool.query('select public.parking_feature_enabled($1,$2) as enabled', [venue, key]);
  if (row && row.enabled === false) fail(403, flagMessages[key] || 'This feature is turned off for this venue. Contact MoveMate support.');
}

const publicActions = new Set(['resolve', 'register', 'driver-move', 'deletion-start', 'deletion-confirm']);
const jwtOptions = { algorithms: ['EdDSA'], requiredClaims: ['sub', 'exp', 'iat'], maxTokenAge: '15m' };

function escapeXml(text) {
  return String(text).replace(/[<>&'"]/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[char]));
}

// Public, token-protected feed for venue screens (ProPresenter Linked Text -> RSS, or ?format=txt).
async function screenFeed(pool, url, headers) {
  const token = url.searchParams.get('t') || '';
  const { rows: [row] } = await pool.query('select public.parking_screen_feed($1) as feed', [token]);
  if (!row?.feed) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const { rows: [flag] } = await pool.query(
    `select public.parking_feature_enabled(id, 'screen_feed') as enabled from public.parking_venues where screen_feed_token = $1`, [token]);
  if (flag?.enabled === false) row.feed.messages = [];
  const { name, messages: alerts } = row.feed;
  const format = url.searchParams.get('format');
  // Optional text shown when nothing needs to move, for tools that keep showing the last item.
  const empty = (url.searchParams.get('empty') || '').slice(0, 120);
  const messages = alerts.length || !empty ? alerts : [empty];
  const now = new Date();
  if (format === 'json') {
    return Response.json({ name, messages, count: alerts.length, updated_at: now.toISOString() }, { headers });
  }
  if (format === 'html') return overlayPage(name, url, headers);
  if (format === 'txt') {
    // &sep= joins everything onto one line for scrolling tickers, e.g. &sep=%20%E2%80%A2%20
    const sep = url.searchParams.has('sep') ? url.searchParams.get('sep').slice(0, 10) : '\n';
    return new Response(messages.join(sep), {
      headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  const link = escapeXml(process.env.PARKING_APP_URL || url.origin);
  const title = escapeXml(name) + ' parking alerts';
  const id = (message) => 'urn:movemate:' + createHash('sha256').update(name + '\n' + message).digest('hex').slice(0, 32);
  if (format === 'atom') {
    const entries = messages.map((message) => '<entry><id>' + id(message) + '</id><title>' + escapeXml(message) +
      '</title><updated>' + now.toISOString() + '</updated></entry>').join('');
    const atom = '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><id>urn:movemate:screen-feed</id><title>' + title +
      '</title><link href="' + link + '"/><updated>' + now.toISOString() + '</updated><author><name>MoveMate</name></author>' + entries + '</feed>';
    return new Response(atom, { headers: { ...headers, 'Content-Type': 'application/atom+xml; charset=utf-8' } });
  }
  const items = messages.map((message) => '<item><title>' + escapeXml(message) + '</title><description>' + escapeXml(message) +
    '</description><guid isPermaLink="false">' + id(message) + '</guid><pubDate>' + now.toUTCString() + '</pubDate></item>').join('');
  const xml = '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>' + title +
    '</title><link>' + link + '</link><description>Vehicles that need to move</description><ttl>1</ttl><lastBuildDate>' +
    now.toUTCString() + '</lastBuildDate>' + items + '</channel></rss>';
  return new Response(xml, { headers: { ...headers, 'Content-Type': 'application/rss+xml; charset=utf-8' } });
}

// Browser-source overlay for OBS, vMix, EasyWorship's web browser, and other tools that show a web page.
// Transparent by default; polls the JSON feed so the page never flashes.
function overlayPage(name, url, headers) {
  const solid = url.searchParams.get('bg') === 'black';
  const lowerThird = url.searchParams.get('style') !== 'full';
  const json = new URL(url);
  json.searchParams.set('format', 'json');
  json.searchParams.delete('style');
  json.searchParams.delete('bg');
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex"><title>' + escapeXml(name) + ' parking alerts</title><style>' +
    'html,body{margin:0;height:100%;background:' + (solid ? '#000' : 'transparent') + ';font-family:system-ui,-apple-system,Segoe UI,Arial,sans-serif;overflow:hidden}' +
    '#alerts{position:absolute;left:4vw;right:4vw;' + (lowerThird ? 'bottom:6vh' : 'top:50%;transform:translateY(-50%)') + ';display:flex;flex-direction:column;gap:1.5vh}' +
    '.alert{background:rgba(0,0,0,.78);color:#fff;border-left:1vw solid #ffd400;padding:2vh 2.5vw;font-size:' + (lowerThird ? '4.5vh' : '7vh') + ';font-weight:700;line-height:1.2;text-shadow:0 2px 6px #000}' +
    '</style></head><body><div id="alerts" aria-live="polite"></div><script>' +
    'var feed=' + JSON.stringify(json.toString()) + ',box=document.getElementById("alerts");' +
    'function draw(list){box.textContent="";list.forEach(function(text){var d=document.createElement("div");d.className="alert";d.textContent=text;box.appendChild(d);});}' +
    'function poll(){fetch(feed,{cache:"no-store"}).then(function(r){return r.ok?r.json():{messages:[]};}).then(function(d){draw(d.messages||[]);}).catch(function(){}).then(function(){setTimeout(poll,5000);});}' +
    'poll();</script></body></html>';
  return new Response(html, { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' } });
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function neonVerifier() {
  const base = process.env.NEON_AUTH_BASE_URL?.replace(/\/$/, '');
  if (!base) return null;
  const keys = createRemoteJWKSet(new URL(process.env.NEON_AUTH_JWKS_URL || base + '/.well-known/jwks.json'));
  const origin = new URL(base).origin;
  return async (token) => (await jwtVerify(token, keys, { ...jwtOptions, issuer: origin, audience: origin })).payload;
}

async function authenticate(request, verify) {
  const bearer = request.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
  if (!bearer) fail(401, 'Sign in to continue.');
  if (!verify) fail(503, 'Venue sign-in is unavailable.');
  let claims;
  try {
    claims = await verify(bearer);
  } catch {
    fail(401, 'Sign in again to continue.');
  }
  if (!claims.sub || !claims.email || claims.emailVerified !== true || claims.banned === true) {
    fail(403, 'Sign in with a verified email address.');
  }
  return { id: claims.sub, email: claims.email };
}

async function withIdentity(pool, user, work) {
  const db = await pool.connect();
  try {
    await db.query('begin');
    await db.query('set local role movemate_parking_web');
    await db.query("select set_config('movemate.user_id',$1,true), set_config('movemate.email',$2,true)", [user?.id || '', user?.email || '']);
    const result = await work(db);
    await db.query('commit');
    return result;
  } catch (error) {
    await db.query('rollback');
    throw error;
  } finally {
    db.release();
  }
}

async function run(db, user, body) {
  const { action, venue, area } = body;
  switch (action) {
    case 'resolve': {
      const { rows: [row] } = await db.query('select public.resolve_parking_venue($1,$2) as result', [venue, area]);
      return row.result;
    }
    case 'register': {
      const vehicleData = body.vehicleData && typeof body.vehicleData === 'object' ? JSON.stringify(body.vehicleData) : null;
      const { rows: [row] } = await db.query(
        'select public.register_parking_visit($1,$2,$3,$4,$5,$6,$7::jsonb) as expires_at',
        [venue, area, body.plate, body.phone, body.consent === true, body.save === true, vehicleData],
      );
      return row.expires_at;
    }
    case 'publish':
    case 'save-venue': {
      const { rows: [row] } = await db.query('select public.save_parking_venue($1,$2,$3,$4) as venue',
        [action === 'publish' ? body.draftId : null, action === 'save-venue' ? venue : null, body.settings, JSON.stringify(body.areas)]);
      if (action === 'publish') {
        await db.query('select public.delete_parking_draft()');
      }
      return row.venue;
    }
    case 'draft': {
      const { rows: [row] } = await db.query(
        'select draft_id, payload, updated_at from public.parking_venue_drafts where user_id = $1',
        [user.id],
      );
      return row || null;
    }
    case 'save-draft': {
      if (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) {
        fail(400, 'Draft payload must be a JSON object.');
      }
      const draftId = typeof body.draftId === 'string' && /^[0-9a-f-]{36}$/i.test(body.draftId) ? body.draftId : null;
      const { rows: [row] } = await db.query(
        'select public.save_parking_draft($1,$2::jsonb) as draft',
        [draftId, JSON.stringify(body.payload)],
      );
      return row.draft;
    }
    case 'delete-draft': {
      await db.query('select public.delete_parking_draft()');
      return { ok: true };
    }
    case 'venues': {
      const { rows } = await db.query(
        `select v.id, v.name, v.package_tier, v.archived_at, m.role
         from public.parking_venues v
         join public.parking_members m on m.venue_id = v.id
         where m.user_id = $1
         order by (v.archived_at is not null), v.name, v.id`,
        [user.id],
      );
      return rows;
    }
    case 'venue': {
      const { rows: [details] } = await db.query(
        `select v.id, v.name, v.site_name, v.address, v.instructions, v.logo_url,
                v.weekly_hours, v.visit_expiry, v.visit_duration_hours,
                v.allow_saved_details, v.allow_driver_move_requests, v.send_confirmation_sms,
                v.package_tier, v.sms_template, v.archived_at, v.archived_by,
                public.parking_venue_plan(v.id) as plan,
                public.parking_venue_sms_usage(v.id) as sms_usage,
                v.screen_template,
                case when public.parking_has_access(v.id, true) then v.screen_feed_token end as screen_feed_token,
                v.screen_feed_token is not null as screen_feed_enabled,
                sched.is_open as accepting_registrations,
                case when sched.is_open then null else public.parking_next_opening(v.id, v.weekly_hours, now()) end as next_opening
         from public.parking_venues v
         cross join lateral public.parking_venue_schedule_state(v.id, v.weekly_hours, now()) sched
         where v.id = $1`,
        [venue],
      );
      if (!details) fail(404, 'Venue unavailable.');
      const { rows: areas } = await db.query(
        'select id,name,active from public.parking_areas where venue_id=$1 order by name,id',
        [venue],
      );
      const { rows: [summary] } = await db.query(
        `select
          (select count(*)::int from public.parking_visits where venue_id=$1 and expires_at > now()) as active_visits,
          (select count(*)::int from public.parking_visits where venue_id=$1 and (created_at at time zone 'Europe/London')::date = (now() at time zone 'Europe/London')::date) as visits_today,
          (select count(*)::int from public.parking_move_requests where venue_id=$1 and (created_at at time zone 'Europe/London')::date = (now() at time zone 'Europe/London')::date) as moves_today,
          (select count(*)::int from public.parking_saved_vehicles where venue_id=$1) as saved_vehicles,
          (select max(created_at) from public.parking_visits where venue_id=$1) as last_visit_at,
          (select coalesce(json_object_agg(area_id, n), '{}'::json) from (
             select area_id, count(*)::int as n from public.parking_visits
             where venue_id=$1 and expires_at > now() and area_id is not null group by area_id
           ) c) as area_counts`,
        [venue],
      );
      return { details, areas, summary };
    }
    case 'registrations': {
      if (!['active', 'past', 'saved'].includes(body.category)) fail(400, 'Unknown registration view.');
      const { rows: [access] } = await db.query('select public.parking_has_access($1) as allowed', [venue]);
      if (!access.allowed) fail(403, 'Venue access denied.');
      const pattern = '%' + (typeof body.plate === 'string' ? body.plate.slice(0, 16).toUpperCase().replace(/[^A-Z0-9]/g, '') : '') + '%';
      const offset = (Number.isSafeInteger(body.page) && body.page >= 0 ? Math.min(body.page, 100000) : 0) * 50;
      if (body.category === 'saved') {
        const { rows } = await db.query(
          `select distinct sv.plate,
             exists(select 1 from public.parking_visits pv where pv.venue_id = sv.venue_id and pv.plate = sv.plate and pv.expires_at > now()) as has_active_visit
           from public.parking_saved_vehicles sv
           where sv.venue_id = $1 and sv.plate like $2
           order by sv.plate
           limit 51 offset $3`,
          [venue, pattern, offset],
        );
        return rows;
      }
      const { rows } = await db.query(
        `select v.id, v.area_id, v.plate, v.vehicle_data, v.created_at, v.expires_at,
                mr.created_at as last_move_at, mr.status as last_move_status,
                v.phone_last3
         from public.parking_visits v
         left join lateral (
           select created_at, status from public.parking_move_requests
           where visit_id = v.id order by created_at desc limit 1
         ) mr on true
         where v.venue_id = $1 and v.plate like $2 and ($3::uuid is null or v.area_id = $3)
           and (v.expires_at > now()) = $4
         order by v.created_at desc, v.id
         limit 51 offset $5`,
        [venue, pattern, area || null, body.category === 'active', offset],
      );
      return rows;
    }
    case 'recent-moves': {
      // Attendant view: move requests in the last 30 minutes, so staff know who to go and find.
      const { rows: [access] } = await db.query('select public.parking_has_access($1) as allowed', [venue]);
      if (!access.allowed) fail(403, 'Venue access denied.');
      const { rows } = await db.query(
        `select mr.id, coalesce(mr.plate, v.plate) as plate, mr.kind, mr.status, mr.created_at,
                a.name as area_name, (v.expires_at > now()) as visit_active
         from public.parking_move_requests mr
         left join public.parking_visits v on v.id = mr.visit_id
         left join public.parking_areas a on a.id = v.area_id
         where mr.venue_id = $1 and mr.kind <> 'bulk' and mr.created_at > now() - interval '30 minutes'
         order by mr.created_at desc
         limit 10`,
        [venue],
      );
      return rows;
    }
    case 'end-visit': {
      await db.query('select public.end_parking_visit($1,$2)', [venue, body.visit]);
      return { ok: true };
    }
    case 'events': {
      const { rows: [access] } = await db.query('select public.parking_has_access($1) as allowed', [venue]);
      if (!access.allowed) fail(403, 'Venue access denied.');
      const { rows } = await db.query(
        'select id, event_date::text as event_date, name, is_closed, start_time, end_time, source from public.parking_special_events where venue_id=$1 order by event_date asc',
        [venue],
      );
      return rows;
    }
    case 'save-event': {
      const { rows: [row] } = await db.query(
        'select public.save_parking_special_event($1,$2,$3,$4,$5,$6) as id',
        [venue, body.eventDate, body.name, body.isClosed === true, body.startTime || null, body.endTime || null],
      );
      return { id: row.id };
    }
    case 'delete-event': {
      await db.query('select public.delete_parking_special_event($1,$2)', [venue, body.event]);
      return { ok: true };
    }
    case 'screen-feed': {
      const { rows: [row] } = await db.query('select public.configure_parking_screen_feed($1,$2,$3,$4) as token',
        [venue, body.enabled === true, typeof body.template === 'string' ? body.template : null, body.rotate === true]);
      return { token: row.token };
    }
    case 'clear-screen': {
      await db.query('select public.clear_parking_screen_alerts($1)', [venue]);
      return { ok: true };
    }
    case 'integrations': {
      const { rows: [row] } = await db.query('select public.parking_integration_status($1) as status', [venue]);
      return row.status;
    }
    case 'integration-settings': {
      await db.query('select public.update_parking_integration_settings($1,$2,$3::jsonb)',
        [venue, 'planning_center', JSON.stringify(body.settings && typeof body.settings === 'object' ? body.settings : {})]);
      return { ok: true };
    }
    case 'integration-disconnect': {
      await db.query('select public.disconnect_parking_integration($1,$2)', [venue, 'planning_center']);
      return { ok: true };
    }
    case 'remove-imported': {
      if (!['import', 'planning_center'].includes(body.source)) fail(400, 'Unknown import source.');
      const { rows: [row] } = await db.query('select public.remove_parking_imported_regulars($1,$2) as removed', [venue, body.source]);
      return { removed: row.removed };
    }
    case 'archive-venue': {
      await db.query('select public.archive_parking_venue($1,$2)', [venue, body.archived !== false]);
      return { ok: true };
    }
    case 'analytics': {
      const days = Number.isSafeInteger(body.days) ? body.days : 30;
      const { rows: [row] } = await db.query('select public.get_parking_analytics($1,$2) as analytics', [venue, days]);
      return row.analytics;
    }
    case 'team': {
      const { rows: [access] } = await db.query('select public.parking_has_access($1,true) as allowed', [venue]);
      if (!access.allowed) fail(403, 'Only owners can view the team.');
      const { rows: members } = await db.query(
        'select user_id,email,role from public.parking_members where venue_id=$1 order by role,email', [venue],
      );
      const { rows: invites } = await db.query(
        'select id,email,role,expires_at from public.parking_invites where venue_id=$1 and expires_at>now() order by email', [venue],
      );
      return { members, invites };
    }
    case 'set-role': {
      if (typeof body.user !== 'string' || !['owner', 'staff'].includes(body.role)) fail(400, 'Choose staff or owner access.');
      await db.query('select public.set_parking_member_role($1,$2,$3)', [venue, body.user, body.role]);
      return { ok: true };
    }
    case 'revoke':
      await db.query('select public.revoke_parking_access($1,$2,$3)', [venue, body.user, body.invite]);
      return { ok: true };
    case 'accept-invite': {
      const { rows: [row] } = await db.query('select public.accept_parking_invite($1) as venue', [body.token]);
      return row.venue;
    }
    default:
      fail(400, 'Unknown parking action.');
  }
}

export function createParkingHandler(pool, verify = neonVerifier()) {
  return {
    async fetch(request) {
      const requestId = randomUUID();
      const headers = corsHeaders(request, { requestId });
      const reply = (data, status = 200) => Response.json(data, { status, headers });
      if (request.method === 'OPTIONS') return new Response(null, { headers, status: 204 });
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname.endsWith('/health')) {
        const res = await checkHealth(pool);
        res.headers.set('X-Request-Id', requestId);
        return res;
      }
      if (request.method === 'GET' && url.pathname.endsWith('/screen-feed')) {
        try {
          return await screenFeed(pool, url, corsHeaders(request, { allowAny: true, requestId }));
        } catch (error) {
          logEvent('error', 'screen_feed.failed', { requestId, code: error.code || error.name });
          return new Response('Unavailable', { status: 503, headers: { 'Cache-Control': 'no-store', 'X-Request-Id': requestId } });
        }
      }
      if (request.method === 'GET' && isPcoCallback(url)) {
        try {
          return await finishPcoConnect(pool, url);
        } catch (error) {
          logEvent('error', 'pco_callback.failed', { requestId, code: error.code || error.name });
          return new Response('Unavailable', { status: 503, headers: { 'Cache-Control': 'no-store', 'X-Request-Id': requestId } });
        }
      }
      if (request.method === 'POST' && url.pathname.endsWith('/webhooks/stripe')) {
        return handleStripeWebhook(pool, request);
      }
      if (request.method === 'POST' && url.pathname.endsWith('/webhooks/twilio/status')) {
        return handleTwilioStatusWebhook(pool, request);
      }
      if (request.method === 'POST' && url.pathname.endsWith('/webhooks/twilio/inbound')) {
        return handleTwilioInboundWebhook(pool, request);
      }
      if (request.method !== 'POST') return reply({ error: 'Use POST.' }, 405);
      try {
        const scheduled = url.pathname.endsWith('/cleanup') ? 'parking-contact-cleanup'
          : url.pathname.endsWith('/integrations/sync') ? 'parking-integration-sync' : null;
        if (scheduled) {
          const invocation = request.headers.get('x-neon-trigger-invocation-id');
          if (!invocation) fail(401, 'Trigger required.');
          const event = await readJsonBody(request, 1024 * 1024, fail);
          if (event?.version !== 1 || event.trigger?.type !== 'schedule' || event.trigger.name !== scheduled ||
              event.invocation_id !== invocation) fail(400, 'Invalid trigger event.');
          if (scheduled === 'parking-integration-sync') return reply(await syncDueIntegrations(pool));
          await pool.query('select public.purge_expired_parking_contacts()');
          await pool.query("delete from public.parking_webhook_events where received_at < now() - interval '90 days'");
          let notices = null;
          try {
            notices = await sendTrialLifecycleNotices(pool);
          } catch (noticeError) {
            logEvent('warn', 'cleanup.trial_notices_failed', { requestId, code: noticeError?.code || noticeError?.name });
          }
          return reply({ ok: true, notices });
        }
        const body = await readJsonBody(request, 1024 * 1024, fail);
        if (!body || typeof body.action !== 'string') fail(400, 'Invalid request.');
        const user = publicActions.has(body.action) ? null : await authenticate(request, verify);
        if (user) {
          const { rows: [suspended] } = await pool.query('select 1 from public.parking_suspended_users where email = lower($1)', [user.email]);
          if (suspended) fail(403, 'This account is suspended. Contact MoveMate support.');
        }
        if (body.action.startsWith('op-')) return reply(await runOperatorAction(pool, user, body, fail));
        await requireFeature(pool, body.action, body.venue);
        if (integrationActions.has(body.action)) {
          if (typeof body.venue !== 'string') fail(400, 'Choose a venue.');
          return reply(await runIntegrationAction(pool, user, body, fail));
        }
        switch (body.action) {
          case 'billing-checkout': return reply(await createBillingCheckout(pool, user, body, fail));
          case 'billing-portal': return reply(await createBillingPortal(pool, user, body, fail));
          case 'billing-status': return reply(await getBillingStatus(pool, user, body, fail));
          case 'move': return reply(await sendMove(pool, user.id, body, fail));
          case 'driver-move': return reply(await sendDriverMove(pool, body, fail));
          case 'move-saved': return reply(await sendSavedMove(pool, user.id, body, fail));
          case 'bulk-move': return reply(await sendBulkMove(pool, user.id, body, fail));
          case 'invite': return reply(await sendInvite(pool, user.id, body, fail));
          case 'deletion-start':
          case 'deletion-confirm': return reply(await verifyDeletion(pool, body, fail));
          case 'register': {
            const expiry = await withIdentity(pool, user, (db) => run(db, user, body));
            await maybeSendConfirmationSms(pool, body);
            return reply(expiry);
          }
          default: return reply(await withIdentity(pool, user, (db) => run(db, user, body)));
        }
      } catch (error) {
        if (error.status) return reply({ error: error.message }, error.status);
        if (['42501', '22023', '23505', 'P0002', 'P0429'].includes(error.code)) {
          const status = { '42501': 403, '22023': 400, '23505': 409, P0002: 404, P0429: 429 }[error.code];
          return reply({ error: error.message, code: error.code }, status);
        }
        if (['22P02', '23502', '23503', '23514'].includes(error.code)) {
          return reply({ error: 'Check the venue settings or registration details and try again.', code: error.code }, 400);
        }
        logEvent('error', 'parking.request_failed', { requestId, code: error.code || error.name });
        return reply({ error: 'The request could not be completed. Try again.' }, 500);
      }
    },
  };
}

let liveHandler;
export default {
  fetch(request) {
    if (!liveHandler) {
      const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
      attachDatabasePool(pool);
      liveHandler = createParkingHandler(pool);
    }
    return liveHandler.fetch(request);
  },
};
