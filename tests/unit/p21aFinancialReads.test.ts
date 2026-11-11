// P2.1A — financial read integrity: the PURE rules (payout totals composition and states, the releasable amount) and
// SOURCE-TEXT checks that the reads stay bounded and the UI never recomputes totals. Source-text cases read files; the
// behaviour is proved on the emulator in tests/emulator/p21aFinancialReads.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))

import { composePayoutTotals, type StatusReads } from '@/lib/settlements/payoutTotals'
import { releasableAmountPaise } from '@/lib/settlements/releaseAmount'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const ok = (count: number, sumPaise: number | null = 0, indexedCount = count): StatusReads => ({ count, indexedCount, sumPaise })

describe('composePayoutTotals (pure)', () => {
  it('exact: every status read and every request carries an amount', () => {
    const r = composePayoutTotals({ pending: ok(3, 300), approved: ok(2, 200), paid: ok(700, 70_000), rejected: { count: 4, indexedCount: null, sumPaise: null } })
    expect(r).toEqual({ state: 'exact', issues: [], stats: {
      pendingCount: 3, pendingPaise: 300, approvedCount: 2, approvedPaise: 200, paidCount: 700, paidPaise: 70_000, rejectedCount: 4, outstandingPaise: 500 } })
  })
  it('a genuine zero is an exact zero', () => {
    const r = composePayoutTotals({ pending: ok(0), approved: ok(0), paid: ok(0), rejected: { count: 0, indexedCount: null, sumPaise: null } })
    expect(r.state).toBe('exact'); expect(r.stats?.paidPaise).toBe(0)
  })
  it('incomplete: requests missing from the amount index are named; the sums are lower bounds', () => {
    const r = composePayoutTotals({ pending: ok(3, 300), approved: ok(2, 200), paid: ok(5, 500, 4), rejected: { count: 0, indexedCount: null, sumPaise: null } })
    expect(r.state).toBe('incomplete')
    expect(r.issues).toEqual(['paid: 1 request(s) carry no usable amountPaise (missing, null or not a number) — the sum excludes them'])
    expect(r.stats?.paidCount).toBe(5)
  })
  it('failed: any failed read gives NO figures (never zeros)', () => {
    for (const bad of [{ count: null, indexedCount: 1, sumPaise: 1 }, { count: 1, indexedCount: null, sumPaise: 1 }, { count: 1, indexedCount: 1, sumPaise: null }] as StatusReads[]) {
      const r = composePayoutTotals({ pending: bad, approved: ok(0), paid: ok(0), rejected: { count: 0, indexedCount: null, sumPaise: null } })
      expect(r).toMatchObject({ state: 'failed', stats: null })
      expect(r.issues[0]).toMatch(/^pending: read failed/)
    }
    expect(composePayoutTotals({ pending: ok(0), approved: ok(0), paid: ok(0), rejected: { count: null, indexedCount: null, sumPaise: null } }).state).toBe('failed')
  })
  it('P2.1F correction — a fractional amount, or an unfinished whole-paise check, is INCOMPLETE; a failed check is FAILED', () => {
    const R0 = { count: 0, indexedCount: null, sumPaise: null }
    const w = (scanned: number, notWhole = 0, capped = false) => ({ scanned, notWhole, capped })
    // all whole, all checked → exact
    expect(composePayoutTotals({ pending: { ...ok(2, 300), wholePaise: w(2) }, approved: { ...ok(0), wholePaise: w(0) }, paid: { ...ok(0), wholePaise: w(0) }, rejected: R0 }).state).toBe('exact')
    // 0.5 + 0.5 sums to a WHOLE number — only the per-record check catches it
    const frac = composePayoutTotals({ pending: { ...ok(2, 101), wholePaise: w(2, 2) }, approved: ok(0), paid: ok(0), rejected: R0 })
    expect(frac).toMatchObject({ state: 'incomplete', issues: ['pending: 2 request(s) have an amountPaise that is not a whole number of paise'] })
    expect(frac.stats?.pendingCount).toBe(2)
    const capped = composePayoutTotals({ pending: ok(0), approved: ok(0), paid: { ...ok(9, 900), wholePaise: w(5, 0, true) }, rejected: R0 })
    expect(capped.state).toBe('incomplete'); expect(capped.issues[0]).toMatch(/covered only the first 5/)
    expect(composePayoutTotals({ pending: ok(0), approved: { ...ok(1, 100), wholePaise: null }, paid: ok(0), rejected: R0 })).toMatchObject({ state: 'failed', stats: null })
    // rejected has no amount figure: its count stays exact whatever its amounts
    expect(composePayoutTotals({ pending: ok(0), approved: ok(0), paid: ok(0), rejected: { count: 3, indexedCount: null, sumPaise: null } }).state).toBe('exact')
  })
  it('P2.1F correction — the completeness count is a NUMERIC range (orderBy kept null / text amounts), plus the whole-paise scan', () => {
    const t = src('lib/settlements/payoutTotals.ts'), q = src('lib/settlements/payoutAmountQuality.ts')
    expect(t).not.toContain("orderBy('amountPaise')")
    expect(t).toContain('numericAmounts(base)'); expect(t).toContain('scanWholePaise(base)')
    expect(q).toContain("q.where('amountPaise', '>=', -Number.MAX_VALUE)")
    expect(q).toContain(".select('amountPaise').limit(cap + 1)")
    expect(t).toContain("sum(base)")                                                  // the sum itself is unchanged
  })
  it('a non-integer sum is not presented as exact paise', () => {
    expect(composePayoutTotals({ pending: ok(1, 10.5), approved: ok(0), paid: ok(0), rejected: { count: 0, indexedCount: null, sumPaise: null } }).state).toBe('incomplete')
  })
})

