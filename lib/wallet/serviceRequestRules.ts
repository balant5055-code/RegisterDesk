// lib/wallet/serviceRequestRules.ts
// RD-WALLET-REQ — the event-wise Wallet: each prepaid service's state, organizer REFUND and
// CARRY-FORWARD requests for unused units of a closed event, and the PURE rules the server, the
// organizer Wallet and the Super Admin console share. Client-safe: no Firebase, no network, no React.
//
// ═══ POLICY, AS IMPLEMENTED ══════════════════════════════════════════════════════════════════════
// D6 (approved 2026-10-01) + the event-wise Wallet decisions (2026-10-02):
//   • closed / archived / cancelled events only (lifecycle, never dates);
//   • ONLY UNUSED units are refundable — never used, already refunded or already carried units;
//   • a REFUND request must be submitted within 24 HOURS of the event's closure instant
//     (eventClosedAtMs) — changed from 30 days on 2026-10-06. Submitted before closure + 24 h ⇒ in
//     time; at or after it ⇒ REFUND_WINDOW_CLOSED. Checked at SUBMISSION only. An unrecorded closure
//     fails closed (review);
//   • the refund CAP is the verified value of exactly those unused units, from the actual paid
//     purchase lines (incl. GST), minus anything already approved — valueUnits below;
//   • coupons (Option A): a licence coupon discounts the ACTIVATION FEE only; service lines are
//     charged at full price, so their verified line totals are used as-is, never re-allocated.
//     RD-COUPON-COMBINED — a version-2 (combined-coupon) order's service lines are valued at their
//     stored NET line totals (after the discount, incl. GST), exactly (PurchaseLot.exact);
//   • the Super Admin approves an amount ≤ the cap re-derived at decision time, with a reason;
//     approval never moves money; "processed" needs the external refund reference;
//   • carry-forward: Super Admin approval, to an open event of the same organizer, units only.
// UCR-1 (approved 2026-11-10):
//   • a REFUND needs a MANUAL closure — completed / cancelled / archived by the organizer. An event cancelled
//     AUTOMATICALLY because its review deadline passed (reviewClosure.source 'deadline_expired') is not one until
//     the organizer archives it; that automatic cancellation never starts the 24-hour window;
//   • a 2% deduction (REFUND_DEDUCTION_PERCENT) on refunds of WhatsApp, certificate and photo units submitted from
//     2026-11-10 — computed ONCE on the request's gross amount, frozen on the request (gross / deduction / net), and
//     the approval limit is the net. Registration-capacity refunds, ID badges and earlier requests are unchanged;
//   • an approved refund may be PAID by a server-side Razorpay refund against each original captured payment
//     (lib/wallet/serviceRefundGateway.ts) — the existing manual payout stays available.
//
// Services:
//   whatsapp, certificates — ledger counters (purchased / consumed), reconciled against paid order
//                            lines and usage records. Refund + carry-forward.
//   media (event photos)   — purchased units ARE the event's photo capacity (RD-PHOTO-01: no free
//                            base); used = every photo the event currently holds (stored or
//                            uploading). baseCapAtPurchase is no longer read. Refund + carry-forward.
//                            (Organizer-wide media CREDITS are a different, RETIRED entitlement —
//                            never refunded here.)
//   registrations          — capacity-priced events only: paid capacity units above the free
//                            allowance; used = registrations above the free allowance. Refund ONLY
//                            (decided 2026-10-02): approval lowers the event's enforced capacity.
//                            Never carried forward.
//
// VALUATION (valueUnits): units of a service are ordered oldest purchase line → newest. Usage
// consumes from the OLDEST end (first in, first out); units that left the event (refunds,
// carry-forwards, capacity reductions) leave from the NEWEST end. The unused units are what is left
// in between, so each is valued at the price of the line it came from — never an average. Each line
// contributes floor(units × lineTotal ÷ lineQuantity), so partial refunds of one line can never add
// up to more than that line's total.

import type { EventLifecycleStatus } from '@/types/events'

export const SERVICE_REQUESTS_COLLECTION = 'walletServiceRequests'

export type ServiceRequestKind = 'refund' | 'carry_forward'
export const SERVICE_REQUEST_KINDS: readonly ServiceRequestKind[] = ['refund', 'carry_forward']
export type ServiceRequestStatus = 'submitted' | 'approved' | 'rejected' | 'processed'
  // Financial remediation Phase 6 (P2-4) — a refund's payout is tracked after approval, and an approval
  // whose payout failed can be REVERSED (the retired units / capacity restored, exactly once):
  //   payout_initiated — the payout was started (method + reference recorded); money may be in flight
  //   payout_failed    — the payout failed (recorded); the units stay retired until a decision
  //   review_required  — a reversal was refused because restoring was not provably safe: held for review
  //   reversed         — the approval was reversed: the exact units / capacity restored; no money moved
  | 'payout_initiated' | 'payout_failed' | 'review_required' | 'reversed'
