// UCR-1 — the SERVER-SIDE Razorpay payout of an APPROVED unused-service refund. Server-only.
//
// Approval (lib/wallet/serviceRequests.ts decideServiceRequest) retires the units and fixes the approved NET amount and
// its attribution to the purchase lines behind it (gatewayAllocation). Paying it is a SEPARATE Super Admin action:
//
//   1. CLAIM (one transaction) — the request is approved (or payout_failed: a retry), its lines are grouped by the
//      ORIGINAL order they were bought on, and each order must be PAID through Razorpay (its own razorpayPaymentId).
//      The plan is written on the request — one entry per payment, a deterministic key — with status payout_initiated.
//      A request with no gateway payment for some line (e.g. a wallet-funded legacy order) is refused: use the manual
//      payout. Re-running resumes the SAME plan (never a second one).
//   2. PER ENTRY — first ADOPT: the payment's refund list is read and a refund carrying this entry's key is taken as
//      the entry's refund (a call whose response was lost is never repeated). If the list cannot be read, nothing is
//      called. Otherwise the payment is re-fetched and must be captured, INR, on the order's own Razorpay order, with
//      enough NOT-yet-refunded money left; only then `payments.refund(payment, { amount, notes: { key } })`. A
//      definitive gateway refusal fails the entry; an unknown outcome leaves it pending (the next run adopts it).
//      Every refund RegisterDesk issues is recorded at once in the gateway-refund records as an INTERNAL echo, so
//      the webhook and the LIC-1 reversal recorder never read it as an external refund.
//   3. FINALIZE (one transaction) — every entry processed ⇒ `processed` (refunded = Σ, the refund ids as reference);
//      any failed and none pending ⇒ `payout_failed` (units stay retired: the existing reversal / retry decides);
//      otherwise it stays payout_initiated until the gateway confirms (webhook refund.processed / .failed, or a re-run).
//
// Never completed before the gateway says `processed`. Never more than the approved amount, never more than a payment's
// un-refunded money. Idempotent per entry key. Audited (admin audit) and the organizer is notified once on completion.

import { FieldValue, type Transaction } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import { stageOutboxMessage, scheduleOutboxDelivery, istNow } from '@/lib/notifications/outbox'
import { serviceRequestDecisionNotice } from '@/lib/notifications/actionAlerts'
import { resolveRefundLink, recordGatewayRefund, type RefundObservation } from '@/lib/payments/gatewayRefunds'
import { LICENSE_ORDERS_COLLECTION } from '@/lib/licensing/schema'
import { SERVICE_REQUESTS_COLLECTION, DEDUCTION_SERVICES, type ServiceRefundGatewayEntry, type RequestableService } from './serviceRequestRules'

type Rec = Record<string, unknown>
const col = () => adminDb.collection(SERVICE_REQUESTS_COLLECTION)
const ID = /^[A-Za-z0-9_-]{1,128}$/

export class ServiceRefundGatewayError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}

interface Allocation { lineId: string; orderId: string; units: number; grossPaise: number; netPaise: number }
interface ReqFields {
  kind?: string; status?: string; service?: RequestableService; quantity?: number; organizerUid?: string
  sourceDraftId?: string; sourceName?: string; approvedAmountPaise?: number | null
  gatewayAllocation?: Allocation[]; gateway?: { attempt: number; entries: ServiceRefundGatewayEntry[] }
  payout?: { method?: string } | null; deduction?: unknown
}

export interface GatewayPayoutResult {
  status: string
  entries: ServiceRefundGatewayEntry[]
  /** entries whose gateway outcome is not known yet (a later run or the webhook completes them) */
  pending: number
}

