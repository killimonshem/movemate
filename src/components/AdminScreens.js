import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  parkingCommunication, parkingRequest, planName, requestParkingPasswordReset, resetParkingPassword, saveParkingVenue,
  sendParkingSignIn, signInParkingWithPassword,
} from '../parkingApi';
import { formatVehicleSummary } from '../utils/vehicleUtils';
import { ConfirmActionButton, Toast } from './Common';
import { AdminIcon } from './AdminShell';
import VenueScheduleEditor from './VenueScheduleEditor';
import ParkingEvents from './ParkingEvents';
import './VenueSetup.css';
import magnifyingGlass from '../assets/admin/magnifying-glass.svg';
import funnel from '../assets/admin/funnel.svg';
import caretDown from '../assets/admin/caret-down.svg';
import warningCircle from '../assets/admin/warning-circle.svg';
import checkCircle from '../assets/admin/check-circle.svg';
import closeIcon from '../assets/admin/x.svg';
import chatText from '../assets/admin/chat-text.svg';
import paperPlane from '../assets/admin/paper-plane-tilt.svg';
import listBullets from '../assets/admin/list-bullets.svg';
import qrCode from '../assets/admin/qr-code.svg';
import carProfile from '../assets/admin/car-profile.svg';

const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
const shortDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'Europe/London' });
const dayTime = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });

export function formatPlate(plate = '') {
  const value = plate.replace(/\s/g, '').toUpperCase();
  return /^[A-Z]{2}\d{2}[A-Z]{3}$/.test(value) ? value.slice(0, 4) + ' ' + value.slice(4) : value;
}

export function PlateMini({ plate }) {
  return <span className="am-plate-mini"><span aria-hidden="true" /><b>{formatPlate(plate)}</b></span>;
}

// Modal dialog (centred) or side sheet. Escape and the backdrop close it.
export function AdminDialog({ title, subtitle, onClose, sheet = false, children, footer }) {
  const ref = useRef(null);
  useEffect(() => {
    const previous = document.activeElement;
    ref.current?.focus();
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); previous?.focus?.(); };
  }, [onClose]);
  return (
    <div className="am-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="am-dialog-title" className={sheet ? 'am-dialog am-sheet' : 'am-dialog'}>
        <div className="am-dialog-head">
          <div>
            <h2 id="am-dialog-title">{title}</h2>
            {subtitle && <p className="am-subtle">{subtitle}</p>}
          </div>
          <button type="button" className="am-icon-button" aria-label="Close" onClick={onClose}><AdminIcon src={closeIcon} /></button>
        </div>
        <div className="am-dialog-body">{children}</div>
        {footer && <div className="am-dialog-foot">{footer}</div>}
      </div>
    </div>
  );
}

function Segmented({ label, value, options, onChange }) {
  return (
    <div className="am-segmented" role="group" aria-label={label}>
      {options.map((option) => {
        const [key, text, count] = Array.isArray(option) ? option : [option, option];
        return (
          <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>
            {text}{count !== undefined && <span className="am-count-badge">{count}</span>}
          </button>
        );
      })}
    </div>
  );
}

function LatestText({ row }) {
  if (!row.last_move_status) return <span className="am-muted-text">No texts</span>;
  const at = row.last_move_at ? ' ' + clock.format(new Date(row.last_move_at)) : '';
  if (row.last_move_status === 'failed') return <span className="am-text-danger"><AdminIcon src={warningCircle} size={16} />Failed{at}</span>;
  if (row.last_move_status === 'accepted') return <span className="am-text-success"><AdminIcon src={checkCircle} size={16} />Sent{at}</span>;
  return <span className="am-muted-text">Sending{at}</span>;
}

/* ------------------------------------------------------------------ Registrations */

const BULK_TEMPLATES = {
  'Event ending': 'The event at {venue} has finished. Please collect your car {plate} so others can get out. Thank you.',
  'Move now': '{venue}: please return to your car {plate} and move it now. Thank you.',
  'Fire exit': '{venue}: your car {plate} is blocking a fire exit. Please move it straight away.',
};

export function maskPhone(last3) {
  return last3 ? '••••• •••' + last3 : null;
}

