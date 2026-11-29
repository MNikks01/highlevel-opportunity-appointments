import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { Db } from '../db/index.js';
import { toAppt } from '../highlevel/sandbox.js';

export const DEMO = { locationId: 'loc_demo', pipelineId: 'pl_sales', calendarId: 'cal_sales' };

export const STAGES = [
  { id: 'st_new', name: 'New lead', position: 0 },
  { id: 'st_contacted', name: 'Contacted', position: 1 },
  { id: 'st_booked', name: 'Meeting booked', position: 2 },
  { id: 'st_noshow', name: 'No-show follow-up', position: 3 },
  { id: 'st_held', name: 'Meeting held', position: 4 },
  { id: 'st_proposal', name: 'Proposal sent', position: 5 },
];

/** Replaces the sandbox sub-account: a sales pipeline, `opportunities` open deals, and stage rules. */
export async function seedSandbox(db: Db, o: { opportunities: number }) {
  const { locationId: loc, pipelineId } = DEMO;
  await db.tx(async (q) => {
    for (const t of ['booking_events', 'booking_steps']) await q.query(`DELETE FROM ${t} WHERE booking_id IN (SELECT id FROM bookings WHERE location_id=$1)`, [loc]);
    await q.query('DELETE FROM bookings WHERE location_id=$1', [loc]);
    for (const t of ['sbx_appointments', 'sbx_opportunities', 'sbx_pipelines', 'stage_rules']) await q.query(`DELETE FROM ${t} WHERE location_id=$1`, [loc]);
    await q.query("DELETE FROM sbx_notes WHERE contact_id LIKE 'ct_%'");
    await q.query("INSERT INTO sbx_pipelines (location_id, id, name, stages) VALUES ($1,$2,'Sales',$3)", [loc, pipelineId, JSON.stringify(STAGES)]);
    for (let i = 1; i <= o.opportunities; i++) {
      const n = String(i).padStart(4, '0');
      await q.query("INSERT INTO sbx_opportunities (id, location_id, name, contact_id, pipeline_id, stage_id, status) VALUES ($1,$2,$3,$4,$5,$6,'open')",
        [`op_${n}`, loc, `Deal ${n}`, `ct_${n}`, pipelineId, i % 5 === 0 ? 'st_proposal' : 'st_contacted']);
    }
    // Every fifth deal is already at "Proposal sent": forward-only rules must leave it there.
    await q.query("INSERT INTO stage_rules (location_id, pipeline_id, rules, forward_only, updated_by) VALUES ($1,$2,$3,true,'seed')",
      [loc, pipelineId, JSON.stringify({ booked: 'st_booked', showed: 'st_held', noshow: 'st_noshow', cancelled: 'st_contacted' })]);
  });
  return { ...DEMO, opportunities: o.opportunities };
}

/** Sandbox stand-in for HighLevel's webhook signing key. */
export function sandboxSigner() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    sign: (body: string) => sign('sha256', Buffer.from(body), privateKey).toString('base64'),
  };
}

/** What happens in HighLevel when staff mark an appointment: the status changes and a webhook is built. */
export async function setSandboxStatus(db: Db, appointmentId: string, status: string) {
  const r = (await db.query<Parameters<typeof toAppt>[0]>("UPDATE sbx_appointments SET status=$2, date_updated=now() WHERE id=$1 RETURNING *", [appointmentId, status])).rows[0];
  if (!r) return null;
  const appointment = toAppt(r);
  return { appointment, webhook: JSON.stringify({ type: 'AppointmentUpdate', webhookId: randomUUID(), locationId: DEMO.locationId, appointment }) };
}
