// /api/admin/licenses/payment-reversals — OP-A3 · LIC-1 · Super Admin review of EXTERNAL refunds / chargebacks of
// licence-family payments (lib/licensing/licencePaymentReversal.ts).
//
//   GET                       → the orders whose reversal awaits a decision (paymentReversal.reviewOpen)
//   GET ?exposure=1           → the reversals whose seat block is NOT complete (protection unprotected / partial),
//                               whatever their review state — with a count, so unresolved exposure is always visible
//   GET ?orderId=…            → one order's reversal entry (evidence, mapping, protection, decisions, history)
//   POST { orderId, decision, reason, requestId, confirm: true [, eventId] }
//        decision: restore_entitlement | keep_reversal | resolve_mapping (+ eventId) | acknowledge_unprotected
//                             → one decision, idempotent per requestId, audited in the SAME transaction
//   GET ?capturesAfterRefund=1 → OP-A3 · PAY-9 — orders whose capture was REFUSED because the payment had been refunded
//   POST { orderId, action: 'acknowledge_capture_after_refund', reason, requestId, confirm: true }
//                             → closes that review (nothing activates; audited; idempotent per requestId)
//   GET ?legacyTierReviews=1  → OP-A3 · LIC-5 — paid historical TIER orders held before publish (open review)
//   POST { orderId, action: 'resolve_legacy_tier', decision: honour_current | refund_hold | decline (₹0 only), reason, requestId, confirm: true }
//                             → honour_current lets publish read the tier as today (V2 limits); refund_hold makes the order terminal
//                               with THE manual-refund hold (Failed Refunds queue). Audited; idempotent per requestId
//   POST { orderId, action: 'reconcile_refunds', reason, requestId, confirm: true }
//                             → a read-only Razorpay refund-list lookup for the order's payment; processed refunds reach
//                               the same idempotent reversal recorder as the webhook (the missed-webhook backstop)
//
// Super Admin only (requireSuperAdmin: ADMIN_UIDS; the legacy admin claim grants nothing). A 3–500 character reason
// and `confirm: true` are required. Nothing here moves money, changes capacity or retires units.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { listLicencePaymentReversals, reconcileLicenceOrderRefunds, reviewLicencePaymentReversal } from '@/lib/licensing/licencePaymentReversal'
import { effectiveState } from '@/lib/licensing/paymentReversalRules'
import { acknowledgeCaptureAfterRefund, listCapturesAfterRefund } from '@/lib/licensing/captureAfterRefund'
import { listLegacyTierReviews, resolveLegacyTierReview } from '@/lib/licensing/legacyTierReview'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response
  try {
    if (req.nextUrl.searchParams.get('legacyTierReviews') === '1') {
      return NextResponse.json({ items: await listLegacyTierReviews() }, { headers: { 'Cache-Control': 'no-store' } })
    }
    if (req.nextUrl.searchParams.get('capturesAfterRefund') === '1') {
      return NextResponse.json({ items: await listCapturesAfterRefund() }, { headers: { 'Cache-Control': 'no-store' } })
    }
    const orderId = req.nextUrl.searchParams.get('orderId')
    const exposure = req.nextUrl.searchParams.get('exposure') === '1'
    const items = await listLicencePaymentReversals(orderId ? { orderId } : { exposure })
    if (orderId && items.length === 0) return NextResponse.json({ error: 'No external refund or chargeback is recorded for this order.' }, { status: 404 })
    return NextResponse.json({
      items: items.map(i => ({ orderId: i.orderId, effectiveState: effectiveState(i.entry), protection: i.entry.protection ?? null, mapping: i.entry.mapping?.state ?? null, entry: i.entry })),
      ...(exposure ? { exposure: { unprotected: items.filter(i => i.entry.protection === 'unprotected').length, partial: items.filter(i => i.entry.protection === 'partial').length } } : {}),
    }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('[admin/licenses/payment-reversals] GET failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Failed to load payment reversals' }, { status: 500 })
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response
  let body: Record<string, unknown>
  try { body = await req.json() as Record<string, unknown> } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }
  if (body.confirm !== true) return NextResponse.json({ error: 'confirm: true is required.', code: 'CONFIRM_REQUIRED' }, { status: 400 })
  const orderId = typeof body.orderId === 'string' ? body.orderId : ''
  if (body.action === 'acknowledge_capture_after_refund') {
    const r = await acknowledgeCaptureAfterRefund({ orderId, adminUid: guard.uid, reason: body.reason, requestId: body.requestId })
    if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status })
    return NextResponse.json(r, { headers: { 'Cache-Control': 'no-store' } })
  }
  if (body.action === 'resolve_legacy_tier') {
    const r = await resolveLegacyTierReview({ orderId, adminUid: guard.uid, decision: body.decision, reason: body.reason, requestId: body.requestId })
    if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status })
    return NextResponse.json(r, { headers: { 'Cache-Control': 'no-store' } })
  }
  if (body.action === 'reconcile_refunds') {
    const r = await reconcileLicenceOrderRefunds({ orderId, adminUid: guard.uid, reason: body.reason, requestId: body.requestId })
    if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status })
    return NextResponse.json(r, { headers: { 'Cache-Control': 'no-store' } })
  }
  const r = await reviewLicencePaymentReversal({
    orderId, adminUid: guard.uid, decision: body.decision, reason: body.reason, requestId: body.requestId, eventId: body.eventId,
  })
  if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status })
  return NextResponse.json(r, { headers: { 'Cache-Control': 'no-store' } })
}
