// PL-A5 · P2-04 — FINALIZE a full refund whose outcome never reached RegisterDesk. Server-only.
//
// A full refund claim leaves the registration `refund_pending` until the signed `refund.processed` (or `refund.failed`)
// webhook arrives. If that delivery is lost — retries exhausted, endpoint misconfigured, an outage — the registration
// stayed `refund_pending` forever: the attendee's refund was never recorded as complete, the organizer's net never
// reversed, and the settlement held (P2-01) or reserved (P2-02) indefinitely. The P2.3 · WS3 recovery only REPORTS.
//
// This finalizer asks the GATEWAY — the authority on a refund's outcome — and, only when Razorpay's own refund record
// gives a terminal answer, applies it through the EXISTING webhook handler, unchanged, exactly as if the lost delivery
// had arrived (lib/refunds/refundRequestGateway.ts invokes an existing route handler in-process the same way):
//   • the refund and payment ENTITIES are Razorpay's own (read-only fetches), never reconstructed or assumed;
//   • the refund must be identified UNAMBIGUOUSLY for THIS claim — its id (claim / refund operation), else the refund
//     operation id Razorpay echoes in the refund's notes, else (legacy claims only) the single live refund of the
//     payment with exactly the claimed amount — and match the claim's payment and amount;
//   • `processed` → refund.processed (counted, finalized, reversed, hold closed — idempotent per refund id);
//     `failed` → refund.failed (recorded, flagged for review — nothing is retried); anything else → nothing.
// It never calls the refund API, never creates or retries a refund, never decides "no refund" (that stays the Super Admin
// conclusion workflow), and never touches a manual refund claim.
//
// Bounded: one equality query (≤ `limit` registrations), claims older than a grace period only, at most `maxLookups`
// gateway checks per run, each time-bounded, within `budgetMs`. Safe under concurrency: every downstream write is the
// webhook's own idempotent, transactional path.

import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { FieldPath, FieldValue, type QueryDocumentSnapshot } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { razorpay } from '@/lib/razorpay/client'
import { RAZORPAY_WEBHOOK_SECRET } from '@/lib/env'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { logAdminActionOrRecord } from '@/lib/admin/audit'
import { readOperations, isInFlight, sumCounted, REFUND_LIST_COUNT, type RefundOperation } from '@/lib/refunds/refundOperations'
import { readTimeoutMs } from '@/lib/cron/executionBudget'
import { classifyRecoveryEvidence, recoveryBackoffMs, recoveryCheckId, type GatewayRead, type RecoveryEvidence } from '@/lib/refunds/refundRecoveryRules'
import { REGISTRATION_REFUNDS_COLLECTION } from '@/lib/refunds/registrationRefunds'
import { resolveRegistrationOrderId } from '@/lib/registrations/paymentIdentifiers'
import { readCursor, compareAndSetCursor } from '@/lib/reconciliation/cursor'

export const FINALIZER_GRACE_MS = 30 * 60 * 1000
export const FINALIZER_LOOKUP_TIMEOUT_MS = 8_000
export const FINALIZER_BUDGET_MS = 12_000

export interface GatewayRefundEntity { id?: unknown; amount?: unknown; status?: unknown; payment_id?: unknown; notes?: unknown; [k: string]: unknown }
export interface PendingClaim { paymentId: string; amountPaise: number; refundId: string | null; operationId: string | null }

export type RefundMatch =
  | { kind: 'match'; refund: GatewayRefundEntity & { id: string; status: string } }
  | { kind: 'none' }
  | { kind: 'ambiguous'; why: string }

/**
 * PURE — the ONE gateway refund that is this claim's, or none / ambiguous. Never guesses: by refund id, else by the
 * refund operation id in the refund's notes, else (no operation recorded — a legacy claim) the single live refund of
 * exactly the claimed amount. The match must also carry the claim's payment and amount.
 */
export function matchClaimedRefund(claim: PendingClaim, items: GatewayRefundEntity[]): RefundMatch {
  const valid = items.filter((r): r is GatewayRefundEntity & { id: string; status: string } => !!r && typeof r.id === 'string' && !!r.id && typeof r.status === 'string')
  let hits: typeof valid
  if (claim.refundId) hits = valid.filter(r => r.id === claim.refundId)
  else if (claim.operationId) hits = valid.filter(r => (r.notes as { refundOperationId?: unknown } | null | undefined)?.refundOperationId === claim.operationId)
  else {
    const live = valid.filter(r => r.status !== 'failed')
    if (live.length > 1) return { kind: 'ambiguous', why: 'several_live_refunds' }
    hits = live.filter(r => r.amount === claim.amountPaise)
  }
  if (hits.length === 0) return { kind: 'none' }
  if (hits.length > 1) return { kind: 'ambiguous', why: 'several_matching_refunds' }
  const r = hits[0]
  if (r.payment_id !== claim.paymentId) return { kind: 'ambiguous', why: 'payment_mismatch' }
  if (r.amount !== claim.amountPaise) return { kind: 'ambiguous', why: 'amount_mismatch' }
  return { kind: 'match', refund: r }
}

/** A gateway read bounded by `timeoutMs` (R-B: the caller passes readTimeoutMs(…, deadline) so no read outlives the run's budget). */
async function bounded<T>(p: Promise<T>, timeoutMs: number = FINALIZER_LOOKUP_TIMEOUT_MS): Promise<{ ok: true; value: T } | { ok: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs) })
    const v = await Promise.race([p, timeout])
    return v === 'timeout' ? { ok: false } : { ok: true, value: v as T }
  } catch {
    return { ok: false }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * The lost delivery of ONE terminal refund outcome, rebuilt from Razorpay's OWN refund and payment entities (read-only
 * fetches, never reconstructed) and handed to the EXISTING webhook handler, signed with the webhook secret — exactly as
 * if the delivery had arrived. Every write is the handler's own idempotent, transactional path (keyed by the refund id).
 * Shared by the full-refund finalizer and (R-D) the partial-refund one. True when the handler acknowledged it (2xx).
 */
