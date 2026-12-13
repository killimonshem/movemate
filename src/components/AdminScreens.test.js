import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as parkingApi from '../parkingApi';
import { PauseDialog, Registrations, Team, VenueSettings, formatPlate } from './AdminScreens';

const venue = {
  id: '88888888-8888-4888-8888-888888888888',
  name: 'Riverside Arena',
  sms_template: 'Riverside Arena: please move your car {plate}. It’s blocking another vehicle. Thank you.',
  allow_saved_details: true,
  archived_at: null,
  plan: { effective_tier: 'venue' },
};
const limits = { ...parkingApi.PLAN_LIMITS.venue };

afterEach(() => jest.restoreAllMocks());

test('formats UK plates with a space', () => {
  expect(formatPlate('yr22lne')).toBe('YR22 LNE');
  expect(formatPlate('A1')).toBe('A1');
});

test('Registrations shows the no-match state and searches other lists', async () => {
  const spy = jest.spyOn(parkingApi, 'parkingRequest').mockResolvedValue([]);
  render(<Registrations venue={venue} areas={[]} limits={limits} activeCount={0} subtitle="Today" />);
  fireEvent.change(screen.getByPlaceholderText('Search by plate'), { target: { value: 'yr22lnx' } });
  expect(await screen.findByText('No car with YR22 LNX is registered right now')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Search saved vehicles' }));
  await waitFor(() => expect(spy).toHaveBeenCalledWith('registrations', expect.objectContaining({ category: 'saved', plate: 'YR22LNX' })));
});

test('Registrations opens a vehicle record and sends a move request', async () => {
  jest.spyOn(parkingApi, 'parkingRequest').mockResolvedValue([
    { id: 'v1', area_id: null, plate: 'YR22LNE', vehicle_data: null, created_at: '2026-12-02T19:41:00Z', expires_at: '2026-12-02T23:30:00Z', last_move_status: 'failed', last_move_at: '2026-12-02T19:46:00Z' },
  ]);
  const comm = jest.spyOn(parkingApi, 'parkingCommunication').mockResolvedValue({ ok: true });
  render(<Registrations venue={venue} areas={[]} limits={limits} activeCount={1} subtitle="Today" />);
  fireEvent.click(await screen.findByRole('button', { name: /YR22LNE/ }));
  expect(screen.getByText('Text didn’t send')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(comm).toHaveBeenCalledWith({ action: 'move', venue: venue.id, visit: 'v1' }));
});

test('Team invites staff from the dialog', async () => {
  jest.spyOn(parkingApi, 'parkingRequest').mockResolvedValue({
    members: [{ user_id: 'u1', email: 'jordan@riverside.uk', role: 'owner' }],
    invites: [{ id: 'i1', email: 'priya@riverside.uk', expires_at: '2026-12-20T12:00:00Z' }],
  });
  const comm = jest.spyOn(parkingApi, 'parkingCommunication').mockResolvedValue({ ok: true });
  render(<Team venue={venue} limits={limits} currentEmail="jordan@riverside.uk" />);
  expect(await screen.findByText('jordan@riverside.uk (you)')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Invite someone/ }));
  fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'sam@riverside.uk' } });
  fireEvent.click(screen.getByRole('button', { name: /Send invitation/ }));
  await waitFor(() => expect(comm).toHaveBeenCalledWith({ action: 'invite', venue: venue.id, email: 'sam@riverside.uk', role: 'staff' }));
  expect(await screen.findByText(/Staff invitation sent to sam@riverside.uk/)).toBeInTheDocument();
});

test('Team invites an owner and changes a member\'s access', async () => {
  const request = jest.spyOn(parkingApi, 'parkingRequest').mockResolvedValue({
    members: [
      { user_id: 'u1', email: 'jordan@riverside.uk', role: 'owner' },
      { user_id: 'u2', email: 'amira@riverside.uk', role: 'staff' },
    ],
    invites: [],
  });
  const comm = jest.spyOn(parkingApi, 'parkingCommunication').mockResolvedValue({ ok: true });
  render(<Team venue={venue} limits={limits} currentEmail="jordan@riverside.uk" />);
  fireEvent.change(await screen.findByLabelText('Access for amira@riverside.uk'), { target: { value: 'owner' } });
  await waitFor(() => expect(request).toHaveBeenCalledWith('set-role', { venue: venue.id, user: 'u2', role: 'owner' }));
  fireEvent.click(screen.getByRole('button', { name: /Invite someone/ }));
  fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'kai@riverside.uk' } });
  fireEvent.click(screen.getByLabelText(/^Owner/));
  fireEvent.click(screen.getByRole('button', { name: /Send invitation/ }));
  await waitFor(() => expect(comm).toHaveBeenCalledWith({ action: 'invite', venue: venue.id, email: 'kai@riverside.uk', role: 'owner' }));
});

