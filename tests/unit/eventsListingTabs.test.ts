// RD-EVENTS-TABS-02 — Organizer Events: seven mutually exclusive tabs + whole-dataset counts.
//
// Covers: the seven tabs and the removal of Active; completed vs cancelled; manual archive
// (incl. archived-after-completion / -cancellation, and legacy archives); draft vs published
// (incl. never-submitted wizard drafts that carry NO lifecycleStatus); Action Required; mutual
// exclusivity; counts across pagination (the counts route over a multi-batch dataset); counts
// after lifecycle changes; search within tabs; deleted and moderated events; every event type;
// and the existing lifecycle / dashboard / staff-picker contracts that must not move.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// ─── In-memory Firestore fake: users/{uid}/eventDrafts only ───────────────────
//
// Supports exactly what the counts route issues: orderBy(documentId) → select(...fields) →
// limit(n) → startAfter(id) → get(). `select` is honoured (a field mask): the route must
// classify from the projected fields alone, so a field it forgets to project is a test failure.

type Doc = Record<string, unknown>
const store = new Map<string, Map<string, Doc>>()          // uid → (id → doc)
let reads = 0
let failNextScan = false

function pick(d: Doc, paths: string[]): Doc {
  const out: Doc = {}
  for (const p of paths) {
    const parts = p.split('.')
    let src: unknown = d
    for (const k of parts) src = src && typeof src === 'object' ? (src as Doc)[k] : undefined
    if (src === undefined) continue
    let dst = out
    parts.slice(0, -1).forEach(k => { dst = (dst[k] ??= {}) as Doc })
    dst[parts[parts.length - 1]] = src
  }
  return out
}

function query(uid: string, state: { fields: string[] | null; limit: number; after: string | null }) {
  const q = {
    orderBy: () => q,
    select:  (...f: string[]) => query(uid, { ...state, fields: f }),
    limit:   (n: number) => query(uid, { ...state, limit: n }),
    startAfter: (id: string) => query(uid, { ...state, after: id }),
    get: async () => {
      if (failNextScan) { failNextScan = false; throw new Error('UNAVAILABLE') }
      const ids  = [...(store.get(uid)?.keys() ?? [])].sort()
      const from = state.after ? ids.findIndex(i => i > state.after!) : 0
      const page = (from < 0 ? [] : ids.slice(from, from + state.limit))
      reads += page.length
      const docs = page.map(id => {
        const full = store.get(uid)!.get(id)!
        return { id, data: () => (state.fields ? pick(full, state.fields) : full) }
      })
      return { docs, size: docs.length, empty: docs.length === 0 }
    },
  }
  return q
}

vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: {
    collection: (path: string) => {
      const m = /^users\/([^/]+)\/eventDrafts$/.exec(path)
      if (!m) throw new Error(`unexpected collection ${path}`)
      return query(m[1], { fields: null, limit: 1e9, after: null })
    },
  },
}))

let currentUid: string | null = 'org-A'
vi.mock('@/lib/team/workspace', () => ({
  authorizeAnyWorkspace: async () => currentUid
    ? { ok: true, workspaceUid: currentUid, permissions: ['events'] }
    : { ok: false, status: 401, error: 'Unauthorized' },
}))

import { NextRequest } from 'next/server'
import { GET as COUNTS } from '@/app/api/organizer/events/counts/route'
import {
  EVENT_LISTING_TAB_KEYS, EVENT_PRIMARY_TAB_KEYS, parseListingTab, parseListingFilter,
  listingTabForEvent, listingTabForDoc, eventInListingTab, eventDocInListingTab,
  emptyListingCounts, tallyListingDoc, draftMatchesSearch, LISTING_SEARCH_FIELDS,
  isArchivedTabEvent, DASHBOARD_EXCLUDED_LIFECYCLES, type EventListingCounts,
} from '@/lib/events/listingTabs'
import { VALID_TRANSITIONS, targetStatus, isValidTransition } from '@/lib/events/lifecycleStateMachine'
import { EVENT_SUBTYPE_NAMES, EVENT_TYPE_NAMES } from '@/lib/events/taxonomy'
import { parseUrlState, DEFAULT_TAB } from '@/app/(dashboard)/dashboard/events/urlState'
import type { EventLifecycleStatus } from '@/types/events'

