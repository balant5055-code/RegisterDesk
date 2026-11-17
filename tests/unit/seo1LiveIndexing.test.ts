// SEO-1 — only LIVE events are indexed. The rule (lib/events/eventIndexability) is read by the event page's
// robots tag, its Event markup and the sitemap, so the three can never disagree; ended / completed /
// cancelled pages stay reachable for attendees but answer noindex, follow and offer nothing.
// Also: Event subtypes, the /platform/* permanent redirects, the About page brand sentence, and a
// wider public-surface guard against the retired licence-tier model.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

const { eventIndexState, isIndexableLiveEvent, eventRobots, lastDayOf, todayInZone, SITEMAP_LIFECYCLE, INDEX_SELECT_FIELDS } =
  await import('@/lib/events/eventIndexability')
const { buildEventJsonLd, eventSchemaType } = await import('@/lib/events/eventJsonLd')
const { isPubliclyViewable } = await import('@/lib/events/publicEventGate')

import type { EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'
import type { PassPublic } from '@/components/event-templates/types'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
// 2026-11-10 10:00 IST
const NOW = new Date('2026-11-10T04:30:00Z')
const sched = (startDate: string, endDate?: string, timezone = 'Asia/Kolkata') => ({ schedule: { startDate, endDate, timezone } })
const ev = (lifecycleStatus: string | undefined, over: Record<string, unknown> = {}) =>
  ({ lifecycleStatus, visibility: 'public', eventDetails: sched('2026-11-27', '2026-11-29'), ...over })

describe('the lifecycle × index matrix', () => {
  // [case, subject, public page?, index state, robots, in sitemap?]
  const M: Array<[string, Record<string, unknown> | null, boolean, string, { index: boolean; follow: boolean } | undefined, boolean]> = [
    ['1 · draft',                                  ev('draft'),                 false, 'not_public', { index: false, follow: true }, false],
    ['2 · published, upcoming',                    ev('published'),             true,  'live',       undefined,                       true],
    ['3 · published, taking registrations today',  ev('published', { eventDetails: sched('2026-11-10') }), true, 'live', undefined,     true],
    ['4 · registration closed, not ended',         ev('registration_closed'),   true,  'live',       undefined,                       true],
    ['4b · published, last day passed (not closed)', ev('published', { eventDetails: sched('2026-10-31') }), true, 'ended', { index: false, follow: true }, false],
    ['5 · completed',                              ev('completed'),             true,  'completed',  { index: false, follow: true }, false],
    ['6 · cancelled',                              ev('cancelled'),             true,  'cancelled',  { index: false, follow: true }, false],
    ['7 · archived',                               ev('archived'),              false, 'not_public', { index: false, follow: true }, false],
    ['8 · cancelled automatically (review expiry)', ev('cancelled', { reviewClosure: { source: 'deadline_expired' } }), true, 'cancelled', { index: false, follow: true }, false],
    ['9 · pending review',                         ev('pending_review'),        false, 'not_public', { index: false, follow: true }, false],
    ['10 · deleted (no document)',                 null,                        false, 'not_public', { index: false, follow: true }, false],
    ['private, live',                              ev('published', { visibility: 'private' }), true, 'private', { index: false, follow: false }, false],
    ['taken down by moderation',                   ev('published', { moderationStatus: 'taken_down' }), false, 'not_public', { index: false, follow: true }, false],
    ['unknown future state',                       ev('something_new'),         false, 'not_public', { index: false, follow: true }, false],
  ]
  for (const [name, subject, publicPage, state, robots, inSitemap] of M) {
    it(name, () => {
      // HTTP: a non-public event is a real 404 from the public gate (lib/events/publicEventGate) — unchanged.
      expect(isPubliclyViewable(subject as never)).toBe(publicPage)
      expect(eventIndexState(subject as never, NOW)).toBe(state)
      expect(eventRobots(eventIndexState(subject as never, NOW))).toEqual(robots)
      expect(isIndexableLiveEvent(subject as never, NOW)).toBe(inSitemap)
    })
  }

  it('the date is compared as the EVENT\'s calendar day, never alone', () => {
    // 10 Nov 03:00 UTC is still 9 Nov in New York but already 10 Nov in India
    const late = new Date('2026-11-10T03:00:00Z')                                     // 9 Nov, 22:00 in New York
    expect(todayInZone('America/New_York', late)).toBe('2026-11-09')
    expect(eventIndexState(ev('published', { eventDetails: sched('2026-11-09', undefined, 'America/New_York') }), late)).toBe('live')
    expect(eventIndexState(ev('published', { eventDetails: sched('2026-11-09') }), late)).toBe('ended')   // 10 Nov in India
    // a date never makes a non-live lifecycle live
    expect(eventIndexState(ev('cancelled', { eventDetails: sched('2027-01-01') }), NOW)).toBe('cancelled')
    expect(eventIndexState(ev('draft', { eventDetails: sched('2027-01-01') }), NOW)).toBe('not_public')
  })
  it('the three production events named in the brief (dates read from their public pages, 2026-11-10)', () => {
    // Listed in today's production sitemap (published / registration_closed), Asia/Kolkata.
    const noyyal = ev('published', { eventDetails: sched('2026-08-22', '2026-08-22') })
    const palm   = ev('published', { eventDetails: sched('2026-09-24', '2026-09-24') })
    const tisma  = ev('published', { eventDetails: sched('2026-11-27', '2026-11-29') })
    for (const s of ['published', 'registration_closed']) {
      expect(eventIndexState({ ...noyyal, lifecycleStatus: s }, NOW)).toBe('ended')
      expect(eventIndexState({ ...palm, lifecycleStatus: s }, NOW)).toBe('ended')
    }
    expect(eventIndexState(tisma, NOW)).toBe('live')
    // TISMA stays live through its last day in India and drops out automatically the morning after
    expect(eventIndexState(tisma, new Date('2026-11-29T18:00:00Z'))).toBe('live')     // 29 Nov, 23:30 IST
    expect(eventIndexState(tisma, new Date('2026-11-29T18:31:00Z'))).toBe('ended')    // 30 Nov, 00:01 IST
    // ended → noindex, follow, out of the sitemap, no offers — with no lifecycle change needed
    expect(eventRobots(eventIndexState(noyyal, NOW))).toEqual({ index: false, follow: true })
    expect(isIndexableLiveEvent(palm, NOW)).toBe(false)
  })
  it('an undated event is live; an end before the start falls back to the start day', () => {
    expect(eventIndexState(ev('published', { eventDetails: {} }), NOW)).toBe('live')
    expect(lastDayOf(sched('2026-11-27', '2026-11-01'))).toEqual({ lastDay: '2026-11-27', timeZone: 'Asia/Kolkata' })
    expect(todayInZone('Not/AZone', NOW)).toBe('2026-11-10')
  })
})

describe('Event markup follows the same rule', () => {
  const ed = {
    info: { name: 'TISMA EXPO 2026', shortDesc: 'B2B exhibition.' },
    schedule: { timezone: 'Asia/Kolkata', startDate: '2026-11-27', startTime: '09:00', endDate: '2026-11-29', endTime: '18:00' },
    venue: { type: 'physical', physical: { name: 'IDA Scudder Auditorium', city: 'Madurai', state: 'Tamil Nadu', country: 'IN' } },
    organizer: { name: 'Tisma' },
  } as unknown as EventDetailsDraft
  const passes = [{ id: 'p1', name: 'Visitor', price: 0, quantity: 100, unlimited: false, status: 'active' } as PassPublic]
  const build = (indexState: 'live' | 'ended' | 'completed', lifecycleStatus = 'published', eventType: string | null = 'exhibition') =>
    buildEventJsonLd(ed, { slug: 'tisma', baseUrl: 'https://rd.example.invalid', passes, lifecycleStatus, registrationOpen: true,
      availability: {}, indexState, eventType, now: Date.parse('2026-11-10T04:30:00Z') })

  it('a live event offers its passes', () => {
    const j = build('live')
    expect(j['@type']).toBe('ExhibitionEvent')
    expect((j.offers as unknown[]).length).toBe(1)
    expect(j.eventStatus).toBe('https://schema.org/EventScheduled')
  })
  it('an ended or completed event offers nothing (no false availability)', () => {
    expect(build('ended').offers).toBeUndefined()
    expect(build('completed', 'completed').offers).toBeUndefined()
  })
  it('subtypes only where the type means exactly that', () => {
    expect(eventSchemaType('sports')).toBe('SportsEvent')
    expect(eventSchemaType('exhibition')).toBe('ExhibitionEvent')
    expect(eventSchemaType('workshop')).toBe('EducationEvent')
    for (const t of ['conference', 'meetup', 'community', 'cultural', 'awards', 'fundraising', 'custom', null, undefined, 'x'])
      expect(eventSchemaType(t as string | null)).toBe('Event')
  })
  it('organizer/attendee private data never enters the markup', () => {
    const s = JSON.stringify(build('live'))
    expect(s).not.toMatch(/phone|attendee|registration[A-Z]|uid/i)
  })
})

describe('wiring', () => {
  const page = src('app/events/[slug]/page.tsx')
  it('the event page robots tag and its markup read the rule', () => {
    expect(page).toContain('robots: eventRobots(eventIndexState(event)),')
    expect(page).toContain('indexState:          eventIndexState(event),')
    expect(page).toContain('eventType:           event.eventType,')
  })
  it('the sitemap lists only live events, and /events only while one exists (SEO-2: /events is upcoming-only)', () => {
    const s = src('app/sitemap.ts')
    expect(SITEMAP_LIFECYCLE).toEqual(['published', 'registration_closed'])
    expect(INDEX_SELECT_FIELDS).toContain('eventDetails.schedule')
    expect(s).toContain(".where('lifecycleStatus', 'in', [...SITEMAP_LIFECYCLE])")
    expect(s).not.toContain("'completed'")
    // RD-SEO-8F.1 · SEO-29 — the live rule is applied through eventSitemapEligible; /events follows the event list.
    expect(s).toContain('if (!eventSitemapEligible(data)) continue')
    expect(src('lib/seo/sitemapAssembly.ts')).toContain('return isIndexableLiveEvent(')
    expect(s).toContain('hasEvents = eventEntries.length > 0')
  })
  it('speaker and sponsor application pages of a non-live event are noindex', () => {
    for (const f of ['app/events/[slug]/speak/page.tsx', 'app/events/[slug]/sponsor/page.tsx'])
      expect(src(f)).toMatch(/: !isIndexableLiveEvent\(event\) \|\| !isApplicationOpen\(ed, '(speaker|sponsor)'\) \? \{ index: false, follow: true \} : undefined/)
  })
  it('robots.txt does not block the event pages (a noindex must stay readable)', () => {
    expect(src('app/robots.ts')).not.toMatch(/'\/events/)
  })
})

describe('retired /platform/* URLs', () => {
  const cfg = src('next.config.ts')
  it('only pages with a true equivalent are redirected, permanently, never to the home page', () => {
    const pairs = [...cfg.matchAll(/\['(\/platform[^']*)',\s+'([^']+)'\]/g)].map(m => [m[1], m[2]])
    expect(pairs).toEqual([
      ['/platform', '/event-management-software'], ['/platform/registration', '/event-registration-platform'],
      ['/platform/payments', '/event-ticketing-platform'], ['/platform/check-in', '/qr-code-event-check-in'],
      ['/platform/participants', '/event-registration-platform'], ['/platform/security', '/security'],
    ])
    expect(cfg).toContain('permanent: true')
    for (const [, to] of pairs) expect(to).not.toBe('/')
    // each destination exists
    const commercial = src('content/marketing/commercial-pages.ts')
    for (const [, to] of pairs) expect(to === '/security' ? statSync('app/security/page.tsx').isFile() : commercial.includes(`path: '${to}'`)).toBe(true)
  })
})

describe('brand', () => {
  it('the About page names the entity once, naturally', () => {
    const about = src('app/about/page.tsx')
    expect(about).toContain('RegisterDesk — sometimes written as Register Desk — is an event platform built in India')
    expect(about.match(/Register Desk/g)!.length).toBeLessThanOrEqual(3)          // the sentence, the description, one comment
  })
})

describe('no public surface advertises the retired licence tiers', () => {
  // Every public page/content source, not only the nine legacyTierRemoval pins.
  const roots = ['app', 'content/marketing', 'components/marketing', 'components/discovery', 'components/event-templates', 'public']
  const privateDirs = /[\\/](\(dashboard\)|\(admin\)|\(auth\)|api|dashboard|admin|attendee|staff)[\\/]/
  const files: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      const p = path.join(d, e)
      if (statSync(p).isDirectory()) { if (!e.startsWith('.') && e !== 'node_modules') walk(p); continue }
      if (/\.(tsx?|md|txt|html)$/.test(e) && !privateDirs.test(`/${p}`)) files.push(p)
    }
  }
  for (const r of roots) walk(r)
  const BANNED = [
    /\b(starter|professional|growth|business|enterprise)\s+(plan|tier|licen[cs]e)s?\b/i,
    /₹\s?(2,499|2,999|7,999|9,999|1,499)\b/,
    /\b2%\s+on\s+the\s+free\s+starter/i, /0\.5%\s+on\s+enterprise/i,
    /upgrade\s+(your\s+)?plan/i, /\bmedia\s+credits?\b/i,
  ]
  it('scans the public tree', () => { expect(files.length).toBeGreaterThan(100) })
  it('none of the banned phrases appear outside the fenced retirement notice', () => {
    const hits: string[] = []
    for (const f of files) {
      // comments are not public text
      const text = readFileSync(f, 'utf8').replace(/\/\/ RETIRED-PLANS-NOTICE:start[\s\S]*?\/\/ RETIRED-PLANS-NOTICE:end/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
      for (const re of BANNED) if (re.test(text)) hits.push(`${f}: ${re}`)
    }
    expect(hits).toEqual([])
  })
})
