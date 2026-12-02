-- The HTTP function sets identity transaction-locally after verifying a Neon Auth token.
begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'movemate_parking_web') then
    create role movemate_parking_web nologin noinherit;
  end if;
end;
$$;
grant movemate_parking_web to current_user;
grant usage on schema public to movemate_parking_web;

create schema parking_identity;
revoke all on schema parking_identity from public;
grant usage on schema parking_identity to movemate_parking_web;
create function parking_identity.user_id() returns text
language sql stable set search_path = '' as $$
  select nullif(current_setting('movemate.user_id',true),'');
$$;
create function parking_identity.email() returns text
language sql stable set search_path = '' as $$
  select nullif(current_setting('movemate.email',true),'');
$$;
create table public.parking_venues (
  id uuid primary key default gen_random_uuid(),
  created_by text not null,
  draft_id uuid not null,
  name text not null check (char_length(name) between 1 and 100),
  site_name text not null default '' check (char_length(site_name) <= 100),
  address text not null default '' check (char_length(address) <= 160),
  instructions text not null default '' check (char_length(instructions) <= 160),
  logo_url text check (char_length(logo_url) <= 2800000 and logo_url ~ '^data:image/(png|svg\+xml);base64,'),
  weekly_hours jsonb,
  visit_expiry text not null check (visit_expiry in ('closing','duration')),
  allow_saved_details boolean not null default false,
  sms_template text not null default 'MoveMate: Please move your vehicle {plate} at {venue}. Another driver needs to leave.' check (char_length(sms_template) between 1 and 650),
  unique (created_by, draft_id),
  check (visit_expiry <> 'closing' or weekly_hours is not null)
);

create table public.parking_areas (
  id uuid primary key default gen_random_uuid(),
  venue_id uuid not null references public.parking_venues(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 100),
  active boolean not null default true,
  unique (venue_id, id)
);

create table public.parking_members (
  venue_id uuid not null references public.parking_venues(id) on delete cascade,
  user_id text not null,
  email text not null,
  role text not null check (role in ('owner','staff')),
  primary key (venue_id, user_id)
);

create table public.parking_invites (
  id uuid primary key default gen_random_uuid(),
  venue_id uuid not null references public.parking_venues(id) on delete cascade,
  email text not null,
  token_hash bytea not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '7 days',
  unique (venue_id, email)
);

create table public.parking_visits (
  id uuid primary key default gen_random_uuid(),
  venue_id uuid not null references public.parking_venues(id) on delete cascade,
  area_id uuid,
  plate text not null,
  phone text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  foreign key (venue_id, area_id) references public.parking_areas(venue_id,id)
);

create index parking_visits_lookup on public.parking_visits (venue_id, plate, expires_at desc);

create index parking_visits_contact_expiry on public.parking_visits(expires_at) where phone is not null;

create table public.parking_saved_vehicles (
  venue_id uuid not null references public.parking_venues(id) on delete cascade,
  plate text not null,
  phone text not null,
  primary key (venue_id, plate, phone)
);

create table public.parking_move_requests (
  id uuid primary key default gen_random_uuid(),
  venue_id uuid not null references public.parking_venues(id) on delete cascade,
  visit_id uuid not null references public.parking_visits(id) on delete cascade,
  sent_by text,
  created_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending','accepted','failed')),
  provider_id text
);

create index parking_move_cooldown on public.parking_move_requests(visit_id, created_at desc);
create table public.parking_verification_attempts (
  phone_hash bytea not null,
  created_at timestamptz not null default now()
);
alter table public.parking_verification_attempts enable row level security;
revoke all on public.parking_verification_attempts from public;

create index parking_saved_phone on public.parking_saved_vehicles(phone);

alter table public.parking_venues enable row level security;
alter table public.parking_areas enable row level security;
alter table public.parking_members enable row level security;
alter table public.parking_visits enable row level security;
alter table public.parking_saved_vehicles enable row level security;
alter table public.parking_move_requests enable row level security;
alter table public.parking_invites enable row level security;

revoke all on public.parking_venues, public.parking_areas, public.parking_members,
  public.parking_visits, public.parking_saved_vehicles, public.parking_move_requests,
  public.parking_invites from public, movemate_parking_web;

create function public.parking_has_access(p_venue uuid, p_owner boolean default false)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.parking_members
    where venue_id = p_venue and user_id = parking_identity.user_id() and (not p_owner or role = 'owner'));
$$;

revoke all on function public.parking_has_access(uuid,boolean) from public, movemate_parking_web;
grant execute on function public.parking_has_access(uuid,boolean) to movemate_parking_web;

