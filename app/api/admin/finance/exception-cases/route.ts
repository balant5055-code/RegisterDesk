// /api/admin/finance/exception-cases — P2.3 · WS2 administrative CASE TRACKING for financial exceptions
// (lib/finance/exceptions/caseService.ts). Metadata only: a case NEVER changes, clears, suppresses or resolves a
// financial record — dismissing closes the tracking case only.
//
//   GET  ?view=list&status=open|investigating|awaiting_external|dismissed&cursor=<caseId>&limit=1–100
//   GET  ?view=detail&id=<caseId>                  → the case, its audit trail and its DERIVED resolution
//   GET  ?view=refs&source=reconciliation|domain&refs=<ref>,<ref>…(≤100)  → the cases of these exceptions (badges)
//   POST { action: open|set_status|assign|note|evidence|dismiss|reopen, source, ref, requestId, title?, to?, assignee?,
//          text?, evidence?, reason? }            (dismiss / reopen: reason 3–500 characters)
//
// Derived resolution (never stored, never set by hand): a domain case's source record is re-read; a reconciliation
// case is looked up in the P2.1G exceptions calculated now (all time) — reported / no_longer_reported / unknown (a
// deleted or unreadable source record, or a P2.1G category that is incomplete or failed — never "resolved" by absence).
//
// Super Admin only (requireSuperAdmin — ADMIN_UIDS), one Super Admin may do everything (no two-person rule).
// no-store. 400 for an invalid input (named), 404 / 409 for a missing case or a refused transition.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { resolveRange } from '@/lib/finance/dateRange'
import { readReconciliation, type ReconciliationResult } from '@/lib/finance/reconciliation/reconReads'
import { readListingPresence } from '@/lib/finance/exceptions/inboxReads'
import type { ListingKey } from '@/lib/finance/exceptions/inboxRules'
import { applyCaseAction, listCases, getCases, caseAudit, type CaseView } from '@/lib/finance/exceptions/caseService'
import { parseCaseAction, caseIdFor, derivedResolution, splitDomainRef, CASE_STATUSES, CASE_PAGE_MAX, type CaseStatus, type DerivedResolution } from '@/lib/finance/exceptions/caseRules'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

const NO_STORE = { 'Cache-Control': 'no-store' }
const bad = (field: string, error: string) => NextResponse.json({ error, field, code: 'INVALID_INPUT' }, { status: 400, headers: NO_STORE })

export type CaseWithResolution = CaseView & { resolution: DerivedResolution }

