// RD-DOWNLOADS-01 · "Downloads" section — Ticket + Certificate links on the Event Details page.
//
// Pins, for the Conference, Custom and Sports (running + team) templates:
//   1. the section renders BY DEFAULT (no organizer setting, no certificate needed);
//   2. both links point at the EXISTING lookup pages — /events/[slug]/download-ticket and
//      /events/[slug]/certificates — and those page files exist (no new download route);
//   3. the links carry only the event slug: no query string, no API path, no registration,
//      ticket or certificate identifier, so nothing about an attendee is exposed;
//   4. outside a public lifecycle state (where the Certificate Center would 404) both cards
//      render as unavailable, not as links;
//   5. each template keeps its own section idiom (no forced identical look).
//
// Every template is rendered from an events/{slug} DOCUMENT through the one projection the
// public page uses (buildEventPageProps), then through the real TemplateRouter.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement, Fragment, type ReactNode } from 'react'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('next/navigation', () => ({ usePathname: () => '/events/x', useRouter: () => ({ push: () => {} }), useSearchParams: () => new URLSearchParams() }))
// The framework is page chrome (navbar, footer, lifecycle banner). Shell templates pass
// children; Team Sports is composed and passes slots — render both so its slot is exercised.
vi.mock('@/components/event-templates/EventDetailsFramework', () => ({
  EventDetailsFramework: ({ children, slots }: { children?: ReactNode; slots?: Record<string, ReactNode> }) =>
    createElement(Fragment, null, slots?.beforeRegistration, children, slots?.afterAbout, slots?.beforeEventInfo),
}))

import { buildEventPageProps, type EventPageData } from '@/lib/events/eventPageProps'
import { TemplateRouter } from '@/components/event-templates/TemplateRouter'
import {
  attendeeDownloadItems, certificateCenterHref, downloadTicketHref, DOWNLOADS_SECTION_ID, DOWNLOADS_UNAVAILABLE_NOTE,
} from '@/components/event-templates/shared/registration/AttendeeDownloads'
import { downloadTicketHref as existingTicketHref } from '@/components/event-templates/shared/registration/DownloadTicketLink'
import type { PublishedEvent } from '@/lib/firebase/firestore/events'

const ROOT = resolvePath(__dirname, '../..')
const read = (p: string) => readFileSync(resolvePath(ROOT, p), 'utf8').replace(/\r\n/g, '\n')

const text = (html: string) =>
  html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ')

function eventDoc(slug: string, eventType: string, eventSubtype: string | null, lifecycleStatus = 'published'): PublishedEvent {
  return {
    slug, uid: 'org', draftId: 'd', eventType, eventSubtype, visibility: 'public',
    pricing: {
      eventType: 'paid',
      passes: [{ id: 'ga', name: 'General', description: '', price: 500, quantity: 100, unlimited: false, status: 'active', visibility: 'public' }],
    },
    eventDetails: {
      info: { name: 'Downloads Test', tagline: 'A tagline', shortDesc: 'Short.', fullDesc: 'Long description.', language: 'en', dressCode: '' },
      media: { coverBanner: { source: 'url', value: 'https://cdn.example.invalid/c.jpg' }, galleryImages: [], promoVideoUrl: '' },
      schedule: { startDate: '2099-05-01', startTime: '07:00', endDate: '2099-05-01', endTime: '12:00', timezone: 'Asia/Kolkata', agenda: [] },
      venue: { type: 'physical', physical: { name: 'City Grounds', addressLine1: '1 Road', city: 'Chennai', state: 'TN', pincode: '600001', country: 'India', mapsLink: '' } },
      organizer: { name: 'Org', email: 'o@example.invalid', phone: '', website: '', logoUrl: '', social: {} },
      support: { supportEmail: 'help@example.invalid', supportPhone: '', faqUrl: '', termsUrl: '', privacyPolicyUrl: '', refundPolicyUrl: '' },
      seo: { urlSlug: slug, metaTitle: '', metaDescription: '', keywords: [] },
      publicPage: {}, typeDetails: null,
    },
    planType: 'paid_event', capacityPlan: 'unlimited' as never, totalCapacity: null,
    registrationForm: null, accessControl: null,
    lifecycleStatus: lifecycleStatus as never, publishedAt: null, updatedAt: null,
  } as unknown as PublishedEvent
}

