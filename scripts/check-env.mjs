const env = process.env;
let coreFailed = false;

function check(names, { required = false, valid } = {}) {
  const value = names.map(name => env[name]?.trim()).find(Boolean);
  const status = !value ? 'MISSING' : valid && !valid(value) ? 'WARN' : 'OK';
  if (required && status !== 'OK') coreFailed = true;
  console.log(`  [${status}] ${names.join(' or ')}${status === 'WARN' ? ' (invalid format)' : ''}`);
}

function hasProtocol(value, protocols) {
  return URL.canParse(value) && protocols.includes(new URL(value).protocol) && Boolean(new URL(value).hostname);
}

console.log('Core / Neon');
check(['DATABASE_URL_UNPOOLED', 'DATABASE_URL'], { required: true, valid: v => hasProtocol(v, ['postgres:', 'postgresql:']) });
check(['REACT_APP_NEON_AUTH_URL'], { required: true, valid: v => hasProtocol(v, ['http:', 'https:']) });
check(['PARKING_APP_URL'], { required: true, valid: v => hasProtocol(v, ['https:']) });

console.log('Email');
check(['RESEND_API_KEY']);
check(['PARKING_INVITE_FROM']);

console.log('Twilio SMS & Verify');
check(['TWILIO_ACCOUNT_SID']);
check(['TWILIO_AUTH_TOKEN']);
check(['TWILIO_FROM_NUMBER', 'TWILIO_MESSAGING_SERVICE_SID']);
check(['TWILIO_VERIFY_SERVICE_SID']);
check(['PARKING_FUNCTION_URL'], { valid: v => hasProtocol(v, ['https:']) });

console.log('Stripe Billing');
for (const name of ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_STARTER', 'STRIPE_PRICE_VENUE', 'STRIPE_PRICE_GROUP']) {
  check([name]);
}

console.log('Integrations & Proxy');
check(['INTEGRATION_ENCRYPTION_KEY'], { valid: value => {
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === value;
} });
check(['PCO_CLIENT_ID']);
check(['PCO_CLIENT_SECRET']);
check(['DVLA_API_KEY']);
check(['PARKING_ALLOWED_ORIGINS'], { valid: v => v.split(',').every(origin => hasProtocol(origin.trim(), ['http:', 'https:'])) });

if (coreFailed && process.argv.includes('--strict')) process.exitCode = 1;
