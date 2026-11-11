// RD-PEOPLE-01 Phase 3 follow-up — CANONICAL SPONSOR OWNERSHIP.
//
// `eventDetails.sponsorOwnership === 'canonical'` makes the canonical list authoritative even when
// empty, so legacy `typeDetails.sponsors` can no longer resurface. Set only by a sponsor edit —
// Settings (PATCH /edit), the event editor (wizard) and rollback all go through applySponsorListEdit.
//
// Endpoint tests run the REAL handlers (GET detail, PATCH /edit, POST /edit-history rollback) over an
// in-memory Firestore; the wizard path runs its real normalizer, the shared edit and Save Changes' sync.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

type Rec = Record<string, unknown>
const h = vi.hoisted(() => ({
  store:   new Map<string, Record<string, unknown>>(),
  history: [] as { id: string; slug: string; before: unknown }[],
  authz:   { ok: true, workspaceUid: 'org-A', callerUid: 'user-1', permissions: ['events', 'transactions'] } as Record<string, unknown>,
}))
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null))

vi.mock('@/lib/firebase/admin', () => {
  const setPath = (obj: Rec, path: string, value: unknown) => {
    const parts = path.split('.'); let cur = obj
    for (const k of parts.slice(0, -1)) { if (typeof cur[k] !== 'object' || cur[k] === null) cur[k] = {}; cur = cur[k] as Rec }
    cur[parts[parts.length - 1]] = value
  }
  const apply = (path: string, data: Rec) => {
    const doc = clone(h.store.get(path) ?? {}) as Rec
    for (const [k, v] of Object.entries(data)) setPath(doc, k, v)
    h.store.set(path, doc)
  }
  const ref = (path: string) => ({
    path, id: path.split('/').pop(),
    get: async () => {
      const d = h.store.get(path)
      return { exists: d !== undefined, id: path.split('/').pop(), ref: ref(path), data: () => (d === undefined ? undefined : clone(d)), get: (k: string) => (d as Rec | undefined)?.[k] }
    },
  })
  return {
    adminAuth: {},
    adminDb: {
      doc: ref,
      collection: (name: string) => ({ doc: (id: string) => ref(`${name}/${id}`), add: async () => ({ id: 'x' }) }),
      batch: () => { const w: [string, Rec][] = []; return { update: (r: { path: string }, d: Rec) => { w.push([r.path, d]) }, commit: async () => { for (const [p, d] of w) apply(p, d) } } },
      runTransaction: async (fn: (t: unknown) => Promise<unknown>) => {
        const w: [string, Rec][] = []
        const out = await fn({ get: (r: { get: () => unknown }) => r.get(), update: (r: { path: string }, d: Rec) => { w.push([r.path, d]) } })
        for (const [p, d] of w) apply(p, d)
        return out
      },
    },
  }
})
vi.mock('@/lib/team/workspace', () => ({ authorizeWorkspace: async () => h.authz, authorizeAnyWorkspace: async () => h.authz }))
vi.mock('@/lib/events/liveEventRef', async orig => {
  const real = await orig<typeof import('@/lib/events/liveEventRef')>()
  const { adminDb } = await import('@/lib/firebase/admin')
  const owned = (d: Rec, uid: string, eventId: string) => {
    const slug = real.draftPublicSlug(d)
    const live = slug ? h.store.get(`events/${slug}`) as Rec | undefined : undefined
    return slug && live && live.uid === uid && live.draftId === eventId ? slug : null
  }
  return {
    ...real,
    resolveOwnedEventSlug: async (uid: string, eventId: string, d: Rec) => owned(d, uid, eventId),
    resolveLiveEventRef: async (eventId: string, d: Rec, uid: string) => {
      const slug = owned(d, uid, eventId)
      if (!slug) return { ok: false, reason: 'MISSING', slug: real.draftPublicSlug(d) }
      const r = adminDb.doc(`events/${slug}`)
      return { ok: true, slug, ref: r, snap: await r.get() }
    },
  }
})
vi.mock('@/lib/firebase/firestore/registrationCounters', () => ({
  getEventStats: async () => ({ counter: { totalCount: 0, passCounts: {}, revenuePaise: 0 }, complete: true }),
  sumConfirmedRevenueFromLedgerChecked: async () => ({ value: 0, ok: true }),
}))
vi.mock('@/lib/identifiers/config', () => ({ resolveIdentifierConfig: async () => ({ isStored: false }) }))
vi.mock('@/lib/platform/pricing/resolver', () => ({ resolvePlatformPricing: async () => ({ features: { pricingEngineEnabled: false } }) }))
vi.mock('@/lib/events/editing/editHistory', async orig => ({
  ...(await orig<typeof import('@/lib/events/editing/editHistory')>()),
  writeEditHistory: async (slug: string, rec: { before: unknown }) => { h.history.push({ id: `h${h.history.length}`, slug, before: clone(rec.before) }) },
  getEditHistoryRecord: async (slug: string, id: string) => h.history.find(x => x.slug === slug && x.id === id) ?? null,
  loadEditHistory: async () => [],
}))
vi.mock('@/lib/events/eventDeletion', () => ({ runEventDeletion: vi.fn() }))
vi.mock('@/lib/events/eventDeletionFinancialGuard', () => ({ checkEventDeletionFinancials: vi.fn(), deletionFinancialRefusal: vi.fn() }))
vi.mock('@/lib/events/eventDeletionGate', () => ({ openDeletionGate: vi.fn(), abandonUnstartedDeletionGate: vi.fn(), markDeletionDestructionStarted: vi.fn() }))

