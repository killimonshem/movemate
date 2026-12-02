import React, { useCallback, useEffect, useState } from 'react';
import { parkingRequest } from '../parkingApi';
import { ConfirmActionButton, Toast } from './Common';

function todayUk() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
}

export default function ParkingEvents({ venue, allowed = true }) {
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState({});
  const [eventDate, setEventDate] = useState('');
  const [name, setName] = useState('');
  const [isClosed, setIsClosed] = useState(false);
  const [startTime, setStartTime] = useState('08:00');
  const [endTime, setEndTime] = useState('22:00');

  const load = useCallback(async () => {
    try {
      const rows = await parkingRequest('events', { venue: venue.id });
      setEvents(rows || []);
    } catch {
      setNotice({ error: 'Could not load special hours.' });
    } finally {
      setLoading(false);
    }
  }, [venue.id]);

  useEffect(() => { load(); }, [load]);

  async function saveEvent(event) {
    event.preventDefault();
    setNotice({});
    if (!isClosed && startTime === endTime) {
      setNotice({ error: 'Opening and closing times must be different.' });
      return;
    }
    setBusy(true);
    try {
      await parkingRequest('save-event', {
        venue: venue.id,
        eventDate,
        name: name.trim(),
        isClosed,
        startTime: isClosed ? null : startTime,
        endTime: isClosed ? null : endTime,
      });
      setName('');
      setEventDate('');
      setNotice({ message: 'Special hours saved.' });
      await load();
    } catch (err) {
      setNotice({ error: err.message || 'Could not save special hours.' });
    } finally {
      setBusy(false);
    }
  }

  async function removeEvent(eventId) {
    setBusy(true);
    setNotice({});
    try {
      await parkingRequest('delete-event', { venue: venue.id, event: eventId });
      setNotice({ message: 'Special hours removed.' });
      await load();
    } catch (err) {
      setNotice({ error: err.message || 'Could not remove special hours.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="pk-stack">
      <div>
        <h2>Special hours &amp; closures</h2>
        <p className="pk-muted">
          Override your regular weekly schedule for matchdays, private events, or bank holiday closures.
        </p>
      </div>

      {!allowed && (
        <p className="pk-card pk-plan-warning">
          Special hours are included in Pro Venue and Venue Group. Existing overrides below still apply.
        </p>
      )}

      {allowed && <form className="pk-card pk-stack" onSubmit={saveEvent}>
        <div className="pk-form-grid">
          <label>
            Event date
            <input type="date" required value={eventDate} min={todayUk()} onChange={(e) => setEventDate(e.target.value)} />
          </label>
          <label>
            Label
            <input type="text" required maxLength={100} placeholder="e.g. Summer Concert or Bank Holiday"
              value={name} onChange={(e) => setName(e.target.value)} />
          </label>
        </div>
        <label className="pk-inline-check">
          <input type="checkbox" checked={isClosed} onChange={(e) => setIsClosed(e.target.checked)} />
          <span>Closed all day (pause registrations on this date)</span>
        </label>
        {!isClosed && (
          <div className="pk-form-grid">
            <label>
              Opens (UK time)
              <input type="time" required value={startTime} onChange={(e) => setStartTime(e.target.value)} />
            </label>
            <label>
              Closes (UK time)
              <input type="time" required value={endTime} onChange={(e) => setEndTime(e.target.value)} />
            </label>
          </div>
        )}
        <button className="pk-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Add or update date override'}
        </button>
      </form>}

      {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      {notice.message && <Toast message={notice.message} type="success" onClose={() => setNotice({})} />}

      {loading ? (
        <p role="status">Loading special hours…</p>
      ) : events.length === 0 ? (
        <p className="pk-muted">No date overrides configured. Your regular weekly hours apply every day.</p>
      ) : (
        <ul className="pk-list mm-screen-enter">
          {events.map((item) => (
            <li key={item.id}>
              <div>
                <strong>{item.event_date} · {item.name}</strong>
                <p>
                  {item.is_closed
                    ? 'Closed all day'
                    : `${item.start_time}–${item.end_time}${item.end_time < item.start_time ? ' next day' : ''}`}
                </p>
              </div>
              <ConfirmActionButton
                label="Remove"
                confirmLabel="Confirm remove"
                disabled={busy}
                onConfirm={() => removeEvent(item.id)}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
