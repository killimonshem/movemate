-- Operator console: MoveMate staff who support every venue.
--  * parking_operators: who can open /operator (admin = can change things, support = read + safe fixes).
--  * Feature flags with a global default and per-venue overrides. They are kill switches on top of
--    plan limits: a feature runs only when the plan includes it AND its flag is on for that venue.
--  * Per-venue limit overrides (e.g. extra staff seats) merged over the plan's limits.
--  * Every operator change is written to parking_operator_audit.
-- Nothing here is granted to browser requests; the function checks the operator first.
-- Safe to run more than once.
begin;

create table if not exists public.parking_operators (
  email text primary key check (email = lower(email)),
  user_id text unique,
  role text not null default 'support' check (role in ('admin', 'support')),
  added_by text,
  created_at timestamptz not null default now()
);
alter table public.parking_operators enable row level security;
revoke all on public.parking_operators from public, movemate_parking_web;

create table if not exists public.parking_feature_flags (
  key text primary key check (key ~ '^[a-z][a-z0-9_]{1,40}$'),
  description text not null,
  default_enabled boolean not null default true,
  updated_by text,
  updated_at timestamptz not null default now()
);
alter table public.parking_feature_flags enable row level security;
revoke all on public.parking_feature_flags from public, movemate_parking_web;

insert into public.parking_feature_flags (key, description, default_enabled) values
  ('registrations', 'Drivers can register at this venue''s QR link', true),
  ('driver_moves', 'Blocked drivers can text a parked driver from the registration page', true),
  ('staff_moves', 'Staff can text drivers from the console and attendant view', true),
  ('bulk_messages', 'Message every active driver at once (plan limit still applies)', true),
  ('attendant_view', 'Car park staff view at /attendant', true),
  ('screen_feed', 'Venue screen feed (ProPresenter, OBS, open RSS)', true),
  ('planning_center', 'Planning Center integration', true),
  ('member_import', 'Import regulars from CSV or Planning Center', true),
  ('staff_invites', 'Owners can invite staff by email', true)
on conflict (key) do update set description = excluded.description;

create table if not exists public.parking_feature_overrides (
  venue_id uuid not null references public.parking_venues(id) on delete cascade,
  key text not null references public.parking_feature_flags(key) on delete cascade,
  enabled boolean not null,
  note text check (note is null or char_length(note) <= 200),
  updated_by text not null,
  updated_at timestamptz not null default now(),
  primary key (venue_id, key)
);
alter table public.parking_feature_overrides enable row level security;
revoke all on public.parking_feature_overrides from public, movemate_parking_web;

create table if not exists public.parking_operator_audit (
  id bigint generated always as identity primary key,
  actor text not null,
  action text not null,
  venue_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists parking_operator_audit_venue on public.parking_operator_audit (venue_id, created_at desc);
create index if not exists parking_operator_audit_created on public.parking_operator_audit (created_at desc);
alter table public.parking_operator_audit enable row level security;
revoke all on public.parking_operator_audit from public, movemate_parking_web;

alter table public.parking_venues add column if not exists limit_overrides jsonb not null default '{}'::jsonb;

-- Is a feature on for this venue? Override, else the global default, else on (unknown keys never block).
create or replace function public.parking_feature_enabled(p_venue uuid, p_key text)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select o.enabled from public.parking_feature_overrides o where o.venue_id = p_venue and o.key = p_key),
    (select f.default_enabled from public.parking_feature_flags f where f.key = p_key),
    true);
$$;

-- All flags as {key: enabled} for one venue, so the console can hide switched-off features.
create or replace function public.parking_venue_features(p_venue uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(f.key, coalesce(o.enabled, f.default_enabled)), '{}'::jsonb)
  from public.parking_feature_flags f
  left join public.parking_feature_overrides o on o.venue_id = p_venue and o.key = f.key;
$$;

-- Plan limits with the operator's per-venue overrides on top.
create or replace function public.parking_venue_limits(p_venue uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select public.parking_plan_limits(public.parking_effective_tier(package_tier, subscription_status, trial_ends_at))
    || coalesce(limit_overrides, '{}'::jsonb)
  from public.parking_venues where id = p_venue;
$$;

create or replace function public.parking_venue_plan(p_venue uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'tier', v.package_tier,
    'effective_tier', public.parking_effective_tier(v.package_tier, v.subscription_status, v.trial_ends_at),
    'status', case when v.subscription_status = 'trial' and v.trial_ends_at <= now() then 'lapsed' else v.subscription_status end,
    'trial_ends_at', v.trial_ends_at,
    'limits', public.parking_plan_limits(public.parking_effective_tier(v.package_tier, v.subscription_status, v.trial_ends_at))
      || coalesce(v.limit_overrides, '{}'::jsonb),
    'features', public.parking_venue_features(v.id)
  )
  from public.parking_venues v
  where v.id = p_venue and public.parking_has_access(p_venue);
$$;

-- Only known limit keys with the right type are accepted.
create or replace function public.parking_clean_limit_overrides(p_overrides jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
  from jsonb_each(coalesce(p_overrides, '{}'::jsonb)) e
  where (e.key in ('max_areas', 'max_staff', 'analytics_days') and jsonb_typeof(e.value) = 'number'
          and (e.value)::text ~ '^[0-9]{1,4}$')
     or (e.key in ('csv_export', 'special_events', 'driver_moves', 'bulk_messages', 'confirmation_sms')
          and jsonb_typeof(e.value) = 'boolean');
$$;

revoke all on function
  public.parking_feature_enabled(uuid, text),
  public.parking_venue_features(uuid),
  public.parking_clean_limit_overrides(jsonb)
from public, movemate_parking_web;
grant execute on function public.parking_feature_enabled(uuid, text) to movemate_parking_web;

-- Account management.
-- Invites carry a role, so operators can create owner accounts for new customers.
alter table public.parking_invites add column if not exists role text not null default 'staff';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'parking_invites_role_check') then
    alter table public.parking_invites add constraint parking_invites_role_check check (role in ('owner', 'staff'));
  end if;
end;
$$;

create or replace function public.accept_parking_invite(p_token uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare invitation public.parking_invites%rowtype;
begin
  if parking_identity.user_id() is null then raise exception 'Sign in with the invited email.' using errcode = '42501'; end if;
  delete from public.parking_invites
  where token_hash = sha256(convert_to(p_token::text, 'UTF8')) and expires_at > now()
    and email = lower(parking_identity.email())
  returning * into invitation;
  if not found then raise exception 'This invitation is expired or belongs to a different email.' using errcode = '42501'; end if;
  insert into public.parking_members (venue_id, user_id, email, role)
  values (invitation.venue_id, parking_identity.user_id(), invitation.email, invitation.role)
  on conflict (venue_id, user_id) do update set
    role = case when excluded.role = 'owner' then 'owner' else public.parking_members.role end;
  return invitation.venue_id;
end;
$$;

-- Suspended accounts can't use any signed-in action (checked by the function on every request).
create table if not exists public.parking_suspended_users (
  email text primary key check (email = lower(email)),
  reason text check (reason is null or char_length(reason) <= 200),
  suspended_by text not null,
  created_at timestamptz not null default now()
);
alter table public.parking_suspended_users enable row level security;
revoke all on public.parking_suspended_users from public, movemate_parking_web;

commit;
