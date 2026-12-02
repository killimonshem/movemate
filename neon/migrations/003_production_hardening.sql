-- Production hardening for the venue package.
--  * Plans are enforced server-side. Owners choose a plan once, as a 14-day trial; only the
--    MoveMate operator can change a venue's plan or mark it paid (public.set_parking_venue_plan).
--    Venues whose trial lapses without payment keep working on Starter limits.
--  * Abuse limits: per-phone registration throttle (stops SMS bombing via confirmation texts),
--    driver alerts count every lookup (stops plate enumeration), failed SMS no longer blocks retries.
--  * Screen feed: a secret per-venue RSS/text URL of plates that need to move, for ProPresenter
--    Linked Text or other signage.
--  * Privacy: verified deletion also removes the number from active visits; visit history and
--    move logs are deleted after 12 months.
-- Safe to run more than once.
begin;

alter table public.parking_venues
  add column if not exists subscription_status text not null default 'trial',
  add column if not exists trial_ends_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'parking_venues_subscription_status_check') then
    alter table public.parking_venues add constraint parking_venues_subscription_status_check
      check (subscription_status in ('trial', 'active', 'lapsed'));
  end if;
end;
$$;

-- Existing venues get a fresh trial of whatever plan they selected.
update public.parking_venues set trial_ends_at = now() + interval '14 days'
where subscription_status = 'trial' and trial_ends_at is null;

create index if not exists parking_visits_phone_recent
  on public.parking_visits (phone, created_at desc) where phone is not null;
create index if not exists parking_visits_created
  on public.parking_visits (created_at);
create index if not exists parking_move_requests_created
  on public.parking_move_requests (created_at);
create index if not exists parking_driver_move_attempts_venue
  on public.parking_driver_move_attempts (venue_id, created_at desc);

-- Single source of truth for what each plan includes. Mirrored in src/parkingApi.js (VENUE_PACKAGES).
create or replace function public.parking_plan_limits(p_tier text)
returns jsonb language sql immutable set search_path = '' as $$
  select case p_tier
    when 'group' then '{"max_areas":100,"max_staff":200,"analytics_days":90,"csv_export":true,"special_events":true,"driver_moves":true,"bulk_messages":true,"confirmation_sms":true}'
    when 'venue' then '{"max_areas":100,"max_staff":25,"analytics_days":90,"csv_export":true,"special_events":true,"driver_moves":true,"bulk_messages":true,"confirmation_sms":false}'
    else '{"max_areas":3,"max_staff":2,"analytics_days":30,"csv_export":false,"special_events":false,"driver_moves":true,"bulk_messages":false,"confirmation_sms":false}'
  end::jsonb;
$$;

create or replace function public.parking_effective_tier(p_tier text, p_status text, p_trial_ends_at timestamptz)
returns text language sql stable set search_path = '' as $$
  select case
    when p_status = 'active' then p_tier
    when p_status = 'trial' and p_trial_ends_at > now() then p_tier
    else 'starter'
  end;
$$;

