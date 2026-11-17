// POST /api/organizer/registrations/[registrationId]/reject
//
// Rejects a pending registration:
//   - status → rejected
//   - counter NOT touched (pending was never counted)
//   - No automatic refund (handled separately if payment was involved)

import { NextRequest, NextResponse }  from 'next/server'
import { authorizeWorkspace }          from '@/lib/team/workspace'
import {
  rejectRegistration,
  writeAuditEntry,
  RegistrationNotFoundError,
  NotPendingError,
  PaymentNotRefundedError,
  AlreadyRejectedError,
  UnauthorizedCancellationError,
} from '@/lib/firebase/firestore/registrations'
import { scheduleAttendeeDelivery }    from '@/lib/notifications/attendeeOutbox'
import { PAID_REJECTION_MESSAGE }      from '@/lib/registrations/paidRejection'

export interface RejectRegistrationResponse {
  success: boolean
  error?:  string
}

export async function POST(
  req:     NextRequest,
  context: { params: Promise<{ registrationId: string }> },
): Promise<NextResponse<RejectRegistrationResponse>> {
  // ── 1. Auth ────────────────────────────────────────────────────────────────
  const authz = await authorizeWorkspace(req, 'registrations')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid
  const callerUid = authz.callerUid

  const { registrationId } = await context.params
  if (!registrationId) {
    return NextResponse.json({ success: false, error: 'registrationId is required' }, { status: 400 })
  }

  // ── 1b. Parse optional reason ─────────────────────────────────────────────
  let reason: string | undefined
  try {
    const body = await req.json().catch(() => null) as { reason?: unknown } | null
    if (typeof body?.reason === 'string' && body.reason.trim()) {
      reason = body.reason.trim()
    }
  } catch { /* no body — fine */ }

  // ── 2. Reject atomically ───────────────────────────────────────────────────
  // EMAIL-REL-1 — the rejection notice is staged on the durable outbox IN the rejection transaction (and the reason is
  // stored on the registration), so a committed rejection always has its notice; it is delivered after the response and
  // retried by the ops-alerts cron until delivered — never lost with a recycled instance.
  let noticeId: string | null = null
  try {
    noticeId = (await rejectRegistration(registrationId, uid, { reason: reason ?? null, notifyAttendee: true })).notificationOutboxId
  } catch (err) {
    if (err instanceof RegistrationNotFoundError) {
      return NextResponse.json({ success: false, error: 'Registration not found' }, { status: 404 })
    }
    if (err instanceof NotPendingError) {
      return NextResponse.json({ success: false, error: 'Only pending registrations can be rejected' }, { status: 409 })
    }
    if (err instanceof PaymentNotRefundedError) {
      // RD-B4 Task 6 — no automatic refund: the payment is refunded first, then the registration rejected.
      return NextResponse.json({ success: false, error: PAID_REJECTION_MESSAGE[err.reason] }, { status: 409 })
    }
    if (err instanceof AlreadyRejectedError) {
      return NextResponse.json({ success: false, error: 'Registration is already rejected' }, { status: 409 })
    }
    if (err instanceof UnauthorizedCancellationError) {
      return NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
    }
    console.error('[reject] Unexpected error:', { registrationId, err })
    return NextResponse.json({ success: false, error: 'Failed to reject registration' }, { status: 500 })
  }

  // ── 3. Audit entry (fire-and-forget) ──────────────────────────────────────
  writeAuditEntry(registrationId, 'rejected', callerUid, 'organizer', uid).catch(err =>
    console.error('[reject] Failed to write audit entry:', err),
  )

  // ── 4. Rejection email — durable (staged above); delivered after the response, cron fallback ──
  if (noticeId) scheduleAttendeeDelivery(noticeId)

  return NextResponse.json({ success: true })
}
