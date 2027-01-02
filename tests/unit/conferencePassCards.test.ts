// RD-CONF-PASS-01 · RD-CONF-FAQ-01 · RD-CONF-NET-01 · RD-CD-02 — the Conference template's passes, FAQs and
// networking band, plus the sales-date labels of every template that printed "Invalid Date" (unit).
//
// Server-rendered (renderToStaticMarkup): what a visitor receives BEFORE any JavaScript runs — which is
// also what proves the pass cards no longer depend on a script to become visible. All dates are far-future,
// so nothing here expires with the wall clock. No browser is involved: layout is asserted through the
// responsive classes the markup carries, not through pixels.

import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

vi.mock('@/components/event-templates/shared/hero/useHeroCountdown', () => ({
  useHeroCountdown: () => ({ d: 0, h: 0, m: 0, s: 0, done: true }),
}))
// the page-props modules read Firestore; every read here finds nothing
vi.mock('@/lib/firebase/admin', () => {
  const snap = { exists: false, empty: true, docs: [], data: () => undefined }
  const node: unknown = new Proxy(function () {}, {
    get: (_t, k) => (k === 'then' ? undefined : k === 'get' ? async () => snap : node),
    apply: () => node,
  })
  return { adminDb: node, adminAuth: node }
})

const { ConferenceTickets, fmtDateShort, DESCRIPTION_CLAMP_CHARS } = await import('@/components/event-templates/conference/ConferenceTickets')
const { ConferenceFAQ, conferenceFaqs } = await import('@/components/event-templates/conference/ConferenceFAQ')
const { ConferenceNetworking, networkingPersonas } = await import('@/components/event-templates/conference/ConferenceNetworking')
const { ConferenceAgenda } = await import('@/components/event-templates/conference/ConferenceAgenda')
const { AwardsTickets } = await import('@/components/event-templates/awards/AwardsTickets')
const { CulturalTickets } = await import('@/components/event-templates/cultural/CulturalTickets')
const { ExhibitionPasses } = await import('@/components/event-templates/exhibition/ExhibitionPasses')
const { WorkshopEnrollment } = await import('@/components/event-templates/workshop/WorkshopEnrollment')
const { TicketSection } = await import('@/components/event-templates/shared/registration/TicketSection')
const { TemplateRouter } = await import('@/components/event-templates/TemplateRouter')
const { buildEventPageProps } = await import('@/lib/events/eventPageProps')
const { PASS_TONES, HEADER_LABEL_ALPHA, assignPassTones } = await import('@/components/event-templates/conference/editorial/passTones')
const { FEES_ADDED_AT_CHECKOUT_NOTE, FEES_ADDED_AT_CHECKOUT_NOTE_SHORT, TAX_INCLUSIVE_NOTE } = await import('@/lib/pricing/copy')
import type { PassPublic } from '@/components/event-templates/types'
import type { PassAvailability } from '@/lib/registrations/types'
import type { PublishedEvent } from '@/lib/firebase/firestore/events'
import type { EventPageData } from '@/lib/events/eventPageProps'

// ─── fixtures ────────────────────────────────────────────────────────────────────

const mk = (id: string, x: Partial<PassPublic> = {}): PassPublic => ({
  id, name: `Pass ${id}`, description: '', price: 1000, quantity: 100, unlimited: false, status: 'active', ...x,
})
const av = (passId: string, status: PassAvailability['status'], remaining: number | null = 10): PassAvailability => ({
  passId, passCapacity: 100, passCount: 0, eventCapacity: null, eventTotalCount: 0, remaining, status,
})
const tickets = (passes: PassPublic[], x: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(ConferenceTickets, {
  passes, isFreeEvent: false, slug: 'summit', availability: {}, registrationOpen: true, closedMessage: '', ...x,
}))
/** Each pass card's markup, in order. */
const cards = (html: string) => html.split('data-pass-card').slice(1)
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/\s+/g, ' ')

// ─── WCAG 2.x contrast ─────────────────────────────────────────────────────────────