async function replayGatewayOutcome(refund: GatewayRefundEntity & { id: string }, payment: Record<string, unknown>, status: 'processed' | 'failed', nowMs: number): Promise<boolean> {
  const { POST: webhook } = await import('@/app/api/webhooks/razorpay/route')
  const body = JSON.stringify({
    entity: 'event', event: status === 'processed' ? 'refund.processed' : 'refund.failed', contains: ['refund', 'payment'],
    payload: { refund: { entity: refund }, payment: { entity: payment } }, created_at: Math.floor(nowMs / 1000),
  })
  const sig = crypto.createHmac('sha256', RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex')
  const res = await webhook(new NextRequest('http://internal/api/webhooks/razorpay', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': `rd_refund_finalizer_${refund.id}_${status}` }, body,
  }))
  return res.status < 300
}

// ─── R-C · fair, bounded, durable scheduling of the FULL-refund checks ──────────────────────────────────────────────
//
// Before R-C one unordered equality query read the same first `limit` (100) refund_pending registrations every run —
// by document id, so a 101st was never seen — and the oldest 6 were re-read at the gateway EVERY run with no back-off:
// a refund the gateway kept reporting pending, an ambiguous one, or one whose failure was already recorded (it stays
// refund_pending for the Super Admin) held those 6 slots for ever and every newer stalled refund starved.
//
// Now:
//   • discovery is PAGED in a stable order — refundClaim.at ascending, then the document id (composite index
//     registrations: paymentStatus ASC + refundClaim.at ASC) — up to FINALIZER_SCAN_LIMIT a run, stopping at the first
//     claim still inside the grace period (everything after it is newer); the page size is the old `limit`;
//   • every claim has ONE durable check record (refundFinalizerChecks/full:{registrationId}:{claimKey}; a new claim on
//     the same registration — a retry after a failure — gets a new record): its check count, last outcome and
//     nextCheckAtMs. A claim in back-off or in manual review is skipped BEFORE it can take a lookup slot, so the oldest
//     DUE claims are checked first and a repeatedly unresolved one can never monopolise the batch;
//   • RETRYABLE outcomes (a gateway read failed or timed out, the refund still created/pending, no refund matched yet,
//     the webhook replay not acknowledged, an unexpected error) back off exponentially — WS3's recoveryBackoffMs, the
//     same policy as the R-D partial pass: 2, 4, 8, 16, 32 min, then hourly — for at most FINALIZER_MAX_CHECKS checks
//     (≈ 20 h), then the claim enters MANUAL REVIEW ('retries_exhausted');
//   • CONTRADICTORY or terminal-for-automation evidence enters manual review at once, never retried: several / mismatched
//     refunds, a payment entity of another payment or order, a replayed `processed` the webhook's own guards did not
//     apply, a refund FAILED at the gateway (recorded and flagged by recordRefundFailure; the registration stays
//     refund_pending for the Super Admin);
//   • manual review only stops the AUTOMATIC gateway reads. It writes nothing to the registration, the intent, the
//     settlement or its hold: the claim stays refund_pending, the payout stays held / reserved, and a later genuine
//     webhook still resolves it through the unchanged handler (idempotent per refund id — nothing is counted twice);
//   • a timeout is never evidence: it is a retryable 'gateway_unavailable', nothing is inferred or written. A run
//     never stops early because some reads failed (that would let a few unreadable claims block every run they are due
//     in): each read is bounded by the budget, the run by maxLookups, and a failing claim backs off like any other;
//   • a gateway check starts only with ≥ FINALIZER_MIN_LOOKUP_MS of the R-B budget left; the rest is deferred, still due;
//   • a per-claim lease (one transaction that also re-reads the registration's claim) keeps concurrent runs from
//     reading the gateway twice for the same claim.
// If the composite index is not built yet (deploy order), discovery falls back to the PRE-R-C equality query sorted in
// memory, so no claim disappears from recovery meanwhile (reported as indexFallback + an alert).

export const FULL_CHECK_PREFIX = 'full'
/** checks before an unresolved claim enters manual review (2+4+8+16+32 min, then hourly ≈ 20 h after the grace) */
export const FINALIZER_MAX_CHECKS = 24
export const FINALIZER_PAGE_SIZE = 100
export const FINALIZER_SCAN_LIMIT = 1_000
/** never START a gateway check with less than this left of the run's budget */
export const FINALIZER_MIN_LOOKUP_MS = 1_000

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const safeIdPart = (v: string): string => (SAFE_ID_RE.test(v) ? v : `h${crypto.createHash('sha256').update(v).digest('hex').slice(0, 32)}`)

/** PURE — the durable check record of ONE full-refund claim: its operation id, else its refund id, else its claim time. */
export function fullCheckId(registrationId: string, claim: { operationId?: unknown; refundId?: unknown; at?: unknown } | null | undefined): string | null {
  if (!registrationId || !claim) return null
  const op = str(claim.operationId), rid = str(claim.refundId), at = atMs(claim.at)
  const key = op ? `op_${op}` : rid ? `rf_${rid}` : at > 0 ? `at_${at}` : null
  return key ? `${FULL_CHECK_PREFIX}:${safeIdPart(registrationId)}:${safeIdPart(key)}` : null
}

export type FullCheckOutcome =
  | 'applied_processed'                                                                     // closed
  | 'gateway_unavailable' | 'gateway_pending' | 'no_matching_refund' | 'replay_not_acknowledged' | 'error'   // retryable
  | 'ambiguous' | 'payment_entity_mismatch' | 'replayed_still_pending' | 'gateway_refund_failed'             // review

const RETRYABLE: ReadonlySet<FullCheckOutcome> = new Set(['gateway_unavailable', 'gateway_pending', 'no_matching_refund', 'replay_not_acknowledged', 'error'])

export interface FullCheckPlan { checks: number; state: 'scheduled' | 'manual_review' | 'closed'; nextCheckAtMs: number | null; reviewReason: string | null }

