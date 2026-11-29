import { failBooking, isTrigger, moveStage, runBooking, type Deps } from '../booking/saga.js';
import { applyAppointment, reconcile } from '../booking/status.js';
import { TerminalError } from '../errors.js';
import type { Logger } from '../obs/logger.js';
import type { JobQueue } from './queue.js';
import type { Handler } from './worker.js';

export function buildHandlers(deps: Deps & { queue: JobQueue; log: Logger }): Record<string, Handler> {
  return {
    'booking.create': {
      run: (job, ctx) => runBooking(deps, String(job.payload.bookingId), ctx),
      onDead: (job, error) => failBooking(deps.db, String(job.payload.bookingId), error),
    },
    'booking.stage': {
      run: async (job) => {
        const trigger = String(job.payload.trigger);
        if (!isTrigger(trigger)) throw new TerminalError(`unknown trigger ${trigger}`);
        await moveStage(deps, String(job.payload.bookingId), trigger);
      },
    },
    'booking.cancel': {
      run: async (job) => {
        const id = String(job.payload.bookingId);
        const b = (await deps.db.query<{ appointment_id: string }>('SELECT appointment_id FROM bookings WHERE id=$1', [id])).rows[0];
        if (!b?.appointment_id) throw new TerminalError(`booking ${id} has no appointment`);
        // Idempotent: setting "cancelled" twice is harmless, and the status apply ignores repeats.
        const a = await deps.hl.updateAppointmentStatus(b.appointment_id, 'cancelled');
        await applyAppointment(deps.db, deps.queue, id, a, 'api');
      },
    },
    'bookings.reconcile': {
      run: async (_job, ctx) => {
        const r = await reconcile(deps, ctx);
        if (r.changed) deps.log.info(r, 'reconciliation applied missed changes');
      },
    },
  };
}
