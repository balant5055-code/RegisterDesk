// P2.3 · WS4-B step 3 — `resume_pending_loss`: the SERVER action. Server-only. It CAN move money — only through the existing
// applyDisputeLoss (the canonical reversal + the WS4-D3 transaction 3), with the dispute's OWN recorded ptxId.
//
// FENCED (step 3 correction). dispute.lossResume carries a monotonic `generation`; a request owns the resume only while
// lossResume.{requestId, generation} are its own (disputeLossResumeRules.resumeOwnership). Lease ages use server time only.
// Every stage below is a separate step; a request that has lost ownership at ANY stage writes nothing authoritative — it
// records only its own non-authoritative 'dispute.loss_resume_superseded' audit and answers 409 SUPERSEDED.
//
//   A · AUTHORIZE (transaction; every read before any write)
//       new request  → every condition proven on fresh records (resumeBlockers, incl. the server-time lease); writes
//                      lossResume { generation: previous + 1, requestId, state 'authorized', authorizedAt (server), previous
//                      owner, … } + audit 'dispute.loss_resume_authorized' (records the previous requestId / generation).
//                      Taking over an EXPIRED lease is a new generation; when that abandoned request's reversal already
//                      committed (row 'disputed'), the takeover may only complete the bookkeeping (it can never reverse).
//       same request → fingerprint must match (else REQUEST_ID_REUSED); recorded outcome → replayed; it continues ONLY while
//                      it still owns its generation — otherwise SUPERSEDED (no money, no owner change).
//   CLAIM (transaction, immediately before the money): re-reads the dispute, the authorization, the row, the intent (refunds),
//       the LOST deliveries and the other disputes on the row; proves ownership; decides the path on what it reads NOW:
//         loss applied → 'already_applied' · row 'disputed' → 'finalize_only' (D3 reconstruction, never a reversal) ·
//         row 'completed' + every resume condition still true (lock rule excepted; expected net still equal) → 'reversal',
//         writing state 'executing' + executingAt (server) + claimGeneration · anything else → 'not_completed' (blockers).
//   B · MONEY (path 'reversal' only): applyDisputeLoss(disputeId, ptxId, { fence }) — idempotent on the row's status, and
//       FENCED inside the canonical reversal transaction (resumeExecutionFence): it reverses only while THIS request still
//       holds its generation's execution claim AND every full-loss condition still holds on the records read in that same
//       transaction. A stale generation (taken over), or a dispute that turned WON / changed amount since the claim, is
//       rejected before any write — no lossError, no transaction 3.
//   C · COMPLETE (transaction, fenced): only the OWNER (and, on path 'reversal', the holder of the execution claim of its
//       generation) writes the authoritative outcome — lossResume.state / completedAt (server) / outcome + audit
//       'dispute.loss_resume_completed' (one per request, create()). A non-owner writes no lossResume, releases nothing and
//       overwrites no outcome.
//
// STEP 4 — confirm_full_loss (S5: a clean signed LOST recorded while the dispute was already IN REVIEW) runs this same pipeline
// in mode 'confirm' (the request's own validated action): one lossResume, one generation counter and one lease shared with
// resume_pending_loss, so the two exclude each other. Only the eligibility differs (resumeBlockers mode 'confirm': status
// 'review', 'lost_while_in_review' required, D1's strict reason allowlist, no WON evidence) — checked at A, at the CLAIM and
// atomically in the fence. The dispute stays 'review' through the money; the owner's completion writes status / outcome
// 'lost', closes the review (D3) and records adminConfirmation ONLY once the reversal is proven applied (D2). Audit (D4):
// 'dispute.full_loss_confirm_authorized' and, on success only, 'dispute.full_loss_confirmed'.
//
// Attribution is never guessed: applyDisputeLoss does not say whether THIS call's reversal committed (a concurrent webhook or
// an earlier attempt may have), so path 'reversal' records the initiator as UNKNOWN; a reversal observed before this request's
// first claim is 'observed_other_path'; no reversal at all is 'none'.

import { createHash } from 'node:crypto'
import { FieldValue, Timestamp, type DocumentSnapshot } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import { applyDisputeLoss } from '@/lib/disputes/paymentDisputes'
import { reconstructLossSummary, reconstructPartialLossSummary } from '@/lib/disputes/disputeLossSummary'
import { finalizeBlockers, finalizeBlockerLabel } from '@/lib/disputes/disputeLossFinalizeRules'
import type { ReversalFence, ReversalFenceReader } from '@/lib/firebase/firestore/platformTransactions'
import {
  resumeBlockers, resumeBlockerLabel, resumeRequestFingerprint, recordedResumePtxId, RESUME_LOSS_ACTION, type ResumeRequest,
  resumeLockState, resumeGenerationOf, resumeOwnership, resumeTakeoverRecoverable, timestampMillis, RESUME_LIVE_STATES,
  ExecutionFenceError, executionFenceOf, executionFenceVerdict, type ExecutionFenceKind,
  CONFIRM_LOSS_ACTION, CONFIRM_RESOLVABLE_REASONS, lossActionMode, type LossActionMode,
} from '@/lib/disputes/disputeLossResumeRules'
// WS4-C — confirm_partial_loss (mode 'partial'): the same pipeline; its money step is the partial-loss ledger transaction
import { applyDisputePartialLoss } from '@/lib/disputes/disputePartialLoss'
import { DISPUTE_CHARGEBACKS_FIELD } from '@/lib/disputes/disputeChargebackReservation'
import {
  CONFIRM_PARTIAL_LOSS_ACTION, PARTIAL_RESOLVABLE_REASONS, partialTakeoverRecoverable, partialLossRowId, partialLossDisputeIds,
} from '@/lib/disputes/disputePartialLossRules'

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)

