// POST /api/admin/events/[slug]/attendees/[registrationId]/reveal  { reason }  (RD-E360-P3)
//
// The ONLY route that returns an attendee's unmasked contact data. Super Admin only (financialGuard), a reason of
// 10–500 characters, and an audit row (admin uid, registration, event, reason, server timestamp) that is WRITTEN
// AND AWAITED BEFORE the answer is built. If that write fails the route answers 503 and returns nothing, so a
// direct API call cannot obtain the data without leaving the record. Nothing is cached (no-store).

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { captureError } from '@/lib/monitoring/sentry'
import { RATE_POLICY, rateLimitedResponse } from '@/lib/rateLimit/policies'
import { attendeeScope, revealAttendee, AuditWriteError, ATTENDEE_ID_RE } from '@/lib/admin/event360Attendees'
import { checkReason } from '@/lib/admin/attendeePrivacy'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function POST(req: NextRequest, ctx: { params: Promise<{ slug: string; registrationId: string }> }): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) { gate.response.headers.set('Cache-Control', 'no-store'); return gate.response }
  const limited = rateLimitedResponse(gate.uid, RATE_POLICY.adminSearch, NO_STORE)
  if (limited) return limited
  const { slug, registrationId } = await ctx.params
  if (!ATTENDEE_ID_RE.test(slug) || !ATTENDEE_ID_RE.test(registrationId)) {
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400, headers: NO_STORE })
  }
  const body = await req.json().catch(() => null) as { reason?: unknown } | null
  const reason = checkReason(body?.reason)
  if (!reason.ok) return NextResponse.json({ error: reason.error, code: 'REASON_REQUIRED' }, { status: 400, headers: NO_STORE })
  try {
    const scope = await attendeeScope(slug)
    if (!scope) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
    const revealed = await revealAttendee(scope, registrationId, gate.uid, reason.reason)
    return revealed
      ? NextResponse.json({ ...revealed, audited: true }, { headers: NO_STORE })
      : NextResponse.json({ error: 'Attendee not found.' }, { status: 404, headers: NO_STORE })
  } catch (err) {
    if (err instanceof AuditWriteError) {
      return NextResponse.json({ error: 'The reveal could not be recorded, so nothing was revealed. Try again.', code: 'REVEAL_AUDIT_FAILED' }, { status: 503, headers: NO_STORE })
    }
    captureError(err, { route: 'admin/events/attendees/reveal' })
    return NextResponse.json({ error: 'Could not reveal.' }, { status: 500, headers: NO_STORE })
  }
}
