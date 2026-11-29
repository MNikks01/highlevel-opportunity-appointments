import type { Db } from '../db/index.js';
import type { Appointment } from '../highlevel/types.js';
import type { JobQueue } from '../jobs/queue.js';
import type { JobContext } from '../jobs/worker.js';
import { statusUpdatesTotal } from '../obs/metrics.js';
import type { Deps } from './saga.js';
import { isTrigger } from './saga.js';

export type Source = 'api' | 'webhook' | 'reconcile';

/**
 * Applies HighLevel's view of an appointment to its booking. Ignores events older than the last one
 * applied (webhooks can arrive out of order), records the change, and queues the stage rule for the
 * new status. Safe to call any number of times with the same appointment.
 */
export async function applyAppointment(db: Db, queue: JobQueue, bookingId: string, a: Appointment, source: Source): Promise<string> {
  const result = await db.tx(async (q) => {
    const b = (await q.query<{ status: string; appointment_status: string | null; appointment_updated_at: Date | null; start_time: Date; end_time: Date | null }>(
      'SELECT status, appointment_status, appointment_updated_at, start_time, end_time FROM bookings WHERE id=$1 FOR UPDATE', [bookingId])).rows[0];
    if (!b || (b.status !== 'booked' && b.status !== 'cancelled')) return 'not_booked';
    if (a.dateUpdated && b.appointment_updated_at && Date.parse(a.dateUpdated) < new Date(b.appointment_updated_at).getTime()) return 'stale';
    const timesChanged = Date.parse(a.startTime) !== new Date(b.start_time).getTime() || (!!a.endTime && Date.parse(a.endTime) !== new Date(b.end_time ?? 0).getTime());
    const statusChanged = a.appointmentStatus !== b.appointment_status;
    if (!statusChanged && !timesChanged) return 'unchanged';
    await q.query(
      `UPDATE bookings SET appointment_status=$2, appointment_updated_at=coalesce($3, appointment_updated_at), start_time=$4, end_time=$5,
         status = CASE WHEN $2='cancelled' THEN 'cancelled' ELSE status END, updated_at=now() WHERE id=$1`,
      [bookingId, a.appointmentStatus, a.dateUpdated ?? null, a.startTime, a.endTime ?? null]);
    const r = statusChanged ? `status ${b.appointment_status} -> ${a.appointmentStatus}` : 'rescheduled';
    await q.query('INSERT INTO booking_events (booking_id, source, appointment_status, result) VALUES ($1,$2,$3,$4)', [bookingId, source, a.appointmentStatus, r]);
    if (statusChanged && isTrigger(a.appointmentStatus)) {
      await queue.enqueue(q, 'booking.stage', { bookingId, trigger: a.appointmentStatus }, `stage:${bookingId}:${a.appointmentStatus}`);
    }
    return statusChanged ? 'status_changed' : 'rescheduled';
  });
  statusUpdatesTotal.inc({ source, result });
  return result;
}

/**
 * Safety net for missed webhooks: checks every active booking from the last 7 days to the next 60
 * against HighLevel. A deleted appointment counts as cancelled.
 */
export async function reconcile(deps: Deps & { queue: JobQueue }, ctx: JobContext): Promise<{ checked: number; changed: number }> {
  const { rows } = await deps.db.query<{ id: string; appointment_id: string; appointment_status: string }>(
    `SELECT id, appointment_id, appointment_status FROM bookings WHERE status='booked' AND appointment_id IS NOT NULL
     AND start_time BETWEEN now() - interval '7 days' AND now() + interval '60 days' ORDER BY start_time LIMIT 1000`);
  let changed = 0;
  for (const b of rows) {
    await ctx.checkLease();
    const a = (await deps.hl.getAppointment(b.appointment_id)) ?? null;
    const view: Appointment | null = a ?? { id: b.appointment_id, calendarId: '', contactId: '', startTime: '', endTime: '', appointmentStatus: 'cancelled' };
    if (!a) {
      // Keep the booked times; only the status is known.
      const cur = (await deps.db.query<{ start_time: Date; end_time: Date | null }>('SELECT start_time, end_time FROM bookings WHERE id=$1', [b.id])).rows[0]!;
      view.startTime = new Date(cur.start_time).toISOString();
      view.endTime = cur.end_time ? new Date(cur.end_time).toISOString() : view.startTime;
    }
    if ((await applyAppointment(deps.db, deps.queue, b.id, view, 'reconcile')) !== 'unchanged') changed++;
  }
  return { checked: rows.length, changed };
}
