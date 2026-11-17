// R-E · the registration's gateway-refund MIRROR reconciled from the AUTHORITATIVE tally. Server-only.
//
// paymentIntents/{orderId}.gatewayRefundsPaise — a map keyed by the Razorpay refund id, written ONLY with gateway
// evidence of a PROCESSED refund (accumulatePaymentRefund: the refund.processed webhook; finalizePendingRegistrationRefund
// / planFullRefundCount: the route's processed full refund; recordRefundFailure removes an entry that later failed) —
// is the authority. registrations/{intent.registrationId}.gatewayRefundedPaise MIRRORS its sum (gateway refunds only:
// manual refunds live in manualRefundsPaise / manualRefunds and are never in either). Every writer updates both in one
// transaction — but the mirror can still be wrong:
//   • MISSING / LOWER: refunds counted before the mirror existed (pre P1-B), or while the registration document was
//     absent (the counter never creates it);
//   • HIGHER: the full-refund transition wrote `countedOthers + amount` while the intent was NOT counted — before R-A
//     (counted only by a webhook that may never have arrived) and still when a manual refund on the payment makes
//     planFullRefundCount decline to count it.
//
// This pass recomputes the mirror from the authority and repairs it ONLY UPWARD and ONLY with complete evidence:
//   • every counted refund id has its registrationRefunds record: a GATEWAY refund (never origin 'manual'), not
//     failed, of THIS payment (and, when attributed, THIS registration), of exactly the counted amount;
//   • the tally is a well-formed map of positive integers, within the charge; the registration is the intent's and
//     resolves to THIS order.
// The repair writes ONE field (gatewayRefundedPaise, plus updatedAt) in a transaction that re-reads the intent, the
// registration and the records — a webhook counting concurrently serializes with it on the same documents, and the
// value written is the recomputed sum, never an increment. It never touches the tally, a refund operation, a record,
// the registration's status / refundAmount / manual refunds, or a settlement or its hold.
// A mirror HIGHER than the authority is never lowered (it may hold a real refund whose count was lost): review.
// Anything contradictory or incomplete is never guessed: review (report only) — the value is left as it is.
//
// Bounded and fair: two cursor-paged sweeps (stable order, persisted cursors, wrap-around) — every refund record (by
// id) finds the payments that HAVE refunds; every registration with a non-zero mirror (by value, then id) finds
// mirrors without authority. ≤ maxTargets payments a run, within the R-B budget; a payment not reached keeps its place
// (the cursor only moves past what was handled), so deferred work is the next run's first.

import { FieldPath, FieldValue, type DocumentData, type DocumentSnapshot, type QueryDocumentSnapshot } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { resolveRegistrationOrderId } from '@/lib/registrations/paymentIdentifiers'
import { REGISTRATION_REFUNDS_COLLECTION } from '@/lib/refunds/registrationRefunds'
import { usableDocId } from '@/lib/settlements/releaseBreakdown'

export const MIRROR_CHECKS_COLLECTION = 'refundMirrorChecks'
export const MIRROR_STATE_DOC = 'refundMirrorState/cursor'
export const MIRROR_PAGE_SIZE = 100
export const MIRROR_MAX_TARGETS = 100
/** never START a payment's reconciliation with less than this left of the budget */
export const MIRROR_MIN_TARGET_MS = 500
export const MIRROR_BUDGET_MS = 8_000
/** a tally with more refunds than this is not verified automatically (review) */
export const MIRROR_MAX_REFUNDS = 50

const ACCEPTED_RECORD_STATUSES = new Set(['processed', 'linked', 'recorded'])

const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

export interface MirrorRecord { status?: unknown; origin?: unknown; gatewayPaymentId?: unknown; gatewayOrderId?: unknown; registrationId?: unknown; amountPaise?: unknown }
export interface MirrorInput {
  orderId: string
  intent: { amount?: unknown; paymentId?: unknown; registrationId?: unknown; gatewayRefundsPaise?: unknown; manualRefundsPaise?: unknown } | null
  registration: { paymentStatus?: unknown; gatewayRefundedPaise?: unknown; paymentOrderId?: unknown; razorpayOrderId?: unknown } | null
  /** the registrationRefunds record of every counted refund id (null = no record) */
  records: ReadonlyMap<string, MirrorRecord | null>
}

