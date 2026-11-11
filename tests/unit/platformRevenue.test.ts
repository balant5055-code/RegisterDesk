// PL-A7 closure (Option B) — platform revenue = platform fee BASE retained after ACTUAL reversals. Accounting only.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  platformRevenueOfRows, feeBaseGivenUp, proportionalPaise, ATTENDEE_PAYS_REFUND_POLICY_IMPLEMENTED,
} from '@/lib/finance/platformRevenue'
import { DEFAULT_PLATFORM_SETTINGS } from '@/lib/platform/pricing/defaults'
import { normalizeFeeModel } from '@/lib/events/builder/types'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
type Row = Record<string, unknown> & { id: string }

// ₹1,000 organizer-pays ticket: 1% platform fee ₹10 + 18% GST ₹1.80, gateway ₹20 → organizer net ₹968.20
const sale = (id: string, x: Partial<Row> = {}): Row => ({
  id, sourceType: 'registration', status: 'completed', feeModel: 'organizer_pays',
  grossAmountPaise: 100_000, platformFeeBasePaise: 1_000, platformFeeGstPaise: 180, platformFeeTotalPaise: 1_180,
  gatewayFeeEstimatePaise: 2_000, netSettlementPaise: 96_820, ...x,
})
const zeroFees = { platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0 }
const gatewayPartial = (parent: string, refundId: string, refund: number): Row =>
  ({ id: `${parent}_partial_${refundId}`, parentTransactionId: parent, refundMethod: 'gateway_partial', status: 'refunded', grossAmountPaise: 0, refundGrossPaise: refund, netSettlementPaise: -1, ...zeroFees })
const manual = (parent: string, rid: string, refund: number): Row =>
  ({ id: `ptx_mrefund_${rid}`, parentTransactionId: parent, refundMethod: 'manual', status: 'refunded', grossAmountPaise: -refund, netSettlementPaise: -1, ...zeroFees })
const disputePartial = (parent: string, did: string, loss: number): Row =>
  ({ id: `${parent}_dsppartial_${did}`, parentTransactionId: parent, reversalMethod: 'dispute_partial_loss', status: 'disputed', grossAmountPaise: 0, lossGrossPaise: loss, netSettlementPaise: -1, ...zeroFees })
const donationRefund = (parent: string, rid: string, refund: number): Row =>
  ({ id: `ptx_refund_${rid}`, parentTransactionId: parent, sourceType: 'donation', status: 'refunded', grossAmountPaise: -refund, netSettlementPaise: -1, ...zeroFees })

const rev = (rows: Row[]) => {
  const r = platformRevenueOfRows(rows)
  if (!r.ok) throw new Error(`refused: ${r.reason}`)
  return r
}

