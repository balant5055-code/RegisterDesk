// /pricing — Server Component, with ONE client island: the pricing calculator (RD-PRICING-CALC).
//
// RD-CAPACITY-02 · rebuilt for the capacity-based commercial model. There are TWO commercial
// states — Free up to the configured free capacity, and Pay as you go above it — and every
// organizer gets every feature. The five tier cards this page used to render (Starter /
// Professional / Business / Enterprise) described a product RegisterDesk no longer sells, and a
// prospect who read a tier price here then met a capacity slider in the builder.
//
// Presentation only: every figure comes from the effective commercial terms the server resolves,
// and the worked example is computed by the real pricing engine — so this page cannot quote a
// number the checkout would not charge.
//
// 2026-09-25 LUXURY PASS (owner): a centred editorial masthead with the three facts as a
// ledger; the two plans as a hairline card beside ONE dark card on the hero ink (the
// highlighted plan); a quiet closing band. Every figure still comes from the effective terms and
// the real engine.
//
// RD-PRICING-CALC: the static "An event accepting 500 registrations" example is replaced by an
// interactive calculator, and EVERY figure on the page — the facts ribbon, both plan cards, the
// metadata description and the calculator — now comes from ONE call, getPublicPricing()
// (lib/licensing/publicPricingServer), over the same resolvers License & Services and the ticket
// checkout charge with. The page regenerates about once a minute (`revalidate`), so a Super Admin
// price change appears without a deploy. If pricing cannot be resolved the page shows an
// "unavailable" state — never the code defaults or an older figure.