export const RESUME_AUTHORIZED_ACTION = 'dispute.loss_resume_authorized' as const
export const RESUME_COMPLETED_ACTION = 'dispute.loss_resume_completed' as const
export const RESUME_SUPERSEDED_ACTION = 'dispute.loss_resume_superseded' as const
// step 4 (D4) — confirm_full_loss: its own authorization fact and its own SUCCESS fact. A confirm request that ends without the
// loss applied (not_completed / refused) records that end as 'dispute.loss_resume_completed' (metadata.action confirm_full_loss)
// — 'dispute.full_loss_confirmed' is written ONLY when the reversal is proven applied. Superseded: the shared action above.
export const CONFIRM_AUTHORIZED_ACTION = 'dispute.full_loss_confirm_authorized' as const
export const CONFIRM_CONFIRMED_ACTION = 'dispute.full_loss_confirmed' as const
// WS4-C — confirm_partial_loss: its own authorization fact and its own SUCCESS fact (written only once the partial loss is
// proven applied); every other end is 'dispute.loss_resume_completed' (metadata.action confirm_partial_loss)
export const PARTIAL_AUTHORIZED_ACTION = 'dispute.partial_loss_confirm_authorized' as const
export const PARTIAL_CONFIRMED_ACTION = 'dispute.partial_loss_confirmed' as const
const authorizedActionFor = (mode: LossActionMode) => (mode === 'confirm' ? CONFIRM_AUTHORIZED_ACTION : mode === 'partial' ? PARTIAL_AUTHORIZED_ACTION : RESUME_AUTHORIZED_ACTION)
const requestActionOf = (mode: LossActionMode) => (mode === 'confirm' ? CONFIRM_LOSS_ACTION : mode === 'partial' ? CONFIRM_PARTIAL_LOSS_ACTION : RESUME_LOSS_ACTION)
/** confirm and partial both turn a dispute's review into a recorded loss (status 'lost', review resolution, adminConfirmation) */
const confirmsReview = (mode: LossActionMode) => mode === 'confirm' || mode === 'partial'
const resolvableFor = (mode: LossActionMode) => (mode === 'partial' ? PARTIAL_RESOLVABLE_REASONS : CONFIRM_RESOLVABLE_REASONS)
export function resumeAuditIds(disputeId: string, requestId: string) {
  const h = createHash('sha256').update(disputeId).digest('hex').slice(0, 24)
  return { authorized: `dsprsm_${h}_${requestId}`, completed: `dsprsmd_${h}_${requestId}`, superseded: `dsprsms_${h}_${requestId}` }
}

export type ResumeOutcome = 'reversal_completed' | 'recovered_committed_reversal' | 'already_applied' | 'refused' | 'not_completed' | 'superseded'
/** who made the effective reversal, as far as it can be PROVEN ('performed' is never asserted — see the header) */
export type ReversalAttribution = 'unknown' | 'observed_other_path' | 'none' | 'superseded'
export type ResumeResult =
  | { ok: true; replayed: boolean; outcome: Extract<ResumeOutcome, 'reversal_completed' | 'recovered_committed_reversal' | 'already_applied'>; generation: number | null; reversalAttribution: ReversalAttribution; initiatedReversal: boolean | null; debitedPaise: number | null; debitKnown: boolean | null }
  | { ok: false; status: number; code: string; error: string; outcome?: ResumeOutcome; replayed?: boolean; blockers?: Array<{ code: string; label: string }> }

export type ResumePath = 'reversal' | 'finalize_only' | 'already_applied' | 'not_completed'
/** what an authorized request carries to the later stages (its generation is fixed for its whole life) */
export interface ResumeTicket { generation: number; ptxId: string; fingerprint: string }
/** the mode a request runs in — fixed by its own (validated) action, never by the record it acts on */
const modeOf = (input: { action?: string }): LossActionMode => lossActionMode(input)
export interface ResumeClaim { path: ResumePath; blockers: string[]; priorClaim: boolean }
type Input = ResumeRequest & { adminUid: string }

const disputesCol = () => adminDb.collection(PAYMENT_DISPUTES)
const auditCol = () => adminDb.collection('adminAuditLogs')
const REUSED: ResumeResult = { ok: false, status: 409, code: 'REQUEST_ID_REUSED', error: 'This requestId was already used for a different request.' }
const STATE_INVALID: ResumeResult = { ok: false, status: 409, code: 'RESUME_STATE_INVALID', error: 'The dispute\'s resume record is malformed — nothing was changed; it must be inspected.' }

/** the outcome of a request (its completed / superseded audit metadata), as the API reports it */
function resultFromMeta(m: Doc, replayed: boolean): ResumeResult {
  const outcome = m.outcome as ResumeOutcome
  if (outcome === 'reversal_completed' || outcome === 'recovered_committed_reversal' || outcome === 'already_applied') {
    return {
      ok: true, replayed, outcome, generation: typeof m.generation === 'number' ? m.generation : null,
      reversalAttribution: (m.reversalAttribution as ReversalAttribution) ?? 'unknown',
      initiatedReversal: typeof m.initiatedReversal === 'boolean' ? m.initiatedReversal : null,
      debitedPaise: typeof m.debitedPaise === 'number' ? m.debitedPaise : null, debitKnown: typeof m.debitKnown === 'boolean' ? m.debitKnown : null,
    }
  }
  if (outcome === 'superseded') {
    return m.fence === 'state_invalid'
      ? { ...STATE_INVALID, outcome, replayed } as ResumeResult
      : { ok: false, status: 409, code: 'SUPERSEDED', error: 'A newer resume request took over this dispute. This request changed nothing authoritative; reload before acting again.', outcome, replayed }
  }
  const blockers = Array.isArray(m.blockers) ? (m.blockers as string[]).map(c => ({ code: c, label: resumeBlockerLabel(c) })) : undefined
  return outcome === 'refused'
    ? { ok: false, status: 409, code: 'LOSS_REVERSAL_REFUSED', error: 'The reversal was refused (recorded for review). Nothing was debited.', outcome, replayed }
    : { ok: false, status: 409, code: 'NOT_COMPLETED', error: m.action === CONFIRM_LOSS_ACTION ? 'The full loss was not confirmed; the dispute stays in review.' : m.action === CONFIRM_PARTIAL_LOSS_ACTION ? 'The partial loss was not confirmed; nothing was reversed by this request.' : 'The pending loss was not resumed.', outcome, replayed, ...(blockers ? { blockers } : {}) }
}
const fromAudit = (snap: DocumentSnapshot, replayed: boolean) => resultFromMeta(rec(snap.get('metadata')), replayed)
/** the server's "now" for lease ages: the transaction snapshot's read time (never the caller's clock) */
const readMillis = (snap: DocumentSnapshot) => snap.readTime.toMillis()

