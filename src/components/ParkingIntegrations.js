import React, { useCallback, useEffect, useState } from 'react';
import { parkingRequest } from '../parkingApi';
import { Toast } from './Common';

const pcoNotices = {
  connected: { message: 'Planning Center connected.' },
  cancelled: { error: 'Planning Center wasn’t connected. You cancelled the sign-in.' },
  expired: { error: 'That sign-in link expired. Try connecting again.' },
  failed: { error: 'Planning Center couldn’t be connected. Try again.' },
};

// Small CSV parser: quoted fields, commas, CRLF. Good enough for ChMS exports.
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((cells) => cells.some((cell) => cell.trim()));
}

// Finds plate / mobile / name columns in a Church Center, ChurchSuite, Breeze or Elvanto export.
export function regularsFromCsv(text) {
  const [header = [], ...body] = parseCsv(text.replace(/^﻿/, ''));
  const find = (pattern) => header.findIndex((cell) => pattern.test(cell.trim()));
  const plate = find(/plate|registration|^reg|vehicle|car/i);
  const phone = find(/mobile|cell|phone/i);
  const first = find(/^first|forename|given/i);
  const last = find(/^last|surname|family/i);
  const name = find(/^(full )?name$/i);
  if (plate < 0 || phone < 0) return { error: 'The file needs a column for number plates and one for mobile numbers.' };
  const rows = [];
  for (const cells of body) {
    const label = name >= 0 ? cells[name] : [cells[first], cells[last]].filter(Boolean).join(' ');
    for (const value of String(cells[plate] || '').split(/[;/]+/)) {
      if (value.trim()) rows.push({ plate: value.trim(), phone: (cells[phone] || '').trim(), label: (label || '').trim() });
    }
  }
  return { rows };
}