const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))
const lum = (c: number[]) => {
  const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const ratio = (a: number[], b: number[]) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
const over = (fg: number[], bg: number[], alpha: number) => fg.map((v, i) => v * alpha + bg[i] * (1 - alpha))
const WHITE = [255, 255, 255]
const AA = 4.5

// ─── dates (RD-CD-02) ─────────────────────────────────────────────────────────────

describe('sales dates — never "Invalid Date"', () => {
  it('fmtDateShort reads date-only AND datetime-local values, and blanks anything else', () => {
    expect(fmtDateShort('2098-08-14')).toBe(new Date(2098, 7, 14).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }))
    expect(fmtDateShort('2098-08-14T18:30')).toBe(fmtDateShort('2098-08-14'))
    for (const bad of [undefined, '', 'soon', '2098-13-40', '14/08/2098']) expect(fmtDateShort(bad)).toBe('')
  })

  it('a datetime sales end prints a real date on the Conference card', () => {
    const html = tickets([mk('a', { salesEndDate: '2098-08-14T18:30', saleState: 'open' })])
    expect(html).not.toContain('Invalid Date')
    expect(text(html)).toContain(`Sales end ${fmtDateShort('2098-08-14')}`)
  })

  const other = {
    Awards: AwardsTickets, Cultural: CulturalTickets, Exhibition: ExhibitionPasses, Workshop: WorkshopEnrollment,
  } as const
  for (const [name, C] of Object.entries(other)) {
    it(`${name}: date-only and datetime sales ends both print "Closes <date>"`, () => {
      for (const salesEndDate of ['2098-08-14', '2098-08-14T18:30']) {
        const html = renderToStaticMarkup(createElement(C as never, {
          passes: [mk('a', { salesEndDate })], isFreeEvent: false, slug: 's', availability: {}, registrationOpen: true, closedMessage: '',
        }))
        expect(html, `${name} ${salesEndDate}`).not.toContain('Invalid Date')
        expect(text(html), `${name} ${salesEndDate}`).toContain(`Closes ${new Date(2098, 7, 14).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`)
      }
    })
  }

  it('Conference agenda: day tabs show real dates for every stored session date', () => {
    const s = (id: string, date: string) => ({ id, title: `Talk ${id}`, date, startTime: '09:00', endTime: '10:00', speakerIds: [] })
    const html = renderToStaticMarkup(createElement(ConferenceAgenda, {
      agenda: [s('1', '2098-08-14'), s('2', '2098-08-15')] as never, speakers: [], tracks: [],
    }))
    expect(html).not.toContain('Invalid Date')
  })

  it('source guard: none of the five files parses dates by splitting on "-" any more', () => {
    for (const f of ['awards/AwardsTickets', 'cultural/CulturalTickets', 'exhibition/ExhibitionPasses', 'workshop/WorkshopEnrollment', 'conference/ConferenceAgenda', 'conference/ConferenceTickets']) {
      const src = readFileSync(resolve(process.cwd(), `components/event-templates/${f}.tsx`), 'utf8')
      expect(src, f).not.toMatch(/\.split\(\s*'-'\s*\)/)
      expect(src, f).toContain('parseCalendarDate')
    }
  })
})

// ─── featured pass ──────────────────────────────────────────────────────────────────

describe('featured pass — only the organiser\'s choice', () => {
  const three = [mk('a', { price: 500 }), mk('b', { price: 1500 }), mk('c', { price: 4000 })]

  it('nothing flagged ⇒ no card is "Recommended", none is "Most popular", none wears the gradient', () => {
    const html = tickets(three)
    expect(html).not.toContain('Recommended')
    expect(html).not.toContain('Most popular')
    expect(html).not.toContain('data-pass-tone="featured"')
  })

  it('the flagged pass — and only it — is "Recommended" on the RegisterDesk gradient', () => {
    const html = tickets(three.map(p => p.id === 'a' ? { ...p, featured: true } : p))
    const cs = cards(html)
    expect(cs[0]).toContain('Recommended')
    expect(cs[0]).toContain('data-pass-tone="featured"')
    expect(cs[0]).toContain('var(--action-gradient)')
    for (const c of cs.slice(1)) { expect(c).not.toContain('Recommended'); expect(c).not.toContain('var(--action-gradient)') }
  })

  it('a flagged pass that cannot be bought is not recommended (sold out, not yet on sale, sale ended)', () => {
    for (const [x, availability] of [
      [{}, { b: av('b', 'sold_out', 0) }],
      [{ saleState: 'scheduled' as const }, {}],
      [{ saleState: 'ended' as const }, {}],
    ] as const) {
      const html = tickets(three.map(p => p.id === 'b' ? { ...p, featured: true, ...x } : p), { availability })
      expect(html).not.toContain('Recommended')
    }
  })

  it('a single pass is never "Recommended" (there is nothing to compare it with)', () => {
    expect(tickets([mk('a', { featured: true })])).not.toContain('Recommended')
  })
})

