import React, { useState, useEffect, useCallback, useRef } from 'react';
import './App.css';
import './AppStyles.css';
import './styles/motion.css';
import { AdminLogin, AdminDashboard } from './AdminDashboard';
import VenueSetup from './components/VenueSetup';
import ParkingDashboard from './components/ParkingDashboard';
import OperatorConsole from './components/OperatorConsole';
import ParkingAttendant from './components/ParkingAttendant';
import ParkingArrival, { ParkingPrivacy } from './components/ParkingArrival';
import { parkingCommunication, parkingRequest, VENUE_PACKAGES } from './parkingApi';
import './components/Parking.css';
import {
  BackButton,
  InputField,
  LockIcon,
  ArrowRightIcon,
  ArrowLeftIcon,
  SearchIcon,
  RefreshIcon,
  SendIcon,
  SettingsIcon,
  CarIcon,
  PhoneIcon,
  VenueIcon,
  VanIcon,
  CheckIcon,
  AnimatedCheckIcon,
  AlertIcon,
  Toast,
  Modal,
} from './components/Common';
import { supabaseUrl, supabaseKey } from './config';
import {
  validateUKReg,
  validateUKMobile,
  formatPhoneNumber,
  formatPhoneDisplay,
  normalizeReg,
  formatVehicleSummary,
  lookupVehicleByReg,
} from './utils/vehicleUtils';

const ADMIN_SESSION_STORAGE_KEY = 'movemate_admin_session';

