// GET /api/admin/finance/release-history?cursor=&limit=
//
// P2.1A — the MANUAL release runs (adminAuditLogs action 'finance.release_funds'), newest first, cursor-paged. READ-ONLY.
// Replaces the release preview's unbounded read of every past run. Each row is the run's own audit record: who ran it,
// why, and what it reported (released rows / amount / failures / holds). The hourly scheduled runs are not audit rows;
// their health is in the release preview's scheduledRun.
//
// Index: adminAuditLogs (action ASC, createdAt DESC) — declared in firestore.indexes.json.
// Super Admin only (requireSuperAdmin). A read failure answers 503 — never an empty history.

import { NextRequest, NextResponse } from 'next/server'
import type { Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'

export const dynamic = 'force-dynamic'

export const RELEASE_HISTORY_PAGE_MAX = 50

export interface ReleaseRunHistoryRow {
  id: string
  at: string | null
  adminUid: string | null
  reason: string | null
  /** the run's own report (ReleaseFundsResponse, recorded as the audit metadata) */
  releasedTransactions: number | null
  releasedAmountPaise: number | null
  skippedTransactions: number | null
  stoppedByBudget: boolean
  stoppedByRowCap: boolean
}

export interface ReleaseHistoryResponse {
  runs: ReleaseRunHistoryRow[]
  nextCursor: string | null
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const sp = req.nextUrl.searchParams
  const limit = Math.min(Math.max(parseInt(sp.get('limit') ?? '', 10) || 20, 1), RELEASE_HISTORY_PAGE_MAX)
  const cursor = sp.get('cursor')
  if (cursor !== null && !/^[A-Za-z0-9_-]{1,1500}$/.test(cursor)) return NextResponse.json({ error: 'Invalid cursor.' }, { status: 400 })
  try {
    const col = adminDb.collection('adminAuditLogs')
    let q = col.where('action', '==', 'finance.release_funds').orderBy('createdAt', 'desc')
    if (cursor) {
      const c = await col.doc(cursor).get()
      if (!c.exists || c.get('action') !== 'finance.release_funds') return NextResponse.json({ error: 'Unknown cursor.' }, { status: 400 })
      q = q.startAfter(c)
    }
    const snap = await q.limit(limit + 1).get()
    const docs = snap.docs.slice(0, limit)
    const runs: ReleaseRunHistoryRow[] = docs.map(d => {
      const m = (d.get('metadata') ?? {}) as Record<string, unknown>
      const ts = d.get('createdAt') as Timestamp | undefined
      return {
        id: d.id, at: ts && typeof ts.toDate === 'function' ? ts.toDate().toISOString() : null,
        adminUid: typeof d.get('adminUid') === 'string' ? d.get('adminUid') : null,
        reason: typeof d.get('reason') === 'string' ? d.get('reason') : null,
        releasedTransactions: num(m.releasedTransactions), releasedAmountPaise: num(m.releasedAmountPaise), skippedTransactions: num(m.skippedTransactions),
        stoppedByBudget: m.stoppedByBudget === true, stoppedByRowCap: m.stoppedByRowCap === true,
      }
    })
    return NextResponse.json({ runs, nextCursor: snap.size > limit ? docs[docs.length - 1].id : null } satisfies ReleaseHistoryResponse, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('[release-history] read failed:', err)
    return NextResponse.json({ error: 'Release history could not be loaded.' }, { status: 503 })
  }
}
