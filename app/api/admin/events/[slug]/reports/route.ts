// GET /api/admin/events/[slug]/reports?part=facts|daily — Event 360 → Reports (RD-E360-P6).
//
//   facts   what the report needs beyond the analytics and services the page already holds: payment and refund counts,
//           refund requests, settlement state, service restrictions
//   daily   &range=7d|30d|90d|custom (&from=&to=, YYYY-MM-DD, India time, at most 90 days) — day-by-day figures
//
// READ-ONLY. Super Admin only (requireSuperAdmin — ADMIN_UIDS). The owner comes from the event document. No attendee
// data in any answer. no-store. Fetched when the Reports view opens or its period changes; never polled.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { captureError } from '@/lib/monitoring/sentry'
import { E360_ID_RE } from '@/lib/admin/event360Services'
import { financeScope } from '@/lib/admin/event360Finance'
import { readDailyReport, readReportFacts } from '@/lib/admin/event360Reports'
import { parseReportRange } from '@/lib/admin/event360ReportModel'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }
const bad = (error: string, field?: string) => NextResponse.json({ error, ...(field ? { field } : {}) }, { status: 400, headers: NO_STORE })

export async function GET(req: NextRequest, ctx: { params: Promise<{ slug: string }> }): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) { gate.response.headers.set('Cache-Control', 'no-store'); return gate.response }
  const { slug } = await ctx.params
  if (!E360_ID_RE.test(slug)) return bad('Invalid event.')
  const sp = req.nextUrl.searchParams
  const part = sp.get('part') ?? 'facts'
  if (part !== 'facts' && part !== 'daily') return bad('Unknown part — use facts or daily.', 'part')
  const period = part === 'daily' ? parseReportRange(k => sp.get(k)) : null
  if (period && !period.ok) return bad(period.error, period.field)
  try {
    const scope = await financeScope(slug)
    if (!scope) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
    return NextResponse.json(period ? await readDailyReport(scope, period.range) : await readReportFacts(scope), { headers: NO_STORE })
  } catch (err) {
    captureError(err, { route: 'admin/events/reports', part })
    return NextResponse.json({ error: 'Could not load the report.' }, { status: 500, headers: NO_STORE })
  }
}
