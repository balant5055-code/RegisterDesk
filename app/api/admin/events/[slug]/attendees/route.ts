// GET /api/admin/events/[slug]/attendees — Event 360 attendee directory (RD-E360-P3).
//
// READ-ONLY, admin (ADMIN_UIDS) only. One event: the owner comes from the event document, every query is
// `organizerUid + eventSlug` scoped on an existing index, cursor-paginated (default 25), counts from the
// registration counter. Contact data is ALWAYS masked here — the only unmasked path is the audited reveal route.
// No money is returned by this route at all.

import { NextRequest, NextResponse } from 'next/server'
import { resolveAdminUid } from '@/lib/admin/auth'
import { captureError } from '@/lib/monitoring/sentry'
import { RATE_POLICY, rateLimitedResponse } from '@/lib/rateLimit/policies'
import { attendeeScope, listAttendees, directoryCounts, CursorError, ATTENDEE_ID_RE } from '@/lib/admin/event360Attendees'
import { parseDirectoryFilters } from '@/lib/admin/attendeePrivacy'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest, ctx: { params: Promise<{ slug: string }> }): Promise<NextResponse> {
  const uid = await resolveAdminUid(req.headers.get('authorization'))
  if (!uid) return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  const limited = rateLimitedResponse(uid, RATE_POLICY.adminSearch, NO_STORE)
  if (limited) return limited
  const { slug } = await ctx.params
  if (!ATTENDEE_ID_RE.test(slug)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400, headers: NO_STORE })
  const p = req.nextUrl.searchParams
  const parsed = parseDirectoryFilters(k => p.get(k))
  if (!parsed.ok) return NextResponse.json({ error: parsed.error, field: parsed.field }, { status: 400, headers: NO_STORE })
  try {
    const scope = await attendeeScope(slug)
    if (!scope) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
    const cursor = p.get('cursor') || null
    // Counts only on the first page: paging forward never re-reads the counter.
    const [page, counts] = await Promise.all([
      listAttendees(scope, parsed.filters, cursor),
      cursor ? Promise.resolve(null) : directoryCounts(slug),
    ])
    return NextResponse.json({ ...page, counts, passes: scope.passes, limit: parsed.filters.limit }, { headers: NO_STORE })
  } catch (err) {
    if (err instanceof CursorError) return NextResponse.json({ error: err.message }, { status: 400, headers: NO_STORE })
    captureError(err, { route: 'admin/events/attendees' })
    return NextResponse.json({ error: 'Could not load attendees.' }, { status: 500, headers: NO_STORE })
  }
}