import { NextRequest } from 'next/server'
import { GET } from '@/app/api/organizer/events/[eventId]/route'
import { PATCH } from '@/app/api/organizer/events/[eventId]/edit/route'
import { POST as ROLLBACK } from '@/app/api/organizer/events/[eventId]/edit-history/route'
import {
  resolveSponsors, extractSponsors, sponsorSourceList, hasCanonicalSponsorOwnership, SPONSOR_OWNERSHIP_CANONICAL,
} from '@/lib/events/eventPeople'
import { applySponsorListEdit } from '@/lib/events/editing/recordListMerge'
import { buildEventEditUpdate } from '@/lib/events/editing/applyEdit'
import { applyFieldPaths } from '@/lib/events/eventValueRules'
import { buildLiveContentSync } from '@/lib/events/editing/liveContentSync'
import { buildEventPageProps } from '@/lib/events/eventPageProps'
import { printSponsorLogo } from '@/lib/printAssets/generationJob'
import { normalizeEventDetailsDraft } from '@/components/wizard/eventDetailsConfig'

const sponsor = (id: string, name: string, order: number, extra: Rec = {}) =>
  ({ id, name, logoUrl: `https://cdn.example/${id}.png`, website: '', tier: 'gold', order, description: `${name} story`, libraryId: `lib_${id}`, ...extra })
const LEGACY = [sponsor('l1', 'Legacy One', 0), sponsor('l2', 'Legacy Two', 1)]

const ed = (extra: Rec = {}, td: Rec = {}): Rec => ({
  info: { name: 'Event' }, schedule: { startDate: '2099-01-01', endDate: '2099-01-01', timezone: 'Asia/Kolkata' },
  venue: { type: 'physical', physical: { name: 'Hall', city: 'Chennai' } }, organizer: { name: 'Org', email: 'o@example.invalid' },
  seo: { urlSlug: '' }, typeDetails: { speakers: [], sponsors: [], tracks: [], hallLayout: '', ...td }, ...extra,
})

