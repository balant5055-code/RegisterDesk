// M2-10 — the ONE rule for whether the public ticket surfaces (/tickets/[id] and the ticket PDF) may present a
// registration as a USABLE entry ticket: lib/tickets/publicTicketAccess. PURE — no Firestore.
//
// The rule adds nothing to M0: usable ⇔ status 'confirmed' ∧ M0 ticketValidity() does not void it ∧ a usable stored
// ticket code — exactly the attendee portal's ticket-link rule (lib/attendee/data isAttendeeTicket + usableTicketCode).
// Covers the nine M2-10 scenarios, cross-checks every combination against M0, and pins the page's source wiring.

import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/firebase/admin', () => ({ adminAuth: {}, adminDb: {} }))

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { publicTicketAccess, pdfStatusWord, PUBLIC_TICKET_MESSAGE, TICKET_UNAVAILABLE } from '@/lib/tickets/publicTicketAccess'
import { ticketValidity } from '@/lib/registrations/ticketValidity'
import { isAttendeeTicket } from '@/lib/attendee/data'

const CODE = 'RD-ABCD2345'
const reg = (o: Record<string, unknown> = {}) => ({ status: 'confirmed', paymentStatus: 'paid', amount: 50_000, ticketCode: CODE, ...o })

describe('M2-10 · the nine scenarios', () => {
  it('1 · paid confirmed → usable, with its code', () => {
    expect(publicTicketAccess(reg())).toEqual({ usable: true, ticketCode: CODE, block: null })
  })
  it('2 · free confirmed → usable', () => {
    expect(publicTicketAccess(reg({ paymentStatus: 'not_required', amount: 0 }))).toEqual({ usable: true, ticketCode: CODE, block: null })
  })
  it('3 · pending payment (any non-confirmed status) → NOT usable, even with a code', () => {
    expect(publicTicketAccess(reg({ status: 'pending_payment', paymentStatus: 'pending' }))).toEqual({ usable: false, ticketCode: CODE, block: 'not_confirmed' })
    expect(publicTicketAccess(reg({ status: 'pending_payment', paymentStatus: 'pending', ticketCode: null }))).toEqual({ usable: false, ticketCode: null, block: 'not_confirmed' })
    expect(publicTicketAccess(reg({ status: 'pending', paymentStatus: 'pending' }))).toMatchObject({ usable: false, block: 'pending' })
  })
  it('4 · failed payment on an unconfirmed registration → NOT usable', () => {
    for (const status of ['pending_payment', 'pending', 'payment_failed', 'waitlisted']) {
      expect(publicTicketAccess(reg({ status, paymentStatus: 'failed' })).usable, status).toBe(false)
    }
  })
  it('4b · a CONFIRMED registration with paymentStatus "failed" follows M0 unchanged (M0 does not void it) — reported, not altered', () => {
    // No flow writes this state (a failed payment only marks the payment INTENT failed — no registration is created).
    // M0's entry gate would admit it, so the public surfaces do not contradict the gate. Changing that is an M0 decision.
    expect(ticketValidity({ status: 'confirmed', paymentStatus: 'failed' } as never).voided).toBe(false)
    expect(publicTicketAccess(reg({ paymentStatus: 'failed' })).usable).toBe(ticketValidity({ status: 'confirmed', paymentStatus: 'failed' } as never).valid)
  })
  it('5 · fully refunded → voided (M0), never usable', () => {
    expect(publicTicketAccess(reg({ paymentStatus: 'refunded' }))).toEqual({ usable: false, ticketCode: CODE, block: 'voided' })
  })
  it('6 · partially refunded / refund in progress → stays usable, exactly as M0 keeps it valid', () => {
    for (const o of [{ manualRefunds: { refundedPaise: 20_000 } }, { gatewayRefundedPaise: 20_000 }, { paymentStatus: 'refund_pending' }]) {
      expect(ticketValidity(reg(o) as never).valid).toBe(true)
      expect(publicTicketAccess(reg(o)), JSON.stringify(o)).toEqual({ usable: true, ticketCode: CODE, block: null })
    }
  })
  it('7 · cancelled → voided; rejected → not approved; waitlisted → not confirmed', () => {
    expect(publicTicketAccess(reg({ status: 'cancelled' }))).toMatchObject({ usable: false, block: 'voided' })
    expect(publicTicketAccess(reg({ status: 'rejected' }))).toMatchObject({ usable: false, block: 'rejected' })
    expect(publicTicketAccess(reg({ status: 'waitlisted' }))).toMatchObject({ usable: false, block: 'not_confirmed' })
  })
  it('8 · missing / malformed registration data → not usable, never throws', () => {
    for (const r of [null, undefined, {}, { status: 42 }, { status: null, ticketCode: 7 }, { status: ['confirmed'] }, { status: 'CONFIRMED', ticketCode: CODE }]) {
      expect(() => publicTicketAccess(r as never)).not.toThrow()
      expect(publicTicketAccess(r as never).usable, JSON.stringify(r)).toBe(false)
    }
  })
  it('9 · missing ticket data on a confirmed registration → "unavailable" (no code is invented)', () => {
    for (const ticketCode of [undefined, null, '', '   ', 42, {}, ['RD-X']]) {
      expect(publicTicketAccess(reg({ ticketCode })), JSON.stringify(ticketCode)).toEqual({ usable: false, ticketCode: null, block: 'unavailable' })
    }
    expect(publicTicketAccess(reg({ ticketCode: '  RD-TRIM  ' })).ticketCode).toBe('RD-TRIM')
  })
})

