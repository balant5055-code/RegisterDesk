// RD-CD-01 · the Conference and Community heroes at a FIXED clock, plus the lifecycle around them (unit).
//
// Node has no DOM here, so a hero's effect never ticks. The hook is therefore replaced by EXACTLY what
// its tick computes — countdownState(countdownTargetMs(date, time, fallback), NOW) — so each render shows
// the countdown a browser shows at NOW. The real hook (hidden until its first tick) is covered in
// heroCountdown.test.ts. All dates are far-future, so nothing here expires with the wall clock.

import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const NOW = new Date(2098, 5, 7, 12, 0, 0).getTime()          // 7 Jun 2098, 12:00 local

vi.mock('@/components/event-templates/shared/hero/useHeroCountdown', async () => {
  const { countdownState, countdownTargetMs } = await import('@/components/event-templates/shared/hero/countdownTarget')
  return { useHeroCountdown: (date: string, time?: string, fallback = '23:59') => countdownState(countdownTargetMs(date, time, fallback), NOW) }
})

// the gate + page-props modules read Firestore; every read here finds nothing
const h = vi.hoisted(() => ({ event: null as Record<string, unknown> | null }))
vi.mock('@/lib/firebase/admin', () => {
  const snap = { exists: false, empty: true, docs: [], data: () => undefined }
  const node: unknown = new Proxy(function () {}, {
    get: (_t, k) => (k === 'then' ? undefined : k === 'get' ? async () => snap : node),
    apply: () => node,
  })
  return { adminDb: node, adminAuth: node }
})
vi.mock('@/lib/firebase/firestore/events', async orig => ({
  ...(await orig<typeof import('@/lib/firebase/firestore/events')>()),
  getEventBySlug: async () => h.event,
}))

const { ConferenceHero } = await import('@/components/event-templates/conference/ConferenceHero')
const { CommunityHero } = await import('@/components/event-templates/community/CommunityHero')
const { TemplateRouter } = await import('@/components/event-templates/TemplateRouter')
const { buildEventPageProps } = await import('@/lib/events/eventPageProps')
const { isPubliclyViewable, findPublicEvent } = await import('@/lib/events/publicEventAccess')
const { checkRegistrationGate } = await import('@/lib/registrations/gate')
import type { PassPublic } from '@/components/event-templates/types'
import type { PublishedEvent } from '@/lib/firebase/firestore/events'
import type { EventPageData } from '@/lib/events/eventPageProps'

const pass = (salesEndDate?: string): PassPublic => ({ id: 'p1', name: 'Delegate', description: '', price: 0, quantity: 100, unlimited: false, ...(salesEndDate !== undefined ? { salesEndDate } : {}) })
const base = { title: 'Summit', tagline: '', bannerUrl: '', startDate: '2098-06-09', startTime: '09:00', venueName: 'Hall', venueType: 'physical' as const, registrationOpen: true, isFreeEvent: true, totalAttendees: 0, showAttendeeCount: false }

const conference = (x: Partial<Parameters<typeof ConferenceHero>[0]> = {}) => renderToStaticMarkup(createElement(ConferenceHero, {
  ...base, endDate: '2098-06-09', slug: 's', passes: [pass('2098-06-10T18:00')], speakers: [], agenda: [], tracks: [], ...x,
}))
const community = (x: Partial<Parameters<typeof CommunityHero>[0]> = {}) => renderToStaticMarkup(createElement(CommunityHero, {
  ...base, passes: [pass('2098-06-10T18:00')], ...x,
}))
/** The four digit values, in order, as the strip prints them (pad2). */
const digits = (html: string) => [...html.matchAll(/>(\d{2,})<\/span>/g)].map(m => m[1])

// ─── the heroes ──────────────────────────────────────────────────────────────────

