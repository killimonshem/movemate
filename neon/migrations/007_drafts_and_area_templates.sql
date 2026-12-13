-- Backend polish from admin redesign handoff:
--  * Fills {area} in driver-initiated and saved-vehicle move texts (falling back to "the car park").
--  * Adds server-side venue setup drafts (parking_venue_drafts) so unfinished setups sync across devices.
--  * Purges abandoned drafts after 90 days in purge_expired_parking_contacts().
-- Safe to run more than once.
begin;

-- Driver-initiated move request: same rules as 003, plus {area}.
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

-- Saved-vehicle move request: same rules as 003, plus {area} from any active visit or fallback.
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

-- Server-side venue setup drafts (one per signed-in user).
create table if not exists public.parking_venue_drafts (
  user_id text primary key,
  draft_id uuid not null default gen_random_uuid(),
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  constraint parking_venue_drafts_payload_object check (jsonb_typeof(payload) = 'object'),
  constraint parking_venue_drafts_payload_size check (octet_length(payload::text) <= 650000)
);

alter table public.parking_venue_drafts enable row level security;
revoke all on public.parking_venue_drafts from public, movemate_parking_web;
drop policy if exists parking_own_draft on public.parking_venue_drafts;
create policy parking_own_draft on public.parking_venue_drafts
  for select to movemate_parking_web
  using (user_id = (select parking_identity.user_id()));
grant select on public.parking_venue_drafts to movemate_parking_web;

create or replace function public.save_parking_draft(p_draft_id uuid, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor text := parking_identity.user_id();
  saved public.parking_venue_drafts%rowtype;
begin
  if actor is null then
    raise exception 'Sign in to save a venue draft.' using errcode = '42501';
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'Draft payload must be a JSON object.' using errcode = '22023';
  end if;
  if octet_length(p_payload::text) > 650000 then
    raise exception 'Draft is too large to save. Try a smaller logo image.' using errcode = '22023';
  end if;

  insert into public.parking_venue_drafts (user_id, draft_id, payload, updated_at)
  values (actor, coalesce(p_draft_id, gen_random_uuid()), p_payload, now())
  on conflict (user_id) do update
    set draft_id = coalesce(p_draft_id, public.parking_venue_drafts.draft_id),
        payload = excluded.payload,
        updated_at = now()
  returning * into saved;

  return jsonb_build_object(
    'draft_id', saved.draft_id,
    'payload', saved.payload,
    'updated_at', saved.updated_at
  );
end;
$$;

create or replace function public.delete_parking_draft()
returns void language plpgsql security definer set search_path = '' as $$
declare
  actor text := parking_identity.user_id();
begin
  if actor is null then
    raise exception 'Sign in to manage venue drafts.' using errcode = '42501';
  end if;
  delete from public.parking_venue_drafts where user_id = actor;
end;
$$;

-- Include abandoned setup drafts in scheduled retention cleanup.
create or replace function public.purge_expired_parking_contacts()
returns void language sql security definer set search_path = '' as $$
  update public.parking_visits set phone = null where expires_at <= now() and phone is not null;
  delete from public.parking_invites where expires_at < now();
  delete from public.parking_verification_attempts where created_at < now() - interval '1 hour';
  delete from public.parking_driver_move_attempts where created_at < now() - interval '1 hour';
  update public.parking_move_requests set status = 'failed'
    where status = 'pending' and created_at < now() - interval '5 minutes';
  -- Retention: plate history and move logs are kept for 12 months; drafts for 90 days.
  delete from public.parking_move_requests where created_at < now() - interval '12 months';
  delete from public.parking_visits where created_at < now() - interval '12 months';
  delete from public.parking_special_events where event_date < (now() at time zone 'Europe/London')::date - 30;
  delete from public.parking_venue_drafts where updated_at < now() - interval '90 days';
$$;

revoke all on function
  public.reserve_parking_driver_move(uuid, text),
  public.reserve_parking_saved_move(text, uuid, text),
  public.purge_expired_parking_contacts(),
  public.save_parking_draft(uuid, jsonb),
  public.delete_parking_draft()
from public, movemate_parking_web;

-- Allow owners to read invite roles in the Team screen (column added in 005).
grant select (role) on public.parking_invites to movemate_parking_web;

grant execute on function
  public.save_parking_draft(uuid, jsonb),
  public.delete_parking_draft()
to movemate_parking_web;

commit;
