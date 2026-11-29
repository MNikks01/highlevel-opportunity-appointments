import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { dealTimeline, getBooking, requestBooking, requestCancel, setStageRules } from '../booking/service.js';
import { handleWebhook, verifySignature } from '../booking/webhook.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { AppError, RemoteError, notFound } from '../errors.js';
import type { HighLevelClient } from '../highlevel/types.js';
import type { JobQueue } from '../jobs/queue.js';
import type { Logger } from '../obs/logger.js';
import { queueDepth, registry } from '../obs/metrics.js';
import { sandboxSigner, seedSandbox, setSandboxStatus } from '../sandbox/seed.js';

export interface AppDeps {
  db: Db; hl: HighLevelClient; queue: JobQueue; log: Logger;
  config: Pick<Config, 'HIGHLEVEL_MODE'> & { API_KEY?: string; RATE_LIMIT_PER_MINUTE?: number; WEBHOOK_PUBLIC_KEY?: string };
  isShuttingDown?: () => boolean;
}

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)).replace(`${path.sep}dist${path.sep}`, path.sep), '../../web');
const hlId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const TRIGGERS = ['booked', 'confirmed', 'showed', 'noshow', 'cancelled'] as const;

function registerOps(app: FastifyInstance, db: Db, queue: JobQueue, isShuttingDown: () => boolean = () => false) {
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    if (isShuttingDown()) return reply.status(503).send({ ok: false, reason: 'shutting_down' });
    await db.query('SELECT 1');
    return { ok: true };
  });
  app.get('/metrics', async (_req, reply) => {
    for (const [status, n] of Object.entries(await queue.depth())) queueDepth.set({ status }, n);
    return reply.type(registry.contentType).send(await registry.metrics());
  });
}

export function buildOpsApp(deps: Pick<AppDeps, 'db' | 'queue' | 'log' | 'isShuttingDown'>) {
  const app = Fastify({ loggerInstance: deps.log, disableRequestLogging: true });
  registerOps(app as unknown as FastifyInstance, deps.db, deps.queue, deps.isShuttingDown);
  return app;
}

