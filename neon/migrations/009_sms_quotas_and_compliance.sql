-- Monthly SMS quotas, Twilio delivery status tracking, and UK PECR STOP/START/HELP opt-out compliance.
--  * Tracks Twilio delivery status, error codes, and delivered timestamps on parking_move_requests.
--  * Stores opted-out mobile numbers as SHA-256 hashes (parking_sms_optouts) and scrubs saved details
--    and active visit phones on STOP.
--  * Enforces per-venue UK calendar month SMS quotas across all move reservation paths (excluding failed sends).
--  * Adds monthly_sms to plan limits and operator limit overrides, plus a venue usage helper.
-- Safe to run more than once.
begin;

-- 1. Delivery status columns and indexes on parking_move_requests.
alter table public.parking_move_requests
  add column if not exists delivery_status text,
  add column if not exists delivery_error_code text,
  add column if not exists delivered_at timestamptz;

create index if not exists parking_move_requests_provider_id
  on public.parking_move_requests (provider_id)
  where provider_id is not null;

create index if not exists parking_move_requests_venue_month
  on public.parking_move_requests (venue_id, created_at desc);

-- 2. Opt-out registry (SHA-256 hash of E.164 phone number; never readable by browser role).
create table if not exists public.parking_sms_optouts (
  phone_hash bytea primary key,
  opted_out_at timestamptz not null default now(),
  source text not null default 'twilio_stop'
);

alter table public.parking_sms_optouts enable row level security;
revoke all on public.parking_sms_optouts from public, movemate_parking_web;

create or replace function public.parking_sms_is_opted_out(p_phone text)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_phone is not null and exists (
    select 1
    from public.parking_sms_optouts
    where phone_hash = sha256(convert_to(p_phone, 'UTF8'))
  );
$$;

create or replace function public.record_parking_sms_optout(
  p_phone text,
  p_opted_out boolean,
  p_source text default 'twilio_stop'
)
returns void language plpgsql security definer set search_path = '' as $$
declare
  clean_phone text := nullif(btrim(p_phone), '');
  clean_source text := coalesce(nullif(btrim(p_source), ''), 'twilio_stop');
begin
  if clean_phone is null then
    return;
  end if;
  if coalesce(p_opted_out, true) then
    insert into public.parking_sms_optouts (phone_hash, opted_out_at, source)
    values (sha256(convert_to(clean_phone, 'UTF8')), now(), clean_source)
    on conflict (phone_hash) do update
      set opted_out_at = now(),
          source = excluded.source;
    perform public.delete_parking_saved_details(clean_phone);
  else
    delete from public.parking_sms_optouts
    where phone_hash = sha256(convert_to(clean_phone, 'UTF8'));
  end if;
end;
$$;

-- 3. Plan limits and operator override validation (adds monthly_sms, preserves all existing keys).
create or replace function public.parking_plan_limits(p_tier text)
returns jsonb language sql immutable set search_path = '' as $$
  select case p_tier
    when 'group' then '{"max_areas":100,"max_staff":200,"analytics_days":90,"csv_export":true,"special_events":true,"driver_moves":true,"bulk_messages":true,"confirmation_sms":true,"monthly_sms":10000}'
    when 'venue' then '{"max_areas":100,"max_staff":25,"analytics_days":90,"csv_export":true,"special_events":true,"driver_moves":true,"bulk_messages":true,"confirmation_sms":false,"monthly_sms":2000}'
    else '{"max_areas":3,"max_staff":2,"analytics_days":30,"csv_export":false,"special_events":false,"driver_moves":true,"bulk_messages":false,"confirmation_sms":false,"monthly_sms":300}'
  end::jsonb;
$$;