// ─── 1. claim ──────────────────────────────────────────────────────────────────────────────────────
async function claim(adminUid: string, id: string, reason: string): Promise<ServiceRefundGatewayEntry[]> {
  const ref = col().doc(id)
  return adminDb.runTransaction(async txn => {
    const snap = await txn.get(ref)
    if (!snap.exists) throw new ServiceRefundGatewayError(404, 'REQUEST_NOT_FOUND', 'Request not found.')
    const r = snap.data() as ReqFields
    if (r.kind !== 'refund' || !r.service || !DEDUCTION_SERVICES.includes(r.service)) {
      throw new ServiceRefundGatewayError(409, 'NOT_GATEWAY_PAYABLE', 'Only WhatsApp, certificate and photo refunds can be paid through Razorpay here.')
    }
    // resume: the same plan, never a second one
    if (r.status === 'payout_initiated' && r.payout?.method === 'razorpay_refund' && r.gateway?.entries?.length) return r.gateway.entries
    const retry = r.status === 'payout_failed' && !!r.gateway?.entries?.length
    if (r.status !== 'approved' && !retry) {
      throw new ServiceRefundGatewayError(409, 'INVALID_STATE', `A refund request that is ${r.status} cannot be paid through Razorpay.`)
    }
    if (r.payout?.method === 'manual_bank' && r.status !== 'payout_failed') {
      throw new ServiceRefundGatewayError(409, 'PAYOUT_METHOD_MISMATCH', 'This payout was started as a bank transfer.')
    }
    const alloc = r.gatewayAllocation ?? []
    const approved = typeof r.approvedAmountPaise === 'number' ? r.approvedAmountPaise : 0
    if (!alloc.length || alloc.reduce((n, a) => n + a.netPaise, 0) !== approved || approved <= 0) {
      throw new ServiceRefundGatewayError(409, 'NO_ALLOCATION', 'This request has no verified allocation to the original purchases (approved before UCR-1, or inconsistent) — use the manual payout.')
    }
    const attempt = (r.gateway?.attempt ?? 0) + 1
    let entries: ServiceRefundGatewayEntry[]
    if (retry) {
      // keep processed entries; re-plan only the failed ones under a NEW key (a failed refund moved no money)
      entries = r.gateway!.entries.map((e, n) => e.status === 'failed'
        ? { ...e, key: `${id}_${n}_a${attempt}`, refundId: null, status: 'pending' as const, failure: null }
        : e)
    } else {
      // group the lines by the order they were bought on: one refund per original payment
      const byOrder = new Map<string, number>()
      for (const a of alloc) if (a.netPaise > 0) byOrder.set(a.orderId, (byOrder.get(a.orderId) ?? 0) + a.netPaise)
      const orderIds = [...byOrder.keys()]
      if (!orderIds.every(o => ID.test(o))) throw new ServiceRefundGatewayError(409, 'NO_ALLOCATION', 'An allocated purchase id is not valid.')
      const orders = await Promise.all(orderIds.map(o => txn.get(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(o))))
      entries = orders.map((o, n) => {
        const d = o.exists ? o.data() as Rec : null
        const paymentId = typeof d?.razorpayPaymentId === 'string' ? d.razorpayPaymentId : ''
        const rzp = typeof d?.razorpayOrderId === 'string' ? d.razorpayOrderId : ''
        if (!d || d.organizerUid !== r.organizerUid || !paymentId || !rzp || (d.status !== 'paid' && d.status !== 'refunded')) {
          throw new ServiceRefundGatewayError(409, 'NO_GATEWAY_PAYMENT', `Purchase ${o.id} has no captured Razorpay payment of this organizer — use the manual payout.`)
        }
        return { key: `${id}_${n}_a${attempt}`, orderId: o.id, paymentId, razorpayOrderId: rzp, amountPaise: byOrder.get(o.id)!, refundId: null, status: 'pending' as const, failure: null }
      })
    }
    stageAdminAudit(txn, {
      adminUid, actorRole: 'super_admin', action: 'wallet_service_request.payout_initiated', entityType: 'wallet_service_request', entityId: id, reason,
      metadata: { method: 'razorpay_refund', server: true, attempt, entries: entries.map(e => ({ orderId: e.orderId, paymentId: e.paymentId, amountPaise: e.amountPaise, key: e.key })) },
      before: { status: r.status },
    })
    txn.update(ref, {
      status: 'payout_initiated', payout: { method: 'razorpay_refund', reference: null, by: adminUid, at: FieldValue.serverTimestamp() },
      gateway: { attempt, entries }, gatewayPaymentIds: [...new Set(entries.map(e => e.paymentId))],
      history: FieldValue.arrayUnion({ at: new Date().toISOString(), by: adminUid, role: 'super_admin', action: 'payout_initiated',
        note: `${reason} (Razorpay refund issued by RegisterDesk · ${entries.length} payment(s) · attempt ${attempt})` }),
      updatedAt: FieldValue.serverTimestamp(),
    })
    return entries
  })
}