// ─── sale state ─────────────────────────────────────────────────────────────────────

describe('sale state — no dead-end purchase buttons', () => {
  const register = (c: string) => c.includes('/register')

  it('open ⇒ a register link; scheduled ⇒ "Sales open <date>" and no link; ended ⇒ "Sales closed" and no link', () => {
    const html = tickets([
      mk('a', { saleState: 'open', salesEndDate: '2098-08-20' }),
      mk('b', { saleState: 'scheduled', salesStartDate: '2098-08-01T10:00' }),
      mk('c', { saleState: 'ended', salesEndDate: '2098-06-01' }),
    ])
    const [a, b, c] = cards(html)
    expect(register(a)).toBe(true)
    expect(text(a)).toContain('Get this pass')
    expect(register(b)).toBe(false)
    expect(text(b)).toContain(`Sales open ${fmtDateShort('2098-08-01')}`)
    expect(text(b)).not.toContain('Get this pass')
    expect(register(c)).toBe(false)
    expect(text(c)).toContain('Sales closed')
    expect(text(c)).not.toContain('Sales end')
    // status is a LABEL, not a colour: every pass keeps its own tone (owner, 2027-01-02)
    expect(c).toContain('data-pass-status="ended"')
    expect(b).toContain('data-pass-status="scheduled"')
    expect(a).not.toContain('data-pass-status')
    for (const x of [a, b, c]) expect(x).not.toMatch(/data-pass-tone="(graphite|slate)"/)
    expect(b).toContain('aria-disabled="true"')
    expect(c).toContain('aria-disabled="true"')
  })

  it('a scheduled pass without a start date still explains itself', () => {
    expect(text(tickets([mk('a', { saleState: 'scheduled' })]))).toContain('Sales open soon')
  })

  it('sold out ⇒ "Sold out" pill + disabled stub, no link, the pass KEEPS its colour, and nothing is dimmed', () => {
    const passes = [mk('a', { price: 999, saleState: 'open' }), mk('b', { price: 4999, saleState: 'open' })]
    const open = cards(tickets(passes))
    const [c, d] = cards(tickets(passes, { availability: { a: av('a', 'sold_out', 0) } }))
    expect(register(c)).toBe(false)
    expect(register(d)).toBe(true)
    expect(text(c)).toContain('Sold out')
    expect(c).toContain('data-pass-status="sold_out"')
    expect(c).toContain('aria-disabled="true"')
    expect(c.match(/data-pass-tone="(\w+)"/)![1]).toBe(open[0].match(/data-pass-tone="(\w+)"/)![1])
    expect(c).not.toMatch(/\bopacity-(?:[1-7]0)\b|opacity:\s*0\.[0-7]/)   // no dimming (the lanyard's opacity-90 is decoration)
    expect(c).not.toMatch(/opacity-60|opacity:\s*0\.6/)
  })

  it('a pass with no saleState (older projections) behaves as open', () => {
    expect(register(cards(tickets([mk('a')]))[0])).toBe(true)
  })
})

// ─── fee labels ─────────────────────────────────────────────────────────────────────

describe('fee messaging follows the event\'s attendee payment mode', () => {
  const p = [mk('a', { saleState: 'open' }), mk('b', { price: 3000, saleState: 'open' })]

  it('organiser absorbs fees ⇒ tax-inclusive wording only', () => {
    const t = text(tickets(p, { attendeePaysFees: false }))
    expect(t).toContain(TAX_INCLUSIVE_NOTE)
    expect(t).toContain('incl. all taxes')
    expect(t).not.toContain(FEES_ADDED_AT_CHECKOUT_NOTE_SHORT)
    expect(t).not.toContain(FEES_ADDED_AT_CHECKOUT_NOTE)
  })

  it('attendee pays fees ⇒ "+ platform fees at checkout", never "incl. all taxes"', () => {
    const t = text(tickets(p, { attendeePaysFees: true }))
    expect(t).toContain(FEES_ADDED_AT_CHECKOUT_NOTE)
    expect(t).toContain(FEES_ADDED_AT_CHECKOUT_NOTE_SHORT)
    expect(t).not.toContain('incl. all taxes')
  })

  it('a free event carries no price note at all', () => {
    const t = text(tickets([mk('a', { price: 0 })], { isFreeEvent: true, attendeePaysFees: true }))
    expect(t).not.toContain(FEES_ADDED_AT_CHECKOUT_NOTE_SHORT)
    expect(t).not.toContain('incl. all taxes')
    expect(t).toContain('Register free')
  })
})

