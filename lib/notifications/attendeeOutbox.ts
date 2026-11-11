// PL-A8B — ATTENDEE messages on the durable notification outbox (lib/notifications/outbox.ts). Server-only.
//
// The outbox's content rule — "never attendee personal data" — holds for these messages too. An attendee message stores
// REFERENCES ONLY: which notification, which registration, which refund (and the refund's amount, a figure, not a
// person). No name, no address, no subject or body, no in-app item. At delivery the worker re-reads the authoritative
// registration through the Admin SDK and renders the EXISTING branded template (REGISTRATION_CONFIRMATION /
// REFUND_SUCCESS); the recipient is never written to the outbox — it is recorded there under the fixed pseudo-recipient
// key `attendee`, and every stored / logged error is scrubbed of anything shaped like an address.
//
// Ids are deterministic per occurrence (the outbox contract): reg_confirm_{registrationId}, refund_email_{refundId}.
// STAGED IN THE AUTHORITATIVE TRANSACTION (settlement / refund finalization) with a READ-THEN-CREATE: the caller reads
// `attendeeOutboxRef(id)` in its read phase and passes the snapshot, so a replayed settlement / redelivered webhook /
// concurrent path finds the message and stages nothing — it can never fail (and so roll back) the money transaction it
// rides in, and a concurrent create makes the transaction retry, where it then sees the message.

import { createHash } from 'crypto'
import { FieldValue, Timestamp, type Transaction } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'

/** Kept in sync with lib/notifications/outbox.ts (not imported: outbox.ts lazily imports the delivery side of this). */
const NOTIFICATION_OUTBOX = 'notificationOutbox'
const ID = /^[A-Za-z0-9_:.-]{1,200}$/

export type AttendeeRefundSource = 'gateway_full' | 'gateway_partial' | 'manual'

export type AttendeeAudience =
  | { kind: 'attendee'; notification: 'registration_confirmation'; registrationId: string }
  /** PL-A8C — a manually-approved registration's confirmation (REGISTRATION_APPROVED template), staged by approveRegistration */
  | { kind: 'attendee'; notification: 'registration_approved'; registrationId: string }
  | { kind: 'attendee'; notification: 'refund_completed'; registrationId: string; refundId: string; refundAmountPaise: number; refundSource: AttendeeRefundSource }

/** The single pseudo-recipient an attendee message is recorded under (never the address). */
export const ATTENDEE_RECIPIENT_KEY = 'attendee'

/** Deterministic, outbox-safe id: `${prefix}${value}`, hashed when the value has other characters or is too long. */
function safeId(prefix: string, value: string): string {
  const plain = `${prefix}${value}`
  if (ID.test(plain)) return plain
  return `${prefix}h_${createHash('sha256').update(value).digest('hex').slice(0, 40)}`
}

export const confirmationOutboxId = (registrationId: string) => safeId('reg_confirm_', registrationId)
export const refundEmailOutboxId = (refundId: string) => safeId('refund_email_', refundId)

export const attendeeOutboxRef = (id: string) => adminDb.collection(NOTIFICATION_OUTBOX).doc(id)

/** PURE — the outbox document of an attendee message: references and delivery state only. */
export function attendeeOutboxDoc(audience: AttendeeAudience): Record<string, unknown> {
  return {
    audience, attendeeMessage: true,
    status: 'pending', attempts: 0, delivered: {}, skipped: {}, lastError: null,
    nextAttemptAt: Timestamp.now(), createdAt: FieldValue.serverTimestamp(),
  }
}

/**
 * WRITES, inside the caller's transaction (after its reads): creates the message when `existing` (the caller's
 * in-transaction read of attendeeOutboxRef(id)) shows none. Returns whether it staged. Never throws on a repeat.
 */
export function stageAttendeeNotification(tx: Transaction, id: string, existing: FirebaseFirestore.DocumentSnapshot, audience: AttendeeAudience): boolean {
  if (!ID.test(id)) throw new Error('invalid outbox id')
  if (existing.exists) return false
  if (audience.notification === 'refund_completed' && !(Number.isSafeInteger(audience.refundAmountPaise) && audience.refundAmountPaise > 0)) return false
  tx.create(attendeeOutboxRef(id), attendeeOutboxDoc(audience))
  return true
}

/** PURE — strips anything shaped like an email address (or a bearer token) from a provider error before it is stored or logged. */
export function scrubPersonalData(s: string): string {
  return s
    .replace(/[^\s<>()"',;:@]+@[^\s<>()"',;:@]+\.[^\s<>()"',;:@]+/g, '[address]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [token]')
    .slice(0, 300)
}

/** Narrow an unknown stored audience to an attendee audience (or null). */
export function readAttendeeAudience(a: unknown): AttendeeAudience | null {
  const x = a as Record<string, unknown> | null
  if (!x || x.kind !== 'attendee' || typeof x.registrationId !== 'string' || !x.registrationId) return null
  if (x.notification === 'registration_confirmation') return { kind: 'attendee', notification: 'registration_confirmation', registrationId: x.registrationId }
  if (x.notification === 'registration_approved') return { kind: 'attendee', notification: 'registration_approved', registrationId: x.registrationId }
  if (x.notification === 'refund_completed' && typeof x.refundId === 'string' && x.refundId
    && typeof x.refundAmountPaise === 'number' && Number.isSafeInteger(x.refundAmountPaise) && x.refundAmountPaise > 0
    && (x.refundSource === 'gateway_full' || x.refundSource === 'gateway_partial' || x.refundSource === 'manual')) {
    return { kind: 'attendee', notification: 'refund_completed', registrationId: x.registrationId, refundId: x.refundId, refundAmountPaise: x.refundAmountPaise, refundSource: x.refundSource }
  }
  return null
}

/**
 * Delivery entry points for the money modules (settlement, refunds), which load the outbox core LAZILY: it pulls in the
 * notification engine and email stack, which those modules — and every test that imports them — do not otherwise need.
 */
export async function deliverAttendeeNow(id: string): Promise<string> {
  try { return await (await import('./outbox')).deliverOutboxMessage(id) } catch { return 'retry' }
}
/** After the response (Next's after()), else fire-and-forget; the ops-alerts cron delivers it if neither runs. */
export function scheduleAttendeeDelivery(...ids: string[]): void {
  if (ids.length === 0) return
  void import('./outbox').then(m => m.scheduleOutboxDelivery(...ids)).catch(() => undefined)
}
