// Recently Completed Events — the rule, and the bug it fixes.
//
// ═══ THE BUG ═════════════════════════════════════════════════════════════════
// A real, published, public event had happened, and it appeared NOWHERE on the homepage.
// The cause was not the UI: `listPublishedEvents` filters `lifecycleStatus == 'published'`,
// and an event that has actually run has usually LEFT that state — closing registration moves
// it to 'registration_closed', the organizer's Complete action moves it to 'completed'. No
// page size, no ordering change and no client-side filter can surface a document the query
// structurally excludes. That is what §1 pins, against the exact document shape found in the
// development database.
//
// ═══ WHAT MUST NOT REGRESS ═══════════════════════════════════════════════════
// Reaching into two more lifecycle states widens a PUBLIC listing, so every gate that
// protected the published listing has to still hold here: private events, admin takedowns and
// archived events stay invisible, and 'cancelled' / 'unpublished' / 'draft' are never even
// queried. §3 pins each one.
//
// Runs in the `node` environment against a Firestore double that actually APPLIES `where`,
// `orderBy`, `limit` and `startAfter` — a passthrough stub would let a cancelled event through
// and report a green test for a broken gate.

import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// ── Firestore double ──────────────────────────────────────────────────────────

const h = vi.hoisted(() => {
  interface RawEvent { id: string; data: Record<string, unknown> }

  const store = {
    events:     [] as RawEvent[],
    counters:   new Map<string, number>(),
    /** Every `where(...)` the code applied, so the QUERY itself can be asserted. */
    whereCalls: [] as Array<[string, string, unknown]>,
    /** Every `limit(n)`, to prove the scan is bounded rather than unbounded. */
    limits:     [] as number[],
    /** How many documents the code actually read. */
    docsRead:   0,
    getAllRefs: [] as string[],
  }

  const value = (d: Record<string, unknown>, path: string): unknown =>
    path.split('.').reduce<unknown>((acc, k) => (acc as Record<string, unknown> | undefined)?.[k], d)

  const docSnap = (e: RawEvent) => ({ id: e.id, exists: true, data: () => e.data })

  // `lim` is applied at get(), after any startAfter — the order Firestore uses — so a cursor
  // reaches the documents beyond the first page instead of slicing within it.
  const queryStub = (docs: RawEvent[], lim?: number): Record<string, unknown> => ({
    where: (field: string, op: string, v: unknown) => {
      store.whereCalls.push([field, op, v])
      const kept = docs.filter(d => {
        const actual = value(d.data, field)
        if (op === 'in') return Array.isArray(v) && v.includes(actual)
        if (op === '==') return actual === v
        throw new Error(`stub does not implement operator ${op}`)
      })
      return queryStub(kept)
    },
    orderBy: (field: string, dir: string) => queryStub(
      [...docs].sort((a, b) => {
        const av = String(value(a.data, field) ?? '')
        const bv = String(value(b.data, field) ?? '')
        return dir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv)
      }),
    ),
    limit: (n: number) => { store.limits.push(n); return queryStub(docs, n) },
    startAfter: (cur: { id: string }) => {
      const i = docs.findIndex(d => d.id === cur.id)
      return queryStub(i === -1 ? docs : docs.slice(i + 1), lim)
    },
    get: async () => {
      const snapshot = (lim === undefined ? docs : docs.slice(0, lim)).map(docSnap)
      store.docsRead += snapshot.length
      return { docs: snapshot, size: snapshot.length, empty: snapshot.length === 0 }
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
    getAll: async (...refs: { id: string }[]) => {
      store.getAllRefs.push(...refs.map(r => r.id))
      return refs.map(r => ({
        id:     r.id,
        exists: store.counters.has(r.id),
        data:   () => ({ totalCount: store.counters.get(r.id) ?? 0 }),
      }))
    },
  }

  return { store, adminDb }
})

vi.mock('@/lib/firebase/admin', () => ({ adminDb: h.adminDb }))
vi.mock('@/lib/organizer/identity', () => ({
  organizersQuery: () => ({ count: () => ({ get: async () => ({ data: () => ({ count: 0 }) }) }) }),
}))

import {
  listRecentlyCompletedEvents,
  listPublishedEvents,
  PUBLIC_LIFECYCLE,
} from '@/lib/firebase/firestore/publicEvents'
import {
  completionDate, isCompleted, daysAgoISO, recentlyCompleted, upcomingSoonest, todayISO, isUpcoming, withoutShown,
} from '@/components/discovery/lib/collection'
import type { PublicEventCard } from '@/lib/firebase/firestore/publicEvents'

const store = h.store

// The date every test reasons from.
//
// ═══ THE FIXTURE DATE IS NOT ENOUGH ON ITS OWN ═══════════════════════════════
// This comment used to say "fixed, so no test can pass or fail because of the calendar;
// `today` is threaded through the production signature for exactly this reason." That is
// true of `recentlyCompleted`, which takes `today` as a parameter — and false of
// `upcomingSoonest`, which takes none and reads the WALL CLOCK through `todayISO()`.
//
// So the overlap test below, which calls both, was only ever aligned on the day the file
// was written. It expired at the 2026-09-07 UTC rollover: the 'running' fixture ends
// TODAY+1 = 2026-09-06, which stopped being upcoming, and the assertion that it appears in
// both lists began failing every day thereafter.
//
// The clock is therefore frozen to the same date the fixtures use. Only `Date` is faked —
// `toFake: ['Date']` leaves setTimeout, setInterval and queueMicrotask real, so nothing
// else in this file (or after it) sees a modified timer — and `afterAll` restores it.
//
// This is the identical fix already applied to homepageEventSections.test.ts, for the
// identical reason. Production is untouched: `upcomingSoonest` still has one caller and one
// correct answer, and widening its signature to suit a test would put a way to lie about
// the date into shipping code.
const TODAY = '2026-09-05'

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  // Noon, so the frozen instant is not sitting on a date boundary in any timezone.
  vi.setSystemTime(new Date(`${TODAY}T12:00:00.000Z`))
})
afterAll(() => {
  vi.useRealTimers()
})
const day = (offset: number): string => {
  const d = new Date(`${TODAY}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}

/**
 * The REAL document shape, copied from the development database rather than imagined:
 * lifecycleStatus at the top level, dates under eventDetails.schedule, publishedAt a
 * Firestore Timestamp. Nothing here is invented — no attendance, no ratings, no popularity.
 */
function eventDoc(over: {
  slug: string
  lifecycleStatus?: string
  startDate?: string
  endDate?: string | null
  visibility?: string | null
  moderationStatus?: string
  archivedAt?: unknown
  status?: string
  publishedAt?: string
  name?: string
  timezone?: string
}) {
  const start = over.startDate ?? day(-14)
  return {
    id: over.slug,
    data: {
      lifecycleStatus: over.lifecycleStatus ?? 'registration_closed',
      ...('visibility' in over ? { visibility: over.visibility } : {}),
      ...(over.moderationStatus ? { moderationStatus: over.moderationStatus } : {}),
      ...('archivedAt' in over ? { archivedAt: over.archivedAt } : {}),
      ...(over.status ? { status: over.status } : {}),
      eventType: 'sports',
      publishedAt: { toDate: () => new Date(over.publishedAt ?? '2026-07-01T00:00:00.000Z') },
      totalCapacity: 500,
      eventDetails: {
        info:      { name: over.name ?? 'VANATHUKKUL NOYYAL MARATHON', tagline: 'Run for the river' },
        schedule:  {
          startDate: start, endDate: over.endDate === null ? undefined : (over.endDate ?? start), startTime: '06:00',
          ...(over.timezone ? { timezone: over.timezone } : {}),
        },
        venue:     { type: 'physical', physical: { city: 'Tiruppur', state: 'Tamil Nadu' } },
        media:     { coverBanner: { value: 'https://cdn.example/banner.jpg' }, logo: { value: 'https://cdn.example/logo.png' } },
        organizer: { name: 'UDHAYAM FOUNDATION', logoUrl: 'https://cdn.example/org.png' },
      },
      pricing: { eventType: 'paid', passes: [{ name: '10K', price: 500, status: 'active' }] },
      registrationForm: { settings: { approvalMode: 'auto' } },
    },
  }
}

beforeEach(() => {
  store.events = []
  store.counters = new Map()
  store.whereCalls = []
  store.limits = []
  store.docsRead = 0
  store.getAllRefs = []
})

const run = (opts: Parameters<typeof listRecentlyCompletedEvents>[0] = {}) =>
  listRecentlyCompletedEvents({ today: TODAY, ...opts })

// ═══ 1 · The reported bug ════════════════════════════════════════════════════

describe('the reported bug — a real completed event was invisible', () => {
  // This is the actual document found in the development database: a public marathon that
  // ended on 2026-08-22, sitting in 'registration_closed'.
  const realEvent = () => eventDoc({
    slug: 'noyyal-marathon-2026',
    lifecycleStatus: 'registration_closed',
    startDate: '2026-08-22',
    endDate: '2026-08-22',
  })

  it('REPRODUCES it: the published listing cannot return the event', async () => {
    store.events = [realEvent()]
    const { events } = await listPublishedEvents({ limit: 24 })
    // Not a UI fault and not a page-size fault — the query excludes the document outright.
    expect(events).toHaveLength(0)
  })

  it('FIXES it: the completed listing returns that same event', async () => {
    store.events = [realEvent()]
    store.counters.set('noyyal-marathon-2026', 5)

    const out = await run({ take: 4 })

    expect(out.map(e => e.slug)).toEqual(['noyyal-marathon-2026'])
    const e = out[0]
    expect(e.name).toBe('VANATHUKKUL NOYYAL MARATHON')
    expect(e.endDate).toBe('2026-08-22')
    expect(e.city).toBe('Tiruppur')
    expect(e.eventType).toBe('sports')
    expect(e.totalCount).toBe(5)
    // The card maps every field directly; an undefined renders as a blank.
    for (const [k, v] of Object.entries(e)) expect(v, `field ${k}`).not.toBeUndefined()
  })

  it('reaches an event in each of the three public states, and only those', async () => {
    store.events = [
      eventDoc({ slug: 'was-published',  lifecycleStatus: 'published',           startDate: day(-3) }),
      eventDoc({ slug: 'reg-closed',     lifecycleStatus: 'registration_closed', startDate: day(-4) }),
      eventDoc({ slug: 'marked-done',    lifecycleStatus: 'completed',           startDate: day(-5) }),
    ]
    const out = await run({ take: 10 })
    expect(out.map(e => e.slug).sort()).toEqual(['marked-done', 'reg-closed', 'was-published'])
  })
})

// ═══ 2 · The completion boundary ═════════════════════════════════════════════

describe('the completion boundary — and no overlap with Upcoming', () => {
  it('excludes an event that has not happened yet', async () => {
    store.events = [eventDoc({ slug: 'future', startDate: day(10) })]
    expect(await run()).toEqual([])
  })

  it('treats an event ending TODAY as upcoming, not completed — it may still be running', async () => {
    store.events = [eventDoc({ slug: 'today', startDate: day(-2), endDate: TODAY })]
    expect(await run()).toEqual([])
  })

  it('uses endDate for a multi-day event, so one still running is not "completed"', async () => {
    store.events = [eventDoc({ slug: 'festival', startDate: day(-3), endDate: day(2) })]
    expect(await run()).toEqual([])
  })

  it('falls back to startDate for a single-day event with no endDate', async () => {
    store.events = [eventDoc({ slug: 'oneday', startDate: day(-6), endDate: null })]
    expect((await run()).map(e => e.slug)).toEqual(['oneday'])
  })

  it('excludes an undated event rather than guessing it is over', async () => {
    const doc = eventDoc({ slug: 'undated' })
    ;(doc.data.eventDetails as { schedule: Record<string, unknown> }).schedule = { startTime: '06:00' }
    store.events = [doc]
    expect(await run()).toEqual([])
  })

  it('agrees with Upcoming: no event can appear in both sections', async () => {
    store.events = [
      eventDoc({ slug: 'past',    lifecycleStatus: 'published', startDate: day(-5) }),
      eventDoc({ slug: 'running', lifecycleStatus: 'published', startDate: day(-1), endDate: day(1) }),
      eventDoc({ slug: 'ahead',   lifecycleStatus: 'published', startDate: day(9) }),
    ]
    const completedSlugs = (await run({ take: 10 })).map(e => e.slug)
    const { events } = await listPublishedEvents({ limit: 24 })
    const upcomingSlugs = upcomingSoonest(events, 10).map(e => e.slug)

    expect(completedSlugs).toEqual(['past'])
    expect(upcomingSlugs.sort()).toEqual(['ahead', 'running'])
    expect(completedSlugs.filter(s => upcomingSlugs.includes(s))).toEqual([])
  })
})

// ═══ 3 · Every public gate still holds ═══════════════════════════════════════

describe('widening the lifecycle filter must not widen anything else', () => {
  it('queries exactly the three public states — never draft, cancelled or unpublished', async () => {
    store.events = [
      eventDoc({ slug: 'cancelled',   lifecycleStatus: 'cancelled',   startDate: day(-3) }),
      eventDoc({ slug: 'unpublished', lifecycleStatus: 'unpublished', startDate: day(-3) }),
      eventDoc({ slug: 'draft',       lifecycleStatus: 'draft',       startDate: day(-3) }),
      eventDoc({ slug: 'real',        lifecycleStatus: 'completed',   startDate: day(-3) }),
    ]
    const out = await run({ take: 10 })
    expect(out.map(e => e.slug)).toEqual(['real'])

    // Asserted on the QUERY, not just the result: an in-memory filter would pass the check
    // above while still reading (and paying for) every draft in the catalogue.
    const lifecycle = store.whereCalls.filter(([f]) => f === 'lifecycleStatus')
    expect(lifecycle).toHaveLength(1)
    expect(lifecycle[0][1]).toBe('in')
    expect(lifecycle[0][2]).toEqual([...PUBLIC_LIFECYCLE])
    expect(PUBLIC_LIFECYCLE).toEqual(['published', 'registration_closed', 'completed'])
  })

  it('never lists an event an admin REJECTED, sent back for changes, or has not yet approved', async () => {
    // lib/events/lifecycle.ts — a rejection returns the event to draft and stamps reviewStatus 'rejected';
    // a closure leaves it 'changes_requested'; an unreviewed one waits in 'pending_review'.
    const rejected = eventDoc({ slug: 'rejected', lifecycleStatus: 'draft', startDate: day(-3) })
    ;(rejected.data as Record<string, unknown>).reviewStatus = 'rejected'
    store.events = [
      rejected,
      eventDoc({ slug: 'changes',  lifecycleStatus: 'changes_requested', startDate: day(-3) }),
      eventDoc({ slug: 'pending',  lifecycleStatus: 'pending_review',    startDate: day(-3) }),
      eventDoc({ slug: 'real',     lifecycleStatus: 'completed',         startDate: day(-3) }),
    ]
    expect((await run({ take: 10 })).map(e => e.slug)).toEqual(['real'])
  })

  it('hides an explicitly PRIVATE event', async () => {
    store.events = [eventDoc({ slug: 'private', visibility: 'private', startDate: day(-3) })]
    expect(await run()).toEqual([])
  })

  it('still shows a legacy event with no visibility field, and one marked public', async () => {
    store.events = [
      eventDoc({ slug: 'legacy', startDate: day(-3) }),                        // key absent
      eventDoc({ slug: 'null-vis', visibility: null, startDate: day(-4) }),
      eventDoc({ slug: 'public', visibility: 'public', startDate: day(-5) }),
    ]
    expect((await run({ take: 10 })).map(e => e.slug)).toEqual(['legacy', 'null-vis', 'public'])
  })

  it('hides an admin-taken-down event', async () => {
    store.events = [eventDoc({ slug: 'down', moderationStatus: 'taken_down', startDate: day(-3) })]
    expect(await run()).toEqual([])
  })

  it('hides an archived event caught by the archivedAt stamp', async () => {
    // Archiving KEEPS publishedAt and can leave lifecycleStatus reading as one of the three,
    // so the stamp is the signal that must catch it.
    store.events = [eventDoc({
      slug: 'arch-stamp', lifecycleStatus: 'completed', startDate: day(-3), archivedAt: { seconds: 1 },
    })]
    expect(await run()).toEqual([])
  })

  it('shows an event whose archivedAt was explicitly cleared by a restore', async () => {
    store.events = [eventDoc({
      slug: 'restored', lifecycleStatus: 'completed', startDate: day(-3), archivedAt: null,
    })]
    expect((await run()).map(e => e.slug)).toEqual(['restored'])
  })
})

// ═══ 4 · Ordering, size and cost ═════════════════════════════════════════════

describe('ordering, size and cost', () => {
  it('orders MOST RECENTLY COMPLETED first, not by publish date', async () => {
    store.events = [
      eventDoc({ slug: 'oldest', startDate: day(-30), publishedAt: '2026-08-30T00:00:00.000Z' }),
      eventDoc({ slug: 'newest', startDate: day(-1),  publishedAt: '2026-01-01T00:00:00.000Z' }),
      eventDoc({ slug: 'middle', startDate: day(-10), publishedAt: '2026-06-01T00:00:00.000Z' }),
    ]
    expect((await run({ take: 10 })).map(e => e.slug)).toEqual(['newest', 'middle', 'oldest'])
  })

  it('returns at most `take` cards', async () => {
    store.events = Array.from({ length: 9 }, (_, i) =>
      eventDoc({ slug: `e${i}`, startDate: day(-(i + 1)) }))
    expect(await run({ take: 4 })).toHaveLength(4)
  })

  // 2026-11-29 (owner) — REPLACES "bounds the window: an event completed long ago is not recent".
  // That 90-day cut-off is what emptied a slot on production's homepage (§6 below).
  it('has NO age cut-off: an event that ended long ago still fills a free slot', async () => {
    store.events = [
      eventDoc({ slug: 'recent',  startDate: day(-10) }),
      eventDoc({ slug: 'old',     startDate: day(-91) }),
      eventDoc({ slug: 'ancient', startDate: day(-400) }),
    ]
    expect((await run({ take: 4 })).map(e => e.slug)).toEqual(['recent', 'old', 'ancient'])
  })

  it('reads a BOUNDED number of documents, never the whole collection', async () => {
    store.events = Array.from({ length: 1500 }, (_, i) =>
      eventDoc({ slug: `e${i}`, startDate: day(-2), publishedAt: `2026-0${(i % 8) + 1}-01T00:00:00.000Z` }))

    await run({ take: 4 })

    // Every page is capped, and the scan stops well short of the collection.
    expect(store.limits.every(n => n <= 200)).toBe(true)
    expect(store.docsRead).toBeLessThanOrEqual(800)
    expect(store.docsRead).toBeLessThan(1500)
  })

  it('fetches registration counters only for the cards that will render', async () => {
    store.events = Array.from({ length: 20 }, (_, i) =>
      eventDoc({ slug: `e${i}`, startDate: day(-(i + 1)) }))
    await run({ take: 4 })
    expect(store.getAllRefs).toHaveLength(4)
  })

  it('reports 0 registrations — never an invented number — when no counter exists', async () => {
    store.events = [eventDoc({ slug: 'nocounter', startDate: day(-3) })]
    expect((await run())[0].totalCount).toBe(0)
  })
})

// ═══ 5 · The shared pure boundary ════════════════════════════════════════════
//
// The section component and the data layer must not each decide what "completed" means.
// These pin the one module both sides read.

function card(over: Partial<PublicEventCard> = {}): PublicEventCard {
  return {
    id: 's', slug: 's', name: 'Event', tagline: '',
    startDate: null, endDate: null, startTime: null,
    city: null, state: null, venueType: 'physical', eventType: 'conference',
    bannerUrl: null, logoUrl: null, isFreeEvent: false, minPrice: 0,
    totalCapacity: null, totalCount: 0, organizerName: null, organizerLogo: null,
    approvalMode: 'auto', publishedAt: null,
    ...over,
  }
}

describe('collection.ts — completionDate / isCompleted / recentlyCompleted', () => {
  it('completionDate prefers endDate and falls back to startDate', () => {
    expect(completionDate(card({ startDate: '2026-01-01', endDate: '2026-01-03' }))).toBe('2026-01-03')
    expect(completionDate(card({ startDate: '2026-01-01' }))).toBe('2026-01-01')
    expect(completionDate(card())).toBeNull()
  })

  it('isCompleted is strictly before today, and never true for an undated event', () => {
    expect(isCompleted(card({ startDate: day(-1) }), TODAY)).toBe(true)
    expect(isCompleted(card({ startDate: TODAY }), TODAY)).toBe(false)
    expect(isCompleted(card({ startDate: day(1) }), TODAY)).toBe(false)
    expect(isCompleted(card(), TODAY)).toBe(false)
  })

  it('daysAgoISO reads the same India-time day as todayISO', () => {
    expect(daysAgoISO(0)).toBe(todayISO())
    expect(daysAgoISO(1, new Date('2026-03-01T00:00:00.000Z'))).toBe('2026-02-28')
  })

  it('recentlyCompleted orders newest-first and honours take', () => {
    const out = recentlyCompleted([
      card({ slug: 'old', startDate: '2026-08-01' }),
      card({ slug: 'new', startDate: '2026-09-01' }),
      card({ slug: 'mid', startDate: '2026-08-20' }),
    ], 2, 365, TODAY)
    expect(out.map(e => e.slug)).toEqual(['new', 'mid'])
  })
})

// ═══ 6 · RD-LANDING-01 — the second completed event that vanished (2026-11-21) ═══
//
// Production's homepage showed TWO completed events — VANATHUKKUL NOYYAL MARATHON (ended 2026-08-22)
// and Palm Seed Plantation Festival (2026-09-24) — then only the second. Nothing about either event
// changed: the rail dropped every event that ended more than 90 days ago, and on 2026-11-21 (UTC) the
// marathon crossed that line although three of the four card slots were empty. These pin the fixed rule
// — the most recently completed public events, newest first, at most `take`, judged on the event's own
// (India-time) calendar day — and every gate that must still hold.

describe('RD-LANDING-01 — completed events on the landing page', () => {
  const PROD_TODAY = '2026-11-27'
  const noyyal = (over: Partial<Parameters<typeof eventDoc>[0]> = {}) =>
    eventDoc({ slug: 'noyyal-marathon-2026', name: 'VANATHUKKUL NOYYAL MARATHON', startDate: '2026-08-22', endDate: '2026-08-22', ...over })
  const palmSeed = (over: Partial<Parameters<typeof eventDoc>[0]> = {}) =>
    eventDoc({ slug: 'palm-seed-plantation-festival-ADUlJ7', name: 'Palm Seed Plantation Festival', lifecycleStatus: 'completed', startDate: '2026-09-24', endDate: '2026-09-24', ...over })

  it('1 · REPRODUCES production: both completed events appear, most recent first', async () => {
    store.events = [noyyal(), palmSeed()]
    const out = await listRecentlyCompletedEvents({ take: 4, today: PROD_TODAY })
    // Before the fix this was ['palm-seed-plantation-festival-ADUlJ7'] from 2026-11-21 onwards.
    expect(out.map(e => e.slug)).toEqual(['palm-seed-plantation-festival-ADUlJ7', 'noyyal-marathon-2026'])
  })

  it('1b · …and on the exact days either side of the old cut-off', async () => {
    store.events = [noyyal(), palmSeed()]
    for (const today of ['2026-11-20', '2026-11-21', '2026-12-31', '2027-06-01']) {
      expect((await listRecentlyCompletedEvents({ take: 4, today })).map(e => e.slug), today).toHaveLength(2)
    }
  })

  it('2 · one completed event never displaces another while a slot is free; newer ones win only when full', async () => {
    store.events = [noyyal(), palmSeed()]
    expect(await listRecentlyCompletedEvents({ take: 2, today: PROD_TODAY })).toHaveLength(2)

    // Four NEWER completed events: the rail is full, so the oldest (the marathon) is the one left out.
    store.events = [noyyal(), palmSeed(), ...[1, 2, 3, 4].map(i => eventDoc({ slug: `new-${i}`, startDate: `2026-11-0${i}` }))]
    const out = (await listRecentlyCompletedEvents({ take: 4, today: PROD_TODAY })).map(e => e.slug)
    expect(out).toEqual(['new-4', 'new-3', 'new-2', 'new-1'])
  })

  it('3 · an upcoming or still-running event stays out of the completed rail (and in Upcoming)', async () => {
    store.events = [
      palmSeed(),
      eventDoc({ slug: 'tisma-expo', lifecycleStatus: 'published', startDate: '2026-11-27', endDate: '2026-11-29' }),
      eventDoc({ slug: 'next-month', lifecycleStatus: 'published', startDate: '2026-12-20' }),
    ]
    const completed = await listRecentlyCompletedEvents({ take: 4, today: PROD_TODAY })
    expect(completed.map(e => e.slug)).toEqual(['palm-seed-plantation-festival-ADUlJ7'])
    // Upcoming is decided by the same day rule and keeps both.
    const now = new Date(`${PROD_TODAY}T06:00:00.000Z`)
    const { events } = await listPublishedEvents({ limit: 24 })
    expect(events.filter(e => isUpcoming(e, todayISO(now))).map(e => e.slug).sort()).toEqual(['next-month', 'tisma-expo'])
  })

  it('4 · unpublished, draft and cancelled events stay excluded however old they are', async () => {
    store.events = [
      palmSeed(),
      noyyal({ slug: 'unpub',     lifecycleStatus: 'unpublished' }),
      noyyal({ slug: 'draft',     lifecycleStatus: 'draft' }),
      noyyal({ slug: 'cancelled', lifecycleStatus: 'cancelled' }),
      noyyal({ slug: 'private',   visibility: 'private' }),
      noyyal({ slug: 'down',      moderationStatus: 'taken_down' }),
    ]
    expect((await listRecentlyCompletedEvents({ take: 12, today: PROD_TODAY })).map(e => e.slug))
      .toEqual(['palm-seed-plantation-festival-ADUlJ7'])
  })

  it('5 · a deleted event is excluded: archived first (the only state deletion starts from), then gone', async () => {
    store.events = [palmSeed(), noyyal({ lifecycleStatus: 'archived', archivedAt: { seconds: 1 } })]
    expect((await listRecentlyCompletedEvents({ take: 4, today: PROD_TODAY })).map(e => e.slug))
      .toEqual(['palm-seed-plantation-festival-ADUlJ7'])
    store.events = [palmSeed()]               // permanently deleted: the document no longer exists
    expect((await listRecentlyCompletedEvents({ take: 4, today: PROD_TODAY })).map(e => e.slug))
      .toEqual(['palm-seed-plantation-festival-ADUlJ7'])
  })

  it('6 · an event ending on an Indian day is completed from IST midnight — not from 05:30 IST', async () => {
    store.events = [eventDoc({ slug: 'late-night', startDate: '2026-11-26', endDate: '2026-11-26' })]
    // 23:30 IST on the 26th — still the event's day.
    expect(await listRecentlyCompletedEvents({ take: 4, now: new Date('2026-11-26T18:00:00.000Z') })).toEqual([])
    // 00:30 IST on the 27th. The UTC date is still the 26th, which kept it "not over" until 05:30 IST.
    expect((await listRecentlyCompletedEvents({ take: 4, now: new Date('2026-11-26T19:00:00.000Z') })).map(e => e.slug))
      .toEqual(['late-night'])
  })

  it('7 · UTC/IST boundary: todayISO is the India-time day, and an event in another zone uses its own', async () => {
    expect(todayISO(new Date('2026-11-26T18:29:59.000Z'))).toBe('2026-11-26')
    expect(todayISO(new Date('2026-11-26T18:30:00.000Z'))).toBe('2026-11-27')
    const ended26 = card({ slug: 'x', startDate: '2026-11-26' })
    expect(isUpcoming(ended26, todayISO(new Date('2026-11-26T19:00:00.000Z')))).toBe(false)
    expect(isUpcoming(ended26, todayISO(new Date('2026-11-26T18:00:00.000Z')))).toBe(true)

    // 03:00 UTC on the 27th is 22:00 on the 26th in New York: that event's day is not over yet.
    store.events = [eventDoc({ slug: 'nyc', startDate: '2026-11-26', timezone: 'America/New_York' })]
    expect(await listRecentlyCompletedEvents({ take: 4, now: new Date('2026-11-27T03:00:00.000Z') })).toEqual([])
    expect(await listRecentlyCompletedEvents({ take: 4, now: new Date('2026-11-27T06:00:00.000Z') })).toHaveLength(1)
  })

  it('8 · a multi-day event completes after its LAST day; an end date before the start is ignored', async () => {
    store.events = [
      eventDoc({ slug: 'three-day', startDate: '2026-11-24', endDate: '2026-11-26' }),
      eventDoc({ slug: 'still-on',  startDate: '2026-11-25', endDate: '2026-11-28' }),
      eventDoc({ slug: 'bad-end',   startDate: '2026-11-20', endDate: '2026-11-01' }),
    ]
    const out = await listRecentlyCompletedEvents({ take: 4, today: PROD_TODAY })
    expect(out.map(e => e.slug)).toEqual(['three-day', 'bad-end'])
  })

  it('9 · eligible events beyond the first page of the scan are still found', async () => {
    // 450 newer-published upcoming events fill the first two 200-document pages; the two completed
    // events sit on the third. A scan that stopped at one page would silently drop them.
    store.events = [
      ...Array.from({ length: 450 }, (_, i) => eventDoc({ slug: `up-${i}`, lifecycleStatus: 'published', startDate: '2027-01-15' })),
      noyyal(), palmSeed(),
    ]
    const out = await listRecentlyCompletedEvents({ take: 4, today: PROD_TODAY })
    expect(out.map(e => e.slug)).toEqual(['palm-seed-plantation-festival-ADUlJ7', 'noyyal-marathon-2026'])
    expect(store.limits.every(n => n <= 200)).toBe(true)
  })

  it('10 · distinct events with the same title and day are both kept, in a stable order', async () => {
    store.events = [
      eventDoc({ slug: 'noyyal-run-b', name: 'Noyyal Marathon', startDate: '2026-11-01' }),
      eventDoc({ slug: 'noyyal-run-a', name: 'Noyyal Marathon', startDate: '2026-11-01' }),
    ]
    const out = await listRecentlyCompletedEvents({ take: 4, today: PROD_TODAY })
    expect(out.map(e => e.slug)).toEqual(['noyyal-run-a', 'noyyal-run-b'])   // slug tie-break, not arrival order
    store.events.reverse()
    expect((await listRecentlyCompletedEvents({ take: 4, today: PROD_TODAY })).map(e => e.slug)).toEqual(['noyyal-run-a', 'noyyal-run-b'])
    // The page-level de-duplication matches by slug only, never by name.
    expect(withoutShown(out, [card({ slug: 'other', name: 'Noyyal Marathon' })], 4)).toHaveLength(2)
    expect(withoutShown(out, [card({ slug: 'noyyal-run-a' })], 4).map(e => e.slug)).toEqual(['noyyal-run-b'])
  })

  it('11 · a lifecycle change shows on the next render: nothing caches the list beyond the page\'s 60s ISR', async () => {
    store.events = [noyyal(), palmSeed()]
    expect(await listRecentlyCompletedEvents({ take: 4, today: PROD_TODAY })).toHaveLength(2)
    store.events = [noyyal({ lifecycleStatus: 'archived', archivedAt: { seconds: 1 } }), palmSeed()]
    expect((await listRecentlyCompletedEvents({ take: 4, today: PROD_TODAY })).map(e => e.slug))
      .toEqual(['palm-seed-plantation-festival-ADUlJ7'])

    const code = (f: string) => readFileSync(join(process.cwd(), f), 'utf8')
      .split('\n').filter(l => !/^\s*(\/\/|\*)/.test(l)).join('\n')
    const page = code('app/page.tsx')
    expect(page).toMatch(/export const revalidate = 60\b/)
    expect(page).toMatch(/listRecentlyCompletedEvents\(\{ take: COMPLETED_CARDS \}\)/)
    for (const src of [page, code('lib/firebase/firestore/publicEvents.ts')]) {
      expect(src).not.toMatch(/unstable_cache|'use cache'|cacheLife|cacheTag/)
    }
  })
})
