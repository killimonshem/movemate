# Handoff notes (2026-12-02)

Notes for anyone (human or agent) picking up the `codex/venue-setup` branch.

## State
- **Nothing is committed.** All production-hardening, screen feed, and attendant work is uncommitted on `codex/venue-setup`.
- Verified at hand-off: 39 Jest tests and 6 function tests pass, `tests/neon-parking.test.mjs` passes against a fresh Postgres (001 → 002 → 003, with 003 run twice), ESLint is clean, and `npm run build` compiles.
- Migrations must run in order. `003_production_hardening.sql` is written to run safely more than once; keep it that way.

## Things that aren't obvious
- **The database decides what each plan can do.** `parking_plan_limits` and `parking_venue_limits()` are the source of truth. `PLAN_LIMITS` in `src/parkingApi.js` only controls what the UI shows, so change both together.
- **Only the operator can change a plan.** `set_parking_venue_plan` does it. `save_parking_venue` deliberately ignores any tier sent on edit. Stripe or billing isn't connected yet; the operator SQL is in `neon/README.md`.
- **A lapsed trial falls back to Starter limits.** That happens in `parking_effective_tier`; no data is deleted.
- **`reserve_parking_driver_move` returns an `outcome` column** (`not_found` / `cooldown` / `sent`). Every lookup counts toward the 60/hour/venue limit, including misses, so plates can't be guessed by trying them. Don't "optimise" misses out of the count.
- **Cooldowns ignore failed texts**, so a failed send doesn't block a retry.
- **Screen feed:** `GET /screen-feed?token=…` is public on purpose (ProPresenter can't send auth headers). The token is the only secret: it's returned to owners only and changes when the feed is set up again. The XML is escaped, and `PARKING_APP_URL` must be set or the RSS `<link>` falls back.
- **`recent-moves` never returns phone numbers.** Keep it that way; staff see it on their phones.
- **Analytics daily dates:** use `d.day::date::text`. Earlier code returned timestamps that the charts misread.
- **Local Postgres on macOS:** start it with `-k ''` (TCP on localhost:55432 only). The default Unix socket path inside the scratch directory is too long.

## Church integrations (migration 004)
- Code: `neon/functions/integrations.mjs`, `src/components/ParkingIntegrations.js`, tests in `tests/neon-integrations.test.mjs`.
- Integration actions run on the function's own pool with an explicit actor (like `sendInvite`), not as `movemate_parking_web`, because they need tokens the web role must never read. Every SQL function they call re-checks ownership.
- Synced special hours have `source = 'planning_center'`; sync only replaces its own rows from today on. Don't drop that `source` filter or hand-set hours get wiped.
- The Planning Center API shapes (plans → plan_times, People `include=phone_numbers,field_data`) are mocked in tests, not tried against a live account. Test with a real Planning Center sandbox before launch.
- Proclaim/MediaShout/EasyWorship guidance is based on not finding any RSS or web text feature in their docs; confirm with those vendors.

## Operator console (migration 005)
- Code: `neon/functions/operator.mjs`, `src/components/OperatorConsole.js`, route `/operator`, tests `tests/neon-operator.test.mjs` and `src/components/OperatorConsole.test.js`.
- Operator actions are `op-*`, run on the function's own pool (sees every venue). `runOperatorAction` checks the caller is an operator first and support-role writes are limited to `SUPPORT_WRITES`. Keep every new write calling `audit()`.
- "Create account" can't create a Neon Auth user directly (sign-in is email magic link); it creates the venue and an owner invite, and accepting the invite makes them owner (`parking_invites.role`, new in 005).
- The Users list reads `neon_auth."user"` or `neon_auth.users_sync` if present; column names are picked defensively because they differ between Neon Auth versions. Check it against the real project.
- `parking_venue_limits()` now merges `parking_venues.limit_overrides` over the plan.

## Figma (file `WZ84wMgGElsOUgjyi6VHvX`)
- Colours use the `v3 / Colour` variables: Light mode 45:4, Dark mode 45:5. Every screen has a Light and a Dark version.
- **Gotcha:** cloning a frame drops paint opacity on tint fills that are bound to variables, and the loss only shows up in the *next* `use_figma` call. After cloning, repair the opacity by matching layers by name or path against the source.
- **Gotcha:** text inside component instances on a fresh clone isn't reachable until the next call, so set those labels in a second call.
- Cards use the `page` token, not `surface`, because `surface` is the same colour as the page background.
- Screens must fit their frame without scrolling (1440×900, 768, 360×800, Duo 466×678 / 890×626). Tighten the layout; don't make frames taller.
- Section 12 (desktop, y≈24716) holds the Integrations tab, the Screens open-feed picker and 10 operator console screens, Light and Dark. Tablet/mobile versions of Integrations and the open-feed picker are in their own sections; the operator console is desktop-only (it's for MoveMate staff at a desk).
- Every venue sidebar and nav drawer now has an Integrations item.
- **Gotcha:** rebinding fills on a nav item in a freshly cloned frame rendered it solid black. Swap in a cloned nav item that already has the right style instead.
- **Not done:** tablet (768) Analytics frames.

## Open decisions (need the owner)
- Billing provider and how the trial converts to paid.
- Whether the 12-month retention purge runs on a schedule (Neon cron or an outside scheduler). The function exists, but nothing runs it yet.
- When to commit or open a PR. The diff is large; splitting it into backend migration, frontend, and Figma-related docs would make review easier.

## Venue admin redesign (2026-12-13)
- Shell and screens: `src/components/AdminShell.js` (sidebar on desktop, top bar + dropdown menu below 1024px), `src/components/AdminScreens.js` (Registrations, Message drivers, Team, Venue settings, Pause dialog, Draft overview, Sign in), styles in `AdminShell.css` (v3 tokens, light and dark via `prefers-color-scheme`).
- Venue settings saves automatically ~0.9s after the last change via `saveParkingVenue`. One-off closures (special hours) now live under Venue settings › Hours and visits; there is no separate nav item.
- The `venue` action now also returns `summary.last_visit_at` and `summary.area_counts` (active cars per area) for the Overview.
- Design items the backend can't do yet: password sign-in (sign-in is a magic link), owner invites and changing a member's role, bulk texts to "failed" or picked plates, masked phone numbers in the vehicle record, "paused by <name>", `{area}` in move wording.



### Admin redesign: backend additions (migration 006)
- Run `neon/migrations/006_admin_redesign.sql` after 001-005. It adds `parking_venues.archived_by`, a stored `parking_visits.phone_last3` column (the only phone data the web role can read), owner invites (`create_parking_invite` with a role; owner invites don't use a staff seat), `set_parking_member_role` (the last owner can't be demoted), bulk texts to a chosen list of visits, and `{area}` in single and bulk move wording.
- New API actions and fields: `set-role` (parking); `invite` takes `role`; `bulk-move` takes `visits` (uuid list, up to 500); `registrations` returns `phone_last3`; `venue` returns `archived_by`, `last_visit_at` and `area_counts`.
- Checked on a local Postgres 16 with 001-006 applied: `npm run test:parking` passed 7/7, plus a direct check of the new functions (role rules, owner invites, archived_by, phone masking, `{area}`, chosen-visit bulk texts).

### Still needed outside the code
- **Password sign-in** needs **email and password switched on in the Neon Auth settings**; until then only sign-in links work. Reset links go to `/admin/venues?reset=1&token=…`.
- **`{area}` for saved-vehicle and driver-initiated moves.** Those functions still only fill `{plate}` and `{venue}`, so the approved move templates don't use `{area}`.
- **Draft venues.** A draft only exists as a half-finished setup saved in the browser (`movemate_venue_setup_v1`), so the Draft overview only appears on that browser. Showing drafts across devices needs a server-side draft state.
- **Contact MoveMate.** There's no support address or page to link to; the analytics upsell stays as text until one exists.
