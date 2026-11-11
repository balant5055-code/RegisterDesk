// /api/admin/finance/cancellation-liabilities — F-07 paid-cancellation liabilities (Super Admin only).
//
//   GET  ?status=open|partially_refunded|resolved_refunded|resolved_no_refund&cursor=…&limit=…  → one page
//   GET  ?registrationId=…                                                                      → one liability in full
//   POST { registrationId, decision, reason, confirm: true, requestId }
//        decision 'reconcile_refunds' — apply the AUTHORITATIVE refund evidence (gateway / manual refunds) now;
//        decision 'no_refund'         — the explicit, reasoned decision that the outstanding amount is not refunded.
//
// Super Admin only (ADMIN_UIDS, server-side — requireSuperAdmin): organizers and legacy admins are refused. A refund
// itself is made through the EXISTING refund workflows (gateway refund route, manual refunds); this route never
// initiates one. Each decision commits with its audit row.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin, parseFinancialReason, reasonErrorResponse } from '@/lib/admin/financialGuard'
import {
  getCancellationLiability, listCancellationLiabilities, reconcileCancellationLiabilityRefunds, resolveCancellationLiabilityNoRefund,
} from '@/lib/settlements/cancellationLiabilityReview'

const STATUSES = new Set(['open', 'partially_refunded', 'resolved_refunded', 'resolved_no_refund'])

export async function GET(req: NextRequest): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response
  const url = new URL(req.url)
  try {
    const registrationId = url.searchParams.get('registrationId')
    if (registrationId) {
      const one = await getCancellationLiability(registrationId)
      if (!one) return NextResponse.json({ error: 'Cancellation liability not found', code: 'NOT_FOUND' }, { status: 404 })
      return NextResponse.json(one, { headers: { 'Cache-Control': 'no-store' } })
    }
    const status = url.searchParams.get('status')
    if (status && !STATUSES.has(status)) return NextResponse.json({ error: 'Unknown status', code: 'INVALID_STATUS' }, { status: 400 })
    const limit = Number(url.searchParams.get('limit') ?? 50)
    const page = await listCancellationLiabilities({ status, limit: Number.isFinite(limit) ? limit : 50, cursor: url.searchParams.get('cursor') })
    return NextResponse.json(page, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('[admin/cancellation-liabilities] read failed', err)
    return NextResponse.json({ error: 'Failed to load cancellation liabilities' }, { status: 500 })
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response
  let body: { registrationId?: unknown; decision?: unknown; reason?: unknown; confirm?: unknown; requestId?: unknown }
  try { body = await req.json() as typeof body } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }
  if (body.decision !== 'reconcile_refunds' && body.decision !== 'no_refund') {
    return NextResponse.json({ error: 'Unsupported decision. Offered: reconcile_refunds, no_refund.', code: 'UNSUPPORTED_DECISION' }, { status: 400 })
  }
  if (typeof body.registrationId !== 'string' || !body.registrationId) {
    return NextResponse.json({ error: 'registrationId is required.', code: 'INVALID_REQUEST' }, { status: 400 })
  }
  try {
    if (body.decision === 'reconcile_refunds') {
      const res = await reconcileCancellationLiabilityRefunds(body.registrationId, { uid: guard.uid, role: 'super_admin' })
      if (!res) return NextResponse.json({ error: 'Cancellation liability not found', code: 'NOT_FOUND' }, { status: 404 })
      if (!res.ok) return NextResponse.json({ error: res.error, code: res.code }, { status: res.status })
      return NextResponse.json(res, { headers: { 'Cache-Control': 'no-store' } })
    }
    const r = parseFinancialReason(body.reason)
    if (!r.ok) return reasonErrorResponse(r)
    if (body.confirm !== true) return NextResponse.json({ error: 'Explicit confirmation is required.', code: 'CONFIRMATION_REQUIRED' }, { status: 400 })
    if (typeof body.requestId !== 'string') return NextResponse.json({ error: 'requestId is required.', code: 'INVALID_REQUEST' }, { status: 400 })
    const res = await resolveCancellationLiabilityNoRefund({ registrationId: body.registrationId, adminUid: guard.uid, reason: r.reason, requestId: body.requestId })
    if (!res.ok) return NextResponse.json({ error: res.error, code: res.code, ...(res.unresolved ? { unresolved: res.unresolved } : {}) }, { status: res.status })
    return NextResponse.json(res, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('[admin/cancellation-liabilities] decision failed', err)
    return NextResponse.json({ error: 'The decision could not be recorded. Nothing was changed — try again.', code: 'DECISION_FAILED' }, { status: 500 })
  }
}
