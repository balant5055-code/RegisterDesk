// P2.1B — Financial Operations: the PURE metric contract and India-time ranges, plus SOURCE-TEXT checks that the
// overview stays read-only and never sums release-run audit rows. Source-text cases read files; the behaviour is proved
// on the emulator in tests/emulator/p21bFinancialOperations.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { composeSumMetric, composeCountMetric, addMetrics, weakestState, failedMetric } from '@/lib/finance/metric'
import { resolveRange, istDay, istMidnight, IST_OFFSET_MS } from '@/lib/finance/dateRange'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

describe('composeSumMetric (pure) — exact zero vs failed vs incomplete', () => {
  it('a genuine zero is exact (value 0)', () => {
    const m = composeSumMetric({ basis: 'b', count: 0, indexedCount: 0, sums: [{ label: 'x', value: 0 }] })
    expect(m).toMatchObject({ state: 'exact', valuePaise: 0, count: 0, currency: 'INR', issues: [] })
  })
  it('signed parts: net − manual − partial', () => {
    const m = composeSumMetric({ basis: 'b', count: 3, indexedCount: 3, sums: [{ label: 'net', value: 27_000 }, { label: 'm', value: 2_000, sign: -1 }, { label: 'p', value: 3_600, sign: -1 }] })
    expect(m).toMatchObject({ state: 'exact', valuePaise: 21_400 })
  })
  it('ANY failed read (a query error, a missing index) ⇒ failed, value null — never 0', () => {
    for (const bad of [
      { count: null, indexedCount: 1, sums: [{ label: 'x', value: 1 }] },
      { count: 1, indexedCount: null, sums: [{ label: 'x', value: 1 }] },
      { count: 1, indexedCount: 1, sums: [{ label: 'x', value: null }] },
    ]) {
      const m = composeSumMetric({ basis: 'b', ...bad })
      expect(m.state).toBe('failed'); expect(m.valuePaise).toBeNull(); expect(m.issues[0]).toMatch(/^read failed/)
    }
  })
  it('records missing from the amount index ⇒ incomplete, named', () => {
    const m = composeSumMetric({ basis: 'b', count: 5, indexedCount: 4, sums: [{ label: 'x', value: 400 }] })
    expect(m).toMatchObject({ state: 'incomplete', valuePaise: 400, issues: ['1 record(s) carry no usable amount — the sum excludes them'] })
  })
  it('no completeness check requested (optional field, absent = 0) stays exact', () => {
    expect(composeSumMetric({ basis: 'b', count: 5, sums: [{ label: 'x', value: 0 }] }).state).toBe('exact')
  })
})

describe('count metrics, combining disjoint parts, the weakest state', () => {
  it('count-only metric', () => {
    expect(composeCountMetric('b', 7)).toMatchObject({ unit: 'count', count: 7, valuePaise: null, state: 'exact' })
    expect(composeCountMetric('b', null)).toMatchObject({ unit: 'count', state: 'failed', count: null })
  })
  it('addMetrics: values add; the state is the weakest; a failed part fails the whole (no partial sum)', () => {
    const a = composeSumMetric({ basis: 'a', count: 1, sums: [{ label: 'x', value: 100 }] })
    const lb = { ...composeSumMetric({ basis: 'b', count: 1, sums: [{ label: 'x', value: 50 }] }), state: 'lower_bound' as const }
    expect(addMetrics('t', [a, lb])).toMatchObject({ valuePaise: 150, count: 2, state: 'lower_bound' })
    expect(addMetrics('t', [a, failedMetric('f', 'read failed')])).toMatchObject({ valuePaise: null, state: 'failed' })
    expect(weakestState(['exact', 'incomplete', 'lower_bound'])).toBe('incomplete')
  })
})