create or replace function public.parking_venue_limits(p_venue uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select public.parking_plan_limits(public.parking_effective_tier(package_tier, subscription_status, trial_ends_at))
  from public.parking_venues where id = p_venue;
$$;

-- Plan summary for the venue console. Members only.
create or replace function public.parking_venue_plan(p_venue uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'tier', v.package_tier,
    'effective_tier', public.parking_effective_tier(v.package_tier, v.subscription_status, v.trial_ends_at),
    'status', case when v.subscription_status = 'trial' and v.trial_ends_at <= now() then 'lapsed' else v.subscription_status end,
    'trial_ends_at', v.trial_ends_at,
    'limits', public.parking_plan_limits(public.parking_effective_tier(v.package_tier, v.subscription_status, v.trial_ends_at))
  )
  from public.parking_venues v
  where v.id = p_venue and public.parking_has_access(p_venue);
$$;

-- Operator-only: run as the database owner, e.g.
--   select public.set_parking_venue_plan('<venue uuid>', 'venue', 'active');
create or replace function public.set_parking_venue_plan(
  p_venue uuid, p_tier text, p_status text, p_trial_ends_at timestamptz default null
)
returns void language plpgsql set search_path = '' as $$
begin
  if p_tier not in ('starter', 'venue', 'group') or p_status not in ('trial', 'active', 'lapsed') then
    raise exception 'Unknown plan or status.' using errcode = '22023';
  end if;
  update public.parking_venues set package_tier = p_tier, subscription_status = p_status,
    trial_ends_at = case when p_status = 'trial' then coalesce(p_trial_ends_at, now() + interval '14 days') else trial_ends_at end
  where id = p_venue;
  if not found then raise exception 'Venue not found.' using errcode = 'P0002'; end if;
end;
$$;

create or replace function public.save_parking_venue(p_draft uuid, p_venue uuid, p_settings jsonb, p_areas jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  actor text := parking_identity.user_id();
  target uuid := p_venue;
  hours jsonb := nullif(p_settings->'weekly_hours', 'null'::jsonb);
  requested_tier text := coalesce(nullif(btrim(p_settings->>'package_tier'), ''), 'starter');
  duration_hours integer;
  allow_driver_moves boolean := coalesce((p_settings->>'allow_driver_move_requests')::boolean, true);
  confirm_sms boolean := coalesce((p_settings->>'send_confirmation_sms')::boolean, false);
  limits jsonb;
  area record;
  keep_ids uuid[] := '{}';
begin
  if actor is null then raise exception 'Sign in to publish a venue.' using errcode = '42501'; end if;
  if target is not null and not public.parking_has_access(target, true) then
    raise exception 'Only venue owners can edit settings.' using errcode = '42501';
  end if;
  if p_settings is null or nullif(btrim(p_settings->>'name'), '') is null
    or p_areas is null or jsonb_typeof(p_areas) <> 'array' or jsonb_array_length(p_areas) > 100 then
    raise exception 'Enter a venue name and use up to 100 parking areas.' using errcode = '22023';
  end if;
  if requested_tier not in ('starter', 'venue', 'group') then
    raise exception 'Choose a valid venue package.' using errcode = '22023';
  end if;
  if coalesce(p_settings->>'visit_duration_hours', '4') !~ '^[0-9]{1,2}$' then
    raise exception 'Visit duration must be between 1 and 24 hours.' using errcode = '22023';
  end if;
  duration_hours := coalesce((p_settings->>'visit_duration_hours')::integer, 4);
  if duration_hours < 1 or duration_hours > 24 then
    raise exception 'Visit duration must be between 1 and 24 hours.' using errcode = '22023';
  end if;
  if p_settings->>'visit_expiry' is null or p_settings->>'visit_expiry' not in ('closing', 'duration') then
    raise exception 'Choose when visits end.' using errcode = '22023';
  end if;
  if hours is not null then
    if jsonb_typeof(hours) <> 'array' or jsonb_array_length(hours) not between 1 and 7 then
      raise exception 'Set weekly hours for at least one day.' using errcode = '22023';
    end if;
    if exists (
      select 1 from jsonb_to_recordset(hours) as h(day_of_week int, start_time text, end_time text)
      where day_of_week is null or day_of_week not between 0 and 6
        or start_time is null or start_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
        or end_time is null or end_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' or start_time = end_time
    ) or jsonb_array_length(hours) <> (
      select count(distinct h->>'day_of_week') from jsonb_array_elements(hours) h
    ) then
      raise exception 'Set different opening and closing times for each open day.' using errcode = '22023';
    end if;
  end if;
  if p_settings->>'visit_expiry' = 'closing' and hours is null then
    raise exception 'Set weekly hours to end visits at closing time.' using errcode = '22023';
  end if;

  limits := case when target is null then public.parking_plan_limits(requested_tier)
    else public.parking_venue_limits(target) end;
  if jsonb_array_length(p_areas) > (limits->>'max_areas')::int then
    raise exception 'Your plan includes up to % parking areas. Upgrade to add more.', limits->>'max_areas' using errcode = '22023';
  end if;

  if target is null then
    if p_draft is null then raise exception 'Draft ID required.' using errcode = '22023'; end if;
    insert into public.parking_venues (
      created_by, draft_id, name, site_name, address, instructions, logo_url,
      weekly_hours, visit_expiry, visit_duration_hours, allow_saved_details,
      allow_driver_move_requests, send_confirmation_sms, package_tier, subscription_status, trial_ends_at, sms_template
    )
    values (
      actor, p_draft, btrim(p_settings->>'name'), coalesce(p_settings->>'site_name', ''),
      coalesce(p_settings->>'address', ''), coalesce(p_settings->>'instructions', ''), p_settings->>'logo_url',
      hours, p_settings->>'visit_expiry', duration_hours,
      coalesce((p_settings->>'allow_saved_details')::boolean, false),
      allow_driver_moves, confirm_sms, requested_tier, 'trial', now() + interval '14 days',
      coalesce(
        nullif(btrim(p_settings->>'sms_template'), ''),
        'MoveMate: Please move your vehicle {plate} at {venue}. Another driver needs to leave.'
      )
    )
    on conflict (created_by, draft_id) do nothing returning id into target;
    if target is null then
      return (select id from public.parking_venues where created_by = actor and draft_id = p_draft);
    end if;
    insert into public.parking_members (venue_id, user_id, email, role)
    values (target, actor, coalesce(parking_identity.email(), ''), 'owner');
  else
    -- The plan is never changed from venue settings.
    update public.parking_venues set
      name = btrim(p_settings->>'name'),
      site_name = coalesce(p_settings->>'site_name', ''),
      address = coalesce(p_settings->>'address', ''),
      instructions = coalesce(p_settings->>'instructions', ''),
      logo_url = p_settings->>'logo_url',
      weekly_hours = hours,
      visit_expiry = p_settings->>'visit_expiry',
      visit_duration_hours = duration_hours,
      allow_saved_details = coalesce((p_settings->>'allow_saved_details')::boolean, false),
      allow_driver_move_requests = allow_driver_moves,
      send_confirmation_sms = confirm_sms,
      sms_template = coalesce(nullif(btrim(p_settings->>'sms_template'), ''), sms_template)
    where id = target;
  end if;

  for area in select * from jsonb_to_recordset(p_areas) as a(id uuid, name text) loop
    if area.id is null then
      insert into public.parking_areas (venue_id, name) values (target, btrim(area.name)) returning id into area.id;
    else
      update public.parking_areas set name = btrim(area.name), active = true where id = area.id and venue_id = target;
      if not found then raise exception 'Parking area is unavailable.' using errcode = '22023'; end if;
    end if;
    keep_ids := array_append(keep_ids, area.id);
  end loop;
  update public.parking_areas set active = false where venue_id = target and not (id = any(keep_ids)) and active;
  return target;
end;
$$;

create or replace function public.resolve_parking_venue(p_venue uuid, p_area uuid default null)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', v.id,
    'name', v.name,
    'site_name', v.site_name,
    'address', v.address,
    'instructions', v.instructions,
    'logo_url', v.logo_url,
    'allow_saved_details', v.allow_saved_details,
    'allow_driver_move_requests', v.allow_driver_move_requests and coalesce((public.parking_venue_limits(v.id)->>'driver_moves')::boolean, false),
    'visit_expiry', v.visit_expiry,
    'visit_duration_hours', v.visit_duration_hours,
    'accepting_registrations', sched.is_open,
    'next_opening', case when sched.is_open then null else public.parking_next_opening(v.id, v.weekly_hours, now()) end,
    'area_id', a.id,
    'area_name', a.name
  )
  from public.parking_venues v
  left join public.parking_areas a on a.venue_id = v.id and a.id = p_area and a.active
  cross join lateral public.parking_venue_schedule_state(v.id, v.weekly_hours, now()) sched
  where v.id = p_venue
    and v.archived_at is null
    and (p_area is null or a.id is not null);
$$;

create or replace function public.register_parking_visit(
  p_venue uuid,
  p_area uuid,
  p_plate text,
  p_phone text,
  p_consent boolean,
  p_save boolean default false,
  p_vehicle_data jsonb default null
)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  venue public.parking_venues%rowtype;
  instant timestamptz;
  sched record;
  expiry timestamptz;
  plate_value text := upper(regexp_replace(coalesce(p_plate, ''), '\s', '', 'g'));
  clean_vehicle jsonb := null;
begin
  if p_consent is distinct from true or plate_value !~ '^[A-Z0-9]{2,8}$'
    or plate_value !~ '[A-Z]' or plate_value !~ '[0-9]' or p_phone is null or p_phone !~ '^\+447[0-9]{9}$' then
    raise exception 'Enter a valid plate and UK mobile number and confirm consent.' using errcode = '22023';
  end if;
  if p_vehicle_data is not null and jsonb_typeof(p_vehicle_data) = 'object' then
    clean_vehicle := jsonb_strip_nulls(jsonb_build_object(
      'make', nullif(left(btrim(p_vehicle_data->>'make'), 60), ''),
      'model', nullif(left(btrim(p_vehicle_data->>'model'), 60), ''),
      'colour', nullif(left(btrim(p_vehicle_data->>'colour'), 40), ''),
      'engineCapacity', case
        when (p_vehicle_data->>'engineCapacity') ~ '^[0-9]{1,5}$' then (p_vehicle_data->>'engineCapacity')::int
        else null
      end,
      'fuelType', nullif(left(btrim(p_vehicle_data->>'fuelType'), 30), ''),
      'yearOfManufacture', case
        when (p_vehicle_data->>'yearOfManufacture') ~ '^[0-9]{4}$' then (p_vehicle_data->>'yearOfManufacture')::int
        else null
      end
    ));
    if clean_vehicle = '{}'::jsonb then clean_vehicle := null; end if;
  end if;

  -- One number can't be used to flood registrations (and confirmation texts).
  perform pg_advisory_xact_lock(hashtextextended('phone:' || p_phone, 6));
  if (select count(*) from public.parking_visits
      where phone = p_phone and created_at > clock_timestamp() - interval '1 hour') >= 5 then
    raise exception 'Too many registrations for this mobile number. Try again later.' using errcode = 'P0429';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_venue::text || ':' || plate_value, 0));
  select * into venue from public.parking_venues where id = p_venue and archived_at is null for share;
  if not found or (p_area is not null and not exists (
    select 1 from public.parking_areas where venue_id = p_venue and id = p_area and active
  )) then raise exception 'This parking link is unavailable.' using errcode = '22023'; end if;

  instant := clock_timestamp();
  select * into sched from public.parking_venue_schedule_state(p_venue, venue.weekly_hours, instant);
  if not sched.is_open then
    raise exception 'Registration is closed. Check the venue opening hours.' using errcode = '22023';
  end if;
  if exists (select 1 from public.parking_visits where venue_id = p_venue and plate = plate_value and expires_at > instant) then
    raise exception 'This vehicle already has an active visit.' using errcode = '23505';
  end if;

  expiry := case
    when venue.visit_expiry = 'closing' and sched.closing is not null then sched.closing
    else instant + make_interval(hours => venue.visit_duration_hours)
  end;

  insert into public.parking_visits (venue_id, area_id, plate, phone, vehicle_data, created_at, expires_at)
  values (p_venue, p_area, plate_value, p_phone, clean_vehicle, instant, expiry);

  if p_save is true and venue.allow_saved_details then
    insert into public.parking_saved_vehicles (venue_id, plate, phone)
    values (p_venue, plate_value, p_phone) on conflict do nothing;
  end if;

  return expiry;
