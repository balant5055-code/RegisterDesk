// GET /api/admin/finance/holds-liabilities?view=holds|liabilities — P2.1D Super Admin Holds & Liabilities
// (lib/finance/holdsLiabilities.ts). The two views are requested separately so each loads and fails on its own.
//
// READ-ONLY: no write, no release, payout, refund, hold-resolution or liability change. Every figure carries its own
// state (exact / lower_bound / incomplete / unavailable / failed) and calculation time; categories overlap and are
// never added into a grand total. Super Admin only (requireSuperAdmin — ADMIN_UIDS). GET only (other methods: 405).

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { readHolds, readLiabilities, type HoldsResult, type LiabilitiesResult } from '@/lib/finance/holdsLiabilities'

export const dynamic = 'force-dynamic'

export type HoldsLiabilitiesResponse = { view: 'holds'; holds: HoldsResult } | { view: 'liabilities'; liabilities: LiabilitiesResult }

const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const view = req.nextUrl.searchParams.get('view')
  if (view === 'holds') return NextResponse.json({ view, holds: await readHolds() } satisfies HoldsLiabilitiesResponse, { headers: NO_STORE })
  if (view === 'liabilities') return NextResponse.json({ view, liabilities: await readLiabilities() } satisfies HoldsLiabilitiesResponse, { headers: NO_STORE })
  return NextResponse.json({ error: 'view must be "holds" or "liabilities".', field: 'view', code: 'INVALID_VIEW' }, { status: 400, headers: NO_STORE })
}
