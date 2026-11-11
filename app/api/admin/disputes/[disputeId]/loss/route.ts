// POST /api/admin/disputes/[disputeId]/loss — P2.3 · WS4-B. Super Admin only (requireSuperAdmin — ADMIN_UIDS). no-store.
//
//   { action: 'finalize_loss_summary', reason (3–500), requestId (8–80) }                                    (step 2)
//     → records the RECONSTRUCTED loss summary of an ALREADY-COMMITTED dispute reversal (lib/disputes/disputeLossFinalize.ts).
//       Metadata only: it never reverses, debits, credits, claws back, pays out or refunds.
//   { action: 'resume_pending_loss', reason, requestId, dashboardVerified: true, expectedReversalNetPaise, evidenceUrl? } (step 3)
//     → resumes a VERIFIED full loss (recorded signed LOST) whose reversal never committed, ONLY through the existing
//       applyDisputeLoss (lib/disputes/disputeLossResume.ts). Moves money once at most; the same requestId resumes an
//       interrupted request; a requestId reused for anything else is refused.
//   { action: 'confirm_full_loss', reason, requestId, dashboardVerified: true, expectedReversalNetPaise, evidenceUrl? } (step 4)
//     → confirms a FULL loss whose clean signed LOST was recorded while the dispute was already IN REVIEW (S5), through the
//       same fenced pipeline (lib/disputes/disputeLossResume.ts, mode 'confirm'). The dispute becomes 'lost' only after the
//       reversal is proven applied; any refusal leaves it in review.
//   { action: 'confirm_partial_loss', reason, requestId, dashboardVerified: true, expectedReversalNetPaise, evidenceUrl? } (WS4-C)
//     → confirms a PARTIAL loss (C1: signed LOST amount = amount_deducted = recorded amount, below the charge left) of a RELEASED
//       settlement through the same fenced pipeline (mode 'partial'); the money step is the partial-loss ledger transaction
//       (lib/disputes/disputePartialLoss.ts). The webhook never applies a partial loss.
//
//   { action: 'resolve_chargeback_reservation', reason, requestId, basis, dashboardVerified: true, evidenceUrl?, justification?,
//     confirmDisputeId, expectedState, expectedAmountPaise, expectedDeliveryKey } (WS4-H · H1)
//     → resolves ONE chargeback refund reservation on the payment (lib/disputes/chargebackReservationResolve.ts). It never moves
//       money and never changes the dispute's outcome; the basis must be supported by the records.
//
// The settlement row, organizer, payment and amounts come ONLY from RegisterDesk's records — a request carrying any other
// field is refused. No other action exists here.
//
// GET (step 5) → the read-only loss view used by the Super Admin dispute drawer (DisputeLossPanel). Informational only.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { parseFinalizeInput } from '@/lib/disputes/disputeLossFinalizeRules'
import { finalizeLossSummary } from '@/lib/disputes/disputeLossFinalize'
import { parseResumeInput, RESUME_LOSS_ACTION, CONFIRM_LOSS_ACTION, CONFIRM_PARTIAL_LOSS_ACTION } from '@/lib/disputes/disputeLossResumeRules'
import { resumePendingLoss, confirmFullLoss, confirmPartialLoss } from '@/lib/disputes/disputeLossResume'
import { readDisputeLossView } from '@/lib/disputes/disputeLossView'
import { parseResolveInput, RESOLVE_RESERVATION_ACTION } from '@/lib/disputes/chargebackReservationResolveRules'
import { resolveChargebackReservation } from '@/lib/disputes/chargebackReservationResolve'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store' }
type Ctx = { params: Promise<{ disputeId: string }> }
const DISPUTE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/

// GET (step 5) — the financial LOSS VIEW: evidence, amounts, the eligibility of each action with its blockers, the processing
// state and the live request's recovery parameters (lib/disputes/disputeLossView.ts — one READ-ONLY transaction). INFORMATIONAL:
// every POST below re-proves everything. Nothing is written; no financial helper is reachable from here.
export async function GET(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const { disputeId } = await ctx.params
  if (typeof disputeId !== 'string' || !DISPUTE_ID_RE.test(disputeId)) return NextResponse.json({ error: 'The dispute id is not valid.', field: 'disputeId', code: 'INVALID_INPUT' }, { status: 400, headers: NO_STORE })
  const view = await readDisputeLossView(disputeId)
  if (!view) return NextResponse.json({ error: 'No such dispute.', code: 'NOT_FOUND' }, { status: 404, headers: NO_STORE })
  return NextResponse.json({ view }, { headers: NO_STORE })
}