end;
$$;

-- Failed SMS attempts no longer start the two-minute cooldown, so staff can retry straight away.
create or replace function public.reserve_parking_move_request(p_actor text, p_venue uuid, p_visit uuid)
returns table (request_id uuid, phone text, message text) language plpgsql security definer set search_path = '' as $$
declare
  visit public.parking_visits%rowtype;
begin
  perform 1 from public.parking_members where venue_id = p_venue and user_id = p_actor for share;
  if not found then raise exception 'Venue access denied.' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_visit::text, 1));
  select * into visit from public.parking_visits
  where id = p_visit and venue_id = p_venue and expires_at > clock_timestamp() and parking_visits.phone is not null;
  if not found then raise exception 'This visit is no longer active.' using errcode = '22023'; end if;
  if exists (
    select 1 from public.parking_move_requests
    where visit_id = p_visit and status <> 'failed' and created_at > clock_timestamp() - interval '2 minutes'
  ) then
    raise exception 'Wait two minutes before sending another move request.' using errcode = '23505';
  end if;
  insert into public.parking_move_requests (venue_id, visit_id, plate, kind, sent_by)
  values (p_venue, p_visit, visit.plate, 'move', p_actor) returning id into request_id;
  phone := visit.phone;
  select replace(replace(sms_template, '{plate}', visit.plate), '{venue}', name)
    into message from public.parking_venues where id = p_venue;
  return next;
