// GET /api/admin/refund-requests?status=&field=&q=&from=&to=&cursor=&limit=
//
// P1 — organizer refund requests for Super Admin review: one page (createdAt newest first, cursor), filtered by
// status, one search field (registration id, event slug, organizer uid, attendee email or name — exact match) and
// a created-date range (YYYY-MM-DD, inclusive). `pendingReview` is the platform-wide count awaiting review.
// Read-only. Super Admin only.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { listRefundRequests, REFUND_REQUEST_STATUSES, SEARCH_FIELDS, type RefundRequestStatus, type RefundRequestSearchField } from '@/lib/refunds/refundRequests'

export const dynamic = 'force-dynamic'

const day = (v: string | null, end: boolean): number | null => {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null
  const ms = Date.parse(`${v}T${end ? '23:59:59.999' : '00:00:00.000'}Z`)
  return Number.isFinite(ms) ? ms : null
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const sp = req.nextUrl.searchParams
  const status = sp.get('status') ?? ''
  const field = sp.get('field') ?? ''
  const page = await listRefundRequests({
    status: (REFUND_REQUEST_STATUSES as readonly string[]).includes(status) ? status as RefundRequestStatus : null,
    field: Object.prototype.hasOwnProperty.call(SEARCH_FIELDS, field) ? field as RefundRequestSearchField : null,
    q: sp.get('q'), fromMs: day(sp.get('from'), false), toMs: day(sp.get('to'), true),
    cursor: sp.get('cursor'), limit: parseInt(sp.get('limit') ?? '', 10) || 25,
  })
  return NextResponse.json(page, { headers: { 'Cache-Control': 'no-store' } })
}
