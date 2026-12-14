# MoveMate Venue Package & Rollout Guide

This guide outlines how MoveMate is packaged, configured, and rolled out to partner venues.

## 1. Service Packages

| Package | Best For | Included (enforced server-side) |
| --- | --- | --- |
| **Starter Site** (`£29/mo`) | Pubs, clinics, churches, single car parks | Whole-venue QR or up to 3 areas, staff move requests, blocked-driver alerts, up to 300 SMS/month, weekly hours, saved regulars, venue screen feed, owner + 2 staff, 30-day analytics |
| **Pro Venue** (`£69/mo`) | Event venues, hotels, gyms, stadiums | Everything in Starter, up to 100 areas, up to 2,000 SMS/month, special hours and closures, message all active drivers, up to 25 staff, 90-day analytics and CSV export |
| **Venue Group** (`Custom`) | Hospitality groups, councils, multi-site estates | Everything in Pro Venue, up to 10,000 SMS/month, arrival confirmation texts, up to 200 staff per venue, assisted rollout |

Every venue starts with a 14-day trial of the plan chosen at setup. Venues can subscribe via Stripe Checkout (`billing-checkout`) and manage payment details via the Billing Portal (`billing-portal`), or be marked paid with `public.set_parking_venue_plan` (see `neon/README.md`). Unpaid venues fall back to Starter limits when the trial ends.

## 2. 10-Minute Venue Onboarding Checklist

1. **Create Venue (`/admin/setup`)**:
   - Enter venue name, optional site name/address, logo (PNG, scaled down automatically, or SVG up to 400 KB), and driver instructions (e.g. *"Keep fire lane clear"*).
   - Choose **Registration rules**: `Any time` or `Set weekly hours` (supports overnight closing times in UK `Europe/London` time).
   - Choose visit expiry (`At closing time` or `2–24 hours`), blocked-driver alerts (`on` for self-park venues, `off` for valet/steward-only sites), and optional saved details / arrival confirmation SMS.
   - Add named **Parking areas** (e.g. `Main Car Park`, `Overflow`, `VIP`) if staff need to know which zone a car is in.
   - Publish using your verified work email via Magic Link.
2. **Print & Place Signage (`/admin/venues` → `Resources`)**:
   - Download or print A4/A5 PDF posters for each parking area.
   - Scan each printed poster with a smartphone camera before laminating to verify the live `/park/<venueId>/<areaId>` URL.
   - Mount posters at car park entry points, overflow gates, and reception check-in desks.
3. **Add Event Overrides & Staff (`/admin/venues` → `Special hours` & `Team`)**:
   - Add upcoming matchdays, late-night events, or holiday closures under **Special hours**.
   - Invite stewards, receptionists, or duty managers under **Team** (`staff` role can view registrations, send move requests, check out departing cars, and view analytics without changing venue settings or billing).
4. **Go Live & Weekly Review (`/admin/venues` → `Analytics`)**:
   - Track daily visits, peak arrival hours, and area utilisation.
   - Export privacy-safe CSV reports (plates, vehicle descriptions, areas, timestamps—never driver phone numbers).

### Car park staff view (`/attendant`)

Stewards working outside sign in at `/attendant` with the email they were invited with. It's built for phones: search by plate, see cars currently registered with make, colour and area, tap **Text driver to move** or **Car has left**, and see blocked-driver alerts from the last 30 minutes at the top. If the venue screen feed is on, staff can clear screen alerts from here too. Owners reach it from the console header ("Car park staff view").

### Churches: Planning Center, presentation software and member lists

- **Screens tab**: choose your presentation software (ProPresenter, OBS/vMix, EasyWorship, Proclaim, MediaShout or other) to get the right link and setup steps.
- **Integrations tab**: connect Planning Center to open registration around service times, invite your car park team from a People list, and import regulars' plates from a People custom field. Or upload a CSV of regulars from any church database.

## 3. Privacy & Compliance Guarantees

- **Zero Phone Exposure**: Neither venue staff nor blocked drivers can see a registered driver’s phone number. All move requests are dispatched server-side via Twilio.
- **Automatic Contact Purge**: Visit phone numbers are cleared immediately when staff click **End visit** and hourly via the `parking-contact-cleanup` cron trigger once `expires_at` passes.
- **Attendee Opt-Out & Deletion (`/parking/privacy`)**: Regular attendees who opt in to save their plate for future visits can verify their UK mobile via SMS OTP at any time to delete their saved details across all MoveMate venues.
- **Abuse Protection**: 2-minute per-vehicle move-request cooldowns (failed texts don't count), 60 public driver lookups per venue per hour (misses count too, so plates can't be probed), 5 registrations per mobile number per hour, and UK registration + `+447` mobile validation.
- **Retention**: plates, vehicle details and visit times are deleted after 12 months. Verified deletion on `/parking/privacy` also removes the number from visits in progress.
- **Imported regulars**: owners must confirm members agreed to parking texts before any import; imports are stamped with who and when and can be removed in bulk.
- **Venue screens**: the screen feed shows plates only, never phone numbers, and its link can be replaced at any time from the Screens tab.
