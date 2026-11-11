// RD-PEOPLE-01 Phase 1 — shared sponsor + role-aware people resolvers (lib/events/eventPeople.ts).
//
// Two kinds of test:
//   • RULES — what the resolvers promise (canonical/legacy sponsors, roles kept apart, no mutation…).
//   • PARITY — the resolver's two "view" functions reproduce, entry for entry, what the CURRENT
//     public page mapping (buildEventPageProps → props.speakers / props.sponsors) and SEO
//     (eventPerformers) produce today. Phase 1 changes no reader; these tests are what will let
//     later phases switch a reader over without changing what attendees or search engines see.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import {
  resolveSponsors, extractSponsors, resolveEventPeople, featuredPeopleRole,
  publicSpeakerSection, seoPerformers, findCrossRoleIdCollisions, PEOPLE_ROLE_FIELD,
} from '@/lib/events/eventPeople'
import { buildEventPageProps } from '@/lib/events/eventPageProps'
import { eventPerformers } from '@/lib/events/eventJsonLd'
import { getTab6Config, makeBlankTypeDetails } from '@/components/wizard/eventDetailsConfig'
import type { EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'

// ─── Fixtures ─────────────────────────────────────────────────────────────────

type Rec = Record<string, unknown>
const person = (id: string, name: string, order: number, extra: Rec = {}) =>
  ({ id, name, title: `${name} title`, company: 'Co', bio: 'b', photoUrl: '', order, ...extra })
const sponsor = (id: string, name: string, order: number, extra: Rec = {}) =>
  ({ id, name, logoUrl: `https://cdn.example/${id}.png`, website: '', tier: 'gold', order, ...extra })

/** Event details for a type, starting from the wizard's own blank typeDetails for that type. */
function detailsFor(eventType: string, eventSubtype: string | null, typeDetails: Rec = {}, extra: Rec = {}): Rec {
  const cfg = getTab6Config(eventType, eventSubtype)
  const blank = cfg ? makeBlankTypeDetails(cfg.sectionType) as unknown as Rec : null
  return {
    info: { name: 'E' }, schedule: { startDate: '2099-01-01', timezone: 'Asia/Kolkata' }, venue: { type: 'physical' },
    typeDetails: blank === null && Object.keys(typeDetails).length === 0 ? null : { ...(blank ?? {}), ...typeDetails },
    ...extra,
  }
}

/** The CURRENT public-page mapping, run on the same details (the reader Phase 1 must not change). */
function currentPage(eventType: string, eventSubtype: string | null, eventDetails: Rec) {
  const event = { slug: 's', uid: 'u', draftId: 'd', eventType, eventSubtype, lifecycleStatus: 'published',
    pricing: { eventType: 'free', passes: [] }, eventDetails } as never
  const data = { counter: null, linkedCampaign: null, exhibitorDirectory: [] } as never
  const { props } = buildEventPageProps('s', event, data)
  return props as unknown as { speakers: Rec[]; sponsors: Rec[] }
}

const ids = (list: { id?: unknown }[]) => list.map(x => x.id)
const deepFreeze = <T>(o: T): T => {
  if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o) }
  return o
}

// Every supported type / subtype the audit names, with the people its details store.
const TYPE_CASES = [
  { label: 'Conference / Rotary',    type: 'conference', sub: 'rotary',    role: 'speaker',      td: { speakers: [person('s1', 'Asha', 1), person('s2', 'Ravi', 0)] } },
  { label: 'Conference / Corporate', type: 'conference', sub: 'corporate', role: 'speaker',      td: { speakers: [person('s1', 'Mei', 0)] } },
  { label: 'Corporate meetup',       type: 'meetup',     sub: 'corporate', role: 'guestSpeaker', td: { guestSpeakers: ['Dr. A. Rao', '  ', 'K. Iyer'] } },
  { label: 'Workshop',               type: 'workshop',   sub: 'workshop',  role: 'trainer',      td: { trainers: [person('t1', 'Nila', 0)] } },
  { label: 'Cultural',               type: 'cultural',   sub: null,        role: 'artist',       td: { artists: [person('a1', 'Band', 2), person('a2', 'Solo', 1)] } },
  { label: 'Awards',                 type: 'awards',     sub: null,        role: 'judge',        td: { judges: [person('j1', 'Justice', 0)] } },
  { label: 'Sports / Marathon',      type: 'sports',     sub: 'running',   role: null,           td: {} },
  { label: 'Sports / Marathon alias',type: 'sports',     sub: 'marathon',  role: null,           td: {} },
  { label: 'Exhibition',             type: 'exhibition', sub: 'trade_show',role: null,           td: {} },
  { label: 'Fundraising',            type: 'fundraising',sub: null,        role: null,           td: {} },
  { label: 'Custom',                 type: 'custom',     sub: null,        role: null,           td: {} },
  { label: 'Unknown type (fallback)',type: 'mystery',    sub: null,        role: null,           td: {} },
] as const

