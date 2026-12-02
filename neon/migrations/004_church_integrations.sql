-- Church integrations groundwork.
--  * Planning Center (OAuth 2): encrypted tokens per venue, service-time sync into special hours,
--    staff import from a People list, regulars import from a People custom field.
--  * Member list import (CSV from any ChMS / Church Center export) into saved regulars, with the
--    owner's declaration that members agreed to parking texts.
--  * Special hours remember where they came from, so a sync never overwrites hours set by hand.
-- Tokens are encrypted in the function (INTEGRATION_ENCRYPTION_KEY) and the table is never
-- readable by browser requests. Safe to run more than once.
begin;

create table if not exists public.parking_integrations (
  venue_id uuid not null references public.parking_venues(id) on delete cascade,
  provider text not null check (provider in ('planning_center')),
  connected_by text not null,
  external_org text,
  credentials text not null,            -- AES-256-GCM ciphertext; never returned to the browser
  access_expires_at timestamptz,
  settings jsonb not null default '{}'::jsonb,
  last_synced_at timestamptz,
  last_sync_result jsonb,
  created_at timestamptz not null default now(),
  primary key (venue_id, provider)
);
alter table public.parking_integrations enable row level security;
revoke all on public.parking_integrations from public, movemate_parking_web;

create table if not exists public.parking_oauth_states (
  state_hash bytea primary key,
  venue_id uuid not null references public.parking_venues(id) on delete cascade,
  provider text not null,
  user_id text not null,
  expires_at timestamptz not null default now() + interval '10 minutes'
);
alter table public.parking_oauth_states enable row level security;
revoke all on public.parking_oauth_states from public, movemate_parking_web;

alter table public.parking_special_events
  add column if not exists source text not null default 'manual';