/** PURE — the claim's schedule after one more check with this outcome. */
export function planFullCheck(prevChecks: number, outcome: FullCheckOutcome, nowMs: number, detail = ''): FullCheckPlan {
  const checks = Math.max(0, Math.floor(prevChecks) || 0) + 1
  if (outcome === 'applied_processed') return { checks, state: 'closed', nextCheckAtMs: null, reviewReason: null }
  if (!RETRYABLE.has(outcome)) return { checks, state: 'manual_review', nextCheckAtMs: null, reviewReason: (detail ? `${outcome}:${detail}` : outcome).slice(0, 120) }
  if (checks >= FINALIZER_MAX_CHECKS) return { checks, state: 'manual_review', nextCheckAtMs: null, reviewReason: `retries_exhausted:${outcome}` }
  return { checks, state: 'scheduled', nextCheckAtMs: nowMs + recoveryBackoffMs(checks), reviewReason: null }
}

/** PURE — may this claim take a lookup slot now? (manual review: never automatically; back-off: not before nextCheckAtMs) */
export function fullCheckDue(state: Record<string, unknown> | undefined, nowMs: number): 'due' | 'backoff' | 'review' {
  if (state?.state === 'manual_review') return 'review'
  return typeof state?.nextCheckAtMs === 'number' && state.nextCheckAtMs > nowMs ? 'backoff' : 'due'
}

export interface FinalizerResult {
  scanned: number; candidates: number; checked: number
  processed: number; failed: number; stillPending: number; unmatched: number; ambiguous: number; unavailable: number; errors: number
  /** R-B — DUE candidates not checked this run (lookup cap or time budget reached): still due, the next run takes them */
  deferredForNextRun: number
  /** R-C — eligible claims skipped: in back-off / in manual review / leased by a concurrent run */
  deferredBackoff: number; inReview: number; skippedBusy: number
  /** R-C — claims that entered manual review this run (of which: retries exhausted) */
  reviewFlagged: number; exhausted: number
  stoppedByBudget: boolean
  /** false when the scan stopped before the end of the eligible claims (scan cap, lookup cap, budget) */
  scanComplete: boolean
  /** the composite index was missing: the pre-R-C discovery was used */
  indexFallback: boolean
}

const atMs = (v: unknown): number => {
  const t = v as { toMillis?: () => number } | null | undefined
  return typeof t?.toMillis === 'function' ? t.toMillis() : (typeof v === 'number' ? v : 0)
}
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

interface FullCandidate { registrationId: string; checkId: string; data: Record<string, unknown>; claimAtMs: number }

/** the claim the finalizer may act on (a gateway claim past the grace period); `grace` = a claim still inside it */
function eligibleClaim(registrationId: string, data: Record<string, unknown>, now: number): FullCandidate | 'grace' | null {
  const c = data.refundClaim as { paymentId?: unknown; amountPaise?: unknown; kind?: unknown; at?: unknown } | undefined
  // a MANUAL refund is repaid outside the gateway — never finalized from a gateway refund
  if (!c || !(c.kind !== 'manual' && typeof c.paymentId === 'string' && typeof c.amountPaise === 'number' && c.amountPaise > 0) || !resolveRegistrationOrderId(data)) return null
  const at = atMs(c.at)
  if (at <= 0) return null
  if (at > now - FINALIZER_GRACE_MS) return 'grace'
  const checkId = fullCheckId(registrationId, c as { operationId?: unknown; refundId?: unknown; at?: unknown })
  return checkId ? { registrationId, checkId, data, claimAtMs: at } : null
}

const isMissingIndex = (err: unknown): boolean => {
  const e = err as { code?: unknown; message?: unknown } | null
  return e?.code === 9 || e?.code === 'failed-precondition' || /FAILED_PRECONDITION|requires an index/i.test(String(e?.message ?? ''))
}

type ClaimResult = 'claimed' | 'busy' | 'resolved' | 'backoff' | 'review'

/**
 * Take the claim's check lease (one transaction): refused while another run holds it, in back-off or manual review, and
 * when the registration — re-read in THIS transaction — no longer carries this claim (the real webhook or a concurrent
 * run resolved it after this run listed it), so a resolved claim is never read at the gateway or replayed again.
 */
async function claimFullCheck(c: FullCandidate, runId: string, nowMs: number): Promise<ClaimResult> {
  const ref = adminDb.collection(PARTIAL_CHECKS_COLLECTION).doc(c.checkId)
  const regRef = adminDb.collection('registrations').doc(c.registrationId)
  return adminDb.runTransaction(async (tx): Promise<ClaimResult> => {
    const [snap, regSnap] = await Promise.all([tx.get(ref), tx.get(regRef)])
    const reg = regSnap.data()
    if (!reg || reg.paymentStatus !== 'refund_pending' || fullCheckId(c.registrationId, reg.refundClaim) !== c.checkId) return 'resolved'
    const d = snap.data() ?? {}
    const due = fullCheckDue(d, nowMs)
    if (due !== 'due') return due
    if (d.leaseRunId && d.leaseRunId !== runId && typeof d.leaseUntilMs === 'number' && d.leaseUntilMs > nowMs) return 'busy'
    tx.set(ref, {
      kind: FULL_CHECK_PREFIX, checkId: c.checkId, registrationId: c.registrationId, orderId: resolveRegistrationOrderId(c.data),
      paymentId: (c.data.refundClaim as { paymentId: string }).paymentId, claimAtMs: c.claimAtMs,
      ...(d.firstCheckedAtMs ? {} : { firstCheckedAtMs: nowMs }),
      leaseRunId: runId, leaseUntilMs: nowMs + PARTIAL_CHECK_LEASE_MS,
    }, { merge: true })
    return 'claimed'
  })
}

/** Record one check's outcome (only while this run holds the lease) and schedule the next one; null when not recorded. */
async function recordFullCheck(c: FullCandidate, runId: string, outcome: FullCheckOutcome, detail: string, nowMs: number): Promise<FullCheckPlan | null> {
  const ref = adminDb.collection(PARTIAL_CHECKS_COLLECTION).doc(c.checkId)
  return adminDb.runTransaction(async (tx): Promise<FullCheckPlan | null> => {
    const d = (await tx.get(ref)).data() ?? {}
    if (d.leaseRunId !== runId) return null
    const plan = planFullCheck(typeof d.checks === 'number' ? d.checks : 0, outcome, nowMs, detail)
    tx.set(ref, {
      checks: plan.checks, state: plan.state, lastOutcome: outcome, lastDetail: detail.slice(0, 120), lastCheckedAtMs: nowMs,
      nextCheckAtMs: plan.nextCheckAtMs,
      ...(plan.state === 'manual_review' ? { reviewRequired: true, reviewReason: plan.reviewReason, reviewFlaggedAtMs: nowMs } : {}),
      ...(plan.state === 'closed' ? { closedAtMs: nowMs } : {}),
      leaseRunId: FieldValue.delete(), leaseUntilMs: FieldValue.delete(),
    }, { merge: true })
    return plan
  }).catch(err => { captureFinancialError(err, { scope: 'refundFinalizer.full_record_failed', checkId: c.checkId }); return null })
}