export type MirrorReason =
  | 'no_payment_intent' | 'no_refunds'
  | 'malformed_tally' | 'too_many_refunds' | 'intent_without_registration' | 'registration_missing' | 'linkage_mismatch'
  | 'tally_exceeds_charge' | 'charge_unknown' | 'malformed_mirror' | 'mirror_exceeds_tally' | 'refunded_without_tally'
  | 'counted_refund_unrecorded' | 'counted_refund_manual' | 'counted_refund_failed' | 'counted_refund_not_processed'
  | 'refund_payment_mismatch' | 'refund_registration_mismatch' | 'refund_amount_mismatch'

export type MirrorDecision =
  | { action: 'consistent'; totalPaise: number }
  | { action: 'repair'; totalPaise: number; fromPaise: number | null }
  | { action: 'review'; reason: MirrorReason; totalPaise: number | null }
  | { action: 'skip'; reason: MirrorReason }

/** PURE — what the authority allows for ONE payment's registration mirror (see the block comment above). */
export function decideRefundMirror(input: MirrorInput): MirrorDecision {
  const { intent, registration: reg } = input
  if (!intent) return { action: 'skip', reason: 'no_payment_intent' }
  const raw = intent.gatewayRefundsPaise
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) return { action: 'review', reason: 'malformed_tally', totalPaise: null }
  const entries = Object.entries((raw ?? {}) as Record<string, unknown>)
  if (entries.some(([id, v]) => !id || !posInt(v))) return { action: 'review', reason: 'malformed_tally', totalPaise: null }
  if (entries.length > MIRROR_MAX_REFUNDS) return { action: 'review', reason: 'too_many_refunds', totalPaise: null }
  const total = entries.reduce((t, [, v]) => t + (v as number), 0)

  const regId = str(intent.registrationId)
  if (!regId) return total > 0 ? { action: 'review', reason: 'intent_without_registration', totalPaise: total } : { action: 'skip', reason: 'no_refunds' }
  if (!reg) return total > 0 ? { action: 'review', reason: 'registration_missing', totalPaise: total } : { action: 'skip', reason: 'no_refunds' }
  const regOrder = resolveRegistrationOrderId(reg as Parameters<typeof resolveRegistrationOrderId>[0])
  if (regOrder && regOrder !== input.orderId) return { action: 'review', reason: 'linkage_mismatch', totalPaise: total }

  const m = reg.gatewayRefundedPaise
  if (m !== undefined && m !== null && !(typeof m === 'number' && Number.isSafeInteger(m) && m >= 0)) return { action: 'review', reason: 'malformed_mirror', totalPaise: total }
  const mirror = typeof m === 'number' ? m : null

  if (total > 0) {
    if (!posInt(intent.amount)) return { action: 'review', reason: 'charge_unknown', totalPaise: total }
    if (total > intent.amount) return { action: 'review', reason: 'tally_exceeds_charge', totalPaise: total }
  }
  // a full refund the registration records with NOTHING counted on the authority (a lost pre-R-A count): never guessed
  const manual = !!intent.manualRefundsPaise && typeof intent.manualRefundsPaise === 'object' && Object.keys(intent.manualRefundsPaise).length > 0
  if (total === 0 && reg.paymentStatus === 'refunded' && !manual && (mirror ?? 0) === 0) return { action: 'review', reason: 'refunded_without_tally', totalPaise: 0 }
  if ((mirror ?? 0) === total) return { action: 'consistent', totalPaise: total }
  // never LOWERED: the mirror may hold a real refund whose count on the authority was lost
  if (mirror !== null && mirror > total) return { action: 'review', reason: 'mirror_exceeds_tally', totalPaise: total }

  // raising the mirror needs complete, consistent evidence for EVERY counted refund
  const paymentId = str(intent.paymentId)
  for (const [refundId, amount] of entries) {
    const rec = input.records.get(refundId) ?? null
    if (!rec) return { action: 'review', reason: 'counted_refund_unrecorded', totalPaise: total }
    if (rec.origin === 'manual') return { action: 'review', reason: 'counted_refund_manual', totalPaise: total }
    if (rec.status === 'failed') return { action: 'review', reason: 'counted_refund_failed', totalPaise: total }
    if (typeof rec.status !== 'string' || !ACCEPTED_RECORD_STATUSES.has(rec.status)) return { action: 'review', reason: 'counted_refund_not_processed', totalPaise: total }
    if (!paymentId || rec.gatewayPaymentId !== paymentId || (str(rec.gatewayOrderId) && rec.gatewayOrderId !== input.orderId)) return { action: 'review', reason: 'refund_payment_mismatch', totalPaise: total }
    if (str(rec.registrationId) && rec.registrationId !== regId) return { action: 'review', reason: 'refund_registration_mismatch', totalPaise: total }
    if (rec.amountPaise !== amount) return { action: 'review', reason: 'refund_amount_mismatch', totalPaise: total }
  }
  return { action: 'repair', totalPaise: total, fromPaise: mirror }
}