end;
$$;

-- Every lookup counts towards the venue's hourly limit, including misses, so the public form
-- can't be used to test which plates are parked. Misses return outcome 'not_found' instead of
-- raising, so the attempt is kept.
drop function if exists public.reserve_parking_driver_move(uuid, text);
create function public.reserve_parking_driver_move(p_venue uuid, p_plate text)
returns table (request_id uuid, phone text, message text, outcome text)
language plpgsql security definer set search_path = '' as $$
declare
  venue public.parking_venues%rowtype;
  visit public.parking_visits%rowtype;
  plate_value text := upper(regexp_replace(coalesce(p_plate, ''), '\s', '', 'g'));
begin
  if plate_value !~ '^[A-Z0-9]{2,8}$' or plate_value !~ '[A-Z]' or plate_value !~ '[0-9]' then
    raise exception 'Enter a valid UK registration plate.' using errcode = '22023';
  end if;
  select * into venue from public.parking_venues where id = p_venue and archived_at is null for share;
  if not found then raise exception 'This parking link is unavailable.' using errcode = 'P0002'; end if;
  if not venue.allow_driver_move_requests
    or not coalesce((public.parking_venue_limits(p_venue)->>'driver_moves')::boolean, false) then
    raise exception 'Direct driver notifications are disabled for this venue. Please contact venue staff.' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_venue::text || ':driver', 3));
  if (select count(*) from public.parking_driver_move_attempts
      where venue_id = p_venue and created_at > clock_timestamp() - interval '1 hour') >= 60 then
    raise exception 'Too many move notifications at this venue. Please ask venue staff for help.' using errcode = 'P0429';
  end if;
  insert into public.parking_driver_move_attempts (venue_id) values (p_venue);

  select * into visit from public.parking_visits
  where venue_id = p_venue and plate = plate_value and expires_at > clock_timestamp() and parking_visits.phone is not null
  order by created_at desc limit 1;
  if not found then
    outcome := 'not_found';
    return next;
    return;
  end if;

  if exists (
    select 1 from public.parking_move_requests
    where visit_id = visit.id and status <> 'failed' and created_at > clock_timestamp() - interval '2 minutes'
  ) then
    outcome := 'cooldown';
    return next;
    return;
  end if;

  insert into public.parking_move_requests (venue_id, visit_id, plate, kind, sent_by)
  values (p_venue, visit.id, visit.plate, 'driver', 'driver') returning id into request_id;
  phone := visit.phone;
  message := replace(replace(venue.sms_template, '{plate}', visit.plate), '{venue}', venue.name);
  outcome := 'sent';
  return next;
