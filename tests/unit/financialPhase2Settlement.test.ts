// Financial remediation · Phase 2 — P2-3 (durable holds for captured but unfulfillable payments) and
// S-D6 (permanent add-on settlement errors are held, not retried forever): the error classifier and
// the source-level contracts. Behaviour on real Firestore: tests/emulator/financialPhase2Settlement.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureFinancialError: () => {}, captureError: () => {} }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_p2', RAZORPAY_KEY_SECRET: 'p2', razorpay: {} }))

import { PERMANENT_APPLY_ERRORS, permanentApplyError } from '@/lib/licensing/serviceOrderSettlement'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

describe('permanent vs transient apply errors', () => {
  it('the permanent list is EXACTLY what txnApplyServiceItems throws (a new throw there must be classified on purpose)', () => {
    const ledger = code('lib/licensing/serviceAllowanceLedger.ts')
    const body = ledger.slice(ledger.indexOf('export function txnApplyServiceItems('))
    const fn = body.slice(0, body.indexOf('\n}\n'))
    const thrown = [...fn.matchAll(/throw new Error\('([A-Z_]+)'\)/g)].map(m => m[1]).sort()
    expect(thrown).toEqual([...PERMANENT_APPLY_ERRORS].sort())
  })
  it('classifies only those messages as permanent; Firestore / network / unknown errors stay transient (retryable)', () => {
    for (const c of PERMANENT_APPLY_ERRORS) expect(permanentApplyError(new Error(c))).toBe(c)
    for (const e of [new Error('14 UNAVAILABLE: connection reset'), new Error('10 ABORTED: too much contention'), new Error('DEADLINE_EXCEEDED'),
      new Error('ledger_owner_mismatch'), new Error('LEDGER_OWNER_MISMATCH extra'), 'LEDGER_OWNER_MISMATCH', null, undefined, { message: 'SERVICE_NOT_RELEASED' }]) {
      expect(permanentApplyError(e)).toBeNull()
    }
  })
})

