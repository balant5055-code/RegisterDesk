// The five issues left by the conference page audit (2026-12-17), one block per issue.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OrganizerInfo, AgendaSession } from '@/components/wizard/eventDetailsConfig'
import type { PassAvailability } from '@/lib/registrations/types'
import type { PassPublic } from '@/components/event-templates/types'
import { allPassesSoldOut } from '@/components/event-templates/shared/registration/soldOut'
import { ConferenceHero, type ConferenceHeroProps } from '@/components/event-templates/conference/ConferenceHero'
import { ConferenceTickets } from '@/components/event-templates/conference/ConferenceTickets'
import { ConferenceAgenda } from '@/components/event-templates/conference/ConferenceAgenda'
import { ConferenceOrganizer } from '@/components/event-templates/conference/ConferenceOrganizer'
import { AwardsOrganizer } from '@/components/event-templates/awards/AwardsOrganizer'
import { CommunityOrganizer } from '@/components/event-templates/community/CommunityOrganizer'
import { CulturalOrganizer } from '@/components/event-templates/cultural/CulturalOrganizer'
import { ExhibitionOrganizer } from '@/components/event-templates/exhibition/ExhibitionOrganizer'
import { WorkshopOrganizer } from '@/components/event-templates/workshop/WorkshopOrganizer'
import { OrganizerShowcase } from '@/components/event-templates/shared/people/OrganizerShowcase'
import { OrganizerSection } from '@/components/event-templates/shared/people/OrganizerSection'

const src = (f: string) => readFileSync(f, 'utf8')
const T = 'components/event-templates/'

// ─── 1 · organiser label ───────────────────────────────────────────────────────
describe('organiser label — no page claims a verification nobody made', () => {
  // `verified: true` is what an organiser could write into their own event data.
  const organizer = {
    name: 'Summit Collective', email: 'a@example.test', phone: '', website: '', logoUrl: '', verified: true,
    social: { facebook: '', instagram: '', linkedin: '', youtube: '', twitter: '', hashtags: [] },
  } as OrganizerInfo
  const sections: Record<string, unknown> = {
    ConferenceOrganizer, AwardsOrganizer, CommunityOrganizer, CulturalOrganizer, ExhibitionOrganizer, WorkshopOrganizer,
    OrganizerShowcase, OrganizerSection,
  }
  it.each(Object.keys(sections))('%s ignores a self-set "verified" value', name => {
    const html = renderToStaticMarkup(createElement(sections[name] as ComponentType<Record<string, unknown>>, { organizer, showSocial: false }))
    expect(html).toContain('Summit Collective')
    expect(html).not.toMatch(/verified/i)
    // The shared showcase keeps its older "Official Organizer" label; OrganizerSection has none.
    if (!name.startsWith('OrganizerS')) expect(html).toMatch(/Event Organiser/i)
  })
  it('no event template reads the value or prints the claim', () => {
    const files = (readdirSync(T, { recursive: true }) as string[]).filter(f => f.endsWith('.tsx'))
    expect(files.length).toBeGreaterThan(80)
    for (const f of files) {
      expect(src(T + f), f).not.toMatch(/organizer[!?]?\.verified|organizerVerified|\?\.verified/)
      expect(src(T + f), f).not.toMatch(/Verified organi[sz]er/i)
    }
  })
})

// ─── 2 + 3 · calendar menu ─────────────────────────────────────────────────────
describe('calendar menu — drawn outside any card that clips', () => {
  it.each([
    ['shared/hero/EventHeroFramework.tsx', true],   // team sports, meetup
    ['custom/CustomRegisterCard.tsx', false],
    ['fallback/EventDetailClient.tsx', true],       // fundraising
  ])('%s uses the floating menu', (file, leftAligned) => {
    const tag = src(T + file).match(/<AddToCalendarButton[\s\S]*?\/>/)![0]
    expect(tag).toMatch(/\sfloating\s/)
    expect(/menuAlign="left"/.test(tag)).toBe(leftAligned)
  })
  it('keeps the floating menu inside both screen edges', () => {
    expect(src(T + 'shared/ui/AddToCalendarButton.tsx')).toContain('Math.max(EDGE, Math.min(left, vw - w - EDGE))')
  })
})

// ─── 4 · site header ───────────────────────────────────────────────────────────
describe('site header — logo and links never share space', () => {
  it('the mark counts at its real width when the header measures the logo', () => {
    expect(src('components/marketing/BrandLockup.tsx')).toContain("cn('w-auto max-w-none shrink-0', s.icon)")
  })
  it('the links sit closer between 1024 and 1279 only', () => {
    const nav = src('components/discovery/home/HomeNavbar.tsx')
    expect(nav).toContain('lg:max-xl:px-2.5 lg:max-xl:tracking-[0.12em]')
    expect(nav).toContain('px-4 text-fs-xs font-medium uppercase tracking-[0.16em]')
    expect(nav).toContain('lg:max-xl:grid-cols-[auto_1fr_auto]')
    expect(nav.match(/lg:max-xl:inset-x-2\.5/g)).toHaveLength(2)
  })
})

