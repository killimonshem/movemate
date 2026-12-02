-- Incremental migration extending self-serve venues with package tiers, configurable visit duration,
-- special event hour overrides, DVLA vehicle metadata, blocked-driver move requests, bulk/saved move requests,
-- early checkout, venue archiving, and live analytics.
begin;

alter table public.parking_venues
  add column if not exists package_tier text not null default 'starter'
    check (package_tier in ('starter', 'venue', 'group')),
  add column if not exists visit_duration_hours integer not null default 4
    check (visit_duration_hours between 1 and 24),
  add column if not exists allow_driver_move_requests boolean not null default true,
  add column if not exists send_confirmation_sms boolean not null default false,
  add column if not exists archived_at timestamptz;

alter table public.parking_visits
  add column if not exists vehicle_data jsonb;

grant select (vehicle_data) on public.parking_visits to movemate_parking_web;

alter table public.parking_move_requests
  alter column visit_id drop not null,
  add column if not exists plate text,
  add column if not exists kind text not null default 'move'
    check (kind in ('move', 'driver', 'saved', 'bulk'));

create index if not exists parking_move_requests_venue_created
  on public.parking_move_requests (venue_id, created_at desc);

create table if not exists public.parking_special_events (
  id uuid primary key default gen_random_uuid(),
  venue_id uuid not null references public.parking_venues(id) on delete cascade,
  event_date date not null,
  name text not null check (char_length(btrim(name)) between 1 and 100),
  is_closed boolean not null default false,
  start_time text,
  end_time text,
  created_at timestamptz not null default now(),
  unique (venue_id, event_date),
  check (
    is_closed
    or (
      start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      and end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      and start_time <> end_time
    )
  )
);

alter table public.parking_special_events enable row level security;
revoke all on public.parking_special_events from public, movemate_parking_web;
drop policy if exists parking_member_events on public.parking_special_events;
create policy parking_member_events on public.parking_special_events
  for select to movemate_parking_web using (public.parking_has_access(venue_id));
grant select on public.parking_special_events to movemate_parking_web;

