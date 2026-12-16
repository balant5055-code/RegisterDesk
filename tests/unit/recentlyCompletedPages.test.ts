// 2026-11-11 (owner) — Recently Completed is back on `/` and `/events`, as a SECONDARY section below the
// upcoming listing, without making any finished event indexable.
//
// These tests render the REAL pages (app/page.tsx and app/events/page.tsx) to static markup, with only the
// data layer mocked, so every assertion is about what a visitor actually receives:
//   · both sections together, in order; completed alone; neither completed → no section
//   · a failing completed read (or destination lookup) never takes the page down
//   · at most four completed cards; every event type; one card per event on a page
//   · /events: upcoming stays the only thing counted, the robots decision and the ItemList read upcoming alone
// The gates that keep cancelled / draft / rejected / private events out of the completed query live in that
// query and are pinned by homepageRecentlyCompleted.test.ts; the completed-event page's `noindex, follow` and
// the sitemap exclusion are pinned below against the shared rule they read (lib/events/eventIndexability).
//
// Responsive behaviour: the section's grid is a fixed class contract (1 → 3 → 4 columns) asserted here; the
// real-browser check at phone and desktop widths is part of the release verification, not this file.

import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import type { PublicEventCard } from '@/lib/firebase/firestore/publicEvents'
import { EVENT_TYPE_IDS } from '@/lib/events/eventTypeAvailability'

vi.mock('next/navigation', () => ({
  useRouter:       () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  usePathname:     () => '/',
  useSearchParams: () => new URLSearchParams(),
  redirect:        vi.fn(),
  notFound:        vi.fn(),
}))

const data = vi.hoisted(() => ({
  published:  [] as PublicEventCard[],
  completed:  [] as PublicEventCard[] | Error,
  index:      { upcoming: [] as PublicEventCard[], past: [] as PublicEventCard[], truncated: false },
  destFails:  false,
  takes:      [] as number[],
}))

vi.mock('@/lib/firebase/firestore/publicEvents', () => ({
  listPublishedEvents: vi.fn(async () => ({ events: data.published, stats: { totalEvents: 0, totalRegistrations: 0, totalCities: 0, totalOrganizers: 0 }, nextCursor: null })),
  listRecentlyCompletedEvents: vi.fn(async (opts: { take?: number } = {}) => {
    data.takes.push(opts.take ?? 4)
    if (data.completed instanceof Error) throw data.completed
    // The real query caps at `take`; so does this stand-in.
    return data.completed.slice(0, opts.take ?? 4)
  }),
  listPublicEventIndex: vi.fn(async () => data.index),
  // RD-VIS-F2 — the homepage's Upcoming pool. The stand-in returns the same fixtures; the section's own
  // upcomingSoonest still applies the date rule and the 8-card slice in the real component.
  listUpcomingPublicEvents: vi.fn(async () => data.published),
}))
vi.mock('@/lib/firebase/firestore/completedEventDestinations', () => ({
  resolveCompletedDestinations: vi.fn(async (slugs: string[]) => {
    if (data.destFails) throw new Error('destination lookup down')
    return Object.fromEntries(slugs.map(s => [s, { details: `/events/${s}` }]))
  }),
}))

// The upcoming rail reads the real UTC date; freeze it so dated fixtures never drift.
const TODAY = '2026-11-11'
beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(`${TODAY}T06:00:00.000Z`)) })
afterAll(() => { vi.useRealTimers() })

const day = (offset: number) => {
  const d = new Date(`${TODAY}T00:00:00.000Z`); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10)
}
function card(slug: string, offset: number, over: Partial<PublicEventCard> = {}): PublicEventCard {
  return {
    id: slug, slug, name: `Event ${slug}`, tagline: '', startDate: day(offset), endDate: day(offset), startTime: '09:00',
    city: 'Chennai', state: 'Tamil Nadu', venueType: 'physical', eventType: 'conference', bannerUrl: null, logoUrl: null,
    isFreeEvent: true, minPrice: 0, totalCapacity: 100, totalCount: 3, organizerName: 'Org', organizerLogo: null,
    approvalMode: 'auto', publishedAt: '2026-10-01T00:00:00.000Z', ...over,
  }
}

const silenceErrors = () => vi.spyOn(console, 'error').mockImplementation(() => {})

async function renderHome(): Promise<string> {
  const { default: Home } = await import('@/app/page')
  return renderToStaticMarkup((await Home()) as ReactElement)
}
async function renderEvents(): Promise<string> {
  const { default: EventsIndexPage } = await import('@/app/events/page')
  return renderToStaticMarkup((await EventsIndexPage()) as ReactElement)
}
async function eventsMetadata() {
  const { generateMetadata } = await import('@/app/events/page')
  return generateMetadata()
}

