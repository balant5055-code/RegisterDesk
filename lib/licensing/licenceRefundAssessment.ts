// RD-SA-COMMERCE-P1 · what a Super Admin licence refund would do — PURE, no I/O.
//
// The licence refund returns the ACTIVATION order's full charged amount (the only refund amount the
// existing policy defines for this action). This module does not invent a partial-refund formula.
// It works out, from records that already exist, what that full refund would take back and whether
// it can be done safely:
//
//   capacity  — the activation order's own pricing snapshot says how many seats it CHARGED for
//               (`capacityChange.chargeableCapacity`). A refund returns that money, so those seats
//               come off the event's capacity — but never below the registrations already taken.
//   services  — the order's prepaid units still unused are retired (the existing rule, unchanged);
//               units already consumed cannot be taken back.
//
// When the full refund would return money for something already used — paid seats now holding
// registrations, or prepaid units already consumed — or when the records cannot say what the
// refund would take back, the refund is NOT executed: it needs a Super Admin decision (the policy
// has no amount for a partial refund). Those cases are returned as `conflicts`.

import { classifyOtherOrder, type OtherOrderFact, type OtherOrderEntry } from './licenceRefundOtherOrders'

export interface RefundServiceLine { purchased: number; consumed: number; carriedOut: number; refunded: number }

export interface LicenceRefundAssessmentInput {
  /** `eventLicenses/{slug}` — only `commercialModel` is read. */
  licence:          { commercialModel?: unknown }
  /** The activation order (`licenseOrders/lic_*`), or null when the licence has none. */
  order:            Record<string, unknown> | null
  orderId:          string | null
  organizerUid:     string
  /** `events/{slug}.totalCapacity` — null ⇒ uncapped (or no event). */
  eventCapacity:    number | null
  /** Registrations already taken (registrationCounters.totalCount). */
  sold:             number
  /** The allowance ledger, when one exists for the order's draft. */
  ledger: {
    organizerUid?:  unknown
    appliedOrders?: Record<string, unknown>
    refundedOrders?: Record<string, unknown>
    lines:          Record<string, RefundServiceLine>
  } | null
  /** Historical wallet-paid licence portion (walletTransactions/license_<draftId>), else 0. */
  walletChargePaise: number
  /**
   * Financial remediation P1 — units CARRIED INTO this event from another event that may still be
   * unused, per service (outstandingCarriedIn). A licence refund returns and retires only the order's
   * own units; carried-in ones would be left on an event whose licence is gone. Any > 0 needs review.
   */
  carriedInOutstanding?: Record<string, number>
  /**
   * Financial remediation Phase 7 — the event's OTHER orders (capacity changes, add-ons), and per service
   * kind the event's OWN purchased units still unused (from its canonical ledger). Whatever of those the
   * activation order does not retire belongs to another order.
   */
  otherOrders?: OtherOrderFact[]
  ownUnusedByKind?: Record<string, number>
  /**
   * Financial remediation Phase 8 — set when the event's delivered-photo history cannot establish the
   * photo units used (history predates the record, or the records disagree). Never read as "unused".
   */
  photoHistoryProblem?: string | null
}

export type LicenceRefundConflictCode =
  | 'SEATS_IN_USE'
  | 'SERVICE_UNITS_CONSUMED'
  | 'ACTIVATION_RECORD_MISSING'
  | 'UNCAPPED_EVENT'
  | 'LEGACY_LICENCE_IN_USE'
  | 'CARRIED_IN_UNITS_OUTSTANDING'
  | 'OTHER_PAID_ORDERS_OUTSTANDING'
  | 'PHOTO_HISTORY_UNVERIFIED'

export interface LicenceRefundConflict { code: LicenceRefundConflictCode; message: string }

export interface LicenceRefundAssessment {
  gatewayRefundPaise: number
  walletCreditPaise:  number
  totalRefundPaise:   number
  /** Seats the activation order charged for; null when the order's snapshot cannot say. */
  paidSeats:          number | null
  sold:               number
  capacityBefore:     number | null
  capacityAfter:      number | null
  capacityChange:     boolean
  services:           Array<{ service: string; bought: number; retirable: number; consumed: number }>
  conflicts:          LicenceRefundConflict[]
  /** Phase 7 — every other order of the event with its state (empty when none was assessed). */
  otherOrders:        OtherOrderEntry[]
}

