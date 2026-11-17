// M2-2 — the registration detail UI: RegistrationDetailView rendered to static markup (node env,
// no DOM library), the page's wiring (source), and the list's Details link.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'

// Firestore reads for the REAL M2-1 service (the real-M0 describe below); nothing else uses it.
const h = vi.hoisted(() => ({ docs: {} as Record<string, Record<string, unknown> | undefined> }))
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: { collection: (c: string) => ({
    doc: (id: string) => ({ get: async () => {
      const d = h.docs[`${c}/${id}`]
      return { exists: d !== undefined, id, data: () => d }
    } }),
      // M2-4 — the refund-history queries: equality on one field, served from the same in-memory docs
      where: (field: string, _op: string, value: unknown) => ({ limit: () => ({ get: async () => {
        const docs = Object.entries(h.docs).filter(([p, d]) => p.startsWith(`${c}/`) && (d as Record<string, unknown> | undefined)?.[field] === value)
        return { size: docs.length, docs: docs.map(([p, d]) => ({ id: p.slice(c.length + 1), data: () => d })) }
      } }) }),
  }) },
}))
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RegistrationDetailView } from '@/components/attendee/RegistrationDetailView'
import { RegistrationTable, RegistrationCards } from '@/components/attendee/RegistrationList'
import type { AttendeeRegistrationDetailResponse } from '@/lib/attendee/registrationDetailResponse'
import type { AttendeeRegistration } from '@/lib/attendee/data'

const ID = 'c1b6f3a2-4d5e-4f60-9a7b-8c9d0e1f2a3b'
const VALID = 'This ticket is valid for entry.', VOIDED = 'This ticket is no longer valid for entry.', INVALID = 'This ticket is not currently valid for entry.'
type Ticket = AttendeeRegistrationDetailResponse['ticket']
/** A ticket as the API might send it — the note/label may be anything (the view must not trust it). */
const tk = (t: Omit<Ticket, 'note' | 'label'> & { note?: unknown; label?: unknown }): Ticket => t as unknown as Ticket
const detail = (over: Partial<AttendeeRegistrationDetailResponse> = {}): AttendeeRegistrationDetailResponse => ({
  registrationId: ID, ticketCode: 'RD-ABCD2345',
  paymentStatusLabel: 'Paid', paymentTone: 'ok',
  registeredAt: '2026-10-01T10:00:00.000Z',
  pass: { name: '10K Run' },
  attendee: { name: 'Asha R', email: 'asha@example.test', phone: '+91 99999 00000' },
  ticket: { label: 'Confirmed', note: VALID, pageUrl: `/tickets/${ID}` },
  event: {
    slug: 'city-marathon', name: 'City Marathon', publiclyVisible: true,
    schedule: { startDate: '2099-03-01', startTime: '05:30', endDate: '2099-03-01', endTime: '11:00', timezone: 'Asia/Kolkata' },
    timing: 'upcoming',
    location: { type: 'hybrid', venueName: 'Stadium', address: '1 Main Rd', city: 'Tirupur', state: 'TN', country: 'India', onlinePlatform: 'Zoom' },
    imageUrl: 'https://cdn.example/banner.jpg', publicUrl: '/events/city-marathon',
  },
  ...over,
})
const render = (d: AttendeeRegistrationDetailResponse) => renderToStaticMarkup(createElement(RegistrationDetailView, { detail: d }))
/** The opening tag carrying data-testid=id (attribute order independent). */
const tagWith = (html: string, id: string) => html.match(new RegExp(`<[^>]*data-testid="${id}"[^>]*>`))?.[0] ?? ''
const testid = (html: string, id: string) => html.match(new RegExp(`<[^>]*data-testid="${id}"[^>]*>([^<]*)<`))?.[1] ?? null

