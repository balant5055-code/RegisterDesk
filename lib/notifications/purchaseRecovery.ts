// lib/notifications/purchaseRecovery.ts
// RD-SRCH-NTF WP2 · CP5 — recovery of service-purchase notifications (Revision 13). Server-only. NEVER sends email.
//
// ═══ WHAT IT DOES ══════════════════════════════════════════════════════════════
//   • RECONCILIATION walks paid licence orders by (paidAt, id) from RECONCILE_EPOCH up to now − 10 min and, for each,
//     writes only what is MISSING: S1 the organizer notice, S2 the Super Admin feed item, S3 the admin email (claim +
//     outbox message) — S3 only when purchaseState says the email is OWED (never attempted). A legacy claim that cannot
//     prove delivery gets a REVIEW MARKER and a review feed item instead: it is never re-sent.
//   • THE STALE-CLAIM SWEEP turns legacy `sending` claims older than 30 min into `interrupted` + a review marker.
//   • THE LEGACY FAILED-CLAIM PASS (one lap) classifies `failed` claims once — those created before RECONCILE_EPOCH,
//     and those created later for an order paid before it (outside reconciliation's walk).
//
// ═══ SAFETY (each rule is checked INSIDE the transaction that writes) ═════════
//   • Op leases with FENCES (notificationReplay/_state_purchaseReconcile, _state_staleClaimSweep): every effect, cursor
//     and counter write re-reads its state document and requires `fence == myFence`; cursor / counter writes also
//     require `cursor == expected`. A stale (abandoned, late) transaction from an older run can never commit.
//   • ORDER OWNERSHIP: order X belongs to the cursor path while notificationReplay/purchase_{X} is ABSENT and to the
//     replay path once it exists (created exactly once: by quarantine, or by a failed repair). Repair requires the
//     record absent; a completed record is kept as a 'done' tombstone for 30 days (lib/notifications/replay.ts).
//   • Every create targets a document read as ABSENT in the same transaction. The email is enqueued only when OWED.
//   • A unit is abandoned, never cancelled (recoveryScheduler.withUnitTimeout): each transaction throws on entry once
//     its signal is set. After an abandoned unit the op records a STUCK count (fenced); at 3 the order is quarantined to
//     the replay queue (reconciliation) or the claim is skipped for this lap (sweep / classification: sweepSkipFence).
//
// Query shapes need no composite index: a single-field range (paidAt) ordered by paidAt then document id, and
// single-field equalities (status) ordered by document id.

import { randomUUID } from 'crypto'
import { FieldPath, FieldValue, Timestamp, type Transaction } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { LICENSE_ORDERS_COLLECTION } from '@/lib/licensing/schema'
import {
  NOTIFICATION_REPLAY, REPLAY_MAX_ATTEMPTS, REPLAY_RETENTION_MS, ReplayUnitAbandonedError,
  classifyPurchaseAdminEmail, purchaseState, type PurchaseReviewReason, type PurchaseState, type UnitSignal,
} from './replay'
import {
  PURCHASE_NOTIFICATIONS, servicePurchaseContext, servicePurchaseNoticeInput, servicePurchaseFeedItem, servicePurchaseClaimDoc,
  type ServicePurchaseContext,
} from './servicePurchase'
import { servicePurchaseNoticeId, stageOrganizerNotice } from './organizerNotice'
import { ADMIN_NOTIFICATIONS, stageAdminNotification, type AdminNotificationInput } from './adminInbox'
import { outboxRef, stageOutboxMessage } from './outbox'
import { servicePurchaseAdminMessage, servicePurchaseAdminOutboxId } from './servicePurchaseAdminNotice'
import type { P1Op } from './recoveryScheduler'

/**
 * The FIXED historical coverage boundary of purchase recovery: 2026-11-23T00:00:00Z (chosen at CP5, approved).
 *   • Reconciliation walks orders paid AT or AFTER it; the legacy failed-claim pass (classifyLegacyFailedTxn) covers
 *     the legacy `failed` claims reconciliation cannot reach. Together they classify every such claim; orders paid
 *     before the epoch are otherwise never back-filled (a missing notice / feed item, or a never-claimed order, stays).
 *   • It is intentionally fixed and must NOT be moved forward casually (e.g. to a later commit or deploy date):
 *     every day it moves forward drops that day's paid orders from reconciliation for good. It must stay at or before
 *     the WP2 deployment. Moving it EARLIER widens late back-filling (an organizer notice or a first admin email can
 *     then arrive days after the purchase) — a deliberate decision, never a cleanup.
 */
