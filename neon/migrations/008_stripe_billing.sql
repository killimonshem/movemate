-- Stripe identifiers stay out of the member-facing plan summary.
begin;

alter table public.parking_venues
  add column if not exists stripe_customer_id text unique,
  add column if not exists stripe_subscription_id text unique,
  add column if not exists stripe_price_id text,
  add column if not exists billing_status text not null default 'none',
  add column if not exists billing_period_end timestamptz,
  add column if not exists cancel_at_period_end boolean not null default false;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.parking_venues'::regclass and conname = 'parking_venues_billing_status_check'
  ) then
    alter table public.parking_venues add constraint parking_venues_billing_status_check
      check (billing_status in ('none', 'trialing', 'active', 'past_due', 'canceled', 'unpaid'));
  end if;
end;
$$;

create table if not exists public.parking_webhook_events (
  provider text not null,
  event_id text not null,
  event_type text not null,
  received_at timestamptz not null default now(),
  primary key (provider, event_id)
);
alter table public.parking_webhook_events enable row level security;
revoke all on public.parking_webhook_events from public, movemate_parking_web;

create or replace function public.parking_venue_plan(p_venue uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'tier', v.package_tier,
    'effective_tier', public.parking_effective_tier(v.package_tier, v.subscription_status, v.trial_ends_at),
    'status', case when v.subscription_status = 'trial' and v.trial_ends_at <= now() then 'lapsed' else v.subscription_status end,
    'trial_ends_at', v.trial_ends_at,
    'limits', public.parking_venue_limits(v.id),
    'features', public.parking_venue_features(v.id),
    'billing', jsonb_build_object(
      'status', v.billing_status,
      'period_end', v.billing_period_end,
      'cancel_at_period_end', v.cancel_at_period_end,
      'has_customer', v.stripe_customer_id is not null
    )
  )
  from public.parking_venues v
  where v.id = p_venue and public.parking_has_access(p_venue);
$$;

create or replace function public.record_parking_webhook_event(
  p_provider text, p_event_id text, p_event_type text
)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  insert into public.parking_webhook_events (provider, event_id, event_type)
  values (p_provider, p_event_id, p_event_type) on conflict do nothing;
  return found;
end;
$$;

create or replace function public.apply_parking_stripe_state(
  p_venue uuid,
  p_customer_id text,
  p_subscription_id text,
  p_price_id text,
  p_tier text,
  p_subscription_status text,
  p_billing_status text,
  p_period_end timestamptz,
  p_cancel_at_period_end boolean
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_tier not in ('starter', 'venue', 'group')
    or p_subscription_status not in ('trial', 'active', 'lapsed')
    or p_billing_status not in ('none', 'trialing', 'active', 'past_due', 'canceled', 'unpaid') then
    raise exception 'Unknown plan or subscription status.' using errcode = '22023';
  end if;

  update public.parking_venues set
    package_tier = coalesce(p_tier, package_tier),
    subscription_status = coalesce(p_subscription_status, subscription_status),
    billing_status = coalesce(p_billing_status, billing_status),
    stripe_customer_id = coalesce(p_customer_id, stripe_customer_id),
    stripe_subscription_id = coalesce(p_subscription_id, stripe_subscription_id),
    stripe_price_id = coalesce(p_price_id, stripe_price_id),
    billing_period_end = coalesce(p_period_end, billing_period_end),
    cancel_at_period_end = coalesce(p_cancel_at_period_end, cancel_at_period_end)
  where id = p_venue or (p_venue is null and
    (stripe_subscription_id = p_subscription_id or stripe_customer_id = p_customer_id));
  if not found then raise exception 'Venue not found.' using errcode = 'P0002'; end if;
end;
$$;

revoke all on function
  public.record_parking_webhook_event(text, text, text),
  public.apply_parking_stripe_state(uuid, text, text, text, text, text, text, timestamptz, boolean)
from public, movemate_parking_web;

commit;
