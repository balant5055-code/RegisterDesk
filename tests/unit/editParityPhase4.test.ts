// RD-EDIT-04 (Phase 4) — existing-event editing parity and safety. PURE rules:
//   1. the ONE content-edit eligibility rule (lib/events/editing/editEligibility)
//   2. the draft eventDetails guard (lib/events/editing/draftDetailsGuard) — preservation + sponsor validation
//   3. the Save Changes edit-history record (lib/events/editing/liveContentHistory) — rollback-compatible
//   4. wizard deep links (lib/events/editorPath)
//   5. every event type survives a wizard save and a Save Changes copy
// The routes that apply them are exercised end to end in editParityEndpoints.test.ts.

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { contentEditLock, changedContentFields, canonicalJson, editLockMessage, DRAFT_CONTENT_FIELDS } from '@/lib/events/editing/editEligibility'
import { guardDraftEventDetails, sponsorListProblem, MAX_SPONSORS } from '@/lib/events/editing/draftDetailsGuard'
import { describeLiveContentChange, isEmptyChange, SECTION_VALUES_MAX_BYTES } from '@/lib/events/editing/liveContentHistory'
import { buildEventEditUpdate } from '@/lib/events/editing/applyEdit'
import { applySponsorListEdit } from '@/lib/events/editing/recordListMerge'
import { requiresAttendeeNotification, findForbiddenEditKeys } from '@/lib/events/editing/fieldClassification'
import { buildLiveContentSync } from '@/lib/events/editing/liveContentSync'
import { applyFieldPaths } from '@/lib/events/eventValueRules'
import { resolveSponsors } from '@/lib/events/eventPeople'
import {
  eventEditorPath, editorSectionFromParams, resolveEditorSection, saveEditorSection, takeEditorSection, EDITOR_SECTIONS,
  type EditorSection,
} from '@/lib/events/editorPath'
import { normalizeEventDetailsDraft, getTab6Config, makeBlankTypeDetails } from '@/components/wizard/eventDetailsConfig'
import { flowForType } from '@/lib/events/builder/stepRegistry'
import { draftVersionOf, parseDraftVersion } from '@/lib/events/draftVersion'

type Rec = Record<string, unknown>
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v))
const sponsor = (id: string, name: string, extra: Rec = {}) =>
  ({ id, name, logoUrl: `https://cdn.example/${id}.png`, website: '', tier: 'gold', order: 0, description: `${name} story`, libraryId: `lib_${id}`, displayOrder: 3, ...extra })

// ═══ 1 · Eligibility ═══════════════════════════════════════════════════════════

describe('contentEditLock — one rule for every lifecycle state', () => {
  const cases: [string, Rec, ReturnType<typeof contentEditLock>][] = [
    ['draft',                  { status: 'draft', lifecycleStatus: 'draft' },                          null],
    ['legacy draft',           { status: 'draft' },                                                    null],
    ['unpublished',            { status: 'draft', lifecycleStatus: 'unpublished' },                    null],
    ['changes requested',      { status: 'pending_review', lifecycleStatus: 'changes_requested' },     null],
    ['published',              { status: 'published', lifecycleStatus: 'published' },                  null],
    ['registration closed',    { status: 'published', lifecycleStatus: 'registration_closed' },        null],
    ['in review (draft only)', { status: 'pending_review', lifecycleStatus: 'pending_review' },        null],
    ['legacy in review',       { status: 'pending_review' },                                           null],
    ['completed',              { status: 'published', lifecycleStatus: 'completed' },                  'completed'],
    ['cancelled',              { status: 'published', lifecycleStatus: 'cancelled' },                  'cancelled'],
    ['closed during review',   { lifecycleStatus: 'cancelled', reviewClosure: { source: 'organizer' } }, 'review_closed'],
    ['deadline-closed review', { lifecycleStatus: 'cancelled', reviewClosure: { source: 'deadline_expired' } }, 'review_closed'],
    ['archived',               { status: 'draft', lifecycleStatus: 'archived' },                       'archived'],
    ['legacy archived',        { status: 'draft', archivedAt: 1_700_000_000_000 },                     'archived'],
  ]
  for (const [name, d, want] of cases) {
    it(`${name} → ${want ?? 'editable'}`, () => expect(contentEditLock(d)).toBe(want))
  }
  it('completed / cancelled keep status "published" — the legacy status alone is NOT the rule', () => {
    expect(contentEditLock({ status: 'published', lifecycleStatus: 'completed' })).not.toBeNull()
  })
  it('a deleted draft is not decided here (no document ⇒ 404 upstream)', () => expect(contentEditLock(null)).toBeNull())
  it('every lock has an organizer-facing explanation', () => {
    for (const l of ['review_closed', 'archived', 'completed', 'cancelled'] as const) expect(editLockMessage(l).length).toBeGreaterThan(20)
  })
})

