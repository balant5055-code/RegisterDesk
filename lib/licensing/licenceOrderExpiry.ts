// OP-A3 · LIC-8 — abandoned licence-family checkouts expire. Server-only.
//
// POLICY (approved 2026-11-10): a licence activation (`lic_`), capacity-change (`cap_`) or service add-on (`add_`)
// checkout is payable for 30 MINUTES from its server-written `createdAt` — the same window the badge checkout already
// uses (BADGE_ORDER_TTL_MS) and the recovery sweep's settle grace (SETTLE_GRACE_MS). Before this, an abandoned order
// stayed `created` — and its Razorpay order payable at the stored price — forever. Badge orders keep their own expiry
// (printBadgePurchase); ₹0 orders (no Razorpay order) and orders whose Razorpay step never completed are not checkouts
// and are left to their existing handling.
//
// HOW AN ORDER EXPIRES — it is SUPERSEDED, the existing terminal state every settlement path already handles
// (`status: 'failed', failReason: 'superseded'`, here with `supersededBy: 'expiry'` + `expiredAt` as the audit
// record). So a payment that still lands on an expired order (Razorpay cannot close an order) is found by the webhook,
// the browser confirm and the sweeps exactly like a payment on a replaced checkout: HELD for a Super Admin decision
// (holdSupersededPayment → failedRefunds), never granted, never refunded automatically. A `lic_` order is archived to
// `lic_{draftId}__sup_{razorpayOrderId}` and the singleton cleared — the same shape publish (H4) and purchase (F2A) write.
//
// SAFETY — expiry never touches money that may exist: an order is expired only after an AFFIRMATIVE gateway answer that
// nothing on its Razorpay order is captured or authorised (an unknown answer expires nothing), and only by a transaction
// that re-reads it still `created`, unheld, unpaid and on the same Razorpay order (a settlement that committed first
// wins; one that commits second finds a superseded order and holds the payment). Nothing is reserved at checkout, so
// no coupon, capacity or unit is released or consumed. Repeated or concurrent runs converge: the transaction is
// conditional, so a second worker finds the order already superseded and writes nothing.
//
// The authoritative clock is the server: `createdAt` (serverTimestamp) against the sweep's `nowMs`. Never the browser.

