// RD-EDIT-04 (Phase 4) — the REAL route handlers over an in-memory Firestore that keeps Timestamps
// (the draft VERSION is the draft's updatedAt). Covers:
//   PATCH /api/organizer/drafts/[draftId]               wizard autosave: version check, lifecycle lock,
//                                                       sponsor validation, ownership + field preservation
//   POST  /api/organizer/events/[eventId]/save-changes  edit history (rollback-compatible), notification
//                                                       signal, lifecycle lock, stale-session refusal
//   PATCH /api/organizer/events/[eventId]/edit          lifecycle lock (Settings)
//   POST  /api/organizer/events/[eventId]/edit-history  rollback of a WIZARD record; lifecycle lock
// The real editHistory module writes and reads the records (nothing about history is mocked).

import { describe, it, expect, vi, beforeEach } from 'vitest'

type Rec = Record<string, unknown>
const h = vi.hoisted(() => ({
  store: new Map<string, Record<string, unknown>>(),
  seq:   0,
  authz: { ok: true, workspaceUid: 'org-A', callerUid: 'user-7', isOwner: true, permissions: ['events'] } as Record<string, unknown>,
}))

vi.mock('@/lib/firebase/admin', async () => {
  const { Timestamp, FieldValue } = await import('firebase-admin/firestore')
  // Deep copy that keeps Timestamps; a FieldValue sentinel is resolved like the server would.
  const copy = (v: unknown): unknown => {
    if (v instanceof Timestamp) return v
    if (v instanceof FieldValue) return Timestamp.fromMillis(Date.now() + (h.seq++))
    if (Array.isArray(v)) return v.map(copy)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Rec).filter(([, x]) => x !== undefined).map(([k, x]) => [k, copy(x)]))
    return v
  }
  const setPath = (obj: Rec, path: string, value: unknown) => {
    const parts = path.split('.'); let cur = obj
    for (const k of parts.slice(0, -1)) { if (typeof cur[k] !== 'object' || cur[k] === null) cur[k] = {}; cur = cur[k] as Rec }
    cur[parts[parts.length - 1]] = copy(value)
  }
  const write = (path: string, data: Rec, mode: 'update' | 'set') => {
    const doc = (mode === 'set' ? {} : copy(h.store.get(path) ?? {})) as Rec
    if (mode === 'update' && !h.store.has(path)) throw new Error(`NOT_FOUND ${path}`)
    for (const [k, v] of Object.entries(data)) { if (mode === 'set') doc[k] = copy(v); else setPath(doc, k, v) }
    h.store.set(path, doc)
  }
  type Ref = { path: string; id: string; get: () => Promise<unknown>; collection: (n: string) => unknown }
  const docRef = (path: string): Ref => ({
    path, id: path.split('/').pop()!,
    get: async () => {
      const d = h.store.get(path)
      return { exists: d !== undefined, id: path.split('/').pop(), ref: docRef(path), data: () => (d === undefined ? undefined : copy(d)), get: (k: string) => (d as Rec | undefined)?.[k] }
    },
    collection: (n: string) => colRef(`${path}/${n}`),
  })
  const colRef = (path: string) => ({
    path,
    doc: (id?: string) => docRef(`${path}/${id ?? `auto${++h.seq}`}`),
    add: async (data: Rec) => { const r = docRef(`${path}/auto${++h.seq}`); write(r.path, data, 'set'); return r },
    orderBy: () => ({ limit: () => ({ get: async () => {
      const docs = [...h.store.entries()].filter(([p]) => p.startsWith(`${path}/`) && p.split('/').length === path.split('/').length + 1)
      return { docs: docs.map(([p, d]) => ({ id: p.split('/').pop(), data: () => copy(d) })) }
    } }) }),
  })
  return {
    adminAuth: {},
    adminDb: {
      doc: docRef,
      collection: (n: string) => colRef(n),
      batch: () => { const w: [string, Rec][] = []; return { update: (r: Ref, d: Rec) => { w.push([r.path, d]) }, commit: async () => { for (const [p, d] of w) write(p, d, 'update') } } },
      runTransaction: async (fn: (t: unknown) => Promise<unknown>) => {
        const w: [string, Rec, 'update' | 'set'][] = []
        const out = await fn({
          get: (r: Ref) => r.get(),
          update: (r: Ref, d: Rec) => { w.push([r.path, d, 'update']) },
          set: (r: Ref, d: Rec) => { w.push([r.path, d, 'set']) },
          create: (r: Ref, d: Rec) => { w.push([r.path, d, 'set']) },
        })
        for (const [p, d, m] of w) write(p, d, m)
        return out
      },
    },
  }
})
vi.mock('@/lib/team/workspace', () => ({ authorizeWorkspace: async () => h.authz, authorizeAnyWorkspace: async () => h.authz }))
vi.mock('@/lib/events/eventTypeAvailabilityServer', () => ({ getEventTypeAvailability: async () => ({ availability: {} }) }))
vi.mock('@/lib/platform/pricing/resolver', () => ({ resolvePlatformPricing: async () => ({ features: { pricingEngineEnabled: false } }) }))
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

