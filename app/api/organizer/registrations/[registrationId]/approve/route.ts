// POST /api/organizer/registrations/[registrationId]/approve
//
// Approves a pending registration:
//   - status → confirmed
//   - registrationCounters incremented
//   - confirmation email sent to attendee

import { NextRequest, NextResponse }  from 'next/server'
import { authorizeWorkspace }           from '@/lib/team/workspace'
import {
  approveRegistration,
  writeAuditEntry,
  RegistrationNotFoundError,
  NotPendingError,
  UnauthorizedCancellationError,
  CapacityBlocksApprovalError,
  PaymentNotApprovableError,
} from '@/lib/firebase/firestore/registrations'
import { PAID_APPROVAL_MESSAGE } from '@/lib/registrations/paidRejection'
import { confirmationOutboxId, scheduleAttendeeDelivery } from '@/lib/notifications/attendeeOutbox'
import { sendApprovalWhatsApp }       from '@/lib/registrations/approvalWhatsApp'
import { runAfterResponse }           from '@/lib/server/afterResponse'

export interface ApproveRegistrationResponse {
  success: boolean
  error?:  string
}

export async function POST(
  req:     NextRequest,
  context: { params: Promise<{ registrationId: string }> },
): Promise<NextResponse<ApproveRegistrationResponse>> {
  // ── 1. Auth ────────────────────────────────────────────────────────────────
  const authz = await authorizeWorkspace(req, 'registrations')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid
  const callerUid = authz.callerUid

  const { registrationId } = await context.params
  if (!registrationId) {
    return NextResponse.json({ success: false, error: 'registrationId is required' }, { status: 400 })
  }

  // ── 2. Approve atomically ──────────────────────────────────────────────────
  try {
    await approveRegistration(registrationId, uid)
  } catch (err) {
    if (err instanceof RegistrationNotFoundError) {
      return NextResponse.json({ success: false, error: 'Registration not found' }, { status: 404 })
    }
    if (err instanceof NotPendingError) {
      return NextResponse.json({ success: false, error: 'Registration is not pending approval' }, { status: 409 })
    }
    if (err instanceof CapacityBlocksApprovalError) {
      const msg = err.reason === 'LICENCE_INACTIVE'
        ? "Cannot approve — this event's licence is not active (suspended, cancelled or refunded)."
        : err.reason === 'EVENT_CAPACITY_FULL'
        ? 'Event is at full capacity — cannot approve.'
        : 'This pass is at full capacity — cannot approve.'
      return NextResponse.json({ success: false, error: msg }, { status: 409 })
    }
    if (err instanceof UnauthorizedCancellationError) {
      return NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
    }
    // RD-B11 D1 — the payment was refunded / is refunding: never confirmed.
    if (err instanceof PaymentNotApprovableError) {
      return NextResponse.json({ success: false, error: PAID_APPROVAL_MESSAGE[err.reason], code: err.reason }, { status: 409 })
    }
    console.error('[approve] Unexpected error:', { registrationId, err })
    return NextResponse.json({ success: false, error: 'Failed to approve registration' }, { status: 500 })
  }

  // ── 3. Audit entry (fire-and-forget) ──────────────────────────────────────
  writeAuditEntry(registrationId, 'approved', callerUid, 'organizer', uid).catch(err =>
    console.error('[approve] Failed to write audit entry:', err),
  )

  // ── 4b. RD-B6 Task 8 — the attendee WhatsApp confirmation, INDEPENDENT of the email below and
  // only now that the approval transaction has committed. Scheduled with after() so the platform
  // keeps it alive (a detached send was frozen with the response). Billing, the event switch and
  // duplicate protection live in the sender (lib/registrations/approvalWhatsApp).
  await runAfterResponse(`whatsapp-approval ${registrationId}`, () => sendApprovalWhatsApp(registrationId))

  // ── 4. Confirmation email ──────────────────────────────────────────────────
  // PL-A8C — staged durably by approveRegistration in the approval transaction (reg_confirm_{registrationId});
  // delivered right after the response, and by the ops-alerts cron if that does not happen.
  scheduleAttendeeDelivery(confirmationOutboxId(registrationId))

  return NextResponse.json({ success: true })
}
