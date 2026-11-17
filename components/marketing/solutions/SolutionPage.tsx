// Phase P.3 — Solution page renderer. Server Component (zero client JS).
//
// Fixed product-page structure for vertical solution pages, composed entirely
// from the existing platform framework components (no new section logic, no
// duplicated switch). Routing / SEO is supplied by each route via buildMetadata.
//
// RD-SEO-F — the same renderer now also serves the root-level commercial landing pages
// (content/marketing/commercial-pages), and carries four OPTIONAL sections: an overview in
// prose, a step-by-step workflow, visible FAQs (with matching FAQPage markup) and related
// links. A config without them renders exactly as before. Every section is an existing
// primitive — PlatformSection, UseCases, FAQItem, Card — so there is one visual language.

import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import { MarketingPageLayout } from '@/components/marketing/layout/MarketingPageLayout'
import {
  PlatformHero, PlatformSection, ProductShowcase, CapabilityGrid, UseCases, PlatformCTA,
} from '@/components/marketing/platform'
import { FAQItem } from '@/components/marketing/sections/FAQSection'
import { Card } from '@/components/marketing/Card'
import { typography } from '@/lib/ds/typography'
import { cn } from '@/lib/utils/cn'
import { organizationJsonLd, breadcrumbJsonLd, faqJsonLd } from '@/lib/marketing/seo'
import { solutionPath, type SolutionPageConfig } from '@/content/marketing/solution-pages'

export function SolutionPage({ config }: { config: SolutionPageConfig }) {
  const path = solutionPath(config)
  const faqs = config.faqs ?? []
  const jsonLd = [
    organizationJsonLd(),
    breadcrumbJsonLd([{ name: 'Home', path: '/' }, { name: config.breadcrumbLabel, path }]),
    // Only questions that are rendered on the page below — FAQPage markup must match visible text.
    ...(faqs.length > 0 ? [faqJsonLd(faqs)] : []),
  ]

  return (
    <>
      <MarketingPageLayout>
        {/* RD-SEO-8E · SEO-33 — the visible breadcrumb names the page as its BreadcrumbList JSON-LD does. */}
        <PlatformHero hero={config.hero} breadcrumbLabel={config.breadcrumbLabel} />

        {config.overview && (
          <PlatformSection id="overview" eyebrow={config.overview.eyebrow} title={config.overview.title} subtitle={config.overview.subtitle}>
            <div className="mx-auto max-w-3xl space-y-5">
              {config.overview.paragraphs.map((p, i) => (
                <p key={i} className={cn(typography.body, 'text-hero-ink-soft sm:text-fs-md')}>{p}</p>
              ))}
            </div>
          </PlatformSection>
        )}

        <PlatformSection id="showcase" eyebrow={config.showcase.eyebrow} title={config.showcase.title} subtitle={config.showcase.subtitle} background="muted">
          <ProductShowcase screenshotId={config.showcase.screenshotId} highlights={config.showcase.highlights} />
        </PlatformSection>

        <PlatformSection id="capabilities" eyebrow={config.capabilities.eyebrow} title={config.capabilities.title} subtitle={config.capabilities.subtitle} background="white">
          <CapabilityGrid items={config.capabilities.items} />
        </PlatformSection>

        {config.workflow && (
          <PlatformSection id="workflow" eyebrow={config.workflow.eyebrow} title={config.workflow.title} subtitle={config.workflow.subtitle}>
            <UseCases items={config.workflow.steps} />
          </PlatformSection>
        )}

        <PlatformSection id="use-cases" eyebrow={config.useCases.eyebrow} title={config.useCases.title} subtitle={config.useCases.subtitle} background="muted">
          <UseCases items={config.useCases.items} />
        </PlatformSection>

        {faqs.length > 0 && (
          <PlatformSection id="faq" eyebrow="FAQ" title="Questions organizers ask">
            <div className="mx-auto max-w-3xl">
              {faqs.map((f, i) => (
                <FAQItem key={f.question} item={{ ...f, category: config.slug, order: i }} />
              ))}
            </div>
          </PlatformSection>
        )}

        {config.related && config.related.links.length > 0 && (
          <PlatformSection id="related" eyebrow={config.related.eyebrow} title={config.related.title} subtitle={config.related.subtitle}>
            <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {config.related.links.map(l => (
                <li key={l.href}>
                  <Card as={Link} href={l.href} interactive className="flex h-full flex-col">
                    <span className="inline-flex items-center gap-1.5 font-display text-fs-lg font-normal tracking-[-0.01em] text-hero-ink">
                      {l.label}
                      <ArrowRight className="size-4 shrink-0 text-action" aria-hidden />
                    </span>
                    <span className="mt-2 text-fs-sm leading-relaxed text-hero-ink-soft">{l.description}</span>
                  </Card>
                </li>
              ))}
            </ul>
          </PlatformSection>
        )}

        <PlatformCTA cta={config.cta} />
      </MarketingPageLayout>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
    </>
  )
}