const ALL_STATES: EventLifecycleStatus[] = [
  'draft', 'pending_review', 'changes_requested', 'published', 'registration_closed',
  'completed', 'cancelled', 'archived', 'unpublished',
]

const ev = (ls: EventLifecycleStatus | null, extra: Doc = {}): Doc =>
  ls === null ? { status: 'draft', ...extra } : { lifecycleStatus: ls, ...extra }

function seed(uid: string, docs: Doc[]) {
  const m = new Map<string, Doc>()
  docs.forEach((d, i) => m.set(`e${String(i).padStart(6, '0')}`, d))
  store.set(uid, m)
}

async function counts(search?: string) {
  const url = `http://x/api/organizer/events/counts${search !== undefined ? `?search=${encodeURIComponent(search)}` : ''}`
  const res = await COUNTS(new NextRequest(url))
  return { status: res.status, body: await res.json() as { counts: EventListingCounts; matches: EventListingCounts | null; complete: boolean } }
}

const sumPrimary = (c: EventListingCounts) => EVENT_PRIMARY_TAB_KEYS.reduce((n, k) => n + c[k], 0)

beforeEach(() => { store.clear(); reads = 0; failNextScan = false; currentUid = 'org-A' })

// ═══ 1–2 · Seven tabs, Active removed ═════════════════════════════════════════

