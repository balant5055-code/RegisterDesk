// RD-PEOPLE-01 Phase 3 — canonical sponsor WRITES, write-side data protection, read-only people in
// Settings, honest Awards highlights, and ENDPOINT-level tests for the organizer event detail API
// (GET /api/organizer/events/[eventId]) and the Settings save path (PATCH …/edit).
//
// The endpoint tests run the REAL route handlers over an in-memory Firestore: only I/O boundaries
// are mocked (workspace auth, the live-event lookup, counters, platform pricing, edit history).
// Mapping, resolvers, merge rules, value rules and response building are all the production code.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement, type ReactNode } from 'react'

// ─── In-memory Firestore ──────────────────────────────────────────────────────

type Rec = Record<string, unknown>
const h = vi.hoisted(() => ({
  store: new Map<string, Record<string, unknown>>(),
  authz: { ok: true, workspaceUid: 'org-A', callerUid: 'user-1', permissions: ['events', 'transactions'] } as Record<string, unknown>,
}))
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null))

function setPath(obj: Rec, path: string, value: unknown) {
  const parts = path.split('.')
  let cur = obj
  for (const k of parts.slice(0, -1)) {
    if (typeof cur[k] !== 'object' || cur[k] === null) cur[k] = {}
    cur = cur[k] as Rec
  }
  cur[parts[parts.length - 1]] = value
}

vi.mock('@/lib/firebase/admin', () => {
  const ref = (path: string) => ({
    path, id: path.split('/').pop(),
    get: async () => {
      const d = h.store.get(path)
      return { exists: d !== undefined, id: path.split('/').pop(), ref: ref(path), data: () => (d === undefined ? undefined : clone(d)), get: (k: string) => (d as Rec | undefined)?.[k] }
    },
  })
  const collection = (name: string) => ({ doc: (id: string) => ref(`${name}/${id}`), add: async () => ({ id: 'x' }) })
  const apply = (path: string, data: Rec) => {
    const doc = clone(h.store.get(path) ?? {}) as Rec
    for (const [k, v] of Object.entries(data)) setPath(doc, k, v)
    h.store.set(path, doc)
  }
  return {
    adminAuth: {},
    adminDb: {
      doc: ref,
      collection,
      runTransaction: async (fn: (t: unknown) => Promise<unknown>) => {
        const writes: [string, Rec][] = []
        const out = await fn({ get: (r: { get: () => unknown }) => r.get(), update: (r: { path: string }, d: Rec) => { writes.push([r.path, d]) } })
        for (const [p, d] of writes) apply(p, d)
        return out
      },
    },
  }
})
vi.mock('@/lib/team/workspace', () => ({
  authorizeWorkspace: async () => h.authz,
  authorizeAnyWorkspace: async () => h.authz,
}))
vi.mock('@/lib/events/liveEventRef', async orig => {
  const real = await orig<typeof import('@/lib/events/liveEventRef')>()
  const { adminDb } = await import('@/lib/firebase/admin')
  return {
    ...real,
    resolveLiveEventRef: async (eventId: string, d: Rec, uid: string) => {
      const slug = real.draftPublicSlug(d)
      if (!slug) return { ok: false, reason: 'NO_SLUG', slug: null }
      const live = h.store.get(`events/${slug}`) as Rec | undefined
      if (!live || live.uid !== uid || live.draftId !== eventId) return { ok: false, reason: 'MISSING', slug }
      const ref = adminDb.doc(`events/${slug}`)
      return { ok: true, slug, ref, snap: await ref.get() }
    },
  }
})
vi.mock('@/lib/firebase/firestore/registrationCounters', () => ({
  getEventStats: async () => ({ counter: { totalCount: 0, passCounts: {}, revenuePaise: 0 }, complete: true }),
  sumConfirmedRevenueFromLedgerChecked: async () => ({ value: 0, ok: true }),
}))
vi.mock('@/lib/identifiers/config', () => ({ resolveIdentifierConfig: async () => ({ isStored: false }) }))
vi.mock('@/lib/platform/pricing/resolver', () => ({ resolvePlatformPricing: async () => ({ features: { pricingEngineEnabled: false } }) }))
vi.mock('@/lib/events/editing/editHistory', () => ({ writeEditHistory: vi.fn(async () => undefined) }))
vi.mock('@/lib/events/eventDeletion', () => ({ runEventDeletion: vi.fn() }))
vi.mock('@/lib/events/eventDeletionFinancialGuard', () => ({ checkEventDeletionFinancials: vi.fn(), deletionFinancialRefusal: vi.fn() }))
vi.mock('@/lib/events/eventDeletionGate', () => ({ openDeletionGate: vi.fn(), abandonUnstartedDeletionGate: vi.fn(), markDeletionDestructionStarted: vi.fn() }))
vi.mock('next/navigation', () => ({ usePathname: () => '/x', useRouter: () => ({ push: () => {} }) }))
vi.mock('@/components/event-templates/EventDetailsFramework', () => ({ EventDetailsFramework: ({ children }: { children: ReactNode }) => children }))
vi.mock('@/components/dashboard/EventCapacityManager', () => ({ EventCapacityManager: () => null }))

