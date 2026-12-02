# Deploy Self-Serve Venue Parking (Neon)

The venue setup wizard (`/admin/setup`), venue operator console (`/admin/venues`), QR arrival links (`/park/...`), and attendee privacy deletion (`/parking/privacy`) run on Neon Postgres, Neon Auth, and Neon Functions. Legacy driver and super-admin routes remain compatible with Supabase when configured.

## Deployment steps

1. Create or link a Neon project in AWS Frankfurt (`aws-eu-central-1`), where Neon Functions are available. Install dependencies with `npm ci`.
2. Apply the migrations in order to the target branch using the branch’s direct connection string and database owner role:
   - `psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f neon/migrations/001_self_serve_venues.sql`
   - `psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f neon/migrations/002_venue_package_features.sql`
   - `psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f neon/migrations/003_production_hardening.sql`
   - `psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f neon/migrations/004_church_integrations.sql`
   The function’s database role must be the migration owner. The migrations grant it access to the restricted `movemate_parking_web` role used for browser requests.
3. Deploy the Neon Function with `npx neon@latest deploy --env .env` from the linked project. Set `PARKING_APP_URL` to your stable frontend origin, configure a verified Resend sender with `RESEND_API_KEY` and `PARKING_INVITE_FROM`, and configure the Twilio account, sender, and Verify service listed in `.env.example`. The deploy also configures the hourly `parking-contact-cleanup` cron trigger that purges expired visit phone numbers and stale verification records.
4. In Neon Auth, enable the Magic Link plugin with signup enabled, configure production SMTP, add the frontend origin to trusted domains, and require verified email sign-in. See the [Magic Link setup](https://neon.com/docs/auth/guides/plugins/magic-link) and [production checklist](https://neon.com/docs/auth/production-checklist).
5. Set the frontend’s `REACT_APP_NEON_AUTH_URL` to the Neon Auth base URL, `REACT_APP_PARKING_API_URL` to the deployed `movemateparking` function’s URL, and `REACT_APP_PARKING_PUBLIC_URL` to the stable frontend origin printed on QR posters. Rebuild and deploy the frontend (e.g. Vercel, with `DVLA_API_KEY` configured for `/api/vehicle-enquiry`).

## Verification

- `npm run test:parking` decodes a generated QR PNG and—when `PARKING_TEST_DATABASE_URL` is pointed at a disposable Postgres database with `001`–`004` applied—runs the full end-to-end API + RLS + Twilio/Resend stub integration suite.
- After deploying, open `/admin/setup`, publish a venue with an Overflow area, scan the Overflow poster from a second device, register a plate (confirming DVLA make/colour lookup), test a blocked-driver alert and staff move request, verify analytics + CSV export, add a special event closure, invite a second staff email, and verify `/parking/privacy` OTP deletion.

## Plans and billing

Plan limits are enforced in the database (`public.parking_plan_limits`). Owners pick a plan once when they publish a venue and get a 14-day trial of it; they can't change it afterwards. When a trial lapses without payment the venue keeps working on Starter limits. After a venue pays, mark it active as the database owner:

```sql
select public.set_parking_venue_plan('<venue uuid>', 'venue', 'active');   -- starter | venue | group
select public.set_parking_venue_plan('<venue uuid>', 'group', 'trial', now() + interval '30 days');  -- extend a trial
```

There is no card payment integration yet; billing is handled outside the app.

## Venue screens (ProPresenter, OBS, EasyWorship and others)

Owners turn on the screen feed in **/admin/venues → Screens**. It gives a secret link to the function's `/screen-feed` path that lists plates with a move request in the last 10 minutes (cleared early when staff press **Clear screen alerts** or the visit ends). The Screens tab picks the right format for each tool:

| Format | Use it for |
|---|---|
| RSS (default) | ProPresenter 7.6+ Linked Text |
| `&format=html` | Transparent overlay page that polls every 5 seconds: OBS Browser source, vMix Web Browser input, EasyWorship's web presentation, any full-screen browser. Options: `&style=full` (big centred text), `&bg=black` |
| `&format=txt` | Plain text, one line per vehicle |
| `&format=json` | Custom tools, e.g. Bitfocus Companion |
| `&format=atom` | Tools that ask for an Atom feed |
| `&format=txt&sep=%20%E2%80%A2%20` | All plates on one line for scrolling tickers |

Any format also takes `&empty=<text>` to show a line such as "All clear" when nothing needs to move, for software that otherwise keeps showing the last item. The Screens tab's **Any other software (open feed)** option lists every format with copy buttons so admins can paste it into whatever their software accepts. RSS items carry stable `guid`s and `ttl` 1 so readers refresh and don't duplicate.

Proclaim and MediaShout have no documented way to read text from a link, so the guide tells them to run the overlay in OBS and bring it in over NDI. Check how often each tool refreshes during setup.

## Church integrations (Planning Center and member imports)

Owners use **/admin/venues → Integrations**.

**Planning Center setup (once per MoveMate install):**
1. Create an OAuth application at api.planningcenteronline.com/oauth/applications with redirect URI `<PARKING_FUNCTION_URL>/integrations/planning-center/callback`.
2. Set `PCO_CLIENT_ID`, `PCO_CLIENT_SECRET`, `PARKING_FUNCTION_URL` and `INTEGRATION_ENCRYPTION_KEY` (`openssl rand -base64 32`) on the function and redeploy. The deploy adds the `parking-integration-sync` trigger (every 6 hours).

**What it does:**
- **Service times → special hours** (Pro Venue and Venue Group): reads future plans of the chosen service types for the next 60 days and opens registration from N minutes before the first service to N minutes after the last, per day. Days an owner set by hand are never overwritten, and editing a synced day by hand makes it manual. Disconnecting removes future synced days.
- **Invite parking team**: sends a MoveMate staff invite to everyone on a People list with an email (stops at the plan's staff limit, max 50 per run).
- **Import regulars**: Planning Center has no vehicle field, so churches add a text custom field (e.g. "Car registration") in People. MoveMate reads it with each person's mobile number into saved regulars.
- Tokens are encrypted with AES-256-GCM in the function before being stored; browser requests can't read the integrations table. Rotating `INTEGRATION_ENCRYPTION_KEY` makes stored tokens unreadable, so venues must reconnect.

**Not possible yet:** signing in to MoveMate with a Planning Center account. Planning Center offers OAuth but not OpenID Connect, and Neon Auth only supports its built-in providers, so staff still sign in with an email magic link (the team invite above covers onboarding).

**Member list import (any ChMS):** owners upload a CSV exported from Church Center, ChurchSuite, Breeze, Elvanto or a spreadsheet. Columns are detected by name (plate/registration, mobile/phone, name or first/last). Up to 2,000 rows per import; invalid plates and non-UK mobiles are counted and skipped.

**Consent:** both imports require the owner to confirm that the people listed agreed to receive parking texts. Each imported row records who imported it and when (`parking_saved_vehicles.source`, `imported_by`, `imported_at`). Imported regulars can be removed in bulk from the Integrations tab, and drivers can still remove themselves at `/parking/privacy`.

## Data retention

The hourly cleanup removes phone numbers when visits end, and deletes visit history and move logs after 12 months and special hours 30 days after the date.
