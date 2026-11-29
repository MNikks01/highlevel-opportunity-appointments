import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const bookingsTotal = new client.Counter({ name: 'bookings_total', help: 'Bookings by final status', labelNames: ['status'] as const, registers: [registry] });
export const stageMovesTotal = new client.Counter({ name: 'stage_moves_total', help: 'Pipeline stage moves by trigger and result', labelNames: ['trigger', 'result'] as const, registers: [registry] });
export const webhooksTotal = new client.Counter({ name: 'webhooks_total', help: 'Webhook deliveries by result', labelNames: ['result'] as const, registers: [registry] });
export const statusUpdatesTotal = new client.Counter({ name: 'appointment_status_updates_total', help: 'Appointment status changes applied, by source and result', labelNames: ['source', 'result'] as const, registers: [registry] });
export const remoteRequests = new client.Counter({ name: 'remote_requests_total', help: 'Calls to HighLevel (or the sandbox)', labelNames: ['api', 'op', 'result'] as const, registers: [registry] });
export const rateLimitDeferrals = new client.Counter({ name: 'rate_limit_deferrals_total', help: 'Jobs parked until a rate limit window resets', labelNames: ['api'] as const, registers: [registry] });
export const jobAttempts = new client.Counter({ name: 'job_attempts_total', help: 'Job attempts by kind and outcome', labelNames: ['kind', 'outcome'] as const, registers: [registry] });
export const queueDepth = new client.Gauge({ name: 'job_queue_depth', help: 'Jobs by status (sampled on scrape)', labelNames: ['status'] as const, registers: [registry] });
