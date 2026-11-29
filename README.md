# 03. Implementation & Demo Guide: HighLevel appointments on deals

Books HighLevel appointments against an opportunity (a deal). The deal keeps its meeting history, and its pipeline stage follows the meeting's outcome, through signed webhooks or reconciliation. Built as a standalone add-on, because HighLevel is closed source. **Docs:** [01 Product Opportunity Brief](docs/01-product-opportunity-brief.md) · [02 Technical Design](docs/02-technical-design.md) · this page.

**Team fit is not confirmed** (likely CRM / Opportunities).

## What is implemented

- **Booking saga:**
  - Creates the appointment on the deal's contact, moves the "booked" stage and writes a note.
  - Every step is journaled. Lost responses are recovered by a marker, so nothing is booked twice.
  - Taken slots fail with HighLevel's reason.
  - Requests are idempotent, and the same deal can't be booked twice at one time.
- **Outcomes:**
  - Signed webhooks (RSA-SHA256 over the raw body) are deduplicated and ordered by `dateUpdated`.
  - A reconciliation job per period catches missed webhooks and deleted appointments.
  - Cancelling through HighLevel is supported.
- **Stage rules per pipeline:** booked, confirmed, showed, no-show and cancelled each map to a stage. They're validated against the pipeline and forward-only by default.
- **Deal timeline** and per-booking history (steps and events).
- **Platform:** Postgres job queue (leases, fencing, backoff, deferral), audit log, JSON logs with trace ids, Prometheus, OpenTelemetry, API key, rate limit, CSP, graceful shutdown.
- **Sandbox:** a pipeline, deals, a calendar with slot validation, notes, and simulated webhooks signed with a local key.

**Limits:**
- The deal link exists only in this add-on. HighLevel's UI still shows the appointment on the contact.
- Only create-appointment is verified against the public docs. The other endpoints and the webhook signature format are **assumptions, not tested live**.

## Run it locally

```bash
npm ci
npm run dev            # http://localhost:3000, then Seed, pick a deal, Book, then mark it showed or no-show
```

Full stack (Postgres 16, API, 2 workers, Jaeger at :16686):

```bash
docker compose up --build -d
BASE=http://localhost:3000 scripts/smoke.sh
```

Checks: `npm run check` (lint, typecheck, tests) and `npm run chaos -- 200 0.2`. Settings are in [.env.example](.env.example).

## Test results (2026-11-29, local machine)

| Check | Result |
|---|---|
| Unit, integration and API tests (Vitest, embedded Postgres) | **17 passed**. Covers the full saga, idempotent requests and the slot index, lost create and note responses recovered (no duplicates), a taken slot failing cleanly, deals missing or not open, forward-only skips, webhook showed and no-show moves, duplicate and stale webhooks ignored, unknown appointments ignored, reconciliation of missed and deleted appointments, cancel, idempotent status apply, 40 bookings under 20% faults with lost responses, the API (timeline, signed webhook, forged webhook 401, validation, stage-rule validation, API key except on webhooks, rate limit, CSP, live mode without a webhook key gives 503), signature verification, and the HTTP client's documented create body |
| Chaos: 200 deals, 4 workers, **20%** failures plus 10% lost write responses; outcomes half by webhook (each delivered twice, plus a stale event) and half by reconciliation only | **200 / 200** booked, exactly 200 appointments and 200 notes, every outcome applied, **0** wrong stages, 0 dead jobs, and all 100 stale events ignored. Also passed at 500 deals with **30%** failures |
| `scripts/smoke.sh` against the built service (embedded Postgres) | Passed. A slot clash was refused with HighLevel's message. "Showed" by webhook moved the deal to "Meeting held". A forged webhook got 401. A no-show with no webhook was found by reconciliation, and the deal moved to "No-show follow-up" |

All results come from **synthetic sandbox data**.

## Known limitations and next steps

1. **Untested live endpoints and webhook format.** Next: a Marketplace app on a test sub-account, to confirm envelopes and signature.
2. **The deal link isn't visible inside HighLevel.** Next: write the booking reference into an opportunity custom field ("Next meeting").
3. **No reschedule through this API.** Reschedules made in HighLevel are synced.
4. **One API key, and the rate limit is in-memory per instance.**
5. **Not pushed, deployed or shared anywhere.**