/** the reads eligibility needs (inside the transaction, before any write). Exported (step 5, additive) so the read-only
 *  loss view (lib/disputes/disputeLossView.ts) evaluates EXACTLY these reads — never a second copy of them. */
export async function readEligibility(tx: ReversalFenceReader, disputeId: string, d: Doc, ptxId: string | null, mode?: LossActionMode) {
  const intentId = str(d.orderId) && /^[A-Za-z0-9_-]{1,200}$/.test(String(d.orderId)) ? String(d.orderId) : null
  // WS4-C — partial mode only: THIS dispute's own partial-loss negative row (its recorded share, once applied)
  const reg = str(d.registrationId)
  const partialRowId = mode === 'partial' && reg && /^[A-Za-z0-9_-]{1,150}$/.test(reg) ? partialLossRowId(reg, disputeId) : null
  const [rowSnap, intentSnap, partialSnap] = await Promise.all([
    ptxId ? tx.get(adminDb.collection('platformTransactions').doc(ptxId)) : Promise.resolve(null),
    intentId ? tx.get(adminDb.collection('paymentIntents').doc(intentId)) : Promise.resolve(null),
    partialRowId ? tx.get(adminDb.collection('platformTransactions').doc(partialRowId)) : Promise.resolve(null),
  ])
  const [othersSnap, lostSnap] = await Promise.all([
    ptxId ? tx.get(disputesCol().where('ptxId', '==', ptxId).limit(10)) : Promise.resolve(null),
    tx.get(disputesCol().doc(disputeId).collection('deliveries').where('eventType', '==', 'payment.dispute.lost').limit(20)),
  ])
  return {
    row: rowSnap?.exists ? rowSnap.data() as Doc : null, intent: intentSnap?.exists ? intentSnap.data() as Doc : null, intentId,
    others: (othersSnap?.docs ?? []).map(x => ({ id: x.id, status: x.get('status'), lossApplied: x.get('lossApplied') })), othersCapped: (othersSnap?.size ?? 0) >= 10,
    lostDeliveries: lostSnap.docs.map(x => ({ amountPaise: x.get('amountPaise'), amountDeductedPaise: x.get('amountDeductedPaise'), key: x.id })),
    ...(partialRowId ? { partialRow: partialSnap?.exists ? partialSnap.data() as Doc : null, partialRowId } : {}),
  }
}

/** the financial state as observed now (for a superseded record): read BEFORE any write */
async function observe(tx: FirebaseFirestore.Transaction, d: Doc | null, ptxId: string | null): Promise<Doc> {
  const rowSnap = ptxId ? await tx.get(adminDb.collection('platformTransactions').doc(ptxId)) : null
  const loss = rec(d?.loss)
  return {
    lossApplied: d?.lossApplied === true, rowStatus: rowSnap?.exists ? rowSnap.get('status') ?? null : null,
    debitedPaise: typeof loss.debitedPaise === 'number' ? loss.debitedPaise : null, debitKnown: typeof loss.debitKnown === 'boolean' ? loss.debitKnown : null,
    reversedByThisDelivery: loss.reversedByThisDelivery === true, lossSource: loss.source ?? null,
  }
}

/** this request's OWN non-authoritative end: it lost ownership (or the record is malformed). Never touches lossResume. */
function stageSuperseded(tx: FirebaseFirestore.Transaction, input: Input, p: {
  supId: string; fingerprint: string; generation: number | null; ptxId: string | null; stage: 'retry' | 'claim' | 'complete'
  fence: 'superseded' | 'state_invalid'; d: Doc | null; observed: Doc; path?: ResumePath; moneyStepRan?: boolean; refused?: boolean
  executionFenced?: ExecutionFenceKind | null
}): ResumeResult {
  const cur = rec(p.d?.lossResume)
  const metadata: Doc = {
    action: requestActionOf(modeOf(input)), requestId: input.requestId, fingerprint: p.fingerprint, generation: p.generation, ptxId: p.ptxId,
    outcome: 'superseded', fence: p.fence, stage: p.stage, superseded: true, authoritative: false, path: p.path ?? null,
    moneyStepRan: p.moneyStepRan === true, refused: p.refused === true, executionFenced: p.executionFenced ?? null,
    currentOwner: { requestId: str(cur.requestId), generation: cur.generation ?? null, state: str(cur.state) },
    reversalAttribution: 'superseded', initiatedReversal: null, initiatorKnown: false, observed: p.observed,
  }
  stageAdminAudit(tx, {
    adminUid: input.adminUid, actorRole: 'super_admin', action: RESUME_SUPERSEDED_ACTION, entityType: 'dispute', entityId: input.disputeId, reason: input.reason,
    metadata, correlation: { settlementId: p.ptxId ?? undefined },
  }, p.supId)
  return resultFromMeta(metadata, false)
}

