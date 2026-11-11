// P2.1D · Holds & Liabilities — the PURE rules: category definitions, the held-row classification and the drill-down
// parameters. No Admin SDK (unit-tested directly; the server reads live in lib/finance/holdsLiabilities.ts).
//
// HOLDS restrict a settlement amount that already exists — they are NOT liabilities and are never added to one.
// Each hold amount is the release job's own amount for the row (releasableAmountPaise: net − manual − partial refund
// reversals, never negative). A row can carry several holds: it is counted in EACH of its categories, so the
// categories overlap and are never added together; the exact all-holds figure is the ledger aggregate (P2.1B).
//
// LIABILITIES are obligations recorded in their own collections. Each category keeps its lifecycle stage
// (requested / approved / processing / failed / unresolved / partially refunded …); categories can describe the same
// underlying obligation from different records (named in `overlaps`) — so there is no grand total either.

import { holdKindsOf, intOrNull } from '@/lib/settlements/settlementQueueRules'
import { releasableAmountPaise } from '@/lib/settlements/releaseAmount'
import { HOLD_CATEGORIES, HOLD_KEYS, type HoldCategoryKey } from '@/lib/finance/holdsLiabilitiesDefs'

export * from '@/lib/finance/holdsLiabilitiesDefs'

// ─── holds ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The ledger fields the held-row read needs (projection — no payer data). */
export const HELD_ROW_FIELDS = [
  'status', 'releaseStatus', 'netSettlementPaise', 'manualRefund', 'gatewayPartialRefund', 'releaseHold', 'manualRefundHold',
  'approvalHold', 'integrityHold', 'cancellationHold', 'disputeHolds', 'organizerUid', 'entityId', 'paidAt', 'gatewayPaymentId',
] as const

type Row = Record<string, unknown>

/** PURE — the hold categories of one row (its HoldKinds mapped to category keys). */
export function holdCategoriesOf(row: Row): HoldCategoryKey[] {
  const kinds = holdKindsOf(row)
  return HOLD_CATEGORIES.filter(c => kinds.includes(c.kind)).map(c => c.key)
}

export interface HoldCategoryTally { count: number; valuePaise: number; missingAmount: number }
export interface HeldRowsSummary {
  byCategory: Record<HoldCategoryKey, HoldCategoryTally>
  rows: number
  /** rows counted in more than one category (they appear in each) */
  multiHoldRows: number
  /** Σ releasable over the rows, each ONCE */
  distinctValuePaise: number
  /** rows whose organizer net is missing / not whole paise: counted, amount excluded (the category is incomplete) */
  missingAmountRows: number
}

/** PURE — tally held rows by category: count, Σ release-job amount; a row with several holds counts in each. */
export function summarizeHeldRows(rows: ReadonlyArray<{ id: string; data: Row }>): HeldRowsSummary {
  const byCategory = Object.fromEntries(HOLD_KEYS.map(k => [k, { count: 0, valuePaise: 0, missingAmount: 0 }])) as Record<HoldCategoryKey, HoldCategoryTally>
  let multi = 0, distinct = 0, missing = 0
  for (const r of rows) {
    const cats = holdCategoriesOf(r.data)
    const amountKnown = intOrNull(r.data.netSettlementPaise) !== null
    const amt = amountKnown ? releasableAmountPaise(r.data) : 0
    if (!amountKnown) missing++
    else distinct += amt
    if (cats.filter(c => c !== 'unclassified').length > 1) multi++
    for (const c of cats) {
      byCategory[c].count++
      if (amountKnown) byCategory[c].valuePaise += amt
      else byCategory[c].missingAmount++
    }
  }
  return { byCategory, rows: rows.length, multiHoldRows: multi, distinctValuePaise: distinct, missingAmountRows: missing }
}

