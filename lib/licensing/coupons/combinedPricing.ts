// RD-COUPON-COMBINED · the ONE pricing engine for a licence/service order with (or without) a
// combined-scope licence coupon. PURE: no Firebase, no I/O, no clock, integer paise only.
//
// Every surface that shows, charges, settles or refunds a combined-coupon order calls this
// function — the live quotes, the coupon preview, the three order creators, the three settlement
// transactions (through verifyPricedOrder), the refund valuation and the purchase email — so the
// discount can never be computed two different ways.
//
// ═══ THE RULE (owner decisions D1, D3, D4, D6, D7, D9, D11) ══════════════════════════════════
//   1. Lines come ONLY from the order's existing list-price snapshots (capacity charge + prepaid
//      service items). Existing service and capacity pricing is not changed.
//   2. Eligible lines: capacity `activation` / `increase` with a positive taxable value, and the
//      three prepaid services (whatsapp, certificates, media) with a positive taxable value.
//      A capacity DECREASE fee is never eligible (D6). A GST-inclusive line is refused (it can
//      never appear on these orders today; it is refused rather than guessed at).
//   3. S = Σ eligible pre-GST taxable values. Min/max purchase are checked against S (D4).
//   4. D = the discount on S: percentage → ⌊S × p / 100⌋ (p capped by the business config), then
//      the coupon's own maximum; fixed → the value (pre-GST, D1), capped by the business config;
//      free → S. Always 0 < D ≤ S.
//   5. D is allocated to the eligible lines by the largest-remainder method on INTEGERS
//      (D11: `largest-remainder-v1`, ties capacity → whatsapp → certificates → media), so the
//      shares sum to D exactly and no share exceeds its line.
//   6. Each line's GST is recomputed on its OWN net taxable value at its OWN rate with the
//      existing rounding (applyPercentPaise — half-up to the paisa). Never one rate for the order.
//   7. Payable = Σ line net totals (ineligible lines stay at list). A payable of 1–99 paise is
//      refused (D7 — never silently adjusted); a payable of 0 needs `allowFreeOrder` (D9).

import { applyPercentPaise } from '@/lib/licensing/capacityPricing'
import type { CapacityQuoteKind } from '@/lib/licensing/capacityPricing'
import type { ServiceChargeItem, CatalogServiceKind } from '@/lib/licensing/serviceAllowances'
import type { CapacityChargeSnapshot } from '@/lib/licensing/schema'
import { GATEWAY_MIN_PAISE } from '@/lib/licensing/printBadgePurchase/pricing'
import type { LicenseCouponType } from './types'

export { GATEWAY_MIN_PAISE }

export const COMBINED_PRICING_ENGINE   = 'combined-v1' as const
export const COMBINED_ALLOCATION_METHOD = 'largest-remainder-v1' as const
export const COMBINED_PRICING_VERSION  = 2 as const

export type PricedLineKind = 'capacity' | 'whatsapp' | 'certificates' | 'media'
/** D11 — the fixed tie order of the remainder pass (and the display order). */
export const PRICED_LINE_ORDER: readonly PricedLineKind[] = ['capacity', 'whatsapp', 'certificates', 'media']
const SERVICE_LINE_KINDS: readonly PricedLineKind[] = ['whatsapp', 'certificates', 'media']

export type IneligibleReason = 'decrease_fee' | 'zero_charge'

/** One line exactly as it is priced on the order's list-price snapshot. */
export interface ListLine {
  line:              PricedLineKind
  /** Units (services) or chargeable seats (capacity). */
  quantity:          number
  listTaxablePaise:  number
  gstRatePercent:    number
  listGstPaise:      number
  listTotalPaise:    number
  /** Capacity only — the operation the snapshot priced. */
  capacityOperation?: CapacityQuoteKind
}

/** A line after the coupon. Stored on the order verbatim (`pricedLines`). */
export interface PricedLine extends ListLine {
  eligible:          boolean
  ineligibleReason?: IneligibleReason
  /** The share of the pre-GST discount allocated to this line (0 when ineligible). */
  discountPaise:     number
  netTaxablePaise:   number
  netGstPaise:       number
  netTotalPaise:     number
}

