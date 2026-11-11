// P2.3 · WS3 — REPORT-ONLY refund recovery: the SERVER module. Server-only.
//
// Finds registration refund OPERATIONS whose final gateway result may never have reached RegisterDesk (a lost response,
// a missed webhook), READS the gateway's evidence for them and records it for a Super Admin. It is evidence, never a
// decision:
//   • the ONLY gateway calls are READS — payments.fetchMultipleRefund(paymentId, { count: 100 }) and payments.fetch(paymentId)
//     (the reads lib/refunds/refundOperationRecovery.ts already makes). Nothing is sent, created, retried or released;
//   • the ONLY writes are refundRecoveryChecks/{orderId}:{operationId} (one evidence record per operation — repeated runs
//     update it, never duplicate it) and, for a Super Admin manual check, its audit row in the SAME transaction.
//     A payment intent, refund operation, registration, refund record, settlement, hold or wallet is NEVER written;
//   • a matching gateway refund is shown as "awaiting normal confirmation": the operation completes only through the
//     existing webhook confirmation (or the existing P1-B Super Admin workflows).
//
// Discovery (candidates come from the AUTHORITATIVE operation map on the payment intent; the pointers below only say
// which intents to read, because an operation lives in a map and is not queryable platform-wide):
//   registrations paymentStatus refund_pending (a FINAL operation's claim)        → paymentOrderId
//   platformTransactions releaseHold.placedBy refund_operation (a PARTIAL's hold)  → gatewayOrderId
//   organizerRefundRequests status approved / processing (rr_{requestId} ops)     → orderId
//   registrationRefunds linked + organizer + gatewayStatus pending (accepted)     → gatewayOrderId
// Each pointer scan is bounded (POINTER_SCAN_MAX); a capped scan is reported as such. Candidates are processed OLDEST
// first (by attempt / claim time), at most RECOVERY_MAX_CANDIDATES gateway checks per run, within RECOVERY_BUDGET_MS, each
// read bounded by RECOVERY_LOOKUP_TIMEOUT_MS, stopping after RECOVERY_MAX_CONSECUTIVE_TIMEOUTS timeouts in a row.
// An operation re-checks only after its backoff (recoveryBackoffMs), and a per-operation lease (claimed in a
// transaction) keeps concurrent runs and manual checks from reading the gateway twice for the same operation.

import { createHash, randomUUID } from 'node:crypto'
import { FieldPath, FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit, logAdminActionOrRecord } from '@/lib/admin/audit'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { readOperations, isInFlight, sumCounted, REFUND_LIST_COUNT, type RefundOperation } from '@/lib/refunds/refundOperations'
import {
  recoveryEligibility, classifyRecoveryEvidence, recoveryQueue, recoveryCheckId, recoveryBackoffMs,
  RECOVERY_COLLECTION, RECOVERY_MAX_CANDIDATES, RECOVERY_CHECK_LEASE_MS, RECOVERY_MANUAL_MIN_INTERVAL_MS, RECOVERY_HISTORY_CAP,
  RECOVERY_LOOKUP_TIMEOUT_MS, RECOVERY_MAX_CONSECUTIVE_TIMEOUTS, RECOVERY_BUDGET_MS, RECOVERY_CLASSES,
  type CandidateType, type GatewayRead, type RecoveryClass, type RecoveryEvidence,
} from '@/lib/refunds/refundRecoveryRules'

type Doc = Record<string, unknown>
/** A pointer scan reads at most this many documents per source. */
export const POINTER_SCAN_MAX = 300
/** At most this many entries are returned in a run summary. */
const SUMMARY_ENTRIES_MAX = 50

const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
const ms = (v: unknown): number | null => { const t = v as { toMillis?: () => number } | null; return t && typeof t.toMillis === 'function' ? t.toMillis() : null }
const iso = (v: unknown): string | null => { const m = ms(v); return m === null ? null : new Date(m).toISOString() }

