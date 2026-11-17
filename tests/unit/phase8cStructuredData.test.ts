// RD-SEO-8C (2026-11-16, owner-approved) — Phase 8C structured data and search-entity corrections.
//
//   SEO-05 · results pages are WebPages ABOUT the event (stable @id), never a second SportsEvent / EventCompleted;
//            the Event carries the @id; an undescribed venue publishes no Place
//   SEO-16 · results, leaderboard and gallery social cards: branded titles, site name + locale, a real image
//            (event share image / banner / logo or the site image); private galleries never carry event images
//   SEO-18 · single-day end dates, event-zone offsets, missing zone → no offset, datetime-local validFrom,
//            and Offer availability read in the EVENT's zone (the booking gate's rule), not UTC
//   SEO-31 · private events emit no JSON-LD; breadcrumb Home → Events → event; logo fallback URL-checked;
//            campaign descriptions cut at a word boundary
//   DonateAction · only for a campaign that accepts donations (public + active + an amount to give)
//   SEO-39 · /causes ItemList of the listed causes, in display order, canonical URLs, none when empty
//   Security · hostile organizer strings never close a ld+json script on any of these pages
//
// Pages and builders are the real ones; only data sources are mocked.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { PUBLIC_BASE_URL } from '@/lib/seo/canonicalBase'

const BASE = 'https://rd.example.invalid'   // pure builders take the base URL as an argument
// RD-SEO-8F.1 · SEO-12 — the runtime branding override mocked (getBrandingConfig.baseUrl) is NO LONGER read for public URLs; output uses PUBLIC_BASE_URL.
// The real pages / loaders therefore emit PUB, never BASE.
const PUB = PUBLIC_BASE_URL

const h = vi.hoisted(() => ({
  events:    {} as Record<string, Record<string, unknown> | undefined>,
  campaigns: {} as Record<string, Record<string, unknown> | undefined>,
  causes:    [] as Array<Record<string, unknown>>,
  results:   { eventName: 'City Run', passName: '10K' },
  galleryCover: null as string | null,
}))