// ─── 5 · programme wording and the sold-out state ──────────────────────────────
const pass = (id: string, x: Partial<PassPublic> = {}) => ({ id, name: `Pass ${id}`, description: '', price: 999, quantity: 10, unlimited: false, status: 'active', ...x }) as PassPublic
const avail = (m: Record<string, PassAvailability['status']>) => Object.fromEntries(Object.entries(m).map(([passId, status]) =>
  [passId, { passId, passCapacity: 10, passCount: 0, eventCapacity: null, eventTotalCount: 0, remaining: status === 'sold_out' ? 0 : 5, status }])) as Record<string, PassAvailability>

describe('programme — one session is "1 session"', () => {
  const s = (id: string, date = '2027-01-26') => ({ id, date, startTime: '09:00', endTime: '10:00', title: id, description: '', type: 'talk', speakerIds: [], location: '', track: '', isBreak: false, order: 0 }) as unknown as AgendaSession
  const html = (agenda: AgendaSession[]) => renderToStaticMarkup(createElement(ConferenceAgenda, { agenda, speakers: [], tracks: [] }))
  it('counts in the singular and the plural', () => {
    expect(html([s('a')])).toContain('1 session<')
    expect(html([s('a')])).not.toContain('1 sessions')
    expect(html([s('a'), s('b')])).toContain('2 sessions')
  })
  it('does the same in each day header', () => {
    const two = html([s('a'), s('b', '2027-01-27'), s('c', '2027-01-27')])
    expect(two).toContain('3 sessions · 2 days')
    expect(two).toContain('1 session<')
    expect(two).not.toContain('1 sessions')
  })
})

describe('allPassesSoldOut', () => {
  it('is true only when every active pass is sold out', () => {
    expect(allPassesSoldOut([pass('a'), pass('b')], avail({ a: 'sold_out', b: 'sold_out' }))).toBe(true)
    expect(allPassesSoldOut([pass('a'), pass('b')], avail({ a: 'sold_out', b: 'low' }))).toBe(false)
    expect(allPassesSoldOut([pass('a'), pass('x', { status: 'inactive' })], avail({ a: 'sold_out', x: 'available' }))).toBe(true)
  })
  it('a pass whose sale has not started, or with no seat data, keeps the event open', () => {
    expect(allPassesSoldOut([pass('a'), pass('b', { salesStartDate: '2099-01-01' })], avail({ a: 'sold_out', b: 'available' }))).toBe(false)
    expect(allPassesSoldOut([pass('a')], {})).toBe(false)
  })
  it('an event with no public pass is not "sold out"', () => {
    expect(allPassesSoldOut([], {})).toBe(false)
    expect(allPassesSoldOut([pass('a', { status: 'inactive' })], avail({ a: 'sold_out' }))).toBe(false)
  })
})

describe('conference page — sold out', () => {
  const hero = (x: Partial<ConferenceHeroProps>) => renderToStaticMarkup(createElement(ConferenceHero, {
    title: 'Summit', tagline: '', bannerUrl: '', startDate: '2099-01-26', startTime: '09:00', endDate: '2099-01-26', slug: 's',
    venueName: 'Hall', venueType: 'physical', registrationOpen: true, isFreeEvent: false, passes: [pass('a', { salesEndDate: '2099-01-01' })],
    speakers: [], agenda: [], tracks: [], totalAttendees: 0, showAttendeeCount: false, ...x,
  }))
  const tickets = (x: Partial<Parameters<typeof ConferenceTickets>[0]>) => renderToStaticMarkup(createElement(ConferenceTickets, {
    passes: [pass('a')], isFreeEvent: false, slug: 's', availability: avail({ a: 'sold_out' }), registrationOpen: true, closedMessage: '', ...x,
  }))

  it('the hero says so, and stops inviting', () => {
    const html = hero({ soldOut: true })
    expect(html).toContain('Sold out')
    expect(html).not.toMatch(/Registration open|Get your pass|Register free|Closes in|href="#tickets"/)
  })
  it('an open event and a closed one are unchanged', () => {
    expect(hero({})).toContain('Registration open')
    expect(hero({})).toContain('Get your pass')
    expect(hero({})).not.toContain('Sold out')
    expect(hero({ registrationOpen: false })).toContain('Registration closed')
  })
  it('the passes band says so, keeps the sold-out cards, and offers no register link', () => {
    const html = tickets({ soldOut: true })
    expect(html).toContain('Passes are sold out')
    expect(html).toContain('Pass a')
    expect(html).not.toMatch(/Choose your pass|Limited seats|Secure checkout|\/register/)
  })
  it('passes hidden once sold out read "Sold out", not "coming soon"', () => {
    const html = tickets({ soldOut: true, passes: [pass('a', { hideWhenSoldOut: true })] })
    expect(html).toContain('There are no passes left for this event.')
    expect(html).not.toContain('coming soon')
  })
  it('with one pass left the page still sells it', () => {
    const html = tickets({ passes: [pass('a'), pass('b')], availability: avail({ a: 'sold_out', b: 'low' }) })
    expect(html).toContain('Choose your pass')
    expect(html.match(/\/register\?passId=/g)).toHaveLength(1)
  })
  it('the page decides it once, only while registration is open, and drops every register button', () => {
    const t = src(T + 'conference/ConferenceTemplate.tsx')
    expect(t).toContain('const soldOut = registrationOpen && allPassesSoldOut(passes, availability)')
    expect(t).toContain('showStickyCta={!soldOut}')
    expect(t).toContain('showCta={registrationOpen && !soldOut && activePassCount > 0}')
  })
})