/** The gateway reads this module may make — READ methods only. The default is the Razorpay client, loaded on first use. */
export interface RecoveryGateway {
  fetchRefunds(paymentId: string): Promise<unknown>
  fetchPayment(paymentId: string): Promise<unknown>
}
async function defaultGateway(): Promise<RecoveryGateway> {
  const { razorpay } = await import('@/lib/razorpay/client')
  return {
    fetchRefunds: paymentId => razorpay.payments.fetchMultipleRefund(paymentId, { count: REFUND_LIST_COUNT }) as Promise<unknown>,
    fetchPayment: paymentId => razorpay.payments.fetch(paymentId) as Promise<unknown>,
  }
}

/** One bounded read: ok / timeout / failed (a rejected read is never retried here). */
async function boundedRead(fn: () => Promise<unknown>, timeoutMs: number): Promise<GatewayRead> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const work = fn().then((value): GatewayRead => ({ state: 'ok', value }), (): GatewayRead => ({ state: 'failed' }))
  const timeout = new Promise<GatewayRead>(resolve => { timer = setTimeout(() => resolve({ state: 'timeout' }), timeoutMs) })
  try { return await Promise.race([work, timeout]) } finally { if (timer) clearTimeout(timer) }
}

// ─── discovery ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface RecoveryCandidate {
  checkId: string; orderId: string; operationId: string; registrationId: string | null; paymentId: string
  type: CandidateType; sinceMs: number; operation: RefundOperation; localCountedPaise: number
}
export interface DeferredCandidate { checkId: string; orderId: string; operationId: string; reason: string; eligibleAtMs: number | null }

export interface Discovery {
  candidates: RecoveryCandidate[]
  /** in flight but not yet eligible ("Candidate not yet eligible — deferred") — nothing is looked up for them */
  notYetEligible: DeferredCandidate[]
  intentsRead: number
  /** a pointer source hit POINTER_SCAN_MAX: some candidates may not have been seen this run */
  capped: boolean
  /** a pointer source could not be read: discovery is incomplete */
  pointerErrors: string[]
}

async function pointerOrderIds(): Promise<{ ids: Set<string>; capped: boolean; errors: string[] }> {
  const ids = new Set<string>(), errors: string[] = []
  let capped = false
  const scan = async (name: string, q: FirebaseFirestore.Query, field: string) => {
    try {
      const s = await q.orderBy(FieldPath.documentId()).limit(POINTER_SCAN_MAX + 1).get()
      if (s.size > POINTER_SCAN_MAX) capped = true
      for (const d of s.docs.slice(0, POINTER_SCAN_MAX)) { const o = str(d.get(field)); if (o) ids.add(o) }
    } catch (err) { errors.push(name); captureFinancialError(err, { scope: 'refund_recovery.pointer_scan', source: name }) }
  }
  await Promise.all([
    scan('registrations refund_pending', adminDb.collection('registrations').where('paymentStatus', '==', 'refund_pending'), 'paymentOrderId'),
    scan('platformTransactions refund_operation hold', adminDb.collection('platformTransactions').where('releaseHold.placedBy', '==', 'refund_operation'), 'gatewayOrderId'),
    scan('organizerRefundRequests approved/processing', adminDb.collection('organizerRefundRequests').where('status', 'in', ['approved', 'processing']), 'orderId'),
    scan('registrationRefunds pending at gateway', adminDb.collection('registrationRefunds').where('status', '==', 'linked').where('origin', '==', 'organizer').where('metadata.gatewayStatus', '==', 'pending'), 'gatewayOrderId'),
  ])
  return { ids, capped, errors }
}

/** PURE over one intent — its operations as candidates / deferred (exported for the manual check and tests). */
export function candidatesOfIntent(orderId: string, intent: Doc, nowMs: number): { candidates: RecoveryCandidate[]; notYetEligible: DeferredCandidate[] } {
  const out = { candidates: [] as RecoveryCandidate[], notYetEligible: [] as DeferredCandidate[] }
  const provider = intent.provider
  const paymentId = str(intent.paymentId)
  if ((provider !== undefined && provider !== null && provider !== 'razorpay') || !paymentId) return out
  const counted = new Set(Object.keys((intent.gatewayRefundsPaise ?? {}) as object))
  const localCountedPaise = sumCounted(intent.gatewayRefundsPaise)
  for (const op of readOperations(intent.refundOperations)) {
    const checkId = recoveryCheckId(orderId, op.operationId)
    if (!checkId) continue
    const e = recoveryEligibility(op, { countedRefundIds: counted, nowMs })
    if (e.eligible) out.candidates.push({ checkId, orderId, operationId: op.operationId, registrationId: str(intent.registrationId), paymentId, type: e.type, sinceMs: e.sinceMs, operation: op, localCountedPaise })
    else if (e.eligibleAtMs !== null) out.notYetEligible.push({ checkId, orderId, operationId: op.operationId, reason: e.reason, eligibleAtMs: e.eligibleAtMs })
  }
  return out
}