describe('RegistrationDetailView — what it renders', () => {
  it('registration, event, ticket and payment sections with the service\'s values', () => {
    const html = render(detail())
    for (const t of ['City Marathon', 'RD-ABCD2345', '10K Run', 'Asha R', 'asha@example.test', '+91 99999 00000', 'Stadium, 1 Main Rd', 'Tirupur, TN, India', 'Online · Zoom', '05:30 – 11:00 (Asia/Kolkata)']) {
      expect(html, t).toContain(t)
    }
    expect(html).toContain('Back to registrations')
    expect(html).toMatch(/href="\/attendee\/registrations"/)
  })

  it('payment wording comes ONLY from paymentStatusLabel — the tone never changes the text', () => {
    const html = render(detail({ paymentTone: 'ok', paymentStatusLabel: 'Payment status unavailable' }))
    expect(testid(html, 'payment-label')).toBe('Payment status unavailable')
    expect(html).not.toMatch(/>Paid</)
    expect(html).not.toContain('>paid<')
  })

  it('M-3: paymentTone styles the badge; unknown / non-string / class-injection tones get NEUTRAL styling and never render', () => {
    const cls = (tone: unknown) => tagWith(render(detail({ paymentTone: tone as never })), 'payment-label')
    expect(cls('ok')).toContain('bg-accent-money-bg')
    expect(cls('refund')).toContain('bg-accent-critical-bg')
    expect(cls('pending')).toContain('bg-accent-pending-bg')
    for (const tone of ['captured', 'authorized', 'failed', 'paid', 'OK', ' ok', 'bg-red-500 text-white', '', null, undefined, 7, {}, ['ok']]) {
      const tag = cls(tone)
      expect(tag, JSON.stringify(tone)).toContain('bg-muted text-muted-foreground ring-border')
      expect(tag, JSON.stringify(tone)).not.toMatch(/bg-accent|bg-red-500|captured|authorized|failed/)
      const html = render(detail({ paymentTone: tone as never }))
      expect(html.replace(/<[^>]+>/g, ' '), JSON.stringify(tone)).not.toMatch(/captured|authorized|failed/)
    }
  })

  it('M-3: the view source uses ONLY paymentStatusLabel (text) and paymentTone (styling) — no raw payment status', () => {
    const src = readFileSync(resolve(__dirname, '../../components/attendee/RegistrationDetailView.tsx'), 'utf8')
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    expect(code).not.toMatch(/paymentStatus(?!Label)|paymentStatusView|updatedAt|pass\.id/)
    expect(code).toContain('d.paymentStatusLabel')
    expect(code).toContain('safePaymentTone(d.paymentTone)')
  })

  it('the view renders ONLY the three approved sentences, each exactly as sent', () => {
    for (const note of [VALID, VOIDED, INVALID]) {
      expect(testid(render(detail({ ticket: tk({ label: 'Pending', note, pageUrl: null }) })), 'ticket-note')).toBe(note)
    }
  })

  it('arbitrary, amount-bearing, near-miss, missing and non-string notes are REJECTED → "not currently valid"', () => {
    for (const note of [
      'Partially refunded: ₹200. Your registration and ticket remain valid.',               // M0's own notes
      'This registration was refunded (₹500). The ticket is no longer valid for entry.',
      'This ticket remains valid for entry.',                                                 // the retired wording
      'This ticket is valid for entry', ' This ticket is valid for entry.', 'this ticket is valid for entry.', 'This ticket is valid for entry. ',
      'pending_payment', '<b>VIP</b>', '', null, undefined, 42, true, {}, [VALID],
    ]) {
      const html = render(detail({ ticket: tk({ label: 'Confirmed', note, pageUrl: `/tickets/${ID}` }) }))
      expect(testid(html, 'ticket-note'), JSON.stringify(note)).toBe(INVALID)
      expect(html).not.toContain('₹')
      expect(html).not.toMatch(/Partially refunded|remains valid|pending_payment|VIP/)
    }
  })

  it('M-2: unknown, missing, non-string and malformed ticket labels read "Status unavailable" — the API response is not trusted', () => {
    for (const label of ['checked_in', 'confirmed', 'CONFIRMED', ' Confirmed', 'Confirmed ', '', undefined, null, 42, {}, ['Confirmed'], 'Refunded (₹500)',
      'Pending_payment', 'pending payment', 'payment pending', 'Payment pending ', 'PENDING_PAYMENT']) {
      const html = render(detail({ ticket: tk({ label, note: VALID, pageUrl: null }) }))
      expect(testid(html, 'ticket-label'), JSON.stringify(label)).toBe('Status unavailable')
    }
  })

  it('M2-7 · #2: M0 raw "pending_payment" label — and the API-translated "Payment pending" — read "Payment pending" (exact match only)', () => {
    for (const label of ['pending_payment', 'Payment pending']) {
      const html = render(detail({ ticket: tk({ label, note: INVALID, pageUrl: null }) }))
      expect(testid(html, 'ticket-label'), label).toBe('Payment pending')
      expect(html).not.toContain('pending_payment')
    }
  })
})