end;
$$;

create or replace function public.reserve_parking_saved_move(p_actor text, p_venue uuid, p_plate text)
returns table (request_id uuid, phone text, message text) language plpgsql security definer set search_path = '' as $$
declare
  venue public.parking_venues%rowtype;
  saved public.parking_saved_vehicles%rowtype;
  plate_value text := upper(regexp_replace(coalesce(p_plate, ''), '\s', '', 'g'));
begin
  perform 1 from public.parking_members where venue_id = p_venue and user_id = p_actor for share;
  if not found then raise exception 'Venue access denied.' using errcode = '42501'; end if;
  select * into venue from public.parking_venues where id = p_venue and archived_at is null for share;
  if not found or not venue.allow_saved_details then
    raise exception 'Saved vehicle messaging is unavailable for this venue.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text || ':saved:' || plate_value, 4));
  select * into saved from public.parking_saved_vehicles
  where venue_id = p_venue and plate = plate_value order by parking_saved_vehicles.phone limit 1;
  if not found then raise exception 'Saved vehicle not found.' using errcode = 'P0002'; end if;
  if exists (
    select 1 from public.parking_move_requests
    where venue_id = p_venue and plate = plate_value and status <> 'failed'
      and created_at > clock_timestamp() - interval '2 minutes'
  ) then
    raise exception 'Wait two minutes before sending another move request to this vehicle.' using errcode = '23505';
  end if;

  insert into public.parking_move_requests (venue_id, visit_id, plate, kind, sent_by)
  values (p_venue, null, plate_value, 'saved', p_actor) returning id into request_id;
  phone := saved.phone;
  message := replace(replace(venue.sms_template, '{plate}', plate_value), '{venue}', venue.name);
  return next;
end;
$$;

create or replace function public.reserve_parking_bulk_move(p_actor text, p_venue uuid, p_area uuid, p_message text)
returns table (request_id uuid, phone text, message text) language plpgsql security definer set search_path = '' as $$
declare
  venue public.parking_venues%rowtype;
  clean_msg text := btrim(coalesce(p_message, ''));
  rec record;
begin
  perform 1 from public.parking_members where venue_id = p_venue and user_id = p_actor for share;
  if not found then raise exception 'Venue access denied.' using errcode = '42501'; end if;
  if not coalesce((public.parking_venue_limits(p_venue)->>'bulk_messages')::boolean, false) then
    raise exception 'Messaging all active drivers is included in Pro Venue and Venue Group.' using errcode = '42501';
  end if;
  if char_length(clean_msg) < 1 or char_length(clean_msg) > 320 then
    raise exception 'Enter a message between 1 and 320 characters.' using errcode = '22023';
  end if;
  select * into venue from public.parking_venues where id = p_venue for share;
  if not found then raise exception 'Venue unavailable.' using errcode = 'P0002'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text || ':bulk', 5));

  for rec in
    select distinct on (v.phone) v.id as visit_id, v.plate, v.phone
    from public.parking_visits v
    where v.venue_id = p_venue
      and (p_area is null or v.area_id = p_area)
      and v.expires_at > clock_timestamp()
      and v.phone is not null
      and not exists (
        select 1 from public.parking_move_requests mr
        where mr.visit_id = v.id and mr.kind = 'bulk' and mr.status <> 'failed'
          and mr.created_at > clock_timestamp() - interval '5 minutes'
      )
    order by v.phone, v.created_at desc
  loop
    insert into public.parking_move_requests (venue_id, visit_id, plate, kind, sent_by)
    values (p_venue, rec.visit_id, rec.plate, 'bulk', p_actor)
    returning id into request_id;
    phone := rec.phone;
    message := replace(replace(clean_msg, '{plate}', rec.plate), '{venue}', venue.name);
    return next;
  end loop;
end;
$$;

