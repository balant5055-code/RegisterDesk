// POST /api/organizer/events/[eventId]/team-members/[memberId]/replace   { reason, person: { name, email?, phone? } }
//
// Team Registration 2.0 · Phase 10 — give a CANCELLED member's place to a new person: a new member id, a new ticket
// code and claim; the old code stays invalid for good. No payment, price or amount changes. The replacement's
// contact details are recorded as typed — never verified, never consented (lib/registrations/memberLifecycle).

import { NextRequest, NextResponse } from 'next/server'
import { authorizeTeamMembers } from '@/lib/registrations/teamMembersAccess'
import { runAfterResponse } from '@/lib/server/afterResponse'
import { sendReplacementMemberTicketQr } from '@/lib/whatsapp/memberTicketQr'
import { replaceTeamMember, parseMemberReason, parseReplacementPerson } from '@/lib/registrations/memberLifecycle'

export async function POST(req: NextRequest, context: { params: Promise<{ eventId: string; memberId: string }> }): Promise<NextResponse> {
  const { eventId, memberId } = await context.params
  const access = await authorizeTeamMembers(req, eventId)
  if (!access.ok) return access.response
  const body = await req.json().catch(() => ({})) as { reason?: unknown; person?: unknown }
  const reason = parseMemberReason(body.reason)
  if (!reason.ok) return NextResponse.json({ error: reason.error, code: 'REASON_REQUIRED' }, { status: 400 })
  const person = parseReplacementPerson(body.person)
  if (!person.ok) return NextResponse.json({ error: person.error, code: 'INVALID_PERSON' }, { status: 400 })
  const r = await replaceTeamMember({ workspaceUid: access.workspaceUid, eventSlug: access.eventSlug, memberId, callerUid: access.callerUid, reason: reason.reason, person: person.person })
  if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status })
  // The new person's own entry QR by WhatsApp (does nothing while the QR ticket feature is off).
  await runAfterResponse(`whatsapp-member-ticket ${r.memberId}`, () => sendReplacementMemberTicketQr(r.memberId))
  return NextResponse.json({ memberId: r.memberId, replacesMemberId: r.replacesMemberId }, { status: 201, headers: { 'Cache-Control': 'no-store' } })
}