export const SERVICE_REQUEST_STATUSES: readonly ServiceRequestStatus[] = ['submitted', 'approved', 'rejected', 'processed', 'payout_initiated', 'payout_failed', 'review_required', 'reversed']
/**
 * Phase 6 — the refund statuses in which the approved units / capacity are RETIRED and the approved money
 * is committed (a payout pending, in flight, failed or under review, or done). Every count of "refunded
 * units" and every licence-refund guard uses this set; `reversed` and `rejected` are not in it.
 */
export const REFUND_UNITS_RETIRED_STATUSES: readonly ServiceRequestStatus[] = ['approved', 'payout_initiated', 'payout_failed', 'review_required', 'processed']
export const unitsRetiredStatus = (s: unknown): boolean => (REFUND_UNITS_RETIRED_STATUSES as readonly unknown[]).includes(s)

/** Every event service the Wallet shows, in display order. */
// RD-PRINT-BILL-P4 — 'print_badges': prepaid ID-badge units (bought only through a badge purchase
// order; never in the generic add-on selection — SERVICE_KINDS is unchanged).
export type RequestableService = 'registrations' | 'whatsapp' | 'certificates' | 'media' | 'print_badges'
export const REQUESTABLE_SERVICES: readonly RequestableService[] = ['registrations', 'whatsapp', 'certificates', 'media', 'print_badges']
/** Services whose units can be carried to another event (capacity cannot — decided 2026-10-02). */
export const CARRYABLE_SERVICES: readonly RequestableService[] = ['whatsapp', 'certificates', 'media', 'print_badges']
/** The allowance-ledger services (eventServiceAllowances lines). */
export type LedgerService = Exclude<RequestableService, 'registrations'>
export const isLedgerService = (s: RequestableService): s is LedgerService => s !== 'registrations'

export const isRequestableService = (v: unknown): v is RequestableService =>
  typeof v === 'string' && (REQUESTABLE_SERVICES as readonly string[]).includes(v)
export const isServiceRequestKind = (v: unknown): v is ServiceRequestKind =>
  typeof v === 'string' && (SERVICE_REQUEST_KINDS as readonly string[]).includes(v)
export const isServiceRequestStatus = (v: unknown): v is ServiceRequestStatus =>
  typeof v === 'string' && (SERVICE_REQUEST_STATUSES as readonly string[]).includes(v)

// ── the event must be CLOSED by the organizer's own lifecycle action ──────────────────────────────
const CLOSED: readonly EventLifecycleStatus[] = ['completed', 'archived', 'cancelled']
export const isClosedLifecycle = (l: EventLifecycleStatus) => CLOSED.includes(l)

// ── service state (built by the server from verified records) ───────────────────────────────────
/** One paid purchase line: an order's service line, or a capacity order's paid units. */
export interface PurchaseLot {
  orderId: string; at: number; quantity: number; totalPaise: number
  /**
   * RD-COUPON-COMBINED — a lot from a version-2 (combined-coupon) order: `totalPaise` is the line's stored NET total
   * (after the discount, incl. GST) and its units are valued EXACTLY (F(n) = ⌊n × total ÷ quantity⌋, parts telescope),
   * so repeated partial refunds of the lot sum to its net total to the paisa and never exceed it. Absent on every
   * version-1 lot, whose valuation is unchanged.
   */
  exact?: boolean
}

export type StateProblemCode =
  | 'LEDGER_UNRECONCILED'          // counters disagree with paid orders / usage records
  | 'USAGE_UNVERIFIABLE'           // usage could not be read right now
  | 'HISTORICAL_DATA_UNAVAILABLE'  // the records needed to value / measure these units do not exist
  | 'CAPACITY_TERMS_CHANGED'       // capacity orders were priced under different free allowances
  // Financial remediation Phase 8 — the event's delivered-photo history cannot establish the used units
  | 'PHOTO_HISTORY_INCOMPLETE'     // photo activity predates the history (deleted deliveries unknown)
  | 'PHOTO_HISTORY_CONTRADICTORY'  // the usage counter and the delivery records disagree