create or replace function public.create_parking_invite(p_actor text, p_venue uuid, p_email text, p_token uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  recipient text := lower(btrim(p_email));
  invite_id uuid;
  max_staff int := coalesce((public.parking_venue_limits(p_venue)->>'max_staff')::int, 0);
begin
  perform 1 from public.parking_members where venue_id = p_venue and user_id = p_actor and role = 'owner' for share;
  if not found then raise exception 'Only owners can invite staff.' using errcode = '42501'; end if;
  if recipient is null or recipient !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or char_length(recipient) > 254 then
    raise exception 'Enter a valid email address.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text, 2));
  if exists (select 1 from public.parking_members where venue_id = p_venue and lower(email) = recipient) then
    raise exception 'This email already has venue access.' using errcode = '23505';
  end if;
  if (select count(*) from public.parking_members where venue_id = p_venue and role = 'staff')
    + (select count(*) from public.parking_invites where venue_id = p_venue and expires_at > now() and email <> recipient)
    >= max_staff then
    raise exception 'Your plan includes up to % staff accounts. Revoke one or upgrade to add more.', max_staff using errcode = '22023';
  end if;
  if exists (select 1 from public.parking_invites where venue_id = p_venue and email = recipient and created_at > now() - interval '1 minute')
    or (select count(*) from public.parking_invites where venue_id = p_venue and created_at > now() - interval '1 hour') >= 20 then
    raise exception 'Too many invitations. Try again later.' using errcode = '23505';
  end if;
  insert into public.parking_invites(venue_id, email, token_hash)
  values (p_venue, recipient, sha256(convert_to(p_token::text, 'UTF8')))
  on conflict (venue_id, email) do update set token_hash = excluded.token_hash,
    expires_at = excluded.expires_at, created_at = excluded.created_at, id = excluded.id
  returning id into invite_id;
  return invite_id;
end;
$$;

create or replace function public.save_parking_special_event(
  p_venue uuid,
  p_event_date date,
  p_name text,
  p_is_closed boolean,
  p_start_time text,
  p_end_time text
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  event_id uuid;
  clean_name text := btrim(coalesce(p_name, ''));
begin
  if not public.parking_has_access(p_venue, true) then
    raise exception 'Only venue owners can edit special hours.' using errcode = '42501';
  end if;
  if not coalesce((public.parking_venue_limits(p_venue)->>'special_events')::boolean, false) then
    raise exception 'Special hours are included in Pro Venue and Venue Group.' using errcode = '42501';
  end if;
  if p_event_date is null or char_length(clean_name) < 1 or char_length(clean_name) > 100 then
    raise exception 'Enter an event name and date.' using errcode = '22023';
  end if;
  if p_event_date < (now() at time zone 'Europe/London')::date then
    raise exception 'Choose today or a future date.' using errcode = '22023';
  end if;
  if not coalesce(p_is_closed, false) then
    if p_start_time is null or p_start_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      or p_end_time is null or p_end_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      or p_start_time = p_end_time then
      raise exception 'Set different opening and closing times for the special event.' using errcode = '22023';
    end if;
  end if;
  insert into public.parking_special_events (venue_id, event_date, name, is_closed, start_time, end_time)
  values (
    p_venue, p_event_date, clean_name, coalesce(p_is_closed, false),
    case when coalesce(p_is_closed, false) then null else p_start_time end,
    case when coalesce(p_is_closed, false) then null else p_end_time end
  )
  on conflict (venue_id, event_date) do update set
    name = excluded.name,
    is_closed = excluded.is_closed,
    start_time = excluded.start_time,
    end_time = excluded.end_time
  returning id into event_id;
  return event_id;
end;
$$;

-- Verified deletion removes the number everywhere, including visits still in progress.
create or replace function public.delete_parking_saved_details(p_phone text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.parking_saved_vehicles where phone = p_phone;
  update public.parking_visits set phone = null where phone = p_phone;
end;
$$;

create or replace function public.purge_expired_parking_contacts()
returns void language sql security definer set search_path = '' as $$
  update public.parking_visits set phone = null where expires_at <= now() and phone is not null;
  delete from public.parking_invites where expires_at < now();
  delete from public.parking_verification_attempts where created_at < now() - interval '1 hour';
  delete from public.parking_driver_move_attempts where created_at < now() - interval '1 hour';
  update public.parking_move_requests set status = 'failed'
    where status = 'pending' and created_at < now() - interval '5 minutes';
  -- Retention: plate history and move logs are kept for 12 months.
  delete from public.parking_move_requests where created_at < now() - interval '12 months';
  delete from public.parking_visits where created_at < now() - interval '12 months';
  delete from public.parking_special_events where event_date < (now() at time zone 'Europe/London')::date - 30;
$$;

create or replace function public.get_parking_analytics(p_venue uuid, p_days integer default 30)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  limits jsonb := public.parking_venue_limits(p_venue);
  window_days integer := greatest(1, least(coalesce(p_days, 30), coalesce((limits->>'analytics_days')::int, 30)));
  can_export boolean := coalesce((limits->>'csv_export')::boolean, false);
  today_uk date := (now() at time zone 'Europe/London')::date;
  start_uk date := today_uk - (window_days - 1);
  start_ts timestamptz := (start_uk + time '00:00') at time zone 'Europe/London';
  result jsonb;
begin
  if not public.parking_has_access(p_venue) then
    raise exception 'Venue access denied.' using errcode = '42501';
  end if;

  select jsonb_build_object(
    'days', window_days,
    'max_days', coalesce((limits->>'analytics_days')::int, 30),
    'can_export', can_export,
    'active_visits', (
      select count(*)::int from public.parking_visits
      where venue_id = p_venue and expires_at > now()
    ),
    'total_visits', (
      select count(*)::int from public.parking_visits
      where venue_id = p_venue and created_at >= start_ts
    ),
    'unique_vehicles', (
      select count(distinct plate)::int from public.parking_visits
      where venue_id = p_venue and created_at >= start_ts
    ),
    'saved_vehicles', (
      select count(*)::int from public.parking_saved_vehicles
      where venue_id = p_venue
    ),
    'move_requests', (
      select jsonb_build_object(
        'total', count(*)::int,
        'accepted', count(*) filter (where status = 'accepted')::int,
        'failed', count(*) filter (where status = 'failed')::int,
        'pending', count(*) filter (where status = 'pending')::int
      )
      from public.parking_move_requests
      where venue_id = p_venue and created_at >= start_ts
    ),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object(
        'date', d.day::date::text,
        'visits', coalesce(v.visits, 0),
        'unique_vehicles', coalesce(v.unique_vehicles, 0)
      ) order by d.day)
      from generate_series(start_uk, today_uk, interval '1 day') as d(day)
      left join (
        select
          (created_at at time zone 'Europe/London')::date as day,
          count(*)::int as visits,
          count(distinct plate)::int as unique_vehicles
        from public.parking_visits
        where venue_id = p_venue and created_at >= start_ts
        group by 1
      ) v on v.day = d.day::date
    ), '[]'::jsonb),
    'hourly', coalesce((
      select jsonb_agg(jsonb_build_object(
        'hour', h.hour,
        'visits', coalesce(v.visits, 0)
      ) order by h.hour)
      from generate_series(0, 23) as h(hour)
      left join (
        select
          extract(hour from (created_at at time zone 'Europe/London'))::int as hour,
          count(*)::int as visits
        from public.parking_visits
        where venue_id = p_venue and created_at >= start_ts
        group by 1
      ) v on v.hour = h.hour
    ), '[]'::jsonb),
    'areas', coalesce((
      select jsonb_agg(jsonb_build_object(
        'area_id', bucket.area_id,
        'name', bucket.name,
        'visits', bucket.visits,
        'active_visits', bucket.active_visits
      ) order by bucket.visits desc, bucket.name)
      from (
        select
          a.id as area_id,
          a.name as name,
          count(pv.id) filter (where pv.created_at >= start_ts)::int as visits,
          count(pv.id) filter (where pv.expires_at > now())::int as active_visits
        from public.parking_areas a
        left join public.parking_visits pv on pv.area_id = a.id and pv.venue_id = p_venue
        where a.venue_id = p_venue and a.active
        group by a.id, a.name
        union all
        select
          null::uuid as area_id,
          'Whole venue' as name,
          count(*) filter (where created_at >= start_ts)::int as visits,
          count(*) filter (where expires_at > now())::int as active_visits
        from public.parking_visits
        where venue_id = p_venue and area_id is null
        having count(*) filter (where created_at >= start_ts or expires_at > now()) > 0
      ) bucket
    ), '[]'::jsonb),
    'recent_moves', coalesce((
      select jsonb_agg(recent.row_obj order by recent.sort_ts desc)
      from (
        select
          mr.created_at as sort_ts,
          jsonb_build_object(
            'id', mr.id,
            'plate', coalesce(mr.plate, pv.plate, 'Unknown'),
            'area_name', coalesce(pa.name, 'Whole venue'),
            'kind', mr.kind,
            'status', mr.status,
            'sender', case
              when mr.sent_by = 'driver' then 'Blocked driver'
              else coalesce(pm.email, 'Venue staff')
            end,
            'created_at', mr.created_at
          ) as row_obj
        from public.parking_move_requests mr
        left join public.parking_visits pv on pv.id = mr.visit_id
        left join public.parking_areas pa on pa.id = pv.area_id
        left join public.parking_members pm on pm.venue_id = mr.venue_id and pm.user_id = mr.sent_by
        where mr.venue_id = p_venue and mr.created_at >= start_ts
        order by mr.created_at desc
        limit 25
      ) recent
    ), '[]'::jsonb),
    'export_visits', case when not can_export then '[]'::jsonb else coalesce((
      select jsonb_agg(rows_to_export.row_obj order by rows_to_export.sort_ts desc)
      from (
        select
          pv.created_at as sort_ts,
          jsonb_build_object(
            'plate', pv.plate,
            'area_name', coalesce(pa.name, 'Whole venue'),
            'vehicle_data', pv.vehicle_data,
            'created_at', pv.created_at,
            'expires_at', pv.expires_at,
            'active', pv.expires_at > now()
          ) as row_obj
        from public.parking_visits pv
        left join public.parking_areas pa on pa.id = pv.area_id
        where pv.venue_id = p_venue and pv.created_at >= start_ts
        order by pv.created_at desc
        limit 5000
      ) rows_to_export
    ), '[]'::jsonb) end
  ) into result;

  return result;
