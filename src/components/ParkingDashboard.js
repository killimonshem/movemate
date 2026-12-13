import React, { useCallback, useEffect, useState } from 'react';
import { parkingLink, parkingRequest, PLAN_LIMITS, planName, signOutParking, useParkingSession } from '../parkingApi';
import { AnimatedNumber } from './Common';
import AdminShell, { AdminIcon, venueStatus } from './AdminShell';
import { AdminSignIn, DraftOverview, PauseDialog, readSetupDraft, Registrations, Team, VenueSettings } from './AdminScreens';
import magnifyingGlass from '../assets/admin/magnifying-glass.svg';
import arrowSquareOut from '../assets/admin/arrow-square-out.svg';
import downloadSimple from '../assets/admin/download-simple.svg';
import railSuccess from '../assets/admin/rail-success.svg';
import railDanger from '../assets/admin/rail-danger.svg';
import railAccent from '../assets/admin/rail-accent.svg';
import ParkingAnalytics from './ParkingAnalytics';
import ParkingIntegrations from './ParkingIntegrations';
import ParkingResources, { ScreenFeed } from './ParkingResources';
import { defaultSchedule } from './VenueScheduleEditor';

// One-off closures (special hours) live under Venue settings › Hours and visits, as in the redesign.
const tabs = ['Overview', 'Registrations', 'Analytics', 'Resources', 'Screens', 'Integrations', 'Venue settings', 'Team'];
const localDate = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'Europe/London' });

export function venueLimits(venue) {
  return venue.plan?.limits || PLAN_LIMITS.starter;
}

function planStatus(plan) {
  if (!plan) return '';
  if (plan.status === 'active') return 'Paid plan';
  if (plan.status === 'trial') return 'Free trial ends ' + localDate.format(new Date(plan.trial_ends_at));
  return plan.tier === 'starter' ? 'Trial ended' : 'Trial ended · using Starter limits';
}

function makeEditDraft(venue, areas) {
  const weekly = venue.weekly_hours || [];
  return {
    name: venue.name,
    siteName: venue.site_name,
    address: venue.address,
    instructions: venue.instructions,
    logo: venue.logo_url ? { name: 'Venue logo', url: venue.logo_url } : null,
    hoursMode: venue.weekly_hours ? 'weekly' : 'anytime',
    schedule: defaultSchedule.map((day) => {
      const saved = weekly.find((entry) => entry.day_of_week === day.day_of_week);
      return { ...day, ...saved, is_active: venue.weekly_hours ? Boolean(saved) : day.is_active };
    }),
    expiry: venue.visit_expiry,
    visitDurationHours: venue.visit_duration_hours || 4,
    allowSavedDetails: venue.allow_saved_details,
    allowDriverMoveRequests: venue.allow_driver_move_requests !== false,
    sendConfirmationSms: Boolean(venue.send_confirmation_sms),
    packageTier: venue.package_tier || 'starter',
    planTier: venue.plan?.effective_tier || venue.package_tier || 'starter',
    limits: venue.plan?.limits || PLAN_LIMITS[venue.package_tier] || PLAN_LIMITS.starter,
    areaMode: areas.length ? 'areas' : 'venue',
    areas: areas.map((area, index) => ({ id: index + 1, publicId: area.id, name: area.name })),
    smsTemplate: venue.sms_template,
    step: 0,
    reached: 3,
  };
}

const londonClock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
const londonDay = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Europe/London' });
const londonWeekday = new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: 'Europe/London' });
const weekdayIndex = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function minutesOf(time) {
  const [hours, minutes] = String(time).split(':').map(Number);
  return hours * 60 + (minutes || 0);
}

// Today's opening hours in Europe/London, as minutes from midnight.
export function todayHours(venue, now = new Date()) {
  if (!venue.weekly_hours) return null;
  const day = weekdayIndex[londonWeekday.format(now)];
  const entry = venue.weekly_hours.find((item) => item.day_of_week === day);
  if (!entry) return { closed: true };
  const [h, m] = londonClock.format(now).split(':').map(Number);
  return { start: entry.start_time.slice(0, 5), end: entry.end_time.slice(0, 5), from: minutesOf(entry.start_time), until: minutesOf(entry.end_time), now: h * 60 + m };
}

