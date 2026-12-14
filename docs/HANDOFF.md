# Handoff notes (2026-12-14)

Notes for anyone (human or agent) picking up MoveMate.

## State
- Everything is committed and pushed to `main` (latest `5e40086`). The admin redesign, migrations 006–010, Stripe billing, SMS compliance and the security hardening are all merged.
- Last verified: Jest 60/60, `npm run test:functions` 6/6, `npm run test:parking` 34/34 against a fresh local Postgres with 001–010 applied (008–010 applied twice to check they can be rerun), `npm run build` compiles.
- **Nothing is deployed yet.** See "Going live" below.

## Going live
1. Fill in every variable `npm run check:env` reports as missing (`--strict` fails on missing core ones): database, Neon Auth, Resend, Twilio (+ Verify), Stripe secret, webhook secret and the three price IDs, DVLA, `PARKING_APP_URL`, `PARKING_FUNCTION_URL`, `PARKING_ALLOWED_ORIGINS`, and the integration keys if Planning Center is used.
2. Run `npm run migrate` (`scripts/migrate.mjs`) against production to apply 001–010. It records checksums in `public.schema_migrations`; use `--dry-run` first and `--verify` afterwards.
3. Deploy the Neon Function (`npx neon@latest deploy --env .env`, see `neon/README.md`). This also sets up the hourly `/cleanup` trigger and the 6-hourly `/integrations/sync` trigger from `neon.ts`.
4. Point the webhooks at the function: Stripe → `/webhooks/stripe`; Twilio → `/webhooks/twilio/status` (delivery) and `/webhooks/twilio/inbound` (`STOP`/`START`/`HELP`).
5. Switch on **email and password** in the Neon Auth settings. Until then only emailed sign-in links work. Password reset links go to `/admin/venues?reset=1&token=…`.
6. Check `GET <PARKING_FUNCTION_URL>/health` returns OK.