export type MirrorOutcome = 'repaired' | 'consistent' | 'review' | 'skipped'

const ORDER_ID_RE = /^[A-Za-z0-9_-]{1,120}$/

/**
 * Reconcile ONE payment in ONE transaction: re-read the intent, its registration, the counted refunds' records and the
 * check record; repair the mirror (one field) or record the review / skip. Writes nothing when consistent (except to
 * close a review that resolved itself) and nothing when the same review / skip is already recorded.
 */
export async function reconcileRefundMirror(orderId: string, nowMs = Date.now()): Promise<{ outcome: MirrorOutcome; reason: MirrorReason | null }> {
  if (!ORDER_ID_RE.test(orderId)) return { outcome: 'skipped', reason: 'no_payment_intent' }
  const intentRef = adminDb.collection('paymentIntents').doc(orderId)
  const checkRef = adminDb.collection(MIRROR_CHECKS_COLLECTION).doc(orderId)
  return adminDb.runTransaction(async tx => {
    const [intentSnap, checkSnap] = await Promise.all([tx.get(intentRef), tx.get(checkRef)])
    const intent = intentSnap.exists ? intentSnap.data() as MirrorInput['intent'] & DocumentData : null
    const regId = str(intent?.registrationId)
    const regRef = regId ? adminDb.collection('registrations').doc(regId) : null
    const regSnap = regRef ? await tx.get(regRef) : null
    const reg = regSnap?.exists ? regSnap.data() as MirrorInput['registration'] & DocumentData : null
    const raw = intent?.gatewayRefundsPaise
    const ids = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.keys(raw as object).filter(Boolean).slice(0, MIRROR_MAX_REFUNDS) : []
    const recSnaps: DocumentSnapshot[] = ids.length ? await tx.getAll(...ids.map(id => adminDb.collection(REGISTRATION_REFUNDS_COLLECTION).doc(id))) : []
    const records = new Map<string, MirrorRecord | null>(ids.map((id, i) => [id, recSnaps[i]?.exists ? recSnaps[i].data() as MirrorRecord : null]))
    const d = decideRefundMirror({ orderId, intent, registration: reg, records })
    const prev = checkSnap.data()

    if (d.action === 'repair') {
      if (!regRef) throw new Error('refund mirror repair without a registration')   // unreachable: a repair needs one
      tx.update(regRef, { gatewayRefundedPaise: d.totalPaise, updatedAt: FieldValue.serverTimestamp() })
      tx.set(checkRef, {
        orderId, registrationId: regId, outcome: 'repaired', reason: null, reviewRequired: false,
        authoritativePaise: d.totalPaise, mirrorBeforePaise: d.fromPaise, refundIds: ids, repairedAtMs: nowMs, lastCheckedAtMs: nowMs,
        repairs: FieldValue.increment(1),
      }, { merge: true })
      return { outcome: 'repaired', reason: null }
    }
    if (d.action === 'consistent') {
      if (prev?.reviewRequired === true) tx.set(checkRef, { outcome: 'consistent', reason: null, reviewRequired: false, resolvedAtMs: nowMs, lastCheckedAtMs: nowMs }, { merge: true })
      return { outcome: 'consistent', reason: null }
    }
    const outcome: MirrorOutcome = d.action === 'review' ? 'review' : 'skipped'
    const total = d.action === 'review' ? d.totalPaise : null
    const mirrorNow = typeof reg?.gatewayRefundedPaise === 'number' ? reg.gatewayRefundedPaise : null
    const same = prev?.outcome === outcome && prev?.reason === d.reason && (prev?.authoritativePaise ?? null) === total && (prev?.mirrorPaise ?? null) === mirrorNow
    // a skip with nothing to look at (no refunds) is not worth a record
    if (!same && !(d.action === 'skip' && d.reason === 'no_refunds')) {
      tx.set(checkRef, {
        orderId, registrationId: regId, outcome, reason: d.reason, reviewRequired: d.action === 'review',
        authoritativePaise: total, mirrorPaise: mirrorNow, refundIds: ids, flaggedAtMs: nowMs, lastCheckedAtMs: nowMs,
      }, { merge: true })
    }
    return { outcome, reason: d.reason }
  })
}

