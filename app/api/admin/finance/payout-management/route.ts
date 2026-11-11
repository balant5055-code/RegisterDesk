// GET /api/admin/finance/payout-management?view=overview|queue|exceptions|detail — P2.1F Payout Management
// (lib/settlements/payoutManagement.ts). READ-ONLY: no write, no approval, no paid record, no rejection, no transfer.
// Payout actions stay the existing audited workflow: PATCH /api/admin/settlements/[id] (Finance Console › Payouts).
//
//   overview
//   queue       &organizer= &status=pending|approved|paid|rejected &unresolved=review|exception
//               &range=all|today|7d|30d|month|custom (&from=&to=, India time — by request date) &min=&max= (rupees)
//               &cursor= &limit=1–100
//   exceptions  &severity=all|high|medium|low &cursor=<offset> &limit=
//   detail      &id=<payout id> &section=request|organizer|wallet_points|amounts|transfer|closure|recovery|ledger|audit
//
// Super Admin only (requireSuperAdmin — ADMIN_UIDS). 400 for an invalid parameter (named); 404 unknown payout; a failed
// read is a failed figure / 500 — never an empty result. Bank references and e-mail are masked. GET only (405 else).

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { resolveRange } from '@/lib/finance/dateRange'
import { parseQueue, PAGE_DEFAULT, PAGE_MAX, type PayoutException } from '@/lib/settlements/payoutManagementRules'
import {
  readOverview, readQueue, readExceptions, readDetail, DETAIL_SECTIONS,
  type Overview, type QueueRow, type DetailSection, type DetailSectionKey,
} from '@/lib/settlements/payoutManagement'

export const dynamic = 'force-dynamic'

export type PayoutManagementResponse =
  | { view: 'overview'; overview: Overview }
  | { view: 'queue'; rows: QueueRow[]; nextCursor: string | null }
  | { view: 'exceptions'; state: string; rows: PayoutException[]; total: number; nextCursor: string | null; issues: string[]; calculatedAt: string }
  | { view: 'detail'; section: DetailSection }

const NO_STORE = { 'Cache-Control': 'no-store' }
const bad = (field: string, error: string) => NextResponse.json({ error, field, code: 'INVALID_FILTER' }, { status: 400, headers: NO_STORE })
const ok = (b: PayoutManagementResponse) => NextResponse.json(b, { headers: NO_STORE })

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const sp = req.nextUrl.searchParams
  const view = sp.get('view')

  if (view === 'overview') return ok({ view, overview: await readOverview() })

  if (view === 'queue') {
    const r = resolveRange({ preset: sp.get('range'), from: sp.get('from'), to: sp.get('to') })
    if (!r.ok) return bad('range', r.error)
    const p = parseQueue(k => sp.get(k), { fromMs: r.range.fromMs, toMs: r.range.toMs })
    if (!p.ok) return bad(p.field, p.error)
    const page = await readQueue(p.plan)
    if (!page.ok) return NextResponse.json({ error: page.status === 400 ? page.error : 'The payouts could not be read — nothing is shown rather than an empty list.' }, { status: page.status, headers: NO_STORE })
    return ok({ view, rows: page.rows, nextCursor: page.nextCursor })
  }

  if (view === 'exceptions') {
    const severity = sp.get('severity') ?? 'all'
    if (!['all', 'high', 'medium', 'low'].includes(severity)) return bad('severity', 'severity must be all, high, medium or low.')
    const cRaw = sp.get('cursor'), lRaw = sp.get('limit')
    const offset = cRaw ? Number(cRaw) : 0, limit = lRaw ? Number(lRaw) : PAGE_DEFAULT
    if (!Number.isInteger(offset) || offset < 0) return bad('cursor', 'The page cursor is not valid — reload the list.')
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) return bad('limit', `Page size must be 1–${PAGE_MAX}.`)
    try {
      const e = await readExceptions()
      const all = severity === 'all' ? e.exceptions : e.exceptions.filter(x => x.severity === severity)
      const rows = all.slice(offset, offset + limit)
      return ok({ view, state: e.state, rows, total: all.length, nextCursor: offset + limit < all.length ? String(offset + limit) : null, issues: e.issues, calculatedAt: e.calculatedAt })
    } catch (err) {
      console.error('[payout-management] exceptions failed:', err)
      return NextResponse.json({ error: 'The reconciliation checks could not be run — nothing is shown rather than "no exceptions".' }, { status: 500, headers: NO_STORE })
    }
  }

  if (view === 'detail') {
    const id = sp.get('id') ?? ''
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) return bad('id', 'The payout reference is not valid.')
    const key = sp.get('section') ?? ''
    if (!(DETAIL_SECTIONS as readonly string[]).includes(key)) return bad('section', `section must be one of: ${DETAIL_SECTIONS.join(', ')}.`)
    try {
      const r = await readDetail(id, key as DetailSectionKey)
      if (!r.found) return NextResponse.json({ error: 'No payout with this reference.' }, { status: 404, headers: NO_STORE })
      return ok({ view, section: r.section })
    } catch (err) {
      console.error('[payout-management] detail failed:', err)
      return NextResponse.json({ error: 'The payout could not be read.' }, { status: 500, headers: NO_STORE })
    }
  }

  return bad('view', 'view must be one of: overview, queue, exceptions, detail.')
}
