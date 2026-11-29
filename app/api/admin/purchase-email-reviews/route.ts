// GET/POST /api/admin/purchase-email-reviews
//
// RD-SRCH-NTF WP2 · CP5 (R1) — Super Admin review of service-purchase admin emails whose legacy outcome cannot be
// proven (purchaseNotifications/{orderId}.review.state == 'needs_review', written by the purchase recovery).
//
//   GET  — the open reviews: order id, event (draft) id, reason, detection time and a COUNT of recorded admin errors.
//          Never an email address, never the stored error text.
//   POST — { orderId, resolution: 'acknowledged' | 'resent_manually', note?, operatorConfirmed? }
//          'resent_manually' is an ATTESTATION that the operator re-sent it OUTSIDE RegisterDesk: it requires
//          operatorConfirmed === true and a note of at least 10 characters. One transaction requires the review to
//          still be open, then records the resolution; an audit entry follows (logAdminActionOrRecord).
//
// This route NEVER sends an email and never calls the notification engine or the outbox. Resolving keeps the claim,
// its legacy fields, the review history and the feed item — nothing is deleted.

import { NextRequest, NextResponse } from 'next/server'
import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { logAdminActionOrRecord } from '@/lib/admin/audit'
import { captureError } from '@/lib/monitoring/sentry'
import { RATE_POLICY, rateLimitedResponse } from '@/lib/rateLimit/policies'
import { PURCHASE_NOTIFICATIONS } from '@/lib/notifications/servicePurchase'
import { LICENSE_ORDERS_COLLECTION } from '@/lib/licensing/schema'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }
const ORDER_ID = /^[A-Za-z0-9_-]{1,200}$/
const RESOLUTIONS = ['acknowledged', 'resent_manually'] as const
type Resolution = typeof RESOLUTIONS[number]
const MAX_OPEN = 200
const MIN_ATTESTATION = 10
const MAX_NOTE = 500

const iso = (v: unknown) => (v instanceof Timestamp ? v.toDate().toISOString() : null)

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const limited = rateLimitedResponse(gate.uid, RATE_POLICY.adminNotificationMarkRead, NO_STORE)
  if (limited) return limited
  try {
    const snap = await adminDb.collection(PURCHASE_NOTIFICATIONS).where('review.state', '==', 'needs_review').limit(MAX_OPEN).get()
    const orders = snap.empty ? [] : await adminDb.getAll(...snap.docs.map(d => adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(d.id)))
    const eventOf = new Map(orders.map(o => [o.id, typeof o.get('eventId') === 'string' ? o.get('eventId') as string : null]))
    const reviews = snap.docs.map(d => {
      const r = (d.get('review') ?? {}) as { reason?: unknown; detectedAt?: unknown; adminErrorCount?: unknown }
      return {
        orderId: d.id,
        eventId: eventOf.get(d.id) ?? null,
        reason: typeof r.reason === 'string' ? r.reason : 'legacy_unknown',
        detectedAt: iso(r.detectedAt),
        adminErrorCount: typeof r.adminErrorCount === 'number' ? r.adminErrorCount : 0,
      }
    })
    return NextResponse.json({ reviews, capped: snap.size >= MAX_OPEN }, { headers: NO_STORE })
  } catch (err) {
    captureError(err, { scope: 'admin.purchase_email_reviews.list' })
    return NextResponse.json({ error: 'Could not load purchase email reviews.' }, { status: 500, headers: NO_STORE })
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const limited = rateLimitedResponse(gate.uid, RATE_POLICY.adminNotificationMarkRead, NO_STORE)
  if (limited) return limited

  let body: { orderId?: unknown; resolution?: unknown; note?: unknown; operatorConfirmed?: unknown }
  try { body = await req.json() as typeof body } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400, headers: NO_STORE }) }
  const orderId = typeof body.orderId === 'string' ? body.orderId : ''
  if (!ORDER_ID.test(orderId)) return NextResponse.json({ error: 'A valid orderId is required.', code: 'INVALID_ORDER' }, { status: 400, headers: NO_STORE })
  if (!RESOLUTIONS.includes(body.resolution as Resolution)) {
    return NextResponse.json({ error: `resolution must be one of: ${RESOLUTIONS.join(', ')}.`, code: 'INVALID_RESOLUTION' }, { status: 400, headers: NO_STORE })
  }
  const resolution = body.resolution as Resolution
  if (body.note !== undefined && typeof body.note !== 'string') return NextResponse.json({ error: 'note must be text.', code: 'INVALID_NOTE' }, { status: 400, headers: NO_STORE })
  const note = typeof body.note === 'string' ? body.note.trim() : ''
  if (note.length > MAX_NOTE) return NextResponse.json({ error: `note must be at most ${MAX_NOTE} characters.`, code: 'INVALID_NOTE' }, { status: 400, headers: NO_STORE })
  if (resolution === 'resent_manually' && (body.operatorConfirmed !== true || note.length < MIN_ATTESTATION)) {
    return NextResponse.json({
      error: `A manual re-send must be attested: operatorConfirmed must be true and the note (at least ${MIN_ATTESTATION} characters) must say how it was re-sent outside RegisterDesk.`,
      code: 'ATTESTATION_REQUIRED',
    }, { status: 400, headers: NO_STORE })
  }

  const ref = adminDb.collection(PURCHASE_NOTIFICATIONS).doc(orderId)
  let reviewReason: string
  try {
    const r = await adminDb.runTransaction(async tx => {
      const s = await tx.get(ref)
      const review = (s.exists ? s.get('review') : null) as { state?: unknown; reason?: unknown } | null
      if (!s.exists || !review || typeof review !== 'object') return { kind: 'not_found' as const }
      if (review.state !== 'needs_review') return { kind: 'not_open' as const }
      tx.update(ref, {
        'review.state': 'resolved',
        'review.resolution': resolution,
        'review.note': note || null,
        'review.resolvedBy': gate.uid,
        'review.resolvedAt': FieldValue.serverTimestamp(),
        ...(resolution === 'resent_manually' ? { 'review.operatorConfirmed': true } : {}),
      })
      return { kind: 'resolved' as const, reason: typeof review.reason === 'string' ? review.reason : 'legacy_unknown' }
    })
    if (r.kind === 'not_found') return NextResponse.json({ error: 'No review for this order.', code: 'NOT_FOUND' }, { status: 404, headers: NO_STORE })
    if (r.kind === 'not_open') return NextResponse.json({ error: 'This review is already resolved.', code: 'ALREADY_RESOLVED' }, { status: 409, headers: NO_STORE })
    reviewReason = r.reason
  } catch (err) {
    captureError(err, { scope: 'admin.purchase_email_reviews.resolve', orderId })
    return NextResponse.json({ error: 'Could not record the resolution.' }, { status: 500, headers: NO_STORE })
  }

  // The resolution is committed; the audit entry follows (a failed audit write is itself recorded, never lost).
  const audited = await logAdminActionOrRecord({
    adminUid: gate.uid, actorRole: 'super_admin',
    action: 'purchase_email.review_resolved', entityType: 'purchase_notification', entityId: orderId,
    ...(note ? { reason: note } : {}),
    metadata: { resolution, reviewReason, operatorConfirmed: resolution === 'resent_manually' },
    correlation: { orderId },
  })
  return NextResponse.json({ ok: true, orderId, resolution, audited }, { headers: NO_STORE })
}
