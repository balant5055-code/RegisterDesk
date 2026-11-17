// Pricing content — RD-CAPACITY-02.
//
// ═══ WHAT CHANGED AND WHY ════════════════════════════════════════════════════
// This module used to build FIVE tier cards (Free / Starter / Professional / Business /
// Enterprise) from the V2 licence catalog, each with its own price, registration limit,
// feature list and transaction fee. RegisterDesk no longer sells any of that: there are two
// commercial states, no feature is held back by plan, and the cost is a function of
// registration capacity.
//
// The old builder was not merely out of date — it was actively misleading. A prospect read
// "Professional · ₹1,499 · 2,500 registrations · API access" and then met a capacity slider.
//
// ═══ EVERY FIGURE IS DERIVED ═════════════════════════════════════════════════
// Nothing here is hardcoded. The free allowance, the per-registration rate, the GST rate and the
// maximum come from the effective commercial terms; the RegisterDesk platform fee is the one the ticket
// checkout resolves (RD-PRICING-CALC: percent + fixed part + GST on the fee, via resolveFeeConfig —
// not the bare commercial percentage, which omitted the fixed part). Both arrive in the public
// pricing the server assembles (lib/licensing/publicPricingServer), so the page cannot drift from
// what the checkout actually charges. The only things this file adds are taglines and which card
// is highlighted.

import type { PricingTier } from '@/lib/marketing/types'
import type { CommercialTerms } from '@/lib/licensing/capacityCommercial'
import { formatPaise } from '@/lib/licensing/capacityPricing'
import {
  formatTicketFee, hasTicketFee, registrationOffer, type PublicPricingConfig, type PublicTicketFee,
} from '@/lib/licensing/publicPricing'
import { SERVICE_KINDS, SERVICE_LABELS } from '@/lib/licensing/serviceAllowances'

const count = (n: number): string => n.toLocaleString('en-IN')

/** A percentage for display: 2.5 → "2.5", 18 → "18" (no trailing ".0"). */
const pct = (n: number): string => String(Number(n.toFixed(2)))

/**
 * The platform-fee line's prefix — the card layout finds the line by it, and shows the text after it.
 * RD-FEE-02: "RegisterDesk platform fee", never "transaction fee" — the payment gateway's charge is a
 * separate charge by the payment provider and is not part of it.
 */
export const PLATFORM_FEE_PREFIX = 'RegisterDesk platform fee: '

/**
 * The two commercial states, built from the EFFECTIVE terms and the resolved ticket fee.
 *
 * `features[0]` is always the capacity line and one entry always starts with PLATFORM_FEE_PREFIX —
 * the page's card layout pulls those two out into their own blocks, so the ordering is part of
 * the contract rather than incidental.
 */
export function buildPricingPlans(
  terms: CommercialTerms,
  ticketFee: PublicTicketFee,
  /** 2026-11-02 — the launch offer and the email policy (both optional; absent ⇒ unchanged cards). */
  extras: { regularActivationRatePaise?: number | null; emailFree?: boolean } = {},
): PricingTier[] {
  const free = terms.freeRegistrationCapacity
  const rate = formatPaise(terms.activationRatePaise)
  const offer = registrationOffer({ terms, regularActivationRatePaise: extras.regularActivationRatePaise })
  const fee  = `${PLATFORM_FEE_PREFIX}${formatTicketFee(ticketFee)}`

  return [
    {
      id:          'free',
      name:        'Free',
      priceLabel:  'Free',
      period:      null,
      tagline:     `Run a real event at no cost, up to ${count(free)} registrations.`,
      highlighted: false,
      ctaKey:      'startFree',
      features: [
        `Up to ${count(free)} registrations`,
        'All available features — no feature plans',
        'No activation fee',
        'Unlimited email',
        fee,
      ],
    },
    {
      id:          'payg',
      name:        'Pay as you go',
      priceLabel:  rate,
      regularPriceLabel: offer ? formatPaise(offer.regularPaise) : null,
      offerNote:   offer ? `Launch offer · Save ${offer.savePercent}%` : null,
      period:      '/registration',
      tagline:     `Only for capacity beyond the first ${count(free)}. Pay once, per event.`,
      highlighted: true,
      ctaKey:      'startFree',
      features: [
        `${count(free + 1)} – ${count(terms.maximumEventCapacity)} registrations`,
        'All available features — no feature plans',
        `${rate} per registration above the free ${count(free)}`,
        `GST ${pct(terms.gstRatePercent)}% applies to the activation fee`,
        'One-time activation — no subscription',
        ...(extras.emailFree ? ['Unlimited email — always free'] : []),
        fee,
      ],
    },
  ]
}

