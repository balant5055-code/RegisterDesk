// RD-SETUP-05 (Phase 5) — the Setup tab as a configuration and readiness center that LINKS INTO the
// existing event editor (never a second editor).
//   • every content action is a Phase 4 deep link the wizard actually resolves, for the right draft
//   • links exist only where the wizard has that editor for THIS event (type tab, flow, identity)
//   • the shared lifecycle rule withholds editor links exactly where content saves are refused
//   • readiness still comes from publishChecks; new items report stored data and invent nothing
//   • people roles never merge; event-type behaviour is data-driven (no marathon special case)
//   • the header separates moderation / live state from configuration
//   • Setup performs no write

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { resolveItems, SETUP_ITEM_KEYS, type SetupSignals } from '@/lib/eventSetup/items'
import { readiness, setupStatus, SECTION_ORDER } from '@/lib/eventSetup/readiness'
import { editorHref, editorHomeHref, eventSpecificTabTitle, setupEditLock, editorFlow } from '@/lib/eventSetup/editorLinks'
import { resolveEditorSection, EDITOR_SECTIONS, editorSectionFromParams, type EditorSection } from '@/lib/events/editorPath'
import { evaluatePublishRequirements, severityOf } from '@/lib/events/publishRequirements'
import { EVENT_TABS } from '@/lib/events/eventTabs'
import { editLockMessage } from '@/lib/events/editing/editEligibility'
import type { EventDetailResponse, EventPublishCheck } from '@/app/api/organizer/events/[eventId]/route'
import type { FeatureFlagsConfig } from '@/lib/config/businessConfig'
import type { EventLifecycleStatus } from '@/types/events'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

function checks(over: Partial<Record<string, boolean>> = {}): EventPublishCheck[] {
  return evaluatePublishRequirements({ eventDetails: null, pricing: null, registrationForm: null }).map(r => ({
    id: r.id, title: r.title, description: r.description, stepName: r.stepName, stepIndex: r.stepIndex,
    severity: severityOf(r), passed: over[r.id] ?? true,
  }))
}
const person = (id: string) => ({ id, name: `Person ${id}`, title: '', company: '', bio: '', photoUrl: '' })
const PEOPLE = { speakers: [person('s1')], trainers: [person('t1'), person('t2')], artists: [person('a1')], judges: [], guestSpeakers: ['G One', 'G Two', 'G Three'] }

function ev(over: Partial<EventDetailResponse> = {}): EventDetailResponse {
  return {
    draftId: 'd_42', status: 'draft', lifecycleStatus: 'draft',
    name: 'QA Event', tagline: null, shortDesc: null, fullDesc: null, slug: null,
    startDate: '2026-09-14', startTime: '09:00', endDate: '2026-09-14', endTime: '17:00', timezone: 'Asia/Kolkata',
    bannerUrl: null, logoUrl: null,
    eventType: 'conference', eventSubtype: 'business', campaignType: null, visibility: 'public',
    venueType: 'physical', venueName: 'Hall', venueCity: 'Chennai', venueAddress: null, onlinePlatform: null, onlineMeetingUrl: null,
    totalCapacity: 100, totalRegistrations: 12, checkedInCount: 0, confirmedRevenuePaise: 0, isFreeEvent: true, passes: [],
    publishedAt: null, updatedAt: '2026-08-01T00:00:00.000Z', publishChecks: checks(),
    people: PEOPLE, sponsors: [{ id: 'sp1', name: 'Sponsor', tier: 'gold' }], galleryImages: [], registrationRules: null,
    linkedCampaignSlug: null, donationTotalPaise: 0, donorCount: 0,
    ...over,
  } as unknown as EventDetailResponse
}
const ALL_FLAGS = new Proxy({}, { get: () => true }) as FeatureFlagsConfig
const SIG: SetupSignals = { certificates: { generated: 0, pending: 0 }, identifiers: { configured: false }, sessions: { count: 0 }, coupons: { count: 0 }, waitlist: { count: 0 } }