import { NextRequest } from 'next/server'
import { GET } from '@/app/api/organizer/events/[eventId]/route'
import { PATCH } from '@/app/api/organizer/events/[eventId]/edit/route'
import type { EventDetailResponse } from '@/app/api/organizer/events/[eventId]/route'
import { mergeEditedRecords } from '@/lib/events/editing/recordListMerge'
import { buildEventEditUpdate, extractEditableSnapshot } from '@/lib/events/editing/applyEdit'
import { applyFieldPaths } from '@/lib/events/eventValueRules'
import { resolveSponsors, resolveEventPeople, extractSponsors, publicSpeakerSection } from '@/lib/events/eventPeople'
import { buildEventPageProps } from '@/lib/events/eventPageProps'
import { eventPerformers } from '@/lib/events/eventJsonLd'
import { getTab6Config, makeBlankTypeDetails, type EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'
import { AwardsTemplate } from '@/components/event-templates/awards/AwardsTemplate'
import { AwardsHighlights } from '@/components/event-templates/awards/AwardsHighlights'
import SettingsTab from '@/app/(dashboard)/dashboard/events/[eventId]/tabs/SettingsTab'

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const person = (id: string, name: string, order: number, extra: Rec = {}) => ({ id, name, title: `${name} T`, company: 'Co', bio: '', photoUrl: '', order, ...extra })
const sponsor = (id: string, name: string, order: number, extra: Rec = {}) =>
  ({ id, name, logoUrl: `https://cdn.example/${id}.png`, website: '', tier: 'gold', order, description: `${name} story`, libraryId: `lib_${id}`, ...extra })

function details(type: string, sub: string | null, td: Rec, extra: Rec = {}): Rec {
  const cfg = getTab6Config(type, sub)
  const blank = cfg ? makeBlankTypeDetails(cfg.sectionType) as unknown as Rec : null
  return {
    info: { name: 'Event' }, schedule: { startDate: '2099-01-01', endDate: '2099-01-01', timezone: 'Asia/Kolkata' },
    venue: { type: 'physical', physical: { name: 'Hall', city: 'Chennai' } }, organizer: { name: 'Org', email: 'o@example.invalid' },
    seo: { urlSlug: '' },
    typeDetails: blank === null && Object.keys(td).length === 0 ? null : { ...(blank ?? {}), ...td },
    ...extra,
  }
}

/** Seed a draft (and, when published, its live doc) for workspace `uid`. */
function seed(id: string, type: string, sub: string | null, ed: Rec, opts: { uid?: string; published?: boolean } = {}) {
  const uid = opts.uid ?? 'org-A'
  const slug = opts.published ? `${id}-slug` : ''
  const eventDetails = { ...ed, seo: { urlSlug: slug } }
  h.store.set(`users/${uid}/eventDrafts/${id}`, {
    eventType: type, eventSubtype: sub, status: opts.published ? 'published' : 'draft',
    lifecycleStatus: opts.published ? 'published' : 'draft', pricing: { eventType: 'free', passes: [] }, eventDetails,
  })
  if (opts.published) h.store.set(`events/${slug}`, { uid, draftId: id, slug, eventType: type, eventSubtype: sub, lifecycleStatus: 'published', status: 'published', eventDetails })
}
const draftOf = (id: string, uid = 'org-A') => h.store.get(`users/${uid}/eventDrafts/${id}`) as Rec
const liveOf  = (id: string) => h.store.get(`events/${id}-slug`) as Rec

async function getEvent(id: string) {
  const res = await GET(new NextRequest(`http://x/api/organizer/events/${id}`), { params: Promise.resolve({ eventId: id }) })
  return { status: res.status, body: await res.json() as EventDetailResponse & { error?: string } }
}
async function edit(id: string, payload: Rec) {
  const res = await PATCH(new NextRequest(`http://x/api/organizer/events/${id}/edit`, { method: 'PATCH', body: JSON.stringify(payload) }), { params: Promise.resolve({ eventId: id }) })
  return { status: res.status, body: await res.json() as { success: boolean; error?: string } }
}

beforeEach(() => {
  h.store.clear()
  h.authz = { ok: true, workspaceUid: 'org-A', callerUid: 'user-1', permissions: ['events', 'transactions'] }
})

// ═══ 1 · Write-side merge rules (pure) ═════════════════════════════════════════

describe('mergeEditedRecords — validate new data, preserve stored data, honour explicit deletion', () => {
  const stored = [sponsor('a', 'Alpha', 0), null, { id: 'u', name: '  ' }, 'junk', sponsor('b', 'Beta', 1)]

  it('merges a submitted entry onto the stored one by id — fields the editor does not carry survive', () => {
    const { merged } = mergeEditedRecords(stored, [{ id: 'a', name: 'Alpha Renamed', logoUrl: '', website: 'w', tier: 'silver', order: 0 }, { id: 'b', name: 'Beta', order: 1 }], 'sponsor')
    expect(merged[0]).toEqual({ ...sponsor('a', 'Alpha', 0), name: 'Alpha Renamed', logoUrl: '', website: 'w', tier: 'silver' })
    expect((merged[0] as Rec).description).toBe('Alpha story')
  })
  it('preserves entries the editor never displayed (null, unnamed, malformed), unchanged', () => {
    const r = mergeEditedRecords(stored, [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }], 'sponsor')
    expect(r.preserved).toBe(3)
    expect(r.merged.slice(2)).toEqual([null, { id: 'u', name: '  ' }, 'junk'])
  })
  it('a shown entry missing from the submission is an explicit deletion', () => {
    const r = mergeEditedRecords(stored, [{ id: 'b', name: 'Beta' }], 'sponsor')
    expect(r.deleted).toEqual(['a'])
    expect(r.merged.some(e => (e as Rec | null)?.id === 'a')).toBe(false)
  })
  it('new entries are added as submitted', () => {
    const r = mergeEditedRecords([], [{ id: 'n', name: 'New', tier: 'gold' }], 'sponsor')
    expect(r.merged).toEqual([{ id: 'n', name: 'New', tier: 'gold' }])
  })
  it('validates newly submitted data (RangeError → 400 at the routes)', () => {
    expect(() => mergeEditedRecords([], 'x', 'sponsor')).toThrow(RangeError)
    expect(() => mergeEditedRecords([], [{ id: 'n', name: ' ' }], 'sponsor')).toThrow('Every sponsor needs a name.')
    expect(() => mergeEditedRecords([], [null], 'sponsor')).toThrow(RangeError)
    expect(() => mergeEditedRecords([], [{ id: 'd', name: 'A' }, { id: 'd', name: 'B' }], 'sponsor')).toThrow('The same sponsor appears twice.')
  })
  it('refuses to guess when a stored, shown entry has no id', () => {
    expect(() => mergeEditedRecords([{ name: 'No Id' }], [{ id: 'spo_0', name: 'No Id' }], 'sponsor')).toThrow(/no identifier/)
  })
  it('never mutates its inputs', () => {
    const s = Object.freeze([Object.freeze(sponsor('a', 'A', 0))])
    const sub = Object.freeze([Object.freeze({ id: 'a', name: 'B' })])
    expect(() => mergeEditedRecords(s, sub, 'sponsor')).not.toThrow()
    expect(s[0].name).toBe('A')
  })
})

