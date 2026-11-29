import { pino } from 'pino';
import { requestBooking } from '../src/booking/service.js';
import { createDb, type Db } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { SandboxClient, type Faults } from '../src/highlevel/sandbox.js';
import type { HighLevelClient } from '../src/highlevel/types.js';
import { buildHandlers } from '../src/jobs/handlers.js';
import { JobQueue } from '../src/jobs/queue.js';
import { Worker } from '../src/jobs/worker.js';
import { withReadRetries } from '../src/retry.js';
import { DEMO, seedSandbox } from '../src/sandbox/seed.js';

export const log = pino({ level: 'silent' });
export const { locationId: LOC, calendarId: CAL } = DEMO;

export async function setup(o: { faults?: Faults; wrap?: (hl: HighLevelClient) => HighLevelClient; opportunities?: number; maxAttempts?: number } = {}) {
  const db = createDb('memory://');
  await migrate(db);
  const hl = withReadRetries((o.wrap ?? ((h) => h))(new SandboxClient(db, o.faults)), { retries: 3, baseMs: 1 });
  const queue = new JobQueue(db, { leaseSeconds: 30, maxAttempts: o.maxAttempts ?? 5, backoffBaseMs: 1, backoffCapMs: 1 });
  const worker = new Worker(queue, buildHandlers({ db, hl, queue, log }), log, { concurrency: 1, leaseSeconds: 30 });
  const drain = async () => { for (let i = 0; i < 5000; i++) { await db.query("UPDATE jobs SET run_at=now() WHERE status='queued'"); if (!(await worker.tick())) return; } throw new Error('queue did not drain'); };
  await seedSandbox(db, { opportunities: o.opportunities ?? 10 });
  const at = (hours: number) => new Date(Math.ceil((Date.now() + hours * 3_600_000) / 60_000) * 60_000).toISOString();
  const book = (opp: string, hours = 24, extra: Partial<Parameters<typeof requestBooking>[2]> = {}) =>
    requestBooking(db, queue, { locationId: LOC, opportunityId: opp, calendarId: CAL, startTime: at(hours), actor: 'test', ...extra });
  return { db, hl, queue, worker, drain, book, at };
}

export const one = async <T>(db: Db, sql: string, p: unknown[] = []) => (await db.query<T>(sql, p)).rows[0]!;
export const count = async (db: Db, sql: string, p: unknown[] = []) => Number((await db.query<{ n: number }>(sql, p)).rows[0]!.n);