/** whether each case's exception is still reported by its source NOW (computes P2.1G only when a reconciliation case is present) */
async function resolutions(cases: CaseView[]): Promise<Map<string, DerivedResolution>> {
  const out = new Map<string, DerivedResolution>()
  const dom = cases.filter(c => c.source === 'domain').map(c => ({ c, d: splitDomainRef(c.ref) })).filter(x => x.d)
  if (dom.length) {
    // A MISSING source record (null), a record that could not be evaluated (absent) and a FAILED read are all 'unknown':
    // deletion or an unreadable source never establishes that the exception was financially resolved.
    let p: Map<string, boolean | null> | null = null
    try { p = await readListingPresence(dom.map(x => ({ key: x.d!.key as ListingKey, id: x.d!.id }))) } catch (err) { console.error('[exception-cases] source read failed:', err); p = null }
    for (const x of dom) out.set(x.c.caseId, p ? derivedResolution(p.get(`${x.d!.key}:${x.d!.id}`)) : 'unknown')
  }
  const rec = cases.filter(c => c.source === 'reconciliation')
  if (rec.length) {
    let r: ReconciliationResult | null = null
    try { const all = resolveRange({ preset: 'all' }); if (all.ok) r = await readReconciliation(all.range) } catch { r = null }
    for (const c of rec) {
      if (!r) { out.set(c.caseId, 'unknown'); continue }
      if (r.exceptions.some(x => x.ref === c.ref)) { out.set(c.caseId, 'reported'); continue }
      const cat = r.categories.find(k => k.key === c.sourceKey)
      out.set(c.caseId, !cat || cat.state === 'failed' || cat.state === 'incomplete' || cat.state === 'unavailable' ? 'unknown' : 'no_longer_reported')
    }
  }
  return out
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const sp = req.nextUrl.searchParams
  const view = sp.get('view')
  try {
    if (view === 'list') {
      const st = sp.get('status') || null
      if (st && !(CASE_STATUSES as readonly string[]).includes(st)) return bad('status', `status must be one of: ${CASE_STATUSES.join(', ')}.`)
      const lRaw = sp.get('limit'), limit = lRaw ? Number(lRaw) : 25
      if (!Number.isInteger(limit) || limit < 1 || limit > CASE_PAGE_MAX) return bad('limit', `limit must be 1–${CASE_PAGE_MAX}.`)
      const cursor = sp.get('cursor') || null
      if (cursor && !/^[A-Za-z0-9_:.@#~-]{1,420}$/.test(cursor)) return bad('cursor', 'The page cursor is not valid — reload the list.')
      const page = await listCases({ status: st as CaseStatus | null, cursor, limit })
      if (!page.ok) return NextResponse.json({ error: page.error }, { status: page.status, headers: NO_STORE })
      const res = await resolutions(page.rows)
      return NextResponse.json({ rows: page.rows.map(c => ({ ...c, resolution: res.get(c.caseId) ?? 'unknown' })), nextCursor: page.nextCursor }, { headers: NO_STORE })
    }
    if (view === 'detail') {
      const id = sp.get('id') ?? ''
      const c = (await getCases([id])).get(id)
      if (!c) return NextResponse.json({ error: 'No case with this id.' }, { status: 404, headers: NO_STORE })
      const [res, audit] = await Promise.all([resolutions([c]), caseAudit(id)])
      return NextResponse.json({ case: { ...c, resolution: res.get(id) ?? 'unknown' }, audit }, { headers: NO_STORE })
    }
    if (view === 'refs') {
      const source = sp.get('source')
      if (source !== 'reconciliation' && source !== 'domain') return bad('source', 'source must be reconciliation or domain.')
      const refs = (sp.get('refs') ?? '').split(',').map(s => s.trim()).filter(Boolean)
      if (refs.length > 100) return bad('refs', 'At most 100 references.')
      const ids = refs.map(r => [r, caseIdFor(source, r)] as const).filter((x): x is readonly [string, string] => !!x[1])
      const found = await getCases(ids.map(x => x[1]))
      return NextResponse.json({ cases: Object.fromEntries(ids.filter(x => found.has(x[1])).map(([r, id]) => { const c = found.get(id)!; return [r, { caseId: c.caseId, status: c.status, assignee: c.assignee }] })) }, { headers: NO_STORE })
    }
    return bad('view', 'view must be list, detail or refs.')
  } catch (err) {
    console.error('[exception-cases] read failed:', err)
    return NextResponse.json({ error: 'The cases could not be read.' }, { status: 500, headers: NO_STORE })
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  let body: unknown
  try { body = await req.json() } catch { return bad('body', 'The body must be JSON.') }
  const p = parseCaseAction(body)
  if (!p.ok) return bad(p.field, p.error)
  try {
    // a reconciliation case may only be OPENED for an exception the calculation reports NOW (no junk cases)
    let reported: boolean | null = null
    if (p.a.source === 'reconciliation' && p.a.action === 'open' && !(await getCases([p.a.caseId])).has(p.a.caseId)) {
      const all = resolveRange({ preset: 'all' })
      const r = all.ok ? await readReconciliation(all.range) : null
      reported = !!r && r.exceptions.some(x => x.ref === p.a.ref)
    }
    const out = await applyCaseAction(gate.uid, p.a, { reported })
    if (!out.ok) return NextResponse.json({ error: out.error, code: out.code }, { status: out.status, headers: NO_STORE })
    return NextResponse.json({ case: out.case, replayed: out.replayed, changed: out.changed }, { headers: NO_STORE })
  } catch (err) {
    console.error('[exception-cases] action failed:', err)
    return NextResponse.json({ error: 'The case could not be updated — nothing changed.' }, { status: 500, headers: NO_STORE })
  }
}