export interface PricingTotals {
  listTaxablePaise:     number
  listGstPaise:         number
  listTotalPaise:       number
  eligibleTaxablePaise: number
  discountTaxablePaise: number
  netTaxablePaise:      number
  netGstPaise:          number
  payablePaise:         number
}

/** The coupon terms an order is priced on — frozen onto the order when it is created (D13). */
export interface CombinedCouponTerms {
  code:             string
  type:             LicenseCouponType
  value:            number
  maxDiscountPaise: number | null
  minPurchasePaise: number | null
  maxPurchasePaise: number | null
  eventTypes:       string[]
  expiresAt:        string | null
  couponVersion:    number
  campaign:         string
  description:      string
}

/** The business-config coupon caps an order is priced on — also frozen onto the order. */
export interface CombinedCouponConfig {
  maxPercentageDiscount: number
  maxFixedDiscountPaise: number
  allowFreeOrder:        boolean
}

export type CombinedPricingFailure =
  | 'unsupported_line' | 'invalid_line' | 'no_eligible_lines' | 'below_minimum' | 'above_maximum'
  | 'no_discount' | 'free_not_allowed' | 'below_gateway_minimum' | 'invalid_terms'

export type CombinedPricingResult =
  | { ok: true; lines: PricedLine[]; totals: PricingTotals; couponApplied: boolean }
  | { ok: false; failure: CombinedPricingFailure; message: string; listLines?: PricedLine[]; listTotals?: PricingTotals }

const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n)
const isNonNegInt = (n: unknown): n is number => isInt(n) && n >= 0

export const COMBINED_FAILURE_MESSAGES: Record<CombinedPricingFailure, string> = {
  unsupported_line:      'This purchase includes an item coupons cannot be applied to.',
  invalid_line:          'This purchase could not be priced. Please refresh and try again.',
  no_eligible_lines:     'Add a paid service or registration capacity to use a coupon.',
  below_minimum:         'This purchase is below the coupon’s minimum (before GST).',
  above_maximum:         'This purchase is above the coupon’s maximum (before GST).',
  no_discount:           'This coupon does not reduce the price of this purchase.',
  free_not_allowed:      'This coupon would make the purchase free, and free purchases are not currently allowed.',
  below_gateway_minimum: `After this coupon the amount payable would be below the ₹${(GATEWAY_MIN_PAISE / 100).toFixed(2)} payment minimum. Add more units or remove the coupon.`,
  invalid_terms:         'This coupon could not be applied. Please contact RegisterDesk.',
}

/**
 * Build the list lines from the order's EXISTING list-price snapshots. Only the four eligible kinds
 * exist on these orders; anything else (a GST-inclusive or catalog-only line) is reported as
 * `unsupported` so the caller refuses the coupon instead of pricing something it does not understand.
 */
export function listLinesFrom(
  capacity: CapacityChargeSnapshot | null | undefined,
  items: readonly ServiceChargeItem<CatalogServiceKind>[] | null | undefined,
): { ok: true; lines: ListLine[] } | { ok: false; failure: 'unsupported_line' | 'invalid_line' } {
  const lines: ListLine[] = []
  if (capacity && capacity.operation !== 'unchanged' && capacity.totalPaise > 0) {
    if (![capacity.basePaise, capacity.gstPaise, capacity.totalPaise, capacity.chargeableCapacity].every(isNonNegInt)
      || capacity.basePaise + capacity.gstPaise !== capacity.totalPaise) return { ok: false, failure: 'invalid_line' }
    lines.push({
      line: 'capacity', quantity: capacity.chargeableCapacity, listTaxablePaise: capacity.basePaise,
      gstRatePercent: capacity.gstRatePercent, listGstPaise: capacity.gstPaise, listTotalPaise: capacity.totalPaise,
      capacityOperation: capacity.operation,
    })
  }
  const seen = new Set<string>()
  for (const i of items ?? []) {
    if (!(SERVICE_LINE_KINDS as readonly string[]).includes(i.service) || i.priceMode === 'inclusive') return { ok: false, failure: 'unsupported_line' }
    if (seen.has(i.service)) return { ok: false, failure: 'invalid_line' }
    seen.add(i.service)
    if (![i.quantity, i.basePaise, i.gstPaise, i.totalPaise].every(isNonNegInt) || i.basePaise + i.gstPaise !== i.totalPaise) return { ok: false, failure: 'invalid_line' }
    lines.push({
      line: i.service as PricedLineKind, quantity: i.quantity, listTaxablePaise: i.basePaise,
      gstRatePercent: i.gstRatePercent, listGstPaise: i.gstPaise, listTotalPaise: i.totalPaise,
    })
  }
  lines.sort((a, b) => PRICED_LINE_ORDER.indexOf(a.line) - PRICED_LINE_ORDER.indexOf(b.line))
  return { ok: true, lines }
}

