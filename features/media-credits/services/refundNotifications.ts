// MC-11 · Telling people a refund moved — SERVER ONLY.
//
// ═══ DURABLE, NEVER DETACHED (Phase 5C) ═════════════════════════════════════════
// These used to be `void notifyRefund*()` calls: a direct `notificationEngine.send(CUSTOM_EMAIL)` whose
// failure was logged and lost. They are now messages in the platform's durable notification OUTBOX
// (lib/notifications/outbox.ts — lease, per-recipient record, backoff, the ops-alerts cron drain, a
// definite 'failed' after the attempt cap, an 'unconfirmed' outcome never re-sent):
//
//   • requested / rejected / approved are STAGED IN THE SAME TRANSACTION as the refund transition they
//     announce (stageRefundNotice), so a notice exists if and only if that transition committed. The
//     transition's own status guard makes it happen once per refund, so the deterministic id is created
//     once — a replay returns before staging and stages nothing.
//   • paid follows `markSettled` (a single repository update this module does not touch): it is enqueued
//     right after (enqueueRefundNotice — a repeat of the id is a no-op) and re-enqueued whenever a replay
//     finds the refund already settled, so a crash between the two is recovered by the next replay.
//
// The money is still the record. Staging is a document write, never a send: delivery happens after the
// commit, outside every transaction, and its success or failure never touches the refund.
//
// ═══ SAME CHANNEL, SAME RECIPIENT, SAME WORDS ══════════════════════════════════
// Email to the ORGANIZER only (they bought the credits) — the outbox's organizer audience resolves the
// private account email (resolveOrganizerEmailIdentity), never the public support address. No WhatsApp,
// no attendee, no charge. No template exists for these events in the registry, so they use the outbox's
// generic layout (subject / heading / intro / facts) — delivered through the same
// `notificationEngine.send(CUSTOM_EMAIL)` path, with the wording of the former emails.

import { FieldPath, FieldValue, Timestamp, type Transaction, type WriteBatch } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import {
  enqueueOutboxMessage, scheduleOutboxDelivery, stageOutboxMessage, type OutboxMessageInput,
} from '@/lib/notifications/outbox'
import { MEDIA_CREDIT_REFUNDS } from '@/features/media-credits/types'

