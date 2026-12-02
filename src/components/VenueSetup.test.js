import { fireEvent, render, screen, within } from '@testing-library/react';
import App from '../App';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', '/admin/setup');
});

afterEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
});

function advance(name = 'Continue') {
  fireEvent.click(screen.getByRole('button', { name }));
}

test('requires a venue name and previews the whole venue with defaults', () => {
  render(<App />);
  expect(screen.getByRole('heading', { name: 'What’s your venue called?' })).toBeVisible();
  advance();
  expect(screen.getByRole('alert')).toHaveTextContent('Enter a venue or business name');

  fireEvent.change(screen.getByRole('textbox', { name: 'Venue or business name' }), {
    target: { value: 'Riverside Arena' },
  });
  advance();
  expect(screen.queryByRole('group', { name: 'Weekly hours' })).toBeNull();
  advance();
  advance();
  expect(screen.getByLabelText('Draft A4 poster')).toHaveTextContent('Riverside Arena');
  expect(screen.getByText('Whole venue')).toBeVisible();
  expect(screen.getByText('Drivers can register any time')).toBeVisible();

  advance('Publish venue');
  expect(screen.getByRole('heading', { name: 'Publish Riverside Arena' })).toBeVisible();
  expect(screen.getByRole('textbox', { name: 'Email address' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Email me a sign-in link' })).toBeVisible();
});

test('restores the configured step, copied overnight hours and area previews after remount', () => {
  const { unmount } = render(<App />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Venue or business name' }), {
    target: { value: 'Riverside Arena' },
  });
  advance();
  fireEvent.click(screen.getByRole('radio', { name: 'Set weekly hours' }));
  fireEvent.change(screen.getByLabelText('Monday closing time'), { target: { value: '00:30' } });
  advance('Copy Monday hours to all open days');
  expect(screen.getByLabelText('Tuesday closing time')).toHaveValue('00:30');
  expect(screen.getByRole('checkbox', { name: 'Sunday open' })).not.toBeChecked();

  advance();
  fireEvent.click(screen.getByRole('radio', { name: /Yes, use parking areas/ }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Parking area 1' }), {
    target: { value: 'Main entrance' },
  });
  advance('Add parking area');
  fireEvent.change(screen.getByRole('textbox', { name: 'Parking area 2' }), {
    target: { value: 'Overflow' },
  });
  advance();
  unmount();

  render(<App />);
  expect(screen.getByRole('heading', { name: 'Check it, then go live' })).toBeVisible();
  expect(screen.getByText('Mon 09:00–00:30 next day')).toBeVisible();
  fireEvent.change(screen.getByRole('combobox', { name: 'Preview parking area' }), {
    target: { value: screen.getByRole('option', { name: 'Overflow' }).value },
  });
  expect(within(screen.getByLabelText('Driver page preview')).getByText('Overflow')).toBeVisible();
  expect(screen.getByLabelText('Draft A4 poster')).toHaveTextContent('Riverside Arena · Overflow');
});
