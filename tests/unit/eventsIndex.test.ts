// RD-SEO-EVENTS · /events — the complete public event index.
//
// Every public event page must be one link from a crawlable page. Before this, the homepage's
// curated slice (24 published, 90 days of completed) left registration-closed upcoming events,
// events beyond the slice and older completed events with NO internal link.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'

type Raw = Record<string, unknown>
const h = vi.hoisted(() => ({ docs: [] as { id: string; raw: Record<string, unknown> }[] }))

// A minimal fake of the one query shape listPublicEventIndex issues, plus getAll for counters.
vi.mock('@/lib/firebase/admin', () => {
  const page = (start: number, n: number) => {
    const slice = h.docs.slice(start, start + n).map(d => ({ id: d.id, data: () => d.raw }))
    return { empty: slice.length === 0, size: slice.length, docs: slice }
  }
  const query = (start = 0, n = 200): Record<string, unknown> => ({
    where: () => query(start, n), orderBy: () => query(start, n),
    limit: (k: number) => query(start, k),
    startAfter: (doc: { id: string }) => query(h.docs.findIndex(d => d.id === doc.id) + 1, n),
    get: async () => page(start, n),
  })
  return {
    adminAuth: {},
    adminDb: {
      collection: () => ({ ...query(), doc: (id: string) => ({ id }) }),
      getAll: async (...refs: { id: string }[]) => refs.map(r => ({ id: r.id, exists: true, data: () => ({ totalCount: 3 }) })),
    },
  }
})

const { listPublicEventIndex } = await import('@/lib/firebase/firestore/publicEvents')

const ev = (id: string, lifecycleStatus: string, start: string, over: Raw = {}): { id: string; raw: Raw } => ({
  id,
  raw: {
    slug: id, lifecycleStatus, visibility: 'public', publishedAt: null,
    eventDetails: { info: { name: id }, schedule: { startDate: start, endDate: start }, venue: { physical: { city: 'Chennai' } } },
    ...over,
  },
})

const TODAY = '2026-11-04'

describe('listPublicEventIndex', () => {
  beforeEach(() => {
    h.docs = [
      ev('open-later',     'published',           '2026-12-10'),
      ev('closed-upcoming','registration_closed', '2026-11-20'),   // the case the homepage orphaned
      ev('soon',           'published',           '2026-11-06'),
      ev('ended-old',      'completed',           '2025-01-15'),   // older than the 90-day window
      ev('ended-recent',   'registration_closed', '2026-10-01'),
      ev('private-one',    'published',           '2026-12-01', { visibility: 'private' }),
      ev('taken-down',     'published',           '2026-12-01', { moderationStatus: 'taken_down' }),
    ]
  })

  it('lists upcoming events soonest first — including one whose registration has closed', async () => {
    const { upcoming } = await listPublicEventIndex({ today: TODAY })
    expect(upcoming.map(e => e.slug)).toEqual(['soon', 'closed-upcoming', 'open-later'])
  })
  it('lists past events most recent first, however old', async () => {
    const { past } = await listPublicEventIndex({ today: TODAY })
    expect(past.map(e => e.slug)).toEqual(['ended-recent', 'ended-old'])
  })
  it('never lists a private or taken-down event', async () => {
    const { upcoming, past } = await listPublicEventIndex({ today: TODAY })
    const all = [...upcoming, ...past].map(e => e.slug)
    expect(all).not.toContain('private-one')
    expect(all).not.toContain('taken-down')
  })
  it('caps the list and says so', async () => {
    const out = await listPublicEventIndex({ today: TODAY, max: 2 })
    expect(out.upcoming.length + out.past.length).toBe(2)
    expect(out.truncated).toBe(true)
  })
  it('is empty with no public events', async () => {
    h.docs = [ev('private-one', 'published', '2026-12-01', { visibility: 'private' })]
    expect(await listPublicEventIndex({ today: TODAY })).toEqual({ upcoming: [], past: [], truncated: false })
  })
})

describe('/events page and sitemap', () => {
  // Comment-stripped: the file's prose explains why it does NOT read searchParams.
  const page = readFileSync('app/events/page.tsx', 'utf8').split(/\r?\n/).filter(l => !l.trim().startsWith('//')).join('\n')
  const sitemap = readFileSync('app/sitemap.ts', 'utf8')

  it('is one ISR prerender with one H1, a canonical and an ItemList of the events it links', () => {
    expect(page).toContain('export const revalidate = 60')
    expect(page).not.toContain('searchParams')
    expect((page.match(/<h1\b/g) ?? []).length).toBe(1)
    expect(page).toContain("path: '/events'")
    expect(page).toContain("'@type':    'ItemList'")
    expect(page).toContain('canonical(`/events/${e.slug}`)')
  })
  it('is noindex, follow while it lists nothing, and rethrows a failed read rather than caching empty', () => {
    expect(page).toContain('robots: empty ? { index: false, follow: true } : { index: true, follow: true }')
    expect(page).toMatch(/catch \(err\) \{[\s\S]*?throw err/)
  })
  it('the sitemap lists /events only while there are public events', () => {
    // SEO-2 — /events lists exactly the live events, so it is listed only while one exists.
    // RD-SEO-8F.1 · SEO-29 — the event entries are their own list; it holds only eligible (live, public) events.
    expect(sitemap).toContain('hasEvents = eventEntries.length > 0')
    expect(sitemap).toContain('if (!eventSitemapEligible(data)) continue')
    expect(sitemap).toContain('if (hasEvents  !== false) staticEntries.push({ url: `${BASE_URL}/events`')
  })
})