describe('changedContentFields — what a locked event refuses', () => {
  const current = { currentStep: 2, eventDetails: { info: { name: 'A', tagline: 'b' }, seo: { urlSlug: 's' } }, pricing: { passes: [] } }
  it('an unchanged re-send (any key order) is not a change', () => {
    expect(changedContentFields({ eventDetails: { seo: { urlSlug: 's' }, info: { tagline: 'b', name: 'A' } } }, current)).toEqual([])
  })
  it('navigation and licence selection are not content', () => {
    expect(changedContentFields({ currentStep: 5, completedValues: [], licenseTier: 'x', registrationCapacity: 10, serviceSelection: null }, current)).toEqual([])
    expect(DRAFT_CONTENT_FIELDS).not.toContain('currentStep')
  })
  it('a real content change is reported by field', () => {
    expect(changedContentFields({ eventDetails: { info: { name: 'B' } }, pricing: { passes: [] } }, current)).toEqual(['eventDetails'])
  })
  it('canonicalJson ignores key order and undefined', () => {
    expect(canonicalJson({ a: 1, b: { d: undefined, c: [1, { y: 1, x: 2 }] } })).toBe(canonicalJson({ b: { c: [1, { x: 2, y: 1 }] }, a: 1 }))
  })
})

describe('draft version token', () => {
  it('reads Timestamps and serialised millis alike', () => {
    expect(draftVersionOf({ updatedAt: { toMillis: () => 1234 } })).toBe(1234)
    expect(draftVersionOf({ updatedAt: 99 })).toBe(99)
    expect(draftVersionOf({})).toBeNull()
  })
  it('a client version must be a non-negative integer, else no check is requested', () => {
    expect(parseDraftVersion('1700000000123')).toBe(1700000000123)
    expect(parseDraftVersion(5)).toBe(5)
    for (const bad of ['', 'abc', '-1', '1.5', null, undefined, {}]) expect(parseDraftVersion(bad)).toBeNull()
  })
})

// ═══ 2 · The draft eventDetails guard ══════════════════════════════════════════

