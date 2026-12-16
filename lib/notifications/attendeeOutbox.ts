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
  /** EMAIL-REL-1 — the rejection notice, staged by rejectRegistration (the reason is read from the registration at delivery) */
  | { kind: 'attendee'; notification: 'registration_rejected'; registrationId: string }
  /** EMAIL-REL-1 — the cancellation notice, staged by cancelRegistration; one per cancellation (cancel → restore → cancel = two) */
  | { kind: 'attendee'; notification: 'registration_cancelled'; registrationId: string; cancellationId: string }
  /** EMAIL-REL-2 — the EVENT was cancelled: one notice per registration per event cancellation (cancelledAtMs) */
  | { kind: 'attendee'; notification: 'event_cancelled'; registrationId: string; eventSlug: string; cancelledAtMs: number }
  /** EMAIL-REL-2 — a material event update (date / time / venue / joining details): one notice per registration per update */
  | { kind: 'attendee'; notification: 'event_updated'; registrationId: string; eventSlug: string; noticeId: string }
  /**
   * Phase 5F.2 — the OPTIONAL event-cancellation WhatsApp: its own message (id `evt_cancelwa_…`), independent of the
   * email above; delivered by lib/whatsapp/eventCancellation (every gate, STOP and funding re-checked at delivery)
   */
  | { kind: 'attendee'; notification: 'event_cancelled_whatsapp'; registrationId: string; eventSlug: string; cancelledAtMs: number }
  /** EMAIL-REL-2 — paid, awaiting the organizer's approval: payment received, NOT confirmed */
  | { kind: 'attendee'; notification: 'registration_pending_approval'; registrationId: string }
  /** EMAIL-REL-2 — a donation's receipt (standard or 80G — decided at delivery from the generated receipt) */
  | { kind: 'attendee'; notification: 'donation_receipt'; donationId: string; receiptId: string }
  /**
   * Team Registration 2.0 · Phase 7 — ONE team member's own ticket, to that member (lib/registrations/sendMemberTicketEmail).
   * Staged only when the member, from a verified session, asked for it; re-checked (verified contact + consent) at send.
   */
  | { kind: 'attendee'; notification: 'member_ticket'; registrationId: string; memberId: string }
  /** ONE team member's own entry QR by WhatsApp (lib/whatsapp/memberTicketQr: every gate, STOP and funding re-checked at delivery) */
  | { kind: 'attendee'; notification: 'member_ticket_whatsapp'; registrationId: string; memberId: string }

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
/** EMAIL-REL-1 — a registration is rejected at most once (rejected is terminal), so one id per registration. */
export const rejectionOutboxId = (registrationId: string) => safeId('reg_reject_', registrationId)
/** EMAIL-REL-1 — one id per CANCELLATION: the caller fixes `cancellationId` before its transaction (a retried transaction keeps it). */
export const cancellationOutboxId = (registrationId: string, cancellationId: string) => safeId('reg_cancel_', `${registrationId}_${cancellationId}`)

/** EMAIL-REL-2 — one per registration per event cancellation (a re-cancelled event is a new cancellation). */
export const eventCancelledOutboxId = (eventSlug: string, cancelledAtMs: number, registrationId: string) => safeId('evt_cancel_', `${eventSlug}_${cancelledAtMs}_${registrationId}`)
/** EMAIL-REL-2 — one per registration per update notice (the notice id is the hash of the update's new values). */
export const eventUpdatedOutboxId = (noticeId: string, registrationId: string) => safeId('evt_update_', `${noticeId}_${registrationId}`)
/** EMAIL-REL-2 — a registration is acknowledged as pending approval at most once. */
export const pendingApprovalOutboxId = (registrationId: string) => safeId('reg_pending_', registrationId)
/** EMAIL-REL-2 — one receipt email per generated receipt. */
export const donationReceiptOutboxId = (receiptId: string) => safeId('don_receipt_', receiptId)
/** Phase 7 — one per member, ever: a repeated request or a retried delivery never sends the member a second ticket. */
export const memberTicketOutboxId = (memberId: string) => safeId('member_ticket_', memberId)
/** One per member, ever — the WhatsApp ticket QR. */
export const memberWhatsAppTicketOutboxId = (memberId: string) => safeId('member_wa_ticket_', memberId)