describe('resolveRange (pure) — India-time calendar days, half-open', () => {
  // 2026-11-05 23:59:59.999 IST = 18:29:59.999Z · 2026-11-06 00:00 IST = 18:30:00Z
  const lastMsOf5th = Date.UTC(2026, 10, 5, 18, 29, 59, 999)
  const firstMsOf6th = Date.UTC(2026, 10, 5, 18, 30, 0, 0)
  it('today flips at IST midnight, not UTC midnight', () => {
    const a = resolveRange({ preset: 'today', nowMs: lastMsOf5th })
    const b = resolveRange({ preset: 'today', nowMs: firstMsOf6th })
    expect(a).toMatchObject({ ok: true, range: { fromDay: '2026-11-05', toDay: '2026-11-05', fromMs: Date.UTC(2026, 10, 4, 18, 30), toMs: firstMsOf6th } })
    expect(b).toMatchObject({ ok: true, range: { fromDay: '2026-11-06', toDay: '2026-11-06' } })
  })
  it('7d / 30d end today (inclusive); this month spans the IST month', () => {
    expect(resolveRange({ preset: '7d', nowMs: lastMsOf5th })).toMatchObject({ range: { fromDay: '2026-10-30', toDay: '2026-11-05' } })
    expect(resolveRange({ preset: '30d', nowMs: lastMsOf5th })).toMatchObject({ range: { fromDay: '2026-10-07', toDay: '2026-11-05' } })
    expect(resolveRange({ preset: 'month', nowMs: lastMsOf5th })).toMatchObject({ range: { fromDay: '2026-11-01', toDay: '2026-11-30', fromMs: Date.UTC(2026, 9, 31, 18, 30) } })
    // 1 Nov 00:10 IST is still 31 Oct in UTC — the month is November
    expect(resolveRange({ preset: 'month', nowMs: Date.UTC(2026, 9, 31, 18, 40) })).toMatchObject({ range: { fromDay: '2026-11-01' } })
  })
  it('custom: inclusive days, validated', () => {
    const now = lastMsOf5th
    expect(resolveRange({ preset: 'custom', from: '2026-10-15', to: '2026-10-15', nowMs: now })).toMatchObject({ ok: true, range: { fromMs: Date.UTC(2026, 9, 14, 18, 30), toMs: Date.UTC(2026, 9, 15, 18, 30) } })
    expect(resolveRange({ preset: 'custom', from: '2026-10-16', to: '2026-10-15', nowMs: now })).toMatchObject({ ok: false })
    expect(resolveRange({ preset: 'custom', from: '2026-11-01', to: '2026-11-07', nowMs: now })).toMatchObject({ ok: false })   // after today
    expect(resolveRange({ preset: 'custom', from: '2025-01-01', to: '2026-11-01', nowMs: now })).toMatchObject({ ok: false })   // > 366 days
    expect(resolveRange({ preset: 'custom', from: '2026-02-30', to: '2026-03-01', nowMs: now })).toMatchObject({ ok: false })   // not a date
    expect(resolveRange({ preset: 'weekly' })).toMatchObject({ ok: false })
    expect(resolveRange({ preset: null })).toMatchObject({ ok: true, range: { preset: 'all', fromMs: null, toMs: null } })
  })
  it('helpers', () => {
    expect(istMidnight('2026-11-05')).toBe(Date.UTC(2026, 10, 5) - IST_OFFSET_MS)
    expect(istDay(firstMsOf6th)).toBe('2026-11-06')
    expect(istDay(lastMsOf5th)).toBe('2026-11-05')
  })
})

describe('read-only and authoritative (SOURCE TEXT — not a runtime test)', () => {
  const overview = src('lib/finance/operationsOverview.ts')
  const route = src('app/api/admin/finance/operations-overview/route.ts')
  const ui = src('app/(admin)/admin/finance/operations/PageClient.tsx')
  it('the overview writes nothing and never sums release-run audit rows', () => {
    expect(overview).not.toMatch(/\.(set|update|add|delete)\(|runTransaction|batch\(\)/)
    expect(overview).not.toContain('adminAuditLogs')
    expect(overview).toContain("adminDb.collection('settlementReleases')")
    expect(overview).not.toMatch(/organizerRevenueWallets[\s\S]{0,200}pendingPaise/)    // pending comes from the ledger, not wallets
  })
  it('it reuses the release job amount, the release preview and the payout totals', () => {
    expect(overview).toContain("import { readPayoutTotals } from '@/lib/settlements/payoutTotals'")
    expect(overview).toContain('releasableAmountPaise')
    expect(overview).toContain('computeReleasePreview()')
    expect(src('app/api/admin/finance/release-preview/route.ts')).toContain('computeReleasePreview()')
  })
  it('the route is Super Admin only; the page has no money-moving action', () => {
    expect(route).toContain('requireSuperAdmin(req)')
    expect(ui).not.toMatch(/release-funds|\/api\/admin\/settlements\/|method:\s*'(POST|PATCH|DELETE)'/)
    expect(ui).toContain('Available wallet balance (balance-based)')
  })
  it('refund coverage: the gateway-refund collection name matches its source; the non-queryable gap stays declared', () => {
    expect(src('lib/payments/gatewayRefunds.ts')).toContain("export const GATEWAY_REFUNDS = 'gatewayRefunds'")
    expect(overview).toContain("const GATEWAY_REFUNDS = 'gatewayRefunds'")
    expect(overview).toContain("refundCoverage: { complete: false")
    expect(overview).toContain("'partialOperationsDirect', unavailableMetric(")
    expect(overview).toContain("'license_payment_review'")                                   // every failedRefunds kind
  })
  it('the held total inherits a lower bound from a capped dispute part (no exact-looking combined sum)', () => {
    expect(overview).toContain('const heldTotal = addMetrics(')
    expect(ui).toContain("c.held.total.state === 'lower_bound' ? 'at least ' : ''")
  })
  it('a failed load drops the previous figures (the error banner never sits over stale numbers)', () => {
    expect(ui).toContain('else { setData(null); setError(r.error) }')
  })
  it('navigation has the Financial Operations entry under Finance', () => {
    const nav = src('config/navigation.ts')
    expect(nav).toContain("ADMIN_FINANCE_OPERATIONS:    '/admin/finance/operations'")
    expect(nav).toContain("{ label: 'Financial Operations', href: ROUTES.ADMIN_FINANCE_OPERATIONS")
  })
})
