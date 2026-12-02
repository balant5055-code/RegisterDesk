// GET /api/organizer/events/[eventId]/team-members
//   ?field=name|email|phone|ticket|team|registration  &q=<text>  &cursor=<opaque>  &limit=1..50  &inactive=1
//
// Team Registration 2.0 · Phase 4 — the event's individual team members, listed (no q) or searched, one page
// at a time. Authorization: lib/registrations/teamMembersAccess (registrations permission + event scope +
// teamMembersV2 + owned published event). Only LIVE participants unless `inactive=1`.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeTeamMembers } from '@/lib/registrations/teamMembersAccess'
import { listEventMembers, MEMBER_SEARCH_FIELDS, type MemberSearchField } from '@/lib/registrations/teamMembersQuery'

export async function GET(req: NextRequest, context: { params: Promise<{ eventId: string }> }): Promise<NextResponse> {
  const { eventId } = await context.params
  const access = await authorizeTeamMembers(req, eventId)
  if (!access.ok) return access.response

  const sp = req.nextUrl.searchParams
  const rawField = sp.get('field') ?? 'name'
  if (!(MEMBER_SEARCH_FIELDS as readonly string[]).includes(rawField)) {
    return NextResponse.json({ error: 'INVALID_FIELD' }, { status: 400 })
  }
  const q = (sp.get('q') ?? '').slice(0, 200)
  const limit = Number.parseInt(sp.get('limit') ?? '', 10)
  try {
    const result = await listEventMembers({
      workspaceUid: access.workspaceUid, eventSlug: access.eventSlug,
      field: rawField as MemberSearchField, q, cursor: sp.get('cursor'),
      limit: Number.isFinite(limit) ? limit : undefined, includeInactive: sp.get('inactive') === '1',
    })
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    // A missing composite index surfaces here as FAILED_PRECONDITION — said plainly, never as "no members".
    const code = (err as { code?: number }).code
    console.error('[team-members] query failed:', err)
    return NextResponse.json({ error: code === 9 ? 'INDEX_NOT_READY' : 'QUERY_FAILED' }, { status: 503 })
  }
}