test('Venue settings saves changes as you go', async () => {
  jest.useFakeTimers();
  const save = jest.spyOn(parkingApi, 'saveParkingVenue').mockResolvedValue('ok');
  const draft = {
    name: 'Riverside Arena', siteName: '', address: '', instructions: '', logo: null, hoursMode: 'anytime', schedule: [],
    expiry: 'closing', visitDurationHours: 4, allowSavedDetails: false, allowDriverMoveRequests: true, sendConfirmationSms: false,
    areaMode: 'venue', areas: [], smsTemplate: venue.sms_template,
  };
  render(<VenueSettings venue={venue} initialDraft={draft} limits={limits} statusLine="Registration is open now" onPauseChange={jest.fn()} />);
  fireEvent.change(screen.getByLabelText(/Address/), { target: { value: '12 Wharf Road' } });
  await act(async () => { jest.advanceTimersByTime(1000); });
  expect(save).toHaveBeenCalledWith(null, venue.id, expect.objectContaining({ address: '12 Wharf Road' }));
  jest.useRealTimers();
  expect(await screen.findByText(/All changes saved/)).toBeInTheDocument();
});

test('Pause dialog confirms before pausing', async () => {
  const onConfirm = jest.fn().mockResolvedValue();
  render(<PauseDialog venue={venue} paused={false} onClose={jest.fn()} onConfirm={onConfirm} />);
  expect(screen.getByRole('dialog', { name: 'Pause registration at Riverside Arena?' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Pause registration' }));
  await waitFor(() => expect(onConfirm).toHaveBeenCalled());
});

test('Sign in sends a link and shows the check-your-email state', async () => {
  const { AdminSignIn } = require('./AdminScreens');
  const send = jest.spyOn(parkingApi, 'sendParkingSignIn').mockResolvedValue();
  render(<AdminSignIn />);
  fireEvent.change(screen.getByLabelText('Work email'), { target: { value: 'jordan@riverside.uk' } });
  fireEvent.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
  expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument();
  expect(send).toHaveBeenCalledWith('jordan@riverside.uk', '/admin/venues');
});

test('Sign in shows a field error when sending fails', async () => {
  const { AdminSignIn } = require('./AdminScreens');
  jest.spyOn(parkingApi, 'sendParkingSignIn').mockRejectedValue(new Error('nope'));
  render(<AdminSignIn />);
  fireEvent.change(screen.getByLabelText('Work email'), { target: { value: 'x@y.uk' } });
  fireEvent.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('couldn’t send a sign-in link');
  expect(screen.getByLabelText('Work email')).toHaveAttribute('aria-invalid', 'true');
});

test('Draft overview shows setup progress from the saved draft', () => {
  const { DraftOverview } = require('./AdminScreens');
  render(<DraftOverview draft={{ name: 'Riverside Arena', reached: 2, instructions: 'Bays 1 to 220', hoursMode: 'anytime' }} />);
  expect(screen.getByText(/You’ve done 2 of 4 steps/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Resume setup' })).toHaveAttribute('href', '/admin/setup');
});

test('Registrations texts a chosen set of vehicles and masks phone numbers', async () => {
  jest.spyOn(parkingApi, 'parkingRequest').mockResolvedValue([
    { id: 'v1', area_id: null, plate: 'YR22LNE', created_at: '2026-12-02T19:41:00Z', expires_at: '2026-12-02T23:30:00Z', last_move_status: 'failed', phone_last3: '123' },
    { id: 'v2', area_id: null, plate: 'KP17OXD', created_at: '2026-12-02T19:42:00Z', expires_at: '2026-12-02T23:30:00Z' },
  ]);
  const comm = jest.spyOn(parkingApi, 'parkingCommunication').mockResolvedValue({ ok: true, total: 1, sent: 1, failed: 0 });
  render(<Registrations venue={venue} areas={[]} limits={limits} activeCount={2} subtitle="Today" />);
  fireEvent.click(await screen.findByRole('button', { name: /YR22LNE/ }));
  expect(screen.getByLabelText('Mobile ending 123')).toHaveTextContent('••••• •••123');
  fireEvent.click(screen.getByRole('button', { name: 'Select vehicles' }));
  fireEvent.click(screen.getByRole('button', { name: 'Select failed texts (1)' }));
  fireEvent.click(screen.getByRole('button', { name: /Text selected/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Send to 1 selected' }));
  await waitFor(() => expect(comm).toHaveBeenCalledWith(expect.objectContaining({ action: 'bulk-move', visits: ['v1'] })));
});

test('Sign in with a password', async () => {
  const { AdminSignIn } = require('./AdminScreens');
  const signIn = jest.spyOn(parkingApi, 'signInParkingWithPassword').mockRejectedValue(new Error('bad'));
  render(<AdminSignIn />);
  fireEvent.click(screen.getByRole('button', { name: 'Password' }));
  fireEvent.change(screen.getByLabelText('Work email'), { target: { value: 'jordan@riverside.uk' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong-pass' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await waitFor(() => expect(signIn).toHaveBeenCalledWith('jordan@riverside.uk', 'wrong-pass'));
  expect(await screen.findByRole('alert')).toHaveTextContent('don’t match');
  const reset = jest.spyOn(parkingApi, 'requestParkingPasswordReset').mockResolvedValue();
  fireEvent.click(screen.getByRole('button', { name: /Forgot password/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Email me a password link' }));
  await waitFor(() => expect(reset).toHaveBeenCalledWith('jordan@riverside.uk', '/admin/venues?reset=1'));
  expect(await screen.findByText(/sent a link to set your password/)).toBeInTheDocument();
});
