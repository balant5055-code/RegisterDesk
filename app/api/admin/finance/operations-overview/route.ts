// GET /api/admin/finance/operations-overview?range=all|today|7d|30d|month|custom&from=YYYY-MM-DD&to=YYYY-MM-DD&include=eligible
//
// P2.1B — the Super Admin Financial Operations overview (lib/finance/operationsOverview.ts). READ-ONLY: no write, no
// transaction, no gateway call. Seven metrics, each with its own state (exact / lower_bound / incomplete / unavailable /
// failed) and calculation time, so a failed read never reads as 0 and one failing source never hides the others.
//   range   — India-time calendar days; applies ONLY to the movement metrics (released by releasedAt, paid by paidAt).
//             Current balances and exceptions are always "as of now".
//   include=eligible — computes "eligible for release" (the release preview: up to 2,000 rows + approval evidence);
//             otherwise it is reported unavailable ("not calculated").
// Super Admin only (requireSuperAdmin — ADMIN_UIDS). 400 only for invalid parameters.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { resolveRange } from '@/lib/finance/dateRange'
import { readOperationsOverview, type OperationsOverview } from '@/lib/finance/operationsOverview'

export const dynamic = 'force-dynamic'

export type OperationsOverviewResponse = OperationsOverview

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const sp = req.nextUrl.searchParams
  const r = resolveRange({ preset: sp.get('range'), from: sp.get('from'), to: sp.get('to') })
  if (!r.ok) return NextResponse.json({ error: r.error, code: 'INVALID_RANGE' }, { status: 400 })
  const include = sp.get('include')
  if (include !== null && include !== 'eligible') return NextResponse.json({ error: 'include must be "eligible".', code: 'INVALID_INCLUDE' }, { status: 400 })
  const overview = await readOperationsOverview({ range: r.range, includeEligible: include === 'eligible' })
  return NextResponse.json(overview satisfies OperationsOverviewResponse, { headers: { 'Cache-Control': 'no-store' } })
}
