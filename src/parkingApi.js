import { useEffect, useState } from 'react';

const authUrl = process.env.REACT_APP_NEON_AUTH_URL;
const apiUrl = process.env.REACT_APP_PARKING_API_URL;
let client;

// Plan limits mirror public.parking_plan_limits() in neon/migrations/003_production_hardening.sql.
// The server enforces them; the UI uses them to explain what each plan includes.
export const PLAN_LIMITS = {
  starter: {
    max_areas: 3, max_staff: 2, analytics_days: 30, csv_export: false, special_events: false,
    driver_moves: true, bulk_messages: false, confirmation_sms: false,
  },
  venue: {
    max_areas: 100, max_staff: 25, analytics_days: 90, csv_export: true, special_events: true,
    driver_moves: true, bulk_messages: true, confirmation_sms: false,
  },
  group: {
    max_areas: 100, max_staff: 200, analytics_days: 90, csv_export: true, special_events: true,
    driver_moves: true, bulk_messages: true, confirmation_sms: true,
  },
};

export const TRIAL_DAYS = 14;

export const VENUE_PACKAGES = [
  {
    id: 'starter',
    name: 'Starter Site',
    tagline: 'For pubs, clinics, churches and single car parks',
    priceHint: '£29 / month',
    highlights: [
      'Whole-venue QR or up to 3 parking areas',
      'Staff move requests and blocked-driver alerts by SMS',
      'Weekly opening hours, saved regulars and automatic number deletion',
      'Owner plus 2 staff accounts, 30 days of analytics',
    ],
  },
  {
    id: 'venue',
    name: 'Pro Venue',
    tagline: 'For event spaces, hotels, gyms and stadiums',
    priceHint: '£69 / month',
    featured: true,
    highlights: [
      'Everything in Starter, with up to 100 parking areas',
      'Special event hours and closures',
      'Message every active driver at once',
      'Up to 25 staff, 90 days of analytics and CSV export',
    ],
  },
  {
    id: 'group',
    name: 'Venue Group',
    tagline: 'For hospitality groups, councils and multi-site estates',
    priceHint: 'Custom quote',
    highlights: [
      'Everything in Pro Venue, for each of your sites',
      'Optional arrival confirmation texts',
      'Up to 200 staff accounts per venue',
      'Assisted rollout and printable signage pack',
    ],
  },
];

export function planName(tier) {
  return (VENUE_PACKAGES.find((item) => item.id === tier) || VENUE_PACKAGES[0]).name;
}

async function authClient() {
  if (!authUrl) throw new Error('Venue sign-in has not been configured.');
  if (!client) {
    client = import('@neon/neon-js/auth').then(({ createAuthClient }) => createAuthClient(authUrl));
  }
  return client;
}

async function getSession() {
  const { data, error } = await (await authClient()).getSession();
  if (error) throw new Error(error.message || 'Could not check your session.');
  return data?.session && data?.user ? { token: data.session.token, user: data.user } : null;
}

export function useParkingSession() {
  const [auth, setAuth] = useState({ loading: true, session: null });
  useEffect(() => {
    let active = true;
    if (!authUrl) {
      setAuth({ loading: false, session: null });
      return undefined;
    }
    const refresh = () => getSession().then(
      (session) => { if (active) setAuth({ session, loading: false }); },
      () => { if (active) setAuth({ loading: false, session: null, error: 'Could not check your account. Try signing in again.' }); },
    );
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, []);
  return auth;
}

export async function sendParkingSignIn(email, redirectPath) {
  const { error } = await (await authClient()).signIn.magicLink({
    email, callbackURL: new URL(redirectPath, window.location.origin).href,
  });
  if (error) throw new Error(error.message);
}

export async function signInParkingWithPassword(email, password) {
  const { error } = await (await authClient()).signIn.email({ email, password });
  if (error) throw new Error(error.message || 'Email or password is wrong.');
}

// Sends a link to set or reset a password. Works for accounts that have only used sign-in links.
export async function requestParkingPasswordReset(email, redirectPath) {
  const client = await authClient();
  const request = client.requestPasswordReset || client.forgetPassword;
  const { error } = await request({ email, redirectTo: new URL(redirectPath, window.location.origin).href });
  if (error) throw new Error(error.message);
}

export async function resetParkingPassword(token, newPassword) {
  const { error } = await (await authClient()).resetPassword({ token, newPassword });
  if (error) throw new Error(error.message || 'This link has expired. Request a new one.');
}

export async function signOutParking() {
  try {
    const { error } = await (await authClient()).signOut();
    if (error) throw error;
    window.location.reload();
  } catch {
    throw new Error('Could not sign out. Try again.');
  }
}

export async function parkingRequest(action, values = {}, authenticated = true) {
  if (!apiUrl) throw new Error('The parking service has not been configured.');
  const headers = { 'Content-Type': 'application/json' };
  if (authenticated) {
    const session = await getSession();
    if (!session?.token) throw new Error('Sign in to continue.');
    headers.Authorization = 'Bearer ' + session.token;
  }
  const response = await fetch(apiUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...values, action }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(result?.error || 'Could not complete the request. Try again.'), {
    code: result?.code, status: response.status,
  });
  return result;
}

export function parkingLink(venue, area) {
  const id = '/park/' + venue + (area ? '/' + area : '');
  return new URL(id, process.env.REACT_APP_PARKING_PUBLIC_URL || window.location.origin).href;
}

export function screenFeedUrl(token, format) {
  if (!apiUrl || !token) return '';
  const url = new URL(apiUrl);
  url.pathname = url.pathname.replace(/\/$/, '') + '/screen-feed';
  url.searchParams.set('t', token);
  if (format) url.searchParams.set('format', format);
  return url.href;
}

const authenticatedCommunicationActions = new Set(['invite', 'move', 'move-saved', 'bulk-move']);

export function parkingCommunication({ action, ...values }) {
  return parkingRequest(action, values, authenticatedCommunicationActions.has(action));
}

export function saveParkingVenue(draftId, venueId, draft) {
  return parkingRequest(venueId ? 'save-venue' : 'publish', {
    draftId,
    venue: venueId,
    settings: {
      name: draft.name.trim(),
      site_name: draft.siteName.trim(),
      address: draft.address.trim(),
      instructions: draft.instructions.trim(),
      logo_url: draft.logo?.url || null,
      weekly_hours: draft.hoursMode === 'weekly' ? draft.schedule.filter((day) => day.is_active) : null,
      visit_expiry: draft.expiry,
      visit_duration_hours: Number(draft.visitDurationHours) || 4,
      allow_saved_details: Boolean(draft.allowSavedDetails),
      allow_driver_move_requests: draft.allowDriverMoveRequests !== false,
      send_confirmation_sms: Boolean(draft.sendConfirmationSms),
      package_tier: draft.packageTier || 'starter',
      sms_template: draft.smsTemplate,
    },
    areas: draft.areaMode === 'areas' ? draft.areas.filter((area) => area.name.trim()).map((area) => ({
      id: area.publicId || null,
      name: area.name.trim(),
    })) : [],
  });
}