export interface ServiceState {
  service:     RequestableService
  /** false → nothing was bought for this service on this event (or it does not apply). */
  applicable:  boolean
  notApplicableReason: string | null
  /** Units PAID for on this event (registrations: paid capacity units above the free allowance). */
  purchased:   number
  /** Units used; null when it could not be measured. */
  used:        number | null
  carriedIn:   number
  carriedOut:  number
  refunded:    number
  /** Units still usable on this event (incl. carried-in); null when usage cannot be measured — never assumed 0. */
  remaining:   number | null
  /** Unused units of THIS event's own purchase — the only refundable / carryable units. */
  ownUnused:   number
  /** Σ verified paid line totals (incl. GST). */
  paidPaise:   number
  lots:        PurchaseLot[]
  /** Valuation positions (see the header): units consumed from the oldest end / gone from the newest. */
  usedFront:   number
  removedBack: number
  /** A data problem that blocks requests for this service (Super Admin review). */
  problem:     { code: StateProblemCode; reason: string } | null
  /** Service-specific facts shown with the figures. */
  facts:       Record<string, number | null>
}

// ── valuation ───────────────────────────────────────────────────────────────────────────────────
export interface ValuationPart { orderId: string; units: number; valuePaise: number }

/**
 * Pure. The value of the `k` unused units nearest the NEWEST end (just inside the units that already
 * left), line by line. null when the positions are inconsistent (more units than were bought).
 */
export function valueUnits(lots: readonly PurchaseLot[], usedFront: number, removedBack: number, k: number): { valuePaise: number; parts: ValuationPart[] } | null {
  const sorted = [...lots].filter(l => l.quantity > 0).sort((a, b) => a.at - b.at || a.orderId.localeCompare(b.orderId))
  const total = sorted.reduce((n, l) => n + l.quantity, 0)
  const take = Math.trunc(k)
  if (take < 0 || usedFront < 0 || removedBack < 0 || usedFront + removedBack + take > total) return null
  const end = total - removedBack, start = end - take
  const parts: ValuationPart[] = []
  let pos = 0
  for (const l of sorted) {
    const s = Math.max(start, pos), e = Math.min(end, pos + l.quantity)
    if (e > s) {
      const units = e - s
      // RD-COUPON-COMBINED — a v2 (discounted) lot is valued exactly; every v1 lot keeps the per-part floor.
      const F = (n: number) => Math.floor((n * l.totalPaise) / l.quantity)
      parts.push({ orderId: l.orderId, units, valuePaise: l.exact ? F(e - pos) - F(s - pos) : units === l.quantity ? l.totalPaise : Math.floor((units * l.totalPaise) / l.quantity) })
    }
    pos += l.quantity
  }
  return { valuePaise: parts.reduce((n, p) => n + p.valuePaise, 0), parts }
}

/**
 * RD-PRINT-BILL-P4 · Pure. The EXACT valuation used for badge lots only (every other service keeps
 * valueUnits above, unchanged). A lot's unit at position i (0-based, oldest first) is worth
 * F(i+1) − F(i) with F(n) = ⌊n × total ÷ quantity⌋, so the parts of ONE lot always add up to its
 * total exactly — however many separate refunds take them. With valueUnits' per-part floor, two
 * half refunds of a 2,001-paise lot would come to 2,000 and the lot could never be fully refunded.
 * Same positions, same parts and the same null on inconsistency as valueUnits.
 */
export function valueUnitsExact(lots: readonly PurchaseLot[], usedFront: number, removedBack: number, k: number): { valuePaise: number; parts: ValuationPart[] } | null {
  const sorted = [...lots].filter(l => l.quantity > 0).sort((a, b) => a.at - b.at || a.orderId.localeCompare(b.orderId))
  const total = sorted.reduce((n, l) => n + l.quantity, 0)
  const take = Math.trunc(k)
  if (take < 0 || usedFront < 0 || removedBack < 0 || usedFront + removedBack + take > total) return null
  const end = total - removedBack, start = end - take
  const parts: ValuationPart[] = []
  let pos = 0
  for (const l of sorted) {
    const s = Math.max(start, pos), e = Math.min(end, pos + l.quantity)
    if (e > s) {
      const F = (n: number) => Math.floor((n * l.totalPaise) / l.quantity)
      parts.push({ orderId: l.orderId, units: e - s, valuePaise: F(e - pos) - F(s - pos) })
    }
    pos += l.quantity
  }
  return { valuePaise: parts.reduce((n, p) => n + p.valuePaise, 0), parts }
}

/** The valuation a service's refunds use: exact for badge lots, valueUnits for everything else. */
export const valuationFor = (service: RequestableService) => service === 'print_badges' ? valueUnitsExact : valueUnits