// ═══ 2 · Canonical sponsor writes (shared mapper — used by edit AND rollback) ════

describe('buildEventEditUpdate — sponsors are written ONLY to eventDetails.sponsors', () => {
  const after = (draft: Rec, payload: Rec) => applyFieldPaths(draft, buildEventEditUpdate(payload as never, draft, {}).updates)

  it('canonical event: merged canonical write; the legacy path is never written', () => {
    const draft = { eventDetails: details('conference', 'rotary', { sponsors: [sponsor('l', 'Legacy', 0)] }, { sponsors: [sponsor('c', 'Canon', 0)] }) }
    const { updates } = buildEventEditUpdate({ sponsors: [{ id: 'c', name: 'Canon v2', logoUrl: '', website: '', tier: 'gold', order: 0 }] } as never, draft, {})
    // Phase 3 follow-up: the sponsor list and the ownership marker — nothing on the legacy path.
    expect(Object.keys(updates).sort()).toEqual(['eventDetails.sponsorOwnership', 'eventDetails.sponsors'])
    expect(updates['eventDetails.sponsors']).toEqual([{ ...sponsor('c', 'Canon', 0), name: 'Canon v2', logoUrl: '' }])
  })

  it('legacy-only event: the edit lands in the canonical list with every stored field; legacy data is left exactly as it was', () => {
    const legacy = [sponsor('l1', 'Old One', 0), sponsor('l2', 'Old Two', 1)]
    const draft = { eventDetails: details('conference', 'rotary', { sponsors: legacy }) }
    const next = after(draft, { sponsors: [{ id: 'l1', name: 'Old One', logoUrl: 'https://cdn.example/l1.png', website: '', tier: 'gold', order: 0 }, { id: 'l2', name: 'Old Two (renamed)', logoUrl: '', website: '', tier: 'gold', order: 1 }] })
    const ed = next.eventDetails as Rec
    expect((ed.typeDetails as Rec).sponsors).toEqual(legacy)                                   // untouched
    expect(resolveSponsors(ed).source).toBe('canonical')
    expect((ed.sponsors as Rec[]).map(s => s.libraryId)).toEqual(['lib_l1', 'lib_l2'])           // ids + fields kept
    expect(extractSponsors(ed).map(s => s.name)).toEqual(['Old One', 'Old Two (renamed)'])
  })

  // Phase 3 follow-up: the refusal is replaced by canonical OWNERSHIP — see eventPeopleOwnership.test.ts.
  it('removing EVERY sponsor while legacy records exist now succeeds and stays empty; legacy data is kept', () => {
    const legacy = [sponsor('l1', 'Old', 0)]
    const draft = { eventDetails: details('conference', 'rotary', { sponsors: legacy }) }
    const ed = after(draft, { sponsors: [] }).eventDetails as Rec
    expect(extractSponsors(ed)).toEqual([])
    expect((ed.typeDetails as Rec).sponsors).toEqual(legacy)
  })
  it('removing every sponsor is allowed when there is no legacy list', () => {
    const draft = { eventDetails: details('conference', 'rotary', {}, { sponsors: [sponsor('c', 'Canon', 0)] }) }
    const ed = after(draft, { sponsors: [] }).eventDetails as Rec
    expect(ed.sponsors).toEqual([])
    expect(extractSponsors(ed)).toEqual([])
  })

  it('an unrelated save writes no list at all', () => {
    const draft = { eventDetails: details('workshop', 'workshop', { trainers: [person('t', 'T', 0)] }, { sponsors: [sponsor('c', 'C', 0), null] }) }
    const { updates } = buildEventEditUpdate({ name: 'Renamed' } as never, draft, {})
    expect(Object.keys(updates)).toEqual(['eventDetails.info.name'])
  })

  it('speakers (still accepted for rollback / API callers) merge over typeDetails.speakers and keep hidden entries', () => {
    const draft = { eventDetails: details('conference', 'corporate', { speakers: [person('s1', 'A', 0, { social: { linkedin: 'x' } }), { id: 'h', name: '' }] }) }
    const ed = after(draft, { speakers: [{ id: 's1', name: 'A2', title: '', company: '', bio: '', photoUrl: '', order: 0 }] }).eventDetails as Rec
    const stored = (ed.typeDetails as Rec).speakers as Rec[]
    expect(stored[0]).toMatchObject({ id: 's1', name: 'A2', social: { linkedin: 'x' } })
    expect(stored[1]).toEqual({ id: 'h', name: '' })
  })

  it('rollback round trip: restoring the "before" snapshot restores the visible list', () => {
    const draft = { eventDetails: details('conference', 'rotary', {}, { sponsors: [sponsor('a', 'A', 0), sponsor('b', 'B', 1)] }) }
    const before = extractEditableSnapshot(draft)
    const edited = after(draft, { sponsors: [{ id: 'a', name: 'A' }] })
    const restored = applyFieldPaths(edited, buildEventEditUpdate({ sponsors: before.sponsors } as never, edited, {}).updates)
    expect(extractSponsors(restored.eventDetails).map(s => s.id)).toEqual(['a', 'b'])
  })
})