function items(event: EventDetailResponse, signals: SetupSignals = SIG) {
  return resolveItems({
    event, signals, gate: { flags: ALL_FLAGS, has: () => true },
    eventHref: `/dashboard/events/${event.draftId}`,
    tab: k => `/dashboard/events/${event.draftId}?tab=${k}`,
    scoped: p => `${p}?eventId=${event.draftId}`,
    editor: s => editorHref(event, s), typeTabTitle: eventSpecificTabTitle(event),
  })
}
const item = (e: EventDetailResponse, key: string) => items(e).find(i => i.key === key)
const sectionOf = (href: string | undefined) => (href ? editorSectionFromParams(new URL(href, 'http://x').searchParams) : null)

const TYPES: { label: string; eventType: string; eventSubtype: string | null; campaignType?: string; role: string | null }[] = [
  { label: 'Conference',       eventType: 'conference',  eventSubtype: 'business',  role: 'Speakers' },
  { label: 'Rotary',           eventType: 'conference',  eventSubtype: 'rotary',    role: 'Speakers' },
  { label: 'Corporate',        eventType: 'conference',  eventSubtype: 'corporate', role: 'Speakers' },
  { label: 'Workshop',         eventType: 'workshop',    eventSubtype: null,        role: 'Trainers' },
  { label: 'Cultural',         eventType: 'cultural',    eventSubtype: null,        role: 'Artists & performers' },
  { label: 'Awards',           eventType: 'awards',      eventSubtype: null,        role: 'Jury' },
  { label: 'Corporate meetup', eventType: 'meetup',      eventSubtype: 'corporate', role: 'Guest speakers' },
  { label: 'Sports',           eventType: 'sports',      eventSubtype: 'cycling',   role: null },
  { label: 'Marathon',         eventType: 'sports',      eventSubtype: 'marathon',  role: null },
  { label: 'Exhibition',       eventType: 'exhibition',  eventSubtype: null,        role: null },
  { label: 'Fundraising',      eventType: 'fundraising', eventSubtype: null,        campaignType: 'event_plus_donation', role: null },
  { label: 'Custom',           eventType: 'custom',      eventSubtype: null,        role: null },
]

// ═══ 1 · The deep-link mapping ═════════════════════════════════════════════════

const EXPECTED: Record<string, EditorSection> = {
  basics: 'details', event_type: 'event-type', organizer: 'organizer', visibility: 'visibility',
  schedule: 'schedule', venue: 'venue', registration_form: 'registration-form', capacity: 'license',
  pricing: 'passes', passes: 'passes', branding: 'details', social: 'organizer', public_page: 'seo',
  people: 'event-specific', sponsors: 'event-specific', type_details: 'event-specific', fundraising: 'fundraising',
}

