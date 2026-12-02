// GET /api/organizer/events/[eventId]/team-rosters/[registrationId]
//
// Team Registration 2.0 · Phase 4 — the roster of ONE team booking: the team, the booking reference and status,
// and every member (leader first). A booking not yet migrated answers `not_member_model` so the screen keeps
// its current behaviour; members the booking lists but that are absent are reported, never silently dropped.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeTeamMembers } from '@/lib/registrations/teamMembersAccess'
import { getBookingRoster } from '@/lib/registrations/teamMembersQuery'

export async function GET(req: NextRequest, context: { params: Promise<{ eventId: string; registrationId: string }> }): Promise<NextResponse> {
  const { eventId, registrationId } = await context.params
  const access = await authorizeTeamMembers(req, eventId)
  if (!access.ok) return access.response
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(registrationId)) return NextResponse.json({ error: 'Registration not found' }, { status: 404 })
  const roster = await getBookingRoster({ workspaceUid: access.workspaceUid, eventSlug: access.eventSlug, registrationId })
  if (roster.state === 'not_found') return NextResponse.json({ error: 'Registration not found' }, { status: 404 })
  return NextResponse.json(roster, { headers: { 'Cache-Control': 'no-store' } })
}
