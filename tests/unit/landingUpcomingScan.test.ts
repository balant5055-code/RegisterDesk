// RD-VIS-F2 — approved public upcoming events must not be starved off the homepage's Upcoming section.
//
// The defect (audit 2026-12-09): the homepage read the 24 NEWEST `published` documents and only then dropped
// private, archived, taken-down and ended ones, so 24 newer non-listable documents produced ZERO Upcoming
// cards while eligible upcoming public events existed. listUpcomingPublicEvents scans the same query in the
// same order until it has collected `take` eligible events. These tests pin that, plus termination and cost.

import { describe, it, expect, beforeEach } from 'vitest'
import { vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const h = vi.hoisted(() => {
  interface RawEvent { id: string; data: Record<string, unknown> }
  const store = {
    events:   [] as RawEvent[],
    counters: new Map<string, number>(),
    limits:   [] as number[],
    gets:     0,
    docsRead: 0,
    where:    [] as Array<[string, string, unknown]>,
    orderBy:  [] as Array<[string, string]>,
  }
  const value = (d: Record<string, unknown>, path: string): unknown =>
    path.split('.').reduce<unknown>((acc, k) => (acc as Record<string, unknown> | undefined)?.[k], d)
  const docSnap = (e: RawEvent) => ({ id: e.id, exists: true, data: () => e.data })
  const queryStub = (docs: RawEvent[], lim?: number): Record<string, unknown> => ({
    where: (field: string, op: string, v: unknown) => {
      store.where.push([field, op, v])
      return queryStub(docs.filter(d => {
        const a = value(d.data, field)
        if (op === '==') return a === v
        if (op === 'in') return Array.isArray(v) && v.includes(a)
        throw new Error(`stub: ${op}`)
      }))
    },
    orderBy: (field: string, dir: string) => {
      store.orderBy.push([field, dir])
      return queryStub([...docs].sort((a, b) => {
        const av = String(value(a.data, field) ?? ''), bv = String(value(b.data, field) ?? '')
        return dir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv)
      }))
    },
    limit: (n: number) => { store.limits.push(n); return queryStub(docs, n) },
    startAfter: (cur: { id: string }) => {
      const i = docs.findIndex(d => d.id === cur.id)
      return queryStub(i === -1 ? docs : docs.slice(i + 1), lim)
    },
    get: async () => {
      store.gets++
      const snap = (lim === undefined ? docs : docs.slice(0, lim)).map(docSnap)
      store.docsRead += snap.length
      return { docs: snap, size: snap.length, empty: snap.length === 0 }
    },
    count: () => ({ get: async () => ({ data: () => ({ count: docs.length }) }) }),
    doc: (id: string) => ({ id }),
  })
  const adminDb = {
    collection: (name: string) => {
      if (name === 'events') return queryStub(store.events)
      if (name === 'registrationCounters') return { doc: (id: string) => ({ id }) }
      return queryStub([])
    },
    getAll: async (...refs: { id: string }[]) => refs.map(r => ({
      id: r.id, exists: store.counters.has(r.id), data: () => ({ totalCount: store.counters.get(r.id) ?? 0 }),
    })),
  }
  return { store, adminDb }
})

vi.mock('@/lib/firebase/admin', () => ({ adminDb: h.adminDb }))
vi.mock('@/lib/organizer/identity', () => ({
  organizersQuery: () => ({ count: () => ({ get: async () => ({ data: () => ({ count: 0 }) }) }) }),
}))

import { listUpcomingPublicEvents, listPublishedEvents, listPublicEventIndex } from '@/lib/firebase/firestore/publicEvents'

const store = h.store
const TODAY = '2026-12-09'
const FUTURE = '2027-01-15'
const ENDED = '2026-11-01'

