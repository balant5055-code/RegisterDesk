// RD-SEO A · B · D · E · F — brand entity, commercial landing pages, runner-result indexing,
// pricing structured data and solution-page content. Source- and registry-level pins.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

const { organizationJsonLd, websiteJsonLd, softwareAppJsonLd, ENTITY_ID } = await import('@/lib/marketing/seo')
const { COMMERCIAL_PAGE_LIST } = await import('@/content/marketing/commercial-pages')
const { SOLUTION_PAGES, solutionPath } = await import('@/content/marketing/solution-pages')

const ROOT = process.cwd()
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')
const routeFileFor = (href: string) => join(ROOT, 'app', href.replace(/^\//, ''), 'page.tsx')
const SOLUTIONS = Object.values(SOLUTION_PAGES)
const ALL_PAGES = [...COMMERCIAL_PAGE_LIST, ...SOLUTIONS]

describe('Batch A · one brand entity', () => {
  it('names "Register Desk" as the same organization and website, with stable ids', () => {
    const org = organizationJsonLd()
    const site = websiteJsonLd()
    expect(org.name).toBe('RegisterDesk')
    expect(org.alternateName).toContain('Register Desk')
    expect(site.alternateName).toContain('Register Desk')
    expect(org['@id']).toBe(ENTITY_ID.organization)
    expect(site.publisher).toEqual({ '@id': ENTITY_ID.organization })
  })
  it('carries a crawlable logo file that exists on disk', () => {
    const logo = organizationJsonLd().logo as { url: string; width: number }
    expect(existsSync(join(ROOT, 'public', new URL(logo.url).pathname))).toBe(true)
    expect(logo.width).toBeGreaterThanOrEqual(112)
  })
  it('publishes NO sameAs until verified profile URLs are supplied', () => {
    expect(JSON.stringify([organizationJsonLd(), websiteJsonLd()])).not.toContain('sameAs')
  })
  it('the home page emits the WebSite entity', () => {
    expect(read('app/page.tsx')).toContain('websiteJsonLd()')
  })
})

describe('Phase 1 · pricing questions come from live configuration', async () => {
  const { buildPricingFaqs, PLANS_RETIRED_ON } = await import('@/content/marketing/pricing')
  type Cfg = NonNullable<Parameters<typeof buildPricingFaqs>[0]>
  const svc = (unitPricePaise: number) => ({ available: true as const, config: {
    enabled: true, unitPricePaise, gstRatePercent: 18, minQuantity: 1, maxQuantity: null, presets: [], onExhausted: 'block' as const,
  } })
  const cfg = (free: number, rate: number, feePct: number): Cfg => ({
    terms: { freeRegistrationCapacity: free, activationRatePaise: rate, gstRatePercent: 18,
      attendeeTransactionFeePercent: 2.5, capacityDecreaseFeePercent: 1, maximumEventCapacity: 200_000 },
    services: { whatsapp: svc(20), certificates: svc(190), media: svc(190) },
    ticketFee: { percent: feePct, fixedPaise: 0, minPaise: 0, maxPaise: 0, gstRatePercent: 18 },
  } as unknown as Cfg)
  const all = (c: Cfg | null) => buildPricingFaqs(c).map(f => `${f.question} ${f.answer}`).join(' ')

  it('names the retired plans only to say they were retired, on the approved date', () => {
    const [retired] = buildPricingFaqs(null)
    expect(PLANS_RETIRED_ON).toBe('7 October 2026')
    expect(retired.answer).toMatch(/^No\. The Starter, Professional, Business and Enterprise plans were retired on 7 October 2026/)
  })
  it('quotes exactly the configured allowance, rate, service prices and platform fee', () => {
    const text = all(cfg(100, 150, 1))
    expect(text).toContain('includes 100 registrations at no charge')
    expect(text).toContain('₹1.50 per registration')
    expect(text).toContain('WhatsApp message allowance (₹0.20 per message)')
    expect(text).toContain('certificate allowance (₹1.90 per certificate)')
    expect(text).toContain('1% on paid ticket sales + GST')
  })
  it('follows a configuration change with no code change', () => {
    const text = all(cfg(250, 200, 0.5))
    expect(text).toContain('includes 250 registrations')
    expect(text).toContain('₹2 per registration')
    expect(text).toContain('0.5% on paid ticket sales')
    expect(text).not.toContain('₹1.50')
  })
  it('with pricing unavailable, quotes no price, percentage or allowance — only the retirement date', () => {
    const text = all(null)
    expect(text).not.toMatch(/₹|\d+(\.\d+)?%/)
    expect(text.replace('7 October 2026', '')).not.toMatch(/\d/)
  })
  it('the /pricing FAQPage markup is the array the page renders', () => {
    const page = read('app/pricing/page.tsx')
    expect(page).toContain('const PRICING_FAQS = buildPricingFaqs(pricing)')
    expect(page).toContain('faqJsonLd(PRICING_FAQS)')
    expect(page).toContain('PRICING_FAQS.map(')
  })
})

describe('Phase 2 · B1 · distinct intents and no cross-page FAQ duplicates', async () => {
  const { FAQ_ITEMS } = await import('@/content/marketing/faq')
  const { buildPricingFaqs } = await import('@/content/marketing/pricing')
  const norm = (q: string) => q.trim().toLowerCase()

  it('no landing or solution page repeats a /support or /pricing question', () => {
    const elsewhere = new Set([...FAQ_ITEMS.map(f => norm(f.question)), ...buildPricingFaqs(null).map(f => norm(f.question))])
    for (const p of ALL_PAGES) for (const f of p.faqs ?? []) {
      expect(elsewhere.has(norm(f.question)), `${p.slug}: "${f.question}"`).toBe(false)
    }
  })
  it('the ticketing FAQ answers the seller, not the generic fee question', () => {
    const ticketing = COMMERCIAL_PAGE_LIST.find(p => p.slug === 'event-ticketing-platform')!
    const q = ticketing.faqs!.map(f => f.question)
    expect(q).toContain('What does RegisterDesk charge when I sell tickets?')
    expect(q).not.toContain('What fees apply to paid tickets?')
  })
  it('/solutions/sports targets sports event management, not marathon registration', () => {
    const s = SOLUTION_PAGES.sports
    expect(s.seo.title).toMatch(/^Sports Event Management/)
    expect(`${s.seo.title} ${s.hero.headline}`).not.toMatch(/marathon/i)
    expect(s.breadcrumbLabel).toBe('Sports Events')
  })
  // RD-SEO-8E · SEO-09 — supersedes "covers per-session capacity, session check-in, tracks, applications and
  // badges". Re-verified against the code: no screen sends a session selection or calls session check-in, and
  // no organizer screen can open speaker/sponsor applications — tests/unit/phase8eContentBrand pins those facts
  // and bans the claims. The page still covers what IS shipped.
  it('/solutions/conferences covers the agenda, tracks, speakers, sponsors, badges, check-in and certificates', () => {
    const c = JSON.stringify(SOLUTION_PAGES.conferences).toLowerCase()
    for (const topic of ['multi-track', 'tracks', 'speaker', 'sponsor', 'delegate badges', 'qr', 'certificates', 'coupons']) {
      expect(c, topic).toContain(topic)
    }
    for (const gone of ['per-session capacity', 'session check-in', 'applications']) expect(c, gone).not.toContain(gone)
  })
  it('/solutions/fundraisers covers fundraising events, charity runs, galas and linked campaigns', () => {
    const f = JSON.stringify(SOLUTION_PAGES.fundraisers).toLowerCase()
    for (const topic of ['charity run', 'gala', 'linked', 'donation-only', '80g']) expect(f, topic).toContain(topic)
    // Campaigns link only to fundraising events — the page must say so rather than imply any event.
    expect(f).toContain('donation campaigns link only to fundraising events')
  })
})

// SEO-2 (2026-11-10) — attendee management was merged into /event-registration-platform before first deploy.
describe('Phase 2 · B2 · check-in and marathon pages (attendee management merged into registration)', async () => {
  const { COMMERCIAL_PAGES } = await import('@/content/marketing/commercial-pages')
  const { buildMetadata } = await import('@/lib/marketing/seo')
  const { PRIMARY_NAV } = await import('@/content/marketing/navigation')
  const NEW = [COMMERCIAL_PAGES.checkin, COMMERCIAL_PAGES.marathon]
  const links = (p: { related?: { links: { href: string }[] } }) => (p.related?.links ?? []).map(l => l.href)

  it('each has a route rendering its own registry entry, a self-canonical and Open Graph', () => {
    for (const [key, p] of [['checkin', NEW[0]], ['marathon', NEW[1]]] as const) {
      const route = read(`app${solutionPath(p)}/page.tsx`)
      expect(route).toContain(`COMMERCIAL_PAGES.${key}`)
      expect(route).toContain('solutionPath(CONFIG)')
      const md = buildMetadata({ title: p.seo.title, description: p.seo.description, path: solutionPath(p) })
      expect(String(md.alternates?.canonical)).toMatch(new RegExp(`${solutionPath(p)}$`))
      expect(md.openGraph?.title).toBe(p.seo.title)
    }
  })
  it('are in the sitemap through the commercial registry', () => {
    for (const p of NEW) expect(COMMERCIAL_PAGE_LIST).toContain(p)
    expect(read('app/sitemap.ts')).toContain('COMMERCIAL_PAGE_LIST.map(')
  })
  it('FAQPage markup is built from the same FAQ array the page renders', () => {
    const renderer = read('components/marketing/solutions/SolutionPage.tsx')
    expect(renderer).toContain('faqJsonLd(faqs)')
    expect(renderer).toContain('faqs.map(')
    for (const p of NEW) expect((p.faqs ?? []).length).toBeGreaterThanOrEqual(5)
  })
  it('keeps intents separate: registration now owns attendee management; marathon is races only', () => {
    expect(COMMERCIAL_PAGES.registration.seo.title).toMatch(/Attendee Management/)
    expect(COMMERCIAL_PAGES.registration.overview!.paragraphs.join(' ')).toMatch(/Registration is the start, not the end/)
    expect(SOLUTION_PAGES.sports.seo.title).not.toMatch(/marathon/i)
    expect(COMMERCIAL_PAGES.marathon.seo.title).toMatch(/^Marathon/)
  })
  it('links the new pages to the pages they serve — and back', () => {
    expect(links(SOLUTION_PAGES.sports)).toContain('/marathon-registration')
    expect(links(COMMERCIAL_PAGES.marathon)).toEqual(expect.arrayContaining(['/solutions/sports', '/qr-code-event-check-in', '/results']))
    expect(links(COMMERCIAL_PAGES.checkin)).toEqual(expect.arrayContaining(['/event-registration-platform', '/marathon-registration']))
    expect(links(COMMERCIAL_PAGES.registration)).toEqual(expect.arrayContaining(['/qr-code-event-check-in', '/event-ticketing-platform']))
    expect(links(COMMERCIAL_PAGES.ticketing)).toContain('/qr-code-event-check-in')
    // No page links to itself, and no related list runs past six.
    for (const p of ALL_PAGES) {
      expect(links(p), p.slug).not.toContain(solutionPath(p))
      expect(links(p).length, p.slug).toBeLessThanOrEqual(6)
    }
  })
  it('the navigation names the sports page "Sports Events"', () => {
    const sports = PRIMARY_NAV.flatMap(m => m.groups ?? []).flatMap(g => g.items).find(i => i.id === 'sports')
    expect(sports?.title).toBe('Sports Events')
    expect(sports?.href).toBe('/solutions/sports')
  })
  it('claims no feature the product does not ship', () => {
    const copy = JSON.stringify(NEW).toLowerCase()
    // Paid-registration approval and team registration are not shipped capabilities.
    for (const banned of ['team registration', 'paid registrations can be approved', 'separate scanner device is required', 'exhibitor directory']) {
      expect(copy, banned).not.toContain(banned)
    }
    expect(copy).toContain('works offline')
  })
})

describe('Batch E · pricing structured data', () => {
  it('the product entity makes no price claim', () => {
    const app = softwareAppJsonLd()
    expect(app).not.toHaveProperty('offers')
    expect(JSON.stringify(app)).not.toMatch(/"price"/)
  })
  it('the only "free" it states is creating and publishing an event', () => {
    expect(String(softwareAppJsonLd().description)).toMatch(/Creating and publishing an event is free/)
  })
})

describe('Batch D · runner result pages', () => {
  it('are noindex but followed, and stay crawlable (not robots-disallowed)', () => {
    expect(read('app/results/[eventSlug]/[passSlug]/[bibNumber]/page.tsx')).toContain('robots: { index: false, follow: true }')
    expect(read('app/robots.ts')).not.toMatch(/['"]\/results/)
  })
})

describe('Batch B · the commercial landing pages (SEO-2: six)', () => {
  it('each has a route, a root-level path and a sitemap entry from the registry', () => {
    expect(COMMERCIAL_PAGE_LIST.map(p => solutionPath(p))).toEqual([
      '/event-management-software', '/event-registration-platform', '/event-ticketing-platform',
      '/event-booking-platform',
      // RD-SEO-B2
      '/qr-code-event-check-in', '/marathon-registration',
    ])
    // SEO-2 — the two merged pages were never deployed: no route, no redirect, no link left anywhere.
    for (const gone of ['/event-hosting-platform', '/event-attendee-management']) {
      expect(existsSync(routeFileFor(gone)), gone).toBe(false)
      for (const f of ['content/marketing/commercial-pages.ts', 'content/marketing/solution-pages.ts', 'content/marketing/navigation.ts', 'next.config.ts'])
        expect(read(f).split('\n').filter(l => l.includes(gone) && !l.trim().startsWith('//')), `${f} → ${gone}`).toEqual([])
    }
    for (const p of COMMERCIAL_PAGE_LIST) expect(existsSync(routeFileFor(solutionPath(p))), solutionPath(p)).toBe(true)
    expect(read('app/sitemap.ts')).toContain('COMMERCIAL_PAGE_LIST')
  })
})

describe('Batch B + F · distinct, substantive pages', () => {
  const field = (get: (p: (typeof ALL_PAGES)[number]) => string) => ALL_PAGES.map(get)

  it('no two pages share a title, a description or an h1', () => {
    for (const values of [field(p => p.seo.title), field(p => p.seo.description), field(p => p.hero.headline)]) {
      expect(new Set(values).size).toBe(values.length)
    }
  })
  it('no FAQ question is asked on two pages', () => {
    const qs = ALL_PAGES.flatMap(p => (p.faqs ?? []).map(f => f.question.toLowerCase()))
    expect(new Set(qs).size).toBe(qs.length)
  })
  it('every page carries real prose and FAQs, not tiles alone', () => {
    for (const p of ALL_PAGES) {
      const words = (p.overview?.paragraphs ?? []).join(' ').split(/\s+/).length
      expect(words, `${p.slug} overview words`).toBeGreaterThanOrEqual(120)
      expect((p.faqs ?? []).length, `${p.slug} faqs`).toBeGreaterThanOrEqual(4)
    }
  })
  it('titles and descriptions fit search snippets', () => {
    for (const p of ALL_PAGES) {
      expect(p.seo.title.length, p.seo.title).toBeLessThanOrEqual(65)
      expect(p.seo.description.length, p.seo.description).toBeLessThanOrEqual(170)
    }
  })
  it('every internal link points at a page that exists', () => {
    const hrefs = ALL_PAGES.flatMap(p => [
      ...(p.related?.links ?? []).map(l => l.href),
      ...(p.faqs ?? []).flatMap(f => (f.href ? [f.href] : [])),
    ])
    for (const href of new Set(hrefs)) expect(existsSync(routeFileFor(href)), href).toBe(true)
  })
  it('makes no claim the platform switches off, and never says the platform is free', () => {
    const copy = JSON.stringify(ALL_PAGES).toLowerCase()
    for (const banned of ['waitlist', 'sms', 'push notification', 'whatsapp inbox', 'free forever', 'completely free', 'always free']) {
      expect(copy, banned).not.toContain(banned)
    }
  })
})