// ─── H-2 / M-2 with REAL M0 output ───────────────────────────────────────────
// The registration goes through the REAL M2-1 service (Firestore reads doubled) — so the ticket
// is exactly what M0 ticketValidity + attendeeTicketUrl produce — then through the API's own
// response builder (toAttendeeRegistrationResponse), and the view renders that. A second pass
// renders the UNSANITIZED service ticket (raw M0 label + amount-bearing M0 note): the view alone
// must still keep raw labels, amounts and wrong "valid" wording off the screen.
describe('RegistrationDetailView — real M0 ticket output (service → API builder → view)', () => {
  const RID = '4e5f6a7b-8c9d-4e0f-9a1b-2c3d4e5f6a7b'
  const EMAIL = 'asha@example.test'
  const service = async (over: Record<string, unknown>) => {
    h.docs = { [`registrations/${RID}`]: { attendee: { name: 'Asha', email: EMAIL }, eventSlug: 'no-such-event', eventName: 'City Run', passId: 'p', passName: '10K', status: 'confirmed', paymentStatus: 'paid', amount: 150_000, ticketCode: 'RD-REAL2345', registeredAt: null, ...over } }
    const { getAttendeeRegistrationDetail } = await import('@/lib/attendee/registrationDetail')
    return (await getAttendeeRegistrationDetail(RID, EMAIL))!
  }
  const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

  it.each([
    // [case, registration fields, expected label, expected note, ticket link?, M0 valid]
    ['confirmed',               {},                                                  'Confirmed',          VALID,   true,  true],
    ['waitlisted (M0 valid)',   { status: 'waitlisted' },                            'Waitlisted',         INVALID, false, true],
    ['pending_payment (M0 valid)', { status: 'pending_payment' },                    'Payment pending',    INVALID, false, true],   // M2-7 · #2 wording; still NOT valid
    ['checked_in (M0 valid)',   { status: 'checked_in' },                            'Status unavailable', INVALID, false, true],
    ['missing status (M0 valid)', { status: undefined },                             'Status unavailable', INVALID, false, true],
    ['pending',                 { status: 'pending' },                               'Pending',            INVALID, false, false],
    ['rejected',                { status: 'rejected' },                              'Not approved',       INVALID, false, false],
    ['cancelled (voided)',      { status: 'cancelled' },                             'Cancelled',          VOIDED,  false, false],
    ['FULL refund (voided)',    { paymentStatus: 'refunded', refundAmount: 50_000 }, 'Refunded',           VOIDED,  false, false],
    ['PARTIAL refund',          { gatewayRefundedPaise: 20_000 },                    'Confirmed',          VALID,   true,  true],
    ['refund in progress',      { paymentStatus: 'refund_pending' },                 'Confirmed · refund in progress', VALID, true, true],
    ['waitlisted refund in progress', { status: 'waitlisted', paymentStatus: 'refund_pending' }, 'Waitlisted · refund in progress', INVALID, false, true],
  ] as const)('%s', async (_c, over, label, note, link, m0Valid) => {
    const d = await service(over)
    const { ticketValidity } = await import('@/lib/registrations/ticketValidity')
    const { toAttendeeRegistrationResponse } = await import('@/lib/attendee/registrationDetailResponse')
    const m0 = ticketValidity(h.docs[`registrations/${RID}`] as never)
    expect(d.ticket.valid).toBe(m0Valid)                                     // M0's verdict, untouched
    expect({ valid: d.ticket.valid, voided: d.ticket.voided }).toEqual({ valid: m0.valid, voided: m0.voided })
    const api = toAttendeeRegistrationResponse(d)
    expect('status' in api).toBe(false)                                      // the browser never gets it
    expect(['paymentStatus', 'updatedAt'].filter(k => k in api)).toEqual([])
    expect(Object.keys(api.pass)).toEqual(['name'])
    expect(Object.keys(api.ticket).sort()).toEqual(['label', 'note', 'pageUrl'])     // M-4: no valid / voided
    expect(['ok', 'pending', 'refund', 'muted', 'unknown']).toContain(api.paymentTone)
    const html = render(api)
    expect(testid(html, 'ticket-label')).toBe(label)
    expect(testid(html, 'ticket-note')).toBe(note)
    expect(html.includes('data-testid="ticket-page-link"')).toBe(link)
    // the UNSANITIZED service ticket (raw M0 label, M0 note — maybe with ₹) is still made safe by the view
    const rawHtml = render({ ...api, ticket: tk({ ...d.ticket }) })
    expect(testid(rawHtml, 'ticket-note')).toBe(INVALID)   // M0's note (or null) is never an approved sentence
    for (const h2 of [html, rawHtml]) {
      const t = text(h2)
      // M2-3 — amounts are now shown, but ONLY in the Payment section: nowhere else (the ticket, the event) may carry ₹
      expect(text(h2.replace(/<section[^>]*aria-labelledby="sec-Payment"[\s\S]*?<\/section>/, ''))).not.toContain('₹')
      if (m0.note) expect(t).not.toContain(m0.note)                          // the M0 note is never shown
      for (const raw of ['pending_payment', 'pending payment', 'checked_in', 'checked in']) expect(t.toLowerCase()).not.toContain(raw)
    }
  })
})