vi.mock('next/navigation', () => ({
  notFound:        () => { throw new Error('NEXT_NOT_FOUND') },
  redirect:        vi.fn(),
  useRouter:       () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  usePathname:     () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('@/lib/firebase/auth', () => ({ auth: {} }))
vi.mock('@/lib/config/resolveBrandingConfig', () => ({
  getBrandingConfig: async () => ({ platformName: 'RegisterDesk', baseUrl: 'https://rd.example.invalid', supportEmail: 'support@rd.example.invalid' }),
}))
vi.mock('@/lib/firebase/firestore/events', () => ({ getEventBySlug: async (s: string) => (h.events[s] ? { slug: s, ...h.events[s] } : null) }))
vi.mock('@/lib/events/publicEventAccess', () => ({ findPublicEvent: async (s: string) => (h.events[s] ? { slug: s, ...h.events[s] } : null) }))
vi.mock('@/components/report/ReportButton', () => ({ default: () => null }))
vi.mock('@/components/event-templates/TemplateRouter', () => ({ TemplateRouter: () => null }))
vi.mock('@/features/race-operations/components/public/EventResultsBanner', () => ({ EventResultsBanner: () => null }))
vi.mock('@/lib/events/eventPageProps', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/events/eventPageProps')>()),
  loadEventPageData: async () => ({ counter: null, linkedCampaign: null, exhibitorDirectory: [] }),
}))
vi.mock('@/features/race-operations/services/publicResults', () => {
  const race = (eventSlug: string, passSlug = '10k') => ({ eventSlug, passSlug, eventName: h.results.eventName, passName: h.results.passName, eventDate: '2026-08-22', publishedAt: null, totalCount: 2, finisherCount: 2 })
  return {
    resultsArePublicFor: async () => true,
    getEventResults: async (s: string) => ({ eventSlug: s, eventName: h.results.eventName, eventDate: '2026-08-22', races: [race(s)] }),
    getLeaderboard: async (s: string, p: string) => ({ race: race(s, p), rows: [], nextCursor: null, prevCursor: null }),
    searchRace: async (s: string, p: string) => ({ race: race(s, p), rows: [], matched: 'none' }),
  }
})
vi.mock('@/lib/config/resolveMediaConfig', () => ({ resolveMediaConfig: async () => ({ publicGalleryEnabled: true }) }))
vi.mock('@/features/public-gallery/services/publicGalleryService', async importOriginal => {
  const real = await importOriginal<typeof import('@/features/public-gallery/services/publicGalleryService')>()
  return {
    ...real,
    getPublicGalleryIndex: async (ctx: { eventName: string; eventSlug: string }) => ({
      eventName: ctx.eventName, eventSlug: ctx.eventSlug, totalPhotos: 5,
      galleries: [{ slug: 'day-1', name: 'Day 1', description: null, photoCount: 5, coverUrl: h.galleryCover }],
    }),
    getPublicGallery: async (ctx: { eventName: string; eventSlug: string }) => ({
      eventName: ctx.eventName, eventSlug: ctx.eventSlug, albums: [], initial: { photos: [], nextCursor: null },
      gallery: { slug: 'day-1', name: 'Day 1', description: null, photoCount: 5, coverUrl: h.galleryCover },
    }),
  }
})
vi.mock('@/lib/firebase/firestore/campaigns', () => ({
  getCampaignBySlug:  async (s: string) => h.campaigns[s] ?? null,
  getCampaignCounter: async () => null,
  listCampaigns:      async () => h.causes,
}))
vi.mock('@/lib/campaigns/linkedEventGate', () => ({
  campaignLinkedEventAllows: async () => true, linkedEventSlugOf: () => null, linkedEventsAllowingCampaigns: async () => new Set<string>(),
}))

const { buildEventJsonLd, eventImages, eventSocialImage, eventEntityId } = await import('@/lib/events/eventJsonLd')
const { serializeJsonLd, SITE } = await import('@/lib/marketing/seo')
const { campaignAcceptsDonations } = await import('@/lib/campaigns/campaignIndexability')
import type { EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'
import type { PassPublic } from '@/components/event-templates/types'

/** Every ld+json element in an unrendered server-component tree, parsed. */
function ldOf(node: ReactNode): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const walk = (n: ReactNode): void => {
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (!isValidElement(n)) return
    const p = n.props as { type?: string; children?: ReactNode; dangerouslySetInnerHTML?: { __html: string } }
    if (n.type === 'script' && p.type === 'application/ld+json') {
      const html = renderToStaticMarkup(n)
      const close = html.search(/<\/script/i)
      expect(html.slice(html.indexOf('>', close) + 1)).toBe('')           // nothing escapes the element
      const body = html.slice(html.indexOf('>') + 1, close)
      expect(body).not.toMatch(/[<>]/)
      const v = JSON.parse(body); (Array.isArray(v) ? v : [v]).forEach(x => out.push(x))
    }
    walk(p.children)
  }
  walk(node)
  return out
}

function details(over: Record<string, unknown> = {}): EventDetailsDraft {
  return {
    info:     { name: 'City Run', shortDesc: 'A 10K.', fullDesc: '' },
    media:    { coverBanner: { value: 'https://cdn.example.invalid/cover.jpg' } },
    schedule: { timezone: 'Asia/Kolkata', startDate: '2026-12-06', startTime: '05:30', endDate: '', endTime: '10:00' },
    venue:    { type: 'physical', physical: { name: 'Race Course', city: 'Coimbatore', state: 'Tamil Nadu', pincode: '641018', country: 'IN', addressLine1: '1 Main Rd' } },
    organizer: { name: 'Run Club', email: '', website: '' },
    seo:      { metaTitle: '', metaDescription: '', keywords: [] },
    ...over,
  } as unknown as EventDetailsDraft
}
const pass = (id: string, over: Partial<PassPublic> = {}): PassPublic =>
  ({ id, name: `Pass ${id}`, description: '', price: 500, quantity: 100, unlimited: false, status: 'active', ...over }) as PassPublic
function ld(ed: EventDetailsDraft, o: { now?: number; open?: boolean; opensOn?: string; passes?: PassPublic[]; lifecycle?: string; indexState?: 'live' | 'ended' | 'completed'; seats?: Record<string, unknown> } = {}) {
  return buildEventJsonLd(ed, {
    slug: 'city-run', baseUrl: BASE, lifecycleStatus: o.lifecycle ?? 'published', registrationOpen: o.open ?? true,
    registrationOpensOn: o.opensOn, passes: o.passes ?? [pass('a')], availability: (o.seats ?? {}) as never,
    now: o.now ?? Date.parse('2026-11-01T06:00:00Z'), indexState: o.indexState ?? 'live', eventType: 'sports',
  }) as Record<string, unknown> & { offers?: Record<string, unknown>[] }
}
const av = (x: Record<string, unknown>) => String(x.availability).replace('https://schema.org/', '')

beforeEach(() => { h.events = {}; h.campaigns = {}; h.causes = []; h.results = { eventName: 'City Run', passName: '10K' }; h.galleryCover = null })

// ═══ SEO-05 / SEO-18 · the Event entity ══════════════════════════════════════════════════════════════════════════════

describe('SEO-05 · Event entity: identity, status, location', () => {
  it('upcoming public event: stable @id, EventScheduled, Place with the real address', () => {
    const out = ld(details())
    expect(out['@id']).toBe(`${BASE}/events/city-run#event`)
    expect(out['@id']).toBe(eventEntityId(BASE, 'city-run'))
    expect(out['@type']).toBe('SportsEvent')
    expect(out.eventStatus).toBe('https://schema.org/EventScheduled')
    expect(out.location).toMatchObject({ '@type': 'Place', name: 'Race Course', address: { addressLocality: 'Coimbatore', streetAddress: '1 Main Rd' } })
  })
  it('completed event: still EventScheduled (schema.org: "has taken place as scheduled"), no Offers, never EventCompleted', () => {
    const out = ld(details(), { lifecycle: 'completed', open: false, indexState: 'completed' })
    expect(out.eventStatus).toBe('https://schema.org/EventScheduled')
    expect(out.offers).toBeUndefined()
    expect(JSON.stringify(out)).not.toContain('EventCompleted')
  })
  it('incomplete location: only what was given; nothing given → no location at all', () => {
    const cityOnly = ld(details({ venue: { type: 'physical', physical: { city: 'Madurai' } } }))
    expect(cityOnly.location).toEqual({ '@type': 'Place', name: 'Madurai', address: { '@type': 'PostalAddress', addressLocality: 'Madurai', addressCountry: 'IN' } })
    expect(ld(details({ venue: { type: 'physical', physical: {} } })).location).toBeUndefined()
    expect(ld(details({ venue: { type: 'physical' } })).location).toBeUndefined()
  })
})

describe('SEO-18 · dates and time zones', () => {
  it('single-day (no end date): ends the same day at its end time; no end time → the 23:59 end convention', () => {
    expect(ld(details()).endDate).toBe('2026-12-06T10:00:00+05:30')
    expect(ld(details({ schedule: { timezone: 'Asia/Kolkata', startDate: '2026-12-06', startTime: '05:30', endDate: '', endTime: '' } })).endDate).toBe('2026-12-06T23:59:00+05:30')
  })
  it('multi-day dates are preserved exactly', () => {
    const out = ld(details({ schedule: { timezone: 'Asia/Kolkata', startDate: '2026-12-06', startTime: '09:00', endDate: '2026-12-08', endTime: '17:00' } }))
    expect([out.startDate, out.endDate]).toEqual(['2026-12-06T09:00:00+05:30', '2026-12-08T17:00:00+05:30'])
  })
  it('each event zone gives its own offset (DST-aware); a missing or unknown zone gives no offset, never UTC', () => {
    const at = (timezone: string | undefined) => ld(details({ schedule: { timezone, startDate: '2026-12-06', startTime: '09:00', endDate: '', endTime: '17:00' } })).startDate
    expect(at('Asia/Kolkata')).toBe('2026-12-06T09:00:00+05:30')
    expect(at('America/New_York')).toBe('2026-12-06T09:00:00-05:00')
    expect(at('Asia/Dubai')).toBe('2026-12-06T09:00:00+04:00')
    expect(at(undefined)).toBe('2026-12-06T09:00:00')
    expect(at('Not/AZone')).toBe('2026-12-06T09:00:00')
  })
})

describe('SEO-18 · Offer availability follows the booking gate (event zone), not UTC', () => {
  const IST_LATE = Date.parse('2026-11-01T19:00:00Z')   // 2 Nov 00:30 in India, still 1 Nov in UTC
  it('registration open → InStock; closed → Discontinued; sold out → SoldOut', () => {
    expect(av(ld(details()).offers![0])).toBe('InStock')
    expect(av(ld(details(), { open: false }).offers![0])).toBe('Discontinued')
    expect(av(ld(details(), { seats: { a: { status: 'sold_out' } } }).offers![0])).toBe('SoldOut')
  })
  it('registration not yet open: validFrom at the opening, with the event offset (date and datetime-local forms)', () => {
    expect(ld(details(), { open: false, opensOn: '2026-11-20' }).offers![0].validFrom).toBe('2026-11-20T00:00:00+05:30')
    expect(ld(details(), { open: false, opensOn: '2026-11-20T09:30' }).offers![0].validFrom).toBe('2026-11-20T09:30:00+05:30')
  })
  it('a pass whose sales open on 2 Nov is ON SALE at 00:30 IST (UTC still says 1 Nov)', () => {
    const o = ld(details(), { now: IST_LATE, passes: [pass('a', { salesStartDate: '2026-11-02' })] }).offers![0]
    expect(av(o)).toBe('InStock')
    expect(o.validFrom).toBeUndefined()
  })
  it('a pass whose sales ended on 1 Nov is CLOSED at 00:30 IST on 2 Nov (UTC would still say on sale)', () => {
    expect(av(ld(details(), { now: IST_LATE, passes: [pass('a', { salesEndDate: '2026-11-01' })] }).offers![0])).toBe('Discontinued')
  })
  it('the page-stamped saleState (gate resolver) wins when present', () => {
    expect(av(ld(details(), { passes: [pass('a', { saleState: 'ended' })] }).offers![0])).toBe('Discontinued')
    expect(ld(details(), { passes: [pass('a', { saleState: 'scheduled', salesStartDate: '2026-11-15' })] }).offers![0].validFrom).toBe('2026-11-15T00:00:00+05:30')
  })
  it('registration opening later in the day: still validFrom until the local opening time', () => {
    const at0800ist = Date.parse('2026-11-20T02:30:00Z')
    expect(ld(details(), { now: at0800ist, open: false, opensOn: '2026-11-20T09:30' }).offers![0].validFrom).toBe('2026-11-20T09:30:00+05:30')
  })
})

describe('SEO-31 · images', () => {
  it('the logo fallback must be a web URL; social image order is share → banner → logo', () => {
    const noBanner = { media: { coverBanner: { value: '' }, logo: { value: 'logo.png' } } }
    expect(eventImages(details(noBanner))).toBeUndefined()
    expect(eventImages(details({ media: { coverBanner: { value: '' }, logo: { value: 'https://cdn.example.invalid/l.png' } } }))).toBe('https://cdn.example.invalid/l.png')
    expect(eventSocialImage(details({ seo: { shareImageUrl: 'https://cdn.example.invalid/s.jpg' } }))).toBe('https://cdn.example.invalid/s.jpg')
    expect(eventSocialImage(details({ seo: { shareImageUrl: 'javascript:x' } }))).toBe('https://cdn.example.invalid/cover.jpg')
    expect(eventSocialImage(details(noBanner))).toBeUndefined()
  })
})

// ═══ The event page ══════════════════════════════════════════════════════════════════════════════════════════════════

const eventDoc = (over: Record<string, unknown> = {}) => ({
  uid: 'o', draftId: 'd', eventType: 'sports', visibility: 'public', lifecycleStatus: 'published',
  pricing: { eventType: 'free', passes: [] }, planType: 'free_event', capacityPlan: 'free', totalCapacity: null,
  registrationForm: null, accessControl: null,
  eventDetails: { ...details(), schedule: { timezone: 'Asia/Kolkata', startDate: '2099-01-01', startTime: '10:00', endDate: '', endTime: '12:00' } },
  ...over,
})

describe('SEO-31 · event page structured data', () => {
  const render = async (slug: string) => {
    const { default: EventPage } = await import('@/app/events/[slug]/page')
    return ldOf(await EventPage({ params: Promise.resolve({ slug }) }) as ReactElement)
  }
  it('public live event: Event with @id = its canonical #event, then Breadcrumb Home → Events → event', async () => {
    h.events = { ev: eventDoc() }
    const [event, crumbs] = await render('ev')
    expect(event['@id']).toBe(`${PUB}/events/ev#event`)
    expect(event.url).toBe(`${PUB}/events/ev`)
    const items = (crumbs.itemListElement as { name: string; item: string; position: number }[])
    expect(items.map(i => [i.position, i.name, i.item])).toEqual([[1, 'Home', `${PUB}/`], [2, 'Events', `${PUB}/events`], [3, 'City Run', `${PUB}/events/ev`]])
  })
  it('completed public event: still described, EventScheduled, no Offers', async () => {
    h.events = { done: eventDoc({ lifecycleStatus: 'completed' }) }
    const [event] = await render('done')
    expect(event.eventStatus).toBe('https://schema.org/EventScheduled')
    expect(event.offers).toBeUndefined()
  })
  it('PRIVATE event: no structured data at all (live or completed); the page still renders', async () => {
    h.events = { inv: eventDoc({ visibility: 'private' }), invdone: eventDoc({ visibility: 'private', lifecycleStatus: 'completed' }) }
    expect(await render('inv')).toEqual([])
    const { default: EventPage } = await import('@/app/events/[slug]/page')
    await expect(EventPage({ params: Promise.resolve({ slug: 'inv' }) })).resolves.toBeTruthy()
    // a completed private event is "completed" for the robots rule, but it is still private: no markup
    // (eventIndexState ranks completed above private, so this case is the one the rule must not miss)
    expect(await render('invdone')).toEqual([])
  })
})

// ═══ SEO-05 / SEO-16 · results pages ═════════════════════════════════════════════════════════════════════════════════

describe('SEO-05 · results pages describe themselves and refer to the event', () => {
  beforeEach(() => { h.events = { run: eventDoc() } })
  it('/results/{event}: a WebPage about the event @id — no SportsEvent, no EventCompleted', async () => {
    const { default: Page } = await import('@/app/results/[eventSlug]/page')
    const [page] = ldOf(await Page({ params: Promise.resolve({ eventSlug: 'run' }) }) as ReactElement)
    expect(page['@type']).toBe('WebPage')
    expect(page.about).toEqual({ '@id': `${PUB}/events/run#event`, url: `${PUB}/events/run`, name: 'City Run' })
    expect(JSON.stringify(page)).not.toMatch(/SportsEvent|EventCompleted|EventScheduled|startDate|location/)
  })
  it('/results/{event}/{race}: same event identity', async () => {
    const { default: Page } = await import('@/app/results/[eventSlug]/[passSlug]/page')
    const [page] = ldOf(await Page({ params: Promise.resolve({ eventSlug: 'run', passSlug: '10k' }), searchParams: Promise.resolve({}) }) as ReactElement)
    expect(page['@type']).toBe('WebPage')
    expect((page.about as { '@id': string })['@id']).toBe(`${PUB}/events/run#event`)
    expect(JSON.stringify(page)).not.toMatch(/SportsEvent|EventCompleted|superEvent/)
  })
  it('the event page and both results pages share ONE @id', async () => {
    const { default: EventPage } = await import('@/app/events/[slug]/page')
    const [event] = ldOf(await EventPage({ params: Promise.resolve({ slug: 'run' }) }) as ReactElement)
    const { default: R } = await import('@/app/results/[eventSlug]/page')
    const { default: L } = await import('@/app/results/[eventSlug]/[passSlug]/page')
    const [r] = ldOf(await R({ params: Promise.resolve({ eventSlug: 'run' }) }) as ReactElement)
    const [l] = ldOf(await L({ params: Promise.resolve({ eventSlug: 'run', passSlug: '10k' }), searchParams: Promise.resolve({}) }) as ReactElement)
    expect(new Set([event['@id'], (r.about as { '@id': string })['@id'], (l.about as { '@id': string })['@id']]).size).toBe(1)
  })
})

describe('SEO-16 · social metadata', () => {
  type Md = { title?: unknown; openGraph?: { images?: { url: string; width?: number }[]; siteName?: string; locale?: string; url?: string }; twitter?: { images?: string[] }; robots?: unknown }
  const resultsMd = async (): Promise<Md> => (await import('@/app/results/[eventSlug]/page')).generateMetadata({ params: Promise.resolve({ eventSlug: 'run' }) }) as Promise<Md>
  const boardMd = async (): Promise<Md> => (await import('@/app/results/[eventSlug]/[passSlug]/page')).generateMetadata({ params: Promise.resolve({ eventSlug: 'run', passSlug: '10k' }) }) as Promise<Md>
  const galleryMd = async (slug: string): Promise<Md> => (await import('@/app/events/[slug]/gallery/page')).generateMetadata({ params: Promise.resolve({ slug }) }) as Promise<Md>
  const albumMd = async (slug: string): Promise<Md> => (await import('@/app/events/[slug]/gallery/[gallerySlug]/page')).generateMetadata({ params: Promise.resolve({ slug, gallerySlug: 'day-1' }), searchParams: Promise.resolve({}) } as never) as Promise<Md>

  it('results + leaderboard: branded title, site name, locale, the event banner; leaderboard stays noindex, follow', async () => {
    h.events = { run: eventDoc() }
    const r = await resultsMd(), l = await boardMd()
    expect(r.title).toBe('City Run — Results | RegisterDesk')
    expect(l.title).toBe('10K Results — City Run | RegisterDesk')
    for (const m of [r, l]) {
      expect(m.openGraph?.siteName).toBe('RegisterDesk'); expect(m.openGraph?.locale).toBe('en_IN')
      expect(m.openGraph?.images?.[0].url).toBe('https://cdn.example.invalid/cover.jpg')
      expect(m.twitter?.images?.[0]).toBe('https://cdn.example.invalid/cover.jpg')
    }
    expect(l.robots).toEqual({ index: false, follow: true })
  })
  it('missing event image → the site image with its real dimensions', async () => {
    h.events = { run: eventDoc({ eventDetails: { ...details({ media: { coverBanner: { value: '' } } }) } }) }
    const r = await resultsMd()
    expect(r.openGraph?.images?.[0]).toEqual({ url: SITE.ogImage.url, width: SITE.ogImage.width, height: SITE.ogImage.height })
  })
  it('public gallery + album: cover photo when public, else the event image; branded', async () => {
    h.events = { ev: eventDoc() }
    h.galleryCover = 'https://media.example.invalid/public/cover-1.jpg'
    const g = await galleryMd('ev'), a = await albumMd('ev')
    expect(g.title).toBe('Images — City Run | RegisterDesk')
    expect(a.title).toBe('Day 1 — City Run | RegisterDesk')
    for (const m of [g, a]) { expect(m.openGraph?.images?.[0].url).toBe(h.galleryCover); expect(m.openGraph?.siteName).toBe('RegisterDesk') }
    h.galleryCover = 'https://bucket.example.invalid/p.jpg?X-Amz-Signature=abc&X-Amz-Expires=300'   // expiring → not shareable
    expect((await galleryMd('ev')).openGraph?.images?.[0].url).toBe('https://cdn.example.invalid/cover.jpg')
  })
  it('PRIVATE gallery: never the cover or the event banner — the site image; robots stay noindex, nofollow', async () => {
    h.events = { inv: eventDoc({ visibility: 'private' }) }
    h.galleryCover = 'https://media.example.invalid/public/cover-1.jpg'
    for (const m of [await galleryMd('inv'), await albumMd('inv')]) {
      expect(m.openGraph?.images?.[0].url).toBe(SITE.ogImage.url)
      expect(m.twitter?.images?.[0]).toBe(SITE.ogImage.url)
      expect(JSON.stringify(m)).not.toMatch(/cover-1\.jpg|cdn\.example\.invalid\/cover/)
      expect(m.robots).toEqual({ index: false, follow: false })
    }
  })
})

// ═══ Campaigns ═══════════════════════════════════════════════════════════════════════════════════════════════════════

const campaign = (status: string, visibility = 'public', ds: unknown = undefined, over: Record<string, unknown> = {}) => ({
  status, visibility, moderationStatus: undefined, eventSubtype: null,
  campaignDetails: {
    basics: { title: 'Help the shelter', tagline: '', story: 'The shelter needs urgent repairs before the monsoon arrives and every contribution counts toward new roofing, beds, blankets and a kitchen that can feed everyone who comes.' },
    media: { coverImageUrl: null }, beneficiary: { name: 'Shelter Trust', type: 'organization' }, organizer: { name: 'Org', website: '' },
    goal: { targetAmountRupees: 1000, startDate: '2026-10-01', endDate: '2099-12-31', showGoalAmount: true }, taxConfig: { enabled: false },
  },
  ...(ds === undefined ? {} : { donationSettings: ds }), ...over,
})
const fullDs = (amounts: Record<string, unknown>) => ({
  amounts: { suggestedAmountsRupees: [100], allowCustomAmount: true, minimumAmountRupees: 10, maximumAmountRupees: null, ...amounts },
  donorExperience: { allowAnonymous: true, allowDedications: true, allowMessages: true, showDonorNames: true, showDonorCount: true, thankYouMessage: '' },
  notifications: { onEveryDonation: true, milestoneAlerts: [] },
})

describe('DonateAction follows real donation eligibility', () => {
  it('campaignAcceptsDonations: active+public only, and only with an amount to give', () => {
    expect(campaignAcceptsDonations(campaign('active'))).toBe(true)                                   // no settings → page defaults
    expect(campaignAcceptsDonations(campaign('active', 'public', fullDs({})))).toBe(true)
    expect(campaignAcceptsDonations(campaign('active', 'public', fullDs({ suggestedAmountsRupees: [], allowCustomAmount: false })))).toBe(false)
    for (const s of ['paused', 'ended', 'draft', 'cancelled']) expect(campaignAcceptsDonations(campaign(s)), s).toBe(false)
    expect(campaignAcceptsDonations(campaign('active', 'private'))).toBe(false)
    expect(campaignAcceptsDonations(null)).toBe(false)
  })
  const render = async (slug: string) => {
    const { default: Page } = await import('@/app/campaign/[slug]/page')
    return ldOf(await Page({ params: Promise.resolve({ slug }) }) as ReactElement)
  }
  it('the real page: DonateAction only for the active public campaign; none for paused / ended / private / disabled', async () => {
    h.campaigns = {
      a: campaign('active'), p: campaign('paused'), e: campaign('ended'), v: campaign('active', 'private'),
      off: campaign('active', 'public', fullDs({ suggestedAmountsRupees: [], allowCustomAmount: false })),
    }
    const [act] = await render('a')
    expect(act['@type']).toBe('DonateAction')
    expect(act.url).toBe(`${PUB}/campaign/a`)
    for (const s of ['p', 'e', 'v', 'off']) expect(await render(s), s).toEqual([])
    await expect(render('missing')).rejects.toThrow('NEXT_NOT_FOUND')
  })
  it('a long story is cut at a word boundary with an ellipsis (markup and meta description)', async () => {
    h.campaigns = { a: campaign('active') }
    const [act] = await render('a')
    const d = String(act.description)
    expect(d.length).toBeLessThanOrEqual(160)
    expect(d.endsWith('…')).toBe(true)
    expect(campaign('active').campaignDetails.basics.story).toContain(d.slice(0, -1).trim())
    const { generateMetadata } = await import('@/app/campaign/[slug]/page')
    expect((await generateMetadata({ params: Promise.resolve({ slug: 'a' }) })).description).toBe(d)
  })
})

// ═══ SEO-39 · /causes ════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-39 · /causes ItemList', () => {
  const cause = (slug: string, title: string, publishedAt: string | null) => ({
    slug, title, publishedAt, eventSubtype: null, tagline: '', coverImageUrl: null, beneficiaryName: '', totalRaisedPaise: 0, donorCount: 0,
    targetAmountRupees: 1000, endDate: '2099-12-31', showGoalAmount: true, is80G: false, organizerName: 'Org', subtype: null,
  })
  const render = async () => {
    const { default: Causes } = await import('@/app/causes/page')
    return ldOf(await Causes() as ReactElement)
  }
  it('several causes: positions follow the page order (newest first) with canonical URLs', async () => {
    h.causes = [cause('old', 'Old Cause', '2026-01-01T00:00:00.000Z'), cause('new', 'New Cause', '2026-10-01T00:00:00.000Z'), cause('mid', 'Mid Cause', '2026-05-01T00:00:00.000Z')]
    const [list] = await render()
    expect(list['@type']).toBe('ItemList')
    expect(list.numberOfItems).toBe(3)
    expect((list.itemListElement as { position: number; url: string; name: string }[]).map(i => [i.position, i.url, i.name])).toEqual([
      [1, `${PUB}/campaign/new`, 'New Cause'], [2, `${PUB}/campaign/mid`, 'Mid Cause'], [3, `${PUB}/campaign/old`, 'Old Cause'],
    ])
  })
  it('one cause → a one-item list; none → no ItemList at all', async () => {
    h.causes = [cause('only', 'Only Cause', null)]
    expect(((await render())[0].itemListElement as unknown[]).length).toBe(1)
    h.causes = []
    expect(await render()).toEqual([])
  })
  it('only what listCampaigns returns is listed (the page adds nothing of its own)', async () => {
    h.causes = [cause('listed', 'Listed', null)]
    const urls = ((await render())[0].itemListElement as { url: string }[]).map(i => i.url)
    expect(urls).toEqual([`${PUB}/campaign/listed`])
  })
})