function DayStrip({ hours }) {
  const pct = (minutes) => (minutes / 14.4) + '%';
  const until = hours.until > hours.from ? hours.until : 1440;
  const now = Math.min(Math.max(hours.now, hours.from), until);
  return (
    <div className="am-strip" role="img" aria-label={`Open ${hours.start} to ${hours.end} today`}>
      <div className="am-strip-marks" aria-hidden="true">
        {!(hours.now > hours.from && hours.now - hours.from < 150) && (
          <span className={'am-mark-tick' + (hours.from < 120 ? ' is-start' : '')} style={{ left: pct(hours.from) }}>Opened {hours.start}</span>
        )}
        {hours.now > hours.from && hours.now < until && <span className={'am-mark-tick is-now' + (hours.now > 1320 ? ' is-end' : hours.now < 120 ? ' is-start' : '')} style={{ left: pct(hours.now) }}>Now {londonClock.format(new Date())}</span>}
        {!(hours.now > hours.from && hours.now < until && until - hours.now < 150) && (
          <span className="am-mark-tick is-end" style={{ left: pct(until) }}>Closes {hours.end}</span>
        )}
      </div>
      <div className="am-track" aria-hidden="true">
        <span style={{ left: pct(hours.from), width: pct(now - hours.from) }} />
        <span className="is-ahead" style={{ left: pct(now), width: pct(until - now) }} />
      </div>
      <div className="am-hours" aria-hidden="true">{['00:00', '06:00', '12:00', '18:00', '24:00'].map((label) => <span key={label}>{label}</span>)}</div>
    </div>
  );
}

const moveCopy = { accepted: 'move request delivered', failed: 'move request didn’t send', pending: 'move request sending' };