// ═══ 3 · Organizer event detail API — ENDPOINT tests ═══════════════════════════

const BACKWARD_COMPAT_FIELDS = [
  'draftId', 'status', 'lifecycleStatus', 'name', 'eventType', 'eventSubtype', 'slug', 'startDate', 'venueType',
  'organizerName', 'speakers', 'sponsors', 'galleryImages', 'applications', 'passes', 'totalRegistrations',
] as const

describe('GET /api/organizer/events/[eventId]', () => {
  it('canonical sponsors + sponsorsSource=canonical (Rotary, as in production)', async () => {
    seed('rot', 'conference', 'rotary', details('conference', 'rotary', { speakers: [person('s1', 'Asha', 0)], sponsors: [] }, { sponsors: [sponsor('c1', 'Club', 0)] }), { published: true })
    const { status, body } = await getEvent('rot')
    expect(status).toBe(200)
    expect(body.sponsorsSource).toBe('canonical')
    expect(body.sponsors.map(s => s.id)).toEqual(['c1'])
    expect(body.speakers.map(s => s.id)).toEqual(['s1'])
  })

  it('legacy sponsor fallback + sponsorsSource=legacy', async () => {
    seed('leg', 'conference', 'business', details('conference', 'business', { sponsors: [sponsor('l1', 'Legacy', 0)] }))
    const { body } = await getEvent('leg')
    expect(body.sponsorsSource).toBe('legacy')
    expect(body.sponsors).toEqual([{ id: 'l1', name: 'Legacy', logoUrl: 'https://cdn.example/l1.png', website: '', tier: 'gold', order: 0 }])
  })

  it('no sponsors anywhere → sponsorsSource=none, empty list', async () => {
    seed('none', 'custom', null, details('custom', null, {}))
    const { body } = await getEvent('none')
    expect(body.sponsorsSource).toBe('none')
    expect(body.sponsors).toEqual([])
  })

  it.each([
    ['workshop', 'workshop', { trainers: [person('t1', 'Nila', 0)] },              'trainers', ['t1']],
    ['cultural', null,       { artists: [person('a1', 'Band', 0)] },                'artists',  ['a1']],
    ['awards',   null,       { judges: [person('j1', 'Justice', 0)] },              'judges',   ['j1']],
  ] as const)('%s: role-specific people; top-level speakers stays role-strict (empty)', async (type, sub, td, role, ids) => {
    seed('p', type, sub, details(type, sub, td as Rec))
    const { body } = await getEvent('p')
    expect(body.speakers).toEqual([])
    expect(body.people[role].map(p => p.id)).toEqual(ids)
  })

  it('corporate meetup: guest speakers come back as plain strings', async () => {
    seed('m', 'meetup', 'corporate', details('meetup', 'corporate', { guestSpeakers: ['Dr. Rao', ' ', 'K. Iyer'] }))
    expect((await getEvent('m')).body.people.guestSpeakers).toEqual(['Dr. Rao', 'K. Iyer'])
  })

  it('every pre-existing response field is still present (additive change only)', async () => {
    seed('bc', 'sports', 'running', details('sports', 'running', {}), { published: true })
    const { body } = await getEvent('bc')
    for (const f of BACKWARD_COMPAT_FIELDS) expect(body, f).toHaveProperty(f)
    expect(body).toHaveProperty('sponsorsSource')
    expect(body).toHaveProperty('people')
  })

  it('authorization: a refused caller gets the authorizer\'s status and no data', async () => {
    seed('x', 'custom', null, details('custom', null, {}))
    h.authz = { ok: false, status: 403, error: 'Forbidden' }
    const { status, body } = await getEvent('x')
    expect(status).toBe(403)
    expect(body).not.toHaveProperty('sponsors')
  })

  it('ownership: another workspace\'s event is not found (reads are scoped to the session workspace)', async () => {
    seed('theirs', 'conference', 'rotary', details('conference', 'rotary', {}, { sponsors: [sponsor('c', 'Secret', 0)] }), { uid: 'org-B' })
    const { status, body } = await getEvent('theirs')
    expect(status).toBe(404)
    expect(JSON.stringify(body)).not.toContain('Secret')
  })
})