describe('every content action opens the existing editor at the right section', () => {
  it('the mapping (draft conference) — section names are the ones the wizard supports', () => {
    const all = items(ev())
    for (const [key, section] of Object.entries(EXPECTED)) {
      if (key === 'fundraising') continue
      const i = all.find(x => x.key === key)!
      expect(i, key).toBeDefined()
      expect(sectionOf(i.action?.href), key).toBe(section)
      expect(Object.keys(EDITOR_SECTIONS)).toContain(section)
    }
    expect(sectionOf(item(ev({ registrationRules: null }), 'waitlist')?.action?.href)).toBe('registration-form')
  })
  it('every editor link carries THIS draft id and opens through the relay (the wizard’s edit-mode entry)', () => {
    for (const i of items(ev())) {
      for (const l of [i.action, i.secondary]) {
        if (l?.href.startsWith('/dashboard/events/new/')) {
          expect(l.href, i.key).toMatch(/^\/dashboard\/events\/new\/visibility\?draftId=d_42&section=[a-z-]+$/)
        }
      }
    }
  })
  for (const t of TYPES) {
    it(`${t.label}: every offered editor link resolves to a real step of this event’s flow`, () => {
      const e = ev({ eventType: t.eventType, eventSubtype: t.eventSubtype, campaignType: t.campaignType ?? null })
      const flow = editorFlow(e)
      const hasTypeTab = eventSpecificTabTitle(e) !== null
      for (const i of items(e)) {
        for (const l of [i.action, i.secondary]) {
          const s = sectionOf(l?.href)
          if (!s) continue
          expect(resolveEditorSection(s, flow, { hasTypeTab }), `${t.label} ${i.key} → ${s}`).not.toBeNull()
          if (s === 'event-specific') expect(hasTypeTab, `${t.label} ${i.key}`).toBe(true)
        }
      }
    })
  }
  it('custom events have no event-specific tab: no type-details item, sponsors keep the existing Settings editor', () => {
    const e = ev({ eventType: 'custom', eventSubtype: null })
    expect(item(e, 'type_details')).toBeUndefined()
    expect(editorHref(e, 'event-specific')).toBeNull()
    expect(item(e, 'sponsors')?.action?.href).toBe('/dashboard/events/d_42?tab=settings')
  })
  it('fundraising appears only for an event-plus-donation event, and links the Fundraising step', () => {
    expect(item(ev(), 'fundraising')).toBeUndefined()
    const f = ev({ eventType: 'fundraising', campaignType: 'event_plus_donation' })
    expect(sectionOf(item(f, 'fundraising')?.action?.href)).toBe('fundraising')
    expect(editorHref(ev(), 'fundraising')).toBeNull()                       // standard flow has no such step
  })
  it('a donation-only campaign gets no section links (its wizard does not take deep links), only the editor itself', () => {
    const c = ev({ eventType: 'fundraising', campaignType: 'donation_only' })
    for (const s of Object.keys(EDITOR_SECTIONS) as EditorSection[]) expect(editorHref(c, s), s).toBeNull()
    expect(editorHomeHref(c)).toBe('/dashboard/events/new/visibility?draftId=d_42')
  })
  it('identity sections (type, visibility) are offered only before the first submission', () => {
    const submitted = ev({ status: 'published', lifecycleStatus: 'published', publishedAt: '2026-08-02T00:00:00.000Z' })
    expect(editorHref(submitted, 'event-type')).toBeNull()
    expect(editorHref(submitted, 'visibility')).toBeNull()
    expect(item(submitted, 'event_type')?.summary).toMatch(/fixed once the event was submitted/)
    expect(editorHref(submitted, 'details')).not.toBeNull()
  })
})

// ═══ 2 · Lifecycle ═════════════════════════════════════════════════════════════

describe('the shared lifecycle rule decides where editor links appear', () => {
  const cases: [EventLifecycleStatus, boolean][] = [
    ['draft', true], ['unpublished', true], ['pending_review', true], ['changes_requested', true],
    ['published', true], ['registration_closed', true],
    ['completed', false], ['cancelled', false], ['archived', false],
  ]
  for (const [ls, editable] of cases) {
    it(`${ls}: editor links ${editable ? 'offered' : 'withheld'}`, () => {
      const e = ev({ lifecycleStatus: ls, publishedAt: ls === 'draft' ? null : '2026-08-02T00:00:00.000Z' })
      expect(setupEditLock(e) === null).toBe(editable)
      const editorLinks = items(e).flatMap(i => [i.action, i.secondary]).filter(l => l?.href.startsWith('/dashboard/events/new/'))
      expect(editorLinks.length > 0).toBe(editable)
      expect(editorHomeHref(e) !== null).toBe(editable)
    })
  }
  it('a completed event keeps its operational and external links (reports, certificates)', () => {
    const e = ev({ lifecycleStatus: 'completed', slug: 's', status: 'published' })
    expect(item(e, 'reports')?.action?.href).toBe('/dashboard/finance/reports')
    expect(item(e, 'certificates')?.action).toBeDefined()
  })
})

// ═══ 3 · Readiness ═════════════════════════════════════════════════════════════

