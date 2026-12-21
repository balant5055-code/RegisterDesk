// POST /api/organizer/email-logs/[logId]/retry
//
// Re-sends the email for a failed log entry and updates the log status.
//
// EMAIL-REL-1 — the retry no longer sends a confirmation of its own. It re-reads the registration on the server, refuses
// unless it is STILL eligible (lib/registrations/confirmationEligibility — never a cancelled / rejected / refunded /
// refund-pending / unpaid registration), then re-arms and delivers the registration's ONE outbox message
// (reg_confirm_{registrationId}): already delivered ⇒ not sent again; delivering right now ⇒ refused; delivery re-checks
// eligibility. Every attempt is appended to the log's `retries` history.
// Supports: registration_submitted (ticket email) and registration_approved (ticket email).
// Other template keys return 422 (not yet retryable).

import { NextRequest, NextResponse }  from 'next/server'
import { FieldValue }                  from 'firebase-admin/firestore'
import { adminDb }                      from '@/lib/firebase/admin'
import { notificationEngine, NotificationChannel } from '@/lib/notifications'
import { authorizeWorkspace }            from '@/lib/team/workspace'
import { updateEmailLog }              from '@/lib/email-logs/write'
import type { EmailLog }               from '@/lib/email-logs/types'
import type { RegistrationDocument }   from '@/lib/registrations/types'
import { rearmConfirmationForRetry, deliverAttendeeNow } from '@/lib/notifications/attendeeOutbox'
import { confirmationSkipReason, confirmationRefusalMessage } from '@/lib/registrations/confirmationEligibility'
import { isServiceRestricted }         from '@/lib/events/serviceRestrictionGate'
import { SERVICE_RESTRICTED_MESSAGE }  from '@/lib/events/serviceRestrictions'

export interface RetryEmailLogResponse {
  success: boolean
  error?:  string
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ logId: string }> },
): Promise<NextResponse<RetryEmailLogResponse>> {
  // ── 1. Auth ────────────────────────────────────────────────────────────────
  const authz = await authorizeWorkspace(req, 'broadcasts')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  const { logId } = await params
  const logRef = adminDb.collection('emailLogs').doc(logId)

  // ── 2. Ensure email provider is configured (before claiming the log) ────────
  // RD-EMAIL-PROVIDER — COARSE preflight on the platform default. The event slug is not
  // known yet here; the authoritative per-event gate runs at the send site below.
  if (!notificationEngine.isAvailable(NotificationChannel.EMAIL)) {
    return NextResponse.json(
      { success: false, error: 'Email provider not configured' },
      { status: 503 },
    )
  }

  const retryableKeys = new Set(['registration_submitted', 'registration_approved'])

  // ── 3. Atomically CLAIM the log: ownership + failed-status + retryable, then
  //       flip 'failed' → 'queued' so a concurrent retry can't double-send. ────
  const claim = await adminDb.runTransaction(async tx => {
    const snap = await tx.get(logRef)
    if (!snap.exists) return { ok: false as const, status: 404, error: 'Log entry not found' }
    const l = { id: snap.id, ...snap.data() } as EmailLog
    if (l.organizerUid !== uid) return { ok: false as const, status: 403, error: 'Forbidden' }
    if (l.status !== 'failed') {
      return { ok: false as const, status: 409, error: 'This email is not in a retryable state (already retried or in progress).' }
    }
    if (!retryableKeys.has(l.templateKey)) {
      return { ok: false as const, status: 422, error: `Retry not supported for template "${l.templateKey}"` }
    }
    // RD-COMMS-P2-D — the earlier attempt got NO definite answer from the provider: it may already
    // have been delivered, so it is not resent automatically (a duplicate to the attendee).
    if ((l as { deliveryUnknown?: unknown }).deliveryUnknown === true) {
      return { ok: false as const, status: 409, error: 'Delivery status unknown — this email may already have been delivered, so it is not resent automatically.' }
    }
    tx.update(logRef, { status: 'queued', updatedAt: FieldValue.serverTimestamp() })
    return { ok: true as const, log: l }
  })

  if (!claim.ok) {
    return NextResponse.json({ success: false, error: claim.error }, { status: claim.status })
  }
  const log = claim.log

  // RD-COMMS-P2-D — the claim moved the row to 'queued'. ANY unexpected error from here on releases
  // it back to 'failed' (still retryable) — it used to stay 'queued' forever, never retryable again.
  try {
    return await resend(logId, log, uid, authz.callerUid || uid)
  } catch (err) {
    console.error('[email-logs/retry] unexpected error — claim released:', err)
    await updateEmailLog(logId, 'failed', { error: 'Retry could not be completed' })
    return NextResponse.json({ success: false, error: 'Retry could not be completed' }, { status: 500 })
  }
}