import { NextRequest } from 'next/server'
import { Timestamp } from 'firebase-admin/firestore'
import { PATCH as DRAFT_PATCH } from '@/app/api/organizer/drafts/[draftId]/route'
import { POST as SAVE_CHANGES } from '@/app/api/organizer/events/[eventId]/save-changes/route'
import { PATCH as EDIT } from '@/app/api/organizer/events/[eventId]/edit/route'
import { POST as ROLLBACK } from '@/app/api/organizer/events/[eventId]/edit-history/route'
import { DRAFT_VERSION_HEADER } from '@/lib/events/draftVersion'
import { resolveSponsors } from '@/lib/events/eventPeople'
import { normalizeTypeDetails } from '@/lib/events/builder/typeTransition'

const sponsor = (id: string, name: string, extra: Rec = {}) =>
  ({ id, name, logoUrl: `https://cdn.example/${id}.png`, website: '', tier: 'gold', order: 0, description: `${name} story`, libraryId: `lib_${id}`, ...extra })

const DRAFT = 'users/org-A/eventDrafts/d1'
const LIVE  = 'events/awards-night'
const details = (extra: Rec = {}): Rec => ({
  info: { name: 'Awards Night', tagline: 'Old' },
  schedule: { startDate: '2099-03-01', startTime: '18:00', endDate: '2099-03-01', endTime: '22:00', timezone: 'Asia/Kolkata' },
  venue: { type: 'physical', physical: { name: 'Hall A', city: 'Chennai', addressLine1: '1 Road' }, online: {} },
  organizer: { name: 'Org', email: 'o@example.invalid' }, seo: { urlSlug: 'awards-night' },
  sponsorOwnership: 'canonical', sponsors: [sponsor('s1', 'One'), sponsor('s2', 'Two')],
  faq: [{ q: 'Dress code?', a: 'Formal' }],
  // In the Awards shape, as publish stores it (normalizeTypeDetails).
  typeDetails: awardsTd({ judges: [{ id: 'j1', name: 'Judge One', bio: 'kept bio' }] }),
  ...extra,
})
function awardsTd(over: Rec = {}): Rec { return { ...normalizeTypeDetails('awards', null, {}), ...over } }
const V0 = 1_800_000_000_000
function seed(lifecycle: Rec = { status: 'published', lifecycleStatus: 'published' }, published = true) {
  const base = { eventType: 'awards', eventSubtype: null, pricing: { eventType: 'free', currency: 'INR', passes: [{ id: 'p1', name: 'Entry', type: 'free', price: 0, quantity: 100 }] }, registrationForm: { fields: [] }, accessControl: null }
  h.store.set(DRAFT, { ...base, ...lifecycle, publishedAt: published ? Timestamp.fromMillis(V0 - 1000) : null, eventDetails: details(), updatedAt: Timestamp.fromMillis(V0) })
  if (published) h.store.set(LIVE, { ...base, uid: 'org-A', draftId: 'd1', slug: 'awards-night', lifecycleStatus: lifecycle.lifecycleStatus, status: 'published', eventDetails: details(), updatedAt: Timestamp.fromMillis(V0) })
}
const draft = () => h.store.get(DRAFT) as Rec
const live  = () => h.store.get(LIVE) as Rec
const versionOf = (d: Rec) => (d.updatedAt as Timestamp).toMillis()
const ctxD = { params: Promise.resolve({ draftId: 'd1' }) }
const ctxE = { params: Promise.resolve({ eventId: 'd1' }) }
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Rec })
const saveDraft = (body: Rec, base?: number) => DRAFT_PATCH(new NextRequest('http://x', {
  method: 'PATCH', body: JSON.stringify(body), headers: base !== undefined ? { [DRAFT_VERSION_HEADER]: String(base) } : {},
}), ctxD).then(json)
const saveChanges = (base?: number) => SAVE_CHANGES(new NextRequest('http://x', {
  method: 'POST', body: '{}', headers: base !== undefined ? { [DRAFT_VERSION_HEADER]: String(base) } : {},
}), ctxE).then(json)
const settingsEdit = (body: Rec) => EDIT(new NextRequest('http://x', { method: 'PATCH', body: JSON.stringify(body) }), ctxE).then(json)
const rollback = (recordId: string) => ROLLBACK(new NextRequest('http://x', { method: 'POST', body: JSON.stringify({ recordId }) }), ctxE).then(json)
const historyRecords = () => [...h.store.entries()].filter(([p]) => p.startsWith(`${LIVE}/editHistory/`)).map(([p, d]) => ({ id: p.split('/').pop()!, ...d }))
const changeLogs = () => [...h.store.keys()].filter(p => p.startsWith(`${LIVE}/changeLog/`))

