// Operator console API (/operator). For MoveMate staff who support every venue.
// Runs on the function's own database role (sees every venue), so every action first checks the
// caller is an operator, and every change is written to parking_operator_audit.
// Roles: admin = everything; support = read, plus safe fixes (clear screen, reset throttles, re-sync).
import { randomUUID } from 'node:crypto';
import { dispatchTwilioSms } from './communications.mjs';
import { runOperatorSync } from './integrations.mjs';

const SUPPORT_WRITES = new Set(['op-clear-screen', 'op-reset-throttles', 'op-sync-integration', 'op-resend-invite']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const emailPattern = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function bootstrapEmails() {
  return (process.env.PARKING_OPERATOR_EMAILS || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
}

// Returns the operator row, or null. Emails in PARKING_OPERATOR_EMAILS become admins on first sign-in.
export async function findOperator(pool, user) {
  const email = user.email.toLowerCase();
  if (bootstrapEmails().includes(email)) {
    await pool.query(
      `insert into public.parking_operators (email, user_id, role, added_by) values ($1,$2,'admin','bootstrap')
       on conflict (email) do update set role = 'admin', user_id = coalesce(public.parking_operators.user_id, excluded.user_id)`,
      [email, user.id],
    );
  }
  const { rows: [operator] } = await pool.query(
    `update public.parking_operators set user_id = coalesce(user_id, $2)
     where email = $1 and (user_id is null or user_id = $2) returning email, role`,
    [email, user.id],
  );
  return operator || null;
}

function maskPhone(phone) {
  return phone ? phone.slice(0, 3) + ' ••••• ' + phone.slice(-3) : null;
}

function need(condition, fail, message) {
  if (!condition) fail(400, message);
}

async function audit(pool, operator, action, venue, details = {}) {
  await pool.query('insert into public.parking_operator_audit (actor, action, venue_id, details) values ($1,$2,$3,$4)',
    [operator.email, action, venue || null, JSON.stringify(details)]);
}

async function sendInviteEmail(recipient, token, role, venueName) {
  const { RESEND_API_KEY: key, PARKING_INVITE_FROM: sender, PARKING_APP_URL: origin } = process.env;
  const url = new URL('/admin/venues', origin || 'https://invalid.example');
  url.searchParams.set('invite', token);
  if (!key || !sender || !origin) return { link: url.toString(), emailed: false };
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: sender, to: [recipient],
      subject: role === 'owner' ? `Your MoveMate account for ${venueName}` : 'Your MoveMate staff invitation',
      text: (role === 'owner'
        ? `MoveMate set up ${venueName} for you. Open this link and sign in with this email within seven days to manage it.`
        : `You've been invited to help manage parking at ${venueName} in MoveMate. Open this link and sign in with this email within seven days.`) + '\n\n' + url,
    }),
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  return { link: url.toString(), emailed: Boolean(response?.ok) };
}

async function createInvite(pool, venue, email, role) {
  const token = randomUUID();
  await pool.query(
    `insert into public.parking_invites (venue_id, email, token_hash, role) values ($1,$2,sha256(convert_to($3,'UTF8')),$4)
     on conflict (venue_id, email) do update set token_hash = excluded.token_hash, role = excluded.role,
       created_at = now(), expires_at = now() + interval '7 days', id = gen_random_uuid()`,
    [venue, email, token, role],
  );
  const { rows: [{ name }] } = await pool.query('select name from public.parking_venues where id=$1', [venue]);
  return sendInviteEmail(email, token, role, name);
}

