// Financial remediation · Phase 3 — the capacity / add-on recovery sweep: gateway lookup classification,
// the report-only default, and the source-level contracts (shared settlement only; no refunds, no expiry,
// no wallet). Behaviour on real Firestore: tests/emulator/financialPhase3Sweep.emu.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const h = vi.hoisted(() => ({ fetchPayments: (async () => ({ items: [] })) as (id: string) => Promise<unknown> }))
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureFinancialError: () => {}, captureError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_p3', RAZORPAY_KEY_SECRET: 'p3',
  razorpay: { orders: { fetchPayments: (id: string) => h.fetchPayments(id) } },
}))

import { fetchOrderPayments, lookupPaymentsWithTimeout } from '@/lib/licensing/serviceOrderSweep'
import { serviceOrderSweepMode } from '@/app/api/cron/service-orders-reconcile/route'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const P = (o: Record<string, unknown> = {}) => ({ id: 'pay_1', status: 'captured', amount: 23_600, currency: 'INR', order_id: 'order_1', ...o })

describe('the gateway lookup lists EVERY payment and trusts nothing it cannot verify', () => {
  beforeEach(() => { h.fetchPayments = async () => ({ items: [] }) })
  it('ok: every payment, whatever its amount, currency or status (a mismatched capture is still money)', async () => {
    h.fetchPayments = async () => ({ items: [P(), P({ id: 'pay_2', amount: 1, currency: 'USD' }), P({ id: 'pay_3', status: 'failed' })] })
    expect(await fetchOrderPayments('order_1')).toEqual({ state: 'ok', payments: [
      { id: 'pay_1', status: 'captured', amount: 23_600, currency: 'INR' },
      { id: 'pay_2', status: 'captured', amount: 1, currency: 'USD' },
      { id: 'pay_3', status: 'failed', amount: 23_600, currency: 'INR' },
    ] })
    h.fetchPayments = async () => ({ items: [] })
    expect(await fetchOrderPayments('order_1')).toEqual({ state: 'ok', payments: [] })
  })
  it('unknown — never "no payment" — for a failed call, an unusable response, a malformed item, or a payment of ANOTHER order', async () => {
    h.fetchPayments = async () => { throw new Error('ECONNRESET') }
    expect(await fetchOrderPayments('order_1')).toEqual({ state: 'unknown', why: 'lookup_failed' })
    for (const res of [null, {}, { items: 'x' }]) {
      h.fetchPayments = async () => res
      expect(await fetchOrderPayments('order_1')).toEqual({ state: 'unknown', why: 'unusable_response' })
    }
    for (const bad of [null, P({ id: '' }), P({ amount: '23600' }), P({ status: undefined }), P({ currency: null })]) {
      h.fetchPayments = async () => ({ items: [P(), bad] })
      expect(await fetchOrderPayments('order_1')).toEqual({ state: 'unknown', why: 'malformed_payment' })
    }
    h.fetchPayments = async () => ({ items: [P({ order_id: 'order_OTHER' })] })
    expect(await fetchOrderPayments('order_1')).toEqual({ state: 'unknown', why: 'payment_order_mismatch' })
  })
  it('a lookup slower than the timeout is a timeout (unknown), and a rejection is unknown', async () => {
    expect(await lookupPaymentsWithTimeout(() => new Promise(() => {}), 5)).toEqual({ state: 'timeout' })
    expect(await lookupPaymentsWithTimeout(() => Promise.reject(new Error('x')), 50)).toEqual({ state: 'unknown', why: 'lookup_failed' })
  })
})