export async function discoverRecoveryCandidates(nowMs: number): Promise<Discovery> {
  const p = await pointerOrderIds()
  const ids = [...p.ids].filter(id => /^[A-Za-z0-9_-]{1,120}$/.test(id))
  const out: Discovery = { candidates: [], notYetEligible: [], intentsRead: 0, capped: p.capped, pointerErrors: p.errors }
  for (let i = 0; i < ids.length; i += 100) {
    const snaps = await adminDb.getAll(...ids.slice(i, i + 100).map(id => adminDb.collection('paymentIntents').doc(id)))
    for (const s of snaps) {
      if (!s.exists) continue
      out.intentsRead++
      const r = candidatesOfIntent(s.id, s.data() as Doc, nowMs)
      out.candidates.push(...r.candidates); out.notYetEligible.push(...r.notYetEligible)
    }
  }
  out.candidates.sort((a, b) => a.sinceMs - b.sinceMs || a.checkId.localeCompare(b.checkId))   // OLDEST first
  return out
}

// ─── claim / gather / record ───────────────────────────────────────────────────────────────────────────────────────

type Claim = 'claimed' | 'backoff' | 'busy' | 'too_soon'

/** Take this operation's check lease (one transaction). A run respects the backoff; a manual check the minimum interval. */
async function claimCheck(c: RecoveryCandidate, runId: string, nowMs: number, manual: boolean): Promise<Claim> {
  const ref = adminDb.collection(RECOVERY_COLLECTION).doc(c.checkId)
  return adminDb.runTransaction<Claim>(async tx => {
    const snap = await tx.get(ref)
    const d = (snap.data() ?? {}) as Doc
    const lease = d.lease as { runId?: unknown; untilMs?: unknown } | undefined
    if (lease && lease.runId !== runId && typeof lease.untilMs === 'number' && lease.untilMs > nowMs) return 'busy'
    if (!manual) { const next = ms(d.nextCheckAt); if (next !== null && next > nowMs) return 'backoff' }
    else { const last = ms(d.lastCheckedAt); if (last !== null && nowMs - last < RECOVERY_MANUAL_MIN_INTERVAL_MS) return 'too_soon' }
    tx.set(ref, {
      checkId: c.checkId, orderId: c.orderId, operationId: c.operationId, registrationId: c.registrationId, paymentId: c.paymentId,
      ...(snap.exists ? {} : { firstSeenAt: Timestamp.fromMillis(nowMs), checks: 0 }),
      lease: { runId, untilMs: nowMs + RECOVERY_CHECK_LEASE_MS },
    }, { merge: true })
    return 'claimed'
  })
}

/** The two READS for one candidate (the payment is read only when the list was read). */
async function gatherEvidence(c: RecoveryCandidate, gw: RecoveryGateway, timeoutMs: number, onRead: (r: GatewayRead) => boolean): Promise<RecoveryEvidence> {
  const listing = await boundedRead(() => gw.fetchRefunds(c.paymentId), timeoutMs)
  const halt = onRead(listing)
  const payment: GatewayRead = listing.state === 'ok' && !halt ? await boundedRead(() => gw.fetchPayment(c.paymentId), timeoutMs) : { state: 'skipped' }
  if (payment.state !== 'skipped') onRead(payment)
  return classifyRecoveryEvidence({ op: c.operation, listing, payment, localCountedPaise: c.localCountedPaise })
}

export const recoveryAuditIdFor = (checkId: string, requestId: string) => `rrc_${createHash('sha256').update(checkId).digest('hex').slice(0, 24)}_${requestId}`

