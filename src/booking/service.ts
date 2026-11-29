import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { AppError, conflict, notFound } from '../errors.js';
import type { HighLevelClient } from '../highlevel/types.js';
import type { JobQueue } from '../jobs/queue.js';
import type { Trigger } from './saga.js';

export interface BookingRequest {
  locationId: string; opportunityId: string; calendarId: string; startTime: string; endTime?: string;
  title?: string; assignedUserId?: string; actor: string; idempotencyKey?: string;
}

const isUnique = (err: unknown) => (err as { code?: string }).code === '23505';

async function audit(q: { query: Db['query'] }, locationId: string | null, bookingId: string | null, action: string, actor: string, detail: unknown = {}) {
  await q.query('INSERT INTO audit_log (location_id, booking_id, action, actor, detail) VALUES ($1,$2,$3,$4,$5)', [locationId, bookingId, action, actor, JSON.stringify(detail)]);
}

export async function requestBooking(db: Db, queue: JobQueue, r: BookingRequest): Promise<{ id: string; replayed: boolean }> {
  const key = r.idempotencyKey ?? randomUUID();
  const existing = (await db.query<{ id: string }>('SELECT id FROM bookings WHERE idempotency_key=$1', [key])).rows[0];
  if (existing) return { id: existing.id, replayed: true };
  const id = randomUUID();
  try {
    await db.tx(async (q) => {
      await q.query(
        `INSERT INTO bookings (id, location_id, opportunity_id, calendar_id, start_time, end_time, title, assigned_user_id, status, actor, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'requested',$9,$10)`,
        [id, r.locationId, r.opportunityId, r.calendarId, r.startTime, r.endTime ?? null, r.title ?? null, r.assignedUserId ?? null, r.actor, key]);
      await queue.enqueue(q, 'booking.create', { bookingId: id }, `book:${id}`);
      await audit(q, r.locationId, id, 'booking.requested', r.actor, { opportunityId: r.opportunityId, calendarId: r.calendarId, startTime: r.startTime });
    });
  } catch (err) {
    if (!isUnique(err)) throw err;
    const replay = (await db.query<{ id: string }>('SELECT id FROM bookings WHERE idempotency_key=$1', [key])).rows[0];
    if (replay) return { id: replay.id, replayed: true };
    throw conflict('this deal already has a booking at that time');
  }
  return { id, replayed: false };
}

export async function requestCancel(db: Db, queue: JobQueue, bookingId: string, actor: string) {
  const b = (await db.query<{ status: string; location_id: string }>('SELECT status, location_id FROM bookings WHERE id=$1', [bookingId])).rows[0];
  if (!b) throw notFound(`booking ${bookingId}`);
  if (b.status !== 'booked') throw conflict(`booking is ${b.status}; only booked ones can be cancelled`);
  await db.tx(async (q) => {
    await queue.enqueue(q, 'booking.cancel', { bookingId }, `cancel:${bookingId}`);
    await audit(q, b.location_id, bookingId, 'booking.cancel_requested', actor);
  });
}

export async function getBooking(db: Db, id: string) {
  const b = (await db.query('SELECT * FROM bookings WHERE id=$1', [id])).rows[0];
  if (!b) return null;
  const { idempotency_key: _k, ...rest } = b as Record<string, unknown>;
  const steps = (await db.query('SELECT step, status, detail, updated_at FROM booking_steps WHERE booking_id=$1 ORDER BY updated_at', [id])).rows;
  const events = (await db.query('SELECT source, appointment_status, result, at FROM booking_events WHERE booking_id=$1 ORDER BY id', [id])).rows;
  return { ...rest, steps, events };
}

/** The deal's meeting history, newest first. */
export async function dealTimeline(db: Db, opportunityId: string) {
  return (await db.query(
    `SELECT id, calendar_id, start_time, end_time, title, status, appointment_id, appointment_status, error, created_at FROM bookings
     WHERE opportunity_id=$1 ORDER BY start_time DESC LIMIT 200`, [opportunityId])).rows;
}

/** Stage rules must name stages of that pipeline; checked against HighLevel when saved. */
export async function setStageRules(db: Db, hl: HighLevelClient, locationId: string, pipelineId: string, rules: Partial<Record<Trigger, string>>, forwardOnly: boolean, actor: string) {
  const pipeline = (await hl.listPipelines(locationId)).find((p) => p.id === pipelineId);
  if (!pipeline) throw notFound(`pipeline ${pipelineId}`);
  const unknown = Object.entries(rules).filter(([, s]) => !pipeline.stages.some((x) => x.id === s));
  if (unknown.length) throw new AppError('unknown stage ids for this pipeline', 422, 'invalid', { unknown: Object.fromEntries(unknown) });
  await db.query(
    `INSERT INTO stage_rules (location_id, pipeline_id, rules, forward_only, updated_by) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (location_id, pipeline_id) DO UPDATE SET rules=$3, forward_only=$4, updated_by=$5, updated_at=now()`,
    [locationId, pipelineId, JSON.stringify(rules), forwardOnly, actor]);
  await audit(db, locationId, null, 'stage_rules.set', actor, { pipelineId, rules, forwardOnly });
}
