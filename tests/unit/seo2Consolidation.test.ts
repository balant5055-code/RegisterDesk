// SEO-2 (2026-11-10, owner-approved) — commercial-page consolidation and navigation.
//   • 8 → 6 commercial pages before first deploy: hosting merged into booking, attendee management into
//     registration; the two routes removed with NO redirect (never deployed, no search history).
//   • /platform/participants now redirects to /event-registration-platform.
//   • Header: Solutions + Platform dropdowns (owner choice); the footer's approved 17-link ledger is unchanged.
//   • / and /events list upcoming (live) events only; finished events keep their URLs.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

const { COMMERCIAL_PAGES, COMMERCIAL_PAGE_LIST } = await import('@/content/marketing/commercial-pages')
const { SOLUTION_PAGES, solutionPath } = await import('@/content/marketing/solution-pages')
const { PRIMARY_NAV } = await import('@/content/marketing/navigation')
const { FOOTER_COLUMNS } = await import('@/content/marketing/footer')

const read = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const text = (p: object) => JSON.stringify(p)
const routeFor = (urlPath: string) => `app${urlPath}/page.tsx`

describe('six commercial pages, three equal pillars', () => {
  it('exactly the approved six, each with its own route rendering its own entry', () => {
    expect(COMMERCIAL_PAGE_LIST.map(solutionPath)).toEqual([
      '/event-management-software', '/event-registration-platform', '/event-ticketing-platform',
      '/event-booking-platform', '/qr-code-event-check-in', '/marathon-registration',
    ])
    for (const p of COMMERCIAL_PAGE_LIST) expect(existsSync(routeFor(solutionPath(p))), solutionPath(p)).toBe(true)
  })
  it('the merged pages are gone — no route, no redirect, no link anywhere public', () => {
    for (const gone of ['/event-hosting-platform', '/event-attendee-management']) {
      expect(existsSync(routeFor(gone))).toBe(false)
      expect(read('next.config.ts')).not.toContain(`'${gone}'`)
      for (const p of [...COMMERCIAL_PAGE_LIST, ...Object.values(SOLUTION_PAGES)]) expect(text(p), `${p.slug} → ${gone}`).not.toContain(gone)
      for (const m of PRIMARY_NAV) expect(text(m)).not.toContain(gone)
    }
  })
  it('registration absorbed attendee management (verified capabilities only)', () => {
    const r = text(COMMERCIAL_PAGES.registration)
    for (const s of ['Approve & reject', 'email or WhatsApp', 'certificates in bulk', 'cancel or restore', 'role-based access', 'Export'])
      expect(r, s).toContain(s)
    expect(COMMERCIAL_PAGES.registration.seo.title).toBe('Event Registration Platform & Attendee Management | RegisterDesk')
  })
  it('booking absorbed the event page (hosting) content', () => {
    const b = text(COMMERCIAL_PAGES.booking)
    for (const s of ['Templates lay out', 'banner, logo', 'meeting link', 'Private, invite-only events stay off the listings', 'Do I need my own website to host an event?', 'Share-ready links'])
      expect(b, s).toContain(s)
    expect(COMMERCIAL_PAGES.booking.hero.headline).toBe('An event page people can find, share and book from')
  })
  it('titles and H1s stay unique across all eleven pages, and no FAQ question repeats between them', () => {
    const all = [...COMMERCIAL_PAGE_LIST, ...Object.values(SOLUTION_PAGES)]
    expect(new Set(all.map(p => p.seo.title)).size).toBe(all.length)
    expect(new Set(all.map(p => p.hero.headline)).size).toBe(all.length)
    const qs = all.flatMap(p => (p.faqs ?? []).map(f => f.question))
    expect(qs.length - new Set(qs).size).toBe(0)
  })
  it('the /platform/participants redirect now lands on registration', () => {
    expect(read('next.config.ts')).toContain("['/platform/participants', '/event-registration-platform']")
  })
})

describe('navigation (owner choice: header dropdowns, footer unchanged)', () => {
  const product = PRIMARY_NAV.find(m => m.id === 'product')!
  it('the Platform menu lists the five pillars plus Marathon, every one a live page', () => {
    expect(product.title).toBe('Platform')
    const items = product.groups!.flatMap(g => g.items)
    expect(items.map(i => i.title)).toEqual(['Event Management', 'Event Registration', 'Event Ticketing', 'Event Booking', 'QR Code Check-in', 'Marathon Registration'])
    for (const i of items) expect(existsSync(routeFor(i.href)), i.href).toBe(true)
  })
  it('the Solutions menu still lists exactly the five Solutions pages', () => {
    const sol = PRIMARY_NAV.find(m => m.id === 'solutions')!
    expect(sol.groups!.flatMap(g => g.items).map(i => i.href)).toEqual(['/solutions/sports', '/solutions/conferences', '/solutions/schools', '/solutions/corporate', '/solutions/fundraisers'])
  })
  // Owner, 2026-11-10 (later): Solutions + Platform left the DESKTOP bar (crowded); the mobile drawer keeps them.
  it('desktop shows Events, Causes, Pricing, Contact; the mobile drawer also lists Solutions and Platform with their links', () => {
    const nav = read('components/discovery/home/HomeNavbar.tsx')
    expect(nav).toMatch(/\{ id: 'events' \},\s+\{ id: 'causes' \},\s+\{ id: 'solutions', desktop: false \},\s+\{ id: 'product',\s+desktop: false \},\s+\{ id: 'pricing' \},\s+\{ id: 'contact' \},/)
    expect(nav).toContain('const DESKTOP_ENTRIES: NavMenu[] = NAV_ENTRIES.filter(m => DESKTOP_IDS.has(m.id))')
    expect(nav).toMatch(/\{DESKTOP_ENTRIES\.map\(menu => \{/)           // the desktop bar
    expect(nav).toMatch(/\{NAV_ENTRIES\.map\(\(menu, i\) => \{/)     // the mobile drawer: every entry
    expect(nav).toContain('if (!href && subItems.length) {')          // a dropdown renders as a labelled group
    expect(nav).not.toContain('NAV_LABEL_SHORT')                      // four items fit with the full labels
  })
  it('the footer is unchanged: Discover 4 + Solutions 5 + Company 4 (the Platform menu never reaches it)', () => {
    expect(FOOTER_COLUMNS.map(c => [c.id, c.links.length])).toEqual([['discover', 4], ['solutions', 5], ['company', 4]])
    expect(read('components/discovery/home/HomeFooter.tsx')).not.toContain("fromNav('product'")
  })
})

describe('upcoming events only on / and /events', () => {
  it('the homepage renders no Recently Completed rail', () => {
    const home = read('app/page.tsx')
    expect(home).not.toMatch(/<RecentlyCompleted|listRecentlyCompletedEvents\(|resolveCompletedDestinations\(/)
    expect(home).toContain('<UpcomingEvents events={data.events} />')
  })
  it('/events lists upcoming events only, by the shared live rule', () => {
    const page = read('app/events/page.tsx')
    expect(page).not.toMatch(/Past events|events-past-heading|\.\.\.past/)
    expect(page).toContain('const empty = index !== null && index.upcoming.length === 0')
    expect(read('lib/firebase/firestore/publicEvents.ts')).toContain('live: isIndexableLiveEvent(raw, now)')
    expect(read('lib/firebase/firestore/publicEvents.ts')).toContain('const isPast = (k: (typeof kept)[number]) => !k.live')
  })
})
