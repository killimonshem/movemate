import { defineConfig } from '@neon/config/v1';

export default defineConfig({
  auth: { enabled: true },
  functions: {
    movemateparking: {
      name: 'MoveMate Parking',
      source: './neon/functions/parking.mjs',
      env: {
        PARKING_APP_URL: { value: process.env.PARKING_APP_URL || undefined, required: false, onUndefined: 'skip' },
        PARKING_INVITE_FROM: { value: process.env.PARKING_INVITE_FROM || undefined, required: false, onUndefined: 'skip' },
        RESEND_API_KEY: { value: process.env.RESEND_API_KEY || undefined, required: false, onUndefined: 'skip' },
        INTEGRATION_ENCRYPTION_KEY: { value: process.env.INTEGRATION_ENCRYPTION_KEY || undefined, required: false, onUndefined: 'skip' },
        PCO_CLIENT_ID: { value: process.env.PCO_CLIENT_ID || undefined, required: false, onUndefined: 'skip' },
        PCO_CLIENT_SECRET: { value: process.env.PCO_CLIENT_SECRET || undefined, required: false, onUndefined: 'skip' },
        PARKING_FUNCTION_URL: { value: process.env.PARKING_FUNCTION_URL || undefined, required: false, onUndefined: 'skip' },
        PARKING_OPERATOR_EMAILS: { value: process.env.PARKING_OPERATOR_EMAILS || undefined, required: false, onUndefined: 'skip' },
        TWILIO_ACCOUNT_SID: { value: process.env.TWILIO_ACCOUNT_SID || undefined, required: false, onUndefined: 'skip' },
        TWILIO_AUTH_TOKEN: { value: process.env.TWILIO_AUTH_TOKEN || undefined, required: false, onUndefined: 'skip' },
        TWILIO_FROM_NUMBER: { value: process.env.TWILIO_FROM_NUMBER || undefined, required: false, onUndefined: 'skip' },
        TWILIO_MESSAGING_SERVICE_SID: { value: process.env.TWILIO_MESSAGING_SERVICE_SID || undefined, required: false, onUndefined: 'skip' },
        TWILIO_VERIFY_SERVICE_SID: { value: process.env.TWILIO_VERIFY_SERVICE_SID || undefined, required: false, onUndefined: 'skip' },
        STRIPE_SECRET_KEY: { value: process.env.STRIPE_SECRET_KEY || undefined, required: false, onUndefined: 'skip' },
        STRIPE_WEBHOOK_SECRET: { value: process.env.STRIPE_WEBHOOK_SECRET || undefined, required: false, onUndefined: 'skip' },
        STRIPE_PRICE_STARTER: { value: process.env.STRIPE_PRICE_STARTER || undefined, required: false, onUndefined: 'skip' },
        STRIPE_PRICE_VENUE: { value: process.env.STRIPE_PRICE_VENUE || undefined, required: false, onUndefined: 'skip' },
        STRIPE_PRICE_GROUP: { value: process.env.STRIPE_PRICE_GROUP || undefined, required: false, onUndefined: 'skip' },
        PARKING_ALLOWED_ORIGINS: { value: process.env.PARKING_ALLOWED_ORIGINS || undefined, required: false, onUndefined: 'skip' },
      },
    },
  },
  triggers: {
    'parking-contact-cleanup': {
      type: 'schedule',
      function: 'movemateparking',
      functionPath: '/cleanup',
      cron: '7 * * * *',
    },
    'parking-integration-sync': {
      type: 'schedule',
      function: 'movemateparking',
      functionPath: '/integrations/sync',
      cron: '23 */6 * * *',
    },
  },
});