// ─── 2. one entry at the gateway ───────────────────────────────────────────────────────────────────
type Outcome = { refundId: string | null; status: 'pending' | 'processed' | 'failed'; failure: string | null }
const gatewayStatus = (s: unknown): 'pending' | 'processed' | 'failed' => s === 'processed' ? 'processed' : s === 'failed' ? 'failed' : 'pending'

async function payEntry(e: ServiceRefundGatewayEntry, requestId: string): Promise<Outcome> {
  const { razorpay } = await import('@/lib/razorpay/client')
  // ADOPT first: a refund already issued for this key (a lost response, a concurrent run) is never issued again
  let list: { items?: unknown } | null
  try { list = await razorpay.payments.fetchMultipleRefund(e.paymentId, { count: 100 }) as { items?: unknown } } catch { return { refundId: e.refundId, status: 'pending', failure: null } }
  const items = Array.isArray(list?.items) ? list!.items as Array<{ id?: unknown; status?: unknown; amount?: unknown; notes?: unknown }> : null
  if (!items) return { refundId: e.refundId, status: 'pending', failure: null }
  const mine = items.find(x => (x.notes as { serviceRefundKey?: unknown } | null)?.serviceRefundKey === e.key || (e.refundId && x.id === e.refundId))
  if (mine && typeof mine.id === 'string') return { refundId: mine.id, status: gatewayStatus(mine.status), failure: gatewayStatus(mine.status) === 'failed' ? 'gateway reported the refund failed' : null }
  if (e.refundId) return { refundId: e.refundId, status: 'pending', failure: null }      // issued, not listed yet

  // verify the ORIGINAL payment, then refund exactly this entry's amount
  let p: { status?: string; amount?: number; amount_refunded?: number; currency?: string; order_id?: string }
  try { p = await razorpay.payments.fetch(e.paymentId) as typeof p } catch { return { refundId: null, status: 'pending', failure: null } }
  if (p.order_id !== e.razorpayOrderId || p.currency !== 'INR' || (p.status !== 'captured' && p.status !== 'refunded')) {
    return { refundId: null, status: 'failed', failure: `payment not refundable (status ${String(p.status)}, order ${String(p.order_id)})` }
  }
  const left = Math.max(0, (p.amount ?? 0) - (p.amount_refunded ?? 0))
  if (left < e.amountPaise) return { refundId: null, status: 'failed', failure: `only ₹${(left / 100).toFixed(2)} of the payment is still refundable` }
  try {
    const rf = await razorpay.payments.refund(e.paymentId, { amount: e.amountPaise, notes: { serviceRefundKey: e.key, walletServiceRequestId: requestId } } as never) as { id?: unknown; status?: unknown }
    if (typeof rf?.id !== 'string') return { refundId: null, status: 'pending', failure: null }
    return { refundId: rf.id, status: gatewayStatus(rf.status), failure: null }
  } catch (err) {
    const code = (err as { error?: { code?: unknown }; statusCode?: unknown })
    // a definitive refusal (4xx BAD_REQUEST) created nothing; anything else is unknown — adopted on the next run
    if (code?.statusCode === 400 || code?.error?.code === 'BAD_REQUEST_ERROR') return { refundId: null, status: 'failed', failure: 'gateway refused the refund' }
    return { refundId: null, status: 'pending', failure: null }
  }
}

