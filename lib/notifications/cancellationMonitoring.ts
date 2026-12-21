// Phase 5F.3 — event-cancellation notice MONITORING (server-only). Read-only counts over the EXISTING attendee outbox:
// one create-once message per registration per cancellation (`evt_cancel_…` email, `evt_cancelwa_…` WhatsApp), each
// with its terminal status and skip reason. That record IS the idempotent metric — a duplicate pass, cron run or
// webhook replay never creates a second message — so no counter documents, no new collection, no index:
//   • platform-wide: count() aggregations with EQUALITY filters only (Firestore merges single-field indexes for them),
//     plus one bounded read of the WhatsApp skips to split them by reason;
//   • one event: a single-field equality read on `audience.eventSlug`, reduced in memory.
// Counts only — never a name, address, phone or message body. Nothing here writes.

import { adminDb } from '@/lib/firebase/admin'
import { restrictedSkipReason } from '@/lib/events/serviceRestrictions'
import {
  CANCELLATION_EMAIL_NOTIFICATION, CANCELLATION_WHATSAPP_NOTIFICATION, emptyNoticeCounts, emptyWhatsAppNoticeCounts, tallyNotices,
  skipBreakdownCoverage, type NoticeCounts, type WhatsAppNoticeCounts, type SkipBreakdownCoverage,
} from './cancellationNoticeStatus'

const OUTBOX = 'notificationOutbox'
/** Upper bound for the in-memory split of WhatsApp skips (reported as `capped` when reached). */
const SKIP_SCAN_LIMIT = 5000
const STATUSES = ['pending', 'sending', 'sent', 'failed', 'unconfirmed', 'skipped'] as const

export interface CancellationNoticeHealth {
  email:    NoticeCounts
  whatsapp: WhatsAppNoticeCounts
  /** The WhatsApp skip split read SKIP_SCAN_LIMIT messages and stopped: the split is a lower bound. (= breakdown.partial) */
  capped:   boolean
  /**
   * 5F.3.1 (F1) — which figures are EXACT and which are a bounded breakdown. Every status count (email and WhatsApp:
   * pending / sent / failed / unconfirmed / skipped total) is an exact count(). The WhatsApp skip REASONS (capacity,
   * STOP, blocked, other) come from at most `limit` skipped messages in document-id order (deterministic); `partial`
   * is true exactly when the exact skipped total exceeds what was read — those reason figures are then lower bounds.
   */
  breakdown: SkipBreakdownCoverage
  generatedAt: string
}
export { SKIP_SCAN_LIMIT }

async function countWhere(notification: string, status: string): Promise<number> {
  const snap = await adminDb.collection(OUTBOX).where('audience.notification', '==', notification).where('status', '==', status).count().get()
  return snap.data().count
}

/** Platform-wide (Super Admin / operations). */
export async function getCancellationNoticeHealth(): Promise<CancellationNoticeHealth> {
  const fold = async (notification: string): Promise<NoticeCounts> => {
    const n = await Promise.all(STATUSES.map(s => countWhere(notification, s)))
    const [pending, sending, sent, failed, unconfirmed, skipped] = n
    return { total: n.reduce((a, b) => a + b, 0), pending: pending + sending, sent, failed, unconfirmed, skipped }
  }
  const [email, wa, skips] = await Promise.all([
    fold(CANCELLATION_EMAIL_NOTIFICATION),
    fold(CANCELLATION_WHATSAPP_NOTIFICATION),
    adminDb.collection(OUTBOX).where('audience.notification', '==', CANCELLATION_WHATSAPP_NOTIFICATION).where('status', '==', 'skipped')
      .select('status', 'skipReason').limit(SKIP_SCAN_LIMIT).get(),
  ])
  const split = tallyNotices(skips.docs.map(d => d.data()))
  const breakdown = skipBreakdownCoverage(skips.size, SKIP_SCAN_LIMIT, wa.skipped)
  return {
    email,
    whatsapp: { ...emptyWhatsAppNoticeCounts(), ...wa,
      skippedCapacity: split.skippedCapacity, skippedStop: split.skippedStop, blockedPlatform: split.blockedPlatform,
      blockedEvent: split.blockedEvent, blockedApproval: split.blockedApproval, notApplicable: split.notApplicable },
    capped: breakdown.partial,
    breakdown,
    generatedAt: new Date().toISOString(),
  }
}

export interface EventCancellationNoticeSummary {
  /** The cancellation the counts belong to (the event's CURRENT one); null when the event is not cancelled. */
  cancelledAtMs: number | null
  /** RD-E360-P5 — `restricted`: of the skipped ones, those a Super Admin's email restriction stopped (they can be resent) */
  email:    NoticeCounts & { restricted?: number }
  whatsapp: WhatsAppNoticeCounts
}

/** One event's CURRENT cancellation (organizer view — the caller has already proved ownership of `slug`). */
export async function getEventCancellationNoticeSummary(slug: string, cancelledAtMs: number | null): Promise<EventCancellationNoticeSummary> {
  if (cancelledAtMs === null) return { cancelledAtMs, email: emptyNoticeCounts(), whatsapp: emptyWhatsAppNoticeCounts() }
  const snap = await adminDb.collection(OUTBOX).where('audience.eventSlug', '==', slug)
    .select('audience.notification', 'audience.cancelledAtMs', 'status', 'skipReason').get()
  const rows = snap.docs.map(d => d.data() as { audience?: { notification?: unknown; cancelledAtMs?: unknown }; status?: unknown; skipReason?: unknown })
    .filter(r => r.audience?.cancelledAtMs === cancelledAtMs)
  const emailRows = rows.filter(r => r.audience?.notification === CANCELLATION_EMAIL_NOTIFICATION)
  const waRows = rows.filter(r => r.audience?.notification === CANCELLATION_WHATSAPP_NOTIFICATION)
  const e = tallyNotices(emailRows)
  return {
    cancelledAtMs,
    email: { total: e.total, pending: e.pending, sent: e.sent, failed: e.failed, unconfirmed: e.unconfirmed, skipped: e.skipped,
      restricted: emailRows.filter(r => r.status === 'skipped' && r.skipReason === restrictedSkipReason('email')).length },
    whatsapp: tallyNotices(waRows),
  }
}
