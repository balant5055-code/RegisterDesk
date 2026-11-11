// P2.3 · WS4-B step 5 — the Super Admin dispute LOSS VIEW (GET /api/admin/disputes/[disputeId]/loss). Server-only. READ-ONLY.
//
// ONE read-only Firestore transaction (a consistent snapshot; its read time is the server's "now" for lease ages) reads, with
// strict bounds: the dispute; the eligibility reads of the resume module itself (readEligibility: the dispute's own settlement
// row, its payment intent, ≤ 10 other disputes on the row, ≤ 20 signed LOST deliveries); the row's canonical clawback; the
// step-2 attribution query (≤ 2); ≤ 25 deliveries of any type; ≤ 30 audit rows; and — only for a live request — that
// request's own authorization audit row. It then evaluates the EXISTING authoritative rules on that snapshot:
//   resume_pending_loss / confirm_full_loss → resumeBlockers (mode resume / confirm) + resumeLockState +
//                                             resumeTakeoverRecoverable, exactly as authorizeResume judges a NEW request
//   finalize_loss_summary                   → reconstructLossSummary + finalizeBlockers, exactly as finalizeLossSummary does
// Nothing here writes, calls a financial helper or repairs anything. The result is INFORMATIONAL — every POST re-proves
// everything. Any read failure → evaluation 'unavailable' and every action ineligible (evaluation_unavailable): never a guess.
// The response is assembled field by field from an allowlist: identity references and amounts only — no payer name, email,
// phone or address, no gateway payload, signature or token.


import { adminDb } from '@/lib/firebase/admin'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import { reconstructLossSummary } from '@/lib/disputes/disputeLossSummary'
import { finalizeBlockers, finalizeBlockerLabel, FINALIZE_LOSS_ACTION } from '@/lib/disputes/disputeLossFinalizeRules'
import {
  resumeBlockers, resumeBlockerLabel, resumeCanonical, resumeLockState, resumeTakeoverRecoverable, resumeGenerationOf,
  resumeRequestFingerprint, recordedResumePtxId, timestampMillis, RESUME_LIVE_STATES,
  RESUME_LOSS_ACTION, CONFIRM_LOSS_ACTION, CONFIRM_PARTIAL_LOSS_ACTION, type LossActionMode,
} from '@/lib/disputes/disputeLossResumeRules'
import { readEligibility, resumeAuditIds, RESUME_AUTHORIZED_ACTION, CONFIRM_AUTHORIZED_ACTION, PARTIAL_AUTHORIZED_ACTION } from '@/lib/disputes/disputeLossResume'
import { partialTakeoverRecoverable } from '@/lib/disputes/disputePartialLossRules'
import { disputeChargebackGross, refundBalance } from '@/lib/refunds/refundOperations'
import { DISPUTE_CHARGEBACKS_FIELD } from '@/lib/disputes/disputeChargebackReservation'
import {
  deriveLossProcessing, recommendLossAction, failClosedActions,
  type LossActions, type LossActionEligibility, type LossActionKey, type LossProcessing,
} from '@/lib/disputes/disputeLossViewRules'

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const bool = (v: unknown) => (typeof v === 'boolean' ? v : null)
const iso = (v: unknown): string | null => { const ms = timestampMillis(v); return ms === null ? null : new Date(ms).toISOString() }

const DISPUTE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,80}$/
/** a request id that can never be a real one (fails REQUEST_ID_RE): the rules judge the view as a NEW request would be judged */
const VIEW_REQUEST_ID = '__view__'
export const LOSS_VIEW_BOUNDS = { otherDisputes: 10, lostDeliveries: 20, deliveries: 25, audit: 30, attribution: 2 } as const