export async function POST(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const { disputeId } = await ctx.params
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'The body must be JSON.', field: 'body', code: 'INVALID_INPUT' }, { status: 400, headers: NO_STORE }) }

  if (body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).action === RESUME_LOSS_ACTION) {
    const p = parseResumeInput(disputeId, body)
    if (!p.ok) return NextResponse.json({ error: p.error, field: p.field, code: p.code }, { status: 400, headers: NO_STORE })
    try {
      const r = await resumePendingLoss({ ...p.req, adminUid: gate.uid })
      if (!r.ok) return NextResponse.json({ error: r.error, code: r.code, ...(r.outcome ? { outcome: r.outcome } : {}), ...(r.replayed !== undefined ? { replayed: r.replayed } : {}), ...(r.blockers ? { blockers: r.blockers } : {}) }, { status: r.status, headers: NO_STORE })
      return NextResponse.json(r, { headers: NO_STORE })
    } catch (err) {
      console.error('[admin/disputes/loss] resume failed (the same requestId resumes it):', err)
      return NextResponse.json({ error: 'The resume did not finish — retry with the SAME requestId to resume it safely.', code: 'RESUME_INTERRUPTED' }, { status: 500, headers: NO_STORE })
    }
  }

  if (body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).action === CONFIRM_LOSS_ACTION) {
    const p = parseResumeInput(disputeId, body, CONFIRM_LOSS_ACTION)
    if (!p.ok) return NextResponse.json({ error: p.error, field: p.field, code: p.code }, { status: 400, headers: NO_STORE })
    try {
      const r = await confirmFullLoss({ ...p.req, action: CONFIRM_LOSS_ACTION, adminUid: gate.uid })
      if (!r.ok) return NextResponse.json({ error: r.error, code: r.code, ...(r.outcome ? { outcome: r.outcome } : {}), ...(r.replayed !== undefined ? { replayed: r.replayed } : {}), ...(r.blockers ? { blockers: r.blockers } : {}) }, { status: r.status, headers: NO_STORE })
      return NextResponse.json(r, { headers: NO_STORE })
    } catch (err) {
      console.error('[admin/disputes/loss] confirm failed (the same requestId resumes it):', err)
      return NextResponse.json({ error: 'The confirmation did not finish — retry with the SAME requestId to resume it safely.', code: 'RESUME_INTERRUPTED' }, { status: 500, headers: NO_STORE })
    }
  }

  if (body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).action === CONFIRM_PARTIAL_LOSS_ACTION) {
    const p = parseResumeInput(disputeId, body, CONFIRM_PARTIAL_LOSS_ACTION)
    if (!p.ok) return NextResponse.json({ error: p.error, field: p.field, code: p.code }, { status: 400, headers: NO_STORE })
    try {
      const r = await confirmPartialLoss({ ...p.req, action: CONFIRM_PARTIAL_LOSS_ACTION, adminUid: gate.uid })
      if (!r.ok) return NextResponse.json({ error: r.error, code: r.code, ...(r.outcome ? { outcome: r.outcome } : {}), ...(r.replayed !== undefined ? { replayed: r.replayed } : {}), ...(r.blockers ? { blockers: r.blockers } : {}) }, { status: r.status, headers: NO_STORE })
      return NextResponse.json(r, { headers: NO_STORE })
    } catch (err) {
      console.error('[admin/disputes/loss] partial confirm failed (the same requestId resumes it):', err)
      return NextResponse.json({ error: 'The partial-loss confirmation did not finish — retry with the SAME requestId to resume it safely.', code: 'RESUME_INTERRUPTED' }, { status: 500, headers: NO_STORE })
    }
  }

  // WS4-H (H1) — resolve ONE chargeback refund reservation (evidence + basis; never moves money, never changes the outcome)
  if (body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).action === RESOLVE_RESERVATION_ACTION) {
    const p = parseResolveInput(disputeId, body)
    if (!p.ok) return NextResponse.json({ error: p.error, field: p.field, code: p.code }, { status: 400, headers: NO_STORE })
    try {
      const r = await resolveChargebackReservation({ ...p.req, adminUid: gate.uid })
      if (!r.ok) return NextResponse.json({ error: r.error, code: r.code, ...(r.blockers ? { blockers: r.blockers } : {}) }, { status: r.status, headers: NO_STORE })
      return NextResponse.json(r, { headers: NO_STORE })
    } catch (err) {
      console.error('[admin/disputes/loss] reservation resolution failed (nothing was changed; retry with the SAME requestId):', err)
      return NextResponse.json({ error: 'The resolution did not finish — nothing was changed. Retry with the SAME requestId.', code: 'RESOLUTION_INTERRUPTED' }, { status: 500, headers: NO_STORE })
    }
  }

  // step 2 — unchanged (any other action is refused by parseFinalizeInput)
  const p = parseFinalizeInput(disputeId, body)
  if (!p.ok) return NextResponse.json({ error: p.error, field: p.field, code: p.code }, { status: 400, headers: NO_STORE })
  try {
    const r = await finalizeLossSummary({ disputeId: p.disputeId, adminUid: gate.uid, reason: p.reason, requestId: p.requestId })
    if (!r.ok) return NextResponse.json({ error: r.error, code: r.code, ...(r.blockers ? { blockers: r.blockers } : {}) }, { status: r.status, headers: NO_STORE })
    return NextResponse.json(r, { headers: NO_STORE })
  } catch (err) {
    console.error('[admin/disputes/loss] finalize failed:', err)
    return NextResponse.json({ error: 'The loss summary could not be finalized — nothing was changed.' }, { status: 500, headers: NO_STORE })
  }
}