create policy parking_member_venues on public.parking_venues for select to movemate_parking_web using (public.parking_has_access(id));
create policy parking_member_areas on public.parking_areas for select to movemate_parking_web using (public.parking_has_access(venue_id));
create policy parking_read_members on public.parking_members for select to movemate_parking_web
  using (user_id = (select parking_identity.user_id()) or public.parking_has_access(venue_id, true));
create policy parking_member_visits on public.parking_visits for select to movemate_parking_web using (public.parking_has_access(venue_id));
create policy parking_member_saved on public.parking_saved_vehicles for select to movemate_parking_web using (public.parking_has_access(venue_id));
create policy parking_member_requests on public.parking_move_requests for select to movemate_parking_web using (public.parking_has_access(venue_id));
create policy parking_owner_invites on public.parking_invites for select to movemate_parking_web using (public.parking_has_access(venue_id,true));

grant select on public.parking_venues, public.parking_areas, public.parking_members, public.parking_move_requests to movemate_parking_web;
grant select (id, venue_id, area_id, plate, created_at, expires_at) on public.parking_visits to movemate_parking_web;
grant select (venue_id, plate) on public.parking_saved_vehicles to movemate_parking_web;
grant select (id, venue_id, email, expires_at) on public.parking_invites to movemate_parking_web;

create function public.save_parking_venue(p_draft uuid, p_venue uuid, p_settings jsonb, p_areas jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  actor text := parking_identity.user_id();
  target uuid := p_venue;
  hours jsonb := nullif(p_settings->'weekly_hours', 'null'::jsonb);
  area record;
  keep_ids uuid[] := '{}';
begin
  if actor is null then raise exception 'Sign in to publish a venue.' using errcode = '42501'; end if;
  if target is not null and not public.parking_has_access(target,true) then
    raise exception 'Only venue owners can edit settings.' using errcode = '42501';
  end if;
  if p_settings is null or nullif(btrim(p_settings->>'name'),'') is null
    or p_areas is null or jsonb_typeof(p_areas) <> 'array' or jsonb_array_length(p_areas) > 100 then
    raise exception 'Enter a venue name and use up to 100 parking areas.' using errcode = '22023';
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
    insert into public.parking_venues (created_by, draft_id, name, site_name, address, instructions, logo_url,
      weekly_hours, visit_expiry, allow_saved_details)
    values (actor, p_draft, btrim(p_settings->>'name'), coalesce(p_settings->>'site_name',''),
      coalesce(p_settings->>'address',''), coalesce(p_settings->>'instructions',''), p_settings->>'logo_url',
      hours, p_settings->>'visit_expiry', coalesce((p_settings->>'allow_saved_details')::boolean,false))
    on conflict (created_by, draft_id) do nothing returning id into target;
    if target is null then
      return (select id from public.parking_venues where created_by = actor and draft_id = p_draft);
    end if;
    insert into public.parking_members (venue_id, user_id, email, role)
    values (target, actor, coalesce(parking_identity.email(),''), 'owner');
  else
    update public.parking_venues set name = btrim(p_settings->>'name'),
      site_name = coalesce(p_settings->>'site_name',''), address = coalesce(p_settings->>'address',''),
      instructions = coalesce(p_settings->>'instructions',''), logo_url = p_settings->>'logo_url',
      weekly_hours = hours, visit_expiry = p_settings->>'visit_expiry',
      allow_saved_details = coalesce((p_settings->>'allow_saved_details')::boolean,false),
      sms_template = coalesce(nullif(btrim(p_settings->>'sms_template'),''),sms_template)
    where id = target;
  end if;

  for area in select * from jsonb_to_recordset(p_areas) as a(id uuid, name text) loop
    if area.id is null then
      insert into public.parking_areas (venue_id, name) values (target,btrim(area.name)) returning id into area.id;
    else
      update public.parking_areas set name = btrim(area.name), active = true where id = area.id and venue_id = target;
      if not found then raise exception 'Parking area is unavailable.' using errcode = '22023'; end if;
    end if;
    keep_ids := array_append(keep_ids,area.id);
  end loop;
  update public.parking_areas set active = false where venue_id = target and not (id = any(keep_ids)) and active;
  return target;
end;
$$;

-- Times follow the UK calendar, including overnight opening and clock changes.
create function public.parking_closing_time(p_hours jsonb, instant timestamptz)
returns timestamptz language sql stable set search_path = '' as $$
  select max(bounds.closes) from generate_series(0,1) as days(offset_days)
  cross join lateral (select (instant at time zone 'Europe/London')::date - days.offset_days as day) d
  cross join jsonb_to_recordset(p_hours) as weekly(day_of_week int, start_time time, end_time time)
  cross join lateral (
    select (d.day + weekly.start_time) at time zone 'Europe/London' as opens,
      (d.day + (weekly.end_time < weekly.start_time)::int + weekly.end_time) at time zone 'Europe/London' as closes
  ) bounds
  where weekly.day_of_week = extract(dow from d.day) and instant >= bounds.opens and instant < bounds.closes;
$$;

create function public.resolve_parking_venue(p_venue uuid, p_area uuid default null)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', v.id, 'name', v.name, 'site_name', v.site_name, 'address', v.address,
    'instructions', v.instructions, 'logo_url', v.logo_url, 'allow_saved_details', v.allow_saved_details,
    'accepting_registrations', v.weekly_hours is null or public.parking_closing_time(v.weekly_hours,now()) is not null,
    'next_opening', (
      select min((d.day + weekly.start_time) at time zone 'Europe/London')
      from generate_series(0,7) days(offset_days)
      cross join lateral (select (now() at time zone 'Europe/London')::date + days.offset_days as day) d
      cross join jsonb_to_recordset(v.weekly_hours) as weekly(day_of_week int, start_time time)
      where weekly.day_of_week = extract(dow from d.day) and (d.day + weekly.start_time) at time zone 'Europe/London' > now()
    ), 'area_id', a.id, 'area_name', a.name)
  from public.parking_venues v
  left join public.parking_areas a on a.venue_id = v.id and a.id = p_area and a.active
  where v.id = p_venue and (p_area is null or a.id is not null);
