// GET /api/admin/finance/settlement-queue — P2.1C Super Admin Settlement Queue (lib/settlements/settlementQueue.ts).
//
//   organizer=<uid> · event=<slug> · releaseState=pending,held,released (the STORED release state — not the derived Status column)
//   held=any|held|not_held · released=any|released|not_released
//   dispute=any|only · range=all|today|7d|30d|month|custom (&from=&to=, India time) · min=&max= (rupees) · sort=date|amount
//   limit=1–100 (25) · cursor=<opaque, bound to the filters>
//
// One row = one ledger row (platformTransactions); totals are server-side count() / sum() over the SAME filters, each
// with its own state. READ-ONLY: no write, no release, payout, refund or hold-resolution call. Super Admin only
// (requireSuperAdmin — ADMIN_UIDS). 400 for any invalid filter (named); GET only (other methods: 405).

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { parseQueueQuery } from '@/lib/settlements/settlementQueueRules'
import { readSettlementQueue, type SettlementQueueResult } from '@/lib/settlements/settlementQueue'

export const dynamic = 'force-dynamic'

export type SettlementQueueResponse = SettlementQueueResult

const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const sp = req.nextUrl.searchParams
  const parsed = parseQueueQuery(k => sp.get(k))
  if (!parsed.ok) return NextResponse.json({ error: parsed.error, field: parsed.field, code: 'INVALID_FILTER' }, { status: 400, headers: NO_STORE })
  const result = await readSettlementQueue(parsed.plan)
  return NextResponse.json(result satisfies SettlementQueueResponse, { headers: NO_STORE })
}