// ── A · AUTHORIZE ────────────────────────────────────────────────────────────────────────────────────────────────────────
export async function authorizeResume(input: Input): Promise<{ kind: 'done'; result: ResumeResult } | { kind: 'proceed'; ticket: ResumeTicket }> {
  const { disputeId, requestId } = input
  const ref = disputesCol().doc(disputeId)
  const ids = resumeAuditIds(disputeId, requestId)
  const authRef = auditCol().doc(ids.authorized), doneRef = auditCol().doc(ids.completed), supRef = auditCol().doc(ids.superseded)
  const fingerprint = resumeRequestFingerprint(input)
  const mode = modeOf(input)
  return adminDb.runTransaction(async tx => {
    const [snap, authSnap, doneSnap, supSnap] = await tx.getAll(ref, authRef, doneRef, supRef)
    const nowMs = readMillis(snap)
    const d = snap.exists ? snap.data() as Doc : null
    if (authSnap.exists) {
      const m = rec(authSnap.get('metadata'))
      // the same requestId under the other action (or other input) is a different request
      if (authSnap.get('action') !== authorizedActionFor(mode) || authSnap.get('entityId') !== disputeId || m.fingerprint !== fingerprint) return { kind: 'done', result: REUSED }
      if (doneSnap.exists) return { kind: 'done', result: fromAudit(doneSnap, true) }
      if (supSnap.exists) return { kind: 'done', result: fromAudit(supSnap, true) }
      // a retry of OUR authorized request: it continues only while it still owns its generation
      const generation = typeof m.generation === 'number' ? m.generation : null
      const ptxId = str(m.ptxId)
      const own = resumeOwnership(d?.lossResume, requestId, generation)
      if (own === 'owner' && generation !== null && ptxId && RESUME_LIVE_STATES.includes(String(rec(d?.lossResume).state))) return { kind: 'proceed', ticket: { generation, ptxId, fingerprint } }
      if (own === 'owner') return { kind: 'done', result: STATE_INVALID }        // owner of a terminal state with no outcome recorded: unreachable
      const observed = await observe(tx, d, ptxId)
      return { kind: 'done', result: stageSuperseded(tx, input, { supId: supRef.id, fingerprint, generation, ptxId, stage: 'retry', fence: own === 'invalid' ? 'state_invalid' : 'superseded', d, observed }) }
    }
    if (doneSnap.exists || supSnap.exists) return { kind: 'done', result: REUSED }
    // a NEW request: every condition proven on what is read now (the lease on server time)
    const ptxId = recordedResumePtxId(d)
    const e = d ? await readEligibility(tx, disputeId, d, ptxId, mode) : null
    const { blockers, canonical } = resumeBlockers({ ...(e ?? { row: null, intent: null, intentId: null, others: [], othersCapped: false, lostDeliveries: [] }), disputeId, requestId, nowMs, expectedReversalNetPaise: input.expectedReversalNetPaise, dispute: d, ptxId, mode })
    const lock = resumeLockState(d?.lossResume, requestId, nowMs)
    const previousGeneration = resumeGenerationOf(d?.lossResume)
    // WS4-C — a partial takeover may only complete the bookkeeping of a partial loss ALREADY on the row for THIS dispute
    const recovery = mode === 'partial' ? partialTakeoverRecoverable(blockers, lock, e?.row ?? null, disputeId) : resumeTakeoverRecoverable(blockers, lock, e?.row?.status)
    if ((blockers.length && !recovery) || !d || !e || !ptxId || !canonical || previousGeneration === null) {
      const nf = blockers[0] === 'not_found'
      const list = blockers.length ? blockers : ['resume_state_invalid']
      const refusal = mode === 'confirm' ? { code: 'NOT_CONFIRMABLE', error: 'The full loss cannot be confirmed.' }
        : mode === 'partial' ? { code: 'NOT_CONFIRMABLE', error: 'The partial loss cannot be confirmed.' }
          : { code: 'NOT_RESUMABLE', error: 'The pending loss cannot be resumed.' }
      return { kind: 'done', result: { ok: false, status: nf ? 404 : 409, code: nf ? 'NOT_FOUND' : refusal.code, error: nf ? 'No such dispute.' : refusal.error, blockers: list.map(c => ({ code: c, label: resumeBlockerLabel(c) })) } }
    }
    const generation = previousGeneration + 1
    const prev = rec(d.lossResume)
    const previous = previousGeneration > 0 || Object.keys(prev).length ? { requestId: str(prev.requestId), generation: previousGeneration, state: str(prev.state) } : null
    const lost = rec(rec(d.events).payment_dispute_lost)
    tx.update(ref, {
      lossResume: {
        generation, requestId, adminUid: input.adminUid, state: 'authorized', authorizedAt: FieldValue.serverTimestamp(), ptxId,
        expectedReversalNetPaise: input.expectedReversalNetPaise, fingerprint, previous, takeover: lock === 'expired', takeoverRecovery: recovery,
        action: requestActionOf(mode),
      },
      updatedAt: FieldValue.serverTimestamp(),
    })
    stageAdminAudit(tx, {
      adminUid: input.adminUid, actorRole: 'super_admin', action: authorizedActionFor(mode), entityType: 'dispute', entityId: disputeId, reason: input.reason,
      before: { status: d.status ?? null, lossApplied: d.lossApplied ?? null, holdActive: d.holdActive ?? null, loss: d.loss ?? null, rowStatus: e.row?.status ?? null, lossResume: previous, ...(confirmsReview(mode) ? { reviewOpen: d.reviewOpen ?? null, reviewReasons: Array.isArray(d.reviewReasons) ? d.reviewReasons : [] } : {}), ...(mode === 'partial' ? { disputePartialLoss: e.row?.disputePartialLoss ?? null } : {}) },
      metadata: {
        action: requestActionOf(mode), requestId, fingerprint, ptxId, path: recovery ? 'takeover_recovery' : 'reversal',
        generation, previousRequestId: previous?.requestId ?? null, previousGeneration: previous ? previousGeneration : null, previousState: previous?.state ?? null,
        takeover: lock === 'expired', takeoverRecovery: recovery, ...(recovery ? { setAsideBlockers: blockers } : {}), leaseCheckedAtMs: nowMs,
        dashboardVerified: true, dashboardVerifiedBy: input.adminUid, evidenceUrl: input.evidenceUrl, expectedReversalNetPaise: input.expectedReversalNetPaise,
        canonical: { reversedNetPaise: canonical.reversedNetPaise, remainingChargePaise: canonical.remainingChargePaise, chargedPaise: canonical.chargedPaise, lostAmountPaise: canonical.lostAmountPaise, ...(mode === 'partial' ? { partial: canonical.partial ?? null } : {}) },
        lostEvidence: { amountPaise: lost.amountPaise ?? null, entityStatus: lost.entityStatus ?? null, phase: lost.phase ?? null, amountDeductedPaise: lost.amountDeductedPaise ?? null, deliveryKeys: e.lostDeliveries.map(x => x.key) },
      },
      correlation: { settlementId: ptxId, paymentId: str(d.paymentId) ?? undefined, registrationId: str(d.registrationId) ?? undefined, orderId: e.intentId ?? undefined },
    }, authRef.id)
    return { kind: 'proceed', ticket: { generation, ptxId, fingerprint } }
  })
}