$$;

create function public.register_parking_visit(p_venue uuid, p_area uuid, p_plate text, p_phone text,
  p_consent boolean, p_save boolean default false)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  venue public.parking_venues%rowtype;
  instant timestamptz;
  closing timestamptz;
  expiry timestamptz;
  plate_value text := upper(regexp_replace(coalesce(p_plate,''),'\s','','g'));
begin
  if p_consent is distinct from true or plate_value !~ '^[A-Z0-9]{2,8}$'
    or plate_value !~ '[A-Z]' or plate_value !~ '[0-9]' or p_phone is null or p_phone !~ '^\+447[0-9]{9}$' then
    raise exception 'Enter a valid plate and UK mobile number and confirm consent.' using errcode = '22023';
  end if;
  -- Serialize duplicate checks for this plate at this venue.
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text || ':' || plate_value, 0));
  select * into venue from public.parking_venues where id = p_venue for share;
  if not found or (p_area is not null and not exists (
    select 1 from public.parking_areas where venue_id = p_venue and id = p_area and active
  )) then raise exception 'This parking link is unavailable.' using errcode = '22023'; end if;
  instant := clock_timestamp();
  if venue.weekly_hours is not null then
    closing := public.parking_closing_time(venue.weekly_hours, instant);
    if closing is null then raise exception 'Registration is closed. Check the venue opening hours.' using errcode = '22023'; end if;
  end if;
  if exists (select 1 from public.parking_visits where venue_id=p_venue and plate=plate_value and expires_at > instant) then
    raise exception 'This vehicle already has an active visit.' using errcode = '23505';
  end if;
  expiry := case when venue.visit_expiry = 'closing' then closing else instant + interval '4 hours' end;
  insert into public.parking_visits (venue_id,area_id,plate,phone,created_at,expires_at)
  values (p_venue,p_area,plate_value,p_phone,instant,expiry);
  if p_save is true and venue.allow_saved_details then
    insert into public.parking_saved_vehicles (venue_id,plate,phone)
    values (p_venue,plate_value,p_phone) on conflict do nothing;
  end if;
  return expiry;
end;
$$;

create function public.reserve_parking_move_request(p_actor text, p_venue uuid, p_visit uuid)
returns table (request_id uuid, phone text, message text) language plpgsql security definer set search_path = '' as $$
declare
  visit public.parking_visits%rowtype;
begin
  -- Hold membership for the authorization and reservation transaction.
  perform 1 from public.parking_members where venue_id=p_venue and user_id=p_actor for share;
  if not found then raise exception 'Venue access denied.' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_visit::text,1));
  select * into visit from public.parking_visits
  where id=p_visit and venue_id=p_venue and expires_at > clock_timestamp() and parking_visits.phone is not null;
  if not found then raise exception 'This visit is no longer active.' using errcode = '22023'; end if;
  if exists (select 1 from public.parking_move_requests where visit_id=p_visit and created_at > clock_timestamp()-interval '2 minutes') then
    raise exception 'Wait two minutes before sending another move request.' using errcode = '23505';
  end if;
  insert into public.parking_move_requests (venue_id,visit_id,sent_by) values (p_venue,p_visit,p_actor) returning id into request_id;
  phone := visit.phone;
  select replace(replace(sms_template,'{plate}',visit.plate),'{venue}',name) into message from public.parking_venues where id=p_venue;
  return next;
end;
$$;