const venueColumns = `
  v.id, v.name, v.site_name, v.package_tier, v.subscription_status, v.trial_ends_at, v.archived_at, v.created_by,
  public.parking_effective_tier(v.package_tier, v.subscription_status, v.trial_ends_at) as effective_tier,
  case when v.subscription_status = 'trial' and v.trial_ends_at <= now() then 'lapsed' else v.subscription_status end as status,
  v.screen_feed_token is not null as screen_feed_enabled,
  (select string_agg(m.email, ', ' order by m.email) from public.parking_members m where m.venue_id = v.id and m.role = 'owner') as owners,
  (select count(*)::int from public.parking_members m where m.venue_id = v.id) as members,
  (select count(*)::int from public.parking_visits pv where pv.venue_id = v.id and pv.expires_at > now()) as active_visits,
  (select count(*)::int from public.parking_move_requests mr where mr.venue_id = v.id and mr.created_at > now() - interval '7 days') as moves_7d,
  (select count(*)::int from public.parking_move_requests mr where mr.venue_id = v.id and mr.status = 'failed' and mr.created_at > now() - interval '7 days') as failed_7d,
  (select count(*)::int from public.parking_feature_overrides o where o.venue_id = v.id) as overrides,
  exists (select 1 from public.parking_integrations i where i.venue_id = v.id) as integrated`;

async function authUsers(pool) {
  // Neon Auth keeps users in the neon_auth schema; the table name differs between versions.
  const { rows: [found] } = await pool.query(
    `select coalesce(to_regclass('neon_auth."user"'), to_regclass('neon_auth.users_sync'))::text as name`);
  if (!found?.name) return null;
  const { rows } = await pool.query(`select to_jsonb(u) as row from ${found.name} u limit 5000`);
  return rows.map(({ row }) => ({
    id: row.id,
    email: (row.email || row.raw_json?.primary_email || '').toLowerCase(),
    name: row.name || row.raw_json?.display_name || null,
    created_at: row.createdAt || row.created_at || null,
    verified: row.emailVerified ?? row.email_verified ?? null,
    banned: row.banned ?? null,
  })).filter((user) => user.email);
}