export interface DisputeLossView {
  disputeId: string
  evaluatedAt: string | null
  evaluation: 'complete' | 'unavailable'
  dispute: { status: string | null; outcome: string | null; reviewOpen: boolean; reviewReasons: string[]; lossApplied: boolean | null; lossError: string | null; holdActive: boolean; protection: string | null } | null
  evidence: {
    /** recorded by the SIGNATURE-VERIFIED webhook — gateway-reported, not independently verified */
    lost: { amountPaise: number | null; amountDeductedPaise: number | null; entityStatus: string | null; phase: string | null; at: string | null } | null
    won: { entityStatus: string | null; at: string | null } | null
    deliveries: Array<{ key: string; eventType: string | null; entityStatus: string | null; amountPaise: number | null; amountDeductedPaise: number | null; processedAt: string | null; effect: string | null; statusBefore: string | null; statusAfter: string | null }>
    deliveriesCapped: boolean
    lostDeliveryCount: number
    lostDeliveriesCapped: boolean
    lostDeliveriesAgree: boolean | null
  } | null
  identity: { paymentId: string | null; orderId: string | null; registrationId: string | null; ptxId: string | null; organizerUid: string | null; eventSlug: string | null; consistent: boolean | null } | null
  /** server figures only (integer paise) — the UI never computes any of them */
  amounts: {
    disputedPaise: number | null; chargedPaise: number | null; remainingChargePaise: number | null; lostAmountPaise: number | null; expectedReversalNetPaise: number | null
    /** WS4-C — confirm_partial_loss's OWN figures (its expected reversed net is the proportional share, not the full net) */
    partial: {
      expectedReversalNetPaise: number | null; lossGrossPaise: number | null; feeSharePaise: number | null; completesGross: boolean | null; netPaise: number | null; priorReversedNetPaise: number | null; remainingNetBeforePaise: number | null; applied: boolean
      /** the dispute ids already recorded on the row's disputePartialLoss (C7: any other id blocks) */
      existingDisputeIds: string[]
      /** the organizer's revenue-wallet exposure: what is available now and the part of the share a debit could not cover
       *  (it would become a clawback) — server figures; null when the wallet cannot be read */
      walletAvailablePaise: number | null; shortfallPaise: number | null
    } | null
    /** WS4-G / WS4-H — THIS dispute's chargeback refund reservation on its payment (null when none) */
    reservation: { state: string | null; amountPaise: number | null; reason: string | null; deliveryKey: string | null; recordedAt: string | null; resolution: { basis: string | null; by: string | null; at: string | null } | null } | null
    /** WS4-H — what the payment can still refund, by the ONE refundable-gross rule (informational; the refund service re-proves it) */
    refundableGross: { remainingPaise: number; confirmedPaise: number; pendingPaise: number; blocked: boolean; fullPending: boolean } | null
  } | null
  settlement: { exists: boolean; status: string | null; releaseStatus: string | null; netSettlementPaise: number | null } | null
  loss: {
    recorded: {
      reversed: boolean | null; debitedPaise: number | null; debitKnown: boolean | null; insolvent: boolean | null; source: string | null; finalizedVia: string | null; finalization: { mode: string | null; requestId: string | null; generation: number | null; at: string | null } | null
      /** WS4-C — 'partial' for a partial loss (else null), with its own recorded figures */
      kind: string | null
      partial: { partialRowId: string | null; lossGrossPaise: number | null; reversalNetPaise: number | null; feeSharePaise: number | null } | null
    } | null
    /** what the D3 reconstruction would record now (only when the row is reversed) */
    reconstructed: { reversedNetPaise: number | null; debitedPaise: number | null; debitKnown: boolean; insolvent: boolean | null; evidence: string } | null
  } | null
  clawback: {
    exists: boolean; reason: string | null; status: string | null; reversalAmountPaise: number | null; recoveredAmountPaise: number | null; outstandingPaise: number | null
    /** WS4-C — the clawback of THIS dispute's partial-loss row (clawback_{partial row id}); null when there is no such row id */
    partial: { exists: boolean; reason: string | null; status: string | null; reversalAmountPaise: number | null; recoveredAmountPaise: number | null; outstandingPaise: number | null } | null
  } | null
  actions: LossActions
  recommended: LossActionKey | null
  processing: LossProcessing & { takeoverAllowed: boolean; takeoverBookkeepingOnly: boolean }
  /** D4 — the live request's own parameters, ONLY when they provably reproduce its recorded fingerprint (else null + why) */
  recovery: { available: true; action: string; requestId: string; generation: number; reason: string; expectedReversalNetPaise: number; evidenceUrl: string | null; dashboardVerified: true } | { available: false; why: string } | null
  confirmation: {
    adminConfirmation: { adminUid: string | null; requestId: string | null; generation: number | null; reason: string | null; evidenceUrl: string | null; lostDeliveryKeys: string[]; lostAmountPaise: number | null; outcome: string | null; confirmedAt: string | null } | null
    reviewResolution: { via: string | null; adminUid: string | null; requestId: string | null; generation: number | null; resolvedReasons: string[]; unresolvedReasons: string[]; reviewClosed: boolean | null; at: string | null } | null
  } | null
  history: Array<{ action: string | null; at: string | null; adminUid: string | null; reason: string | null; requestAction: string | null; outcome: string | null; generation: number | null; superseded: boolean; authoritative: boolean | null }>
  historyCapped: boolean
}