describe('ConferenceHero countdown', () => {
  it('a datetime sales end (the live NaN case) → "Closes in" with real digits to THAT time', () => {
    const html = conference()
    expect(html).toContain('Closes in')
    expect(digits(html).slice(-4)).toEqual(['03', '06', '00', '00'])         // 10 Jun 18:00 − 7 Jun 12:00
    expect(html).not.toContain('NaN')
  })
  it('a date-only sales end still closes at 23:59 that day (unchanged)', () => {
    expect(digits(conference({ passes: [pass('2098-06-10')] })).slice(-4)).toEqual(['03', '11', '59', '00'])
  })
  it('no sales end → "Starts in" the event; an EMPTY startTime counts to the start of that day, never NaN', () => {
    const timed = conference({ passes: [pass()] })
    expect(timed).toContain('Starts in')
    expect(digits(timed).slice(-4)).toEqual(['01', '21', '00', '00'])        // 9 Jun 09:00
    const untimed = conference({ passes: [pass()], startTime: '' })
    expect(untimed).toContain('Starts in')
    expect(digits(untimed).slice(-4)).toEqual(['01', '12', '00', '00'])      // 9 Jun 00:00
    expect(untimed).not.toContain('NaN')
  })
  it('an invalid sales end, a missing start, or a past target hides the strip', () => {
    for (const html of [
      conference({ passes: [pass('2026-08-14T23:00T23:59:00')] }),          // malformed
      conference({ passes: [pass('2098-02-30')] }),                          // impossible
      conference({ passes: [pass()], startDate: '', endDate: '' }),         // nothing to count to
      conference({ passes: [pass('2098-06-01T10:00')] }),                   // sales already ended
      conference({ passes: [pass()], startDate: '2098-06-01', endDate: '2098-06-01' }),   // event already started
    ]) {
      expect(html).not.toMatch(/Closes in|Starts in/)
      expect(html).not.toContain('NaN')
    }
  })
  it('closed registration hides the strip', () => {
    expect(conference({ registrationOpen: false })).not.toMatch(/Closes in|Starts in/)
  })
})

describe('CommunityHero countdown', () => {
  it('a datetime sales end → "Closes in" with real digits to THAT time, never NaN', () => {
    const html = community()
    expect(html).toContain('Closes in')
    expect(digits(html).slice(-4)).toEqual(['03', '06', '00', '00'])
    expect(html).not.toContain('NaN')
  })
  it('a date-only sales end keeps the template’s existing rule: that date at the start time', () => {
    expect(digits(community({ passes: [pass('2098-06-10')] })).slice(-4)).toEqual(['02', '21', '00', '00'])
  })
  it('an EMPTY startTime never produces NaN: a close falls back to 23:59, a start to 00:00', () => {
    expect(digits(community({ passes: [pass('2098-06-10')], startTime: '' })).slice(-4)).toEqual(['03', '11', '59', '00'])
    const start = community({ passes: [pass()], startTime: '' })
    expect(start).toContain('Starts in')
    expect(digits(start).slice(-4)).toEqual(['01', '12', '00', '00'])
    expect(start).not.toContain('NaN')
  })
  it('invalid / past targets and closed registration hide the strip', () => {
    for (const html of [
      community({ passes: [pass('2026-08-14T23:00T23:59:00')] }),
      community({ passes: [pass('2098-06-01T10:00')] }),
      community({ registrationOpen: false }),
    ]) {
      expect(html).not.toMatch(/Closes in|Starts in/)
      expect(html).not.toContain('NaN')
    }
  })
})

// ─── the lifecycle around them ───────────────────────────────────────────────────