describe('readiness comes from the evaluator; new items report stored data only', () => {
  it('the publish-backed states are unchanged (a blocked name is still blocked)', () => {
    expect(item(ev({ publishChecks: checks({ event_title: false }) }), 'basics')?.state).toBe('blocked')
    expect(item(ev({ publishChecks: checks({ event_title: false }) }), 'basics')?.action?.label).toBe('Complete')
  })
  it('people, sponsors, gallery, capacity, type details never block or need attention', () => {
    const e = ev({ people: { speakers: [], trainers: [], artists: [], judges: [], guestSpeakers: [] } as never, sponsors: [], galleryImages: [] })
    for (const k of ['people', 'sponsors', 'gallery', 'capacity', 'type_details']) {
      expect(['optional', 'ready', 'unavailable'], k).toContain(item(e, k)?.state)
    }
    expect(readiness(e).canPublish).toBe(true)
  })
  it('a past date is NOT treated as completed — the schedule state comes from the check alone', () => {
    const past = ev({ startDate: '2020-01-01', endDate: '2020-01-01' })
    expect(item(past, 'schedule')?.state).toBe('ready')
    expect(setupStatus(past, null).headline).not.toMatch(/complete/i)
  })
  it('live capacity is the ENFORCED figure; unreadable is unavailable, never a guess', () => {
    const live = { status: 'published', lifecycleStatus: 'published', publishedAt: '2026-08-02T00:00:00.000Z' } as Partial<EventDetailResponse>
    expect(item(ev({ ...live, enforcedCapacity: 500 }), 'capacity')?.summary).toBe('Up to 500 registrations · 12 registered.')
    expect(item(ev({ ...live, enforcedCapacity: null }), 'capacity')?.summary).toBe('Unlimited registrations.')
    expect(item(ev(live), 'capacity')?.state).toBe('unavailable')
  })
  // RD-SETTINGS-06 · corrected: the editor's Details tab DOES manage the gallery (Branding & media);
  // Settings keeps its link-only list as the second entry point.
  it('the gallery opens the editor’s Details tab, with the Settings gallery as the second link', () => {
    const g = item(ev({ galleryImages: ['a', 'b'] }), 'gallery')!
    expect(g).toMatchObject({ state: 'ready', summary: '2 images in the gallery.', secondary: { href: '/dashboard/events/d_42?tab=settings' } })
    expect(sectionOf(g.action?.href)).toBe('details')
    // Locked: no editor link — the read-only Settings view stays reachable.
    expect(item(ev({ lifecycleStatus: 'completed', galleryImages: ['a'] }), 'gallery')?.action?.href).toBe('/dashboard/events/d_42?tab=settings')
  })
  it('passes: the editor sets them up, the Passes tab stays as the sales view', () => {
    const p = item(ev(), 'passes')!
    expect(sectionOf(p.action?.href)).toBe('passes')
    expect(p.secondary).toEqual({ label: 'Manage passes', href: '/dashboard/events/d_42?tab=passes' })
  })
})

// ═══ 4 · Event types ═══════════════════════════════════════════════════════════

describe('event-type behaviour', () => {
  for (const t of TYPES) {
    it(`${t.label}: ${t.role ?? 'no featured people'} — never another role’s list`, () => {
      const e = ev({ eventType: t.eventType, eventSubtype: t.eventSubtype, campaignType: t.campaignType ?? null })
      const p = item(e, 'people')
      if (!t.role) { expect(p).toBeUndefined(); return }
      expect(p?.label).toBe(t.role)
      const expected = { Speakers: 1, Trainers: 2, 'Artists & performers': 1, Jury: 0, 'Guest speakers': 3 }[t.role]
      expect(p?.summary, t.label).toBe(expected ? `${expected} listed.` : `No ${t.role.toLowerCase()} added — optional.`)
    })
  }
  it('awards with speakers but no judges shows NO jury (a speaker is never a judge)', () => {
    const e = ev({ eventType: 'awards', eventSubtype: null, people: { ...PEOPLE, speakers: [person('x')], judges: [] } as never })
    expect(item(e, 'people')).toMatchObject({ label: 'Jury', state: 'optional' })
  })
  it('the event-specific item is titled by the type’s own tab', () => {
    expect(item(ev({ eventType: 'awards', eventSubtype: null }), 'type_details')?.label).toBe('Awards Details')
    expect(item(ev({ eventType: 'sports', eventSubtype: 'marathon' }), 'type_details')?.label).toBe('Running Details')
  })
  it('no event-type special case lives in Setup (no marathon / race / waiver logic)', () => {
    for (const f of ['lib/eventSetup/items.ts', 'lib/eventSetup/editorLinks.ts', 'lib/eventSetup/readiness.ts']) {
      expect(strip(read(f)), f).not.toMatch(/marathon|waiver|raceCategor/i)
    }
  })
})

// ═══ 5 · Header ════════════════════════════════════════════════════════════════