/** The slugs rendered as cards inside one section (by its heading id). */
function cardsIn(html: string, headingId: string): string[] {
  const start = html.indexOf(`id="${headingId}"`)
  if (start < 0) return []
  const end = html.indexOf('</section>', start)
  const body = html.slice(start, end < 0 ? undefined : end)
  return [...new Set([...body.matchAll(/href="\/events\/([a-z0-9-]+)"/g)].map(m => m[1]))]
}
const COMPLETED = 'recently-completed-heading'
const sectionCount = (html: string) => (html.match(new RegExp(`id="${COMPLETED}"`, 'g')) ?? []).length

beforeEach(() => {
  data.published = []
  data.completed = []
  data.index = { upcoming: [], past: [], truncated: false }
  data.destFails = false
  data.takes = []
})

describe.each([
  ['/',       renderHome,   'upcoming-events-heading'],
  ['/events', renderEvents, 'events-upcoming-heading'],
] as const)('%s', (route, render, UPCOMING) => {
  const setUpcoming = (events: PublicEventCard[]) => {
    data.published = events
    data.index = { upcoming: events, past: [], truncated: false }
  }

  it('1 · renders Upcoming and Recently Completed together, Upcoming first', async () => {
    setUpcoming([card('up-a', 5), card('up-b', 9)])
    data.completed = [card('done-a', -2), card('done-b', -6)]
    const html = await render()
    expect(cardsIn(html, UPCOMING).sort()).toEqual(['up-a', 'up-b'])
    expect(cardsIn(html, COMPLETED)).toEqual(['done-a', 'done-b'])
    expect(html.indexOf(`id="${UPCOMING}"`)).toBeLessThan(html.indexOf(`id="${COMPLETED}"`))
    expect(html).toContain('Recently Completed')
  })

  it('2 · renders Recently Completed when there is nothing upcoming', async () => {
    setUpcoming([])
    data.completed = [card('done-a', -2)]
    const html = await render()
    expect(cardsIn(html, UPCOMING)).toEqual([])
    expect(cardsIn(html, COMPLETED)).toEqual(['done-a'])
  })

  it('3 · omits the section entirely when there are no completed events', async () => {
    setUpcoming([card('up-a', 5)])
    data.completed = []
    const html = await render()
    expect(sectionCount(html)).toBe(0)
    expect(html).not.toContain('Recently Completed')
    expect(cardsIn(html, UPCOMING)).toEqual(['up-a'])
  })

  it('4 · a failing completed query drops the section, never the page', async () => {
    const err = silenceErrors()
    setUpcoming([card('up-a', 5)])
    data.completed = new Error('firestore unavailable')
    const html = await render()
    expect(cardsIn(html, UPCOMING)).toEqual(['up-a'])
    expect(sectionCount(html)).toBe(0)
    expect(err).toHaveBeenCalledWith(expect.stringContaining('recently-completed query failed (section omitted)'), expect.any(Error))
    err.mockRestore()
  })

  it('4b · a failing destination lookup keeps the section with details links only', async () => {
    const err = silenceErrors()
    setUpcoming([])
    data.completed = [card('done-a', -2)]
    data.destFails = true
    const html = await render()
    expect(cardsIn(html, COMPLETED)).toEqual(['done-a'])
    expect(err).toHaveBeenCalledWith(expect.stringContaining('completed destination lookup failed (details links only)'), expect.any(Error))
    err.mockRestore()
  })

  it('5 · shows at most four completed cards', async () => {
    setUpcoming([])
    data.completed = Array.from({ length: 9 }, (_, i) => card(`done-${i}`, -1 - i))
    const html = await render()
    expect(cardsIn(html, COMPLETED)).toEqual(['done-0', 'done-1', 'done-2', 'done-3'])
  })

  it('6 · every event type renders in both sections, with no type-specific gate', async () => {
    const types = [...EVENT_TYPE_IDS, null]
    setUpcoming(types.map((t, i) => card(`up-${t ?? 'none'}`, 3 + i, { eventType: t })))
    data.completed = types.slice(0, 4).map((t, i) => card(`done-${t ?? 'none'}`, -1 - i, { eventType: t }))
    const html = await render()
    expect(cardsIn(html, COMPLETED)).toEqual(types.slice(0, 4).map(t => `done-${t ?? 'none'}`))
    // and the remaining types, completed, in a second render
    data.completed = types.slice(4).map((t, i) => card(`done-${t ?? 'none'}`, -1 - i, { eventType: t })).slice(0, 4)
    expect(cardsIn(await render(), COMPLETED)).toEqual(types.slice(4, 8).map(t => `done-${t ?? 'none'}`))
  })

  it('8 · never shows one event as two cards: an event the upcoming list shows is dropped from completed', async () => {
    // A day-boundary disagreement (UTC vs the event's own time zone) can put one event in both queries.
    const both = card('edge', 0)
    setUpcoming([both, card('up-a', 4)])
    data.completed = [both, card('done-a', -2)]
    const html = await render()
    const up = cardsIn(html, UPCOMING), done = cardsIn(html, COMPLETED)
    expect(up).toContain('edge')
    expect(done).toEqual(['done-a'])
    expect(up.filter(s => done.includes(s))).toEqual([])
  })

  it('11 · the section uses the shared responsive grid: 1 column on phones, 3 on tablets, 4 on desktop', async () => {
    setUpcoming([])
    data.completed = [card('done-a', -2)]
    const html = await render()
    const section = html.slice(html.indexOf(`id="${COMPLETED}"`))
    expect(section).toMatch(/class="[^"]*\bgrid-cols-1\b[^"]*\bmd:grid-cols-3\b[^"]*\bxl:grid-cols-4\b/)
    expect(route).toBeTruthy()
  })
})