let clock = 0
/** A real-shaped event document. publishedAt sorts by its ISO string, so publishedAt desc is a real order. */
function ev(slug: string, over: Record<string, unknown> = {}, opts: { start?: string; end?: string; publishedAt?: string } = {}) {
  clock++
  const iso = opts.publishedAt ?? new Date(Date.UTC(2026, 10, 1) + clock * 60_000).toISOString()
  const publishedAt = { toDate: () => new Date(iso), toString: () => iso }
  const start = opts.start ?? FUTURE
  return {
    id: slug,
    data: {
      lifecycleStatus: 'published', visibility: 'public', publishedAt,
      eventType: 'conference',
      eventDetails: {
        info: { name: `Event ${slug}` },
        schedule: { startDate: start, endDate: opts.end ?? start, timezone: 'Asia/Kolkata' },
        venue: { type: 'physical', physical: { city: 'Chennai', state: 'Tamil Nadu' } },
      },
      pricing: { eventType: 'free', passes: [] },
      ...over,
    },
  }
}
const many = (n: number, prefix: string, over: Record<string, unknown> = {}, opts: Parameters<typeof ev>[2] = {}) =>
  Array.from({ length: n }, (_, i) => ev(`${prefix}-${String(i).padStart(4, '0')}`, over, opts))
const slugs = (cards: { slug: string }[]) => cards.map(c => c.slug)
const run = (take = 24) => listUpcomingPublicEvents({ take, today: TODAY })

beforeEach(() => {
  store.events = []; store.counters = new Map(); store.limits = []; store.gets = 0; store.docsRead = 0
  store.where = []; store.orderBy = []; clock = 0
})

describe('eligible events appear', () => {
  it('an approved (published) public upcoming event appears, with its registration count', async () => {
    store.events = [ev('approved-public')]
    store.counters.set('approved-public', 7)
    const out = await run()
    expect(slugs(out)).toEqual(['approved-public'])
    expect(out[0].totalCount).toBe(7)
  })

  it('reuses the existing query: lifecycleStatus == published, ordered by publishedAt desc', async () => {
    store.events = [ev('a')]
    await run()
    expect(store.where).toEqual([['lifecycleStatus', '==', 'published']])
    expect(store.orderBy).toEqual([['publishedAt', 'desc']])
  })

  it('an event ending today is still upcoming; an undated event is not in the pool (the section cannot place it)', async () => {
    store.events = [ev('ends-today', {}, { start: '2026-12-01', end: TODAY }), ev('undated', { eventDetails: { info: { name: 'x' }, schedule: {} } })]
    expect(slugs(await run())).toEqual(['ends-today'])
  })
})

describe('the reported defect — newer non-listable documents no longer starve the section', () => {
  it('24 newer PRIVATE events do not push an upcoming public event out', async () => {
    store.events = [ev('public-older'), ...many(24, 'private', { visibility: 'private' })]
    expect(slugs(await run())).toEqual(['public-older'])
  })

  it('newer ENDED events do not push an upcoming public event out', async () => {
    store.events = [ev('public-older'), ...many(30, 'ended', {}, { start: ENDED })]
    expect(slugs(await run())).toEqual(['public-older'])
  })

  it('the scan continues across batches (120 newer private events, eligible one beyond the first batch)', async () => {
    store.events = [ev('public-oldest'), ...many(120, 'private', { visibility: 'private' })]
    expect(slugs(await run())).toEqual(['public-oldest'])
    expect(store.gets).toBe(3)                       // 50 + 50 + 21
  })

  it('ineligible events never take a display slot: 24 eligible are returned among 40 ineligible', async () => {
    store.events = [...many(24, 'pub'), ...many(20, 'priv', { visibility: 'private' }), ...many(20, 'old', {}, { start: ENDED })]
    const out = await run()
    expect(out).toHaveLength(24)
    expect(out.every(c => c.slug.startsWith('pub-'))).toBe(true)
  })
})

describe('excluded states stay excluded', () => {
  it('archived (lifecycle or archivedAt), taken-down, private, draft, pending-review and unpublished are hidden', async () => {
    store.events = [
      ev('ok'),
      ev('archived', { lifecycleStatus: 'archived', archivedAt: { toDate: () => new Date() } }),
      ev('archivedAt-on-published', { archivedAt: { toDate: () => new Date() } }),
      ev('taken-down', { moderationStatus: 'taken_down' }),
      ev('private', { visibility: 'private' }),
      ev('draft', { lifecycleStatus: 'draft' }),
      ev('pending', { lifecycleStatus: 'pending_review' }),
      ev('changes', { lifecycleStatus: 'changes_requested' }),
      ev('unpublished', { lifecycleStatus: 'unpublished' }),
      ev('cancelled', { lifecycleStatus: 'cancelled' }),
    ]
    expect(slugs(await run())).toEqual(['ok'])
  })

  it('missing / null visibility keeps the established backward-compatible rule (listed as public)', async () => {
    const legacy = ev('legacy'); delete (legacy.data as Record<string, unknown>).visibility
    store.events = [legacy, ev('null-vis', { visibility: null })]
    expect(slugs(await run()).sort()).toEqual(['legacy', 'null-vis'])
  })

  it('under_review moderation stays listed (only taken_down hides) — unchanged rule', async () => {
    store.events = [ev('under-review', { moderationStatus: 'under_review' })]
    expect(slugs(await run())).toEqual(['under-review'])
  })
})

