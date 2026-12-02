import React, { useCallback, useEffect, useRef, useState } from 'react';
import { parkingCommunication, parkingRequest, signOutParking, useParkingSession } from '../parkingApi';
import { formatVehicleSummary } from '../utils/vehicleUtils';
import { AnimatedCheckIcon, ConfirmActionButton, Toast } from './Common';
import { ParkingSignIn } from './ParkingAccount';

const venueKey = 'movemate_attendant_venue';
const time = new Intl.DateTimeFormat('en-GB', { timeStyle: 'short', timeZone: 'Europe/London' });
const kindLabels = { driver: 'Blocked driver', move: 'Staff', saved: 'Saved regular' };

function readVenue() {
  try { return window.localStorage.getItem(venueKey); } catch { return null; }
}

function rememberVenue(id) {
  try { window.localStorage.setItem(venueKey, id); } catch { /* Storage may be disabled. */ }
}

// Phone-first view for staff working in the car park: find a car, text the driver, check it out.
function AttendantBoard({ venue }) {
  const [details, setDetails] = useState(null);
  const [plate, setPlate] = useState('');
  const [query, setQuery] = useState('');
  const [visits, setVisits] = useState({ rows: [], loading: true });
  const [alerts, setAlerts] = useState([]);
  const [busy, setBusy] = useState('');
  const [exitingId, setExitingId] = useState(null);
  const [justSentId, setJustSentId] = useState(null);
  const sentTimerRef = useRef(null);
  const [notice, setNotice] = useState({});
  const [version, setVersion] = useState(0);

  useEffect(() => () => clearTimeout(sentTimerRef.current), []);

  useEffect(() => {
    let current = true;
    parkingRequest('venue', { venue: venue.id }).then(
      (result) => { if (current) setDetails(result); },
      () => { if (current) setDetails({ error: true }); },
    );
    return () => { current = false; };
  }, [venue.id]);

  const load = useCallback(async () => {
    try {
      const [rows, recent] = await Promise.all([
        parkingRequest('registrations', { venue: venue.id, category: 'active', plate: query, page: 0 }),
        parkingRequest('recent-moves', { venue: venue.id }),
      ]);
      setVisits({ rows: rows.slice(0, 50), more: rows.length > 50, loading: false });
      setAlerts(recent || []);
    } catch {
      setVisits((previous) => ({ ...previous, loading: false, error: 'Couldn’t refresh. Check your signal and try again.' }));
    }
  }, [venue.id, query]);

  useEffect(() => {
    load();
    const interval = setInterval(load, 15000);
    return () => clearInterval(interval);
  }, [load, version]);

  async function act(key, work, message) {
    setBusy(key);
    setNotice({});
    try {
      await work();
      setNotice({ message });
      setVersion((value) => value + 1);
    } catch (error) {
      setNotice({ error: error.message });
    } finally {
      setBusy('');
    }
  }

  const areas = details?.areas || [];
  const areaName = (id) => areas.find((area) => area.id === id)?.name || 'Whole venue';
  const screens = details?.details?.screen_feed_enabled;
  const openAlerts = alerts.filter((alert) => alert.kind === 'driver' && alert.visit_active !== false);

  return (
    <section className="pk-stack pk-attendant">
      <form className="pk-attendant-search" role="search" onSubmit={(event) => { event.preventDefault(); setQuery(plate); }}>
        <label htmlFor="attendant-plate">Find a car</label>
        <div className="pk-actions">
          <input id="attendant-plate" className="pk-attendant-plate" value={plate} maxLength={10} autoComplete="off"
            autoCapitalize="characters" placeholder="Number plate" inputMode="text"
            onChange={(event) => setPlate(event.target.value.toUpperCase())} />
          <button className="pk-primary">Search</button>
          {query && <button type="button" className="pk-link" onClick={() => { setPlate(''); setQuery(''); }}>Clear</button>}
        </div>
      </form>

      {openAlerts.length > 0 && (
        <div className="pk-card pk-stack pk-attendant-alerts" role="region" aria-label="Blocked drivers waiting">
          <strong>{openAlerts.length === 1 ? '1 driver is blocked in' : `${openAlerts.length} drivers are blocked in`}</strong>
          <ul className="pk-list">
            {openAlerts.map((alert) => (
              <li key={alert.id}>
                <span><strong>{alert.plate}</strong> needs to move · {alert.area_name || 'Whole venue'} · {time.format(new Date(alert.created_at))}</span>
                <button type="button" className="pk-secondary" onClick={() => { setPlate(alert.plate); setQuery(alert.plate); }}>Show car</button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      {notice.message && <Toast message={notice.message} type="success" onClose={() => setNotice({})} />}

      <div className="pk-section-head">
        <h2>{query ? `Results for ${query}` : 'Cars here now'}</h2>
        {screens && (
          <button type="button" className="pk-secondary" disabled={Boolean(busy)}
            onClick={() => act('screen', () => parkingRequest('clear-screen', { venue: venue.id }), 'Screen alerts cleared.')}>
            Clear screen alerts
          </button>
        )}
      </div>

      {visits.error && <p role="alert">{visits.error}</p>}
      {visits.loading ? <p role="status">Loading cars…</p> : visits.rows.length === 0 ? (
        <p className="pk-muted">{query ? 'No active visit for that plate. It may not be registered, or the visit has ended.' : 'No cars registered right now.'}</p>
      ) : (
        <ul className="pk-attendant-list mm-stagger-list">
          {visits.rows.map((visit) => {
            const summary = formatVehicleSummary(visit.vehicle_data);
            const isJustSent = justSentId === visit.id;
            return (
              <li key={visit.id} className={'pk-card pk-stack' + (exitingId === visit.id ? ' mm-row-exiting' : '')}>
                <div className="pk-section-head">
                  <span className="pk-attendant-reg">{visit.plate}</span>
                  {visit.last_move_status && <span className={`pk-badge pk-badge-${visit.last_move_status}`}>Text {visit.last_move_status}</span>}
                </div>
                {summary && <p>{summary}</p>}
                <p className="pk-muted">{areaName(visit.area_id)} · arrived {time.format(new Date(visit.created_at))} · ends {time.format(new Date(visit.expires_at))}</p>
                <div className="pk-attendant-actions">
                  <button
                    type="button"
                    className={`pk-primary${isJustSent ? ' mm-btn-sent' : ''}`}
                    disabled={Boolean(busy)}
                    onClick={() =>
                      act(
                        visit.id,
                        async () => {
                          await parkingCommunication({ action: 'move', venue: venue.id, visit: visit.id });
                          setJustSentId(visit.id);
                          clearTimeout(sentTimerRef.current);
                          sentTimerRef.current = setTimeout(() => setJustSentId(null), 1600);
                        },
                        `Text sent to the driver of ${visit.plate}.`
                      )
                    }
                  >
                    <span key={busy === visit.id ? 'sending' : isJustSent ? 'sent' : 'idle'} className="mm-btn-morph">
                      {busy === visit.id ? (
                        <span>Sending…</span>
                      ) : isJustSent ? (
                        <>
                          <AnimatedCheckIcon size={16} />
                          <span>Text sent</span>
                        </>
                      ) : (
                        <span>Text driver to move</span>
                      )}
                    </span>
                  </button>
                  <ConfirmActionButton
                    label="Car has left"
                    confirmLabel="Confirm left"
                    busyLabel="Checking out…"
                    busy={busy === 'end-' + visit.id}
                    disabled={Boolean(busy)}
                    onConfirm={() => {
                      setExitingId(visit.id);
                      act(
                        'end-' + visit.id,
                        () => parkingRequest('end-visit', { venue: venue.id, visit: visit.id }).catch((err) => {
                          setExitingId(null);
                          throw err;
                        }),
                        `${visit.plate} checked out.`
                      );
                    }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {visits.more && <p className="pk-muted">Showing the 50 most recent. Search by plate to find others.</p>}

      {alerts.length > 0 && (
        <details className="pk-card">
          <summary>Recent texts ({alerts.length})</summary>
          <ul className="pk-list">
            {alerts.map((alert) => (
              <li key={alert.id}>
                <span>{alert.plate} · {kindLabels[alert.kind] || 'Staff'} · {time.format(new Date(alert.created_at))}</span>
                <span className={`pk-badge pk-badge-${alert.status}`}>{alert.status}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

export default function ParkingAttendant() {
  const { session, loading, error: sessionError } = useParkingSession();
  const [venues, setVenues] = useState(null);
  const [venueId, setVenueId] = useState(() => new URLSearchParams(window.location.search).get('venue') || readVenue());
  const [error, setError] = useState('');
  const user = session?.user.id;

  useEffect(() => {
    if (!user) return;
    parkingRequest('venues').then(
      (rows) => setVenues(rows.filter((row) => !row.archived_at)),
      () => setError('Couldn’t load your venues. Refresh to try again.'),
    );
  }, [user]);

  if (loading || !session) {
    return (
      <main className="pk-page pk-narrow">
        <h1>Car park staff</h1>
        {loading ? <p role="status">Checking your account…</p> : (
          <>
            <p>Sign in with the email your venue invited.</p>
            <ParkingSignIn redirectPath="/attendant" />
          </>
        )}
        {sessionError && <p role="alert">{sessionError}</p>}
      </main>
    );
  }

  const venue = venues && (venues.find((item) => item.id === venueId) || venues[0]);
  return (
    <main className="pk-page pk-narrow pk-attendant-page">
      <header className="pk-section-head">
        <div>
          <a href="/admin/venues" className="pk-brand">MoveMate</a>
          {venue && venues.length === 1 && <p className="pk-muted">{venue.name}</p>}
        </div>
        <button type="button" className="pk-link" onClick={() => signOutParking().catch((reason) => setError(reason.message))}>Sign out</button>
      </header>
      {venues && venues.length > 1 && (
        <label>Venue
          <select value={venue?.id || ''} onChange={(event) => { setVenueId(event.target.value); rememberVenue(event.target.value); }}>
            {venues.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      {!venues ? !error && <p role="status">Loading…</p> : venue ? <AttendantBoard key={venue.id} venue={venue} /> : (
        <p>You don’t have access to a venue yet. Ask the venue owner to invite you.</p>
      )}
    </main>
  );
}
