// PL-A7 closure (Option B, owner-approved 2026-11-08) — PLATFORM REVENUE, accounting only.
//
//   platform revenue = Σ platform fee BASE recorded on the ledger
//                    − Σ platform fee base actually given up by reversals
//
// EXCLUDED, by definition: the GST on the platform fee (collected for the government), every gateway fee (charged by
// the payment provider), and the organizer's gross / net (the organizer's money). Integer paise throughout.
//
// What counts as "given up" — derived ONLY from the authoritative ledger rows the money paths already write; this module
// writes nothing and changes no refund amount, wallet debit, organizer share or GST / gateway treatment:
//   • a sale row reversed IN PLACE (status 'refunded' — final gateway refund / full donation refund; status 'disputed'
//     — full dispute loss): its whole fee base. The attendee got the whole charge back and the organizer was debited
//     only their net, so RegisterDesk funded the fee (organizer-pays: the existing, confirmed behaviour).
//   • a sale row still standing with PARTIAL reversals (gateway partial refunds, partial dispute losses, manual
//     refunds, partial donation refunds — each its own negative row with parentTransactionId): the proportional
//     share of the fee base, the SAME rule the organizer's net is reversed by:
//         reversed base = round_half_up(base × returned ÷ charged), capped at base;
//         the whole base once the returns reach the charge (or the manual workflow marked it fully refunded).
//     `returned` is the sum over the reversal ROWS (deterministic ids, one per refund / dispute) — so re-processing a
//     webhook or a refund cannot add a second reversal, and a reversal row read twice is counted once (dedup by id).
//   • a refund that is pending / in flight / approved-but-unissued writes no ledger row → gives up nothing yet.
// The recorded per-step `platformFeeReversedPaise` fields (fee TOTAL incl. GST, informational) are not used: revenue
// is base-only, and one cumulative rounding cannot drift from the organizer-net rule's own proportion.
//
// ═══ ATTENDEE-PAYS IS NOT COVERED — THIS IS NOT APPROVAL TO ENABLE IT ═══════════════════════════════════════════════
// The owner's TARGET policy for attendee-pays (Option A) is that RegisterDesk RETAINS the platform fee on a refund.
// Today's refund code returns the whole charge (fee included) on attendee-pays, and the policy's GST treatment,
// gateway-fee treatment, partial-refund allocation, fully-refunded semantics, dispute handling and ticket validity are
// NOT implemented. So this figure FAILS CLOSED the moment any customer_pays ledger row exists, and
// ATTENDEE_PAYS_REFUND_POLICY_IMPLEMENTED stays false until all of that ships. Pinned by tests/unit/platformRevenue.test.ts.

import { ledgerRowMeaning } from '@/lib/finance/ledgerRowKind'

/** false until the attendee-pays fee-retention policy (Option A) is FULLY implemented — see the header. */
export const ATTENDEE_PAYS_REFUND_POLICY_IMPLEMENTED = false as const

export type PlatformRevenueRefusal =
  | 'query_failed' | 'out_of_budget' | 'attendee_pays_policy_not_implemented' | 'parent_missing' | 'charge_unknown'

export type PlatformRevenue =
  | {
      ok: true
      /** RegisterDesk's retained platform fee base */
      platformRevenuePaise: number
      /** Σ fee base recorded on every ledger row (before reversals) */
      feeBaseRecordedPaise: number
      /** fee base given up by in-place (full) reversals */
      fullReversalsPaise: number
      /** fee base given up by partial reversals */
      partialReversalsPaise: number
      /** shown so they are visibly NOT in the figure */
      excluded: { platformFeeGstPaise: number; gatewayFeeEstimatePaise: number }
      partiallyReversedSales: number
    }
  | { ok: false; reason: PlatformRevenueRefusal; detail?: string }

type Row = Record<string, unknown> & { id: string }

const posInt = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0)
const isReversalRow = (r: Row) => typeof r.parentTransactionId === 'string' && r.parentTransactionId.length > 0