create table if not exists public.parking_driver_move_attempts (
  venue_id uuid not null references public.parking_venues(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.parking_driver_move_attempts enable row level security;
revoke all on public.parking_driver_move_attempts from public, movemate_parking_web;

-- Evaluates effective open state and closing instant in Europe/London, applying special event overrides over weekly_hours.
create or replace function public.parking_venue_schedule_state(
  p_venue uuid,
  p_hours jsonb,
  instant timestamptz
)
returns table (is_open boolean, closing timestamptz)
language plpgsql stable set search_path = '' as $$
declare
  today_uk date := (instant at time zone 'Europe/London')::date;
  today_event public.parking_special_events%rowtype;
  max_close timestamptz;
begin
  select max(bounds.closes) into max_close
  from generate_series(0, 1) as days(offset_days)
  cross join lateral (select today_uk - days.offset_days as day) d
  left join public.parking_special_events se
    on se.venue_id = p_venue and se.event_date = d.day
  cross join lateral (
    select
      case
        when se.id is not null and se.is_closed then null::time
        when se.id is not null then se.start_time::time
        when p_hours is not null then (
          select (w->>'start_time')::time
          from jsonb_array_elements(p_hours) w
          where (w->>'day_of_week')::int = extract(dow from d.day)::int
          limit 1
        )
        else null::time
      end as start_time,
      case
        when se.id is not null and se.is_closed then null::time
        when se.id is not null then se.end_time::time
        when p_hours is not null then (
          select (w->>'end_time')::time
          from jsonb_array_elements(p_hours) w
          where (w->>'day_of_week')::int = extract(dow from d.day)::int
          limit 1
        )
        else null::time
      end as end_time
  ) win
  cross join lateral (
    select
      (d.day + win.start_time) at time zone 'Europe/London' as opens,
      (d.day + (win.end_time < win.start_time)::int + win.end_time) at time zone 'Europe/London' as closes
  ) bounds
  where win.start_time is not null
    and win.end_time is not null
    and instant >= bounds.opens
    and instant < bounds.closes;

  if max_close is not null then
    is_open := true;
    closing := max_close;
    return next;
    return;
  end if;

  if p_hours is null then
    select * into today_event
    from public.parking_special_events
    where venue_id = p_venue and event_date = today_uk;

    if found then
      is_open := false;
      closing := null;
    else
      is_open := true;
      closing := null;
    end if;
    return next;
    return;
  end if;

  is_open := false;
  closing := null;
  return next;
end;
$$;

create or replace function public.parking_next_opening(p_venue uuid, p_hours jsonb, instant timestamptz)
returns timestamptz
language sql stable set search_path = '' as $$
  select min(candidate.opens)
  from generate_series(0, 14) as days(offset_days)
  cross join lateral (select (instant at time zone 'Europe/London')::date + days.offset_days as day) d
  left join public.parking_special_events se
    on se.venue_id = p_venue and se.event_date = d.day
  cross join lateral (
    select
      case
        when se.id is not null and se.is_closed then null::timestamptz
        when se.id is not null then (d.day + se.start_time::time) at time zone 'Europe/London'
        when p_hours is not null then (
          select (d.day + (w->>'start_time')::time) at time zone 'Europe/London'
          from jsonb_array_elements(p_hours) w
          where (w->>'day_of_week')::int = extract(dow from d.day)::int
          limit 1
        )
        else (d.day + time '00:00') at time zone 'Europe/London'
      end as opens
  ) candidate
  where candidate.opens is not null and candidate.opens > instant;
$$;

create or replace function public.save_parking_venue(p_draft uuid, p_venue uuid, p_settings jsonb, p_areas jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  actor text := parking_identity.user_id();
  target uuid := p_venue;
  hours jsonb := nullif(p_settings->'weekly_hours', 'null'::jsonb);
  tier text := coalesce(nullif(btrim(p_settings->>'package_tier'), ''), 'starter');
  duration_hours integer := coalesce((p_settings->>'visit_duration_hours')::integer, 4);
  allow_driver_moves boolean := coalesce((p_settings->>'allow_driver_move_requests')::boolean, true);
  confirm_sms boolean := coalesce((p_settings->>'send_confirmation_sms')::boolean, false);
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
  if tier not in ('starter', 'venue', 'group') then
    raise exception 'Choose a valid venue package.' using errcode = '22023';
  end if;
  if duration_hours < 1 or duration_hours > 24 then
    raise exception 'Visit duration must be between 1 and 24 hours.' using errcode = '22023';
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

  if target is null then
    if p_draft is null then raise exception 'Draft ID required.' using errcode = '22023'; end if;
    insert into public.parking_venues (
      created_by, draft_id, name, site_name, address, instructions, logo_url,
      weekly_hours, visit_expiry, visit_duration_hours, allow_saved_details,
      allow_driver_move_requests, send_confirmation_sms, package_tier, sms_template
    )
    values (
      actor, p_draft, btrim(p_settings->>'name'), coalesce(p_settings->>'site_name', ''),
      coalesce(p_settings->>'address', ''), coalesce(p_settings->>'instructions', ''), p_settings->>'logo_url',
      hours, p_settings->>'visit_expiry', duration_hours,
      coalesce((p_settings->>'allow_saved_details')::boolean, false),
      allow_driver_moves, confirm_sms, tier,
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
      package_tier = tier,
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
    'allow_driver_move_requests', v.allow_driver_move_requests,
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

drop function if exists public.register_parking_visit(uuid, uuid, text, text, boolean, boolean);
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
    where visit_id = p_visit and created_at > clock_timestamp() - interval '2 minutes'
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

create or replace function public.reserve_parking_driver_move(p_venue uuid, p_plate text)
returns table (request_id uuid, phone text, message text) language plpgsql security definer set search_path = '' as $$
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
  if not venue.allow_driver_move_requests then
    raise exception 'Direct driver notifications are disabled for this venue. Please contact venue staff.' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_venue::text || ':driver:' || plate_value, 3));
  if (select count(*) from public.parking_driver_move_attempts
      where venue_id = p_venue and created_at > clock_timestamp() - interval '1 hour') >= 30 then
    raise exception 'Too many move notifications at this venue. Please ask venue staff for help.' using errcode = 'P0429';
  end if;

  select * into visit from public.parking_visits
  where venue_id = p_venue and plate = plate_value and expires_at > clock_timestamp() and parking_visits.phone is not null
  order by created_at desc limit 1;
  if not found then
    raise exception 'No active visit was found for that vehicle at this venue.' using errcode = 'P0002';
  end if;

  if exists (
    select 1 from public.parking_move_requests
    where visit_id = visit.id and created_at > clock_timestamp() - interval '2 minutes'
  ) then
    raise exception 'This driver was already notified in the last two minutes.' using errcode = '23505';
  end if;

  insert into public.parking_driver_move_attempts (venue_id) values (p_venue);
  insert into public.parking_move_requests (venue_id, visit_id, plate, kind, sent_by)
  values (p_venue, visit.id, visit.plate, 'driver', 'driver') returning id into request_id;
  phone := visit.phone;
  message := replace(replace(venue.sms_template, '{plate}', visit.plate), '{venue}', venue.name);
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
  select * into venue from public.parking_venues where id = p_venue for share;
  if not found or not venue.allow_saved_details then
    raise exception 'Saved vehicle messaging is unavailable for this venue.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text || ':saved:' || plate_value, 4));
  select * into saved from public.parking_saved_vehicles
  where venue_id = p_venue and plate = plate_value limit 1;
  if not found then raise exception 'Saved vehicle not found.' using errcode = 'P0002'; end if;
  if exists (
    select 1 from public.parking_move_requests
    where venue_id = p_venue and plate = plate_value and created_at > clock_timestamp() - interval '2 minutes'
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
  final_msg text;
begin
  perform 1 from public.parking_members where venue_id = p_venue and user_id = p_actor for share;
  if not found then raise exception 'Venue access denied.' using errcode = '42501'; end if;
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
        where mr.visit_id = v.id and mr.kind = 'bulk' and mr.created_at > clock_timestamp() - interval '5 minutes'
      )
    order by v.phone, v.created_at desc
  loop
    final_msg := replace(replace(clean_msg, '{plate}', rec.plate), '{venue}', venue.name);
    insert into public.parking_move_requests (venue_id, visit_id, plate, kind, sent_by)
    values (p_venue, rec.visit_id, rec.plate, 'bulk', p_actor)
    returning id into request_id;
    phone := rec.phone;
    message := final_msg;
    return next;
  end loop;
end;
$$;

create or replace function public.end_parking_visit(p_venue uuid, p_visit uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.parking_has_access(p_venue) then
    raise exception 'Venue access denied.' using errcode = '42501';
  end if;
  update public.parking_visits
  set expires_at = clock_timestamp(), phone = null
  where id = p_visit and venue_id = p_venue and expires_at > clock_timestamp();
  if not found then
    raise exception 'Active visit not found.' using errcode = 'P0002';
  end if;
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
  if p_event_date is null or char_length(clean_name) < 1 or char_length(clean_name) > 100 then
    raise exception 'Enter an event name and date.' using errcode = '22023';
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

create or replace function public.delete_parking_special_event(p_venue uuid, p_event uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.parking_has_access(p_venue, true) then
    raise exception 'Only venue owners can remove special hours.' using errcode = '42501';
  end if;
  delete from public.parking_special_events where id = p_event and venue_id = p_venue;
end;
$$;

create or replace function public.archive_parking_venue(p_venue uuid, p_archived boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.parking_has_access(p_venue, true) then
    raise exception 'Only venue owners can archive or restore a venue.' using errcode = '42501';
  end if;
  update public.parking_venues
  set archived_at = case when coalesce(p_archived, true) then now() else null end
  where id = p_venue;
end;
$$;

create or replace function public.get_parking_analytics(p_venue uuid, p_days integer default 30)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  window_days integer := greatest(1, least(coalesce(p_days, 30), 90));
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
        'date', d.day::text,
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
      ) v on v.day = d.day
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
    'export_visits', coalesce((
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
        limit 1000
      ) rows_to_export
    ), '[]'::jsonb)
  ) into result;

  return result;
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
$$;

revoke all on function
  public.parking_venue_schedule_state(uuid, jsonb, timestamptz),
  public.parking_next_opening(uuid, jsonb, timestamptz),
  public.save_parking_venue(uuid, uuid, jsonb, jsonb),
  public.resolve_parking_venue(uuid, uuid),
  public.register_parking_visit(uuid, uuid, text, text, boolean, boolean, jsonb),
  public.reserve_parking_move_request(text, uuid, uuid),
  public.reserve_parking_driver_move(uuid, text),
  public.reserve_parking_saved_move(text, uuid, text),
  public.reserve_parking_bulk_move(text, uuid, uuid, text),
  public.end_parking_visit(uuid, uuid),
  public.save_parking_special_event(uuid, date, text, boolean, text, text),
  public.delete_parking_special_event(uuid, uuid),
  public.archive_parking_venue(uuid, boolean),
  public.get_parking_analytics(uuid, integer),
  public.purge_expired_parking_contacts()
from public, movemate_parking_web;

grant execute on function
  public.parking_venue_schedule_state(uuid, jsonb, timestamptz),
  public.parking_next_opening(uuid, jsonb, timestamptz),
  public.save_parking_venue(uuid, uuid, jsonb, jsonb),
  public.end_parking_visit(uuid, uuid),
  public.save_parking_special_event(uuid, date, text, boolean, text, text),
  public.delete_parking_special_event(uuid, uuid),
  public.archive_parking_venue(uuid, boolean),
  public.get_parking_analytics(uuid, integer)
to movemate_parking_web;

grant execute on function
  public.resolve_parking_venue(uuid, uuid),
  public.register_parking_visit(uuid, uuid, text, text, boolean, boolean, jsonb)
to movemate_parking_web;

commit;