async function read(pool, action, body, fail) {
  const { venue } = body;
  switch (action) {
    case 'op-overview': {
      const { rows: [counts] } = await pool.query(`select
        (select count(*)::int from public.parking_venues where archived_at is null) as venues,
        (select count(*)::int from public.parking_venues where archived_at is null and subscription_status = 'trial' and trial_ends_at > now()) as trials,
        (select count(*)::int from public.parking_venues where archived_at is null and (subscription_status = 'lapsed' or (subscription_status = 'trial' and trial_ends_at <= now()))) as lapsed,
        (select count(*)::int from public.parking_venues where archived_at is null and subscription_status = 'active') as paid,
        (select count(distinct email)::int from public.parking_members) as users,
        (select count(*)::int from public.parking_invites where expires_at > now()) as pending_invites,
        (select count(*)::int from public.parking_visits where expires_at > now()) as active_visits,
        (select count(*)::int from public.parking_visits where created_at > now() - interval '24 hours') as visits_24h,
        (select count(*)::int from public.parking_move_requests where created_at > now() - interval '24 hours') as moves_24h,
        (select count(*)::int from public.parking_move_requests where status = 'failed' and created_at > now() - interval '24 hours') as failed_24h,
        (select count(*)::int from public.parking_integrations where last_sync_result ? 'error') as integration_errors,
        (select count(*)::int from public.parking_suspended_users) as suspended,
        (select count(*)::int from public.parking_venues where archived_at is null and billing_status = 'past_due') as past_due`);
      const { rows: expiring } = await pool.query(
        `select id, name, trial_ends_at from public.parking_venues
         where archived_at is null and subscription_status = 'trial' and trial_ends_at between now() and now() + interval '3 days'
         order by trial_ends_at limit 20`);
      const config = {
        twilio: Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && (process.env.TWILIO_FROM_NUMBER || process.env.TWILIO_MESSAGING_SERVICE_SID)),
        twilio_verify: Boolean(process.env.TWILIO_VERIFY_SERVICE_SID),
        email: Boolean(process.env.RESEND_API_KEY && process.env.PARKING_INVITE_FROM),
        app_url: Boolean(process.env.PARKING_APP_URL),
        planning_center: Boolean(process.env.PCO_CLIENT_ID && process.env.PCO_CLIENT_SECRET && process.env.PARKING_FUNCTION_URL),
        integration_key: Boolean(process.env.INTEGRATION_ENCRYPTION_KEY),
        stripe: Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET),
      };
      return { counts, expiring, config };
    }
    case 'op-venues': {
      const search = '%' + String(body.search || '').slice(0, 80).toLowerCase() + '%';
      const { rows } = await pool.query(
        `select ${venueColumns} from public.parking_venues v
         where (lower(v.name) like $1 or v.id::text like $1 or exists (
           select 1 from public.parking_members m where m.venue_id = v.id and lower(m.email) like $1))
           and ($2::text is null or (case when v.subscription_status = 'trial' and v.trial_ends_at <= now() then 'lapsed' else v.subscription_status end) = $2)
           and (v.archived_at is null) = not $3
         order by v.name, v.id limit 200`,
        [search, ['trial', 'active', 'lapsed'].includes(body.status) ? body.status : null, body.archived === true]);
      return rows;
    }
    case 'op-venue': {
      need(uuid.test(String(venue)), fail, 'Choose a venue.');
      const { rows: [details] } = await pool.query(
        `select ${venueColumns}, v.address, v.instructions, v.weekly_hours, v.visit_expiry, v.visit_duration_hours,
           v.allow_saved_details, v.allow_driver_move_requests, v.send_confirmation_sms, v.sms_template, v.screen_template,
           v.logo_url is not null as has_logo, v.limit_overrides,
           v.billing_status, v.billing_period_end, v.cancel_at_period_end,
           public.parking_venue_sms_usage(v.id) as sms_usage,
           public.parking_plan_limits(public.parking_effective_tier(v.package_tier, v.subscription_status, v.trial_ends_at)) as plan_limits,
           public.parking_venue_limits(v.id) as limits
         from public.parking_venues v where v.id = $1`, [venue]);
      if (!details) fail(404, 'Venue not found.');
      const [areas, members, invites, features, integrations, moves, visits, events, history, saved] = await Promise.all([
        pool.query('select id, name, active from public.parking_areas where venue_id=$1 order by name', [venue]),
        pool.query('select user_id, email, role from public.parking_members where venue_id=$1 order by role, email', [venue]),
        pool.query('select id, email, role, created_at, expires_at from public.parking_invites where venue_id=$1 order by created_at desc', [venue]),
        pool.query(`select f.key, f.description, f.default_enabled, o.enabled as override, o.note, o.updated_by, o.updated_at,
                      coalesce(o.enabled, f.default_enabled) as effective
                    from public.parking_feature_flags f
                    left join public.parking_feature_overrides o on o.venue_id = $1 and o.key = f.key order by f.key`, [venue]),
        pool.query(`select provider, external_org, settings, last_synced_at, last_sync_result, access_expires_at, created_at
                    from public.parking_integrations where venue_id=$1`, [venue]),
        pool.query(`select mr.id, coalesce(mr.plate, v.plate) as plate, mr.kind, mr.status, mr.provider_id, mr.sent_by, mr.created_at
                    from public.parking_move_requests mr left join public.parking_visits v on v.id = mr.visit_id
                    where mr.venue_id=$1 order by mr.created_at desc limit 50`, [venue]),
        pool.query(`select id, plate, phone, area_id, created_at, expires_at from public.parking_visits
                    where venue_id=$1 order by created_at desc limit 50`, [venue]),
        pool.query(`select id, event_date::text, name, is_closed, start_time, end_time, source from public.parking_special_events
                    where venue_id=$1 and event_date >= current_date - 7 order by event_date limit 60`, [venue]),
        pool.query('select id, actor, action, details, created_at from public.parking_operator_audit where venue_id=$1 order by created_at desc limit 50', [venue]),
        pool.query(`select source, count(*)::int as count from public.parking_saved_vehicles where venue_id=$1 group by source`, [venue]),
      ]);
      const { rows: [throttle] } = await pool.query(
        `select count(*)::int as driver_lookups_1h from public.parking_driver_move_attempts where venue_id=$1 and created_at > now() - interval '1 hour'`, [venue]);
      return {
        details, areas: areas.rows, members: members.rows, invites: invites.rows, features: features.rows,
        integrations: integrations.rows, moves: moves.rows, events: events.rows, audit: history.rows, saved: saved.rows, throttle,
        visits: visits.rows.map((row) => ({ ...row, phone: maskPhone(row.phone), active: new Date(row.expires_at) > new Date() })),
      };
    }
    case 'op-users': {
      const search = String(body.search || '').slice(0, 80).toLowerCase();
      const { rows: members } = await pool.query(
        `select lower(m.email) as email, m.user_id, jsonb_agg(jsonb_build_object('venue_id', v.id, 'venue', v.name, 'role', m.role) order by v.name) as venues
         from public.parking_members m join public.parking_venues v on v.id = m.venue_id group by lower(m.email), m.user_id`);
      const { rows: invites } = await pool.query(
        `select lower(i.email) as email, jsonb_agg(jsonb_build_object('venue_id', i.venue_id, 'venue', v.name, 'role', i.role, 'expires_at', i.expires_at)) as invites
         from public.parking_invites i join public.parking_venues v on v.id = i.venue_id where i.expires_at > now() group by lower(i.email)`);
      const { rows: operators } = await pool.query('select email, role from public.parking_operators');
      const { rows: suspended } = await pool.query('select email, reason from public.parking_suspended_users');
      const accounts = await authUsers(pool).catch(() => null);
      const users = new Map();
      const get = (email) => {
        if (!users.has(email)) users.set(email, { email, venues: [], invites: [], operator: null, suspended: null, account: null });
        return users.get(email);
      };
      for (const row of accounts || []) get(row.email).account = row;
      for (const row of members) Object.assign(get(row.email), { user_id: row.user_id, venues: row.venues });
      for (const row of invites) get(row.email).invites = row.invites;
      for (const row of operators) get(row.email).operator = row.role;
      for (const row of suspended) get(row.email).suspended = row.reason || 'Suspended';
      return {
        auth_directory: accounts !== null,
        users: [...users.values()].filter((user) => !search || user.email.includes(search))
          .sort((a, b) => a.email.localeCompare(b.email)).slice(0, 500),
      };
    }
    case 'op-flags': {
      const { rows } = await pool.query(
        `select f.key, f.description, f.default_enabled, f.updated_by, f.updated_at,
           (select count(*)::int from public.parking_feature_overrides o where o.key = f.key and o.enabled) as forced_on,
           (select count(*)::int from public.parking_feature_overrides o where o.key = f.key and not o.enabled) as forced_off
         from public.parking_feature_flags f order by f.key`);
      return rows;
    }
    case 'op-activity': {
      const [auditRows, failures, syncErrors] = await Promise.all([
        pool.query(`select a.id, a.actor, a.action, a.venue_id, v.name as venue, a.details, a.created_at
                    from public.parking_operator_audit a left join public.parking_venues v on v.id = a.venue_id
                    order by a.created_at desc limit 100`),
        pool.query(`select mr.id, mr.venue_id, v.name as venue, mr.plate, mr.kind, mr.created_at
                    from public.parking_move_requests mr join public.parking_venues v on v.id = mr.venue_id
                    where mr.status = 'failed' and mr.created_at > now() - interval '7 days' order by mr.created_at desc limit 100`),
        pool.query(`select i.venue_id, v.name as venue, i.provider, i.last_synced_at, i.last_sync_result
                    from public.parking_integrations i join public.parking_venues v on v.id = i.venue_id
                    where i.last_sync_result ? 'error' order by i.last_synced_at desc limit 50`),
      ]);
      return { audit: auditRows.rows, failures: failures.rows, sync_errors: syncErrors.rows };
    }
    case 'op-operators': {
      const { rows } = await pool.query('select email, role, user_id is not null as signed_in, added_by, created_at from public.parking_operators order by email');
      return rows;
    }
    default:
      return undefined;
  }
}

