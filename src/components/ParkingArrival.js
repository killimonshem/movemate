import React, { useEffect, useRef, useState } from 'react';
import { parkingRequest, parkingCommunication } from '../parkingApi';
import { formatPhoneNumber, validateUKMobile } from '../utils/vehicleUtils';
import { AnimatedCheckIcon, OtpCodeInput } from './Common';

export const parkingTime = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/London',
});

function formatRemaining(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'Visit time ended';
  const totalMinutes = Math.max(1, Math.ceil(ms / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m remaining`;
  if (hours > 0) return `${hours}h remaining`;
  return `${minutes}m remaining`;
}

function VisitExpiryCard({ expiry }) {
  const startRef = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());
  const endMs = new Date(expiry).getTime();

  useEffect(() => {
    startRef.current = Date.now();
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(interval);
  }, [expiry]);

  const totalSpan = Math.max(60000, endMs - startRef.current);
  const remaining = Math.max(0, endMs - now);
  const progress = Number.isFinite(endMs) ? Math.min(1, Math.max(0, remaining / totalSpan)) : 1;
  const radius = 22;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - progress);

  return (
    <div className="pk-pass-timer">
      <svg className="pk-pass-ring" viewBox="0 0 54 54" aria-hidden="true">
        <circle className="pk-pass-ring-track" cx="27" cy="27" r={radius} fill="none" strokeWidth="4.5" />
        <circle
          className="pk-pass-ring-fill"
          cx="27"
          cy="27"
          r={radius}
          fill="none"
          strokeWidth="4.5"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
        />
      </svg>
      <div className="pk-pass-timer-meta">
        <p>Your visit ends {parkingTime.format(new Date(expiry))} UK time.</p>
        <span className="pk-pass-countdown">{formatRemaining(remaining)}</span>
      </div>
    </div>
  );
}

export default function ParkingArrival({ venueId, areaId, children, renderBlocked }) {
  const [result, setResult] = useState({ loading: true });
  const [expiry, setExpiry] = useState(null);
  const [blockedMode, setBlockedMode] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    parkingRequest('resolve', { venue: venueId, area: areaId }, false).then((location) => {
      if (current) setResult({ location });
    }).catch(() => {
      if (current) setResult({ error: true });
    });
    return () => { current = false; };
  }, [venueId, areaId, attempt]);

  const venue = result.location;
  if (venue && blockedMode && venue.allow_driver_move_requests !== false && renderBlocked) {
    return renderBlocked(venue, () => setBlockedMode(false));
  }
  if (venue?.accepting_registrations && !expiry) {
    return children(venue, setExpiry, () => setBlockedMode(true));
  }

  return (
    <main className="pk-page pk-narrow">
      {expiry ? (
        <section className="pk-arrival-card mm-screen-enter" aria-live="polite">
          <div className="mm-success-badge">
            <AnimatedCheckIcon size={34} />
          </div>
          <h1>Your vehicle is registered</h1>
          <span className="pk-pass-location">{venue.name}{venue.area_name && ' · ' + venue.area_name}</span>
          <VisitExpiryCard expiry={expiry} />
          <p className="pk-muted">Staff can text you if you need to move your vehicle.</p>
          {venue.allow_driver_move_requests !== false && renderBlocked && (
            <button type="button" className="pk-secondary" onClick={() => setBlockedMode(true)}>
              Blocked in by another car?
            </button>
          )}
          <a className="pk-link" href="/parking/privacy">Delete saved vehicle details</a>
        </section>
      ) : result.loading ? (
        <section className="pk-arrival-card mm-screen-enter">
          <div className="pk-skeleton-stack" aria-hidden="true">
            <div className="pk-skeleton-line mm-shimmer-pill" style={{ width: '42%' }} />
            <div className="pk-skeleton-line is-wide mm-shimmer-pill" />
            <div className="pk-skeleton-line is-wide mm-shimmer-pill" />
          </div>
          <p role="status" className="pk-muted">Looking up this parking area…</p>
        </section>
      ) : result.error ? (
        <section className="pk-arrival-card mm-screen-enter">
          <h1>Couldn’t load this parking link</h1>
          <button className="pk-primary" onClick={() => { setResult({ loading: true }); setAttempt(attempt + 1); }}>Try again</button>
        </section>
      ) : !venue ? (
        <section className="pk-arrival-card mm-screen-enter">
          <h1>Parking link unavailable</h1>
          <p>Check the QR code on the sign or ask venue staff for the right link.</p>
        </section>
      ) : (
        <section className="pk-arrival-card mm-screen-enter">
          <h1>Registration is closed</h1>
          <span className="pk-pass-location">{venue.name}{venue.area_name && ' · ' + venue.area_name}</span>
          {venue.next_opening && <p>Registration opens {parkingTime.format(new Date(venue.next_opening))} UK time.</p>}
          <div className="pk-actions">
            <button className="pk-primary" onClick={() => { setResult({ loading: true }); setAttempt(attempt + 1); }}>Check again</button>
            {venue.allow_driver_move_requests !== false && renderBlocked && (
              <button type="button" className="pk-secondary" onClick={() => setBlockedMode(true)}>
                Blocked in? Notify a driver
              </button>
            )}
          </div>
        </section>
      )}
    </main>
  );
}

export function ParkingPrivacy() {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [stage, setStage] = useState('phone');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event) {
    event.preventDefault();
    setError('');
    if (!validateUKMobile(phone)) {
      setError('Enter a valid UK mobile number.');
      return;
    }
    setBusy(true);
    try {
      await parkingCommunication({
        action: stage === 'phone' ? 'deletion-start' : 'deletion-confirm',
        phone: formatPhoneNumber(phone),
        code: stage === 'code' ? code : undefined,
      });
      setStage(stage === 'phone' ? 'code' : 'done');
    } catch (reason) {
      setError(reason.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="pk-page pk-narrow">
      <h1>Delete saved vehicle details</h1>
      {stage === 'done' ? (
        <section className="pk-arrival-card mm-screen-enter">
          <div className="mm-success-badge">
            <AnimatedCheckIcon size={34} />
          </div>
          <p role="status">Your number has been deleted from saved details and from any visit in progress. Venue staff can no longer text you.</p>
        </section>
      ) : (
        <div className="pk-card pk-stack mm-screen-enter" style={{ width: '100%' }}>
          <p>Verify the phone number you used to register. This removes it from saved vehicles and visits in progress at every MoveMate venue.</p>
          <form className="pk-stack" onSubmit={submit}>
            <label>UK mobile number
              <input type="tel" autoComplete="tel" value={phone} readOnly={stage === 'code'} required
                onChange={(event) => setPhone(event.target.value)} />
            </label>
            {stage === 'code' && (
              <div className="pk-stack mm-screen-enter" style={{ gap: '8px' }}>
                <label htmlFor="pk-privacy-otp">Verification code</label>
                <OtpCodeInput
                  id="pk-privacy-otp"
                  value={code}
                  disabled={busy}
                  hasError={Boolean(error)}
                  onChange={(next) => {
                    setCode(next);
                    setError('');
                  }}
                />
              </div>
            )}
            <button className="pk-primary" disabled={busy}>
              {busy ? 'Please wait…' : stage === 'phone' ? 'Text me a verification code' : 'Verify and delete saved details'}
            </button>
            {stage === 'code' && (
              <button className="pk-link" type="button" disabled={busy} onClick={() => { setStage('phone'); setCode(''); setError(''); }}>
                Change number or request another code
              </button>
            )}
            {error && <p role="alert" className="mm-shake">{error}</p>}
          </form>
        </div>
      )}
      <section className="pk-stack" aria-labelledby="pk-privacy-notice">
        <h2 id="pk-privacy-notice">How MoveMate uses your details</h2>
        <ul className="pk-notice-list">
          <li>When you register, we store your number plate, your UK mobile number, the parking area and the time. If the DVLA lookup succeeds, we also store the vehicle’s make, model and colour.</li>
          <li>Your mobile number is only used to text you about this visit, for example if your car needs to move. Venue staff and other drivers never see it.</li>
          <li>Your number is deleted when your visit ends, unless you chose to save your details for future visits at that venue. Saved details are kept until you delete them on this page.</li>
          <li>Plates, vehicle details and visit times are kept for 12 months so the venue can see how its car park is used, then deleted.</li>
          <li>Texts are sent by our SMS provider, Twilio. Vehicle details come from the DVLA Vehicle Enquiry Service.</li>
        </ul>
      </section>
    </main>
  );
}
