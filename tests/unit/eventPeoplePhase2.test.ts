// RD-PEOPLE-01 Phase 2 — every sponsor / people READER now consumes lib/events/eventPeople.ts.
//
// BEFORE vs AFTER: each `old*` function below is a VERBATIM copy of the pre-Phase-2 inline reader
// (from the release snapshot), kept here as the reference. For every supported event type the test
// runs old and new on the same event and requires them to be EQUAL — except for the intentional,
// approved changes, which are asserted explicitly:
//   1. Organizer API + Settings: sponsors come from the canonical list (legacy fallback); speakers
//      are role-strict (no trainers / artists shown as speakers).
//   2. Wizard preview: shows the canonical sponsors and the type's featured people (awards → judges).
//   3. Print assets: the sponsor logo comes from the canonical list (legacy fallback).
//   4. Awards public page: the jury is the judges list only.
//   5. A null / malformed sponsor entry is skipped instead of failing the page.
// The public page props (speakers / sponsors) and SEO performers are UNCHANGED for every type.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement, type ReactNode } from 'react'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('next/navigation', () => ({ usePathname: () => '/events/x', useRouter: () => ({ push: () => {} }) }))
vi.mock('@/components/event-templates/EventDetailsFramework', () => ({
  EventDetailsFramework: ({ children }: { children: ReactNode }) => children,
}))