describe('releasableAmountPaise (pure) — what the release job moves for a row', () => {
  it('net less manual and partial gateway reversals, never negative', () => {
    expect(releasableAmountPaise({ netSettlementPaise: 9_000 })).toBe(9_000)
    expect(releasableAmountPaise({ netSettlementPaise: 9_000, manualRefund: { reversedNetPaise: 2_000 } })).toBe(7_000)
    expect(releasableAmountPaise({ netSettlementPaise: 9_000, gatewayPartialRefund: { reversedNetPaise: 3_600 } })).toBe(5_400)
    expect(releasableAmountPaise({ netSettlementPaise: 9_000, manualRefund: { reversedNetPaise: 9_500 } })).toBe(0)
    expect(releasableAmountPaise({})).toBe(0)
  })
  it('is the release job\'s own expression (the job is unchanged; this pins the two together)', () => {
    const job = src('lib/settlements/releaseFunds.ts')
    expect(job).toContain('const amt = Math.max(0, releasableNetAfterManualRefunds(fresh.netSettlementPaise,')
    expect(job).toContain('- gatewayPartialReversedNet((fresh as { gatewayPartialRefund?: unknown }).gatewayPartialRefund))')
    const helper = src('lib/settlements/releaseAmount.ts')
    expect(helper).toContain('Math.max(0, releasableNetAfterManualRefunds(net, manual) - gatewayPartialReversedNet(row.gatewayPartialRefund))')
  })
})

describe('bounded reads and honest states (SOURCE TEXT — not a runtime test)', () => {
  // P2.1B — the preview computation lives in lib/settlements/releasePreview.ts (the route calls it; same response)
  const preview = src('lib/settlements/releasePreview.ts')
  const settlements = src('app/api/admin/settlements/route.ts')
  const ui = src('app/(admin)/admin/finance/PageClient.tsx')
  it('the release preview reads at most PREVIEW_SCAN_CAP + 1 rows and ONE audit row', () => {
    expect(preview).toContain(".orderBy('paidAt', 'asc').limit(PREVIEW_SCAN_CAP + 1).get()")
    expect(preview).toContain(".where('action', '==', 'finance.release_funds').orderBy('createdAt', 'desc').limit(1).get()")
    expect(preview).not.toMatch(/\.where\('action', '==', 'finance\.release_funds'\)\s*\n?\s*\.get\(\)/)
    expect(preview).toContain('decideApprovalForRows(eligibleSnap.docs.map(')               // F-01 pin kept
  })
  it('the payout totals never come from a list page', () => {
    expect(settlements).toContain('readPayoutTotals()')
    expect(settlements).not.toContain('.limit(500)')
    expect(settlements).not.toMatch(/stats\.(pending|approved|paid)(Count|Paise)\s*(\+\+|\+=)/)
  })
  it('the console never recomputes payout totals in the browser; failures are shown, not zeroed', () => {
    expect(ui).not.toMatch(/next\.(pending|approved|paid)(Count|Paise)\s*(\+\+|--|\+=|-=)/)
    expect(ui).toContain('void fetchSettlements({ quiet: true })')
    expect(ui).toContain("statsState === 'failed'")
    expect(ui).not.toMatch(/stats\?\.(pending|approved|paid|rejected)Count \?\? 0/)
    expect(ui).not.toContain('// non-fatal — leave existing preview data visible')
  })
  it('the release history is Super Admin only and cursor-paged', () => {
    const hist = src('app/api/admin/finance/release-history/route.ts')
    expect(hist).toContain('requireSuperAdmin(req)')
    expect(hist).toContain('q.startAfter(c)')
    expect(hist).toContain('.limit(limit + 1)')
  })
})