/** Every refund RegisterDesk issued is recorded at once as an INTERNAL echo (never an external refund / reversal). */
async function recordInternal(e: ServiceRefundGatewayEntry, o: Outcome): Promise<void> {
  if (!o.refundId) return
  const obs: RefundObservation = {
    refundId: o.refundId, paymentId: e.paymentId, amountPaise: e.amountPaise, currency: 'INR',
    status: o.status, eventType: o.status === 'processed' ? 'refund.processed' : o.status === 'failed' ? 'refund.failed' : 'refund.created',
    razorpayOrderId: e.razorpayOrderId, paymentMismatch: false, gatewayCreatedAtMs: null, failureReason: o.failure, source: 'reconciliation',
  }
  await recordGatewayRefund(obs, await resolveRefundLink(obs, { internalEcho: true }))
}

async function saveEntry(id: string, key: string, o: Outcome): Promise<void> {
  const ref = col().doc(id)
  await adminDb.runTransaction(async txn => {
    const s = await txn.get(ref)
    const r = s.data() as ReqFields | undefined
    if (!r?.gateway) return
    const entries = r.gateway.entries.map(x => {
      if (x.key !== key) return x
      // a status only moves forward; a known refund id is never replaced
      const status = x.status === 'processed' ? 'processed' : o.status
      return { ...x, refundId: x.refundId ?? o.refundId, status, failure: status === 'failed' ? (o.failure ?? x.failure) : null }
    })
    txn.update(ref, {
      gateway: { ...r.gateway, entries },
      ...(o.refundId ? { gatewayRefundIds: FieldValue.arrayUnion(o.refundId) } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    })
  })
}

// ─── 3. finalize ───────────────────────────────────────────────────────────────────────────────────
async function finalize(id: string, actor: string): Promise<GatewayPayoutResult> {
  const ref = col().doc(id)
  let noticeId: string | null = null
  const out = await adminDb.runTransaction(async txn => {
    noticeId = null
    const s = await txn.get(ref)
    const r = s.data() as ReqFields | undefined
    if (!r?.gateway) throw new ServiceRefundGatewayError(404, 'REQUEST_NOT_FOUND', 'Request not found.')
    const entries = r.gateway.entries
    const pending = entries.filter(e => e.status === 'pending').length
    if (r.status !== 'payout_initiated') return { status: r.status ?? 'unknown', entries, pending }
    const now = new Date().toISOString()
    if (entries.every(e => e.status === 'processed')) {
      const refunded = entries.reduce((n, e) => n + e.amountPaise, 0)
      const reference = entries.map(e => e.refundId).join(', ')
      txn.update(ref, {
        status: 'processed', refundedAmountPaise: refunded, externalReference: reference,
        processed: { by: actor, reason: 'Razorpay confirmed every refund', externalReference: reference, refundedAmountPaise: refunded, payoutMethod: 'razorpay_refund', at: FieldValue.serverTimestamp() },
        history: FieldValue.arrayUnion({ at: now, by: actor, role: 'super_admin', action: 'processed', note: `₹${(refunded / 100).toFixed(2)} refunded through Razorpay · ${reference}` }),
        updatedAt: FieldValue.serverTimestamp(),
      })
      stageAudit(txn, actor, id, r, 'wallet_service_request.processed', 'Razorpay confirmed every refund', { refundedAmountPaise: refunded, refundIds: entries.map(e => e.refundId), server: true })
      notify(txn, id, r, `₹${(refunded / 100).toFixed(2)} refunded to your original payment`, m => { noticeId = m })
      return { status: 'processed', entries, pending: 0 }
    }
    if (pending === 0 && entries.some(e => e.status === 'failed')) {
      const note = `Razorpay refund failed for ${entries.filter(e => e.status === 'failed').map(e => `${e.paymentId} (${e.failure ?? 'failed'})`).join('; ')}`
      txn.update(ref, {
        status: 'payout_failed',
        payoutFailures: FieldValue.arrayUnion({ at: now, by: actor, reason: note, source: 'gateway', gatewayRefundId: entries.find(e => e.status === 'failed')?.refundId ?? null }),
        history: FieldValue.arrayUnion({ at: now, by: actor, role: 'super_admin', action: 'payout_failed', note: `${note} (the units stay retired until a retry or a reversal)` }),
        updatedAt: FieldValue.serverTimestamp(),
      })
      stageAudit(txn, actor, id, r, 'wallet_service_request.payout_failed', note, { server: true, entries: entries.map(e => ({ paymentId: e.paymentId, status: e.status, refundId: e.refundId })) })
      return { status: 'payout_failed', entries, pending: 0 }
    }
    return { status: 'payout_initiated', entries, pending }
  })
  if (noticeId) scheduleOutboxDelivery(noticeId)
  return out
}

function stageAudit(txn: Transaction, actor: string, id: string, r: ReqFields, action: 'wallet_service_request.processed' | 'wallet_service_request.payout_failed', reason: string, extra: Rec) {
  stageAdminAudit(txn, {
    adminUid: actor, actorRole: actor === 'gateway' ? 'system' : 'super_admin', action, entityType: 'wallet_service_request', entityId: id, reason,
    metadata: { kind: r.kind, service: r.service, quantity: r.quantity, organizerUid: r.organizerUid, sourceDraftId: r.sourceDraftId, ...extra },
    before: { status: r.status },
  })
}
function notify(txn: Transaction, id: string, r: ReqFields, note: string, set: (id: string) => void) {
  const m = serviceRequestDecisionNotice({
    requestId: id, decision: 'processed', kind: 'refund', service: String(r.service), quantity: r.quantity ?? 0,
    eventName: r.sourceName ?? '', draftId: r.sourceDraftId ?? '', organizerUid: r.organizerUid ?? '', note, when: istNow(),
  })
  set(m.id)
  stageOutboxMessage(txn, m)
}

// ─── public ────────────────────────────────────────────────────────────────────────────────────────

/** Super Admin: pay (or resume / retry) an approved refund through Razorpay. */
export async function processServiceRefundAtGateway(args: { adminUid: string; id: string; reason: string }): Promise<GatewayPayoutResult> {
  if (!ID.test(args.id)) throw new ServiceRefundGatewayError(404, 'REQUEST_NOT_FOUND', 'Request not found.')
  const entries = await claim(args.adminUid, args.id, args.reason)
  for (const e of entries) {
    if (e.status === 'processed' || e.status === 'failed') continue
    const o = await payEntry(e, args.id)
    await recordInternal(e, o)
    await saveEntry(args.id, e.key, o)
  }
  return finalize(args.id, args.adminUid)
}

/**
 * The webhook: is this refund one RegisterDesk issued for a service-refund payout? Matched by its refund id, or — when
 * the callback beat our own record — by the SAME payment and amount on a still-pending entry. Returns the request id.
 */
export async function matchServiceRefundEcho(ev: { refundId: string; paymentId: string; amountPaise: number }): Promise<{ requestId: string; key: string } | null> {
  const q = await col().where('gatewayPaymentIds', 'array-contains', ev.paymentId).limit(20).get()
  for (const d of q.docs) {
    const g = (d.data() as ReqFields).gateway
    const hit = g?.entries.find(e => e.paymentId === ev.paymentId && e.amountPaise === ev.amountPaise
      && (e.refundId === ev.refundId || (e.refundId === null && e.status === 'pending')))
    if (hit) return { requestId: d.id, key: hit.key }
  }
  return null
}

/** The webhook: refund.processed / refund.failed for a matched entry ⇒ the entry moves, then the request is finalized. */
export async function applyServiceRefundGatewayEvent(m: { requestId: string; key: string }, ev: { refundId: string; status: 'processed' | 'failed'; failureReason: string | null }): Promise<GatewayPayoutResult> {
  await saveEntry(m.requestId, m.key, { refundId: ev.refundId, status: ev.status, failure: ev.status === 'failed' ? (ev.failureReason ?? 'gateway reported the refund failed') : null })
  return finalize(m.requestId, 'gateway')
}