export function buildApp(deps: AppDeps) {
  const { db, hl, queue, config } = deps;
  const app = Fastify({ loggerInstance: deps.log, genReqId: () => randomUUID(), bodyLimit: 256 * 1024 });
  // Sandbox signs its own simulated deliveries; live mode verifies with HighLevel's key.
  const signer = config.HIGHLEVEL_MODE === 'sandbox' && !config.WEBHOOK_PUBLIC_KEY ? sandboxSigner() : null;
  const webhookKey = config.WEBHOOK_PUBLIC_KEY ?? signer?.publicKeyPem;

  // Keep the raw body: webhook signatures are over the exact bytes received.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as unknown as { rawBody: string }).rawBody = body as string;
    if (body === '') return done(null, undefined);
    try { done(null, JSON.parse(body as string)); } catch (err) { Object.assign(err as Error, { statusCode: 400 }); done(err as Error, undefined); }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof z.ZodError) return reply.status(400).send({ error: 'bad_request', issues: err.issues });
    if (err instanceof AppError) return reply.status(err.httpStatus).send({ error: err.code, message: err.message, details: err.details });
    if (err instanceof RemoteError) return reply.status(err.retryable ? 503 : 502).send({ error: 'highlevel_error', status: err.status, message: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: 'internal', requestId: req.id });
  });

  // shortcut: in-memory per instance, limits multiply by replica count; move to Redis or the gateway when running several API pods.
  const limit = config.RATE_LIMIT_PER_MINUTE ?? 300;
  const windows = new Map<string, { count: number; resetAt: number }>();
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/v1/')) return;
    const now = Date.now();
    if (windows.size > 10_000) for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
    // Keyed by client IP: an Authorization header is attacker-chosen until it has been verified, so keying
    // on it would let a caller dodge the limit (and grow this map) by rotating fake values.
    const webhook = req.url.startsWith('/v1/webhooks/');
    const key = `${webhook ? 'wh' : 'api'}:${req.ip}`;
    const max = webhook ? limit * 10 : limit;
    // Fail closed rather than grow without bound under a flood of distinct addresses.
    if (!windows.has(key) && windows.size >= 10_000) { reply.header('retry-after', 60); return reply.status(429).send({ error: 'rate_limited' }); }
    const w = windows.get(key);
    if (!w || w.resetAt <= now) { windows.set(key, { count: 1, resetAt: now + 60_000 }); return; }
    if (++w.count > max) {
      reply.header('retry-after', Math.ceil((w.resetAt - now) / 1000));
      return reply.status(429).send({ error: 'rate_limited' });
    }
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    // Only honoured over HTTPS (behind the TLS-terminating proxy); harmless on plain HTTP.
    reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cache-control', 'no-store');
  });

  // Webhooks authenticate by signature; everything else under /v1 by API key.
  if (config.API_KEY) {
    const expected = Buffer.from(config.API_KEY);
    app.addHook('onRequest', async (req, reply) => {
      if (!req.url.startsWith('/v1/') || req.url.startsWith('/v1/webhooks/')) return;
      const got = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return reply.status(401).send({ error: 'unauthorized' });
    });
  }

  const headerToken = z.string().max(200).regex(/^[\w.@:+-]+$/, 'only letters, digits and . @ : + - _');
  const actorOf = (h: Record<string, unknown>) => (h['x-actor'] === undefined ? 'api' : headerToken.parse(h['x-actor']));
  const idemOf = (h: Record<string, unknown>) => (h['idempotency-key'] === undefined ? undefined : headerToken.parse(h['idempotency-key']));

  registerOps(app as unknown as FastifyInstance, db, queue, deps.isShuttingDown);
  const ui = readFile(path.join(webDir, 'index.html'), 'utf8').then((html) => {
    const hash = (re: RegExp) => `'sha256-${createHash('sha256').update(re.exec(html)?.[1] ?? '').digest('base64')}'`;
    const csp = `default-src 'none'; script-src ${hash(/<script>([\s\S]*?)<\/script>/)}; style-src ${hash(/<style>([\s\S]*?)<\/style>/)}; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
    return { html, csp };
  });
  app.get('/', async (_req, reply) => {
    const { html, csp } = await ui;
    return reply.type('text/html').header('content-security-policy', csp).send(html);
  });

  const bookingBody = z.object({
    calendarId: hlId,
    startTime: z.iso.datetime({ offset: true }),
    endTime: z.iso.datetime({ offset: true }).optional(),
    title: z.string().min(1).max(200).optional(),
    assignedUserId: hlId.optional(),
  }).strict().superRefine((b, ctx) => {
    const start = Date.parse(b.startTime);
    if (start < Date.now() + 60_000) ctx.addIssue({ code: 'custom', path: ['startTime'], message: 'must be at least a minute in the future' });
    if (start > Date.now() + 366 * 86_400_000) ctx.addIssue({ code: 'custom', path: ['startTime'], message: 'must be within a year' });
    if (b.endTime) {
      const mins = (Date.parse(b.endTime) - start) / 60_000;
      if (mins <= 0 || mins > 8 * 60) ctx.addIssue({ code: 'custom', path: ['endTime'], message: 'must be after startTime and at most 8 hours later' });
    }
  });

  app.post('/v1/locations/:loc/opportunities/:opp/bookings', async (req, reply) => {
    const { loc, opp } = z.object({ loc: hlId, opp: hlId }).parse(req.params);
    const body = bookingBody.parse(req.body);
    const { id, replayed } = await requestBooking(db, queue, { ...body, locationId: loc, opportunityId: opp, actor: actorOf(req.headers), idempotencyKey: idemOf(req.headers) });
    return reply.status(replayed ? 200 : 202).send(await getBooking(db, id));
  });

  app.get('/v1/locations/:loc/opportunities/:opp/bookings', async (req) => {
    const { opp } = z.object({ loc: hlId, opp: hlId }).parse(req.params);
    return { items: await dealTimeline(db, opp) };
  });

  app.get('/v1/bookings/:id', async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    return (await getBooking(db, id)) ?? Promise.reject(notFound(`booking ${id}`));
  });

  app.post('/v1/bookings/:id/cancel', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    await requestCancel(db, queue, id, actorOf(req.headers));
    return reply.status(202).send(await getBooking(db, id));
  });

  app.get('/v1/locations/:loc/pipelines', async (req) => {
    const { loc } = z.object({ loc: hlId }).parse(req.params);
    const rules = (await db.query('SELECT pipeline_id, rules, forward_only FROM stage_rules WHERE location_id=$1', [loc])).rows;
    return { pipelines: await hl.listPipelines(loc), stageRules: rules };
  });

  app.put('/v1/locations/:loc/pipelines/:pipelineId/stage-rules', async (req) => {
    const { loc, pipelineId } = z.object({ loc: hlId, pipelineId: hlId }).parse(req.params);
    const body = z.object({ rules: z.partialRecord(z.enum(TRIGGERS), hlId), forwardOnly: z.boolean().default(true) }).strict().parse(req.body);
    await setStageRules(db, hl, loc, pipelineId, body.rules, body.forwardOnly, actorOf(req.headers));
    return { ok: true };
  });

  app.post('/v1/reconcile', async (_req, reply) => {
    const jobId = await queue.enqueue(db, 'bookings.reconcile', {}, `reconcile:manual:${randomUUID()}`);
    return reply.status(202).send({ jobId });
  });

  app.get('/v1/locations/:loc/audit', async (req) => {
    const { loc } = z.object({ loc: hlId }).parse(req.params);
    return { items: (await db.query('SELECT id, booking_id, action, actor, detail, at FROM audit_log WHERE location_id=$1 ORDER BY id DESC LIMIT 200', [loc])).rows };
  });

  /** HighLevel appointment webhooks: verified, deduplicated, applied. Always 2xx once verified, so HighLevel does not retry forever. */
  app.post('/v1/webhooks/highlevel', async (req, reply) => {
    if (!webhookKey) return reply.status(503).send({ error: 'webhooks_not_configured' });
    const raw = (req as unknown as { rawBody?: string }).rawBody ?? '';
    const sig = req.headers['x-wh-signature'];
    if (!verifySignature(webhookKey, raw, typeof sig === 'string' ? sig : undefined)) return reply.status(401).send({ error: 'bad_signature' });
    return { result: await handleWebhook(db, queue, raw) };
  });

  if (config.HIGHLEVEL_MODE === 'sandbox') {
    app.post('/v1/sandbox/seed', async (req) => {
      const body = z.object({ opportunities: z.number().int().min(1).max(5000).default(20) }).parse(req.body ?? {});
      return seedSandbox(db, body);
    });
    app.get('/v1/sandbox/opportunities', async () => ({
      items: (await db.query('SELECT id, name, contact_id, stage_id, status FROM sbx_opportunities ORDER BY id LIMIT 200')).rows,
    }));
    /** Staff mark the appointment in HighLevel; optionally deliver the signed webhook HighLevel would send. */
    app.post('/v1/sandbox/appointments/:id/status', async (req) => {
      const { id } = z.object({ id: hlId }).parse(req.params);
      const body = z.object({ status: z.enum(['confirmed', 'showed', 'noshow', 'cancelled']), deliverWebhook: z.boolean().default(true) }).strict().parse(req.body);
      const r = await setSandboxStatus(db, id, body.status);
      if (!r) throw notFound(`appointment ${id}`);
      if (!body.deliverWebhook || !signer) return { delivered: false };
      const res = await app.inject({ method: 'POST', url: '/v1/webhooks/highlevel', payload: r.webhook, headers: { 'content-type': 'application/json', 'x-wh-signature': signer.sign(r.webhook) } });
      return { delivered: true, result: res.json() };
    });
  }

  return app;
}