// ── eligibility ─────────────────────────────────────────────────────────────────────────────────
export type IneligibleCode =
  | 'EVENT_NOT_CLOSED'
  | 'DONATION_CAMPAIGN'
  | 'NOT_APPLICABLE'
  | 'NOTHING_UNUSED'
  | 'REQUEST_OPEN'
  | 'NO_PAID_BASIS'
  | 'SERVICE_NOT_SUPPORTED'
  | 'REFUND_WINDOW_CLOSED'
  | 'CLOSURE_DATE_UNKNOWN'
  | 'CLOSURE_NOT_MANUAL'
  | StateProblemCode

export type Eligibility =
  | { eligible: true; quantity: number; upperBoundPaise?: number; valuation?: ValuationPart[]; deduction?: RefundDeduction | null }
  | { eligible: false; code: IneligibleCode; reason: string }

export interface EligibilityContext {
  lifecycle:    EventLifecycleStatus
  campaignType: string | null
  /** An undecided request (either kind) for this event + service exists. */
  openRequest:  boolean
  closedAtMs:   number | null
  /** The SUBMISSION instant — omitted at approval (the 24-hour window is a submission rule). */
  windowAt?:    number
  /** Σ amounts already approved / refunded for this event + service. */
  approvedPaise: number
  /** UCR-1 — the event was closed AUTOMATICALLY (review deadline expired), not by the organizer. */
  closedAutomatically?: boolean
  /** RD-RRW — the event's window (locked hours / policy / Super Admin override); absent ⇒ legacy 24 h. */
  window?: RefundWindowInputs
}

/** Pure. Can `kind` be requested for this service now — and for a refund, up to what amount? */
export function requestEligibility(kind: ServiceRequestKind, s: ServiceState, c: EligibilityContext): Eligibility {
  const no = (code: IneligibleCode, reason: string): Eligibility => ({ eligible: false, code, reason })
  if (!isClosedLifecycle(c.lifecycle)) return no('EVENT_NOT_CLOSED', 'Available once the event is closed — open the event, then Actions › Mark Complete (or Cancel Event / Archive).')
  if (c.campaignType === 'donation_only') return no('DONATION_CAMPAIGN', 'Donation campaigns have no prepaid services.')
  if (kind === 'carry_forward' && !CARRYABLE_SERVICES.includes(s.service)) {
    return no('SERVICE_NOT_SUPPORTED', 'Registration capacity cannot be carried to another event.')
  }
  if (!s.applicable) return no('NOT_APPLICABLE', s.notApplicableReason ?? 'Nothing was bought for this service on this event.')
  if (s.problem) return no(s.problem.code, s.problem.reason)
  if (s.ownUnused <= 0) return no('NOTHING_UNUSED', 'No unused units from this event’s own purchase.')
  if (c.openRequest) return no('REQUEST_OPEN', 'A request for this service is already awaiting a decision.')
  if (kind === 'carry_forward') return { eligible: true, quantity: s.ownUnused }
  if (c.closedAutomatically) {
    return no('CLOSURE_NOT_MANUAL', 'This event was closed automatically when its review deadline passed. Archive the event to request a refund of its unused units.')
  }
  if (c.windowAt !== undefined) {
    const w = refundWindowProblem({ closedAtMs: c.closedAtMs, windowAt: c.windowAt, window: c.window })
    if (w) return w
  }
  const v = valuationFor(s.service)(s.lots, s.usedFront, s.removedBack, s.ownUnused)
  if (!v) return no('LEDGER_UNRECONCILED', 'The unused units do not match the paid purchase lines — requires Super Admin review.')
  const cap = Math.max(0, Math.min(v.valuePaise, s.paidPaise - Math.max(0, c.approvedPaise)))
  if (cap <= 0) return no('NO_PAID_BASIS', 'No paid amount is on record for these units — requires Super Admin review.')
  return { eligible: true, quantity: s.ownUnused, upperBoundPaise: cap, valuation: v.parts, deduction: refundDeduction(s.service, cap) }
}