describe('the seven tabs', () => {
  it('are exactly All, Published, Drafts, Action Required, Completed, Cancelled, Archived — in that order', () => {
    expect(EVENT_LISTING_TAB_KEYS).toEqual(['all', 'published', 'drafts', 'action_required', 'completed', 'cancelled', 'archived'])
    expect(EVENT_PRIMARY_TAB_KEYS).toEqual(EVENT_LISTING_TAB_KEYS.filter(k => k !== 'all'))
  })

  it('Active is no longer a tab: a bookmarked ?tab=active lands on All', () => {
    expect(EVENT_LISTING_TAB_KEYS).not.toContain('active')
    expect(parseListingTab('active')).toBeNull()
    expect(DEFAULT_TAB).toBe('all')
    expect(parseUrlState(new URLSearchParams('tab=active')).tab).toBe('all')
  })

  it('…but the API keeps `active` as a filter for the Team staff picker, with its old membership', () => {
    expect(parseListingFilter('active')).toBe('active')
    expect(ALL_STATES.filter(s => eventInListingTab(s, 'active')).sort())
      .toEqual(['pending_review', 'published', 'registration_closed'])
  })

  it('the page renders the seven tabs and no Active tab', () => {
    const client = readFileSync(resolve(process.cwd(), 'app/(dashboard)/dashboard/events/EventsClient.tsx'), 'utf8')
    const rendered = [...client.matchAll(/\{ key: '([a-z_]+)', +label:/g)].map(m => m[1])
    expect(rendered).toEqual([...EVENT_LISTING_TAB_KEYS])
    expect(client).not.toMatch(/label: 'Active'/)
  })
})

// ═══ 3–8 · Classification rules ══════════════════════════════════════════════

describe('classification follows the authoritative lifecycle', () => {
  it('maps every lifecycle state to exactly the approved tab', () => {
    const expected: Record<EventLifecycleStatus, string> = {
      draft: 'drafts', unpublished: 'drafts',
      pending_review: 'action_required', changes_requested: 'action_required',
      published: 'published', registration_closed: 'published',
      completed: 'completed', cancelled: 'cancelled', archived: 'archived',
    }
    for (const s of ALL_STATES) expect(listingTabForEvent(s), s).toBe(expected[s])
  })

  it('completed and cancelled are different tabs', () => {
    expect(listingTabForDoc(ev('completed', { completedAt: 1, status: 'published' }))).toBe('completed')
    expect(listingTabForDoc(ev('cancelled', { cancelledAt: 1, status: 'published' }))).toBe('cancelled')
    expect(eventDocInListingTab(ev('completed'), 'cancelled')).toBe(false)
    expect(eventDocInListingTab(ev('cancelled'), 'completed')).toBe(false)
  })

  it('a review closure (cancelled by the review workflow) is Cancelled', () => {
    expect(listingTabForDoc(ev('cancelled', { reviewClosure: { source: 'deadline_expired' } }))).toBe('cancelled')
  })

  it('is never decided by the calendar — a past published event stays Published until completed', () => {
    const past = ev('published', { status: 'published', eventDetails: { schedule: { startDate: '2020-01-01', endDate: '2020-01-02' } } })
    expect(listingTabForDoc(past)).toBe('published')
  })

  it('a never-submitted wizard draft (status only, NO lifecycleStatus) is a Draft', () => {
    expect(listingTabForDoc({ status: 'draft' })).toBe('drafts')
  })

  it('legacy documents without lifecycleStatus classify by their legacy status', () => {
    expect(listingTabForDoc({ status: 'published' })).toBe('published')
    expect(listingTabForDoc({ status: 'pending_review' })).toBe('action_required')
  })
})

describe('Archived is MANUAL only', () => {
  it('a completed event is Completed, and Archived only after the organizer archives it', () => {
    const completed = ev('completed', { status: 'published', completedAt: 1 })
    expect(listingTabForDoc(completed)).toBe('completed')
    // The archive transition's own writes (lib/events/lifecycle.ts): lifecycleStatus, status 'draft', archivedAt.
    expect(isValidTransition('completed', 'archived')).toBe(true)
    const archived = { ...completed, lifecycleStatus: 'archived', status: 'draft', archivedAt: 2 }
    expect(listingTabForDoc(archived)).toBe('archived')
    expect(eventDocInListingTab(archived, 'completed')).toBe(false)
  })

  it('a cancelled event is Cancelled, and Archived only after the organizer archives it', () => {
    const cancelled = ev('cancelled', { status: 'published', cancelledAt: 1 })
    expect(listingTabForDoc(cancelled)).toBe('cancelled')
    expect(isValidTransition('cancelled', 'archived')).toBe(true)
    const archived = { ...cancelled, lifecycleStatus: 'archived', status: 'draft', archivedAt: 2 }
    expect(listingTabForDoc(archived)).toBe('archived')
    expect(eventDocInListingTab(archived, 'cancelled')).toBe(false)
  })

  it('a legacy archive (archivedAt, no lifecycleStatus) is still Archived — never a Draft', () => {
    expect(listingTabForDoc({ status: 'draft', archivedAt: 1 })).toBe('archived')
  })

  it('restore takes an archived event to Drafts (unpublished), not back to Archived', () => {
    expect(targetStatus('restore')).toBe('unpublished')
    expect(listingTabForDoc({ lifecycleStatus: 'unpublished', status: 'draft', archivedAt: null })).toBe('drafts')
  })

  it('no other state lands in Archived', () => {
    expect(ALL_STATES.filter(s => listingTabForEvent(s) === 'archived')).toEqual(['archived'])
  })
})

describe('Action Required', () => {
  it('holds the review workflow — in admin review, or returned for changes — and nothing else', () => {
    expect(ALL_STATES.filter(s => listingTabForEvent(s) === 'action_required').sort())
      .toEqual(['changes_requested', 'pending_review'])
  })
})

// ═══ 9 · Mutual exclusivity ══════════════════════════════════════════════════

describe('every event is in exactly one tab; All is the union', () => {
  const docs: Doc[] = [
    ...ALL_STATES.map(s => ev(s)),
    { status: 'draft' }, { status: 'published' }, { status: 'pending_review' }, { status: 'draft', archivedAt: 1 },
    ev('cancelled', { reviewClosure: { source: 'organizer' } }), ev('archived', { completedAt: 1 }),
  ]
  it.each(docs.map((d, i) => [i, d] as const))('doc #%i', (_i, d) => {
    const hits = EVENT_PRIMARY_TAB_KEYS.filter(t => eventDocInListingTab(d, t))
    expect(hits).toHaveLength(1)
    expect(hits[0]).toBe(listingTabForDoc(d))
    expect(eventDocInListingTab(d, 'all')).toBe(true)
  })

  it('a tally puts each document in one tab and All equals their sum', () => {
    const c = emptyListingCounts()
    docs.forEach(d => tallyListingDoc(c, d))
    expect(c.all).toBe(docs.length)
    expect(sumPrimary(c)).toBe(c.all)
  })
})

// ═══ 10 · Counts over the whole dataset, across pagination ═══════════════════

describe('GET /api/organizer/events/counts', () => {
  it('totals the WHOLE dataset across several internal batches, not a page', async () => {
    const docs: Doc[] = []
    for (let i = 0; i < 2350; i++) docs.push(ev(ALL_STATES[i % ALL_STATES.length]))
    for (let i = 0; i < 150; i++) docs.push({ status: 'draft' })            // wizard drafts, no lifecycleStatus
    seed('org-A', docs)

    const { status, body } = await counts()
    expect(status).toBe(200)
    expect(body.complete).toBe(true)
    expect(body.counts.all).toBe(2500)
    expect(sumPrimary(body.counts)).toBe(2500)
    const per = Math.floor(2350 / 9)   // 261 of each state; 2350 % 9 = 1, so 'draft' gets one more
    expect(body.counts.completed).toBe(per + (ALL_STATES.indexOf('completed') < 2350 % 9 ? 1 : 0))
    expect(body.counts.archived).toBe(per + (ALL_STATES.indexOf('archived') < 2350 % 9 ? 1 : 0))
    // drafts = draft + unpublished states + the 150 wizard drafts
    const extra = (s: EventLifecycleStatus) => (ALL_STATES.indexOf(s) < 2350 % 9 ? 1 : 0)
    expect(body.counts.drafts).toBe(2 * per + extra('draft') + extra('unpublished') + 150)
    expect(body.matches).toBeNull()
  })

  it('is exact AT the scan cap, and a lower bound only when events exist beyond it', async () => {
    seed('org-A', Array.from({ length: 10_000 }, () => ev('published')))
    const exact = (await counts()).body
    expect(exact.complete).toBe(true)
    expect(exact.counts.all).toBe(10_000)

    seed('org-A', Array.from({ length: 10_001 }, () => ev('published')))
    reads = 0
    const over = (await counts()).body
    expect(over.complete).toBe(false)          // the UI renders "10,000+"
    expect(over.counts.all).toBe(10_000)
    expect(reads).toBe(10_001)                 // the cap's batches + the single probe document
  })

  it('reads every document once and only the classification fields (a field mask)', async () => {
    seed('org-A', [ev('published', { eventDetails: { info: { name: 'Big' } }, pricing: { passes: new Array(50).fill({}) } })])
    reads = 0
    await counts()
    expect(reads).toBe(1)
  })

  it('is tenant-scoped by the session workspace — another organizer’s events are not counted', async () => {
    seed('org-A', [ev('published'), ev('draft')])
    seed('org-B', [ev('published'), ev('published'), ev('completed')])
    expect((await counts()).body.counts.all).toBe(2)
    currentUid = 'org-B'
    expect((await counts()).body.counts).toMatchObject({ all: 3, published: 2, completed: 1 })
  })

  it('refuses an unauthenticated caller', async () => {
    currentUid = null
    expect((await counts()).status).toBe(401)
  })

  it('a failed scan is a 503 (unknown), never a confident zero', async () => {
    seed('org-A', [ev('published')])
    failNextScan = true
    const { status, body } = await counts()
    expect(status).toBe(503)
    expect((body as unknown as { counts?: unknown }).counts).toBeUndefined()
  })
})

// ═══ 11 · Counts after lifecycle changes ═════════════════════════════════════

describe('counts move with the lifecycle', () => {
  it('publish → close registrations → complete → archive → restore moves ONE event through the tabs', async () => {
    const id = 'e000000'
    seed('org-A', [{ status: 'draft' }, ev('published'), ev('cancelled')])
    const doc = () => store.get('org-A')!.get(id)!
    const set = (patch: Doc) => store.get('org-A')!.set(id, { ...doc(), ...patch })
    const at = async () => (await counts()).body.counts

    expect(await at()).toMatchObject({ all: 3, drafts: 1, published: 1, cancelled: 1 })
    set({ lifecycleStatus: 'pending_review', status: 'pending_review' })
    expect(await at()).toMatchObject({ all: 3, drafts: 0, action_required: 1 })
    set({ lifecycleStatus: 'published', status: 'published' })
    expect(await at()).toMatchObject({ published: 2, action_required: 0 })
    set({ lifecycleStatus: 'registration_closed' })
    expect(await at()).toMatchObject({ published: 2 })
    set({ lifecycleStatus: 'completed', completedAt: 1 })
    expect(await at()).toMatchObject({ published: 1, completed: 1 })
    set({ lifecycleStatus: 'archived', status: 'draft', archivedAt: 2 })
    expect(await at()).toMatchObject({ completed: 0, archived: 1 })
    set({ lifecycleStatus: 'unpublished', archivedAt: null })
    expect(await at()).toMatchObject({ archived: 0, drafts: 1, all: 3 })
  })

  it('every VALID transition changes at most one tab membership (no event is ever in two)', () => {
    for (const [from, tos] of Object.entries(VALID_TRANSITIONS)) {
      for (const to of tos ?? []) {
        const c = emptyListingCounts()
        tallyListingDoc(c, ev(to))
        expect(sumPrimary(c), `${from}→${to}`).toBe(1)
      }
    }
  })
})

// ═══ 12 · Search within tabs ═════════════════════════════════════════════════

describe('search', () => {
  const named = (ls: EventLifecycleStatus | null, name: string, city = 'Chennai'): Doc =>
    ({ ...ev(ls), eventDetails: { info: { name }, venue: { physical: { city } } } })

  it('reports per-tab MATCHING totals while leaving the tab totals untouched', async () => {
    seed('org-A', [
      named('published', 'Chennai Marathon'), named('completed', 'Chennai Marathon 2025'),
      named('published', 'Tech Summit', 'Bengaluru'), named(null, 'Marathon draft', 'Pune'),
      named('archived', 'Old Expo', 'Delhi'),
    ])
    const plain = (await counts()).body
    const { body } = await counts('marathon')
    expect(body.counts).toEqual(plain.counts)                 // badges never shrink while typing
    expect(body.matches).toMatchObject({ all: 3, published: 1, completed: 1, drafts: 1, archived: 0 })
    expect(sumPrimary(body.matches!)).toBe(body.matches!.all)
  })

  it('matches on venue too, case-insensitively, using the list’s own predicate', async () => {
    seed('org-A', [named('published', 'Tech Summit', 'Bengaluru'), named('published', 'Other', 'Mumbai')])
    expect((await counts('  BENGALURU ')).body.matches?.published).toBe(1)
  })

  it('the projection names every field the predicate reads', () => {
    const d = { eventDetails: {
      info: { name: 'n1' }, seo: { urlSlug: 's1' }, organizer: { name: 'o1' },
      venue: { physical: { name: 'v1', city: 'c1', addressLine1: 'a1' } },
    } }
    const projected: Doc = {}
    for (const p of LISTING_SEARCH_FIELDS) {
      const parts = p.split('.'); let src: unknown = d; let dst = projected
      for (const k of parts) src = (src as Doc)[k]
      parts.slice(0, -1).forEach(k => { dst = (dst[k] ??= {}) as Doc }); dst[parts[parts.length - 1]] = src
    }
    for (const term of ['n1', 's1', 'o1', 'v1', 'c1', 'a1']) expect(draftMatchesSearch(projected, term), term).toBe(true)
  })

  it('the list and the counts share one search predicate', () => {
    const route = readFileSync(resolve(process.cwd(), 'app/api/organizer/events/route.ts'), 'utf8')
    expect(route).toContain('draftMatchesSearch, normalizeListingSearch')
    expect(route).not.toMatch(/function draftMatchesSearch/)
  })
})

// ═══ 13 · Deleted and moderated events ═══════════════════════════════════════

describe('deleted and moderated events', () => {
  it('a permanently deleted event is absent (its draft document is removed) and is not counted', async () => {
    seed('org-A', [ev('archived'), ev('published')])
    store.get('org-A')!.delete('e000000')                      // the deletion job's final step
    expect((await counts()).body.counts).toMatchObject({ all: 1, archived: 0, published: 1 })
  })

  it('moderation is a separate axis: a taken-down event keeps its lifecycle tab', () => {
    // Takedown writes moderationStatus on events/{slug}, never lifecycleStatus (lib/admin/moderationService.ts).
    for (const moderationStatus of ['under_review', 'taken_down']) {
      expect(listingTabForDoc(ev('published', { moderationStatus }))).toBe('published')
    }
  })
})

// ═══ 14 · Every supported event type ═════════════════════════════════════════

describe('classification is identical for every event type and subtype', () => {
  // Every TYPE (incl. ones with no subtypes, e.g. custom), and every subtype under it.
  const pairs = Object.keys(EVENT_TYPE_NAMES).flatMap(type => {
    const subs = Object.keys(EVENT_SUBTYPE_NAMES[type] ?? {})
    return subs.length ? subs.map(sub => [type, sub] as const) : [[type, null] as const]
  })
  it('covers the taxonomy (incl. rotary, marathon and corporate subtypes)', () => {
    const subs = pairs.map(([, s]) => s ?? '')
    expect(pairs.length).toBeGreaterThan(20)
    for (const re of [/rotary/, /running/, /corporate/]) expect(subs.some(s => re.test(s)), String(re)).toBe(true)
    for (const t of Object.keys(EVENT_TYPE_NAMES)) {
      expect(pairs.some(([type]) => type === t), t).toBe(true)
    }
  })
  it.each(pairs)('%s / %s', (eventType, eventSubtype) => {
    for (const s of ALL_STATES) {
      expect(listingTabForDoc(ev(s, { eventType, eventSubtype }))).toBe(listingTabForEvent(s))
    }
    expect(listingTabForDoc({ status: 'draft', eventType, eventSubtype, campaignType: 'donation_only' })).toBe('drafts')
  })
})

// ═══ 15 · Existing workflows stay where they were ════════════════════════════

describe('contracts that must not move', () => {
  it('the lifecycle state machine is untouched (cancel / complete / archive / restore paths)', () => {
    expect(VALID_TRANSITIONS.published).toEqual(['registration_closed', 'completed', 'cancelled', 'archived', 'unpublished'])
    expect(VALID_TRANSITIONS.completed).toEqual(['archived'])
    expect(VALID_TRANSITIONS.cancelled).toEqual(['archived'])
    expect(VALID_TRANSITIONS.archived).toEqual(['unpublished'])
    expect(isValidTransition('completed', 'cancelled')).toBe(false)   // a completed event cannot be cancelled
  })

  it('the dashboard still excludes exactly completed, cancelled, archived and unpublished', () => {
    expect([...DASHBOARD_EXCLUDED_LIFECYCLES].sort()).toEqual(['archived', 'cancelled', 'completed', 'unpublished'])
    for (const s of ALL_STATES) expect(isArchivedTabEvent(ev(s)), s).toBe(DASHBOARD_EXCLUDED_LIFECYCLES.has(s))
    expect(isArchivedTabEvent({ status: 'draft', archivedAt: 1 })).toBe(true)
  })

  it('the events client still re-implements no lifecycle bucketing of its own', () => {
    const client = readFileSync(resolve(process.cwd(), 'app/(dashboard)/dashboard/events/EventsClient.tsx'), 'utf8')
    expect(client).not.toContain('lifecycleStatus ===')
    expect(client).not.toContain('eventInListingTab')
    expect(client).toContain('/api/organizer/events/counts')
  })

  it('the counts effect does not refetch on tab or page changes', () => {
    const client = readFileSync(resolve(process.cwd(), 'app/(dashboard)/dashboard/events/EventsClient.tsx'), 'utf8')
    expect(client).toContain('}, [user, getToken, urlSearch, reloadKey, countsKey])')
  })
})
