import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ParkingIntegrations, { regularsFromCsv } from './ParkingIntegrations';
import { ScreenFeed } from './ParkingResources';
import * as parkingApi from '../parkingApi';

const venue = { id: 'v-1', name: 'Grace Church', allow_saved_details: true, screen_feed_enabled: true, screen_feed_token: 'a'.repeat(64) };

afterEach(() => {
  jest.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

test('reads plate, mobile and name columns from a ChMS CSV export', () => {
  const { rows } = regularsFromCsv('﻿First Name,Last Name,Mobile Phone,"Car Registration"\r\nRuth,Ng,07700 900123,"RU12 THN; NG70 CAR"\r\nSam,Lee,,\r\n');
  expect(rows).toEqual([
    { plate: 'RU12 THN', phone: '07700 900123', label: 'Ruth Ng' },
    { plate: 'NG70 CAR', phone: '07700 900123', label: 'Ruth Ng' },
  ]);
  expect(regularsFromCsv('Name,Email\nA,b@c.d').error).toMatch(/number plates/);
});

test('imports regulars only after the consent box is ticked', async () => {
  const request = jest.spyOn(parkingApi, 'parkingRequest').mockImplementation(async (action) => {
    if (action === 'integrations') return { planning_center: null, imported_regulars: 0 };
    if (action === 'import-regulars') return { added: 1, existing: 0, invalid: 0 };
    return {};
  });
  render(<ParkingIntegrations venue={venue} specialHours />);
  expect(await screen.findByRole('button', { name: 'Connect Planning Center' })).toBeInTheDocument();
  const file = new File(['Name,Mobile,Plate\nRuth Ng,07700900123,RU12THN\n'], 'people.csv', { type: 'text/csv' });
  file.text = () => Promise.resolve('Name,Mobile,Plate\nRuth Ng,07700900123,RU12THN\n');
  fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [file] } });
  const importButton = await screen.findByRole('button', { name: 'Import regulars' });
  expect(importButton).toBeDisabled();
  fireEvent.click(screen.getByLabelText(/agreed to receive parking texts/));
  fireEvent.click(importButton);
  await waitFor(() => expect(request).toHaveBeenCalledWith('import-regulars', {
    venue: 'v-1', consent: true, rows: [{ plate: 'RU12THN', phone: '07700900123', label: 'Ruth Ng' }],
  }));
  expect(await screen.findByText(/1 added/)).toBeInTheDocument();
});

test('shows Planning Center options once connected and syncs service times', async () => {
  const request = jest.spyOn(parkingApi, 'parkingRequest').mockImplementation(async (action) => {
    if (action === 'integrations') return { planning_center: { connected: true, organization: 'Grace', settings: { service_type_ids: ['11'] } }, imported_regulars: 0 };
    if (action === 'pco-options') return { service_types: [{ id: '11', name: 'Sunday' }], lists: [{ id: '5', name: 'Car park team' }], fields: [{ id: '77', name: 'Car registration' }] };
    if (action === 'pco-sync') return { added: 4, skipped: 1 };
    return { ok: true };
  });
  render(<ParkingIntegrations venue={venue} specialHours />);
  expect(await screen.findByLabelText('Sunday')).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
  expect(await screen.findByText('Synced: 4 days added, 1 kept as set by hand.')).toBeInTheDocument();
  expect(request).toHaveBeenCalledWith('integration-settings', expect.objectContaining({ venue: 'v-1' }));
  expect(screen.getAllByRole('option', { name: 'Car park team' })).toHaveLength(2);
});

test('Screens tab gives each presentation tool the right link format', () => {
  jest.spyOn(parkingApi, 'screenFeedUrl').mockImplementation((token, format) => 'https://api.example/screen-feed?t=' + token + (format ? '&format=' + format : ''));
  render(<ScreenFeed venue={venue} owner />);
  const link = () => screen.getByDisplayValue(/screen-feed/).value;
  expect(link()).not.toMatch(/format=/);
  fireEvent.change(screen.getByLabelText('Presentation software'), { target: { value: 'obs' } });
  expect(link()).toMatch(/format=html/);
  expect(screen.getByText(/Browser source/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Presentation software'), { target: { value: 'proclaim' } });
  expect(screen.getByText(/Proclaim can’t read text from a link/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Presentation software'), { target: { value: 'other' } });
  fireEvent.change(screen.getByLabelText(/Text when no cars need to move/), { target: { value: 'All clear' } });
  expect(screen.getByLabelText('Atom link').value).toMatch(/format=atom&empty=All%20clear$/);
  expect(screen.getByLabelText('Single-line text link').value).toMatch(/format=txt&empty=All%20clear&sep=/);
  expect(screen.getByLabelText('RSS 2.0 link').value).not.toMatch(/format=/);
});