async function write(pool, operator, user, action, body, fail) {
  const { venue } = body;
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const venueNeeded = () => need(uuid.test(String(venue)), fail, 'Choose a venue.');
  switch (action) {
    case 'op-create-account': {
      // New customer: a venue on the chosen plan plus an owner invite they accept by signing in.
      need(emailPattern.test(email) && email.length <= 254, fail, 'Enter the owner’s email.');
      const name = String(body.name || '').trim();
      need(name.length >= 1 && name.length <= 100, fail, 'Enter a venue name.');
      const tier = ['starter', 'venue', 'group'].includes(body.tier) ? body.tier : 'starter';
      const status = ['trial', 'active'].includes(body.status) ? body.status : 'trial';
      const days = Math.min(Math.max(Number.parseInt(body.trialDays, 10) || 14, 1), 365);
      const { rows: [created] } = await pool.query(
        `insert into public.parking_venues (created_by, draft_id, name, visit_expiry, package_tier, subscription_status, trial_ends_at, allow_saved_details)
         values ($1, gen_random_uuid(), $2, 'duration', $3, $4, case when $4 = 'trial' then now() + make_interval(days => $5) end, $6)
         returning id`,
        ['operator:' + operator.email, name, tier, status, days, body.savedRegulars === true]);
      const invite = await createInvite(pool, created.id, email, 'owner');
      await audit(pool, operator, action, created.id, { owner: email, tier, status, days, emailed: invite.emailed });
      return { venue: created.id, ...invite };
    }
    case 'op-invite': {
      venueNeeded();
      need(emailPattern.test(email) && email.length <= 254, fail, 'Enter an email address.');
      const role = body.role === 'owner' ? 'owner' : 'staff';
      const invite = await createInvite(pool, venue, email, role);
      await audit(pool, operator, action, venue, { email, role, emailed: invite.emailed });
      return invite;
    }
    case 'op-resend-invite': {
      venueNeeded();
      const { rows: [invite] } = await pool.query('select email, role from public.parking_invites where venue_id=$1 and id=$2', [venue, body.invite]);
      if (!invite) fail(404, 'Invite not found.');
      const result = await createInvite(pool, venue, invite.email, invite.role);
      await audit(pool, operator, action, venue, { email: invite.email, emailed: result.emailed });
      return result;
    }
    case 'op-cancel-invite': {
      venueNeeded();
      await pool.query('delete from public.parking_invites where venue_id=$1 and id=$2', [venue, body.invite]);
      await audit(pool, operator, action, venue, { invite: body.invite });
      return { ok: true };
    }
    case 'op-set-member-role':
    case 'op-remove-member': {
      venueNeeded();
      const { rows: [member] } = await pool.query('select email, role from public.parking_members where venue_id=$1 and user_id=$2', [venue, body.user]);
      if (!member) fail(404, 'Member not found.');
      const role = action === 'op-remove-member' ? null : body.role === 'owner' ? 'owner' : 'staff';
      if (member.role === 'owner' && role !== 'owner') {
        const { rows: [{ owners }] } = await pool.query(`select count(*)::int as owners from public.parking_members where venue_id=$1 and role='owner'`, [venue]);
        if (owners <= 1 && body.allowNoOwner !== true) fail(409, 'This is the only owner. Add another owner first, or confirm leaving the venue without one.');
      }
      if (role) await pool.query('update public.parking_members set role=$3 where venue_id=$1 and user_id=$2', [venue, body.user, role]);
      else await pool.query('delete from public.parking_members where venue_id=$1 and user_id=$2', [venue, body.user]);
      await audit(pool, operator, action, venue, { email: member.email, from: member.role, to: role });
      return { ok: true };
    }
    case 'op-join-venue': {
      // Lets an operator open the real venue console or attendant view to reproduce an issue.
      venueNeeded();
      const role = body.role === 'owner' ? 'owner' : 'staff';
      await pool.query(
        `insert into public.parking_members (venue_id, user_id, email, role) values ($1,$2,$3,$4)
         on conflict (venue_id, user_id) do update set role = excluded.role`, [venue, user.id, operator.email, role]);
      await audit(pool, operator, action, venue, { role });
      return { ok: true };
    }
    case 'op-set-plan': {
      venueNeeded();
      const days = Math.min(Math.max(Number.parseInt(body.trialDays, 10) || 14, 1), 365);
      await pool.query(`select public.set_parking_venue_plan($1,$2,$3, case when $3 = 'trial' then now() + make_interval(days => $4) end)`,
        [venue, body.tier, body.status, days]);
      await audit(pool, operator, action, venue, { tier: body.tier, status: body.status, trial_days: body.status === 'trial' ? days : undefined });
      return { ok: true };
    }
    case 'op-set-limits': {
      venueNeeded();
      const { rows: [row] } = await pool.query(
        'update public.parking_venues set limit_overrides = public.parking_clean_limit_overrides($2::jsonb) where id=$1 returning limit_overrides',
        [venue, JSON.stringify(body.overrides && typeof body.overrides === 'object' ? body.overrides : {})]);
      if (!row) fail(404, 'Venue not found.');
      await audit(pool, operator, action, venue, { overrides: row.limit_overrides });
      return row;
    }
    case 'op-set-flag': {
      need(typeof body.key === 'string', fail, 'Choose a flag.');
      const { rowCount } = await pool.query(
        'update public.parking_feature_flags set default_enabled=$2, updated_by=$3, updated_at=now() where key=$1',
        [body.key, body.enabled === true, operator.email]);
      if (!rowCount) fail(404, 'Unknown flag.');
      await audit(pool, operator, action, null, { key: body.key, enabled: body.enabled === true });
      return { ok: true };
    }
    case 'op-set-override': {
      venueNeeded();
      need(typeof body.key === 'string', fail, 'Choose a flag.');
      if (body.enabled === null || body.enabled === undefined) {
        await pool.query('delete from public.parking_feature_overrides where venue_id=$1 and key=$2', [venue, body.key]);
      } else {
        await pool.query(
          `insert into public.parking_feature_overrides (venue_id, key, enabled, note, updated_by) values ($1,$2,$3,$4,$5)
           on conflict (venue_id, key) do update set enabled = excluded.enabled, note = excluded.note,
             updated_by = excluded.updated_by, updated_at = now()`,
          [venue, body.key, body.enabled === true, body.note ? String(body.note).slice(0, 200) : null, operator.email]);
      }
      await audit(pool, operator, action, venue, { key: body.key, enabled: body.enabled ?? null, note: body.note || undefined });
      return { ok: true };
    }
    case 'op-archive': {
      venueNeeded();
      await pool.query('update public.parking_venues set archived_at = case when $2 then now() else null end where id=$1', [venue, body.archived !== false]);
      await audit(pool, operator, action, venue, { archived: body.archived !== false });
      return { ok: true };
    }
    case 'op-end-visits': {
      venueNeeded();
      const { rowCount } = await pool.query(
        'update public.parking_visits set expires_at = now(), phone = null where venue_id=$1 and expires_at > now()', [venue]);
      await audit(pool, operator, action, venue, { ended: rowCount });
      return { ended: rowCount };
    }
    case 'op-clear-screen': {
      venueNeeded();
      await pool.query(`update public.parking_move_requests set screen_cleared_at = now()
        where venue_id=$1 and screen_cleared_at is null and created_at > now() - interval '10 minutes'`, [venue]);
      await audit(pool, operator, action, venue);
      return { ok: true };
    }
    case 'op-reset-throttles': {
      venueNeeded();
      const { rowCount } = await pool.query('delete from public.parking_driver_move_attempts where venue_id=$1', [venue]);
      await audit(pool, operator, action, venue, { cleared_lookups: rowCount });
      return { cleared: rowCount };
    }
    case 'op-sync-integration': {
      venueNeeded();
      const result = await runOperatorSync(pool, venue, fail);
      await audit(pool, operator, action, venue, { result });
      return result;
    }
    case 'op-disconnect-integration': {
      venueNeeded();
      await pool.query(`delete from public.parking_integrations where venue_id=$1 and provider='planning_center'`, [venue]);
      await pool.query(`delete from public.parking_special_events where venue_id=$1 and source='planning_center' and event_date >= current_date`, [venue]);
      await audit(pool, operator, action, venue);
      return { ok: true };
    }
    case 'op-test-sms': {
      need(typeof body.phone === 'string' && /^\+447[0-9]{9}$/.test(body.phone), fail, 'Enter a UK mobile as +447…');
      const result = await dispatchTwilioSms(body.phone, 'MoveMate test message from the operator console.');
      await audit(pool, operator, action, null, { to: maskPhone(body.phone), status: result.status });
      return result;
    }
    case 'op-suspend-user':
    case 'op-unsuspend-user': {
      need(emailPattern.test(email), fail, 'Enter an email address.');
      need(email !== operator.email, fail, 'You can’t suspend yourself.');
      if (action === 'op-suspend-user') {
        await pool.query(`insert into public.parking_suspended_users (email, reason, suspended_by) values ($1,$2,$3)
          on conflict (email) do update set reason = excluded.reason`, [email, body.reason ? String(body.reason).slice(0, 200) : null, operator.email]);
      } else {
        await pool.query('delete from public.parking_suspended_users where email=$1', [email]);
      }
      await audit(pool, operator, action, null, { email, reason: body.reason || undefined });
      return { ok: true };
    }
    case 'op-remove-user-everywhere': {
      need(emailPattern.test(email), fail, 'Enter an email address.');
      const { rows: owned } = await pool.query(
        `select m.venue_id from public.parking_members m where lower(m.email)=$1 and m.role='owner'
           and (select count(*) from public.parking_members o where o.venue_id = m.venue_id and o.role='owner') = 1`, [email]);
      if (owned.length && body.allowNoOwner !== true) fail(409, `This person is the only owner of ${owned.length} venue(s). Confirm to remove anyway.`);
      const members = await pool.query('delete from public.parking_members where lower(email)=$1', [email]);
      const invites = await pool.query('delete from public.parking_invites where lower(email)=$1', [email]);
      await audit(pool, operator, action, null, { email, memberships: members.rowCount, invites: invites.rowCount });
      return { memberships: members.rowCount, invites: invites.rowCount };
    }
    case 'op-add-operator': {
      need(emailPattern.test(email), fail, 'Enter an email address.');
      const role = body.role === 'admin' ? 'admin' : 'support';
      await pool.query(`insert into public.parking_operators (email, role, added_by) values ($1,$2,$3)
        on conflict (email) do update set role = excluded.role`, [email, role, operator.email]);
      await audit(pool, operator, action, null, { email, role });
      return { ok: true };
    }
    case 'op-remove-operator': {
      need(email !== operator.email, fail, 'You can’t remove yourself.');
      await pool.query('delete from public.parking_operators where email=$1', [email]);
      await audit(pool, operator, action, null, { email });
      return { ok: true };
    }
    default:
      fail(400, 'Unknown operator action.');
  }
  return undefined;
}

export async function runOperatorAction(pool, user, body, fail) {
  const operator = await findOperator(pool, user);
  if (!operator) fail(403, 'This account isn’t a MoveMate operator.');
  if (body.action === 'op-me') return { email: operator.email, role: operator.role };
  const result = await read(pool, body.action, body, fail);
  if (result !== undefined) return result;
  if (operator.role !== 'admin' && !SUPPORT_WRITES.has(body.action)) fail(403, 'Only operator admins can make this change.');
  return write(pool, operator, user, body.action, body, fail);
}
