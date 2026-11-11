// GET /api/admin/finance/reconciliation?view=summary|exceptions — P2.1G Financial Reconciliation
// (lib/finance/reconciliation/reconReads.ts). READ-ONLY: no repair, no write, no money movement.
//
//   summary     &range=all|today|7d|30d|month|custom (&from=&to=, India time; default 30d)
//   exceptions  the same range + &group= &category= &kind= &severity=high|medium|low|info &state= &organizer= &event=
//               &min=&max= (rupees) &cursor=<offset> &limit=1–100
//   queues      P2.3 · WS1 — every persistent financial exception queue: a live count (one count() each, isolated),
//               its A–E class, severity, source and the link to its authoritative workflow (or 'none yet')
//   listing     P2.3 · WS1 — &listing=disputes|ledger_reversals|hold_closures|payment_cases|refused_credits &filter=
//               &cursor=<document id> &limit=1–100 — one allowlisted page (no personal or payment-payload fields)
//
// Super Admin only (requireSuperAdmin — ADMIN_UIDS). no-store. 400 for an invalid parameter (named). A failed source
// is a FAILED category inside a 200 summary (never an empty / clean result); a failure of the whole calculation is 500.
// GET only (405 for any other method).

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { resolveRange } from '@/lib/finance/dateRange'
import { readReconciliation, type ReconciliationResult } from '@/lib/finance/reconciliation/reconReads'
import { parseExceptionFilter, applyExceptionFilter, type ReconException } from '@/lib/finance/reconciliation/reconRules'
import { readDomainQueues, readListing, type QueueCount } from '@/lib/finance/exceptions/inboxReads'
import { parseListing } from '@/lib/finance/exceptions/inboxRules'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

export type ReconciliationResponse =
  | { view: 'summary'; result: Omit<ReconciliationResult, 'exceptions'> & { exceptionCount: number } }
  | { view: 'exceptions'; calculatedAt: string; rows: ReconException[]; total: number; nextCursor: string | null; incompleteCategories: string[] }
  | { view: 'queues'; calculatedAt: string; queues: QueueCount[] }
  | { view: 'listing'; listing: string; filter: string; rows: Array<Record<string, unknown>>; nextCursor: string | null }

const NO_STORE = { 'Cache-Control': 'no-store' }
const bad = (field: string, error: string) => NextResponse.json({ error, field, code: 'INVALID_FILTER' }, { status: 400, headers: NO_STORE })

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const sp = req.nextUrl.searchParams
  const view = sp.get('view')
  // P2.3 · WS1 — the domain queues (counts) and their listings: read-only, no reconciliation calculation needed
  if (view === 'queues') {
    const q = await readDomainQueues()
    return NextResponse.json({ view, calculatedAt: q.calculatedAt, queues: q.queues } satisfies ReconciliationResponse, { headers: NO_STORE })
  }
  if (view === 'listing') {
    const p = parseListing(k => sp.get(k))
    if (!p.ok) return bad(p.field, p.error)
    const page = await readListing(p.key, p.filter, p.cursor, p.limit)
    if (!page.ok) return NextResponse.json({ error: 'The records could not be read — nothing is shown rather than an empty list.' }, { status: page.status, headers: NO_STORE })
    return NextResponse.json({ view, listing: p.key, filter: p.filter.key, rows: page.rows, nextCursor: page.nextCursor } satisfies ReconciliationResponse, { headers: NO_STORE })
  }
  if (view !== 'summary' && view !== 'exceptions') return bad('view', 'view must be summary, exceptions, queues or listing.')
  const r = resolveRange({ preset: sp.get('range') ?? '30d', from: sp.get('from'), to: sp.get('to') })
  if (!r.ok) return bad('range', r.error)
  const f = view === 'exceptions' ? parseExceptionFilter(k => sp.get(k)) : null
  if (f && !f.ok) return bad(f.field, f.error)
  try {
    const result = await readReconciliation(r.range)
    if (view === 'summary') {
      const { exceptions, ...rest } = result
      return NextResponse.json({ view, result: { ...rest, exceptionCount: exceptions.length } } satisfies ReconciliationResponse, { headers: NO_STORE })
    }
    const flt = (f as { ok: true; f: Parameters<typeof applyExceptionFilter>[1] }).f
    const all = applyExceptionFilter(result.exceptions, flt)
    const rows = all.slice(flt.offset, flt.offset + flt.limit)
    return NextResponse.json({ view, calculatedAt: result.calculatedAt, rows, total: all.length, nextCursor: flt.offset + flt.limit < all.length ? String(flt.offset + flt.limit) : null,
      incompleteCategories: result.categories.filter(c => c.state === 'incomplete' || c.state === 'failed').map(c => c.label) } satisfies ReconciliationResponse, { headers: NO_STORE })
  } catch (err) {
    console.error('[finance/reconciliation] failed:', err)
    return NextResponse.json({ error: 'The reconciliation could not be calculated — nothing is shown rather than a clean result.' }, { status: 500, headers: NO_STORE })
  }
}