async function resend(logId: string, log: EmailLog, uid: string, callerUid: string): Promise<NextResponse<RetryEmailLogResponse>> {
  const refuse = async (status: 'failed' | 'skipped', httpStatus: number, error: string, outcome: string, extra: { deliveryUnknown?: boolean; outboxId?: string } = {}) => {
    await updateEmailLog(logId, status, { error, ...(extra.deliveryUnknown ? { deliveryUnknown: true } : {}), retry: { by: callerUid, via: 'outbox', outcome, ...(extra.outboxId ? { outboxId: extra.outboxId } : {}) } })
    return NextResponse.json({ success: false, error }, { status: httpStatus })
  }

  // ── 6. EMAIL-REL-1 — the AUTHORITATIVE registration, read now on the server. The email log, its old payload and anything
  //       the browser sent prove nothing about whether the attendee is still registered. ────────────────────────────────
  if (typeof log.registrationId !== 'string' || !log.registrationId) return refuse('skipped', 422, 'This log entry names no registration.', 'no_registration')
  const regSnap = await adminDb.collection('registrations').doc(log.registrationId).get()
  if (!regSnap.exists) return refuse('failed', 404, 'Registration not found', 'registration_missing')
  const reg = regSnap.data() as RegistrationDocument
  if (reg.organizerUid !== uid) return refuse('failed', 403, 'Forbidden', 'forbidden')
  const ineligible = confirmationSkipReason(reg as unknown as Record<string, unknown>)
  if (ineligible) return refuse('skipped', 409, confirmationRefusalMessage(ineligible), ineligible)
  // RD-E360-P5 — email restricted for this event: refused with that reason, and the row stays 'failed' so it can still be
  // retried once email is allowed again (delivery would settle it 'skipped', which is never retryable).
  const restricted = () => refuse('failed', 409, SERVICE_RESTRICTED_MESSAGE.email, 'email_restricted')
  if (await isServiceRestricted(reg.eventSlug, 'email')) return restricted()

  // ── 7. ONE logical notification: the registration's outbox message `reg_confirm_{id}`. The retry re-arms it and delivers
  //       THAT message — so a confirmation the outbox already delivered is never sent twice, a retry never runs alongside
  //       the cron (the lease), and delivery re-checks eligibility against the registration once more. ──────────────────
  const notification = log.templateKey === 'registration_approved' ? 'registration_approved' : 'registration_confirmation'
  const rearm = await rearmConfirmationForRetry(log.registrationId, notification, callerUid)
  if (rearm.kind === 'already_delivered') {
    return refuse('skipped', 409, 'This confirmation was already delivered by a later attempt, so it is not sent again.', 'already_delivered', { outboxId: rearm.id })
  }
  if (rearm.kind === 'not_resendable') {
    return refuse('failed', 409, rearm.reason === 'suppressed'
      ? 'The email provider suppressed this address, so the confirmation is not resent.'
      : 'Delivery status unknown — this email may already have been delivered, so it is not resent automatically.',
    rearm.reason, { deliveryUnknown: rearm.reason === 'unconfirmed', outboxId: rearm.id })
  }
  if (rearm.kind === 'in_progress') return refuse('failed', 409, 'This confirmation is being delivered right now. Try again in a few minutes.', 'in_progress', { outboxId: rearm.id })

  // ── 8. Deliver the re-armed message now (the sender writes its own email log and the registration's emailStatus) ──
  const outcome = await deliverAttendeeNow(rearm.id)
  if (outcome === 'sent') {
    await updateEmailLog(logId, 'sent', { retry: { by: callerUid, via: 'outbox', outcome, outboxId: rearm.id } })
    return NextResponse.json({ success: true })
  }
  if (outcome === 'skipped' && await isServiceRestricted(reg.eventSlug, 'email')) return restricted()   // restricted meanwhile
  if (outcome === 'skipped') return refuse('skipped', 409, 'This registration is no longer eligible for a confirmation, so it was not sent.', outcome, { outboxId: rearm.id })
  if (outcome === 'unconfirmed') {
    return refuse('failed', 502, 'The email provider gave no definite answer, so the confirmation is not resent automatically.', outcome, { deliveryUnknown: true, outboxId: rearm.id })
  }
  if (outcome === 'busy') return refuse('failed', 409, 'This confirmation is being delivered right now. Try again in a few minutes.', outcome, { outboxId: rearm.id })
  // 'retry' / 'failed': the message stays on the outbox ('retry' — the cron keeps trying) or is exhausted ('failed').
  return refuse('failed', 502, outcome === 'retry'
    ? 'Email delivery failed. It will be retried automatically.'
    : 'Email delivery failed.', outcome, { outboxId: rearm.id })
}
