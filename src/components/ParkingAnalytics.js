import React, { useEffect, useState } from 'react';
import { parkingRequest } from '../parkingApi';
import { formatVehicleSummary } from '../utils/vehicleUtils';
import { AnimatedNumber } from './Common';

const ukTime = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Europe/London',
});

function csvCell(value) {
  const text = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(text) ? "'" + text : text;
  return '"' + safe.replace(/"/g, '""') + '"';
}

function downloadVisitsCsv(venueName, days, visits) {
  const header = ['Plate', 'Area', 'Vehicle', 'Registered (UK)', 'Expires (UK)', 'Status'];
  const rows = visits.map((visit) => [
    visit.plate,
    visit.area_name || 'Whole venue',
    formatVehicleSummary(visit.vehicle_data) || '',
    visit.created_at ? ukTime.format(new Date(visit.created_at)) : '',
    visit.expires_at ? ukTime.format(new Date(visit.expires_at)) : '',
    visit.active ? 'Active' : 'Ended',
  ]);
  const csv = [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const slug = String(venueName || 'venue').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'venue';
  link.href = url;
  link.download = `movemate-${slug}-visits-${days}d.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function formatShortDay(isoDate) {
  const date = new Date(isoDate + 'T12:00:00Z');
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(date);
}

const kindLabels = {
  move: 'Staff',
  driver: 'Blocked driver',
  saved: 'Saved regular',
  bulk: 'Bulk alert',
};

export default function ParkingAnalytics({ venue }) {
  const [days, setDays] = useState(30);
  const [state, setState] = useState({ loading: true, data: null, error: '' });
  const [scrubDay, setScrubDay] = useState(null);
  const [scrubHour, setScrubHour] = useState(null);

  useEffect(() => {
    let active = true;
    setScrubDay(null);
    setScrubHour(null);
    setState((prev) => ({ ...prev, loading: true, error: '' }));
    parkingRequest('analytics', { venue: venue.id, days }).then(
      (data) => {
        if (active) setState({ loading: false, data, error: '' });
      },
      (err) => {
        if (active) setState({ loading: false, data: null, error: err.message || 'Could not load analytics.' });
      },
    );
    return () => { active = false; };
  }, [venue.id, days]);

  const { data, loading, error } = state;
  const maxDaily = data?.daily?.reduce((max, item) => Math.max(max, item.visits), 0) || 1;
  const maxHourly = data?.hourly?.reduce((max, item) => Math.max(max, item.visits), 0) || 1;
  const peakHour = data?.hourly?.reduce(
    (best, item) => (item.visits > best.visits ? item : best),
    { hour: 0, visits: 0 },
  );
  const maxArea = data?.areas?.reduce((max, item) => Math.max(max, item.visits), 0) || 1;
  const moveTotal = data?.move_requests?.total || 0;
  const moveRate = moveTotal > 0 ? Math.round(((data.move_requests.accepted || 0) / moveTotal) * 100) : null;

  return (
    <section className="am-screen am-analytics">
      <header className="am-page-header am-page-header-row">
        <div>
          <h1>Analytics</h1>
          <p className="am-subtle">
            Live from registrations and move requests.{' '}
            {data && !data.can_export ? `Your plan keeps ${data.max_days || 30} days of history.` : 'Phone numbers are never exported.'}
          </p>
        </div>
        <div className="am-inline-group">
          <div className="am-segmented" role="group" aria-label="Analytics time window">
            {[7, 30, 90].filter((option) => option <= (data?.max_days || 90)).map((option) => (
              <button key={option} type="button" aria-pressed={days === option} onClick={() => setDays(option)}>{option} days</button>
            ))}
          </div>
          {data?.can_export && data.export_visits?.length > 0 && (
            <button type="button" className="am-button am-button-primary"
              onClick={() => downloadVisitsCsv(venue.name, days, data.export_visits)}>
              Export visits CSV
            </button>
          )}
        </div>
      </header>
      {data && !data.can_export && (
        <div className="am-status-banner am-upsell">
          <span>
            <b>90-day history and CSV export are included in Pro Venue and Venue Group.</b>
            <small>Your data is kept either way. Contact MoveMate to upgrade and see the full history straight away.</small>
          </span>
        </div>
      )}

      {error ? (
        <p role="alert">{error}</p>
      ) : loading && !data ? (
        <p role="status">Loading analytics…</p>
      ) : data && (
        <>
          <div className="pk-kpi-grid am-kpis">
            <article className="pk-card">
              <small>Active vehicles now</small>
              <strong className="pk-kpi-value"><AnimatedNumber value={data.active_visits} /></strong>
            </article>
            <article className="pk-card">
              <small>Visits · {days} days</small>
              <strong className="pk-kpi-value"><AnimatedNumber value={data.total_visits} /></strong>
              <small>{data.unique_vehicles} unique {data.unique_vehicles === 1 ? 'plate' : 'plates'}</small>
            </article>
            <article className="pk-card">
              <small>Move requests · {days} days</small>
              <strong className="pk-kpi-value"><AnimatedNumber value={moveTotal} /></strong>
              <small>{moveRate === null ? 'No move SMS sent yet' : `${moveRate}% accepted by carrier`}</small>
            </article>
            <article className="pk-card">
              <small>Saved regulars</small>
              <strong className="pk-kpi-value"><AnimatedNumber value={data.saved_vehicles} /></strong>
              <small>{venue.allow_saved_details ? 'Opt-in is on' : 'Opt-in is off'}</small>
            </article>
          </div>

          <div className="pk-analytics-grid am-chart-grid">
            <article className="pk-card pk-stack">
              <div className="pk-section-head">
                <h3>Daily visits</h3>
                {scrubDay ? (
                  <span className="pk-scrub-pill">
                    {formatShortDay(scrubDay.date)}: {scrubDay.visits} {scrubDay.visits === 1 ? 'visit' : 'visits'} ({scrubDay.unique_vehicles} unique)
                  </span>
                ) : (
                  <small>UK calendar days</small>
                )}
              </div>
              {data.total_visits === 0 ? (
                <p className="pk-muted">No visits recorded in the last {days} days.</p>
              ) : (
                <div
                  className="pk-bar-chart"
                  role="img"
                  aria-label={`Daily visits over the last ${days} days`}
                  onPointerLeave={() => setScrubDay(null)}
                >
                  {data.daily.map((day) => (
                    <div
                      key={day.date}
                      className={'pk-bar-col' + (scrubDay?.date === day.date ? ' is-scrubbed' : '')}
                      title={`${formatShortDay(day.date)}: ${day.visits} visits (${day.unique_vehicles} unique)`}
                      onPointerEnter={() => setScrubDay(day)}
                      onPointerDown={() => setScrubDay(day)}
                    >
                      <div className="pk-bar-track">
                        <div className="pk-bar-fill" style={{ height: `${Math.round((day.visits / maxDaily) * 100)}%` }} />
                      </div>
                      <span>{data.daily.length <= 14 ? formatShortDay(day.date).split(' ')[0] : ''}</span>
                    </div>
                  ))}
                </div>
              )}
            </article>

            <article className="pk-card pk-stack">
              <div className="pk-section-head">
                <h3>Peak arrival hours</h3>
                {scrubHour ? (
                  <span className="pk-scrub-pill">
                    {String(scrubHour.hour).padStart(2, '0')}:00–{String(scrubHour.hour).padStart(2, '0')}:59 · {scrubHour.visits} {scrubHour.visits === 1 ? 'arrival' : 'arrivals'}
                  </span>
                ) : (
                  <small>
                    {peakHour && peakHour.visits > 0
                      ? `Busiest at ${String(peakHour.hour).padStart(2, '0')}:00 (${peakHour.visits})`
                      : 'UK local time'}
                  </small>
                )}
              </div>
              {data.total_visits === 0 ? (
                <p className="pk-muted">Hourly patterns will appear once drivers register.</p>
              ) : (
                <div
                  className="pk-bar-chart pk-bar-chart-hours"
                  role="img"
                  aria-label="Arrivals by hour of day"
                  onPointerLeave={() => setScrubHour(null)}
                >
                  {data.hourly.map((bucket) => (
                    <div
                      key={bucket.hour}
                      className={'pk-bar-col' + (scrubHour?.hour === bucket.hour ? ' is-scrubbed' : '')}
                      title={`${String(bucket.hour).padStart(2, '0')}:00–${String(bucket.hour).padStart(2, '0')}:59: ${bucket.visits} arrivals`}
                      onPointerEnter={() => setScrubHour(bucket)}
                      onPointerDown={() => setScrubHour(bucket)}
                    >
                      <div className="pk-bar-track">
                        <div
                          className={'pk-bar-fill' + (bucket.hour === peakHour.hour && bucket.visits > 0 ? ' pk-bar-peak' : '')}
                          style={{ height: `${Math.round((bucket.visits / maxHourly) * 100)}%` }}
                        />
                      </div>
                      <span>{bucket.hour % 6 === 0 ? `${String(bucket.hour).padStart(2, '0')}` : ''}</span>
                    </div>
                  ))}
                </div>
              )}
            </article>
          </div>

          {data.areas?.length > 0 && (
            <article className="pk-card pk-stack">
              <h3>Parking area use</h3>
              <ul className="pk-area-bars">
                {data.areas.map((area) => (
                  <li key={area.area_id || 'whole'}>
                    <div className="pk-area-bar-label">
                      <strong>{area.name}</strong>
                      <span>{area.visits} visits · {area.active_visits} active now</span>
                    </div>
                    <div className="pk-meter">
                      <div style={{ width: `${Math.round((area.visits / maxArea) * 100)}%` }} />
                    </div>
                  </li>
                ))}
              </ul>
            </article>
          )}

          <article className="pk-card pk-stack">
            <div className="pk-section-head">
              <h3>Recent move requests</h3>
              <small>
                {data.move_requests.accepted} accepted · {data.move_requests.failed} failed
                {data.move_requests.pending > 0 ? ` · ${data.move_requests.pending} pending` : ''}
              </small>
            </div>
            {data.recent_moves?.length > 0 ? (
              <ul className="pk-list">
                {data.recent_moves.map((move) => (
                  <li key={move.id}>
                    <div>
                      <strong>{move.plate}</strong>
                      <p>{move.area_name} · {kindLabels[move.kind] || 'Move'} · {move.sender}</p>
                      <small>{ukTime.format(new Date(move.created_at))}</small>
                    </div>
                    <span className={`pk-badge pk-badge-${move.status}`}>{move.status}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="pk-muted">No move requests sent in this period.</p>
            )}
          </article>
        </>
      )}
    </section>
  );
}
