import { createHash, verify } from 'node:crypto';
import type { Db } from '../db/index.js';
import type { Appointment } from '../highlevel/types.js';
import type { JobQueue } from '../jobs/queue.js';
import { webhooksTotal } from '../obs/metrics.js';
import { applyAppointment } from './status.js';

/**
 * HighLevel signs Marketplace webhooks with RSA-SHA256 over the raw body, base64 in `x-wh-signature`,
 * verifiable with HighLevel's published public key (configured as WEBHOOK_PUBLIC_KEY).
 * The header name, algorithm and payload shape are taken from HighLevel's webhook docs as I understand
 * them and are not yet confirmed against a live delivery.
 */
export function verifySignature(publicKeyPem: string, rawBody: string, signatureB64: string | undefined): boolean {
  if (!signatureB64 || signatureB64.length > 2048) return false;
  try {
    return verify('sha256', Buffer.from(rawBody), publicKeyPem, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

const TYPES = new Set(['AppointmentCreate', 'AppointmentUpdate', 'AppointmentDelete']);

/** Dedupes by delivery id, ignores appointments this service did not book, and applies the rest. */
export async function handleWebhook(db: Db, queue: JobQueue, rawBody: string): Promise<string> {
  let body: { type?: string; webhookId?: string; appointment?: Partial<Appointment> & { id?: string; status?: string } };
  try { body = JSON.parse(rawBody); } catch { webhooksTotal.inc({ result: 'malformed' }); return 'malformed'; }
  const type = String(body.type ?? '');
  if (!TYPES.has(type) || !body.appointment?.id) { webhooksTotal.inc({ result: 'ignored_type' }); return 'ignored_type'; }
  const id = String(body.webhookId ?? createHash('sha256').update(rawBody).digest('hex'));
  const fresh = await db.query('INSERT INTO webhook_events (id, type, result) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING RETURNING id', [id, type, 'received']);
  if (!fresh.rows.length) { webhooksTotal.inc({ result: 'duplicate' }); return 'duplicate'; }
  const a = body.appointment;
  const booking = (await db.query<{ id: string; start_time: Date; end_time: Date | null }>('SELECT id, start_time, end_time FROM bookings WHERE appointment_id=$1', [a.id])).rows[0];
  let result = 'ignored_unknown_appointment';
  if (booking) {
    result = await applyAppointment(db, queue, booking.id, {
      id: a.id!, calendarId: a.calendarId ?? '', contactId: a.contactId ?? '',
      startTime: a.startTime ?? new Date(booking.start_time).toISOString(), endTime: a.endTime ?? (booking.end_time ? new Date(booking.end_time).toISOString() : ''),
      appointmentStatus: type === 'AppointmentDelete' ? 'cancelled' : String(a.appointmentStatus ?? a.status ?? ''), dateUpdated: a.dateUpdated,
    }, 'webhook');
  }
  await db.query('UPDATE webhook_events SET result=$2 WHERE id=$1', [id, result]);
  webhooksTotal.inc({ result });
  return result;
}
