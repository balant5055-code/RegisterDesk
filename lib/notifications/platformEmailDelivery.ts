// lib/notifications/platformEmailDelivery.ts
// RD-NOTIFY-ADMIN-02 — delivery tracking for PLATFORM (Super Admin) email. Server-only.
//
// WHY. Admin email (the super_admins outbox notices, the critical operations alert, the new-organizer notice) wrote no
// emailLogs row and threw away the SES MessageId, so "SES accepted it" was the last thing RegisterDesk ever knew. When the
// admin address pointed at a domain that accepts no mail, every alert expired inside SES and nothing in the platform said
// so. emailLogs is organizer-scoped (organizer pages and analytics read it) and Email Recovery is event-wise by design, so
// admin mail gets its OWN record instead of being forced into either.
//
// ─── Document ────────────────────────────────────────────────────────────────────────────────────────────────────────
//   platformEmailDeliveries/{source}_{sourceId}_{recipientKey}
//     source, sourceId, kind, subject, recipientKey, recipientDomain     — never the full address
//     status            accepted | rejected | suppressed | unknown | delivered | bounced | soft_bounced | complained
//     attempts, firstAttemptAt, lastAttemptAt, acceptedAt, providerMessageId, provider
//     error             the provider's diagnostic for a non-send (addresses masked), '' otherwise
//     providerEvent, lastProviderEvent, providerEventAt, deliveredAt     — written by the SES webhook
//     expireAt          for a Firestore TTL policy (not configured by this code)
// No firestore.rules match ⇒ clients are denied; it is read only through /api/admin/platform-email (requireSuperAdmin).
//
// ─── Status rules ────────────────────────────────────────────────────────────────────────────────────────────────────
//   • 'accepted' means the PROVIDER accepted the message — NOT that it was delivered. Only an SES Delivery event makes
//     it 'delivered'; a bounce / complaint event makes it 'bounced' / 'soft_bounced' / 'complained'.
//   • A provider event never regresses: complained > bounced > delivered > soft_bounced > accepted. A later attempt
//     (only after a definite rejection) never overwrites a provider-reported outcome.
//   • Recording is best-effort: it can never change, delay or fail the send it describes.

import { Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import type { EmailResult } from '@/lib/email/provider'
import type { ProviderEventRecord } from '@/lib/email-logs/types'
import { maskAddresses, diagnoseEmailFailure, type FailureDiagnosis } from '@/lib/email-recovery/classify'
import { mailDomainOf } from './adminAlertRecipient'

export const PLATFORM_EMAIL_DELIVERIES = 'platformEmailDeliveries'
const RETENTION_MS = 180 * 24 * 60 * 60 * 1000

export type PlatformEmailSource = 'outbox' | 'ops_alert' | 'organizer_registered'
export type PlatformEmailStatus =
  | 'accepted' | 'rejected' | 'suppressed' | 'unknown'
  | 'delivered' | 'bounced' | 'soft_bounced' | 'complained'

export const PLATFORM_EMAIL_STATUS_LABEL: Record<PlatformEmailStatus, string> = {
  accepted:     'Accepted by provider (delivery not yet confirmed)',
  rejected:     'Rejected — not sent',
  suppressed:   'Suppressed — not sent',
  unknown:      'Delivery unknown',
  delivered:    'Delivered',
  bounced:      'Bounced',
  soft_bounced: 'Temporary bounce',
  complained:   'Complaint',
}

/** Provider-reported outcomes, by precedence. A send attempt never overwrites one. */
const EVENT_RANK: Partial<Record<PlatformEmailStatus, number>> = { soft_bounced: 1, delivered: 2, bounced: 3, complained: 4 }
const isProviderOutcome = (s: unknown): boolean => typeof s === 'string' && (EVENT_RANK as Record<string, number>)[s] !== undefined

export interface PlatformEmailAttempt {
  source:         PlatformEmailSource
  /** The outbox message id / ops-alert claim id / organizer uid — anything stable per notification. */
  sourceId:       string
  recipientKey:   string
  /** Used for its DOMAIN only; never stored. */
  recipientEmail: string
  /** adminKind for outbox notices; 'ops_critical_alert' / 'organizer_registered' otherwise. */
  kind:           string
  subject:        string
  provider?:      string
}

/** PURE — the record id: deterministic per (notification, recipient), Firestore-safe. */
export function platformDeliveryId(source: PlatformEmailSource, sourceId: string, recipientKey: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)
  return `${source}_${safe(sourceId)}_${safe(recipientKey)}`
}

