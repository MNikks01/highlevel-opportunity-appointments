import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { RemoteError } from '../errors.js';
import { remoteRequests } from '../obs/metrics.js';
import type { Appointment, AppointmentInput, HighLevelClient } from './types.js';

export interface Faults { rate?: number; lostResponseRate?: number; random?: () => number }

type Row = { id: string; calendar_id: string; contact_id: string; start_time: Date; end_time: Date; title: string | null; description: string | null; status: string; assigned_user_id: string | null; date_updated: Date };
export const toAppt = (r: Row): Appointment => ({
  id: r.id, calendarId: r.calendar_id, contactId: r.contact_id, startTime: new Date(r.start_time).toISOString(), endTime: new Date(r.end_time).toISOString(),
  title: r.title ?? undefined, description: r.description ?? undefined, appointmentStatus: r.status, assignedUserId: r.assigned_user_id ?? undefined, dateUpdated: new Date(r.date_updated).toISOString(),
});
const newId = () => randomUUID().replace(/-/g, '').slice(0, 20);

/** A fake HighLevel sub-account: pipelines, opportunities, calendar appointments (with slot validation) and notes. */
export class SandboxClient implements HighLevelClient {
  constructor(private readonly db: Db, private readonly faults: Faults = {}) {}

  private roll(p?: number) { return (this.faults.random ?? Math.random)() < (p ?? 0); }

  private async call<T>(op: string, write: boolean, fn: () => Promise<T>): Promise<T> {
    if (this.roll(this.faults.rate)) { remoteRequests.inc({ api: 'highlevel', op, result: '503' }); throw new RemoteError(`sandbox: injected 503 on ${op}`, 'highlevel', 503, op); }
    let out: T;
    try { out = await fn(); } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new RemoteError('The slot you have selected is no longer available', 'highlevel', 400, op);
      throw err;
    }
    if (write && this.roll(this.faults.lostResponseRate)) { remoteRequests.inc({ api: 'highlevel', op, result: 'lost' }); throw new RemoteError(`sandbox: ${op} committed but the response was lost`, 'highlevel', 503, op); }
    remoteRequests.inc({ api: 'highlevel', op, result: '200' });
    return out;
  }

  getOpportunity(id: string) {
    return this.call('getOpportunity', false, async () => {
      const o = (await this.db.query<{ id: string; location_id: string; name: string; contact_id: string; pipeline_id: string; stage_id: string; status: string }>('SELECT * FROM sbx_opportunities WHERE id=$1', [id])).rows[0];
      return o ? { id: o.id, locationId: o.location_id, name: o.name, contactId: o.contact_id, pipelineId: o.pipeline_id, pipelineStageId: o.stage_id, status: o.status } : null;
    });
  }

  updateOpportunityStage(id: string, pipelineId: string, stageId: string) {
    return this.call('updateOpportunity', true, async () => {
      const { rows } = await this.db.query('UPDATE sbx_opportunities SET stage_id=$3 WHERE id=$1 AND pipeline_id=$2 RETURNING id', [id, pipelineId, stageId]);
      if (!rows.length) throw new RemoteError(`opportunity ${id} not found`, 'highlevel', 404, 'updateOpportunity');
    });
  }

  listPipelines(locationId: string) {
    return this.call('listPipelines', false, async () => (await this.db.query<{ id: string; name: string; stages: { id: string; name: string; position: number }[] }>(
      'SELECT id, name, stages FROM sbx_pipelines WHERE location_id=$1', [locationId])).rows);
  }

  createAppointment(input: AppointmentInput) {
    return this.call('createAppointment', true, async () => {
      const start = new Date(input.startTime);
      const end = input.endTime ? new Date(input.endTime) : new Date(start.getTime() + 30 * 60_000);
      const { rows } = await this.db.query<Row>(
        `INSERT INTO sbx_appointments (id, location_id, calendar_id, contact_id, start_time, end_time, title, description, status, assigned_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [newId(), input.locationId, input.calendarId, input.contactId, start, end, input.title ?? null, input.description ?? null, input.appointmentStatus ?? 'confirmed', input.assignedUserId ?? null]);
      return toAppt(rows[0]!);
    });
  }

  getAppointment(id: string) {
    return this.call('getAppointment', false, async () => {
      const r = (await this.db.query<Row>('SELECT * FROM sbx_appointments WHERE id=$1', [id])).rows[0];
      return r ? toAppt(r) : null;
    });
  }

  updateAppointmentStatus(id: string, status: string) {
    return this.call('updateAppointment', true, async () => {
      const r = (await this.db.query<Row>('UPDATE sbx_appointments SET status=$2, date_updated=now() WHERE id=$1 RETURNING *', [id, status])).rows[0];
      if (!r) throw new RemoteError(`appointment ${id} not found`, 'highlevel', 404, 'updateAppointment');
      return toAppt(r);
    });
  }

  listContactAppointments(contactId: string) {
    return this.call('listContactAppointments', false, async () => (await this.db.query<Row>('SELECT * FROM sbx_appointments WHERE contact_id=$1 ORDER BY start_time', [contactId])).rows.map(toAppt));
  }

  addContactNote(contactId: string, body: string) {
    return this.call('addNote', true, async () => {
      const id = newId();
      await this.db.query('INSERT INTO sbx_notes (id, contact_id, body) VALUES ($1,$2,$3)', [id, contactId, body]);
      return id;
    });
  }

  listContactNotes(contactId: string) {
    return this.call('listNotes', false, async () => (await this.db.query<{ id: string; body: string }>('SELECT id, body FROM sbx_notes WHERE contact_id=$1 ORDER BY created_at', [contactId])).rows);
  }
}
