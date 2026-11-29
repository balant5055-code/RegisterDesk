// Phase P.1.3 — Marketing SEO helpers.
//
// Shared metadata + structured-data builders (no page metadata here — pages call
// these in later phases). Pure functions; presentation/SEO config only.

import type { Metadata } from 'next'
import { BUSINESS_CONFIG_DEFAULTS } from '@/lib/config/businessConfig'

// RD-CONF-10: platform identity (name/tagline/ogImage/currency) is sourced from the
// branding code default — one source of truth. These marketing helpers feed STATIC
// `export const metadata`, so they must stay synchronous and cannot read Firestore;
// they reflect the code default (runtime overrides apply to dynamic/client surfaces).
// baseUrl is env-seeded inside the branding default, so there is no separate copy.
const BRAND = BUSINESS_CONFIG_DEFAULTS.branding

export const SITE = {
  name:    BRAND.platformName,
  baseUrl: BRAND.baseUrl,
  tagline: BRAND.platformTagline,
  // RD-SEO-G — the dimensions of the file that is actually served, public/og-image.jpg. Since the
  // 2026-11-29 RD ticket rebrand that file is 1200×630 (1.91:1); the retired R-monogram artwork it
  // replaced was 1731×909, and declaring those numbers for the new file told crawlers the wrong size.
  // If a Super Admin points ogImageUrl at a different image, set these to match.
  ogImage: { url: BRAND.ogImageUrl, width: 1200, height: 630 },
} as const

/**
 * RD-SEO-8C · SEO-16 — Open Graph + Twitter image lists for a page that may have its own image.
 *
 * `own` is used only when it is an http(s) URL (the caller has already chosen a PUBLIC image —
 * an event's share image, banner or logo, or a published gallery cover) and it is declared WITHOUT
 * width/height: an organizer's image has no stored dimensions, and false dimensions mislead the
 * crawlers that trust them (RD-SEO-C). Otherwise the site's social image, with its real size.
 */
export function socialImages(own: string | null | undefined): {
  og: { url: string; width?: number; height?: number }[]
  twitter: string[]
} {
  const url = typeof own === 'string' && /^https?:\/\//i.test(own.trim()) ? own.trim() : null
  return url
    ? { og: [{ url }], twitter: [url] }
    : { og: [{ url: SITE.ogImage.url, width: SITE.ogImage.width, height: SITE.ogImage.height }], twitter: [SITE.ogImage.url] }
}

/** Absolute canonical URL for a path. */
export function canonical(path: string): string {
  return new URL(path.startsWith('/') ? path : `/${path}`, SITE.baseUrl).toString()
}

export interface BuildMetadataInput {
  title:       string
  description: string
  /**
   * The page's own path, used for its canonical and og:url. `null` = the page declares NO canonical and no og:url
   * (RBC, 2026-11-10): for a noindex page whose real URL is private (a signed receipt link) and that has no public
   * equivalent — pointing it at some other path would be a false canonical.
   */
  path:        string | null
  ogImage?:    string
  noIndex?:    boolean
}

/** Standard marketing-page metadata (title/description/canonical/OG/Twitter/robots). */
export function buildMetadata(input: BuildMetadataInput): Metadata {
  const url   = input.path === null ? undefined : canonical(input.path)
  const image = input.ogImage ?? SITE.ogImage.url
  return {
    title:       input.title,
    description: input.description,
    ...(url ? { alternates: { canonical: url } } : {}),
    openGraph: {
      title: input.title, description: input.description, ...(url ? { url } : {}),
      siteName: SITE.name, type: 'website', locale: 'en_IN',
      images: [{ url: image, width: SITE.ogImage.width, height: SITE.ogImage.height }],
    },
    twitter: {
      card: 'summary_large_image', title: input.title, description: input.description, images: [image],
    },
    robots: input.noIndex ? { index: false, follow: false } : { index: true, follow: true },
  }
}

// ─── JSON-LD builders (plain objects; pages embed via a ld+json script) ─────────

// ─── Brand entity (RD-SEO-A) ────────────────────────────────────────────────────
//
// "RegisterDesk" and "Register Desk" must resolve to ONE entity. Every page that describes the
// brand emits the same Organization under the same `@id`, so a crawler merges them rather than
// reading several organizations; WebSite and SoftwareApplication point at it by reference.
//
// `sameAs` is deliberately ABSENT until the owner supplies verified official profile URLs —
// an invented or unverified profile link is worse than none.

/** The brand as people actually type it. RegisterDesk stays the only public NAME. */
const ALTERNATE_NAMES = ['Register Desk', 'RegisterDesk.in']

/** Stable entity ids — fragments of the home URL, the schema.org convention. */
export const ENTITY_ID = {
  organization: `${SITE.baseUrl}/#organization`,
  website:      `${SITE.baseUrl}/#website`,
  software:     `${SITE.baseUrl}/#software`,
} as const

/**
 * The logo for structured data: the canonical mark's sanctioned derivative (same pixels, white
 * ground removed — see tests/unit/brandLockup). 256×256 meets the 112px minimum, where the
 * canonical SVG is ~4 MB, which is a poor thing to ask every crawler to fetch for a logo.
 */
