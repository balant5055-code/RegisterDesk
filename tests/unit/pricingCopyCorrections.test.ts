// PRICING-COPY (2026-11-17) — owner decisions A (ticketing-fee wording), B (refund wording), C (donation fee NOT disclosed)
// and the runtime consistency of /pricing after a Super Admin pricing publish.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { COMMERCIAL_PAGES } from '@/content/marketing/commercial-pages'
import { SOLUTION_PAGES } from '@/content/marketing/solution-pages'
import { FAQ_ITEMS } from '@/content/marketing/faq'
import { buildPricingFaqs } from '@/content/marketing/pricing'
import { getDefaultFeeConfig } from '@/lib/fees/config'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const code = (s: string) => s.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const faqAnswer = (q: string, list: { question: string; answer: string }[]) => list.find(f => f.question === q)!.answer
const SUPPORT = code(read('content/marketing/support.ts'))
const POLICY = code(read('app/refund-policy/page.tsx'))
const TERMS = code(read('app/terms/page.tsx'))
const TEMPLATES = ['awards/AwardsFAQ.tsx', 'cultural/CulturalFAQ.tsx', 'exhibition/ExhibitionFAQ.tsx'].map(f => code(read(`components/event-templates/${f}`)))
/** Every public surface this batch corrected, plus the ones that already said it. */
const ALL_PUBLIC = JSON.stringify([COMMERCIAL_PAGES, SOLUTION_PAGES, FAQ_ITEMS]) + SUPPORT + POLICY + TERMS + TEMPLATES.join('')
  + code(read('components/event-templates/shared/registration/StickyRegistrationCard.tsx'))
  + code(read('components/event-templates/shared/registration/ChallengeSelectionSection.tsx'))

const APPROVED_REFUND = 'Each organizer publishes the refund terms for their event. Refunds are processed by the RegisterDesk team: the organizer requests a refund for a registration from their dashboard, RegisterDesk reviews it, and approved refunds are paid to the original payment method.'

describe('A · both ticketing-fee arrangements, as approved', () => {
  it('the ticketing FAQ states the default (organizer-paid) and the pass-on case', () => {
    const a = faqAnswer('What does RegisterDesk charge when I sell tickets?', COMMERCIAL_PAGES.ticketing.faqs!)
    expect(a).toContain('By default, the platform fee, with GST on it, is deducted from your ticket proceeds, so attendees pay the ticket price.')
    expect(a).toContain('If an event is set to pass fees to attendees, the fee is added at checkout and itemised before payment.')
  })
  it('the support page says what is shown before payment, and itemises only where the event adds fees', () => {
    expect(SUPPORT).toContain('Before payment you see the amount you will pay. Where the event adds fees, the ticket price, platform fee, GST and gateway charge are itemised.')
    expect(SUPPORT).not.toContain('Before payment opens you are shown an itemised total')
  })
  it('no copy implies every event charges attendees extra fees', () => {
    expect(ALL_PUBLIC).not.toMatch(/attendees (always )?pay (the )?(platform|extra|additional) fees?|every (event|ticket) (adds|charges) (attendees|fees)/i)
  })
  it('the copy matches the code: pass-on needs the engine flag AND the event choice; checkout itemises before payment', () => {
    expect(read('lib/fees/explicitFeeModel.ts')).toContain("return rec.model === 'attendee_pays' ? 'customer_pays' : 'organizer_pays'")
    const b = read('lib/fees/attendeeBreakdown.ts')
    for (const l of ["label: 'Ticket price'", "label: 'Platform fee'", "'GST'", "'Payment gateway fee'"]) expect(b).toContain(l)
  })
})