function eligibility(l: ListLine): { eligible: boolean; reason?: IneligibleReason } {
  if (l.line === 'capacity' && l.capacityOperation !== 'activation' && l.capacityOperation !== 'increase') return { eligible: false, reason: 'decrease_fee' }
  if (l.listTaxablePaise <= 0) return { eligible: false, reason: 'zero_charge' }
  return { eligible: true }
}

/**
 * D11 · largest remainder on integers. Shares are ⌊D·bᵢ/S⌋; the leftover paise (always fewer than
 * the number of lines) go one each to the largest remainders (D·bᵢ mod S), ties in PRICED_LINE_ORDER.
 * BigInt keeps the products exact for any realistic order size.
 */
export function allocateDiscount(bases: readonly number[], discountPaise: number): number[] {
  const S = bases.reduce((n, b) => n + b, 0)
  if (discountPaise <= 0 || S <= 0) return bases.map(() => 0)
  const D = BigInt(discountPaise), SB = BigInt(S)
  const parts = bases.map((b, i) => {
    const prod = D * BigInt(b)
    return { i, share: Number(prod / SB), rem: prod % SB }
  })
  let leftover = discountPaise - parts.reduce((n, p) => n + p.share, 0)
  const order = [...parts].sort((a, b) => (a.rem === b.rem ? a.i - b.i : a.rem > b.rem ? -1 : 1))
  for (const p of order) { if (leftover <= 0) break; p.share += 1; leftover -= 1 }
  return parts.map(p => p.share)
}

function totalsOf(lines: readonly PricedLine[]): PricingTotals {
  const sum = (f: (l: PricedLine) => number) => lines.reduce((n, l) => n + f(l), 0)
  return {
    listTaxablePaise:     sum(l => l.listTaxablePaise),
    listGstPaise:         sum(l => l.listGstPaise),
    listTotalPaise:       sum(l => l.listTotalPaise),
    eligibleTaxablePaise: sum(l => (l.eligible ? l.listTaxablePaise : 0)),
    discountTaxablePaise: sum(l => l.discountPaise),
    netTaxablePaise:      sum(l => l.netTaxablePaise),
    netGstPaise:          sum(l => l.netGstPaise),
    payablePaise:         sum(l => l.netTotalPaise),
  }
}

/** Lines at list price — what an order without a coupon (or a refused coupon) costs. */
export function atListPrice(lines: readonly ListLine[]): PricedLine[] {
  return lines.map(l => {
    const e = eligibility(l)
    return { ...l, eligible: e.eligible, ...(e.reason ? { ineligibleReason: e.reason } : {}),
      discountPaise: 0, netTaxablePaise: l.listTaxablePaise, netGstPaise: l.listGstPaise, netTotalPaise: l.listTotalPaise }
  })
}

function termsValid(t: CombinedCouponTerms, c: CombinedCouponConfig): boolean {
  if (t.type === 'percentage' && !(typeof t.value === 'number' && Number.isFinite(t.value) && t.value > 0 && t.value <= 100)) return false
  if (t.type === 'fixed' && !(isInt(t.value) && t.value > 0)) return false
  if (t.type !== 'percentage' && t.type !== 'fixed' && t.type !== 'free') return false
  for (const v of [t.maxDiscountPaise, t.minPurchasePaise, t.maxPurchasePaise]) if (v !== null && !isNonNegInt(v)) return false
  if (!(typeof c.maxPercentageDiscount === 'number' && c.maxPercentageDiscount >= 0 && c.maxPercentageDiscount <= 100)) return false
  if (!isNonNegInt(c.maxFixedDiscountPaise)) return false
  return true
}

/**
 * Price an order's list lines with (optionally) a combined coupon. `terms` null ⇒ list price.
 * The result carries every figure the order snapshot stores; the caller never adds anything up.
 */