## Things that aren't obvious
- **Migrations must run in order**, and each one is written so it can safely run more than once. Keep it that way.
- **The database decides what each plan can do.** `parking_plan_limits` and `parking_venue_limits()` are the source of truth (with `parking_venues.limit_overrides` merged on top). `PLAN_LIMITS` in `src/parkingApi.js` only controls what the UI shows, so change both together.
- **Venue owners can't change their own plan by editing the venue.** `save_parking_venue` ignores any tier sent on edit. Plans change through the Stripe webhook or the operator console (`set_parking_venue_plan`).
- **Billing states:** `past_due` gets a grace period; `canceled` and a lapsed trial fall back to Starter limits (`parking_effective_tier`). No data is deleted.
- **Monthly SMS allowance** (300 / 2,000 / 10,000, overridable with `monthly_sms`) is counted per UK calendar month and enforced in every SMS reservation function plus arrival confirmations. Failed sends don't count.
- **Opt-outs:** phone numbers are stored hashed in `parking_sms_optouts`; `STOP` also scrubs saved and active contact details. Never text an opted-out number.
- **`reserve_parking_driver_move` returns an `outcome` column** (`not_found` / `cooldown` / `sent`). Every lookup counts toward the 60/hour/venue limit, including misses, so plates can't be guessed by trying them. Don't "optimise" misses out of the count.
- **Cooldowns ignore failed texts**, so a failed send doesn't block a retry.
- **Phone numbers never reach the browser.** The web role can't read `parking_visits.phone`; staff only see the stored `phone_last3`. `recent-moves` never returns numbers either.
- **Screen feed:** `GET /screen-feed?token=…` is public on purpose (ProPresenter can't send auth headers). The token is the only secret: it's returned to owners only and changes when the feed is set up again.
- **Scheduled endpoints** (`/cleanup`, `/integrations/sync`) only accept Neon trigger calls (`x-neon-trigger-invocation-id` plus a matching event body). `/cleanup` purges expired contacts, drafts older than 90 days and webhook receipts older than 90 days, and sends trial-ending/lapsed emails.
- **HTTP hardening** lives in `neon/functions/http-utils.mjs`: origin-locked CORS, a 1 MB body cap (413), redacted JSON logs with `X-Request-Id`. The DVLA proxy (`api/vehicle-enquiry.js`) caches results and rate-limits 30 requests/min per IP.
- **Analytics daily dates:** use `d.day::date::text`. Earlier code returned timestamps that the charts misread.
- **Local Postgres for tests:** set `PARKING_TEST_DATABASE_URL` to a disposable database with 001–010 applied, or the database tests skip. PGlite doesn't work (it allows one connection); `embedded-postgres` from npm does. On macOS start Postgres with `-k ''` (TCP only).

## Venue admin
- Shell and screens: `src/components/AdminShell.js` (sidebar on desktop, top bar + dropdown menu below 1024px), `src/components/AdminScreens.js` (Registrations, Message drivers, Team, Venue settings, Pause dialog, Draft overview, Sign in), styles in `AdminShell.css` (v3 tokens, light and dark, spring motion with a reduced-motion fallback).
- Venue settings saves automatically ~0.9s after the last change. One-off closures live under Venue settings › Hours and visits.
- API used by the admin: `venue` (includes `summary.last_visit_at`, `summary.area_counts`, `archived_by`, `sms_usage`), `registrations` (`phone_last3`), `set-role`, `invite` with `role`, `bulk-move` with `visits` (up to 500), `draft` / `save-draft` / `delete-draft` (`publish` clears the draft), `billing-checkout` / `billing-portal` / `billing-status`.
- Owners can invite another owner (doesn't use a staff place) and change access; the last owner can't be demoted.
- `{area}` in move wording is filled in for every move type, falling back to "the car park".

## Church integrations (migration 004)
- Code: `neon/functions/integrations.mjs`, `src/components/ParkingIntegrations.js`, tests in `tests/neon-integrations.test.mjs`.
- Integration actions run on the function's own pool with an explicit actor, not as `movemate_parking_web`, because they need tokens the web role must never read. Every SQL function they call re-checks ownership.
- Synced special hours have `source = 'planning_center'`; sync only replaces its own rows from today on. Don't drop that `source` filter or hand-set hours get wiped.
- The Planning Center API shapes are mocked in tests, not tried against a live account. Test with a real Planning Center sandbox before launch.
- Proclaim/MediaShout/EasyWorship guidance is based on not finding any RSS or web text feature in their docs; confirm with those vendors.

## Operator console (migration 005)
- Code: `neon/functions/operator.mjs`, `src/components/OperatorConsole.js`, route `/operator`, tests `tests/neon-operator.test.mjs` and `src/components/OperatorConsole.test.js`.
- Operator actions are `op-*`, run on the function's own pool (sees every venue). `runOperatorAction` checks the caller is an operator first and support-role writes are limited to `SUPPORT_WRITES`. Keep every new write calling `audit()`.
- `op-overview` shows `past_due` counts and Stripe config status; `op-venue` shows billing fields and `sms_usage`.
- "Create account" can't create a Neon Auth user directly; it creates the venue and an owner invite, and accepting the invite makes them owner.
- The Users list reads `neon_auth."user"` or `neon_auth.users_sync` if present; column names are picked defensively because they differ between Neon Auth versions. Check it against the real project.

## Figma (file `WZ84wMgGElsOUgjyi6VHvX`)
- Colours use the `v3 / Colour` variables: Light mode 45:4, Dark mode 45:5. Every screen has a Light and a Dark version.
- **Gotcha:** cloning a frame drops paint opacity on tint fills that are bound to variables, and the loss only shows up in the *next* `use_figma` call. After cloning, repair the opacity by matching layers by name or path against the source.
- **Gotcha:** text inside component instances on a fresh clone isn't reachable until the next call, so set those labels in a second call.
- **Gotcha:** rebinding fills on a nav item in a freshly cloned frame rendered it solid black. Swap in a cloned nav item that already has the right style instead.
- Cards use the `page` token, not `surface`, because `surface` is the same colour as the page background.
- Screens must fit their frame without scrolling (1440×900, 768, 360×800, Duo 466×678 / 890×626). Tighten the layout; don't make frames taller.
- **Not done:** tablet (768) Analytics frames.

## Still to do
- **Frontend wiring:** the setup flow (`VenueSetup.js`, Draft overview) still saves drafts to `localStorage`; switch it to `draft` / `save-draft` / `delete-draft` so drafts follow the owner across devices. Add upgrade and "Manage billing" buttons (`billing-checkout` / `billing-portal`) and an SMS allowance meter (`sms_usage`) to the admin.
- **Contact MoveMate:** there's no support address or page to link to; the analytics upsell stays as text until one exists.
- **Live testing:** Stripe (test mode), Twilio webhooks and Planning Center have only been tested with mocks and a local database.