describe('B · one refund process, everywhere', () => {
  it('the approved wording appears in the FAQ, the ticketing page, the Refund Policy and (in substance) Terms and Support', () => {
    expect(faqAnswer('Can I issue refunds?', FAQ_ITEMS)).toContain(APPROVED_REFUND)
    expect(faqAnswer('Who handles refunds?', COMMERCIAL_PAGES.ticketing.faqs!)).toContain(APPROVED_REFUND)
    expect(POLICY).toContain(APPROVED_REFUND)
    expect(TERMS).toContain('Refunds are processed by the RegisterDesk team: you request a refund for a registration from your dashboard, RegisterDesk reviews it, and approved refunds are paid to the original payment method')
    expect(SUPPORT).toContain('they request it from their dashboard, the RegisterDesk team reviews it, and approved refunds are paid to the original payment method')
  })
  it('no public surface says organizers issue refunds, that refunds are at their discretion, or that refunds are easy', () => {
    expect(ALL_PUBLIC).not.toMatch(/Organizers can issue|refunds? (are|is) (set and )?issued by the (event )?organi|organi[sz]er.s discretion|when an organizer chooses to issue|Easy Refunds?/i)
    expect(ALL_PUBLIC).toMatch(/not a guarantee|does not guarantee/)
  })
  it('donation refunds: RegisterDesk only, as the code enforces', () => {
    expect(faqAnswer('How are donation refunds handled?', SOLUTION_PAGES.fundraisers.faqs!)).toMatch(/^Donation refunds are issued only by the RegisterDesk team/)
    expect(POLICY).toContain('Donation refunds are issued only by the RegisterDesk team; organizers do not issue them.')
    expect(code(read('app/api/organizer/donations/[donationId]/refund/route.ts'))).toContain("'Refunds can only be initiated by a platform super administrator.'")
  })
  it('the retired one-time event licence wording is gone; capacity and services describe the code', () => {
    expect(POLICY).not.toMatch(/one-time event licen[cs]es|license fee is charged once/i)
    expect(POLICY).toContain("Reducing an event’s capacity does not refund capacity already paid for")
    expect(POLICY).toContain('Nothing is refunded automatically.')
    expect(code(read('app/refund-policy/page.tsx'))).not.toMatch(/'How refunds work on RegisterDesk for event registrations, donations, and event licenses\.'/)
  })
  it('event templates no longer invent an organizer’s refund terms', () => {
    for (const t of TEMPLATES) {
      expect(t).not.toMatch(/14 days before|7 days before the event|non-refundable once purchased|transferred to another guest/)
      expect(t).toContain('This event’s refund terms are set by its organiser.')
    }
  })
  it('Terms names the platform fee, not the retired "transaction fees"', () => {
    expect(TERMS).toContain('the RegisterDesk platform fee on paid tickets apply as described on our pricing page')
    expect(TERMS).not.toMatch(/transaction fees/i)
  })
})

describe('C · the donation fee stays undisclosed and unchanged', () => {
  it('no public pricing, FAQ, fundraiser or support copy states a donation fee or rate', () => {
    const pricingFaqs = JSON.stringify(buildPricingFaqs(null))
    for (const s of [JSON.stringify(SOLUTION_PAGES.fundraisers), JSON.stringify(FAQ_ITEMS), pricingFaqs, SUPPORT, code(read('content/marketing/pricing.ts')), code(read('app/pricing/page.tsx'))])
      expect(s).not.toMatch(/donation[^.]{0,60}(platform )?fee|fee[^.]{0,40}donation/i)
  })
  it('the donation fee calculation is exactly as before (code default row)', () => {
    expect(getDefaultFeeConfig('donation', 'starter')).toEqual({ platformFeePercentBps: 200, platformFeeFixedPaise: 500, platformFeeMinPaise: 500, platformFeeMaxPaise: 0, gatewayFeePercentBps: 200, gatewayFeeFixedPaise: 0, gstRatePercent: 18 })
  })
})

describe('runtime · a Super Admin pricing publish refreshes /pricing', () => {
  const route = code(read('app/api/admin/business-config/route.ts'))
  it('only a successful licensing / fees publish revalidates, and only /pricing', () => {
    expect(route).toContain("import { revalidatePath } from 'next/cache'")
    expect(route).toContain("const PRICING_SECTIONS: readonly BusinessConfigSectionKey[] = ['licensing', 'fees']")
    expect(route).toContain("try { revalidatePath('/pricing') } catch (e)")
    expect(route.match(/revalidatePath\(/g)?.length).toBe(1)
    expect(route).toMatch(/revalidatePublicPricing\(body\.section\)\s+return NextResponse\.json\(\{ ok: true, version: result\.version/)
  })
  it('/pricing stays ISR and reads the one public source', () => {
    const page = code(read('app/pricing/page.tsx'))
    expect(page).toContain('export const revalidate = 60')
    expect(page).toContain('const loadPublicPricing = cache(() => getPublicPricing({ fresh: true }))')
    expect(page.split('const pricing = await loadPublicPricing()').length - 1).toBe(2)          // metadata + page, one read
    expect(page).not.toContain('await getPublicPricing()')
    // the API keeps the cached path (no fresh read per request)
    expect(code(read('app/api/public/pricing/route.ts'))).toContain('const pricing = await getPublicPricing()')
    expect(code(read('lib/licensing/publicPricingServer.ts'))).toContain('if (opts.fresh === true) await businessConfig.getStoredLayer({ fresh: true })')
    expect(page).not.toMatch(/export const dynamic = 'force-dynamic'/)
  })
})