describe('guardDraftEventDetails — preservation', () => {
  const stored = (): Rec => ({
    info: { name: 'Event' }, sponsorOwnership: 'canonical',
    sponsors: [sponsor('s1', 'One'), sponsor('s2', 'Two')],
    faq: [{ q: 'Parking?', a: 'Yes' }], someServerKey: { keep: true },
    typeDetails: { speakers: [{ id: 'p1', name: 'Pat', bio: 'long bio', libraryId: 'lib_p1' }], sponsors: [], tracks: [], hallLayout: 'A', extraTypeKey: 7 },
  })

  it('a stale tab that never loaded the ownership marker cannot drop it', () => {
    const r = guardDraftEventDetails({ info: { name: 'Event 2' }, sponsors: [] }, stored(), { typeChanged: false })
    expect(r.ok && r.eventDetails.sponsorOwnership).toBe('canonical')
  })
  it('an EXPLICIT attempt to clear ownership (null / another value) is ignored once it is stored', () => {
    for (const v of [null, 'legacy', '', false]) {
      const r = guardDraftEventDetails({ sponsorOwnership: v, sponsors: [] }, stored(), { typeChanged: false })
      expect(r.ok && r.eventDetails.sponsorOwnership, String(v)).toBe('canonical')
    }
  })
  it('ownership is one-way, and the only value a save may introduce is "canonical"', () => {
    const notOwned = { ...stored() }; delete notOwned.sponsorOwnership
    const bogus = guardDraftEventDetails({ sponsorOwnership: 'legacy' }, notOwned, { typeChanged: false })
    expect(bogus.ok && 'sponsorOwnership' in bogus.eventDetails).toBe(false)
    const take = guardDraftEventDetails({ sponsorOwnership: 'canonical', sponsors: [] }, notOwned, { typeChanged: false })
    expect(take.ok && take.eventDetails.sponsorOwnership).toBe('canonical')
  })
  it('keys the writer did not send keep their stored value (faq, unknown server keys, sponsors)', () => {
    const r = guardDraftEventDetails({ info: { name: 'Renamed' } }, stored(), { typeChanged: false })
    if (!r.ok) throw new Error(r.error)
    expect(r.eventDetails.info).toEqual({ name: 'Renamed' })
    expect(r.eventDetails.faq).toEqual(stored().faq)
    expect(r.eventDetails.someServerKey).toEqual({ keep: true })
    expect(r.eventDetails.sponsors).toEqual(stored().sponsors)
  })
  it('an EXPLICIT empty list deletes (omission never does), and ownership stays', () => {
    const r = guardDraftEventDetails({ sponsors: [] }, stored(), { typeChanged: false })
    expect(r.ok && r.eventDetails.sponsors).toEqual([])
    expect(r.ok && r.eventDetails.sponsorOwnership).toBe('canonical')
  })
  it('a sponsor submitted without description / libraryId keeps them (merged by id)', () => {
    const r = guardDraftEventDetails({ sponsors: [{ id: 's1', name: 'One (renamed)', logoUrl: '', website: 'https://one.example', tier: 'silver', order: 0 }] }, stored(), { typeChanged: false })
    if (!r.ok) throw new Error(r.error)
    const s1 = (r.eventDetails.sponsors as Rec[])[0]
    expect(s1).toMatchObject({ name: 'One (renamed)', website: 'https://one.example', tier: 'silver', description: 'One story', libraryId: 'lib_s1', displayOrder: 3 })
    expect((r.eventDetails.sponsors as Rec[]).map(s => s.id)).toEqual(['s1'])   // s2 removed explicitly, not resurrected
  })
  it('type-specific fields: absent keys are carried, people keep fields the editor does not carry', () => {
    const r = guardDraftEventDetails({ typeDetails: { speakers: [{ id: 'p1', name: 'Pat Renamed' }], tracks: [] } }, stored(), { typeChanged: false })
    if (!r.ok) throw new Error(r.error)
    const td = r.eventDetails.typeDetails as Rec
    expect(td.hallLayout).toBe('A')
    expect(td.extraTypeKey).toBe(7)
    expect((td.speakers as Rec[])[0]).toEqual({ id: 'p1', name: 'Pat Renamed', bio: 'long bio', libraryId: 'lib_p1' })
  })
  it('a type change does NOT carry the old type’s fields into the new one', () => {
    const r = guardDraftEventDetails({ typeDetails: { judges: [] } }, stored(), { typeChanged: true })
    expect(r.ok && r.eventDetails.typeDetails).toEqual({ judges: [] })
  })
  it('an explicit null typeDetails is respected', () => {
    const r = guardDraftEventDetails({ typeDetails: null }, stored(), { typeChanged: false })
    expect(r.ok && r.eventDetails.typeDetails).toBeNull()
  })
  it('never mutates its inputs', () => {
    const s = stored(), inc = { sponsors: [{ id: 's1', name: 'X' }] }
    const before = clone({ s, inc })
    guardDraftEventDetails(inc, s, { typeChanged: false })
    expect({ s, inc }).toEqual(before)
  })
})

