// GET /api/organizer/events/[eventId]/team-members/[memberId]
//
// Team Registration 2.0 · Phase 4 — one member: identity, team, parent booking (reference and status only),
// ticket, member status, effective participant status and check-in (incl. legacy-group admission). A member of
// another workspace or another event answers exactly like a missing one.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeTeamMembers } from '@/lib/registrations/teamMembersAccess'
import { getMemberDetail } from '@/lib/registrations/teamMembersQuery'

export async function GET(req: NextRequest, context: { params: Promise<{ eventId: string; memberId: string }> }): Promise<NextResponse> {
  const { eventId, memberId } = await context.params
  const access = await authorizeTeamMembers(req, eventId)
  if (!access.ok) return access.response
  const member = await getMemberDetail({ workspaceUid: access.workspaceUid, eventSlug: access.eventSlug, memberId })
  if (!member) return NextResponse.json({ error: 'Member not found' }, { status: 404 })
  return NextResponse.json({ member }, { headers: { 'Cache-Control': 'no-store' } })
}
