// P1 · the ONE bridge from an approved organizer refund request to the EXISTING protected gateway refund
// service (app/api/organizer/registrations/[registrationId]/refund — Super Admin only, idempotent). Server-only.
//
// It invokes that route's own handler with the approving Super Admin's credentials, so the route re-verifies
// the Super Admin itself, applies its own transactional paid → refund_pending claim, reuses an existing gateway
// refund instead of creating a second one, holds the settlement while the refund is pending and leaves
// completion to the refund.processed webhook. No gateway call lives here (refundCallSiteBoundary).

import { NextRequest } from 'next/server'
import { logAdminActionOrRecord } from '@/lib/admin/audit'
import { recordApprovalOutcome, syncRefundRequest, requestOperationId, type RefundRequestView } from '@/lib/refunds/refundRequests'

export type GatewayOutcome =
  | { kind: 'accepted'; refundId: string | null; pending: boolean }
  | { kind: 'failed'; reason: string }
  | { kind: 'unknown'; reason: string }

/** PURE — what the protected refund route's answer means for the request. */
export function interpretGatewayResponse(status: number, body: { success?: unknown; refundId?: unknown; pending?: unknown; error?: unknown }): GatewayOutcome {
  const err = typeof body.error === 'string' ? body.error : `refund service answered ${status}`
  if (status === 200 && body.success === true) {
    return { kind: 'accepted', refundId: typeof body.refundId === 'string' ? body.refundId : null, pending: body.pending === true }
  }
  // the gateway refused / reported failure (the route released its claim: no money moved) or the payment is not
  // refundable through the gateway at all
  if (status === 502 || status === 400 || status === 404 || status === 422) return { kind: 'failed', reason: err }
  // a refund already in progress, a status change, a rate limit, a server error: the outcome is NOT known — the
  // request stays 'approved' and is reconciled from the registration / refund evidence (never re-sent blindly)
  return { kind: 'unknown', reason: err }
}

export async function initiateApprovedRefund(req: NextRequest, request: RefundRequestView, adminUid: string, reason: string): Promise<GatewayOutcome> {
  const { POST: gatewayRefund } = await import('@/app/api/organizer/registrations/[registrationId]/refund/route')
  let outcome: GatewayOutcome
  try {
    const res = await gatewayRefund(new NextRequest(`http://internal/api/organizer/registrations/${request.registrationId}/refund`, {
      method: 'POST',
      headers: { authorization: req.headers.get('authorization') ?? '', 'content-type': 'application/json' },
      // P1-B — exactly the approved amount (full or partial), and the request's own operation key: a retry of this
      // request resumes the same refund at the service (looked up by its operation id), never a second one.
      body: JSON.stringify({ reason: `Refund request ${request.requestId}: ${reason}`.slice(0, 500), amountPaise: request.requestedPaise, operationKey: requestOperationId(request.requestId) }),
    }), { params: Promise.resolve({ registrationId: request.registrationId }) })
    outcome = interpretGatewayResponse(res.status, await res.json().catch(() => ({})) as Record<string, unknown>)
  } catch (err) {
    outcome = { kind: 'unknown', reason: err instanceof Error ? err.message.slice(0, 200) : 'refund service error' }
  }
  // The gateway may have accepted the refund even if recording that here fails: the request then stays 'approved'
  // and is reconciled from the registration (refund_pending / refunded) and the refund record on the next read,
  // the webhook or Refresh. A Retry is refused once it is processing, and the protected service reuses an
  // existing refund in any case — never a second refund.
  await recordApprovalOutcome(request.requestId, outcome.kind === 'unknown' ? { kind: 'unknown' } : outcome)
    .catch(err => console.error('[refund-request] outcome not recorded; left for reconciliation', { requestId: request.requestId, err }))
  const status = await syncRefundRequest(request.requestId).catch(() => null)
  await logAdminActionOrRecord({
    adminUid, actorRole: 'super_admin', action: 'registration.refund_request_outcome', entityType: 'registration',
    entityId: request.registrationId, reason,
    metadata: { requestId: request.requestId, outcome: outcome.kind, requestStatus: status, approvedPaise: request.requestedPaise,
      ...(outcome.kind === 'accepted' ? { refundId: outcome.refundId, gatewayPending: outcome.pending } : { detail: outcome.reason }) },
    correlation: { registrationId: request.registrationId, organizerUid: request.organizerUid || undefined,
      ...(outcome.kind === 'accepted' && outcome.refundId ? { refundId: outcome.refundId } : {}) },
  })
  return outcome
}
