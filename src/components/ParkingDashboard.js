import React, { useCallback, useEffect, useRef, useState } from 'react';
import { parkingCommunication, parkingLink, parkingRequest, PLAN_LIMITS, planName, signOutParking, useParkingSession } from '../parkingApi';
import { formatVehicleSummary } from '../utils/vehicleUtils';
import { AnimatedCheckIcon, AnimatedNumber, ConfirmActionButton, CopyActionButton, SegmentedTabs, Toast } from './Common';
import { ParkingSignIn } from './ParkingAccount';
import ParkingAnalytics from './ParkingAnalytics';
import ParkingEvents from './ParkingEvents';
import ParkingIntegrations from './ParkingIntegrations';
import ParkingResources, { ScreenFeed } from './ParkingResources';
import VenueSetup from './VenueSetup';
import { defaultSchedule } from './VenueScheduleEditor';

const tabs = ['Overview', 'Registrations', 'Analytics', 'Resources', 'Screens', 'Integrations', 'Venue settings', 'Special hours', 'Team'];
const localTime = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/London' });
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

function Registrations({ venue, areas }) {
  const limits = venueLimits(venue);
  const [category, setCategory] = useState('Active visits');
  const [filter, setFilter] = useState({ plate: '', area: '' });
  const [version, setVersion] = useState(0);
  const [results, setResults] = useState({ rows: [], loading: true });
  const [notice, setNotice] = useState({});
  const [busyId, setBusyId] = useState(null);
  const [exitingId, setExitingId] = useState(null);
  const [justSentId, setJustSentId] = useState(null);
  const sentTimerRef = useRef(null);
  const [selectedPage, setSelectedPage] = useState(0);
  const [showBulk, setShowBulk] = useState(false);
  const [bulkArea, setBulkArea] = useState('');
  const [bulkMessage, setBulkMessage] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const saved = category === 'Saved vehicles';

  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        const rows = await parkingRequest('registrations', {
          venue: venue.id,
          category: saved ? 'saved' : category === 'Active visits' ? 'active' : 'past',
          area: filter.area || null,
          plate: filter.plate,
          page: selectedPage,
        });
        if (current) setResults({ rows: rows.slice(0, 50), more: rows.length > 50, loading: false });
      } catch {
        if (current) setResults({ rows: [], loading: false, error: 'Could not load registrations. Try refreshing.' });
      }
    };
    load();
    const interval = category === 'Active visits' ? setInterval(load, 30000) : null;
    return () => { current = false; clearInterval(interval); };
  }, [venue.id, category, filter, saved, version, selectedPage]);

  useEffect(() => () => clearTimeout(sentTimerRef.current), []);

  function updateQuery(nextCategory, nextFilter, page) {
    setResults({ rows: [], loading: true });
    setNotice({});
    setCategory(nextCategory);
    setFilter(nextFilter);
    setVersion((value) => value + 1);
    setSelectedPage(page);
  }

  async function sendMove(visit) {
    setNotice({});
    setBusyId(visit.id);
    try {
      await parkingCommunication({ action: 'move', venue: venue.id, visit: visit.id });
      setNotice({ message: 'Move request SMS accepted for ' + visit.plate + '.' });
      setJustSentId(visit.id);
      clearTimeout(sentTimerRef.current);
      sentTimerRef.current = setTimeout(() => setJustSentId(null), 1600);
      setVersion((value) => value + 1);
    } catch (error) {
      setNotice({ error: error.message });
    } finally {
      setBusyId(null);
    }
  }

  async function endVisit(visit) {
    setNotice({});
    setBusyId('end-' + visit.id);
    setExitingId(visit.id);
    try {
      await parkingRequest('end-visit', { venue: venue.id, visit: visit.id });
      setNotice({ message: 'Checked out ' + visit.plate + '. Phone number removed.' });
      setVersion((value) => value + 1);
    } catch (error) {
      setExitingId(null);
      setNotice({ error: error.message });
    } finally {
      setBusyId(null);
    }
  }

  async function sendSavedMove(plate) {
    setNotice({});
    setBusyId('saved-' + plate);
    try {
      await parkingCommunication({ action: 'move-saved', venue: venue.id, plate });
      setNotice({ message: 'Move request SMS accepted for saved vehicle ' + plate + '.' });
    } catch (error) {
      setNotice({ error: error.message });
    } finally {
      setBusyId(null);
    }
  }

  async function sendBulk(event) {
    event.preventDefault();
    if (!bulkMessage.trim() || bulkBusy) return;
    setBulkBusy(true);
    setNotice({});
    try {
      const outcome = await parkingCommunication({
        action: 'bulk-move',
        venue: venue.id,
        area: bulkArea || null,
        message: bulkMessage.trim(),
      });
      if (outcome.total === 0) {
        setNotice({ message: 'No eligible active vehicles to message right now.' });
      } else {
        setNotice({
          message: `Bulk SMS sent to ${outcome.sent} of ${outcome.total} unique active driver${outcome.total === 1 ? '' : 's'}${outcome.failed ? ` (${outcome.failed} failed)` : ''}.`,
        });
      }
      setBulkMessage('');
      setShowBulk(false);
      setVersion((value) => value + 1);
    } catch (error) {
      setNotice({ error: error.message });
    } finally {
      setBulkBusy(false);
    }
  }

  return (
    <section className="pk-stack">
      <div className="pk-section-head">
        <h2>Registrations</h2>
        {category === 'Active visits' && limits.bulk_messages && (
          <button type="button" className="pk-secondary" aria-expanded={showBulk}
            onClick={() => setShowBulk((prev) => !prev)}>
            {showBulk ? 'Close bulk message' : 'Message active drivers'}
          </button>
        )}
      </div>

      {showBulk && category === 'Active visits' && limits.bulk_messages && (
        <form className="pk-card pk-stack mm-screen-enter" onSubmit={sendBulk}>
          <h3>Send announcement to active visitors</h3>
          <p className="pk-muted">
            Deduplicates by phone number automatically and never exposes driver numbers. Use {'{plate}'} or {'{venue}'} if needed.
          </p>
          {areas.length > 0 && (
            <label>Target area
              <select value={bulkArea} onChange={(e) => setBulkArea(e.target.value)} disabled={bulkBusy}>
                <option value="">All areas</option>
                {areas.filter((a) => a.active).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </label>
          )}
          <label>Message ({bulkMessage.length}/320)
            <textarea rows={3} maxLength={320} required disabled={bulkBusy}
              placeholder="e.g. {venue}: Car park gates close in 30 minutes. Please return to your vehicle."
              value={bulkMessage} onChange={(e) => setBulkMessage(e.target.value)} />
          </label>
          <div className="pk-actions">
            <button className="pk-primary" disabled={bulkBusy || !bulkMessage.trim()}>
              {bulkBusy ? 'Sending…' : 'Send bulk SMS'}
            </button>
            <button type="button" className="pk-secondary" disabled={bulkBusy} onClick={() => setShowBulk(false)}>Cancel</button>
          </div>
        </form>
      )}

      <SegmentedTabs
        ariaLabel="Registration type"
        mode="pressed"
        value={category}
        items={['Active visits', 'Saved vehicles', 'Past visits']}
        onChange={(name) => updateQuery(name, filter, 0)}
      />
      <form className="pk-actions pk-search" onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        updateQuery(category, { plate: fields.get('plate'), area: fields.get('area') || '' }, 0);
      }}>
        <label>Search by plate <input name="plate" maxLength={16} defaultValue={filter.plate} /></label>
        {!saved && areas.length > 0 && (
          <label>Parking area <select name="area" defaultValue={filter.area}>
            <option value="">All areas</option>
            {areas.map((area) => <option key={area.id} value={area.id}>{area.name}{area.active ? '' : ' (removed)'}</option>)}
          </select></label>
        )}
        <button className="pk-primary">Search / refresh</button>
      </form>
      {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      {notice.message && <Toast message={notice.message} type="success" onClose={() => setNotice({})} />}
      {results.error ? <p role="alert">{results.error}</p> : results.loading ? <p role="status">Loading registrations…</p>
        : results.rows.length === 0 ? <p>No matching {category.toLowerCase()}.</p> : (
          <ul className="pk-list mm-stagger-list">
            {results.rows.map((row, index) => {
              const vehicleSummary = !saved ? formatVehicleSummary(row.vehicle_data) : '';
              const isJustSent = justSentId === row.id;
              return (
                <li key={row.id || row.plate + index} className={exitingId === row.id ? 'mm-row-exiting' : undefined}>
                  <div className="pk-row-meta">
                    <div className="pk-actions">
                      <strong>{row.plate}</strong>
                      {vehicleSummary && <span className="pk-badge pk-badge-neutral">{vehicleSummary}</span>}
                      {saved && row.has_active_visit && <span className="pk-badge pk-badge-accepted">Active now</span>}
                      {!saved && row.last_move_status && (
                        <span className={`pk-badge pk-badge-${row.last_move_status}`}>
                          Move SMS {row.last_move_status}
                        </span>
                      )}
                    </div>
                    {!saved && <p>{areas.find((area) => area.id === row.area_id)?.name || 'Whole venue'} · {localTime.format(new Date(row.created_at))}</p>}
                    {category === 'Active visits' && <small>Ends {localTime.format(new Date(row.expires_at))}</small>}
                  </div>
                  {category === 'Active visits' && (
                    <div className="pk-actions">
                      <button
                        className={`pk-secondary${isJustSent ? ' mm-btn-sent' : ''}`}
                        type="button"
                        disabled={Boolean(busyId)}
                        onClick={() => sendMove(row)}
                      >
                        <span key={busyId === row.id ? 'sending' : isJustSent ? 'sent' : 'idle'} className="mm-btn-morph">
                          {busyId === row.id ? (
                            <span>Sending…</span>
                          ) : isJustSent ? (
                            <>
                              <AnimatedCheckIcon size={15} />
                              <span>Move text sent</span>
                            </>
                          ) : (
                            <span>Send move request</span>
                          )}
                        </span>
                      </button>
                      <ConfirmActionButton
                        label="End visit"
                        confirmLabel="Confirm end visit"
                        busyLabel="Checking out…"
                        busy={busyId === 'end-' + row.id}
                        disabled={Boolean(busyId)}
                        className="pk-link"
                        onConfirm={() => endVisit(row)}
                      />
                    </div>
                  )}
                  {saved && venue.allow_saved_details && (
                    <button className="pk-secondary" type="button" disabled={Boolean(busyId)} onClick={() => sendSavedMove(row.plate)}>
                      {busyId === 'saved-' + row.plate ? 'Sending…' : 'Send move request'}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      {(selectedPage > 0 || results.more) && (
        <div className="pk-actions">
          <button className="pk-secondary" disabled={selectedPage === 0 || results.loading}
            onClick={() => updateQuery(category, filter, selectedPage - 1)}>Previous</button>
          <button className="pk-secondary" disabled={!results.more || results.loading}
            onClick={() => updateQuery(category, filter, selectedPage + 1)}>Next</button>
        </div>
      )}
    </section>
  );
}

function Team({ venue }) {
  const maxStaff = venueLimits(venue).max_staff;
  const [data, setData] = useState(null);
  const [notice, setNotice] = useState({});
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      setData(await parkingRequest('team', { venue: venue.id }));
    } catch {
      setNotice({ error: 'Could not load the team.' });
    }
  }, [venue.id]);

  useEffect(() => { load(); }, [load]);

  async function perform(action, message) {
    setBusy(true);
    setNotice({});
    try {
      await action();
      setNotice({ message });
    } catch (error) {
      setNotice({ error: error.message || 'Could not update the team.' });
    } finally {
      await load();
      setBusy(false);
    }
  }

  function revoke(user, invite) {
    perform(() => parkingRequest('revoke', { venue: venue.id, user, invite }), 'Access removed.');
  }

  return (
    <section className="pk-stack">
      <h2>Team</h2>
      {data && (
        <p className="pk-muted">
          {data.members.filter((member) => member.role === 'staff').length + data.invites.length} of {maxStaff} staff
          places used on the {planName(venue.plan?.effective_tier)} plan.
        </p>
      )}
      <form className="pk-actions pk-search" onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const email = new FormData(form).get('email');
        perform(async () => {
          await parkingCommunication({ action: 'invite', venue: venue.id, email });
          form.reset();
        }, 'Staff invitation sent.');
      }}>
        <label>Staff email <input name="email" type="email" maxLength={254} required /></label>
        <button className="pk-primary" disabled={busy}>Invite staff</button>
      </form>
      {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      {notice.message && <Toast message={notice.message} type="success" onClose={() => setNotice({})} />}
      {data && <ul className="pk-list mm-screen-enter">
        {data.members.map((member) => <li key={member.user_id}>
          <span>{member.email} · {member.role === 'owner' ? 'Owner' : 'Staff'}</span>
          {member.role === 'staff' && (
            <ConfirmActionButton
              label="Revoke access"
              confirmLabel="Confirm revoke"
              disabled={busy}
              onConfirm={() => revoke(member.user_id, null)}
            />
          )}
        </li>)}
        {data.invites.map((invite) => <li key={invite.id}>
          <span>{invite.email} · Invitation pending</span>
          <ConfirmActionButton
            label="Revoke invitation"
            confirmLabel="Confirm revoke"
            disabled={busy}
            onConfirm={() => revoke(null, invite.id)}
          />
        </li>)}
      </ul>}
    </section>
  );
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

function Overview({ venue, activeAreas, summary, owner, onSelectTab, onArchiveChange }) {
  const [copyToast, setCopyToast] = useState('');
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState('');
  const publicUrl = parkingLink(venue.id);
  const plan = venue.plan;

  async function toggleArchive() {
    setArchiving(true);
    setArchiveError('');
    try {
      await parkingRequest('archive-venue', { venue: venue.id, archived: !venue.archived_at });
      await onArchiveChange();
    } catch (err) {
      setArchiveError(err.message || 'Could not update venue status.');
    } finally {
      setArchiving(false);
    }
  }

  return (
    <section className="pk-stack">
      <div className="pk-section-head">
        <div>
          <h2>Overview</h2>
          <p className="pk-muted">
            {venue.archived_at
              ? 'This venue is archived and its QR links are paused.'
              : venue.accepting_registrations
                ? 'Open now — drivers can scan QR codes and register vehicles.'
                : venue.next_opening
                  ? `Closed right now · Next opens ${localTime.format(new Date(venue.next_opening))} UK time`
                  : 'Closed right now'}
          </p>
        </div>
        <span className={`pk-badge ${venue.archived_at ? 'pk-badge-failed' : venue.accepting_registrations ? 'pk-badge-accepted' : 'pk-badge-pending'}`}>
          {venue.archived_at ? 'Archived' : venue.accepting_registrations ? 'Accepting registrations' : 'Closed'}
        </span>
      </div>

      <div className="pk-kpi-grid">
        <article className="pk-card">
          <small>Active vehicles now</small>
          <strong className="pk-kpi-value"><AnimatedNumber value={summary?.active_visits ?? 0} /></strong>
        </article>
        <article className="pk-card">
          <small>Visits today</small>
          <strong className="pk-kpi-value"><AnimatedNumber value={summary?.visits_today ?? 0} /></strong>
        </article>
        <article className="pk-card">
          <small>Move SMS today</small>
          <strong className="pk-kpi-value"><AnimatedNumber value={summary?.moves_today ?? 0} /></strong>
        </article>
        <article className="pk-card">
          <small>QR zones</small>
          <strong className="pk-kpi-value"><AnimatedNumber value={activeAreas.length || 1} /></strong>
          <small>{activeAreas.length ? `${activeAreas.length} named areas` : 'Whole venue link'}</small>
        </article>
      </div>

      <div className="pk-analytics-grid">
        <article className="pk-card pk-stack">
          <h3>Launch &amp; operations checklist</h3>
          <ul className="pk-checklist">
            <li>Print or download your A4/A5 QR posters for {activeAreas.length ? `${activeAreas.length} areas` : 'your car park'}.</li>
            <li>Scan or open the driver page to test vehicle lookup and arrival registration.</li>
            <li>{owner ? 'Invite venue stewards or reception staff from the Team tab.' : 'Send move requests privately without viewing phone numbers.'}</li>
            <li>Staff working outside can use the phone view at <a className="pk-link" href={'/attendant?venue=' + venue.id}>/attendant</a>.</li>
            <li>Review Analytics weekly to spot peak arrival times and busiest parking areas.</li>
          </ul>
          <div className="pk-actions">
            <button type="button" className="pk-primary" onClick={() => onSelectTab('Registrations')}>View active visits</button>
            <button type="button" className="pk-secondary" onClick={() => onSelectTab('Resources')}>Get QR posters</button>
            <button type="button" className="pk-secondary" onClick={() => onSelectTab('Analytics')}>View analytics</button>
          </div>
        </article>

        <article className="pk-card pk-stack">
          <div className="pk-section-head">
            <h3>Package &amp; rules</h3>
            <span className="pk-badge pk-badge-neutral">{planName(plan?.tier || venue.package_tier)}</span>
          </div>
          {plan && <p className={plan.status === 'lapsed' ? 'pk-plan-warning' : 'pk-muted'}>
            {planStatus(plan)}{plan.status !== 'active' && ' · contact MoveMate to activate your plan.'}
          </p>}
          <ul className="pk-checklist">
            <li>Visit expiry: {venue.visit_expiry === 'closing' ? 'At venue closing time' : `${venue.visit_duration_hours || 4} hours after registration`}</li>
            <li>Driver blocked-in alerts: {venue.allow_driver_move_requests !== false ? 'Enabled' : 'Staff only'}</li>
            <li>Saved regular vehicles: {venue.allow_saved_details ? 'Enabled' : 'Disabled'}</li>
            <li>Arrival confirmation SMS: {venue.send_confirmation_sms ? 'Enabled' : 'Disabled'}</li>
          </ul>
          <div className="pk-actions">
            <CopyActionButton
              textToCopy={publicUrl}
              label="Copy driver link"
              copiedLabel="Link copied"
              onCopied={() => setCopyToast('Whole-venue link copied.')}
              onCopyFallback={(link) => setCopyToast('Copy link: ' + link)}
            />
            <a className="pk-link" href={publicUrl} target="_blank" rel="noreferrer">Open live driver page</a>
          </div>
          {copyToast && <Toast message={copyToast} type="success" onClose={() => setCopyToast('')} />}
        </article>
      </div>

      {owner && (
        <article className="pk-card pk-section-head">
          <div>
            <strong>{venue.archived_at ? 'Restore this venue' : 'Archive this venue'}</strong>
            <p className="pk-muted">
              {venue.archived_at
                ? 'Restoring reactivates your existing QR links immediately.'
                : 'Archiving pauses QR links while keeping historical analytics intact.'}
            </p>
            {archiveError && <p role="alert">{archiveError}</p>}
          </div>
          {venue.archived_at ? (
            <button type="button" className="pk-secondary" disabled={archiving} onClick={toggleArchive}>
              {archiving ? 'Updating…' : 'Restore venue'}
            </button>
          ) : (
            <ConfirmActionButton
              label="Archive venue"
              confirmLabel="Confirm archive"
              busyLabel="Updating…"
              busy={archiving}
              disabled={archiving}
              onConfirm={toggleArchive}
            />
          )}
        </article>
      )}
    </section>
  );
}

function VenueConsole({ summary, initialTab, onVenueUpdated }) {
  const [tab, setTab] = useState(initialTab);
  const [content, setContent] = useState(null);
  const [venueError, setVenueError] = useState('');
  const owner = summary.role === 'owner';

  const loadVenue = useCallback(async () => {
    try {
      const result = await parkingRequest('venue', { venue: summary.id });
      setContent(result);
      setVenueError('');
    } catch {
      setVenueError('Could not load this venue. Refresh to try again.');
    }
  }, [summary.id]);

  useEffect(() => {
    loadVenue();
  }, [loadVenue]);

  if (venueError) return <p role="alert">{venueError}</p>;
  if (!content) return <p role="status">Loading venue…</p>;
  const { details: venue, areas, summary: venueSummary } = content;
  const activeAreas = areas.filter((area) => area.active);
  if (tab === 'Venue settings' && owner) {
    return (
      <VenueSetup editVenue={venue.id} initialDraft={makeEditDraft(venue, activeAreas)}
        onSaved={() => { window.location.assign('/admin/venues?venue=' + venue.id); }} />
    );
  }
  return (
    <section className="pk-stack">
      <h1>{venue.name}</h1>
      <SegmentedTabs
        asNav
        ariaLabel="Venue sections"
        mode="page"
        value={tab}
        onChange={setTab}
        items={tabs.filter((name) => owner || !['Integrations', 'Venue settings', 'Special hours', 'Team'].includes(name))}
      />
      <div key={tab} className="mm-panel-fade">
        {tab === 'Overview' && (
          <Overview
            venue={venue}
            activeAreas={activeAreas}
            summary={venueSummary}
            owner={owner}
            onSelectTab={setTab}
            onArchiveChange={async () => {
              await loadVenue();
              await onVenueUpdated?.();
            }}
          />
        )}
        {tab === 'Registrations' && <Registrations venue={venue} areas={areas} />}
        {tab === 'Analytics' && <ParkingAnalytics venue={venue} />}
        {tab === 'Resources' && <ParkingResources venue={venue} areas={activeAreas} />}
        {tab === 'Screens' && <ScreenFeed venue={venue} owner={owner} onChanged={loadVenue} />}
        {tab === 'Integrations' && owner && <ParkingIntegrations venue={venue} specialHours={venueLimits(venue).special_events} />}
        {tab === 'Special hours' && owner && <ParkingEvents venue={venue} allowed={venueLimits(venue).special_events} />}
        {tab === 'Team' && owner && <Team venue={venue} />}
      </div>
    </section>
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
  if (loading || !session || invite) {
    return (
      <main className="pk-page pk-narrow">
        <h1>{invite ? 'Join a venue' : 'Venue admin'}</h1>
        {loading ? <p role="status">Checking your account…</p> : session ? (
          <>
            <p>Accept this staff invitation as {session.user.email}.</p>
            <button className="pk-primary" onClick={accept} disabled={accepting}>{accepting ? 'Accepting…' : 'Accept invitation'}</button>
            <button className="pk-link" onClick={() => signOutParking().catch((reason) => setError(reason.message))}>Use a different email</button>
            <button className="pk-link" onClick={clearInvite}>Cancel invitation</button>
          </>
        ) : (
          <>
            {invite && <p>Sign in with the email address that received the invitation.</p>}
            <ParkingSignIn redirectPath="/admin/venues" />
            {!invite && <a className="pk-link" href="/admin/setup">Set up a new venue</a>}
          </>
        )}
        {(error || sessionError) && <p role="alert">{error || sessionError}</p>}
      </main>
    );
  }

  return (
    <main className="pk-page">
      <header className="pk-actions pk-dashboard-header">
        <a href="/" className="pk-brand">MoveMate</a>
        <a href={'/attendant' + (venue ? '?venue=' + venue.id : '')} className="pk-link">Car park staff view</a>
        <a href="/admin/setup" className="pk-link">Set up another venue</a>
        <button className="pk-secondary" onClick={() => signOutParking().catch((reason) => setError(reason.message))}>Sign out</button>
      </header>
      {error && <p role="alert">{error}</p>}
      {venue ? (
        <>
          {data.venues.length > 1 && <label>Venue <select value={venue.id} onChange={(event) => setVenueId(event.target.value)}>
            {data.venues.map((item) => <option key={item.id} value={item.id}>{item.name}{item.archived_at ? ' (archived)' : ''}</option>)}
          </select></label>}
          <VenueConsole key={venue.id} summary={venue} initialTab={initialTab} onVenueUpdated={load} />
        </>
      ) : data?.user === user ? (
        <div className="pk-stack">
          <p>You don’t have any venues yet.</p>
          <a className="pk-primary" href="/admin/setup">Set up your first venue</a>
        </div>
      ) : !error && <p role="status">Loading venues…</p>}
    </main>
  );
}