// ═══ 1 · Sponsors ═════════════════════════════════════════════════════════════

describe('resolveSponsors — eventDetails.sponsors is canonical', () => {
  it('uses a non-empty canonical list, ordered, and reports the source', () => {
    const r = resolveSponsors({ sponsors: [sponsor('b', 'Beta', 2), sponsor('a', 'Alpha', 1)] })
    expect(r.source).toBe('canonical')
    expect(ids(r.sponsors)).toEqual(['a', 'b'])
  })

  it('falls back to legacy typeDetails.sponsors when the canonical list is absent or empty', () => {
    const legacy = { typeDetails: { sponsors: [sponsor('l1', 'Legacy', 0)] } }
    for (const canonical of [undefined, null, []]) {
      const r = resolveSponsors({ ...legacy, sponsors: canonical })
      expect(r.source, String(canonical)).toBe('legacy')
      expect(ids(r.sponsors)).toEqual(['l1'])
    }
  })

  it('never concatenates: with both populated, ONLY the canonical list is returned', () => {
    const r = resolveSponsors({ sponsors: [sponsor('c1', 'Canon', 0)], typeDetails: { sponsors: [sponsor('l1', 'Legacy', 0)] } })
    expect(r.source).toBe('canonical')
    expect(ids(r.sponsors)).toEqual(['c1'])
  })

  it('a canonical list that exists but has no named entry does NOT resurrect legacy data (matches the page)', () => {
    const r = resolveSponsors({ sponsors: [{ id: 'x', name: '  ' }], typeDetails: { sponsors: [sponsor('l1', 'Legacy', 0)] } })
    expect(r).toEqual({ sponsors: [], source: 'canonical' })
  })

  it('missing, null and malformed values never throw', () => {
    for (const ed of [undefined, null, 'x', 42, [], {}, { sponsors: {} }, { sponsors: 'x' }, { typeDetails: 'x' },
      { typeDetails: { sponsors: { a: 1 } } }, { typeDetails: null }]) {
      expect(() => resolveSponsors(ed), JSON.stringify(ed)).not.toThrow()
      expect(resolveSponsors(ed)).toEqual({ sponsors: [], source: 'none' })
    }
  })

  it('drops null, non-object and nameless entries; keeps every stored field and id', () => {
    const rich = sponsor('k', 'Keep', 0, { description: 'd', displayOrder: 3, libraryId: 'lib1' })
    const r = resolveSponsors({ sponsors: [null, 'str', 7, { id: 'n' }, { id: 'nn', name: 5 }, rich] })
    expect(r.sponsors).toEqual([rich])
  })

  it('extractSponsors is the list alone', () => {
    expect(extractSponsors({ sponsors: [sponsor('a', 'A', 0)] })).toEqual([sponsor('a', 'A', 0)])
  })
})

// ═══ 2 · People — roles stay apart ════════════════════════════════════════════

