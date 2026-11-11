// /api/admin/finance/gateway-refunds — Super Admin review of Razorpay refunds made OUTSIDE RegisterDesk
// (financial remediation Phase 4 · P2-2; lib/payments/gatewayRefunds.ts).
//
//   GET [?state=open|reviewed|not_required|all&cursor=<refundId>&limit=1..100]
//                       → one page of gateway refund records in id order (`nextCursor` while more remain),
//                         each with the internal entitlement as it is NOW.
//   GET ?id=<refundId>  → one record: every event seen, the payment's other refunds and totals, the live
//                         entitlement, and the audit history.
//   POST { refundId, action: 'acknowledge', outcome, reason, confirm: true }
//                       → records the review. Outcomes: no_entitlement_change | entitlement_review_required.
//                         NEITHER changes an entitlement: a change is made separately, through the existing
//                         authorised workflow for that entitlement (licence refund, service request, holds).
//   POST { refundId, action: 'reconcile', reason, confirm: true }
//                       → re-reads the gateway's refund list for the record's payment (READ ONLY) and records
//                         any refund the webhook never delivered, idempotently.
//
// Super Admin only (requireSuperAdmin, server-side). A 3–500 character reason and `confirm: true` are
// required. Never moves money, never calls a refund endpoint, never changes an order, licence, capacity,
// service units or a wallet.

import { NextRequest, NextResponse } from 'next/server'
import { FieldPath } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { requireSuperAdmin, parseFinancialReason, reasonErrorResponse } from '@/lib/admin/financialGuard'
import { logAdminActionOrRecord } from '@/lib/admin/audit'
import {
  GATEWAY_REFUNDS, GATEWAY_REFUND_PAYMENTS, entitlementViewFor, isReviewOutcome, reconcilePaymentRefunds, reviewGatewayRefund,
  REVIEW_OUTCOMES, type EntitlementView, type RefundLink,
} from '@/lib/payments/gatewayRefunds'

export const dynamic = 'force-dynamic'

const ID = /^[A-Za-z0-9_-]{1,128}$/
const STATES = ['open', 'reviewed', 'not_required', 'all'] as const
const iso = (v: unknown): string | null => v && typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null

export interface GatewayRefundView {
  refundId: string; paymentId: string; amountPaise: number; currency: string | null; status: string
  gatewayCreatedAt: string | null; firstSeenAt: string | null; lastEventAt: string | null
  link: RefundLink; problems: string[]
  review: { state: string; outcome: string | null; by: string | null; reason: string | null; at: string | null; reopenedBecause: string | null }
  history: Array<{ eventType: string; status: string; source: string; receivedAt: string; applied: boolean; failureReason: string | null }>
  entitlement: EntitlementView
}
export interface GatewayRefundsListResponse { items: GatewayRefundView[]; nextCursor: string | null }
export interface GatewayRefundDetailResponse {
  refund: GatewayRefundView
  payment: { totals: Record<string, unknown> | null; refunds: Array<{ refundId: string; amountPaise: number; status: string }> }
  audit: Array<{ id: string; action: string; adminUid: string | null; reason: string | null; at: string | null; outcome: string | null }>
}