function Overview({ venue, activeAreas, summary, owner, onSelectTab, onPauseChange }) {
  const [pausing, setPausing] = useState(false);
  const [activity, setActivity] = useState([]);
  const publicUrl = parkingLink(venue.id);
  const plan = venue.plan;
  const status = venueStatus(venue);
  const hours = todayHours(venue);
  const counts = summary?.area_counts || {};
  const most = Math.max(1, ...activeAreas.map((area) => counts[area.id] || 0));

  useEffect(() => {
    let live = true;
    parkingRequest('recent-moves', { venue: venue.id })
      .then((rows) => { if (live && Array.isArray(rows)) setActivity(rows.slice(0, 3)); })
      .catch(() => { /* Activity is optional on the overview. */ });
    return () => { live = false; };
  }, [venue.id]);

  const areaWord = activeAreas.length === 1 ? 'the parking area' : activeAreas.length ? `all ${activeAreas.length} parking areas` : 'your car park';
  const nextOpen = venue.next_opening && new Date(venue.next_opening);
  const nextOpenText = nextOpen && new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'Europe/London' }).format(nextOpen) + ' at ' + londonClock.format(nextOpen);
  const headline = status.key === 'paused'
    ? 'Registration is paused'
    : status.key === 'live'
      ? (hours && !hours.closed ? `Registration is open until ${hours.end}` : 'Registration is open')
      : nextOpenText ? `Registration opens ${nextOpenText}` : 'Registration is closed';
  const detail = status.key === 'paused'
    ? `Paused${venue.archived_by ? ' by ' + venue.archived_by : ''}${venue.archived_at ? ' at ' + londonClock.format(new Date(venue.archived_at)) : ''}. Drivers who scan a poster see that registration is paused. Your posters and link still work, so nothing needs reprinting.`
    : status.key === 'live'
      ? `${hours && !hours.closed ? `Opened at ${hours.start}. ` : ''}Drivers can register in ${areaWord}.`
      : 'Drivers who scan a poster now see your opening hours instead of the form.';
  const firstRun = !summary?.last_visit_at && status.key !== 'paused';
  const areaList = activeAreas.map((area) => area.name).join(', ');

  return (
    <section className="pk-stack am-overview">
      <div className="am-hero">
        <div className="am-hero-copy">
          <span className={'am-chip am-chip-' + status.key}>{status.label}</span>
          <h2>{headline}</h2>
          <p>{detail}</p>
          {status.key === 'paused' && owner && (
            <button type="button" className="am-button am-button-primary" onClick={() => setPausing(true)}>Resume registration</button>
          )}
        </div>
        <div className="am-count">
          <strong><AnimatedNumber value={summary?.visits_today ?? 0} /></strong>
          <span>registered today</span>
          <small>{summary?.last_visit_at ? (status.key === 'paused' ? 'Last at ' : 'Last at ') + londonClock.format(new Date(summary.last_visit_at)) : 'Nobody yet'}</small>
        </div>
      </div>

      <div className="am-pills">
        <button type="button" className="am-pill" onClick={() => onSelectTab('Registrations')}><AdminIcon src={magnifyingGlass} size={20} />Find a vehicle</button>
        <a className="am-pill" href={publicUrl} target="_blank" rel="noreferrer"><AdminIcon src={arrowSquareOut} size={20} />Open driver page</a>
        <button type="button" className="am-pill" onClick={() => onSelectTab('Resources')}><AdminIcon src={downloadSimple} size={20} />Download poster</button>
      </div>

      {firstRun && (
        <section className="am-section" aria-labelledby="am-next">
          <div className="am-section-head am-section-head-row">
            <div>
              <h2 id="am-next">Two things to do next</h2>
              <p className="am-subtle">Most venues finish these before the first night.</p>
            </div>
          </div>
          <ul className="am-checklist">
            <li>
              <span className="am-check" aria-hidden="true" />
              <span><b>Print your posters</b><small>{activeAreas.length ? `One for each parking area: ${areaList}. ` : ''}Put them where drivers park.</small></span>
              <button type="button" className="am-button am-button-soft" onClick={() => onSelectTab('Resources')}><AdminIcon src={downloadSimple} />Download poster</button>
            </li>
            <li>
              <span className="am-check" aria-hidden="true" />
              <span><b>Test it with your own car</b><small>Scan a poster, register your plate, then find it under Registrations.</small></span>
              <a className="am-button am-button-soft" href={publicUrl} target="_blank" rel="noreferrer"><AdminIcon src={arrowSquareOut} />Open driver page</a>
            </li>
          </ul>
        </section>
      )}

      <section className="am-section" aria-labelledby="am-today">
        <div className="am-section-head">
          <h2 id="am-today">Today</h2>
          <p className="am-subtle">Opening hours and where cars are parked.</p>
        </div>
        {hours && !hours.closed && <DayStrip hours={hours} />}
        {hours?.closed && <p className="am-empty">Closed all day today.</p>}
        {!hours && <p className="am-empty">Open any time. No weekly hours are set.</p>}
        <div className="am-below">
          <div className="pk-stack">
            <h3>Where cars are parked</h3>
            {activeAreas.length ? (
              <div className="am-areas">
                {activeAreas.map((area) => (
                  <div className="am-area" key={area.id}>
                    <span>{area.name}</span>
                    <div className="am-bar"><span style={{ width: ((counts[area.id] || 0) / most * 100) + '%' }} /></div>
                    <b>{counts[area.id] || 0}</b>
                  </div>
                ))}
              </div>
            ) : <p className="am-empty"><AnimatedNumber value={summary?.active_visits ?? 0} /> cars parked across the venue.</p>}
          </div>
          <div className="pk-stack">
            <h3>Latest activity</h3>
            {activity.length ? (
              <ul className="am-activity">
                {activity.map((item) => (
                  <li className="am-event" key={item.id}>
                    <img src={item.status === 'failed' ? railDanger : item.status === 'accepted' ? railSuccess : railAccent} alt="" width="10" height="14" />
                    <div>
                      <div className="am-event-title"><time>{londonClock.format(new Date(item.created_at))}</time>{item.plate} · {moveCopy[item.status] || 'move request'}</div>
                      {item.area_name && <small>{item.area_name}</small>}
                    </div>
                  </li>
                ))}
              </ul>
            ) : <p className="am-empty">No move requests in the last 30 minutes.</p>}
          </div>
        </div>
      </section>

      <div className="am-footnote">
        <span>
          <span className="pk-badge pk-badge-neutral">{planName(plan?.tier || venue.package_tier)}</span>{' '}
          {plan && <span className={plan.status === 'lapsed' ? 'pk-plan-warning' : ''}>{planStatus(plan)}{plan.status !== 'active' && ' · contact MoveMate to activate your plan.'}</span>}
        </span>
      </div>
      {pausing && <PauseDialog venue={venue} paused onClose={() => setPausing(false)}
        onConfirm={async () => { await onPauseChange(false); setPausing(false); }} />}
    </section>
  );
}

