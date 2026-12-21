// GET /api/admin/events/[slug]/finance?view=summary|payments|refunds|issues — Event 360 Finance (RD-E360-P4).
//
//   summary   payment-attempt and refund-ledger counts by status, open refund reviews, outstanding obligations
//             (the ledger money itself is the event analytics object the page already holds — not read twice)
//   payments  &status=succeeded|pending|failed|held &provider= &from=&to= (YYYY-MM-DD, India time) &cursor=
//   refunds   &status=completed|pending|failed|review|reconciled &from=&to= &cursor=
//   issues    failed / unresolved records of this event, each classified (lib/admin/event360FinanceModel.ts)
//
// READ-ONLY: no write, no refund, payout, transfer or adjustment. Super Admin only (requireSuperAdmin — the existing
// financialGuard, ADMIN_UIDS). The owner comes from the event document; every query is scoped to it and every row
// re-checked against the event; a cursor issued for another event or view is refused (400). no-store. GET only.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { captureError } from '@/lib/monitoring/sentry'
import { E360_ID_RE } from '@/lib/admin/event360Services'
import { financeScope, readFinanceSummary, listPayments, listRefunds, readFinanceIssues } from '@/lib/admin/event360Finance'
import { decodeCursor, parseListParams, PAYMENT_FILTERS, REFUND_FILTERS } from '@/lib/admin/event360FinanceModel'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }
const VIEWS = ['summary', 'payments', 'refunds', 'issues'] as const
const bad = (error: string, field?: string) => NextResponse.json({ error, ...(field ? { field } : {}) }, { status: 400, headers: NO_STORE })

export async function GET(req: NextRequest, ctx: { params: Promise<{ slug: string }> }): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) { gate.response.headers.set('Cache-Control', 'no-store'); return gate.response }
  const { slug } = await ctx.params
  if (!E360_ID_RE.test(slug)) return bad('Invalid event.')
  const sp = req.nextUrl.searchParams
  const view = sp.get('view') ?? 'summary'
  if (!(VIEWS as readonly string[]).includes(view)) return bad(`Unknown view — use ${VIEWS.join(', ')}.`, 'view')

  let list: { statuses: readonly string[] } | null = null
  if (view === 'payments') list = { statuses: PAYMENT_FILTERS }
  if (view === 'refunds') list = { statuses: REFUND_FILTERS }
  const params = list ? parseListParams(k => sp.get(k), list.statuses) : null
  if (params && !params.ok) return bad(params.error, params.field)
  if (view === 'refunds' && sp.get('provider')) return bad('The refund view has no gateway filter.', 'provider')
  const cursor = list ? decodeCursor(sp.get('cursor'), slug, view) : null
  if (cursor && !cursor.ok) return bad(cursor.error, 'cursor')

  try {
    const scope = await financeScope(slug)
    if (!scope) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
    const p = params && params.ok ? params.p : null
    const pos = cursor && cursor.ok ? cursor.pos : null
    const body =
      view === 'summary' ? await readFinanceSummary(scope)
      : view === 'issues' ? await readFinanceIssues(scope)
      : view === 'payments' ? await listPayments(scope, p!, pos)
      : await listRefunds(scope, p!, pos)
    return NextResponse.json(body, { headers: NO_STORE })
  } catch (err) {
    captureError(err, { route: 'admin/events/finance', view })
    return NextResponse.json({ error: 'Could not load finance data.' }, { status: 500, headers: NO_STORE })
  }
}

export function POST(): NextResponse {
  return NextResponse.json({ error: 'Method not allowed' }, { status: 405, headers: { ...NO_STORE, Allow: 'GET' } })
}
