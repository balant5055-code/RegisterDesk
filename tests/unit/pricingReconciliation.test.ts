// PRICING-RECON (2026-11-17) — public pricing consistency.
//
// The ONE public pricing source is getPublicPricing() (lib/licensing/publicPricingServer): capacity terms from
// businessConfig.licensing.commercial, the paid-service catalog from licensing.serviceAllowances, and the ticket fee
// through the SAME resolver a new sale is charged with (getFeePlanForOrganizer → resolveFeeConfig). The operational
// fee source is resolveFeeConfig / lib/fees/engine. The retired tier catalogs (lib/licensing/eventLicense V1 + V2,
// the lib/fees/config matrix, the dormant lib/platform/pricing tier defaults) are kept ON PURPOSE — historical
// licences, stored fee tiers and donation rows still resolve through them — and must never be published.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { COMMERCIAL_PAGES } from '@/content/marketing/commercial-pages'
import { SOLUTION_PAGES } from '@/content/marketing/solution-pages'
import { FAQ_ITEMS } from '@/content/marketing/faq'
import { buildPricingFaqs } from '@/content/marketing/pricing'
import { DEFAULT_COMMERCIAL_TERMS } from '@/lib/licensing/capacityCommercial'
import { REFUND_DEDUCTION_PERCENT } from '@/lib/wallet/serviceRequestRules'
import { SERVICE_KINDS } from '@/lib/licensing/serviceAllowances'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const code = (s: string) => s.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/** Every static string the marketing pages, the shared FAQ and /support render. */
const STATIC_PUBLIC = JSON.stringify([COMMERCIAL_PAGES, SOLUTION_PAGES, FAQ_ITEMS]) + code(read('content/marketing/support.ts'))
  + code(read('content/marketing/security.ts')) + code(read('app/page.tsx')) + code(read('app/about/page.tsx'))

/** Retired plan prices (V1: ₹999 / ₹2,499 / ₹4,999; V2: ₹999 / ₹1,299 / ₹1,499 / ₹1,999 / ₹2,499 / ₹2,999 / ₹7,999 / ₹9,999). */
const RETIRED_PRICE = /₹ ?(9,?999|7,?999|4,?999|2,?999|2,?499|1,?999|1,?499|1,?299|999)\b/

describe('static public copy types no price, percentage or retired plan', () => {
  it('no rupee amount and no percentage in static marketing, FAQ or support copy — figures come from configuration', () => {
    expect(STATIC_PUBLIC).not.toMatch(/₹ ?[0-9]/)
    expect(STATIC_PUBLIC).not.toMatch(/[0-9]+(\.[0-9]+)? ?%/)
  })
  it('no retired plan price anywhere in public copy, including the pricing page source', () => {
    expect(STATIC_PUBLIC).not.toMatch(RETIRED_PRICE)
    expect(code(read('app/pricing/page.tsx'))).not.toMatch(RETIRED_PRICE)
    expect(code(read('content/marketing/pricing.ts'))).not.toMatch(RETIRED_PRICE)
  })
  it('no static list names specific paid services as on sale (that is runtime configuration)', () => {
    expect(STATIC_PUBLIC).not.toMatch(/(WhatsApp messages|certificates) and event photos (are|is) bought/i)
    expect(STATIC_PUBLIC).not.toMatch(/optional paid services? — WhatsApp/i)
    expect(STATIC_PUBLIC).not.toMatch(/Race photos are an optional paid service/)
    const unreadable = buildPricingFaqs(null).find(f => f.question === 'What optional services can I add to an event?')!.answer
    expect(unreadable).not.toMatch(/WhatsApp|certificate|photo/i)
  })
})

describe('the pricing page is driven by the one public source', () => {
  const page = code(read('app/pricing/page.tsx'))
  const server = code(read('lib/licensing/publicPricingServer.ts'))
  it('page metadata, cards and FAQ (and its FAQPage JSON-LD) all come from getPublicPricing()', () => {
    expect(page).toContain('const pricing = await loadPublicPricing()')
    expect(page).toContain('const loadPublicPricing = cache(() => getPublicPricing({ fresh: true }))')
    expect(page).toContain('const PRICING_FAQS = buildPricingFaqs(pricing)')
    expect(page).toContain('faqJsonLd(PRICING_FAQS)')
  })
  it('the published ticket fee is resolved exactly as a new sale is charged', () => {
    expect(server).toContain("const plan = await getFeePlanForOrganizer('')")
    expect(server).toContain("const fee  = await resolveFeeConfig('event_registration', plan.planTier)")
  })
  it('with the configuration unreadable, the pricing FAQ states no figure at all', () => {
    // The retired-plans notice carries its retirement DATE, never a figure; every other answer carries no digit.
    for (const f of buildPricingFaqs(null).filter(x => !/retired/.test(x.answer))) expect(f.answer, f.question).not.toMatch(/[0-9]/)
  })
  it('with the code-default configuration, the FAQ states the configured figures — not the retired ones', () => {
    const t = DEFAULT_COMMERCIAL_TERMS
    const faqs = buildPricingFaqs({
      terms: { ...t }, services: Object.fromEntries(SERVICE_KINDS.map(k => [k, { available: false, state: 'not_configured' }])) as never, ticketFee: { percent: t.attendeeTransactionFeePercent, fixedPaise: 0, minPaise: 0, maxPaise: 0, gstRatePercent: t.gstRatePercent },
      regularActivationRatePaise: null, emailFree: false,
    } as never)
    const cost = faqs.find(f => f.question === 'How much does an event cost on RegisterDesk?')!.answer
    expect(cost).toContain(t.freeRegistrationCapacity.toLocaleString('en-IN'))
    expect(cost).not.toMatch(RETIRED_PRICE)
  })
})

describe('organizer screens and samples', () => {
  it('the unused-credit refund deduction is shown from the constant it is computed with', () => {
    expect(REFUND_DEDUCTION_PERCENT).toBe(2)
    for (const f of ['app/(dashboard)/dashboard/wallet/EventWalletClient.tsx', 'app/(dashboard)/dashboard/events/[eventId]/EventActionsPanel.tsx']) {
      const src = code(read(f))
      expect(src, f).toContain('${REFUND_DEDUCTION_PERCENT}% deduction')
      expect(src, f).not.toMatch(/a 2% deduction/)
    }
  })
  it('the template editor sample no longer shows a retired plan or its price', () => {
    const vars = read('lib/communications/templates/variables.ts')
    expect(vars).not.toMatch(/'Professional'|'₹1,499'/)
    expect(vars).toContain("'Capacity licence'")
  })
})