alter table public.parking_saved_vehicles
  add column if not exists source text not null default 'driver',
  add column if not exists label text,
  add column if not exists imported_by text,
  add column if not exists imported_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'parking_special_events_source_check') then
    alter table public.parking_special_events add constraint parking_special_events_source_check
      check (source in ('manual', 'planning_center'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'parking_saved_vehicles_source_check') then
    alter table public.parking_saved_vehicles add constraint parking_saved_vehicles_source_check
      check (source in ('driver', 'import', 'planning_center'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'parking_saved_vehicles_label_check') then
    alter table public.parking_saved_vehicles add constraint parking_saved_vehicles_label_check
      check (label is null or char_length(label) <= 80);
  end if;
end;
$$;

-- Browser-safe view of a venue's integrations (no credentials).
create or replace function public.parking_integration_status(p_venue uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.parking_has_access(p_venue, true) then
    raise exception 'Only venue owners can manage integrations.' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'planning_center', (
      select jsonb_build_object(
        'connected', true, 'organization', i.external_org, 'settings', i.settings,
        'last_synced_at', i.last_synced_at, 'last_sync_result', i.last_sync_result)
      from public.parking_integrations i where i.venue_id = p_venue and i.provider = 'planning_center'
    ),
    'imported_regulars', (
      select count(*)::int from public.parking_saved_vehicles where venue_id = p_venue and source <> 'driver'
    )
  );
end;
$$;

create or replace function public.update_parking_integration_settings(p_venue uuid, p_provider text, p_settings jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare clean jsonb;
begin
  if not public.parking_has_access(p_venue, true) then
    raise exception 'Only venue owners can manage integrations.' using errcode = '42501';
  end if;
  if jsonb_typeof(p_settings) <> 'object' then raise exception 'Invalid settings.' using errcode = '22023'; end if;
  clean := jsonb_strip_nulls(jsonb_build_object(
    'service_type_ids', case when jsonb_typeof(p_settings->'service_type_ids') = 'array'
      then (select jsonb_agg(value) from (
        select value from jsonb_array_elements_text(p_settings->'service_type_ids') where value ~ '^[0-9]{1,15}$' limit 20) ids)
      end,
    'open_before_minutes', least(greatest(coalesce((p_settings->>'open_before_minutes')::int, 30), 0), 240),
    'close_after_minutes', least(greatest(coalesce((p_settings->>'close_after_minutes')::int, 60), 0), 480),
    'auto_sync', coalesce((p_settings->>'auto_sync')::boolean, false)
  ));
  update public.parking_integrations set settings = clean where venue_id = p_venue and provider = p_provider;
  if not found then raise exception 'Connect the integration first.' using errcode = 'P0002'; end if;
end;
$$;

create or replace function public.disconnect_parking_integration(p_venue uuid, p_provider text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.parking_has_access(p_venue, true) then
    raise exception 'Only venue owners can manage integrations.' using errcode = '42501';
  end if;
  delete from public.parking_integrations where venue_id = p_venue and provider = p_provider;
  -- Future synced hours go too; past ones are already history.
  delete from public.parking_special_events
  where venue_id = p_venue and source = p_provider and event_date >= (now() at time zone 'Europe/London')::date;
end;
$$;

-- Function-role only: called by the OAuth start step after the user's ownership was checked.
create or replace function public.create_parking_oauth_state(p_user text, p_venue uuid, p_provider text, p_state text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.parking_members where venue_id = p_venue and user_id = p_user and role = 'owner') then
    raise exception 'Only venue owners can connect integrations.' using errcode = '42501';
  end if;
  delete from public.parking_oauth_states where expires_at < now();
  insert into public.parking_oauth_states (state_hash, venue_id, provider, user_id)
  values (sha256(convert_to(p_state, 'UTF8')), p_venue, p_provider, p_user);
end;
$$;

create or replace function public.consume_parking_oauth_state(p_state text)
returns table (venue_id uuid, provider text, user_id text) language sql security definer set search_path = '' as $$
  delete from public.parking_oauth_states s
  where s.state_hash = sha256(convert_to(coalesce(p_state, ''), 'UTF8')) and s.expires_at > now()
  returning s.venue_id, s.provider, s.user_id;
$$;

-- Replaces Planning Center-sourced special hours from p_from onwards with p_days
-- ([{date, name, start_time, end_time}]). Hours an owner set by hand always win.
create or replace function public.apply_parking_synced_hours(p_venue uuid, p_provider text, p_from date, p_days jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  added int := 0;
  skipped int := 0;
  day jsonb;
begin
  if not coalesce((public.parking_venue_limits(p_venue)->>'special_events')::boolean, false) then
    raise exception 'Syncing service times needs special hours, included in Pro Venue and Venue Group.' using errcode = '42501';
  end if;
  delete from public.parking_special_events where venue_id = p_venue and source = p_provider and event_date >= p_from;
  for day in select * from jsonb_array_elements(coalesce(p_days, '[]'::jsonb)) limit 200 loop
    if (day->>'date') !~ '^\d{4}-\d{2}-\d{2}$' or (day->>'start_time') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      or (day->>'end_time') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' or day->>'start_time' = day->>'end_time'
      or (day->>'date')::date < p_from then
      skipped := skipped + 1;
      continue;
    end if;
    insert into public.parking_special_events (venue_id, event_date, name, is_closed, start_time, end_time, source)
    values (p_venue, (day->>'date')::date, left(coalesce(nullif(btrim(day->>'name'), ''), 'Services'), 100), false,
      day->>'start_time', day->>'end_time', p_provider)
    on conflict (venue_id, event_date) do nothing;
    if found then added := added + 1; else skipped := skipped + 1; end if;
  end loop;
  return jsonb_build_object('added', added, 'skipped', skipped);
end;
$$;

create or replace function public.record_parking_integration_sync(
  p_venue uuid, p_provider text, p_credentials text, p_expires timestamptz, p_result jsonb
)
returns void language sql security definer set search_path = '' as $$
  update public.parking_integrations set
    credentials = coalesce(p_credentials, credentials),
    access_expires_at = coalesce(p_expires, access_expires_at),
    last_synced_at = case when p_result is not null then now() else last_synced_at end,
    last_sync_result = coalesce(p_result, last_sync_result)
  where venue_id = p_venue and provider = p_provider;
$$;

-- Imports regulars ([{plate, phone, label}]) into saved details. The owner must declare that the
-- people on the list agreed to receive parking texts; each import is stamped with who and when.
create or replace function public.import_parking_regulars(
  p_actor text, p_venue uuid, p_source text, p_rows jsonb, p_consent boolean
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  row_data jsonb;
  plate_value text;
  phone_value text;
  added int := 0;
  existing int := 0;
  invalid int := 0;
begin
  if not exists (select 1 from public.parking_members where venue_id = p_venue and user_id = p_actor and role = 'owner') then
    raise exception 'Only venue owners can import regulars.' using errcode = '42501';
  end if;
  if p_source not in ('import', 'planning_center') then
    raise exception 'Unknown import source.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.parking_venues where id = p_venue and allow_saved_details and archived_at is null) then
    raise exception 'Turn on saved regulars in Venue settings before importing.' using errcode = '22023';
  end if;
  if p_consent is distinct from true then
    raise exception 'Confirm that everyone on the list agreed to receive parking texts.' using errcode = '22023';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 2000 then
    raise exception 'Import up to 2,000 rows at a time.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_venue::text || ':import', 7));
  for row_data in select * from jsonb_array_elements(p_rows) loop
    plate_value := upper(regexp_replace(coalesce(row_data->>'plate', ''), '[^A-Za-z0-9]', '', 'g'));
    phone_value := regexp_replace(coalesce(row_data->>'phone', ''), '[^0-9+]', '', 'g');
    if phone_value ~ '^07[0-9]{9}$' then phone_value := '+44' || substr(phone_value, 2); end if;
    if phone_value ~ '^447[0-9]{9}$' then phone_value := '+' || phone_value; end if;
    if plate_value !~ '^[A-Z0-9]{2,8}$' or plate_value !~ '[A-Z]' or plate_value !~ '[0-9]'
      or phone_value !~ '^\+447[0-9]{9}$' then
      invalid := invalid + 1;
      continue;
    end if;
    insert into public.parking_saved_vehicles (venue_id, plate, phone, source, label, imported_by, imported_at)
    values (p_venue, plate_value, phone_value, p_source, nullif(left(btrim(coalesce(row_data->>'label', '')), 80), ''), p_actor, now())
    on conflict (venue_id, plate, phone) do nothing;
    if found then added := added + 1; else existing := existing + 1; end if;
  end loop;
  return jsonb_build_object('added', added, 'existing', existing, 'invalid', invalid);
end;
$$;

create or replace function public.remove_parking_imported_regulars(p_venue uuid, p_source text)
returns int language plpgsql security definer set search_path = '' as $$
declare removed int;
begin
  if not public.parking_has_access(p_venue, true) then
    raise exception 'Only venue owners can remove imported regulars.' using errcode = '42501';
  end if;
  delete from public.parking_saved_vehicles where venue_id = p_venue and source = p_source and source <> 'driver';
  get diagnostics removed = row_count;
  return removed;
end;
$$;

-- Function-role only: integration rows for the scheduled sync.
create or replace function public.parking_integrations_due(p_provider text)
returns table (venue_id uuid, credentials text, access_expires_at timestamptz, settings jsonb)
language sql stable security definer set search_path = '' as $$
  select i.venue_id, i.credentials, i.access_expires_at, i.settings
  from public.parking_integrations i
  join public.parking_venues v on v.id = i.venue_id and v.archived_at is null
  where i.provider = p_provider and coalesce((i.settings->>'auto_sync')::boolean, false)
    and (i.last_synced_at is null or i.last_synced_at < now() - interval '6 hours')
  order by i.last_synced_at nulls first
  limit 50;
$$;

-- Function-role only.
create or replace function public.save_parking_integration(
  p_user text, p_venue uuid, p_provider text, p_org text, p_credentials text, p_expires timestamptz
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.parking_members where venue_id = p_venue and user_id = p_user and role = 'owner') then
    raise exception 'Only venue owners can connect integrations.' using errcode = '42501';
  end if;
  insert into public.parking_integrations (venue_id, provider, connected_by, external_org, credentials, access_expires_at, settings)
  values (p_venue, p_provider, p_user, left(p_org, 120), p_credentials, p_expires,
    '{"open_before_minutes":30,"close_after_minutes":60,"auto_sync":false}'::jsonb)
  on conflict (venue_id, provider) do update set
    connected_by = excluded.connected_by, external_org = excluded.external_org,
    credentials = excluded.credentials, access_expires_at = excluded.access_expires_at;
end;
$$;

-- Function-role only: fetches credentials for an owner-initiated action.
create or replace function public.parking_integration_credentials(p_user text, p_venue uuid, p_provider text)
returns table (credentials text, access_expires_at timestamptz, settings jsonb)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.parking_members where venue_id = p_venue and user_id = p_user and role = 'owner') then
    raise exception 'Only venue owners can use integrations.' using errcode = '42501';
  end if;
  return query select i.credentials, i.access_expires_at, i.settings
    from public.parking_integrations i where i.venue_id = p_venue and i.provider = p_provider;
end;
$$;

-- Editing a synced day by hand makes it manual, so the next sync leaves it alone.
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
    end_time = excluded.end_time,
    source = 'manual'
  returning id into event_id;
  return event_id;
end;
$$;

revoke all on function
  public.parking_integration_status(uuid),
  public.update_parking_integration_settings(uuid, text, jsonb),
  public.disconnect_parking_integration(uuid, text),
  public.create_parking_oauth_state(text, uuid, text, text),
  public.consume_parking_oauth_state(text),
  public.apply_parking_synced_hours(uuid, text, date, jsonb),
  public.record_parking_integration_sync(uuid, text, text, timestamptz, jsonb),
  public.import_parking_regulars(text, uuid, text, jsonb, boolean),
  public.remove_parking_imported_regulars(uuid, text),
  public.parking_integrations_due(text),
  public.save_parking_integration(text, uuid, text, text, text, timestamptz),
  public.parking_integration_credentials(text, uuid, text)
from public, movemate_parking_web;
grant execute on function
  public.parking_integration_status(uuid),
  public.update_parking_integration_settings(uuid, text, jsonb),
  public.disconnect_parking_integration(uuid, text),
  public.remove_parking_imported_regulars(uuid, text)
to movemate_parking_web;

commit;
