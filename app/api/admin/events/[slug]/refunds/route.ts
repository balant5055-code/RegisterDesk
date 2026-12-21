// GET /api/admin/events/[slug]/refunds?cursor=…  — Event 360 Business: this event's refund position.
//
// RD-E360-P2 · READ-ONLY. Super Admin only (requireSuperAdmin). Attendee refund requests (organizerRefundRequests)
// by status as count() aggregates, failed / held refund records (failedRefunds) for the event, and one page of
// requests WITHOUT attendee names, emails, payment or order ids. It decides, approves, retries and refunds
// nothing: those stay on the existing Refund Requests and Failed Refunds screens.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { captureError } from '@/lib/monitoring/sentry'
import { E360_ID_RE, eventIdentity, readEvent360Refunds } from '@/lib/admin/event360Services'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest, ctx: { params: Promise<{ slug: string }> }): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) { gate.response.headers.set('Cache-Control', 'no-store'); return gate.response }
  const { slug } = await ctx.params
  if (!E360_ID_RE.test(slug)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400, headers: NO_STORE })
  try {
    if (!(await eventIdentity(slug))) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
    return NextResponse.json(await readEvent360Refunds(slug, req.nextUrl.searchParams.get('cursor')), { headers: NO_STORE })
  } catch (err) {
    captureError(err, { scope: 'admin.event360.refunds' })
    return NextResponse.json({ error: 'Could not load this event\u2019s refunds. Please try again.' }, { status: 500, headers: NO_STORE })
  }
}