/** ONE gateway check of ONE claim (the pre-R-C per-claim logic, unchanged in what it applies). */
async function checkFullClaim(c: FullCandidate, deadline: number, now: number): Promise<{ outcome: FullCheckOutcome; detail: string }> {
  const { registrationId, data } = c
  const claimRaw = data.refundClaim as { paymentId: string; amountPaise: number; refundId?: unknown; operationId?: unknown }
  const orderId = resolveRegistrationOrderId(data) as string
  try {
    const intent = (await adminDb.doc(`paymentIntents/${orderId}`).get()).data()
    const opId = str(claimRaw.operationId)
    const op = opId ? readOperations(intent?.refundOperations).find(o => o.operationId === opId) : undefined
    const claim: PendingClaim = { paymentId: claimRaw.paymentId, amountPaise: claimRaw.amountPaise, operationId: opId, refundId: str(claimRaw.refundId) ?? (op?.refundId ?? null) }
    const [listing, payment] = await Promise.all([
      bounded(razorpay.payments.fetchMultipleRefund(claimRaw.paymentId, { count: REFUND_LIST_COUNT }) as Promise<{ items?: unknown }>, readTimeoutMs(FINALIZER_LOOKUP_TIMEOUT_MS, deadline)),
      bounded(razorpay.payments.fetch(claimRaw.paymentId) as unknown as Promise<Record<string, unknown>>, readTimeoutMs(FINALIZER_LOOKUP_TIMEOUT_MS, deadline)),
    ])
    // a failed or timed-out read is NEVER evidence: nothing is inferred, nothing written — retried after the back-off
    if (!listing.ok || !payment.ok || !Array.isArray(listing.value?.items) || !payment.value) return { outcome: 'gateway_unavailable', detail: 'gateway_read_failed' }
    const m = matchClaimedRefund(claim, listing.value.items as GatewayRefundEntity[])
    if (m.kind === 'none') return { outcome: 'no_matching_refund', detail: claim.refundId ? 'claimed_refund_not_listed' : 'no_refund_names_claim' }
    if (m.kind === 'ambiguous') return { outcome: 'ambiguous', detail: m.why }
    const status = m.refund.status
    if (status !== 'processed' && status !== 'failed') return { outcome: 'gateway_pending', detail: `gateway_status_${status.slice(0, 20)}` }
    // a failure already recorded needs no second delivery (it stays for the Super Admin review)
    if (status === 'failed' && (await adminDb.collection(REGISTRATION_REFUNDS_COLLECTION).doc(m.refund.id).get()).get('status') === 'failed') return { outcome: 'gateway_refund_failed', detail: 'failure_already_recorded' }
    if (payment.value.id !== claimRaw.paymentId || payment.value.order_id !== orderId) return { outcome: 'payment_entity_mismatch', detail: 'payment_entity_mismatch' }

    // the lost delivery, rebuilt from the gateway's OWN entities and handed to the EXISTING webhook handler
    if (!(await replayGatewayOutcome(m.refund, payment.value, status, now))) return { outcome: 'replay_not_acknowledged', detail: 'webhook_replay_not_acknowledged' }
    await logAdminActionOrRecord({
      adminUid: 'system:refund_finalizer', actorRole: 'system', action: 'registration.refund_finalized_from_gateway',
      entityType: 'registration', entityId: registrationId, reason: `refund ${status} at the gateway; its webhook never arrived`,
      metadata: { refundId: m.refund.id, gatewayStatus: status, amountPaise: claimRaw.amountPaise, paymentId: claimRaw.paymentId, orderId, operationId: opId },
      correlation: { registrationId, refundId: m.refund.id, paymentId: claimRaw.paymentId, orderId },
    })
    if (status === 'failed') return { outcome: 'gateway_refund_failed', detail: 'failure_replayed' }
    // the registration's state AFTER the replay is the result: the webhook's own guards may have held it
    const after = (await adminDb.doc(`registrations/${registrationId}`).get()).data()
    if (after?.paymentStatus === 'refund_pending' && fullCheckId(registrationId, after.refundClaim) === c.checkId) return { outcome: 'replayed_still_pending', detail: 'replayed_processed_still_pending' }
    return { outcome: 'applied_processed', detail: `registration_${String(after?.paymentStatus ?? 'missing').slice(0, 20)}` }
  } catch (err) {
    captureFinancialError(err, { scope: 'refundFinalizer.failed', registrationId, orderId })
    return { outcome: 'error', detail: err instanceof Error ? err.name : 'error' }
  }
}