create or replace function public.parking_clean_limit_overrides(p_overrides jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
  from jsonb_each(coalesce(p_overrides, '{}'::jsonb)) e
  where (e.key in ('max_areas', 'max_staff', 'analytics_days') and jsonb_typeof(e.value) = 'number'
          and (e.value)::text ~ '^[0-9]{1,4}$')
     or (e.key = 'monthly_sms' and jsonb_typeof(e.value) = 'number'
          and (e.value)::text ~ '^[0-9]{1,6}$')
     or (e.key in ('csv_export', 'special_events', 'driver_moves', 'bulk_messages', 'confirmation_sms')
          and jsonb_typeof(e.value) = 'boolean');
$$;

-- 4. Monthly SMS usage reporting and quota enforcement (UK calendar month).
create or replace function public.parking_venue_sms_usage(p_venue uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  month_start timestamptz := (date_trunc('month', now() at time zone 'Europe/London')) at time zone 'Europe/London';
  used_count integer;
  monthly_limit integer;
begin
  if (
    current_user = 'movemate_parking_web'
    or session_user = 'movemate_parking_web'
    or current_setting('role', true) = 'movemate_parking_web'
  ) and not public.parking_has_access(p_venue) then
    raise exception 'Venue access denied.' using errcode = '42501';
  end if;

  select count(*)::int into used_count
  from public.parking_move_requests
  where venue_id = p_venue
    and status <> 'failed'
    and created_at >= month_start;

  monthly_limit := coalesce((public.parking_venue_limits(p_venue)->>'monthly_sms')::int, 300);

  return jsonb_build_object(
    'used', used_count,
    'monthly_limit', monthly_limit,
    'remaining', greatest(0, monthly_limit - used_count),
    'month_start', month_start
  );
end;
$$;

create or replace function public.parking_check_sms_quota(p_venue uuid, p_count integer default 1)
returns void language plpgsql security definer set search_path = '' as $$
declare
  month_start timestamptz := (date_trunc('month', now() at time zone 'Europe/London')) at time zone 'Europe/London';
  used_count integer;
  monthly_limit integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text || ':sms_quota', 6));

  select count(*)::int into used_count
  from public.parking_move_requests
  where venue_id = p_venue
    and status <> 'failed'
    and created_at >= month_start;

  monthly_limit := coalesce((public.parking_venue_limits(p_venue)->>'monthly_sms')::int, 300);

  if used_count + greatest(coalesce(p_count, 1), 1) > monthly_limit then
    raise exception 'Monthly SMS limit (% messages) reached for this venue. Upgrade your plan or contact MoveMate support.', monthly_limit
      using errcode = 'P0429';
  end if;
end;
$$;

-- 5. Reservation functions updated with opt-out checks and monthly SMS quota enforcement.
-- Preserves all 003/006/007 behavior ({area} templates, p_visits, cooldowns ignoring failed, anti-enumeration).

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
  if public.parking_sms_is_opted_out(visit.phone) then
    raise exception 'This driver has opted out of SMS messages. Please contact them in person.' using errcode = '22023';
  end if;
  perform public.parking_check_sms_quota(p_venue, 1);

  insert into public.parking_move_requests (venue_id, visit_id, plate, kind, sent_by)
  values (p_venue, p_visit, visit.plate, 'move', p_actor) returning id into request_id;
  phone := visit.phone;
  select replace(replace(replace(v.sms_template, '{plate}', visit.plate), '{venue}', v.name),
                 '{area}', coalesce(a.name, 'the car park'))
    into message
  from public.parking_venues v
  left join public.parking_areas a on a.venue_id = v.id and a.id = visit.area_id
  where v.id = p_venue;
  return next;
end;
$$;

create or replace function public.reserve_parking_driver_move(p_venue uuid, p_plate text)
returns table (request_id uuid, phone text, message text, outcome text)
language plpgsql security definer set search_path = '' as $$
declare
  venue public.parking_venues%rowtype;
  visit public.parking_visits%rowtype;
  area_name text;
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

  if public.parking_sms_is_opted_out(visit.phone) then
    outcome := 'opted_out';
    return next;
    return;
  end if;

  perform public.parking_check_sms_quota(p_venue, 1);

  insert into public.parking_move_requests (venue_id, visit_id, plate, kind, sent_by)
  values (p_venue, visit.id, visit.plate, 'driver', 'driver') returning id into request_id;
  phone := visit.phone;
  select a.name into area_name
  from public.parking_areas a
  where a.venue_id = p_venue and a.id = visit.area_id;
  message := replace(replace(replace(venue.sms_template, '{plate}', visit.plate), '{venue}', venue.name),
                     '{area}', coalesce(area_name, 'the car park'));
  outcome := 'sent';
  return next;
end;
$$;

create or replace function public.reserve_parking_saved_move(p_actor text, p_venue uuid, p_plate text)
returns table (request_id uuid, phone text, message text) language plpgsql security definer set search_path = '' as $$
declare
  venue public.parking_venues%rowtype;
  saved public.parking_saved_vehicles%rowtype;
  area_name text;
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
  if public.parking_sms_is_opted_out(saved.phone) then
    raise exception 'This driver has opted out of SMS messages. Please contact them in person.' using errcode = '22023';
  end if;
  perform public.parking_check_sms_quota(p_venue, 1);

  insert into public.parking_move_requests (venue_id, visit_id, plate, kind, sent_by)
  values (p_venue, null, plate_value, 'saved', p_actor) returning id into request_id;
  phone := saved.phone;
  select a.name into area_name
  from public.parking_visits pv
  join public.parking_areas a on a.venue_id = pv.venue_id and a.id = pv.area_id
  where pv.venue_id = p_venue and pv.plate = plate_value and pv.expires_at > clock_timestamp()
  order by pv.created_at desc
  limit 1;
  message := replace(replace(replace(venue.sms_template, '{plate}', plate_value), '{venue}', venue.name),
                     '{area}', coalesce(area_name, 'the car park'));
  return next;
