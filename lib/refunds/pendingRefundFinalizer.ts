// PL-A5 · P2-04 — FINALIZE a full refund whose outcome never reached RegisterDesk. Server-only.
//
// A full refund claim leaves the registration `refund_pending` until the signed `refund.processed` (or `refund.failed`)
// webhook arrives. If that delivery is lost — retries exhausted, endpoint misconfigured, an outage — the registration
// stayed `refund_pending` forever: the attendee's refund was never recorded as complete, the organizer's net never
// reversed, and the settlement held (P2-01) or reserved (P2-02) indefinitely. The P2.3 · WS3 recovery only REPORTS.
//
// This finalizer asks the GATEWAY — the authority on a refund's outcome — and, only when Razorpay's own refund record
// gives a terminal answer, applies it through the EXISTING webhook handler, unchanged, exactly as if the lost delivery
// had arrived (lib/refunds/refundRequestGateway.ts invokes an existing route handler in-process the same way):
//   • the refund and payment ENTITIES are Razorpay's own (read-only fetches), never reconstructed or assumed;
//   • the refund must be identified UNAMBIGUOUSLY for THIS claim — its id (claim / refund operation), else the refund
//     operation id Razorpay echoes in the refund's notes, else (legacy claims only) the single live refund of the
//     payment with exactly the claimed amount — and match the claim's payment and amount;
//   • `processed` → refund.processed (counted, finalized, reversed, hold closed — idempotent per refund id);
//     `failed` → refund.failed (recorded, flagged for review — nothing is retried); anything else → nothing.
// It never calls the refund API, never creates or retries a refund, never decides "no refund" (that stays the Super Admin
// conclusion workflow), and never touches a manual refund claim.
//
// Bounded: one equality query (≤ `limit` registrations), claims older than a grace period only, at most `maxLookups`
// gateway checks per run, each time-bounded, within `budgetMs`. Safe under concurrency: every downstream write is the
// webhook's own idempotent, transactional path.

import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { razorpay } from '@/lib/razorpay/client'
import { RAZORPAY_WEBHOOK_SECRET } from '@/lib/env'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { logAdminActionOrRecord } from '@/lib/admin/audit'
import { readOperations, REFUND_LIST_COUNT } from '@/lib/refunds/refundOperations'
import { REGISTRATION_REFUNDS_COLLECTION } from '@/lib/refunds/registrationRefunds'
import { resolveRegistrationOrderId } from '@/lib/registrations/paymentIdentifiers'

export const FINALIZER_GRACE_MS = 30 * 60 * 1000
export const FINALIZER_LOOKUP_TIMEOUT_MS = 8_000
export const FINALIZER_BUDGET_MS = 12_000

export interface GatewayRefundEntity { id?: unknown; amount?: unknown; status?: unknown; payment_id?: unknown; notes?: unknown; [k: string]: unknown }
export interface PendingClaim { paymentId: string; amountPaise: number; refundId: string | null; operationId: string | null }

export type RefundMatch =
  | { kind: 'match'; refund: GatewayRefundEntity & { id: string; status: string } }
  | { kind: 'none' }
  | { kind: 'ambiguous'; why: string }

/**
 * PURE — the ONE gateway refund that is this claim's, or none / ambiguous. Never guesses: by refund id, else by the
 * refund operation id in the refund's notes, else (no operation recorded — a legacy claim) the single live refund of
 * exactly the claimed amount. The match must also carry the claim's payment and amount.
 */
export function matchClaimedRefund(claim: PendingClaim, items: GatewayRefundEntity[]): RefundMatch {
  const valid = items.filter((r): r is GatewayRefundEntity & { id: string; status: string } => !!r && typeof r.id === 'string' && !!r.id && typeof r.status === 'string')
  let hits: typeof valid
  if (claim.refundId) hits = valid.filter(r => r.id === claim.refundId)
  else if (claim.operationId) hits = valid.filter(r => (r.notes as { refundOperationId?: unknown } | null | undefined)?.refundOperationId === claim.operationId)
  else {
    const live = valid.filter(r => r.status !== 'failed')
    if (live.length > 1) return { kind: 'ambiguous', why: 'several_live_refunds' }
    hits = live.filter(r => r.amount === claim.amountPaise)
  }
  if (hits.length === 0) return { kind: 'none' }
  if (hits.length > 1) return { kind: 'ambiguous', why: 'several_matching_refunds' }
  const r = hits[0]
  if (r.payment_id !== claim.paymentId) return { kind: 'ambiguous', why: 'payment_mismatch' }
  if (r.amount !== claim.amountPaise) return { kind: 'ambiguous', why: 'amount_mismatch' }
  return { kind: 'match', refund: r }
}

