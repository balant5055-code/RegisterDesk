// OP-A3 · PAY-9 — the pure capture-after-refund rule, and the source contracts that put both guards on EVERY licence
// settlement path (webhook, browser confirms, self-heal, both sweep entries).

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_unit', RAZORPAY_KEY_SECRET: 'unit', razorpay: {} }))
import { classifyPreSettlementRefund } from '@/lib/licensing/captureAfterRefund'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8')

describe('classifyPreSettlementRefund', () => {
  const c = (x: Partial<Parameters<typeof classifyPreSettlementRefund>[0]>) => classifyPreSettlementRefund({ chargedPaise: 10_000, processedPaise: 0, pendingPaise: 0, ...x })
  it('full: recorded processed ≥ charged, the gateway\'s own refunded amount, or status refunded', () => {
    expect(c({ processedPaise: 10_000 })).toBe('full')
    expect(c({ processedPaise: 12_000 })).toBe('full')
    expect(c({ gateway: { status: 'captured', amountRefundedPaise: 10_000 } })).toBe('full')
    expect(c({ gateway: { status: 'refunded', amountRefundedPaise: 0 } })).toBe('full')
  })
  it('pending_full: a refund still pending that would cover the charge (ambiguous — never activated)', () => {
    expect(c({ pendingPaise: 10_000 })).toBe('pending_full')
    expect(c({ processedPaise: 4_000, pendingPaise: 6_000 })).toBe('pending_full')
  })
  it('partial / none proceed (LIC-1 policy handles partial money after activation)', () => {
    expect(c({ processedPaise: 1 })).toBe('partial')
    expect(c({ gateway: { status: 'captured', amountRefundedPaise: 500 } })).toBe('partial')
    expect(c({ pendingPaise: 2_000 })).toBe('none')
    expect(c({})).toBe('none')
  })
  it('an unknown charge never turns money into a FULL refund', () => {
    expect(classifyPreSettlementRefund({ chargedPaise: null, processedPaise: 50_000, pendingPaise: 0 })).toBe('partial')
  })
})

describe('source contracts — both guards on every settlement path', () => {
  it('webhook: the capture recovery is the guarded wrapper', () => {
    const w = src('app/api/webhooks/razorpay/route.ts')
    expect(w).toContain('await recoverLicensePaymentCapturedGuarded(orderId, paymentId, paymentAmount, paymentCurrency)')
    expect(w).not.toMatch(/await recoverLicensePaymentCaptured\(/)
  })
  it('sweeps: both entries are guarded', () => {
    const s = src('lib/licensing/serviceOrderSweep.ts')
    expect(s).toContain('await settleServiceOrderCaptureGuarded({')
    expect(s).toContain("await recoverLicensePaymentCapturedGuarded(rzp, p.id, p.amount, p.currency, 'sweep')")
    expect(s).not.toMatch(/await settleServiceOrderCapture\(|await recoverLicensePaymentCaptured\(/)
  })
  it('self-heal: guarded BEFORE activateLicenseOrder, checked after', () => {
    const s = src('lib/licensing/activationSelfHeal.ts')
    expect(s.indexOf('guardLicenceCapture(')).toBeGreaterThan(0)
    expect(s.indexOf('guardLicenceCapture(')).toBeLessThan(s.indexOf('await activateLicenseOrder('))
    expect(s).toContain('await settleRefundsAfterActivation(lookup.paymentId')
  })
  it('browser confirms: guarded right after the payment fetch, before any captured / authorized decision; checked after', () => {
    const a = src('app/api/licensing/checkout/confirm/route.ts')
    expect((a.match(/guardConfirmCapture\(/g) ?? []).length).toBe(2)
    expect((a.match(/await settleRefundsAfterActivation\(/g) ?? []).length).toBe(2)
    const addon = a.slice(a.indexOf('pay = await razorpay.payments.fetch(aPaymentId)'))
    expect(addon.indexOf('guardConfirmCapture(')).toBeLessThan(addon.indexOf("pay.status === 'captured'"))
    const act = a.slice(a.indexOf('payment = await razorpay.payments.fetch(paymentId)'))
    expect(act.indexOf('guardConfirmCapture(')).toBeLessThan(act.indexOf("payment.status === 'authorized'"))
    const c = src('app/api/licensing/capacity/confirm/route.ts')
    const cap = c.slice(c.indexOf('payment = await razorpay.payments.fetch(paymentId)'))
    expect(cap.indexOf('guardConfirmCapture(')).toBeGreaterThan(0)
    expect(cap.indexOf('guardConfirmCapture(')).toBeLessThan(cap.indexOf("payment.status === 'authorized'"))
    expect(c).toContain('await settleRefundsAfterActivation(paymentId, rzpOrderId)')
  })
  it('the shared settlement functions themselves are unchanged (guards wrap them)', () => {
    expect(src('lib/licensing/licencePaymentRecovery.ts')).not.toContain('PAY-9')
    expect(src('lib/licensing/serviceOrderSettlement.ts')).not.toContain('PAY-9')
  })
})

describe('source contracts — the in-transaction refusal sits before the FIRST write of every activation transaction', () => {
  const fnBody = (file: string, sig: string) => {
    const s = src(file)
    const at = s.indexOf(sig)
    expect(at, `${sig} in ${file}`).toBeGreaterThan(-1)
    const next = s.indexOf('\nexport ', at + sig.length)
    return s.slice(at, next === -1 ? undefined : next)
  }
  for (const [file, sig] of [
    ['lib/licensing/finalizeLicensePurchase.ts', 'export async function activateLicenseOrder('],
    ['lib/licensing/capacityChange.ts', 'export async function applyCapacityChange('],
    ['lib/licensing/draftCommerce.ts', 'export async function activateAddonOrder('],
  ] as const) {
    it(`${sig.replace('export async function ', '').replace('(', '')}: asserted inside the transaction, before any txn write`, () => {
      const body = fnBody(file, sig)
      const check = body.indexOf('await txnAssertNotRefundedBeforeSettlement(txn, input.razorpayPaymentId,')
      const firstWrite = body.search(/\btxn\.(set|update|create|delete)\(/)
      expect(check).toBeGreaterThan(-1)
      expect(firstWrite).toBeGreaterThan(check)
      expect(body.indexOf('runTransaction')).toBeLessThan(check)
    })
  }
  it('every guarded entry converts the in-transaction refusal into a RECORDED refusal (no endless redelivery)', () => {
    const g = src('lib/licensing/captureAfterRefund.ts')
    expect(g).toMatch(/if \(r === 'retry'\) \{[\s\S]*?guardLicenceCapture\([\s\S]*?return 'handled'/)
    expect(g).toMatch(/err instanceof RefundedBeforeSettlementError\)\) throw err[\s\S]*?guardLicenceCapture\([\s\S]*?kind: 'no_action'/)
    const h = src('lib/licensing/activationSelfHeal.ts')
    expect(h).toMatch(/err instanceof RefundedBeforeSettlementError\)\) throw err[\s\S]*?guardLicenceCapture\([\s\S]*?return 'unapplied'/)
  })
})
