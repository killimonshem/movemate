import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { parkingLink, parkingRequest, screenFeedUrl } from '../parkingApi';
import { CopyActionButton, Toast } from './Common';

export function ScreenFeed({ venue, owner, onChanged }) {
  const [template, setTemplate] = useState(venue.screen_template || 'Vehicle {plate}, please return to your car.');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState({});
  const feed = screenFeedUrl(venue.screen_feed_token);

  async function configure(values, message) {
    setBusy(true);
    setNotice({});
    try {
      await parkingRequest('screen-feed', { venue: venue.id, template, ...values });
      await onChanged?.();
      setNotice({ message });
    } catch (error) {
      setNotice({ error: error.message });
    } finally {
      setBusy(false);
    }
  }

  async function clear() {
    setBusy(true);
    setNotice({});
    try {
      await parkingRequest('clear-screen', { venue: venue.id });
      setNotice({ message: 'Screen alerts cleared.' });
    } catch (error) {
      setNotice({ error: error.message });
    } finally {
      setBusy(false);
    }
  }

  if (!owner && !venue.screen_feed_enabled) {
    return <p className="pk-muted">The venue owner hasn’t turned on screen alerts yet.</p>;
  }
  return (
    <section className="pk-stack">
      <h2>Venue screens</h2>
      <article className="pk-card pk-stack">
      <h3>Show alerts on venue screens</h3>
      <p className="pk-muted">
        When a move request is sent, the plate appears on your screens for 10 minutes, or until it’s cleared or the
        visit ends. Phone numbers are never shown.
      </p>
      {owner && feed && (
        <>
          <label>Screen feed link (ProPresenter RSS)
            <input readOnly value={feed} onFocus={(event) => event.target.select()} />
          </label>
          <ol className="pk-notice-list">
            <li>In ProPresenter 7.6 or later, add a text box to a prop, message or stage layout.</li>
            <li>Open Linked Text, choose RSS and paste the link above.</li>
            <li>Send a test move request and check how quickly the screen updates.</li>
          </ol>
          <p className="pk-muted">Other signage can use the plain-text version: <code>{screenFeedUrl(venue.screen_feed_token, 'txt')}</code></p>
          <label>Screen message
            <input value={template} maxLength={120} onChange={(event) => setTemplate(event.target.value)} />
          </label>
          <small>Use {'{plate}'} for the registration. Keep this link private: anyone with it can see plates on the list.</small>
        </>
      )}
      <div className="pk-actions">
        {owner && !feed && (
          <button type="button" className="pk-primary" disabled={busy}
            onClick={() => configure({ enabled: true }, 'Screen feed turned on.')}>Turn on screen feed</button>
        )}
        {owner && feed && (
          <>
            <button type="button" className="pk-secondary" disabled={busy}
              onClick={() => configure({ enabled: true }, 'Screen message saved.')}>Save message</button>
            <button type="button" className="pk-secondary" disabled={busy}
              onClick={() => configure({ enabled: true, rotate: true }, 'New link created. Update it in ProPresenter.')}>Create new link</button>
            <button type="button" className="pk-link" disabled={busy}
              onClick={() => configure({ enabled: false }, 'Screen feed turned off.')}>Turn off</button>
          </>
        )}
        {venue.screen_feed_enabled && (
          <button type="button" className="pk-secondary" disabled={busy} onClick={clear}>Clear screen alerts</button>
        )}
      </div>
      {notice.error && <Toast message={notice.error} type="error" onClose={() => setNotice({})} />}
      {notice.message && <Toast message={notice.message} type="success" onClose={() => setNotice({})} />}
      </article>
    </section>
  );
}

export default function ParkingResources({ venue, areas }) {
  const [areaId, setAreaId] = useState('');
  const [size, setSize] = useState('A4');
  const [code, setCode] = useState({});
  const [copyToast, setCopyToast] = useState('');
  const area = areas.find((item) => item.id === areaId);
  const url = parkingLink(venue.id, area?.id);

  useEffect(() => {
    let current = true;
    QRCode.toDataURL(url, { width: 1024, margin: 4, errorCorrectionLevel: 'M' }).then(
      (image) => { if (current) setCode({ url, image }); },
      () => { if (current) setCode({ url, error: true }); },
    );
    return () => { current = false; };
  }, [url]);

  const qr = code.url === url && code.image;
  const locationParts = [venue.name, venue.site_name, area?.name].filter(Boolean);

  return (
    <section className="pk-resource-layout">
      <div className="pk-stack">
        <h2>Registration links and posters</h2>
        {areas.length > 0 && (
          <label>Parking area
            <select value={areaId} onChange={(event) => { setAreaId(event.target.value); setCopyToast(''); }}>
              <option value="">Whole venue</option>
              {areas.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
        )}
        <label>Registration link <input readOnly value={url} onFocus={(event) => event.target.select()} /></label>
        <div className="pk-actions">
          <CopyActionButton
            textToCopy={url}
            label="Copy link"
            copiedLabel="Link copied"
            onCopied={() => setCopyToast('Registration link copied.')}
            onCopyFallback={() => setCopyToast('Select the registration link above to copy it.')}
          />
          <a className="pk-link" href={url} target="_blank" rel="noreferrer">Open registration page</a>
        </div>
        {copyToast && <Toast message={copyToast} type="success" onClose={() => setCopyToast('')} />}
        <label>Poster size
          <select value={size} onChange={(event) => setSize(event.target.value)}>
            <option>A4</option><option>A5</option>
          </select>
        </label>
        {qr ? (
          <div className="pk-actions">
            <button className="pk-primary" type="button" onClick={() => window.print()}>Print or save PDF</button>
            <a className="pk-secondary" href={qr} download={'movemate-' + (area?.id || venue.id) + '-qr.png'}>Download QR</a>
          </div>
        ) : <p role={code.url === url && code.error ? 'alert' : 'status'}>
          {code.url === url && code.error ? 'Could not generate the QR code. Reload this page to try again.' : 'Generating QR code…'}
        </p>}

        <article className="pk-card pk-stack">
          <h3>Signage &amp; deployment kit</h3>
          <ul className="pk-checklist">
            <li>Place printed laminated posters at car park entrances, overflow lanes, and reception check-in desks.</li>
            <li>Scan the printed QR with your phone camera before laminating to confirm the live area link resolves cleanly.</li>
            <li>Drivers do not need an app or account — phone numbers are purged automatically when each visit ends.</li>
          </ul>
        </article>
      </div>
      <figure
        className={'pk-poster' + (size === 'A5' ? ' is-a5' : '')}
        style={{ '--pk-paper-width': size === 'A4' ? '210mm' : '148mm', '--pk-paper-height': size === 'A4' ? '297mm' : '210mm' }}
      >
        <style>{'@page { size: ' + size + ' portrait; margin: 0; }'}</style>
        {venue.logo_url && <img className="pk-poster-logo" src={venue.logo_url} alt={venue.name + ' logo'} />}
        <strong>Register your car before you go in</strong>
        <p key={locationParts.join(' · ')} className="mm-panel-fade">{locationParts.join(' · ')}</p>
        <div className="pk-poster-qr-slot">
          {qr && <img key={url} className="pk-poster-qr mm-blur-in" src={qr} alt="QR code for this registration page" />}
        </div>
        <p>Scan with your phone camera</p>
        {venue.instructions && <p className="pk-poster-note">{venue.instructions}</p>}
        <small>{url}</small>
        <span>MoveMate</span>
      </figure>
    </section>
  );
}