/** PURE — what a send result says about this attempt. `null` ⇒ the provider was never called (deferred): not an attempt. */
export function attemptOutcome(result: (EmailResult & { deferred?: true }) | undefined | null, thrown?: unknown):
  { status: 'accepted' | 'rejected' | 'suppressed' | 'unknown'; messageId: string | null; error: string } | null {
  if (thrown !== undefined) {
    return { status: 'rejected', messageId: null, error: maskAddresses(thrown instanceof Error ? thrown.message : 'send failed').slice(0, 400) }
  }
  if (!result) return { status: 'unknown', messageId: null, error: '' }
  if (result.deferred) return null
  const error = maskAddresses(String(result.errorDetail || result.error || '')).slice(0, 400)
  if (result.success) return { status: 'accepted', messageId: result.messageId ?? null, error: '' }
  if (result.suppressed) return { status: 'suppressed', messageId: null, error: String(result.error ?? '') }
  if (result.deliveryUnknown) return { status: 'unknown', messageId: result.messageId ?? null, error }
  return { status: 'rejected', messageId: null, error }
}

/**
 * Records one send attempt. Best-effort and bounded: never throws, and never regresses a provider-reported outcome.
 * Returns the stored status (or null when nothing was recorded).
 */
export async function recordPlatformEmailAttempt(
  a: PlatformEmailAttempt,
  result: (EmailResult & { deferred?: true }) | undefined | null,
  thrown?: unknown,
): Promise<PlatformEmailStatus | null> {
  const outcome = attemptOutcome(result, thrown)
  if (!outcome) return null
  try {
    const ref = adminDb.collection(PLATFORM_EMAIL_DELIVERIES).doc(platformDeliveryId(a.source, a.sourceId, a.recipientKey))
    return await adminDb.runTransaction(async txn => {
      const cur = (await txn.get(ref)).data() as { status?: unknown; attempts?: number } | undefined
      const now = Timestamp.now()
      const base = {
        source: a.source, sourceId: a.sourceId.slice(0, 200), kind: a.kind.slice(0, 60), subject: a.subject.slice(0, 200),
        recipientKey: a.recipientKey.slice(0, 60), recipientDomain: mailDomainOf(a.recipientEmail), provider: a.provider ?? 'ses',
        attempts: (cur?.attempts ?? 0) + 1, lastAttemptAt: now, updatedAt: now,
        expireAt: Timestamp.fromMillis(Date.now() + RETENTION_MS),
        ...(cur ? {} : { firstAttemptAt: now }),
      }
      // A provider event already arrived for this message: keep it (only the attempt bookkeeping moves).
      if (isProviderOutcome(cur?.status)) { txn.set(ref, base, { merge: true }); return cur!.status as PlatformEmailStatus }
      txn.set(ref, {
        ...base,
        status: outcome.status, error: outcome.error,
        ...(outcome.messageId ? { providerMessageId: outcome.messageId } : {}),
        ...(outcome.status === 'accepted' ? { acceptedAt: now } : {}),
      }, { merge: true })
      return outcome.status
    })
  } catch (err) {
    console.error('[platform-email] delivery record failed:', err instanceof Error ? err.message : 'unknown error')
    return null
  }
}

/** PURE — the status a provider event moves a record to, or null when it must not move (never regresses). */
export function statusAfterEvent(current: unknown, ev: ProviderEventRecord): PlatformEmailStatus | null {
  const next: PlatformEmailStatus =
    ev.kind === 'delivery' ? 'delivered'
    : ev.kind === 'complaint' ? 'complained'
    : ev.kind === 'bounce' ? 'bounced'
    : 'soft_bounced'
  const curRank = typeof current === 'string' ? (EVENT_RANK as Record<string, number>)[current] ?? 0 : 0
  return EVENT_RANK[next]! >= curRank ? next : null
}

/**
 * The SES webhook's hook: when `messageId` belongs to a platform email, record the provider event on it and return
 * true (the caller then skips the emailLogs address fallback, which could only reach an unrelated message). False when
 * no platform email has that id. Never throws.
 */
