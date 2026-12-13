import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { parkingLink, parkingRequest, screenFeedUrl } from '../parkingApi';
import { CopyActionButton, Toast } from './Common';

// Setup steps per presentation tool. Every option reads the same secret link in a different format.
export const SCREEN_SOFTWARE = [
  {
    id: 'propresenter', name: 'ProPresenter 7.6+', format: undefined, label: 'RSS link',
    steps: [
      'Add a text box to a prop, message or stage layout.',
      'Open Linked Text, choose RSS and paste the link.',
      'Turn the prop or message on before the service.',
    ],
  },
  {
    id: 'obs', name: 'OBS Studio or vMix', format: 'html', label: 'Overlay link',
    steps: [
      'Add a Browser source (OBS) or Web Browser input (vMix) at your output resolution, e.g. 1920×1080.',
      'Paste the link. The background is transparent, so it sits over your slides or camera.',
      'Add &style=full for big centred text, or &bg=black for a solid background.',
    ],
  },
  {
    id: 'easyworship', name: 'EasyWorship 7', format: 'html', label: 'Web page link',
    steps: [
      'EasyWorship has no RSS text, so use its built-in web browser: add a Web presentation and paste the link with &bg=black.',
      'Or show the alerts in OBS/vMix and bring them into EasyWorship as an NDI feed.',
    ],
  },
  {
    id: 'proclaim', name: 'Proclaim', format: 'html', label: 'Overlay link',
    steps: [
      'Proclaim can’t read text from a link. Put the overlay link in OBS, then send OBS into Proclaim with NDI or a capture card.',
      'Or show it on a lobby or stage display with any browser in full screen.',
    ],
  },
  {
    id: 'mediashout', name: 'MediaShout', format: 'html', label: 'Web page link',
    steps: [
      'We couldn’t confirm an RSS or web text feature in MediaShout. Use the overlay link in OBS and bring it in with NDI, or open it full screen on a separate display.',
    ],
  },
  {
    id: 'other', name: 'Any other software (open feed)', format: undefined, label: 'RSS link', custom: true,
    steps: [
      'Pick the format your software accepts below and paste that link wherever it asks for an RSS feed, data feed, text file URL or web page.',
      'If your software keeps showing the last plate after alerts clear, fill in “Text when no cars need to move”.',
    ],
  },
];

// Every format the open feed offers, for software we don't list by name.
export const FEED_FORMATS = [
  { name: 'RSS 2.0', format: undefined, use: 'most tickers, signage and presentation tools' },
  { name: 'Atom', format: 'atom', use: 'tools that ask for an Atom feed' },
  { name: 'Plain text', format: 'txt', use: 'one line per vehicle, for text file or data links' },
  { name: 'Single-line text', format: 'txt', extra: '&sep=%20%E2%80%A2%20', use: 'all plates on one line for scrolling tickers' },
  { name: 'JSON', format: 'json', use: 'custom tools, Bitfocus Companion, scripts' },
  { name: 'Web page', format: 'html', extra: '&bg=black&style=full', use: 'any browser, smart TV or web source' },
];