// ═══ 4 · Settings save path — PATCH …/edit then GET (endpoint round trip) ════════

describe('PATCH /edit → GET round trip', () => {
  it('a sponsor edit on a published LEGACY event writes the canonical list on draft AND live, keeps legacy, and reads back', async () => {
    seed('e1', 'conference', 'rotary', details('conference', 'rotary', { sponsors: [sponsor('l1', 'Old', 0)] }), { published: true })
    const before = (await getEvent('e1')).body
    expect(before.sponsorsSource).toBe('legacy')
    const r = await edit('e1', { sponsors: [...before.sponsors.map(s => ({ ...s, name: 'Old (renamed)' })), { id: 'n1', name: 'New Co', logoUrl: '', website: '', tier: 'silver', order: 1 }] })
    expect(r).toEqual({ status: 200, body: expect.objectContaining({ success: true }) })
    for (const doc of [draftOf('e1'), liveOf('e1')]) {
      const ed = doc.eventDetails as Rec
      expect((ed.typeDetails as Rec).sponsors, 'legacy untouched').toEqual([sponsor('l1', 'Old', 0)])
      expect((ed.sponsors as Rec[]).map(s => s.name)).toEqual(['Old (renamed)', 'New Co'])
      expect((ed.sponsors as Rec[])[0].description).toBe('Old story')
    }
    const after = (await getEvent('e1')).body
    expect(after.sponsorsSource).toBe('canonical')
    expect(after.sponsors.map(s => s.name)).toEqual(['Old (renamed)', 'New Co'])
  })

  it('an unrelated Settings save (name) leaves malformed/unnamed sponsor and people records exactly as stored', async () => {
    const ed = details('workshop', 'workshop', { trainers: [person('t1', 'Nila', 0), { id: 'tx', name: '' }] }, { sponsors: [sponsor('c', 'C', 0), null, { id: 'u', name: '' }] })
    seed('e2', 'workshop', 'workshop', ed, { published: true })
    const before = clone(draftOf('e2').eventDetails as Rec)
    expect((await edit('e2', { name: 'Renamed' })).status).toBe(200)
    const now = draftOf('e2').eventDetails as Rec
    expect(now.sponsors).toEqual(before.sponsors)
    expect(now.typeDetails).toEqual(before.typeDetails)
    expect((now.info as Rec).name).toBe('Renamed')
  })

  it('a sponsor save keeps the records the editor never showed', async () => {
    seed('e3', 'conference', 'corporate', details('conference', 'corporate', {}, { sponsors: [sponsor('c', 'C', 0), null, { id: 'u', name: '' }] }))
    const shown = (await getEvent('e3')).body.sponsors
    expect(shown.map(s => s.id)).toEqual(['c'])
    expect((await edit('e3', { sponsors: shown.map(s => ({ ...s, website: 'https://c.example' })) })).status).toBe(200)
    expect((draftOf('e3').eventDetails as Rec).sponsors).toEqual([{ ...sponsor('c', 'C', 0), website: 'https://c.example' }, null, { id: 'u', name: '' }])
  })

  it('invalid new sponsor data is refused with 400 and nothing is written', async () => {
    seed('e4', 'conference', 'corporate', details('conference', 'corporate', {}, { sponsors: [sponsor('c', 'C', 0)] }))
    const before = clone(draftOf('e4'))
    const r = await edit('e4', { sponsors: [{ id: 'z', name: '   ' }] })
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('Every sponsor needs a name.')
    expect(draftOf('e4')).toEqual(before)
  })

  it('removing every sponsor of a legacy event succeeds; the list stays empty and legacy data stays', async () => {
    seed('e5', 'conference', 'rotary', details('conference', 'rotary', { sponsors: [sponsor('l', 'Old', 0)] }))
    expect((await edit('e5', { sponsors: [] })).status).toBe(200)
    expect(((draftOf('e5').eventDetails as Rec).typeDetails as Rec).sponsors).toEqual([sponsor('l', 'Old', 0)])
    expect((await getEvent('e5')).body.sponsors).toEqual([])
  })
})