describe('the header separates moderation, live state and locks from configuration', () => {
  it('a live event with failed checks is informed, never "blocks publishing"', () => {
    const s = setupStatus(ev({ lifecycleStatus: 'published', publishChecks: checks({ event_venue: false }) }), null)
    expect(s.tone).toBe('ready')
    expect(s.headline).toBe('Your event is live.')
    expect(s.detail).toMatch(/none blocks the live event/)
  })
  it('in review says approval is separate, and that new edits stay in the draft', () => {
    const s = setupStatus(ev({ lifecycleStatus: 'pending_review' }), null)
    expect(s).toMatchObject({ tone: 'review', headline: 'Submitted — awaiting review.' })
    expect(s.detail).toMatch(/not part of this review/)
  })
  it('changes requested shows the reviewer’s own words', () => {
    expect(setupStatus(ev({ lifecycleStatus: 'changes_requested', changesComment: 'Add a venue map' }), null).detail).toMatch(/“Add a venue map”/)
  })
  it('a locked event says why; a blocked draft keeps the evaluator’s headline and tally', () => {
    expect(setupStatus(ev({ lifecycleStatus: 'completed' }), editLockMessage('completed'))).toMatchObject({ tone: 'locked' })
    const b = setupStatus(ev({ publishChecks: checks({ event_title: false }) }), null)
    expect(b).toMatchObject({ tone: 'blocked', headline: '1 item blocks publishing.' })
    expect(b.detail).toMatch(/required checks ready/)
  })
  it('unknown is never ready', () => {
    expect(setupStatus(ev({ publishChecks: [] }), null).tone).toBe('unknown')
  })
})

// ═══ 6 · Links are real; Setup changes nothing ═════════════════════════════════

describe('every destination is real and Setup performs no write', () => {
  it('every link is a known tab, an event-scoped module, the editor, or an allowed workspace page', () => {
    const tabs = new Set(EVENT_TABS.map(t => t.key))
    for (const t of TYPES) {
      for (const ls of ['draft', 'published', 'pending_review'] as EventLifecycleStatus[]) {
        const e = ev({ eventType: t.eventType, eventSubtype: t.eventSubtype, campaignType: t.campaignType ?? null, lifecycleStatus: ls, slug: 'slug-1', publishedAt: ls === 'draft' ? null : '2026-08-02T00:00:00.000Z' })
        for (const i of items(e)) {
          for (const l of [i.action, i.secondary]) {
            if (!l) continue
            const h = l.href
            const tab = h.match(/\?tab=([a-z-]+)$/)?.[1]
            const ok = (tab && tabs.has(tab as never))
              || /^\/dashboard\/events\/new\/visibility\?draftId=d_42&section=[a-z-]+$/.test(h)
              || /\?eventId=d_42$/.test(h)
              || h === '/dashboard/finance/reports' || h === '/dashboard/settings/integrations'
              || (l.external === true && /^\/(events|campaign)\/slug-1$/.test(h))
            expect(ok, `${t.label}/${ls} ${i.key} → ${h}`).toBe(true)
          }
        }
      }
    }
  })
  it('the Setup tab, its resolver and its link builder contain no write and no save logic', () => {
    for (const f of ['app/(dashboard)/dashboard/events/[eventId]/tabs/SetupCenterTab.tsx', 'lib/eventSetup/items.ts', 'lib/eventSetup/editorLinks.ts', 'lib/eventSetup/readiness.ts']) {
      const s = strip(read(f))
      expect(s, f).not.toMatch(/method:\s*['"](POST|PATCH|PUT|DELETE)['"]/)
      expect(s, f).not.toMatch(/saveEventDraft|updateDraft|autosave|\/save-changes|\/edit['"`]/)
    }
    expect(strip(read('app/(dashboard)/dashboard/events/[eventId]/tabs/SetupCenterTab.tsx'))).not.toMatch(/<input|<textarea|<select/)
  })
  it('sections render in A–F order, and each item belongs to a declared section', () => {
    expect(SECTION_ORDER.map(s => s.key)).toEqual(['information', 'schedule', 'registration', 'passes', 'media', 'details', 'operations', 'advanced'])
    const keys = new Set(SECTION_ORDER.map(s => s.key))
    for (const i of items(ev())) expect(keys.has(i.section), i.key).toBe(true)
    for (const k of ['event_type', 'capacity', 'gallery', 'people', 'sponsors', 'type_details', 'fundraising']) expect(SETUP_ITEM_KEYS).toContain(k)
  })
})

