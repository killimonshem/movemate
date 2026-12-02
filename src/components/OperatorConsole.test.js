import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import OperatorConsole from './OperatorConsole';
import * as parkingApi from '../parkingApi';

const venueId = '77777777-7777-4777-8777-777777777777';

beforeEach(() => {
  window.scrollTo = jest.fn();
  jest.spyOn(parkingApi, 'useParkingSession').mockReturnValue({ loading: false, session: { token: 't', user: { id: 'op-1', email: 'boss@movemate.example' } } });
});
afterEach(() => jest.restoreAllMocks());

function mockApi(role = 'admin') {
  return jest.spyOn(parkingApi, 'parkingRequest').mockImplementation(async (action) => {
    switch (action) {
      case 'op-me': return { email: 'boss@movemate.example', role };
      case 'op-overview': return {
        counts: { venues: 3, paid: 1, trials: 1, lapsed: 1, users: 5, pending_invites: 2, active_visits: 9, visits_24h: 20, moves_24h: 4, failed_24h: 1, integration_errors: 0, suspended: 0 },
        expiring: [], config: { twilio: true, twilio_verify: false, email: true, app_url: true, planning_center: false, integration_key: false },
      };
      case 'op-venues': return [{ id: venueId, name: 'Grace Church', package_tier: 'venue', status: 'trial', trial_ends_at: '2026-12-20T00:00:00Z', owners: 'pastor@grace.example', members: 3, active_visits: 2, moves_7d: 5, failed_7d: 1, overrides: 1 }];
      case 'op-venue': return {
        details: { id: venueId, name: 'Grace Church', package_tier: 'venue', status: 'trial', created_by: 'operator:boss', visit_expiry: 'duration', visit_duration_hours: 4,
          plan_limits: { max_areas: 100, max_staff: 25, analytics_days: 90, csv_export: true, special_events: true, driver_moves: true, bulk_messages: true, confirmation_sms: false },
          limits: { max_areas: 100, max_staff: 40, analytics_days: 90, csv_export: true, special_events: true, driver_moves: true, bulk_messages: true, confirmation_sms: false },
          limit_overrides: { max_staff: 40 }, active_visits: 2, moves_7d: 5, failed_7d: 1 },
        areas: [], members: [{ user_id: 'u1', email: 'pastor@grace.example', role: 'owner' }], invites: [], integrations: [], moves: [], visits: [], events: [], audit: [], saved: [],
        throttle: { driver_lookups_1h: 3 },
        features: [{ key: 'driver_moves', description: 'Driver alerts', default_enabled: true, override: null, effective: true }],
      };
      case 'op-create-account': return { venue: venueId, link: 'https://parking.example/admin/venues?invite=abc', emailed: true };
      default: return { ok: true };
    }
  });
}

test('admin sees the overview, creates an account and switches a feature off for a venue', async () => {
  const request = mockApi();
  window.prompt = jest.fn(() => 'abuse report');
  render(<OperatorConsole />);
  expect(await screen.findByText('Failed texts, last 24h')).toBeInTheDocument();
  expect(screen.getAllByText('Missing')).toHaveLength(3);

  fireEvent.click(screen.getByRole('button', { name: 'Venues' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Create account' }));
  fireEvent.change(screen.getByLabelText('Venue name'), { target: { value: 'Grace Church' } });
  fireEvent.change(screen.getByLabelText('Owner email'), { target: { value: 'pastor@grace.example' } });
  fireEvent.click(screen.getAllByRole('button', { name: 'Create account' }).pop());
  await waitFor(() => expect(request).toHaveBeenCalledWith('op-create-account', expect.objectContaining({ name: 'Grace Church', email: 'pastor@grace.example', tier: 'starter' })));
  expect(await screen.findByText('https://parking.example/admin/venues?invite=abc')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Features' }));
  fireEvent.change(screen.getByLabelText('driver_moves for this venue'), { target: { value: 'false' } });
  await waitFor(() => expect(request).toHaveBeenCalledWith('op-set-override', { venue: venueId, key: 'driver_moves', enabled: false, note: 'abuse report' }));

  fireEvent.click(screen.getByRole('button', { name: 'Plan & limits' }));
  expect(screen.getByLabelText('max_staff override')).toHaveValue(40);
});

test('support operators can look but not change plans', async () => {
  mockApi('support');
  window.history.replaceState({}, '', '/operator?venue=' + venueId);
  render(<OperatorConsole />);
  fireEvent.click(await screen.findByRole('button', { name: 'Venues' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Plan & limits' }));
  expect(screen.getByLabelText('Plan')).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Save plan' })).toBeNull();
  window.history.replaceState({}, '', '/');
});

test('people who are not operators are told so', async () => {
  jest.spyOn(parkingApi, 'parkingRequest').mockRejectedValue(new Error('This account isn’t a MoveMate operator.'));
  render(<OperatorConsole />);
  expect(await screen.findByText('This account isn’t a MoveMate operator.')).toBeInTheDocument();
});