describe('report-only unless explicitly enforced', () => {
  // F-08 B — the ONE shared parser (lib/cron/sweepMode.ts): normalized (trimmed, lower-cased) exact "enforce" only.
  it('only the normalized exact value "enforce" enforces', () => {
    for (const v of ['enforce', 'ENFORCE', 'Enforce', ' enforce', 'enforce ', 'enforce\n', 'enforce\r\n']) expect(serviceOrderSweepMode(v)).toBe('enforce')
    for (const v of [undefined, '', 'true', 'report', 'REPORT', '1', 'yes', 'on', 'enforced', '"enforce"', 'enforce # comment', 'enforce,report']) expect(serviceOrderSweepMode(v)).toBe('report')
  })
  // F-08 C — report mode's ONLY write is its own report state (`<statePath>_report`), never the enforcement checkpoints.
  it('report mode settles nothing: no lease, no enforcement checkpoint, no settlement, no recovery case', () => {
    const src = stripComments(code('lib/licensing/serviceOrderSweep.ts'))
    expect(src).toContain("const persist = mode === 'enforce'")
    expect(src).toContain('if (persist && !(await acquireSweepLease(')
    expect(src).toContain('if (!persist) { note(r.planned,')
    expect(src.match(/if \(o\.persist && /g)).toHaveLength(2)
    expect(src).toContain('if (persist) await releaseSweepLease(')
    expect(src).toContain('if (!persist || verdict === null) return')          // recovery cases: enforce only
    expect(src).toContain('if (reason && persist) {')                          // history enrolment: enforce only
    expect(src).toContain("export const SERVICE_REPORT_STATE_SUFFIX = '_report'")
    expect(src).toMatch(/persist\s*\? walkPage\(statePath, walk, base, \{ limit, deadline, clock, checkpointEvery, persist \}, fn\)\s*: reportWalk\(reportPath,/)
  })
})

describe('the sweep settles ONLY through the shared settlement — no refunds, no expiry, no wallet', () => {
  const src = stripComments(code('lib/licensing/serviceOrderSweep.ts'))
  it('imports the shared dispatcher and calls it for every captured payment, the order re-read first', () => {
    // OP-A3 · PAY-9 — the sweep reaches the SAME shared dispatcher through its capture-after-refund guard, which delegates
    // to settleServiceOrderCapture unchanged (lib/licensing/captureAfterRefund.ts)
    expect(src).toContain("import { recoverLicensePaymentCapturedGuarded, settleServiceOrderCaptureGuarded } from './captureAfterRefund'")
    expect(src).toMatch(/const fresh = await adminDb\.collection\(LICENSE_ORDERS_COLLECTION\)[^\n]*\.doc\(o\.orderId\)\.get\(\)[\s\S]*?tally\(await settleServiceOrderCaptureGuarded\(\{/)
    expect(code('lib/licensing/captureAfterRefund.ts')).toMatch(/export async function settleServiceOrderCaptureGuarded[\s\S]*?s = await settleServiceOrderCapture\(input\)/)
    expect(src).not.toMatch(/applyCapacityChange|activateAddonOrder|recordManualRefundHold|recordLicensePaymentReview/)
  })
  it('never refunds, expires, credits or debits anything', () => {
    expect(src).not.toMatch(/\.refund\(|payments\.refund|expire[A-Z]\w*\(|status: 'expired'|balancePaise|organizerWallets|walletTransactions/)
  })
  it('settles only CAPTURED payments; authorised / none / unknown write nothing', () => {
    expect(src).toContain("const captured = found.payments.filter(p => p.status === 'captured')")
    expect(src).toContain("gatewayStatus: 'captured', source: 'sweep',")
  })
  it('the shared dispatcher keeps the webhook rules and confirms "already" against the payment', () => {
    const s = stripComments(code('lib/licensing/serviceOrderSettlement.ts'))
    expect(s).toContain('export async function settleServiceOrderCapture(input: CapturedPaymentInput): Promise<ServiceOrderSettlement> {')
    expect(s).toContain("if (applied.kind === 'already') return confirmAlready(input, razorpayAmountPaise, 'capacity_already_applied')")
    expect(s).toContain("if (r === 'already') return confirmAlready(input, razorpayAmountPaise, 'addon_already_applied')")
  })
})

describe('the cron route and its schedule', () => {
  it('authenticates first (fail closed), is metered, and reads the mode from the deployment', () => {
    const src = stripComments(code('app/api/cron/service-orders-reconcile/route.ts'))
    expect(src.indexOf('if (!isAuthorizedCron(req)) return cronUnauthorized()')).toBeLessThan(src.indexOf('await sweepServiceOrders('))
    expect(src).toContain("mode: serviceOrderSweepMode(process.env.SERVICE_ORDER_SWEEP_MODE)")
    expect(src).toContain("export const POST = withCronMetrics('service-orders-reconcile', handle)")
    expect(src).toContain('export const maxDuration = 60')
  })
  it('is scheduled once in Group B and registered for staleness alerts', () => {
    const wf = code('.github/workflows/cron-recovery.yml')
    expect(wf.match(/\/api\/cron\/service-orders-reconcile/g)).toHaveLength(1)
    const hm = code('lib/operations/healthMetrics.ts')
    expect(hm).toContain("'service-orders-reconcile': 10 * MIN,")
  })
})