// ═══ Security ════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('hostile organizer strings never close a script, and read back unchanged', () => {
  const HOSTILE = '</script><script>alert(1)</script> & "x" <b>ü 東京 🏃'
  it('event name, campaign title, cause title', async () => {
    h.events = { ev: eventDoc({ eventDetails: { ...details({ info: { name: HOSTILE, shortDesc: HOSTILE } }) } }) }
    const { default: EventPage } = await import('@/app/events/[slug]/page')
    const ev = ldOf(await EventPage({ params: Promise.resolve({ slug: 'ev' }) }) as ReactElement)
    expect(ev[0].name).toBe(HOSTILE)
    h.campaigns = { a: campaign('active', 'public', undefined, { campaignDetails: { ...campaign('active').campaignDetails, basics: { title: HOSTILE, tagline: HOSTILE, story: '' } } }) }
    const { default: Camp } = await import('@/app/campaign/[slug]/page')
    expect(ldOf(await Camp({ params: Promise.resolve({ slug: 'a' }) }) as ReactElement)[0].name).toBe(HOSTILE)
    h.causes = [{ slug: 'c', title: HOSTILE, publishedAt: null }]
    const { default: Causes } = await import('@/app/causes/page')
    expect((ldOf(await Causes() as ReactElement)[0].itemListElement as { name: string }[])[0].name).toBe(HOSTILE)
    expect(serializeJsonLd({ n: HOSTILE })).not.toMatch(/[<>&]/)
  })
})