function VenueConsole({ summary, venues, initialTab, currentEmail, onVenueUpdated, onVenueChange, onSignOut, error }) {
  const [tab, setTab] = useState(initialTab);
  const [content, setContent] = useState(null);
  const [venueError, setVenueError] = useState('');
  const [loadedAt, setLoadedAt] = useState(null);
  const owner = summary.role === 'owner';

  const loadVenue = useCallback(async () => {
    try {
      const result = await parkingRequest('venue', { venue: summary.id });
      setContent(result);
      setLoadedAt(new Date());
      setVenueError('');
    } catch {
      setVenueError('Could not load this venue. Refresh to try again.');
    }
  }, [summary.id]);

  useEffect(() => {
    loadVenue();
  }, [loadVenue]);

  const items = tabs.filter((name) => owner || !['Integrations', 'Venue settings', 'Team'].includes(name));
  const venue = content?.details;
  const areas = content?.areas || [];
  const activeAreas = areas.filter((area) => area.active);
  const limits = venue ? venueLimits(venue) : PLAN_LIMITS.starter;

  async function setPaused(paused) {
    await parkingRequest('archive-venue', { venue: summary.id, archived: paused });
    await loadVenue();
    await onVenueUpdated?.();
  }

  return (
    <AdminShell
      venue={venue || summary}
      venues={venues}
      onVenueChange={onVenueChange}
      items={items}
      current={tab}
      onSelect={setTab}
      onSignOut={onSignOut}
    >
      {error && <p role="alert">{error}</p>}
      {venueError ? <p role="alert">{venueError}</p> : !content ? <p role="status">Loading venue…</p> : (
        <>
          {['Overview', 'Screens', 'Integrations'].includes(tab) && (
            <header className="am-page-header">
              <h1>{tab === 'Overview' ? venue.name : tab}</h1>
              <p className="am-subtle">
                {tab === 'Overview' ? `${londonDay.format(loadedAt)} · Updated ${londonClock.format(loadedAt)}` : venue.name}
              </p>
            </header>
          )}
          <div key={tab} className="mm-panel-fade pk-stack">
            {tab === 'Overview' && (
              <Overview
                venue={venue}
                activeAreas={activeAreas}
                summary={content.summary}
                owner={owner}
                onSelectTab={setTab}
                onPauseChange={setPaused}
              />
            )}
            {tab === 'Registrations' && (
              <Registrations venue={venue} areas={areas} limits={limits} activeCount={content.summary?.active_visits}
                subtitle={`${londonDay.format(loadedAt)} · ${venue.visit_expiry === 'closing' ? 'Visits end at closing time' : `Visits last ${venue.visit_duration_hours || 4} hours`}`} />
            )}
            {tab === 'Analytics' && <ParkingAnalytics venue={venue} />}
            {tab === 'Resources' && <ParkingResources venue={venue} areas={activeAreas} />}
            {tab === 'Screens' && <ScreenFeed venue={venue} owner={owner} onChanged={loadVenue} />}
            {tab === 'Integrations' && owner && <ParkingIntegrations venue={venue} specialHours={limits.special_events} />}
            {tab === 'Venue settings' && owner && (
              <VenueSettings venue={venue} initialDraft={makeEditDraft(venue, activeAreas)} limits={limits}
                statusLine={venue.archived_at ? 'Registration is paused' : venue.accepting_registrations ? 'Registration is open now' : 'Registration is closed right now'}
                onPauseChange={setPaused} onSaved={loadVenue} />
            )}
            {tab === 'Team' && owner && <Team venue={venue} limits={limits} currentEmail={currentEmail} />}
          </div>
        </>
      )}
    </AdminShell>
  );
}