function MemberImport({ venue, onImported }) {
  const [parsed, setParsed] = useState(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState({});

  async function choose(event) {
    const file = event.target.files?.[0];
    setNotice({});
    if (!file) return setParsed(null);
    if (file.size > 2 * 1024 * 1024) return setParsed({ error: 'Choose a file under 2MB.' });
    setParsed(regularsFromCsv(await file.text()));
  }

  async function upload() {
    setBusy(true);
    setNotice({});
    try {
      const result = await parkingRequest('import-regulars', { venue: venue.id, rows: parsed.rows, consent });
      setNotice({ message: `${result.added} added, ${result.existing} already saved, ${result.invalid} skipped (plate or UK mobile not valid).` });
      setParsed(null);
      setConsent(false);
      onImported?.();
    } catch (error) {
      setNotice({ error: error.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="pk-card pk-stack">
      <h3>Import regulars from your church database</h3>
      <p className="pk-muted">
        Export people from Church Center, ChurchSuite, Breeze, Elvanto or a spreadsheet as CSV. It needs a number plate
        column and a UK mobile column; a name column is optional. Staff can then text these drivers without them
        registering each week.
      </p>
      {!venue.allow_saved_details && <p role="alert">Turn on saved regulars in Venue settings first.</p>}
      <label>CSV file <input type="file" accept=".csv,text/csv" onChange={choose} disabled={!venue.allow_saved_details} /></label>
      {parsed?.error && <p role="alert">{parsed.error}</p>}
      {parsed?.rows && (
        <>
          <p>{parsed.rows.length} vehicles found{parsed.rows.length > 2000 ? ' — only the first 2,000 can be imported at once' : ''}.</p>
          <ul className="pk-list">
            {parsed.rows.slice(0, 5).map((row, index) => (
              <li key={index}><span><strong>{row.plate}</strong> · {row.label || 'No name'} · {row.phone.replace(/.(?=.{3})/g, '•')}</span></li>
            ))}
          </ul>
          <label className="pk-check">
            <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
            Everyone on this list agreed to receive parking texts from us. They can remove their number at any time from the registration page.
          </label>
          <button type="button" className="pk-primary" disabled={busy || !consent || parsed.rows.length === 0} onClick={upload}>
            {busy ? 'Importing…' : 'Import regulars'}
          </button>
        </>
      )}
      {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      {notice.message && <Toast message={notice.message} type="success" onClose={() => setNotice({})} />}
    </article>
  );
}

function PlanningCenter({ venue, status, specialHours, onChanged }) {
  const pco = status?.planning_center;
  const [options, setOptions] = useState(null);
  const [settings, setSettings] = useState(pco?.settings || {});
  const [staffList, setStaffList] = useState('');
  const [field, setField] = useState('');
  const [fieldList, setFieldList] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState({});

  useEffect(() => { setSettings(pco?.settings || {}); }, [pco?.settings]);
  const connected = Boolean(pco);
  useEffect(() => {
    if (!connected) return undefined;
    let current = true;
    parkingRequest('pco-options', { venue: venue.id }).then(
      (result) => { if (current) setOptions(result); },
      (error) => { if (current) setOptions({ error: error.message }); },
    );
    return () => { current = false; };
  }, [connected, venue.id]);

  async function act(key, work, message) {
    setBusy(key);
    setNotice({});
    try {
      const result = await work();
      setNotice({ message: typeof message === 'function' ? message(result) : message });
      await onChanged?.();
    } catch (error) {
      setNotice({ error: error.message });
    } finally {
      setBusy('');
    }
  }

  const types = settings.service_type_ids || [];
  const toggleType = (id) => setSettings((previous) => {
    const current = previous.service_type_ids || [];
    return { ...previous, service_type_ids: current.includes(id) ? current.filter((item) => item !== id) : [...current, id] };
  });

  if (!pco) {
    return (
      <article className="pk-card pk-stack">
        <h3>Planning Center</h3>
        <p className="pk-muted">Connect your Planning Center account to:</p>
        <ul className="pk-checklist">
          <li>open registration around your service times automatically</li>
          <li>invite your parking team from a People list</li>
          <li>import regulars’ number plates from a People custom field</li>
        </ul>
        <button type="button" className="pk-primary" disabled={Boolean(busy)}
          onClick={() => act('connect', async () => {
            const { url } = await parkingRequest('pco-connect', { venue: venue.id });
            // Only leave the app for Planning Center's own consent page.
            const target = new URL(url);
            if (target.protocol !== 'https:' || target.hostname !== 'api.planningcenteronline.com') {
              throw new Error('Planning Center returned an unexpected sign-in link.');
            }
            window.location.assign(target.href);
          }, 'Opening Planning Center…')}>Connect Planning Center</button>
        {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      </article>
    );
  }

  const last = pco.last_sync_result;
  return (
    <article className="pk-card pk-stack">
      <div className="pk-section-head">
        <h3>Planning Center</h3>
        <span className="pk-badge pk-badge-accepted">Connected{pco.organization ? ' · ' + pco.organization : ''}</span>
      </div>
      {options?.error && <p role="alert">{options.error}</p>}
      {!options && <p role="status">Loading your Planning Center details…</p>}

      <fieldset className="pk-stack">
        <legend>Service times → special hours</legend>
        {!specialHours && <p className="pk-plan-warning">Syncing service times uses special hours, included in Pro Venue and Venue Group.</p>}
        <p className="pk-muted">Registration opens before your first service and closes after the last one, for the next 60 days. Hours you set by hand are never changed.</p>
        {options?.service_types?.map((type) => (
          <label key={type.id} className="pk-check">
            <input type="checkbox" checked={types.includes(type.id)} onChange={() => toggleType(type.id)} /> {type.name}
          </label>
        ))}
        <div className="pk-actions">
          <label>Open before (minutes)
            <input type="number" min="0" max="240" value={settings.open_before_minutes ?? 30}
              onChange={(event) => setSettings({ ...settings, open_before_minutes: Number(event.target.value) })} />
          </label>
          <label>Close after (minutes)
            <input type="number" min="0" max="480" value={settings.close_after_minutes ?? 60}
              onChange={(event) => setSettings({ ...settings, close_after_minutes: Number(event.target.value) })} />
          </label>
        </div>
        <label className="pk-check">
          <input type="checkbox" checked={settings.auto_sync === true} onChange={(event) => setSettings({ ...settings, auto_sync: event.target.checked })} />
          Sync automatically every 6 hours
        </label>
        <div className="pk-actions">
          <button type="button" className="pk-secondary" disabled={Boolean(busy)}
            onClick={() => act('settings', () => parkingRequest('integration-settings', { venue: venue.id, settings }), 'Sync settings saved.')}>
            Save settings
          </button>
          <button type="button" className="pk-primary" disabled={Boolean(busy) || !specialHours || types.length === 0}
            onClick={() => act('sync', async () => {
              await parkingRequest('integration-settings', { venue: venue.id, settings });
              return parkingRequest('pco-sync', { venue: venue.id });
            }, (result) => result.note || `Synced: ${result.added} days added, ${result.skipped} kept as set by hand.`)}>
            {busy === 'sync' ? 'Syncing…' : 'Sync now'}
          </button>
        </div>
        {pco.last_synced_at && (
          <small>Last sync {new Date(pco.last_synced_at).toLocaleString('en-GB')}{last?.error ? ' — ' + last.error : last ? ` — ${last.added} days added` : ''}</small>
        )}
      </fieldset>

      <fieldset className="pk-stack">
        <legend>Invite parking team</legend>
        <p className="pk-muted">Sends a MoveMate staff invite to everyone on a People list who has an email address (up to your plan’s staff limit).</p>
        <label>People list
          <select value={staffList} onChange={(event) => setStaffList(event.target.value)}>
            <option value="">Choose a list</option>
            {options?.lists?.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
          </select>
        </label>
        <button type="button" className="pk-secondary" disabled={Boolean(busy) || !staffList}
          onClick={() => act('staff', () => parkingRequest('pco-import-staff', { venue: venue.id, list: staffList }),
            (result) => `${result.invited} invited, ${result.skipped} skipped.${result.errors?.length ? ' ' + result.errors[0] : ''}`)}>
          {busy === 'staff' ? 'Sending invites…' : 'Send invites'}
        </button>
      </fieldset>

      <fieldset className="pk-stack">
        <legend>Import regulars</legend>
        <p className="pk-muted">Planning Center has no vehicle field, so add a text custom field (for example “Car registration”) to People and choose it here. Separate several plates with commas.</p>
        {!venue.allow_saved_details && <p role="alert">Turn on saved regulars in Venue settings first.</p>}
        <label>Custom field
          <select value={field} onChange={(event) => setField(event.target.value)}>
            <option value="">Choose a field</option>
            {options?.fields?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <label>Only people on this list (optional)
          <select value={fieldList} onChange={(event) => setFieldList(event.target.value)}>
            <option value="">Everyone</option>
            {options?.lists?.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
          </select>
        </label>
        <label className="pk-check">
          <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
          These people agreed to receive parking texts from us.
        </label>
        <button type="button" className="pk-secondary" disabled={Boolean(busy) || !field || !consent || !venue.allow_saved_details}
          onClick={() => act('regulars', () => parkingRequest('pco-import-regulars', { venue: venue.id, field, list: fieldList || null, consent }),
            (result) => `${result.added} regulars added, ${result.existing} already saved, ${result.invalid} skipped (no valid UK mobile or plate).`)}>
          {busy === 'regulars' ? 'Importing…' : 'Import regulars'}
        </button>
      </fieldset>

      <div className="pk-actions">
        <button type="button" className="pk-link" disabled={Boolean(busy)}
          onClick={() => act('disconnect', () => parkingRequest('integration-disconnect', { venue: venue.id }), 'Planning Center disconnected. Future synced hours were removed.')}>
          Disconnect Planning Center
        </button>
      </div>
      {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      {notice.message && <Toast message={notice.message} type="success" onClose={() => setNotice({})} />}
    </article>
  );
}

export default function ParkingIntegrations({ venue, specialHours }) {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState(() => pcoNotices[new URLSearchParams(window.location.search).get('pco')] || {});
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await parkingRequest('integrations', { venue: venue.id }));
    } catch (reason) {
      setError(reason.message);
    }
  }, [venue.id]);
  useEffect(() => { load(); }, [load]);

  async function removeImported(source) {
    setBusy(true);
    try {
      const { removed } = await parkingRequest('remove-imported', { venue: venue.id, source });
      setNotice({ message: `${removed} imported regulars removed.` });
      await load();
    } catch (reason) {
      setNotice({ error: reason.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="pk-stack">
      <h2>Integrations</h2>
      {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      {notice.message && <Toast message={notice.message} type="success" onClose={() => setNotice({})} />}
      {error && <p role="alert">{error}</p>}
      {!status && !error && <p role="status">Loading integrations…</p>}
      {status && <PlanningCenter venue={venue} status={status} specialHours={specialHours} onChanged={load} />}
      <MemberImport venue={venue} onImported={load} />
      {status?.imported_regulars > 0 && (
        <article className="pk-card pk-stack">
          <h3>Imported regulars</h3>
          <p>{status.imported_regulars} regulars came from an import. Drivers who registered themselves aren’t affected.</p>
          <div className="pk-actions">
            <button type="button" className="pk-link" disabled={busy} onClick={() => removeImported('import')}>Remove CSV imports</button>
            <button type="button" className="pk-link" disabled={busy} onClick={() => removeImported('planning_center')}>Remove Planning Center imports</button>
          </div>
        </article>
      )}
      <p className="pk-muted">Presentation software (ProPresenter, OBS, EasyWorship and others) is set up in the Screens tab.</p>
    </section>
  );
}
