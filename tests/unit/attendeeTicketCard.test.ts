// components/attendee/TicketCard — P-1 C1(a): a confirmed registration without a usable
// ticket code is listed, but offers NO PDF download (and therefore no QR).
// Rendered to static markup in the node test environment (no DOM library needed).

import { describe, it, expect } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AttendeeTicketCard } from '@/components/attendee/TicketCard'
import type { AttendeeTicket } from '@/lib/attendee/data'

const base: AttendeeTicket = {
  registrationId:      'reg-1',
  ticketCode:          'RD-K7QMAT3P',
  eventName:           'City Marathon',
  eventDate:           '2099-01-01',
  downloadUrl:         'https://app.test/api/tickets/reg-1/pdf?token=abc',
  ticketCodeAvailable: true,
  voided:              false,
  ticketPageUrl:       '/tickets/reg-1',
  eventTiming:         'upcoming',
}
const render = (t: AttendeeTicket) => renderToStaticMarkup(createElement(AttendeeTicketCard, { ticket: t }))

describe('attendee ticket card', () => {
  it('a ticket WITH a code renders the code and the PDF download, unchanged', () => {
    const html = render(base)
    expect(html).toContain('RD-K7QMAT3P')
    expect(html).toContain('Download Ticket')
    expect(html).toContain('href="https://app.test/api/tickets/reg-1/pdf?token=abc"')
    expect(html).not.toContain('Ticket code unavailable')
  })

  it.each([
    ['missing code', { ticketCode: '', downloadUrl: null, ticketCodeAvailable: false }],
    // Defence in depth: even if a URL were somehow present, an unavailable code never links it.
    ['unavailable flag with a stray URL', { ticketCode: '', downloadUrl: 'https://app.test/api/tickets/reg-1/pdf?token=abc', ticketCodeAvailable: false }],
    ['empty code but flag true', { ticketCode: '', downloadUrl: null, ticketCodeAvailable: true }],
  ])('a ticket with no usable code (%s) shows the note and NO download / PDF / QR action', (_l, patch) => {
    const html = render({ ...base, ...patch } as AttendeeTicket)
    expect(html).toContain('Ticket code unavailable — contact the organizer.')
    expect(html).not.toContain('Download Ticket')
    expect(html).not.toContain('/pdf')
    expect(html).not.toContain('token=')
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('Ticket Code')        // no code block either
    expect(html).toContain('City Marathon')          // the registration is still listed
  })
})

// M0 — a voided ticket (fully refunded / cancelled) is excluded server-side; should one ever
// reach the card, it must expose nothing usable at the gate.
describe('attendee ticket card — voided ticket (defence in depth)', () => {
  it.each([
    ['voided with a code and a stray URL', { voided: true }],
    ['voided without a code', { voided: true, ticketCode: '', downloadUrl: null, ticketCodeAvailable: false }],
  ])('%s → "not valid for entry", NO code, NO download, NO share', (_l, patch) => {
    const html = render({ ...base, ...patch } as AttendeeTicket)
    expect(html).toContain('This ticket is not valid for entry.')
    expect(html).not.toContain('Download Ticket')
    expect(html).not.toContain('/pdf')
    expect(html).not.toContain('token=')
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('RD-K7QMAT3P')
    expect(html).not.toMatch(/share/i)
    expect(html).toContain('City Marathon')
  })

  it('a valid (voided: false) ticket keeps its code and its PDF link', () => {
    const html = render({ ...base, voided: false })
    expect(html).toContain('href="https://app.test/api/tickets/reg-1/pdf?token=abc"')
    expect(html).not.toContain('not valid for entry')
  })
})

// M1-6 — "View ticket & QR": a link to the public ticket page (the QR is rendered THERE under
// M0's rules). Shown only for an available, non-voided ticket with a server-sent ticketPageUrl.
describe('attendee ticket card — View ticket & QR', () => {
  const link = (html: string) => html.match(/<a [^>]*data-testid="ticket-page-link"[^>]*>/)?.[0] ?? null

  it('a valid ticket shows View ticket & QR → its ticket page, and keeps the PDF download', () => {
    const html = render(base)
    expect(link(html)).toContain('href="/tickets/reg-1"')
    expect(html).toContain('View ticket &amp; QR')
    expect(html).toContain('href="https://app.test/api/tickets/reg-1/pdf?token=abc"')     // PDF unchanged
    expect(html).toContain('Download Ticket')
  })

  it('actions are named per event, keyboard-focusable links with a visible focus ring', () => {
    const html = render(base)
    expect(html).toContain('aria-label="View ticket and QR code for City Marathon"')
    expect(html).toContain('aria-label="Download ticket for City Marathon (PDF, opens in a new tab)"')
    expect(html.match(/focus-visible:ring-2/g)).toHaveLength(2)
  })

  it('a voided ticket hides it (even with a stray URL)', () => {
    const html = render({ ...base, voided: true })
    expect(link(html)).toBeNull()
    expect(html).not.toContain('/tickets/reg-1')
  })

  it('a missing / unusable code hides it (even with a stray URL)', () => {
    const html = render({ ...base, ticketCode: '', downloadUrl: null, ticketCodeAvailable: false })
    expect(link(html)).toBeNull()
    expect(html).not.toContain('/tickets/reg-1')
  })

  it('no ticketPageUrl from the server → no link, but the PDF download stays', () => {
    const html = render({ ...base, ticketPageUrl: null })
    expect(link(html)).toBeNull()
    expect(html).toContain('Download Ticket')
  })

  it('no QR data is rendered in the portal card', () => {
    const html = render(base)
    expect(html).not.toMatch(/<svg[^>]*role="img"[^>]*QR|qrValue|RD:/)
  })
})
