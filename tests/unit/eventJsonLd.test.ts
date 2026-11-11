// RD-SEO-C · lib/events/eventJsonLd — the Event structured data says what the page says.
//
// Status follows the lifecycle (a cancelled event is publicly viewable and must say so), every
// Offer's availability follows the booking rules, dates carry the event's UTC offset, a hybrid
// event lists both locations, and no field is emitted empty.

import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

const {
  buildEventJsonLd, eventMetaDescription, eventDateTime, utcOffsetFor, compactJsonLd, clipText, eventPageTitle,
  eventImages, eventPerformers,
} = await import('@/lib/events/eventJsonLd')

import type { EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'
import type { PassPublic } from '@/components/event-templates/types'
import type { PassAvailability } from '@/lib/registrations/types'

const NOW = Date.parse('2026-11-01T06:00:00Z')
const BASE = 'https://rd.example.invalid'

function details(over: Record<string, unknown> = {}): EventDetailsDraft {
  return {
    info:     { name: 'City Run', shortDesc: 'A 10K through the city.', fullDesc: '' },
    media:    { coverBanner: { value: 'https://cdn.example.invalid/cover.jpg' } },
    schedule: { timezone: 'Asia/Kolkata', startDate: '2026-12-06', startTime: '05:30', endDate: '2026-12-06', endTime: '10:00' },
    venue:    { type: 'physical', physical: { name: 'Race Course', city: 'Coimbatore', state: 'Tamil Nadu', pincode: '641018', country: 'IN', addressLine1: '' } },
    organizer: { name: 'Run Club', email: '', website: 'https://runclub.example.invalid' },
    seo:      { metaTitle: '', metaDescription: '', keywords: [] },
    ...over,
  } as unknown as EventDetailsDraft
}

const pass = (id: string, over: Partial<PassPublic> = {}): PassPublic =>
  ({ id, name: `Pass ${id}`, description: '', price: 500, quantity: 100, unlimited: false, status: 'active', ...over }) as PassPublic

const seat = (passId: string, status: PassAvailability['status']): PassAvailability =>
  ({ passId, passCapacity: 100, passCount: 0, eventCapacity: null, eventTotalCount: 0, remaining: null, status })

function ld(over: {
  ed?: EventDetailsDraft; lifecycle?: string; open?: boolean; opensOn?: string
  passes?: PassPublic[]; availability?: Record<string, PassAvailability>
} = {}) {
  return buildEventJsonLd(over.ed ?? details(), {
    slug: 'city-run', baseUrl: BASE,
    lifecycleStatus: over.lifecycle ?? 'published',
    registrationOpen: over.open ?? true,
    registrationOpensOn: over.opensOn,
    passes: over.passes ?? [pass('a')],
    availability: over.availability ?? {},
    now: NOW,
  }) as Record<string, unknown> & { offers?: Record<string, unknown>[] }
}

const avail = (o: Record<string, unknown>[] | undefined) => o?.map(x => String(x.availability).replace('https://schema.org/', ''))

describe('eventStatus follows the lifecycle', () => {
  it('a published event is scheduled', () => {
    expect(ld().eventStatus).toBe('https://schema.org/EventScheduled')
  })
  it('a cancelled event is EventCancelled and advertises no tickets', () => {
    const out = ld({ lifecycle: 'cancelled', open: false })
    expect(out.eventStatus).toBe('https://schema.org/EventCancelled')
    expect(out.offers).toBeUndefined()
  })
})

describe('offer availability follows the booking rules', () => {
  it('on sale → InStock, pointing at the registration page', () => {
    const [o] = ld().offers!
    expect(o.availability).toBe('https://schema.org/InStock')
    expect(o.url).toBe(`${BASE}/events/city-run/register`)
    expect(o.price).toBe(500)
  })
  it('sold out (from the public seat record) → SoldOut; low → LimitedAvailability', () => {
    const out = ld({ passes: [pass('a'), pass('b')], availability: { a: seat('a', 'sold_out'), b: seat('b', 'low') } })
    expect(avail(out.offers)).toEqual(['SoldOut', 'LimitedAvailability'])
  })
  it('registration closed, or the event completed → Discontinued', () => {
    expect(avail(ld({ lifecycle: 'registration_closed', open: false }).offers)).toEqual(['Discontinued'])
    expect(avail(ld({ lifecycle: 'completed', open: false }).offers)).toEqual(['Discontinued'])
    expect(avail(ld({ open: false }).offers)).toEqual(['Discontinued'])   // window passed / event ended
  })
  it('registration that opens later → InStock with validFrom at the opening date', () => {
    const [o] = ld({ open: false, opensOn: '2026-11-20' }).offers!
    expect(o.availability).toBe('https://schema.org/InStock')
    expect(o.validFrom).toBe('2026-11-20T00:00:00+05:30')
  })
  it("a pass whose sales window has not opened carries its own validFrom; a closed window is Discontinued", () => {
    const out = ld({ passes: [pass('a', { salesStartDate: '2026-11-15' }), pass('b', { salesEndDate: '2026-10-01' })] })
    expect(out.offers![0].validFrom).toBe('2026-11-15T00:00:00+05:30')
    expect(avail(out.offers)).toEqual(['InStock', 'Discontinued'])
  })
  it('inactive and non-public passes are not offered at all', () => {
    const out = ld({ passes: [pass('a', { status: 'inactive' }), pass('b', { visibility: 'invite_only' }), pass('c')] })
    expect(out.offers!.map(o => o.name)).toEqual(['Pass c'])
  })
  it('a free pass keeps price 0', () => {
    expect(ld({ passes: [pass('a', { price: 0 })] }).offers![0].price).toBe(0)
  })
})

describe('dates carry the event timezone', () => {
  it('Asia/Kolkata → +05:30', () => {
    const out = ld()
    expect(out.startDate).toBe('2026-12-06T05:30:00+05:30')
    expect(out.endDate).toBe('2026-12-06T10:00:00+05:30')
  })
  it('a zone with DST resolves the offset at the event time', () => {
    expect(utcOffsetFor('2026-07-01', '12:00', 'Europe/London')).toBe('+01:00')
    expect(utcOffsetFor('2026-12-01', '12:00', 'Europe/London')).toBe('+00:00')
  })
  it('an unknown or missing zone emits NO offset rather than a guessed one', () => {
    expect(eventDateTime('2026-12-06', '05:30', '00:00', 'Not/AZone')).toBe('2026-12-06T05:30:00')
    expect(eventDateTime('2026-12-06', '', '23:59', undefined)).toBe('2026-12-06T23:59:00')
  })
  it('an end that is not after the start is omitted, not published as an invalid range', () => {
    const out = ld({ ed: details({ schedule: { timezone: 'Asia/Kolkata', startDate: '2026-09-24', startTime: '09:00', endDate: '2026-09-24', endTime: '03:00' } }) })
    expect(out.startDate).toBe('2026-09-24T09:00:00+05:30')
    expect(out).not.toHaveProperty('endDate')
  })
  it('a typed description loses its line breaks, not its words', () => {
    expect(eventMetaDescription(details({ info: { name: 'X', shortDesc: 'Line one\n\nLine two' } }))).toBe('6 Dec 2026 · Coimbatore — Line one Line two')
  })
  it('an unusable date is omitted', () => {
    expect(eventDateTime('06/12/2026', '05:30', '00:00', 'Asia/Kolkata')).toBeUndefined()
  })
})

describe('locations', () => {
  it('hybrid → the venue AND the online location', () => {
    const out = ld({ ed: details({ venue: {
      type: 'hybrid',
      physical: { name: 'Hall A', city: 'Chennai', country: 'IN' },
      online: { platform: 'zoom', meetingUrl: 'https://zoom.us/j/1', revealAfterRegistration: false },
    } }) })
    const loc = out.location as Record<string, unknown>[]
    expect(loc.map(l => l['@type'])).toEqual(['Place', 'VirtualLocation'])
    expect(out.eventAttendanceMode).toBe('https://schema.org/MixedEventAttendanceMode')
  })
  it('a hidden meeting link never appears — the event page stands in', () => {
    const out = ld({ ed: details({ venue: { type: 'online', online: { platform: 'zoom', meetingUrl: 'https://zoom.us/j/SECRET', revealAfterRegistration: true } } }) })
    expect(out.location).toEqual({ '@type': 'VirtualLocation', url: `${BASE}/events/city-run` })
    expect(JSON.stringify(out)).not.toContain('SECRET')
  })
  it('a map link pasted into the venue name is dropped from the name', () => {
    const out = ld({ ed: details({ venue: { type: 'physical', physical: { name: 'Temple Grounds, Tirupur. Google Map - https://maps.app.goo.gl/x', city: 'Tiruppur' } } }) })
    expect((out.location as Record<string, unknown>).name).toBe('Temple Grounds, Tirupur')
  })
})

describe('no empty fields', () => {
  it('blank strings, empty addresses parts and empty arrays are omitted', () => {
    const json = JSON.stringify(ld({ passes: [] }))
    expect(json).not.toMatch(/:""/)
    expect(json).not.toContain('streetAddress')
    expect(json).not.toContain('"offers"')
    expect(json).not.toContain('"email"')
  })
  it('compactJsonLd keeps 0 and false', () => {
    expect(compactJsonLd({ a: 0, b: false, c: '', d: [], e: {}, f: { g: null } })).toEqual({ a: 0, b: false })
  })
  it('the organizer block respects "Show organizer info"', () => {
    expect(ld({ ed: details({ publicPage: { showOrganizerInfo: false } }) }).organizer).toBeUndefined()
    expect(ld().organizer).toEqual({ '@type': 'Organization', name: 'Run Club', url: 'https://runclub.example.invalid' })
  })
})

describe('meta description fallback', () => {
  it('SEO description → short description → full description as plain text', () => {
    expect(eventMetaDescription(details({ seo: { metaDescription: 'From SEO' } }))).toBe('From SEO')
    // RD-SEO-REWORK — without an organizer SEO description, it is led by when and where.
    expect(eventMetaDescription(details())).toBe('6 Dec 2026 · Coimbatore — A 10K through the city.')
    const long = details({ info: { name: 'X', shortDesc: '', fullDesc: '## Welcome\n\nJoin **us** for a run.\n\n'.repeat(20) } })
    const d = eventMetaDescription(long)
    expect(d.length).toBeLessThanOrEqual(160)
    expect(d).not.toMatch(/[#*]/)
    expect(d.endsWith('…')).toBe(true)
  })
  it('an online event says Online; with no date or city the description stands alone', () => {
    expect(eventMetaDescription(details({ venue: { type: 'online', online: { platform: 'zoom', meetingUrl: '', revealAfterRegistration: true } } })))
      .toBe('6 Dec 2026 · Online — A 10K through the city.')
    expect(eventMetaDescription(details({ schedule: { timezone: 'Asia/Kolkata', startDate: '' }, venue: { type: 'physical', physical: {} } })))
      .toBe('A 10K through the city.')
  })
  it('clipText leaves short text alone', () => {
    expect(clipText('  short   text ', 160)).toBe('short text')
  })
})

describe('RD-SEO-REWORK · page title and organizer email', () => {
  it('adds the city when it fits and is not already in the name', () => {
    expect(eventPageTitle(details(), 'RegisterDesk')).toBe('City Run, Coimbatore – RegisterDesk')
    expect(eventPageTitle(details({ info: { name: 'Coimbatore City Run' } }), 'RegisterDesk')).toBe('Coimbatore City Run – RegisterDesk')
  })
  it('uses an organizer SEO title as written, and never overflows the title limit', () => {
    expect(eventPageTitle(details({ seo: { metaTitle: 'My Race 2026' } }), 'RegisterDesk')).toBe('My Race 2026 – RegisterDesk')
    const long = details({ info: { name: 'TISMA EXPO 2026 – REGISTRATION NOW OPEN!' }, venue: { type: 'physical', physical: { city: 'Madurai' } } })
    expect(eventPageTitle(long, 'RegisterDesk')).toBe('TISMA EXPO 2026 – REGISTRATION NOW OPEN! – RegisterDesk')
  })
  it('online events get no city', () => {
    expect(eventPageTitle(details({ venue: { type: 'online', online: {} } }), 'RegisterDesk')).toBe('City Run – RegisterDesk')
  })
  it('never publishes the platform support inbox as the organizer email', () => {
    const ctx = { slug: 's', baseUrl: BASE, lifecycleStatus: 'published', registrationOpen: true, passes: [], availability: {}, now: NOW, platformSupportEmail: 'support@registerdesk.in' }
    const theirs = buildEventJsonLd(details({ organizer: { name: 'Run Club', email: 'Support@RegisterDesk.in' } }), ctx)
    expect(theirs.organizer).toEqual({ '@type': 'Organization', name: 'Run Club' })
    const own = buildEventJsonLd(details({ organizer: { name: 'Run Club', email: 'hello@runclub.invalid' } }), ctx)
    expect((own.organizer as { email?: string }).email).toBe('hello@runclub.invalid')
  })
})

describe('RD-SEO-E5 · automatic titles collapse whitespace; organizer SEO titles stay as entered', () => {
  it('collapses runs of whitespace in a title built from the event name', () => {
    const ed = details({ info: { name: 'VANATHUKKUL NOYYAL  MARATHON' }, venue: { type: 'physical', physical: { city: 'Tiruppur' } } })
    expect(eventPageTitle(ed, 'RegisterDesk')).toBe('VANATHUKKUL NOYYAL MARATHON, Tiruppur – RegisterDesk')
    expect(eventPageTitle(details({ info: { name: '  City\t Run \n 2026 ' }, venue: { type: 'online', online: {} } }), 'RegisterDesk')).toBe('City Run 2026 – RegisterDesk')
  })
  it('keeps an organizer SEO title exactly as entered (ends trimmed only)', () => {
    expect(eventPageTitle(details({ seo: { metaTitle: 'My  Race   2026' } }), 'RegisterDesk')).toBe('My  Race   2026 – RegisterDesk')
  })
  it('does not touch the event name in the structured data or anywhere else', () => {
    const out = ld({ ed: details({ info: { name: 'Two  Spaces', shortDesc: 'x' } }) })
    expect(out.name).toBe('Two  Spaces')
  })
})

describe('RD-SEO-E7 · images: only the event\'s real assets', () => {
  it('one image stays a plain string (unchanged shape)', () => {
    expect(eventImages(details())).toBe('https://cdn.example.invalid/cover.jpg')
  })
  it('adds the organizer share image when it is a different web URL', () => {
    expect(eventImages(details({ seo: { shareImageUrl: 'https://cdn.example.invalid/share.jpg' } })))
      .toEqual(['https://cdn.example.invalid/cover.jpg', 'https://cdn.example.invalid/share.jpg'])
    expect(eventImages(details({ seo: { shareImageUrl: 'https://cdn.example.invalid/cover.jpg' } }))).toBe('https://cdn.example.invalid/cover.jpg')
    expect(eventImages(details({ seo: { shareImageUrl: 'javascript:alert(1)' } }))).toBe('https://cdn.example.invalid/cover.jpg')
  })
  it('falls back to the logo only when there is no banner or share image, and to nothing after that', () => {
    expect(eventImages(details({ media: { logo: { value: 'https://cdn.example.invalid/logo.png' } } }))).toBe('https://cdn.example.invalid/logo.png')
    expect(eventImages(details({ media: {} }))).toBeUndefined()
    expect(JSON.stringify(ld({ ed: details({ media: {} }) }))).not.toContain('"image"')
  })
})

describe('RD-SEO-E7 · performers: published speakers, trainers and artists only', () => {
  const people = (over: Record<string, unknown> = {}) => details({ typeDetails: {
    speakers: [{ name: 'Dr. Asha Rao', title: 'Keynote', order: 2 }, { name: 'Vikram  Iyer', title: '', order: 1 }, { name: '   ' }],
    trainers: [{ name: 'Meera K', title: 'Workshop lead', order: 3 }],
    judges:   [{ name: 'A Judge', title: 'Jury', order: 0 }],
    ...over,
  } })
  it('maps named people to Person, in the organizer\'s order, with their role', () => {
    expect(eventPerformers(people())).toEqual([
      { '@type': 'Person', name: 'Vikram Iyer', jobTitle: '' },
      { '@type': 'Person', name: 'Dr. Asha Rao', jobTitle: 'Keynote' },
      { '@type': 'Person', name: 'Meera K', jobTitle: 'Workshop lead' },
    ])
    // compactJsonLd drops the empty role in the published markup
    expect((ld({ ed: people() }).performer as Record<string, unknown>[])[0]).toEqual({ '@type': 'Person', name: 'Vikram Iyer' })
  })
  it('never lists an awards jury as performers, or an unnamed entry', () => {
    const names = (eventPerformers(people()) ?? []).map(p => p.name)
    expect(names).not.toContain('A Judge')
    expect(names).toHaveLength(3)
  })
  it('honours the organizer\'s "Show speakers" switch', () => {
    expect(eventPerformers(details({ ...people(), publicPage: { showSpeakers: false } }))).toBeUndefined()
    expect(ld({ ed: details({ ...people(), publicPage: { showSpeakers: false } }) })).not.toHaveProperty('performer')
  })
  it('omits the property entirely when there is nobody to list', () => {
    expect(eventPerformers(details())).toBeUndefined()
    expect(ld()).not.toHaveProperty('performer')
  })
})