end;
$$;

create or replace function public.reserve_parking_bulk_move(p_actor text, p_venue uuid, p_area uuid, p_message text, p_visits uuid[])
returns table (request_id uuid, phone text, message text) language plpgsql security definer set search_path = '' as $$
declare
  venue public.parking_venues%rowtype;
  clean_msg text := btrim(coalesce(p_message, ''));
  recipients jsonb;
  recipient_count integer;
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
  if p_visits is not null and (cardinality(p_visits) < 1 or cardinality(p_visits) > 500) then
    raise exception 'Choose between 1 and 500 vehicles.' using errcode = '22023';
  end if;
  select * into venue from public.parking_venues where id = p_venue for share;
  if not found then raise exception 'Venue unavailable.' using errcode = 'P0002'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text || ':bulk', 5));

  select coalesce(jsonb_agg(jsonb_build_object(
    'visit_id', r.visit_id,
    'plate', r.plate,
    'phone', r.phone,
    'area_name', r.area_name
  )), '[]'::jsonb)
  into recipients
  from (
    select distinct on (v.phone) v.id as visit_id, v.plate, v.phone, a.name as area_name
    from public.parking_visits v
    left join public.parking_areas a on a.venue_id = v.venue_id and a.id = v.area_id
    where v.venue_id = p_venue
      and (p_area is null or v.area_id = p_area)
      and (p_visits is null or v.id = any(p_visits))
      and v.expires_at > clock_timestamp()
      and v.phone is not null
      and not public.parking_sms_is_opted_out(v.phone)
      and not exists (
        select 1 from public.parking_move_requests mr
        where mr.visit_id = v.id and mr.kind = 'bulk' and mr.status <> 'failed'
          and mr.created_at > clock_timestamp() - interval '5 minutes'
      )
    order by v.phone, v.created_at desc
  ) r;

  recipient_count := jsonb_array_length(recipients);
  if recipient_count > 0 then
    perform public.parking_check_sms_quota(p_venue, recipient_count);
  end if;

  for rec in
    select *
    from jsonb_to_recordset(recipients) as x(visit_id uuid, plate text, phone text, area_name text)
  loop
    insert into public.parking_move_requests (venue_id, visit_id, plate, kind, sent_by)
    values (p_venue, rec.visit_id, rec.plate, 'bulk', p_actor)
    returning id into request_id;
    phone := rec.phone;
    message := replace(replace(replace(clean_msg, '{plate}', rec.plate), '{venue}', venue.name),
                       '{area}', coalesce(rec.area_name, 'the car park'));
    return next;
  end loop;
end;
$$;

create or replace function public.reserve_parking_bulk_move(p_actor text, p_venue uuid, p_area uuid, p_message text)
returns table (request_id uuid, phone text, message text) language sql security definer set search_path = '' as $$
  select * from public.reserve_parking_bulk_move(p_actor, p_venue, p_area, p_message, null::uuid[]);
$$;

-- 6. Twilio delivery status callback updater.
create or replace function public.update_parking_sms_delivery(
  p_provider_id text,
  p_delivery_status text,
  p_error_code text default null
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  clean_sid text := nullif(btrim(p_provider_id), '');
  clean_status text := nullif(lower(btrim(p_delivery_status)), '');
  clean_error text := nullif(btrim(p_error_code), '');
begin
  if clean_sid is null or clean_status is null then
    return false;
  end if;
  update public.parking_move_requests
  set delivery_status = clean_status,
      delivery_error_code = clean_error,
      delivered_at = case
        when clean_status = 'delivered' then coalesce(delivered_at, now())
        else delivered_at
      end,
      status = case
        when clean_status in ('failed', 'undelivered') then 'failed'
        else status
      end
  where provider_id = clean_sid;
  return found;
end;
$$;

-- 7. Function permissions.
revoke all on function
  public.parking_plan_limits(text),
  public.parking_clean_limit_overrides(jsonb),
  public.parking_sms_is_opted_out(text),
  public.record_parking_sms_optout(text, boolean, text),
  public.parking_venue_sms_usage(uuid),
  public.parking_check_sms_quota(uuid, integer),
  public.update_parking_sms_delivery(text, text, text),
  public.reserve_parking_move_request(text, uuid, uuid),
  public.reserve_parking_driver_move(uuid, text),
  public.reserve_parking_saved_move(text, uuid, text),
  public.reserve_parking_bulk_move(text, uuid, uuid, text, uuid[]),
  public.reserve_parking_bulk_move(text, uuid, uuid, text)
from public, movemate_parking_web;

grant execute on function
  public.parking_plan_limits(text),
  public.parking_venue_sms_usage(uuid)
to movemate_parking_web;

commit;