describe('resolveEventPeople — one list per role', () => {
  it('returns typed role lists and never a generic people array', () => {
    const p = resolveEventPeople({ typeDetails: {
      speakers: [person('s', 'S', 0)], trainers: [person('t', 'T', 0)], artists: [person('a', 'A', 0)],
      judges: [person('j', 'J', 0)], guestSpeakers: ['G'],
    } })
    expect(Object.keys(p).sort()).toEqual(['artists', 'guestSpeakers', 'judges', 'speakers', 'trainers'])
    expect(ids(p.speakers)).toEqual(['s'])
    expect(ids(p.trainers)).toEqual(['t'])
    expect(ids(p.artists)).toEqual(['a'])
    expect(ids(p.judges)).toEqual(['j'])
    expect(p.guestSpeakers).toEqual(['G'])
  })

  it('judges are never returned as speakers', () => {
    const p = resolveEventPeople({ typeDetails: { judges: [person('j', 'Jury', 0)] } })
    expect(p.speakers).toEqual([])
    expect(ids(p.judges)).toEqual(['j'])
  })

  it('guest speakers stay plain strings, exactly as stored; blanks and non-strings are dropped', () => {
    const p = resolveEventPeople({ typeDetails: { guestSpeakers: ['  Dr. Rao ', '', '   ', null, 5, { name: 'x' }, 'Iyer'] } })
    expect(p.guestSpeakers).toEqual(['  Dr. Rao ', 'Iyer'])
  })

  it('conference SESSION speakers are not part of the result (they live in the eventSpeakers collection)', () => {
    const p = resolveEventPeople({ typeDetails: { speakers: [] }, eventSpeakers: [person('x', 'X', 0)], sessionSpeakers: [person('y', 'Y', 0)] })
    expect(Object.values(p).every(list => list.length === 0)).toBe(true)
    const src = readFileSync(resolve(process.cwd(), 'lib/events/eventPeople.ts'), 'utf8')
    expect(src).not.toMatch(/from '@\/lib\/sessions/)
    expect(src).not.toMatch(/from '@\/lib\/firebase/)
    expect(src).not.toMatch(/from 'react'/)
  })

  it('missing, null and malformed values never throw', () => {
    for (const ed of [undefined, null, 'x', {}, { typeDetails: null }, { typeDetails: { speakers: 'x', trainers: {}, judges: [null, 3] } }]) {
      expect(() => resolveEventPeople(ed), JSON.stringify(ed)).not.toThrow()
    }
  })
})

// ═══ 3 · Event types ══════════════════════════════════════════════════════════

describe('featuredPeopleRole — derived from the wizard configuration, per type', () => {
  it.each(TYPE_CASES)('$label → $role', ({ type, sub, role }) => {
    expect(featuredPeopleRole(type, sub)).toBe(role)
  })
  it('handles absent types', () => {
    expect(featuredPeopleRole(null)).toBeNull()
    expect(featuredPeopleRole(undefined, undefined)).toBeNull()
  })
  it('every role the wizard can produce maps to a stored typeDetails field', () => {
    for (const { type, sub, role } of TYPE_CASES) {
      if (!role) continue
      const blank = makeBlankTypeDetails(getTab6Config(type, sub)!.sectionType) as unknown as Rec
      expect(Array.isArray(blank[PEOPLE_ROLE_FIELD[role]]), `${type}/${sub}`).toBe(true)
    }
  })
})

describe.each(TYPE_CASES)('$label — resolver vs the current public page and SEO', ({ type, sub, td }) => {
  const ed = detailsFor(type, sub, td as Rec, { sponsors: [sponsor('c1', 'Canon', 1), sponsor('c0', 'First', 0)] })

  it('public speaker section: same people, same order, as props.speakers today', () => {
    const expectedPeople = (['speakers', 'trainers', 'artists', 'judges'] as const)
      .reduce((n, k) => n + (((td as Rec)[k] as unknown[] | undefined)?.length ?? 0), 0)
    expect(publicSpeakerSection(ed)).toHaveLength(expectedPeople)          // non-vacuous where people exist
    expect(publicSpeakerSection(ed).map(x => x.person)).toEqual(currentPage(type, sub, ed).speakers)
  })

  it('sponsors: same list as props.sponsors today', () => {
    expect(extractSponsors(ed)).toHaveLength(2)
    expect(extractSponsors(ed)).toEqual(currentPage(type, sub, ed).sponsors)
  })

  it('SEO performers: same names, same order, as eventPerformers today (judges excluded)', () => {
    const now = eventPerformers(ed as unknown as EventDetailsDraft)?.map(p => p.name) ?? []
    expect(seoPerformers(ed).slice(0, 30).map(x => x.person.name.replace(/\s+/g, ' ').trim())).toEqual(now)
    expect(seoPerformers(ed).some(x => x.role === 'judge')).toBe(false)
  })
})

// ═══ 4 · Parity on the shapes production actually holds (Phase 0 audit) ══════

describe('production-shaped events (Phase 0, 2026-11-11)', () => {
  it('Rotary: canonical sponsors + typeDetails.speakers + an empty legacy sponsor array', () => {
    const ed = detailsFor('conference', 'rotary', { speakers: [person('s1', 'Asha', 0)], sponsors: [] },
      { sponsors: [sponsor('c1', 'Club', 0)] })
    expect(resolveSponsors(ed).source).toBe('canonical')
    expect(extractSponsors(ed)).toEqual(currentPage('conference', 'rotary', ed).sponsors)
    expect(ids(resolveEventPeople(ed).speakers)).toEqual(['s1'])
  })
  it('Sports / running: canonical sponsors, no people', () => {
    const ed = detailsFor('sports', 'running', {}, { sponsors: [sponsor('c1', 'Shoe Co', 0)] })
    expect(extractSponsors(ed)).toEqual(currentPage('sports', 'running', ed).sponsors)
    expect(publicSpeakerSection(ed)).toEqual([])
  })
  it('Custom: no typeDetails at all', () => {
    const ed = detailsFor('custom', null)
    expect(ed.typeDetails).toBeNull()
    expect(resolveSponsors(ed)).toEqual({ sponsors: [], source: 'none' })
    expect(currentPage('custom', null, ed).sponsors).toEqual([])
  })
})

// ═══ 5 · Views keep roles visible ════════════════════════════════════════════

describe('role-tagged views', () => {
  const ed = { typeDetails: {
    speakers: [person('s', 'S', 3)], trainers: [person('t', 'T', 1)],
    artists: [person('a', 'A', 2)], judges: [person('j', 'J', 0)],
  } }
  it('the public view includes judges — tagged as judges, not as speakers', () => {
    expect(publicSpeakerSection(ed).map(x => `${x.role}:${x.person.id}`)).toEqual(['judge:j', 'trainer:t', 'artist:a', 'speaker:s'])
  })
  it('the SEO view excludes judges', () => {
    expect(seoPerformers(ed).map(x => `${x.role}:${x.person.id}`)).toEqual(['trainer:t', 'artist:a', 'speaker:s'])
  })
  it('ordering rules differ exactly as today: the page coerces numeric strings, SEO treats them as 0', () => {
    const mixed = { typeDetails: { speakers: [person('mid', 'Mid', 5), { ...person('str', 'Str', 0), order: '9' }] } }
    expect(publicSpeakerSection(mixed).map(x => x.person.id)).toEqual(['mid', 'str'])   // '9' → 9 sorts last
    expect(seoPerformers(mixed).map(x => x.person.id)).toEqual(['str', 'mid'])          // '9' → 0 sorts first
    const page = currentPage('conference', null, detailsFor('conference', null, mixed.typeDetails))
    expect(page.speakers.map(s => s.id)).toEqual(['mid', 'str'])
    expect(eventPerformers(detailsFor('conference', null, mixed.typeDetails) as unknown as EventDetailsDraft)?.map(p => p.name)).toEqual(['Str', 'Mid'])
  })
})

// ═══ 6 · No duplicates, no mutation ══════════════════════════════════════════

describe('integrity', () => {
  it('each stored entry appears exactly once in every view (the resolver creates no duplicates)', () => {
    const ed = { typeDetails: { speakers: [person('s1', 'A', 0), person('s2', 'B', 1)], trainers: [person('t1', 'C', 0)] } }
    for (const view of [publicSpeakerSection(ed), seoPerformers(ed)]) {
      expect(new Set(view.map(x => x.person.id)).size).toBe(view.length)
    }
    const p = resolveEventPeople(ed)
    expect(p.speakers.length + p.trainers.length).toBe(3)
  })

  it('flags the copy footprint (same id under two roles) but not two people who merely share a name', () => {
    const copied = { typeDetails: { trainers: [person('t1', 'Nila', 0)], speakers: [person('t1', 'Nila', 0)] } }
    expect(findCrossRoleIdCollisions(copied)).toEqual([{ id: 't1', roles: ['speaker', 'trainer'] }])
    const namesake = { typeDetails: { trainers: [person('t1', 'Nila', 0)], speakers: [person('s9', 'Nila', 0)] } }
    expect(findCrossRoleIdCollisions(namesake)).toEqual([])
  })

  it('never mutates the input, and returned entries are copies', () => {
    const ed = deepFreeze({
      sponsors: [sponsor('b', 'B', 2), sponsor('a', 'A', 1)],
      typeDetails: { speakers: [person('s2', 'Y', 2), person('s1', 'X', 1)], guestSpeakers: ['G'], sponsors: [sponsor('l', 'L', 0)] },
    })
    const before = JSON.stringify(ed)
    const s = extractSponsors(ed); const p = resolveEventPeople(ed); publicSpeakerSection(ed); seoPerformers(ed)
    expect(JSON.stringify(ed)).toBe(before)
    ;(s[0] as unknown as Rec).name = 'changed'
    ;(p.speakers[0] as unknown as Rec).name = 'changed'
    expect(JSON.stringify(ed)).toBe(before)
    expect(Object.isFrozen(s[0])).toBe(false)
  })
})

// ═══ 7 · Known divergence from the current inline readers (documented, not fixed in Phase 1) ═══

describe('malformed data on the public page (Phase 2 intentional fix)', () => {
  // Phase 1 documented that the inline mapping THREW on a null sponsor entry. Phase 2 switched the
  // page to the resolver, so the entry is now skipped (the old behaviour stays pinned by the verbatim
  // reference in tests/unit/eventPeoplePhase2.test.ts).
  it('a null sponsor entry is skipped and the page still renders its other sponsors', () => {
    const ed = detailsFor('conference', 'rotary', {}, { sponsors: [null, sponsor('a', 'A', 0)] })
    expect(() => currentPage('conference', 'rotary', ed)).not.toThrow()
    expect(ids(currentPage('conference', 'rotary', ed).sponsors)).toEqual(['a'])
    expect(ids(extractSponsors(ed))).toEqual(['a'])
  })
})
