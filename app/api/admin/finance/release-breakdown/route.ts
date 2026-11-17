// GET /api/admin/finance/release-breakdown — the Release Engine's eligible funds, EVENT-WISE (lib/settlements/
// releaseBreakdown.ts). READ-ONLY: it reads the release preview's own rows (the release job's query, order, rules and
// amounts) and writes nothing. It offers no release action — the release stays the global, audited
// POST /api/admin/finance/release-funds, which re-reads every row in its own transaction.
//
// Super Admin only (requireSuperAdmin — ADMIN_UIDS). A failed scan is a 500 with an explicit message — never an empty
// breakdown that would read as "nothing eligible". no-store: every load is a fresh snapshot (generatedAt).

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { computeReleaseBreakdown, type ReleaseBreakdownResponse } from '@/lib/settlements/releaseBreakdown'

export const dynamic = 'force-dynamic'
export type { ReleaseBreakdownResponse, BreakdownGroup, BreakdownRow, BreakdownIssue } from '@/lib/settlements/releaseBreakdown'

const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  try {
    return NextResponse.json(await computeReleaseBreakdown() satisfies ReleaseBreakdownResponse, { headers: NO_STORE })
  } catch (err) {
    console.error('[release-breakdown] failed:', err)
    return NextResponse.json(
      { error: 'The event-wise breakdown could not be calculated — nothing is shown rather than a wrong list.' },
      { status: 500, headers: NO_STORE },
    )
  }
}
