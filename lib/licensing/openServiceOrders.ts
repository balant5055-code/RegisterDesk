// CERT-P1 · "is another OPEN order already selling this service for this event?" Server-only, transactional.
//
// Two kinds of order can sell prepaid units (WhatsApp, certificates, photos) for a live event:
//   • an ADD-ON order        (`add_…`) — the ledger's one slot, `pendingAddonOrderId`
//   • a CAPACITY-CHANGE order (`cap_…`) carrying service lines — the licence's latest `capacityOpSeq`
// Each kind already allows one open order of its own. These reads let the transaction that reserves ONE kind see the
// other, so two requests at the same moment can never leave two payable orders for the same service, and let the
// transaction that settles one close the other. A pending order for a DIFFERENT service never matches.

import type { Transaction } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { LICENSE_ORDERS_COLLECTION, capacityOrderDocId, isCapacityChangePurpose, type LicenseOrderDoc } from './schema'
import { SERVICE_KINDS, type ServiceKind } from './serviceAllowances'
import { millisOfTs } from './licenceOrderExpiry'
import type { ServiceLedgerDoc } from './serviceAllowanceLedger'

/** A capacity order without a Razorpay id counts as "starting" this long; after it no checkout was ever handed out. */
export const CAPACITY_ORDER_STARTING_WINDOW_MS = 10 * 60 * 1000

export const EARLIER_PAYMENT_APPLIED_MESSAGE =
  'Your earlier payment has been confirmed and added to this event. No new payment was started — check the updated totals before buying more.'

type Lines = readonly { service: string; quantity: number }[] | null | undefined
export type OpenServiceOrder = LicenseOrderDoc & { manualRefundHoldId?: unknown }

/** PURE — the services these lines buy. */
export const servicesBought = (items: Lines): ServiceKind[] =>
  SERVICE_KINDS.filter(k => (items ?? []).some(i => i.service === k && i.quantity > 0))

/** PURE — an unsettled, unheld order of this workspace that sells at least one of `services`. */
export function isOpenOrderSelling(o: Partial<OpenServiceOrder> | undefined, organizerUid: string, services: readonly ServiceKind[]): boolean {
  return !!o && o.status === 'created' && o.manualRefundHoldId == null && o.organizerUid === organizerUid
    && servicesBought(o.serviceItems).some(k => services.includes(k))
}

/** PURE — a capacity order whose Razorpay step failed long ago: no checkout exists, so nobody can pay it. */
export function isAbandonedCapacityOrder(o: Partial<OpenServiceOrder>, nowMs: number): boolean {
  if (o.razorpayOrderId || o.settlementMode === 'free_coupon') return false
  const created = millisOfTs(o.createdAt)
  return created !== null && nowMs - created >= CAPACITY_ORDER_STARTING_WINDOW_MS
}

const readOrder = async (txn: Transaction, id: string): Promise<OpenServiceOrder | undefined> => {
  const s = await txn.get(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(id))
  return s.exists ? { ...s.data(), orderId: s.id } as OpenServiceOrder : undefined
}

/** The open add-on order that sells any of `services`, from a ledger read in the same transaction. */
export async function txnOpenAddonSelling(
  txn: Transaction, ledger: ServiceLedgerDoc | undefined, organizerUid: string, services: readonly ServiceKind[],
): Promise<OpenServiceOrder | null> {
  if (!services.length || !ledger?.pendingAddonOrderId || ledger.organizerUid !== organizerUid) return null
  const o = await readOrder(txn, ledger.pendingAddonOrderId)
  return isOpenOrderSelling(o, organizerUid, services) ? o! : null
}

/** Another request is opening an add-on checkout for any of `services` right now (a claim without a list: assume so). */
export function addonClaimSells(ledger: ServiceLedgerDoc | undefined, services: readonly ServiceKind[], nowMs: number): boolean {
  const c = ledger?.addonCheckoutClaim
  return !!c && c.expiresAtMs > nowMs && services.length > 0 && (!c.services || c.services.some(k => services.includes(k)))
}

/** The open capacity order that sells any of `services`, from a licence read in the same transaction. */
export async function txnOpenCapacityOrderSelling(
  txn: Transaction, licence: Record<string, unknown> | undefined, slug: string, organizerUid: string, services: readonly ServiceKind[],
): Promise<OpenServiceOrder | null> {
  const seq = licence?.capacityOpSeq
  if (!services.length || typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return null
  const o = await readOrder(txn, capacityOrderDocId(slug, seq))
  return isOpenOrderSelling(o, organizerUid, services) && isCapacityChangePurpose(o!.purpose) && !isAbandonedCapacityOrder(o!, Date.now()) ? o! : null
}