describe('the formula: Σ fee base − base actually given up', () => {
  it('no refund → the whole base; GST, gateway and organizer money are NOT revenue', () => {
    const r = rev([sale('ptx_a')])
    expect(r.platformRevenuePaise).toBe(1_000)
    expect(r.excluded).toEqual({ platformFeeGstPaise: 180, gatewayFeeEstimatePaise: 2_000 })
    expect(r.platformRevenuePaise).not.toBe(1_180)                 // not base + GST
    expect(r.platformRevenuePaise).not.toBe(100_000)               // never organizer gross
  })
  it('organizer-pays FULL gateway refund (row reversed in place) → base given up in full', () => {
    expect(rev([sale('ptx_a', { status: 'refunded' })])).toMatchObject({ platformRevenuePaise: 0, fullReversalsPaise: 1_000 })
  })
  it('FULL dispute loss (row disputed in place) → base given up in full', () => {
    expect(rev([sale('ptx_a', { status: 'disputed' })])).toMatchObject({ platformRevenuePaise: 0, fullReversalsPaise: 1_000 })
  })
  it('organizer-pays PARTIAL gateway refund 30% → the proportional base share (the organizer-net rule)', () => {
    const r = rev([sale('ptx_a'), gatewayPartial('ptx_a', 'rf1', 30_000)])
    expect(r).toMatchObject({ partialReversalsPaise: 300, platformRevenuePaise: 700, partiallyReversedSales: 1 })
  })
  it('two partials that complete the charge → the whole base, exactly (no rounding residue)', () => {
    const r = rev([sale('ptx_a'), gatewayPartial('ptx_a', 'rf1', 33_333), gatewayPartial('ptx_a', 'rf2', 66_667)])
    expect(r.platformRevenuePaise).toBe(0)
  })
  it('partials then the final refund flips the row → counted ONCE as full (partials not added on top)', () => {
    const r = rev([sale('ptx_a', { status: 'refunded' }), gatewayPartial('ptx_a', 'rf1', 30_000)])
    expect(r).toMatchObject({ fullReversalsPaise: 1_000, partialReversalsPaise: 0, platformRevenuePaise: 0 })
  })
  it('PARTIAL dispute loss → proportional share; plus a later partial refund → cumulative', () => {
    expect(rev([sale('ptx_a'), disputePartial('ptx_a', 'd1', 25_000)]).platformRevenuePaise).toBe(750)
    expect(rev([sale('ptx_a'), disputePartial('ptx_a', 'd1', 25_000), gatewayPartial('ptx_a', 'rf1', 25_000)]).platformRevenuePaise).toBe(500)
  })
  it('MANUAL refund partial → proportional; fully refunded by the manual workflow (row stays completed) → whole base', () => {
    expect(rev([sale('ptx_a'), manual('ptx_a', 'm1', 50_000)]).platformRevenuePaise).toBe(500)
    expect(rev([sale('ptx_a', { manualRefund: { fullyRefunded: true, refundedGrossPaise: 100_000 } }), manual('ptx_a', 'm1', 100_000)]).platformRevenuePaise).toBe(0)
  })
  it('a manual refund REQUESTED / approved but not completed writes no row → nothing is given up', () => {
    expect(rev([sale('ptx_a', { manualRefundHold: { refundId: 'm1' } })]).platformRevenuePaise).toBe(1_000)
  })
  it('donation partial refund (negative row) and full refund (row flipped refunded)', () => {
    const d = (x: Partial<Row> = {}) => sale('ptx_don', { sourceType: 'donation', ...x })
    expect(rev([d(), donationRefund('ptx_don', 'r1', 40_000)]).platformRevenuePaise).toBe(600)
    expect(rev([d({ status: 'refunded' }), donationRefund('ptx_don', 'r1', 40_000), donationRefund('ptx_don', 'r2', 60_000)]).platformRevenuePaise).toBe(0)
  })
  it('a fee-free sale contributes nothing and gives up nothing', () => {
    expect(rev([sale('ptx_free', { platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, status: 'refunded' })]).platformRevenuePaise).toBe(0)
  })
  it('across sales: each counted on its own', () => {
    const r = rev([sale('ptx_a'), sale('ptx_b', { status: 'refunded' }), sale('ptx_c'), gatewayPartial('ptx_c', 'x', 10_000)])
    expect(r).toMatchObject({ feeBaseRecordedPaise: 3_000, fullReversalsPaise: 1_000, partialReversalsPaise: 100, platformRevenuePaise: 1_900 })
  })
})

describe('idempotency — re-processing never reverses twice', () => {
  it('the same reversal row presented twice (a replayed read / webhook) is counted once', () => {
    const p = gatewayPartial('ptx_a', 'rf1', 30_000)
    expect(rev([sale('ptx_a'), p, p]).platformRevenuePaise).toBe(700)
    expect(feeBaseGivenUp(sale('ptx_a'), [p, p, p])).toEqual({ paise: 300, kind: 'partial' })
  })
  it('the figure is a function of the ledger rows only — the same rows give the same figure', () => {
    const rows = [sale('ptx_a'), gatewayPartial('ptx_a', 'rf1', 12_345), sale('ptx_b', { status: 'disputed' })]
    expect(platformRevenueOfRows(rows)).toEqual(platformRevenueOfRows([...rows].reverse()))
  })
  it('never gives up more than the base, never negative', () => {
    expect(feeBaseGivenUp(sale('ptx_a'), [gatewayPartial('ptx_a', 'x', 999_999_999)])?.paise).toBe(1_000)
    expect(rev([sale('ptx_a'), gatewayPartial('ptx_a', 'x', 999_999_999)]).platformRevenuePaise).toBe(0)
  })
})