describe('the shared settlement module (no sweep, no gateway, no refunds)', () => {
  const src = stripComments(code('lib/licensing/serviceOrderSettlement.ts'))
  it('imports no gateway client, cron or scheduler, and never initiates a refund', () => {
    expect(src).not.toMatch(/@\/lib\/razorpay|payments\.refund|\.refund\(|runRefund|initiateRefund/)
    expect(src).not.toMatch(/cron|sweep\(|setInterval|setTimeout/)
  })
  it('settles only a CAPTURED payment — any other gateway status is no_action with no write', () => {
    expect(src).toContain("export async function settleCapturedCapacityPayment(input: CapturedPaymentInput): Promise<ServiceOrderSettlement> {\n  const { order } = input\n  if (input.gatewayStatus !== 'captured') return { kind: 'no_action', reason: 'not_captured' }")
    expect(src).toContain("export async function settleCapturedAddonPayment(input: CapturedPaymentInput): Promise<ServiceOrderSettlement> {\n  const { order } = input\n  if (input.gatewayStatus !== 'captured') return { kind: 'no_action', reason: 'not_captured' }")
  })
  it('checks the payment against the order (Razorpay order, INR, whole amount) BEFORE any apply', () => {
    for (const fn of ['settleCapturedCapacityPayment', 'settleCapturedAddonPayment']) {
      const body = src.slice(src.indexOf(`export async function ${fn}(`))
      expect(body.indexOf('const mismatch = await holdIfMismatched(input, razorpayAmountPaise)')).toBeGreaterThan(-1)
      expect(body.indexOf('const mismatch = await holdIfMismatched(input, razorpayAmountPaise)')).toBeLessThan(body.search(/await (applyCapacityChange|activateAddonOrder)\(/))
    }
  })
  it('a permanent apply error is held; anything else is rethrown (transient ⇒ the webhook answers non-2xx)', () => {
    expect(src.match(/const code = permanentApplyError\(err\)\n\s+if \(!code\) throw err/g)).toHaveLength(2)
  })
  it('every unfulfillable hold is re-checked inside its transaction (still created, same Razorpay order and amount)', () => {
    expect(src).toContain("onlyIfOrder: (o, holdId) => o?.status === 'created'\n      && (o?.manualRefundHoldId == null || o?.manualRefundHoldId === holdId)\n      && o?.razorpayOrderId === input.razorpayOrderId && o?.razorpayAmountPaise === amountPaise,")
  })
})

describe('the webhook uses the shared settlement and holds every permanent outcome', () => {
  const src = stripComments(code('app/api/webhooks/razorpay/route.ts') + code('lib/licensing/licencePaymentRecovery.ts'))   // F-05 — the recovery moved to the shared module
  it('capacity and add-on orders are settled ONLY through the shared functions', () => {
    expect(src).toContain('await settleCapturedCapacityPayment({')
    expect(src).toContain('await settleCapturedAddonPayment({')
    expect(src).not.toMatch(/await applyCapacityChange\(|await activateAddonOrder\(/)
  })
  it('licence activation: unresolved tier, underpaid and a permanent apply error are all HELD; other throws still retry', () => {
    expect(src).toContain("await holdUnfulfillableLicence(persisted, orderId, paymentId, razorpayAmountPaise, 'license_unresolved_tier', `tier:${String(persisted.tier)}`)")
    expect(src).toContain("await holdUnfulfillableLicence(persisted, orderId, paymentId, razorpayAmountPaise, 'order_underpaid', 'razorpay_amount_below_price')")
    expect(src).toContain("await holdUnfulfillableLicence(persisted, orderId, paymentId, razorpayAmountPaise, 'license_service_unapplicable', code.toLowerCase())")
    expect(src).toMatch(/const code = permanentApplyError\(err\)\n\s+if \(!code\) throw err/)
    expect(src).toContain("captureFinancialError(err, { scope: 'razorpay.license_recovery', orderId, paymentId })\n    return 'retry'")
  })
  it('a licence amount / currency mismatch is a durable payment-keyed review hold, never an activation', () => {
    expect(src).toContain('await holdMismatchedLicensePayment(persisted, orderId, paymentId, paymentAmount, paymentCurrency, razorpayAmountPaise)\n      return \'handled\'')
  })
  it('no captured payment is acknowledged unrecorded: the old "failed/refunded — nothing to recover" exit is gone', () => {
    expect(src).not.toContain("if (persisted.status !== 'created') return 'handled'")
    expect(src).toContain('const unpayable = await holdPaymentOnUnpayableOrder({')
    const settlement = stripComments(code('lib/licensing/serviceOrderSettlement.ts'))
    expect(settlement).not.toMatch(/return \{ kind: 'no_action', reason: `order_\$\{latest\.status\}` \}/)
    expect(settlement).toContain("if (!latest) return holdForReview(input, 'order_missing'")
    expect(settlement).toContain("throw new Error('SETTLEMENT_STATE_UNSTABLE')")
  })
  it('a failed licence settlement is answered 500 so Razorpay redelivers (unchanged contract)', () => {
    expect(src).toContain("if (recovered === 'retry') {\n      return NextResponse.json({ error: 'Temporary processing failure — please retry.' }, { status: 500 })")
  })
})

describe('the hold record carries the payment identity', () => {
  const src = code('lib/licensing/manualRefundHold.ts')
  it('the new reasons are additive and the hold keeps currency / purpose / failure detail', () => {
    for (const r of ['capacity_event_missing', 'order_underpaid', 'license_unresolved_tier', 'addon_unapplicable', 'capacity_service_unapplicable', 'license_service_unapplicable']) {
      expect(src).toContain(`| '${r}'`)
    }
    expect(src).toContain("...(input.details?.currency   ? { currency:   input.details.currency }   : {}),")
    expect(src).toContain("...(input.details?.purpose    ? { purpose:    input.details.purpose }    : {}),")
    expect(src).toContain("...(input.details?.failDetail ? { failReason: input.failReason, failDetail: input.details.failDetail } : {}),")
  })
  it('one deterministic hold per order (create-once), one review hold per PAYMENT', () => {
    expect(src).toContain('const holdId   = `license_hold_${input.orderDocId}`')
    expect(src).toContain('const holdId  = `license_review_${input.paymentId}`')
    expect(src).toContain("status:              'review',")
  })
})
