import { describe, expect, it } from 'vitest';
import { getBooking, requestCancel } from '../src/booking/service.js';
import { applyAppointment } from '../src/booking/status.js';
import { handleWebhook } from '../src/booking/webhook.js';
import { RemoteError } from '../src/errors.js';
import type { HighLevelClient } from '../src/highlevel/types.js';
import { setSandboxStatus } from '../src/sandbox/seed.js';
import { count, one, setup } from './helpers.js';

type B = { status: string; appointment_id: string; appointment_status: string; error: string | null; steps: { step: string; status: string; detail: string }[] };
const booking = async (t: Awaited<ReturnType<typeof setup>>, id: string) => (await getBooking(t.db, id)) as unknown as B;
const stage = (t: Awaited<ReturnType<typeof setup>>, opp: string) => one<{ stage_id: string }>(t.db, 'SELECT stage_id FROM sbx_opportunities WHERE id=$1', [opp]).then((r) => r.stage_id);

describe('booking a meeting for a deal', () => {
  it('creates the appointment for the deal contact, moves the stage and writes a note', async () => {
    const t = await setup();
    const { id } = await t.book('op_0001');
    await t.drain();
    const b = await booking(t, id);
    expect(b.status).toBe('booked');
    const appt = await one<{ contact_id: string; description: string; calendar_id: string; status: string }>(t.db, 'SELECT * FROM sbx_appointments WHERE id=$1', [b.appointment_id]);
    expect(appt).toMatchObject({ contact_id: 'ct_0001', calendar_id: 'cal_sales', status: 'confirmed' });
    expect(appt.description).toContain(`[booking:${id}]`);
    expect(await stage(t, 'op_0001')).toBe('st_booked');
    expect(await count(t.db, "SELECT count(*)::int AS n FROM sbx_notes WHERE contact_id='ct_0001'")).toBe(1);
    expect(b.steps.map((s) => [s.step, s.status])).toEqual([['appointment', 'done'], ['stage:booked', 'done'], ['note', 'done']]);
  });

  it('a repeated request (same Idempotency-Key) books once; the same deal cannot be booked twice at one time', async () => {
    const t = await setup();
    const a = await t.book('op_0001', 24, { idempotencyKey: 'k1' });
    const b = await t.book('op_0001', 24, { idempotencyKey: 'k1' });
    expect(b).toEqual({ id: a.id, replayed: true });
    await expect(t.book('op_0001', 24)).rejects.toMatchObject({ httpStatus: 409 });
    await t.drain();
    expect(await count(t.db, 'SELECT count(*)::int AS n FROM sbx_appointments')).toBe(1);
  });

  it('a create whose response was lost is found again, not booked twice', async () => {
    let lost = false;
    let noteLost = false;
    const t = await setup({ wrap: (hl) => Object.assign(Object.create(hl), {
      createAppointment: async (...a: Parameters<HighLevelClient['createAppointment']>) => {
        const r = await hl.createAppointment(...a);
        if (!lost) { lost = true; throw new RemoteError('response lost', 'highlevel', 503, 'createAppointment'); }
        return r;
      },
      addContactNote: async (...a: Parameters<HighLevelClient['addContactNote']>) => { const r = await hl.addContactNote(...a); if (!noteLost) { noteLost = true; throw new RemoteError('lost', 'highlevel', 503, 'addNote'); } return r; },
    }) });
    const { id } = await t.book('op_0002');
    await t.drain();
    const b = await booking(t, id);
    expect(b.status).toBe('booked');
    expect(b.steps.find((s) => s.step === 'appointment')!.detail).toMatch(/recovered/);
    expect(await count(t.db, 'SELECT count(*)::int AS n FROM sbx_appointments')).toBe(1);
    expect(await count(t.db, "SELECT count(*)::int AS n FROM sbx_notes WHERE contact_id='ct_0002'")).toBe(1);
  });

  it('a taken slot fails the booking with HighLevel’s reason and touches nothing else', async () => {
    const t = await setup();
    await t.book('op_0001', 30);
    await t.drain();
    const { id } = await t.book('op_0003', 30);
    await t.drain();
    const b = await booking(t, id);
    expect(b).toMatchObject({ status: 'failed' });
    expect(b.error).toMatch(/refused the booking: The slot you have selected is no longer available/);
    expect(await stage(t, 'op_0003')).toBe('st_contacted');
  });

  it('refuses deals that are missing or not open', async () => {
    const t = await setup();
    await t.db.query("UPDATE sbx_opportunities SET status='won' WHERE id='op_0004'");
    const won = await t.book('op_0004');
    const missing = await t.book('op_9999');
    await t.drain();
    expect((await booking(t, won.id)).error).toMatch(/opportunity is won/);
    expect((await booking(t, missing.id)).error).toMatch(/not found/);
  });

  it('never moves a deal backwards (forward-only rules)', async () => {
    const t = await setup();
    const { id } = await t.book('op_0005'); // seeded at "Proposal sent"
    await t.drain();
    const b = await booking(t, id);
    expect(b.status).toBe('booked');
    expect(b.steps.find((s) => s.step === 'stage:booked')).toMatchObject({ status: 'skipped' });
    expect(await stage(t, 'op_0005')).toBe('st_proposal');
  });

  it('applies outcomes from signed-webhook payloads: showed and no-show move the deal; duplicates and stale events are ignored', async () => {
    const t = await setup();
    const a = await t.book('op_0001');
    const c = await t.book('op_0002', 25);
    await t.drain();
    const apptA = (await booking(t, a.id)).appointment_id;
    const apptC = (await booking(t, c.id)).appointment_id;
    const showed = (await setSandboxStatus(t.db, apptA, 'showed'))!;
    expect(await handleWebhook(t.db, t.queue, showed.webhook)).toBe('status_changed');
    expect(await handleWebhook(t.db, t.queue, showed.webhook)).toBe('duplicate');
    await t.drain();
    expect(await stage(t, 'op_0001')).toBe('st_held');
    // An older "confirmed" event delivered late must not undo "showed".
    const stale = JSON.stringify({ type: 'AppointmentUpdate', webhookId: 'late-1', appointment: { ...showed.appointment, appointmentStatus: 'confirmed', dateUpdated: '2020-01-01T00:00:00.000Z' } });
    expect(await handleWebhook(t.db, t.queue, stale)).toBe('stale');
    expect((await booking(t, a.id)).appointment_status).toBe('showed');
    const noshow = (await setSandboxStatus(t.db, apptC, 'noshow'))!;
    await handleWebhook(t.db, t.queue, noshow.webhook);
    await t.drain();
    expect(await stage(t, 'op_0002')).toBe('st_noshow');
    expect(await handleWebhook(t.db, t.queue, JSON.stringify({ type: 'AppointmentUpdate', webhookId: 'x', appointment: { id: 'not-ours', appointmentStatus: 'showed' } }))).toBe('ignored_unknown_appointment');
  });

  it('reconciliation catches outcomes whose webhook never arrived, including deleted appointments', async () => {
    const t = await setup();
    const a = await t.book('op_0001');
    const b = await t.book('op_0002', 25);
    await t.drain();
    await setSandboxStatus(t.db, (await booking(t, a.id)).appointment_id, 'showed');
    await t.db.query('DELETE FROM sbx_appointments WHERE id=$1', [(await booking(t, b.id)).appointment_id]);
    await t.queue.enqueue(t.db, 'bookings.reconcile', {}, 'reconcile:test');
    await t.drain();
    expect((await booking(t, a.id)).appointment_status).toBe('showed');
    expect(await stage(t, 'op_0001')).toBe('st_held');
    expect((await booking(t, b.id)).status).toBe('cancelled');
    // Cancelled moves "back" to Contacted, which forward-only refuses.
    expect(await stage(t, 'op_0002')).toBe('st_booked');
    const ev = await one<{ source: string }>(t.db, 'SELECT source FROM booking_events WHERE booking_id=$1 ORDER BY id DESC LIMIT 1', [a.id]);
    expect(ev.source).toBe('reconcile');
  });

  it('cancels through HighLevel and records it', async () => {
    const t = await setup();
    const { id } = await t.book('op_0001');
    await t.drain();
    await requestCancel(t.db, t.queue, id, 'test');
    await t.drain();
    expect((await booking(t, id)).status).toBe('cancelled');
    expect((await one<{ status: string }>(t.db, 'SELECT status FROM sbx_appointments')).status).toBe('cancelled');
    await expect(requestCancel(t.db, t.queue, id, 'test')).rejects.toMatchObject({ httpStatus: 409 });
  });

  it('applying the same appointment twice changes nothing the second time', async () => {
    const t = await setup();
    const { id } = await t.book('op_0001');
    await t.drain();
    const appt = (await t.hl.getAppointment((await booking(t, id)).appointment_id))!;
    expect(await applyAppointment(t.db, t.queue, id, { ...appt, appointmentStatus: 'showed', dateUpdated: new Date(Date.now() + 1000).toISOString() }, 'api')).toBe('status_changed');
    expect(await applyAppointment(t.db, t.queue, id, { ...appt, appointmentStatus: 'showed', dateUpdated: new Date(Date.now() + 2000).toISOString() }, 'api')).toBe('unchanged');
  });

  it('books every deal exactly once under 20% failures and lost responses', async () => {
    let s = 11;
    const t = await setup({ opportunities: 40, maxAttempts: 30, faults: { rate: 0.2, lostResponseRate: 0.15, random: () => { s = (s * 1103515245 + 12345) % 2 ** 31; return s / 2 ** 31; } } });
    const ids = [];
    for (let i = 1; i <= 40; i++) ids.push((await t.book(`op_${String(i).padStart(4, '0')}`, 24 + i)).id);
    await t.drain();
    expect(await count(t.db, "SELECT count(*)::int AS n FROM bookings WHERE status='booked'")).toBe(40);
    expect(await count(t.db, 'SELECT count(*)::int AS n FROM sbx_appointments')).toBe(40);
    expect(await count(t.db, 'SELECT count(*)::int AS n FROM sbx_notes')).toBe(40);
    expect(await count(t.db, "SELECT count(*)::int AS n FROM sbx_opportunities WHERE stage_id='st_booked'")).toBe(32);
  });
});
