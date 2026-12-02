import React, { useEffect, useRef, useState } from 'react';
import VenueScheduleEditor, { defaultSchedule } from './VenueScheduleEditor';
import PublishParkingVenue from './ParkingAccount';
import { PLAN_LIMITS, planName, saveParkingVenue, TRIAL_DAYS, VENUE_PACKAGES } from '../parkingApi';
import carIcon from '../assets/venue-setup/car.svg';
import saveIcon from '../assets/venue-setup/save.svg';
import imageIcon from '../assets/venue-setup/image.svg';
import chevronIcon from '../assets/venue-setup/chevron.svg';
import checkIcon from '../assets/venue-setup/check.svg';
import clockIcon from '../assets/venue-setup/clock.svg';
import qrIcon from '../assets/venue-setup/qr.svg';
import trashIcon from '../assets/venue-setup/trash.svg';
import plusIcon from '../assets/venue-setup/plus.svg';
import backIcon from '../assets/venue-setup/back.svg';
import pinIcon from '../assets/venue-setup/pin.svg';
import './VenueSetup.css';

const draftKey = 'movemate_venue_setup_v1';
const steps = [
  ['Venue details', 'Name and instructions'],
  ['Registration rules', 'Hours and visit length'],
  ['Parking areas', 'One QR or one per area'],
  ['Preview and publish', 'Check it, then go live'],
];
const headings = [
  'What’s your venue called?',
  'When can drivers register?',
  'Do staff need to know which car park a vehicle is in?',
  'Check it, then go live',
];
const durationOptions = [2, 4, 6, 8, 12, 24];
const emptyDraft = {
  step: 0,
  reached: 0,
  name: '',
  siteName: '',
  address: '',
  instructions: '',
  logo: null,
  hoursMode: 'anytime',
  schedule: defaultSchedule,
  expiry: 'duration',
  visitDurationHours: 4,
  allowSavedDetails: false,
  allowDriverMoveRequests: true,
  sendConfirmationSms: false,
  packageTier: 'starter',
  smsTemplate: 'MoveMate: Please move your vehicle {plate} at {venue}. Another driver needs to leave.',
  areaMode: 'venue',
  areas: [],
};

const maxLogoBytes = 400 * 1024;

// Logos are shown on every driver scan, so large PNGs are scaled down before saving.
function shrinkPng(dataUrl) {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      try {
        const scale = Math.min(1, 600 / Math.max(image.width, image.height));
        if (scale === 1 && dataUrl.length <= maxLogoBytes * 1.37) {
          resolve(dataUrl);
          return;
        }
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas unavailable');
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/png'));
      } catch {
        resolve(dataUrl);
      }
    };
    image.onerror = () => resolve(null);
    image.src = dataUrl;
  });
}

function initialPlanFromUrl() {
  try {
    const plan = new URLSearchParams(window.location.search).get('plan');
    return VENUE_PACKAGES.some((item) => item.id === plan) ? plan : null;
  } catch {
    return null;
  }
}

function readDraft() {
  const urlPlan = initialPlanFromUrl();
  try {
    const saved = JSON.parse(window.localStorage.getItem(draftKey));
    if (saved && typeof saved.name === 'string') {
      const draft = { ...emptyDraft, ...saved, ...(urlPlan ? { packageTier: urlPlan } : {}) };
      if (!draft.name.trim()) return { ...draft, step: 0, reached: 0 };
      const step = steps[draft.step] ? draft.step : 0;
      const reached = steps[draft.reached] ? draft.reached : step;
      return { ...draft, step, reached: Math.max(step, reached) };
    }
  } catch {
    // Start a fresh draft when stored data cannot be read.
  }
  return urlPlan ? { ...emptyDraft, packageTier: urlPlan } : emptyDraft;
}

function Choice({ name, value, options, onChange, className = '' }) {
  const activeIndex = Math.max(0, options.findIndex(([option]) => option === value));
  const isPill = !className.includes('vs-area-options');

  return (
    <div
      className={'vs-choice ' + className}
      style={isPill ? { '--vs-choice-index': activeIndex, '--vs-choice-count': options.length } : undefined}
    >
      {isPill && <span className="vs-choice-pill" aria-hidden="true" />}
      {options.map(([option, label, description, posterCount]) => (
        <label key={option}>
          <input type="radio" name={name} value={option} checked={value === option}
            onChange={() => onChange(option)} />
          <span>
            {label}
            {description && <small>{description}</small>}
            {posterCount && (
              <span className="vs-mini-posters" aria-hidden="true">
                {Array.from({ length: posterCount }, (_, index) => <img key={index} src={qrIcon} alt="" />)}
              </span>
            )}
          </span>
        </label>
      ))}
    </div>
  );
}