beforeEach(() => { h.store.clear(); h.seq = 0 })

// ═══ Draft autosave ════════════════════════════════════════════════════════════

describe('PATCH drafts/[draftId] — versioned, guarded autosave', () => {
  it('returns the version it wrote; the next save based on it is accepted', async () => {
    seed()
    const a = await saveDraft({ eventDetails: details({ info: { name: 'Renamed' } }) }, V0)
    expect(a.status).toBe(200)
    expect(a.body.version).toBe(versionOf(draft()))
    const b = await saveDraft({ currentStep: 3 }, a.body.version as number)
    expect(b.status).toBe(200)
  })
  it('a STALE session is refused (409 DRAFT_CONFLICT) and writes nothing', async () => {
    seed()
    await saveDraft({ eventDetails: details({ info: { name: 'Teammate edit' } }) }, V0)    // another session
    const before = JSON.stringify(draft().eventDetails)
    const stale = await saveDraft({ eventDetails: details({ info: { name: 'Old tab' } }) }, V0)
    expect(stale.status).toBe(409)
    expect(stale.body).toMatchObject({ code: 'DRAFT_CONFLICT', serverVersion: versionOf(draft()) })
    expect(JSON.stringify(draft().eventDetails)).toBe(before)
    expect((draft().eventDetails as Rec).info).toEqual({ name: 'Teammate edit' })
  })
  // RD-SETTINGS-06 — superseded: an older editor tab omits the version and could overwrite newer data.
  it('a save WITHOUT a version is refused once the draft has one (428, nothing written)', async () => {
    seed()
    const r = await saveDraft({ eventDetails: details({ info: { name: 'Old tab' } }) })
    expect(r.status).toBe(428)
    expect(r.body.code).toBe('DRAFT_VERSION_REQUIRED')
    expect((draft().eventDetails as Rec).info).toEqual({ name: 'Awards Night', tagline: 'Old' })
    expect(versionOf(draft())).toBe(V0)
  })
  it('a draft that has never been stamped (no updatedAt) still accepts a version-less save', async () => {
    seed()
    const d = draft(); delete d.updatedAt; h.store.set(DRAFT, d)
    expect((await saveDraft({ currentStep: 2 })).status).toBe(200)
  })
  it('keeps the ownership marker, unsent keys and record fields an older tab never loaded', async () => {
    seed()
    const stale = details({ info: { name: 'Edited' }, sponsors: [{ id: 's1', name: 'One', logoUrl: '', website: '', tier: 'gold', order: 0 }] })
    delete stale.sponsorOwnership; delete stale.faq
    stale.typeDetails = { judges: [{ id: 'j1', name: 'Judge One (renamed)' }] }
    const r = await saveDraft({ eventDetails: stale }, V0)
    expect(r.status).toBe(200)
    const ed = draft().eventDetails as Rec
    expect(ed.sponsorOwnership).toBe('canonical')
    expect(ed.faq).toEqual([{ q: 'Dress code?', a: 'Formal' }])
    expect(ed.sponsors).toEqual([sponsor('s1', 'One', { logoUrl: '' })])                    // description + libraryId kept; s2 deleted
    expect((ed.typeDetails as Rec).judges).toEqual([{ id: 'j1', name: 'Judge One (renamed)', bio: 'kept bio' }])
    expect((ed.typeDetails as Rec).categories).toEqual([])
  })
  it('emptying the sponsor list in the wizard stays empty after save (canonical ownership)', async () => {
    seed()
    await saveDraft({ eventDetails: details({ sponsors: [] }) }, V0)
    const ed = draft().eventDetails as Rec
    expect(ed.sponsors).toEqual([])
    expect(resolveSponsors(ed)).toMatchObject({ source: 'none', sponsors: [] })
  })
  it('validates the sponsor list server-side (400, nothing written)', async () => {
    seed()
    for (const sponsors of [[{ id: 'x', name: '' }], [sponsor('a', 'A'), sponsor('a', 'B')], 'not-a-list']) {
      const r = await saveDraft({ eventDetails: details({ sponsors }) }, V0)
      expect(r.status).toBe(400)
      expect(r.body.field).toBe('eventDetails.sponsors')
      expect(versionOf(draft())).toBe(V0)
    }
  })
  for (const [name, lc] of [
    ['completed', { status: 'published', lifecycleStatus: 'completed' }],
    ['cancelled', { status: 'published', lifecycleStatus: 'cancelled' }],
    ['archived',  { status: 'draft', lifecycleStatus: 'archived', archivedAt: Timestamp.fromMillis(V0) }],
  ] as const) {
    it(`${name}: content is refused (409 EDIT_LOCKED); navigation still saves`, async () => {
      seed(lc as unknown as Rec)
      const r = await saveDraft({ eventDetails: details({ info: { name: 'Sneaky' } }) }, V0)
      expect(r.status).toBe(409)
      expect(r.body.code).toBe('EDIT_LOCKED')
      expect((draft().eventDetails as Rec).info).toEqual({ name: 'Awards Night', tagline: 'Old' })
      expect((await saveDraft({ currentStep: 4, completedValues: [] }, V0)).status).toBe(200)
      expect(draft().currentStep).toBe(4)
    })
  }
  for (const [name, lc] of [
    ['draft', { status: 'draft', lifecycleStatus: 'draft' }],
    ['in review (moderation: draft edits stay in the draft)', { status: 'pending_review', lifecycleStatus: 'pending_review' }],
    ['changes requested', { status: 'pending_review', lifecycleStatus: 'changes_requested' }],
    ['unpublished', { status: 'draft', lifecycleStatus: 'unpublished' }],
    ['registration closed', { status: 'published', lifecycleStatus: 'registration_closed' }],
  ] as const) {
    it(`${name}: content edits are allowed`, async () => {
      seed(lc as unknown as Rec, name !== 'draft')
      expect((await saveDraft({ eventDetails: details({ info: { name: 'Fixed' } }) }, V0)).status).toBe(200)
    })
  }
})