describe('guardDraftEventDetails — server-side sponsor validation', () => {
  const cur = { sponsors: [sponsor('s1', 'One'), { id: 'h1', name: '' }], typeDetails: { sponsors: [null, { logoUrl: 'x' }] } }
  const bad = (sponsors: unknown) => guardDraftEventDetails({ sponsors }, cur, { typeChanged: false })
  it('refuses a list that is not a list', () => expect(bad('x')).toMatchObject({ ok: false, field: 'eventDetails.sponsors' }))
  it('refuses a new unnamed sponsor', () => expect(bad([{ id: 'n', name: '  ' }])).toMatchObject({ ok: false, error: 'Every sponsor needs a name.' }))
  it('refuses a duplicated id', () => expect(bad([sponsor('a', 'A'), sponsor('a', 'B')])).toMatchObject({ ok: false, error: 'The same sponsor appears twice.' }))
  it('refuses an over-long name and an invalid id', () => {
    expect(bad([{ id: 'a', name: 'x'.repeat(201) }]).ok).toBe(false)
    expect(bad([{ id: 42, name: 'A' }]).ok).toBe(false)
  })
  it(`refuses more than ${MAX_SPONSORS} sponsors`, () => {
    expect(bad(Array.from({ length: MAX_SPONSORS + 1 }, (_, i) => sponsor(`x${i}`, `S${i}`))).ok).toBe(false)
  })
  it('accepts records carried back UNCHANGED (hidden canonical and legacy entries the editors cannot show)', () => {
    const r = bad([sponsor('s1', 'One'), { name: '', id: 'h1' }, null, { logoUrl: 'x' }])
    expect(r.ok).toBe(true)
  })
  it('a stored list saved before these rules stays saveable', () => {
    const legacyBad = { sponsors: [{ id: 'a', name: 'x'.repeat(300) }, { id: 'a', name: 'dup' }] }
    expect(sponsorListProblem(legacyBad.sponsors, [legacyBad.sponsors])).toBeNull()
  })
})

describe('the wizard sponsor edit and the server guard agree (legacy-only event, first edit)', () => {
  it('editing a legacy-only event writes canonical with ownership, keeps description/libraryId, deletes nothing else', () => {
    const stored: Rec = { sponsors: [], typeDetails: { sponsors: [sponsor('l1', 'Legacy One'), sponsor('l2', 'Legacy Two')] } }
    const shown = resolveSponsors(stored).sponsors
    const edit = applySponsorListEdit(stored, shown.filter(s => s.id !== 'l2'))       // the wizard removes l2
    const r = guardDraftEventDetails({ ...stored, ...edit }, stored, { typeChanged: false })
    if (!r.ok) throw new Error(r.error)
    expect(r.eventDetails.sponsorOwnership).toBe('canonical')
    expect(r.eventDetails.sponsors).toEqual([sponsor('l1', 'Legacy One')])
    expect((r.eventDetails.typeDetails as Rec).sponsors).toEqual((stored.typeDetails as Rec).sponsors)   // legacy never deleted
    expect(resolveSponsors(r.eventDetails).sponsors.map(s => s.id)).toEqual(['l1'])
  })
})

// ═══ 3 · Save Changes edit history ═════════════════════════════════════════════

const liveDoc = (details: Rec = {}): Rec => ({
  eventType: 'awards', eventSubtype: null, pricing: { eventType: 'free', passes: [{ id: 'p1', name: 'Entry', type: 'free', price: 0, quantity: 100 }] },
  registrationForm: { fields: [{ id: 'f1', label: 'Name' }] }, accessControl: null,
  eventDetails: {
    info: { name: 'Awards Night', tagline: 'Old' },
    schedule: { startDate: '2099-03-01', startTime: '18:00', endDate: '2099-03-01', endTime: '22:00', timezone: 'Asia/Kolkata' },
    venue: { type: 'physical', physical: { name: 'Hall A', city: 'Chennai', addressLine1: '1 Road' }, online: {} },
    organizer: { name: 'Org', email: 'o@example.invalid' }, seo: { urlSlug: 'awards-night', metaTitle: '' },
    sponsorOwnership: 'canonical', sponsors: [sponsor('s1', 'One'), sponsor('s2', 'Two')],
    typeDetails: { judges: [{ id: 'j1', name: 'Judge One' }], categories: [] },
    ...details,
  },
})
const withDetails = (base: Rec, patch: Rec): Rec => ({ ...base, eventDetails: { ...(base.eventDetails as Rec), ...patch } })