import { buildEventPageProps } from '@/lib/events/eventPageProps'
import { eventPerformers } from '@/lib/events/eventJsonLd'
import { printSponsorLogo } from '@/lib/printAssets/generationJob'
import {
  resolveSponsors, extractSponsors, resolveEventPeople, featuredPeopleList, resolveTypeDetailsPeople,
} from '@/lib/events/eventPeople'
import { getTab6Config, makeBlankTypeDetails, type EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'
import { AwardsTemplate } from '@/components/event-templates/awards/AwardsTemplate'

type Rec = Record<string, unknown>
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

// ═══ Pre-Phase-2 readers, VERBATIM (reference only) ══════════════════════════

// lib/events/eventPageProps.ts — extractSpeakers / extractSponsors
function oldPageSpeakers(typeDetails: Record<string, unknown> | null): Rec[] {
  if (!typeDetails) return []
  const lists = [typeDetails.speakers, typeDetails.trainers, typeDetails.artists, typeDetails.judges]
  return lists.filter(Array.isArray).flatMap(l => l as Rec[])
    .filter(s => (s.name as string | undefined)?.trim())
    .sort((a, b) => ((a.order as number) ?? 0) - ((b.order as number) ?? 0))
}
function oldPageSponsors(ed: Rec, typeDetails: Record<string, unknown> | null): Rec[] {
  let list: Rec[]
  if (Array.isArray(ed.sponsors) && ed.sponsors.length > 0) list = (ed.sponsors as Rec[]).filter(s => (s.name as string | undefined)?.trim())
  else if (typeDetails && Array.isArray(typeDetails.sponsors)) list = (typeDetails.sponsors as Rec[]).filter(s => (s.name as string | undefined)?.trim())
  else return []
  return list.sort((a, b) => ((a.order as number) ?? 0) - ((b.order as number) ?? 0))
}
// lib/events/eventJsonLd.ts — eventPerformers (names, before the cap/mapping)
function oldSeoNames(ed: Rec): string[] | undefined {
  if ((ed.publicPage as Rec | undefined)?.showSpeakers === false) return undefined
  const td = (ed.typeDetails ?? {}) as Rec
  const people = [td.speakers, td.trainers, td.artists].filter(Array.isArray).flatMap(l => l as Rec[])
    .filter(p => typeof p?.name === 'string' && (p.name as string).trim() !== '')
    .sort((a, b) => (typeof a.order === 'number' ? a.order : 0) - (typeof b.order === 'number' ? b.order : 0))
    .slice(0, 30).map(p => (p.name as string).replace(/\s+/g, ' ').trim())
  return people.length ? people : undefined
}
// app/api/organizer/events/[eventId]/route.ts — speaker chain + legacy-only sponsors
const oldApiSpeakers = (typeDet: Rec): Rec[] =>
  Array.isArray(typeDet.speakers) ? typeDet.speakers as Rec[]
    : Array.isArray(typeDet.trainers) ? typeDet.trainers as Rec[]
    : Array.isArray(typeDet.artists) ? typeDet.artists as Rec[] : []
const oldApiSponsors = (typeDet: Rec): Rec[] => Array.isArray(typeDet.sponsors) ? typeDet.sponsors as Rec[] : []
// app/(dashboard)/dashboard/events/new/page.tsx — EventPagePreviewModal
const oldPreviewSpeakers = (td: Rec | null | undefined): Rec[] => (Array.isArray(td?.speakers) ? td!.speakers as Rec[]
  : Array.isArray(td?.trainers) ? td!.trainers as Rec[] : Array.isArray(td?.artists) ? td!.artists as Rec[] : [])
  .filter(s => (s.name as string | undefined)?.trim())
const oldPreviewSponsors = (td: Rec | null | undefined): Rec[] =>
  (Array.isArray(td?.sponsors) ? td!.sponsors as Rec[] : []).filter(s => (s.name as string | undefined)?.trim())
// lib/printAssets/generationJob.ts — loadEventContext
function oldPrintLogo(details: Rec): string | null {
  const typeDet = (details.typeDetails as Rec) ?? {}
  const sponsors = Array.isArray(typeDet.sponsors) ? typeDet.sponsors as Array<{ logoUrl?: unknown }> : []
  const logo = sponsors.find(s => typeof s?.logoUrl === 'string' && s.logoUrl)?.logoUrl
  return typeof logo === 'string' ? logo : null
}

// ═══ Fixtures ═════════════════════════════════════════════════════════════════

const person = (id: string, name: string, order: number) => ({ id, name, title: `${name} T`, company: 'Co', bio: '', photoUrl: '', order })
const sponsor = (id: string, name: string, order: number, logo = `https://cdn.example/${id}.png`) =>
  ({ id, name, logoUrl: logo, website: '', tier: 'gold', order, description: 'kept' })

function details(type: string, sub: string | null, td: Rec, extra: Rec = {}): Rec {
  const cfg = getTab6Config(type, sub)
  const blank = cfg ? makeBlankTypeDetails(cfg.sectionType) as unknown as Rec : null
  return {
    info: { name: 'Event' }, schedule: { startDate: '2099-01-01', timezone: 'Asia/Kolkata' }, venue: { type: 'physical' },
    typeDetails: blank === null && Object.keys(td).length === 0 ? null : { ...(blank ?? {}), ...td },
    ...extra,
  }
}
const DATA = { counter: null, linkedCampaign: null, exhibitorDirectory: [] } as never
const page = (type: string, sub: string | null, ed: Rec) => buildEventPageProps('s', {
  slug: 's', uid: 'u', draftId: 'd', eventType: type, eventSubtype: sub, lifecycleStatus: 'published',
  pricing: { eventType: 'free', passes: [] }, eventDetails: ed,
} as never, DATA)

const CASES = [
  { label: 'Conference / Rotary',     type: 'conference', sub: 'rotary',     td: { speakers: [person('s1', 'Asha', 1), person('s0', 'Ravi', 0)] } },
  { label: 'Conference / Corporate',  type: 'conference', sub: 'corporate',  td: { speakers: [person('s1', 'Mei', 0)] } },
  { label: 'Corporate meetup',        type: 'meetup',     sub: 'corporate',  td: { guestSpeakers: ['Dr. Rao', 'K. Iyer'] } },
  { label: 'Workshop',                type: 'workshop',   sub: 'workshop',   td: { trainers: [person('t1', 'Nila', 0)] } },
  { label: 'Cultural',                type: 'cultural',   sub: null,         td: { artists: [person('a1', 'Band', 1), person('a0', 'Solo', 0)] } },
  { label: 'Awards',                  type: 'awards',     sub: null,         td: { judges: [person('j1', 'Justice Iyer', 0)] } },
  { label: 'Sports / Marathon',       type: 'sports',     sub: 'running',    td: {} },
  { label: 'Exhibition',              type: 'exhibition', sub: 'trade_show', td: {} },
  { label: 'Fundraising',             type: 'fundraising',sub: null,         td: {} },
  { label: 'Custom',                  type: 'custom',     sub: null,         td: {} },
  { label: 'Unknown type (fallback)', type: 'mystery',    sub: null,         td: {} },
] as const

const SPONSOR_SHAPES = {
  canonicalOnly: (td: Rec) => ({ td, extra: { sponsors: [sponsor('c1', 'Canon', 1), sponsor('c0', 'First', 0)] } }),
  legacyOnly:    (td: Rec) => ({ td: { ...td, sponsors: [sponsor('l1', 'Legacy', 0)] }, extra: {} }),
  both:          (td: Rec) => ({ td: { ...td, sponsors: [sponsor('l1', 'Legacy', 0)] }, extra: { sponsors: [sponsor('c1', 'Canon', 0)] } }),
  neither:       (td: Rec) => ({ td, extra: {} }),
} as const

// ═══ 1 · Public page props + SEO: UNCHANGED for every type and sponsor shape ══

describe.each(CASES)('$label — public page props and SEO unchanged', ({ type, sub, td }) => {
  it.each(Object.keys(SPONSOR_SHAPES) as (keyof typeof SPONSOR_SHAPES)[])('%s', shape => {
    const s = SPONSOR_SHAPES[shape](td as Rec)
    const ed = details(type, sub, s.td, s.extra)
    const { props } = page(type, sub, ed)
    expect(props.speakers).toEqual(oldPageSpeakers(ed.typeDetails as Rec | null))
    expect(props.sponsors).toEqual(oldPageSponsors(ed, ed.typeDetails as Rec | null))
    expect(eventPerformers(ed as unknown as EventDetailsDraft)?.map(p => p.name)).toEqual(oldSeoNames(ed))
  })
})

// ═══ 2 · Sponsor rules on every switched reader ═══════════════════════════════

describe('sponsors — canonical first, legacy fallback, never merged', () => {
  const td = { speakers: [] }
  it('canonical only: every reader now sees the canonical list (API, preview and print used to see nothing)', () => {
    const ed = details('conference', 'rotary', td, { sponsors: [sponsor('c1', 'Canon', 1), sponsor('c0', 'First', 0)] })
    const after = extractSponsors(ed).map(s => s.id)
    expect(after).toEqual(['c0', 'c1'])
    expect(resolveSponsors(ed).source).toBe('canonical')                     // organizer API (+ sponsorsSource)
    expect(oldApiSponsors(ed.typeDetails as Rec)).toEqual([])               // before: "No sponsors" in Settings
    expect(oldPreviewSponsors(ed.typeDetails as Rec)).toEqual([])           // before: preview showed none
    expect(oldPrintLogo(ed)).toBeNull()                                     // before: no sponsor logo printed
    expect(printSponsorLogo(ed)).toBe('https://cdn.example/c0.png')         // after: first sponsor in order with a logo
  })

  it('legacy only: still readable everywhere, fields and ids preserved', () => {
    const ed = details('conference', 'rotary', { ...td, sponsors: [sponsor('l1', 'Legacy', 0)] })
    expect(resolveSponsors(ed)).toEqual({ sponsors: [sponsor('l1', 'Legacy', 0)], source: 'legacy' })
    expect(extractSponsors(ed)).toEqual(oldApiSponsors(ed.typeDetails as Rec))
    expect(extractSponsors(ed)).toEqual(oldPreviewSponsors(ed.typeDetails as Rec))
    expect(printSponsorLogo(ed)).toBe(oldPrintLogo(ed))
  })

  it('both populated: the canonical list wins and the legacy list is untouched, never appended', () => {
    const ed = details('conference', 'rotary', { ...td, sponsors: [sponsor('l1', 'Legacy', 0)] }, { sponsors: [sponsor('c1', 'Canon', 0)] })
    expect(extractSponsors(ed).map(s => s.id)).toEqual(['c1'])
    expect((ed.typeDetails as Rec).sponsors).toEqual([sponsor('l1', 'Legacy', 0)])
    expect(printSponsorLogo(ed)).toBe('https://cdn.example/c1.png')
  })

  it('INTENTIONAL FIX — a null / malformed sponsor entry is skipped; the public page used to throw', () => {
    const ed = details('conference', 'rotary', td, { sponsors: [null, 'junk', { id: 'n', name: 7 }, sponsor('ok', 'OK', 0)] })
    expect(() => oldPageSponsors(ed, ed.typeDetails as Rec)).toThrow()
    expect(() => page('conference', 'rotary', ed)).not.toThrow()
    expect(page('conference', 'rotary', ed).props.sponsors.map(s => s.id)).toEqual(['ok'])
    expect(printSponsorLogo(ed)).toBe('https://cdn.example/ok.png')
  })

  it('print assets skip sponsors without a logo and report none when nobody has one', () => {
    expect(printSponsorLogo({ sponsors: [sponsor('a', 'A', 0, ''), sponsor('b', 'B', 1)] })).toBe('https://cdn.example/b.png')
    expect(printSponsorLogo({ sponsors: [sponsor('a', 'A', 0, '  ')] })).toBeNull()
    expect(printSponsorLogo(undefined)).toBeNull()
  })

  it('the wizard preview and the organizer API read the SAME sponsors for the same event', () => {
    for (const shape of Object.values(SPONSOR_SHAPES)) {
      const s = shape(td)
      const ed = details('conference', 'rotary', s.td, s.extra)
      expect(extractSponsors(ed)).toEqual(resolveSponsors(ed).sponsors)
    }
  })
})

// ═══ 3 · People on the switched readers ═══════════════════════════════════════

describe.each(CASES)('$label — organizer API speakers and wizard preview people', ({ type, sub, td }) => {
  const ed = details(type, sub, td as Rec)
  const tdRec = ed.typeDetails as Rec | null

  it('organizer API: role-strict speakers (only typeDetails.speakers)', () => {
    const after = resolveEventPeople(ed).speakers
    expect(after).toEqual(((tdRec?.speakers as Rec[] | undefined) ?? []).slice().sort((a, b) => (a.order as number) - (b.order as number)))
    if (type === 'workshop' || type === 'cultural') {
      expect(oldApiSpeakers(tdRec ?? {}).length).toBeGreaterThan(0)    // INTENTIONAL: trainers/artists were shown as speakers
      expect(after).toEqual([])
    }
  })

  it('wizard preview: the type\'s own people; unchanged except awards, which now shows its judges', () => {
    const after = featuredPeopleList(type, sub, ed).map(p => p.id)
    const before = oldPreviewSpeakers(tdRec).map(p => p.id)
    if (type === 'awards') {
      expect(before).toEqual([])                      // INTENTIONAL: the jury never appeared in the preview
      expect(after).toEqual(['j1'])
    } else {
      expect(new Set(after)).toEqual(new Set(before))
    }
  })
})

// ═══ 4 · Awards — the jury is the judges list only ═════════════════════════════

describe('Awards public page — jury section', () => {
  const props = (td: Rec) => page('awards', null, details('awards', null, td)).props
  const html = (td: Rec) => renderToStaticMarkup(createElement(AwardsTemplate, props(td)))

  const everyone = {
    judges:   [person('j1', 'Justice Iyer', 0), person('j2', 'Prof Rao', 1)],
    speakers: [person('s1', 'Keynote Kumar', 0)],
    trainers: [person('t1', 'Trainer Tara', 0)],
    artists:  [person('a1', 'Artist Anu', 0)],
  }

  it('judges appear in the jury section', () => {
    const out = html(everyone)
    expect(out).toContain('Our Expert Jury')
    expect(out).toContain('Justice Iyer')
    expect(out).toContain('Prof Rao')
    expect(out).toMatch(/2 distinguished experts/)
  })

  it('ordinary speakers, trainers and artists are NOT presented as judges', () => {
    const out = html(everyone)
    for (const n of ['Keynote Kumar', 'Trainer Tara', 'Artist Anu']) expect(out, n).not.toContain(n)
    // Before Phase 2 the jury was the merged list — all five people.
    expect(props(everyone).speakers.map(s => s.name)).toHaveLength(5)
    expect(resolveTypeDetailsPeople(props(everyone).typeDetails).judges.map(j => j.name)).toEqual(['Justice Iyer', 'Prof Rao'])
  })

  it('no judges → no jury section and no jury count, even when other people exist', () => {
    const out = html({ speakers: everyone.speakers, trainers: everyone.trainers })
    expect(out).not.toContain('Our Expert Jury')
    expect(out).not.toContain('Keynote Kumar')
    expect(out).not.toContain('Trainer Tara')
  })

  it('judges stay OUT of SEO performer data', () => {
    const ed = details('awards', null, everyone)
    const names = eventPerformers(ed as unknown as EventDetailsDraft)?.map(p => p.name) ?? []
    expect(names).not.toContain('Justice Iyer')
    expect(names).not.toContain('Prof Rao')
  })
})

describe('other templates are untouched', () => {
  it('only the Awards template reads people differently; the rest still read props.speakers', () => {
    const awards = code(read('components/event-templates/awards/AwardsTemplate.tsx'))
    expect(awards).toContain('resolveTypeDetailsPeople(typeDetails).judges')
    expect(awards).not.toContain('props.speakers')
    expect(code(read('components/event-templates/workshop/WorkshopTemplate.tsx'))).toContain('props.speakers')
    expect(code(read('components/event-templates/cultural/CulturalTemplate.tsx'))).toContain('props.speakers')
    expect(code(read('components/event-templates/conference/ConferenceTemplate.tsx'))).toContain('speakers={speakers}')
  })
})

// ═══ 5 · Each reader uses the shared module (no re-created rules) ═════════════

describe('every reader is switched to lib/events/eventPeople', () => {
  it.each([
    ['lib/events/eventPageProps.ts',                    ['publicSpeakerSection(ed)', 'extractSponsors(ed)'], ['function extractSpeakers', 'function extractSponsors']],
    ['lib/events/eventJsonLd.ts',                       ['seoPerformers(ed)'],                              ['[td.speakers, td.trainers, td.artists]']],
    ['app/api/organizer/events/[eventId]/route.ts',     ['resolveEventPeople(details)', 'toSpeakerDetail(resolvedPeople.speakers)', 'resolveSponsors(details)', 'sponsorsSource,'], ['typeDet.trainers', 'typeDet.sponsors']],
    ['app/(dashboard)/dashboard/events/new/page.tsx',   ['featuredPeopleList(eventTypeId, eventSubtype, safe)', 'extractSponsors(safe)'], ['td!.trainers', 'td!.sponsors']],
    ['lib/printAssets/generationJob.ts',                ['extractSponsors(eventDetails)', 'printSponsorLogo(details)'], ['typeDet.sponsors']],
  ])('%s', (file, mustHave, mustNotHave) => {
    const src = code(read(file))
    for (const s of mustHave) expect(src, s).toContain(s)
    for (const s of mustNotHave) expect(src, s).not.toContain(s)
  })
})

// ═══ 6 · Conference session speakers stay separate ═════════════════════════════

describe('conference session speakers (eventSpeakers) remain a separate model', () => {
  it('no switched reader touches lib/sessions, and the Conference tab still reads its own sessions API', () => {
    for (const f of ['lib/events/eventPeople.ts', 'lib/events/eventPageProps.ts', 'lib/events/eventJsonLd.ts', 'lib/printAssets/generationJob.ts']) {
      expect(read(f), f).not.toMatch(/from '@\/lib\/sessions/)
    }
    expect(read('lib/sessions/types.ts')).toContain("export const SPEAKERS = 'eventSpeakers'")
    expect(read('app/(dashboard)/dashboard/events/[eventId]/tabs/ConferenceTab.tsx')).toContain('/sessions')
  })
  it('session-speaker-like fields on the event document are ignored by the resolver', () => {
    const p = resolveEventPeople({ typeDetails: {}, eventSpeakers: [person('x', 'X', 0)] })
    expect(Object.values(p).every(l => l.length === 0)).toBe(true)
  })
})

// ═══ 7 · Settings ═══════════════════════════════════════════════════════════════
// The Phase 2 read-only sponsor guard was REMOVED in Phase 3, when the Settings save started writing
// the canonical list. Settings behaviour (editable sponsors, read-only people) is covered in
// tests/unit/eventPeoplePhase3.test.ts.
