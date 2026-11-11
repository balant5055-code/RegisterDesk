// GET /api/admin/finance/settlement-queue/[ptxId]?section=breakdown|payment|refunds|partials|liabilities|holds|releases|payouts|audit
//
// P2.1C — ONE section of a settlement's detail (lib/settlements/settlementDetail.ts). The drawer requests each section
// separately, so every section loads, empties and fails on its own. READ-ONLY; no action. Super Admin only.
// 400 invalid id / section · 404 no such ledger row · 500 the row itself could not be read. GET only (405 otherwise).

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { DETAIL_SECTIONS, readSettlementDetailSection, type DetailSection, type DetailSectionKey } from '@/lib/settlements/settlementDetail'

export const dynamic = 'force-dynamic'

export interface SettlementDetailResponse {
  section: DetailSection
  row: { id: string; organizerUid: string | null; entityId: string | null }
}

const NO_STORE = { 'Cache-Control': 'no-store' }
type Ctx = { params: Promise<{ ptxId: string }> }

export async function GET(req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const { ptxId } = await params
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(ptxId)) return NextResponse.json({ error: 'The settlement reference is not valid.', code: 'INVALID_ID' }, { status: 400, headers: NO_STORE })
  const key = req.nextUrl.searchParams.get('section') ?? ''
  if (!(DETAIL_SECTIONS as readonly string[]).includes(key)) return NextResponse.json({ error: `section must be one of: ${DETAIL_SECTIONS.join(', ')}.`, code: 'INVALID_SECTION' }, { status: 400, headers: NO_STORE })
  try {
    const r = await readSettlementDetailSection(ptxId, key as DetailSectionKey)
    if (!r.found) return NextResponse.json({ error: 'No settlement with this reference.', code: 'NOT_FOUND' }, { status: 404, headers: NO_STORE })
    return NextResponse.json({ section: r.section, row: r.row } satisfies SettlementDetailResponse, { headers: NO_STORE })
  } catch (err) {
    console.error('[settlement-queue detail] row read failed:', err)
    return NextResponse.json({ error: 'The settlement could not be read — nothing is shown rather than a wrong figure.', code: 'READ_FAILED' }, { status: 500, headers: NO_STORE })
  }
}