async function bounded<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), FINALIZER_LOOKUP_TIMEOUT_MS) })
    const v = await Promise.race([p, timeout])
    return v === 'timeout' ? { ok: false } : { ok: true, value: v as T }
  } catch {
    return { ok: false }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface FinalizerResult {
  scanned: number; candidates: number; checked: number
  processed: number; failed: number; stillPending: number; unmatched: number; ambiguous: number; unavailable: number; errors: number
}

const atMs = (v: unknown): number => {
  const t = v as { toMillis?: () => number } | null | undefined
  return typeof t?.toMillis === 'function' ? t.toMillis() : (typeof v === 'number' ? v : 0)
}

export async function finalizeStalledRefunds(opts: { limit?: number; maxLookups?: number; budgetMs?: number; nowMs?: number } = {}): Promise<FinalizerResult> {
  const limit = opts.limit ?? 100, maxLookups = opts.maxLookups ?? 6, now = opts.nowMs ?? Date.now()
  const deadline = Date.now() + (opts.budgetMs ?? FINALIZER_BUDGET_MS)
  const out: FinalizerResult = { scanned: 0, candidates: 0, checked: 0, processed: 0, failed: 0, stillPending: 0, unmatched: 0, ambiguous: 0, unavailable: 0, errors: 0 }
  const snap = await adminDb.collection('registrations').where('paymentStatus', '==', 'refund_pending').limit(limit).get()
  out.scanned = snap.size
  const candidates = snap.docs
    .map(d => ({ id: d.id, data: d.data() as Record<string, unknown> }))
    .filter(({ data }) => {
      const c = data.refundClaim as { paymentId?: unknown; amountPaise?: unknown; kind?: unknown; at?: unknown } | undefined
      // a MANUAL refund is repaid outside the gateway — never finalized from a gateway refund
      return !!c && c.kind !== 'manual' && typeof c.paymentId === 'string' && typeof c.amountPaise === 'number' && c.amountPaise > 0
        && !!resolveRegistrationOrderId(data) && atMs(c.at) > 0 && atMs(c.at) <= now - FINALIZER_GRACE_MS
    })
    .sort((a, b) => atMs((a.data.refundClaim as { at?: unknown }).at) - atMs((b.data.refundClaim as { at?: unknown }).at))   // oldest first
  out.candidates = candidates.length
  if (!candidates.length) return out

  const { POST: webhook } = await import('@/app/api/webhooks/razorpay/route')
  for (const { id: registrationId, data } of candidates.slice(0, maxLookups)) {
    if (Date.now() >= deadline) break
    out.checked++
    const c = data.refundClaim as { paymentId: string; amountPaise: number; refundId?: unknown; operationId?: unknown }
    const orderId = resolveRegistrationOrderId(data) as string
    try {
      const intent = (await adminDb.doc(`paymentIntents/${orderId}`).get()).data()
      const opId = typeof c.operationId === 'string' && c.operationId ? c.operationId : null
      const op = opId ? readOperations(intent?.refundOperations).find(o => o.operationId === opId) : undefined
      const claim: PendingClaim = {
        paymentId: c.paymentId, amountPaise: c.amountPaise, operationId: opId,
        refundId: typeof c.refundId === 'string' && c.refundId ? c.refundId : (op?.refundId ?? null),
      }
      const [listing, payment] = await Promise.all([
        bounded(razorpay.payments.fetchMultipleRefund(c.paymentId, { count: REFUND_LIST_COUNT }) as Promise<{ items?: unknown }>),
        bounded(razorpay.payments.fetch(c.paymentId) as unknown as Promise<Record<string, unknown>>),
      ])
      if (!listing.ok || !payment.ok || !Array.isArray(listing.value?.items) || !payment.value) { out.unavailable++; continue }
      const m = matchClaimedRefund(claim, listing.value.items as GatewayRefundEntity[])
      if (m.kind === 'none') { out.unmatched++; continue }
      if (m.kind === 'ambiguous') {
        out.ambiguous++
        captureFinancialError(new Error(`stalled refund not finalized: ${m.why}`), { scope: 'refundFinalizer.ambiguous', registrationId, orderId, why: m.why })
        continue
      }
      const status = m.refund.status
      if (status !== 'processed' && status !== 'failed') { out.stillPending++; continue }
      // a failure already recorded needs no second delivery (it stays for the Super Admin review)
      if (status === 'failed' && (await adminDb.collection(REGISTRATION_REFUNDS_COLLECTION).doc(m.refund.id).get()).get('status') === 'failed') { out.failed++; continue }
      if (payment.value.id !== c.paymentId || payment.value.order_id !== orderId) { out.ambiguous++; continue }

      // the lost delivery, rebuilt from the gateway's OWN entities and handed to the EXISTING webhook handler
      const body = JSON.stringify({
        entity: 'event', event: status === 'processed' ? 'refund.processed' : 'refund.failed', contains: ['refund', 'payment'],
        payload: { refund: { entity: m.refund }, payment: { entity: payment.value } }, created_at: Math.floor(now / 1000),
      })
      const sig = crypto.createHmac('sha256', RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex')
      const res = await webhook(new NextRequest('http://internal/api/webhooks/razorpay', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': `rd_refund_finalizer_${m.refund.id}_${status}` }, body,
      }))
      if (res.status >= 300) { out.errors++; continue }
      if (status === 'processed') out.processed++; else out.failed++
      await logAdminActionOrRecord({
        adminUid: 'system:refund_finalizer', actorRole: 'system', action: 'registration.refund_finalized_from_gateway',
        entityType: 'registration', entityId: registrationId, reason: `refund ${status} at the gateway; its webhook never arrived`,
        metadata: { refundId: m.refund.id, gatewayStatus: status, amountPaise: c.amountPaise, paymentId: c.paymentId, orderId, operationId: opId },
        correlation: { registrationId, refundId: m.refund.id, paymentId: c.paymentId, orderId },
      })
    } catch (err) {
      out.errors++
      captureFinancialError(err, { scope: 'refundFinalizer.failed', registrationId, orderId })
    }
  }
  console.log('[refund-finalizer]', JSON.stringify(out))
  return out
}