import type { Metadata } from 'next'
import Link from 'next/link'
import {
  ArrowRight, Award, BarChart3, Check, CreditCard, Layers3, Mail, Medal, MessageSquare, ReceiptText, Rocket,
  ScanLine, ShieldCheck, Sparkles, Ticket, Users, type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { marketingButton } from '@/lib/marketing/theme'
import { getCta, appEntryPrefetch } from '@/lib/marketing/cta'
import { MarketingPageLayout } from '@/components/marketing/layout/MarketingPageLayout'
import { EditorialOverline } from '@/components/marketing/EditorialOverline'
import { PlatformLink } from '@/components/marketing/PlatformPageLinks'
import { buildPricingPlans, buildPricingFaqs, PLATFORM_FEE_PREFIX } from '@/content/marketing/pricing'
import { FAQItem } from '@/components/marketing/sections/FAQSection'
import { PricingCalculator, PRICING_UNAVAILABLE_MESSAGE } from '@/components/marketing/pricing/PricingCalculator'
import { cache } from 'react'
import { getPublicPricing } from '@/lib/licensing/publicPricingServer'

/**
 * PRICING-COPY — the page's ONE configuration read per render, shared by generateMetadata and the page (React cache), and
 * FRESH: a regeneration (every 60 s, or at once after a Super Admin pricing publish revalidates /pricing) must not reuse
 * another module layer's cached configuration. One Firestore read per regeneration; visitors are still served the static page.
 */
const loadPublicPricing = cache(() => getPublicPricing({ fresh: true }))
import { registrationOffer, type PublicPricingConfig } from '@/lib/licensing/publicPricing'
import { formatPaise } from '@/lib/licensing/capacityPricing'
import { MARKETING_CONTAINER } from '@/lib/marketing/layout'
import type { PricingTier } from '@/lib/marketing/types'
import { buildMetadata, organizationJsonLd, softwareAppJsonLd, breadcrumbJsonLd, faqJsonLd, serializeJsonLd } from '@/lib/marketing/seo'
import { PAGE_TITLE } from '@/lib/marketing/pageTitle'

/**
 * Regenerate the page about once a minute — the same freshness as the public pricing endpoint's
 * shared cache — so a configuration change reaches the plan cards and facts without a deploy,
 * while visitors are still served a static page (no Firestore read per view).
 */
export const revalidate = 60

/**
 * The title and description name the CONFIGURED free allowance and rate — or no number at all if
 * pricing is unavailable. RD-SEO-P1: the title now states the model (it was "Pricing | RegisterDesk"),
 * because search results and AI summaries still quote the retired plans and this is the snippet that
 * replaces them.
 */
export async function generateMetadata(): Promise<Metadata> {
  const pricing = await loadPublicPricing()
  if (!pricing) {
    return buildMetadata({
      title:       'RegisterDesk Pricing – Pay per Event, No Plans or Subscriptions',
      description: 'Pay once per event for the registration capacity you need — no feature plans, no subscriptions. Optional services are priced per event.',
      path:        '/pricing',
    })
  }
  const free = pricing.terms.freeRegistrationCapacity.toLocaleString('en-IN')
  return buildMetadata({
    title:       `RegisterDesk Pricing – Free up to ${free} Registrations per Event`,
    description: `Start free up to ${free} registrations. Above that, pay ${formatPaise(pricing.terms.activationRatePaise)} per registration, once per event — no plans or subscriptions. Optional services are priced per event.`,
    path:        '/pricing',
  })
}

/** Squared, a touch taller than the default lg — the editorial action size. */
const ACTION = 'h-12 rounded-[var(--radius-control)] px-6'
const OUTLINED = 'border-hero-ink/25 bg-transparent text-hero-ink shadow-none hover:border-action hover:bg-transparent hover:text-action'

/**
 * The ribbon under the title. The first two are fixed product statements (no figure); the third
 * is configuration and is built from the live pricing, or says it is unavailable — never a default.
 */
function heroFacts(pricing: PublicPricingConfig | null): { icon: LucideIcon; label: string; value: string; was?: string }[] {
  const t = pricing?.terms
  const offer = pricing ? registrationOffer(pricing) : null
  return [
    { icon: Layers3,     label: 'Model',    value: 'Pay once per event, for capacity' },
    { icon: ShieldCheck, label: 'Included', value: 'Same features on every event' },
    { icon: ReceiptText, label: 'Free',     value: t
        ? `First ${t.freeRegistrationCapacity.toLocaleString('en-IN')} registrations, then ${formatPaise(t.activationRatePaise)} each`
        : 'Current pricing is temporarily unavailable',
      was: offer ? formatPaise(offer.regularPaise) : undefined },
  ]
}

function splitTierFeatures(features: string[]) {
  const registrationFeature = features[0]
  const platformFeeFeature = features.find(feature => feature.startsWith(PLATFORM_FEE_PREFIX)) ?? features[features.length - 1]
  const capabilityFeatures = features.filter(feature => feature !== registrationFeature && feature !== platformFeeFeature)
  return { registrationFeature, platformFeeFeature, capabilityFeatures }
}

/**
 * One plan. The highlighted plan is set on the hero ink — the page's one dark object — with
 * the bronze accent and the gradient action; the other is a hairline card on the page ground.
 * Same data either way: name, tagline, price, capacity, what is included, the fee, the CTA.
 */
function PricingCard({ tier, index }: { tier: PricingTier; index: number }) {
  const cta = getCta(tier.ctaKey)
  const { registrationFeature, platformFeeFeature, capabilityFeatures } = splitTierFeatures(tier.features)
  const dark = !!tier.highlighted

  const ink      = dark ? 'text-ink-on-media' : 'text-hero-ink'
  const soft     = dark ? 'text-ink-on-media-muted' : 'text-hero-ink-soft'
  const label    = cn('text-fs-2xs font-semibold uppercase tracking-[0.14em]', dark ? 'text-ink-on-media-muted' : 'text-hero-eyebrow')
  const hairline = dark ? 'border-ink-on-media/15' : 'border-border/70'

  // 2026-09-25 compact pass (owner: "looks bulky"): the name and the price share one row,
  // capacity and fee are a two-cell fact strip, and the inclusions are a two-column list.
  return (
    <li className="flex min-w-0">
      <article
        className={cn(
          'relative flex h-full w-full flex-col overflow-hidden rounded-[var(--radius-panel)] border p-5 sm:p-6',
          dark ? 'border-hero-ink bg-hero-ink' : 'border-border/70 bg-card',
        )}
      >
        {/* index · plan label, and the badge */}
        <div className="flex items-center justify-between gap-3">
          <p className={cn('flex items-center gap-2.5 text-fs-2xs font-semibold uppercase tracking-[0.22em]', dark ? 'text-hero-accent-rule' : 'text-hero-eyebrow')}>
            <span aria-hidden className="h-px w-5 bg-hero-accent-rule" />
            {String(index + 1).padStart(2, '0')} · {index === 0 ? 'Free' : 'Pay as you go'}
          </p>
          {tier.highlighted && (
            <span className="shrink-0 border border-hero-accent-rule/60 px-2 py-0.5 text-fs-2xs font-semibold uppercase tracking-[0.16em] text-hero-accent-rule">
              Popular
            </span>
          )}
        </div>

        {/* the name and the price, on one row */}
        <div className="mt-3 flex items-end justify-between gap-4">
          <div className="min-w-0">
            <h3 className={cn('font-display text-fs-2xl font-light tracking-[-0.01em]', ink)}>{tier.name}</h3>
            <p className={cn('mt-1 text-fs-sm leading-snug', soft)}>{tier.tagline}</p>
          </div>
          <div className="shrink-0 text-right">
            {/* 2026-11-02 (owner): the launch offer — the regular rate struck through above the
                charged rate, and the saving as a pill. Both from the live configuration. */}
            {tier.regularPriceLabel && (
              <span className={cn('mb-1 flex items-center justify-end gap-1.5 text-fs-xs font-semibold', soft)}>
                <span className="uppercase tracking-[0.14em] text-fs-2xs">Regular</span>
                <s className={cn('text-fs-md tabular-nums decoration-2', dark ? 'decoration-ink-on-media/70' : 'decoration-hero-ink-soft/70')}>
                  <span className="sr-only">Regular price </span>{tier.regularPriceLabel}
                </s>
              </span>
            )}
            <span className={cn('block text-fs-3xl font-semibold leading-none tabular-nums tracking-[-0.04em]', ink)}>
              {tier.priceLabel}
            </span>
            {tier.period && <span className={cn('mt-1 block text-fs-xs font-semibold', soft)}>{tier.period}</span>}
          </div>
        </div>

        {tier.offerNote && (
          <p className="mt-3 inline-flex w-fit items-center gap-1.5 rounded-pill px-3 py-1 text-fs-2xs font-semibold uppercase tracking-[0.14em] text-white shadow-[0_8px_20px_-10px_rgb(var(--action-rgb)_/_0.9)]" style={{ backgroundImage: 'var(--action-gradient)' }}>
            <Sparkles className="size-3.5" aria-hidden />
            {tier.offerNote}
          </p>
        )}

        {/* capacity · fee */}
        <dl className={cn('mt-4 grid grid-cols-2 border-y', hairline, dark ? 'divide-x divide-ink-on-media/15' : 'divide-x divide-border/70')}>
          <div className="py-3 pr-3">
            <dt className={label}>Capacity</dt>
            <dd className={cn('mt-1 text-fs-sm font-semibold leading-snug', ink)}>{registrationFeature}</dd>
          </div>
          <div className="py-3 pl-3">
            {/* RD-FEE-02 — RegisterDesk's fee only; the payment gateway charges separately. */}
            <dt className={label}>RegisterDesk platform fee</dt>
            <dd className={cn('mt-1 text-fs-sm font-semibold leading-snug', ink)}>{platformFeeFeature.replace(PLATFORM_FEE_PREFIX, '')}</dd>
            <dd className={cn('mt-1 text-fs-2xs leading-snug', soft)}>Payment gateway charges are separate.</dd>
          </div>
        </dl>

        {/* what is included — two columns from sm */}
        <div className="mt-4 flex-1">
          <p className={label}>Included</p>
          <ul className="mt-2.5 grid gap-x-4 gap-y-2 sm:grid-cols-2">
            {capabilityFeatures.map((feature, featureIndex) => (
              <li key={featureIndex} className={cn('flex items-start gap-2 text-fs-sm leading-snug', soft)}>
                <Check className="mt-0.5 size-3.5 shrink-0 text-hero-accent-rule" strokeWidth={2.25} aria-hidden />
                <span>{feature}</span>
              </li>
            ))}
          </ul>
        </div>

        <Link
          href={cta.href}
          prefetch={appEntryPrefetch(cta.href)}
          className={cn(
            marketingButton({ variant: tier.highlighted ? 'primary' : cta.variant, size: 'md' }),
            'mt-5 h-11 w-full justify-center gap-2 rounded-[var(--radius-control)]',
            !dark && cn('border', OUTLINED),
          )}
          style={tier.highlighted || cta.variant === 'gradient' ? { backgroundImage: 'var(--action-gradient)' } : undefined}
        >
          {cta.label}
          <ArrowRight className="size-4" aria-hidden />
        </Link>
      </article>
    </li>
  )
}

// ─── Everything included ──────────────────────────────────────────────────────
// 2026-10-11 (owner): every RegisterDesk feature, listed on the pricing page. There are no
// feature tiers, so this is ONE list that every event gets — grouped by the job it does.
// Audited against the codebase the same day: only SHIPPED, switched-on features are listed
// (waitlist is disabled platform-wide; bib auto-detection, SMS and push have no provider;
// the WhatsApp Inbox ships behind the `whatsappInbox` flag, which defaults to OFF — list it
// here only once that flag is switched on for every organizer).
//
// RD-SEO-8E · SEO-09 — 'Speaker Applications' and 'Sponsorship Applications' were removed: the public forms
// exist, but no organizer screen can switch them on (eventDetails.applications.*.enabled defaults to false
// and nothing writes it). List them again only once an organizer can enable them.

const FEATURE_GROUPS: { title: string; icon: LucideIcon; items: string[] }[] = [
  { title: 'Set up & publish', icon: Rocket, items: [
    'Create Your Own Event', 'Public & Private Events', 'Open Registration & Invite Codes',
    'Category Event Templates', 'Agenda & Speaker Pages', 'Custom Event Branding',
    'Multi-Event Management', 'Event Discovery Listing',
  ] },
  { title: 'Registration & tickets', icon: Ticket, items: [
    'Dynamic Registration Forms', 'Multiple Passes & Categories', 'Free & Paid Registrations',
    'Discount Coupons', 'QR Code Tickets', 'Self-Service Ticket Download', 'Walk-in Registration',
  ] },
  { title: 'Payments & fundraising', icon: CreditCard, items: [
    'Online Payment Collection', 'Payment Tracking', 'Payment Receipts', 'Refund Management',
    'Donation Campaigns', '80G Donation Receipts',
  ] },
  { title: 'Attendees & partners', icon: Users, items: [
    'Attendee Management', 'Bulk Participant Import', 'Participant Data Export', 'Attendee Lead Management',
    'Sponsor Display',
  ] },
  { title: 'Event day', icon: ScanLine, items: [
    'QR Code Check-in', 'BIB Number Assignment', 'Timing Chip Mapping', 'Team & Staff Management',
    'Event Operations Center',
  ] },
  { title: 'Results & photos', icon: Medal, items: [
    'Race Results Publishing', 'Finisher Badges', 'Media Studio', 'Event Photo Gallery', 'Find Your Race Photos',
  ] },
  { title: 'Communication', icon: MessageSquare, items: [
    'Email Confirmations', 'WhatsApp Notifications', 'Event Reminders', 'Communication Center',
  ] },
  { title: 'Certificates & print', icon: Award, items: [
    'Certificate Builder', 'Digital Certificates', 'Certificate Verification',
    'Badge & ID Card Designer', 'Custom Print Layouts', 'Bulk PDF Generation',
  ] },
  { title: 'Reports & insights', icon: BarChart3, items: [
    'Event Reports', 'Attendance Reports', 'Financial Reports', 'Analytics Dashboard',
    'Organizer Dashboard', 'Event Performance Tracking', 'Admin Audit Logs',
  ] },
]
const FEATURE_COUNT = FEATURE_GROUPS.reduce((n, g) => n + g.items.length, 0)

/** One group: a bronze icon tile, a serif title with its count, then a ticked list. */
function FeatureGroup({ group, index }: { group: (typeof FEATURE_GROUPS)[number]; index: number }) {
  return (
    // On a phone the icon and title share one row (no index) so eight cards stay short;
    // from sm up the icon sits above the title with the index in the corner.
    <li className="relative flex min-w-0 flex-col rounded-[var(--radius-panel)] border border-border/70 bg-card p-4 transition-colors hover:border-hero-accent-rule/40 sm:p-6">
      <span aria-hidden className="absolute right-6 top-7 hidden text-fs-2xs font-semibold tabular-nums tracking-[0.16em] text-hero-eyebrow sm:block">
        {String(index + 1).padStart(2, '0')}
      </span>
      <div className="flex items-center gap-3.5 sm:flex-col sm:items-start sm:gap-0">
        <span aria-hidden className="inline-flex size-10 shrink-0 items-center justify-center rounded-[var(--radius-control)] border border-hero-accent-rule/40 bg-hero-accent-rule/[0.06] text-hero-accent-rule">
          <group.icon className="size-[18px]" strokeWidth={1.6} />
        </span>
        <div className="min-w-0 sm:mt-4">
          <h3 className="font-display text-fs-lg font-light leading-snug text-hero-ink">{group.title}</h3>
          <p className="mt-0.5 text-fs-2xs font-semibold uppercase tracking-[0.14em] text-hero-accent-rule">
            {group.items.length} {group.items.length === 1 ? 'feature' : 'features'}
          </p>
        </div>
      </div>
      <span aria-hidden className="mt-3.5 block h-px w-full bg-border/70 sm:mt-4" />
      <ul className="mt-3.5 space-y-2 sm:mt-4 sm:space-y-2.5">
        {group.items.map(item => (
          <li key={item} className="flex items-start gap-2.5 text-fs-sm leading-snug text-hero-ink-soft">
            <Check className="mt-0.5 size-3.5 shrink-0 text-action" strokeWidth={2.5} aria-hidden />
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </li>
  )
}

export default async function PricingPage() {
  // RD-PRICING-CALC · ONE snapshot of the public pricing for the whole render — facts, cards and
  // calculator all read it, so they cannot disagree. Null ⇒ the configuration could not be
  // resolved: every figure is withheld (fail closed), never replaced by a default.
  const pricing = await loadPublicPricing()
  const PRICING_TIERS = pricing ? buildPricingPlans(pricing.terms, pricing.ticketFee, pricing) : []
  // RD-SEO-P1 · the questions are built from the same snapshot, and the FAQPage markup below is the
  // same array the page renders — never a second wording.
  const PRICING_FAQS = buildPricingFaqs(pricing)
  const jsonLd = [
    organizationJsonLd(),
    softwareAppJsonLd(),
    breadcrumbJsonLd([{ name: 'Home', path: '/' }, { name: 'Pricing', path: '/pricing' }]),
    faqJsonLd(PRICING_FAQS),
  ]
  const HERO_FACTS = heroFacts(pricing)
  const startFree = getCta('startFree')
  const bookDemo = getCta('bookDemo')

  return (
    <>
      <MarketingPageLayout>
        {/* ══ 2 · THE PLANS — a hairline card beside the one dark card ══ */}
        <section id="plans" aria-labelledby="pricing-plans-heading" className="bg-background">
          <div className={cn(MARKETING_CONTAINER.page, 'pb-12 pt-10 sm:pb-16 sm:pt-14')}>
            {/* 2026-09-25 (owner): the separate hero is gone — the page opens on the plans.
                Their heading is the page's one <h1>, and the three facts sit directly under it
                as one ribbon: the terms first, then the two ways to buy them. */}
            <div className="mx-auto max-w-2xl text-center">
              <EditorialOverline>Pricing</EditorialOverline>
              {/* RD-SEO-P1 — the h1 states the model (was "Two ways to run an event"), from the live
                  allowance; with no configuration it says the model in words and quotes no figure. */}
              <h1 id="pricing-plans-heading" className={`mt-4 ${PAGE_TITLE}`}>
                {pricing
                  ? `Free up to ${pricing.terms.freeRegistrationCapacity.toLocaleString('en-IN')} registrations, then pay per registration`
                  : 'Pay per event, only for the capacity you need'}
              </h1>
              <span aria-hidden className="mx-auto mt-4 block h-px w-10 bg-hero-accent-rule" />
              <p className="mt-4 text-fs-base leading-relaxed text-hero-ink-soft sm:text-fs-md">
                There are no feature tiers. The only choice is how many registrations you want to accept.
              </p>
            </div>

            <dl className="mx-auto mt-8 grid max-w-5xl overflow-hidden rounded-[var(--radius-panel)] border border-hero-accent-rule/30 bg-hero-accent-rule/[0.04] sm:grid-cols-3 sm:divide-x sm:divide-hero-accent-rule/25 max-sm:divide-y max-sm:divide-hero-accent-rule/20">
              {HERO_FACTS.map(item => (
                <div key={item.label} className="flex items-center gap-4 px-5 py-4 sm:px-6 sm:py-5">
                  <span aria-hidden className="inline-flex size-11 shrink-0 items-center justify-center rounded-[var(--radius-control)] border border-hero-accent-rule/40 bg-card text-hero-accent-rule">
                    <item.icon className="size-5" strokeWidth={1.5} />
                  </span>
                  <div className="min-w-0">
                    <dt className="text-fs-2xs font-semibold uppercase tracking-[0.16em] text-hero-accent-rule">{item.label}</dt>
                    <dd className="mt-1 text-fs-sm font-semibold leading-snug text-hero-ink sm:text-fs-md">{item.value}</dd>
                    {item.was && (
                      <dd className="mt-1.5 inline-flex items-center gap-1.5 rounded-pill bg-success/10 px-2 py-0.5 text-fs-2xs font-semibold text-success">
                        <span className="sr-only">Regular price </span>
                        <s className="font-medium text-hero-ink-soft decoration-hero-ink-soft/70">{item.was}</s>
                        Launch offer
                      </dd>
                    )}
                  </div>
                </div>
              ))}
            </dl>

            {/* 2026-11-02 (owner: "highlight email is free"). Only when the email settings say so. */}
            {pricing?.emailFree && (
              <div className="mx-auto mt-5 flex max-w-5xl flex-col items-start gap-3 overflow-hidden rounded-[var(--radius-panel)] border border-success/30 bg-success/[0.06] px-5 py-4 sm:flex-row sm:items-center sm:gap-4 sm:px-6">
                <span aria-hidden className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-success text-white shadow-[0_10px_22px_-12px_rgb(22_163_74_/_0.9)]">
                  <Mail className="size-5" strokeWidth={1.75} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-display text-fs-lg font-light leading-snug text-hero-ink sm:text-fs-xl">
                    Email is <span className="font-semibold text-success">free</span> — unlimited, on every event.
                  </p>
                  <p className="mt-0.5 text-fs-sm leading-snug text-hero-ink-soft">
                    Confirmations, tickets, reminders and updates to your attendees — no per-email charge, ever.
                  </p>
                </div>
                <span className="shrink-0 rounded-pill border border-success/40 bg-card px-3 py-1 text-fs-2xs font-semibold uppercase tracking-[0.16em] text-success">
                  Free · Unlimited
                </span>
              </div>
            )}

            {pricing ? (
              <ul className="mx-auto mt-8 grid max-w-5xl gap-5 md:grid-cols-2">
                {PRICING_TIERS.map((tier, index) => (
                  <PricingCard key={tier.id} tier={tier} index={index} />
                ))}
              </ul>
            ) : (
              <div role="status" className="mx-auto mt-8 max-w-5xl rounded-[var(--radius-panel)] border border-border/70 bg-card px-6 py-10 text-center text-fs-sm text-hero-ink">
                {PRICING_UNAVAILABLE_MESSAGE}
              </div>
            )}

            {/* RD-PRICING-CALC · the interactive estimate. Every figure is computed in the browser
                from the server's pricing configuration by the License & Services pricing
                functions; this page passes only the call to action. */}
            <section aria-labelledby="pricing-calculator-heading" className="mx-auto mt-12 max-w-2xl rounded-[var(--radius-panel)] border border-border/70 bg-card p-6 sm:p-8">
              <div className="text-center">
                <EditorialOverline>Plan your event</EditorialOverline>
                <h2 id="pricing-calculator-heading" className="mt-3 font-display text-fs-xl font-light text-hero-ink sm:text-fs-2xl">
                  Estimate what your event will cost
                </h2>
                <p className="mt-2 text-fs-sm text-hero-ink-soft">Adjust the services you expect to use.</p>
              </div>
              <div className="mt-4">
                <PricingCalculator ctaHref={startFree.href} ctaLabel="Start your event" initialPricing={pricing} />
              </div>
            </section>
          </div>
        </section>

        {/* ══ 2b · EVERYTHING INCLUDED — every feature, one list, no tiers ══ */}
        <section id="features" aria-labelledby="pricing-features-heading" className="border-t border-border/60 bg-background">
          <div className={cn(MARKETING_CONTAINER.page, 'py-12 sm:py-16')}>
            <div className="mx-auto max-w-2xl text-center">
              <EditorialOverline>Everything included</EditorialOverline>
              <h2 id="pricing-features-heading" className="mt-4 font-display text-fs-3xl font-light tracking-[-0.015em] text-hero-ink sm:text-fs-display-sm">
                Every feature, on every event.
              </h2>
              <span aria-hidden className="mx-auto mt-4 block h-px w-10 bg-hero-accent-rule" />
              <p className="mt-4 text-fs-base leading-relaxed text-hero-ink-soft">
                No feature tiers. From the first registration to the final report, all {FEATURE_COUNT} tools
                are available on every event you run — usage-based services like photos and WhatsApp
                are priced in the estimate above.
              </p>
            </div>

            <ul className="mx-auto mt-8 grid max-w-6xl gap-3 sm:mt-10 sm:grid-cols-2 sm:gap-5 lg:grid-cols-3">
              {FEATURE_GROUPS.map((group, index) => (
                <FeatureGroup key={group.title} group={group} index={index} />
              ))}
            </ul>

            {/* RD-SEO-8B · SEO-03 — where each included capability is described in full. Hrefs
                come from the navigation registry through PlatformLink; only the sentence is here. */}
            <p className="mx-auto mt-10 max-w-2xl text-center text-fs-sm leading-relaxed text-hero-ink-soft">
              Included on every event: <PlatformLink id="registration">online event registration</PlatformLink>,{' '}
              <PlatformLink id="ticketing">ticket sales and payouts</PlatformLink>,{' '}
              <PlatformLink id="booking">a bookable event page</PlatformLink>,{' '}
              <PlatformLink id="checkin">QR code check-in</PlatformLink> and{' '}
              <PlatformLink id="marathon">race registration with bibs and results</PlatformLink> — all part of the
              same <PlatformLink id="management">event management platform</PlatformLink>.
            </p>
          </div>
        </section>

        {/* ══ 2c · PRICING QUESTIONS (RD-SEO-P1) — visible, and the source of the FAQPage markup ══ */}
        <section id="pricing-faq" aria-labelledby="pricing-faq-heading" className="border-t border-border/60 bg-background">
          <div className={cn(MARKETING_CONTAINER.page, 'py-12 sm:py-16')}>
            <div className="mx-auto max-w-2xl text-center">
              <EditorialOverline>Questions</EditorialOverline>
              <h2 id="pricing-faq-heading" className="mt-4 font-display text-fs-3xl font-light tracking-[-0.015em] text-hero-ink sm:text-fs-display-sm">
                Pricing questions
              </h2>
              <span aria-hidden className="mx-auto mt-4 block h-px w-10 bg-hero-accent-rule" />
            </div>
            <div className="mx-auto mt-8 max-w-3xl">
              {PRICING_FAQS.map((f, i) => (
                <FAQItem key={f.question} item={{ ...f, category: 'pricing', order: i }} />
              ))}
            </div>
          </div>
        </section>

        {/* ══ 3 · THE CLOSE — the same quiet band the page opened on ══ */}
        <section aria-labelledby="pricing-cta-heading" className="border-t border-border/60 bg-surface-3/40">
          <div className={cn(MARKETING_CONTAINER.page, 'py-12 text-center sm:py-16')}>
            <EditorialOverline>Get started</EditorialOverline>
            <h2 id="pricing-cta-heading" className="mt-4 font-display text-fs-3xl font-light tracking-[-0.015em] text-hero-ink sm:text-fs-display-sm">
              Start free today.
            </h2>
            <p className="mx-auto mt-3 max-w-xl text-fs-base leading-relaxed text-hero-ink-soft">
              No credit card required to launch your first event.
            </p>
            <div className="mt-8 flex flex-col items-stretch justify-center gap-3 sm:flex-row sm:items-center">
              <Link
                href={startFree.href}
                prefetch={appEntryPrefetch(startFree.href)}
                className={cn(marketingButton({ variant: startFree.variant, size: 'lg' }), ACTION)}
                style={startFree.variant === 'gradient' ? { backgroundImage: 'var(--action-gradient)' } : undefined}
              >
                {startFree.label}
                <ArrowRight className="size-4" aria-hidden />
              </Link>
              <Link href={bookDemo.href} className={cn(marketingButton({ variant: bookDemo.variant, size: 'lg' }), ACTION, OUTLINED)}>
                {bookDemo.label}
              </Link>
            </div>
          </div>
        </section>
      </MarketingPageLayout>
      {/* RD-SEO-8C — the FAQ answers are built from runtime pricing configuration, so this markup
          is dynamic: serialized by the shared serializeJsonLd like every other dynamic JSON-LD. */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }} />
    </>
  )
}
