# MoveMate — QR Parking & Move-Request Service for Venues

MoveMate is a self-serve, hardware-free QR parking management platform built for UK venues (event spaces, hospitality venues, sports clubs, clinics, and car parks). Drivers scan a venue or area QR sign, register their plate (enriched via the DVLA Vehicle Enquiry API) and UK mobile number in seconds, and can be notified by SMS if their vehicle blocks another driver—with driver phone numbers kept private and automatically purged once each visit ends.

## Key Capabilities

- **Self-Serve Venue Onboarding (`/admin/setup`)**: 4-step setup wizard with live mobile driver page and A4 poster preview, local draft persistence, logo upload, weekly hours (including overnight shifts in `Europe/London`), configurable visit durations (2–24 hours or until closing), package tier selection (`Starter Site`, `Pro Venue`, `Venue Group`), and customizable move-request SMS templates.
- **Venue Console (`/admin/venues`)**:
  - **Overview**: Live open/closed status, active occupancy, daily visits, move SMS count, launch checklist, and venue archive/restore controls.
  - **Registrations**: Active visits (with DVLA vehicle summary, move status badge, 1-click move request SMS, and early check-out), Saved regular vehicles (with staff move requests), Past visits, area/plate filtering, and deduplicated bulk announcements.
  - **Analytics**: 7 / 30 / 90-day visit trends, peak arrival hours (`Europe/London`), per-area utilisation, move request delivery breakdown, and privacy-safe CSV export (phone numbers excluded).
  - **Special Hours**: Date-specific event overrides and full-day closures that supersede recurring weekly schedules.
  - **QR Resources**: Printable A4/A5 PDF posters (with venue logo, area label, and parking instructions) plus high-resolution PNG downloads.
  - **Team**: Owner-managed staff invitations via Resend email and role-scoped access (`owner` vs `staff`) enforced with PostgreSQL Row Level Security.
- **QR Driver Arrival & Self-Service Alerts (`/park/:venueId/:areaId?`)**: Automatic opening-hours gating, DVLA vehicle lookup, opt-in saved regular details, and optional blocked-driver self-service move alerts (rate-limited with 2-minute per-vehicle cooldowns and zero phone exposure).
- **GDPR Privacy Portal (`/parking/privacy`)**: Attendee self-service deletion of saved vehicles verified via Twilio Verify SMS OTP, alongside an hourly scheduled cleanup job (`purge_expired_parking_contacts`).

See [docs/VENUE_PACKAGE_GUIDE.md](docs/VENUE_PACKAGE_GUIDE.md) for commercial packaging, onboarding checklists, and rollout guidance.

## Local Development & Scripts

1. Install dependencies:
   ```bash
   npm ci
   ```
2. Copy `.env.example` to `.env` and fill in your local/deployment keys (`DVLA_API_KEY`, Neon Auth/API URLs, and optional legacy Supabase keys).
3. Start the React app + local `/api/vehicle-enquiry` Express proxy:
   ```bash
   npm start
   ```

### Available Scripts

- `npm start` — Run the React app and local DVLA API proxy (`src/setupProxy.js`) at `http://localhost:3000`.
- `npm run build` — Production build (`CI=true npm run build`).
- `npm test` — Run Jest + React Testing Library suites.
- `npm run test:functions` — Run Supabase Edge Function test suite (`tests/edge-functions.test.js`).
- `npm run test:parking` — Run QR decoding and Neon parking API + Postgres RLS integration tests (`tests/neon-parking.test.mjs`; set `PARKING_TEST_DATABASE_URL` to run database-backed tests).

## Deployment

- **Frontend & DVLA Proxy**: Deploy to Vercel using `vercel.json` with `DVLA_API_KEY`, `REACT_APP_NEON_AUTH_URL`, `REACT_APP_PARKING_API_URL`, and `REACT_APP_PARKING_PUBLIC_URL` configured.
- **Parking Backend & Auth**: Follow [neon/README.md](neon/README.md) to apply `001_self_serve_venues.sql` and `002_venue_package_features.sql`, enable Neon Auth Magic Link, and deploy `neon.ts` (`movemateparking` function + hourly cleanup cron).
- **Legacy Supabase Functions** (optional): Deploy with `./deploy-functions.sh` if maintaining legacy `/` Supabase routes.