// ═══ 5 · Every event type: public page + SEO stay consistent after a Settings sponsor save ═══

const TYPES = [
  ['conference', 'rotary', { speakers: [person('s', 'S', 0)] }], ['conference', 'corporate', { speakers: [person('s', 'S', 0)] }],
  ['meetup', 'corporate', { guestSpeakers: ['G'] }], ['workshop', 'workshop', { trainers: [person('t', 'T', 0)] }],
  ['cultural', null, { artists: [person('a', 'A', 0)] }], ['awards', null, { judges: [person('j', 'J', 0)] }],
  ['sports', 'running', {}], ['sports', 'marathon', {}], ['exhibition', 'trade_show', {}], ['fundraising', null, {}], ['custom', null, {}],
] as const

describe.each(TYPES)('%s / %s — a sponsor save changes sponsors only', (type, sub, td) => {
  it('people, public speakers and SEO performers are identical before and after; sponsors show the edit', () => {
    const draft = { eventDetails: details(type, sub, td as Rec, { sponsors: [sponsor('c', 'C', 0)] }) }
    const next = applyFieldPaths(draft, buildEventEditUpdate({ sponsors: [{ id: 'c', name: 'C2' }] } as never, draft, {}).updates)
    const a = draft.eventDetails, b = next.eventDetails as Rec
    expect(resolveEventPeople(b)).toEqual(resolveEventPeople(a))
    expect(publicSpeakerSection(b)).toEqual(publicSpeakerSection(a))
    expect(eventPerformers(b as unknown as EventDetailsDraft)).toEqual(eventPerformers(a as unknown as EventDetailsDraft))
    const props = buildEventPageProps('s', { slug: 's', uid: 'u', draftId: 'd', eventType: type, eventSubtype: sub, lifecycleStatus: 'published',
      pricing: { eventType: 'free', passes: [] }, eventDetails: b } as never, { counter: null, linkedCampaign: null, exhibitorDirectory: [] } as never).props
    expect(props.sponsors.map(s => s.name)).toEqual(['C2'])
  })
})