/** Record the evidence (one transaction): only while this run still holds the lease; the operation is re-read, never written. */
async function recordEvidence(c: RecoveryCandidate, ev: RecoveryEvidence, runId: string, by: string, audit: { adminUid: string; requestId: string } | null): Promise<{ recorded: boolean; queue: string; stillInFlight: boolean }> {
  const ref = adminDb.collection(RECOVERY_COLLECTION).doc(c.checkId)
  const intentRef = adminDb.collection('paymentIntents').doc(c.orderId)
  return adminDb.runTransaction(async tx => {
    const [snap, intentSnap] = await tx.getAll(ref, intentRef)
    const d = (snap.data() ?? {}) as Doc
    if ((d.lease as { runId?: unknown } | undefined)?.runId !== runId) return { recorded: false, queue: String(d.queue ?? ''), stillInFlight: false }
    const op = readOperations(intentSnap.get('refundOperations')).find(o => o.operationId === c.operationId) ?? null
    const stillInFlight = !!op && isInFlight(op)
    const queue = recoveryQueue(ev.classification, stillInFlight)
    const now = Date.now(), checks = (typeof d.checks === 'number' ? d.checks : 0) + 1
    const history = [...(Array.isArray(d.history) ? d.history as Doc[] : []), { atMs: now, by, classification: ev.classification, detail: ev.detail }].slice(-RECOVERY_HISTORY_CAP)
    tx.set(ref, {
      candidateType: c.type, operationKind: c.operation.kind, operationAmountPaise: c.operation.amountPaise,
      // the LOCAL operation as it stands now (read, never changed) — the evidence never overrides it
      operationStatus: op?.status ?? 'missing', localRefundId: op?.refundId ?? null, operationChangedDuringCheck: !op || op.status !== c.operation.status || op.refundId !== c.operation.refundId,
      classification: ev.classification, conclusive: ev.conclusive, detail: ev.detail, queue,
      matchedRefundId: ev.matched?.refundId ?? null, matchedAmountPaise: ev.matched?.amountPaise ?? null, matchedGatewayStatus: ev.matched?.gatewayStatus ?? null,
      listedCount: ev.listedCount, possiblyTruncated: ev.possiblyTruncated, listedLiveRefundsPaise: ev.listedLiveRefundsPaise, listedProcessedPaise: ev.listedProcessedPaise,
      gatewayAmountRefundedPaise: ev.gatewayAmountRefundedPaise, localCountedPaise: ev.localCountedPaise,
      evidenceSource: 'gateway_read_only', checks, lastCheckedAt: Timestamp.fromMillis(now), lastCheckedBy: by,
      nextCheckAt: Timestamp.fromMillis(now + recoveryBackoffMs(checks)), history, lease: FieldValue.delete(),
    }, { merge: true })
    if (audit) {
      stageAdminAudit(tx, {
        adminUid: audit.adminUid, actorRole: 'super_admin', action: 'finance.refund_recovery_checked', entityType: 'refund_recovery', entityId: c.checkId,
        metadata: { requestId: audit.requestId, checkId: c.checkId, operationId: c.operationId, candidateType: c.type, classification: ev.classification, conclusive: ev.conclusive, detail: ev.detail, matchedRefundId: ev.matched?.refundId ?? null, readOnly: true },
        correlation: { orderId: c.orderId, paymentId: c.paymentId, registrationId: c.registrationId ?? undefined },
      }, recoveryAuditIdFor(c.checkId, audit.requestId))
    }
    return { recorded: true, queue, stillInFlight }
  })
}

/** Release a lease this run took but did not record (a halted / failed check) — the next run may check again. */
async function releaseCheck(checkId: string, runId: string): Promise<void> {
  const ref = adminDb.collection(RECOVERY_COLLECTION).doc(checkId)
  await adminDb.runTransaction(async tx => {
    const s = await tx.get(ref)
    if ((s.get('lease') as { runId?: unknown } | undefined)?.runId === runId) tx.update(ref, { lease: FieldValue.delete() })
  }).catch(err => captureFinancialError(err, { scope: 'refund_recovery.release_lease', checkId }))
}