// ─── Pricing questions (RD-SEO-P1) ────────────────────────────────────────────
//
// Rendered visibly on /pricing AND as that page's FAQPage markup, from the same array, so the
// structured data can never say something the page does not.
//
// The first answer exists because search engines and AI summaries still quote the retired plans
// (live 2026-07-25 → 2026-10-07). Its date is the owner-approved retirement date, a fact about the
// past — not a price. Every PRICE below comes from the live configuration; with no configuration
// (`pricing === null`) the answers state the model in words and quote no figure at all, the same
// fail-closed rule as the rest of the page.

/** The owner-approved date the Starter / Professional / Business / Enterprise plans were retired. */
export const PLANS_RETIRED_ON = '7 October 2026'

export interface PricingFaq { question: string; answer: string }

export function buildPricingFaqs(pricing: PublicPricingConfig | null): PricingFaq[] {
  const t = pricing?.terms
  const services = pricing
    ? SERVICE_KINDS.flatMap(kind => {
        const s = pricing.services[kind]
        if (!s.available) return []
        const labels = SERVICE_LABELS[kind]
        // "WhatsApp message allowance" keeps its capital; "Certificate allowance" reads mid-sentence.
        const cased = /^WhatsApp/.test(labels.title) ? labels.title : labels.title.charAt(0).toLowerCase() + labels.title.slice(1)
        const name = /allowance$/.test(cased) ? `a ${cased}` : cased   // "a certificate allowance"; "event photo capacity"
        return [s.config.unitPricePaise !== null
          ? `${name} (${formatPaise(s.config.unitPricePaise)} per ${labels.unit})`
          : name]
      })
    : []
  const serviceList = services.length > 1
    ? `${services.slice(0, -1).join(', ')} and ${services[services.length - 1]}`
    : services[0] ?? ''

  return [
    // RETIRED-PLANS-NOTICE:start — the ONE place public copy may name the retired plans, and only to say
    // they are retired (tests/unit/legacyTierRemoval pins both halves of that rule).
    {
      question: 'Does RegisterDesk still offer Starter, Professional, Business or Enterprise plans?',
      answer:
        `No. The Starter, Professional, Business and Enterprise plans were retired on ${PLANS_RETIRED_ON}, `
        + 'and the plan prices and registration limits published for them no longer apply. Every event now '
        + 'includes every feature. You pay only for registration capacity above the free allowance, for any '
        + 'optional services you choose, and a platform fee on paid ticket sales — as shown on this page.',
    },
    // RETIRED-PLANS-NOTICE:end
    {
      question: 'How much does an event cost on RegisterDesk?',
      answer: t
        ? `Creating and publishing an event is free, and each event includes ${count(t.freeRegistrationCapacity)} `
          + `registrations at no charge. Capacity above that is charged once per event at `
          + `${formatPaise(t.activationRatePaise)} per registration, plus ${pct(t.gstRatePercent)}% GST on that charge, `
          + `up to ${count(t.maximumEventCapacity)} registrations. You can add capacity before or after the event is published.`
        : 'Creating and publishing an event is free up to the free registration allowance. Capacity above it is '
          + 'charged once per event. Current figures are temporarily unavailable.',
    },
    {
      question: 'What optional services can I add to an event?',
      answer: services.length
        ? `You can add ${serviceList}, plus GST. Optional services are bought per event on the `
          + 'License & Services step, only when you choose them.'
        // PRICING-RECON — the configuration could not be read, so no service is named as on sale.
        : 'Any optional services currently offered are bought per event on the '
          + 'License & Services step, only when you choose them.',
    },
    {
      question: 'Is there a fee on paid ticket sales?',
      answer: pricing
        ? (hasTicketFee(pricing.ticketFee)
            ? `Yes. Paid tickets carry the RegisterDesk platform fee: ${formatTicketFee(pricing.ticketFee)}. `
            : 'There is currently no RegisterDesk platform fee on paid ticket sales. ')
          + 'Payment-gateway charges are separate and are charged by the payment provider. Free registrations carry no platform fee.'
        : 'Paid ticket sales carry a RegisterDesk platform fee, with GST on that fee. Payment-gateway charges are '
          + 'separate and are charged by the payment provider. Free registrations carry no platform fee.',
    },
  ]
}