// ═══ 6 · Settings tab — read-only people, editable sponsors ════════════════════

describe('Settings tab', () => {
  const people = { speakers: [], trainers: [person('t1', 'Trainer Tara', 0)], artists: [], judges: [person('j1', 'Justice Iyer', 0)], guestSpeakers: ['Guest Gita'] }
  const ev = (over: Rec = {}) => ({
    name: 'E', tagline: null, shortDesc: null, fullDesc: null, bannerUrl: null, logoUrl: null,
    startDate: null, startTime: null, endDate: null, endTime: null, timezone: null,
    venueType: 'physical', venueName: null, venueCity: null, venueAddress: null, onlinePlatform: null, onlineMeetingUrl: null,
    organizerName: null, organizerEmail: null, organizerPhone: null, organizerWebsite: null,
    speakers: [], sponsors: [{ id: 'c1', name: 'Canon', logoUrl: '', website: '', tier: 'gold', order: 0 }], sponsorsSource: 'canonical', people,
    galleryImages: [], metaTitle: null, metaDescription: null, keywords: [], passes: [], totalRegistrations: 0,
    lifecycleStatus: 'published', enforcedCapacity: null, eventType: 'awards', eventSubtype: null, slug: 's', isFreeEvent: true, ...over,
  }) as never
  const render = (e: never) => renderToStaticMarkup(createElement(SettingsTab, { event: e, eventId: 'evt1', token: 't', onSuccess: () => {} }))

  it('lists every role read-only with a link to the event editor, and offers no people editor', () => {
    const out = render(ev())
    expect(out).toContain('Speakers, trainers, artists and judges are managed in the event editor.')
    expect(out).toContain('/dashboard/events/new/visibility?draftId=evt1')
    for (const s of ['Trainers · 1', 'Trainer Tara', 'Jury · 1', 'Justice Iyer', 'Guest speakers · 1', 'Guest Gita']) expect(out, s).toContain(s)
    expect(out).not.toContain('Add Speaker')
    expect(out).not.toContain('Remove speaker')
  })
  it('an event with no people says so', () => {
    expect(render(ev({ people: { speakers: [], trainers: [], artists: [], judges: [], guestSpeakers: [] } }))).toContain('No people added')
  })
  it('canonical sponsors are no longer read-only (the save now writes the canonical list)', () => {
    expect(render(ev())).not.toContain('These sponsors are managed in the event editor.')
  })
})