const DATA: EventPageData = { counter: null, linkedCampaign: null, exhibitorDirectory: [] }
const render = (ev: PublishedEvent) => renderToStaticMarkup(createElement(TemplateRouter, buildEventPageProps(ev.slug, ev, DATA).props))

/** The markup of the Downloads section only. */
function section(html: string): string {
  const start = html.indexOf(`id="${DOWNLOADS_SECTION_ID}"`)
  if (start < 0) return ''
  const open = html.lastIndexOf('<section', start)
  const close = html.indexOf('</section>', start)
  return html.slice(open, close + '</section>'.length)
}

const TEMPLATES = [
  { name: 'Conference',          type: 'conference', subtype: null,      file: 'components/event-templates/conference/ConferenceDownloads.tsx' },
  { name: 'Custom',              type: 'custom',     subtype: null,      file: 'components/event-templates/custom/CustomDownloads.tsx' },
  { name: 'Sports (running)',    type: 'sports',     subtype: 'running', file: 'components/event-templates/sports/editorial/SportsDownloads.tsx' },
  { name: 'Sports (team)',       type: 'sports',     subtype: 'football', file: 'components/event-templates/sports/TeamSportsTemplate.tsx' },
] as const

// ═══ Destinations ════════════════════════════════════════════════════════════