function ScreenSoftwareGuide({ token }) {
  const [tool, setTool] = useState('propresenter');
  const [empty, setEmpty] = useState('');
  const guide = SCREEN_SOFTWARE.find((item) => item.id === tool);
  const withEmpty = (url) => (url && guide.custom && empty.trim() ? url + '&empty=' + encodeURIComponent(empty.trim()) : url);
  const link = withEmpty(screenFeedUrl(token, guide.format));
  return (
    <div className="pk-stack">
      <label>Presentation software
        <select value={tool} onChange={(event) => setTool(event.target.value)}>
          {SCREEN_SOFTWARE.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      {guide.custom ? (
        <>
          <label>Text when no cars need to move (optional)
            <input value={empty} maxLength={120} placeholder="Leave blank to show nothing" onChange={(event) => setEmpty(event.target.value)} />
          </label>
          <ul className="pk-list pk-feed-formats">
            {FEED_FORMATS.map((item) => {
              const url = withEmpty(screenFeedUrl(token, item.format)) + (item.extra || '');
              return (
                <li key={item.name} className="pk-stack">
                  <span><strong>{item.name}</strong> · {item.use}</span>
                  <input readOnly aria-label={item.name + ' link'} value={url} onFocus={(event) => event.target.select()} />
                  <CopyActionButton textToCopy={url} label={'Copy ' + item.name} copiedLabel="Link copied" />
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <>
          <label>{guide.label}
            <input readOnly value={link} onFocus={(event) => event.target.select()} />
          </label>
          <CopyActionButton textToCopy={link} label="Copy link" copiedLabel="Link copied" />
        </>
      )}
      <ol className="pk-notice-list">
        {guide.steps.map((step) => <li key={step}>{step}</li>)}
        <li>Send a test move request and check how quickly the screen updates.</li>
      </ol>
    </div>
  );
}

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
          <ScreenSoftwareGuide token={venue.screen_feed_token} />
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
              onClick={() => configure({ enabled: true, rotate: true }, 'New link created. Update it in your presentation software.')}>Create new link</button>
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

const POSTER_HEADINGS = ['Register your car before you go in', 'Parked here? Register your car', 'Scan to register your vehicle'];

function shortLink(url) {
  return url.replace(/^https?:\/\//, '');
}

export default function ParkingResources({ venue, areas }) {
  const [areaId, setAreaId] = useState('');
  const [size, setSize] = useState('A4');
  const [mono, setMono] = useState(false);
  const [heading, setHeading] = useState(POSTER_HEADINGS[0]);
  const [code, setCode] = useState({});
  const [copyToast, setCopyToast] = useState('');
  const area = areas.find((item) => item.id === areaId);
  const url = parkingLink(venue.id, area?.id);
  const targets = [{ id: '', name: 'Whole venue' }, ...areas];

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
    <section className="am-screen">
      <header className="am-page-header">
        <h1>Resources</h1>
        <p className="am-subtle">Posters, QR codes and links for each place drivers park.</p>
      </header>
      <div className="am-resources">
        <fieldset className="am-target-list">
          <legend>What is it for?</legend>
          {targets.map((item) => (
            <label key={item.id || 'venue'} className="am-target">
              <input type="radio" name="poster-target" checked={areaId === item.id} onChange={() => { setAreaId(item.id); setCopyToast(''); }} />
              <span><b>{item.name}</b><small>{shortLink(parkingLink(venue.id, item.id || undefined))}</small></span>
            </label>
          ))}
        </fieldset>

        <div className="am-stack am-resource-controls">
          <div className="am-field-group">
            <span className="am-field-label">Public link</span>
            <div className="am-link-row">
              <label className="am-input am-grow">
                <span className="am-visually-hidden">Registration link</span>
                <input readOnly value={url} onFocus={(event) => event.target.select()} />
              </label>
              <CopyActionButton textToCopy={url} label="Copy" copiedLabel="Copied" className="am-button am-button-soft"
                onCopied={() => setCopyToast('Registration link copied.')}
                onCopyFallback={() => setCopyToast('Select the registration link to copy it.')} />
            </div>
            <a className="am-link-button" href={url} target="_blank" rel="noreferrer">Open registration page</a>
          </div>
          {copyToast && <Toast message={copyToast} type="success" onClose={() => setCopyToast('')} />}
          <div className="am-link-row">
            <span><b className="am-field-label">QR code on its own</b><small className="am-caption">For your website, tickets or screens. PNG.</small></span>
            {qr
              ? <a className="am-button am-button-soft" href={qr} download={'movemate-' + (area?.id || venue.id) + '-qr.png'}>Download QR</a>
              : <span role={code.url === url && code.error ? 'alert' : 'status'} className="am-caption">
                {code.url === url && code.error ? 'Could not generate the QR code. Reload this page to try again.' : 'Generating QR code…'}
              </span>}
          </div>
          <div className="am-field-group">
            <h2 className="am-h3">Poster</h2>
            <div className="am-inline-group">
              <div className="am-segmented" role="group" aria-label="Poster size">
                {['A4', 'A5'].map((item) => <button key={item} type="button" aria-pressed={size === item} onClick={() => setSize(item)}>{item}</button>)}
              </div>
              <div className="am-segmented" role="group" aria-label="Poster colour">
                <button type="button" aria-pressed={!mono} onClick={() => setMono(false)}>Colour</button>
                <button type="button" aria-pressed={mono} onClick={() => setMono(true)}>Black and white</button>
              </div>
            </div>
          </div>
          <fieldset className="am-radio-list">
            <legend className="am-field-label">Heading</legend>
            {POSTER_HEADINGS.map((text) => (
              <label key={text}><input type="radio" name="poster-heading" checked={heading === text} onChange={() => setHeading(text)} />{text}</label>
            ))}
          </fieldset>
          <button className="am-button am-button-primary am-self-start" type="button" disabled={!qr} onClick={() => window.print()}>Download poster PDF</button>
        </div>

        <div className="am-preview-panel am-poster-panel">
          <b>{size} · {mono ? 'Black and white' : 'Colour'} · {area?.name || 'Whole venue'}</b>
          <figure
            className={'pk-poster' + (size === 'A5' ? ' is-a5' : '') + (mono ? ' is-mono' : '')}
            style={{ '--pk-paper-width': size === 'A4' ? '210mm' : '148mm', '--pk-paper-height': size === 'A4' ? '297mm' : '210mm' }}
          >
            <style>{'@page { size: ' + size + ' portrait; margin: 0; }'}</style>
            {venue.logo_url && <img className="pk-poster-logo" src={venue.logo_url} alt={venue.name + ' logo'} />}
            <strong>{heading}</strong>
            <p key={locationParts.join(' · ')} className="mm-panel-fade">{locationParts.join(' · ')}</p>
            <div className="pk-poster-qr-slot">
              {qr && <img key={url} className="pk-poster-qr mm-blur-in" src={qr} alt="QR code for this registration page" />}
            </div>
            <p>Scan with your camera or visit</p>
            {venue.instructions && <p className="pk-poster-note">{venue.instructions}</p>}
            <small>{shortLink(url)}</small>
            <span>MoveMate</span>
          </figure>
        </div>
      </div>
    </section>
  );
}