// ── UCR-1 · the 2% deduction on unused-service refunds ────────────────────────────────────────────
export const REFUND_DEDUCTION_PERCENT = 2
/** The services the deduction applies to (registration capacity and ID badges keep their own terms). */
export const DEDUCTION_SERVICES: readonly RequestableService[] = ['whatsapp', 'certificates', 'media']
export interface RefundDeduction { percent: number; grossPaise: number; deductionPaise: number; netPaise: number }
/** Pure, integer paise: 2% of the gross, rounded half up — computed once, on the request total. */
export function refundDeductionPaise(grossPaise: number): number {
  const g = Math.max(0, Math.trunc(grossPaise))
  return Math.floor((g * REFUND_DEDUCTION_PERCENT + 50) / 100)
}
/** Pure. The deduction for a refund of `service` worth `grossPaise`, or null when the service carries none. */
export function refundDeduction(service: RequestableService, grossPaise: number): RefundDeduction | null {
  if (!DEDUCTION_SERVICES.includes(service)) return null
  const g = Math.max(0, Math.trunc(grossPaise))
  const d = refundDeductionPaise(g)
  return { percent: REFUND_DEDUCTION_PERCENT, grossPaise: g, deductionPaise: d, netPaise: g - d }
}
/** Pure. Split `totalPaise` across parts in proportion to their weights (largest remainder; exact sum). */
export function allocateProportionally(totalPaise: number, weights: readonly number[]): number[] {
  const total = Math.max(0, Math.trunc(totalPaise))
  const w = weights.map(x => Math.max(0, Math.trunc(x)))
  const sum = w.reduce((n, x) => n + x, 0)
  if (sum <= 0) return w.map(() => 0)
  const raw = w.map(x => (x * total) / sum)
  const out = raw.map(Math.floor)
  let left = total - out.reduce((n, x) => n + x, 0)
  const order = raw.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac || a.i - b.i)
  for (const { i } of order) { if (left <= 0) break; out[i]++; left-- }
  return out
}

// ── The event-service refund window ──────────────────────────────────────────────────────────────
// RD-RRW — the rule (24 h legacy default, event policy, lock at first manual closure, Super Admin override) lives in
// lib/events/refundRequestWindow (a lifecycle fact, no money). Re-exported here so the wallet keeps one import path.
import {
  effectiveRefundWindow, refundWindowLabel,
  type RefundWindowInputs, type RefundWindowSource,
} from '@/lib/events/refundRequestWindow'
export {
  REFUND_WINDOW_HOURS, REFUND_WINDOW_MS, REFUND_WINDOW_MIN_HOURS, REFUND_WINDOW_MAX_HOURS, REFUND_WINDOW_PRESET_HOURS,
  REFUND_WINDOW_OVERRIDE_MAX_AHEAD_MS, isValidRefundWindowHours, refundWindowLabel, eventClosedAtMs, effectiveRefundWindow,
  refundDeadlineMs, withinRefundWindow,
  type RefundWindowInputs, type RefundWindowSource, type EffectiveRefundWindow,
} from '@/lib/events/refundRequestWindow'

/**
 * Pure. The window for a REFUND request, checked at SUBMISSION (`windowAt`) only — a request
 * submitted in time is never expired by a slow review. Carry-forward moves units, not money, and has
 * no window. A closure instant that is not recorded fails closed (review), never "open".
 */
export function refundWindowProblem(i: { closedAtMs: number | null; windowAt: number; window?: RefundWindowInputs }): Extract<Eligibility, { eligible: false }> | null {
  const eff = effectiveRefundWindow(i.closedAtMs, i.window)
  if (eff.deadlineMs === null) return { eligible: false, code: 'CLOSURE_DATE_UNKNOWN', reason: 'The event’s closure date is not recorded, so the refund window cannot be checked — requires Super Admin review.' }
  if (i.windowAt >= eff.deadlineMs) {
    return { eligible: false, code: 'REFUND_WINDOW_CLOSED', reason: eff.overridden
      ? 'The extended refund request deadline for this event has passed.'
      : `Refund requests closed ${refundWindowLabel(eff.hours)} after the event was completed, cancelled or archived.` }
  }
  return null
}

/** Pure. Can units be carried INTO this event? (Ownership is checked by the server.) */
export function destinationProblem(d: { draftId: string; lifecycle: EventLifecycleStatus; campaignType: string | null }, sourceDraftId: string): string | null {
  if (d.draftId === sourceDraftId) return 'Choose a different event to carry units into.'
  if (isClosedLifecycle(d.lifecycle)) return 'The destination event is already closed.'
  if (d.campaignType === 'donation_only') return 'Donation campaigns cannot use prepaid services.'
  return null
}

// ── decisions ───────────────────────────────────────────────────────────────────────────────────
export type ServiceRequestAction = 'approve' | 'reject' | 'mark_processed'
  // Phase 6 — refunds only.
  | 'mark_payout_initiated' | 'mark_payout_failed' | 'reverse_approval'
export const SERVICE_REQUEST_ACTIONS: readonly ServiceRequestAction[] = ['approve', 'reject', 'mark_processed', 'mark_payout_initiated', 'mark_payout_failed', 'reverse_approval']
export const isServiceRequestAction = (v: unknown): v is ServiceRequestAction => (SERVICE_REQUEST_ACTIONS as readonly unknown[]).includes(v)