create function public.create_parking_invite(p_actor text, p_venue uuid, p_email text, p_token uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare recipient text := lower(btrim(p_email)); invite_id uuid;
begin
  perform 1 from public.parking_members where venue_id=p_venue and user_id=p_actor and role='owner' for share;
  if not found then raise exception 'Only owners can invite staff.' using errcode = '42501'; end if;
  if recipient is null or recipient !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or char_length(recipient)>254 then
    raise exception 'Enter a valid email address.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text,2));
  if exists (select 1 from public.parking_members where venue_id=p_venue and lower(email)=recipient) then
    raise exception 'This email already has venue access.' using errcode = '23505';
  end if;
  if exists (select 1 from public.parking_invites where venue_id=p_venue and email=recipient and created_at>now()-interval '1 minute')
    or (select count(*) from public.parking_invites where venue_id=p_venue and created_at>now()-interval '1 hour') >= 20 then
    raise exception 'Too many invitations. Try again later.' using errcode = '23505';
  end if;
  insert into public.parking_invites(venue_id,email,token_hash)
  values(p_venue,recipient,sha256(convert_to(p_token::text,'UTF8')))
  on conflict (venue_id,email) do update set token_hash=excluded.token_hash,
    expires_at=excluded.expires_at, created_at=excluded.created_at, id=excluded.id
  returning id into invite_id;
  return invite_id;
end;
$$;

create function public.accept_parking_invite(p_token uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare invitation public.parking_invites%rowtype;
begin
  if parking_identity.user_id() is null then raise exception 'Sign in with the invited email.' using errcode = '42501'; end if;
  delete from public.parking_invites
  where token_hash=sha256(convert_to(p_token::text,'UTF8')) and expires_at>now()
    and email=lower(parking_identity.email())
  returning * into invitation;
  if not found then raise exception 'This invitation is expired or belongs to a different email.' using errcode = '42501'; end if;
  insert into public.parking_members(venue_id,user_id,email,role)
  values(invitation.venue_id,parking_identity.user_id(),invitation.email,'staff') on conflict do nothing;
  return invitation.venue_id;
end;
$$;

create function public.revoke_parking_access(p_venue uuid, p_user text, p_invite uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.parking_has_access(p_venue,true) then raise exception 'Only owners can revoke access.' using errcode = '42501'; end if;
  if p_user is not null then delete from public.parking_members where venue_id=p_venue and user_id=p_user and role='staff'; end if;
  if p_invite is not null then delete from public.parking_invites where venue_id=p_venue and id=p_invite; end if;
end;
$$;

create function public.delete_parking_saved_details(p_phone text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.parking_saved_vehicles where phone=p_phone;
end;
$$;

create function public.reserve_parking_verification(p_phone text)
returns void language plpgsql set search_path = '' as $$
declare digest bytea := sha256(convert_to(p_phone,'UTF8'));
begin
  perform pg_advisory_xact_lock(87352901);
  if exists (select 1 from public.parking_verification_attempts
    where phone_hash=digest and created_at>now()-interval '1 minute')
    or (select count(*) from public.parking_verification_attempts where created_at>now()-interval '1 hour')>=100 then
    raise exception 'Too many verification requests. Try again later.' using errcode = 'P0429';
  end if;
  insert into public.parking_verification_attempts(phone_hash) values(digest);
end;
$$;

create function public.purge_expired_parking_contacts()
returns void language sql security definer set search_path = '' as $$
  update public.parking_visits set phone=null where expires_at <= now() and phone is not null;
  delete from public.parking_invites where expires_at < now();
  delete from public.parking_verification_attempts where created_at < now()-interval '1 hour';
  update public.parking_move_requests set status='failed' where status='pending' and created_at < now()-interval '5 minutes';
$$;

revoke all on function public.save_parking_venue(uuid,uuid,jsonb,jsonb), public.parking_closing_time(jsonb,timestamptz),
  public.resolve_parking_venue(uuid,uuid), public.register_parking_visit(uuid,uuid,text,text,boolean,boolean),
  public.reserve_parking_move_request(text,uuid,uuid), public.create_parking_invite(text,uuid,text,uuid),
  public.accept_parking_invite(uuid), public.revoke_parking_access(uuid,text,uuid),
  public.delete_parking_saved_details(text), public.reserve_parking_verification(text), public.purge_expired_parking_contacts()
from public, movemate_parking_web;
grant execute on function public.save_parking_venue(uuid,uuid,jsonb,jsonb), public.accept_parking_invite(uuid),
  public.revoke_parking_access(uuid,text,uuid) to movemate_parking_web;
grant execute on function public.resolve_parking_venue(uuid,uuid),
  public.register_parking_visit(uuid,uuid,text,text,boolean,boolean) to movemate_parking_web;

commit;