export async function finalizeStalledRefunds(opts: { limit?: number; maxLookups?: number; budgetMs?: number; nowMs?: number; scanLimit?: number } = {}): Promise<FinalizerResult> {
  const pageSize = Math.max(1, opts.limit ?? FINALIZER_PAGE_SIZE), maxLookups = opts.maxLookups ?? 6, now = opts.nowMs ?? Date.now()
  const scanLimit = Math.max(pageSize, opts.scanLimit ?? FINALIZER_SCAN_LIMIT)
  const deadline = Date.now() + (opts.budgetMs ?? FINALIZER_BUDGET_MS)
  const out: FinalizerResult = {
    scanned: 0, candidates: 0, checked: 0, processed: 0, failed: 0, stillPending: 0, unmatched: 0, ambiguous: 0, unavailable: 0, errors: 0,
    deferredForNextRun: 0, deferredBackoff: 0, inReview: 0, skippedBusy: 0, reviewFlagged: 0, exhausted: 0,
    stoppedByBudget: false, scanComplete: false, indexFallback: false,
  }
  const runId = crypto.randomUUID()
  const base = () => adminDb.collection('registrations').where('paymentStatus', '==', 'refund_pending')
  let cursor: QueryDocumentSnapshot | undefined
  let stop = false        // no more gateway checks this run (lookup cap / budget / gateway down) — the rest is deferred

  scan: while (out.scanned < scanLimit) {
    if (Date.now() >= deadline) { out.stoppedByBudget = true; break }
    let docs: QueryDocumentSnapshot[]
    let last = false
    try {
      let q = base().orderBy('refundClaim.at').orderBy(FieldPath.documentId()).limit(Math.min(pageSize, scanLimit - out.scanned))
      if (cursor) q = q.startAfter(cursor)
      docs = (await q.get()).docs
      last = docs.length < Math.min(pageSize, scanLimit - out.scanned)
    } catch (err) {
      if (cursor || !isMissingIndex(err)) throw err
      // the composite index is not built yet: the PRE-R-C discovery (bounded, sorted in memory) — nothing disappears
      out.indexFallback = true
      captureFinancialError(err, { scope: 'refundFinalizer.index_missing' })
      docs = (await base().limit(scanLimit).get()).docs
        .sort((a, b) => atMs(a.get('refundClaim.at')) - atMs(b.get('refundClaim.at')) || a.id.localeCompare(b.id))
      last = true
    }
    out.scanned += docs.length
    if (docs.length) cursor = docs[docs.length - 1]

    const page: FullCandidate[] = []
    let reachedGrace = false
    for (const d of docs) {
      const e = eligibleClaim(d.id, d.data() as Record<string, unknown>, now)
      // ordered by claim time: the first claim still inside the grace period means every later one is newer too
      if (e === 'grace') { if (!out.indexFallback && typeof (d.get('refundClaim.at') as { toMillis?: unknown } | null)?.toMillis === 'function') { reachedGrace = true; break } continue }
      if (e) page.push(e)
    }
    out.candidates += page.length
    const states: Array<Record<string, unknown> | undefined> = page.length
      ? (await adminDb.getAll(...page.map(c => adminDb.collection(PARTIAL_CHECKS_COLLECTION).doc(c.checkId)))).map(s => s.data())
      : []

    for (const [i, c] of page.entries()) {
      // back-off and manual review are skipped BEFORE a slot is taken: a long-unresolved claim never blocks a newer one
      const due = fullCheckDue(states[i], now)
      if (due === 'review') { out.inReview++; continue }
      if (due === 'backoff') { out.deferredBackoff++; continue }
      if (!stop && out.checked >= maxLookups) stop = true
      if (!stop && deadline - Date.now() < FINALIZER_MIN_LOOKUP_MS) { stop = true; out.stoppedByBudget = true }
      if (stop) { out.deferredForNextRun++; continue }

      const claimed = await claimFullCheck(c, runId, now)
      if (claimed === 'busy') { out.skippedBusy++; continue }
      if (claimed === 'review') { out.inReview++; continue }
      if (claimed === 'backoff') { out.deferredBackoff++; continue }
      if (claimed === 'resolved') continue                        // resolved meanwhile (webhook / concurrent run)
      out.checked++
      const r = await checkFullClaim(c, deadline, now)
      switch (r.outcome) {
        case 'applied_processed': out.processed++; break
        case 'gateway_refund_failed': out.failed++; break
        case 'gateway_pending': out.stillPending++; break
        case 'no_matching_refund': out.unmatched++; break
        case 'ambiguous': case 'payment_entity_mismatch': case 'replayed_still_pending': out.ambiguous++; break
        case 'gateway_unavailable': out.unavailable++; break
        default: out.errors++
      }
      const plan = await recordFullCheck(c, runId, r.outcome, r.detail, now)
      if (plan?.state === 'manual_review') {
        out.reviewFlagged++
        if (plan.reviewReason?.startsWith('retries_exhausted')) out.exhausted++
        // ONE alert, when the claim enters review (identifiers only — never a gateway payload); nothing else changes:
        // the claim stays refund_pending and its settlement stays held / reserved
        captureFinancialError(new Error(`stalled full refund needs review: ${plan.reviewReason}`), { scope: 'refundFinalizer.full_review', registrationId: c.registrationId, checkId: c.checkId, why: plan.reviewReason })
      }
    }
    if (reachedGrace || last) { out.scanComplete = true; break scan }
    if (stop) break                                                  // nothing more can be checked: stop reading pages
  }
  console.log('[refund-finalizer]', JSON.stringify(out))
  return out
}

// ─── R-D · a PARTIAL refund whose refund.processed / refund.failed never arrived ────────────────────────────────────
//
// A partial refund leaves the registration `paid` (it never enters refund_pending), so finalizeStalledRefunds above
// cannot see it: until its webhook arrives, the refund OPERATION stays in flight on the intent (its amount reserved,
// refundOpsInFlight set — the organizer's payout exposure), the money is never counted and its settlement hold stays.
// Before R-D only a Super Admin RETRY of the same request recovered it (the route's recoverPartialOutcome), and the
// P2.3 · WS3 recovery only REPORTS.
//
// This pass asks the GATEWAY, and applies only a TERMINAL answer it can verify, through the SAME webhook replay as above:
//   • candidates come from the authoritative operation map (intents with refundOpsInFlight): PARTIAL operations in flight
//     ≥ FINALIZER_GRACE_MS (30 min — this finalizer's policy) since the gateway call — with a linked refund id the
//     payment does not count yet, or attempted at the gateway but never linked (matched by notes.refundOperationId);
//   • the evidence is classified by WS3's PURE rules (classifyRecoveryEvidence: the operation's refund id or the
//     operation id in the refund's notes only — never an amount match; one match; a complete page; the payment's
//     amount_refunded = the live refunds listed; the matched amount = the operation's), then the matched refund must
//     also carry THIS payment, THIS currency, and a payment entity of THIS order;
//   • `processed` → refund.processed replayed: accumulatePaymentRefund counts it ONCE (keyed by the refund id), closes
//     the operation, keeps the registration mirror, lifts the operation's hold when nothing else needs it;
//     `failed` → refund.failed replayed: recordRefundFailure marks the operation failed (its reservation released — no
//     money moved), KEEPS the settlement hold and flags the refund for review; nothing is ever retried;
//   • `created` / `pending` (or a read that failed) → nothing changes; re-checked later. Never counted, never inferred;
//   • anything contradictory (several matches, a mismatched payment / amount / currency / order, a possibly truncated
//     list, counters that disagree, an accepted refund the gateway does not list) → nothing changes, the hold stays,
//     and the operation is flagged for a Super Admin (refundFinalizerChecks.reviewRequired + an alert).
// Never calls the refund API, never creates or retries a refund, never concludes "no refund" (that stays the explicit,
// Dashboard-verified Super Admin conclusion). FINAL operations stay with finalizeStalledRefunds (refund_pending).
//
// Bounded and fair: ≤ `limit` intents read, ≤ `maxLookups` gateway checks a run (each time-bounded) within `budgetMs`.
// Batch 7.3 (M-2): the intents are read as ONE page in document-id order after a persisted cursor, and the operations
// DUE are checked in that order (a round robin over every in-flight intent; it wraps at the end) — before, the first
// 200 returned in no order, checked oldest first. Each operation still backs off after a check (WS3's
// recoveryBackoffMs: 2 min … 1 h). A per-operation lease keeps concurrent
// runs from reading the gateway twice for the same operation; every money write is the webhook's own idempotent path.

