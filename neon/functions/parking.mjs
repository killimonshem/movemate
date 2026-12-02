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

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Cache-Control': 'no-store',
};
const publicActions = new Set(['resolve', 'register', 'driver-move', 'deletion-start', 'deletion-confirm']);
const jwtOptions = { algorithms: ['EdDSA'], requiredClaims: ['sub', 'exp', 'iat'], maxTokenAge: '15m' };

function escapeXml(text) {
  return String(text).replace(/[<>&'"]/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[char]));
}

// Public, token-protected feed for venue screens (ProPresenter Linked Text -> RSS, or ?format=txt).
async function screenFeed(pool, url) {
  const token = url.searchParams.get('t') || '';
  const { rows: [row] } = await pool.query('select public.parking_screen_feed($1) as feed', [token]);
  if (!row?.feed) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const { name, messages } = row.feed;
  if (url.searchParams.get('format') === 'txt') {
    return new Response(messages.join('\n'), {
      headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  const items = messages.map((message) => '<item><title>' + escapeXml(message) + '</title></item>').join('');
  const xml = '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>' + escapeXml(name) +
    ' parking alerts</title><link>' + escapeXml(process.env.PARKING_APP_URL || url.origin) + '</link><description>Vehicles that need to move</description>' +
    items + '</channel></rss>';
  return new Response(xml, { headers: { ...cors, 'Content-Type': 'application/rss+xml; charset=utf-8' } });
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function reply(data, status = 200) {
  return Response.json(data, { status, headers: cors });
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
      return row.venue;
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
                v.package_tier, v.sms_template, v.archived_at,
                public.parking_venue_plan(v.id) as plan,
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
          (select count(*)::int from public.parking_saved_vehicles where venue_id=$1) as saved_vehicles`,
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
                mr.created_at as last_move_at, mr.status as last_move_status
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
        'select id, event_date::text as event_date, name, is_closed, start_time, end_time from public.parking_special_events where venue_id=$1 order by event_date asc',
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
        'select id,email,expires_at from public.parking_invites where venue_id=$1 and expires_at>now() order by email', [venue],
      );
      return { members, invites };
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
      if (request.method === 'OPTIONS') return new Response(null, { headers: cors, status: 204 });
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname.endsWith('/screen-feed')) {
        try {
          return await screenFeed(pool, url);
        } catch (error) {
          console.error('Screen feed failed', error.code || error.name);
          return new Response('Unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } });
        }
      }
      if (request.method !== 'POST') return reply({ error: 'Use POST.' }, 405);
      try {
        if (url.pathname.endsWith('/cleanup')) {
          const invocation = request.headers.get('x-neon-trigger-invocation-id');
          if (!invocation) fail(401, 'Trigger required.');
          const event = await request.json().catch(() => null);
          if (event?.version !== 1 || event.trigger?.type !== 'schedule' || event.trigger.name !== 'parking-contact-cleanup' ||
              event.invocation_id !== invocation) fail(400, 'Invalid trigger event.');
          await pool.query('select public.purge_expired_parking_contacts()');
          return reply({ ok: true });
        }
        const body = await request.json().catch(() => null);
        if (!body || typeof body.action !== 'string') fail(400, 'Invalid request.');
        const user = publicActions.has(body.action) ? null : await authenticate(request, verify);
        switch (body.action) {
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
        console.error('Parking API request failed', error.code || error.name);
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
