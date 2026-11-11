// GET/POST /api/admin/refund-requests/[id]
//
// P1 — one organizer refund request: GET returns everything a Super Admin needs to decide it (the request after
// reconciling it with the gateway outcome, the payment and its refunds, the registration, any cancellation
// liability, the settlement row and its holds, the audit trail).
//
// POST { action, reason, confirm } — Super Admin only, a 3–500 character reason on every action:
//   approve   (confirm: true) — claim the PENDING request in a transaction (re-checking the payment and what is
//             left to refund; a concurrent approval loses), then initiate the refund through the EXISTING protected
//             gateway refund service (lib/refunds/refundRequestGateway.ts). The request becomes 'processing' when the
//             gateway accepts the refund — 'processed' only once the gateway confirms it.
//   reject    — the pending request is rejected; nothing about the payment or registration changes.
//   retry     — an 'approved' request whose gateway outcome is unknown is sent again: the protected service is
//             idempotent (an existing refund is reused, an in-progress claim is refused) — never a second refund.
//             P1-B: a 'processing' PARTIAL request may be retried too — the service then re-reads that refund at the
//             gateway (read-only) and applies a processed / failed outcome a missed webhook never delivered.
//   withdraw  (confirm: true) — an approved request whose refund never started ends as 'failed'.
//   conclude  (confirm: true) — P1-B review: an approved request whose gateway call was ATTEMPTED but whose refund cannot
//             be found ends as 'failed' — ONLY when fresh gateway evidence proves no refund exists (the refund list shows
//             none naming it AND agrees with the payment's amount_refunded; lib/refunds/refundOperationRecovery.ts)
//             AND the Super Admin attests the Razorpay Dashboard shows no refund (dashboardVerified: true) — Razorpay's
//             docs do not establish those reads as proof on their own. Otherwise the amount stays reserved. Nothing is sent.
//   refresh   — reconcile with the registration / refund evidence (no money).
// Every action is audited (adminAuditLogs).

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { parseFinancialReason } from '@/lib/admin/financialReason'
import {
  getRefundRequestDetail, rejectRefundRequest, claimRefundRequestApproval, withdrawRefundRequestApproval, syncRefundRequest,
  toRefundRequestView, REFUND_REQUESTS, recordApprovalOutcome, requestOperationId,
} from '@/lib/refunds/refundRequests'
import { concludeOperationWithGatewayEvidence } from '@/lib/refunds/refundOperationRecovery'
import { initiateApprovedRefund } from '@/lib/refunds/refundRequestGateway'
import { adminDb } from '@/lib/firebase/admin'

export const dynamic = 'force-dynamic'
type Ctx = { params: Promise<{ id: string }> }
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/

export async function GET(req: NextRequest, context: Ctx): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const { id } = await context.params
  if (!ID_RE.test(id)) return NextResponse.json({ error: 'Invalid id.' }, { status: 400 })
  const detail = await getRefundRequestDetail(id)
  if (!detail) return NextResponse.json({ error: 'Refund request not found.' }, { status: 404 })
  return NextResponse.json(detail, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: NextRequest, context: Ctx): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const adminUid = gate.uid
  const { id } = await context.params
  if (!ID_RE.test(id)) return NextResponse.json({ error: 'Invalid id.' }, { status: 400 })
  let body: { action?: unknown; reason?: unknown; confirm?: unknown; dashboardVerified?: unknown } = {}
  try { body = await req.json() as typeof body } catch { body = {} }
  const action = typeof body.action === 'string' ? body.action : ''
  if (!['approve', 'reject', 'retry', 'withdraw', 'conclude', 'refresh'].includes(action)) {
    return NextResponse.json({ error: 'action must be approve, reject, retry, withdraw, conclude or refresh.', code: 'INVALID_ACTION' }, { status: 400 })
  }
  if (action === 'refresh') {
    const status = await syncRefundRequest(id)
    if (status === null) return NextResponse.json({ error: 'Refund request not found.' }, { status: 404 })
    return NextResponse.json({ status })
  }
  const r = parseFinancialReason(body.reason)
  if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: 400 })
  if ((action === 'approve' || action === 'withdraw' || action === 'conclude') && body.confirm !== true) {
    return NextResponse.json({ error: 'Confirm this action (confirm: true).', code: 'CONFIRMATION_REQUIRED' }, { status: 400 })
  }

  if (action === 'reject') {
    const out = await rejectRefundRequest(id, adminUid, r.reason)
    return out.ok ? NextResponse.json({ request: out.request }) : NextResponse.json({ error: out.error, code: out.code }, { status: out.status })
  }
  if (action === 'conclude') {
    await syncRefundRequest(id).catch(() => undefined)
    const snap = await adminDb.doc(`${REFUND_REQUESTS}/${id}`).get()
    if (!snap.exists) return NextResponse.json({ error: 'Refund request not found.' }, { status: 404 })
    const rq = toRefundRequestView(snap.id, snap.data()!)
    if (rq.status !== 'approved' || rq.gatewayRefundId) {
      return NextResponse.json({ error: `Only an approved request whose refund outcome is unknown can be concluded (it is ${rq.status}).`, code: 'NOT_CONCLUDABLE' }, { status: 409 })
    }
    const out = await concludeOperationWithGatewayEvidence({ registrationId: rq.registrationId, operationId: requestOperationId(id), adminUid, reason: r.reason, dashboardVerified: body.dashboardVerified === true })
    if (!out.ok) return NextResponse.json({ error: out.error, code: out.code }, { status: out.status })
    await recordApprovalOutcome(id, { kind: 'failed', reason: `Concluded on gateway evidence: no refund was created (${r.reason})`.slice(0, 300) })
    const after = await adminDb.doc(`${REFUND_REQUESTS}/${id}`).get()
    return NextResponse.json({ request: after.exists ? toRefundRequestView(after.id, after.data()!) : rq })
  }
  if (action === 'withdraw') {
    const out = await withdrawRefundRequestApproval(id, adminUid, r.reason)
    return out.ok ? NextResponse.json({ request: out.request }) : NextResponse.json({ error: out.error, code: out.code }, { status: out.status })
  }

  let request
  if (action === 'approve') {
    const claim = await claimRefundRequestApproval(id, adminUid, r.reason)
    if (!claim.ok) return NextResponse.json({ error: claim.error, code: claim.code }, { status: claim.status })
    request = claim.request
  } else {
    // retry: only an approved request without a linked gateway refund (its earlier outcome was unknown)
    await syncRefundRequest(id).catch(() => undefined)
    const snap = await adminDb.doc(`${REFUND_REQUESTS}/${id}`).get()
    if (!snap.exists) return NextResponse.json({ error: 'Refund request not found.' }, { status: 404 })
    request = toRefundRequestView(snap.id, snap.data()!)
    const recheckPartial = request.status === 'processing' && request.refundType === 'partial'
    if (!recheckPartial && (request.status !== 'approved' || request.gatewayRefundId)) {
      return NextResponse.json({ error: `Only an approved request whose refund has not started, or a partial refund still processing, can be retried (it is ${request.status}).`, code: 'NOT_RETRYABLE' }, { status: 409 })
    }
  }
  const outcome = await initiateApprovedRefund(req, request, adminUid, r.reason)
  const after = await adminDb.doc(`${REFUND_REQUESTS}/${id}`).get()
  return NextResponse.json({ outcome, request: after.exists ? toRefundRequestView(after.id, after.data()!) : request })
}
