// GET /api/admin/finance/release-management?view=overview|preview|runs|releases|attempts — P2.1E Release Management
// (lib/settlements/releaseManagement.ts). READ-ONLY: no write, no release, payout, refund or hold action — the release
// itself stays the existing POST /api/admin/finance/release-funds (Finance Console › Release Engine).
//
//   overview  &range=all|today|7d|30d|month|custom (&from=&to=, India time — released / recovered only)
//   preview   &filter=all|eligible|withheld &cursor=&limit=1–100
//   runs      &kind=all|manual|automatic &cursor=&limit=
//   releases  &cursor=&limit=
//   attempts  &status=open|resolved|all &cursor=&limit=
//
// Super Admin only (requireSuperAdmin — ADMIN_UIDS). 400 for an invalid parameter (named). A failed read is reported
// (a failed metric / 500), never an empty result. GET only (other methods: 405).

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { resolveRange } from '@/lib/finance/dateRange'
import { parseParams } from '@/lib/settlements/releaseManagementRules'
import {
  readOverview, readPreview, readRuns, readReleases, readAttempts,
  type Overview, type PreviewPage, type RunRow, type ReleaseRecordRow, type AttemptRow,
} from '@/lib/settlements/releaseManagement'

export const dynamic = 'force-dynamic'

export type ReleaseManagementResponse =
  | { view: 'overview'; overview: Overview }
  | { view: 'preview'; preview: PreviewPage }
  | { view: 'runs'; rows: RunRow[]; nextCursor: string | null }
  | { view: 'releases'; rows: ReleaseRecordRow[]; nextCursor: string | null }
  | { view: 'attempts'; rows: AttemptRow[]; nextCursor: string | null }

const NO_STORE = { 'Cache-Control': 'no-store' }
const bad = (field: string, error: string) => NextResponse.json({ error, field, code: 'INVALID_FILTER' }, { status: 400, headers: NO_STORE })

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const sp = req.nextUrl.searchParams
  const parsed = parseParams(k => sp.get(k))
  if (!parsed.ok) return bad(parsed.field, parsed.error)
  const p = parsed.params
  const ok = (body: ReleaseManagementResponse) => NextResponse.json(body, { headers: NO_STORE })

  if (p.view === 'overview') {
    const r = resolveRange({ preset: sp.get('range'), from: sp.get('from'), to: sp.get('to') })
    if (!r.ok) return bad('range', r.error)
    return ok({ view: 'overview', overview: await readOverview(r.range) })
  }
  if (p.view === 'preview') {
    try { return ok({ view: 'preview', preview: await readPreview(p.filter, p.cursor, p.limit) }) }
    catch (err) {
      console.error('[release-management] preview failed:', err)
      return NextResponse.json({ error: 'The release preview could not be calculated — nothing is shown rather than a wrong list.' }, { status: 500, headers: NO_STORE })
    }
  }
  const page = p.view === 'runs' ? await readRuns(p.kind, p.cursor, p.limit)
    : p.view === 'releases' ? await readReleases(p.cursor, p.limit)
    : await readAttempts(p.status, p.cursor, p.limit)
  if (!page.ok) return NextResponse.json({ error: page.status === 400 ? page.error : 'The records could not be read — nothing is shown rather than an empty list.' }, { status: page.status, headers: NO_STORE })
  return ok({ view: p.view, rows: page.rows, nextCursor: page.nextCursor } as ReleaseManagementResponse)
}