// ═══ Save Changes ══════════════════════════════════════════════════════════════

describe('POST save-changes — history, notification signal, lifecycle, concurrency', () => {
  it('records ONE rollback-compatible history entry with actor and timestamp, and returns the new version', async () => {
    seed()
    const s = await saveDraft({ eventDetails: details({ sponsors: [sponsor('s1', 'One (renamed)')], info: { name: 'Awards Night', tagline: 'New' } }) }, V0)
    const r = await saveChanges(s.body.version as number)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ success: true, notificationRequired: false, impactfulFields: [], changedFields: ['tagline', 'sponsors'] })
    expect(r.body.version).toBe(versionOf(draft()))
    const recs = historyRecords()
    expect(recs).toHaveLength(1)
    expect(recs[0]).toMatchObject({ id: r.body.historyId, editorUid: 'user-7', source: 'wizard', isRollback: false, attendeesNotified: false, reason: null })
    expect(recs[0].editedAt).toBeInstanceOf(Timestamp)
    expect(((recs[0].before as Rec).sponsors as Rec[]).map(x => x.name)).toEqual(['One', 'Two'])
    expect(resolveSponsors(live().eventDetails).sponsors.map(x => x.name)).toEqual(['One (renamed)'])
  })
  it('pressing Save Changes again (nothing changed) writes no second entry', async () => {
    seed()
    const s = await saveDraft({ eventDetails: details({ info: { name: 'Renamed', tagline: 'Old' } }) }, V0)
    const first = await saveChanges(s.body.version as number)
    const second = await saveChanges(first.body.version as number)
    expect(second.status).toBe(200)
    expect(second.body).toMatchObject({ changedFields: [], historyId: null })
    expect(historyRecords()).toHaveLength(1)
  })
  it('a date / venue change carries the attendee-notification signal and one changeLog entry — nothing is sent', async () => {
    seed()
    const sched = { startDate: '2099-03-08', startTime: '18:00', endDate: '2099-03-08', endTime: '22:00', timezone: 'Asia/Kolkata' }
    const s = await saveDraft({ eventDetails: details({ schedule: sched }) }, V0)
    const r = await saveChanges(s.body.version as number)
    expect(r.body).toMatchObject({ notificationRequired: true, impactfulFields: ['startDate', 'endDate'] })
    expect(historyRecords()[0]).toMatchObject({ impactfulFields: ['startDate', 'endDate'], attendeesNotified: false })
    await vi.waitFor(() => expect(changeLogs()).toHaveLength(1))
  })
  it('RD-SETTINGS-06: the editor’s default online platform on an in-person event is recorded, never a notification', async () => {
    seed()
    const s = await saveDraft({ eventDetails: details({ venue: { type: 'physical', physical: { name: 'Hall A', city: 'Chennai', addressLine1: '1 Road' }, online: { platform: 'zoom' } } }) }, V0)
    const r = await saveChanges(s.body.version as number)
    expect(r.body).toMatchObject({ success: true, notificationRequired: false, impactfulFields: [], changedFields: ['onlinePlatform'] })
    await new Promise(res => setTimeout(res, 20))
    expect(changeLogs()).toHaveLength(0)
  })
  it('event-specific changes are recorded as sections with before/after', async () => {
    seed()
    const s = await saveDraft({ eventDetails: details({ typeDetails: awardsTd({ judges: [{ id: 'j1', name: 'Judge One', bio: 'kept bio' }, { id: 'j2', name: 'Judge Two' }] }) }) }, V0)
    const r = await saveChanges(s.body.version as number)
    expect(r.body.contentSections).toEqual(['eventDetails.typeDetails.judges'])
    const rec = historyRecords()[0]
    expect(((rec.sectionValues as Rec).after as Rec)['eventDetails.typeDetails.judges']).toHaveLength(2)
  })
  it('the existing rollback restores a WIZARD history record (sponsors back, description intact)', async () => {
    seed()
    const s = await saveDraft({ eventDetails: details({ sponsors: [sponsor('s1', 'One')] }) }, V0)
    const r = await saveChanges(s.body.version as number)
    const back = await rollback(r.body.historyId as string)
    expect(back.status).toBe(200)
    expect(back.body.changedFields).toEqual(['sponsors'])
    for (const doc of [draft(), live()]) {
      expect((doc.eventDetails as Rec).sponsors).toEqual([sponsor('s1', 'One'), sponsor('s2', 'Two')])
      expect((doc.eventDetails as Rec).sponsorOwnership).toBe('canonical')
    }
    expect(historyRecords().find(x => x.isRollback)).toMatchObject({ source: 'rollback', editorUid: 'user-7' })
  })
  it('a stale session cannot publish over newer changes (409 DRAFT_CONFLICT, live untouched)', async () => {
    seed()
    await saveDraft({ eventDetails: details({ info: { name: 'Teammate' } }) }, V0)
    const before = JSON.stringify(live().eventDetails)
    const r = await saveChanges(V0)
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('DRAFT_CONFLICT')
    expect(JSON.stringify(live().eventDetails)).toBe(before)
    expect(historyRecords()).toHaveLength(0)
  })
  for (const lc of ['completed', 'cancelled'] as const) {
    it(`${lc}: refused (409 EDIT_LOCKED) although the draft still says status "published"`, async () => {
      seed({ status: 'published', lifecycleStatus: lc })
      h.store.set(DRAFT, { ...draft(), eventDetails: details({ info: { name: 'Changed in draft' } }) })
      const before = JSON.stringify(live().eventDetails)
      const r = await saveChanges()
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ code: 'EDIT_LOCKED', lock: lc })
      expect(JSON.stringify(live().eventDetails)).toBe(before)
    })
  }
  it('registration closed: Save Changes works (published events do not all share one restriction)', async () => {
    seed({ status: 'published', lifecycleStatus: 'registration_closed' })
    const s = await saveDraft({ eventDetails: details({ info: { name: 'Awards Night', tagline: 'Late update' } }) }, V0)
    expect((await saveChanges(s.body.version as number)).status).toBe(200)
  })
})