// ─── the run ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface RecoveryRunSummary {
  mode: 'report'
  startedAt: string; finishedAt: string
  discovered: number; notYetEligible: number; intentsRead: number; discoveryCapped: boolean; pointerErrors: string[]
  checked: number; recorded: number
  deferredBackoff: number; skippedBusy: number
  byClassification: Record<RecoveryClass, number>
  lookupTimeouts: number; gatewayHalted: boolean; stoppedByBudget: boolean; stoppedByLimit: boolean
  entries: Array<{ checkId: string; type: CandidateType; classification: RecoveryClass | null; detail: string }>
  deferredEntries: DeferredCandidate[]
}

export interface RunOptions {
  /** who started it: a Super Admin uid ('admin:<uid>' is recorded) — there is no automatic schedule */
  by: string
  limit?: number; budgetMs?: number; lookupTimeoutMs?: number; clock?: () => number; nowMs?: number
  gateway?: RecoveryGateway
}

/**
 * ONE bounded, REPORT-ONLY evidence run. At most RECOVERY_MAX_CANDIDATES gateway checks, oldest first; a check starts
 * only when two reads still fit in the budget; stops after RECOVERY_MAX_CONSECUTIVE_TIMEOUTS timeouts in a row.
 */
export async function runRefundRecoveryCheck(opts: RunOptions): Promise<RecoveryRunSummary> {
  const clock = opts.clock ?? Date.now
  const started = clock()
  const nowMs = opts.nowMs ?? Date.now()
  const limit = Math.max(1, Math.min(opts.limit ?? RECOVERY_MAX_CANDIDATES, RECOVERY_MAX_CANDIDATES))
  const budget = Math.max(0, Math.min(opts.budgetMs ?? RECOVERY_BUDGET_MS, RECOVERY_BUDGET_MS))
  const timeoutMs = Math.max(1, Math.min(opts.lookupTimeoutMs ?? RECOVERY_LOOKUP_TIMEOUT_MS, RECOVERY_LOOKUP_TIMEOUT_MS))
  const runId = `run_${randomUUID().replace(/-/g, '')}`
  const s: RecoveryRunSummary = {
    mode: 'report', startedAt: new Date(started).toISOString(), finishedAt: '',
    discovered: 0, notYetEligible: 0, intentsRead: 0, discoveryCapped: false, pointerErrors: [], checked: 0, recorded: 0,
    deferredBackoff: 0, skippedBusy: 0, byClassification: Object.fromEntries(RECOVERY_CLASSES.map(k => [k, 0])) as Record<RecoveryClass, number>,
    lookupTimeouts: 0, gatewayHalted: false, stoppedByBudget: false, stoppedByLimit: false, entries: [], deferredEntries: [],
  }
  const d = await discoverRecoveryCandidates(nowMs)
  Object.assign(s, { discovered: d.candidates.length, notYetEligible: d.notYetEligible.length, intentsRead: d.intentsRead, discoveryCapped: d.capped, pointerErrors: d.pointerErrors, deferredEntries: d.notYetEligible.slice(0, SUMMARY_ENTRIES_MAX) })
  let gw: RecoveryGateway | null = opts.gateway ?? null
  let consecutive = 0
  const onRead = (r: GatewayRead) => {
    if (r.state === 'timeout') { s.lookupTimeouts++; if (++consecutive >= RECOVERY_MAX_CONSECUTIVE_TIMEOUTS) s.gatewayHalted = true } else consecutive = 0
    return s.gatewayHalted
  }
  for (const c of d.candidates) {
    if (s.gatewayHalted) break
    if (s.checked >= limit) { s.stoppedByLimit = true; break }
    if (clock() - started + 2 * timeoutMs > budget) { s.stoppedByBudget = true; break }
    const claim = await claimCheck(c, runId, nowMs, false)
    if (claim === 'backoff') { s.deferredBackoff++; continue }
    if (claim !== 'claimed') { s.skippedBusy++; continue }
    s.checked++
    try {
      gw ??= await defaultGateway()
      const ev = await gatherEvidence(c, gw, timeoutMs, onRead)
      const r = await recordEvidence(c, ev, runId, opts.by, null)
      if (r.recorded) { s.recorded++; s.byClassification[ev.classification]++ }
      if (s.entries.length < SUMMARY_ENTRIES_MAX) s.entries.push({ checkId: c.checkId, type: c.type, classification: r.recorded ? ev.classification : null, detail: r.recorded ? ev.detail : 'lease_lost' })
    } catch (err) {
      captureFinancialError(err, { scope: 'refund_recovery.check_failed', checkId: c.checkId })
      await releaseCheck(c.checkId, runId)
      if (s.entries.length < SUMMARY_ENTRIES_MAX) s.entries.push({ checkId: c.checkId, type: c.type, classification: null, detail: 'check_failed' })
    }
  }
  s.finishedAt = new Date(clock()).toISOString()
  return s
}