describe('integer paise', () => {
  it('round-half-up in exact integer arithmetic, safe beyond 2^53 products', () => {
    expect(proportionalPaise(1_000, 30_000, 100_000)).toBe(300)
    expect(proportionalPaise(1_000, 1_5, 100_000)).toBe(0)          // 0.15 → 0
    expect(proportionalPaise(1_000, 50, 100_000)).toBe(1)           // 0.5 → 1 (half up)
    expect(proportionalPaise(9_000_000_000, 9_000_000_000, 9_000_000_001)).toBe(8_999_999_999)
    expect(proportionalPaise(0, 1, 1)).toBe(0)
  })
})

describe('fail closed', () => {
  it('a reversal whose sale is missing → no figure', () => {
    expect(platformRevenueOfRows([gatewayPartial('ptx_ghost', 'x', 1)])).toMatchObject({ ok: false, reason: 'parent_missing' })
  })
  it('a partially reversed sale with no known charge → no figure', () => {
    expect(platformRevenueOfRows([sale('ptx_a', { grossAmountPaise: 0 }), gatewayPartial('ptx_a', 'x', 10)])).toMatchObject({ ok: false, reason: 'charge_unknown' })
  })
})

// ═══ SAFEGUARD — this accounting is NOT approval to enable attendee-pays ═══════════════════════════════════════════════
describe('⛔ attendee-pays stays disabled — the retention policy (Option A) is not implemented', () => {
  it('the policy flag is false; flipping it requires implementing GST, gateway, partial allocation, fully-refunded state, disputes, ticket validity', () => {
    expect(ATTENDEE_PAYS_REFUND_POLICY_IMPLEMENTED).toBe(false)
  })
  it('the pricing engine (which makes attendee-pays selectable) ships OFF, and the builder coerces attendee_pays while it is off', () => {
    expect(DEFAULT_PLATFORM_SETTINGS.features.pricingEngineEnabled).toBe(false)
    expect(normalizeFeeModel('attendee_pays')).toBe('organizer_absorbs')
    expect(normalizeFeeModel('attendee_pays', false)).toBe('organizer_absorbs')
  })
  it('ANY attendee-pays ledger row → platform revenue is refused, never computed under today\'s (non-policy) refund behaviour', () => {
    const r = platformRevenueOfRows([sale('ptx_a'), sale('ptx_ap', { feeModel: 'customer_pays' })])
    expect(r).toEqual({ ok: false, reason: 'attendee_pays_policy_not_implemented' })
  })
  it('the reader refuses the same way, and the module header says it is not approval', () => {
    const reader = src('lib/finance/platformRevenueReader.ts')
    expect(reader).toMatch(/where\('feeModel', '==', 'customer_pays'\)/)
    expect(reader).toMatch(/attendee_pays_policy_not_implemented/)
    expect(src('lib/finance/platformRevenue.ts')).toMatch(/THIS IS NOT APPROVAL TO ENABLE IT/)
  })
})

describe('accounting only — no money path was touched', () => {
  it('the module and reader never write', () => {
    for (const f of ['lib/finance/platformRevenue.ts', 'lib/finance/platformRevenueReader.ts']) {
      // a Firestore write is a call on a document / query result (`).set(`…); Map#set on a local is not
      expect(src(f), f).not.toMatch(/\)\.(set|update|delete|create)\(|runTransaction|\.batch\(|FieldValue|bulkWriter/)
    }
  })
  it('one sum per aggregate query (multi-sum aggregates drop docs lacking a field)', () => {
    const calls = src('lib/finance/platformRevenueReader.ts').match(/aggregate\(\{[^}]*\}\)/g) ?? []
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) expect((c.match(/AggregateField\.sum/g) ?? []).length).toBe(1)
  })
  it('Admin Analytics shows THE platform revenue, separate from organizer gross and the GST / gateway it excludes', () => {
    const ui = src('app/(admin)/admin/analytics/PageClient.tsx')
    expect(ui).toContain('<PlatformRevenuePanel r={data.platformRevenue} />')
    expect(ui).toContain('Not included: GST on platform fees')
    expect(ui).toContain('Not included: gateway fees (estimate)')
    expect(src('lib/analytics/adminAnalytics.ts')).toMatch(/platformRevenue: await platformRevenueP/)
  })
})
