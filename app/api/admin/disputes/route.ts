// GET /api/admin/disputes?status=&review=1&cursor=&limit=
//
// F-09 — payment disputes (chargebacks) of registration payments: one page of records (document-id order, cursor)
// plus platform-wide totals (aggregates — every page, not just this one). Read-only. Super Admin only.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { listPaymentDisputes } from '@/lib/disputes/paymentDisputes'
import { readDebtTotals } from '@/lib/settlements/debtTotals'
import type { DisputeStatus } from '@/lib/disputes/disputePolicy'

const STATUSES: DisputeStatus[] = ['open', 'won', 'lost', 'review']

export async function GET(req: NextRequest): Promise<NextResponse> {
  const superGate = await requireSuperAdmin(req)
  if (superGate.response) return superGate.response
  const sp = req.nextUrl.searchParams
  const status = sp.get('status') ?? ''
  const [page, totals] = await Promise.all([
    listPaymentDisputes({
      status: STATUSES.includes(status as DisputeStatus) ? status as DisputeStatus : null,
      reviewOnly: sp.get('review') === '1',
      cursor: sp.get('cursor') || null,
      limit: parseInt(sp.get('limit') ?? '', 10) || 50,
    }),
    readDebtTotals(),
  ])
  return NextResponse.json({ ...page, totals }, { headers: { 'Cache-Control': 'no-store' } })
}
