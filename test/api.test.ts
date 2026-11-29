import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { verifySignature } from '../src/booking/webhook.js';
import { loadConfig } from '../src/config.js';
import { HttpHighLevelClient } from '../src/highlevel/http.js';
import { log, setup } from './helpers.js';

async function app(extra: { API_KEY?: string; RATE_LIMIT_PER_MINUTE?: number; WEBHOOK_PUBLIC_KEY?: string } = {}) {
  const t = await setup();
  const a = buildApp({ db: t.db, hl: t.hl, queue: t.queue, log, config: { HIGHLEVEL_MODE: 'sandbox', ...extra } });
  return { ...t, a };
}

describe('API', () => {
  it('books, shows the deal timeline, and takes outcomes from signed webhooks', async () => {
    const { a, drain, at } = await app();
    const res = await a.inject({ method: 'POST', url: '/v1/locations/loc_demo/opportunities/op_0001/bookings', payload: { calendarId: 'cal_sales', startTime: at(26) }, headers: { 'idempotency-key': 'ui-1', 'x-actor': 'rep' } });
    expect(res.statusCode).toBe(202);
    await drain();
    const timeline = (await a.inject({ url: '/v1/locations/loc_demo/opportunities/op_0001/bookings' })).json().items;
    expect(timeline).toHaveLength(1);
    expect(timeline[0].status).toBe('booked');
    const mark = await a.inject({ method: 'POST', url: `/v1/sandbox/appointments/${timeline[0].appointment_id}/status`, payload: { status: 'showed' } });
    expect(mark.json()).toEqual({ delivered: true, result: { result: 'status_changed' } });
    await drain();
    const b = (await a.inject({ url: `/v1/bookings/${timeline[0].id}` })).json();
    expect(b.events.map((e: { source: string }) => e.source)).toEqual(['api', 'webhook']);
    expect(b).not.toHaveProperty('idempotency_key');
    const forged = await a.inject({ method: 'POST', url: '/v1/webhooks/highlevel', payload: { type: 'AppointmentUpdate', appointment: { id: timeline[0].appointment_id, appointmentStatus: 'cancelled' } }, headers: { 'x-wh-signature': 'AAAA' } });
    expect(forged.statusCode).toBe(401);
  });

  it('validates bookings and stage rules', async () => {
    const { a, at } = await app();
    const url = '/v1/locations/loc_demo/opportunities/op_0001/bookings';
    for (const payload of [
      { calendarId: 'cal_sales', startTime: new Date(Date.now() - 60_000).toISOString() },
      { calendarId: 'cal_sales', startTime: at(24), endTime: at(23) },
      { calendarId: 'cal_sales', startTime: at(24), endTime: at(40) },
      { calendarId: 'cal/../x', startTime: at(24) },
      { calendarId: 'cal_sales', startTime: 'tomorrow' },
      { calendarId: 'cal_sales', startTime: at(24), extra: 1 },
    ]) expect((await a.inject({ method: 'POST', url, payload })).statusCode).toBe(400);
    const bad = await a.inject({ method: 'PUT', url: '/v1/locations/loc_demo/pipelines/pl_sales/stage-rules', payload: { rules: { showed: 'st_nope' } } });
    expect(bad.statusCode).toBe(422);
    expect((await a.inject({ method: 'PUT', url: '/v1/locations/loc_demo/pipelines/pl_sales/stage-rules', payload: { rules: { showed: 'st_proposal' } } })).json()).toEqual({ ok: true });
  });

  it('requires the API key except on webhooks, rate limits, sets headers', async () => {
    const { a } = await app({ API_KEY: 'k'.repeat(32), RATE_LIMIT_PER_MINUTE: 2 });
    expect((await a.inject({ url: '/v1/locations/loc_demo/pipelines' })).statusCode).toBe(401);
    const h = { authorization: `Bearer ${'k'.repeat(32)}` };
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await a.inject({ url: '/v1/locations/loc_demo/pipelines', headers: h })).statusCode);
    // The rejected unauthenticated call above shares the bucket: one client, one limit, whatever header it sends.
    expect(codes).toEqual([200, 429, 429]);
    expect((await a.inject({ method: 'POST', url: '/v1/webhooks/highlevel', payload: {} })).statusCode).toBe(401);
    expect((await a.inject({ url: '/' })).headers['content-security-policy']).toMatch(/script-src 'sha256-/);
  });

  it('refuses insecure live config, and webhooks without a key in live mode', async () => {
    expect(() => loadConfig({ HIGHLEVEL_MODE: 'live', HIGHLEVEL_TOKEN: 't' })).toThrow(/API_KEY/);
    const t = await setup();
    const live = buildApp({ db: t.db, hl: t.hl, queue: t.queue, log, config: { HIGHLEVEL_MODE: 'live', API_KEY: 'k'.repeat(32) } });
    expect((await live.inject({ method: 'POST', url: '/v1/webhooks/highlevel', payload: {} })).statusCode).toBe(503);
  });
});

describe('webhook signature', () => {
  it('accepts exactly the signed bytes', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const body = '{"type":"AppointmentUpdate"}';
    const sig = sign('sha256', Buffer.from(body), privateKey).toString('base64');
    expect(verifySignature(pem, body, sig)).toBe(true);
    expect(verifySignature(pem, `${body} `, sig)).toBe(false);
    expect(verifySignature(pem, body, undefined)).toBe(false);
    expect(verifySignature('not a key', body, sig)).toBe(false);
  });
});

describe('HighLevel HTTP client', () => {
  it('creates appointments with the documented fields and reads the id', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify({ id: 'ap1', calendarId: 'c', contactId: 'ct', startTime: 's', endTime: 'e', appointmentStatus: 'confirmed', dateUpdated: 'd' })); }) as unknown as typeof globalThis.fetch;
    const c = new HttpHighLevelClient({ baseUrl: 'https://hl.test', token: 't', version: '2021-07-28', rps: 1000, fetch });
    const a = await c.createAppointment({ calendarId: 'c', locationId: 'L', contactId: 'ct', startTime: 's', title: 'x', description: 'd [booking:1]' });
    expect(a.id).toBe('ap1');
    expect(calls[0]!.url).toBe('https://hl.test/calendars/events/appointments');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ calendarId: 'c', locationId: 'L', contactId: 'ct', startTime: 's', title: 'x', description: 'd [booking:1]' });
  });
});