// ── CLAIM: fresh revalidation immediately before the money ───────────────────────────────────────────────────────────────
export async function claimResume(input: Input, ticket: ResumeTicket): Promise<{ kind: 'done'; result: ResumeResult } | { kind: 'proceed'; claim: ResumeClaim }> {
  const { disputeId, requestId } = input
  const ref = disputesCol().doc(disputeId)
  const ids = resumeAuditIds(disputeId, requestId)
  const authRef = auditCol().doc(ids.authorized), doneRef = auditCol().doc(ids.completed), supRef = auditCol().doc(ids.superseded)
  return adminDb.runTransaction(async tx => {
    const [snap, authSnap, doneSnap, supSnap] = await tx.getAll(ref, authRef, doneRef, supRef)
    if (doneSnap.exists) return { kind: 'done', result: fromAudit(doneSnap, true) }
    if (supSnap.exists) return { kind: 'done', result: fromAudit(supSnap, true) }
    const d = snap.exists ? snap.data() as Doc : null
    const lr = rec(d?.lossResume)
    // the authorization itself must still be this request's, for this generation
    const am = rec(authSnap.get('metadata'))
    const mode = modeOf(input)
    const authValid = authSnap.exists && authSnap.get('action') === authorizedActionFor(mode) && am.fingerprint === ticket.fingerprint && am.generation === ticket.generation && am.ptxId === ticket.ptxId
    const owned = authValid ? resumeOwnership(d?.lossResume, requestId, ticket.generation) : 'invalid'
    // the owner's record must also be of THIS request's action (a resume ticket never runs a confirmation, nor the reverse)
    const own = owned === 'owner' && (lr.action ?? RESUME_LOSS_ACTION) !== requestActionOf(mode) ? 'invalid' : owned
    if (own !== 'owner' || !RESUME_LIVE_STATES.includes(String(lr.state))) {
      const observed = await observe(tx, d, ticket.ptxId)
      return { kind: 'done', result: stageSuperseded(tx, input, { supId: supRef.id, fingerprint: ticket.fingerprint, generation: ticket.generation, ptxId: ticket.ptxId, stage: 'claim', fence: own === 'superseded' ? 'superseded' : 'state_invalid', d, observed }) }
    }
    const priorClaim = lr.claimGeneration === ticket.generation
    const ptxId = recordedResumePtxId(d)
    if (!d || !ptxId || ptxId !== ticket.ptxId) return { kind: 'proceed', claim: { path: 'not_completed', blockers: ['ptx_missing'], priorClaim } }
    if (d.lossApplied === true) return { kind: 'proceed', claim: { path: 'already_applied', blockers: [], priorClaim } }
    const e = await readEligibility(tx, disputeId, d, ptxId, mode)
    if (mode === 'partial') {
      // WS4-C — the partial loss of THIS dispute is on the row but the dispute is not finalized (its ledger transaction writes
      // both atomically, so this is defensive): reconstruction only, never a second partial loss. The row never turns 'disputed'.
      if (e.row && partialLossDisputeIds(e.row).includes(disputeId)) return { kind: 'proceed', claim: { path: 'finalize_only', blockers: [], priorClaim } }
    } else if (e.row?.status === 'disputed') return { kind: 'proceed', claim: { path: 'finalize_only', blockers: [], priorClaim } }
    if (e.row?.status !== 'completed') return { kind: 'proceed', claim: { path: 'not_completed', blockers: ['row_not_completed'], priorClaim } }
    // every resume condition, on what is read NOW (a WON / changed LOST / refund / new dispute since A refuses here)
    const { blockers } = resumeBlockers({ ...e, disputeId, requestId, nowMs: readMillis(snap), expectedReversalNetPaise: input.expectedReversalNetPaise, dispute: d, ptxId, skipLock: true, mode })
    if (blockers.length) return { kind: 'proceed', claim: { path: 'not_completed', blockers, priorClaim } }
    tx.update(ref, { 'lossResume.state': 'executing', 'lossResume.executingAt': FieldValue.serverTimestamp(), 'lossResume.claimGeneration': ticket.generation, 'lossResume.claimCount': FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() })
    return { kind: 'proceed', claim: { path: 'reversal', blockers: [], priorClaim } }
  })
}

// ── B · the EXECUTION fence: run by the canonical reversal INSIDE its own transaction, after the row read, before any write ──
/**
 * Reads only (through the reversal transaction's read-only reader); THROWS ExecutionFenceError to abort the reversal with
 * nothing written. Safe to re-run on a transaction retry. Proves, atomically with the money:
 *   1. ownership — this request still holds THIS generation's execution claim (requestId, generation, claimGeneration,
 *      fingerprint, settlement row, state 'executing', its own authorization audit);
 *   2. eligibility — when the row is still 'completed' (i.e. this call would reverse it): every resume condition
 *      (resumeBlockers, the lock rule excepted — ownership is proven above) on the records read in this transaction.
 * A row already reversed is left to the canonical idempotent no-op (and transaction 3), exactly as before.
 */