function seed(id: string, details: Rec, published: boolean) {
  const slug = published ? `${id}-slug` : ''
  const eventDetails = { ...details, seo: { urlSlug: slug } }
  h.store.set(`users/org-A/eventDrafts/${id}`, { eventType: 'conference', eventSubtype: 'rotary', status: published ? 'published' : 'draft', lifecycleStatus: published ? 'published' : 'draft', pricing: { eventType: 'free', passes: [] }, eventDetails })
  if (published) h.store.set(`events/${slug}`, { uid: 'org-A', draftId: id, slug, eventType: 'conference', eventSubtype: 'rotary', lifecycleStatus: 'published', status: 'published', pricing: { eventType: 'free', passes: [] }, eventDetails })
}
const draftEd = (id: string) => (h.store.get(`users/org-A/eventDrafts/${id}`) as Rec).eventDetails as Rec
const liveEd  = (id: string) => (h.store.get(`events/${id}-slug`) as Rec).eventDetails as Rec
const ctx = (id: string) => ({ params: Promise.resolve({ eventId: id }) })
const get   = async (id: string) => (await (await GET(new NextRequest('http://x'), ctx(id))).json()) as { sponsors: Rec[]; sponsorsSource: string }
const patch = async (id: string, body: Rec) => { const r = await PATCH(new NextRequest('http://x', { method: 'PATCH', body: JSON.stringify(body) }), ctx(id)); return { status: r.status, body: await r.json() } }
const rollback = async (id: string, recordId: string) => { const r = await ROLLBACK(new NextRequest('http://x', { method: 'POST', body: JSON.stringify({ recordId }) }), ctx(id)); return { status: r.status, body: await r.json() } }

beforeEach(() => { h.store.clear(); h.history.length = 0 })

// ═══ 1 · The marker and the read rule ══════════════════════════════════════════

describe('ownership marker — read rule', () => {
  it('BEFORE ownership: an empty canonical list falls back to legacy (unchanged behaviour)', () => {
    const d = ed({ sponsors: [] }, { sponsors: LEGACY })
    expect(hasCanonicalSponsorOwnership(d)).toBe(false)
    expect(resolveSponsors(d)).toMatchObject({ source: 'legacy' })
    expect(extractSponsors(d).map(s => s.id)).toEqual(['l1', 'l2'])
  })
  it('AFTER ownership: an empty canonical list IS the answer — legacy never resurfaces', () => {
    const d = ed({ sponsors: [], sponsorOwnership: SPONSOR_OWNERSHIP_CANONICAL }, { sponsors: LEGACY })
    expect(resolveSponsors(d)).toEqual({ sponsors: [], source: 'none' })
    expect(sponsorSourceList(d)).toMatchObject({ stored: [], owned: true, legacy: LEGACY })
  })
  it('AFTER ownership, an absent or malformed canonical value also means "no sponsors", not legacy', () => {
    for (const sponsors of [undefined, null, 'x', {}]) {
      expect(extractSponsors(ed({ sponsors, sponsorOwnership: 'canonical' }, { sponsors: LEGACY })), String(sponsors)).toEqual([])
    }
  })
  it('only the exact value counts as ownership (array emptiness alone never decides)', () => {
    for (const v of [true, 'Canonical', 'legacy', 1, null]) {
      expect(hasCanonicalSponsorOwnership(ed({ sponsorOwnership: v })), String(v)).toBe(false)
      expect(extractSponsors(ed({ sponsors: [], sponsorOwnership: v }, { sponsors: LEGACY })).length).toBe(2)
    }
  })
  it('every reader honours it: public page, print assets', () => {
    const d = ed({ sponsors: [], sponsorOwnership: 'canonical' }, { sponsors: LEGACY })
    const props = buildEventPageProps('s', { slug: 's', uid: 'u', draftId: 'd', eventType: 'conference', eventSubtype: 'rotary', lifecycleStatus: 'published', pricing: { eventType: 'free', passes: [] }, eventDetails: d } as never, { counter: null, linkedCampaign: null, exhibitorDirectory: [] } as never).props
    expect(props.sponsors).toEqual([])
    expect(printSponsorLogo(d)).toBeNull()
  })
})

// ═══ 2 · The shared edit (used by Settings, the wizard and rollback) ═══════════