end;
$$;

revoke all on function
  public.parking_plan_limits(text),
  public.parking_effective_tier(text, text, timestamptz),
  public.parking_venue_limits(uuid),
  public.parking_venue_plan(uuid),
  public.set_parking_venue_plan(uuid, text, text, timestamptz),
  public.save_parking_venue(uuid, uuid, jsonb, jsonb),
  public.resolve_parking_venue(uuid, uuid),
  public.register_parking_visit(uuid, uuid, text, text, boolean, boolean, jsonb),
  public.reserve_parking_move_request(text, uuid, uuid),
  public.reserve_parking_driver_move(uuid, text),
  public.reserve_parking_saved_move(text, uuid, text),
  public.reserve_parking_bulk_move(text, uuid, uuid, text),
  public.create_parking_invite(text, uuid, text, uuid),
  public.save_parking_special_event(uuid, date, text, boolean, text, text),
  public.delete_parking_saved_details(text),
  public.purge_expired_parking_contacts(),
  public.get_parking_analytics(uuid, integer)
from public, movemate_parking_web;

grant execute on function
  public.parking_plan_limits(text),
  public.parking_venue_plan(uuid),
  public.save_parking_venue(uuid, uuid, jsonb, jsonb),
  public.resolve_parking_venue(uuid, uuid),
  public.register_parking_visit(uuid, uuid, text, text, boolean, boolean, jsonb),
  public.save_parking_special_event(uuid, date, text, boolean, text, text),
  public.get_parking_analytics(uuid, integer)
