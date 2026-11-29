import type { Db } from '../db/index.js';
import { RemoteError, TerminalError } from '../errors.js';
import { marker, type HighLevelClient, type Opportunity } from '../highlevel/types.js';
import type { JobContext } from '../jobs/worker.js';
import { bookingsTotal, stageMovesTotal } from '../obs/metrics.js';

export interface Deps { db: Db; hl: HighLevelClient }

export interface BookingRow {
  id: string; location_id: string; opportunity_id: string; contact_id: string | null; pipeline_id: string | null; calendar_id: string;
  start_time: Date; end_time: Date | null; title: string | null; assigned_user_id: string | null; status: string;
  appointment_id: string | null; appointment_status: string | null; actor: string;
}

type StepResult = { status: 'done' | 'skipped'; detail?: string };

/**
 * One journaled saga step. A step found `pending` was started by an attempt that crashed or lost the
 * response; `fn` gets `recovering = true` and must look before it writes.
 */
async function step(db: Db, bookingId: string, name: string, fn: (recovering: boolean) => Promise<StepResult>): Promise<StepResult> {
  const prior = (await db.query<{ status: string; detail: string | null }>('SELECT status, detail FROM booking_steps WHERE booking_id=$1 AND step=$2', [bookingId, name])).rows[0];
  if (prior && prior.status !== 'pending') return { status: prior.status as StepResult['status'], detail: prior.detail ?? undefined };
  if (!prior) await db.query("INSERT INTO booking_steps (booking_id, step, status) VALUES ($1,$2,'pending') ON CONFLICT DO NOTHING", [bookingId, name]);
  const res = await fn(!!prior);
  await db.query('UPDATE booking_steps SET status=$3, detail=$4, updated_at=now() WHERE booking_id=$1 AND step=$2', [bookingId, name, res.status, res.detail ?? null]);
  return res;
}

export const loadBooking = async (db: Db, id: string) => (await db.query<BookingRow>('SELECT * FROM bookings WHERE id=$1', [id])).rows[0];

/** Books the appointment for the deal's contact, applies the "booked" stage rule, and writes a note. */
export async function runBooking(deps: Deps, bookingId: string, ctx: JobContext): Promise<void> {
  const { db, hl } = deps;
  const b = await loadBooking(db, bookingId);
  if (!b) throw new TerminalError(`booking ${bookingId} not found`);
  if (b.status === 'failed' || b.status === 'cancelled') return;

  const opp = await hl.getOpportunity(b.opportunity_id);
  if (!opp || opp.locationId !== b.location_id) throw new TerminalError(`opportunity ${b.opportunity_id} not found in this sub-account`);
  if (b.status === 'requested' && opp.status !== 'open') throw new TerminalError(`opportunity is ${opp.status}; only open deals can be booked`);
  await db.query('UPDATE bookings SET contact_id=$2, pipeline_id=$3, updated_at=now() WHERE id=$1', [bookingId, opp.contactId, opp.pipelineId]);
  const tag = marker(bookingId);

  await step(db, bookingId, 'appointment', async (recovering) => {
    let appt = recovering ? (await hl.listContactAppointments(opp.contactId)).find((a) => a.description?.includes(tag)) : undefined;
    if (!appt) {
      try {
        appt = await hl.createAppointment({
          calendarId: b.calendar_id, locationId: b.location_id, contactId: opp.contactId, appointmentStatus: 'confirmed',
          startTime: new Date(b.start_time).toISOString(), endTime: b.end_time ? new Date(b.end_time).toISOString() : undefined,
          title: b.title ?? `${opp.name}: meeting`, description: `Deal: ${opp.name} ${tag}`, assignedUserId: b.assigned_user_id ?? undefined,
        });
      } catch (err) {
        // HighLevel refuses taken slots and invalid calendars with a 4xx: final for this booking.
        if (err instanceof RemoteError && !err.retryable) throw new TerminalError(`HighLevel refused the booking: ${err.message}`, 'refused');
        throw err;
      }
    }
    await db.query("UPDATE bookings SET status='booked', appointment_id=$2, appointment_status=$3, appointment_updated_at=$4, end_time=$5, updated_at=now() WHERE id=$1",
      [bookingId, appt.id, appt.appointmentStatus, appt.dateUpdated ?? null, appt.endTime]);
    await db.query("INSERT INTO booking_events (booking_id, source, appointment_status, result) VALUES ($1,'api',$2,'booked')", [bookingId, appt.appointmentStatus]);
    bookingsTotal.inc({ status: 'booked' });
    return { status: 'done', detail: `appointment ${appt.id}${recovering ? ' (recovered)' : ''}` };
  });
  await ctx.checkLease();

  await moveStage(deps, bookingId, 'booked', opp);
  await ctx.checkLease();

  await step(db, bookingId, 'note', async (recovering) => {
    if (recovering && (await hl.listContactNotes(opp.contactId)).some((n) => n.body.includes(tag))) return { status: 'done', detail: 'recovered' };
    await hl.addContactNote(opp.contactId, `Meeting booked for deal "${opp.name}" on ${new Date(b.start_time).toISOString()}. ${tag}`);
    return { status: 'done' };
  });
}