describe('/events — completed never feeds what the page counts, indexes or describes', () => {
  it('fills four completed cards even when one is dropped as a duplicate (reads a few spare)', async () => {
    const edge = card('edge', 0)
    data.index = { upcoming: [edge], past: [], truncated: false }
    data.completed = [edge, card('d1', -1), card('d2', -2), card('d3', -3), card('d4', -4), card('d5', -5)]
    const html = await renderEvents()
    expect(cardsIn(html, COMPLETED)).toEqual(['d1', 'd2', 'd3', 'd4'])
    expect(data.takes).toEqual([8])
  })

  it('the ItemList JSON-LD lists upcoming events only', async () => {
    data.index = { upcoming: [card('up-a', 5)], past: [], truncated: false }
    data.completed = [card('done-a', -2)]
    const html = await renderEvents()
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)![1].replace(/\\u003c/g, '<'))
    const list = (ld as Array<Record<string, unknown>>).find(x => x['@type'] === 'ItemList') as { itemListElement: Array<{ url: string }> }
    expect(list.itemListElement.map(i => i.url)).toEqual([expect.stringMatching(/\/events\/up-a$/)])
  })

  it('robots: completed events never make an empty listing indexable', async () => {
    data.index = { upcoming: [], past: [card('old', -30)], truncated: false }
    data.completed = [card('done-a', -2)]
    expect((await eventsMetadata()).robots).toEqual({ index: false, follow: true })
    data.index = { upcoming: [card('up-a', 5)], past: [], truncated: false }
    expect((await eventsMetadata()).robots).toEqual({ index: true, follow: true })
  })

  it('keeps the empty-state message when nothing is upcoming, with completed below it', async () => {
    data.index = { upcoming: [], past: [], truncated: false }
    data.completed = [card('done-a', -2)]
    const html = await renderEvents()
    expect(html).toContain('No upcoming public events right now.')
    expect(html.indexOf('No upcoming public events right now.')).toBeLessThan(html.indexOf(`id="${COMPLETED}"`))
  })
})

describe('the homepage requests exactly four completed cards', () => {
  it('take: 4', async () => {
    data.completed = [card('done-a', -2)]
    await renderHome()
    expect(data.takes).toEqual([4])
  })
})

describe('SEO — showing a finished event does not make it indexable (9, 10)', () => {
  it('9 · a completed event page is noindex, follow: the shared live rule refuses it', async () => {
    const { isIndexableLiveEvent } = await import('@/lib/events/eventIndexability')
    const doc = (lifecycleStatus: string, start: string) => ({
      lifecycleStatus, visibility: 'public', eventDetails: { schedule: { startDate: start, endDate: start, timezone: 'Asia/Kolkata' } },
    })
    const now = new Date(`${TODAY}T06:00:00.000Z`)
    expect(isIndexableLiveEvent(doc('completed', day(-3)), now)).toBe(false)
    expect(isIndexableLiveEvent(doc('published', day(-3)), now)).toBe(false)   // ended, still 'published'
    expect(isIndexableLiveEvent(doc('published', day(5)), now)).toBe(true)     // live events keep indexability
  })

  it('9 · the event page and the sitemap still read that one rule (unchanged by this work)', async () => {
    const { readFileSync } = await import('node:fs')
    const page = readFileSync('app/events/[slug]/page.tsx', 'utf8')
    const sitemap = readFileSync('app/sitemap.ts', 'utf8')
    expect(page).toMatch(/isIndexableLiveEvent|eventIndexability/)
    // RD-SEO-8F.1 · SEO-29 — the sitemap reads the rule through eventSitemapEligible (lib/seo/sitemapAssembly).
    expect(sitemap).toContain('if (!eventSitemapEligible(data)) continue')
    expect(readFileSync('lib/seo/sitemapAssembly.ts', 'utf8')).toContain('return isIndexableLiveEvent(')
  })

  it('10 · neither page adds completed events to the sitemap or any indexed feed', async () => {
    const { readFileSync } = await import('node:fs')
    for (const f of ['app/sitemap.ts', 'app/robots.ts']) {
      expect(readFileSync(f, 'utf8')).not.toMatch(/listRecentlyCompletedEvents|RecentlyCompleted/)
    }
  })
})
