// GET /api/admin/events/[slug]/attendees/[registrationId] — the Event 360 attendee drawer (RD-E360-P3).
//
// READ-ONLY, admin only. Contact data is MASKED. Money (amounts, gateway references, refunds) is added only for a
// Super Admin, decided by the existing financialGuard — never by a request parameter. A registration of another
// event answers 404, exactly like a missing one.

import { NextRequest, NextResponse } from 'next/server'
import { resolveAdminUid } from '@/lib/admin/auth'
import { isSuperAdminRequest } from '@/lib/admin/financialGuard'
import { captureError } from '@/lib/monitoring/sentry'
import { RATE_POLICY, rateLimitedResponse } from '@/lib/rateLimit/policies'
import { attendeeScope, readAttendeeDetail, ATTENDEE_ID_RE } from '@/lib/admin/event360Attendees'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest, ctx: { params: Promise<{ slug: string; registrationId: string }> }): Promise<NextResponse> {
  const uid = await resolveAdminUid(req.headers.get('authorization'))
  if (!uid) return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  const limited = rateLimitedResponse(uid, RATE_POLICY.adminSearch, NO_STORE)
  if (limited) return limited
  const { slug, registrationId } = await ctx.params
  if (!ATTENDEE_ID_RE.test(slug) || !ATTENDEE_ID_RE.test(registrationId)) {
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400, headers: NO_STORE })
  }
  try {
    const scope = await attendeeScope(slug)
    if (!scope) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
    const financial = await isSuperAdminRequest(req)
    const detail = await readAttendeeDetail(scope, registrationId, { financial })
    return detail
      ? NextResponse.json({ ...detail, financial }, { headers: NO_STORE })
      : NextResponse.json({ error: 'Attendee not found.' }, { status: 404, headers: NO_STORE })
  } catch (err) {
    captureError(err, { route: 'admin/events/attendees/detail' })
    return NextResponse.json({ error: 'Could not load attendee.' }, { status: 500, headers: NO_STORE })
  }
}