describe('describeLiveContentChange — the Settings vocabulary, plus event-specific sections', () => {
  it('records a sponsor change with full before/after records', () => {
    const live = liveDoc()
    const next = withDetails(live, { sponsors: [sponsor('s1', 'One')] })
    const c = describeLiveContentChange(live, { eventDetails: next.eventDetails })
    expect(c.changedFields).toEqual(['sponsors'])
    expect((c.before.sponsors as Rec[]).map(s => s.id)).toEqual(['s1', 's2'])
    expect((c.after.sponsors as Rec[]).map(s => s.id)).toEqual(['s1'])
    expect(c.contentSections).toContain('eventDetails.sponsors')
    expect(c.contentSections).not.toContain('eventDetails.sponsorOwnership')
  })
  it('ROLLBACK COMPATIBLE: replaying `before` through the Settings mapper restores the sponsors exactly', () => {
    const live = liveDoc()
    const after = withDetails(live, { sponsors: [sponsor('s1', 'One (renamed)')] })
    const c = describeLiveContentChange(live, { eventDetails: after.eventDetails })
    expect(findForbiddenEditKeys(Object.keys(c.before))).toEqual([])
    const built = buildEventEditUpdate(c.before as never, after, {})
    const restored = applyFieldPaths(after, built.updates)
    expect((restored.eventDetails as Rec).sponsors).toEqual((live.eventDetails as Rec).sponsors)
  })
  it('a schedule / venue change is the attendee-notification signal; a cosmetic one is not', () => {
    const live = liveDoc()
    const moved = describeLiveContentChange(live, { eventDetails: (withDetails(live, { schedule: { ...((live.eventDetails as Rec).schedule as Rec), startDate: '2099-03-02', endDate: '2099-03-02' } })).eventDetails })
    expect(moved.impactfulFields).toEqual(['startDate', 'endDate'])
    expect(requiresAttendeeNotification(moved.changedFields)).toBe(true)
    const cosmetic = describeLiveContentChange(live, { eventDetails: (withDetails(live, { info: { name: 'Awards Night', tagline: 'New' } })).eventDetails })
    expect(cosmetic.changedFields).toEqual(['tagline'])
    expect(cosmetic.impactfulFields).toEqual([])
    expect(requiresAttendeeNotification(cosmetic.changedFields)).toBe(false)
  })
  it('event-specific fields are recorded as sections with their before/after values', () => {
    const live = liveDoc()
    const td = { judges: [{ id: 'j1', name: 'Judge One' }, { id: 'j2', name: 'Judge Two' }], categories: [] }
    const c = describeLiveContentChange(live, { eventDetails: withDetails(live, { typeDetails: td }).eventDetails })
    expect(c.changedFields).toEqual([])
    expect(c.contentSections).toEqual(['eventDetails.typeDetails.judges'])
    expect((c.sectionValues?.after['eventDetails.typeDetails.judges'] as Rec[]).length).toBe(2)
    expect(isEmptyChange(c)).toBe(false)
  })
  it('form, access and non-commercial pass changes are recorded as sections', () => {
    const live = liveDoc()
    const c = describeLiveContentChange(live, {
      eventDetails: live.eventDetails, registrationForm: { fields: [{ id: 'f1', label: 'Full name' }] }, accessControl: null,
      pricing: { ...(live.pricing as Rec), passes: [{ id: 'p1', name: 'Entry', type: 'free', price: 0, quantity: 150 }] },
    })
    expect(c.contentSections).toEqual(['pricing.passes', 'registrationForm'])
  })
  it('a copy that changes nothing records nothing (no duplicate entries on a repeated click)', () => {
    const live = liveDoc()
    expect(isEmptyChange(describeLiveContentChange(live, { eventDetails: clone(live.eventDetails), pricing: clone(live.pricing), registrationForm: clone(live.registrationForm), accessControl: null }))).toBe(true)
  })
  it('a list the event never had is recorded as [] (never undefined) — Firestore-safe, and rollback removes the addition', () => {
    const live = withDetails(liveDoc(), { sponsors: [], sponsorOwnership: undefined })
    delete (live.eventDetails as Rec).sponsors
    const c = describeLiveContentChange(live, { eventDetails: withDetails(live, { sponsors: [sponsor('n1', 'New')] }).eventDetails })
    expect(c.before.sponsors).toEqual([])
    expect(canonicalJson(c).includes('undefined')).toBe(false)
  })
  it('the live fee model is never a Save Changes change', () => {
    const live = { ...liveDoc(), pricing: { ...(liveDoc().pricing as Rec), feeModel: 'organizer_absorbs' } }
    expect(describeLiveContentChange(live, { pricing: live.pricing }).changedFields).not.toContain('feeModel')
  })
  it('large type-specific values are not stored on the record (sections still listed)', () => {
    const live = liveDoc()
    const big = { judges: Array.from({ length: 400 }, (_, i) => ({ id: `j${i}`, name: `Judge ${i}`, bio: 'x'.repeat(200) })), categories: [] }
    const c = describeLiveContentChange(live, { eventDetails: withDetails(live, { typeDetails: big }).eventDetails })
    expect(canonicalJson(big).length).toBeGreaterThan(SECTION_VALUES_MAX_BYTES)
    expect(c.sectionValues).toBeNull()
    expect(c.contentSections).toContain('eventDetails.typeDetails.judges')
  })
})