// ═══ 7 · Awards highlights — only true numbers ═════════════════════════════════

describe('Awards highlights', () => {
  const html = (p: { categoryCount: number; judgesCount: number; sponsorCount: number }) => renderToStaticMarkup(createElement(AwardsHighlights, p))

  it('shows the real counts', () => {
    const out = html({ categoryCount: 4, judgesCount: 3, sponsorCount: 2 })
    for (const s of ['>4<', '>3<', '>2<', 'Expert Judges', 'Award Categories', 'Sponsors &amp; Partners']) expect(out, s).toContain(s)
  })
  it('never invents a number: a zero count hides its stat; the attendee stat (pass-type count) is gone', () => {
    const out = html({ categoryCount: 4, judgesCount: 0, sponsorCount: 0 })
    expect(out).toContain('Award Categories')
    for (const s of ['Expert Judges', 'Independent jury', '20+', '10+', '500+', '15+', 'Attendees Expected']) expect(out, s).not.toContain(s)
  })
  it('nothing true to show → no highlights block at all', () => {
    expect(html({ categoryCount: 0, judgesCount: 0, sponsorCount: 0 })).toBe('')
  })
  it('the Awards page with and without judges', () => {
    const page = (td: Rec) => renderToStaticMarkup(createElement(AwardsTemplate, buildEventPageProps('s', {
      slug: 's', uid: 'u', draftId: 'd', eventType: 'awards', eventSubtype: null, lifecycleStatus: 'published',
      pricing: { eventType: 'free', passes: [] }, eventDetails: details('awards', null, td),
    } as never, { counter: null, linkedCampaign: null, exhibitorDirectory: [] } as never).props))
    const withJudges = page({ judges: [person('j1', 'Justice Iyer', 0)], categories: [{ id: 'c', name: 'Best Startup' }] })
    expect(withJudges).toContain('Our Expert Jury')
    expect(withJudges).toContain('Expert Judges')
    const none = page({ speakers: [person('s1', 'Keynote Kumar', 0)] })
    expect(none).not.toContain('Our Expert Jury')
    expect(none).not.toContain('Expert Judges')
    expect(none).not.toContain('20+')
    expect(none).not.toContain('Keynote Kumar')
  })
})