/** The status a decision moves a request to (a refused reversal goes to `review_required` instead). */
export function targetStatus(action: ServiceRequestAction): ServiceRequestStatus {
  switch (action) {
    case 'approve': return 'approved'
    case 'reject': return 'rejected'
    case 'mark_processed': return 'processed'
    case 'mark_payout_initiated': return 'payout_initiated'
    case 'mark_payout_failed': return 'payout_failed'
    case 'reverse_approval': return 'reversed'
  }
}

/**
 * Phase 6 — from which statuses each refund action may run:
 *   mark_payout_initiated  approved | payout_failed (a retry)
 *   mark_payout_failed     approved | payout_initiated
 *   mark_processed         approved | payout_initiated | payout_failed (a payout confirmed after a failure report)
 *   reverse_approval       approved | payout_failed | review_required — NEVER payout_initiated (money may be
 *                          in flight: record the failure first) and never processed (money moved)
 */
const REFUND_ACTION_FROM: Readonly<Record<'mark_processed' | 'mark_payout_initiated' | 'mark_payout_failed' | 'reverse_approval', readonly ServiceRequestStatus[]>> = {
  mark_payout_initiated: ['approved', 'payout_failed'],
  mark_payout_failed:    ['approved', 'payout_initiated'],
  mark_processed:        ['approved', 'payout_initiated', 'payout_failed'],
  reverse_approval:      ['approved', 'payout_failed', 'review_required'],
}

/**
 * Pure. Is `action` allowed on a request of `kind` in `status`?
 *   'apply'   — make the change;
 *   'already' — the request is ALREADY in the target state (a repeat): change nothing;
 *   'refuse'  — not a valid transition.
 */
export function decisionTransition(kind: ServiceRequestKind, status: ServiceRequestStatus, action: ServiceRequestAction): 'apply' | 'already' | 'refuse' {
  if (action !== 'approve' && action !== 'reject' && kind !== 'refund') return 'refuse'   // a carry-forward completes at approval
  if (status === targetStatus(action)) return 'already'
  if (action === 'approve' || action === 'reject') return status === 'submitted' ? 'apply' : 'refuse'
  return REFUND_ACTION_FROM[action].includes(status) ? 'apply' : 'refuse'
}

/** Phase 6 — how a refund was paid out. A Razorpay refund is NEVER confused with a bank transfer. */
export type PayoutMethod = 'manual_bank' | 'razorpay_refund'
export const isPayoutMethod = (v: unknown): v is PayoutMethod => v === 'manual_bank' || v === 'razorpay_refund'
/** A Razorpay refund id (the Phase 4 gateway-refund record key). */
export const RAZORPAY_REFUND_ID = /^rfnd_[A-Za-z0-9]{6,40}$/

/**
 * Phase 6 — pure: may the approval's retired entitlement be restored? null when every check passes, else
 * the reason the reversal is refused and held for review. Restoration is only ever of the EXACT units /
 * capacity the approval recorded.
 */
export interface ReversalFacts {
  approvedQuantity: number
  /** Services: the ledger line now. Capacity: null. */
  ledger: { purchased: number; consumed: number; carriedIn: number; carriedOut: number; refunded: number } | null
  /** Capacity refunds: what the approval recorded, and the event's enforced capacity / sold count now. */
  capacity: { recordedAfter: number | null; recordedBefore: number | null; now: number | null; sold: number | null } | null
  licenceActive: boolean
  licenceRefundInFlight: boolean
  eventEligible: boolean
  /** Another request of this event + service is open, or another approval holds the lock. */
  otherRequestOpen: boolean
  /** The paid order(s) the approval was valued from are still paid (not refunded / reversed). */
  backingOrdersPaid: boolean
  /** Money was recorded as refunded for this request. */
  moneyRecorded: boolean
}
export function reversalProblem(f: ReversalFacts): string | null {
  if (f.moneyRecorded) return 'payout_recorded'
  if (!Number.isInteger(f.approvedQuantity) || f.approvedQuantity <= 0) return 'approved_quantity_unknown'
  if (f.licenceRefundInFlight) return 'licence_refund_in_progress'
  if (!f.licenceActive) return 'licence_inactive'
  if (!f.eventEligible) return 'event_not_eligible'
  if (f.otherRequestOpen) return 'other_request_in_progress'
  if (!f.backingOrdersPaid) return 'backing_order_not_paid'
  if (f.capacity) {
    const c = f.capacity
    if (c.recordedAfter === null || c.recordedBefore === null || c.recordedBefore - c.recordedAfter !== f.approvedQuantity) return 'capacity_record_missing'
    if (c.now === null || c.now !== c.recordedAfter) return 'capacity_changed_since_approval'
    if (c.sold === null || c.sold > c.now) return 'registrations_exceed_capacity'
    return null
  }
  if (!f.ledger) return 'ledger_missing'
  const l = f.ledger
  if (l.refunded < f.approvedQuantity) return 'units_already_restored_or_changed'
  // Before the restore the line must still add up; otherwise units were consumed / moved beyond it.
  if (l.consumed + l.carriedOut + l.refunded > l.purchased + l.carriedIn) return 'units_consumed_or_changed'
  return null
}