export const RECONCILE_EPOCH = Timestamp.fromDate(new Date('2026-11-23T00:00:00Z'))
/** Orders paid in the last 10 minutes are left to the live path (and absorb clock skew); reached on a later run. */
export const RECONCILE_GRACE_MS   = 10 * 60_000
/** A legacy `sending` claim older than this belongs to a run that is no longer alive (platform limit ≤ 15 min). */
export const STALE_CLAIM_MS       = 30 * 60_000
export const OP_LEASE_MS          = 5 * 60_000
export const QUARANTINE_AFTER     = 3
export const RECOVERY_PAGE_SIZE   = 50

/**
 * RD-SRCH-NTF WP2 · CP5 (deployment transition) — the one-lap legacy failed-claim pass must not start while OLD code can
 * still be finishing a claim (an old run in flight at deploy moves its claim `sending` → `failed` with an unconditional
 * write, possibly after the lap passed it). The first sweep lease taken by the PRODUCTION deployment records
 * `legacyQuietAfter = now + LEGACY_QUIET_MS` once (write-if-absent, in the lease transaction); the pass runs only after
 * it, and the classification transaction re-checks it. Same platform bound the stale sweep already relies on.
 */
export const LEGACY_QUIET_MS = STALE_CLAIM_MS

/**
 * Only a production deployment (or the emulator) may arm the wait. There is ONE Firebase project: a preview or local
 * server running the cron against it while production still runs old code must never start the pass.
 */
export function legacyArmingAllowed(env: Record<string, string | undefined> = process.env): boolean {
  if (env.VERCEL_ENV === 'production') return true
  return !env.VERCEL_ENV && !!env.FIRESTORE_EMULATOR_HOST
}

/** Pure — whether this run arms the wait (and with what) and whether the pass may run. */
export function classificationGate(state: Rec, now: number, armingAllowed: boolean): { arm: Timestamp | null; active: boolean } {
  if (state.classificationComplete === true) return { arm: null, active: false }
  const quiet = state.legacyQuietAfter
  if (quiet instanceof Timestamp) return { arm: null, active: quiet.toMillis() <= now }
  return { arm: armingAllowed ? Timestamp.fromMillis(now + LEGACY_QUIET_MS) : null, active: false }
}
/** Cursor writes are batched (≤ 1 write / s per state document): every 10 items or 1 s, and at the end. */
const ADVANCE_EVERY_ITEMS = 10
const ADVANCE_EVERY_MS    = 1_000

export const RECONCILE_STATE_ID = '_state_purchaseReconcile'
export const SWEEP_STATE_ID     = '_state_staleClaimSweep'
export const purchaseReplayId   = (orderId: string) => `purchase_${orderId}`
export const purchaseReviewItemId = (orderId: string) => `purchase-review-${orderId}`

const stateRef  = (id: string) => adminDb.collection(NOTIFICATION_REPLAY).doc(id)
const claimRef  = (orderId: string) => adminDb.collection(PURCHASE_NOTIFICATIONS).doc(orderId)
const replayRef = (orderId: string) => adminDb.collection(NOTIFICATION_REPLAY).doc(purchaseReplayId(orderId))
const feedRef   = (id: string) => adminDb.collection(ADMIN_NOTIFICATIONS).doc(id)
const guard = (signal?: UnitSignal) => { if (signal?.abandoned) throw new ReplayUnitAbandonedError() }
type Rec = Record<string, unknown>

// ─── Op leases (fenced) ───────────────────────────────────────────────────────

export type OpLease = { acquired: true; fence: number; state: Rec } | { acquired: false }

/**
 * Takes an operation's lease: a live lease → not acquired; else fence + 1 and the state as it is now. `init` may add
 * fields in the SAME commit (computed from the state read here; used write-if-absent by the sweep's arming).
 */
