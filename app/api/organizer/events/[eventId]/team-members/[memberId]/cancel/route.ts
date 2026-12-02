// POST /api/organizer/events/[eventId]/team-members/[memberId]/cancel   { reason }
//
// Team Registration 2.0 · Phase 10 — cancel ONE member of a team booking (lib/registrations/memberLifecycle). The
// booking, its payment and the other members are untouched; no refund is made (that is a separate request).
// Same gate as every member endpoint: `registrations` + event assignment, teamMembersV2 on, the workspace's
// published event. A member of another workspace, event or booking answers like a missing one.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeTeamMembers } from '@/lib/registrations/teamMembersAccess'
import { cancelTeamMember, parseMemberReason } from '@/lib/registrations/memberLifecycle'

export async function POST(req: NextRequest, context: { params: Promise<{ eventId: string; memberId: string }> }): Promise<NextResponse> {
  const { eventId, memberId } = await context.params
  const access = await authorizeTeamMembers(req, eventId)
  if (!access.ok) return access.response
  const body = await req.json().catch(() => ({})) as { reason?: unknown }
  const reason = parseMemberReason(body.reason)
  if (!reason.ok) return NextResponse.json({ error: reason.error, code: 'REASON_REQUIRED' }, { status: 400 })
  const r = await cancelTeamMember({ workspaceUid: access.workspaceUid, eventSlug: access.eventSlug, memberId, callerUid: access.callerUid, reason: reason.reason })
  if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status })
  return NextResponse.json({ memberId: r.memberId, bookingCompleted: r.bookingCompleted }, { headers: { 'Cache-Control': 'no-store' } })
}