describe('RegistrationDetailView — status, links, event, accessibility', () => {
  it('M-1: a raw registration status is never displayed — even if a response smuggled one in', () => {
    for (const status of ['pending_payment', 'confirmed', 'refunded', 'cancelled', 'weird_internal_state', 'unknown']) {
      const html = render({ ...detail({ ticket: tk({ label: 'Pending', note: INVALID, pageUrl: null }) }), status } as AttendeeRegistrationDetailResponse)
      const text = html.replace(/<[^>]+>/g, ' ')
      expect(text, status).not.toMatch(new RegExp(status.replace(/_/g, '[ _]'), 'i'))
    }
    // a refunded registration shows no "Confirmed" anywhere
    const refunded = render(detail({ paymentTone: 'refund', paymentStatusLabel: 'Refunded',
      ticket: tk({ label: 'Refunded', note: VOIDED, pageUrl: null }) }))
    expect(refunded.replace(/<[^>]+>/g, ' ')).not.toMatch(/confirmed/i)
  })

  it('the view source never reads a registration status', () => {
    const src = readFileSync(resolve(__dirname, '../../components/attendee/RegistrationDetailView.tsx'), 'utf8')
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    expect(code).not.toMatch(/\bd\.status\b|\.status\b(?!Label)/)
  })

  it('the ticket page link renders ONLY when ticket.pageUrl is present', () => {
    expect(tagWith(render(detail()), 'ticket-page-link')).toContain(`href="/tickets/${ID}"`)
    for (const t of [
      tk({ label: 'Refunded',  note: VOIDED,  pageUrl: null }),
      tk({ label: 'Cancelled', note: VOIDED,  pageUrl: null }),
      tk({ label: 'Pending',   note: INVALID, pageUrl: null }),
      tk({ label: 'Confirmed', note: VALID,   pageUrl: null }),   // valid but no usable code
    ]) {
      const html = render(detail({ ticket: t }))
      expect(html).not.toContain('ticket-page-link')
      expect(html).not.toContain('/tickets/')
    }
  })

  it('event image and public link only when the service sent them; non-public events show a fallback', () => {
    const hidden = render(detail({ event: { ...detail().event, publiclyVisible: false, schedule: null, timing: 'unscheduled', location: null, imageUrl: null, publicUrl: null } }))
    expect(hidden).not.toContain('event-image')
    expect(hidden).not.toContain('event-page-link')
    expect(hidden).toContain('Event details are not available.')
    const shown = render(detail())
    expect(shown).toMatch(/<img[^>]*src="https:\/\/cdn\.example\/banner\.jpg"[^>]*alt="City Marathon event banner"/)
    expect(tagWith(shown, 'event-page-link')).toContain('href="/events/city-marathon"')
  })

  it('no amounts, QR data, organizer data or raw ids appear', () => {
    const html = render(detail())
    expect(html).not.toMatch(/₹\d/)
    expect(html).not.toMatch(/qrValue|RD:city|organizer|formResponses|meeting/i)
    expect(html).not.toContain('p-10k')                                     // the pass name, not its id
  })

  it('a missing phone row is omitted rather than blank', () => {
    expect(render(detail({ attendee: { name: 'A', email: 'a@x.test', phone: null } }))).not.toContain('>Phone<')
  })

  it('links are keyboard-focusable, named, and show a focus ring', () => {
    const html = render(detail())
    expect(html).toContain('aria-label="View ticket and QR code for City Marathon"')
    expect(html).toContain('aria-label="View the City Marathon event page"')
    expect(html.match(/focus-visible:ring-2/g)!.length).toBeGreaterThanOrEqual(3)
  })
})