to movemate_parking_web;

-- Screen feed (e.g. ProPresenter Linked Text -> RSS). A secret per-venue URL lists plates with a move
-- request in the last 10 minutes, so the plate can be shown on venue screens. Never includes phone numbers.
alter table public.parking_venues
  add column if not exists screen_feed_token text,
  add column if not exists screen_template text not null default 'Vehicle {plate}, please return to your car.';
create unique index if not exists parking_venues_screen_feed_token on public.parking_venues (screen_feed_token)
  where screen_feed_token is not null;
alter table public.parking_move_requests add column if not exists screen_cleared_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'parking_venues_screen_template_check') then
    alter table public.parking_venues add constraint parking_venues_screen_template_check
      check (char_length(screen_template) between 1 and 120);
  end if;
end;
$$;

create or replace function public.configure_parking_screen_feed(
  p_venue uuid, p_enabled boolean, p_template text default null, p_rotate boolean default false
)
returns text language plpgsql security definer set search_path = '' as $$
declare token text;
begin
  if not public.parking_has_access(p_venue, true) then
    raise exception 'Only venue owners can manage the screen feed.' using errcode = '42501';
  end if;
  if p_template is not null and char_length(btrim(p_template)) not between 1 and 120 then
    raise exception 'Keep the screen message between 1 and 120 characters.' using errcode = '22023';
  end if;
  update public.parking_venues set
    screen_feed_token = case
      when not coalesce(p_enabled, false) then null
      when screen_feed_token is null or p_rotate then
        replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
      else screen_feed_token end,
    screen_template = coalesce(nullif(btrim(p_template), ''), screen_template)
  where id = p_venue
  returning screen_feed_token into token;
  return token;
end;
$$;

create or replace function public.clear_parking_screen_alerts(p_venue uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.parking_has_access(p_venue) then
    raise exception 'Venue access denied.' using errcode = '42501';
  end if;
  update public.parking_move_requests set screen_cleared_at = now()
  where venue_id = p_venue and screen_cleared_at is null and created_at > now() - interval '10 minutes';
end;
$$;

-- Called by the function's own role for the public GET feed; not granted to browser requests.
create or replace function public.parking_screen_feed(p_token text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'name', v.name,
    'messages', coalesce((
      select jsonb_agg(replace(v.screen_template, '{plate}', recent.plate) order by recent.created_at desc)
      from (
        select distinct on (mr.plate) mr.plate, mr.created_at
        from public.parking_move_requests mr
        left join public.parking_visits pv on pv.id = mr.visit_id
        where mr.venue_id = v.id and mr.kind in ('move', 'driver', 'saved') and mr.plate is not null
          and mr.screen_cleared_at is null and mr.created_at > now() - interval '10 minutes'
          and (mr.visit_id is null or pv.expires_at > now())
        order by mr.plate, mr.created_at desc
      ) recent
    ), '[]'::jsonb)
  )
  from public.parking_venues v
  where p_token ~ '^[0-9a-f]{64}$' and v.screen_feed_token = p_token and v.archived_at is null;
$$;

revoke all on function public.configure_parking_screen_feed(uuid, boolean, text, boolean),
  public.clear_parking_screen_alerts(uuid), public.parking_screen_feed(text)
from public, movemate_parking_web;
grant execute on function public.configure_parking_screen_feed(uuid, boolean, text, boolean),
  public.clear_parking_screen_alerts(uuid) to movemate_parking_web;

commit;