export const PARTIAL_CHECKS_COLLECTION = 'refundFinalizerChecks'
export const PARTIAL_CHECK_LEASE_MS = 60_000

export interface PartialCandidate {
  checkId: string; orderId: string; registrationId: string | null; paymentId: string; currency: string
  op: RefundOperation; sinceMs: number; localCountedPaise: number
}

/**
 * PURE — is this operation due for automatic partial recovery? A PARTIAL operation still in flight, ≥ 30 min after its
 * gateway call: linked to a refund id the payment does not count yet, or attempted but never linked (its lease
 * expired). An operation never sent to the gateway has nothing to look up; a FINAL one is finalizeStalledRefunds'.
 */
export function partialRecoveryDue(op: RefundOperation, countedRefundIds: ReadonlySet<string>, nowMs: number): { due: true; sinceMs: number } | { due: false } {
  if (op.kind !== 'partial' || !isInFlight(op)) return { due: false }
  if (op.refundId) {
    if (countedRefundIds.has(op.refundId)) return { due: false }   // already accounted (the webhook / the route)
    const since = op.gatewayAttemptedAtMs ?? op.createdAtMs
    return since > 0 && since <= nowMs - FINALIZER_GRACE_MS ? { due: true, sinceMs: since } : { due: false }
  }
  const attempted = op.gatewayAttemptedAtMs ?? null
  if (attempted === null) return { due: false }
  return attempted <= nowMs - FINALIZER_GRACE_MS && op.leaseUntilMs <= nowMs ? { due: true, sinceMs: attempted } : { due: false }
}

export type PartialDecision =
  | { action: 'apply'; status: 'processed' | 'failed'; refund: GatewayRefundEntity & { id: string; status: string } }
  | { action: 'wait'; why: string }
  | { action: 'review'; why: string }

/** PURE — what the gateway's evidence allows for ONE partial operation (see the block comment above). */
export function decidePartialRecovery(input: {
  evidence: RecoveryEvidence; items: unknown[] | null; payment: Record<string, unknown> | null
  orderId: string; paymentId: string; currency: string; op: Pick<RefundOperation, 'refundId' | 'amountPaise'>
}): PartialDecision {
  const ev = input.evidence
  if (ev.classification === 'gateway_read_failed') return { action: 'wait', why: ev.detail }
  // nothing names the operation: for an attempted-but-unlinked call this is NOT proof of "no refund" (that stays the
  // Super Admin conclusion) — wait; for a refund the gateway ACCEPTED (its id is linked) it is a contradiction — review
  if (ev.classification === 'no_match') return input.op.refundId ? { action: 'review', why: 'accepted_refund_not_listed' } : { action: 'wait', why: 'no_refund_names_operation' }
  if (ev.classification !== 'match_found' || !ev.conclusive || !ev.matched) return { action: 'review', why: `${ev.classification}:${ev.detail}` }
  const raw = (input.items ?? []).find(r => (r as { id?: unknown } | null)?.id === ev.matched!.refundId) as GatewayRefundEntity | undefined
  if (!raw || typeof raw.id !== 'string' || typeof raw.status !== 'string') return { action: 'review', why: 'matched_refund_unreadable' }
  if (raw.payment_id !== input.paymentId) return { action: 'review', why: 'payment_mismatch' }
  if (raw.amount !== input.op.amountPaise) return { action: 'review', why: 'amount_mismatch' }
  if (typeof raw.currency !== 'string' || raw.currency !== input.currency) return { action: 'review', why: 'currency_mismatch' }
  if (!input.payment || input.payment.id !== input.paymentId || input.payment.order_id !== input.orderId) return { action: 'review', why: 'payment_entity_mismatch' }
  if (raw.status === 'processed' || raw.status === 'failed') return { action: 'apply', status: raw.status, refund: raw as GatewayRefundEntity & { id: string; status: string } }
  return { action: 'wait', why: `gateway_status_${raw.status.slice(0, 20)}` }   // created / pending: never counted
}

export interface PartialFinalizerResult {
  scanned: number; candidates: number; deferredBackoff: number; skippedBusy: number; checked: number
  processed: number; failed: number; waiting: number; review: number; errors: number; stoppedByBudget: boolean
  /** R-B — due operations not checked this run (lookup cap or time budget): still due, the next run takes them */
  deferredForNextRun: number
}


/**
 * Take the operation's check lease (one transaction): refused while another run holds it or the backoff runs — and
 * when the operation, re-read in THIS transaction, is no longer in flight (a concurrent run or the real webhook resolved
 * it after this run listed it), so a resolved operation is never read at the gateway or replayed again.
 */
