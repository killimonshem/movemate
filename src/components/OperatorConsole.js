import React, { useCallback, useEffect, useState } from 'react';
import { parkingRequest, PLAN_LIMITS, planName, signOutParking, useParkingSession } from '../parkingApi';
import { ConfirmActionButton, SegmentedTabs, Toast } from './Common';
import { ParkingSignIn } from './ParkingAccount';

const sections = ['Overview', 'Venues', 'Users', 'Feature flags', 'Activity', 'Operators'];
const when = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/London' });
const fmt = (value) => (value ? when.format(new Date(value)) : '—');
const limitKeys = Object.keys(PLAN_LIMITS.starter);

const op = (action, values = {}) => parkingRequest(action, values);

// Shared load/act state for each panel.
function useOp(action, values, deps) {
  const [state, setState] = useState({ loading: true });
  const load = useCallback(async () => {
    try {
      setState((previous) => ({ ...previous, loading: true, error: '' }));
      setState({ data: await op(action, values), loading: false });
    } catch (error) {
      setState({ error: error.message, loading: false });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { load(); }, [load]);
  return [state, load];
}

function useAction(onDone) {
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState({});
  async function run(key, work, message) {
    setBusy(key);
    setNotice({});
    try {
      const result = await work();
      setNotice({ message: typeof message === 'function' ? message(result) : message });
      await onDone?.(result);
      return result;
    } catch (error) {
      setNotice({ error: error.message });
      return null;
    } finally {
      setBusy('');
    }
  }
  const toasts = (
    <>
      {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      {notice.message && <Toast message={notice.message} type="success" onClose={() => setNotice({})} />}
    </>
  );
  return { busy, run, toasts };
}

function Status({ state, children }) {
  if (state.error) return <p role="alert">{state.error}</p>;
  if (!state.data) return <p role="status">Loading…</p>;
  return children(state.data);
}

function Stat({ label, value, tone }) {
  return (
    <div className={'pk-card op-stat' + (tone ? ' op-stat-' + tone : '')}>
      <span className="pk-muted">{label}</span>
      <strong>{value ?? '—'}</strong>
    </div>
  );
}

function Overview({ onOpenVenue }) {
  const [state] = useOp('op-overview', {}, []);
  return (
    <Status state={state}>{({ counts, expiring, config }) => (
      <section className="pk-stack">
        <div className="op-stats">
          <Stat label="Live venues" value={counts.venues} />
          <Stat label="Paid" value={counts.paid} />
          <Stat label="On trial" value={counts.trials} />
          <Stat label="Trial ended (Starter limits)" value={counts.lapsed} tone={counts.lapsed ? 'warn' : ''} />
          <Stat label="Users with venue access" value={counts.users} />
          <Stat label="Pending invites" value={counts.pending_invites} />
          <Stat label="Cars parked now" value={counts.active_visits} />
          <Stat label="Visits, last 24h" value={counts.visits_24h} />
          <Stat label="Texts, last 24h" value={counts.moves_24h} />
          <Stat label="Failed texts, last 24h" value={counts.failed_24h} tone={counts.failed_24h ? 'bad' : ''} />
          <Stat label="Integration errors" value={counts.integration_errors} tone={counts.integration_errors ? 'bad' : ''} />
          <Stat label="Suspended accounts" value={counts.suspended} />
        </div>
        <article className="pk-card pk-stack">
          <h3>Service configuration</h3>
          <ul className="pk-list">
            {Object.entries({
              twilio: 'SMS (Twilio)', twilio_verify: 'Phone verification (Twilio Verify)', email: 'Invite email (Resend)',
              app_url: 'App URL (PARKING_APP_URL)', planning_center: 'Planning Center app', integration_key: 'Integration encryption key',
            }).map(([key, label]) => (
              <li key={key}><span>{label}</span><span className={'pk-badge pk-badge-' + (config[key] ? 'accepted' : 'failed')}>{config[key] ? 'Set' : 'Missing'}</span></li>
            ))}
          </ul>
        </article>
        {expiring.length > 0 && (
          <article className="pk-card pk-stack">
            <h3>Trials ending in the next 3 days</h3>
            <ul className="pk-list">
              {expiring.map((venue) => (
                <li key={venue.id}><span>{venue.name} · ends {fmt(venue.trial_ends_at)}</span>
                  <button type="button" className="pk-link" onClick={() => onOpenVenue(venue.id)}>Open</button></li>
              ))}
            </ul>
          </article>
        )}
      </section>
    )}</Status>
  );
}

function CreateAccount({ onCreated }) {
  const [form, setForm] = useState({ name: '', email: '', tier: 'starter', status: 'trial', trialDays: 14, savedRegulars: true });
  const [result, setResult] = useState(null);
  const { busy, run, toasts } = useAction();
  const set = (key) => (event) => setForm({ ...form, [key]: event.target.type === 'checkbox' ? event.target.checked : event.target.value });
  return (
    <article className="pk-card pk-stack">
      <h3>Create customer account</h3>
      <p className="pk-muted">Creates the venue on the chosen plan and emails the owner an invite. They sign in with that email to take over setup.</p>
      <form className="pk-stack" onSubmit={async (event) => {
        event.preventDefault();
        const created = await run('create', () => op('op-create-account', form), (value) => value.emailed ? 'Account created and invite emailed.' : 'Account created. Email isn’t set up, so send the link below yourself.');
        if (created) { setResult(created); onCreated?.(created.venue); }
      }}>
        <label>Venue name <input required maxLength={100} value={form.name} onChange={set('name')} /></label>
        <label>Owner email <input required type="email" value={form.email} onChange={set('email')} /></label>
        <div className="pk-actions">
          <label>Plan
            <select value={form.tier} onChange={set('tier')}>
              {['starter', 'venue', 'group'].map((tier) => <option key={tier} value={tier}>{planName(tier)}</option>)}
            </select>
          </label>
          <label>Status
            <select value={form.status} onChange={set('status')}>
              <option value="trial">Trial</option><option value="active">Paid</option>
            </select>
          </label>
          {form.status === 'trial' && <label>Trial days <input type="number" min="1" max="365" value={form.trialDays} onChange={set('trialDays')} /></label>}
        </div>
        <label className="pk-check"><input type="checkbox" checked={form.savedRegulars} onChange={set('savedRegulars')} /> Turn on saved regulars</label>
        <button className="pk-primary" disabled={Boolean(busy)}>{busy ? 'Creating…' : 'Create account'}</button>
      </form>
      {result && (
        <p>Invite link (valid 7 days): <code className="op-break">{result.link}</code></p>
      )}
      {toasts}
    </article>
  );
}

function Venues({ onOpenVenue }) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState({ search: '', status: '', archived: false });
  const [state, reload] = useOp('op-venues', query, [query.search, query.status, query.archived]);
  const [creating, setCreating] = useState(false);
  return (
    <section className="pk-stack">
      <div className="pk-section-head">
        <form className="pk-actions" role="search" onSubmit={(event) => { event.preventDefault(); setQuery({ ...query, search }); }}>
          <input aria-label="Search venues" placeholder="Venue name, id or member email" value={search} onChange={(event) => setSearch(event.target.value)} />
          <select aria-label="Plan status" value={query.status} onChange={(event) => setQuery({ ...query, status: event.target.value })}>
            <option value="">All statuses</option><option value="trial">Trial</option><option value="active">Paid</option><option value="lapsed">Trial ended</option>
          </select>
          <label className="pk-check"><input type="checkbox" checked={query.archived} onChange={(event) => setQuery({ ...query, archived: event.target.checked })} /> Archived</label>
          <button className="pk-secondary">Search</button>
        </form>
        <button type="button" className="pk-primary" onClick={() => setCreating(!creating)}>{creating ? 'Close' : 'Create account'}</button>
      </div>
      {creating && <CreateAccount onCreated={() => reload()} />}
      <Status state={state}>{(rows) => rows.length === 0 ? <p className="pk-muted">No venues match.</p> : (
        <div className="op-table-wrap">
          <table className="op-table">
            <thead><tr><th>Venue</th><th>Plan</th><th>Owners</th><th>Members</th><th>Parked</th><th>Texts 7d</th><th>Failed 7d</th><th>Flags</th><th /></tr></thead>
            <tbody>
              {rows.map((venue) => (
                <tr key={venue.id}>
                  <td><strong>{venue.name}</strong>{venue.site_name ? <><br /><small>{venue.site_name}</small></> : null}</td>
                  <td>{planName(venue.package_tier)}<br /><small>{venue.status}{venue.status === 'trial' ? ' · ends ' + fmt(venue.trial_ends_at) : ''}</small></td>
                  <td className="op-break">{venue.owners || <em>No owner</em>}</td>
                  <td>{venue.members}</td>
                  <td>{venue.active_visits}</td>
                  <td>{venue.moves_7d}</td>
                  <td className={venue.failed_7d ? 'op-bad' : ''}>{venue.failed_7d}</td>
                  <td>{venue.overrides || ''}</td>
                  <td><button type="button" className="pk-link" onClick={() => onOpenVenue(venue.id)}>Open</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}</Status>
    </section>
  );
}

function VenueDetail({ venueId, admin, onBack }) {
  const [state, reload] = useOp('op-venue', { venue: venueId }, [venueId]);
  const { busy, run, toasts } = useAction(() => reload());
  const [tab, setTab] = useState('Summary');
  const [invite, setInvite] = useState({ email: '', role: 'staff' });
  const [plan, setPlan] = useState(null);
  const [limits, setLimits] = useState(null);
  const [inviteLink, setInviteLink] = useState('');
  const venue = { venue: venueId };

  return (
    <section className="pk-stack">
      <button type="button" className="pk-link" onClick={onBack}>← All venues</button>
      <Status state={state}>{(data) => {
        const d = data.details;
        const currentPlan = plan || { tier: d.package_tier, status: d.status === 'lapsed' ? 'trial' : d.status, trialDays: 14 };
        const currentLimits = limits || d.limit_overrides || {};
        return (
          <>
            <div className="pk-section-head">
              <div>
                <h2>{d.name}</h2>
                <small className="op-break">{d.id} · {planName(d.package_tier)} · {d.status}{d.archived_at ? ' · archived' : ''}</small>
              </div>
              <div className="pk-actions">
                <a className="pk-secondary" href={'/admin/venues?venue=' + d.id}>Open venue console</a>
                <a className="pk-secondary" href={'/attendant?venue=' + d.id}>Open staff view</a>
              </div>
            </div>
            <SegmentedTabs ariaLabel="Venue detail" value={tab} onChange={setTab}
              items={['Summary', 'Plan & limits', 'Features', 'People', 'Activity', 'Tools']} />

            {tab === 'Summary' && (
              <div className="pk-stack">
                <div className="op-stats">
                  <Stat label="Cars parked now" value={d.active_visits} />
                  <Stat label="Texts 7d" value={d.moves_7d} />
                  <Stat label="Failed 7d" value={d.failed_7d} tone={d.failed_7d ? 'bad' : ''} />
                  <Stat label="Driver lookups, last hour (limit 60)" value={data.throttle.driver_lookups_1h} tone={data.throttle.driver_lookups_1h >= 60 ? 'bad' : ''} />
                </div>
                <article className="pk-card">
                  <dl className="op-dl">
                    <dt>Created by</dt><dd className="op-break">{d.created_by}</dd>
                    <dt>Address</dt><dd>{d.address || '—'}</dd>
                    <dt>Visit ends</dt><dd>{d.visit_expiry === 'closing' ? 'At closing time' : d.visit_duration_hours + ' hours after arrival'}</dd>
                    <dt>Saved regulars</dt><dd>{d.allow_saved_details ? 'On' : 'Off'} ({data.saved.map((row) => row.count + ' ' + row.source).join(', ') || 'none'})</dd>
                    <dt>Driver alerts</dt><dd>{d.allow_driver_move_requests ? 'On' : 'Off'}</dd>
                    <dt>Confirmation texts</dt><dd>{d.send_confirmation_sms ? 'On' : 'Off'}</dd>
                    <dt>Screen feed</dt><dd>{d.screen_feed_enabled ? 'On' : 'Off'}</dd>
                    <dt>Areas</dt><dd>{data.areas.map((area) => area.name + (area.active ? '' : ' (off)')).join(', ') || 'Whole venue'}</dd>
                    <dt>Weekly hours</dt><dd>{Array.isArray(d.weekly_hours) ? d.weekly_hours.length + ' windows' : 'Always open'}</dd>
                    <dt>Integrations</dt><dd>{data.integrations.map((item) => `${item.provider}${item.external_org ? ' (' + item.external_org + ')' : ''}, last sync ${fmt(item.last_synced_at)}${item.last_sync_result?.error ? ' — ' + item.last_sync_result.error : ''}`).join('; ') || 'None'}</dd>
                  </dl>
                </article>
              </div>
            )}

            {tab === 'Plan & limits' && (
              <div className="pk-stack">
                <article className="pk-card pk-stack">
                  <h3>Plan</h3>
                  <div className="pk-actions">
                    <label>Plan
                      <select value={currentPlan.tier} disabled={!admin} onChange={(event) => setPlan({ ...currentPlan, tier: event.target.value })}>
                        {['starter', 'venue', 'group'].map((tier) => <option key={tier} value={tier}>{planName(tier)}</option>)}
                      </select>
                    </label>
                    <label>Status
                      <select value={currentPlan.status} disabled={!admin} onChange={(event) => setPlan({ ...currentPlan, status: event.target.value })}>
                        <option value="trial">Trial</option><option value="active">Paid</option><option value="lapsed">Lapsed</option>
                      </select>
                    </label>
                    {currentPlan.status === 'trial' && (
                      <label>Trial days from now <input type="number" min="1" max="365" disabled={!admin} value={currentPlan.trialDays}
                        onChange={(event) => setPlan({ ...currentPlan, trialDays: event.target.value })} /></label>
                    )}
                  </div>
                  {admin && <button type="button" className="pk-primary" disabled={Boolean(busy)}
                    onClick={() => run('plan', () => op('op-set-plan', { ...venue, ...currentPlan }), 'Plan updated.').then(() => setPlan(null))}>Save plan</button>}
                </article>
                <article className="pk-card pk-stack">
                  <h3>Limits</h3>
                  <p className="pk-muted">Blank uses the plan’s value. Overrides stay when the plan changes.</p>
                  <div className="op-table-wrap">
                    <table className="op-table">
                      <thead><tr><th>Limit</th><th>Plan</th><th>Override</th><th>In effect</th></tr></thead>
                      <tbody>
                        {limitKeys.map((key) => {
                          const numeric = typeof d.plan_limits[key] === 'number';
                          const value = currentLimits[key];
                          const change = (next) => {
                            const copy = { ...currentLimits };
                            if (next === '' || next === undefined) delete copy[key]; else copy[key] = next;
                            setLimits(copy);
                          };
                          return (
                            <tr key={key}>
                              <td>{key.replace(/_/g, ' ')}</td>
                              <td>{String(d.plan_limits[key])}</td>
                              <td>{numeric ? (
                                <input type="number" min="0" max="9999" aria-label={key + ' override'} disabled={!admin} value={value ?? ''}
                                  onChange={(event) => change(event.target.value === '' ? '' : Number(event.target.value))} />
                              ) : (
                                <select aria-label={key + ' override'} disabled={!admin} value={value === undefined ? '' : String(value)}
                                  onChange={(event) => change(event.target.value === '' ? '' : event.target.value === 'true')}>
                                  <option value="">Plan default</option><option value="true">On</option><option value="false">Off</option>
                                </select>
                              )}</td>
                              <td>{String(d.limits[key])}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  {admin && <button type="button" className="pk-primary" disabled={Boolean(busy)}
                    onClick={() => run('limits', () => op('op-set-limits', { ...venue, overrides: currentLimits }), 'Limits saved.').then(() => setLimits(null))}>Save limits</button>}
                </article>
              </div>
            )}

            {tab === 'Features' && (
              <article className="pk-card pk-stack">
                <p className="pk-muted">Flags switch features off (or back on) for this venue only. A feature also needs to be in the venue’s plan.</p>
                <div className="op-table-wrap">
                  <table className="op-table">
                    <thead><tr><th>Feature</th><th>Default</th><th>This venue</th><th>In effect</th></tr></thead>
                    <tbody>
                      {data.features.map((flag) => (
                        <tr key={flag.key}>
                          <td><strong>{flag.key}</strong><br /><small>{flag.description}</small>
                            {flag.override !== null && <><br /><small>Set by {flag.updated_by} {fmt(flag.updated_at)}{flag.note ? ' — ' + flag.note : ''}</small></>}</td>
                          <td>{flag.default_enabled ? 'On' : 'Off'}</td>
                          <td>
                            <select aria-label={flag.key + ' for this venue'} disabled={!admin || Boolean(busy)}
                              value={flag.override === null ? '' : String(flag.override)}
                              onChange={(event) => {
                                const enabled = event.target.value === '' ? null : event.target.value === 'true';
                                const note = enabled === null ? null : window.prompt('Reason (optional, shown in the audit log)') || null;
                                run('flag', () => op('op-set-override', { ...venue, key: flag.key, enabled, note }), 'Feature updated.');
                              }}>
                              <option value="">Use default</option><option value="true">Force on</option><option value="false">Force off</option>
                            </select>
                          </td>
                          <td><span className={'pk-badge pk-badge-' + (flag.effective ? 'accepted' : 'failed')}>{flag.effective ? 'On' : 'Off'}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </article>
            )}

            {tab === 'People' && (
              <div className="pk-stack">
                <article className="pk-card pk-stack">
                  <h3>Members</h3>
                  <ul className="pk-list">
                    {data.members.map((member) => (
                      <li key={member.user_id}>
                        <span className="op-break">{member.email} · {member.role}</span>
                        {admin && (
                          <span className="pk-actions">
                            <button type="button" className="pk-link" disabled={Boolean(busy)}
                              onClick={() => run('role', () => op('op-set-member-role', { ...venue, user: member.user_id, role: member.role === 'owner' ? 'staff' : 'owner' }), 'Role changed.')}>
                              Make {member.role === 'owner' ? 'staff' : 'owner'}
                            </button>
                            <ConfirmActionButton label="Remove" confirmLabel="Confirm remove" busyLabel="Removing…" disabled={Boolean(busy)}
                              onConfirm={() => run('remove', () => op('op-remove-member', { ...venue, user: member.user_id, allowNoOwner: true }), 'Removed.')} />
                          </span>
                        )}
                      </li>
                    ))}
                    {data.members.length === 0 && <li>No members yet.</li>}
                  </ul>
                </article>
                <article className="pk-card pk-stack">
                  <h3>Invites</h3>
                  <ul className="pk-list">
                    {data.invites.map((item) => (
                      <li key={item.id}>
                        <span className="op-break">{item.email} · {item.role} · {new Date(item.expires_at) > new Date() ? 'expires ' + fmt(item.expires_at) : 'expired'}</span>
                        <span className="pk-actions">
                          <button type="button" className="pk-link" disabled={Boolean(busy)}
                            onClick={() => run('resend', () => op('op-resend-invite', { ...venue, invite: item.id }), (r) => r.emailed ? 'Invite re-sent.' : 'New link created (email not set up).').then((r) => r && setInviteLink(r.link))}>Resend</button>
                          {admin && <button type="button" className="pk-link" disabled={Boolean(busy)}
                            onClick={() => run('cancel', () => op('op-cancel-invite', { ...venue, invite: item.id }), 'Invite cancelled.')}>Cancel</button>}
                        </span>
                      </li>
                    ))}
                    {data.invites.length === 0 && <li>No invites.</li>}
                  </ul>
                  {admin && (
                    <form className="pk-actions" onSubmit={(event) => {
                      event.preventDefault();
                      run('invite', () => op('op-invite', { ...venue, ...invite }), (r) => r.emailed ? 'Invite emailed.' : 'Invite created (email not set up).')
                        .then((r) => { if (r) { setInviteLink(r.link); setInvite({ email: '', role: 'staff' }); } });
                    }}>
                      <input type="email" required aria-label="Invite email" placeholder="name@example.com" value={invite.email}
                        onChange={(event) => setInvite({ ...invite, email: event.target.value })} />
                      <select aria-label="Invite role" value={invite.role} onChange={(event) => setInvite({ ...invite, role: event.target.value })}>
                        <option value="staff">Staff</option><option value="owner">Owner</option>
                      </select>
                      <button className="pk-secondary" disabled={Boolean(busy)}>Add account</button>
                    </form>
                  )}
                  {inviteLink && <p>Invite link: <code className="op-break">{inviteLink}</code></p>}
                  <small className="pk-muted">Operator invites skip the plan’s staff limit.</small>
                </article>
              </div>
            )}

            {tab === 'Activity' && (
              <div className="pk-stack">
                <article className="pk-card pk-stack">
                  <h3>Recent texts</h3>
                  <div className="op-table-wrap"><table className="op-table">
                    <thead><tr><th>When</th><th>Plate</th><th>Type</th><th>Status</th><th>Provider id</th></tr></thead>
                    <tbody>{data.moves.map((move) => (
                      <tr key={move.id}><td>{fmt(move.created_at)}</td><td>{move.plate}</td><td>{move.kind}</td>
                        <td><span className={'pk-badge pk-badge-' + move.status}>{move.status}</span></td><td className="op-break"><small>{move.provider_id || '—'}</small></td></tr>
                    ))}</tbody>
                  </table></div>
                </article>
                <article className="pk-card pk-stack">
                  <h3>Recent visits</h3>
                  <div className="op-table-wrap"><table className="op-table">
                    <thead><tr><th>Plate</th><th>Mobile</th><th>Arrived</th><th>Ends</th></tr></thead>
                    <tbody>{data.visits.map((visit) => (
                      <tr key={visit.id}><td>{visit.plate}{visit.active ? ' ●' : ''}</td><td>{visit.phone || 'Removed'}</td><td>{fmt(visit.created_at)}</td><td>{fmt(visit.expires_at)}</td></tr>
                    ))}</tbody>
                  </table></div>
                </article>
                <article className="pk-card pk-stack">
                  <h3>Special hours</h3>
                  <ul className="pk-list">{data.events.map((event) => (
                    <li key={event.id}><span>{event.event_date} · {event.name} · {event.is_closed ? 'Closed' : event.start_time + '–' + event.end_time} · {event.source}</span></li>
                  ))}{data.events.length === 0 && <li>None.</li>}</ul>
                </article>
                <article className="pk-card pk-stack">
                  <h3>Operator changes</h3>
                  <ul className="pk-list">{data.audit.map((row) => (
                    <li key={row.id}><span>{fmt(row.created_at)} · {row.actor} · {row.action} <small className="op-break">{JSON.stringify(row.details)}</small></span></li>
                  ))}{data.audit.length === 0 && <li>None.</li>}</ul>
                </article>
              </div>
            )}

            {tab === 'Tools' && (
              <article className="pk-card pk-stack">
                <h3>Troubleshooting</h3>
                <div className="op-tools">
                  <ToolButton label="Join as owner" detail="Adds you to this venue so you can test the real console." disabled={!admin || Boolean(busy)}
                    onClick={() => run('join', () => op('op-join-venue', { ...venue, role: 'owner' }), 'You’re now an owner. Use “Open venue console”.')} />
                  <ToolButton label="Join as staff" detail="Test the attendant view with staff permissions." disabled={!admin || Boolean(busy)}
                    onClick={() => run('join', () => op('op-join-venue', { ...venue, role: 'staff' }), 'You’re now staff here.')} />
                  <ToolButton label="Reset driver alert limit" detail="Clears the 60-per-hour lookup counter." disabled={Boolean(busy)}
                    onClick={() => run('throttle', () => op('op-reset-throttles', venue), (r) => `Cleared ${r.cleared} lookups.`)} />
                  <ToolButton label="Clear screen alerts" detail="Empties the screen feed now." disabled={Boolean(busy)}
                    onClick={() => run('screen', () => op('op-clear-screen', venue), 'Screen alerts cleared.')} />
                  {data.integrations.length > 0 && (
                    <ToolButton label="Re-sync Planning Center" detail="Runs a service-time sync now." disabled={Boolean(busy)}
                      onClick={() => run('sync', () => op('op-sync-integration', venue), (r) => r.error ? 'Sync failed: ' + r.error : `Synced: ${r.added ?? 0} added.`)} />
                  )}
                  {admin && data.integrations.length > 0 && (
                    <ToolButton label="Disconnect Planning Center" detail="Removes tokens and future synced hours." disabled={Boolean(busy)} confirm
                      onClick={() => run('disconnect', () => op('op-disconnect-integration', venue), 'Disconnected.')} />
                  )}
                  {admin && (
                    <ToolButton label="End all active visits" detail="Checks out every parked car and removes their numbers." disabled={Boolean(busy)} confirm
                      onClick={() => run('end', () => op('op-end-visits', venue), (r) => `Ended ${r.ended} visits.`)} />
                  )}
                  {admin && (
                    <ToolButton label={d.archived_at ? 'Restore venue' : 'Archive venue'} detail={d.archived_at ? 'Turns the QR links back on.' : 'Stops new registrations; keeps data.'} disabled={Boolean(busy)} confirm
                      onClick={() => run('archive', () => op('op-archive', { ...venue, archived: !d.archived_at }), 'Done.')} />
                  )}
                </div>
              </article>
            )}
          </>
        );
      }}</Status>
      {toasts}
    </section>
  );
}

function ToolButton({ label, detail, onClick, disabled, confirm }) {
  return (
    <div className="pk-stack op-tool">
      <strong>{label}</strong>
      <small className="pk-muted">{detail}</small>
      {confirm ? (
        <ConfirmActionButton label={label} confirmLabel={'Confirm: ' + label.toLowerCase()} busyLabel="Working…" disabled={disabled} onConfirm={onClick} />
      ) : (
        <button type="button" className="pk-secondary" disabled={disabled} onClick={onClick}>{label}</button>
      )}
    </div>
  );
}

function Users({ admin, onOpenVenue }) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [state, reload] = useOp('op-users', { search: query }, [query]);
  const { busy, run, toasts } = useAction(() => reload());
  return (
    <section className="pk-stack">
      <form className="pk-actions" role="search" onSubmit={(event) => { event.preventDefault(); setQuery(search); }}>
        <input aria-label="Search users" placeholder="Email" value={search} onChange={(event) => setSearch(event.target.value)} />
        <button className="pk-secondary">Search</button>
      </form>
      <Status state={state}>{({ users, auth_directory: directory }) => (
        <>
          {!directory && <p className="pk-muted">The Neon Auth user table isn’t readable from here, so only people with a venue, invite or operator role are listed.</p>}
          <div className="op-table-wrap">
            <table className="op-table">
              <thead><tr><th>Email</th><th>Account</th><th>Venues</th><th>Invites</th><th>Status</th><th /></tr></thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.email}>
                    <td className="op-break"><strong>{user.email}</strong>{user.operator && <><br /><small>Operator ({user.operator})</small></>}</td>
                    <td>{user.account ? <>Signed up {fmt(user.account.created_at)}{user.account.verified === false ? <><br /><small>Email not verified</small></> : null}</> : <small>No sign-in yet</small>}</td>
                    <td>{user.venues.map((venue) => (
                      <div key={venue.venue_id}><button type="button" className="pk-link" onClick={() => onOpenVenue(venue.venue_id)}>{venue.venue}</button> <small>{venue.role}</small></div>
                    ))}</td>
                    <td>{user.invites.map((invite) => <div key={invite.venue_id}><small>{invite.venue} · {invite.role}</small></div>)}</td>
                    <td>{user.suspended ? <span className="pk-badge pk-badge-failed">Suspended</span> : 'Active'}</td>
                    <td>{admin && (
                      <span className="pk-actions">
                        {user.suspended ? (
                          <button type="button" className="pk-link" disabled={Boolean(busy)}
                            onClick={() => run('unsuspend', () => op('op-unsuspend-user', { email: user.email }), 'Account restored.')}>Restore</button>
                        ) : (
                          <button type="button" className="pk-link" disabled={Boolean(busy)}
                            onClick={() => {
                              const reason = window.prompt('Reason for suspending ' + user.email + '?');
                              if (reason !== null) run('suspend', () => op('op-suspend-user', { email: user.email, reason }), 'Account suspended.');
                            }}>Suspend</button>
                        )}
                        {(user.venues.length > 0 || user.invites.length > 0) && (
                          <ConfirmActionButton label="Remove from all venues" confirmLabel="Confirm remove" busyLabel="Removing…" disabled={Boolean(busy)}
                            onConfirm={() => run('remove', () => op('op-remove-user-everywhere', { email: user.email, allowNoOwner: true }),
                              (r) => `Removed ${r.memberships} memberships and ${r.invites} invites.`)} />
                        )}
                      </span>
                    )}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}</Status>
      {toasts}
    </section>
  );
}

function Flags({ admin }) {
  const [state, reload] = useOp('op-flags', {}, []);
  const { busy, run, toasts } = useAction(() => reload());
  return (
    <section className="pk-stack">
      <p className="pk-muted">Defaults apply to every venue unless a venue has its own setting (Venues → Open → Features).</p>
      <Status state={state}>{(rows) => (
        <div className="op-table-wrap">
          <table className="op-table">
            <thead><tr><th>Feature</th><th>Default</th><th>Venue overrides</th><th>Last changed</th></tr></thead>
            <tbody>
              {rows.map((flag) => (
                <tr key={flag.key}>
                  <td><strong>{flag.key}</strong><br /><small>{flag.description}</small></td>
                  <td>
                    <label className="pk-check">
                      <input type="checkbox" aria-label={flag.key + ' default'} checked={flag.default_enabled} disabled={!admin || Boolean(busy)}
                        onChange={(event) => run(flag.key, () => op('op-set-flag', { key: flag.key, enabled: event.target.checked }), 'Default updated for every venue.')} />
                      {flag.default_enabled ? 'On' : 'Off'}
                    </label>
                  </td>
                  <td>{flag.forced_on} on · {flag.forced_off} off</td>
                  <td><small>{flag.updated_by ? flag.updated_by + ' · ' + fmt(flag.updated_at) : '—'}</small></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}</Status>
      {toasts}
    </section>
  );
}

function Activity({ onOpenVenue }) {
  const [state] = useOp('op-activity', {}, []);
  return (
    <Status state={state}>{(data) => (
      <section className="pk-stack">
        <article className="pk-card pk-stack">
          <h3>Failed texts, last 7 days ({data.failures.length})</h3>
          <ul className="pk-list">{data.failures.map((row) => (
            <li key={row.id}><span>{fmt(row.created_at)} · {row.venue} · {row.plate || '—'} · {row.kind}</span>
              <button type="button" className="pk-link" onClick={() => onOpenVenue(row.venue_id)}>Open</button></li>
          ))}{data.failures.length === 0 && <li>None.</li>}</ul>
        </article>
        <article className="pk-card pk-stack">
          <h3>Integration sync errors</h3>
          <ul className="pk-list">{data.sync_errors.map((row) => (
            <li key={row.venue_id + row.provider}><span>{row.venue} · {row.provider} · {fmt(row.last_synced_at)} · {row.last_sync_result.error}</span>
              <button type="button" className="pk-link" onClick={() => onOpenVenue(row.venue_id)}>Open</button></li>
          ))}{data.sync_errors.length === 0 && <li>None.</li>}</ul>
        </article>
        <article className="pk-card pk-stack">
          <h3>Operator audit log</h3>
          <ul className="pk-list">{data.audit.map((row) => (
            <li key={row.id}><span>{fmt(row.created_at)} · {row.actor} · {row.action}{row.venue ? ' · ' + row.venue : ''} <small className="op-break">{JSON.stringify(row.details)}</small></span></li>
          ))}{data.audit.length === 0 && <li>No changes yet.</li>}</ul>
        </article>
      </section>
    )}</Status>
  );
}

function Operators({ admin, me }) {
  const [state, reload] = useOp('op-operators', {}, []);
  const { busy, run, toasts } = useAction(() => reload());
  const [form, setForm] = useState({ email: '', role: 'support' });
  const [phone, setPhone] = useState('');
  return (
    <section className="pk-stack">
      <Status state={state}>{(rows) => (
        <article className="pk-card pk-stack">
          <h3>Operators</h3>
          <p className="pk-muted">Admins can change anything. Support can look at everything and use safe fixes (clear screen, reset limits, re-sync, resend invites).</p>
          <ul className="pk-list">{rows.map((row) => (
            <li key={row.email}><span className="op-break">{row.email} · {row.role}{row.signed_in ? '' : ' · not signed in yet'}</span>
              {admin && row.email !== me && (
                <ConfirmActionButton label="Remove" confirmLabel="Confirm remove" busyLabel="Removing…" disabled={Boolean(busy)}
                  onConfirm={() => run('remove', () => op('op-remove-operator', { email: row.email }), 'Operator removed.')} />
              )}</li>
          ))}</ul>
          {admin && (
            <form className="pk-actions" onSubmit={(event) => {
              event.preventDefault();
              run('add', () => op('op-add-operator', form), 'Operator added. They sign in at /operator with that email.').then((r) => r && setForm({ email: '', role: 'support' }));
            }}>
              <input type="email" required aria-label="Operator email" placeholder="name@movemate.example" value={form.email} onChange={(event) => setForm({ ...form, email: event.target.value })} />
              <select aria-label="Operator role" value={form.role} onChange={(event) => setForm({ ...form, role: event.target.value })}>
                <option value="support">Support</option><option value="admin">Admin</option>
              </select>
              <button className="pk-secondary" disabled={Boolean(busy)}>Add operator</button>
            </form>
          )}
        </article>
      )}</Status>
      {admin && (
        <article className="pk-card pk-stack">
          <h3>Send a test text</h3>
          <form className="pk-actions" onSubmit={(event) => {
            event.preventDefault();
            run('sms', () => op('op-test-sms', { phone }), (r) => r.status === 'accepted' ? 'Twilio accepted the text (' + r.providerId + ').' : 'Twilio did not accept the text. Check the Twilio settings.');
          }}>
            <input aria-label="Test mobile" placeholder="+447700900123" value={phone} onChange={(event) => setPhone(event.target.value.replace(/\s/g, ''))} />
            <button className="pk-secondary" disabled={Boolean(busy)}>Send test</button>
          </form>
        </article>
      )}
      {toasts}
    </section>
  );
}

export default function OperatorConsole() {
  const { session, loading, error: sessionError } = useParkingSession();
  const [me, setMe] = useState(null);
  const [section, setSection] = useState('Overview');
  const [venueId, setVenueId] = useState(() => new URLSearchParams(window.location.search).get('venue'));
  const user = session?.user.id;

  useEffect(() => {
    if (!user) return;
    op('op-me').then(setMe, (error) => setMe({ error: error.message }));
  }, [user]);

  if (loading || !session) {
    return (
      <main className="pk-page pk-narrow">
        <h1>MoveMate operator console</h1>
        {loading ? <p role="status">Checking your account…</p> : <ParkingSignIn redirectPath="/operator" />}
        {sessionError && <p role="alert">{sessionError}</p>}
      </main>
    );
  }
  if (!me) return <main className="pk-page"><p role="status">Checking operator access…</p></main>;
  if (me.error) {
    return (
      <main className="pk-page pk-narrow">
        <h1>Operator console</h1>
        <p role="alert">{me.error}</p>
        <button type="button" className="pk-link" onClick={() => signOutParking()}>Sign out</button>
      </main>
    );
  }
  const admin = me.role === 'admin';
  const openVenue = (id) => { setVenueId(id); setSection('Venues'); window.scrollTo?.(0, 0); };
  return (
    <main className="pk-page op-page">
      <header className="pk-section-head">
        <div>
          <span className="pk-brand">MoveMate</span>
          <h1>Operator console</h1>
        </div>
        <div className="pk-actions">
          <small>{me.email} · {me.role}</small>
          <button type="button" className="pk-link" onClick={() => signOutParking()}>Sign out</button>
        </div>
      </header>
      <SegmentedTabs asNav mode="page" ariaLabel="Operator sections" value={section} items={sections}
        onChange={(next) => { setSection(next); setVenueId(null); }} />
      <div key={section + (venueId || '')} className="mm-panel-fade">
        {section === 'Overview' && <Overview onOpenVenue={openVenue} />}
        {section === 'Venues' && (venueId
          ? <VenueDetail venueId={venueId} admin={admin} onBack={() => setVenueId(null)} />
          : <Venues onOpenVenue={openVenue} />)}
        {section === 'Users' && <Users admin={admin} onOpenVenue={openVenue} />}
        {section === 'Feature flags' && <Flags admin={admin} />}
        {section === 'Activity' && <Activity onOpenVenue={openVenue} />}
        {section === 'Operators' && <Operators admin={admin} me={me.email} />}
      </div>
    </main>
  );
}