const STAGE_TRIGGERS = ['booked', 'confirmed', 'showed', 'noshow', 'cancelled'] as const;
export type Trigger = (typeof STAGE_TRIGGERS)[number];
export const isTrigger = (s: string): s is Trigger => (STAGE_TRIGGERS as readonly string[]).includes(s);

/**
 * Applies the pipeline's rule for a trigger, once per booking and trigger. With forward_only (the
 * default) it never moves a deal back to an earlier stage, e.g. a late "confirmed" after "showed".
 */
export async function moveStage(deps: Deps, bookingId: string, trigger: Trigger, known?: Opportunity): Promise<StepResult> {
  const { db, hl } = deps;
  return step(db, bookingId, `stage:${trigger}`, async () => {
    const b = (await loadBooking(db, bookingId))!;
    const rule = (await db.query<{ rules: Partial<Record<Trigger, string>>; forward_only: boolean }>('SELECT rules, forward_only FROM stage_rules WHERE location_id=$1 AND pipeline_id=$2', [b.location_id, b.pipeline_id])).rows[0];
    const target = rule?.rules[trigger];
    const done = (status: StepResult['status'], detail: string) => { stageMovesTotal.inc({ trigger, result: status === 'done' ? 'moved' : detail.split(' ')[0]! }); return { status, detail }; };
    if (!target) return done('skipped', 'no rule for this trigger');
    const opp = known ?? (await hl.getOpportunity(b.opportunity_id));
    if (!opp) return done('skipped', 'opportunity no longer exists');
    if (opp.status !== 'open') return done('skipped', `deal is ${opp.status}`);
    if (opp.pipelineStageId === target) return done('skipped', 'already in that stage');
    if (rule.forward_only) {
      const stages = (await hl.listPipelines(b.location_id)).find((p) => p.id === opp.pipelineId)?.stages ?? [];
      const pos = (id: string) => stages.find((s) => s.id === id)?.position ?? -1;
      if (pos(target) < pos(opp.pipelineStageId)) return done('skipped', `backwards: deal is already past that stage (${opp.pipelineStageId})`);
    }
    await hl.updateOpportunityStage(opp.id, opp.pipelineId, target);
    return done('done', `moved from ${opp.pipelineStageId} to ${target}`);
  });
}

export async function failBooking(db: Db, bookingId: string, error: string) {
  const { rows } = await db.query("UPDATE bookings SET status='failed', error=$2, updated_at=now() WHERE id=$1 AND status='requested' RETURNING id", [bookingId, error]);
  if (rows.length) {
    bookingsTotal.inc({ status: 'failed' });
    await db.query("INSERT INTO booking_events (booking_id, source, result) VALUES ($1,'api',$2)", [bookingId, `failed: ${error.slice(0, 200)}`]);
  }
}