/** An external refund reference: entered by the Super Admin, recorded as entered (never invented). */
const EXTERNAL_REF = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{2,99}$/
export function parseExternalReference(v: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const s = typeof v === 'string' ? v.trim() : ''
  return EXTERNAL_REF.test(s)
    ? { ok: true, value: s }
    : { ok: false, error: 'The external refund reference must be 3–100 characters: letters, digits and _ . : / - only.' }
}

/** An optional organizer note: trimmed, ≤ 500 chars. */
export function parseOrganizerNote(v: unknown): string {
  return typeof v === 'string' ? v.trim().slice(0, 500) : ''
}

// ── response shapes ─────────────────────────────────────────────────────────────────────────────
export interface ServiceRequestHistoryEntry {
  at:     string
  by:     string
  role:   'organizer' | 'super_admin'
  action: 'submitted' | 'approved' | 'rejected' | 'processed'
    // Phase 6
    | 'payout_initiated' | 'payout_failed' | 'review_required' | 'reversed'
  note:   string
}

export interface ServiceRequestView {
  id:            string
  kind:          ServiceRequestKind
  status:        ServiceRequestStatus
  organizerUid:  string
  service:       RequestableService
  quantity:      number
  source:        { draftId: string; name: string; slug?: string | null }
  destination:   { draftId: string; name: string } | null
  /** Requests submitted together ("refund all") share a group id. */
  groupId:       string | null
  /** Refunds only: the cap when submitted (and the lines it came from), and what was approved. */
  refundUpperBoundPaise: number | null
  valuation:     ValuationPart[]
  approvedAmountPaise:   number | null
  externalReference:     string | null
  organizerNote: string
  createdAt:     string | null
  updatedAt:     string | null
  history:       ServiceRequestHistoryEntry[]
  /** RD-INTEG — the Super Admin decision (approve/reject) and the recorded payout, when present. */
  decision?:     { action: 'approved' | 'rejected'; by: string; reason: string; at: string | null } | null
  processed?:    { by: string; reason: string; externalReference: string; at: string | null; refundedAmountPaise: number | null } | null
  /**
   * Refund-history S1 — the 24-hour refund window AS IT WAS when the request was accepted (server
   * snapshot, never recomputed). null for carry-forward and for requests submitted before snapshots
   * existed ("not recorded" — never inferred).
   */
  window:        RefundWindowSnapshot | null
  /** Refund-history S2 — the money actually refunded outside RegisterDesk, recorded with the reference. null until recorded (and on older requests: not recorded — never assumed to equal the approved amount). */
  refundedAmountPaise: number | null
  /** Refund-history S4 — registration-capacity refunds: the event's enforced capacity before / refunded / after, recorded in the approval transaction. */
  capacity:      CapacityRefundRecord | null
  /** UCR-1 — the 2% deduction frozen at submission (gross / deduction / net). null on capacity / badge / older requests. */
  deduction?:    RefundDeduction | null
  /** UCR-1 — a server-side Razorpay payout: one refund per original payment, with its gateway state. */
  gateway?:      ServiceRefundGatewayView | null
  /** Phase 6 — the payout as recorded (method + reference), every recorded failure, the reversal, and a refused reversal's review. */
  payout?:       { method: PayoutMethod; reference: string | null; by: string; at: string | null } | null
  payoutFailures?: Array<{ at: string; by: string; reason: string; source: 'super_admin' | 'gateway'; gatewayRefundId: string | null }>
  reversal?:     { by: string; reason: string; at: string | null; unitsRestored: number | null; capacityBefore: number | null; capacityAfter: number | null } | null
  restorationReview?: { by: string; reason: string; problem: string; at: string | null } | null
}

/** UCR-1 — one Razorpay refund of a server-side payout (per original captured payment). */
export interface ServiceRefundGatewayEntry {
  key: string; orderId: string; paymentId: string; razorpayOrderId: string; amountPaise: number
  refundId: string | null; status: 'pending' | 'processed' | 'failed'; failure: string | null
}
export interface ServiceRefundGatewayView { attempt: number; entries: ServiceRefundGatewayEntry[] }

