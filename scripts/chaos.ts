/**
 * Chaos run: N deals booked at once by 4 workers with injected HighLevel failures (and writes whose
 * response is lost); then random outcomes, half delivered as webhooks (some twice, some out of order)
 * and half left for reconciliation. Checks every deal ends with one appointment, one note and the
 * stage its final outcome requires.
 * Usage: npm run chaos -- <deals=200> <faultRate=0.2>
 */
import { pino } from 'pino';
import { requestBooking } from '../src/booking/service.js';
import { handleWebhook } from '../src/booking/webhook.js';
import { createDb } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { SandboxClient } from '../src/highlevel/sandbox.js';
import { buildHandlers } from '../src/jobs/handlers.js';
import { JobQueue } from '../src/jobs/queue.js';
import { Worker } from '../src/jobs/worker.js';
import { withReadRetries } from '../src/retry.js';
import { DEMO, seedSandbox, setSandboxStatus } from '../src/sandbox/seed.js';

const [n = 200, faultRate = 0.2] = process.argv.slice(2).map(Number);
let s = 9;
const random = () => { s = (s * 1103515245 + 12345) % 2 ** 31; return s / 2 ** 31; };
const log = pino({ level: 'silent' });
const db = createDb('memory://');
await migrate(db);
const hl = withReadRetries(new SandboxClient(db, { rate: faultRate, lostResponseRate: faultRate / 2, random }), { retries: 3, baseMs: 5 });
const queue = new JobQueue(db, { leaseSeconds: 5, maxAttempts: 8, backoffBaseMs: 5, backoffCapMs: 50 });
const workers = Array.from({ length: 4 }, () => new Worker(queue, buildHandlers({ db, hl, queue, log }), log, { concurrency: 2, leaseSeconds: 5, pollMs: 5 }));
workers.forEach((w) => w.start());
const idle = async () => { for (let i = 0; i < 12_000; i++) { const q = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE status IN ('queued','running')")).rows[0]!.n; if (!Number(q)) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error('jobs did not finish'); };
const num = async (sql: string) => Number((await db.query<{ n: number }>(sql)).rows[0]!.n);

const started = Date.now();
await seedSandbox(db, { opportunities: n });
const base = Math.ceil((Date.now() + 86_400_000) / 3_600_000) * 3_600_000;
for (let i = 1; i <= n; i++) {
  await requestBooking(db, queue, { locationId: DEMO.locationId, opportunityId: `op_${String(i).padStart(4, '0')}`, calendarId: DEMO.calendarId, startTime: new Date(base + i * 1_800_000).toISOString(), actor: 'chaos' });
}
await idle();
const dead = await num("SELECT count(*)::int AS n FROM jobs WHERE status='dead'");

// Outcomes: half by webhook (each delivered twice, plus a stale "confirmed" afterwards), half only via reconciliation.
const want = new Map<string, string>();
const { rows } = await db.query<{ id: string; opportunity_id: string; appointment_id: string }>("SELECT id, opportunity_id, appointment_id FROM bookings WHERE status='booked' ORDER BY opportunity_id");
for (const [i, b] of rows.entries()) {
  const outcome = random() < 0.5 ? 'showed' : 'noshow';
  want.set(b.opportunity_id, outcome);
  const r = (await setSandboxStatus(db, b.appointment_id, outcome))!;
  if (i % 2 === 0) {
    await handleWebhook(db, queue, r.webhook);
    await handleWebhook(db, queue, r.webhook);
    await handleWebhook(db, queue, JSON.stringify({ type: 'AppointmentUpdate', webhookId: `stale-${b.id}`, appointment: { ...r.appointment, appointmentStatus: 'confirmed', dateUpdated: '2020-01-01T00:00:00Z' } }));
  }
}
await queue.enqueue(db, 'bookings.reconcile', {}, 'reconcile:chaos');
await idle();
await Promise.all(workers.map((w) => w.stop()));

const expectedStage = (opp: string) => {
  const idx = Number(opp.slice(3));
  if (idx % 5 === 0) return 'st_proposal'; // already ahead: forward-only leaves it
  return want.get(opp) === 'showed' ? 'st_held' : 'st_noshow';
};
const opps = (await db.query<{ id: string; stage_id: string }>('SELECT id, stage_id FROM sbx_opportunities')).rows;
const wrongStage = opps.filter((o) => o.stage_id !== expectedStage(o.id)).length;
const result = {
  deals: n, seconds: Math.round((Date.now() - started) / 100) / 10,
  booked: rows.length, deadJobs: dead,
  appointments: await num('SELECT count(*)::int AS n FROM sbx_appointments'),
  notes: await num('SELECT count(*)::int AS n FROM sbx_notes'),
  outcomesApplied: await num("SELECT count(*)::int AS n FROM bookings WHERE appointment_status IN ('showed','noshow')"),
  wrongStage,
  webhookResults: Object.fromEntries((await db.query<{ result: string; n: number }>('SELECT result, count(*)::int AS n FROM webhook_events GROUP BY 1')).rows.map((r) => [r.result, Number(r.n)])),
};
console.log(JSON.stringify(result, null, 2));
await db.close();
const ok = result.booked === n && result.appointments === n && result.notes === n && result.outcomesApplied === n && wrongStage === 0;
if (!ok) { console.error('INVARIANT VIOLATED'); process.exit(1); }
console.log('chaos OK');