export const attendeeOutboxRef = (id: string) => adminDb.collection(NOTIFICATION_OUTBOX).doc(id)

/**
 * EMAIL-REL-2 — OUTSIDE a transaction (a paged fan-out): creates the message once. A repeat of the same id is a no-op
 * ('duplicate'), never an error, so a resumed or concurrent pass can never send a second copy. Throws on any other failure
 * (the caller's pass stops there and resumes later — a registration is never skipped).
 */
export async function createAttendeeNotification(id: string, audience: AttendeeAudience): Promise<'created' | 'duplicate'> {
  if (!ID.test(id)) throw new Error('invalid outbox id')
  try {
    await attendeeOutboxRef(id).create(attendeeOutboxDoc(audience))
    return 'created'
  } catch (e) {
    if ((e as { code?: unknown }).code === 6 || /already exists/i.test(String((e as Error)?.message))) return 'duplicate'
    throw e
  }
}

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
  if (audience.notification === 'registration_cancelled' && !(typeof audience.cancellationId === 'string' && audience.cancellationId)) return false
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
  if (x && x.kind === 'attendee' && x.notification === 'donation_receipt') {
    return typeof x.donationId === 'string' && x.donationId && typeof x.receiptId === 'string' && x.receiptId
      ? { kind: 'attendee', notification: 'donation_receipt', donationId: x.donationId, receiptId: x.receiptId } : null
  }
  if (!x || x.kind !== 'attendee' || typeof x.registrationId !== 'string' || !x.registrationId) return null
  if (x.notification === 'event_cancelled' && typeof x.eventSlug === 'string' && x.eventSlug && typeof x.cancelledAtMs === 'number' && Number.isFinite(x.cancelledAtMs)) {
    return { kind: 'attendee', notification: 'event_cancelled', registrationId: x.registrationId, eventSlug: x.eventSlug, cancelledAtMs: x.cancelledAtMs }
  }
  if (x.notification === 'event_cancelled_whatsapp' && typeof x.eventSlug === 'string' && x.eventSlug && typeof x.cancelledAtMs === 'number' && Number.isSafeInteger(x.cancelledAtMs) && x.cancelledAtMs > 0) {
    return { kind: 'attendee', notification: 'event_cancelled_whatsapp', registrationId: x.registrationId, eventSlug: x.eventSlug, cancelledAtMs: x.cancelledAtMs }
  }
  if (x.notification === 'event_updated' && typeof x.eventSlug === 'string' && x.eventSlug && typeof x.noticeId === 'string' && x.noticeId) {
    return { kind: 'attendee', notification: 'event_updated', registrationId: x.registrationId, eventSlug: x.eventSlug, noticeId: x.noticeId }
  }
  if (x.notification === 'registration_pending_approval') return { kind: 'attendee', notification: 'registration_pending_approval', registrationId: x.registrationId }
  if (x.notification === 'registration_confirmation') return { kind: 'attendee', notification: 'registration_confirmation', registrationId: x.registrationId }
  if (x.notification === 'registration_approved') return { kind: 'attendee', notification: 'registration_approved', registrationId: x.registrationId }
  if (x.notification === 'registration_rejected') return { kind: 'attendee', notification: 'registration_rejected', registrationId: x.registrationId }
  if (x.notification === 'registration_cancelled' && typeof x.cancellationId === 'string' && x.cancellationId) {
    return { kind: 'attendee', notification: 'registration_cancelled', registrationId: x.registrationId, cancellationId: x.cancellationId }
  }
  if ((x.notification === 'member_ticket' || x.notification === 'member_ticket_whatsapp') && typeof x.memberId === 'string' && x.memberId) {
    return { kind: 'attendee', notification: x.notification, registrationId: x.registrationId, memberId: x.memberId }
  }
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