describe('M2-10 · never looser than M0, never a new rule', () => {
  const statuses = ['confirmed', 'pending', 'pending_payment', 'rejected', 'cancelled', 'waitlisted', 'checked_in', '', undefined]
  const payments = ['paid', 'not_required', 'pending', 'failed', 'refund_pending', 'refunded', 'captured', undefined]
  it('usable ⇔ M0 valid ∧ status confirmed ∧ a code; M0-voided is never usable — for every combination', () => {
    for (const status of statuses) for (const paymentStatus of payments) for (const ticketCode of [CODE, null]) {
      const r = { status, paymentStatus, ticketCode }
      const a = publicTicketAccess(r)
      const m0 = ticketValidity({ status: (status ?? '') as string, paymentStatus: paymentStatus ?? null } as never)
      const k = JSON.stringify(r)
      if (m0.voided) expect(a.usable, k).toBe(false)
      if (a.usable) expect(m0.valid && status === 'confirmed' && ticketCode !== null, k).toBe(true)
      expect(a.usable, k).toBe(isAttendeeTicket(r) && ticketCode !== null)   // identical to the attendee portal's ticket link
    }
  })
})

describe('M2-10 · wording', () => {
  it('the PDF prints M0\'s own status for usable / voided tickets, and a plain word otherwise (never a raw stored key)', () => {
    expect(pdfStatusWord(publicTicketAccess(reg()), 'confirmed')).toBe('confirmed')
    expect(pdfStatusWord(publicTicketAccess(reg({ paymentStatus: 'refunded' })), 'refunded')).toBe('refunded')
    expect(pdfStatusWord(publicTicketAccess(reg({ status: 'cancelled' })), 'cancelled')).toBe('cancelled')
    expect(pdfStatusWord(publicTicketAccess(reg({ status: 'pending' })), 'pending')).toBe('pending')
    expect(pdfStatusWord(publicTicketAccess(reg({ status: 'rejected' })), 'rejected')).toBe('not approved')
    for (const status of ['pending_payment', 'waitlisted', 'zz_internal_state']) {
      expect(pdfStatusWord(publicTicketAccess(reg({ status })), status), status).toBe('not confirmed')
    }
    expect(pdfStatusWord(publicTicketAccess(reg()), null)).toBe('')
  })
  it('messages carry no amounts, ids, payment or gateway detail', () => {
    const all = [...Object.values(PUBLIC_TICKET_MESSAGE).flatMap(m => [m.title, m.body]), TICKET_UNAVAILABLE].join(' ')
    expect(all).not.toMatch(/₹|\d|pay_|order_|rfnd_|razorpay|cashfree|refund/i)
  })
})

describe('M2-10 · the public ticket page is wired to the rule (source)', () => {
  const src = readFileSync(resolve(__dirname, '../../app/tickets/[registrationId]/page.tsx'), 'utf8').replace(/\r\n/g, '\n')
  it('decides once, builds a QR only for a usable ticket, and never shows a raw status', () => {
    expect(src).toContain('const access = publicTicketAccess(reg)')
    expect(src).toContain('const qrValue = access.usable ? (reg.ticket?.qrValue ?? buildQrValue(reg.eventSlug, registrationId, reg.ticketCode)) : null')
    expect(src).toContain("const qrSvg = qrValue === null ? null : await QRCode.toString(qrValue, {")
    expect(src).toContain('const statusText   = attendeeTicketLabel(statusLabel)')
    expect(src).toContain('<Detail label="Status"          value={statusText} />')
  })
  it('hides download / calendar / share for a non-usable ticket and never tells anyone to present it', () => {
    expect(src).toContain('cancelled={notUsable}')
    expect(src).toContain("{notUsable ? 'This ticket is not valid for entry' : 'Present this QR code or ticket code at the entry gate'}")
    expect(src).toMatch(/\{blockMessage && \(\s*<div role="status"[^>]*data-testid="ticket-not-usable-banner"/)
  })
  it('a malformed or missing id is the same generic not-found; a missing code is never printed', () => {
    expect(src).toContain('if (!isValidDocId(registrationId)) notFound()')
    expect(src).toContain('{access.ticketCode !== null && <Detail label="Ticket ID" value={access.ticketCode} mono />}')
    expect(src).not.toMatch(/value=\{reg\.ticketCode\}|\{reg\.ticketCode\}/)
  })
})