const LOGO = { path: '/logo/RegisterDesk-Mark.png', width: 256, height: 256 }

export function organizationJsonLd(): Record<string, unknown> {
  // RD-LAUNCH-03: `name` stays the public brand — titles, previews and search results
  // must keep saying RegisterDesk. `legalName` is the schema.org field for the
  // registered entity, so machine consumers (and reviewers) can resolve ownership
  // without the brand ever being replaced.
  return {
    '@context':    'https://schema.org',
    '@type':       'Organization',
    '@id':         ENTITY_ID.organization,
    name:          SITE.name,
    alternateName: ALTERNATE_NAMES,
    legalName:     BRAND.legalName,
    url:           SITE.baseUrl,
    logo: {
      '@type': 'ImageObject', url: canonical(LOGO.path), width: LOGO.width, height: LOGO.height,
    },
    slogan:        SITE.tagline,
    // RD-SEO-8E · SEO-34 — the one brand descriptor, shared with the root metadata, the web manifest and the
    // homepage organizer band.
    description:   'RegisterDesk is an event registration, ticketing and check-in platform for organizers in '
      + 'India — conferences, corporate events, workshops, expos, Rotary and community events, marathons and '
      + 'sports events.',
    areaServed:    { '@type': 'Country', name: 'India' },
    contactPoint: [{
      '@type': 'ContactPoint', contactType: 'customer support',
      email: BRAND.supportEmail, areaServed: 'IN', availableLanguage: ['English'],
    }],
  }
}

/** The site entity, for the home page — the signal search engines use for the SITE NAME. */
export function websiteJsonLd(): Record<string, unknown> {
  return {
    '@context':    'https://schema.org',
    '@type':       'WebSite',
    '@id':         ENTITY_ID.website,
    name:          SITE.name,
    alternateName: ALTERNATE_NAMES,
    url:           `${SITE.baseUrl}/`,
    inLanguage:    'en-IN',
    publisher:     { '@id': ENTITY_ID.organization },
  }
}

/**
 * The product entity.
 *
 * RD-SEO-E — NO `offers`. It used to carry `{ price: '0' }`, which search engines render as
 * "Free" for the whole product; RegisterDesk is free to START (creating and publishing an event)
 * and charges by registration capacity above the configured free allowance. That model is a
 * live, Super-Admin-editable configuration (see /pricing), so no static figure here can stay
 * true. The description states the model in words and points at the page that has the numbers.
 */
export function softwareAppJsonLd(): Record<string, unknown> {
  return {
    '@context': 'https://schema.org', '@type': 'SoftwareApplication', '@id': ENTITY_ID.software,
    name: SITE.name, applicationCategory: 'BusinessApplication',
    publisher: { '@id': ENTITY_ID.organization },
    applicationSubCategory: 'Event management and registration software',
    operatingSystem: 'Web', url: SITE.baseUrl,
    description: 'Event management, online registration and ticketing for organizers in India. '
      + 'Creating and publishing an event is free; registration capacity above the free allowance '
      + `is charged per event, as published on ${canonical('/pricing')}.`,
  }
}

export function faqJsonLd(items: { question: string; answer: string }[]): Record<string, unknown> {
  return {
    '@context': 'https://schema.org', '@type': 'FAQPage',
    mainEntity: items.map(i => ({ '@type': 'Question', name: i.question, acceptedAnswer: { '@type': 'Answer', text: i.answer } })),
  }
}

/**
 * `baseUrl` is for DYNAMIC routes that already resolve the runtime base URL (the event page's
 * canonical does); static pages omit it and get the code-default SITE.baseUrl, as before.
 */
export function breadcrumbJsonLd(items: { name: string; path: string }[], baseUrl?: string): Record<string, unknown> {
  const abs = (path: string) => baseUrl
    ? new URL(path.startsWith('/') ? path : `/${path}`, baseUrl).toString()
    : canonical(path)
  return {
    '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: items.map((it, i) => ({ '@type': 'ListItem', position: i + 1, name: it.name, item: abs(it.path) })),
  }
}

// ─── Embedding JSON-LD in HTML (RD-SEO-8A · SEO-01) ───────────────────────────────
//
// A ld+json <script> is raw text to the HTML parser: it ends at the first `</script` it meets,
// INSIDE a JSON string or not. Plain JSON.stringify leaves `<` alone, so a name such as
// `</script><script>alert(1)</script>` closes the element and the rest runs as markup —
// stored XSS from any organizer-written field. Every HTML-significant character is therefore
// written as its JSON \u escape. Each escape sits inside a JSON string (JSON has no other
// place for these characters), so JSON.parse — and a crawler — reads back exactly the
// original value: the markup is unchanged, only its HTML spelling is.
//   <  >  &        — tag open / close, entity and `<!--` handling
//   U+2028 U+2029  — line terminators to a JavaScript parser that reads the block as code
const JSON_LD_ESCAPES: Record<string, string> = {
  '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', '\u2028': '\\u2028', '\u2029': '\\u2029',
}

/** JSON for a `<script type="application/ld+json">` body — safe for any string the data holds. */
export function serializeJsonLd(data: object): string {
  return JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, ch => JSON_LD_ESCAPES[ch])
}