export default function ParkingDashboard() {
  const { session, loading, error: sessionError } = useParkingSession();
  const [invite, setInvite] = useState(() => {
    const fromUrl = new URLSearchParams(window.location.search).get('invite');
    try {
      if (fromUrl) window.localStorage.setItem('movemate_staff_invite', fromUrl);
      return fromUrl || window.localStorage.getItem('movemate_staff_invite');
    } catch {
      return fromUrl;
    }
  });
  const query = new URLSearchParams(window.location.search);
  const [venueId, setVenueId] = useState(query.get('venue'));
  const initialTab = { resources: 'Resources', integrations: 'Integrations', screens: 'Screens' }[query.get('view')] || 'Overview';
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [accepting, setAccepting] = useState(false);
  const user = session?.user.id;

  const load = useCallback(async () => {
    try {
      setData({ venues: await parkingRequest('venues'), user });
    } catch {
      setError('Could not load your venues. Refresh to try again.');
    }
  }, [user]);
  useEffect(() => { if (user) load(); }, [load, user]);

  function clearInvite() {
    try { window.localStorage.removeItem('movemate_staff_invite'); } catch { /* Storage may be disabled. */ }
    const url = new URL(window.location.href);
    url.searchParams.delete('invite');
    window.history.replaceState(null, '', url);
    setInvite(null);
  }

  async function accept() {
    setAccepting(true);
    setError('');
    try {
      const id = await parkingRequest('accept-invite', { token: invite });
      await load();
      setVenueId(id);
      clearInvite();
    } catch {
      setError('This invitation is expired or belongs to a different email.');
    } finally {
      setAccepting(false);
    }
  }

  const venue = data && data.user === user && (data.venues.find((item) => item.id === venueId) || data.venues[0]);
  if (!loading && !session) {
    return <AdminSignIn redirectPath="/admin/venues" resetToken={query.get('reset') ? query.get('token') || undefined : undefined} intro={invite ? 'Sign in with the email address that received your invitation.' : undefined} />;
  }
  if (loading || !session || invite) {
    return (
      <main className="pk-page pk-narrow">
        <h1>{invite ? 'Join a venue' : 'Venue admin'}</h1>
        {loading ? <p role="status">Checking your account…</p> : (
          <>
            <p>Accept this staff invitation as {session.user.email}.</p>
            <button className="pk-primary" onClick={accept} disabled={accepting}>{accepting ? 'Accepting…' : 'Accept invitation'}</button>
            <button className="pk-link" onClick={() => signOutParking().catch((reason) => setError(reason.message))}>Use a different email</button>
            <button className="pk-link" onClick={clearInvite}>Cancel invitation</button>
          </>
        )}
        {(error || sessionError) && <p role="alert">{error || sessionError}</p>}
      </main>
    );
  }

  const signOut = () => signOutParking().catch((reason) => setError(reason.message));
  if (venue) {
    return (
      <VenueConsole key={venue.id} summary={venue} venues={data.venues} initialTab={initialTab} currentEmail={session.user.email}
        onVenueUpdated={load} onVenueChange={setVenueId} onSignOut={signOut} error={error} />
    );
  }
  const draft = data?.user === user && !data.venues.length ? readSetupDraft() : null;
  if (draft) {
    return (
      <AdminShell venue={{ name: draft.name, draft: true }} items={tabs} current="Overview"
        disabled={tabs.filter((name) => name !== 'Overview')} onSelect={() => {}} onSignOut={signOut}>
        {error && <p role="alert">{error}</p>}
        <DraftOverview draft={draft} />
      </AdminShell>
    );
  }
  return (
    <main className="pk-page">
      <header className="pk-actions pk-dashboard-header">
        <a href="/" className="pk-brand">MoveMate</a>
        <a href="/admin/setup" className="pk-link">Set up another venue</a>
        <button className="pk-secondary" onClick={signOut}>Sign out</button>
      </header>
      {error && <p role="alert">{error}</p>}
      {data?.user === user ? (
        <div className="pk-stack">
          <p>You don’t have any venues yet.</p>
          <a className="pk-primary" href="/admin/setup">Set up your first venue</a>
        </div>
      ) : !error && <p role="status">Loading venues…</p>}
    </main>
  );
}