/** A registration with a mirror but no payment intent to verify it against (legacy): report only, never written. */
async function reportOrphanMirror(registrationId: string, nowMs: number): Promise<void> {
  const ref = adminDb.collection(MIRROR_CHECKS_COLLECTION).doc(`reg_${registrationId}`)
  const prev = (await ref.get()).data()
  if (prev?.outcome === 'skipped' && prev?.reason === 'no_payment_intent') return
  await ref.set({ orderId: null, registrationId, outcome: 'skipped', reason: 'no_payment_intent', reviewRequired: false, flaggedAtMs: nowMs, lastCheckedAtMs: nowMs }, { merge: true })
}

export interface MirrorReconciliationResult {
  scannedRecords: number; scannedMirrors: number; targets: number
  consistent: number; repaired: number; review: number; skipped: number; errors: number
  /** payments / registrations met but not reconciled this run (target cap or budget): the cursor stays before them */
  deferred: number
  stoppedByBudget: boolean
}

interface MirrorCursor { recordsAfter: string | null; mirrorsAfter: { value: number; id: string } | null }

/**
 * ONE bounded reconciliation run (the R-B cron step). Never throws for one payment: an error is counted (name only) and
 * that payment keeps its place for the next run.
 */
export async function reconcileRefundMirrors(opts: { budgetMs?: number; maxTargets?: number; pageSize?: number; nowMs?: number } = {}): Promise<MirrorReconciliationResult> {
  const deadline = Date.now() + (opts.budgetMs ?? MIRROR_BUDGET_MS)
  const maxTargets = opts.maxTargets ?? MIRROR_MAX_TARGETS, pageSize = opts.pageSize ?? MIRROR_PAGE_SIZE
  const now = opts.nowMs ?? Date.now()
  const out: MirrorReconciliationResult = { scannedRecords: 0, scannedMirrors: 0, targets: 0, consistent: 0, repaired: 0, review: 0, skipped: 0, errors: 0, deferred: 0, stoppedByBudget: false }
  const stateRef = adminDb.doc(MIRROR_STATE_DOC)
  const state = ((await stateRef.get()).data() ?? {}) as Partial<MirrorCursor>
  const cursor: MirrorCursor = { recordsAfter: str(state.recordsAfter) ?? null, mirrorsAfter: state.mirrorsAfter && posInt(state.mirrorsAfter.value) && str(state.mirrorsAfter.id) ? state.mirrorsAfter : null }
  const done = new Set<string>()
  let stop = false

  /** reconcile one payment (once a run); false when the run must stop BEFORE it (cap / budget) */
  const handle = async (orderId: string): Promise<boolean> => {
    if (done.has(orderId)) return true
    if (out.targets >= maxTargets) { stop = true; return false }
    if (deadline - Date.now() < MIRROR_MIN_TARGET_MS) { stop = true; out.stoppedByBudget = true; return false }
    out.targets++
    done.add(orderId)
    try {
      const r = await reconcileRefundMirror(orderId, now)
      out[r.outcome === 'repaired' ? 'repaired' : r.outcome === 'consistent' ? 'consistent' : r.outcome === 'review' ? 'review' : 'skipped']++
    } catch (err) {
      out.errors++
      captureFinancialError(err, { scope: 'refundMirror.reconcile_failed', orderId })
    }
    return true
  }

  // ① refund records (by id): the payments that HAVE gateway refunds
  {
    let q = adminDb.collection(REGISTRATION_REFUNDS_COLLECTION).orderBy(FieldPath.documentId()).limit(pageSize)
    if (cursor.recordsAfter) q = q.startAfter(cursor.recordsAfter)
    const docs = (await q.get()).docs
    out.scannedRecords = docs.length
    let handled = 0
    for (const d of docs) {
      const rec = d.data() as MirrorRecord
      // a MANUAL refund's record is not a gateway refund: nothing of it is in the tally or the mirror
      let orderId = rec.origin === 'manual' ? null : str(rec.gatewayOrderId)
      // an older record without its order: the payment is found through the registration it is attributed to
      // Batch 7.3 (L-3) — the id is validated, and the lookup isolated like every other record: a malformed id (a '/', '.'
      // …) used to throw here, outside the per-record try, so every run failed at the same record and never moved on.
      if (!orderId && rec.origin !== 'manual' && str(rec.registrationId)) {
        const registrationId = usableDocId(rec.registrationId)
        if (!registrationId) {
          out.skipped++
          captureFinancialError(new Error('refund record names an unusable registration id'), { scope: 'refundMirror.unusable_registration_id', refundId: d.id })
        } else {
          try {
            orderId = resolveRegistrationOrderId((await adminDb.collection('registrations').doc(registrationId).get()).data())
          } catch (err) {
            out.errors++
            captureFinancialError(err, { scope: 'refundMirror.registration_read_failed', refundId: d.id })
          }
        }
      }
      if (orderId && !(await handle(orderId))) break
      handled++
    }
    out.deferred += docs.length - handled
    // the cursor moves only past what was handled; a page shorter than asked for reached the end: wrap around
    cursor.recordsAfter = handled < docs.length ? (handled ? docs[handled - 1].id : cursor.recordsAfter) : docs.length < pageSize ? null : docs[docs.length - 1].id
  }

  // ② registrations with a non-zero mirror (by value, then id): mirrors whose authority is missing or lower
  if (!stop) {
    let q = adminDb.collection('registrations').where('gatewayRefundedPaise', '>', 0).orderBy('gatewayRefundedPaise').orderBy(FieldPath.documentId()).limit(pageSize)
    if (cursor.mirrorsAfter) q = q.startAfter(cursor.mirrorsAfter.value, cursor.mirrorsAfter.id)
    const docs: QueryDocumentSnapshot[] = (await q.get()).docs
    out.scannedMirrors = docs.length
    let handled = 0
    for (const d of docs) {
      const orderId = resolveRegistrationOrderId(d.data())
      if (orderId) { if (!(await handle(orderId))) break }
      else {
        if (deadline - Date.now() < MIRROR_MIN_TARGET_MS) { stop = true; out.stoppedByBudget = true; break }
        await reportOrphanMirror(d.id, now).catch(err => { out.errors++; captureFinancialError(err, { scope: 'refundMirror.orphan_report_failed', registrationId: d.id }) })
        out.skipped++
      }
      handled++
    }
    out.deferred += docs.length - handled
    const at = (i: number) => ({ value: docs[i].get('gatewayRefundedPaise') as number, id: docs[i].id })
    cursor.mirrorsAfter = handled < docs.length ? (handled ? at(handled - 1) : cursor.mirrorsAfter) : docs.length < pageSize ? null : at(docs.length - 1)
  }

  await stateRef.set({ recordsAfter: cursor.recordsAfter, mirrorsAfter: cursor.mirrorsAfter, updatedAtMs: Date.now() })
  // counts only — never an amount, identifier or gateway payload
  console.log('[refund-mirror]', JSON.stringify(out))
  return out
}