async function view(id: string, d: Record<string, unknown>): Promise<GatewayRefundView> {
  const link = d.link as RefundLink
  const r = (d.review ?? {}) as Record<string, unknown>
  const s = (v: unknown) => (typeof v === 'string' ? v : null)
  return {
    refundId: id, paymentId: String(d.paymentId ?? ''), amountPaise: Number(d.amountPaise ?? 0), currency: s(d.currency), status: String(d.status ?? 'unknown'),
    gatewayCreatedAt: typeof d.gatewayCreatedAtMs === 'number' ? new Date(d.gatewayCreatedAtMs).toISOString() : null,
    firstSeenAt: iso(d.firstSeenAt), lastEventAt: iso(d.lastEventAt), link, problems: Array.isArray(d.problems) ? d.problems as string[] : [],
    review: { state: String(r.state ?? 'open'), outcome: s(r.outcome), by: s(r.by), reason: s(r.reason), at: iso(r.at), reopenedBecause: s(r.reopenedBecause) },
    history: (Array.isArray(d.history) ? d.history as Array<Record<string, unknown>> : []).map(e => ({
      eventType: String(e.eventType ?? ''), status: String(e.status ?? ''), source: String(e.source ?? ''), receivedAt: String(e.receivedAt ?? ''),
      applied: e.applied === true, failureReason: s(e.failureReason),
    })),
    entitlement: await entitlementViewFor(link),
  }
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response
  const id = req.nextUrl.searchParams.get('id')
  try {
    if (!id) {
      const state = (req.nextUrl.searchParams.get('state') ?? 'open') as (typeof STATES)[number]
      if (!STATES.includes(state)) return NextResponse.json({ error: `state must be one of ${STATES.join(', ')}` }, { status: 400 })
      const cursor = req.nextUrl.searchParams.get('cursor')
      if (cursor !== null && !ID.test(cursor)) return NextResponse.json({ error: 'Invalid cursor.' }, { status: 400 })
      const limitRaw = Number(req.nextUrl.searchParams.get('limit') ?? 50)
      const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 100 ? limitRaw : 50
      let q = adminDb.collection(GATEWAY_REFUNDS).orderBy(FieldPath.documentId()) as FirebaseFirestore.Query
      if (state !== 'all') q = adminDb.collection(GATEWAY_REFUNDS).where('review.state', '==', state).orderBy(FieldPath.documentId())
      if (cursor) q = q.startAfter(cursor)
      const snap = await q.limit(limit + 1).get()
      const docs = snap.docs.slice(0, limit)
      const items = await Promise.all(docs.map(d => view(d.id, d.data())))
      return NextResponse.json({ items, nextCursor: snap.size > limit ? docs[docs.length - 1].id : null } satisfies GatewayRefundsListResponse, { headers: { 'Cache-Control': 'no-store' } })
    }
    if (!ID.test(id)) return NextResponse.json({ error: 'Invalid id.' }, { status: 400 })
    const snap = await adminDb.collection(GATEWAY_REFUNDS).doc(id).get()
    if (!snap.exists) return NextResponse.json({ error: 'No such gateway refund record.' }, { status: 404 })
    const refund = await view(id, snap.data()!)
    const pay = ID.test(refund.paymentId) ? await adminDb.collection(GATEWAY_REFUND_PAYMENTS).doc(refund.paymentId).get() : null
    const pd = pay?.exists ? pay.data() as { totals?: Record<string, unknown>; refunds?: Record<string, { amountPaise?: number; status?: string }> } : null
    const auditSnap = await adminDb.collection('adminAuditLogs').where('entityId', '==', id).limit(100).get()
    const audit = auditSnap.docs.map(a => {
      const x = a.data() as { action?: unknown; adminUid?: unknown; reason?: unknown; createdAt?: unknown; metadata?: { outcome?: unknown } }
      return { id: a.id, action: String(x.action ?? ''), adminUid: typeof x.adminUid === 'string' ? x.adminUid : null, reason: typeof x.reason === 'string' ? x.reason : null,
        at: iso(x.createdAt), outcome: typeof x.metadata?.outcome === 'string' ? x.metadata.outcome : null }
    }).filter(a => a.action.startsWith('gateway_refund.')).sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))
    return NextResponse.json({
      refund,
      payment: { totals: pd?.totals ?? null, refunds: Object.entries(pd?.refunds ?? {}).map(([refundId, r]) => ({ refundId, amountPaise: Number(r.amountPaise ?? 0), status: String(r.status ?? 'unknown') })).sort((a, b) => a.refundId.localeCompare(b.refundId)) },
      audit,
    } satisfies GatewayRefundDetailResponse, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('[admin/gateway-refunds] read failed', err)
    return NextResponse.json({ error: 'Failed to load gateway refunds' }, { status: 500 })
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response
  let body: { refundId?: unknown; action?: unknown; outcome?: unknown; reason?: unknown; confirm?: unknown }
  try { body = await req.json() as typeof body } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }
  if (body.action !== 'acknowledge' && body.action !== 'reconcile') {
    return NextResponse.json({ error: "action must be 'acknowledge' or 'reconcile'. Entitlement changes are not made here — use the workflow for that entitlement.", code: 'UNSUPPORTED_ACTION' }, { status: 400 })
  }
  const reason = parseFinancialReason(body.reason)
  if (!reason.ok) return reasonErrorResponse(reason)
  if (body.confirm !== true) return NextResponse.json({ error: 'Confirmation is required.', code: 'CONFIRM_REQUIRED' }, { status: 400 })
  const refundId = typeof body.refundId === 'string' && ID.test(body.refundId) ? body.refundId : null
  if (!refundId) return NextResponse.json({ error: 'refundId is required.' }, { status: 400 })

  if (body.action === 'acknowledge') {
    if (!isReviewOutcome(body.outcome)) return NextResponse.json({ error: `outcome must be one of ${REVIEW_OUTCOMES.join(', ')}`, code: 'INVALID_OUTCOME' }, { status: 400 })
    const r = await reviewGatewayRefund({ refundId, adminUid: guard.uid, outcome: body.outcome, reason: reason.reason })
    if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status })
    return NextResponse.json({ ok: true, already: r.already, entitlementChanged: false })
  }

  const snap = await adminDb.collection(GATEWAY_REFUNDS).doc(refundId).get()
  if (!snap.exists) return NextResponse.json({ error: 'No such gateway refund record.' }, { status: 404 })
  const d = snap.data() as { paymentId?: string; link?: RefundLink }
  const result = await reconcilePaymentRefunds(String(d.paymentId ?? ''), { razorpayOrderId: d.link?.razorpayOrderId ?? null })
  await logAdminActionOrRecord({
    adminUid: guard.uid, actorRole: 'super_admin', action: 'gateway_refund.reconciled', entityType: 'gateway_refund', entityId: refundId,
    reason: reason.reason, metadata: { result: result.state, ...(result.state === 'ok' ? { gatewayRefunds: result.gatewayRefunds, recorded: result.recorded } : { why: result.why }), entitlementChanged: false },
  })
  if (result.state !== 'ok') return NextResponse.json({ error: 'The gateway could not be read — nothing was recorded. Try again later.', code: 'GATEWAY_UNVERIFIED', why: result.why }, { status: 502 })
  return NextResponse.json({ ok: true, ...result, entitlementChanged: false })
}