export interface RefundWindowSnapshot {
  closureAt:             string | null
  deadlineAt:            string | null
  submittedAt:           string
  submittedWithinWindow: boolean | null
  /** RD-RRW — the window in force when the request was accepted (present on requests from RD-RRW on). */
  windowHours?:          number
  windowSource?:         RefundWindowSource
}
export interface CapacityRefundRecord { before: number; refunded: number; after: number }

/**
 * Pure — the S1 snapshot for a refund accepted at `submittedMs` against closure `closedAtMs`. RD-RRW: with
 * `window`, the snapshot is taken against the event's effective deadline and also records which window was
 * in force — evidence a later override or policy change never rewrites.
 */
export function refundWindowSnapshot(closedAtMs: number | null, submittedMs: number, window?: RefundWindowInputs): RefundWindowSnapshot {
  const eff = effectiveRefundWindow(closedAtMs, window)
  return {
    closureAt: closedAtMs === null ? null : new Date(closedAtMs).toISOString(),
    deadlineAt: eff.deadlineMs === null ? null : new Date(eff.deadlineMs).toISOString(),
    submittedAt: new Date(submittedMs).toISOString(),
    submittedWithinWindow: eff.deadlineMs === null ? null : submittedMs < eff.deadlineMs,
    ...(window ? { windowHours: eff.hours, windowSource: eff.source } : {}),
  }
}

/** Pure — the S2 rule for the amount recorded as actually refunded. */
export function refundedAmountProblem(refundedPaise: unknown, approvedPaise: number | null): string | null {
  if (typeof refundedPaise !== 'number' || !Number.isInteger(refundedPaise)) return 'Enter the amount actually refunded (whole paise).'
  if (refundedPaise < 0) return 'The refunded amount cannot be negative.'
  // Phase 6 (S-D5 / D-7) — "processed" means money reached the organizer: ₹0 is never a completed payout.
  // A payout that did not happen is recorded as failed (and the approval may be reversed), not as ₹0 refunded.
  if (refundedPaise === 0) return 'A refund recorded as paid must be more than ₹0. If no money was paid, record the payout as failed instead.'
  if (approvedPaise === null) return 'This request has no approved amount.'
  if (refundedPaise > approvedPaise) return `The refunded amount cannot exceed the approved amount (₹${(approvedPaise / 100).toFixed(2)}).`
  return null
}

export interface EventServiceView {
  state:        ServiceState
  refund:       Eligibility
  carryForward: Eligibility
}

export interface EventRequestsView {
  draftId:  string
  name:     string
  closed:   boolean
  /** D6 — when the event closed and the last instant a refund may be requested (ISO); null when unknown / open. */
  closedAt:       string | null
  refundDeadline: string | null
  /**
   * The SERVER's verdict on the 24-hour window at the time of this read: true = still open, false =
   * closed, null = not applicable (event open) or unknown (closure not recorded). The Wallet shows
   * this, never a browser-clock comparison.
   */
  refundWindowOpen: boolean | null
  /**
   * RD-RRW — which window applies (null hours/source when the event has no live document). `overridden`: a Super
   * Admin extended or reopened it. The Wallet shows these; it never computes a deadline itself.
   */
  refundWindow?: { hours: number | null; source: RefundWindowSource | null; overridden: boolean }
  services: EventServiceView[]
  destinations: { draftId: string; name: string }[]
  requests: ServiceRequestView[]
}

export const SERVICE_LABEL: Record<RequestableService, string> = {
  registrations: 'Registration capacity', whatsapp: 'WhatsApp messages', certificates: 'Certificates', media: 'Event photos',
  print_badges: 'ID badges',
}
export const SERVICE_UNIT: Record<RequestableService, string> = {
  registrations: 'registrations', whatsapp: 'messages', certificates: 'certificates', media: 'photos',
  print_badges: 'badges',
}

export const REQUEST_KIND_LABEL: Record<ServiceRequestKind, string> = { refund: 'Refund', carry_forward: 'Carry forward' }
/** What each status MEANS — "approved" never means the money has moved. */
export const REQUEST_STATUS_LABEL: Record<ServiceRequestStatus, string> = {
  submitted: 'Awaiting review', approved: 'Approved', rejected: 'Rejected', processed: 'Refunded',
  payout_initiated: 'Payout started', payout_failed: 'Payout failed', review_required: 'Under review', reversed: 'Approval reversed',
}
export const REQUEST_STATUS_TONE: Record<ServiceRequestStatus, 'neutral' | 'success' | 'warning' | 'danger' | 'info'> = {
  submitted: 'warning', approved: 'info', rejected: 'danger', processed: 'success',
  payout_initiated: 'info', payout_failed: 'danger', review_required: 'warning', reversed: 'neutral',
}