const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)

/**
 * Pure. Carried-in units of one ledger line still usable — exactly what a licence refund would leave
 * stranded. It uses the same reading as the existing retire rule (`retirable` above): use, carry-out
 * and refunds count against the event's OWN purchase first, and the refund retires only own units
 * still unused. Whatever remains beyond those is carried-in. For media, `consumed` is the stored-photo count.
 */
export function outstandingCarriedIn(l: { purchased: number; carriedIn: number; consumed: number; carriedOut: number; refunded: number }): number {
  const carriedIn = int(l.carriedIn)
  if (carriedIn === 0) return 0
  const taken = int(l.consumed) + int(l.carriedOut) + int(l.refunded)
  const remaining = Math.max(0, int(l.purchased) + carriedIn - taken)
  const ownUnused = Math.max(0, int(l.purchased) - taken)
  return Math.min(carriedIn, Math.max(0, remaining - ownUnused))
}

export function assessLicenceRefund(input: LicenceRefundAssessmentInput): LicenceRefundAssessment {
  const o = input.order
  const sold = Math.max(0, Math.floor(input.sold))
  const orderStatus = o?.status
  const gatewayRefundPaise =
    o && typeof o.razorpayPaymentId === 'string' && o.razorpayPaymentId && orderStatus !== 'refunded' && orderStatus !== 'refunding'
      ? int(o.amountPaise) : 0
  const walletCreditPaise = int(input.walletChargePaise)
  const totalRefundPaise = gatewayRefundPaise + walletCreditPaise
  const movesMoney = totalRefundPaise > 0
  const conflicts: LicenceRefundConflict[] = []

  // ── Capacity ──
  const capacityModel = input.licence.commercialModel === 'capacity'
  const snap = o?.capacityChange as { operation?: unknown; chargeableCapacity?: unknown } | undefined
  const paidSeats = capacityModel && o?.commercialModel === 'capacity' && snap?.operation === 'activation'
    && typeof snap.chargeableCapacity === 'number' && Number.isInteger(snap.chargeableCapacity) && snap.chargeableCapacity >= 0
    ? snap.chargeableCapacity : null
  const capacityBefore = typeof input.eventCapacity === 'number' && Number.isFinite(input.eventCapacity) ? input.eventCapacity : null

  let capacityAfter = capacityBefore
  if (paidSeats !== null && paidSeats > 0 && capacityBefore !== null) {
    const target = Math.max(0, capacityBefore - paidSeats)
    capacityAfter = Math.max(sold, target)          // never below registrations already taken
    if (movesMoney && sold > target) {
      conflicts.push({ code: 'SEATS_IN_USE', message: `${sold.toLocaleString('en-IN')} registrations are taken, but removing the ${paidSeats.toLocaleString('en-IN')} refunded seats leaves ${target.toLocaleString('en-IN')}. Some refunded seats are already in use.` })
    }
  }
  // When the refunded seats cannot be worked out, capacity is left unchanged (the refunded licence
  // blocks new registrations anyway). That is only a conflict once registrations exist — they may be
  // sitting in the seats whose money this refund returns.
  if (movesMoney && capacityModel && sold > 0) {
    if (paidSeats === null && o) conflicts.push({ code: 'ACTIVATION_RECORD_MISSING', message: `The activation order has no capacity pricing record, so it cannot be told whether the ${sold.toLocaleString('en-IN')} registrations already taken use the seats this refund pays back.` })
    if (paidSeats !== null && paidSeats > 0 && capacityBefore === null) conflicts.push({ code: 'UNCAPPED_EVENT', message: `The event has no capacity limit and ${sold.toLocaleString('en-IN')} registrations are taken, so the refunded seats cannot be separated from the ones in use.` })
  }
  if (movesMoney && !capacityModel && sold > 0) {
    conflicts.push({ code: 'LEGACY_LICENCE_IN_USE', message: `This is a tier-priced licence with ${sold.toLocaleString('en-IN')} registrations already taken; a full refund would return money for capacity already used.` })
  }

  // ── Prepaid service units on the activation order (the existing retire-unused rule) ──
  const items = Array.isArray(o?.serviceItems) ? o!.serviceItems as Array<{ service?: unknown; quantity?: unknown }> : []
  const ledger = input.ledger
  const ledgerApplies = !!(ledger && input.orderId && ledger.appliedOrders?.[input.orderId]
    && !ledger.refundedOrders?.[input.orderId] && ledger.organizerUid === input.organizerUid)
  const services: LicenceRefundAssessment['services'] = []
  const kinds = [...new Set(items.map(i => i.service).filter((s): s is string => typeof s === 'string'))]
  for (const k of kinds) {
    const bought = items.filter(i => i.service === k).reduce((a, i) => a + int(i.quantity), 0)
    if (bought === 0) continue
    let retirable = 0
    if (ledgerApplies) {
      const l = ledger!.lines[k] ?? { purchased: 0, consumed: 0, carriedOut: 0, refunded: 0 }
      retirable = Math.min(bought, Math.max(0, l.purchased - l.consumed - l.carriedOut - l.refunded))
    }
    const consumed = ledgerApplies ? bought - retirable : 0
    services.push({ service: k, bought, retirable, consumed })
    if (movesMoney && consumed > 0) {
      conflicts.push({ code: 'SERVICE_UNITS_CONSUMED', message: `${consumed.toLocaleString('en-IN')} of the ${bought.toLocaleString('en-IN')} prepaid ${k} units on this order are already used and cannot be taken back.` })
    }
  }

  // ── Carried-in credits (Financial remediation P1) — never silently stranded ──
  // Whether or not money moves, the refund ends the licence: units carried in from another event
  // would stay on an event that can no longer use them. Nothing is refunded, destroyed or moved here
  // — a Super Admin decides first.
  for (const [k, units] of Object.entries(input.carriedInOutstanding ?? {})) {
    if (int(units) > 0) {
      conflicts.push({ code: 'CARRIED_IN_UNITS_OUTSTANDING', message: `${int(units).toLocaleString('en-IN')} ${k} unit(s) carried in from another event may still be unused. A licence refund neither refunds nor retires them, so they would be stranded on this event — decide what happens to them first.` })
    }
  }

  // ── Other paid orders (Financial remediation Phase 7) — never refunded, retired or moved here ──
  // The units the activation order retires come off the event's own unused units; anything left over
  // belongs to another order. A blocking state refuses the refund for a Super Admin decision.
  const leftover: Record<string, number> = {}
  for (const [k, unused] of Object.entries(input.ownUnusedByKind ?? {})) {
    const retired = services.find(s => s.service === k)?.retirable ?? 0
    leftover[k] = Math.max(0, int(unused) - retired)
  }
  const otherOrders = (input.otherOrders ?? []).map(f => classifyOtherOrder(f, leftover))
  const blocking = otherOrders.filter(o => o.blocking)
  if (blocking.length) {
    conflicts.push({ code: 'OTHER_PAID_ORDERS_OUTSTANDING', message: `${blocking.length} other order(s) of this event are not resolved: ${blocking.map(o => `${o.orderId} (${o.state})`).join(', ')}. A licence refund returns only the activation order — resolve each first.` })
  }

  // ── Delivered photos (Financial remediation Phase 8) — unknown history is never unused ──
  if (input.photoHistoryProblem) {
    conflicts.push({ code: 'PHOTO_HISTORY_UNVERIFIED', message: `The photo units used on this event cannot be established: ${input.photoHistoryProblem} A Super Admin must review the photo history before any photo unit is refunded or retired.` })
  }

  return {
    gatewayRefundPaise, walletCreditPaise, totalRefundPaise, paidSeats, sold,
    capacityBefore, capacityAfter,
    capacityChange: capacityBefore !== null && capacityAfter !== null && capacityAfter < capacityBefore,
    services, conflicts, otherOrders,
  }
}