/** The Super Admin run: the bounded run + ONE audit row for it (an audit failure is recorded, never hidden). */
export async function runRefundRecoveryCheckAsAdmin(adminUid: string, opts: Omit<RunOptions, 'by'> = {}): Promise<{ summary: RecoveryRunSummary; auditRecorded: boolean }> {
  const summary = await runRefundRecoveryCheck({ ...opts, by: `admin:${adminUid}` })
  const auditRecorded = await logAdminActionOrRecord({
    adminUid, actorRole: 'super_admin', action: 'finance.refund_recovery_run', entityType: 'refund_recovery', entityId: 'refund_recovery_run',
    metadata: { mode: 'report', readOnly: true, discovered: summary.discovered, checked: summary.checked, recorded: summary.recorded, byClassification: summary.byClassification, lookupTimeouts: summary.lookupTimeouts, gatewayHalted: summary.gatewayHalted, stoppedByBudget: summary.stoppedByBudget, stoppedByLimit: summary.stoppedByLimit, discoveryCapped: summary.discoveryCapped },
  })
  return { summary, auditRecorded }
}

// ─── one operation (Super Admin manual check) ─────────────────────────────────────────────────────────────────────

export interface RecoveryCheckView {
  checkId: string; orderId: string; operationId: string; registrationId: string | null; paymentId: string | null
  candidateType: string | null; operationKind: string | null; operationAmountPaise: number | null; operationStatus: string | null; localRefundId: string | null
  classification: string | null; conclusive: boolean; detail: string | null; queue: string | null
  matchedRefundId: string | null; matchedAmountPaise: number | null; matchedGatewayStatus: string | null
  listedCount: number | null; possiblyTruncated: boolean; listedLiveRefundsPaise: number | null; gatewayAmountRefundedPaise: number | null; localCountedPaise: number | null
  checks: number; firstSeenAt: string | null; lastCheckedAt: string | null; nextCheckAt: string | null; lastCheckedBy: string | null
  history: Array<{ at: string; by: string; classification: string; detail: string }>
}
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
export function toRecoveryCheckView(id: string, d: Doc): RecoveryCheckView {
  return {
    checkId: id, orderId: String(d.orderId ?? ''), operationId: String(d.operationId ?? ''), registrationId: str(d.registrationId), paymentId: str(d.paymentId),
    candidateType: str(d.candidateType), operationKind: str(d.operationKind), operationAmountPaise: n(d.operationAmountPaise), operationStatus: str(d.operationStatus), localRefundId: str(d.localRefundId),
    classification: str(d.classification), conclusive: d.conclusive === true, detail: str(d.detail), queue: str(d.queue),
    matchedRefundId: str(d.matchedRefundId), matchedAmountPaise: n(d.matchedAmountPaise), matchedGatewayStatus: str(d.matchedGatewayStatus),
    listedCount: n(d.listedCount), possiblyTruncated: d.possiblyTruncated === true, listedLiveRefundsPaise: n(d.listedLiveRefundsPaise), gatewayAmountRefundedPaise: n(d.gatewayAmountRefundedPaise), localCountedPaise: n(d.localCountedPaise),
    checks: n(d.checks) ?? 0, firstSeenAt: iso(d.firstSeenAt), lastCheckedAt: iso(d.lastCheckedAt), nextCheckAt: iso(d.nextCheckAt), lastCheckedBy: str(d.lastCheckedBy),
    history: (Array.isArray(d.history) ? d.history as Doc[] : []).map(h => ({ at: new Date(n(h.atMs) ?? 0).toISOString(), by: String(h.by ?? ''), classification: String(h.classification ?? ''), detail: String(h.detail ?? '') })),
  }
}

