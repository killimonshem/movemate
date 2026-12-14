begin;

alter table public.parking_venues
  add column if not exists trial_reminder_sent_at timestamptz,
  add column if not exists trial_lapsed_notified_at timestamptz;

create or replace function public.parking_trials_needing_notice()
returns table (
  venue_id uuid, venue_name text, package_tier text, trial_ends_at timestamptz,
  notice_kind text, owner_emails text[]
) language sql stable security definer set search_path = '' as $$
  select v.id, v.name, v.package_tier, v.trial_ends_at,
    case when v.trial_ends_at <= now() and v.trial_lapsed_notified_at is null
      then 'lapsed' else 'ending_soon' end,
    array_agg(distinct m.email order by m.email)
  from public.parking_venues v
  join public.parking_members m on m.venue_id = v.id and m.role = 'owner' and btrim(m.email) <> ''
  where v.subscription_status = 'trial' and v.archived_at is null
    and ((v.trial_ends_at between now() and now() + interval '3 days' and v.trial_reminder_sent_at is null)
      or (v.trial_ends_at <= now() and v.trial_ends_at > now() - interval '30 days' and v.trial_lapsed_notified_at is null))
  group by v.id;
$$;

create or replace function public.mark_parking_trial_notified(p_venue uuid, p_kind text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_kind = 'ending_soon' then
    update public.parking_venues set trial_reminder_sent_at = now()
    where id = p_venue and trial_reminder_sent_at is null;
  elsif p_kind = 'lapsed' then
    update public.parking_venues set trial_lapsed_notified_at = now()
    where id = p_venue and trial_lapsed_notified_at is null;
  else
    raise exception 'Unknown trial notice kind.' using errcode = '22023';
  end if;
end;
$$;

revoke all on function public.parking_trials_needing_notice(), public.mark_parking_trial_notified(uuid, text)
from public, movemate_parking_web;

commit;