describe('applySponsorListEdit — one rule for every editor', () => {
  it('takes ownership and writes only the canonical list; legacy is neither written nor returned', () => {
    const out = applySponsorListEdit(ed({}, { sponsors: LEGACY }), [])
    expect(out).toEqual({ sponsors: [], sponsorOwnership: 'canonical' })
  })
  it('preserves hidden records and unexposed fields; new data is validated', () => {
    const d = ed({ sponsors: [sponsor('c', 'Canon', 0), null, { id: 'u', name: '' }] })
    const out = applySponsorListEdit(d, [{ id: 'c', name: 'Canon v2' }])
    expect(out.sponsors).toEqual([{ ...sponsor('c', 'Canon', 0), name: 'Canon v2' }, null, { id: 'u', name: '' }])
    expect(() => applySponsorListEdit(d, [{ id: 'n', name: '' }])).toThrow(RangeError)
  })
  it('explicit deletion of a shown record drops it', () => {
    const out = applySponsorListEdit(ed({ sponsors: [sponsor('a', 'A', 0), sponsor('b', 'B', 1)] }), [{ id: 'b', name: 'B' }])
    expect((out.sponsors as Rec[]).map(s => s.id)).toEqual(['b'])
  })
})

// ═══ 3 · Settings (PATCH /edit) — drafts and published events, endpoint-level ══

describe.each([['draft', false], ['published', true]] as const)('Settings save on a %s event', (_label, published) => {
  it('deleting EVERY sponsor of a legacy event: 200, stays empty, legacy kept, ownership on draft (and live)', async () => {
    seed('e', ed({ sponsors: [] }, { sponsors: LEGACY }), published)
    expect((await get('e')).sponsorsSource).toBe('legacy')
    expect((await patch('e', { sponsors: [] })).status).toBe(200)
    const docs = published ? [draftEd('e'), liveEd('e')] : [draftEd('e')]
    for (const d of docs) {
      expect(d.sponsorOwnership).toBe('canonical')
      expect(d.sponsors).toEqual([])
      expect((d.typeDetails as Rec).sponsors).toEqual(LEGACY)
    }
    expect(await get('e')).toMatchObject({ sponsors: [], sponsorsSource: 'none' })
  })

  it('an unrelated edit does not change ownership (absent stays absent; set stays set)', async () => {
    seed('a', ed({ sponsors: [] }, { sponsors: LEGACY }), published)
    expect((await patch('a', { name: 'Renamed' })).status).toBe(200)
    expect(draftEd('a')).not.toHaveProperty('sponsorOwnership')
    expect((await get('a')).sponsorsSource).toBe('legacy')

    seed('b', ed({ sponsors: [], sponsorOwnership: 'canonical' }, { sponsors: LEGACY }), published)
    expect((await patch('b', { tagline: 'New' })).status).toBe(200)
    expect(draftEd('b').sponsorOwnership).toBe('canonical')
    expect((await get('b')).sponsors).toEqual([])
  })
})

// ═══ 4 · Rollback (POST /edit-history) — endpoint-level ═════════════════════════

describe('rollback', () => {
  it('rolling back "delete every sponsor" restores the sponsors and keeps ownership (no fallback games)', async () => {
    seed('r', ed({ sponsors: [] }, { sponsors: LEGACY }), true)
    expect((await patch('r', { sponsors: [] })).status).toBe(200)
    expect((await get('r')).sponsors).toEqual([])
    const rec = h.history.at(-1)!
    expect((rec.before as Rec).sponsors).toEqual(LEGACY)                     // "before" = what readers showed
    expect((await rollback('r', rec.id)).status).toBe(200)
    expect((await get('r')).sponsors.map(s => s.id)).toEqual(['l1', 'l2'])
    for (const d of [draftEd('r'), liveEd('r')]) {
      expect(d.sponsorOwnership).toBe('canonical')
      expect((d.sponsors as Rec[])[0].libraryId).toBe('lib_l1')                // fields restored with the records
      expect((d.typeDetails as Rec).sponsors).toEqual(LEGACY)                 // legacy untouched throughout
    }
  })
  it('the shared mapper (what the rollback route calls) restores a list over an owned-empty event', () => {
    const owned = { eventDetails: ed({ sponsors: [], sponsorOwnership: 'canonical' }, { sponsors: LEGACY }) }
    const next = applyFieldPaths(owned, buildEventEditUpdate({ sponsors: [sponsor('x', 'X', 0)] } as never, owned, {}).updates)
    expect(extractSponsors(next.eventDetails).map(s => s.id)).toEqual(['x'])
  })
})

