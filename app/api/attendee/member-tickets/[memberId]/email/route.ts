// POST /api/attendee/member-tickets/[memberId]/email — Team Registration 2.0 · Phase 7.
//
// A team MEMBER, signed in to the attendee portal (email OTP — the platform's verified-identity rule), asks for their
// own ticket by email. That request IS the member's consent, given for the address the session just proved. In ONE
// transaction: the consent is recorded on the member (bound to that address — lib/registrations/memberContact) and
// the member's ticket email is staged on the attendee outbox under a deterministic id (one per member, ever), so a
// double click, a second tab or a retried delivery never sends it twice. Delivery re-checks everything at send time.
//
// Refused (404, indistinguishable): flag off, no such member, the session's email is not THIS member's, the booking
// would not admit anyone, or the member is no longer on the team. Never reveals another member's details.

import { NextResponse } from 'next/server'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { requireAttendee } from '@/lib/attendee/auth'
import { isTeamMembersV2Enabled, REGISTRATION_MEMBERS_COLLECTION } from '@/lib/registrations/teamMembers'
import { memberBelongs, toMemberTicketView, type MemberRow } from '@/lib/tickets/memberTickets'
import {
  attendeeOutboxRef, memberTicketOutboxId, stageAttendeeNotification, scheduleAttendeeDelivery,
} from '@/lib/notifications/attendeeOutbox'
import type { RegistrationDocument } from '@/lib/registrations/types'

type Ctx = { params: Promise<{ memberId: string }> }
const MEMBER_ID = /^[A-Za-z0-9_-]{1,160}$/
const NOT_FOUND = () => NextResponse.json({ error: 'Not found' }, { status: 404 })

export async function POST(_req: Request, { params }: Ctx): Promise<NextResponse> {
  const session = await requireAttendee()
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!await isTeamMembersV2Enabled()) return NOT_FOUND()
  const { memberId } = await params
  if (!MEMBER_ID.test(memberId) || !session.normalizedEmail) return NOT_FOUND()

  const memberRef = adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(memberId)
  const outboxId = memberTicketOutboxId(memberId)
  const out = await adminDb.runTransaction(async tx => {
    const mSnap = await tx.get(memberRef)
    if (!mSnap.exists) return { kind: 'missing' as const }
    const m = mSnap.data() as MemberRow
    const [rSnap, oSnap] = await Promise.all([tx.get(adminDb.collection('registrations').doc(m.registrationId)), tx.get(attendeeOutboxRef(outboxId))])
    if (!rSnap.exists) return { kind: 'missing' as const }
    const reg = rSnap.data() as RegistrationDocument
    // The session PROVED this address; it must be THIS member's own email on the booking.
    if (!m.email || m.email !== session.normalizedEmail) return { kind: 'missing' as const }
    if (!memberBelongs(m, m.registrationId, reg) || !toMemberTicketView(m, reg).validity.valid) return { kind: 'missing' as const }
    tx.update(memberRef, {
      'contactConsent.email': { address: m.email, state: 'opted_in', verifiedVia: 'attendee_email_otp', at: FieldValue.serverTimestamp() },
      updatedAt: FieldValue.serverTimestamp(),
    })
    const staged = stageAttendeeNotification(tx, outboxId, oSnap, {
      kind: 'attendee', notification: 'member_ticket', registrationId: m.registrationId, memberId,
    })
    return { kind: staged ? 'queued' as const : 'already_requested' as const }
  })
  if (out.kind === 'missing') return NOT_FOUND()
  if (out.kind === 'queued') scheduleAttendeeDelivery(outboxId)
  return NextResponse.json({ status: out.kind })
}