/** PURE — round_half_up(a × b ÷ c) in exact integer arithmetic (a × b can exceed 2^53). */
export function proportionalPaise(a: number, b: number, c: number): number {
  if (a <= 0 || b <= 0 || c <= 0) return 0
  const A = BigInt(a), B = BigInt(b), C = BigInt(c)
  const TWO = BigInt(2)
  return Number((TWO * A * B + C) / (TWO * C))
}

/** PURE — the charge the proportional rule divides by: the ticket gross for organizer-pays (gross = what was charged). */
export function chargedOf(sale: Row): number | null {
  if (sale.feeModel === 'customer_pays') return null   // attendee-pays: refused upstream (policy not implemented)
  const g = posInt(sale.grossAmountPaise)
  return g > 0 ? g : null
}

/** PURE — what a reversal row returned to the payer (refund / chargeback), positive paise. */
export function returnedByReversal(r: Row): number {
  return ledgerRowMeaning(r as never).returnedPaise ?? 0
}

/**
 * PURE — the fee base one SALE row has given up, from the row and ITS reversal rows.
 * null ⇒ cannot be established (the caller fails closed).
 */
export function feeBaseGivenUp(sale: Row, reversals: Row[]): { paise: number; kind: 'none' | 'full' | 'partial' } | null {
  const base = posInt(sale.platformFeeBasePaise)
  // reversed in place (registration final refund / full dispute loss) — or a donation flipped on its FULL refund (its
  // money sits in its negative rows): either way the whole charge went back and the whole base is given up
  if (!isReversalRow(sale) && (sale.status === 'refunded' || sale.status === 'disputed')) return { paise: base, kind: 'full' }
  const seen = new Set<string>()
  let returned = 0
  for (const r of reversals) {
    if (seen.has(r.id) || r.parentTransactionId !== sale.id) continue
    seen.add(r.id)
    returned += returnedByReversal(r)
  }
  if (returned === 0 && (sale.manualRefund as { fullyRefunded?: unknown } | undefined)?.fullyRefunded !== true) return { paise: 0, kind: 'none' }
  if (base === 0) return { paise: 0, kind: 'partial' }
  const charged = chargedOf(sale)
  if (charged === null) return null
  const complete = returned >= charged || (sale.manualRefund as { fullyRefunded?: unknown } | undefined)?.fullyRefunded === true
  return { paise: complete ? base : Math.min(base, proportionalPaise(base, returned, charged)), kind: 'partial' }
}

/**
 * PURE — platform revenue over a COMPLETE set of ledger rows (sales + reversal rows). The reference definition: the
 * Firestore reader below must agree with it on the same rows (pinned by the emulator suite).
 */
export function platformRevenueOfRows(rows: Row[]): PlatformRevenue {
  if (rows.some(r => r.feeModel === 'customer_pays')) return { ok: false, reason: 'attendee_pays_policy_not_implemented' }
  const byId = new Map(rows.map(r => [r.id, r]))
  const children = new Map<string, Row[]>()
  for (const r of rows) if (isReversalRow(r)) children.set(r.parentTransactionId as string, [...(children.get(r.parentTransactionId as string) ?? []), r])
  let recorded = 0, gst = 0, gw = 0, full = 0, partial = 0, partials = 0
  for (const r of rows) { recorded += posInt(r.platformFeeBasePaise); gst += posInt(r.platformFeeGstPaise); gw += posInt(r.gatewayFeeEstimatePaise) }
  for (const r of rows) {
    if (isReversalRow(r)) continue
    const g = feeBaseGivenUp(r, children.get(r.id) ?? [])
    if (g === null) return { ok: false, reason: 'charge_unknown', detail: r.id }
    if (g.kind === 'full') full += g.paise
    else if (g.kind === 'partial') { partial += g.paise; partials++ }
  }
  for (const parent of children.keys()) if (!byId.has(parent)) return { ok: false, reason: 'parent_missing', detail: parent }
  return {
    ok: true, platformRevenuePaise: recorded - full - partial, feeBaseRecordedPaise: recorded,
    fullReversalsPaise: full, partialReversalsPaise: partial, excluded: { platformFeeGstPaise: gst, gatewayFeeEstimatePaise: gw },
    partiallyReversedSales: partials,
  }
}