const rupees = (paise: number) =>
  `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const num = (n: number) => n.toLocaleString('en-IN')

/** The organizer's Media Credits page (where refunds are requested and their status shown). */
export const MEDIA_CREDITS_PATH = '/dashboard/media-studio/credits'

export type RefundNoticeKind = 'requested' | 'approved' | 'rejected' | 'paid'

/** One notice per refund per transition — the outbox id IS the idempotency key. */
export const refundNoticeId = (kind: RefundNoticeKind, refundId: string) =>
  `mc_refund_${kind}_${String(refundId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)}`

export interface RefundNotice {
  organizerUid:      string
  credits:           number
  refundAmountPaise: number
  purchaseId:        string
}

type Extra = { note?: string | null; gatewayRefundId?: string | null }

/** Pure: the outbox message for one refund transition (the former emails' wording). */
export function refundNoticeMessage(kind: RefundNoticeKind, refundId: string, n: RefundNotice & Extra): OutboxMessageInput {
  const amount = rupees(n.refundAmountPaise), credits = `${num(n.credits)} Media Credits`
  const copy = {
    // The request landed in the queue. Nothing has moved yet, and the copy says so.
    requested: {
      subject: 'Your Media Credits refund request', heading: 'Refund request received',
      intro: `We have received your request to refund ${credits}. If it is approved you will receive ${amount} back to your original payment method. ` +
        'Your credits remain available until the request is approved. Using them will make the refund ineligible. We will email you once it has been reviewed.',
      facts: [{ label: 'Credits', value: num(n.credits) }, { label: 'Refund amount', value: amount }],
    },
    // Approved: the credits are gone from the wallet, the money is on its way.
    approved: {
      subject: 'Your Media Credits refund was approved', heading: 'Refund approved',
      intro: `Your refund of ${amount} has been approved. ${num(n.credits)} credits have been removed from your balance. ` +
        'The money is being returned to your original payment method and usually appears within 5–7 working days.',
      facts: [{ label: 'Credits removed', value: num(n.credits) }, { label: 'Refund amount', value: amount }],
    },
    // Rejected: nothing moved. The credits are still theirs, and the copy leads with that.
    rejected: {
      subject: 'Your Media Credits refund request', heading: 'Refund request declined',
      intro: `We were not able to approve this refund request. Your ${num(n.credits)} credits remain in your balance and are still available to use. ` +
        'Reply to this email if you would like us to take another look.',
      facts: [{ label: 'Credits', value: num(n.credits) }, ...(n.note ? [{ label: 'Reason', value: n.note }] : [])],
    },
    // Settled: the gateway confirmed the payout.
    paid: {
      subject: 'Your Media Credits refund has been paid', heading: 'Refund paid',
      intro: `${amount} has been returned to your original payment method. It usually takes 5–7 working days to show on your statement.`,
      facts: [{ label: 'Refund amount', value: amount },
        ...(n.gatewayRefundId ? [{ label: 'Reference (appears on your card statement)', value: n.gatewayRefundId }] : [])],
    },
  }[kind]
  return {
    id: refundNoticeId(kind, refundId),
    audience: { kind: 'organizer', organizerUid: n.organizerUid },
    ...copy,
    path: MEDIA_CREDITS_PATH, ctaLabel: 'View Media Credits',
  }
}

/**
 * Stages the notice in the caller's transaction (write-only, no reads — call it after the transaction's
 * reads). Only on the branch that performs the transition, so its id is created exactly once.
 */
export async function stageRefundNotice(w: Transaction | WriteBatch, kind: RefundNoticeKind, refundId: string, n: RefundNotice & Extra): Promise<void> {
  stageOutboxMessage(w, refundNoticeMessage(kind, refundId, n))
}

/** After the commit: deliver now (the outbox's own after()-scheduler); the ops-alerts cron is the backstop. Never throws. */
export function deliverRefundNotices(...ids: string[]): void {
  if (ids.length === 0) return
  try { scheduleOutboxDelivery(...ids) } catch { /* the cron drain delivers it */ }
}

/**
 * Outside a transaction (the paid notice): creates the message once — a repeat is 'duplicate' — and schedules
 * its delivery. Never throws: a notice must never fail or repeat the money movement it announces.
 */
export async function enqueueRefundNotice(kind: RefundNoticeKind, refundId: string, n: RefundNotice & Extra): Promise<'queued' | 'duplicate' | 'failed'> {
  try {
    const m = refundNoticeMessage(kind, refundId, n)
    const r = await enqueueOutboxMessage(m)
    if (r === 'queued') deliverRefundNotices(m.id)
    if (r === 'failed') console.error('[media-credits/refund-notify] enqueue failed — retried on the next replay of this refund', { id: m.id })
    return r
  } catch (err) {
    console.error('[media-credits/refund-notify] enqueue failed:', err)
    return 'failed'
  }
}

// ═══ Phase 5C.1 · RECOVERY OF A MISSING PAID NOTICE ════════════════════════════════════════════════
// settleApprovedRefund enqueues the paid notice right AFTER markSettled. A process that dies between the two leaves a
// settled refund with no notice, and nothing replays a settled refund on its own. This scheduled pass closes that
// window. It is NOTIFICATION-ONLY: it reads refunds and outbox documents and creates a missing notice — it never calls
// the gateway, never writes a refund, wallet, ledger or claim, and never re-runs markSettled. Its only own writes are
// the notice (create-only) and its state document below.
//
//   • Which refunds: status 'settled' with `settledAt` inside the recovery window — `settledAt` is null until
//     markSettled sets it, so the range query sees settled refunds only.
//   • Which are missing: one batched read of their `mc_refund_paid_<refundId>` documents per page.
//   • Creating it: enqueueRefundNotice — a CREATE that is 'duplicate' if the document exists, so a notice that already
//     exists (pending, sending, failed-and-awaiting-retry, sent) is never recreated or reset, and a settlement replay
//     or a concurrent run yields exactly one notice.
//   • Never the past: refunds settled before the FIRST run of this pass were notified by the former direct email (no
//     outbox document exists for them by design). That first run records its time once (state.since) and the window
//     never reaches before it — no organizer is emailed twice about an old refund.
//
// ═══ Phase 5C.2 · RESUMABLE — no record is starved ════════════════════════════════════════════════
// A run reads at most PAID_NOTICE_RECOVERY_MAX_PAGES pages of PAID_NOTICE_RECOVERY_PAGE. Restarting from the newest on
// every run (5C.1) could leave a window of more than 500 settled refunds with its oldest never reached. Now:
//   • ORDER: settledAt DESC, then document id DESC — a total order, so refunds settled at the SAME instant are neither
//     skipped nor repeated. The cursor stores the exact settledAt Timestamp (never rounded) and the id.
//   • BACKLOG: a durable cursor in the state document (`cursor`, `cycle`) — each run resumes the scan right after it.
//     When the scan reaches the end of the window the cycle completes: cycle + 1, cursor cleared, the next cycle
//     starts again from the newest.
//   • HEAD: while a backlog is in progress, every run FIRST re-reads the newest page (one page of the budget), so a
//     refund settled during a long backlog is reached on the next run instead of waiting for the cycle to come round.
//   • SAFE ADVANCE: the cursor only moves past records that were fully handled. A transient enqueue failure, or a page
//     whose read fails, stops the run AT the last handled record — the next run resumes with the record that failed.
//     (A refund record that can never be notified — no organizer, no amount — is reported and passed, not retried.)
//   • CONCURRENT RUNS: the cursor is committed by compare-and-set in a transaction — only within the same cycle, and
//     only FORWARD (to an older position). A slower run can never move it back, nor resurrect a completed cycle.

/** Look back at most this far (the crash window is seconds; the pass runs every 10 minutes). */
export const PAID_NOTICE_RECOVERY_LOOKBACK_MS = 30 * 24 * 60 * 60_000
export const PAID_NOTICE_RECOVERY_PAGE = 100
export const PAID_NOTICE_RECOVERY_MAX_PAGES = 5
/** The one state document of this pass: the first-run anchor (`since`) and the backlog cursor (`cursor`, `cycle`). */
export const PAID_NOTICE_RECOVERY_STATE = { collection: 'notificationRecovery', doc: 'mediaCreditRefundPaid' } as const

/** A position in the scan order: the exact settledAt and the refund id (the tie-break). */
export interface RecoveryCursor { settledAt: Timestamp; id: string }

export interface PaidNoticeRecoveryReport {
  scanned: number; existing: number; enqueued: number; duplicates: number; failed: number; pages: number
  /** Pages spent re-reading the newest refunds before resuming the backlog (0 or 1). */
  headPages: number
  /** true when this run reached the end of the window (the cycle completed; the next one starts from the newest). */
  complete: boolean
  /** true when a transient failure stopped the run before its budget (the cursor stays on the unhandled record). */
  stoppedOnFailure: boolean
  /** The cycle this run worked in, and whether its cursor commit was applied (false: a concurrent run was ahead). */
  cycle: number
  cursorAdvanced: boolean
  /** Batch 7.1 (M-7) — the caller's deadline stopped the run before its page budget (the cursor stays on the last record
   *  fully handled; the next run resumes there). */
  stoppedByDeadline?: boolean
}

const stateRef = () => adminDb.collection(PAID_NOTICE_RECOVERY_STATE.collection).doc(PAID_NOTICE_RECOVERY_STATE.doc)

/** Pure: does position a come strictly AFTER position b in the scan order (settledAt DESC, id DESC)? */
export function isAfterInScan(a: RecoveryCursor, b: RecoveryCursor): boolean {
  if (a.settledAt.seconds !== b.settledAt.seconds) return a.settledAt.seconds < b.settledAt.seconds
  if (a.settledAt.nanoseconds !== b.settledAt.nanoseconds) return a.settledAt.nanoseconds < b.settledAt.nanoseconds
  return a.id < b.id      // document ids order byte-wise (refund ids are ASCII), as Firestore orders them
}

async function readState(now: number): Promise<{ since: number; cursor: RecoveryCursor | null; cycle: number }> {
  const ref = stateRef()
  try {
    await ref.create({ since: Timestamp.fromMillis(now), cursor: null, cycle: 0, createdAt: FieldValue.serverTimestamp() })
  } catch (err) {
    const e = err as { code?: number; message?: string }
    if (!(e.code === 6 || /already exists/i.test(e.message ?? ''))) throw err
  }
  const snap = await ref.get()
  const since = snap.get('since') as Timestamp | undefined
  const c = snap.get('cursor') as { settledAt?: unknown; id?: unknown } | null | undefined
  const cursor = c && c.settledAt instanceof Timestamp && typeof c.id === 'string' ? { settledAt: c.settledAt, id: c.id } : null
  const cycle = typeof snap.get('cycle') === 'number' ? snap.get('cycle') as number : 0
  return { since: since ? since.toMillis() : now, cursor, cycle }
}

/**
 * Compare-and-set of the backlog position: applied only in the same cycle, and only when it moves the cursor forward
 * (or completes the cycle). Returns whether it was applied.
 */
async function commitCursor(startCycle: number, next: { kind: 'advance'; cursor: RecoveryCursor } | { kind: 'complete' }): Promise<boolean> {
  return adminDb.runTransaction(async txn => {
    const snap = await txn.get(stateRef())
    const cycle = typeof snap.get('cycle') === 'number' ? snap.get('cycle') as number : 0
    if (cycle !== startCycle) return false                                     // another run completed this cycle
    if (next.kind === 'complete') {
      txn.update(stateRef(), { cursor: null, cycle: cycle + 1, lastCycleCompletedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() })
      return true
    }
    const c = snap.get('cursor') as { settledAt?: unknown; id?: unknown } | null | undefined
    const stored = c && c.settledAt instanceof Timestamp && typeof c.id === 'string' ? { settledAt: c.settledAt, id: c.id } : null
    if (stored && !isAfterInScan(next.cursor, stored)) return false            // never backwards
    txn.update(stateRef(), { cursor: { settledAt: next.cursor.settledAt, id: next.cursor.id }, updatedAt: FieldValue.serverTimestamp() })
    return true
  })
}

type PageDoc = FirebaseFirestore.QueryDocumentSnapshot

function pageQuery(from: number, pageSize: number, after: RecoveryCursor | null) {
  let q = adminDb.collection(MEDIA_CREDIT_REFUNDS)
    .where('settledAt', '>=', Timestamp.fromMillis(from))
    .orderBy('settledAt', 'desc').orderBy(FieldPath.documentId(), 'desc')
    .limit(pageSize)
  if (after) q = q.startAfter(after.settledAt, after.id)
  return q
}

/**
 * Handles one page in order. Returns the position of the last record FULLY handled (notice present, created, or a
 * permanently un-notifiable record passed) and whether it stopped on a transient failure.
 */
async function handlePage(docs: PageDoc[], out: PaidNoticeRecoveryReport, deadlineAtMs: number | null = null): Promise<{ last: RecoveryCursor | null; stopped: boolean }> {
  let last: RecoveryCursor | null = null
  if (docs.length === 0) return { last, stopped: false }
  const boxes = await adminDb.getAll(...docs.map(d => adminDb.collection('notificationOutbox').doc(refundNoticeId('paid', d.id))))
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i]
    const pos = { settledAt: d.get('settledAt') as Timestamp, id: d.id }
    if (d.get('status') !== 'settled') { last = pos; continue }                // defensive: not a settled refund
    if (boxes[i].exists) { out.scanned++; out.existing++; last = pos; continue }
    // Batch 7.1 (M-7) — no enqueue is STARTED at or past the deadline: stop AT the last record fully handled (the cursor
    // stays before this one; the next run resumes with it — nothing is skipped)
    if (deadlineAtMs != null && Date.now() >= deadlineAtMs) { out.stoppedByDeadline = true; return { last, stopped: true } }
    out.scanned++
    const r = d.data() as { organizerUid?: unknown; credits?: unknown; refundAmountPaise?: unknown; purchaseId?: unknown; gatewayRefundId?: unknown }
    if (typeof r.organizerUid !== 'string' || !r.organizerUid || typeof r.refundAmountPaise !== 'number') {
      out.failed++; last = pos; continue                                       // permanent: reported, not retried forever
    }
    const res = await enqueueRefundNotice('paid', d.id, {
      organizerUid: r.organizerUid, credits: typeof r.credits === 'number' ? r.credits : 0, refundAmountPaise: r.refundAmountPaise,
      purchaseId: typeof r.purchaseId === 'string' ? r.purchaseId : '', gatewayRefundId: typeof r.gatewayRefundId === 'string' ? r.gatewayRefundId : null,
    })
    if (res === 'failed') { out.failed++; return { last, stopped: true } }    // transient: resume HERE next run
    if (res === 'queued') out.enqueued++
    else out.duplicates++
    last = pos
  }
  return { last, stopped: false }
}

/**
 * Creates the paid notice of every settled refund in the window that has none — resumably (see the header). Bounded
 * (pages × page size per run), idempotent, never throws per refund. Logs counts only — no addresses.
 */
export async function recoverMissingPaidNotices(opts: { now?: number; pageSize?: number; maxPages?: number; deadlineAtMs?: number | null } = {}): Promise<PaidNoticeRecoveryReport> {
  // Batch 7.1 (M-7) — an elapsed-time deadline (the cron's share for this pass): checked before each page and before
  // each enqueue; at it the run stops at the last record fully handled and commits that position as usual
  const deadlineAtMs = opts.deadlineAtMs ?? null
  const pastDeadline = () => deadlineAtMs != null && Date.now() >= deadlineAtMs
  const now = opts.now ?? Date.now()
  const pageSize = opts.pageSize ?? PAID_NOTICE_RECOVERY_PAGE
  const maxPages = opts.maxPages ?? PAID_NOTICE_RECOVERY_MAX_PAGES
  const state = await readState(now)
  const out: PaidNoticeRecoveryReport = {
    scanned: 0, existing: 0, enqueued: 0, duplicates: 0, failed: 0, pages: 0, headPages: 0,
    complete: false, stoppedOnFailure: false, cycle: state.cycle, cursorAdvanced: false,
  }
  const from = Math.max(state.since, now - PAID_NOTICE_RECOVERY_LOOKBACK_MS)

  // HEAD — a backlog is in progress: the newest page first, so new settlements are never starved behind it.
  // (Its outcome never moves the cursor; a failure here is retried by the next run's head page.)
  if (state.cursor && maxPages > 1 && !pastDeadline()) {
    try {
      const head = await pageQuery(from, pageSize, null).get()
      out.pages++; out.headPages++
      await handlePage(head.docs, out, deadlineAtMs)
    } catch (err) {
      console.error('[media-credits/refund-notify] paid-notice recovery head page failed:', err instanceof Error ? err.message : err)
    }
  }

  // BACKLOG — resume right after the durable cursor.
  let cursor = state.cursor
  let advancedTo: RecoveryCursor | null = null
  while (out.pages < maxPages) {
    if (pastDeadline()) { out.stoppedByDeadline = true; break }
    let docs: PageDoc[]
    try {
      docs = (await pageQuery(from, pageSize, cursor).get()).docs
    } catch (err) {
      console.error('[media-credits/refund-notify] paid-notice recovery page failed:', err instanceof Error ? err.message : err)
      out.stoppedOnFailure = true
      break
    }
    out.pages++
    const { last, stopped } = await handlePage(docs, out, deadlineAtMs)
    if (last) { cursor = last; advancedTo = last }
    if (stopped) { if (!out.stoppedByDeadline) out.stoppedOnFailure = true; break }
    if (docs.length < pageSize) { out.complete = true; break }
  }

  if (out.complete) out.cursorAdvanced = await commitCursor(state.cycle, { kind: 'complete' })
  else if (advancedTo) out.cursorAdvanced = await commitCursor(state.cycle, { kind: 'advance', cursor: advancedTo })

  if (out.enqueued || out.failed || out.complete) console.info('[media-credits/refund-notify] paid-notice recovery', JSON.stringify(out))
  return out
}
