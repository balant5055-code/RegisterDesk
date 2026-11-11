// GET /api/admin/finance/holds-liabilities/records?category=<key>&cursor=<last id>&limit=1–100 — P2.1D drill-down.
//
// The records behind ONE hold or liability category, paged by document id (bounded). A ledger row is linked only when
// the record names it (or it is the registration's own row) AND it exists — otherwise the reason is given. A failed
// read is 'failed' with no rows — never an empty list. READ-ONLY. Super Admin only. GET only.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { parseRecordsQuery } from '@/lib/finance/holdsLiabilitiesRules'
import { readRecords, type RecordsResult } from '@/lib/finance/holdsLiabilities'

export const dynamic = 'force-dynamic'

export type HoldsLiabilitiesRecordsResponse = RecordsResult

const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const sp = req.nextUrl.searchParams
  const p = parseRecordsQuery(k => sp.get(k))
  if (!p.ok) return NextResponse.json({ error: p.error, field: p.field, code: 'INVALID_FILTER' }, { status: 400, headers: NO_STORE })
  return NextResponse.json((await readRecords(p.category, p.cursor, p.limit)) satisfies HoldsLiabilitiesRecordsResponse, { headers: NO_STORE })
}
