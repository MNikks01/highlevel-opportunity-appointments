# 02. Technical Design: booking appointments against an opportunity

## Scope

An add-on on the HighLevel API v2, using a sub-account token with calendar events, opportunities and contact notes scopes. It books appointments for a deal, keeps the deal-to-appointment link and the deal's meeting timeline, and moves the deal's pipeline stage from appointment outcomes.

## Flow

```
POST /v1/locations/:loc/opportunities/:opp/bookings  (Idempotency-Key)
  └─ bookings(requested) + job booking.create            [same transaction]
booking.create (saga, journaled in booking_steps):
  1 appointment   create on the deal's contact, description carries [booking:<id>]
  2 stage:booked  rule for this pipeline, forward-only
  3 note          note on the contact, also carrying the marker
HighLevel ─ signed webhook ─► POST /v1/webhooks/highlevel ─► dedupe ─► applyAppointment ─► job booking.stage
reconciler (every RECONCILE_MINUTES, one job per period) ─► GET each active appointment ─► applyAppointment
```

| Table | Purpose |
|---|---|
| `bookings` | The deal link and the last HighLevel view (status, times, `appointment_updated_at`). A partial unique index stops the same deal being double-booked at one time |
| `booking_steps` | Saga journal: `pending` before each remote write, `done` or `skipped` after |
| `booking_events` | Status history, with source (api, webhook or reconcile) |
| `stage_rules` | Per pipeline: trigger → stage, plus `forward_only`. Stage ids are validated against HighLevel when saved |
| `webhook_events` | Delivery ids, for deduplication |
| `jobs`, `audit_log` | The same queue engine as the sibling projects, plus an audit trail |

## Correctness under failure

| Failure | Handling |
|---|---|
| Duplicate API request | Same `Idempotency-Key` returns the same booking. The same deal and time gives 409 |
| Create committed but response lost | Step 1 is `pending`. The retry first lists the contact's appointments for the marker and adopts the match, so nothing is booked twice |
| Note committed but response lost | Same approach: the contact's notes are checked for the marker before writing |
| Slot taken or invalid calendar (4xx from HighLevel) | Terminal: the booking fails with HighLevel's message. No stage move, no note |
| Deal missing, in another sub-account, or not open | Terminal, before any write |
| Transient 5xx or network error | Reads retry in the client. Writes retry as a job, through the journal. Durable progress refreshes the attempt budget |
| 429 | The job is deferred until `retry-after`, without spending an attempt |
| Webhook delivered twice | `webhook_events` primary key: the second delivery is a no-op |
| Webhook out of order (older event late) | Ignored if its `dateUpdated` is older than the last one applied |
| Webhook never arrives, or the appointment is deleted | Reconciliation reads the current state. A missing appointment counts as cancelled |
| Stage move would go backwards | Skipped with the reason (forward-only), e.g. a deal already at "Proposal sent" |
| Same trigger seen again | The `stage:<trigger>` step is done once per booking |

Applying an appointment's state happens in one transaction: lock the booking, stale check, update, event row, and enqueue the stage job with key `stage:<booking>:<status>`. Stage moves are remote calls, so they run in their own job.

## Webhook security

- The webhook route is the only `/v1` route without the API key. It authenticates by **RSA-SHA256 over the raw body** (header `x-wh-signature`), using HighLevel's public key in `WEBHOOK_PUBLIC_KEY`.
- The raw bytes are kept by the JSON parser, so the signature check covers exactly what was received.
- In live mode without a key, the route answers 503, and outcomes arrive only through reconciliation. In sandbox mode the service generates a key pair to sign its simulated deliveries.
- Once verified, the route always answers 2xx, so HighLevel doesn't retry endlessly. Unknown appointments are recorded as ignored.

The header name, algorithm and payload shape come from HighLevel's webhook docs as I understand them. They are **not yet confirmed** against a live delivery.

## Other security

- API key in front of everything except webhooks, required in live mode, compared in constant time.
- Strict schemas on every input. Ids are allow-listed. Times must be ISO 8601 with an offset, at least a minute ahead and within a year, and meetings last at most 8 hours.
- Per-caller rate limit, security headers, a CSP with hashes for the UI, and a 256 KB body limit.
- CI: `npm audit`, CodeQL and a Trivy image scan.

## Observability

- **Prometheus metrics:** `bookings_total{status}`, `stage_moves_total{trigger,result}`, `webhooks_total{result}`, `appointment_status_updates_total{source,result}`, `remote_requests_total`, `job_*`.
- **Logs and traces:** JSON logs with trace ids, and OpenTelemetry spans per job and per HighLevel call.

## Honest limits

1. **The deal link exists only in this add-on.** HighLevel's UI shows the appointment on the contact only.
2. **Reschedules made in HighLevel are synced** (times update). Rescheduling through this API isn't built.
3. **Only appointments booked through this add-on** are linked to deals.
4. **Endpoints other than create-appointment** (get and update appointment, contact appointments, opportunities, pipelines, notes) and their envelopes are taken from the docs index. They're not yet tested with a real token.
5. **Merging duplicate opportunities** is a separate request and isn't covered.
