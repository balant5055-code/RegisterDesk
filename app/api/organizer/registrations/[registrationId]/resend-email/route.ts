// POST /api/organizer/registrations/[registrationId]/resend-email
//
// Resends the ticket email for a specific registration.
// Organizer-only: the authenticated user must own the event
// (verified via reg.organizerUid === uid).
//
// GA-7E S1: the send logic now lives in the shared resendRegistrationTicketEmail
// service (reused by the admin support route). This route keeps auth + ownership + audit.

import { NextRequest, NextResponse }  from 'next/server'
import { authorizeWorkspace }          from '@/lib/team/workspace'
import { writeAuditEntry, loadOwnedRegistration } from '@/lib/firebase/firestore/registrations'
import { resendRegistrationTicketEmail, RESEND_WINDOW_MS } from '@/lib/registrations/resendTicketEmail'
import { adminDb } from '@/lib/firebase/admin'
import { confirmationOutboxId } from '@/lib/notifications/attendeeOutbox'

export interface ResendEmailResponse {
  success: boolean
  error?:  string
}

/** PL-A9B · P2-2 — the confirmation's ACTUAL delivery state (the durable outbox), for the organizer drawer. Status only. */
export type ConfirmationDeliveryState = 'none' | 'pending' | 'sending' | 'sent' | 'unconfirmed' | 'failed' | 'skipped'
export interface EmailStatusResponse {
  success: boolean
  error?:  string
  emailStatus?: string | null
  /** the confirmation email's outbox state; 'none' when no durable record exists (e.g. registered before PL-A8B) */
  delivery?: ConfirmationDeliveryState
  /** a resend was claimed less than RESEND_WINDOW_MS ago */
  resendCoolingDown?: boolean
}

const DELIVERY_STATES: ConfirmationDeliveryState[] = ['pending', 'sending', 'sent', 'unconfirmed', 'failed', 'skipped']

export async function GET(
  req:     NextRequest,
  context: { params: Promise<{ registrationId: string }> },
): Promise<NextResponse<EmailStatusResponse>> {
  const authz = await authorizeWorkspace(req, 'registrations')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const { registrationId } = await context.params
  const owned = await loadOwnedRegistration(registrationId, authz.workspaceUid)
  if (!owned.ok) return NextResponse.json({ success: false, error: owned.error }, { status: owned.status })
  const [regSnap, boxSnap] = await Promise.all([
    adminDb.collection('registrations').doc(registrationId).get(),
    adminDb.collection('notificationOutbox').doc(confirmationOutboxId(registrationId)).get(),
  ])
  const raw = boxSnap.exists ? boxSnap.get('status') : null
  const delivery: ConfirmationDeliveryState = DELIVERY_STATES.includes(raw) ? raw : 'none'
  const claimedAt = regSnap.get('ticketResendClaimedAt') as { toMillis?: () => number } | undefined
  const resendCoolingDown = !!claimedAt?.toMillis && Date.now() - claimedAt.toMillis() < RESEND_WINDOW_MS
  return NextResponse.json({ success: true, emailStatus: (regSnap.get('emailStatus') as string | undefined) ?? null, delivery, resendCoolingDown },
    { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(
  req:     NextRequest,
  context: { params: Promise<{ registrationId: string }> },
): Promise<NextResponse<ResendEmailResponse>> {
  // ── 1. Auth ────────────────────────────────────────────────────────────────
  const authz = await authorizeWorkspace(req, 'registrations')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid
  const callerUid = authz.callerUid

  const { registrationId } = await context.params

  // ── 2. Ownership (canonical resolver, M7) ───────────────────────────────────
  const owned = await loadOwnedRegistration(registrationId, uid)
  if (!owned.ok) return NextResponse.json({ success: false, error: owned.error }, { status: owned.status })

  // ── 3. Send (shared service: guards + engine + persist) ─────────────────────
  const result = await resendRegistrationTicketEmail(registrationId)
  if (!result.ok) {
    return NextResponse.json({ success: false, error: result.error }, { status: result.status })
  }

  writeAuditEntry(registrationId, 'email_resent', callerUid, 'organizer', uid).catch(err =>
    console.error(`[email] Failed to write audit entry for ${registrationId}:`, err),
  )
  return NextResponse.json({ success: true })
}