describe('ordering is preserved', () => {
  it('returns eligible events in the canonical publishedAt-desc order', async () => {
    store.events = [
      ev('jan', {}, { publishedAt: '2026-01-01T00:00:00.000Z' }),
      ev('mar', {}, { publishedAt: '2026-03-01T00:00:00.000Z' }),
      ev('priv', { visibility: 'private' }, { publishedAt: '2026-04-01T00:00:00.000Z' }),
      ev('feb', {}, { publishedAt: '2026-02-01T00:00:00.000Z' }),
    ]
    expect(slugs(await run())).toEqual(['mar', 'feb', 'jan'])
  })
})

describe('cost and termination', () => {
  it('stops as soon as enough eligible events are collected — one small read in the common case', async () => {
    store.events = many(300, 'pub')
    const out = await run(24)
    expect(out).toHaveLength(24)
    expect(store.gets).toBe(1)
    expect(store.limits).toEqual([50])
    expect(store.docsRead).toBe(50)
  })

  it('an empty collection returns [] after a single query', async () => {
    expect(await run()).toEqual([])
    expect(store.gets).toBe(1)
  })

  it('an exhausted set that is an exact multiple of the batch terminates on the empty page', async () => {
    store.events = many(100, 'priv', { visibility: 'private' })
    expect(await run()).toEqual([])
    expect(store.gets).toBe(3)                       // 50, 50, then empty
  })

  it('a short final batch terminates without another read', async () => {
    store.events = many(70, 'priv', { visibility: 'private' })
    expect(await run()).toEqual([])
    expect(store.gets).toBe(2)
  })

  it('the scan is capped: 2,000 ineligible documents read at most 600', async () => {
    store.events = many(2000, 'priv', { visibility: 'private' })
    expect(await run()).toEqual([])
    expect(store.docsRead).toBeLessThanOrEqual(600)
    expect(store.gets).toBe(12)
  })

  it('take is clamped to 1..100', async () => {
    store.events = many(150, 'pub')
    expect(await listUpcomingPublicEvents({ take: 500, today: TODAY })).toHaveLength(100)
    expect(await listUpcomingPublicEvents({ take: 0, today: TODAY })).toHaveLength(1)
  })
})

describe('other listings are unchanged', () => {
  it('/events (listPublicEventIndex) still lists eligible public events and hides the rest', async () => {
    store.events = [ev('public-older'), ...many(24, 'private', { visibility: 'private' }), ev('ended-public', {}, { start: ENDED })]
    const idx = await listPublicEventIndex({ today: TODAY })
    expect(slugs(idx.upcoming)).toEqual(['public-older'])
    expect(slugs(idx.past)).toEqual(['ended-public'])
  })

  it('listPublishedEvents (hero facets, /api/events) keeps its single bounded page contract', async () => {
    store.events = many(30, 'pub')
    await listPublishedEvents({ limit: 24, withStats: false })
    expect(store.limits).toEqual([25])
    expect(store.gets).toBe(1)
  })
})

describe('homepage wiring', () => {
  const page = readFileSync(join(process.cwd(), 'app/page.tsx'), 'utf8')
  it('the Upcoming section is fed by the scanned pool; the hero facets still use the published page', () => {
    expect(page).toContain('upcoming = await listUpcomingPublicEvents({ take: HERO_POOL })')
    expect(page).toContain('<UpcomingEvents events={upcoming} />')
    expect(page).toContain("facetCounts(data.events, 'city')")
    expect(page).toContain('withoutShown(completed, upcoming, COMPLETED_CARDS)')
  })
})
