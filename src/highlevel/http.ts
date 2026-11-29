import { RateLimitedError, RemoteError } from '../errors.js';
import { remoteRequests } from '../obs/metrics.js';
import { withSpan } from '../obs/tracing.js';
import type { Appointment, AppointmentInput, HighLevelClient, Opportunity, Pipeline } from './types.js';

class TokenBucket {
  private tokens: number;
  private last = Date.now();
  constructor(private readonly rps: number) { this.tokens = rps; }
  async take(): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.rps, this.tokens + ((now - this.last) / 1000) * this.rps);
      this.last = now;
      if (this.tokens >= 1) { this.tokens -= 1; return; }
      await new Promise((r) => setTimeout(r, Math.ceil(((1 - this.tokens) / this.rps) * 1000)));
    }
  }
}

export interface HttpOptions { baseUrl: string; token: string; version: string; locationId?: string; rps: number; fetch?: typeof fetch; now?: () => number }

const appt = (a: Record<string, unknown>): Appointment => ({
  id: String(a.id), calendarId: String(a.calendarId), contactId: String(a.contactId), startTime: String(a.startTime), endTime: String(a.endTime ?? a.startTime),
  title: a.title as string | undefined, description: (a.description ?? a.notes) as string | undefined, appointmentStatus: String(a.appointmentStatus ?? a.status ?? 'new'),
  assignedUserId: a.assignedUserId as string | undefined, dateUpdated: a.dateUpdated as string | undefined,
});

/**
 * Live HighLevel client.
 * Verified in the public docs (2026-11-29): POST /calendars/events/appointments with calendarId, locationId,
 * contactId, startTime, endTime, title, description, appointmentStatus, assignedUserId; the response is the
 * appointment with its id, and HighLevel validates the free slot itself.
 * Assumed from the docs index, not yet tested with a real token: GET/PUT /calendars/events/appointments/{id}
 * ({ appointment } envelope), GET /contacts/{id}/appointments ({ events }), GET/PUT /opportunities/{id}
 * ({ opportunity }), GET /opportunities/pipelines?locationId= ({ pipelines }), GET/POST /contacts/{id}/notes.
 */
export class HttpHighLevelClient implements HighLevelClient {
  private readonly bucket: TokenBucket;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: HttpOptions) {
    this.bucket = new TokenBucket(opts.rps);
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  private async request<T>(op: string, method: string, path: string, body?: unknown): Promise<T | null> {
    return withSpan(`highlevel.${op}`, { 'http.request.method': method, 'url.path': path.split('?')[0]! }, async () => {
      await this.bucket.take();
      let res: Response;
      try {
        res = await this.fetchFn(`${this.opts.baseUrl}${path}`, {
          method,
          headers: { Authorization: `Bearer ${this.opts.token}`, Version: this.opts.version, Accept: 'application/json', 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        remoteRequests.inc({ api: 'highlevel', op, result: 'network' });
        throw new RemoteError(`network error: ${(err as Error).message}`, 'highlevel', 0, op);
      }
      remoteRequests.inc({ api: 'highlevel', op, result: String(res.status) });
      if (res.status === 429) throw new RateLimitedError('highlevel', this.now() + Number(res.headers.get('retry-after') ?? 10) * 1000, '429');
      if (res.status === 404) return null;
      if (!res.ok) throw new RemoteError(`${method} ${path.split('?')[0]} -> ${res.status}`, 'highlevel', res.status, op, await res.text().catch(() => ''));
      return res.status === 204 ? null : ((await res.json().catch(() => null)) as T);
    });
  }

  async getOpportunity(id: string): Promise<Opportunity | null> {
    const out = await this.request<{ opportunity: Record<string, unknown> }>('getOpportunity', 'GET', `/opportunities/${encodeURIComponent(id)}`);
    const o = out?.opportunity;
    if (!o) return null;
    const contact = o.contact as { id?: string } | undefined;
    return { id: String(o.id), locationId: String(o.locationId), name: String(o.name), contactId: String(o.contactId ?? contact?.id), pipelineId: String(o.pipelineId), pipelineStageId: String(o.pipelineStageId), status: String(o.status) };
  }

  async updateOpportunityStage(id: string, pipelineId: string, stageId: string) {
    const out = await this.request('updateOpportunity', 'PUT', `/opportunities/${encodeURIComponent(id)}`, { pipelineId, pipelineStageId: stageId });
    if (out === null) throw new RemoteError(`opportunity ${id} not found`, 'highlevel', 404, 'updateOpportunity');
  }

  async listPipelines(locationId: string): Promise<Pipeline[]> {
    const out = await this.request<{ pipelines: { id: string; name: string; stages: { id: string; name: string; position?: number }[] }[] }>('listPipelines', 'GET', `/opportunities/pipelines?locationId=${encodeURIComponent(locationId)}`);
    return (out?.pipelines ?? []).map((p) => ({ id: p.id, name: p.name, stages: p.stages.map((s, i) => ({ id: s.id, name: s.name, position: s.position ?? i })) }));
  }

  async createAppointment(input: AppointmentInput) {
    const out = await this.request<Record<string, unknown>>('createAppointment', 'POST', '/calendars/events/appointments', input);
    if (!out?.id) throw new RemoteError('create appointment: no id in response', 'highlevel', 502, 'createAppointment', out);
    return appt(out);
  }

  async getAppointment(id: string) {
    const out = await this.request<{ appointment?: Record<string, unknown>; event?: Record<string, unknown> }>('getAppointment', 'GET', `/calendars/events/appointments/${encodeURIComponent(id)}`);
    const a = out?.appointment ?? out?.event;
    return a ? appt(a) : null;
  }

  async updateAppointmentStatus(id: string, status: string) {
    const out = await this.request<Record<string, unknown>>('updateAppointment', 'PUT', `/calendars/events/appointments/${encodeURIComponent(id)}`, { appointmentStatus: status });
    if (!out) throw new RemoteError(`appointment ${id} not found`, 'highlevel', 404, 'updateAppointment');
    return appt((out.appointment as Record<string, unknown>) ?? out);
  }

  async listContactAppointments(contactId: string) {
    const out = await this.request<{ events: Record<string, unknown>[] }>('listContactAppointments', 'GET', `/contacts/${encodeURIComponent(contactId)}/appointments`);
    return (out?.events ?? []).map(appt);
  }

  async addContactNote(contactId: string, body: string) {
    const out = await this.request<{ note: { id: string } }>('addNote', 'POST', `/contacts/${encodeURIComponent(contactId)}/notes`, { body });
    if (!out?.note?.id) throw new RemoteError('add note: no id in response', 'highlevel', 502, 'addNote', out);
    return out.note.id;
  }

  async listContactNotes(contactId: string) {
    const out = await this.request<{ notes: { id: string; body: string }[] }>('listNotes', 'GET', `/contacts/${encodeURIComponent(contactId)}/notes`);
    return out?.notes ?? [];
  }
}