describe('the detail page wiring (source)', () => {
  const src = readFileSync(resolve(__dirname, '../../app/attendee/registrations/[id]/page.tsx'), 'utf8').replace(/\r\n/g, '\n')
  it('fetches ONLY the attendee API — no Firestore, no identity from the browser', () => {
    expect(src).toContain('attendeeFetchJson<{ registration: AttendeeRegistrationDetailResponse }>(`/api/attendee/registrations/${encodeURIComponent(id ?? \'\')}`)')
    // comments describe the rules; check the CODE
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    expect(code).not.toMatch(/firebase|firestore|adminDb|localStorage|sessionStorage/i)
    // no identity handling: no .email / uid identifier, no query params, no request body (UI copy may mention "email")
    expect(code).not.toMatch(/\.email\b|\buid\b|searchParams|method:\s*'(POST|PUT|PATCH)'|body:/)
  })
  it('401 → the shared once-only login redirect with this page as next; 404 → not found; other → Retry', () => {
    expect(src).toContain("if (r.kind === 'expired') { redirectToAttendeeLogin(href => router.replace(href), currentAttendeeLocation(), isCurrent); return }")
    expect(src).toContain("r.kind === 'error' && r.status === 404 ? { kind: 'not_found' } : { kind: 'error' }")
    expect(src).toContain('onRetry={load}')
    expect(src).toContain('if (!isCurrent()) return')
  })
})

describe('Registrations list — Details link (M2-2)', () => {
  const item = (id: string, over: Partial<AttendeeRegistration> = {}): AttendeeRegistration => ({
    registrationId: id, eventName: `Event ${id}`, eventSlug: 'ev', status: 'confirmed', registeredAt: '2026-10-01T00:00:00Z',
    ticketCode: 'RD-1', paymentStatus: 'paid', amountPaid: 1_000, eventDate: null, eventTiming: 'upcoming',
    refundLabel: null, refundedPaise: 0, ticketPageUrl: null, ...over,
  })
  const items = [item('r1', { ticketPageUrl: '/tickets/r1' }), item('r2'), item('r/3')]
  for (const [name, html] of [
    ['table', renderToStaticMarkup(createElement(RegistrationTable, { items }))],
    ['cards', renderToStaticMarkup(createElement(RegistrationCards, { items }))],
  ] as const) {
    it(`${name}: every registration links to its detail page (id encoded), named per event; ticket links unchanged`, () => {
      expect([...html.matchAll(/href="(\/attendee\/registrations\/[^"]+)"/g)].map(m => m[1])).toEqual(['/attendee/registrations/r1', '/attendee/registrations/r2', '/attendee/registrations/r%2F3'])
      expect(html).toContain('aria-label="View registration details for Event r1"')
      expect([...html.matchAll(/href="(\/tickets\/[^"]+)"/g)].map(m => m[1])).toEqual(['/tickets/r1'])
    })
  }
})