export function resumeExecutionFence(input: Input, ticket: ResumeTicket): ReversalFence {
  const ref = disputesCol().doc(input.disputeId)
  const authRef = auditCol().doc(resumeAuditIds(input.disputeId, input.requestId).authorized)
  const rowRef = adminDb.collection('platformTransactions').doc(ticket.ptxId)
  const mode = modeOf(input)
  return async reader => {
    const [snap, authSnap, rowSnap] = await reader.getAll(ref, authRef, rowRef)
    const d = snap.exists ? snap.data() as Doc : null
    const am = rec(authSnap.get('metadata'))
    const authorizationValid = authSnap.exists && authSnap.get('action') === authorizedActionFor(mode) && authSnap.get('entityId') === input.disputeId
      && am.fingerprint === ticket.fingerprint && am.generation === ticket.generation && am.ptxId === ticket.ptxId
    const verdict = executionFenceVerdict({ lossResume: d?.lossResume, requestId: input.requestId, generation: ticket.generation, fingerprint: ticket.fingerprint, ptxId: ticket.ptxId, authorizationValid, action: requestActionOf(mode) })
    if (verdict) throw new ExecutionFenceError(verdict)
    if (!d || recordedResumePtxId(d) !== ticket.ptxId) throw new ExecutionFenceError('state_invalid')
    if (mode === 'partial') {
      // WS4-C — the partial-loss transaction: the row STAYS 'completed', so "already reversed" is the row naming THIS dispute
      // (left to that transaction's idempotent no-op); a row in any other state can never take a partial loss
      if (!rowSnap.exists) throw new ExecutionFenceError('ineligible', ['row_missing'])
      if (partialLossDisputeIds(rowSnap.data() as Doc).includes(input.disputeId)) return
      if (rowSnap.get('status') !== 'completed') throw new ExecutionFenceError('ineligible', ['row_not_completed'])
    } else if (!rowSnap.exists || rowSnap.get('status') !== 'completed') return
    const e = await readEligibility(reader, input.disputeId, d, ticket.ptxId, mode)
    const { blockers } = resumeBlockers({ ...e, disputeId: input.disputeId, requestId: input.requestId, nowMs: readMillis(snap), expectedReversalNetPaise: input.expectedReversalNetPaise, dispute: d, ptxId: ticket.ptxId, skipLock: true, mode })
    if (blockers.length) throw new ExecutionFenceError('ineligible', blockers)
  }
}

