// POST /api/organizer/registrations/cancel
//
// Cancels a registration and restores event capacity atomically.
// The organizer must own the registration (organizerUid check inside the transaction).

import { NextRequest, NextResponse }  from 'next/server'
import { authorizeWorkspace }         from '@/lib/team/workspace'
import {
  cancelRegistration,
  writeAuditEntry,
  AlreadyCancelledError,
  RegistrationNotFoundError,
  UnauthorizedCancellationError,
  PaymentNotRefundedError,
} from '@/lib/firebase/firestore/registrations'
import { PAID_REJECTION_MESSAGE } from '@/lib/registrations/paidRejection'
import { scheduleAttendeeDelivery } from '@/lib/notifications/attendeeOutbox'

interface CancelBody {
  registrationId: string
  reason?:        string
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  // ── 1. Verify organizer token ──────────────────────────────────────────────
  const authz = await authorizeWorkspace(req, 'registrations')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  // ── 2. Parse body ──────────────────────────────────────────────────────────
  let body: CancelBody
  try {
    body = (await req.json()) as CancelBody
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid request body' }, { status: 400 })
  }

  const { registrationId } = body
  if (!registrationId || typeof registrationId !== 'string') {
    return NextResponse.json({ success: false, error: 'registrationId is required' }, { status: 400 })
  }

  // ── 3. Cancel atomically: status, counter decrement, claim cleanup ─────────
  try {
    // F-07 — same financial protection and the same audit entry as the per-registration route
    // EMAIL-REL-2 — the attendee's cancellation notice (the Phase 1 notice), staged in the cancellation transaction
    const { notificationOutboxId } = await cancelRegistration(registrationId, uid, {
      source: 'organizer_legacy', actorUid: authz.callerUid,
      reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : null,
      notifyAttendee: true,
    })
    if (notificationOutboxId) scheduleAttendeeDelivery(notificationOutboxId)
    writeAuditEntry(registrationId, 'cancelled', authz.callerUid, 'organizer', uid).catch(err =>
      console.error('[organizer/registrations/cancel] Failed to write audit entry:', err),
    )
    return NextResponse.json({ success: true })
  } catch (err) {
    if (err instanceof RegistrationNotFoundError) {
      return NextResponse.json({ success: false, error: 'Registration not found' }, { status: 404 })
    }
    // RD-B11 D4 — a paid PENDING registration is cancelled only after its refund has completed.
    if (err instanceof PaymentNotRefundedError) {
      return NextResponse.json({ success: false, error: PAID_REJECTION_MESSAGE[err.reason], code: err.reason }, { status: 409 })
    }
    if (err instanceof AlreadyCancelledError) {
      return NextResponse.json({ success: false, error: 'Registration is already cancelled' }, { status: 409 })
    }
    if (err instanceof UnauthorizedCancellationError) {
      return NextResponse.json({ success: false, error: 'Not authorized to cancel this registration' }, { status: 403 })
    }
    console.error('[organizer/registrations/cancel] Unexpected error:', { registrationId, err })
    return NextResponse.json({ success: false, error: 'Failed to cancel registration' }, { status: 500 })
  }
}