// ─── unsupported claims ──────────────────────────────────────────────────────────────

describe('no unsupported marketing claims', () => {
  it('no "Group discounts" on the Conference passes or the shared ticket section', () => {
    expect(text(tickets([mk('a'), mk('b')]))).not.toMatch(/group discount/i)
    const shared = renderToStaticMarkup(createElement(TicketSection as never, {
      passes: [mk('a'), mk('b')], isFreeEvent: false, slug: 's', availability: {}, registrationOpen: true, closedMessage: '',
    }))
    expect(text(shared)).not.toMatch(/group discount/i)
  })

  it('"Limited seats available" only when some listed pass is limited', () => {
    expect(text(tickets([mk('a', { unlimited: true, quantity: null }), mk('b', { unlimited: true, quantity: null })]))).not.toContain('Limited seats')
    expect(text(tickets([mk('a', { unlimited: true, quantity: null }), mk('b')]))).toContain('Limited seats available')
  })

  it('the networking band renders nothing without organiser personas — no hard-coded audience', () => {
    expect(renderToStaticMarkup(createElement(ConferenceNetworking, {}))).toBe('')
    expect(renderToStaticMarkup(createElement(ConferenceNetworking, { personas: [{ title: '  ' }] }))).toBe('')
    const html = renderToStaticMarkup(createElement(ConferenceNetworking, { personas: [{ title: 'Hospital CIOs', description: 'Who run clinical IT.', tags: ['IT', ' '] }] }))
    expect(text(html)).toContain('Hospital CIOs')
    expect(text(html)).not.toMatch(/Investors|Founders|deploying capital/)
    expect(networkingPersonas([{ title: 'X', tags: ['a', ' ', ''] }])[0].tags).toEqual(['a'])
  })
})

// ─── FAQs ───────────────────────────────────────────────────────────────────────────

describe('FAQs — the organiser\'s own, never invented', () => {
  const base = { faqUrl: '', supportEmail: '', supportPhone: '', termsUrl: '', refundPolicyUrl: '', privacyPolicyUrl: '' }
  const items = [
    { id: 'q2', question: 'Is parking available?', answer: 'Yes — basement P2.\nValet from 8am.', enabled: true, displayOrder: 2 },
    { id: 'q1', question: 'Do I need ID?', answer: 'Government photo ID.', enabled: true, displayOrder: 1 },
    { id: 'q3', question: 'Hidden one', answer: 'No.', enabled: false, displayOrder: 0 },
    { id: 'q4', question: 'No answer yet', answer: '   ', enabled: true },
  ]

  it('conferenceFaqs keeps enabled, answered questions in displayOrder', () => {
    expect(conferenceFaqs(items as never).map(f => f.id)).toEqual(['q1', 'q2'])
    expect(conferenceFaqs(undefined)).toEqual([])
  })

  it('renders the organiser questions and answers (line breaks kept), and nothing generic', () => {
    const html = renderToStaticMarkup(createElement(ConferenceFAQ, { ...base, items: items as never }))
    const t = text(html)
    expect(t).toContain('Do I need ID?')
    expect(t).toContain('Is parking available?')
    expect(t.indexOf('Do I need ID?')).toBeLessThan(t.indexOf('Is parking available?'))
    expect(t).not.toContain('Hidden one')
    expect(t).not.toContain('No answer yet')
    expect(t).not.toMatch(/group discount|hybrid|How do I register/i)
    // answers sit in a collapsed accordion (unchanged behaviour): they are opened by a click, so the
    // server markup carries the questions; the answers are asserted through conferenceFaqs + the source.
    expect(conferenceFaqs(items as never)[1].a).toBe('Yes — basement P2.\nValet from 8am.')
    const src = readFileSync(resolve(process.cwd(), 'components/event-templates/conference/ConferenceFAQ.tsx'), 'utf8')
    expect(src).toMatch(/whitespace-pre-line[^>]*>\{a\}/)
    expect(src).not.toContain('CONFERENCE_FAQS')
  })

  it('an FAQ link alone is a link — it no longer conjures five generic answers', () => {
    const html = renderToStaticMarkup(createElement(ConferenceFAQ, { ...base, faqUrl: 'https://example.invalid/faq' }))
    expect(html).toContain('https://example.invalid/faq')
    expect(html).not.toContain('aria-expanded')
    expect(text(html)).not.toMatch(/group discount|hybrid/i)
  })

  it('no questions, links, contact or policies ⇒ the band is not rendered', () => {
    expect(renderToStaticMarkup(createElement(ConferenceFAQ, { ...base, items: [] }))).toBe('')
  })
})