// ═══ Settings /edit and rollback share the rule ═══════════════════════════════

describe('PATCH /edit and rollback — the same lifecycle rule', () => {
  it('Settings edits work on a live event and record source "settings"', async () => {
    seed()
    const r = await settingsEdit({ tagline: 'Settings tagline' })
    expect(r.status).toBe(200)
    await vi.waitFor(() => expect(historyRecords()).toHaveLength(1))
    expect(historyRecords()[0]).toMatchObject({ source: 'settings', editorUid: 'user-7' })
  })
  for (const [name, lc] of [
    ['cancelled', { status: 'published', lifecycleStatus: 'cancelled' }],
    ['completed', { status: 'published', lifecycleStatus: 'completed' }],
  ] as const) {
    it(`${name}: a direct /edit call is refused (409 EDIT_LOCKED), nothing written`, async () => {
      seed(lc as unknown as Rec)
      const r = await settingsEdit({ tagline: 'Direct API' })
      expect(r.status).toBe(409)
      expect(r.body.code).toBe('EDIT_LOCKED')
      expect(((draft().eventDetails as Rec).info as Rec).tagline).toBe('Old')
    })
  }
  it('a cancel that commits AFTER the first check is still caught inside the transaction', async () => {
    seed()
    const { adminDb } = await import('@/lib/firebase/admin')
    const realTxn = adminDb.runTransaction.bind(adminDb)
    const spy = vi.spyOn(adminDb, 'runTransaction').mockImplementationOnce(async (fn: never) => {
      h.store.set(DRAFT, { ...draft(), lifecycleStatus: 'cancelled' })     // the race: cancelled meanwhile
      return realTxn(fn)
    })
    const r = await settingsEdit({ tagline: 'Racing edit' })
    spy.mockRestore()
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'EDIT_LOCKED', lock: 'cancelled' })
    expect(((draft().eventDetails as Rec).info as Rec).tagline).toBe('Old')
  })
  it('a rollback on a now-cancelled event is refused', async () => {
    seed()
    const s = await saveDraft({ eventDetails: details({ info: { name: 'Awards Night', tagline: 'v2' } }) }, V0)
    const r = await saveChanges(s.body.version as number)
    h.store.set(DRAFT, { ...draft(), lifecycleStatus: 'cancelled' })
    const back = await rollback(r.body.historyId as string)
    expect(back.status).toBe(409)
    expect(back.body.code).toBe('EDIT_LOCKED')
    expect(((live().eventDetails as Rec).info as Rec).tagline).toBe('v2')
  })
  it('the wizard save after a Settings edit (same session, re-based) keeps the Settings change', async () => {
    seed()
    // The wizard tab is based on V0; Settings edits meanwhile → the wizard is refused, not silently overwriting.
    await settingsEdit({ tagline: 'From Settings' })
    const stale = await saveDraft({ eventDetails: details({ info: { name: 'Awards Night', tagline: 'From wizard' } }) }, V0)
    expect(stale.status).toBe(409)
    expect(((draft().eventDetails as Rec).info as Rec).tagline).toBe('From Settings')
  })
})