export async function acquireOpLease(stateId: string, now = Date.now(), signal?: UnitSignal, init?: (state: Rec) => Rec | null): Promise<OpLease> {
  const ref = stateRef(stateId)
  return adminDb.runTransaction(async tx => {
    guard(signal)
    const s = await tx.get(ref)
    const d = (s.exists ? s.data() : {}) as Rec
    if (d.leaseUntil instanceof Timestamp && d.leaseUntil.toMillis() > now) return { acquired: false as const }
    const fence = (Number.isInteger(d.fence) ? (d.fence as number) : 0) + 1
    const extra = init?.(d) ?? {}
    tx.set(ref, { ...extra, fence, leaseUntil: Timestamp.fromMillis(now + OP_LEASE_MS), leaseId: randomUUID(), updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    return { acquired: true as const, fence, state: { ...d, ...extra } }
  })
}

/** Releases the lease only while the fence is still this run's. Never throws. */
export async function releaseOpLease(stateId: string, fence: number): Promise<'released' | 'not_ours'> {
  try {
    const ref = stateRef(stateId)
    return await adminDb.runTransaction(async tx => {
      const s = await tx.get(ref)
      if (!s.exists || s.get('fence') !== fence) return 'not_ours' as const
      tx.update(ref, { leaseUntil: FieldValue.delete(), leaseId: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })
      return 'released' as const
    })
  } catch {
    return 'not_ours'
  }
}

/** Reads the state document in `tx`; null unless its fence is still `fence`. */
async function fenced(tx: Transaction, stateId: string, fence: number): Promise<Rec | null> {
  const s = await tx.get(stateRef(stateId))
  return s.exists && s.get('fence') === fence ? (s.data() as Rec) : null
}

// ─── One order: reads + the missing effects (shared by repair and replay apply) ─

export interface PurchaseReads {
  orderId:   string
  ctx:       ServicePurchaseContext | null           // null ⇒ nothing owed (not paid / nothing bought / unreadable id)
  claim:     Rec | null
  feedItem:  boolean
  notice:    boolean
  adminOutbox: boolean
  reviewItem:  boolean
  state:     PurchaseState
}

/** Every read purchaseState needs, through `tx` (call before any write in that transaction). */
export async function readPurchase(tx: Transaction, orderId: string): Promise<PurchaseReads> {
  const c = await servicePurchaseContext(orderId, ref => tx.get(ref))
  const [claimS, itemS, noticeS, outS, reviewS] = [
    await tx.get(claimRef(orderId)),
    await tx.get(feedRef(`purchase-${orderId}`)),
    await tx.get(outboxRef(servicePurchaseNoticeId(orderId))),
    await tx.get(outboxRef(servicePurchaseAdminOutboxId(orderId))),
    await tx.get(feedRef(purchaseReviewItemId(orderId))),
  ]
  const ctx = c.kind === 'ok' ? c.ctx : null
  const claim = claimS.exists ? (claimS.data() as Rec) : null
  const state = purchaseState({
    order: c.kind, organizerUid: ctx?.uid || null, feedItemExists: itemS.exists, organizerNoticeExists: noticeS.exists,
    claim, adminOutboxExists: outS.exists, reviewItemExists: reviewS.exists,
  })
  return { orderId, ctx, claim, feedItem: itemS.exists, notice: noticeS.exists, adminOutbox: outS.exists, reviewItem: reviewS.exists, state }
}

const REVIEW_TEXT: Record<PurchaseReviewReason, string> = {
  no_admin_recipients:     'The old direct send had no Super Admin recipient (email disabled or nobody configured), so nobody may have been told.',
  legacy_failed_ambiguous: 'The old direct send recorded an admin email failure that cannot be told apart from an uncertain delivery.',
  legacy_sending:          'The old direct send started but never recorded an outcome.',
  interrupted:             'The old direct send was interrupted before it recorded an outcome.',
  legacy_unknown:          'The record of the old direct send is incomplete.',
}

/** The review feed item (ids and a reason only — no address, no error text). */
export function purchaseReviewFeedItem(orderId: string, reason: PurchaseReviewReason): AdminNotificationInput {
  return {
    dedupeId: purchaseReviewItemId(orderId), kind: 'service_purchase',
    title: `Purchase email needs review · order ${orderId}`,
    body: `${REVIEW_TEXT[reason]} It is never re-sent automatically: a Super Admin records the resolution (acknowledged, or re-sent manually outside RegisterDesk).`,
    href: '/admin/wallet-management?tab=reconciliation', metadata: { orderId, reason },   // the review panel
  }
}

const adminErrorCount = (claim: Rec | null) =>
  Array.isArray(claim?.errors) ? (claim!.errors as unknown[]).filter(e => typeof e === 'string' && e.startsWith('admin ')).length : 0

/**
 * The review marker on the claim (written once) and the review feed item (only while the review is open), plus any
 * `extra` claim fields — ONE update of the claim. Only call after every read of the transaction.
 */
function stageReview(tx: Transaction, orderId: string, claim: Rec, reviewItemExists: boolean, reason: PurchaseReviewReason, extra: Rec = {}): boolean {
  const existing = claim.review as { state?: unknown } | undefined
  const marked = !existing || typeof existing !== 'object'
  const patch: Rec = { ...extra }
  if (marked) patch.review = { state: 'needs_review', reason, detectedAt: FieldValue.serverTimestamp(), adminErrorCount: adminErrorCount(claim) }
  if (Object.keys(patch).length) tx.update(claimRef(orderId), patch)
  const open = marked || existing?.state === 'needs_review'
  if (!reviewItemExists && open) stageAdminNotification(tx, purchaseReviewFeedItem(orderId, reason))
  return marked
}

export interface PurchaseEffects { wrote: boolean; enqueued: boolean; reviewMarked: boolean; needsReview: boolean }

/** Writes ONLY what is missing for one order (after readPurchase in the same transaction). Never sends. */
export function stagePurchaseEffects(tx: Transaction, r: PurchaseReads, origin: 'reconcile' | 'replay'): PurchaseEffects {
  const out: PurchaseEffects = { wrote: false, enqueued: false, reviewMarked: false, needsReview: false }
  if (r.state.nothingOwed || !r.ctx) return out
  const ctx = r.ctx
  if (r.state.organizerNotice === 'missing' && ctx.uid) { stageOrganizerNotice(tx, servicePurchaseNoticeInput(ctx)); out.wrote = true }
  if (r.state.feedItem === 'missing') { stageAdminNotification(tx, servicePurchaseFeedItem(ctx)); out.wrote = true }
  const email = r.state.adminEmail
  if (email.state === 'owed') {
    if (!r.claim) tx.create(claimRef(r.orderId), servicePurchaseClaimDoc(r.orderId, { recoveredBy: origin, recoveredAt: FieldValue.serverTimestamp() }))
    if (!r.adminOutbox) { stageOutboxMessage(tx, servicePurchaseAdminMessage(r.orderId)); out.enqueued = true }
    out.wrote = true
  } else if (email.state === 'needs_review' && r.claim) {
    out.needsReview = true
    if (!r.state.reviewRecorded) {
      out.reviewMarked = stageReview(tx, r.orderId, r.claim, r.reviewItem, email.reason)
      out.wrote = true
    }
  }
  return out
}

/** A `service_purchase` replay record (the order now belongs to the replay path). */
function purchaseRecord(orderId: string, reason: string, now: number): Rec {
  const expiresAt = Timestamp.fromMillis(now + REPLAY_RETENTION_MS)
  return {
    kind: 'service_purchase', orderId, status: 'pending', attempts: 0, maxAttempts: REPLAY_MAX_ATTEMPTS, attemptToken: null,
    lastErrorCode: reason, reason, nextAttemptAt: Timestamp.fromMillis(now), createdAt: Timestamp.fromMillis(now), expiresAt,
  }
}

// ─── Reconciliation ────────────────────────────────────────────────────────────

/** A position in the (paidAt, id) walk. paidAt keeps Firestore's full precision (never rounded to ms). */
export interface OrderCursor { paidAt: Timestamp; id: string }
const cursorOf = (v: unknown): OrderCursor => {
  const c = v as { paidAt?: unknown; id?: unknown } | undefined
  return c && c.paidAt instanceof Timestamp && typeof c.id === 'string' ? { paidAt: c.paidAt, id: c.id } : { paidAt: RECONCILE_EPOCH, id: '' }
}
export function compareCursor(a: OrderCursor, b: OrderCursor): number {
  return a.paidAt.seconds - b.paidAt.seconds || a.paidAt.nanoseconds - b.paidAt.nanoseconds || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}
const sameCursor = (a: OrderCursor, b: OrderCursor) => compareCursor(a, b) === 0

export type RepairOutcome = 'repaired' | 'handled' | 'not_owed' | 'replay_owned' | 'fenced'

/** ONE fenced transaction per order: fence, replay-record ABSENT, purchaseState, then only the missing effects. */
export async function repairOrderTxn(orderId: string, fence: number, signal?: UnitSignal): Promise<RepairOutcome> {
  return adminDb.runTransaction(async tx => {
    guard(signal)
    if (!(await fenced(tx, RECONCILE_STATE_ID, fence))) return 'fenced' as const
    if ((await tx.get(replayRef(orderId))).exists) return 'replay_owned' as const
    const r = await readPurchase(tx, orderId)
    if (r.state.nothingOwed) return 'not_owed' as const
    return stagePurchaseEffects(tx, r, 'reconcile').wrote ? 'repaired' as const : 'handled' as const
  })
}

/** Fenced batched cursor advance: requires `cursor == expected`. A stuck count is cleared once the cursor passes it. */
export async function advanceReconcileCursorTxn(fence: number, expected: OrderCursor, next: OrderCursor, signal?: UnitSignal): Promise<'advanced' | 'aborted'> {
  return adminDb.runTransaction(async tx => {
    guard(signal)
    const st = await fenced(tx, RECONCILE_STATE_ID, fence)
    if (!st || !sameCursor(cursorOf(st.cursor), expected)) return 'aborted' as const
    const stuck = st.stuck as { at?: unknown } | null | undefined
    const passed = stuck && stuck.at ? compareCursor(next, cursorOf(stuck.at)) >= 0 : false
    tx.update(stateRef(RECONCILE_STATE_ID), { cursor: next, ...(passed ? { stuck: null } : {}), updatedAt: FieldValue.serverTimestamp() })
    return 'advanced' as const
  })
}

export type StuckOutcome = 'counted' | 'quarantined' | 'passed_handled' | 'aborted'

/**
 * After a unit at order X was abandoned (or failed): commits the work done before X (cursor = prev) and counts X.
 * At QUARANTINE_AFTER — or at once for a failed repair — X leaves the cursor path in the SAME commit: a replay record
 * (unless X is already handled) and cursor = X. Requires fence AND cursor == expected.
 */
export async function recordReconcileStuckTxn(a: {
  fence: number; expected: OrderCursor; prev: OrderCursor; at: OrderCursor; quarantineNow: boolean; now?: number; signal?: UnitSignal
}): Promise<StuckOutcome> {
  const now = a.now ?? Date.now()
  return adminDb.runTransaction(async tx => {
    guard(a.signal)
    const st = await fenced(tx, RECONCILE_STATE_ID, a.fence)
    if (!st || !sameCursor(cursorOf(st.cursor), a.expected)) return 'aborted' as const
    const prior = st.stuck as { at?: unknown; count?: unknown } | null | undefined
    const count = (prior && prior.at && sameCursor(cursorOf(prior.at), a.at) && typeof prior.count === 'number' ? prior.count : 0) + 1
    if (count < QUARANTINE_AFTER && !a.quarantineNow) {
      tx.update(stateRef(RECONCILE_STATE_ID), { cursor: a.prev, stuck: { at: a.at, count }, updatedAt: FieldValue.serverTimestamp() })
      return 'counted' as const
    }
    const rec = await tx.get(replayRef(a.at.id))
    const r = await readPurchase(tx, a.at.id)
    const handled = r.state.handled
    if (!handled && !rec.exists) tx.create(replayRef(a.at.id), purchaseRecord(a.at.id, a.quarantineNow ? 'repair_failed' : 'unit_timeout', now))
    tx.update(stateRef(RECONCILE_STATE_ID), { cursor: a.at, stuck: null, updatedAt: FieldValue.serverTimestamp() })
    return handled ? 'passed_handled' as const : 'quarantined' as const
  })
}

async function reconcilePage(after: OrderCursor, upper: Timestamp, limit = RECOVERY_PAGE_SIZE): Promise<OrderCursor[]> {
  let q = adminDb.collection(LICENSE_ORDERS_COLLECTION)
    .where('paidAt', '>=', after.paidAt).where('paidAt', '<=', upper)
    .orderBy('paidAt').orderBy(FieldPath.documentId())
  if (after.id) q = q.startAfter(after.paidAt, after.id)
  const snap = await q.limit(limit).get()
  return snap.docs.flatMap(d => (d.get('paidAt') instanceof Timestamp ? [{ paidAt: d.get('paidAt') as Timestamp, id: d.id }] : []))
}

/** Batching rule for cursor writes (shared). */
function advanceDue(sinceItems: number, lastAt: number): boolean {
  return sinceItems >= ADVANCE_EVERY_ITEMS || (sinceItems > 0 && Date.now() - lastAt >= ADVANCE_EVERY_MS)
}

/** Reconciliation as a P1 operation: each step is ONE unit (lease, page query, one order, or one cursor write). */
export function reconcileOp(now = Date.now()): P1Op & { outcomes: Record<string, number> } {
  const outcomes: Record<string, number> = {}
  const upper = Timestamp.fromMillis(now - RECONCILE_GRACE_MS)
  let fence = 0, acquired = false, lost = false, exhausted = false
  let committed: OrderCursor = { paidAt: RECONCILE_EPOCH, id: '' }
  let handled: OrderCursor = committed
  let queue: OrderCursor[] = [], idx = 0, current: OrderCursor | null = null
  let since = 0, lastAdvance = Date.now()
  const count = (k: string) => { outcomes[k] = (outcomes[k] ?? 0) + 1 }
  const advance = async (signal?: UnitSignal) => {
    const target = handled
    const r = await advanceReconcileCursorTxn(fence, committed, target, signal)
    if (r === 'aborted') { lost = true; return }
    committed = target; since = 0; lastAdvance = Date.now()
  }
  return {
    name: 'reconcile',
    outcomes,
    async step(signal) {
      if (lost) return 'done'
      if (!acquired) {
        const l = await acquireOpLease(RECONCILE_STATE_ID, now, signal)
        if (!l.acquired) { count('lease_busy'); return 'done' }
        acquired = true; fence = l.fence
        committed = handled = cursorOf(l.state.cursor)
        return 'more'
      }
      if (advanceDue(since, lastAdvance)) { await advance(signal); return lost ? 'done' : 'more' }
      if (idx >= queue.length) {
        if (exhausted) return 'done'
        queue = await reconcilePage(handled, upper); idx = 0
        if (queue.length < RECOVERY_PAGE_SIZE) exhausted = true
        return queue.length ? 'more' : 'done'
      }
      current = queue[idx]
      const o = await repairOrderTxn(current.id, fence, signal)
      if (o === 'fenced') { lost = true; current = null; return 'done' }
      count(o)
      handled = current; current = null; idx++; since++
      return 'more'
    },
    async onAbandon(reason, signal) {
      if (!acquired || lost || !current) return
      const r = await recordReconcileStuckTxn({ fence, expected: committed, prev: handled, at: current, quarantineNow: reason === 'error', signal })
      count(`stuck_${r}`)
    },
    async finish(signal) {
      if (!acquired || lost) return
      if (!sameCursor(committed, handled)) await advance(signal)
      if (!lost) await releaseOpLease(RECONCILE_STATE_ID, fence)
    },
  }
}

// ─── Stale-claim sweep + legacy failed-claim classification ───────────────────

type Pass = 'stale' | 'classify'
const CURSOR_FIELD: Record<Pass, string> = { stale: 'cursor', classify: 'classifyCursor' }
const STUCK_FIELD:  Record<Pass, string> = { stale: 'stuck', classify: 'classifyStuck' }
const SKIPPED_FIELD: Record<Pass, string> = { stale: 'stuckSkipped', classify: 'classifyStuckSkipped' }
const idCursor = (v: unknown) => (typeof v === 'string' ? v : '')

export type TransitionOutcome = 'interrupted' | 'not_eligible' | 'too_young' | 'fenced'

/**
 * A legacy `sending` claim older than STALE_CLAIM_MS → `interrupted` + review marker (reason 'interrupted') + review
 * feed item, in ONE fenced transaction. Re-checks the claim here: still `sending`, legacy (no schemaVersion), no
 * interruptedAt, and not skipped by THIS run (sweepSkipFence). Never sends.
 */
export async function transitionClaimTxn(claimId: string, fence: number, now = Date.now(), signal?: UnitSignal): Promise<TransitionOutcome> {
  return adminDb.runTransaction(async tx => {
    guard(signal)
    if (!(await fenced(tx, SWEEP_STATE_ID, fence))) return 'fenced' as const
    const c = await tx.get(claimRef(claimId))
    const item = await tx.get(feedRef(purchaseReviewItemId(claimId)))
    const d = (c.exists ? c.data() : null) as Rec | null
    if (!d || d.status !== 'sending' || d.schemaVersion !== undefined || d.interruptedAt !== undefined || d.sweepSkipFence === fence) return 'not_eligible' as const
    const created = d.createdAt instanceof Timestamp ? d.createdAt.toMillis() : null
    if (created === null || created > now - STALE_CLAIM_MS) return 'too_young' as const
    stageReview(tx, claimId, d, item.exists, 'interrupted', {
      status: 'interrupted', interruptedAt: FieldValue.serverTimestamp(), recipientStateUnknown: true, interruptedFence: fence,
    })
    return 'interrupted' as const
  })
}

export type ClassifyOutcome = 'classified_review' | 'classified_settled' | 'not_eligible' | 'not_quiet' | 'fenced'

/**
 * ONE legacy `failed` claim, classified once. The claim is RE-READ here (a stale query result is never trusted):
 * status 'failed', a createdAt timestamp, no schemaVersion, no reviewClassifiedAt, not skipped by this run — and the
 * claim is OUTSIDE reconciliation's reach, i.e. either
 *   • created before RECONCILE_EPOCH, or
 *   • created at/after it for an order PAID before it (a late legacy notification of an older order: reconciliation
 *     walks orders by paidAt from the epoch, so it never visits that order). The order is read and validated in THIS
 *     transaction: it must exist with a `paidAt` timestamp before the epoch.
 * A claim created at/after the epoch for an order paid at/after it is reconciliation's (purchaseState, same table).
 * Classification never sends: an uncertain claim gets the review marker + feed item, written once.
 */
export async function classifyLegacyFailedTxn(claimId: string, fence: number, signal?: UnitSignal, now = Date.now()): Promise<ClassifyOutcome> {
  return adminDb.runTransaction(async tx => {
    guard(signal)
    const st = await fenced(tx, SWEEP_STATE_ID, fence)
    if (!st) return 'fenced' as const
    // Deployment transition — never before the legacy-quiet time (re-checked here, not only by the scheduler).
    if (!(st.legacyQuietAfter instanceof Timestamp) || st.legacyQuietAfter.toMillis() > now) return 'not_quiet' as const
    const c = await tx.get(claimRef(claimId))
    const item = await tx.get(feedRef(purchaseReviewItemId(claimId)))
    const d = (c.exists ? c.data() : null) as Rec | null
    if (!d || d.status !== 'failed' || d.schemaVersion !== undefined || d.reviewClassifiedAt !== undefined || d.sweepSkipFence === fence) return 'not_eligible' as const
    if (!(d.createdAt instanceof Timestamp)) return 'not_eligible' as const
    const epochMs = RECONCILE_EPOCH.toMillis()
    if (d.createdAt.toMillis() >= epochMs) {
      // RD-SRCH-NTF WP2 · CP5 (coverage gap) — read BEFORE any write in this transaction.
      const o = await tx.get(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(claimId))
      const paidAt = o.exists ? o.get('paidAt') : undefined
      if (!(paidAt instanceof Timestamp) || paidAt.toMillis() >= epochMs) return 'not_eligible' as const
    }
    const e = classifyPurchaseAdminEmail(d, false)
    const stamp = { reviewClassifiedAt: FieldValue.serverTimestamp(), reviewClassifiedFence: fence }
    if (e.state === 'needs_review') { stageReview(tx, claimId, d, item.exists, e.reason, stamp); return 'classified_review' as const }
    tx.update(claimRef(claimId), stamp)
    return 'classified_settled' as const
  })
}

/** Fenced batched cursor advance for one pass; `complete` ends the one-lap classification for good. */
async function advanceSweepCursorTxn(pass: Pass, fence: number, expected: string, next: string, extra: Rec, signal?: UnitSignal): Promise<'advanced' | 'aborted'> {
  return adminDb.runTransaction(async tx => {
    guard(signal)
    const st = await fenced(tx, SWEEP_STATE_ID, fence)
    if (!st || idCursor(st[CURSOR_FIELD[pass]]) !== expected) return 'aborted' as const
    const stuck = st[STUCK_FIELD[pass]] as { id?: unknown } | null | undefined
    const passed = !!stuck && typeof stuck.id === 'string' && (next === '' || next >= stuck.id)
    tx.update(stateRef(SWEEP_STATE_ID), { [CURSOR_FIELD[pass]]: next, ...(passed ? { [STUCK_FIELD[pass]]: null } : {}), ...extra, updatedAt: FieldValue.serverTimestamp() })
    return 'advanced' as const
  })
}

/** Sweep / classification stuck counter. At QUARANTINE_AFTER the claim is skipped for this lap: sweepSkipFence = fence. */
export async function recordSweepStuckTxn(a: { pass: Pass; fence: number; expected: string; prev: string; at: string; signal?: UnitSignal }): Promise<'counted' | 'skipped' | 'aborted'> {
  return adminDb.runTransaction(async tx => {
    guard(a.signal)
    const st = await fenced(tx, SWEEP_STATE_ID, a.fence)
    if (!st || idCursor(st[CURSOR_FIELD[a.pass]]) !== a.expected) return 'aborted' as const
    const c = await tx.get(claimRef(a.at))
    const prior = st[STUCK_FIELD[a.pass]] as { id?: unknown; count?: unknown } | null | undefined
    const count = (prior && prior.id === a.at && typeof prior.count === 'number' ? prior.count : 0) + 1
    if (count < QUARANTINE_AFTER) {
      tx.update(stateRef(SWEEP_STATE_ID), { [CURSOR_FIELD[a.pass]]: a.prev, [STUCK_FIELD[a.pass]]: { id: a.at, count }, updatedAt: FieldValue.serverTimestamp() })
      return 'counted' as const
    }
    if (c.exists) tx.update(claimRef(a.at), { sweepSkipFence: a.fence })
    tx.update(stateRef(SWEEP_STATE_ID), {
      [CURSOR_FIELD[a.pass]]: a.at, [STUCK_FIELD[a.pass]]: null, [SKIPPED_FIELD[a.pass]]: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp(),
    })
    return 'skipped' as const
  })
}

async function claimPage(status: 'sending' | 'failed', after: string, limit = RECOVERY_PAGE_SIZE): Promise<string[]> {
  let q = adminDb.collection(PURCHASE_NOTIFICATIONS).where('status', '==', status).orderBy(FieldPath.documentId())
  if (after) q = q.startAfter(after)
  return (await q.limit(limit).get()).docs.map(d => d.id)
}

/**
 * The sweep as a P1 operation. While the one-lap legacy classification is incomplete, its units ALTERNATE with the
 * stale-claim units (half of the sweep's quota each). The stale pass wraps to the start after each full lap.
 */
export function sweepOp(now = Date.now()): P1Op & { outcomes: Record<string, number> } {
  const outcomes: Record<string, number> = {}
  const count = (k: string) => { outcomes[k] = (outcomes[k] ?? 0) + 1 }
  type PassState = { committed: string; handled: string; queue: string[]; idx: number; exhausted: boolean; since: number; lastAdvance: number; finished: boolean }
  const fresh = (c: string): PassState => ({ committed: c, handled: c, queue: [], idx: 0, exhausted: false, since: 0, lastAdvance: Date.now(), finished: false })
  let fence = 0, acquired = false, lost = false, classifyActive = false, turn: Pass = 'stale'
  const p: Record<Pass, PassState> = { stale: fresh(''), classify: fresh('') }
  let current: { pass: Pass; id: string } | null = null

  const advance = async (pass: Pass, signal?: UnitSignal) => {
    const s = p[pass]
    const lapEnd = s.finished                                   // the whole lap was handled
    const next = lapEnd && pass === 'stale' ? '' : s.handled
    const extra: Rec = lapEnd
      ? (pass === 'stale' ? { lapCompletedAt: FieldValue.serverTimestamp(), lapsCompleted: FieldValue.increment(1) } : { classificationComplete: true, classificationCompletedAt: FieldValue.serverTimestamp() })
      : {}
    const r = await advanceSweepCursorTxn(pass, fence, s.committed, next, extra, signal)
    if (r === 'aborted') { lost = true; return }
    s.committed = next; s.handled = next; s.since = 0; s.lastAdvance = Date.now()
    if (lapEnd) s.finished = false
    if (lapEnd && pass === 'classify') classifyActive = false
  }
  const unitFor = async (pass: Pass, signal: UnitSignal): Promise<'more' | 'idle'> => {
    const s = p[pass]
    if (advanceDue(s.since, s.lastAdvance) || s.finished) {
      if (s.finished || s.since > 0) { await advance(pass, signal); return 'more' }
    }
    if (s.idx >= s.queue.length) {
      if (s.exhausted) return 'idle'
      s.queue = await claimPage(pass === 'stale' ? 'sending' : 'failed', s.handled); s.idx = 0
      if (s.queue.length < RECOVERY_PAGE_SIZE) s.exhausted = true
      if (!s.queue.length) s.finished = true
      return 'more'
    }
    const id = s.queue[s.idx]
    current = { pass, id }
    const o = pass === 'stale' ? await transitionClaimTxn(id, fence, now, signal) : await classifyLegacyFailedTxn(id, fence, signal, now)
    current = null
    if (o === 'fenced') { lost = true; return 'idle' }
    count(`${pass}_${o}`)
    s.handled = id; s.idx++; s.since++
    if (s.exhausted && s.idx >= s.queue.length) s.finished = true
    return 'more'
  }
  return {
    name: 'sweep',
    outcomes,
    async step(signal) {
      if (lost) return 'done'
      if (!acquired) {
        const allowed = legacyArmingAllowed()
        const l = await acquireOpLease(SWEEP_STATE_ID, now, signal, s => {
          const g = classificationGate(s, now, allowed)
          return g.arm ? { legacyQuietAfter: g.arm } : null           // write-if-absent, in the lease commit
        })
        if (!l.acquired) { count('lease_busy'); return 'done' }
        acquired = true; fence = l.fence
        p.stale = fresh(idCursor(l.state.cursor))
        p.classify = fresh(idCursor(l.state.classifyCursor))
        classifyActive = classificationGate(l.state, now, allowed).active
        if (!classifyActive && l.state.classificationComplete !== true) count('classify_waiting')
        return 'more'
      }
      const order: Pass[] = classifyActive ? (turn === 'stale' ? ['stale', 'classify'] : ['classify', 'stale']) : ['stale']
      turn = turn === 'stale' ? 'classify' : 'stale'
      for (const pass of order) {
        if (pass === 'classify' && !classifyActive) continue
        if ((await unitFor(pass, signal)) === 'more') return lost ? 'done' : 'more'
        if (lost) return 'done'
      }
      return 'done'
    },
    async onAbandon(_reason, signal) {
      if (!acquired || lost || !current) return
      const s = p[current.pass]
      const r = await recordSweepStuckTxn({ pass: current.pass, fence, expected: s.committed, prev: s.handled, at: current.id, signal })
      count(`stuck_${current.pass}_${r}`)
    },
    async finish(signal) {
      if (!acquired || lost) return
      for (const pass of ['stale', 'classify'] as Pass[]) {
        const s = p[pass]
        if (s.finished || s.committed !== s.handled) await advance(pass, signal)
        if (lost) return
      }
      await releaseOpLease(SWEEP_STATE_ID, fence)
    },
  }
}

/** For the replay record's `service_purchase` apply (lib/notifications/replay.ts). */
export const purchaseReplayRefs = { claimRef, replayRef, feedRef }