const label = (codes: string[], fin = false) => codes.map(code => ({ code, label: fin ? finalizeBlockerLabel(code) : resumeBlockerLabel(code) }))

/** the unavailable view: every action ineligible, nothing else asserted */
function unavailable(disputeId: string): DisputeLossView {
  const actions = failClosedActions()
  return {
    disputeId, evaluatedAt: null, evaluation: 'unavailable', dispute: null, evidence: null, identity: null, amounts: null, settlement: null, loss: null, clawback: null,
    actions, recommended: null,
    processing: { ...deriveLossProcessing({ lossResume: null, nowMs: NaN, rowStatus: null, lossApplied: null }), takeoverAllowed: false, takeoverBookkeepingOnly: false },
    recovery: null, confirmation: null, history: [], historyCapped: false,
  }
}

/** READ-ONLY. null = no such dispute (or an invalid id). Never throws: a failed evaluation is an 'unavailable' view. */
export async function readDisputeLossView(disputeId: string): Promise<DisputeLossView | null> {
  if (!DISPUTE_ID_RE.test(disputeId)) return null
  try {
    return await adminDb.runTransaction<DisputeLossView | null>(async tx => {
      const disputes = adminDb.collection(PAYMENT_DISPUTES)
      const ref = disputes.doc(disputeId)
      const snap = await tx.get(ref)
      if (!snap.exists) return null
      const nowMs = snap.readTime.toMillis()
      const d = snap.data() as Doc
      const ptxId = recordedResumePtxId(d)
      const lr = rec(d.lossResume)
      const liveOwner = d.lossResume !== undefined && d.lossResume !== null && resumeGenerationOf(d.lossResume) !== null && RESUME_LIVE_STATES.includes(String(lr.state)) && typeof lr.requestId === 'string' && REQUEST_ID_RE.test(lr.requestId)
      // ── reads (bounded; the resume module's own eligibility reads first) ──
      // (mode 'partial' reads, in addition, THIS dispute's own partial-loss row — every other mode ignores it)
      const e = await readEligibility(tx, disputeId, d, ptxId, 'partial')
      const clawSnap = ptxId ? await tx.get(adminDb.collection('walletClawbacks').doc(`clawback_${ptxId}`)) : null
      const partialClawSnap = e.partialRowId ? await tx.get(adminDb.collection('walletClawbacks').doc(`clawback_${e.partialRowId}`)) : null
      // WS4-C — the organizer's wallet exposure for the partial action (ONE document read of the row's own organizer)
      const rowOrganizer = str(e.row?.organizerUid)
      const walletSnap = rowOrganizer && /^[A-Za-z0-9_-]{1,128}$/.test(rowOrganizer) ? await tx.get(adminDb.collection('organizerRevenueWallets').doc(rowOrganizer)) : null
      const ownerAuthSnap = liveOwner ? await tx.get(adminDb.collection('adminAuditLogs').doc(resumeAuditIds(disputeId, String(lr.requestId)).authorized)) : null
      const attribution = ptxId ? (await tx.get(disputes.where('ptxId', '==', ptxId).where('lossApplied', '==', true).limit(LOSS_VIEW_BOUNDS.attribution))).docs.filter(x => x.id !== disputeId) : []
      const deliveriesSnap = await tx.get(ref.collection('deliveries').orderBy('processedAt', 'desc').limit(LOSS_VIEW_BOUNDS.deliveries + 1))
      const auditSnap = await tx.get(adminDb.collection('adminAuditLogs').where('entityId', '==', disputeId).orderBy('createdAt', 'desc').limit(LOSS_VIEW_BOUNDS.audit + 1))

      const row = e.row
      const clawback = clawSnap?.exists ? clawSnap.data() as Doc : null
      const canonical = resumeCanonical(d, e.intent, row)
      const expected = canonical.reversedNetPaise

      // ── resume / confirm: judged exactly as authorizeResume judges a NEW request ──
      // WS4-C — the partial action's own canonical figures (its share under the one cap, or — once applied — its recorded share)
      const partialCanonical = resumeBlockers({ ...e, disputeId, requestId: VIEW_REQUEST_ID, nowMs, expectedReversalNetPaise: -1, dispute: d, ptxId, mode: 'partial' }).canonical
      const partialExpected = partialCanonical?.reversedNetPaise ?? null
      const judge = (mode: LossActionMode): LossActionEligibility => {
        const exp = mode === 'partial' ? partialExpected : expected
        const { blockers } = resumeBlockers({ ...e, disputeId, requestId: VIEW_REQUEST_ID, nowMs, expectedReversalNetPaise: exp ?? -1, dispute: d, ptxId, mode })
        const lock = resumeLockState(d.lossResume, VIEW_REQUEST_ID, nowMs)
        const recovery = mode === 'partial' ? partialTakeoverRecoverable(blockers, lock, row, disputeId) : resumeTakeoverRecoverable(blockers, lock, row?.status)
        const eligible = blockers.length === 0 || recovery
        return { eligible, blockers: recovery ? [] : label(blockers), takeover: eligible && lock === 'expired', bookkeepingOnly: recovery, setAsideBlockers: recovery ? label(blockers) : [] }
      }
      // ── finalize: exactly as finalizeLossSummary judges it ──
      const rebuilt = row && ptxId ? reconstructLossSummary({ ptxId, row, clawback }) : null
      const finBlockers = finalizeBlockers({ disputeId, dispute: d, ptxId, row, othersHoldingReversal: attribution.length, rebuilt })
      const finCodes = finBlockers.length ? finBlockers : (rebuilt?.ok && row ? [] : ['reversal_amount_unreconstructible'])
      const actions: LossActions = {
        [FINALIZE_LOSS_ACTION]: { eligible: finCodes.length === 0, blockers: label(finCodes, true), takeover: false, bookkeepingOnly: false, setAsideBlockers: [] },
        [RESUME_LOSS_ACTION]: judge('resume'),
        [CONFIRM_LOSS_ACTION]: judge('confirm'),
        [CONFIRM_PARTIAL_LOSS_ACTION]: judge('partial'),
      } as LossActions

      // ── processing + takeover ──
      const proc = deriveLossProcessing({ lossResume: d.lossResume, nowMs, rowStatus: row?.status, lossApplied: d.lossApplied })
      const takeovers = [actions[RESUME_LOSS_ACTION], actions[CONFIRM_LOSS_ACTION], actions[CONFIRM_PARTIAL_LOSS_ACTION]].filter(a => a.eligible && a.takeover)
      const anyTakeover = takeovers.length > 0
      const takeoverBookkeepingOnly = anyTakeover && takeovers.every(a => a.bookkeepingOnly)

      // ── D4 recovery: the live request's own parameters, only if they reproduce its recorded fingerprint ──
      let recovery: DisputeLossView['recovery'] = null
      if (liveOwner && ownerAuthSnap) {
        const am = rec(ownerAuthSnap.get('metadata'))
        const action = typeof lr.action === 'string' ? lr.action : RESUME_LOSS_ACTION
        const authAction = action === CONFIRM_LOSS_ACTION ? CONFIRM_AUTHORIZED_ACTION : action === CONFIRM_PARTIAL_LOSS_ACTION ? PARTIAL_AUTHORIZED_ACTION : RESUME_AUTHORIZED_ACTION
        const reason = str(ownerAuthSnap.get('reason'))
        const exp = num(am.expectedReversalNetPaise)
        const evidenceUrl = str(am.evidenceUrl)
        const reqAction = action === CONFIRM_LOSS_ACTION ? { action: CONFIRM_LOSS_ACTION } : action === CONFIRM_PARTIAL_LOSS_ACTION ? { action: CONFIRM_PARTIAL_LOSS_ACTION } : {}
        const params = reason && exp !== null ? { disputeId, reason, requestId: String(lr.requestId), dashboardVerified: true as const, expectedReversalNetPaise: exp, evidenceUrl, ...reqAction } : null
        const valid = ownerAuthSnap.exists && ownerAuthSnap.get('action') === authAction && ownerAuthSnap.get('entityId') === disputeId
          && am.generation === lr.generation && am.fingerprint === lr.fingerprint && !!params && resumeRequestFingerprint(params) === lr.fingerprint
        recovery = valid && params
          ? { available: true, action, requestId: params.requestId, generation: lr.generation as number, reason: params.reason, expectedReversalNetPaise: params.expectedReversalNetPaise, evidenceUrl: params.evidenceUrl, dashboardVerified: true }
          : { available: false, why: !ownerAuthSnap.exists ? 'authorization_record_missing' : 'parameters_do_not_reproduce_the_recorded_request' }
      }

      // ── evidence ──
      const events = rec(d.events)
      const lostEv = rec(events.payment_dispute_lost), wonEv = rec(events.payment_dispute_won)
      const deliveries = deliveriesSnap.docs.slice(0, LOSS_VIEW_BOUNDS.deliveries).map(x => ({
        key: x.id, eventType: str(x.get('eventType')), entityStatus: str(x.get('entityStatus')), amountPaise: num(x.get('amountPaise')), amountDeductedPaise: num(x.get('amountDeductedPaise')),
        processedAt: iso(x.get('processedAt')), effect: str(x.get('effect')), statusBefore: str(x.get('statusBefore')), statusAfter: str(x.get('statusAfter')),
      }))
      const resumeCodes = [...actions[RESUME_LOSS_ACTION].blockers, ...actions[RESUME_LOSS_ACTION].setAsideBlockers].map(b => b.code)
      const loss = d.loss ? rec(d.loss) : null
      const fin = loss ? rec(loss.finalization) : null
      const ac = d.adminConfirmation ? rec(d.adminConfirmation) : null
      const rr = d.reviewResolution ? rec(d.reviewResolution) : null
      const strs = (v: unknown) => (Array.isArray(v) ? v.map(String) : [])

      return {
        disputeId, evaluatedAt: new Date(nowMs).toISOString(), evaluation: 'complete',
        dispute: {
          status: str(d.status), outcome: str(d.outcome), reviewOpen: d.reviewOpen === true,
          reviewReasons: strs(d.reviewReasons),
          lossApplied: bool(d.lossApplied), lossError: str(d.lossError), holdActive: d.holdActive === true, protection: str(d.protection),
        },
        evidence: {
          lost: Object.keys(lostEv).length ? { amountPaise: num(lostEv.amountPaise), amountDeductedPaise: num(lostEv.amountDeductedPaise), entityStatus: str(lostEv.entityStatus), phase: str(lostEv.phase), at: iso(lostEv.at) } : null,
          won: Object.keys(wonEv).length ? { entityStatus: str(wonEv.entityStatus), at: iso(wonEv.at) } : null,
          deliveries, deliveriesCapped: deliveriesSnap.size > LOSS_VIEW_BOUNDS.deliveries,
          lostDeliveryCount: e.lostDeliveries.length, lostDeliveriesCapped: e.lostDeliveries.length >= LOSS_VIEW_BOUNDS.lostDeliveries,
          lostDeliveriesAgree: canonical.lostAmountPaise === null ? null : e.lostDeliveries.every(x => x.amountPaise === canonical.lostAmountPaise),
        },
        identity: {
          paymentId: str(d.paymentId), orderId: str(d.orderId), registrationId: str(d.registrationId), ptxId, organizerUid: str(d.organizerUid), eventSlug: str(d.eventSlug),
          consistent: row && e.intent ? !resumeCodes.includes('identity_mismatch') : null,
        },
        amounts: {
          disputedPaise: num(d.amountPaise), chargedPaise: e.intent ? canonical.chargedPaise : null, remainingChargePaise: e.intent ? canonical.remainingChargePaise : null, lostAmountPaise: canonical.lostAmountPaise, expectedReversalNetPaise: expected,
          partial: partialCanonical ? {
            expectedReversalNetPaise: partialExpected, lossGrossPaise: partialCanonical.partial ? canonical.lostAmountPaise : null,
            feeSharePaise: partialCanonical.partial?.feeSharePaise ?? null, completesGross: partialCanonical.partial?.completesGross ?? null,
            netPaise: partialCanonical.partial?.netPaise ?? null, priorReversedNetPaise: partialCanonical.partial?.priorReversedNetPaise ?? null,
            remainingNetBeforePaise: partialCanonical.partial?.remainingNetBeforePaise ?? null, applied: !!e.partialRow,
            existingDisputeIds: Array.isArray(rec(row?.disputePartialLoss).disputeIds) ? (rec(row?.disputePartialLoss).disputeIds as unknown[]).filter((x): x is string => typeof x === 'string') : [],
            ...(() => {
              const avail = walletSnap?.exists ? num(walletSnap.get('availablePaise')) : null
              return { walletAvailablePaise: avail, shortfallPaise: avail !== null && partialExpected !== null && !e.partialRow ? Math.max(0, partialExpected - Math.max(0, avail)) : null }
            })(),
          } : null,
          ...(() => {
            const entry = rec(rec(e.intent?.[DISPUTE_CHARGEBACKS_FIELD])[disputeId])
            const res = entry.state === 'resolved' ? rec(entry.resolution) : null
            const reservation = Object.keys(entry).length ? { state: str(entry.state), amountPaise: num(entry.amountPaise), reason: str(entry.reason), deliveryKey: str(entry.deliveryKey), recordedAt: iso(entry.recordedAt), resolution: res ? { basis: str(res.basis), by: str(res.by), at: iso(res.at) } : null } : null
            if (!e.intent) return { reservation, refundableGross: null }
            const cb = disputeChargebackGross({ row, chargedPaise: e.intent.amount, entries: e.intent[DISPUTE_CHARGEBACKS_FIELD] })
            const bal = refundBalance({ chargedPaise: e.intent.amount, gatewayRefundsPaise: e.intent.gatewayRefundsPaise, manualRefundedPaise: rec(e.intent.manualRefundsPaise) && Object.values(rec(e.intent.manualRefundsPaise)).reduce<number>((t, v) => t + (typeof v === 'number' && v > 0 ? v : 0), 0), operations: e.intent.refundOperations, disputeRecoveredPaise: cb.confirmedPaise, disputePendingPaise: cb.pendingPaise, disputeBlocked: cb.blocked, disputeFullPending: cb.fullPending })
            return { reservation, refundableGross: { remainingPaise: bal.remainingPaise, confirmedPaise: cb.confirmedPaise, pendingPaise: cb.pendingPaise, blocked: cb.blocked, fullPending: cb.fullPending } }
          })(),
        },
        settlement: ptxId ? { exists: !!row, status: str(row?.status), releaseStatus: str(row?.releaseStatus), netSettlementPaise: num(row?.netSettlementPaise) } : null,
        loss: {
          recorded: loss ? {
            reversed: bool(loss.reversed), debitedPaise: num(loss.debitedPaise), debitKnown: bool(loss.debitKnown), insolvent: bool(loss.insolvent), source: str(loss.source), finalizedVia: str(loss.finalizedVia),
            finalization: fin && Object.keys(fin).length ? { mode: str(fin.mode), requestId: str(fin.requestId), generation: num(fin.generation), at: iso(fin.at) } : null,
            kind: str(loss.kind),
            partial: loss.partial ? (() => { const lp = rec(loss.partial); return { partialRowId: str(lp.partialRowId), lossGrossPaise: num(lp.lossGrossPaise), reversalNetPaise: num(lp.reversalNetPaise), feeSharePaise: num(lp.feeSharePaise) } })() : null,
          } : null,
          reconstructed: row?.status === 'disputed' && rebuilt?.ok ? { reversedNetPaise: num(rebuilt.summary.reversedNetPaise), debitedPaise: num(rebuilt.summary.debitedPaise), debitKnown: rebuilt.summary.debitKnown, insolvent: bool(rebuilt.summary.insolvent), evidence: String(rebuilt.summary.evidence) } : null,
        },
        clawback: ptxId ? {
          exists: !!clawback, reason: str(clawback?.reason), status: str(clawback?.status), reversalAmountPaise: num(clawback?.reversalAmountPaise), recoveredAmountPaise: num(clawback?.recoveredAmountPaise), outstandingPaise: num(clawback?.outstandingAmountPaise),
          partial: partialClawSnap ? (() => { const c = partialClawSnap.exists ? partialClawSnap.data() as Doc : null; return { exists: !!c, reason: str(c?.reason), status: str(c?.status), reversalAmountPaise: num(c?.reversalAmountPaise), recoveredAmountPaise: num(c?.recoveredAmountPaise), outstandingPaise: num(c?.outstandingAmountPaise) } })() : null,
        } : null,
        actions, recommended: recommendLossAction(actions),
        processing: { ...proc, takeoverAllowed: anyTakeover, takeoverBookkeepingOnly },
        recovery,
        confirmation: ac || rr ? {
          adminConfirmation: ac ? { adminUid: str(ac.adminUid), requestId: str(ac.requestId), generation: num(ac.generation), reason: str(ac.reason), evidenceUrl: str(ac.evidenceUrl), lostDeliveryKeys: strs(ac.lostDeliveryKeys), lostAmountPaise: num(ac.lostAmountPaise), outcome: str(ac.outcome), confirmedAt: iso(ac.confirmedAt) } : null,
          reviewResolution: rr ? { via: str(rr.via), adminUid: str(rr.adminUid), requestId: str(rr.requestId), generation: num(rr.generation), resolvedReasons: strs(rr.resolvedReasons), unresolvedReasons: strs(rr.unresolvedReasons), reviewClosed: bool(rr.reviewClosed), at: iso(rr.at) } : null,
        } : null,
        history: auditSnap.docs.slice(0, LOSS_VIEW_BOUNDS.audit).map(x => {
          const m = rec(x.get('metadata'))
          return { action: str(x.get('action')), at: iso(x.get('createdAt')), adminUid: str(x.get('adminUid')), reason: str(x.get('reason')), requestAction: str(m.action), outcome: str(m.outcome), generation: num(m.generation), superseded: m.superseded === true, authoritative: bool(m.authoritative) }
        }),
        historyCapped: auditSnap.size > LOSS_VIEW_BOUNDS.audit,
      }
    }, { readOnly: true })
  } catch (err) {
    console.error('[disputeLossView] evaluation failed (reported as unavailable):', err instanceof Error ? err.message : err)
    return unavailable(disputeId)
  }
}

