# Architecture review (2026-12-04)

## Scope note

The brief asked whether native Swift and Apple frameworks could replace custom code. MoveMate has no Apple code: it is a React web app with Node and Deno backends. That part of the brief does not apply. The same test was used for the platform this app runs on instead: whether built-in Node or browser features could replace a dependency.

## 1. Architecture before

```
Browser (React, CRA)
 ├─ /park/:venue/:area, /admin/setup, /admin/venues, /attendant, /operator, /parking/privacy
 │     └─ parkingApi.js ──► Neon function (neon/functions/parking.mjs) ──► Postgres (RLS + SQL functions)
 │                                ├─ communications.mjs (Twilio, Resend)
 │                                ├─ integrations.mjs (Planning Center)
 │                                └─ operator.mjs (operator console)
 ├─ /  (home screen: generic driver / blocked driver / admin login)
 │     └─ fetch ──► Supabase edge functions (6) ──► Supabase Postgres  ← second backend
 └─ DVLA lookup ──► Vercel /api/vehicle-enquiry (node-fetch)
                    Vercel /api/test, /api/simple-test   ← unused, public
```

Dependencies: node-fetch, @supabase/supabase-js (npm) and web-vitals were installed but not needed.

## 2. Changes made (each verified by the full test run)

| # | Change | Engineering benefit | Tests after |
|---|---|---|---|
| 1 | Deleted `api/test.js`, `api/simple-test.js` and their dev-proxy mounts | Two public endpoints that nothing used and that told anyone the server was reachable are gone | Jest 48/48, functions 6/6 |
| 2 | Deleted `src/reportWebVitals.js` and `src/logo.svg`, and removed `web-vitals` | Never imported (CRA scaffold leftovers) | as above |
| 3 | Removed the `export { … }` block at the end of `App.js` | It re-exported `Common.js` components that nobody imported from `App`. Leaving it there blurs which file owns those components | as above |
| 4 | `api/vehicle-enquiry.js` uses Node's built-in `fetch`, with a 10s timeout; removed `node-fetch` | One fewer runtime dependency. Same approach as the Neon functions. A stuck DVLA call no longer holds the function until the platform timeout | Jest 48/48 |
| 5 | Removed the `@supabase/supabase-js` npm package | The edge functions import it from `esm.sh`, so the npm copy was never loaded. The edge-function tests intercept the import themselves | functions 6/6 |
| 6 | The DVLA handler test now declares `@jest-environment node` | It tests server code, so it now runs on Node's real built-ins rather than jsdom stand-ins | Jest 48/48 |

Net: about 200 lines and 3 dependencies removed, with no change to behaviour.

## 3. Architecture after

Same shape as before, minus the dead endpoints and dependencies. **The two-backend split is still there** (section 4.1). It is the one structural problem that matters, and removing it is a product decision, not a refactor.

## 4. Remaining technical debt (priority order)

### 4.1 Two backends own the same domain (high)
- **What:** the `/` home flow (generic driver registration, blocked-driver alerts, password admin dashboard) runs on Supabase: 6 edge functions, `AdminDashboard.js` and the Supabase-specific half of `App.js`, about 2,500 lines plus tests. The venue product (`/park/...`, `/admin/venues`) runs on Neon. Each has its own venues, registrations, SMS sending, rate limits, admin sign-in and privacy rules.
- **Why it matters:** there are two sources of truth for venues and registrations, and two places to apply every security fix. Twilio credentials live in both. The Supabase admin uses its own password and session token; Neon uses verified-email sign-in with RLS.
- **Recommendation:** retire the Supabase path. Point `/` at the venue product (marketing page plus "set up a venue"), drop `AdminDashboard.js`, `supabase/`, `deploy-functions.sh`, `src/config.js`, the `supabase` dev dependency and `test:functions`. `DriverRegistration` and `BlockedDriverInput` in `App.js` then lose every `parkingVenue ? … : …` branch (33 references).
- **Blocked on:** confirming nobody still uses the generic `/` flow or the Supabase admin in production, and whether any Supabase data needs migrating.

### 4.2 Hard-coded Supabase project fallback (medium; goes away with 4.1)
`src/config.js` falls back to a fixed project URL and anon key. A build with no environment set quietly talks to that project. The key is public by design, but the silent fallback hides configuration mistakes.

### 4.3 Plan limits defined twice (medium)
`parking_plan_limits` in SQL is authoritative. `PLAN_LIMITS` in `src/parkingApi.js` duplicates it. That is fine for the pre-signup pricing table, but `ParkingDashboard.js:394` also uses it as a fallback for live venues, which can show limits the server won't enforce. Make the dashboard use only `venue.plan.limits`, and serve the pricing table from a public endpoint if the two drift.

### 4.4 Tailwind is nearly unused (low)
`index.css` loads `@tailwind base/components/utilities`, but the app is styled with its own CSS (`Parking.css`, `AppStyles.css`, `VenueSetup.css`). Removing Tailwind would drop three dev dependencies and a PostCSS step. It wasn't done here because Tailwind's base reset (preflight) affects global styles, so removing it needs a visual check of every screen.

### 4.5 Large components (low)
`App.js` (≈1,150 lines), `AdminDashboard.js` (≈960), `OperatorConsole.js` (≈730) and `ParkingDashboard.js` (≈700). Most of `App.js` and all of `AdminDashboard.js` disappear with 4.1. Don't split them before that.

### 4.6 State ownership (acceptable)
- Server state: Postgres via SQL functions and RLS, which is the single authority for permissions, limits and rate limits.
- Client state is local `useState`, with no global store. That is the right fit for this size of app.
- Browser storage holds four items, each with one owner:

| Key | Storage | Owner | Holds |
|---|---|---|---|
| Venue setup draft | localStorage | `VenueSetup` | The unfinished setup draft |
| Attendant's last venue | localStorage | `ParkingAttendant` | Last venue picked |
| Pending staff invite | localStorage | `ParkingDashboard` | Invite token, kept across sign-in |
| Admin session | sessionStorage | `App` | Supabase admin session (goes with 4.1) |

There are no competing sources apart from 4.1 and 4.3.

### 4.7 Documentation drift (low)
`BUG_FIXES.md` still mentions `/api/test`, and `docs/HANDOFF.md` describes a branch state that no longer exists. Fold the parts that are still true into the README.

## 5. Kept on purpose
- `express` and `dotenv`: used by `setupProxy.js` so DVLA lookups work under `npm start` without `vercel dev`.
- `@neon/neon-js`: loaded lazily for Neon Auth in `parkingApi.js`.
- The CSV parser in `ParkingIntegrations.js`: 25 lines, tested, and a library would add size for no gain.
- The separate modules `parking.mjs`, `communications.mjs`, `integrations.mjs` and `operator.mjs`: each keeps different credentials away from the web database role. Merging them would weaken that separation.
