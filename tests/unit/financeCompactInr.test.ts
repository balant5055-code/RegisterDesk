// P2.1A — the organizer finance compact rupee formatter (lib/finance/format.ts). It used ₹10,00,000 as "one lakh", so
// ₹10,00,000 read "₹1.00L" (ten times too low) and ₹1,00,000–₹9,99,999 read as thousands. Inputs are integer PAISE.

import { describe, it, expect } from 'vitest'
import { formatCompactINR } from '@/lib/finance/format'

const rupees = (r: number) => formatCompactINR(Math.round(r * 100))

describe('formatCompactINR — Indian K / L / Cr units', () => {
  it('below ₹1,000: the exact amount', () => {
    expect(rupees(0)).toBe('₹0.00')
    expect(rupees(999)).toBe('₹999.00')
    expect(rupees(999.99)).toBe('₹999.99')
    expect(formatCompactINR(5)).toBe('₹0.05')
  })
  it('thousands', () => {
    expect(rupees(1_000)).toBe('₹1.00K')
    expect(rupees(1_234.56)).toBe('₹1.23K')
    expect(rupees(1_235)).toBe('₹1.24K')                  // half rounds up
    expect(rupees(99_990)).toBe('₹99.99K')
  })
  it('a value that rounds to 100.00K is shown as 1.00L (never "₹100.00K")', () => {
    expect(rupees(99_999)).toBe('₹1.00L')
    expect(rupees(99_999.99)).toBe('₹1.00L')
  })
  it('lakhs — the defect: ₹10,00,000 is 10 lakh', () => {
    expect(rupees(1_00_000)).toBe('₹1.00L')
    expect(rupees(9_99_999)).toBe('₹10.00L')
    expect(rupees(10_00_000)).toBe('₹10.00L')
    expect(rupees(25_50_000)).toBe('₹25.50L')
  })
  it('crores', () => {
    expect(rupees(1_00_00_000)).toBe('₹1.00Cr')
    expect(rupees(99_99_999)).toBe('₹1.00Cr')               // 99.99999L rounds to 100.00L ⇒ 1.00Cr
    expect(rupees(12_34_56_789.12)).toBe('₹12.35Cr')
  })
  it('negative values keep their sign', () => {
    expect(rupees(-150)).toBe('−₹150.00')
    expect(rupees(-1_500)).toBe('−₹1.50K')
    expect(rupees(-10_00_000)).toBe('−₹10.00L')
  })
  it('paise precision: integer arithmetic, no float drift', () => {
    expect(formatCompactINR(1)).toBe('₹0.01')
    expect(formatCompactINR(99_999)).toBe('₹999.99')
    expect(formatCompactINR(100_000)).toBe('₹1.00K')
    expect(formatCompactINR(0.1 + 0.2)).toBe('₹0.00')     // fractional paise are rounded to whole paise first
  })
  it('a non-finite input is never shown as an amount', () => {
    expect(formatCompactINR(NaN)).toBe('—')
    expect(formatCompactINR(Infinity)).toBe('—')
  })
})
