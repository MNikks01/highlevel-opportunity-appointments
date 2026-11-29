-- Job queue (leases, fencing, backoff, dead-letter).
CREATE TABLE jobs (
  id bigserial PRIMARY KEY,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'dead')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL,
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_ready ON jobs (run_at, id) WHERE status = 'queued';

-- One booking = one appointment made for one opportunity (deal). The deal link lives here because
-- HighLevel appointments only reference a contact.
CREATE TABLE bookings (
  id uuid PRIMARY KEY,
  location_id text NOT NULL,
  opportunity_id text NOT NULL,
  contact_id text,
  pipeline_id text,
  calendar_id text NOT NULL,
  start_time timestamptz NOT NULL,
  end_time timestamptz,
  title text,
  assigned_user_id text,
  status text NOT NULL CHECK (status IN ('requested', 'booked', 'failed', 'cancelled')),
  appointment_id text UNIQUE,
  appointment_status text,
  appointment_updated_at timestamptz,
  error text,
  actor text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- The same deal cannot be double-booked at the same time through this service.
CREATE UNIQUE INDEX one_booking_per_slot ON bookings (opportunity_id, start_time) WHERE status IN ('requested', 'booked');
CREATE INDEX bookings_active ON bookings (status, start_time);
CREATE INDEX bookings_opportunity ON bookings (opportunity_id, start_time);

-- Saga journal: appointment, note, and one stage step per trigger (booked, showed, ...).
CREATE TABLE booking_steps (
  booking_id uuid NOT NULL REFERENCES bookings(id),
  step text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'done', 'skipped')),
  detail text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (booking_id, step)
);

-- Status history from webhooks, reconciliation and our own actions.
CREATE TABLE booking_events (
  id bigserial PRIMARY KEY,
  booking_id uuid NOT NULL REFERENCES bookings(id),
  source text NOT NULL CHECK (source IN ('api', 'webhook', 'reconcile')),
  appointment_status text,
  result text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

-- Per pipeline: which stage an opportunity moves to when its appointment is booked, confirmed, showed, ...
CREATE TABLE stage_rules (
  location_id text NOT NULL,
  pipeline_id text NOT NULL,
  rules jsonb NOT NULL,
  forward_only boolean NOT NULL DEFAULT true,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (location_id, pipeline_id)
);

-- Webhook deliveries, deduplicated by id (HighLevel retries deliveries).
CREATE TABLE webhook_events (
  id text PRIMARY KEY,
  type text NOT NULL,
  result text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  location_id text,
  booking_id uuid,
  action text NOT NULL,
  actor text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL DEFAULT now()
);

-- Sandbox HighLevel (sandbox mode only).
CREATE TABLE sbx_pipelines (location_id text NOT NULL, id text PRIMARY KEY, name text NOT NULL, stages jsonb NOT NULL);
CREATE TABLE sbx_opportunities (id text PRIMARY KEY, location_id text NOT NULL, name text NOT NULL, contact_id text NOT NULL, pipeline_id text NOT NULL, stage_id text NOT NULL, status text NOT NULL);
CREATE TABLE sbx_appointments (
  id text PRIMARY KEY, location_id text NOT NULL, calendar_id text NOT NULL, contact_id text NOT NULL,
  start_time timestamptz NOT NULL, end_time timestamptz NOT NULL, title text, description text, status text NOT NULL,
  assigned_user_id text, date_updated timestamptz NOT NULL DEFAULT now()
);
-- HighLevel's free-slot validation, simplified: one live appointment per calendar start time.
CREATE UNIQUE INDEX sbx_appointments_slot ON sbx_appointments (calendar_id, start_time) WHERE status NOT IN ('cancelled', 'invalid');
CREATE TABLE sbx_notes (id text PRIMARY KEY, contact_id text NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