function SetupPreview({ draft, areas, selectedArea, onSelectArea }) {
  const venue = draft.name.trim() || 'Your venue name';
  const reviewing = draft.step === 3;
  const area = areas.find(({ id }) => id === selectedArea) || areas[0];
  const openDays = draft.schedule.filter((day) => day.is_active);
  const location = area?.name || draft.siteName.trim();
  const areaPicker = reviewing && areas.length > 1;

  return (
    <aside className="vs-preview" aria-label="Venue previews">
      {areaPicker && (
        <label className="vs-preview-select vs-reveal">
          Preview parking area
          <select value={area.id} onChange={(event) => onSelectArea(Number(event.target.value))}>
            {areas.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
      )}
      <div className="vs-preview-pair">
        <figure className="vs-phone-figure">
          <figcaption>
            {reviewing ? 'Driver page' : 'What drivers see'}
            {!reviewing && <small>Updates as you type</small>}
          </figcaption>
          <div className="vs-phone" role="group" aria-label="Driver page preview">
            {draft.logo && <img className="vs-preview-logo vs-chip-pop" src={draft.logo.url} alt="" />}
            <strong className="vs-phone-title">{venue}</strong>
            {location && <span className="vs-phone-chip vs-chip-pop"><img src={pinIcon} alt="" />{location}</span>}
            {draft.address.trim() && <p className="vs-reveal">{draft.address.trim()}</p>}
            {draft.hoursMode === 'weekly' && openDays.length > 0 && (
              <span className="vs-phone-chip vs-chip-pop">
                <img src={clockIcon} alt="" />
                {openDays.length === 1 ? 'Registration open 1 day a week' : 'Registration open ' + openDays.length + ' days a week'}
              </span>
            )}
            {draft.instructions.trim() && <p className="vs-phone-instructions vs-reveal">{draft.instructions.trim()}</p>}
            <div className="vs-plate" aria-label="Example number plate">AB12 CDE</div>
            <div className="vs-phone-number">Mobile number</div>
            {draft.allowSavedDetails && <p className="vs-reveal">Save my details for future visits</p>}
            <div className="vs-phone-action">Register my car</div>
            {draft.allowDriverMoveRequests !== false && (
              <p className="vs-phone-secondary vs-reveal">Blocked in? Notify a driver</p>
            )}
          </div>
        </figure>
        {reviewing && (
          <figure className="vs-poster-figure">
            <figcaption>{area ? 'Poster · ' + area.name : 'Venue poster'}</figcaption>
            <div className="vs-poster" role="group" aria-label="Draft A4 poster">
              <strong>Register your car before you go in</strong>
              <p key={location || 'whole'} className="mm-panel-fade">{[venue, location].filter(Boolean).join(' · ')}</p>
              <div className="vs-poster-code"><img src={qrIcon} alt="" /><span>Draft QR</span></div>
              <p>Scan with your phone camera</p>
              <span className="vs-poster-brand">MoveMate</span>
            </div>
          </figure>
        )}
      </div>
    </aside>
  );
}

export default function VenueSetup({ editVenue, initialDraft, onSaved }) {
  const [draft, setDraft] = useState(() => initialDraft || readDraft());
  const [error, setError] = useState('');
  const [logoError, setLogoError] = useState('');
  const [readingLogo, setReadingLogo] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [selectedArea, setSelectedArea] = useState(null);
  const [savingVenue, setSavingVenue] = useState(false);
  const [stepDir, setStepDir] = useState('forward');
  const heading = useRef(null);
  const venueName = useRef(null);
  const areaInput = useRef(null);
  const logoReader = useRef(null);

  const { step, reached, hoursMode, schedule, expiry, areaMode } = draft;
  const areas = areaMode === 'areas'
    ? draft.areas.filter(({ name }) => name.trim()).map((area) => ({ ...area, name: area.name.trim() }))
    : [];
  const openDays = schedule.filter((day) => day.is_active);
  const limits = (editVenue ? draft.limits : PLAN_LIMITS[draft.packageTier]) || PLAN_LIMITS.starter;
  const atAreaLimit = draft.areas.length >= limits.max_areas;

  useEffect(() => {
    if (editVenue) return;
    try {
      window.localStorage.setItem(draftKey, JSON.stringify(draft));
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }, [draft, editVenue]);

  useEffect(() => () => logoReader.current?.abort(), []);

  function change(field, value) {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setError('');
  }

  function goTo(next) {
    setStepDir(next >= step ? 'forward' : 'backward');
    setDraft((previous) => ({ ...previous, step: next, reached: Math.max(previous.reached, next) }));
    setError('');

    requestAnimationFrame(() => {
      heading.current?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    });
  }

  function validate(through = step) {
    if (!draft.name.trim()) {
      if (step !== 0) goTo(0);
      setError('Enter a venue or business name to continue.');
      requestAnimationFrame(() => venueName.current?.focus());
      return false;
    }
    if (through >= 1 && hoursMode === 'weekly') {
      if (!openDays.length || openDays.some((day) => !day.start_time || !day.end_time || day.start_time === day.end_time)) {
        if (step !== 1) goTo(1);
        setError('Open at least one day and set different opening and closing times for each open day.');
        return false;
      }
    }
    if (through >= 2 && areas.length > limits.max_areas) {
      if (step !== 2) goTo(2);
      setError(`${editVenue ? 'Your plan' : planName(draft.packageTier)} includes up to ${limits.max_areas} parking areas. Remove some${editVenue ? '' : ' or choose a bigger plan'} to continue.`);
      return false;
    }
    return true;
  }

  async function handleContinue(event) {
    event.preventDefault();
    if (!validate()) return;
    if (step < steps.length - 1) {
      goTo(step + 1);
    } else if (editVenue) {
      setSavingVenue(true);
      try {
        await saveParkingVenue(null, editVenue, draft);
        onSaved();
      } catch (reason) {
        setError(reason.message);
        setSavingVenue(false);
      }
    } else {
      change('publishing', true);
    }
  }

  function chooseLogo(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    setLogoError('');
    const svg = file.type === 'image/svg+xml';
    if (!['image/png', 'image/svg+xml'].includes(file.type) || !file.size
      || file.size > (svg ? maxLogoBytes : 5 * 1024 * 1024)) {
      setLogoError('Choose a PNG up to 5 MB or an SVG up to 400 KB.');
      return;
    }

    const reader = new FileReader();
    logoReader.current = reader;
    setReadingLogo(true);
    reader.onload = async () => {
      const url = svg ? reader.result : await shrinkPng(reader.result);
      setReadingLogo(false);
      if (!url || url.length > maxLogoBytes * 1.37) {
        setLogoError('This image is too large. Use a smaller PNG or an SVG.');
        return;
      }
      change('logo', { name: file.name, url });
    };
    reader.onerror = () => {
      setReadingLogo(false);
      setLogoError('The logo could not be read. Choose the image again.');
    };
    reader.readAsDataURL(file);
  }

  function addArea() {
    const id = Math.max(0, ...draft.areas.map((area) => area.id)) + 1;
    change('areas', [...draft.areas, { id, name: '' }]);
    requestAnimationFrame(() => areaInput.current?.focus());
  }

  function exitSetup() {
    if (editVenue) {
      onSaved();
      return;
    }
    try {
      window.localStorage.setItem(draftKey, JSON.stringify(draft));
      window.location.assign('/');
    } catch {
      setStorageError(true);
    }
  }

  if (draft.publishing && !editVenue) {
    return (
      <PublishParkingVenue draft={draft}
        saveDraft={(id) => {
          window.localStorage.setItem(draftKey, JSON.stringify({ ...draft, draftId: id }));
          change('draftId', id);
        }}
        onBack={() => change('publishing', false)}
        onPublished={(venue) => {
          window.localStorage.removeItem(draftKey);
          window.location.assign('/admin/venues?venue=' + venue + '&view=resources');
        }} />
    );
  }

  return (
    <main className={'venue-setup' + (step === 3 ? ' vs-review' : '')}>
      <header className="vs-header">
        <span className="vs-title"><span><img src={carIcon} alt="" /></span>{editVenue ? 'Edit your venue' : 'Set up your venue'}</span>
        <div className="vs-header-actions">
          {!editVenue && !storageError && draft.name.trim() && <span className="vs-saved"><img src={saveIcon} alt="" /> Draft saved</span>}
          <button type="button" className="vs-secondary" disabled={readingLogo} onClick={exitSetup}>{editVenue ? 'Cancel' : 'Save and exit'}</button>
        </div>
      </header>
      <nav className="vs-steps" aria-label="Setup steps">
        <ol>
          {steps.map(([label, description], index) => (
            <li key={label}>
              <button type="button" aria-label={label} aria-current={index === step ? 'step' : undefined}
                disabled={index > reached || index === step}
                onClick={() => {
                  if (index < step || validate(index - 1)) goTo(index);
                }}>
                <span className={'vs-step-mark' + (index < step ? ' vs-step-complete' : '')}>
                  {index < step ? <img src={checkIcon} alt="Done" /> : index + 1}
                </span>
                <span>{label}<small>{description}</small></span>
              </button>
            </li>
          ))}
        </ol>
        <p className="vs-mobile-step">{steps[step][0]} · {step + 1} of {steps.length}</p>
      </nav>
      <form id="vs-form" className="vs-form" noValidate onSubmit={handleContinue}>
        <div key={step} className={stepDir === 'backward' ? 'mm-step-backward' : 'mm-step-forward'}>
        <h1 ref={heading} tabIndex={-1}>{headings[step]}</h1>
        <p className="vs-intro">{[
          'This is the only thing you need to start. Everything else can be added now or later.',
          'Outside your weekly hours, drivers will see when you open next.',
          'If you have more than one car park, give each area its own QR code and poster.',
          'Review your setup and choose a parking area to see its driver page and poster.',
        ][step]}</p>
        {storageError && <p className="vs-error" role="alert">This browser couldn’t save your draft. Keep this page open so you can continue editing.</p>}

        {step === 0 && (
          <div className="vs-fields">
            <div className="vs-field">
              <label htmlFor="vs-name">Venue or business name</label>
              <input id="vs-name" ref={venueName} value={draft.name} placeholder="e.g. Riverside Arena" required maxLength={100}
                aria-invalid={Boolean(error)} aria-describedby={error ? 'setup-error vs-name-help' : 'vs-name-help'}
                onChange={(event) => change('name', event.target.value)} />
              <small id="vs-name-help">Drivers see this at the top of the page after they scan.</small>
              {error && <span id="setup-error" className="vs-error" role="alert">{error}</span>}
            </div>
            <div className="vs-detail-pair">
              <label className="vs-field">
                <span>Site name <small>Optional</small></span>
                <input value={draft.siteName} placeholder="e.g. North car park" maxLength={100}
                  onChange={(event) => change('siteName', event.target.value)} />
              </label>
              <label className="vs-field">
                <span>Address <small>Optional</small></span>
                <input value={draft.address} placeholder="e.g. 12 Wharf Road, Leeds" maxLength={160}
                  onChange={(event) => change('address', event.target.value)} />
              </label>
            </div>
            <fieldset className="vs-logo">
              <legend>Logo <small>Optional</small></legend>
              <div className="vs-logo-row">
                <span className="vs-logo-tile"><img src={draft.logo?.url || imageIcon} alt="" /></span>
                <span className="vs-logo-text">
                  {draft.logo?.name || 'Add your logo'}
                  <small id="vs-logo-help">PNG or SVG. Shown above your venue name and on posters.</small>
                </span>
                <label className="vs-file vs-secondary">
                  <input type="file" accept="image/png,image/svg+xml" disabled={readingLogo}
                    aria-describedby="vs-logo-help" onChange={chooseLogo} />
                  {readingLogo ? 'Reading image…' : 'Choose file'}
                </label>
              </div>
              {draft.logo && <button className="vs-text-button" type="button" disabled={readingLogo}
                onClick={() => { change('logo', null); setLogoError(''); }}>Remove logo</button>}
              {logoError && <p className="vs-error" role="alert">{logoError}</p>}
            </fieldset>
            <label className="vs-field">
              <span>Parking instructions <small>Optional</small></span>
              <span className="vs-textarea">
                <textarea value={draft.instructions} maxLength={160} rows={2}
                  placeholder="e.g. Keep the loading bay clear."
                  onChange={(event) => change('instructions', event.target.value)} />
                <small aria-hidden="true">{draft.instructions.length} / 160</small>
              </span>
            </label>
          </div>
        )}

        {step === 1 && (
          <div className="vs-fields vs-rules">
            <fieldset>
              <legend className="vs-visually-hidden">Registration hours</legend>
              <Choice name="hoursMode" value={hoursMode} options={[[ 'anytime', 'Any time'], ['weekly', 'Set weekly hours']]}
                onChange={(value) => {
                  setError('');
                  setDraft((previous) => ({
                    ...previous, hoursMode: value, expiry: value === 'anytime' ? 'duration' : previous.expiry,
                  }));
                }} />
            </fieldset>
            {hoursMode === 'weekly' && (
              <VenueScheduleEditor schedule={schedule} error={error} onChange={(value) => change('schedule', value)} />
            )}
            <fieldset>
              <legend>When does a visit end?</legend>
              {hoursMode === 'weekly' ? (
                <Choice name="expiry" value={expiry} options={[['closing', 'At closing time'], ['duration', 'After set hours']]}
                  onChange={(value) => change('expiry', value)} />
              ) : <p className="vs-note">Visits end after your chosen duration (default 4 hours).</p>}
              {(hoursMode === 'anytime' || expiry === 'duration') && (
                <label className="vs-field vs-duration-field">
                  <span>Visit length</span>
                  <select className="vs-select" value={draft.visitDurationHours || 4}
                    onChange={(event) => change('visitDurationHours', Number(event.target.value))}>
                    {durationOptions.map((hours) => (
                      <option key={hours} value={hours}>{hours} hours</option>
                    ))}
                  </select>
                </label>
              )}
            </fieldset>
            <label className="vs-save-details">
              <span>Let attendees save their details for next time
                <small>Saved until the attendee asks us to delete them.</small>
              </span>
              <input type="checkbox" className="vs-switch" checked={draft.allowSavedDetails}
                onChange={(event) => change('allowSavedDetails', event.target.checked)} />
            </label>
            <label className="vs-save-details">
              <span>Let blocked drivers send move requests directly
                <small>Drivers enter the blocking plate without ever seeing phone numbers.</small>
              </span>
              <input type="checkbox" className="vs-switch" checked={draft.allowDriverMoveRequests !== false}
                onChange={(event) => change('allowDriverMoveRequests', event.target.checked)} />
            </label>
            <label className="vs-save-details">
              <span>Send arrival confirmation SMS
                <small>{limits.confirmation_sms
                  ? 'Texts drivers a receipt when they register.'
                  : 'Included in Venue Group.'}</small>
              </span>
              <input type="checkbox" className="vs-switch" disabled={!limits.confirmation_sms}
                checked={Boolean(draft.sendConfirmationSms) && limits.confirmation_sms}
                onChange={(event) => change('sendConfirmationSms', event.target.checked)} />
            </label>
          </div>
        )}

        {step === 2 && (
          <div className="vs-fields">
            <fieldset>
              <legend className="vs-visually-hidden">Parking area setup</legend>
              <Choice name="areaMode" value={areaMode} className="vs-area-options" options={[
                ['areas', 'Yes, use parking areas', 'Drivers scan the QR for the area they parked in.', 3],
                ['venue', 'No', 'One QR code for the whole venue.', 1],
              ]} onChange={(value) => {
                setDraft((previous) => ({
                  ...previous, areaMode: value,
                  areas: value === 'areas' && !previous.areas.length ? [{ id: 1, name: '' }] : previous.areas,
                }));
                setError('');
              }} />
            </fieldset>
            {areaMode === 'areas' && (
              <fieldset>
                <legend>Parking areas</legend>
                <div className="vs-area-list">
                  {draft.areas.map(({ id, name }, index) => (
                    <div className="vs-area-row" key={id}>
                      <input value={name} maxLength={100} aria-label={'Parking area ' + (index + 1)}
                        ref={index === draft.areas.length - 1 ? areaInput : null} placeholder="e.g. Overflow"
                        onFocus={() => setSelectedArea(id)}
                        onChange={(event) => change('areas', draft.areas.map((area) => (
                          area.id === id ? { ...area, name: event.target.value } : area
                        )))} />
                      <button type="button" className="vs-icon-button"
                        aria-label={'Remove ' + (name.trim() || 'parking area ' + (index + 1))}
                        onClick={() => change('areas', draft.areas.filter((area) => area.id !== id))}>
                        <img src={trashIcon} alt="" />
                      </button>
                    </div>
                  ))}
                  <button type="button" className="vs-text-button" onClick={addArea} disabled={atAreaLimit}>
                    <img src={plusIcon} alt="" />Add parking area
                  </button>
                  {atAreaLimit && (
                    <p className="vs-note">
                      {editVenue ? 'Your plan' : planName(draft.packageTier)} includes up to {limits.max_areas} parking areas.
                    </p>
                  )}
                  {!areas.length && <p className="vs-note">Leave this blank to use one poster for the whole venue.</p>}
                </div>
              </fieldset>
            )}
          </div>
        )}

        {step === 3 && (
          <div className="vs-fields vs-summary">
            {editVenue ? (
              <p className="vs-note">Plan: {planName(draft.planTier)}. Contact MoveMate to change your plan.</p>
            ) : (
              <label className="vs-field">
                <span>Package tier <small>{TRIAL_DAYS}-day free trial</small></span>
                <select className="vs-select" value={draft.packageTier || 'starter'}
                  onChange={(event) => change('packageTier', event.target.value)}>
                  {VENUE_PACKAGES.map((pkg) => (
                    <option key={pkg.id} value={pkg.id}>{pkg.name} ({pkg.priceHint})</option>
                  ))}
                </select>
              </label>
            )}
            <div className="vs-field">
              <label htmlFor="vs-sms-template">Move request SMS template</label>
              <span className="vs-textarea">
                <textarea id="vs-sms-template" rows={2} value={draft.smsTemplate ?? ''} maxLength={650}
                  aria-describedby="vs-sms-help"
                  onChange={(event) => change('smsTemplate', event.target.value)} />
              </span>
              <small id="vs-sms-help">Use {'{plate}'} and {'{venue}'} to insert the registration and venue name.</small>
            </div>
            {[
              <>
                <p>{draft.name.trim()}</p>
                {draft.siteName.trim() && <p>{draft.siteName.trim()}</p>}
                {draft.address.trim() && <p>{draft.address.trim()}</p>}
                {draft.instructions.trim() && <p>{draft.instructions.trim()}</p>}
              </>,
              <>
                {hoursMode === 'weekly' ? (
                  <ul className="vs-summary-hours">
                    {openDays.slice().sort((a, b) => (a.day_of_week || 7) - (b.day_of_week || 7)).map((day) => (
                      <li key={day.day_of_week}>
                        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day.day_of_week]} {day.start_time}–{day.end_time}
                        {day.end_time < day.start_time && ' next day'}
                      </li>
                    ))}
                  </ul>
                ) : <p>Drivers can register any time</p>}
                <p>{expiry === 'closing' ? 'Visits end at closing time' : `Visits end ${draft.visitDurationHours || 4} hours after registration`}</p>
                {draft.allowSavedDetails && <p>Attendees can save their details</p>}
                <p>{draft.allowDriverMoveRequests !== false ? 'Blocked drivers can send move requests' : 'Staff-only move requests'}</p>
                {draft.sendConfirmationSms && limits.confirmation_sms && <p>Arrival confirmation SMS enabled</p>}
              </>,
              <div className="vs-area-tiles">
                {areas.length ? areas.map(({ id, name }, index) => (
                  <button type="button" key={id} onClick={() => setSelectedArea(id)}
                    aria-pressed={selectedArea === id || (!areas.some((area) => area.id === selectedArea) && index === 0)}>
                    <img src={qrIcon} alt="" />{name}
                  </button>
                )) : <span><img src={qrIcon} alt="" />Whole venue</span>}
              </div>,
            ].map((content, index) => (
              <section key={steps[index][0]}>
                <div className="vs-summary-heading">
                  <h2>{steps[index][0]}</h2>
                  <button type="button" className="vs-text-button" onClick={() => goTo(index)}
                    aria-label={'Edit ' + steps[index][0].toLowerCase()}>Edit</button>
                </div>
                {content}
              </section>
            ))}
          </div>
        )}
        {step !== 0 && error && <p id="setup-error" className="vs-error" role="alert">{error}</p>}
        </div>
      </form>

      <SetupPreview draft={draft} areas={areas} selectedArea={selectedArea} onSelectArea={setSelectedArea} />

      <footer className="vs-footer">
        {step > 0 && <button type="button" className="vs-secondary vs-back" onClick={() => goTo(step - 1)}>
          <img src={backIcon} alt="" />Back
        </button>}
        <div className="vs-next">
          <button type="submit" form="vs-form" className="vs-primary" disabled={readingLogo || savingVenue}>
            <span key={`${step}-${savingVenue ? 'saving' : 'ready'}`} className="mm-btn-morph">
              <span>{step < 3 ? 'Continue' : editVenue ? (savingVenue ? 'Saving…' : 'Save changes') : 'Publish venue'}</span>
              {step !== 3 && <img src={chevronIcon} alt="" />}
            </span>
          </button>
          {step === 3 && !editVenue && <small>Your registration QR code will be available after you publish.</small>}
        </div>
      </footer>
    </main>
  );
}