import { FieldPath, FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { LICENSE_ORDERS_COLLECTION, isCapacityChangePurpose } from './schema'
import { supersededActivationOrderId, RAZORPAY_ORDER_ID_RE } from './manualRefundHold'
import { ledgerRef } from './serviceAllowanceLedger'

/** A licence-family checkout is payable this long from its server `createdAt`. */
export const LICENCE_CHECKOUT_TTL_MS = 30 * 60_000
/** An existing checkout is handed out again only while at least this much of its window remains (badge precedent). */
export const LICENCE_CHECKOUT_REUSE_MARGIN_MS = 5 * 60_000
export const LICENCE_ORDER_EXPIRY_STATE_PATH = 'system/licenceOrderExpiry'
const PAGE = 100
const MAX_PAGES = 5
const MAX_LOOKUPS = 25
const LOOKUP_TIMEOUT_MS = 8_000
const ENTRIES_MAX = 50

export function millisOfTs(v: unknown): number | null {
  if (v instanceof Timestamp) return v.toMillis()
  if (v && typeof (v as { toMillis?: unknown }).toMillis === 'function') return (v as { toMillis: () => number }).toMillis()
  if (v instanceof Date) return v.getTime()
  return null
}

/** PURE — may an existing `created` checkout still be handed out? (unknown age ⇒ no: replace it after the capture check) */
export function isLicenceCheckoutReusable(createdAt: unknown, nowMs: number): boolean {
  const c = millisOfTs(createdAt)
  return c !== null && nowMs < c + LICENCE_CHECKOUT_TTL_MS - LICENCE_CHECKOUT_REUSE_MARGIN_MS
}

type Kind = 'activation' | 'capacity' | 'addon'
/** PURE — the expiry kind of an order, or null when this expiry does not own it. */
export function expiryKindOf(orderId: string, o: Record<string, unknown>): Kind | null {
  if (o.purpose === 'print_badges') return null                                   // its own expiry
  if (orderId.startsWith('lic_') && !orderId.includes('__sup_') && o.purpose === 'purchase') return 'activation'
  if (orderId.startsWith('cap_') && isCapacityChangePurpose(o.purpose)) return 'capacity'
  if (orderId.startsWith('add_') && o.purpose === 'addon') return 'addon'
  return null
}

/** PURE — is this order an abandoned checkout due to expire at `nowMs`? */
export function isExpirableCheckout(orderId: string, o: Record<string, unknown>, nowMs: number): boolean {
  const created = millisOfTs(o.createdAt)
  return expiryKindOf(orderId, o) !== null && o.status === 'created' && o.manualRefundHoldId == null
    && !(typeof o.razorpayPaymentId === 'string' && o.razorpayPaymentId)
    && typeof o.razorpayOrderId === 'string' && RAZORPAY_ORDER_ID_RE.test(o.razorpayOrderId)
    && typeof o.razorpayAmountPaise === 'number' && o.razorpayAmountPaise > 0
    && created !== null && nowMs >= created + LICENCE_CHECKOUT_TTL_MS
}

/** Any money on the Razorpay order at all (captured or authorised, any amount) ⇒ never expired. */
async function gatewayState(razorpayOrderId: string): Promise<'none' | 'captured' | 'authorized' | 'unknown'> {
  try {
    // Loaded here, not at module load: capacityChange / draftCommerce import this module, and the client needs gateway env.
    const { razorpay } = await import('@/lib/razorpay/client')
    const res = await Promise.race([
      razorpay.orders.fetchPayments(razorpayOrderId) as Promise<{ items?: unknown } | null>,
      new Promise<'timeout'>(r => setTimeout(() => r('timeout'), LOOKUP_TIMEOUT_MS)),
    ])
    if (res === 'timeout' || !res || !Array.isArray(res.items)) return 'unknown'
    const items = res.items as Array<{ status?: unknown } | null>
    if (items.some(p => p?.status === 'captured')) return 'captured'
    if (items.some(p => p?.status === 'authorized')) return 'authorized'
    return 'none'
  } catch { return 'unknown' }
}

export type ExpiryOutcome = 'expired' | 'would_expire' | 'captured' | 'authorized' | 'unknown' | 'changed'

/** The conditional expiry write. True when THIS call expired the order (false: it changed, or was already expired). */
export async function expireLicenceCheckout(orderId: string, razorpayOrderId: string, nowMs: number): Promise<boolean> {
  const ref = adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(orderId)
  return adminDb.runTransaction(async txn => {
    const snap = await txn.get(ref)
    const o = snap.exists ? snap.data() as Record<string, unknown> : undefined
    if (!o || !isExpirableCheckout(orderId, o, nowMs) || o.razorpayOrderId !== razorpayOrderId) return false
    const kind = expiryKindOf(orderId, o)!
    const draftId = String(o.eventId ?? '')
    const archiveRef = kind === 'activation' ? ref.parent.doc(supersededActivationOrderId(draftId, razorpayOrderId)) : null
    const archiveSnap = archiveRef ? await txn.get(archiveRef) : null
    const lRef = kind === 'addon' && draftId ? ledgerRef(draftId) : null
    const lSnap = lRef ? await txn.get(lRef) : null
    const stamp = { supersededBy: 'expiry', supersededAt: FieldValue.serverTimestamp(), expiredAt: FieldValue.serverTimestamp(),
      expiry: { ttlMs: LICENCE_CHECKOUT_TTL_MS, decidedAtMs: nowMs, gateway: 'none' }, updatedAt: FieldValue.serverTimestamp() }
    if (kind === 'activation') {
      // The singleton is cleared and its Razorpay order archived (H4 / F2A shape) so a late capture finds the archive.
      if (!archiveSnap?.exists) txn.create(archiveRef!, { ...o, orderId: archiveRef!.id, status: 'failed', failReason: 'superseded', supersededFrom: orderId, ...stamp })
      txn.update(ref, { status: 'failed', failReason: 'superseded', razorpayOrderId: null, ...stamp })
    } else {
      txn.set(ref, { status: 'failed', failReason: 'superseded', ...stamp }, { merge: true })
      if (lRef && lSnap?.exists && lSnap.get('pendingAddonOrderId') === orderId) txn.set(lRef, { pendingAddonOrderId: null, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    }
    return true
  })
}

export interface LicenceExpiryReport {
  mode: 'report' | 'enforce'
  scanned: number; due: number; expired: number; wouldExpire: number
  kept: { captured: number; authorized: number; unknown: number }; changed: number
  lookups: number; complete: boolean
  entries: Array<{ orderId: string; outcome: ExpiryOutcome }>
}

/**
 * One bounded run: pages `status == 'created'` licence orders by document id (no composite index, a persisted cursor
 * so successive runs cover the whole set), at most MAX_PAGES × PAGE reads and MAX_LOOKUPS gateway lookups. Report
 * mode decides and reports only; enforce mode expires. Safe to run repeatedly and concurrently.
 */
export async function expireAbandonedLicenceOrders(opts: {
  mode: 'report' | 'enforce'; nowMs?: number; maxLookups?: number; statePath?: string; scope?: { organizerUid: string }
  /** Wall-clock deadline (Date.now()): no new gateway lookup is started after it. */
  deadlineAtMs?: number
}): Promise<LicenceExpiryReport> {
  const nowMs = opts.nowMs ?? Date.now()
  const statePath = opts.statePath ?? LICENCE_ORDER_EXPIRY_STATE_PATH
  const maxLookups = Math.max(0, Math.min(opts.maxLookups ?? MAX_LOOKUPS, MAX_LOOKUPS))
  const r: LicenceExpiryReport = { mode: opts.mode, scanned: 0, due: 0, expired: 0, wouldExpire: 0, kept: { captured: 0, authorized: 0, unknown: 0 }, changed: 0, lookups: 0, complete: false, entries: [] }
  const note = (orderId: string, outcome: ExpiryOutcome) => { if (r.entries.length < ENTRIES_MAX) r.entries.push({ orderId, outcome }) }
  const stateRef = adminDb.doc(statePath)
  let cursor = ((await stateRef.get()).get('cursor') as string | undefined) ?? null
  let base = adminDb.collection(LICENSE_ORDERS_COLLECTION).where('status', '==', 'created')
  if (opts.scope?.organizerUid) base = base.where('organizerUid', '==', opts.scope.organizerUid)
  let deferred = false
  for (let page = 0; page < MAX_PAGES && !deferred; page++) {
    let q = base.orderBy(FieldPath.documentId()).limit(PAGE)
    if (cursor) q = q.startAfter(cursor)
    const snap = await q.get()
    for (const d of snap.docs) {
      const o = d.data() as Record<string, unknown>
      const due = isExpirableCheckout(d.id, o, nowMs)
      // Out of lookups: stop BEFORE this order — the cursor stays on the last one fully handled, so the next run starts here.
      if (due && (r.lookups >= maxLookups || (opts.deadlineAtMs !== undefined && Date.now() >= opts.deadlineAtMs))) { deferred = true; break }
      r.scanned++
      cursor = d.id
      if (!due) continue
      r.due++
      r.lookups++
      const g = await gatewayState(String(o.razorpayOrderId))
      if (g !== 'none') { r.kept[g]++; note(d.id, g); continue }   // money may exist: the webhook / sweeps own it
      if (opts.mode === 'report') { r.wouldExpire++; note(d.id, 'would_expire'); continue }
      if (await expireLicenceCheckout(d.id, String(o.razorpayOrderId), nowMs)) { r.expired++; note(d.id, 'expired') }
      else { r.changed++; note(d.id, 'changed') }
    }
    if (!deferred && snap.size < PAGE) { cursor = null; r.complete = true; break }
  }
  await stateRef.set({ cursor, lastRunAtMs: nowMs, lastRun: { mode: r.mode, scanned: r.scanned, due: r.due, expired: r.expired, wouldExpire: r.wouldExpire, kept: r.kept, changed: r.changed, complete: r.complete } }, { merge: true })
  return r
}
