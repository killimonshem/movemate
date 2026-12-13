-- Venue admin redesign.
--  * Records who paused registration (archived_by).
--  * Owners can invite another owner and change a member's access (staff <-> owner).
--    The last owner can never be demoted.
--  * Staff can text a chosen set of active visits, not just everyone or one area.
--  * Move wording can use {area}, filled with the parking area's name.
-- Safe to run more than once.
begin;

alter table public.parking_venues add column if not exists archived_by text;

-- Staff see only the last three digits of a driver's number. The full number stays unreadable
-- to browser requests; this column clears itself when the number is removed.
alter table public.parking_visits add column if not exists phone_last3 text
  generated always as (case when phone is not null then right(phone, 3) end) stored;
grant select (phone_last3) on public.parking_visits to movemate_parking_web;

create or replace function public.archive_parking_venue(p_venue uuid, p_archived boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.parking_has_access(p_venue, true) then
    raise exception 'Only venue owners can archive or restore a venue.' using errcode = '42501';
  end if;
  update public.parking_venues
  set archived_at = case when coalesce(p_archived, true) then now() else null end,
      archived_by = case when coalesce(p_archived, true) then parking_identity.email() else null end
  where id = p_venue;
end;
$$;

-- Invites with a role. Owner invites don't use a staff seat.
create or replace function public.create_parking_invite(p_actor text, p_venue uuid, p_email text, p_token uuid, p_role text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  recipient text := lower(btrim(p_email));
  invite_role text := coalesce(p_role, 'staff');
  invite_id uuid;
  max_staff int := coalesce((public.parking_venue_limits(p_venue)->>'max_staff')::int, 0);
begin
  if invite_role not in ('owner', 'staff') then
    raise exception 'Choose staff or owner access.' using errcode = '22023';
  end if;
  perform 1 from public.parking_members where venue_id = p_venue and user_id = p_actor and role = 'owner' for share;
  if not found then raise exception 'Only owners can invite staff.' using errcode = '42501'; end if;
  if recipient is null or recipient !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or char_length(recipient) > 254 then
    raise exception 'Enter a valid email address.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text, 2));
  if exists (select 1 from public.parking_members where venue_id = p_venue and lower(email) = recipient) then
    raise exception 'This email already has venue access.' using errcode = '23505';
  end if;
  if invite_role = 'staff' and
    (select count(*) from public.parking_members where venue_id = p_venue and role = 'staff')
    + (select count(*) from public.parking_invites where venue_id = p_venue and role = 'staff'
         and expires_at > now() and email <> recipient)
    >= max_staff then
    raise exception 'Your plan includes up to % staff accounts. Revoke one or upgrade to add more.', max_staff using errcode = '22023';
  end if;
  if exists (select 1 from public.parking_invites where venue_id = p_venue and email = recipient and created_at > now() - interval '1 minute')
    or (select count(*) from public.parking_invites where venue_id = p_venue and created_at > now() - interval '1 hour') >= 20 then
    raise exception 'Too many invitations. Try again later.' using errcode = '23505';
  end if;
  insert into public.parking_invites(venue_id, email, token_hash, role)
  values (p_venue, recipient, sha256(convert_to(p_token::text, 'UTF8')), invite_role)
  on conflict (venue_id, email) do update set token_hash = excluded.token_hash, role = excluded.role,
    expires_at = excluded.expires_at, created_at = excluded.created_at, id = excluded.id
  returning id into invite_id;
  return invite_id;
end;
$$;

create or replace function public.create_parking_invite(p_actor text, p_venue uuid, p_email text, p_token uuid)
returns uuid language sql security definer set search_path = '' as $$
  select public.create_parking_invite(p_actor, p_venue, p_email, p_token, 'staff');
$$;

create or replace function public.set_parking_member_role(p_venue uuid, p_user text, p_role text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  max_staff int := coalesce((public.parking_venue_limits(p_venue)->>'max_staff')::int, 0);
  current_role_name text;
begin
  if not public.parking_has_access(p_venue, true) then
    raise exception 'Only owners can change access.' using errcode = '42501';
  end if;
  if p_role not in ('owner', 'staff') then
    raise exception 'Choose staff or owner access.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text, 2));
  select role into current_role_name from public.parking_members where venue_id = p_venue and user_id = p_user for update;
  if not found then raise exception 'This person no longer has access.' using errcode = 'P0002'; end if;
  if current_role_name = p_role then return; end if;
  if p_role = 'staff' then
    if (select count(*) from public.parking_members where venue_id = p_venue and role = 'owner') <= 1 then
      raise exception 'A venue needs at least one owner.' using errcode = '22023';
    end if;
    if (select count(*) from public.parking_members where venue_id = p_venue and role = 'staff')
      + (select count(*) from public.parking_invites where venue_id = p_venue and role = 'staff' and expires_at > now())
      >= max_staff then
      raise exception 'Your plan includes up to % staff accounts.', max_staff using errcode = '22023';
    end if;
  end if;
  update public.parking_members set role = p_role where venue_id = p_venue and user_id = p_user;
end;
$$;

-- Single move request: same rules as before, plus {area}.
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
  select replace(replace(replace(v.sms_template, '{plate}', visit.plate), '{venue}', v.name),
                 '{area}', coalesce(a.name, 'the car park'))
    into message
  from public.parking_venues v
  left join public.parking_areas a on a.venue_id = v.id and a.id = visit.area_id
  where v.id = p_venue;
  return next;
end;
$$;

-- Bulk message to everyone, one area, or a chosen list of visits (p_visits).
create or replace function public.reserve_parking_bulk_move(p_actor text, p_venue uuid, p_area uuid, p_message text, p_visits uuid[])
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
  if p_visits is not null and (cardinality(p_visits) < 1 or cardinality(p_visits) > 500) then
    raise exception 'Choose between 1 and 500 vehicles.' using errcode = '22023';
  end if;
  select * into venue from public.parking_venues where id = p_venue for share;
  if not found then raise exception 'Venue unavailable.' using errcode = 'P0002'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text || ':bulk', 5));

  for rec in
    select distinct on (v.phone) v.id as visit_id, v.plate, v.phone, a.name as area_name
    from public.parking_visits v
    left join public.parking_areas a on a.venue_id = v.venue_id and a.id = v.area_id
    where v.venue_id = p_venue
      and (p_area is null or v.area_id = p_area)
      and (p_visits is null or v.id = any(p_visits))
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

revoke all on function
  public.create_parking_invite(text, uuid, text, uuid, text),
  public.reserve_parking_bulk_move(text, uuid, uuid, text, uuid[]),
  public.set_parking_member_role(uuid, text, text)
from public, movemate_parking_web;
grant execute on function public.set_parking_member_role(uuid, text, text) to movemate_parking_web;

commit;
