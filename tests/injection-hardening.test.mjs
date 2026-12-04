import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanVehicleData } from '../neon/functions/parking.mjs';
import { pcoUrl } from '../neon/functions/integrations.mjs';

test('vehicle data keeps only known scalar fields', () => {
  const clean = cleanVehicleData({ make: 'FORD\u0007', model: 'x'.repeat(100), engineCapacity: 1598.4,
    yearOfManufacture: '2020', __proto__: { polluted: true }, script: '<script>', nested: { a: 1 } });
  assert.deepEqual(clean, { make: 'FORD', model: 'x'.repeat(40), engineCapacity: 1598 });
  assert.equal(cleanVehicleData(['make']), null);
  assert.equal(cleanVehicleData('FORD'), null);
});

test('Planning Center requests never leave the API origin', () => {
  assert.equal(pcoUrl('/people/v2').href, 'https://api.planningcenteronline.com/people/v2');
  assert.equal(pcoUrl('https://api.planningcenteronline.com/people/v2?offset=100').origin, 'https://api.planningcenteronline.com');
  for (const bad of ['https://evil.example/people', '//evil.example/x', 'http://api.planningcenteronline.com/x',
    'https://api.planningcenteronline.com.evil.example/x']) {
    assert.throws(() => pcoUrl(bad), /unexpected link/);
  }
});
