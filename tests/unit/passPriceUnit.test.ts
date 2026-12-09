// F1 · Pass price unit — the stored pass price is RUPEES at every layer that writes it.
//
// Production defect (release 1b5498a): the organizer Passes tab rendered a ₹500 pass as
// "₹5" and a ₹1 pass as "₹0", and the Settings tab rendered the ₹1 pass as "₹0.01". Both
// organizer displays divided `pricing.passes[].price` by 100, treating it as paise. The
// pass editor ("Price (₹)"), the value rules (MAX_PRICE_RUPEES), the public page and the
// checkout (`resolveEffectivePassPricePaise` = rupees × 100) all treat it as rupees.
//
// This file pins the unit at both ends: the display shows rupees, and checkout still
// converts the SAME stored number to paise exactly as before (payment logic unchanged).

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { formatPassPrice } from '@/lib/passes/passView'
import { resolveEffectivePassPricePaise, resolveEffectivePriceRupees } from '@/lib/pricing/earlyBird'

const read  = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const PASSES_TAB   = strip(read('app/(dashboard)/dashboard/events/[eventId]/tabs/PassesTab.tsx'))
const SETTINGS_TAB = strip(read('app/(dashboard)/dashboard/events/[eventId]/tabs/SettingsTab.tsx'))

// Intl inserts a narrow no-break space in some runtimes; compare on visible characters.
const norm = (s: string) => s.replace(/\s/g, '')

describe('formatPassPrice renders the stored RUPEE value', () => {
  it.each([
    [1,      '₹1'],
    [250,    '₹250'],
    [500,    '₹500'],
    [1000,   '₹1,000'],
    [499.5,  '₹499.50'],
    [499.99, '₹499.99'],
    [100000, '₹1,00,000'],
  ])('%s → %s', (stored, shown) => {
    expect(norm(formatPassPrice(stored))).toBe(shown)
  })

  it('zero (and anything not a positive number) is Free', () => {
    expect(formatPassPrice(0)).toBe('Free')
    expect(formatPassPrice(-5)).toBe('Free')
    expect(formatPassPrice(Number.NaN)).toBe('Free')
  })

  it('a ₹1 pass is never shown as ₹0 or ₹0.01 (the production symptom)', () => {
    expect(norm(formatPassPrice(1))).not.toMatch(/₹0(\.01)?$/)
  })

  it('the production marathon prices no longer shrink 100×', () => {
    expect(norm(formatPassPrice(500))).not.toBe('₹5')
    expect(norm(formatPassPrice(1000))).not.toBe('₹10')
  })
})

describe('checkout conversion is unchanged — the same stored rupees become paise', () => {
  const NOW = Date.UTC(2026, 11, 9)

  it('₹500 → 50,000 paise', () => {
    expect(resolveEffectivePassPricePaise({ price: 500 }, NOW)).toBe(50_000)
  })
  it('₹1 → 100 paise; ₹499.50 → 49,950 paise; free → 0', () => {
    expect(resolveEffectivePassPricePaise({ price: 1 }, NOW)).toBe(100)
    expect(resolveEffectivePassPricePaise({ price: 499.5 }, NOW)).toBe(49_950)
    expect(resolveEffectivePassPricePaise({ price: 0 }, NOW)).toBe(0)
  })
  it('the organizer display and the charge describe the same amount', () => {
    for (const price of [1, 250, 500, 1000, 499.5]) {
      const paise = resolveEffectivePassPricePaise({ price }, NOW)
      expect(norm(formatPassPrice(paise / 100))).toBe(norm(formatPassPrice(price)))
      expect(resolveEffectivePriceRupees({ price }, NOW)).toBe(price)
    }
  })
})

describe('organizer surfaces never divide a pass price by 100', () => {
  it('PassesTab formats pass and early-bird prices with formatPassPrice only', () => {
    expect(PASSES_TAB).toMatch(/formatPassPrice\(pass\.price\)/)
    expect(PASSES_TAB).not.toMatch(/price\s*\/\s*100/)
  })
  it('SettingsTab uses the shared formatter, not an inline /100', () => {
    expect(SETTINGS_TAB).toMatch(/formatPassPrice\(p\.price\)/)
    expect(SETTINGS_TAB).not.toMatch(/price\s*\/\s*100/)
  })
})