// ═══ EMAIL-REL-1 · a MANUAL retry goes through the SAME outbox message ═══════════════════════════════════════════════
//
// A confirmation (or approval) of one registration is ONE logical notification: `reg_confirm_{registrationId}`. Every
// path that sends it — the inline delivery after submit / settlement / approval, the cron drain, and now the organizer's
// email-log retry — delivers THAT message, so its per-recipient `delivered` marker, its lease and its delivery-time
// eligibility check (attendeeDelivery confirmationSkipReason, re-read from the registration) decide. A retry can never
// send a second copy of an email the outbox already delivered, never runs concurrently with the cron (the lease), and
// never confirms a registration that is no longer confirmed.

export type ConfirmationRearm =
  /** armed: the message is (now) due — deliver it */
  | { kind: 'armed'; id: string; created: boolean }
  /** the outbox already delivered this confirmation: nothing to resend */
  | { kind: 'already_delivered'; id: string }
  /** the provider gave no definite answer (or suppressed it) earlier — it may have arrived: never re-sent blindly */
  | { kind: 'not_resendable'; id: string; reason: 'unconfirmed' | 'suppressed' }
  /** another driver holds the lease right now */
  | { kind: 'in_progress'; id: string }

/**
 * Transactional. Makes the registration's confirmation message due NOW, or says why it must not be (re)sent. Creates
 * the message for a registration that predates the outbox (or never staged one); re-arms one that FAILED after every
 * attempt, or that was SKIPPED because the registration was not eligible then (the caller has re-checked eligibility,
 * and delivery checks it again). History is kept: `manualRetries` grows by one entry per re-arm, `lastError` stays.
 */
export async function rearmConfirmationForRetry(
  registrationId: string,
  notification: 'registration_confirmation' | 'registration_approved',
  by: string,
  now = Date.now(),
): Promise<ConfirmationRearm> {
  const id = confirmationOutboxId(registrationId)
  const ref = attendeeOutboxRef(id)
  by = typeof by === 'string' && by ? by : 'unknown'   // never an undefined actor in the stored history
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) {
      tx.create(ref, { ...attendeeOutboxDoc({ kind: 'attendee', notification, registrationId }), manualRetries: [{ at: Timestamp.fromMillis(now), by }] })
      return { kind: 'armed' as const, id, created: true }
    }
    const d = snap.data() as {
      status?: string; delivered?: Record<string, boolean>; skipped?: Record<string, string>; leaseUntil?: Timestamp
    }
    if (d.delivered?.[ATTENDEE_RECIPIENT_KEY] === true) return { kind: 'already_delivered' as const, id }
    const skipped = d.skipped?.[ATTENDEE_RECIPIENT_KEY]
    if (skipped === 'unconfirmed' || skipped === 'suppressed') return { kind: 'not_resendable' as const, id, reason: skipped }
    if (d.status === 'sending' && d.leaseUntil && d.leaseUntil.toMillis() > now) return { kind: 'in_progress' as const, id }
    tx.update(ref, {
      status: 'pending', nextAttemptAt: Timestamp.fromMillis(now),
      // a re-armed message gets a fresh attempt budget; the attempts it already used stay visible in manualRetries
      ...(d.status === 'failed' ? { attempts: 0 } : {}),
      ...(skipped === 'not_applicable' ? { [`skipped.${ATTENDEE_RECIPIENT_KEY}`]: FieldValue.delete(), skipReason: FieldValue.delete() } : {}),
      manualRetries: FieldValue.arrayUnion({ at: Timestamp.fromMillis(now), by, previousStatus: d.status ?? null }),
    })
    return { kind: 'armed' as const, id, created: false }
  })
}