// ── C · COMPLETE (fenced) ────────────────────────────────────────────────────────────────────────────────────────────────
export async function completeResume(input: Input, ticket: ResumeTicket, claim: ResumeClaim, refused: boolean, fenced: { kind: ExecutionFenceKind; blockers: string[] } | null = null): Promise<ResumeResult> {
  const { disputeId, requestId } = input
  const ref = disputesCol().doc(disputeId)
  const ids = resumeAuditIds(disputeId, requestId)
  const doneRef = auditCol().doc(ids.completed), supRef = auditCol().doc(ids.superseded)
  const { path } = claim, ptxId = ticket.ptxId
  const mode = modeOf(input)
  return adminDb.runTransaction<ResumeResult>(async tx => {
    const rowRef = adminDb.collection('platformTransactions').doc(ptxId)
    // WS4-C — partial: the loss's own negative row and ITS clawback (clawback_{partial row id}); ptxId is ptx_{registrationId}
    // (identity proven at authorization), so the partial row id follows from it
    const partialRowId = mode === 'partial' ? partialLossRowId(ptxId.slice(4), disputeId) : null
    const partialRef = partialRowId ? adminDb.collection('platformTransactions').doc(partialRowId) : null
    const clawId = partialRowId ? `clawback_${partialRowId}` : `clawback_${ptxId}`
    const [snap, doneSnap, supSnap, rowSnap, clawSnap, partialSnap] = await tx.getAll(ref, doneRef, supRef, rowRef, adminDb.collection('walletClawbacks').doc(clawId), ...(partialRef ? [partialRef] : []))
    if (doneSnap.exists) return fromAudit(doneSnap, true)
    if (supSnap.exists) return fromAudit(supSnap, true)
    // confirm / partial: the signed LOST deliveries the confirmation rests on (recorded on adminConfirmation) — read before any write
    const lostKeys = confirmsReview(mode)
      ? (await tx.get(ref.collection('deliveries').where('eventType', '==', 'payment.dispute.lost').limit(20))).docs.map(x => x.id)
      : []
    const d = snap.exists ? snap.data() as Doc : null
    const lr = rec(d?.lossResume)
    const row = rowSnap.exists ? rowSnap.data() as Doc : null
    // the fence: the owner of this generation, still live; on 'reversal' also the holder of this generation's execution claim
    const own = resumeOwnership(d?.lossResume, requestId, ticket.generation)
    const claimHeld = path !== 'reversal' || (lr.state === 'executing' && lr.claimGeneration === ticket.generation)
    if (own !== 'owner' || !RESUME_LIVE_STATES.includes(String(lr.state)) || !claimHeld) {
      const loss = rec(d?.loss)
      const observed = { lossApplied: d?.lossApplied === true, rowStatus: row?.status ?? null, debitedPaise: typeof loss.debitedPaise === 'number' ? loss.debitedPaise : null, debitKnown: typeof loss.debitKnown === 'boolean' ? loss.debitKnown : null, reversedByThisDelivery: loss.reversedByThisDelivery === true, lossSource: loss.source ?? null }
      return stageSuperseded(tx, input, { supId: supRef.id, fingerprint: ticket.fingerprint, generation: ticket.generation, ptxId, stage: 'complete', fence: own === 'invalid' ? 'state_invalid' : 'superseded', d, observed, path, moneyStepRan: path === 'reversal', refused, executionFenced: fenced?.kind ?? null })
    }
    const dd = d as Doc
    let outcome: ResumeOutcome = 'not_completed'
    let blockers: string[] = claim.blockers
    let loss = rec(dd.loss)
    let lossApplied = dd.lossApplied === true
    let finalizeWrite: (() => void) | null = null
    if (path === 'finalize_only' && !lossApplied && mode === 'partial') {
      // WS4-C — THIS dispute's partial loss is on the row (defensive: its ledger transaction finalizes the dispute itself);
      // ONLY the reconstruction from the row, its negative row and that row's clawback — never a second partial loss
      const rebuilt = reconstructPartialLossSummary({ disputeId, partialRowId: partialRowId as string, row, partialRow: partialSnap?.exists ? partialSnap.data() as Doc : null, clawback: clawSnap.exists ? clawSnap.data() as Doc : null })
      if (!rebuilt.ok) blockers = [rebuilt.reason]
      else {
        const now = Timestamp.now()
        loss = { ...rebuilt.summary, at: now, finalizedVia: 'super_admin', finalization: { adminUid: input.adminUid, requestId, generation: ticket.generation, mode: 'partial_recovery', at: now } }
        lossApplied = true
        outcome = 'recovered_committed_reversal'
        finalizeWrite = () => {
          tx.update(ref, { lossApplied: true, holdActive: false, loss, updatedAt: FieldValue.serverTimestamp() })
          if ((row?.disputeHolds as Doc | undefined)?.[disputeId]) tx.update(rowSnap.ref, { [`disputeHolds.${disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })
        }
      }
    } else if (path === 'finalize_only' && !lossApplied) {
      // the reversal committed earlier; ONLY the D3 reconstruction (step-2 rules) — never another reversal
      const others = (await tx.get(disputesCol().where('ptxId', '==', ptxId).where('lossApplied', '==', true).limit(2))).docs.filter(x => x.id !== disputeId)
      // WS4-H (H3) — the payment intent, read before any write: THIS dispute's full-pending reservation becomes the applied loss
      const orderId = str(dd.orderId)
      const intentRef = orderId && /^[A-Za-z0-9_-]{1,200}$/.test(orderId) ? adminDb.collection('paymentIntents').doc(orderId) : null
      const ownEntry = intentRef ? rec(rec((await tx.get(intentRef)).get(DISPUTE_CHARGEBACKS_FIELD))[disputeId]) : {}
      const rebuilt = row ? reconstructLossSummary({ ptxId, row, clawback: clawSnap.exists ? clawSnap.data() as Doc : null }) : null
      // confirm (S5): the dispute is still 'review' here and becomes 'lost' IN THIS SAME transaction (below) — the step-2 rules are
      // evaluated against that resulting state; the actual record is not changed before every rule has passed
      blockers = finalizeBlockers({ disputeId, dispute: mode === 'confirm' ? { ...dd, status: 'lost' } : dd, ptxId, row, othersHoldingReversal: others.length, rebuilt })
      if (!blockers.length && rebuilt?.ok && row) {
        const now = Timestamp.now()
        loss = { ...rebuilt.summary, at: now, finalizedVia: 'super_admin', finalization: { adminUid: input.adminUid, requestId, generation: ticket.generation, mode: mode === 'confirm' ? 'confirm_recovery' : 'resume_recovery', at: now } }
        lossApplied = true
        outcome = 'recovered_committed_reversal'
        finalizeWrite = () => {
          tx.update(ref, { lossApplied: true, holdActive: false, loss, updatedAt: FieldValue.serverTimestamp() })
          if ((row.disputeHolds as Doc | undefined)?.[disputeId]) tx.update(rowSnap.ref, { [`disputeHolds.${disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })
          if (intentRef && ownEntry.state === 'full_pending') tx.update(intentRef, { [`${DISPUTE_CHARGEBACKS_FIELD}.${disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })
        }
      }
    } else if (path === 'reversal') {
      // the reversal transaction refused THIS call before any write (the fence): nothing was reversed by it
      if (fenced) {
        if (lossApplied) outcome = 'already_applied'
        else blockers = fenced.kind === 'ineligible' && fenced.blockers.length ? fenced.blockers : [`execution_fenced:${fenced.kind}`]
      } else if (refused) outcome = 'refused'
      else if (lossApplied) outcome = 'reversal_completed'
      else blockers = [loss.attribution === 'ambiguous' ? 'attribution_ambiguous' : 'loss_not_applied_after_reversal']
    } else if (path === 'already_applied' || lossApplied) {
      outcome = 'already_applied'
    }
    // attribution — proven facts only
    const moneyStepRan = path === 'reversal'
    const reversalAttribution: ReversalAttribution =
      moneyStepRan && fenced ? (lossApplied ? (claim.priorClaim ? 'unknown' : 'observed_other_path') : 'none')   // fenced: THIS call wrote nothing
      : moneyStepRan ? (refused ? 'none' : 'unknown')                       // this call or a concurrent caller: not provable
        : (path === 'finalize_only' || path === 'already_applied') ? (claim.priorClaim ? 'unknown' : 'observed_other_path')
          : 'none'
    const initiatedReversal = reversalAttribution === 'unknown' ? null : false
    // step 4 (D2/D3) — a confirmation becomes the dispute's outcome ONLY here: the owner's completion, after the reversal is proven
    // applied (lossApplied, by transaction 3 or the D3 recovery above). Not completed / refused → the dispute stays 'review'.
    const succeeded = lossApplied && (outcome === 'reversal_completed' || outcome === 'recovered_committed_reversal' || outcome === 'already_applied')
    const reviewReasons = Array.isArray(dd.reviewReasons) ? dd.reviewReasons.map(String) : []
    const resolvable = resolvableFor(mode)
    const unresolvedReasons = reviewReasons.filter(r => !resolvable.includes(r))   // e.g. a WON recorded after the money
    // WS4-C — partial: the loss's own figures, as its ledger transaction (or the recovery) recorded them
    const partialFacts = mode === 'partial' ? (() => {
      const p = rec(loss.partial)
      return { partialRowId, lossGrossPaise: p.lossGrossPaise ?? null, reversalNetPaise: p.reversalNetPaise ?? loss.reversedNetPaise ?? null, feeSharePaise: p.feeSharePaise ?? null }
    })() : null
    const confirmation = confirmsReview(mode) && succeeded ? {
      status: 'lost', outcome: 'lost',
      // D3 — the review closes only when every recorded reason is one the confirmation resolves; reviewReasons stay as history
      ...(unresolvedReasons.length ? {} : { reviewOpen: false }),
      reviewResolution: {
        via: requestActionOf(mode), adminUid: input.adminUid, requestId, generation: ticket.generation, at: FieldValue.serverTimestamp(),
        resolvedReasons: reviewReasons.filter(r => resolvable.includes(r)), unresolvedReasons, reviewClosed: unresolvedReasons.length === 0,
      },
      adminConfirmation: {
        action: requestActionOf(mode), adminUid: input.adminUid, requestId, generation: ticket.generation, reason: input.reason,
        dashboardVerified: true, evidenceUrl: input.evidenceUrl, expectedReversalNetPaise: input.expectedReversalNetPaise,
        lostDeliveryKeys: lostKeys, lostAmountPaise: rec(rec(dd.events).payment_dispute_lost).amountPaise ?? null, outcome,
        ...(partialFacts ? { partial: partialFacts } : {}),
        confirmedAt: FieldValue.serverTimestamp(),
      },
    } : {}
    // ── writes (the owner's only) ──
    finalizeWrite?.()
    tx.update(ref, {
      'lossResume.state': outcome === 'refused' ? 'refused' : lossApplied ? 'completed' : 'not_completed', 'lossResume.completedAt': FieldValue.serverTimestamp(),
      'lossResume.outcome': outcome, 'lossResume.completedGeneration': ticket.generation, 'lossResume.reversalAttribution': reversalAttribution, updatedAt: FieldValue.serverTimestamp(),
      ...confirmation,
    })
    const debitedPaise = typeof loss.debitedPaise === 'number' ? loss.debitedPaise : null
    const debitKnown = typeof loss.debitKnown === 'boolean' ? loss.debitKnown : null
    const previous = rec(lr.previous)
    const meta: Doc = {
      action: requestActionOf(mode), requestId, fingerprint: ticket.fingerprint, ptxId, path, outcome,
      ...(confirmsReview(mode) ? { confirmed: succeeded, ...(succeeded ? { reviewClosed: unresolvedReasons.length === 0, unresolvedReasons, lostDeliveryKeys: lostKeys } : {}) } : {}),
      ...(partialFacts ? { partial: partialFacts } : {}),
      generation: ticket.generation, previousRequestId: str(previous.requestId), previousGeneration: typeof previous.generation === 'number' ? previous.generation : null,
      authorizedAtMs: timestampMillis(lr.authorizedAt), executingAtMs: timestampMillis(lr.executingAt), claimGeneration: lr.claimGeneration ?? null,
      authoritative: true, superseded: false, moneyStepRan, executionFenced: fenced?.kind ?? null,
      reversalAttribution, initiatedReversal, initiatorKnown: reversalAttribution !== 'unknown', recoveredCommittedReversal: path === 'finalize_only',
      observed: { lossApplied, rowStatus: row?.status ?? null, reversedByThisDelivery: loss.reversedByThisDelivery === true, lossSource: loss.source ?? null },
      debitedPaise, debitKnown, ...(blockers.length && outcome === 'not_completed' ? { blockers } : {}),
    }
    stageAdminAudit(tx, {
      // D4 — 'dispute.full_loss_confirmed' ONLY for a confirmation whose reversal is proven applied; every other end of a request
      // (either action) is the existing 'dispute.loss_resume_completed' fact, metadata.action naming the request's action
      // WS4-C — 'dispute.partial_loss_confirmed' likewise ONLY for a partial confirmation proven applied
      adminUid: input.adminUid, actorRole: 'super_admin', action: succeeded && mode === 'confirm' ? CONFIRM_CONFIRMED_ACTION : succeeded && mode === 'partial' ? PARTIAL_CONFIRMED_ACTION : RESUME_COMPLETED_ACTION, entityType: 'dispute', entityId: disputeId, reason: input.reason,
      after: { lossApplied, loss: lossApplied ? { reversed: loss.reversed ?? null, debitedPaise, insolvent: loss.insolvent ?? null, debitKnown, source: loss.source ?? null, ...(mode === 'partial' ? { kind: loss.kind ?? null } : {}) } : null, lossError: str(dd.lossError), ...(confirmsReview(mode) ? { status: succeeded ? 'lost' : dd.status ?? null, reviewOpen: succeeded && !unresolvedReasons.length ? false : dd.reviewOpen ?? null } : {}) },
      metadata: meta,
      correlation: { settlementId: ptxId },
    }, doneRef.id)
    const r = resultFromMeta(meta, false)
    if (!r.ok && r.blockers && path === 'finalize_only') r.blockers = blockers.map(c => ({ code: c, label: finalizeBlockerLabel(c) }))
    return r
  })
}

/** step 4 — confirm_full_loss (S5): the SAME pipeline in confirm mode (one lock / generation shared with resume_pending_loss) */
export async function confirmFullLoss(input: ResumeRequest & { adminUid: string; action: typeof CONFIRM_LOSS_ACTION }): Promise<ResumeResult> {
  return resumePendingLoss(input)
}

/** WS4-C — confirm_partial_loss: the SAME pipeline in mode 'partial' (one lock / generation shared with the other two actions) */
export async function confirmPartialLoss(input: ResumeRequest & { adminUid: string; action: typeof CONFIRM_PARTIAL_LOSS_ACTION }): Promise<ResumeResult> {
  return resumePendingLoss(input)
}

/** resume_pending_loss — and, by the request's own validated action, confirm_full_loss (mode 'confirm') or confirm_partial_loss (mode 'partial') */
export async function resumePendingLoss(input: Input): Promise<ResumeResult> {
  const a = await authorizeResume(input)
  if (a.kind === 'done') return a.result
  const c = await claimResume(input, a.ticket)
  if (c.kind === 'done') return c.result
  // ── B · MONEY: the existing canonical path only, FENCED inside its own transaction (ownership + fresh eligibility) ──
  let refused = false
  let fenced: { kind: ExecutionFenceKind; blockers: string[] } | null = null
  if (c.claim.path === 'reversal') {
    try {
      // WS4-C — partial: the partial-loss ledger transaction (fenced the same way; it never refuses — an unmet condition is
      // an 'ineligible' fence rejection with nothing written)
      if (modeOf(input) === 'partial') await applyDisputePartialLoss(input.disputeId, a.ticket.ptxId, { fence: resumeExecutionFence(input, a.ticket) })
      else refused = (await applyDisputeLoss(input.disputeId, a.ticket.ptxId, { fence: resumeExecutionFence(input, a.ticket) })).refused
    } catch (err) {
      fenced = executionFenceOf(err)
      if (!fenced) throw err                                                 // transient: the same request resumes
    }
  }
  return completeResume(input, a.ticket, c.claim, refused, fenced)
}