// ═══ 4 · Deep links ════════════════════════════════════════════════════════════

describe('wizard deep links', () => {
  beforeEach(() => {
    const mem = new Map<string, string>()
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) }, removeItem: (k: string) => { mem.delete(k) } })
  })
  it('builds the editor path with the draft id preserved, and ignores an unknown section', () => {
    expect(eventEditorPath('d_1')).toBe('/dashboard/events/new/visibility?draftId=d_1')
    expect(eventEditorPath('d_1', 'schedule')).toBe('/dashboard/events/new/visibility?draftId=d_1&section=schedule')
    expect(eventEditorPath('d 1', 'bogus' as EditorSection)).toBe('/dashboard/events/new/visibility?draftId=d%201')
  })
  it('reads the section from the relay URL; anything unknown is no section', () => {
    expect(editorSectionFromParams(new URLSearchParams('draftId=a&section=venue'))).toBe('venue')
    expect(editorSectionFromParams(new URLSearchParams('draftId=a&section=__proto__'))).toBeNull()
    expect(editorSectionFromParams(new URLSearchParams('draftId=a'))).toBeNull()
  })
  const at = (s: EditorSection | null, flow: 'standard' | 'fundraising' | 'campaign', hasTypeTab = true) => resolveEditorSection(s, flow, { hasTypeTab })
  it('opens each named section on its step (standard flow)', () => {
    expect(at('visibility', 'standard')).toEqual({ stepIndex: 1, tab: null })
    expect(at('passes', 'standard')).toEqual({ stepIndex: 3, tab: null })
    expect(at('registration-form', 'standard')).toEqual({ stepIndex: 4, tab: null })
    expect(at('details', 'standard')).toEqual({ stepIndex: 5, tab: 'details' })
    expect(at('schedule', 'standard')).toEqual({ stepIndex: 5, tab: 'venue' })
    expect(at('venue', 'standard')).toEqual({ stepIndex: 5, tab: 'venue' })
    expect(at('event-specific', 'standard')).toEqual({ stepIndex: 5, tab: 'type' })
    expect(at('review', 'standard')).toEqual({ stepIndex: 6, tab: null })
  })
  it('resolves by NAME against the draft’s own flow (fundraising inserts a step)', () => {
    expect(at('fundraising', 'fundraising')).toEqual({ stepIndex: 6, tab: null })
    expect(at('review', 'fundraising')).toEqual({ stepIndex: 7, tab: null })
  })
  it('falls back safely: a step the flow lacks ⇒ the usual resume; a missing type tab ⇒ the first Details tab', () => {
    expect(at('fundraising', 'standard')).toBeNull()
    expect(at('passes', 'campaign')).toBeNull()
    expect(at(null, 'standard')).toBeNull()
    expect(at('event-specific', 'standard', false)).toEqual({ stepIndex: 5, tab: 'details' })
  })
  it('custom events have no type tab; conference / awards do', () => {
    expect(getTab6Config('custom', null)).toBeNull()
    expect(getTab6Config('awards', null)).not.toBeNull()
    expect(flowForType({ eventType: 'fundraising', campaignType: 'event_plus_donation' })).toBe('fundraising')
  })
  it('the hand-off is for ONE draft, consumed once, and expires', () => {
    saveEditorSection('d1', 'schedule', 1_000)
    expect(takeEditorSection('other', 1_000)).toBeNull()
    expect(takeEditorSection('d1', 1_000)).toBe('schedule')
    expect(takeEditorSection('d1', 1_000)).toBeNull()
    saveEditorSection('d1', 'venue', 0)
    expect(takeEditorSection('d1', 11 * 60 * 1000)).toBeNull()
  })
  it('every section names a real step of the standard or fundraising flow', () => {
    for (const s of Object.keys(EDITOR_SECTIONS) as EditorSection[]) {
      expect(at(s, 'standard') ?? at(s, 'fundraising'), s).not.toBeNull()
    }
  })
  it('the relay stores the section and the wizard consumes it before the usual resume (wallet hand-off still first)', () => {
    const relay = readFileSync(resolve(process.cwd(), 'app/(dashboard)/dashboard/events/new/visibility/page.tsx'), 'utf8')
    expect(relay).toContain('saveEditorSection(draftId, editorSectionFromParams(searchParams))')
    const wizard = readFileSync(resolve(process.cwd(), 'app/(dashboard)/dashboard/events/new/page.tsx'), 'utf8')
    const i = wizard.indexOf(': walletIntent ? indexOfStep(draftFlow, \'license\')')
    expect(i).toBeGreaterThan(0)
    expect(wizard.indexOf(': deepLink ? deepLink.stepIndex')).toBeGreaterThan(i)
    expect(wizard.indexOf(': changesRequested ? indexOfStep(draftFlow, \'review\')')).toBeGreaterThan(wizard.indexOf(': deepLink ? deepLink.stepIndex'))
  })
})