// ─── colours ────────────────────────────────────────────────────────────────────────

describe('pass tones — a coordinated palette, every pair WCAG AA', () => {
  it('white and white/85 on every header; body ink on every tint', () => {
    for (const t of Object.values(PASS_TONES)) {
      const h = rgb(t.header)
      expect(ratio(WHITE, h), `${t.key} white`).toBeGreaterThanOrEqual(AA)
      expect(ratio(over(WHITE, h, HEADER_LABEL_ALPHA), h), `${t.key} white/85`).toBeGreaterThanOrEqual(AA)
      expect(ratio(h, rgb(t.tint)), `${t.key} check on tint`).toBeGreaterThanOrEqual(AA)
      expect(ratio(rgb('#47536B'), rgb(t.tint)), `${t.key} hero-ink-soft on tint`).toBeGreaterThanOrEqual(AA)
    }
  })

  it('the featured gradient: solid white clears AA at both stops (the card uses solid white there)', () => {
    for (const stop of ['#4F46E5', '#7C3AED']) expect(ratio(WHITE, rgb(stop)), stop).toBeGreaterThanOrEqual(AA)
    const [c] = cards(tickets([mk('a', { featured: true }), mk('b')]))
    expect(c).not.toContain('text-white/85')
  })

  it('status pills (white pill on any header) and the disabled stub (tone text on tone tint) clear AA', () => {
    // rose-700, slate-700, amber-800 on white
    for (const c of ['#BE123C', '#334155', '#92400E']) expect(ratio(rgb(c), WHITE), c).toBeGreaterThanOrEqual(AA)
    for (const t of Object.values(PASS_TONES)) expect(ratio(rgb(t.header), rgb(t.tint)), `${t.key} stub`).toBeGreaterThanOrEqual(AA)
    const src = readFileSync(resolve(process.cwd(), 'components/event-templates/conference/ConferenceTickets.tsx'), 'utf8')
    expect(src).toMatch(/bg-white[^']*'/)
    expect(src).toContain('text-rose-700')
    expect(src).not.toMatch(/import[^\n]*AvailabilityBadge/)     // its "Sold Out" (rose-600 on rose-100) is 3.91:1
    expect(ratio(rgb('#E11D48'), rgb('#FFE4E6'))).toBeLessThan(AA)   // why: documented, not guessed
  })

  it('the palette is distinct: seven tones, no two headers alike, no grey', () => {
    const hs = Object.values(PASS_TONES).map(t => t.header.toUpperCase())
    expect(new Set(hs).size).toBe(7)
    expect(Object.keys(PASS_TONES)).toEqual(['navy', 'burgundy', 'indigo', 'plum', 'teal', 'bronze', 'forest'])
  })

  it('assignPassTones: free ⇒ forest, one paid level ⇒ indigo, the top level ⇒ bronze, equal prices share a tone', () => {
    expect(Object.fromEntries(assignPassTones([{ id: 'f', price: 0, free: true }, { id: 'p', price: 900, free: false }]))).toEqual({ f: 'forest', p: 'indigo' })
    const m = assignPassTones([
      { id: 'a', price: 500, free: false }, { id: 'a2', price: 500, free: false },
      { id: 'b', price: 1500, free: false }, { id: 'c', price: 3000, free: false }, { id: 'd', price: 9000, free: false },
    ])
    expect(m.get('a')).toBe(m.get('a2'))
    expect(m.get('d')).toBe('bronze')
    expect(m.get('a')).toBe('navy')
    expect(m.get('b')).toBe('burgundy')
    expect(m.get('c')).toBe('indigo')
  })

  it('the approved six-pass mapping: Navy · Burgundy · Indigo · Plum · Teal · Bronze by price rank', () => {
    const six = [['student', 999], ['standard', 2499], ['pro', 4999], ['vip', 9999], ['early', 1999], ['team', 10999]] as const
    const m = assignPassTones(six.map(([id, price]) => ({ id, price, free: false })))
    expect(Object.fromEntries(m)).toEqual({ student: 'navy', early: 'burgundy', standard: 'indigo', pro: 'plum', vip: 'teal', team: 'bronze' })
  })

  it('consistent when pass ORDER changes (every permutation tested) and when prices change (rank, not position)', () => {
    const base = [{ id: 'a', price: 999 }, { id: 'b', price: 1999 }, { id: 'c', price: 2499 }, { id: 'd', price: 10999 }].map(p => ({ ...p, free: false }))
    const ref = Object.fromEntries(assignPassTones(base))
    const perms = (xs: typeof base): (typeof base)[] => xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map(r => [x, ...r]))
    for (const order of perms(base)) expect(Object.fromEntries(assignPassTones(order))).toEqual(ref)
    // a price change re-ranks, it never depends on the listing: raising "a" above "d" makes it the top (bronze)
    const bumped = Object.fromEntries(assignPassTones(base.map(p => p.id === 'a' ? { ...p, price: 20000 } : p)))
    expect(bumped.a).toBe('bronze')
    expect(bumped.b).toBe('navy')
    // every tone assignable to a paid pass below the top is distinct for up to five levels
    const five = [1, 2, 3, 4, 5, 6].map(i => ({ id: `p${i}`, price: i * 100, free: false }))
    const tones = [...assignPassTones(five).values()]
    expect(new Set(tones).size).toBe(6)
    // the rendered cards agree with the pure rule regardless of listing order
    const a = tickets([mk('x', { price: 999 }), mk('y', { price: 10999 })])
    const b = tickets([mk('y', { price: 10999 }), mk('x', { price: 999 })])
    expect([...a.matchAll(/data-pass-tone="(\w+)"/g)].map(m => m[1])).toEqual(['navy', 'bronze'])
    expect([...b.matchAll(/data-pass-tone="(\w+)"/g)].map(m => m[1])).toEqual(['bronze', 'navy'])
  })

  it('cards carry their tone, not eight identical navy badges', () => {
    const html = tickets([mk('a', { price: 500 }), mk('b', { price: 1500 }), mk('c', { price: 4000 })])
    expect(new Set([...html.matchAll(/data-pass-tone="(\w+)"/g)].map(m => m[1])).size).toBe(3)
    expect(html).not.toContain('bg-hero-ink ')
  })
})