describe('destinations — the existing lookup pages, nothing new', () => {
  it('ticket and certificate hrefs are the existing routes, and their page files exist', () => {
    expect(downloadTicketHref('city-run')).toBe('/events/city-run/download-ticket')
    expect(certificateCenterHref('city-run')).toBe('/events/city-run/certificates')
    expect(downloadTicketHref).toBe(existingTicketHref)   // the one ticket href, re-used — not a copy
    expect(existsSync(resolvePath(ROOT, 'app/events/[slug]/download-ticket/page.tsx'))).toBe(true)
    expect(existsSync(resolvePath(ROOT, 'app/events/[slug]/certificates/page.tsx'))).toBe(true)
  })

  it('encodes the slug, and carries nothing but the slug', () => {
    expect(certificateCenterHref('a b/c')).toBe('/events/a%20b%2Fc/certificates')
    for (const item of attendeeDownloadItems('city-run', 'published')) {
      expect(item.href).not.toMatch(/[?#]|\/api\//)
    }
  })

  it('is live in every public lifecycle state, unavailable otherwise (the Certificate Center 404s there)', () => {
    for (const ls of ['published', 'registration_closed', 'completed', 'cancelled']) {
      expect(attendeeDownloadItems('e', ls).map(i => i.href)).toEqual(['/events/e/download-ticket', '/events/e/certificates'])
    }
    for (const ls of ['draft', 'pending_review', 'postponed', '', undefined, null]) {
      expect(attendeeDownloadItems('e', ls).map(i => i.href)).toEqual([null, null])
    }
    expect(attendeeDownloadItems('', 'published').map(i => i.href)).toEqual([null, null])
  })

  it('the shared module is presentational: no fetch, no API call, no client directive', () => {
    const src = read('components/event-templates/shared/registration/AttendeeDownloads.tsx')
    expect(src).not.toMatch(/fetch\(|\/api\/|^['"]use client['"]/m)
  })
})

// ═══ Every template ══════════════════════════════════════════════════════════

describe.each(TEMPLATES)('$name template', ({ type, subtype, file }) => {
  const slug = `dl-${type}-${subtype ?? 'x'}`

  it('renders the Downloads section by default, with both links to the right pages', () => {
    const s = section(render(eventDoc(slug, type, subtype)))
    expect(s).not.toBe('')
    const t = text(s)
    expect(t).toContain('Download Ticket')
    expect(t).toContain('Download Certificate')
    expect(s).toContain(`href="/events/${slug}/download-ticket"`)
    expect(s).toContain(`href="/events/${slug}/certificates"`)
    expect(s.match(/data-attendee-download="(ticket|certificate)"/g)).toHaveLength(2)
    expect(s).not.toContain('data-unavailable')
  })

  it('links nowhere else from the section (no API path, no file, no identifier)', () => {
    const s = section(render(eventDoc(slug, type, subtype)))
    const hrefs = [...s.matchAll(/href="([^"]+)"/g)].map(m => m[1])
    expect(hrefs.sort()).toEqual([`/events/${slug}/certificates`, `/events/${slug}/download-ticket`])
  })

  it('stays rendered — unavailable, not linked — when the event is not public', () => {
    const s = section(render(eventDoc(slug, type, subtype, 'pending_review')))
    expect(s).not.toBe('')
    expect(s).not.toMatch(/href="\/events\/[^"]+\/(download-ticket|certificates)"/)
    expect(s.match(/data-unavailable="true"/g)).toHaveLength(2)
    expect(text(s)).toContain(DOWNLOADS_UNAVAILABLE_NOTE)
  })

  it('still offers both links on a completed event (certificates are collected afterwards)', () => {
    const s = section(render(eventDoc(slug, type, subtype, 'completed')))
    expect(s).toContain(`href="/events/${slug}/certificates"`)
    expect(s).toContain(`href="/events/${slug}/download-ticket"`)
  })

  it('uses the template’s own section idiom', () => {
    const src = read(file)
    if (type === 'conference')                   expect(src).toMatch(/ConfSection[\s\S]*SectionHead[\s\S]*CARD/)
    if (type === 'custom')                       expect(src).toMatch(/LuxeBlock[\s\S]*LUXE_CARD/)
    if (type === 'sports' && subtype === 'running') expect(src).toMatch(/SportsSection[\s\S]*SectionHead[\s\S]*RAIL_PANEL/)
    if (type === 'sports' && subtype !== 'running') expect(src).toMatch(/SectionShell[\s\S]*SectionHeader[\s\S]*AttendeeDownloadCards/)
  })
})

// ═══ Placement + navigation ══════════════════════════════════════════════════

describe('placement and in-page navigation', () => {
  it('Conference: a numbered band before Support / FAQ, listed in the section bar', () => {
    const src = read('components/event-templates/conference/ConferenceTemplate.tsx')
    expect(src).toMatch(/'downloads',\n\s*showFaqB && 'faq'/)
    expect(src).toContain("downloads: 'Downloads'")
    expect(src.indexOf('<ConferenceDownloads')).toBeLessThan(src.indexOf('<ConferenceFAQ'))
  })

  it('Custom: in the main column, before “Good to know”', () => {
    const src = read('components/event-templates/custom/CustomTemplate.tsx')
    expect(src.indexOf('<CustomDownloads')).toBeGreaterThan(src.indexOf('<SponsorsBlock'))
    expect(src.indexOf('<CustomDownloads')).toBeLessThan(src.indexOf('<EssentialsBlock'))
  })

  it('Sports (running): before the FAQ, listed in the section nav before Good to Know', () => {
    const src = read('components/event-templates/sports/SportsTemplate.tsx')
    expect(src.indexOf('<SportsDownloads')).toBeLessThan(src.indexOf('<FAQShowcase'))
    expect(src).toMatch(/\{ id: 'downloads',\s+label: 'Downloads' \},\n\s*\{ id: 'event-info'/)
  })

  it('Sports (team): the framework renders the new slot just before “Good to know”, and only when given', () => {
    const fw = read('components/event-templates/EventDetailsFramework.tsx')
    expect(fw).toMatch(/\{slots\?\.beforeEventInfo\}\n\n\s*<EventInfoSection/)
    expect(read('components/event-templates/sports/TeamSportsTemplate.tsx')).toContain('beforeEventInfo:    <DownloadsSection')
  })

  it('no other template gains the section (scope: Conference, Custom, Sports)', () => {
    for (const [type, sub] of [['community', null], ['workshop', null], ['meetup', null], ['awards', null]] as const) {
      expect(section(render(eventDoc(`o-${type}`, type, sub)))).toBe('')
    }
  })
})