function readStoredAdminSession() {
  try {
    const raw = window.sessionStorage.getItem(ADMIN_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.token) return null;
    if (parsed.expiresAt && parsed.expiresAt <= Date.now()) {
      window.sessionStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function useVehicleLookup() {
  const [vehicleData, setVehicleData] = useState(null);
  const [vehicleLoading, setVehicleLoading] = useState(false);
  const [vehicleError, setVehicleError] = useState('');
  const debounceRef = useRef(null);
  const abortRef = useRef(null);
  const requestIdRef = useRef(0);

  const cancelPending = useCallback(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, []);

  useEffect(() => () => cancelPending(), [cancelPending]);

  const triggerLookup = useCallback(
    (rawReg) => {
      cancelPending();
      const requestId = ++requestIdRef.current;
      const regClean = normalizeReg(rawReg);

      setVehicleData(null);
      setVehicleError('');
      setVehicleLoading(false);

      if (regClean.length < 4) {
        return;
      }

      debounceRef.current = setTimeout(async () => {
        const controller = new AbortController();
        abortRef.current = controller;
        setVehicleLoading(true);

        try {
          const result = await lookupVehicleByReg(regClean, { signal: controller.signal });
          if (controller.signal.aborted || requestId !== requestIdRef.current) return;

          if (result.status === 'ok') {
            setVehicleData(result.data);
            setVehicleError('');
          } else if (result.status === 'error') {
            setVehicleData(null);
            setVehicleError(result.error);
          }
        } catch (err) {
          if (err?.name === 'AbortError' || requestId !== requestIdRef.current) return;
          setVehicleData(null);
          setVehicleError('Network error or proxy not running');
        } finally {
          if (requestId === requestIdRef.current) {
            setVehicleLoading(false);
          }
        }
      }, 500);
    },
    [cancelPending]
  );

  return { vehicleData, vehicleLoading, vehicleError, triggerLookup };
}

// Home Screen Component
const HomeScreen = ({ onNavigate }) => {
  const [selectedPkg, setSelectedPkg] = useState(
    () => VENUE_PACKAGES.find((item) => item.featured)?.id || VENUE_PACKAGES[0]?.id
  );

  return (
    <div className="mm-hub">
      <header className="mm-hub-nav">
        <a href="/" className="mm-hub-brand">MoveMate</a>
        <nav className="mm-hub-links" aria-label="Primary navigation">
          <a className="home-admin-button" href="/admin/setup">Set up a venue</a>
          <a className="home-admin-button" href="/admin/venues">Venue portal</a>
          <a className="home-admin-button" href="/parking/privacy">Privacy</a>
          <button
            type="button"
            onClick={() => onNavigate('admin-entry')}
            className="home-admin-button"
            title="Admin Dashboard"
          >
            <LockIcon />
            <span>Admin</span>
          </button>
        </nav>
      </header>

      <main className="mm-hub-main">
        <section className="mm-hub-hero mm-screen-enter">
          <div className="mm-hub-hero-copy">
            <span className="mm-hub-pill">QR Parking &amp; Move-Request Service</span>
            <h1 className="home-title">Keep every car park moving without barriers or apps</h1>
            <p className="home-subtitle">
              Drivers scan a QR poster and leave a number. When a car needs to move, staff or the blocked driver send a text, and nobody sees anyone else’s phone number. Numbers are deleted when the visit ends.
            </p>
            <div className="mm-hub-cta-row">
              <a className="button-primary mm-hub-link-btn" href="/admin/setup">
                <span>Set up your venue</span>
                <ArrowRightIcon />
              </a>
              <a className="button-secondary mm-hub-link-btn" href="/admin/venues">
                <span>Manage existing venue</span>
                <ArrowRightIcon />
              </a>
            </div>
          </div>

          <div className="mm-driver-card">
            <h2>Arriving at a MoveMate venue?</h2>
            <p>Validate your vehicle in seconds or notify a blocking car without sharing phone numbers.</p>
            <button
              type="button"
              className="button-primary"
              onClick={() => onNavigate('driver-welcome')}
            >
              <span>Register My Vehicle</span>
              <ArrowRightIcon />
            </button>

            <button
              type="button"
              className="button-secondary"
              onClick={() => onNavigate('blocked-welcome')}
            >
              <span>I've Been Blocked In</span>
              <ArrowRightIcon />
            </button>
          </div>
        </section>

        <section className="mm-hub-section" aria-label="How MoveMate works">
          <div className="mm-hub-section-head">
            <h2>Built to deploy at your venue today</h2>
            <p>Zero ANPR hardware, zero driver app downloads, and automatic contact deletion when visits end.</p>
          </div>
          <div className="mm-steps-grid">
            <article className="mm-info-card">
              <span className="mm-step-num">1</span>
              <h3>Print area QR posters</h3>
              <p>Set opening hours and visit length, then print A4 or A5 posters for the whole venue or for each car park.</p>
            </article>
            <article className="mm-info-card">
              <span className="mm-step-num">2</span>
              <h3>Drivers scan &amp; verify</h3>
              <p>Drivers enter their plate and UK mobile number. A DVLA lookup adds make and colour so staff can find the car.</p>
            </article>
            <article className="mm-info-card">
              <span className="mm-step-num">3</span>
              <h3>Private SMS move alerts</h3>
              <p>Staff or blocked drivers send a move request by text. Numbers are deleted automatically when the visit ends.</p>
            </article>
          </div>
        </section>

        <section className="mm-hub-section" aria-label="Venue packages">
          <div className="mm-hub-section-head">
            <h2>Packages ready for every venue</h2>
            <p>Every plan starts with a 14-day free trial. Manage all your sites, areas and staff from one portal.</p>
          </div>
          <div className="mm-packages-grid">
            {VENUE_PACKAGES.map((pkg) => {
              const isSelected = selectedPkg === pkg.id;
              return (
                <article
                  key={pkg.id}
                  className={
                    'mm-package-card' +
                    (pkg.featured ? ' mm-package-featured' : '') +
                    (isSelected ? ' mm-package-selected' : '')
                  }
                  onMouseEnter={() => setSelectedPkg(pkg.id)}
                  onFocus={() => setSelectedPkg(pkg.id)}
                  onClick={() => setSelectedPkg(pkg.id)}
                >
                  <div className="mm-package-top">
                    <div>
                      <h3>{pkg.name}</h3>
                      {pkg.featured && <span className="mm-package-badge">Most popular</span>}
                    </div>
                    <span className="mm-package-price">{pkg.priceHint}</span>
                  </div>
                  <p className="mm-package-tagline">{pkg.tagline}</p>
                  <ul className="mm-package-list">
                    {pkg.highlights.map((item) => <li key={item}>{item}</li>)}
                  </ul>
                  <a
                    className={isSelected ? 'button-primary mm-hub-link-btn' : 'button-secondary mm-hub-link-btn'}
                    href={`/admin/setup?plan=${pkg.id}`}
                  >
                    <span>Start with {pkg.name}</span>
                    <ArrowRightIcon />
                  </a>
                </article>
              );
            })}
          </div>
        </section>
      </main>
    </div>
  );
};

const VehiclePlateLookupSlot = ({ regLength, vehicleLoading, vehicleSummary, vehicleError }) => (
  <div className="mm-vehicle-slot">
    {vehicleLoading ? (
      <span className="mm-vehicle-pill is-scanning mm-shimmer-pill" aria-live="polite">
        <span className="spinner" />
        <span>Looking up...</span>
      </span>
    ) : vehicleSummary && regLength >= 4 ? (
      <span className="mm-vehicle-pill is-found" aria-live="polite">
        <AnimatedCheckIcon size={15} />
        <span className="vehicle-lookup-info">{vehicleSummary}</span>
      </span>
    ) : vehicleError && regLength >= 4 ? (
      <span className="mm-vehicle-pill is-error" aria-live="polite">
        <AlertIcon />
        <span className="vehicle-lookup-error">{vehicleError}</span>
      </span>
    ) : (
      <span className="mm-vehicle-hint">DVLA vehicle check runs automatically as you type</span>
    )}
  </div>
);

// Welcome Screen Component
const WelcomeScreen = ({ onStart, onBack, title, description, buttonText = 'Get Started' }) => (
  <div className="container">
    <div className="header">
      <BackButton onClick={onBack} />
    </div>
    <div className="content-wrapper mm-screen-enter">
      <h1 className="heading">{title}</h1>
      <p className="subheading">{description}</p>

      <button type="button" className="button-primary" onClick={onStart}>
        <span>{buttonText}</span>
        <ArrowRightIcon />
      </button>
    </div>
  </div>
);

// Details Confirmation Screen Component
const DetailsConfirmationScreen = ({ details, loading = false, venueFlow = false, onConfirm, onEdit, onBack }) => (
  <div className={`container${venueFlow ? ' mm-venue-flow' : ''}`}>
    <div className="content-wrapper">
      <div
        className="details-confirmation-card"
        tabIndex={0}
        aria-labelledby="details-confirmation-heading"
      >
        <div className="mm-sheet-handle" aria-hidden="true" />
        <div className="header-row">
          <button
            className="close-button"
            onClick={onBack}
            title="Close"
            aria-label="Close"
            type="button"
            disabled={loading}
          >
            <svg width="24" height="24" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
        <h1 className="heading" id="details-confirmation-heading" style={{ marginTop: 0 }}>
          Are your details correct?
        </h1>
        <p className="subheading">
          Please confirm your details before we register your vehicle
        </p>
        <div className="detail-row">
          <div className="detail-label">
            <VanIcon />
            <span>Registration</span>
          </div>
          <div className="detail-value">
            <span className="mm-confirm-plate-chip">{details.reg}</span>
          </div>
        </div>
        <div className="detail-row">
          <div className="detail-label">
            <PhoneIcon />
            <span>Number</span>
          </div>
          <div className="detail-value">{details.phone}</div>
        </div>
        <div className="detail-row">
          <div className="detail-label">
            <VenueIcon />
            <span>Venue</span>
          </div>
          <div className="detail-value detail-value-venue">{details.venue}</div>
        </div>
        <div className="confirmation-actions">
          <button
            className="button-secondary"
            onClick={onEdit}
            type="button"
            disabled={loading}
          >
            <ArrowLeftIcon />
            <span>No, let me edit</span>
          </button>
          <button
            className="button-primary"
            onClick={onConfirm}
            type="button"
            disabled={loading}
          >
            <span key={loading ? 'registering' : 'confirm'} className="mm-btn-morph">
              {loading ? (
                <>
                  <span>Registering your vehicle…</span>
                  <div className="loading-spinner" />
                </>
              ) : (
                <>
                  <span>Yes, they're correct</span>
                  <ArrowRightIcon />
                </>
              )}
            </span>
          </button>
        </div>
      </div>
    </div>
  </div>
);

// Driver Registration Component
const DriverRegistration = ({ onComplete, onBack, parkingVenue, onBlockedDriver }) => {
  const [reg, setReg] = useState('');
  const [phone, setPhone] = useState('');
  const [selectedVenue, setSelectedVenue] = useState(parkingVenue?.id || '');
  const [venues, setVenues] = useState([]);
  const [loadingVenues, setLoadingVenues] = useState(true);
  const [venuesError, setVenuesError] = useState('');
  const [consent, setConsent] = useState(false);
  const [saveDetails, setSaveDetails] = useState(false);
  const [errors, setErrors] = useState({});
  const [loading, setLoading] = useState(false);
  const [validFields, setValidFields] = useState({});
  const [showConfirmation, setShowConfirmation] = useState(false);

  const { vehicleData, vehicleLoading, vehicleError, triggerLookup } = useVehicleLookup();

  const fetchVenues = useCallback(async () => {
    setLoadingVenues(true);
    setVenuesError('');
    try {
      const response = await fetch(`${supabaseUrl}/functions/v1/fetch-venues`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
        },
      });

      if (!response.ok) throw new Error('Failed to fetch venues');

      const { data } = await response.json();
      setVenues(data || []);
    } catch (error) {
      console.error('Error fetching venues:', error);
      setVenuesError('Unable to load venues. Please retry.');
    } finally {
      setLoadingVenues(false);
    }
  }, []);

  useEffect(() => {
    if (!parkingVenue) fetchVenues();
  }, [fetchVenues, parkingVenue]);

  const validateField = (field, value) => {
    if (field === 'reg') {
      return validateUKReg(value);
    }
    if (field === 'phone') {
      return validateUKMobile(value);
    }
    if (field === 'venue') {
      return Boolean(value && value !== '');
    }
    return false;
  };

  const handleChange = (field, value) => {
    if (field === 'reg') {
      const upper = value.toUpperCase();
      setReg(upper);
      triggerLookup(upper);
    } else if (field === 'phone') {
      setPhone(value);
    } else if (field === 'venue') {
      setSelectedVenue(value);
    }

    setErrors((prev) => ({ ...prev, [field]: '', submit: '' }));
    setValidFields((prev) => ({
      ...prev,
      [field]: Boolean(value && validateField(field, value)),
    }));
  };

  const handleSubmit = (e) => {
    if (e) e.preventDefault();
    const newErrors = {};

    if (!validateUKReg(reg)) {
      newErrors.reg = 'Please enter a valid UK registration number';
    }

    if (!validateUKMobile(phone)) {
      newErrors.phone = 'Please enter a valid UK mobile number';
    }

    if (!selectedVenue) {
      newErrors.venue = 'Please select a venue';
    }

    if (!consent) {
      newErrors.consent = 'You must consent to data storage';
    }

    if (Object.keys(newErrors).length > 0) {
      setErrors(newErrors);
      return;
    }

    setShowConfirmation(true);
  };

  const handleConfirmSubmit = async () => {
    if (loading) return;
    setLoading(true);
    setErrors({});
    try {
      if (parkingVenue) {
        const expiry = await parkingRequest('register', {
          venue: parkingVenue.id,
          area: parkingVenue.area_id,
          plate: normalizeReg(reg),
          phone: formatPhoneNumber(phone),
          consent,
          save: saveDetails,
          vehicleData: vehicleData || null,
        }, false);
        onComplete(expiry);
        return;
      }
      const response = await fetch(`${supabaseUrl}/functions/v1/register-vehicle`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          reg: normalizeReg(reg),
          phone: formatPhoneNumber(phone),
          venue_id: selectedVenue,
          vehicle_data: vehicleData,
        }),
      });

      if (response.status === 409) {
        setErrors({ reg: 'This vehicle is already registered today.' });
        setShowConfirmation(false);
        return;
      }

      const rawText = await response.text();
      let payload = {};
      if (rawText) {
        try {
          payload = JSON.parse(rawText);
        } catch {
          payload = {};
        }
      }

      if (!response.ok) {
        throw new Error(payload.error || 'Registration failed');
      }

      onComplete(Boolean(payload.smsSent));
    } catch (error) {
      if (parkingVenue) {
        setErrors(error.status === 409 ? { reg: error.message } : { submit: error.message });
      } else {
        console.error('Error registering vehicle:', error);
        setErrors({ submit: 'Oops! Something went wrong. Mind giving it another try?' });
      }
      setShowConfirmation(false);
    } finally {
      setLoading(false);
    }
  };

  const handleEditDetails = () => {
    if (loading) return;
    setShowConfirmation(false);
  };

  if (showConfirmation) {
    const selectedVenueObj = venues.find((v) => String(v.id) === String(selectedVenue));
    const details = {
      reg: normalizeReg(reg),
      phone: formatPhoneDisplay(phone),
      venue: parkingVenue ? [parkingVenue.name, parkingVenue.area_name].filter(Boolean).join(' · ') : selectedVenueObj?.name || 'Unknown',
    };

    return (
      <DetailsConfirmationScreen
        details={details}
        loading={loading}
        venueFlow={Boolean(parkingVenue)}
        onConfirm={handleConfirmSubmit}
        onEdit={handleEditDetails}
        onBack={handleEditDetails}
      />
    );
  }

  const vehicleSummary = formatVehicleSummary(vehicleData);
  const regLength = normalizeReg(reg).length;

  return (
    <div className={`container${parkingVenue ? ' mm-venue-flow' : ''}`}>
      <div className="header">
        <BackButton onClick={onBack} />
      </div>
      <div className="content-wrapper">
        <div className={`mm-screen-enter${parkingVenue ? ' mm-venue-card' : ''}`} style={{ width: '100%' }}>
          {parkingVenue ? (
            <>
              {parkingVenue.logo_url && <img className="pk-driver-logo" src={parkingVenue.logo_url} alt="" />}
              <h1 className="heading">{parkingVenue.name}</h1>
              <p className="pk-driver-location">{[parkingVenue.site_name, parkingVenue.area_name, parkingVenue.address].filter(Boolean).join(' · ')}</p>
              {parkingVenue.instructions && <p className="pk-driver-location">{parkingVenue.instructions}</p>}
              <p className="subheading">Register your vehicle so staff can reach you if you need to move it.</p>
            </>
          ) : (
            <>
              <h1 className="heading">Let's Get You Registered!</h1>
              <p className="subheading">
                Just need a couple of quick details so we can reach you if someone needs to get out
              </p>
            </>
          )}

          <form onSubmit={handleSubmit} noValidate>
            <div className="vehicle-field-group">
              <InputField
                id="driver-reg-input"
                label="What's your vehicle registration?"
                icon={CarIcon}
                leftAdornment={<span className="mm-uk-band" aria-hidden="true">UK</span>}
                wrapperClassName="mm-plate-wrapper"
                inputClassName="mm-plate-input"
                autoCapitalize="characters"
                autoComplete="off"
                value={reg}
                onChange={(e) => handleChange('reg', e.target.value)}
                placeholder="AB12 CDE"
                error={errors.reg}
                success={validFields.reg}
              />
              <VehiclePlateLookupSlot
                regLength={regLength}
                vehicleLoading={vehicleLoading}
                vehicleSummary={vehicleSummary}
                vehicleError={vehicleError}
              />
            </div>

          <InputField
            id="driver-phone-input"
            label="Your mobile number"
            icon={PhoneIcon}
            value={phone}
            onChange={(e) => handleChange('phone', e.target.value)}
            placeholder="07123 456789"
            type="tel"
            error={errors.phone}
            success={validFields.phone}
            maxLength={15}
          />

          {!parkingVenue && <div className="input-container">
            <label className="label" htmlFor="venue-select">
              Select your venue
            </label>
            <div className="input-wrapper">
              <VenueIcon className="input-icon" />
              <select
                id="venue-select"
                className={`input ${errors.venue ? 'input-error' : validFields.venue ? 'input-success' : ''}`}
                value={selectedVenue}
                onChange={(e) => handleChange('venue', e.target.value)}
                disabled={loadingVenues || Boolean(venuesError)}
              >
                <option value="">{loadingVenues ? 'Loading venues...' : 'Choose a venue...'}</option>
                {venues.map((venue) => (
                  <option key={venue.id} value={String(venue.id)}>
                    {venue.name}
                  </option>
                ))}
              </select>
            </div>
            {venuesError && (
              <div className="error-message" role="alert" aria-live="assertive">
                <AlertIcon />
                <span>{venuesError}</span>
                <button type="button" className="inline-retry-button" onClick={fetchVenues}>
                  Retry
                </button>
              </div>
            )}
            {errors.venue && (
              <div className="error-message" role="alert" aria-live="assertive">
                <AlertIcon />
                <span>{errors.venue}</span>
              </div>
            )}
          </div>}

          <div className="checkbox-container">
            <input
              id="registration-consent"
              type="checkbox"
              checked={consent}
              onChange={(e) => {
                setConsent(e.target.checked);
                setErrors((prev) => ({ ...prev, consent: '' }));
              }}
              className="checkbox"
            />
            <label htmlFor="registration-consent" className="checkbox-label">
              {parkingVenue
                ? 'Use my phone number to contact me about this visit. It is removed after the visit ends.'
                : "Yes, use my details for today's parking validation (deleted automatically after today)"}
            </label>
          </div>

          {parkingVenue?.allow_saved_details && (
            <>
              <div className="checkbox-container">
                <input id="registration-save" type="checkbox" className="checkbox" checked={saveDetails}
                  onChange={(event) => setSaveDetails(event.target.checked)} />
                <label className="checkbox-label" htmlFor="registration-save">
                  Save my vehicle and phone number for future visits. They will be kept until I request deletion.
                </label>
              </div>
              <p className="pk-driver-privacy"><a href="/parking/privacy">Delete saved vehicle details</a></p>
            </>
          )}

          {errors.consent && (
            <div className="error-message" role="alert" aria-live="assertive">
              <AlertIcon />
              <span>{errors.consent}</span>
            </div>
          )}

          {errors.submit && (
            <div className="error-container">
              <div className="error-message" role="alert" aria-live="assertive" style={{ marginTop: 0, marginBottom: 0 }}>
                <AlertIcon />
                <span>{errors.submit}</span>
              </div>
            </div>
          )}

          <button type="submit" className="button-primary">
            <span>Register my vehicle</span>
            <ArrowRightIcon />
          </button>

          {parkingVenue && parkingVenue.allow_driver_move_requests !== false && onBlockedDriver && (
            <p className="pk-driver-blocked-link">
              <button type="button" onClick={onBlockedDriver}>
                Blocked in by another vehicle? Notify the driver
              </button>
            </p>
          )}
        </form>
        </div>
      </div>
    </div>
  );
};

