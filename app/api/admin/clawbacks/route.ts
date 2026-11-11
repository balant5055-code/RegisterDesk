// GET /api/admin/clawbacks?status=&organizer=&startDate=&endDate=&limit=&cursor=
//
// P2.2 · G6 — startDate / endDate (YYYY-MM-DD, inclusive UTC days, as before) are applied IN THE QUERY, then a cursor
// page (limit 1–200, default 100; nextCursor). 400 for an invalid date, limit or cursor.
//
// Lists wallet clawbacks (insolvent reversal debts) for the finance team.
// Admin-only.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { listClawbacks, CLAWBACK_PAGE_MAX } from '@/lib/clawbacks/clawbackService'
import { readDebtTotals, type DebtTotals } from '@/lib/settlements/debtTotals'
import { adminDb } from '@/lib/firebase/admin'
import type { ClawbackStatus, ClawbackView } from '@/lib/clawbacks/types'

const STATUSES: ClawbackStatus[] = ['open', 'partially_recovered', 'recovered', 'waived']

/** F-09 — `totals`: across EVERY clawback (aggregates, scoped to the organizer filter when given), not just this page. */
export interface ClawbacksListResponse {
  clawbacks: ClawbackView[]
  /** P2.2 — the cursor of the next page (null = no more) */
  nextCursor: string | null
  totals: DebtTotals
  /**
   * F-09 — for every organizer with an outstanding debt on this page: the revenue NOT yet released that future releases
   * can recover from (pending + held). 0 ⇒ no future revenue in sight: the debt stays open (never auto-waived, written off
   * or collected) until new revenue is released or a Super Admin resolves it. null = no wallet.
   */
  organizerPendingPaise: Record<string, number | null>
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  // RD-CLOSE — a financial read: Super Admin only (ADMIN_UIDS). A legacy `admin: true` claim
  // alone gets 403 SUPER_ADMIN_REQUIRED (lib/admin/financialGuard.ts).
  const superGate = await requireSuperAdmin(req)
  if (superGate.response) return superGate.response

  const sp     = req.nextUrl.searchParams
  const status = sp.get('status') ?? ''
  const organizer = sp.get('organizer')?.trim() || undefined
  const bad = (field: string, error: string) => NextResponse.json({ error, field }, { status: 400, headers: { 'Cache-Control': 'no-store' } })
  const day = (k: string) => { const v = sp.get(k)?.trim(); return v ? (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00.000Z`)) ? v : false) : null }
  const startDay = day('startDate'), endDay = day('endDate')
  if (startDay === false) return bad('startDate', 'startDate must be YYYY-MM-DD.')
  if (endDay === false) return bad('endDate', 'endDate must be YYYY-MM-DD.')
  if (startDay && endDay && startDay > endDay) return bad('startDate', 'startDate is after endDate.')
  const limRaw = sp.get('limit')
  const limit = limRaw ? Number(limRaw) : 100
  if (!Number.isInteger(limit) || limit < 1 || limit > CLAWBACK_PAGE_MAX) return bad('limit', `limit must be 1–${CLAWBACK_PAGE_MAX}.`)
  const cursor = sp.get('cursor')?.trim() || null
  if (cursor && !/^[A-Za-z0-9_.:-]{1,300}$/.test(cursor)) return bad('cursor', 'The page cursor is not valid — reload the list.')
  let page: Awaited<ReturnType<typeof listClawbacks>>, totals: DebtTotals
  try {
    ;[page, totals] = await Promise.all([listClawbacks({
      status:       STATUSES.includes(status as ClawbackStatus) ? status as ClawbackStatus : undefined,
      organizerUid: organizer,
      startDate:    startDay ? `${startDay}T00:00:00.000Z` : undefined,
      endDate:      endDay   ? `${endDay}T23:59:59.999Z`   : undefined,
      limit, cursor,
    }), readDebtTotals(organizer)])
  } catch (err) {
    if (err instanceof Error && err.message === 'INVALID_CURSOR') return bad('cursor', 'Unknown cursor — reload the list.')
    throw err
  }
  const clawbacks = page.rows
  const debtors = [...new Set(clawbacks.filter(c => c.outstandingAmountPaise > 0 && (c.status === 'open' || c.status === 'partially_recovered')).map(c => c.organizerUid))]
  const wallets = debtors.length ? await adminDb.getAll(...debtors.map(u => adminDb.collection('organizerRevenueWallets').doc(u))) : []
  const organizerPendingPaise = Object.fromEntries(wallets.map(w => [w.id, w.exists ? Number(w.get('pendingPaise') ?? 0) : null]))
  return NextResponse.json({ clawbacks, nextCursor: page.nextCursor, totals, organizerPendingPaise } satisfies ClawbacksListResponse, { headers: { 'Cache-Control': 'no-store' } })
}