export function priceCombinedOrder(
  listLines: readonly ListLine[],
  terms: CombinedCouponTerms | null,
  config: CombinedCouponConfig,
): CombinedPricingResult {
  const list = atListPrice(listLines)
  const listTotals = totalsOf(list)
  // No coupon: list price, exactly as today (no new refusal is introduced for coupon-less orders).
  if (!terms) return { ok: true, lines: list, totals: listTotals, couponApplied: false }
  const failWith = (failure: CombinedPricingFailure): CombinedPricingResult =>
    ({ ok: false, failure, message: COMBINED_FAILURE_MESSAGES[failure], listLines: list, listTotals })

  if (!termsValid(terms, config)) return failWith('invalid_terms')
  const S = listTotals.eligibleTaxablePaise
  if (S <= 0) return failWith('no_eligible_lines')
  if (terms.minPurchasePaise !== null && S < terms.minPurchasePaise) return failWith('below_minimum')
  if (terms.maxPurchasePaise !== null && S > terms.maxPurchasePaise) return failWith('above_maximum')

  let D = 0
  if (terms.type === 'percentage') {
    const pct = Math.max(0, Math.min(terms.value, config.maxPercentageDiscount))
    D = Math.floor((S * pct) / 100)
    if (terms.maxDiscountPaise !== null) D = Math.min(D, terms.maxDiscountPaise)
  } else if (terms.type === 'fixed') {
    D = terms.value
    if (config.maxFixedDiscountPaise > 0) D = Math.min(D, config.maxFixedDiscountPaise)
  } else {
    D = S
  }
  D = Math.max(0, Math.min(D, S))
  if (D <= 0) return failWith('no_discount')

  const eligibleIdx = list.map((l, i) => (l.eligible ? i : -1)).filter(i => i >= 0)
  const shares = allocateDiscount(eligibleIdx.map(i => list[i].listTaxablePaise), D)
  const lines = list.map(l => ({ ...l }))
  eligibleIdx.forEach((li, k) => {
    const l = lines[li]
    const net = l.listTaxablePaise - shares[k]
    const gst = applyPercentPaise(net, l.gstRatePercent)
    l.discountPaise = shares[k]; l.netTaxablePaise = net; l.netGstPaise = gst; l.netTotalPaise = net + gst
  })
  const totals = totalsOf(lines)
  if (totals.payablePaise === 0 && !config.allowFreeOrder) return failWith('free_not_allowed')
  if (totals.payablePaise > 0 && totals.payablePaise < GATEWAY_MIN_PAISE) return failWith('below_gateway_minimum')
  return { ok: true, lines, totals, couponApplied: true }
}

/** Convenience for callers holding the order's snapshots. */
export function priceFromSnapshots(
  capacity: CapacityChargeSnapshot | null | undefined,
  items: readonly ServiceChargeItem<CatalogServiceKind>[] | null | undefined,
  terms: CombinedCouponTerms | null,
  config: CombinedCouponConfig,
): CombinedPricingResult {
  const built = listLinesFrom(capacity, items)
  if (!built.ok) return { ok: false, failure: built.failure, message: COMBINED_FAILURE_MESSAGES[built.failure] }
  return priceCombinedOrder(built.lines, terms, config)
}

/** Deep, exact equality of two priced results (used by verifyPricedOrder). */
export function samePricing(a: { lines: readonly PricedLine[]; totals: PricingTotals }, b: { lines: readonly PricedLine[]; totals: PricingTotals }): boolean {
  if (a.lines.length !== b.lines.length) return false
  const keys: (keyof PricedLine)[] = ['line', 'quantity', 'listTaxablePaise', 'gstRatePercent', 'listGstPaise', 'listTotalPaise',
    'eligible', 'discountPaise', 'netTaxablePaise', 'netGstPaise', 'netTotalPaise']
  for (let i = 0; i < a.lines.length; i++) {
    for (const k of keys) if (a.lines[i][k] !== b.lines[i][k]) return false
    if ((a.lines[i].ineligibleReason ?? null) !== (b.lines[i].ineligibleReason ?? null)) return false
    if ((a.lines[i].capacityOperation ?? null) !== (b.lines[i].capacityOperation ?? null)) return false
  }
  return (Object.keys(a.totals) as (keyof PricingTotals)[]).every(k => a.totals[k] === b.totals[k])
}