async function claimPartialCheck(c: PartialCandidate, runId: string, nowMs: number): Promise<boolean> {
  const ref = adminDb.collection(PARTIAL_CHECKS_COLLECTION).doc(c.checkId)
  const intentRef = adminDb.collection('paymentIntents').doc(c.orderId)
  return adminDb.runTransaction(async tx => {
    const [snap, intentSnap] = await Promise.all([tx.get(ref), tx.get(intentRef)])
    const d = snap.data() ?? {}
    const op = readOperations(intentSnap.get('refundOperations')).find(o => o.operationId === c.op.operationId)
    if (!op || !isInFlight(op)) return false
    if (d.leaseRunId && d.leaseRunId !== runId && typeof d.leaseUntilMs === 'number' && d.leaseUntilMs > nowMs) return false
    if (typeof d.nextCheckAtMs === 'number' && d.nextCheckAtMs > nowMs) return false
    tx.set(ref, {
      checkId: c.checkId, orderId: c.orderId, operationId: c.op.operationId, registrationId: c.registrationId, paymentId: c.paymentId,
      leaseRunId: runId, leaseUntilMs: nowMs + PARTIAL_CHECK_LEASE_MS,
    }, { merge: true })
    return true
  })
}

/** Record one check's outcome (only while this run holds the lease) and schedule the next one. */
async function recordPartialCheck(c: PartialCandidate, runId: string, r: { outcome: string; detail: string; review: boolean; closed: boolean; nowMs: number }): Promise<void> {
  const ref = adminDb.collection(PARTIAL_CHECKS_COLLECTION).doc(c.checkId)
  await adminDb.runTransaction(async tx => {
    const d = (await tx.get(ref)).data() ?? {}
    if (d.leaseRunId !== runId) return
    const checks = (typeof d.checks === 'number' ? d.checks : 0) + 1
    tx.set(ref, {
      checks, lastOutcome: r.outcome, lastDetail: r.detail.slice(0, 120), lastCheckedAtMs: r.nowMs,
      nextCheckAtMs: r.closed ? null : r.nowMs + recoveryBackoffMs(checks),
      ...(r.review ? { reviewRequired: true, reviewReason: r.detail.slice(0, 120), reviewFlaggedAtMs: r.nowMs } : {}),
      ...(r.closed ? { closedAtMs: r.nowMs } : {}),
      leaseRunId: FieldValue.delete(), leaseUntilMs: FieldValue.delete(),
    }, { merge: true })
  }).catch(err => captureFinancialError(err, { scope: 'refundFinalizer.partial_record_failed', checkId: c.checkId }))
}

/** Batch 7.3 (M-2) — the partial pass's discovery cursor (reconciliationCursors): the last intent id fully handled. */
export const PARTIAL_DISCOVERY_CURSOR_KEY = 'recon:partial-refund-finalizer'

/**
 * Batch 7.3 (M-2) — PURE: where the discovery cursor goes after a run over `pageIds` (document-id order) that began
 * after `pageBase` (null = the start). Every intent BEFORE the first one still holding a deferred due operation (lookup
 * cap or time budget reached before it) is fully handled, so the cursor moves to the intent just before it — never past
 * unfinished work. Nothing deferred ⇒ past the whole page, or back to the start (null) when the page reached the end.
 */
export function nextPartialDiscoveryCursor(pageBase: string | null, pageIds: readonly string[], pageFull: boolean, firstDeferredIndex: number | null): string | null {
  if (firstDeferredIndex !== null) return firstDeferredIndex <= 0 ? pageBase : pageIds[firstDeferredIndex - 1]
  return pageFull && pageIds.length ? pageIds[pageIds.length - 1] : null
}