// ═══ 5 · Every event type survives a wizard save and a Save Changes copy ══════

const TYPES: { label: string; eventType: string; eventSubtype: string | null; campaignType?: string; fill?: Rec }[] = [
  { label: 'Conference',       eventType: 'conference', eventSubtype: 'business', fill: { tracks: [{ id: 't1', name: 'Main' }], speakers: [{ id: 'sp1', name: 'Speaker', bio: 'b', libraryId: 'lib_sp1' }] } },
  { label: 'Rotary',           eventType: 'conference', eventSubtype: 'rotary',   fill: { hallLayout: 'Hall B' } },
  { label: 'Corporate',        eventType: 'conference', eventSubtype: 'corporate', fill: { hallLayout: 'Atrium' } },
  { label: 'Workshop',         eventType: 'workshop',   eventSubtype: null },
  { label: 'Cultural',         eventType: 'cultural',   eventSubtype: null },
  { label: 'Awards',           eventType: 'awards',     eventSubtype: null, fill: { judges: [{ id: 'j1', name: 'Judge', bio: 'kept' }] } },
  { label: 'Corporate meetup', eventType: 'meetup',     eventSubtype: 'corporate' },
  { label: 'Sports',           eventType: 'sports',     eventSubtype: 'cycling' },
  { label: 'Marathon',         eventType: 'sports',     eventSubtype: 'marathon', fill: { requireWaiver: true, waiverText: 'I accept the race waiver.', raceCategories: [{ id: 'c1', name: '10K' }] } },
  { label: 'Exhibition',       eventType: 'exhibition', eventSubtype: null },
  { label: 'Fundraising',      eventType: 'fundraising', eventSubtype: null, campaignType: 'event_plus_donation' },
  { label: 'Custom',           eventType: 'custom',     eventSubtype: null },
]