export type ManualCheckResult =
  | { ok: true; outcome: 'checked'; replayed: boolean; check: RecoveryCheckView }
  | { ok: true; outcome: 'deferred'; reason: string; eligibleAt: string }
  | { ok: false; status: number; code: string; error: string }

/** A Super Admin checks ONE operation now (READ-ONLY; idempotent per requestId; audited with the evidence). */
export async function checkRefundOperationNow(input: { orderId: string; operationId: string; adminUid: string; requestId: string; gateway?: RecoveryGateway; lookupTimeoutMs?: number }): Promise<ManualCheckResult> {
  const checkId = recoveryCheckId(input.orderId, input.operationId)
  if (!checkId) return { ok: false, status: 400, code: 'INVALID_REF', error: 'The order or operation id is not valid.' }
  const ref = adminDb.collection(RECOVERY_COLLECTION).doc(checkId)
  const auditRef = adminDb.collection('adminAuditLogs').doc(recoveryAuditIdFor(checkId, input.requestId))
  const [auditSnap, intentSnap] = await adminDb.getAll(auditRef, adminDb.collection('paymentIntents').doc(input.orderId))
  if (auditSnap.exists) {
    if (auditSnap.get('action') !== 'finance.refund_recovery_checked' || auditSnap.get('entityId') !== checkId) return { ok: false, status: 409, code: 'REQUEST_ID_REUSED', error: 'This requestId was already used for something else.' }
    const cur = await ref.get()
    return { ok: true, outcome: 'checked', replayed: true, check: toRecoveryCheckView(checkId, (cur.data() ?? {}) as Doc) }
  }
  if (!intentSnap.exists) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Payment record not found.' }
  const nowMs = Date.now()
  const all = candidatesOfIntent(input.orderId, intentSnap.data() as Doc, nowMs)
  const c = all.candidates.find(x => x.operationId === input.operationId)
  if (!c) {
    const def = all.notYetEligible.find(x => x.operationId === input.operationId)
    if (def && def.eligibleAtMs !== null) return { ok: true, outcome: 'deferred', reason: def.reason, eligibleAt: new Date(def.eligibleAtMs).toISOString() }
    return { ok: false, status: 409, code: 'NOT_A_CANDIDATE', error: 'This refund operation is not awaiting a gateway result (it is complete, failed, never sent, or not a Razorpay payment) — nothing to check.' }
  }
  const runId = `manual_${input.requestId}`
  const claim = await claimCheck(c, runId, nowMs, true)
  if (claim === 'busy') return { ok: false, status: 409, code: 'CHECK_IN_PROGRESS', error: 'This operation is being checked right now. Try again in a minute.' }
  if (claim === 'too_soon') return { ok: false, status: 429, code: 'CHECKED_RECENTLY', error: 'This operation was checked less than 2 minutes ago.' }
  try {
    const gw = input.gateway ?? await defaultGateway()
    const ev = await gatherEvidence(c, gw, Math.max(1, Math.min(input.lookupTimeoutMs ?? RECOVERY_LOOKUP_TIMEOUT_MS, RECOVERY_LOOKUP_TIMEOUT_MS)), () => false)
    const r = await recordEvidence(c, ev, runId, `admin:${input.adminUid}`, { adminUid: input.adminUid, requestId: input.requestId })
    if (!r.recorded) return { ok: false, status: 409, code: 'CHECK_IN_PROGRESS', error: 'Another check took over this operation — nothing was recorded.' }
    return { ok: true, outcome: 'checked', replayed: false, check: toRecoveryCheckView(checkId, ((await ref.get()).data() ?? {}) as Doc) }
  } catch (err) {
    await releaseCheck(checkId, runId)
    throw err
  }
}

export async function getRecoveryCheck(checkId: string): Promise<RecoveryCheckView | null> {
  if (!/^[A-Za-z0-9_:-]{1,220}$/.test(checkId)) return null
  const s = await adminDb.collection(RECOVERY_COLLECTION).doc(checkId).get()
  return s.exists ? toRecoveryCheckView(s.id, s.data() as Doc) : null
}