// Success Screen Component
const SuccessScreen = ({ onFinish, title, message, venueFlow = false }) => (
  <div className={`container${venueFlow ? ' mm-venue-flow' : ''}`}>
    <div className="content-wrapper">
      <div className={`mm-screen-enter${venueFlow ? ' mm-venue-card' : ''}`} style={{ width: '100%' }}>
        <div className="success-container">
          <div className="mm-success-badge">
            <AnimatedCheckIcon size={36} />
          </div>
          <h1 className="heading">{title}</h1>
          <p className="subheading">{message}</p>
        </div>

        <button type="button" className="button-primary" onClick={onFinish}>
          <span>Perfect!</span>
          <CheckIcon />
        </button>
      </div>
    </div>
  </div>
);

// Blocked Driver Input Component
const BlockedDriverInput = ({ onComplete, onBack, parkingVenue }) => {
  const [reg, setReg] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const { vehicleData, vehicleLoading, vehicleError, triggerLookup } = useVehicleLookup();

  const handleRegChange = (value) => {
    const upper = value.toUpperCase();
    setReg(upper);
    setError('');
    triggerLookup(upper);
  };

  const handleSubmit = async (e) => {
    if (e) e.preventDefault();
    if (loading) return;

    if (!validateUKReg(reg)) {
      setError('Please enter a valid UK registration number.');
      return;
    }

    setLoading(true);
    setError('');
    try {
      if (parkingVenue) {
        await parkingCommunication({
          action: 'driver-move',
          venue: parkingVenue.id,
          plate: normalizeReg(reg),
        });
        onComplete();
        return;
      }

      const response = await fetch(`${supabaseUrl}/functions/v1/send-notification`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${supabaseKey}`,
        },
        body: JSON.stringify({
          blockedReg: normalizeReg(reg),
        }),
      });

      const rawText = await response.text();
      let payload = {};
      if (rawText) {
        try {
          payload = JSON.parse(rawText);
        } catch {
          payload = {};
        }
      }

      if (!response.ok) {
        setError(
          payload.error ||
            'We couldn’t send the notification right now. Please try again or ask someone for assistance.'
        );
        return;
      }

      onComplete();
    } catch (err) {
      console.error('Error sending notification:', err);
      setError(
        parkingVenue
          ? err.message || 'We couldn’t notify that driver right now. Please ask venue staff for help.'
          : 'We couldn’t send the notification right now. Please try again or ask someone for assistance.'
      );
    } finally {
      setLoading(false);
    }
  };

  const vehicleSummary = formatVehicleSummary(vehicleData);
  const regLength = normalizeReg(reg).length;

  return (
    <div className={`container${parkingVenue ? ' mm-venue-flow' : ''}`}>
      <div className="header">
        <BackButton onClick={onBack} disabled={loading} />
      </div>
      <div className="content-wrapper">
        <div className={`mm-screen-enter${parkingVenue ? ' mm-venue-card' : ''}`} style={{ width: '100%' }}>
          {parkingVenue && (
            <>
              {parkingVenue.logo_url && <img className="pk-driver-logo" src={parkingVenue.logo_url} alt="" />}
              <p className="pk-driver-location">{[parkingVenue.name, parkingVenue.site_name, parkingVenue.area_name].filter(Boolean).join(' · ')}</p>
            </>
          )}
          <h1 className="heading">Oh no! Blocked in?</h1>
          <p className="subheading">
            {parkingVenue
              ? 'Enter the registration of the vehicle blocking you and we’ll text the driver immediately.'
              : "Don't worry – we've got you covered! Just tell us which car is blocking you and we'll get them moving."}
          </p>

          <form onSubmit={handleSubmit} noValidate>
            <div className="vehicle-field-group">
              <InputField
                id="blocked-reg-input"
                label="What is the registration of the car that is blocking you?"
                icon={CarIcon}
                leftAdornment={<span className="mm-uk-band" aria-hidden="true">UK</span>}
                wrapperClassName="mm-plate-wrapper"
                inputClassName="mm-plate-input"
                autoCapitalize="characters"
                autoComplete="off"
                value={reg}
                onChange={(e) => handleRegChange(e.target.value)}
                placeholder="AB12 CDE"
                error={error}
              />
              <VehiclePlateLookupSlot
                regLength={regLength}
                vehicleLoading={vehicleLoading}
                vehicleSummary={vehicleSummary}
                vehicleError={vehicleError}
              />
            </div>

            <button type="submit" className="button-primary" disabled={loading}>
              <span key={loading ? 'sending' : 'idle'} className="mm-btn-morph">
                {loading ? (
                  <>
                    <span>Sending notification...</span>
                    <div className="loading-spinner" />
                  </>
                ) : (
                  <>
                    <span>Send notification</span>
                    <ArrowRightIcon />
                  </>
                )}
              </span>
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};

const VenueBlockedFlow = ({ venue, onBack }) => {
  const [sent, setSent] = useState(false);
  if (sent) {
    return (
      <SuccessScreen
        venueFlow
        title="Help is on the way!"
        message="We’ve sent an SMS to the driver. They should be moving their vehicle shortly."
        onFinish={onBack}
      />
    );
  }
  return <BlockedDriverInput parkingVenue={venue} onComplete={() => setSent(true)} onBack={onBack} />;
};

// Main App Component
const App = () => {
  const [view, setView] = useState('home');
  const [registrationSmsSent, setRegistrationSmsSent] = useState(true);
  const [adminSession, setAdminSession] = useState(() => readStoredAdminSession());
  const [adminNotice, setAdminNotice] = useState('');

  const handleNavigate = useCallback(
    (target) => {
      if (target === 'admin-entry') {
        setAdminNotice('');
        setView(adminSession?.token ? 'admin' : 'admin-login');
      } else {
        setView(target);
      }
    },
    [adminSession]
  );

  const handleAdminLogin = useCallback((session) => {
    setAdminSession(session);
    setAdminNotice('');
    try {
      window.sessionStorage.setItem(ADMIN_SESSION_STORAGE_KEY, JSON.stringify(session));
    } catch {
      // Ignore storage errors
    }
    setView('admin');
  }, []);

  const handleAdminLogout = useCallback(() => {
    setAdminSession(null);
    setAdminNotice('');
    try {
      window.sessionStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    setView('home');
  }, []);

  const handleSessionExpired = useCallback((reason) => {
    setAdminSession(null);
    setAdminNotice(reason || 'Session expired. Please log in again.');
    try {
      window.sessionStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    setView('admin-login');
  }, []);

  const renderView = () => {
    switch (view) {
      case 'home':
        return <HomeScreen onNavigate={handleNavigate} />;

      case 'driver-welcome':
        return (
          <WelcomeScreen
            title="Hello!"
            description="Thank you for joining us today! Let’s get your car registered so we can give you a polite nudge if someone needs to leave."
            onStart={() => setView('driver-register')}
            onBack={() => setView('home')}
            buttonText="Let’s do this!"
          />
        );

      case 'driver-register':
        return (
          <DriverRegistration
            onComplete={(smsSent) => {
              setRegistrationSmsSent(smsSent);
              setView('driver-confirm');
            }}
            onBack={() => setView('driver-welcome')}
          />
        );

      case 'driver-confirm':
        return (
          <SuccessScreen
            title="You’re all set!"
            message={
              registrationSmsSent
                ? 'Your vehicle is now registered and you should have received a confirmation text. If someone needs to leave, we’ll give you a polite heads up. Thank you for helping keep our parking running smoothly!'
                : 'Your vehicle is now registered. If someone needs to leave, we’ll notify you right away. Thank you for helping keep our parking running smoothly!'
            }
            onFinish={() => setView('home')}
          />
        );

      case 'blocked-welcome':
        return (
          <WelcomeScreen
            title="Stuck behind someone?"
            description="We’ve all been there! No worries – just let us know which car is blocking you and we’ll get them moving."
            onStart={() => setView('blocked-input')}
            onBack={() => setView('home')}
            buttonText="Get me out!"
          />
        );

      case 'blocked-input':
        return (
          <BlockedDriverInput
            onComplete={() => setView('blocked-confirm')}
            onBack={() => setView('blocked-welcome')}
          />
        );

      case 'blocked-confirm':
        return (
          <SuccessScreen
            title="Help is on the way!"
            message="We’ve sent a polite message to the driver. They should be moving their car shortly. Thank you for your patience!"
            onFinish={() => setView('home')}
          />
        );

      case 'admin-login':
        return (
          <AdminLogin
            onLogin={handleAdminLogin}
            onBack={() => setView('home')}
            initialError={adminNotice}
          />
        );

      case 'admin':
        return adminSession?.token ? (
          <AdminDashboard
            adminToken={adminSession.token}
            onBack={() => setView('home')}
            onLogout={handleAdminLogout}
            onSessionExpired={handleSessionExpired}
          />
        ) : (
          <AdminLogin
            onLogin={handleAdminLogin}
            onBack={() => setView('home')}
            initialError={adminNotice}
          />
        );

      default:
        return <HomeScreen onNavigate={handleNavigate} />;
    }
  };

  const pathname = window.location.pathname.replace(/\/$/, '');
  if (pathname === '/admin/setup') return <VenueSetup />;
  if (pathname === '/admin/venues') return <ParkingDashboard />;
  if (pathname === '/attendant') return <ParkingAttendant />;
  if (pathname === '/operator') return <OperatorConsole />;
  if (pathname === '/parking/privacy') return <ParkingPrivacy />;
  if (pathname.startsWith('/park/')) {
    const parts = pathname.split('/').slice(2);
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if (parts.length > 2 || !parts.every((part) => uuid.test(part))) {
      return <main className="pk-page pk-narrow"><h1>Parking link unavailable</h1><p>Check the QR code or ask venue staff for the registration link.</p></main>;
    }
    return (
      <ParkingArrival
        venueId={parts[0]}
        areaId={parts[1] || null}
        renderBlocked={(venue, closeBlocked) => (
          <VenueBlockedFlow venue={venue} onBack={closeBlocked} />
        )}
      >
        {(venue, setExpiry, openBlocked) => (
          <DriverRegistration
            parkingVenue={venue}
            onComplete={setExpiry}
            onBack={() => window.location.assign('/')}
            onBlockedDriver={openBlocked}
          />
        )}
      </ParkingArrival>
    );
  }

  return <>{renderView()}</>;
};

export {
  BackButton,
  InputField,
  LockIcon,
  ArrowRightIcon,
  SearchIcon,
  RefreshIcon,
  SendIcon,
  SettingsIcon,
  CarIcon,
  AlertIcon,
  Toast,
  Modal,
};

export default App;