describe('every event type — wizard save and Save Changes preserve type-specific data, sponsors and ownership', () => {
  for (const t of TYPES) {
    it(t.label, () => {
      const tab = getTab6Config(t.eventType, t.eventSubtype)
      const typeDetails = tab ? { ...(makeBlankTypeDetails(tab.sectionType) as unknown as Rec), ...(t.fill ?? {}) } : null
      // As a wizard-built event is stored (its normaliser's defaults included) + data only other writers add.
      const storedDetails: Rec = { ...(normalizeEventDetailsDraft({
        info: { name: `${t.label} Event`, tagline: '', shortDesc: 'x', fullDesc: 'y' },
        schedule: { startDate: '2099-05-01', startTime: '09:00', endDate: '2099-05-01', endTime: '17:00', timezone: 'Asia/Kolkata' },
        venue: { type: 'physical', physical: { name: 'Venue', city: 'Pune', addressLine1: 'Road 1' }, online: {} },
        organizer: { name: 'Org', email: 'o@example.invalid' }, seo: { urlSlug: `${t.eventType}-x` },
        sponsorOwnership: 'canonical', sponsors: [sponsor('s1', 'Sponsor One')],
        faq: [{ q: 'Q', a: 'A' }], typeDetails,
      }) as unknown as Rec), serverAddedKey: { kept: true } }
      const pricing = { eventType: 'free', currency: 'INR', passes: [{ id: 'p1', name: 'General', type: 'free', price: 0, quantity: 50 }] }
      const draft: Rec = { eventType: t.eventType, eventSubtype: t.eventSubtype, campaignType: t.campaignType ?? null, status: 'published', lifecycleStatus: 'published', pricing, registrationForm: { fields: [] }, accessControl: null, eventDetails: storedDetails, linkedCampaign: t.campaignType ? { goal: 1000 } : null }

      // The wizard re-saves the Details step after a rename (its normaliser rebuilds the object).
      const wizardForm = normalizeEventDetailsDraft(clone(storedDetails)) as unknown as Rec
      const incoming = { ...wizardForm, info: { ...(wizardForm.info as Rec), name: `${t.label} Event (edited)` } }
      const guarded = guardDraftEventDetails(incoming, storedDetails, { typeChanged: false })
      if (!guarded.ok) throw new Error(guarded.error)
      const saved = guarded.eventDetails
      expect(saved.sponsorOwnership).toBe('canonical')
      expect(saved.sponsors).toEqual(storedDetails.sponsors)                    // description + libraryId intact
      expect(saved.faq).toEqual([{ q: 'Q', a: 'A' }])                          // the normaliser now carries it
      expect(saved.serverAddedKey).toEqual({ kept: true })                       // the server guard carries it
      if (typeDetails) for (const [k, v] of Object.entries(typeDetails)) expect((saved.typeDetails as Rec)[k], `${t.label}.${k}`).toEqual(v)
      else expect(saved.typeDetails).toBeNull()

      // Published Save Changes copies it to the live page and records exactly the rename.
      const live: Rec = { ...clone(draft), uid: 'org', draftId: 'd1' }
      const sync = buildLiveContentSync({ ...draft, eventDetails: saved }, live, `${t.eventType}-x`, {})
      if (!sync.ok) throw new Error(sync.message)
      const liveAfter = sync.update.eventDetails as Rec
      expect(liveAfter.sponsorOwnership).toBe('canonical')
      expect(resolveSponsors(liveAfter).sponsors.map(s => s.id)).toEqual(['s1'])
      if (typeDetails) for (const [k, v] of Object.entries(typeDetails)) expect((liveAfter.typeDetails as Rec)[k], `live ${t.label}.${k}`).toEqual(v)
      expect((sync.update.pricing as Rec).passes).toEqual(pricing.passes)
      const c = describeLiveContentChange(live, sync.update as unknown as Rec)
      expect(c.changedFields).toEqual(['name'])
      expect(c.impactfulFields).toEqual([])
    })
  }
  it('the marathon waiver keeps its wording (switching it on with no wording is still refused)', () => {
    const tab = getTab6Config('sports', 'marathon')!
    const td = { ...(makeBlankTypeDetails(tab.sectionType) as unknown as Rec), requireWaiver: true, waiverText: '' }
    const base = { eventType: 'sports', eventSubtype: 'marathon', pricing: { eventType: 'free', passes: [] }, eventDetails: { info: { name: 'Run' }, typeDetails: { ...td, requireWaiver: false } } }
    const sync = buildLiveContentSync({ ...base, eventDetails: { ...base.eventDetails, typeDetails: td } }, base, 'run', {})
    expect(sync.ok).toBe(false)
  })
})
