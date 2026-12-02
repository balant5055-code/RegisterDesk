// RD-COUPON-COMBINED · Stage 7 — the organizer coupon UI shows the SERVER's verdict and sends only an accepted code.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { appliedCouponCode, payableWithCoupon, couponReductionPaise, couponStorageKey, type CouponQuoteView } from '@/components/wizard/CouponCodeField'

const code = (p: string) => readFileSync(p, 'utf8')
const totals = { listTaxablePaise: 100_000, listGstPaise: 18_000, listTotalPaise: 118_000, eligibleTaxablePaise: 100_000, discountTaxablePaise: 15_000, netTaxablePaise: 85_000, netGstPaise: 15_300, payablePaise: 100_300 }
const combined: CouponQuoteView = { code: 'SAVE15', state: 'applied', scope: 'combined', type: 'percentage', value: 15, lines: [], totals }
const legacy: CouponQuoteView = { code: 'OLD10', state: 'applied_legacy', discountPaise: 5_000, activationAfterPaise: 45_000 }
const refused: CouponQuoteView = { code: 'NOPE', state: 'refused', failure: 'not_active', message: 'Paused', retryable: false }

describe('coupon helpers', () => {
  it('only a code the server ACCEPTED for the same requested code is ever sent', () => {
    expect(appliedCouponCode(combined, 'SAVE15')).toBe('SAVE15')
    expect(appliedCouponCode(legacy, 'OLD10')).toBe('OLD10')
    expect(appliedCouponCode(refused, 'NOPE')).toBeNull()
    expect(appliedCouponCode(combined, 'OTHER')).toBeNull()      // stale verdict for a different code
    expect(appliedCouponCode(combined, null)).toBeNull()
    expect(appliedCouponCode({ code: 'X', state: 'legacy' }, 'X')).toBeNull()
  })
  it('payable: combined = the server payable; legacy = list − activation discount; refused = list', () => {
    expect(payableWithCoupon(118_000, combined, 'SAVE15')).toBe(100_300)
    expect(payableWithCoupon(60_000, legacy, 'OLD10')).toBe(55_000)
    expect(payableWithCoupon(118_000, refused, 'NOPE')).toBe(118_000)
    expect(payableWithCoupon(118_000, combined, null)).toBe(118_000)
    expect(couponReductionPaise(combined, 'SAVE15')).toBe(17_700)
    expect(couponReductionPaise(refused, 'NOPE')).toBe(0)
  })
  it('D12 — the code is remembered per tab in sessionStorage only', () => {
    expect(couponStorageKey('d1')).toBe('rd.coupon.d1')
    const f = code('components/wizard/CouponCodeField.tsx')
    expect(f).toContain('window.sessionStorage')
    expect(f).not.toMatch(/localStorage|document\.cookie/)
  })
})

describe('admin', () => {
  const page = code('app/(admin)/admin/license-center/PageClient.tsx')
  it('a fixed amount typed in ₹ is sent as integer paise (was sent as typed — 100× too small)', () => {
    expect(page).toContain("value: type === 'free' ? 0 : type === 'fixed' ? Math.round(Number(value) * 100) : Number(value),")
    expect(page).toContain("const paiseOrNull = (v: string): number | null => (v.trim() === '' ? null : Math.round(Number(v) * 100))")
  })
  it('scope is chosen at creation, shown everywhere, converted only by clone; edits warn about frozen terms', () => {
    expect(page).toContain('data-testid="coupon-scope"')
    expect(page).toContain("extra = { newCode, scope: sc }")
    expect(page).toContain('data-testid="coupon-edit-warning"')
    expect(page).toContain("'Amount (₹, before GST)'")
  })
  it('D9 — allowFreeOrder is a separate toggle, default OFF', () => {
    const ed = code('app/(admin)/admin/business-configuration/LicensingEditor.tsx')
    expect(ed).toContain('<Toggle checked={coupons.allowFreeOrder === true} onChange={v => setCoupon({ allowFreeOrder: v })} />')
    expect(code('lib/config/businessConfig.ts')).toMatch(/allowFreeOrder:\s*false/)
  })
})

describe('surfaces', () => {
  it('the cost summary no longer prices coupons itself — the quote carries the verdict', () => {
    const s = code('components/wizard/LicenseCostSummary.tsx')
    expect(s).not.toContain('/api/licensing/coupons/validate')
    expect(s).toContain('const payNow = payable ? payableWithCoupon(payable.totalPaise, coupon, couponCode) : null')
    expect(s).toContain('const couponAllowed = !!draftId && !!payable && payable.totalPaise > 0')
  })
  it('License & Services sends the code with every quote and only the accepted code to the purchase', () => {
    const s = code('components/wizard/LicenseServicesStep.tsx')
    expect(s).toContain('services: selection, ...(couponCode ? { couponCode } : {}) }')
    expect(s).toContain('appliedCouponCode(quote!.coupon, couponCode)')
    expect(s).toContain('couponCode={purchaseCouponCode}')
  })
  it('the dashboard capacity manager sends the accepted code + displayed payable and confirms a free order with no payment', () => {
    const s = code('components/dashboard/EventCapacityManager.tsx')
    expect(s).toContain("fetch('/api/licensing/capacity/quote'")
    expect(s).toContain('if (data.freeCoupon && data.orderId) { await confirm(data.orderId); return }')
    expect(s).toContain('disabled={busy || unchanged || couponPending}')
  })
})