export async function finalizeStalledPartialRefunds(opts: { limit?: number; maxLookups?: number; budgetMs?: number; nowMs?: number } = {}): Promise<PartialFinalizerResult> {
  const limit = opts.limit ?? 200, maxLookups = opts.maxLookups ?? 6, now = opts.nowMs ?? Date.now()
  const deadline = Date.now() + (opts.budgetMs ?? FINALIZER_BUDGET_MS)
  const out: PartialFinalizerResult = { scanned: 0, candidates: 0, deferredBackoff: 0, skippedBusy: 0, checked: 0, processed: 0, failed: 0, waiting: 0, review: 0, errors: 0, stoppedByBudget: false, deferredForNextRun: 0 }
  // Batch 7.3 (M-2) — discovery used to be `refundOpsInFlight == true` limit(200), UNORDERED and without a cursor: the
  // in-flight intents beyond the first 200 returned (review-flagged and backing-off operations stay in flight) could
  // never be discovered. Now: ONE bounded page in document-id order, resumed from a persisted cursor (round robin, wraps
  // at the end). An equality filter ordered by document id is served by the single-field index — no new index.
  const storedCursor = await readCursor(PARTIAL_DISCOVERY_CURSOR_KEY)
  const page = (after: string | null) => {
    let q = adminDb.collection('paymentIntents').where('refundOpsInFlight', '==', true).orderBy(FieldPath.documentId()).limit(limit)
    if (after) q = q.startAfter(after)
    return q.get()
  }
  let pageBase = storedCursor
  let snap = await page(pageBase)
  if (!snap.size && pageBase) { pageBase = null; snap = await page(null) }   // past the end: wrap to the start this run
  out.scanned = snap.size
  const pageIds = snap.docs.map(d => d.id)
  const pageIndex = new Map(pageIds.map((id, i) => [id, i]))
  /** Moves the cursor (compare-and-set from the value this run read: an overlapping run can never move it backwards). */
  const advance = async (firstDeferredIndex: number | null) => {
    const next = nextPartialDiscoveryCursor(pageBase, pageIds, snap.size >= limit, firstDeferredIndex)
    if (next !== storedCursor) await compareAndSetCursor(PARTIAL_DISCOVERY_CURSOR_KEY, storedCursor, next)
  }
  const all: PartialCandidate[] = []
  for (const d of snap.docs) {
    const intent = d.data() as Record<string, unknown>
    if (intent.provider !== undefined && intent.provider !== null && intent.provider !== 'razorpay') continue
    const paymentId = str(intent.paymentId)
    if (!paymentId) continue
    const counted = new Set(Object.keys((intent.gatewayRefundsPaise ?? {}) as object))
    for (const op of readOperations(intent.refundOperations)) {
      const due = partialRecoveryDue(op, counted, now)
      const checkId = recoveryCheckId(d.id, op.operationId)
      if (!due.due || !checkId) continue
      all.push({ checkId, orderId: d.id, registrationId: str(intent.registrationId), paymentId, currency: str(intent.currency) ?? 'INR', op, sinceMs: due.sinceMs, localCountedPaise: sumCounted(intent.gatewayRefundsPaise) })
    }
  }
  out.candidates = all.length
  if (!all.length) { await advance(null); return out }

  // the operations in back-off are skipped BEFORE ordering, so a long-pending one never holds a slot from a newer one
  const states: Array<Record<string, unknown> | undefined> = []
  for (let i = 0; i < all.length; i += 100) {
    const snaps = await adminDb.getAll(...all.slice(i, i + 100).map(c => adminDb.collection(PARTIAL_CHECKS_COLLECTION).doc(c.checkId)))
    states.push(...snaps.map(s => s.data()))
  }
  const due = all.filter((_, i) => { const n = states[i]?.nextCheckAtMs; return !(typeof n === 'number' && n > now) })
  out.deferredBackoff = all.length - due.length
  // Batch 7.3 (M-2) — in DISCOVERY order (intent id, then operation id), not oldest-first: each run checks the first due
  // operations after the cursor and the cursor moves just past them, a true round robin over every in-flight intent.
  // Oldest-first could starve: once a window held more due operations than the runs can check (an operation re-checks
  // hourly at most), older ones coming out of back-off always outranked the rest and the cursor never left the window.
  // Now every due operation is checked once per pass of the round robin. Deterministic.
  due.sort((a, b) => (pageIndex.get(a.orderId)! - pageIndex.get(b.orderId)!) || a.checkId.localeCompare(b.checkId))

  const runId = crypto.randomUUID()
  let reached = 0                      // due candidates this run got to (checked, or busy with another run)
  for (const c of due) {
    if (out.checked >= maxLookups) break
    if (Date.now() >= deadline) { out.stoppedByBudget = true; break }
    reached++
    if (!(await claimPartialCheck(c, runId, now))) { out.skippedBusy++; continue }
    out.checked++
    let outcome = 'error', detail = 'unknown', review = false, closed = false
    try {
      const [listing, payment] = await Promise.all([
        bounded(razorpay.payments.fetchMultipleRefund(c.paymentId, { count: REFUND_LIST_COUNT }) as Promise<{ items?: unknown }>, readTimeoutMs(FINALIZER_LOOKUP_TIMEOUT_MS, deadline)),
        bounded(razorpay.payments.fetch(c.paymentId) as unknown as Promise<Record<string, unknown>>, readTimeoutMs(FINALIZER_LOOKUP_TIMEOUT_MS, deadline)),
      ])
      const read = (r: { ok: true; value: unknown } | { ok: false }): GatewayRead => (r.ok ? { state: 'ok', value: r.value } : { state: 'failed' })
      const evidence = classifyRecoveryEvidence({ op: c.op, listing: read(listing), payment: read(payment), localCountedPaise: c.localCountedPaise })
      const items = listing.ok && Array.isArray(listing.value?.items) ? listing.value.items as unknown[] : null
      const decision = decidePartialRecovery({ evidence, items, payment: payment.ok ? payment.value : null, orderId: c.orderId, paymentId: c.paymentId, currency: c.currency, op: c.op })
      if (decision.action === 'wait') { out.waiting++; outcome = 'wait'; detail = decision.why }
      else if (decision.action === 'review') {
        out.review++; outcome = 'review'; detail = decision.why; review = true
        captureFinancialError(new Error(`partial refund not recovered: ${decision.why}`), { scope: 'refundFinalizer.partial_review', orderId: c.orderId, operationId: c.op.operationId, why: decision.why })
      } else if (!(await replayGatewayOutcome(decision.refund, payment.ok ? payment.value : {}, decision.status, now))) {
        out.errors++; outcome = 'error'; detail = 'webhook_replay_not_acknowledged'
      } else {
        // the operation's state AFTER the replay is the result: the webhook's own guards may have held it for review
        const after = readOperations((await adminDb.doc(`paymentIntents/${c.orderId}`).get()).get('refundOperations')).find(o => o.operationId === c.op.operationId)
        if (after && !isInFlight(after)) {
          closed = true; outcome = `applied_${decision.status}`; detail = `operation_${after.status}`
          if (decision.status === 'processed') out.processed++; else out.failed++
          await logAdminActionOrRecord({
            adminUid: 'system:refund_finalizer', actorRole: 'system', action: 'registration.refund_finalized_from_gateway',
            entityType: 'registration', entityId: c.registrationId ?? c.orderId, reason: `partial refund ${decision.status} at the gateway; its webhook never arrived`,
            metadata: { refundId: decision.refund.id, gatewayStatus: decision.status, amountPaise: c.op.amountPaise, paymentId: c.paymentId, orderId: c.orderId, operationId: c.op.operationId, partial: true },
            correlation: { registrationId: c.registrationId ?? undefined, refundId: decision.refund.id, paymentId: c.paymentId, orderId: c.orderId },
          })
        } else {
          out.review++; outcome = 'review'; detail = 'replayed_operation_still_in_flight'; review = true
          captureFinancialError(new Error('partial refund replayed but its operation is still in flight'), { scope: 'refundFinalizer.partial_review', orderId: c.orderId, operationId: c.op.operationId })
        }
      }
    } catch (err) {
      out.errors++; outcome = 'error'; detail = err instanceof Error ? err.name : 'error'
      captureFinancialError(err, { scope: 'refundFinalizer.partial_failed', orderId: c.orderId, operationId: c.op.operationId })
    }
    await recordPartialCheck(c, runId, { outcome, detail, review, closed, nowMs: now })
  }
  out.deferredForNextRun = Math.max(0, out.candidates - out.deferredBackoff - out.checked - out.skippedBusy)
  // Batch 7.3 (M-2) — the cursor never passes an intent with a due operation this run did not reach (lookup cap / budget).
  // A checked operation — whatever its outcome, incl. an error (it is backed off and re-checked) — a busy one (another run
  // holds it), one in back-off and one not due count as handled: the round robin returns to them on the next pass.
  const deferred = due.slice(reached)
  await advance(deferred.length ? Math.min(...deferred.map(c => pageIndex.get(c.orderId) ?? 0)) : null)
  console.log('[refund-finalizer:partial]', JSON.stringify(out))
  return out
}
