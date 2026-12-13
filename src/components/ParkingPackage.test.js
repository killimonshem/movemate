import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import QRCode from 'qrcode';
import App from '../App';
import ParkingDashboard from './ParkingDashboard';
import ParkingResources from './ParkingResources';
import * as parkingApi from '../parkingApi';

describe('MoveMate Venue Package & Console flows', () => {
  beforeEach(() => {
    window.scrollTo = jest.fn();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    window.localStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  test('renders commercial venue packages on home hub alongside driver and admin flows', () => {
    render(<App />);
    expect(screen.getByText(/Keep every car park moving without barriers or apps/i)).toBeInTheDocument();
    expect(screen.getByText('Starter Site')).toBeInTheDocument();
    expect(screen.getByText('Pro Venue')).toBeInTheDocument();
    expect(screen.getByText('Venue Group')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Set up your venue/i })).toHaveAttribute('href', '/admin/setup');
    expect(screen.getByRole('link', { name: /Manage existing venue/i })).toHaveAttribute('href', '/admin/venues');
    expect(screen.getByRole('button', { name: /Register My Vehicle/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /I've Been Blocked In/i })).toBeInTheDocument();
  });

  test('VenueSetup supports package pre-selection, configurable visit length, and SMS template before publish', () => {
    window.history.replaceState({}, '', '/admin/setup?plan=venue');
    render(<App />);

    fireEvent.change(screen.getByRole('textbox', { name: 'Venue or business name' }), {
      target: { value: 'Grand Pavilion' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    fireEvent.change(screen.getByLabelText('Visit length'), { target: { value: '8' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(screen.getByLabelText(/Package tier/)).toHaveValue('venue');
    expect(screen.getByText('Visits end 8 hours after registration')).toBeInTheDocument();
    expect(screen.getByLabelText('Move request SMS template')).toBeInTheDocument();
  });

  test('venue QR arrival page allows blocked drivers to notify a blocking car without exposing phone numbers', async () => {
    const venueId = '11111111-1111-4111-8111-111111111111';
    window.history.replaceState({}, '', `/park/${venueId}`);

    jest.spyOn(parkingApi, 'parkingRequest').mockImplementation(async (action) => {
      if (action === 'resolve') {
        return {
          id: venueId,
          name: 'Harbour Club',
          site_name: 'South Lot',
          address: '1 Pier Road',
          instructions: 'Keep fire lane clear',
          allow_saved_details: true,
          allow_driver_move_requests: true,
          accepting_registrations: true,
          area_id: null,
          area_name: null,
        };
      }
      throw new Error(`Unexpected action: ${action}`);
    });
    const commSpy = jest.spyOn(parkingApi, 'parkingCommunication').mockResolvedValue({ ok: true });

    render(<App />);
    const blockedButton = await screen.findByRole('button', {
      name: /Blocked in by another vehicle\? Notify the driver/i,
    });
    fireEvent.click(blockedButton);

    fireEvent.change(
      screen.getByLabelText(/What is the registration of the car that is blocking you\?/i),
      { target: { value: 'ab12 cde' } },
    );
    fireEvent.click(screen.getByRole('button', { name: /Send notification/i }));

    expect(await screen.findByText('Help is on the way!')).toBeInTheDocument();
    expect(commSpy).toHaveBeenCalledWith({
      action: 'driver-move',
      venue: venueId,
      plate: 'AB12CDE',
    });
  });

  test('ParkingResources poster renders venue logo, site name, and parking instructions', async () => {
    jest.spyOn(QRCode, 'toDataURL').mockResolvedValue('data:image/png;base64,QR');
    const venue = {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Riverside Hall',
      site_name: 'Main Gate',
      instructions: 'Do not block ambulance bay',
      logo_url: 'data:image/png;base64,AAAA',
    };
    render(<ParkingResources venue={venue} areas={[]} />);

    expect(await screen.findByAltText('QR code for this registration page')).toBeInTheDocument();
    expect(screen.getByAltText('Riverside Hall logo')).toHaveAttribute('src', venue.logo_url);
    expect(screen.getByText('Riverside Hall · Main Gate')).toBeInTheDocument();
    expect(screen.getByText('Do not block ambulance bay')).toBeInTheDocument();
  });

  test('ParkingDashboard renders Overview stats, Registrations with vehicle summary, Analytics, and Special hours', async () => {
    const venueId = '33333333-3333-4333-8333-333333333333';
    const areaId = '44444444-4444-4444-8444-444444444444';

    jest.spyOn(parkingApi, 'useParkingSession').mockReturnValue({
      loading: false,
      session: { token: 'tok', user: { id: 'user-1', email: 'owner@venue.uk' } },
    });

    const reqSpy = jest.spyOn(parkingApi, 'parkingRequest').mockImplementation(async (action) => {
      switch (action) {
        case 'venues':
          return [{ id: venueId, name: 'Oakwood Manor', package_tier: 'venue', archived_at: null, role: 'owner' }];
        case 'venue':
          return {
            details: {
              id: venueId,
              name: 'Oakwood Manor',
              site_name: 'Wedding Barn',
              address: 'York',
              instructions: '',
              logo_url: null,
              weekly_hours: null,
              visit_expiry: 'duration',
              visit_duration_hours: 6,
              allow_saved_details: true,
              allow_driver_move_requests: true,
              send_confirmation_sms: false,
              package_tier: 'venue',
              plan: {
                tier: 'venue', effective_tier: 'venue', status: 'trial', trial_ends_at: '2026-12-16T12:00:00.000Z',
                limits: parkingApi.PLAN_LIMITS.venue,
              },
              sms_template: 'Move {plate} at {venue}',
              archived_at: null,
              accepting_registrations: true,
              next_opening: null,
            },
            areas: [{ id: areaId, name: 'Overflow Field', active: true }],
            summary: { active_visits: 3, visits_today: 8, moves_today: 1, saved_vehicles: 2 },
          };
        case 'registrations':
          return [
            {
              id: 'visit-1',
              area_id: areaId,
              plate: 'XY19ABC',
              vehicle_data: { colour: 'SILVER', engineCapacity: 1968, make: 'AUDI', model: 'A4' },
              created_at: '2026-12-02T09:30:00.000Z',
              expires_at: '2026-12-02T15:30:00.000Z',
              last_move_status: 'accepted',
            },
          ];
        case 'end-visit':
          return { ok: true };
        case 'analytics':
          return {
            days: 30,
            active_visits: 3,
            total_visits: 24,
            unique_vehicles: 19,
            saved_vehicles: 2,
            move_requests: { total: 4, accepted: 4, failed: 0, pending: 0 },
            daily: [{ date: '2026-12-02', visits: 8, unique_vehicles: 7 }],
            hourly: Array.from({ length: 24 }, (_, hour) => ({ hour, visits: hour === 9 ? 8 : 0 })),
            areas: [{ area_id: areaId, name: 'Overflow Field', visits: 24, active_visits: 3 }],
            recent_moves: [],
            export_visits: [],
          };
        case 'events':
          return [];
        default:
          return [];
      }
    });

    render(<ParkingDashboard />);

    expect(await screen.findByRole('heading', { name: 'Oakwood Manor' })).toBeInTheDocument();
    expect(screen.getByText('Live')).toBeInTheDocument();
    expect(screen.getByText('Registration is open')).toBeInTheDocument();
    expect(screen.getByText('Pro Venue')).toBeInTheDocument();
    expect(screen.getByText(/Free trial ends 16 Dec 2026/)).toBeInTheDocument();
    expect(screen.getByText('registered today')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Registrations' }));
    expect(await screen.findByText('XY19ABC')).toBeInTheDocument();
    expect(screen.getByText('SILVER 2.0L AUDI A4')).toBeInTheDocument();
    expect(screen.getByText('Move SMS accepted')).toBeInTheDocument();

    expect(screen.getByRole('button', { name: 'Message active drivers' })).toBeInTheDocument();
    const confirmSpy = jest.spyOn(window, 'confirm');
    fireEvent.click(screen.getByRole('button', { name: /XY19ABC/ }));
    expect(screen.getByRole('complementary', { name: 'Vehicle record XY19 ABC' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'End visit' }));
    expect(confirmSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(reqSpy).not.toHaveBeenCalledWith('end-visit', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: 'End visit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm end visit' }));
    await waitFor(() => {
      expect(reqSpy).toHaveBeenCalledWith('end-visit', { venue: venueId, visit: 'visit-1' });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Analytics' }));
    expect(await screen.findByText(/Busiest at 09:00/i)).toBeInTheDocument();
    expect(screen.getByText('100% accepted by carrier')).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByTitle(/09:00–09:59: 8 arrivals/));
    expect(screen.getByText(/09:00–09:59 · 8 arrivals/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Venue settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hours and visits' }));
    expect(await screen.findByText(/Override your regular weekly schedule/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Screens' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on screen feed' }));
    await waitFor(() => {
      expect(reqSpy).toHaveBeenCalledWith('screen-feed', expect.objectContaining({ venue: venueId, enabled: true }));
    });
  });

  test('Starter venues see plan limits instead of Pro-only tools', async () => {
    const venueId = '55555555-5555-4555-8555-555555555555';
    jest.spyOn(parkingApi, 'useParkingSession').mockReturnValue({
      loading: false,
      session: { token: 'tok', user: { id: 'user-2', email: 'owner@pub.uk' } },
    });
    jest.spyOn(parkingApi, 'parkingRequest').mockImplementation(async (action) => {
      if (action === 'venues') return [{ id: venueId, name: 'The Crown', package_tier: 'starter', archived_at: null, role: 'owner' }];
      if (action === 'venue') {
        return {
          details: {
            id: venueId, name: 'The Crown', site_name: '', address: '', instructions: '', logo_url: null,
            weekly_hours: null, visit_expiry: 'duration', visit_duration_hours: 4, allow_saved_details: false,
            allow_driver_move_requests: true, send_confirmation_sms: false, package_tier: 'venue',
            plan: { tier: 'venue', effective_tier: 'starter', status: 'lapsed', trial_ends_at: '2026-11-01T12:00:00.000Z', limits: parkingApi.PLAN_LIMITS.starter },
            sms_template: 'Move {plate}', archived_at: null, accepting_registrations: true, next_opening: null,
          },
          areas: [],
          summary: { active_visits: 0, visits_today: 0, moves_today: 0, saved_vehicles: 0 },
        };
      }
      return [];
    });

    render(<ParkingDashboard />);
    expect(await screen.findByText(/Trial ended · using Starter limits/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Registrations' }));
    await screen.findByText(/No matching active visits/);
    expect(screen.queryByRole('button', { name: 'Message active drivers' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Venue settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hours and visits' }));
    expect(await screen.findByText(/Special hours are included in Pro Venue/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add or update date override/ })).toBeNull();
  });

  test('VenueSetup limits Starter plans to three parking areas', () => {
    window.history.replaceState({}, '', '/admin/setup?plan=starter');
    render(<App />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Venue or business name' }), { target: { value: 'The Crown' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByRole('radio', { name: /Yes, use parking areas/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add parking area' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add parking area' }));
    expect(screen.getByRole('button', { name: 'Add parking area' })).toBeDisabled();
    expect(screen.getByText('Starter Site includes up to 3 parking areas.')).toBeInTheDocument();
  });

  test('Attendant view finds a car, shows blocked-driver alerts and texts the driver', async () => {
    const venueId = '66666666-6666-4666-8666-666666666666';
    window.history.replaceState({}, '', '/attendant');
    jest.spyOn(parkingApi, 'useParkingSession').mockReturnValue({
      loading: false,
      session: { token: 'tok', user: { id: 'staff-1', email: 'steward@venue.uk' } },
    });
    const reqSpy = jest.spyOn(parkingApi, 'parkingRequest').mockImplementation(async (action, values) => {
      if (action === 'venues') return [{ id: venueId, name: 'Harbour Club', archived_at: null, role: 'staff' }];
      if (action === 'venue') return { details: { id: venueId, screen_feed_enabled: true }, areas: [{ id: 'a1', name: 'North lot', active: true }], summary: {} };
      if (action === 'recent-moves') return [{ id: 'm1', plate: 'YR22LNE', kind: 'driver', status: 'accepted', created_at: '2026-12-02T19:46:00Z', area_name: 'North lot', visit_active: true }];
      if (action === 'registrations') {
        const all = [
          { id: 'v1', area_id: 'a1', plate: 'YR22LNE', vehicle_data: { colour: 'RED', make: 'FORD' }, created_at: '2026-12-02T18:00:00Z', expires_at: '2026-12-02T22:00:00Z' },
          { id: 'v2', area_id: 'a1', plate: 'BD68WHP', vehicle_data: null, created_at: '2026-12-02T18:10:00Z', expires_at: '2026-12-02T22:10:00Z' },
        ];
        return all.filter((row) => !values.plate || row.plate.includes(values.plate.replace(/\s/g, '')));
      }
      if (action === 'clear-screen') return { ok: true };
      return [];
    });
    const commSpy = jest.spyOn(parkingApi, 'parkingCommunication').mockResolvedValue({ ok: true });

    render(<App />);
    expect(await screen.findByText('1 driver is blocked in')).toBeInTheDocument();
    expect(screen.getByText('BD68WHP')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show car' }));
    await waitFor(() => expect(screen.queryByText('BD68WHP')).toBeNull());
    expect(screen.getByText('RED FORD')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Text driver to move' }));
    await waitFor(() => expect(commSpy).toHaveBeenCalledWith({ action: 'move', venue: venueId, visit: 'v1' }));
    expect(await screen.findByText('Text sent to the driver of YR22LNE.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clear screen alerts' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Clear screen alerts' }));
    await waitFor(() => expect(reqSpy).toHaveBeenCalledWith('clear-screen', { venue: venueId }));
  });

  test('Privacy portal supports segmented 6-digit OTP verification and confirms deletion', async () => {
    window.history.replaceState({}, '', '/parking/privacy');
    const commSpy = jest.spyOn(parkingApi, 'parkingCommunication').mockResolvedValue({ ok: true });

    render(<App />);
    fireEvent.change(screen.getByLabelText(/UK mobile number/i), {
      target: { value: '07123 456789' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Text me a verification code/i }));

    const otpInput = await screen.findByLabelText(/Verification code/i);
    expect(commSpy).toHaveBeenCalledWith({
      action: 'deletion-start',
      phone: '+447123456789',
      code: undefined,
    });

    fireEvent.change(otpInput, { target: { value: '482910' } });
    fireEvent.click(screen.getByRole('button', { name: /Verify and delete saved details/i }));

    expect(
      await screen.findByText(/Your number has been deleted from saved details/i),
    ).toBeInTheDocument();
    expect(commSpy).toHaveBeenCalledWith({
      action: 'deletion-confirm',
      phone: '+447123456789',
      code: '482910',
    });
  });

  test('QR venue registration transitions smoothly from confirmation sheet to live expiry pass', async () => {
    const venueId = '77777777-7777-4777-8777-777777777777';
    const futureExpiry = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    window.history.replaceState({}, '', `/park/${venueId}`);

    jest.spyOn(parkingApi, 'parkingRequest').mockImplementation(async (action) => {
      if (action === 'resolve') {
        return {
          id: venueId,
          name: 'Clifton Lawn Club',
          site_name: 'Members Car Park',
          address: 'Bristol',
          instructions: '',
          allow_saved_details: false,
          allow_driver_move_requests: true,
          accepting_registrations: true,
          area_id: null,
          area_name: null,
        };
      }
      if (action === 'register') {
        return futureExpiry;
      }
      throw new Error(`Unexpected action: ${action}`);
    });

    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Clifton Lawn Club' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/What's your vehicle registration\?/i), {
      target: { value: 'AB12 CDE' },
    });
    fireEvent.change(screen.getByLabelText(/Your mobile number/i), {
      target: { value: '07700900123' },
    });
    fireEvent.click(screen.getByLabelText(/Use my phone number to contact me about this visit/i));
    fireEvent.click(screen.getByRole('button', { name: /Register my vehicle/i }));

    expect(await screen.findByText('Are your details correct?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Yes, they're correct/i }));

    expect(await screen.findByRole('heading', { name: 'Your vehicle is registered' })).toBeInTheDocument();
    expect(screen.getByText(/remaining/i)).toBeInTheDocument();
  });
});