// ═══ 5 · Event editor (wizard) — draft editing and published Save Changes ═════

describe('event editor (wizard)', () => {
  /** What the wizard does: normalize what it loaded, apply the shared edit to the form, re-normalize on save. */
  const wizardSave = (stored: Rec, next: unknown[] | null, unrelated: Rec = {}) => {
    const form = normalizeEventDetailsDraft(stored) as unknown as Rec
    const edited = next === null ? form : { ...form, ...applySponsorListEdit(form, next) }
    return normalizeEventDetailsDraft({ ...edited, ...unrelated }) as unknown as Rec
  }

  it('shows the legacy sponsors of an un-owned event (the public list), not an empty list', () => {
    const form = normalizeEventDetailsDraft(ed({ sponsors: [] }, { sponsors: LEGACY }))
    expect(resolveSponsors(form).sponsors.map(s => s.id)).toEqual(['l1', 'l2'])
  })
  it('deleting EVERY sponsor in the wizard stays empty after its save round trip; legacy kept', () => {
    const saved = wizardSave(ed({ sponsors: [] }, { sponsors: LEGACY }), [])
    expect(saved.sponsorOwnership).toBe('canonical')
    expect(extractSponsors(saved)).toEqual([])
    expect((saved.typeDetails as Rec).sponsors).toEqual(LEGACY)
  })
  it('an unrelated wizard edit keeps ownership as it was (the normalizer carries the marker)', () => {
    const owned = wizardSave(ed({ sponsors: [], sponsorOwnership: 'canonical' }, { sponsors: LEGACY }), null, { info: { name: 'Renamed' } })
    expect(owned.sponsorOwnership).toBe('canonical')
    expect(extractSponsors(owned)).toEqual([])
    const unowned = wizardSave(ed({ sponsors: [] }, { sponsors: LEGACY }), null, { info: { name: 'Renamed' } })
    expect(unowned).not.toHaveProperty('sponsorOwnership')
    expect(extractSponsors(unowned).map(s => s.id)).toEqual(['l1', 'l2'])
  })
  it('the normalizer drops an invalid marker value instead of storing it', () => {
    expect(normalizeEventDetailsDraft(ed({ sponsorOwnership: 'yes' }))).not.toHaveProperty('sponsorOwnership')
  })
  it('a wizard edit keeps hidden records and fields the modal does not show', () => {
    const saved = wizardSave(ed({ sponsors: [sponsor('c', 'Canon', 0), null] }), [{ ...sponsor('c', 'Canon', 0), name: 'Canon v2' }])
    expect(saved.sponsors).toEqual([{ ...sponsor('c', 'Canon', 0), name: 'Canon v2' }, null])
  })
  it('published Save Changes carries the emptied, owned list to the live event', () => {
    const draft = { pricing: { eventType: 'free', passes: [] }, eventDetails: wizardSave(ed({ sponsors: [], seo: { urlSlug: 's' } }, { sponsors: LEGACY }), []) }
    const live  = { pricing: { eventType: 'free', passes: [] }, eventDetails: ed({ sponsors: [], seo: { urlSlug: 's' } }, { sponsors: LEGACY }) }
    const sync = buildLiveContentSync(draft, live, 's', {})
    expect(sync.ok).toBe(true)
    if (!sync.ok) return
    const liveDetails = sync.update.eventDetails as Rec
    expect(liveDetails.sponsorOwnership).toBe('canonical')
    expect(extractSponsors(liveDetails)).toEqual([])
  })
  it('the wizard sponsor editor uses the shared edit and the resolver (no list logic of its own)', () => {
    const src = readFileSync(resolve(process.cwd(), 'components/wizard/EventDetailsBuilder.tsx'), 'utf8')
    expect(src).toContain('const sponsorList = resolveSponsors(form).sponsors')
    expect(src).toContain('update(applySponsorListEdit(effectiveForm, next) as Partial<EventDetailsDraft>)')
    expect(src).toContain('onClick={() => onDeleteSponsor(s.id)}')
    expect(src).not.toContain('update({ sponsors:')
  })
})
