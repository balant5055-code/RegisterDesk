// OP-A3 · LIC-3 — source contracts: a capacity payment applies once (the paid check and every write share ONE
// transaction), and the browser confirm holds a second verified capture exactly as the webhook / sweep / licence
// confirm do. Behaviour is proved on the emulator (tests/emulator/opA3Lic3DuplicateCapacityPayment.emu.test.ts).

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8')

describe('OP-A3 · LIC-3 · capacity confirm duplicate payment', () => {
  const route = src('app/api/licensing/capacity/confirm/route.ts')

  it('a different verified capture on an already-paid order is held (payment-keyed duplicate) and refused with 409', () => {
    expect(route).toMatch(/if \(applied\.kind === 'already' && paymentId && rzpOrderId && razorpayAmountPaise > 0\) \{[\s\S]*?doc\(orderId\)\.get\(\)[\s\S]*?credited && credited !== paymentId && nowOrder\?\.razorpayOrderId === rzpOrderId[\s\S]*?recordDuplicateLicensePayment\(\{[\s\S]*?detectedBy: 'confirm'[\s\S]*?code: 'PAYMENT_HELD'[\s\S]*?status: 409/)
  })

  it('the duplicate check runs AFTER the apply and BEFORE the success answer and the PAY-9 post-check', () => {
    const apply = route.indexOf('const applied = await applyCapacityChange(')
    const dup = route.indexOf('recordDuplicateLicensePayment({')
    const post = route.indexOf('await settleRefundsAfterActivation(paymentId, rzpOrderId)')
    const ok = route.indexOf('success: true,')
    expect(apply).toBeGreaterThan(-1)
    expect(dup).toBeGreaterThan(apply)
    expect(post).toBeGreaterThan(dup)
    expect(ok).toBeGreaterThan(post)
  })

  it('the payment is verified (signature + fetched captured / same order / amount / INR) BEFORE any apply', () => {
    const verify = route.indexOf('verifier.verifySignature({ orderId: rzpOrderId, paymentId, signature })')
    const matches = route.indexOf("payment.currency === 'INR' && payment.amount === razorpayAmountPaise && payment.order_id === expectedOrderId")
    const apply = route.indexOf('const applied = await applyCapacityChange(')
    expect(verify).toBeGreaterThan(-1)
    expect(matches).toBeGreaterThan(verify)
    expect(apply).toBeGreaterThan(matches)
  })

  it('applyCapacityChange: the paid short-circuit precedes every write, all inside one transaction (exactly-once)', () => {
    const s = src('lib/licensing/capacityChange.ts')
    const at = s.indexOf('export async function applyCapacityChange(')
    const body = s.slice(at, s.indexOf('\nexport ', at + 10))
    const txn = body.indexOf('adminDb.runTransaction')
    const paid = body.indexOf("if (order.status === 'paid') {")
    const firstWrite = body.search(/\btxn\.(set|update|create|delete)\(/)
    expect(txn).toBeGreaterThan(-1)
    expect(paid).toBeGreaterThan(txn)
    expect(firstWrite).toBeGreaterThan(paid)
    // the capacity is an ABSOLUTE value guarded by the priced-from capacity — a second order quoted from the same value is stale
    expect(body).toContain('if (currentCapacityFromEvent(ev) !== snap.previousCapacity) {')
    expect(body).toMatch(/txn\.set\(eventRef\(eventId\), \{\s*totalCapacity:\s*snap\.capacity,/)
  })

  it('a Razorpay order is attached to a capacity order only once (one Razorpay order ⇔ one cap_ order)', () => {
    const s = src('lib/licensing/capacityChange.ts')
    expect(s).toMatch(/export async function attachCapacityRazorpayOrder[\s\S]*?\(c\.razorpayOrderId != null && c\.razorpayOrderId !== ''\)\) return false/)
  })
})