export async function applyPlatformEmailEvent(messageId: string, ev: ProviderEventRecord): Promise<boolean> {
  if (!messageId) return false
  try {
    const hit = await adminDb.collection(PLATFORM_EMAIL_DELIVERIES).where('providerMessageId', '==', messageId).limit(1).get()
    if (hit.empty) return false
    const ref = hit.docs[0].ref
    await adminDb.runTransaction(async txn => {
      const cur = (await txn.get(ref)).data() as { status?: unknown } | undefined
      const next = statusAfterEvent(cur?.status, ev)
      const now = Timestamp.now()
      // Firestore refuses undefined values: an SES event without a timestamp / sub-type / diagnostic must still be recorded.
      const recorded = Object.fromEntries(Object.entries({ ...ev, ...(ev.diagnostic ? { diagnostic: maskAddresses(ev.diagnostic).slice(0, 300) } : {}) })
        .filter(([, v]) => v !== undefined))
      txn.set(ref, {
        lastProviderEvent: ev.kind, providerEvent: recorded, providerEventAt: ev.at ?? now.toDate().toISOString(), updatedAt: now,
        ...(next ? { status: next } : {}),
        ...(next === 'delivered' ? { deliveredAt: ev.at ?? now.toDate().toISOString() } : {}),
      }, { merge: true })
    })
    return true
  } catch (err) {
    console.error('[platform-email] provider event update failed:', err instanceof Error ? err.message : 'unknown error')
    return false
  }
}

// ─── Read model (Super Admin) ────────────────────────────────────────────────────────────────────────────────────────

export interface PlatformEmailRecord {
  id: string
  source: PlatformEmailSource
  kind: string
  subject: string
  recipientKey: string
  recipientDomain: string
  status: PlatformEmailStatus
  attempts: number
  firstAttemptAt: string | null
  lastAttemptAt: string | null
  acceptedAt: string | null
  deliveredAt: string | null
  providerMessageId: string | null
  error: string
  providerEvent: ProviderEventRecord | null
  providerEventAt: string | null
}

const iso = (v: unknown): string | null =>
  v && typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString()
    : typeof v === 'string' ? v : null

export function toPlatformEmailRecord(id: string, d: Record<string, unknown>): PlatformEmailRecord {
  return {
    id,
    source: (d.source as PlatformEmailSource) ?? 'outbox',
    kind: String(d.kind ?? ''),
    subject: String(d.subject ?? ''),
    recipientKey: String(d.recipientKey ?? ''),
    recipientDomain: String(d.recipientDomain ?? ''),
    status: (d.status as PlatformEmailStatus) ?? 'unknown',
    attempts: typeof d.attempts === 'number' ? d.attempts : 0,
    firstAttemptAt: iso(d.firstAttemptAt),
    lastAttemptAt: iso(d.lastAttemptAt),
    acceptedAt: iso(d.acceptedAt),
    deliveredAt: iso(d.deliveredAt),
    providerMessageId: typeof d.providerMessageId === 'string' ? d.providerMessageId : null,
    error: String(d.error ?? ''),
    providerEvent: (d.providerEvent as ProviderEventRecord | undefined) ?? null,
    providerEventAt: iso(d.providerEventAt),
  }
}

export const PLATFORM_EMAIL_PAGE = 50

/** Newest first, cursor = the last row's lastAttemptAt (ISO). Single-field order: no composite index. */
export async function listPlatformEmailDeliveries(opts: { cursor?: string | null; limit?: number } = {}): Promise<{ rows: PlatformEmailRecord[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(opts.limit ?? PLATFORM_EMAIL_PAGE, 1), 100)
  let q = adminDb.collection(PLATFORM_EMAIL_DELIVERIES).orderBy('lastAttemptAt', 'desc')
  const cursorMs = opts.cursor ? Date.parse(opts.cursor) : NaN
  if (Number.isFinite(cursorMs)) q = q.startAfter(Timestamp.fromMillis(cursorMs))
  const snap = await q.limit(limit + 1).get()
  const docs = snap.docs.slice(0, limit)
  const rows = docs.map(doc => toPlatformEmailRecord(doc.id, doc.data()))
  return { rows, nextCursor: snap.docs.length > limit ? rows[rows.length - 1]?.lastAttemptAt ?? null : null }
}


/**
 * The diagnosis of a platform email, from what its record ACTUALLY holds (the same rules Email Recovery uses). null for
 * accepted (no outcome reported yet) and delivered. Nothing is guessed: no provider event ⇒ no bounce category.
 */
export function diagnosePlatformEmail(r: Pick<PlatformEmailRecord, 'status' | 'error' | 'providerEvent'>): FailureDiagnosis | null {
  if (r.status === 'accepted' || r.status === 'delivered') return null
  return diagnoseEmailFailure({
    status: r.status === 'rejected' || r.status === 'bounced' ? 'failed' : r.status,
    error: r.error,
    deliveryUnknown: r.status === 'unknown',
    providerEvent: r.providerEvent,
    lastProviderEvent: r.providerEvent?.kind ?? null,
  })
}