function MessageDrivers({ venue, areas, total, visits, onClose, onSent }) {
  const [target, setTarget] = useState('');
  const [kind, setKind] = useState('Event ending');
  const [message, setMessage] = useState(BULK_TEMPLATES['Event ending']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const activeAreas = areas.filter((area) => area.active);
  const sampleArea = activeAreas[0]?.name || 'the car park';
  const preview = message.replaceAll('{venue}', venue.name).replaceAll('{plate}', 'KP17 OXD').replaceAll('{area}', sampleArea);
  const chosen = visits?.length || 0;

  async function send() {
    if (!message.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const outcome = await parkingCommunication(chosen
        ? { action: 'bulk-move', venue: venue.id, visits, message: message.trim() }
        : { action: 'bulk-move', venue: venue.id, area: target || null, message: message.trim() });
      onSent(outcome.total === 0
        ? 'No eligible active vehicles to message right now.'
        : `Text sent to ${outcome.sent} of ${outcome.total} driver${outcome.total === 1 ? '' : 's'}${outcome.failed ? ` (${outcome.failed} failed)` : ''}.`);
    } catch (reason) {
      setError(reason.message);
      setBusy(false);
    }
  }

  return (
    <AdminDialog sheet title="Text drivers" subtitle="Sent by SMS from MoveMate. Drivers can’t reply." onClose={onClose}
      footer={(
        <>
          <button type="button" className="am-button am-button-soft" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="am-button am-button-primary" onClick={send} disabled={busy || !message.trim()}>
            {busy ? 'Sending…' : chosen ? `Send to ${chosen} selected` : target ? 'Send to this area' : `Send to ${total} driver${total === 1 ? '' : 's'}`}
          </button>
        </>
      )}>
      <div className="am-field-group">
        <span className="am-field-label">To</span>
        {chosen ? <p className="am-chosen">{chosen} selected vehicle{chosen === 1 ? '' : 's'}</p> : (
          <Segmented label="Who to text" value={target} onChange={setTarget}
            options={[['', 'Everyone', total], ...activeAreas.map((area) => [area.id, area.name])]} />
        )}
      </div>
      <div className="am-field-group">
        <span className="am-field-label">Message</span>
        <Segmented label="Message type" value={kind} options={Object.keys(BULK_TEMPLATES)}
          onChange={(next) => { setKind(next); setMessage(BULK_TEMPLATES[next]); }} />
        <label className="am-textarea">
          <span className="am-visually-hidden">Message</span>
          <textarea rows={4} maxLength={320} value={message} onChange={(event) => setMessage(event.target.value)} />
          <small>{message.length} / 320</small>
        </label>
        <p className="am-caption">{'{plate}'} is filled in with each driver’s registration, {'{area}'} with their parking area and {'{venue}'} with your venue name.</p>
      </div>
      <div className="am-field-group">
        <span className="am-field-label">What KP17 OXD’s driver gets</span>
        <div className="am-sms-bubble"><small>MOVEMATE</small>{preview}</div>
      </div>
      {error && <p role="alert">{error}</p>}
    </AdminDialog>
  );
}

function VehicleRecord({ venue, row, area, category, busy, sentAt, onClose, onSend, onEnd }) {
  const summary = formatVehicleSummary(row.vehicle_data);
  const message = (venue.sms_template || '').replaceAll('{venue}', venue.name).replaceAll('{plate}', formatPlate(row.plate))
    .replaceAll('{area}', area || 'the car park');
  const phone = maskPhone(row.phone_last3);
  const failed = row.last_move_status === 'failed';
  const active = category === 'Active visits';
  return (
    <aside className="am-record" aria-label={'Vehicle record ' + formatPlate(row.plate)}>
      <div className="am-record-top">
        <span className="am-subtle">Vehicle record</span>
        <button type="button" className="am-icon-button" aria-label="Close vehicle record" onClick={onClose}><AdminIcon src={closeIcon} /></button>
      </div>
      <div className="am-plate-large">{formatPlate(row.plate)}</div>
      {summary && <h3 className="am-record-title">{summary}</h3>}
      <dl className="am-details">
        <div><dt>Parking area</dt><dd>{area || 'Whole venue'}</dd></div>
        <div><dt>Registered</dt><dd>{dayTime.format(new Date(row.created_at))}</dd></div>
        {phone && <div><dt>Mobile</dt><dd><span aria-label={'Mobile ending ' + row.phone_last3}>{phone}</span></dd></div>}
        {row.expires_at && <div><dt>{active ? 'Visit ends' : 'Visit ended'}</dt><dd>{dayTime.format(new Date(row.expires_at))}</dd></div>}
      </dl>
      <div className="am-timeline">
        <h4>Activity</h4>
        <ol>
          <li><span className="am-tl-dot" /><div><b><time>{clock.format(new Date(row.created_at))}</time>Registered{area ? ' in ' + area : ''}</b><small>Scanned the {area || 'venue'} poster</small></div></li>
          {row.last_move_status && (
            <li className={failed ? 'is-failed' : row.last_move_status === 'accepted' ? 'is-sent' : ''}>
              <span className="am-tl-dot" />
              <div>
                <b><time>{row.last_move_at ? clock.format(new Date(row.last_move_at)) : ''}</time>{failed ? 'Text didn’t send' : row.last_move_status === 'accepted' ? 'Move request delivered' : 'Move request sending'}</b>
                <small>{failed ? 'The network rejected it. The number may be wrong or the phone switched off.' : 'Move SMS ' + row.last_move_status}</small>
              </div>
            </li>
          )}
        </ol>
      </div>
      {active && (
        <div className="am-record-move">
          <h3>Move request</h3>
          {!failed && (
            <div className="am-sms-preview">
              <span className="am-caption"><AdminIcon src={chatText} size={16} />Text to the driver</span>
              <p>{message}</p>
            </div>
          )}
          <button type="button" className={'am-button am-button-primary am-button-block' + (sentAt ? ' is-sent' : '')} disabled={busy} onClick={onSend}>
            {busy === 'send' ? 'Sending…' : sentAt ? <><AdminIcon src={checkCircle} size={20} />Move text sent</> : <><AdminIcon src={paperPlane} size={20} />{failed ? 'Try again' : 'Send move request'}</>}
          </button>
          <p className="am-caption">Uses your approved wording. Change it in Venue settings.</p>
          <ConfirmActionButton label="End visit" confirmLabel="Confirm end visit" busyLabel="Checking out…"
            busy={busy === 'end'} disabled={Boolean(busy)} className="am-link-button" onConfirm={onEnd} />
        </div>
      )}
    </aside>
  );
}

export function Registrations({ venue, areas, limits, activeCount, subtitle }) {
  const [category, setCategory] = useState('Active visits');
  const [plate, setPlate] = useState('');
  const [query, setQuery] = useState({ plate: '', area: '' });
  const [page, setPage] = useState(0);
  const [version, setVersion] = useState(0);
  const [results, setResults] = useState({ rows: [], loading: true });
  const [selected, setSelected] = useState(null);
  const [busy, setBusy] = useState(null);
  const [sentId, setSentId] = useState(null);
  const [notice, setNotice] = useState({});
  const [showBulk, setShowBulk] = useState(false);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState([]);
  const saved = category === 'Saved vehicles';
  const areaName = (id) => areas.find((area) => area.id === id)?.name;

  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        const rows = await parkingRequest('registrations', {
          venue: venue.id,
          category: saved ? 'saved' : category === 'Active visits' ? 'active' : 'past',
          area: query.area || null,
          plate: query.plate,
          page,
        });
        if (current) setResults({ rows: rows.slice(0, 50), more: rows.length > 50, loading: false });
      } catch {
        if (current) setResults({ rows: [], loading: false, error: 'Could not load registrations. Try refreshing.' });
      }
    };
    load();
    const interval = category === 'Active visits' ? setInterval(load, 30000) : null;
    return () => { current = false; clearInterval(interval); };
  }, [venue.id, category, query, saved, version, page]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery((previous) => (previous.plate === plate ? previous : { ...previous, plate }));
      setPage(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [plate]);

  function switchCategory(next, keepPlate = false) {
    setResults({ rows: [], loading: true });
    setSelected(null);
    setPicking(false);
    setPicked([]);
    setCategory(next);
    setPage(0);
    if (!keepPlate) { setPlate(''); setQuery((previous) => ({ ...previous, plate: '' })); }
  }

  const record = selected && results.rows.find((row) => (row.id || row.plate) === selected);

  async function sendMove(row) {
    setNotice({});
    setBusy('send');
    try {
      if (saved) await parkingCommunication({ action: 'move-saved', venue: venue.id, plate: row.plate });
      else await parkingCommunication({ action: 'move', venue: venue.id, visit: row.id });
      setNotice({ message: 'Move request SMS accepted for ' + formatPlate(row.plate) + '.' });
      setSentId(row.id || row.plate);
      setTimeout(() => setSentId(null), 1600);
      setVersion((value) => value + 1);
    } catch (error) {
      setNotice({ error: error.message });
    } finally {
      setBusy(null);
    }
  }

  async function endVisit(row) {
    setNotice({});
    setBusy('end');
    try {
      await parkingRequest('end-visit', { venue: venue.id, visit: row.id });
      setNotice({ message: 'Checked out ' + formatPlate(row.plate) + '. Phone number removed.' });
      setSelected(null);
      setVersion((value) => value + 1);
    } catch (error) {
      setNotice({ error: error.message });
    } finally {
      setBusy(null);
    }
  }

  const filtered = query.plate || query.area;
  const failedIds = results.rows.filter((row) => row.id && row.last_move_status === 'failed').map((row) => row.id);
  function choose(key) {
    if (picking) setPicked((list) => (list.includes(key) ? list.filter((id) => id !== key) : [...list, key]));
    else setSelected(selected === key ? null : key);
  }

  return (
    <section className="am-screen">
      <header className="am-page-header am-page-header-row">
        <div>
          <h1>Registrations</h1>
          <p className="am-subtle">{subtitle}</p>
        </div>
        {category === 'Active visits' && limits.bulk_messages && (
          <div className="am-header-actions">
            <button type="button" className="am-button am-button-soft" aria-pressed={picking}
              onClick={() => { setPicking(!picking); setPicked([]); setSelected(null); }}>
              {picking ? 'Cancel selection' : 'Select vehicles'}
            </button>
            {!picking && (
              <button type="button" className="am-button am-button-soft" onClick={() => setShowBulk(true)}>
                <AdminIcon src={chatText} />Message active drivers
              </button>
            )}
          </div>
        )}
      </header>
      <div className="am-toolbar">
        <Segmented label="Registration type" value={category} onChange={(next) => switchCategory(next)}
          options={[['Active visits', 'Active visits', activeCount], ['Saved vehicles', 'Saved vehicles'], ['Past visits', 'Past visits']]} />
        <span className="am-spacer" />
        <label className="am-search">
          <AdminIcon src={magnifyingGlass} />
          <span className="am-visually-hidden">Search by plate</span>
          <input name="plate" maxLength={16} placeholder="Search by plate" value={plate} onChange={(event) => setPlate(event.target.value.toUpperCase())} />
          {plate && <button type="button" className="am-icon-button am-icon-button-plain" aria-label="Clear search" onClick={() => setPlate('')}><AdminIcon src={closeIcon} size={16} /></button>}
        </label>
        {!saved && areas.length > 0 && (
          <label className="am-filter">
            <AdminIcon src={funnel} size={16} />
            <span className="am-visually-hidden">Parking area</span>
            <select value={query.area} onChange={(event) => { setQuery((previous) => ({ ...previous, area: event.target.value })); setPage(0); }}>
              <option value="">All areas</option>
              {areas.map((area) => <option key={area.id} value={area.id}>{area.name}{area.active ? '' : ' (removed)'}</option>)}
            </select>
            <AdminIcon src={caretDown} size={14} />
          </label>
        )}
      </div>
      {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      {notice.message && <Toast message={notice.message} type="success" onClose={() => setNotice({})} />}
      {picking && (
        <div className="am-pick-bar" role="region" aria-label="Selected vehicles">
          <span><b>{picked.length}</b> selected</span>
          {failedIds.length > 0 && (
            <button type="button" className="am-button am-button-soft am-button-small" onClick={() => setPicked(failedIds)}>
              Select failed texts ({failedIds.length})
            </button>
          )}
          <span className="am-spacer" />
          <button type="button" className="am-button am-button-primary am-button-small" disabled={picked.length === 0} onClick={() => setShowBulk(true)}>
            <AdminIcon src={chatText} size={16} />Text selected
          </button>
        </div>
      )}

      {results.error ? <p role="alert">{results.error}</p> : results.loading ? <p role="status">Loading registrations…</p>
        : results.rows.length === 0 ? (
          query.plate ? (
            <div className="am-empty-state">
              <div className="am-plate-large is-muted">{formatPlate(query.plate)}</div>
              <h2>No car with {formatPlate(query.plate)} is {category === 'Past visits' ? 'in past visits' : saved ? 'saved' : 'registered right now'}</h2>
              <p>Check the plate with the person who reported it. The car may have registered on an earlier visit, or with a saved registration.</p>
              <div className="am-pills">
                {category !== 'Saved vehicles' && <button type="button" className="am-pill" onClick={() => switchCategory('Saved vehicles', true)}><AdminIcon src={magnifyingGlass} size={20} />Search saved vehicles</button>}
                {category !== 'Past visits' && <button type="button" className="am-pill" onClick={() => switchCategory('Past visits', true)}><AdminIcon src={listBullets} size={20} />Search past visits</button>}
                {category !== 'Active visits' && <button type="button" className="am-pill" onClick={() => switchCategory('Active visits', true)}><AdminIcon src={listBullets} size={20} />Search active visits</button>}
              </div>
            </div>
          ) : (
            <div className="am-empty-state">
              <span className="am-empty-icon"><AdminIcon src={qrCode} size={28} /></span>
              <h2>{filtered ? `No matching ${category.toLowerCase()}.` : `No matching ${category.toLowerCase()} yet.`}</h2>
              <p>{category === 'Active visits'
                ? 'Cars appear here as soon as drivers scan a poster and register. Put your posters up where drivers park.'
                : saved ? 'Drivers who choose to save their details for future visits appear here.' : 'Visits move here once they end.'}</p>
            </div>
          )
        ) : (
          <div className={'am-split' + (record ? ' has-record' : '')}>
            <div className="am-table" aria-label={category}>
              <div className={"am-thead" + (saved ? " is-saved" : "")}>
                <span>Plate</span>
                <span>{saved ? 'Status' : 'Parking area'}</span>
                {!saved && <span>Registered</span>}
                {!saved && <span>Latest text</span>}
                <span aria-hidden="true" />
              </div>
              {results.rows.map((row) => {
                const key = row.id || row.plate;
                const summary = !saved && formatVehicleSummary(row.vehicle_data);
                return (
                  <button key={key} type="button" className={'am-trow' + (saved ? ' is-saved' : '') + (picking ? ' is-picking' : '')}
                    aria-pressed={picking ? picked.includes(key) : selected === key}
                    onClick={() => choose(key)}>
                    <span className="am-plate-cell">
                      {picking && <span className={'am-pick-check' + (picked.includes(key) ? ' is-on' : '')} aria-hidden="true" />}
                      <PlateMini plate={row.plate} />
                      <span className="am-visually-hidden">{row.plate}</span>
                    </span>
                    <span className="am-ellipsis">
                      {saved ? (row.has_active_visit ? 'Parked now' : 'Not here now') : areaName(row.area_id) || 'Whole venue'}
                      {summary && <small className="am-row-summary">{summary}</small>}
                    </span>
                    {!saved && <span className="am-muted-text">{record ? clock.format(new Date(row.created_at)) : dayTime.format(new Date(row.created_at))}</span>}
                    {!saved && <span><LatestText row={row} />{row.last_move_status && <span className="am-visually-hidden">Move SMS {row.last_move_status}</span>}</span>}
                    <span className="am-chevron"><AdminIcon src={caretDown} size={16} /></span>
                  </button>
                );
              })}
              {(page > 0 || results.more) && (
                <div className="am-pager">
                  <button type="button" className="am-button am-button-soft" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
                  <button type="button" className="am-button am-button-soft" disabled={!results.more} onClick={() => setPage(page + 1)}>Next</button>
                </div>
              )}
            </div>
            {record && (
              <VehicleRecord venue={venue} row={record} area={areaName(record.area_id)} category={category}
                busy={busy} sentAt={sentId === (record.id || record.plate)}
                onClose={() => setSelected(null)} onSend={() => sendMove(record)} onEnd={() => endVisit(record)} />
            )}
            {record && saved && venue.allow_saved_details && (
              <div className="am-record-move">
                <button type="button" className="am-button am-button-primary" disabled={Boolean(busy)} onClick={() => sendMove(record)}>
                  {busy === 'send' ? 'Sending…' : 'Send move request'}
                </button>
              </div>
            )}
          </div>
        )}
      {showBulk && (
        <MessageDrivers venue={venue} areas={areas} total={activeCount ?? 0} visits={picking ? picked : null} onClose={() => setShowBulk(false)}
          onSent={(message) => { setShowBulk(false); setPicking(false); setPicked([]); setNotice({ message }); setVersion((value) => value + 1); }} />
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ Team */

function initials(email) {
  const name = email.split('@')[0].split(/[._-]/).filter(Boolean);
  return ((name[0]?.[0] || '') + (name[1]?.[0] || name[0]?.[1] || '')).toUpperCase();
}

function InviteDialog({ venue, seatsFull, onClose, onInvited }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState(seatsFull ? 'owner' : 'staff');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await parkingCommunication({ action: 'invite', venue: venue.id, email, role });
      onInvited((role === 'owner' ? 'Owner' : 'Staff') + ' invitation sent to ' + email.trim().toLowerCase() + '.');
    } catch (reason) {
      setError(reason.message || 'Could not send the invitation.');
      setBusy(false);
    }
  }
  return (
    <AdminDialog title="Invite someone" onClose={onClose}>
      <form className="am-form" onSubmit={submit}>
        <label className="am-input">Email address
          <input type="email" name="email" maxLength={254} required autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} />
        </label>
        <fieldset className="am-radio-cards">
          <legend>Access</legend>
          <label className={'am-radio-card' + (seatsFull ? ' is-disabled' : '')}>
            <input type="radio" name="role" value="staff" checked={role === 'staff'} disabled={seatsFull} onChange={() => setRole('staff')} />
            <span><b>Staff</b><small>{seatsFull ? 'All staff places on your plan are used.' : 'Look up registrations and send move requests.'}</small></span>
          </label>
          <label className="am-radio-card">
            <input type="radio" name="role" value="owner" checked={role === 'owner'} onChange={() => setRole('owner')} />
            <span><b>Owner</b><small>Everything staff can do, plus venue settings, resources and the team. Owners don’t use a staff place.</small></span>
          </label>
        </fieldset>
        <p className="am-caption">They’ll get an email with a link to join {venue.name}. It expires after 7 days.</p>
        {error && <p role="alert">{error}</p>}
        <div className="am-dialog-foot">
          <button type="button" className="am-button am-button-soft" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="am-button am-button-primary" disabled={busy || !email}><AdminIcon src={paperPlane} />{busy ? 'Sending…' : 'Send invitation'}</button>
        </div>
      </form>
    </AdminDialog>
  );
}

export function Team({ venue, limits, currentEmail }) {
  const [data, setData] = useState(null);
  const [notice, setNotice] = useState({});
  const [busy, setBusy] = useState(false);
  const [inviting, setInviting] = useState(false);
  const load = useCallback(async () => {
    try {
      setData(await parkingRequest('team', { venue: venue.id }));
    } catch {
      setNotice({ error: 'Could not load the team.' });
    }
  }, [venue.id]);
  useEffect(() => { load(); }, [load]);

  async function revoke(user, invite) {
    setBusy(true);
    setNotice({});
    try {
      await parkingRequest('revoke', { venue: venue.id, user, invite });
      setNotice({ message: invite ? 'Invitation revoked.' : 'Access removed.' });
    } catch (error) {
      setNotice({ error: error.message || 'Could not update the team.' });
    } finally {
      await load();
      setBusy(false);
    }
  }

  async function changeRole(member, role) {
    setBusy(true);
    setNotice({});
    try {
      await parkingRequest('set-role', { venue: venue.id, user: member.user_id, role });
      setNotice({ message: member.email + ' is now ' + (role === 'owner' ? 'an owner.' : 'staff.') });
    } catch (error) {
      setNotice({ error: error.message || 'Could not change access.' });
    } finally {
      await load();
      setBusy(false);
    }
  }

  async function resend(invite) {
    setBusy(true);
    setNotice({});
    try {
      await parkingCommunication({ action: 'invite', venue: venue.id, email: invite.email, role: invite.role || 'staff' });
      setNotice({ message: 'Invitation sent again to ' + invite.email + '.' });
    } catch (error) {
      setNotice({ error: error.message || 'Could not resend the invitation.' });
    } finally {
      await load();
      setBusy(false);
    }
  }

  const staffUsed = data ? data.members.filter((member) => member.role === 'staff').length
    + data.invites.filter((invite) => (invite.role || 'staff') === 'staff').length : 0;
  const owners = data ? data.members.filter((member) => member.role === 'owner').length : 0;
  const full = data && staffUsed >= limits.max_staff;
  return (
    <section className="am-screen">
      <header className="am-page-header am-page-header-row">
        <div>
          <h1>Team</h1>
          <p className="am-subtle">Owners manage the venue and team. Staff look up registrations and send move requests.</p>
        </div>
        <button type="button" className="am-button am-button-primary" disabled={!data} onClick={() => setInviting(true)}>
          <span aria-hidden="true" className="am-plus">+</span>Invite someone
        </button>
      </header>
      {data && <p className="am-caption">{staffUsed} of {limits.max_staff} staff places used on the {planName(venue.plan?.effective_tier)} plan.</p>}
      {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      {notice.message && <Toast message={notice.message} type="success" onClose={() => setNotice({})} />}
      {!data ? <p role="status">Loading team…</p> : (
        <>
          <section className="am-section">
            <h2>Members</h2>
            <div className="am-people">
              <div className="am-people-head"><span>Person</span><span>Access</span><span>Status</span><span /></div>
              {data.members.map((member) => (
                <div className="am-person" key={member.user_id}>
                  <span className="am-person-id"><span className="am-avatar">{initials(member.email)}</span>
                    <span><b>{member.email}{member.email === currentEmail ? ' (you)' : ''}</b></span></span>
                  {member.email === currentEmail ? <span>{member.role === 'owner' ? 'Owner' : 'Staff'}</span> : (
                    <span><select className="am-role-select" aria-label={'Access for ' + member.email} value={member.role}
                      disabled={busy || (member.role === 'owner' && owners <= 1)}
                      onChange={(event) => changeRole(member, event.target.value)}>
                      <option value="owner">Owner</option>
                      <option value="staff" disabled={member.role !== 'staff' && full}>Staff</option>
                    </select></span>
                  )}
                  <span className="am-muted-text">Active</span>
                  <span className="am-person-actions">
                    {member.role === 'staff' && (
                      <ConfirmActionButton label="Remove" confirmLabel="Confirm remove" disabled={busy}
                        className="am-button am-button-soft am-button-small" onConfirm={() => revoke(member.user_id, null)} />
                    )}
                  </span>
                </div>
              ))}
            </div>
          </section>
          <section className="am-section">
            <h2>Invitations</h2>
            {data.invites.length === 0 ? <p className="am-empty">No pending invitations.</p> : (
              <div className="am-people">
                <div className="am-people-head"><span>Person</span><span>Access</span><span>Status</span><span /></div>
                {data.invites.map((invite) => (
                  <div className="am-person" key={invite.id}>
                    <span className="am-person-id"><span className="am-avatar is-mail"><AdminIcon src={chatText} size={16} /></span><b>{invite.email}</b></span>
                    <span>{invite.role === 'owner' ? 'Owner' : 'Staff'}</span>
                    <span className="am-muted-text">Expires {shortDate.format(new Date(invite.expires_at))} · not accepted</span>
                    <span className="am-person-actions">
                      <button type="button" className="am-button am-button-soft am-button-small" disabled={busy} onClick={() => resend(invite)}>Resend</button>
                      <ConfirmActionButton label="Revoke" confirmLabel="Confirm revoke" disabled={busy}
                        className="am-button am-button-soft am-button-small" onConfirm={() => revoke(null, invite.id)} />
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
      {inviting && <InviteDialog venue={venue} seatsFull={full} onClose={() => setInviting(false)}
        onInvited={(message) => { setInviting(false); setNotice({ message }); load(); }} />}
    </section>
  );
}

/* ------------------------------------------------------------------ Venue settings */

export function moveTemplates(name) {
  return [
    `${name}: please move your car {plate}. It’s blocking another vehicle. Thank you.`,
    `Hi, this is ${name}. Your car {plate} is blocking someone in. Please come back and move it as soon as you can.`,
    `${name}: your car {plate} needs moving now. Please return to it.`,
  ];
}

export function PauseDialog({ venue, paused, onClose, onConfirm }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function confirm() {
    setBusy(true);
    setError('');
    try {
      await onConfirm();
    } catch (reason) {
      setError(reason.message || 'Could not update the venue.');
      setBusy(false);
    }
  }
  return (
    <AdminDialog title={paused ? `Resume registration at ${venue.name}?` : `Pause registration at ${venue.name}?`} onClose={onClose}>
      <p className="am-dialog-copy">
        {paused
          ? 'Drivers can register again straight away, during your opening hours.'
          : 'New drivers won’t be able to register until you resume. Cars already registered stay on your list, and staff can still send move requests.'}
      </p>
      <div className="am-inset">
        <span className="am-caption">What drivers see when they scan</span>
        <b>{paused ? 'The registration form, as usual' : `Registration is paused at ${venue.name}`}</b>
        <small>{paused ? 'Your opening hours still apply.' : 'Please ask a member of staff if you need to leave your details.'}</small>
      </div>
      <p className="am-caption"><AdminIcon src={qrCode} size={14} />Your QR codes keep pointing to the same page, so nothing needs reprinting.</p>
      {error && <p role="alert">{error}</p>}
      <div className="am-dialog-foot">
        <button type="button" className="am-button am-button-soft" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="am-button am-button-primary" onClick={confirm} disabled={busy}>
          {busy ? 'Updating…' : paused ? 'Resume registration' : 'Pause registration'}
        </button>
      </div>
    </AdminDialog>
  );
}

function Toggle({ label, checked, onChange, description }) {
  return (
    <label className="am-toggle-row">
      <span><b>{label}</b>{description && <small>{description}</small>}</span>
      <input type="checkbox" role="switch" className="am-switch" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}

const SETTINGS_SECTIONS = [
  ['details', 'Venue details'],
  ['hours', 'Hours and visits'],
  ['areas', 'Parking areas'],
  ['moves', 'Move requests'],
];

export function VenueSettings({ venue, initialDraft, limits, statusLine, onPauseChange, onSaved }) {
  const [section, setSection] = useState('details');
  const [draft, setDraft] = useState(initialDraft);
  const [save, setSave] = useState({ state: 'idle' });
  const [pausing, setPausing] = useState(false);
  const dirty = useRef(false);
  const nextAreaId = useRef(initialDraft.areas.length + 1);

  function change(values) {
    dirty.current = true;
    setDraft((previous) => ({ ...previous, ...values }));
  }

  // Changes save as you go: wait for a pause in typing, then save the whole venue.
  useEffect(() => {
    if (!dirty.current) return undefined;
    if (!draft.name.trim()) { setSave({ state: 'error', message: 'Enter a venue name to save.' }); return undefined; }
    const timer = setTimeout(async () => {
      setSave({ state: 'saving' });
      try {
        await saveParkingVenue(null, venue.id, draft);
        dirty.current = false;
        setSave({ state: 'saved', at: new Date() });
        onSaved?.();
      } catch (error) {
        setSave({ state: 'error', message: error.message || 'Could not save. Check your connection.' });
      }
    }, 900);
    return () => clearTimeout(timer);
  }, [draft, venue.id, onSaved]);

  const templates = moveTemplates(draft.name || venue.name);
  const templateOptions = templates.includes(draft.smsTemplate) ? templates : [draft.smsTemplate, ...templates];
  const namedAreas = draft.areas.filter((area) => area.name.trim());
  const sampleArea = namedAreas[0]?.name;
  const paused = Boolean(venue.archived_at);

  return (
    <section className="am-screen">
      <header className="am-page-header">
        <h1>Venue settings</h1>
        <p className="am-subtle" role="status">
          {save.state === 'saving' ? 'Saving…'
            : save.state === 'saved' ? `All changes saved at ${clock.format(save.at)}`
              : save.state === 'error' ? <span className="am-text-danger">{save.message}</span>
                : 'Changes save as you go and apply straight away.'}
        </p>
      </header>
      <div className="am-settings">
        <nav className="am-subnav" aria-label="Venue settings sections">
          {SETTINGS_SECTIONS.map(([key, label]) => (
            <button key={key} type="button" aria-current={section === key ? 'true' : undefined} onClick={() => setSection(key)}>{label}</button>
          ))}
        </nav>

        {section === 'details' && (
          <>
            <div className="am-form">
              <label className="am-input">Venue or business name
                <input value={draft.name} maxLength={120} required onChange={(event) => change({ name: event.target.value })} />
                <small>Drivers see this at the top of the page after they scan.</small>
              </label>
              <div className="am-form-row">
                <label className="am-input">Site name <em>Optional</em>
                  <input value={draft.siteName || ''} placeholder="e.g. North car park" maxLength={120} onChange={(event) => change({ siteName: event.target.value })} />
                </label>
                <label className="am-input">Address <em>Optional</em>
                  <input value={draft.address || ''} maxLength={240} onChange={(event) => change({ address: event.target.value })} />
                </label>
              </div>
              <label className="am-input">Parking instructions <em>Optional</em>
                <textarea rows={3} maxLength={160} value={draft.instructions || ''} onChange={(event) => change({ instructions: event.target.value })} />
                <small className="am-align-end">{(draft.instructions || '').length} / 160</small>
              </label>
            </div>
            <aside className="am-preview-panel" aria-label="What drivers see">
              <b>What drivers see</b><small>Updates as you type</small>
              <div className="am-phone">
                {draft.logo?.url && <img src={draft.logo.url} alt="" className="am-phone-logo" />}
                <h3>{draft.name || 'Your venue'}</h3>
                {draft.address && <small>{draft.address}</small>}
                {draft.instructions && <p>{draft.instructions}</p>}
                <div className="am-plate-large am-plate-uk">AB12 CDE</div>
                <span className="am-phone-field">Mobile number</span>
                <span className="am-phone-cta">Register my car</span>
              </div>
            </aside>
          </>
        )}

        {section === 'hours' && (
          <div className="am-settings-wide">
            <div className="am-status-banner">
              <AdminIcon src={paused ? warningCircle : checkCircle} />
              <span><b>{statusLine}</b><small>{paused ? 'Drivers who scan see that registration is paused.' : 'Pausing stops new registrations. Your posters keep working.'}</small></span>
              <button type="button" className="am-button am-button-soft" onClick={() => setPausing(true)}>{paused ? 'Resume registration' : 'Pause registration'}</button>
            </div>
            <div className="am-settings-columns">
              <div className="am-stack">
                <div><h3>Weekly hours</h3><p className="am-caption">Drivers can register between these times.</p></div>
                <Segmented label="Opening hours" value={draft.hoursMode} onChange={(hoursMode) => change({ hoursMode })}
                  options={[['weekly', 'Set weekly hours'], ['anytime', 'Open any time']]} />
                {draft.hoursMode === 'weekly' && <div className="am-schedule"><VenueScheduleEditor schedule={draft.schedule} onChange={(schedule) => change({ schedule })} /></div>}
              </div>
              <div className="am-stack">
                <div><h3>One-off closures</h3><p className="am-caption">For holidays, private events or early finishes.</p></div>
                <ParkingEvents venue={venue} allowed={limits.special_events} />
                <div>
                  <h3>When does a visit end?</h3>
                  <p className="am-caption">Cars leave Active visits and move to Past visits.</p>
                </div>
                <Segmented label="When does a visit end?" value={draft.expiry} onChange={(expiry) => change({ expiry })}
                  options={[['closing', 'At closing time'], ['duration', `After ${draft.visitDurationHours || 4} hours`]]} />
                {draft.expiry === 'duration' && (
                  <label className="am-input am-input-inline">Hours
                    <select value={draft.visitDurationHours} onChange={(event) => change({ visitDurationHours: Number(event.target.value) })}>
                      {[2, 4, 6, 8, 12, 24].map((hours) => <option key={hours} value={hours}>{hours} hours</option>)}
                    </select>
                  </label>
                )}
                <Toggle label="Let attendees save their details" description="Saved until the attendee asks us to delete them."
                  checked={Boolean(draft.allowSavedDetails)} onChange={(allowSavedDetails) => change({ allowSavedDetails })} />
                <Toggle label="Text drivers when they register" description="Sends a confirmation SMS with when the visit ends."
                  checked={Boolean(draft.sendConfirmationSms)} onChange={(sendConfirmationSms) => change({ sendConfirmationSms })} />
              </div>
            </div>
          </div>
        )}

        {section === 'areas' && (
          <>
            <div className="am-form">
              <div><h3>Parking areas</h3><p className="am-caption">Each area has its own QR code and poster. Deleting an area stops its poster working.</p></div>
              {draft.areas.map((area, index) => (
                <div className="am-area-input" key={area.id}>
                  <label className="am-input">
                    <span className="am-visually-hidden">Parking area {index + 1}</span>
                    <input value={area.name} maxLength={80} placeholder="e.g. Car park A" onChange={(event) => change({
                      areas: draft.areas.map((item) => item.id === area.id ? { ...item, name: event.target.value } : item),
                    })} />
                  </label>
                  <button type="button" className="am-icon-button" aria-label={'Delete ' + (area.name || 'parking area')}
                    onClick={() => change({ areas: draft.areas.filter((item) => item.id !== area.id), areaMode: draft.areas.length > 1 ? 'areas' : 'venue' })}>
                    <AdminIcon src={closeIcon} />
                  </button>
                </div>
              ))}
              <button type="button" className="am-link-button" disabled={draft.areas.length >= limits.max_areas}
                onClick={() => { const id = nextAreaId.current++; change({ areaMode: 'areas', areas: [...draft.areas, { id, name: '' }] }); }}>
                + Add parking area
              </button>
              {draft.areas.length >= limits.max_areas && <p className="am-caption">Your plan includes up to {limits.max_areas} parking areas.</p>}
            </div>
            <aside className="am-preview-panel" aria-label="Poster preview">
              <b>Poster{sampleArea ? ' · ' + sampleArea : ''}</b>
              <div className="am-mini-poster">
                <strong>Register your car before you go in</strong>
                <small>{[draft.name, sampleArea].filter(Boolean).join(' · ')}</small>
                <span className="am-mini-qr"><AdminIcon src={qrCode} size={72} /></span>
                <small>Scan with your camera</small>
                <span className="am-mini-brand">MoveMate</span>
              </div>
            </aside>
          </>
        )}

        {section === 'moves' && (
          <>
            <div className="am-form">
              <div><h3>Move request wording</h3><p className="am-caption">Staff send this when a car needs moving. Choose one of the approved messages.</p></div>
              <fieldset className="am-radio-cards">
                <legend className="am-visually-hidden">Move request wording</legend>
                {templateOptions.map((text) => (
                  <label key={text} className="am-radio-card">
                    <input type="radio" name="sms" checked={draft.smsTemplate === text} onChange={() => change({ smsTemplate: text })} />
                    <span>{text}</span>
                  </label>
                ))}
              </fieldset>
              <p className="am-caption"><AdminIcon src={warningCircle} size={14} />Wording is fixed so texts arrive and don’t look like spam. {'{plate}'} is filled in for each car.</p>
              <Toggle label="Let drivers report a blocked-in car" description="Drivers can ask for a car to be moved from the registration page."
                checked={draft.allowDriverMoveRequests !== false} onChange={(allowDriverMoveRequests) => change({ allowDriverMoveRequests })} />
            </div>
            <aside className="am-preview-panel" aria-label="What the driver gets">
              <b>What the driver gets</b>
              <span className="am-chip">Sample plate · MF70 ZRA</span>
              <div className="am-phone">
                <b>MoveMate</b><small>Text message · Today {clock.format(new Date())}</small>
                <p className="am-sms-bubble">{(draft.smsTemplate || '').replaceAll('{plate}', 'MF70 ZRA').replaceAll('{venue}', draft.name)}</p>
              </div>
            </aside>
          </>
        )}
      </div>
      {pausing && <PauseDialog venue={venue} paused={paused} onClose={() => setPausing(false)}
        onConfirm={async () => { await onPauseChange(!paused); setPausing(false); }} />}
    </section>
  );
}


/* ------------------------------------------------------------------ Draft overview */

const DRAFT_STEPS = ['Venue details', 'Registration rules', 'Parking areas', 'Preview and publish'];
const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function readSetupDraft() {
  try {
    const saved = JSON.parse(window.localStorage.getItem('movemate_venue_setup_v1'));
    return saved && typeof saved.name === 'string' && saved.name.trim() ? saved : null;
  } catch {
    return null;
  }
}

function draftHours(draft) {
  if (draft.hoursMode !== 'weekly') return 'Open any time.';
  const open = (draft.schedule || []).filter((day) => day.is_active);
  if (!open.length) return 'No opening days yet.';
  const order = [1, 2, 3, 4, 5, 6, 0].filter((day) => open.some((entry) => entry.day_of_week === day));
  const same = open.every((entry) => entry.start_time === open[0].start_time && entry.end_time === open[0].end_time);
  const span = order.length > 2 ? `${dayNames[order[0]]} to ${dayNames[order[order.length - 1]]}` : order.map((day) => dayNames[day]).join(' and ');
  return `${span}. ${same ? `${open[0].start_time} to ${open[0].end_time}.` : 'Times vary by day.'}`;
}

export function DraftOverview({ draft }) {
  const done = Math.min(Math.max(Number(draft.reached) || 0, 0), DRAFT_STEPS.length);
  return (
    <section className="am-screen am-overview">
      <header className="am-page-header">
        <h1>{draft.name}</h1>
        <p className="am-subtle">Draft · saved in this browser</p>
      </header>
      <div className="am-hero">
        <div className="am-hero-copy">
          <span className="am-chip am-chip-closed">Draft</span>
          <h2>Finish setting up to start taking registrations</h2>
          <p>Drivers can’t register yet. You’ve done {done} of {DRAFT_STEPS.length} steps, and everything you entered is saved.</p>
          <ol className="am-steps" aria-label="Setup progress">
            {DRAFT_STEPS.map((step, index) => (
              <li key={step} className={index < done ? 'is-done' : ''}>
                <span />{index < done && <AdminIcon src={checkCircle} size={14} />}{step}
              </li>
            ))}
          </ol>
          <a className="am-button am-button-primary" href="/admin/setup">Resume setup</a>
        </div>
      </div>
      <div className="am-pills">
        <span className="am-pill is-disabled" aria-disabled="true"><AdminIcon src={magnifyingGlass} size={20} />Find a vehicle</span>
        <span className="am-pill is-disabled" aria-disabled="true"><AdminIcon src={qrCode} size={20} />Download poster</span>
        <span className="am-caption">Available once you publish.</span>
      </div>
      <section className="am-section">
        <div className="am-section-head">
          <h2>What drivers will see</h2>
          <p className="am-subtle">Your driver page so far. It goes live when you publish.</p>
        </div>
        <dl className="am-draft-facts">
          <div><dt>Venue name</dt><dd>{draft.name}</dd></div>
          <div><dt>Instructions</dt><dd>{draft.instructions?.trim() || 'None yet'}</dd></div>
          <div><dt>Hours</dt><dd>{draftHours(draft)}</dd></div>
        </dl>
      </section>
    </section>
  );
}

/* ------------------------------------------------------------------ Sign in */

export function AdminSignIn({ redirectPath = '/admin/venues', intro, resetToken }) {
  const [mode, setMode] = useState(resetToken ? 'reset' : 'link');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(null);
  const [error, setError] = useState('');

  async function submit(event) {
    event.preventDefault();
    setSending(true);
    setError('');
    try {
      if (mode === 'link') {
        await sendParkingSignIn(email.trim(), redirectPath);
        setSent({ to: email.trim(), kind: 'link' });
      } else if (mode === 'password') {
        await signInParkingWithPassword(email.trim(), password);
        window.location.assign(redirectPath);
      } else if (mode === 'forgot') {
        await requestParkingPasswordReset(email.trim(), '/admin/venues?reset=1');
        setSent({ to: email.trim(), kind: 'reset' });
      } else {
        await resetParkingPassword(resetToken, password);
        setMode('password');
        setPassword('');
        setSent({ kind: 'changed' });
      }
    } catch (reason) {
      setError(reason.message === 'Venue sign-in has not been configured.' ? reason.message
        : mode === 'password' ? 'That email and password don’t match. Try again, or email yourself a sign-in link.'
          : mode === 'reset' ? 'This link has expired. Request a new one.'
            : 'We couldn’t send ' + (mode === 'link' ? 'a sign-in link' : 'an email') + ' to that address. Check for typos or try again in a minute.');
    } finally {
      setSending(false);
    }
  }

  function switchMode(next) {
    setMode(next);
    setError('');
    setPassword('');
  }

  const titles = { link: 'Sign in', password: 'Sign in', forgot: 'Set a password', reset: 'Choose a new password' };
  const actions = {
    link: sending ? 'Sending…' : 'Email me a sign-in link',
    password: sending ? 'Signing in…' : 'Sign in',
    forgot: sending ? 'Sending…' : 'Email me a password link',
    reset: sending ? 'Saving…' : 'Save password',
  };
  const errorProps = { 'aria-invalid': Boolean(error), 'aria-describedby': error ? 'am-signin-error' : undefined };

  return (
    <main className="am-signin">
      <section className="am-signin-form">
        <a className="am-brand" href="/"><span className="am-mark"><AdminIcon src={carProfile} /></span>MoveMate</a>
        <div className="am-signin-body">
          {sent && sent.kind !== 'changed' ? (
            <div className="am-stack" role="status">
              <span className="am-empty-icon am-signin-mail"><AdminIcon src={chatText} size={22} /></span>
              <h1>Check your email</h1>
              <p className="am-subtle">{sent.kind === 'reset'
                ? `If ${sent.to} has a MoveMate account, we sent a link to set your password.`
                : `We sent a link to ${sent.to}. Open it on this browser to sign in.`}</p>
              <button type="button" className="am-button am-button-soft am-button-block" onClick={() => { setSent(null); switchMode('link'); }}>Back to sign in</button>
              <p className="am-caption">No email? Check spam, or ask your venue manager to resend your invite.</p>
            </div>
          ) : (
            <form className="am-stack" onSubmit={submit}>
              <div>
                <h1>{titles[mode]}</h1>
                <p className="am-subtle">{mode === 'forgot' ? 'We’ll email you a link to set or reset your password.'
                  : mode === 'reset' ? 'Use at least 8 characters.'
                    : intro || 'For venue staff. Drivers never need an account.'}</p>
              </div>
              {sent?.kind === 'changed' && <p className="am-caption" role="status">Password saved. Sign in with it now.</p>}
              {(mode === 'link' || mode === 'password') && (
                <Segmented label="Sign-in method" value={mode} onChange={switchMode}
                  options={[['link', 'Email link'], ['password', 'Password']]} />
              )}
              {mode !== 'reset' && (
                <label className={'am-input' + (error && mode !== 'password' ? ' has-error' : '')}>Work email
                  <input type="email" autoComplete="email" required maxLength={254} value={email}
                    {...(mode !== 'password' ? errorProps : {})} onChange={(event) => setEmail(event.target.value)} />
                </label>
              )}
              {(mode === 'password' || mode === 'reset') && (
                <label className={'am-input' + (error ? ' has-error' : '')}>{mode === 'reset' ? 'New password' : 'Password'}
                  <input type="password" required minLength={mode === 'reset' ? 8 : undefined} maxLength={128}
                    autoComplete={mode === 'reset' ? 'new-password' : 'current-password'} value={password}
                    {...errorProps} onChange={(event) => setPassword(event.target.value)} />
                </label>
              )}
              {error && <p id="am-signin-error" role="alert" className="am-field-error"><AdminIcon src={warningCircle} size={16} />{error}</p>}
              <button className="am-button am-button-primary am-button-block" disabled={sending}>{actions[mode]}</button>
              {mode === 'password' && <button type="button" className="am-link-button" onClick={() => switchMode('forgot')}>Forgot password, or never set one?</button>}
              {mode === 'forgot' && <button type="button" className="am-link-button" onClick={() => switchMode('password')}>Back to sign in</button>}
              <p className="am-caption">Lost access? Ask your venue manager to invite you again.</p>
            </form>
          )}
        </div>
      </section>
      <aside className="am-signin-aside" aria-hidden="true">
        <div className="am-signin-demo">
          <b>Block requests, as they happen</b>
          <p>When a driver is blocked in, their plate lands at the top of your live board.</p>
          <div className="am-demo-card">
            <span className="am-caption">Requested 19:42 <b>4 min ago</b></span>
            <div className="am-plate-large am-plate-uk">GY19 KTP</div>
            <b>Black Range Rover Sport</b>
            <span className="am-caption">Not texted yet</span>
            <div className="am-demo-actions"><span>Text driver</span><span>Call driver</span></div>
          </div>
        </div>
      </aside>
    </main>
  );
}