function event(eventType: string, lifecycleStatus: string, x: { salesEndDate?: string; schedule?: Record<string, string>; registrationEndDate?: string } = {}): PublishedEvent {
  return {
    slug: `cd-${eventType}`, uid: 'org', draftId: 'd', eventType, eventSubtype: null, visibility: 'public',
    pricing: {
      eventType: 'free',
      ...(x.registrationEndDate ? { registrationEndDate: x.registrationEndDate } : {}),
      passes: [{ id: 'p1', name: 'Delegate', description: '', price: 0, quantity: 100, unlimited: false, status: 'active', visibility: 'public', salesEndDate: x.salesEndDate ?? '2098-06-10T18:00' }],
    },
    eventDetails: {
      info: { name: `The ${eventType} event`, tagline: 'Tag', shortDesc: 'Short', fullDesc: 'Full', language: 'English' },
      media: { coverBanner: { value: 'https://example.invalid/b.png' }, logo: { value: '' }, galleryImages: [] },
      schedule: { startDate: '2099-03-01', startTime: '', endDate: '2099-03-01', endTime: '', timezone: 'Asia/Kolkata', agenda: [], ...x.schedule },
      venue: { type: 'physical', physical: { name: 'Hall', city: 'Chennai' } },
      organizer: { name: 'Org', email: 'org@rd.test' },
      typeDetails: {}, sponsors: [], faq: [], support: {},
    },
    planType: 'paid_event', capacityPlan: 'unlimited' as never, totalCapacity: 100,
    registrationForm: null, accessControl: null,
    lifecycleStatus: lifecycleStatus as never, publishedAt: null, updatedAt: null,
  } as unknown as PublishedEvent
}
const DATA: EventPageData = { counter: null, linkedCampaign: null, exhibitorDirectory: [] }
const page = (ev: PublishedEvent, opts = {}) => renderToStaticMarkup(createElement(TemplateRouter, buildEventPageProps(ev.slug, ev, DATA, opts).props))

describe('lifecycle — approval still gates the public page and registration', () => {
  it('pending approval (and every other unapproved state) stays off the public page', async () => {
    for (const ls of ['pending_review', 'changes_requested', 'draft', 'archived', 'unpublished']) {
      expect(isPubliclyViewable(event('conference', ls) as never), ls).toBe(false)
      h.event = event('conference', ls) as never
      expect(await findPublicEvent('cd-conference'), ls).toBeNull()
    }
    expect(isPubliclyViewable(event('conference', 'published') as never)).toBe(true)
  })

  it('the registration gate still refuses every unpublished state, before anything else is read', async () => {
    for (const ls of ['pending_review', 'changes_requested', 'draft', 'unpublished']) {
      h.event = event('conference', ls) as never
      expect(await checkRegistrationGate('cd-conference', 'p1'), ls).toEqual({ allowed: false, reason: 'EVENT_NOT_PUBLISHED' })
    }
    h.event = event('conference', 'cancelled') as never
    expect(await checkRegistrationGate('cd-conference', 'p1')).toEqual({ allowed: false, reason: 'EVENT_CANCELLED' })
  })

  for (const type of ['conference', 'community']) {
    it(`${type}: the Super Admin preview of a PENDING event never shows NaN — it shows the real countdown`, () => {
      const html = page(event(type, 'pending_review'), { displayLifecycle: 'published' })
      expect(html).toContain('Closes in')
      expect(html).not.toContain('NaN')
    })

    it(`${type}: a published event with open registration shows a valid countdown`, () => {
      const html = page(event(type, 'published'))
      expect(html).toContain('Closes in')
      expect(digits(html)).toEqual(expect.arrayContaining(['03', '06', '00']))
      expect(html).not.toContain('NaN')
    })

    it(`${type}: closed or ended registration hides the countdown`, () => {
      for (const ev of [
        event(type, 'published', { registrationEndDate: '2020-01-01' }),                                   // registration closed
        event(type, 'published', { schedule: { startDate: '2020-01-01', endDate: '2020-01-02' } }),         // event ended
        event(type, 'registration_closed'),
        event(type, 'pending_review'),                                                                      // no preview override
      ]) {
        const html = page(ev)
        expect(html).not.toMatch(/Closes in|Starts in/)
        expect(html).not.toContain('NaN')
      }
    })
  }
})
