# Deploy Self-Serve Venue Parking (Neon)

The venue setup wizard (`/admin/setup`), venue operator console (`/admin/venues`), QR arrival links (`/park/...`), and attendee privacy deletion (`/parking/privacy`) run on Neon Postgres, Neon Auth, and Neon Functions. Legacy driver and super-admin routes remain compatible with Supabase when configured.

## Deployment steps

1. Create or link a Neon project in AWS Frankfurt (`aws-eu-central-1`), where Neon Functions are available. Install dependencies with `npm ci`.
2. Apply the migrations in order to the target branch using the branch’s direct connection string and database owner role:
   - `psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f neon/migrations/001_self_serve_venues.sql`
   - `psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f neon/migrations/002_venue_package_features.sql`
   - `psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f neon/migrations/003_production_hardening.sql`
   The function’s database role must be the migration owner. The migrations grant it access to the restricted `movemate_parking_web` role used for browser requests.
3. Deploy the Neon Function with `npx neon@latest deploy --env .env` from the linked project. Set `PARKING_APP_URL` to your stable frontend origin, configure a verified Resend sender with `RESEND_API_KEY` and `PARKING_INVITE_FROM`, and configure the Twilio account, sender, and Verify service listed in `.env.example`. The deploy also configures the hourly `parking-contact-cleanup` cron trigger that purges expired visit phone numbers and stale verification records.
4. In Neon Auth, enable the Magic Link plugin with signup enabled, configure production SMTP, add the frontend origin to trusted domains, and require verified email sign-in. See the [Magic Link setup](https://neon.com/docs/auth/guides/plugins/magic-link) and [production checklist](https://neon.com/docs/auth/production-checklist).
5. Set the frontend’s `REACT_APP_NEON_AUTH_URL` to the Neon Auth base URL, `REACT_APP_PARKING_API_URL` to the deployed `movemateparking` function’s URL, and `REACT_APP_PARKING_PUBLIC_URL` to the stable frontend origin printed on QR posters. Rebuild and deploy the frontend (e.g. Vercel, with `DVLA_API_KEY` configured for `/api/vehicle-enquiry`).

## Verification

- `npm run test:parking` decodes a generated QR PNG and—when `PARKING_TEST_DATABASE_URL` is pointed at a disposable Postgres database with `001`–`003` applied—runs the full end-to-end API + RLS + Twilio/Resend stub integration suite.
- After deploying, open `/admin/setup`, publish a venue with an Overflow area, scan the Overflow poster from a second device, register a plate (confirming DVLA make/colour lookup), test a blocked-driver alert and staff move request, verify analytics + CSV export, add a special event closure, invite a second staff email, and verify `/parking/privacy` OTP deletion.

## Plans and billing

Plan limits are enforced in the database (`public.parking_plan_limits`). Owners pick a plan once when they publish a venue and get a 14-day trial of it; they can't change it afterwards. When a trial lapses without payment the venue keeps working on Starter limits. After a venue pays, mark it active as the database owner:

```sql
select public.set_parking_venue_plan('<venue uuid>', 'venue', 'active');   -- starter | venue | group
select public.set_parking_venue_plan('<venue uuid>', 'group', 'trial', now() + interval '30 days');  -- extend a trial
```

There is no card payment integration yet; billing is handled outside the app.

## Venue screens (ProPresenter)

Owners turn on the screen feed in **/admin/venues → Screens**. It gives a secret link to the function's `/screen-feed` path that lists plates with a move request in the last 10 minutes (cleared early when staff press **Clear screen alerts** or the visit ends). In ProPresenter 7.6+, add a text box, open Linked Text, choose **RSS** and paste the link. Add `&format=txt` for plain text. Check how often ProPresenter refreshes the feed during setup.

## Data retention

The hourly cleanup removes phone numbers when visits end, and deletes visit history and move logs after 12 months and special hours 30 days after the date.