// ─── layout, motion, long copy ───────────────────────────────────────────────────────

describe('layout and motion', () => {
  const grid = (n: number) => tickets(Array.from({ length: n }, (_, i) => mk(`p${i}`, { price: 500 * (i + 1) })))
  const ul = (html: string) => html.match(/<ul[^>]*data-pass-count[^>]*>/)![0]

  it('responsive grid per pass count: 1 centred, 2 paired, 4 in a row at xl, 9 in threes; phones swipe', () => {
    expect(ul(grid(1))).toContain('sm:grid-cols-1')
    expect(ul(grid(2))).toContain('sm:grid-cols-2')
    expect(ul(grid(4))).toContain('xl:grid-cols-4')
    expect(ul(grid(9))).toContain('lg:grid-cols-3')
    for (const n of [1, 2, 4, 9]) expect(ul(grid(n))).toMatch(/snap-x.*overflow-x-auto/)
  })

  it('cards are visible without JavaScript: no inline opacity:0, a CSS entrance class instead', () => {
    const html = grid(4)
    expect(html).not.toMatch(/opacity:\s*0[;"]/)
    for (const c of cards(html)) expect(c).toContain('rd-hero-fade')
  })

  it('the phone rail opens on the FIRST pass (first dot active), even when a later pass is featured', () => {
    const html = tickets([mk('a'), mk('b'), mk('c', { featured: true })])
    const dots = [...html.matchAll(/<span class="h-1\.5 rounded-full[^"]*"/g)].map(m => m[0])
    expect(dots).toHaveLength(3)
    expect(dots[0]).toContain('w-6')
    expect(dots[2]).not.toContain('w-6')
  })

  it('a long description is clamped with a "Read more" toggle; a short one is not', () => {
    const long = 'A'.repeat(DESCRIPTION_CLAMP_CHARS + 40)
    const [l, s] = cards(tickets([mk('a', { description: long }), mk('b', { description: 'Short.' })]))
    expect(text(l)).toContain('Read more')
    expect(l).toContain('line-clamp-2')
    expect(text(s)).not.toContain('Read more')
  })

  it('reduced motion: the CSS entrance is defined only under prefers-reduced-motion: no-preference', () => {
    const css = readFileSync(resolve(process.cwd(), 'app/globals.css'), 'utf8').replace(/\r\n/g, '\n')
    const at = css.indexOf('.rd-hero-fade {')
    expect(at).toBeGreaterThan(0)
    expect(css.lastIndexOf('@media (prefers-reduced-motion: no-preference)', at)).toBeGreaterThan(css.lastIndexOf('}\n}', at))
  })
})

// ─── the whole Conference page ───────────────────────────────────────────────────────

function conferenceEvent(x: { faq?: unknown[]; faqUrl?: string; featured?: boolean } = {}): PublishedEvent {
  return {
    slug: 'conf-pass', uid: 'org', draftId: 'd', eventType: 'conference', eventSubtype: null, visibility: 'public',
    pricing: {
      eventType: 'paid',
      passes: [
        { id: 'p1', name: 'Standard', description: '', price: 1000, quantity: 100, unlimited: false, status: 'active', visibility: 'public', salesEndDate: '2098-06-10T18:00' },
        { id: 'p2', name: 'Premium', description: '', price: 5000, quantity: 50, unlimited: false, status: 'active', visibility: 'public', ...(x.featured ? { featured: true } : {}) },
      ],
    },
    eventDetails: {
      info: { name: 'The Summit', tagline: 'Tag', shortDesc: 'Short', fullDesc: 'Full', language: 'English' },
      media: { coverBanner: { value: 'https://example.invalid/b.png' }, logo: { value: '' }, galleryImages: [] },
      schedule: { startDate: '2099-03-01', startTime: '09:00', endDate: '2099-03-02', endTime: '17:00', timezone: 'Asia/Kolkata', agenda: [] },
      venue: { type: 'physical', physical: { name: 'Hall', city: 'Chennai' } },
      organizer: { name: 'Org', email: 'org@rd.test' },
      typeDetails: {}, sponsors: [], faq: x.faq ?? [], support: x.faqUrl ? { faqUrl: x.faqUrl } : {},
    },
    planType: 'paid_event', capacityPlan: 'unlimited' as never, totalCapacity: 150,
    registrationForm: null, accessControl: null,
    lifecycleStatus: 'published' as never, publishedAt: null, updatedAt: null,
  } as unknown as PublishedEvent
}
const DATA: EventPageData = { counter: null, linkedCampaign: null, exhibitorDirectory: [] }
const page = (ev: PublishedEvent) => renderToStaticMarkup(createElement(TemplateRouter, buildEventPageProps(ev.slug, ev, DATA, {}).props))

describe('the Conference page end to end', () => {
  it('no networking band, no invented claims, no Invalid Date / NaN, no positional "Recommended"', () => {
    const html = page(conferenceEvent())
    const t = text(html)
    expect(html).not.toContain('id="networking"')
    expect(t).not.toMatch(/Investors & VCs|Founders & CEOs|group discount|Most popular/i)
    expect(t).not.toContain('Recommended')
    expect(t).not.toContain('Invalid Date')
    expect(t).not.toContain('NaN')
    expect(html).toContain('data-pass-card')
  })

  it('organiser FAQs reach the Conference page (they were dropped before)', () => {
    const html = page(conferenceEvent({ faq: [{ id: 'f1', question: 'Is lunch included?', answer: 'Yes, both days.', enabled: true }] }))
    expect(text(html)).toContain('Is lunch included?')
    expect(html).toContain('aria-expanded="false"')   // the answer opens on click (collapsed accordion)
  })

  it('an FAQ link with no questions shows the link, not generic answers', () => {
    const html = page(conferenceEvent({ faqUrl: 'https://example.invalid/faq' }))
    expect(html).toContain('https://example.invalid/faq')
    expect(text(html)).not.toMatch(/hybrid|group discount/i)
  })

  it('the organiser-featured pass is Recommended on the page', () => {
    expect(text(page(conferenceEvent({ featured: true })))).toContain('Recommended')
  })
})
