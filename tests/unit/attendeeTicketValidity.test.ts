// M0 — refund-aware ticket validity in the attendee portal.
//
// ticketValidity (ported verbatim from PL-A7) is the ONE rule: it is the entry gate's own
// checkInBlockReason. The attendee ticket list (isAttendeeTicket), the dashboard ticket count
// (getAttendeeSummary), the public ticket page and the ticket's actions must all agree with it.
// Firebase Admin is replaced by a counting double for the summary arithmetic.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({
  /** count() result per filter signature, e.g. "attendee.email|status=confirmed|paymentStatus=refunded" */
  counts: {} as Record<string, number>,
  queried: [] as string[],
}))

vi.mock('@/lib/firebase/admin', () => {
  const query = (collection: string, filters: string[]) => ({
    where: (field: string, op: string, value: unknown) => {
      if (op !== '==') throw new Error(`M0 counts must use equality filters only (got ${field} ${op})`)
      return query(collection, [...filters, field === 'attendee.email' || field === 'donorEmail' || field === 'attendeeEmail' ? field : `${field}=${String(value)}`])
    },
    count: () => ({
      get: async () => {
        const key = [collection, ...filters].join('|')
        h.queried.push(key)
        return { data: () => ({ count: h.counts[key] ?? 0 }) }
      },
    }),
  })
  return { adminDb: { collection: (c: string) => query(c, []) }, adminAuth: {} }
})

import { ticketValidity } from '@/lib/registrations/ticketValidity'
import { checkInBlockReason } from '@/lib/registrations/checkinEligibility'
import { isAttendeeTicket, getAttendeeSummary, ATTENDEE_TICKET_STATUS, ATTENDEE_TICKET_VOID_PAYMENT_STATUS } from '@/lib/attendee/data'
import { TicketActions } from '@/app/tickets/[registrationId]/TicketActions'

const REG_CONFIRMED = 'registrations|attendee.email|status=confirmed'
const REG_VOIDED    = 'registrations|attendee.email|status=confirmed|paymentStatus=refunded'

beforeEach(() => { h.counts = {}; h.queried = [] })

// ─── A. ticketValidity — the seven states ────────────────────────────────────

describe('ticketValidity — the seven states, decided by the gate rule', () => {
  it('1. paid / confirmed → valid, not voided, no note', () => {
    expect(ticketValidity({ status: 'confirmed', paymentStatus: 'paid' }))
      .toEqual({ label: 'Confirmed', pdfStatus: 'confirmed', valid: true, blockReason: null, voided: false, note: null })
  })

  it('2. fully refunded → "Refunded", voided, NOT valid, the amount in the note', () => {
    const v = ticketValidity({ status: 'confirmed', paymentStatus: 'refunded', refundAmount: 50_000 })
    expect(v).toMatchObject({ label: 'Refunded', pdfStatus: 'refunded', valid: false, blockReason: 'REFUNDED', voided: true })
    expect(v.note).toContain('₹500')
    expect(v.label).not.toMatch(/confirm/i)
  })

  it('3. cancelled → "Cancelled", voided, NOT valid', () => {
    expect(ticketValidity({ status: 'cancelled', paymentStatus: 'paid' }))
      .toMatchObject({ label: 'Cancelled', pdfStatus: 'cancelled', valid: false, blockReason: 'CANCELLED', voided: true })
  })

  it('4. refund in progress → still VALID (the gate admits it), with a note', () => {
    const v = ticketValidity({ status: 'confirmed', paymentStatus: 'refund_pending' })
    expect(v).toMatchObject({ valid: true, voided: false, blockReason: null, pdfStatus: 'confirmed' })
    expect(v.label).toBe('Confirmed · refund in progress')
    expect(v.note).toMatch(/remains valid/)
  })

  it('5. partially refunded (still paid) → still VALID, the partial amount in the note', () => {
    for (const reg of [
      { status: 'confirmed', paymentStatus: 'paid', gatewayRefundedPaise: 20_000 },
      { status: 'confirmed', paymentStatus: 'paid', manualRefunds: { refundedPaise: 10_000 } },
    ]) {
      const v = ticketValidity(reg)
      expect(v).toMatchObject({ label: 'Confirmed', valid: true, voided: false })
      expect(v.note).toMatch(/Partially refunded: ₹(200|100)/)
    }
  })

  it('6. pending → not valid, NOT voided (the gate may admit it later)', () => {
    expect(ticketValidity({ status: 'pending', paymentStatus: 'pending' }))
      .toMatchObject({ label: 'Pending', valid: false, voided: false, blockReason: 'PENDING' })
  })

  it('7. rejected → not valid, NOT voided', () => {
    expect(ticketValidity({ status: 'rejected', paymentStatus: 'paid' }))
      .toMatchObject({ label: 'Not approved', valid: false, voided: false, blockReason: 'REJECTED' })
  })

  it('valid is EXACTLY the gate verdict for every state', () => {
    for (const reg of STATES.map(s => s.reg)) expect(ticketValidity(reg).valid).toBe(checkInBlockReason(reg) === null)
  })
})

// ─── B. The attendee ticket rule ─────────────────────────────────────────────

const STATES: Array<{ name: string; reg: { status: string; paymentStatus?: string; refundAmount?: number; gatewayRefundedPaise?: number; manualRefunds?: { refundedPaise: number } }; ticket: boolean }> = [
  { name: 'confirmed + paid',                  reg: { status: 'confirmed', paymentStatus: 'paid' },                                    ticket: true },
  { name: 'confirmed, NO paymentStatus field', reg: { status: 'confirmed' },                                                           ticket: true },
  { name: 'confirmed + not_required (free)',   reg: { status: 'confirmed', paymentStatus: 'not_required' },                            ticket: true },
  { name: 'confirmed + refund_pending',        reg: { status: 'confirmed', paymentStatus: 'refund_pending' },                          ticket: true },
  { name: 'confirmed + partial gateway refund', reg: { status: 'confirmed', paymentStatus: 'paid', gatewayRefundedPaise: 20_000 },     ticket: true },
  { name: 'confirmed + partial manual refund', reg: { status: 'confirmed', paymentStatus: 'paid', manualRefunds: { refundedPaise: 1 } }, ticket: true },
  { name: 'confirmed + FULLY refunded',        reg: { status: 'confirmed', paymentStatus: 'refunded', refundAmount: 50_000 },          ticket: false },
  { name: 'cancelled',                         reg: { status: 'cancelled', paymentStatus: 'paid' },                                    ticket: false },
  { name: 'cancelled + refunded',              reg: { status: 'cancelled', paymentStatus: 'refunded' },                                ticket: false },
  { name: 'pending',                           reg: { status: 'pending', paymentStatus: 'pending' },                                   ticket: false },
  { name: 'rejected',                          reg: { status: 'rejected', paymentStatus: 'paid' },                                     ticket: false },
  { name: 'waitlisted',                        reg: { status: 'waitlisted', paymentStatus: 'not_required' },                           ticket: false },
]

describe('isAttendeeTicket — confirmed AND not voided by ticketValidity', () => {
  it.each(STATES)('$name → ticket: $ticket', ({ reg, ticket }) => {
    expect(isAttendeeTicket(reg)).toBe(ticket)
  })

  it('is exactly `status === confirmed && !ticketValidity(reg).voided` for every state', () => {
    for (const { reg } of STATES) {
      expect(isAttendeeTicket(reg)).toBe(reg.status === 'confirmed' && !ticketValidity(reg).voided)
    }
  })

  it('the count filters name the same two values the list rule uses', () => {
    expect(ATTENDEE_TICKET_STATUS).toBe('confirmed')
    expect(ATTENDEE_TICKET_VOID_PAYMENT_STATUS).toBe('refunded')
    // For a confirmed registration, the ONLY voiding paymentStatus is the count's subtrahend.
    for (const ps of ['paid', 'not_required', 'refund_pending', 'pending', 'failed', 'refunded', undefined]) {
      expect(ticketValidity({ status: 'confirmed', paymentStatus: ps }).voided).toBe(ps === ATTENDEE_TICKET_VOID_PAYMENT_STATUS)
    }
  })

  it('a non-string paymentStatus never voids (malformed data stays listed, as the gate admits it)', () => {
    expect(isAttendeeTicket({ status: 'confirmed', paymentStatus: 42 })).toBe(true)
    expect(isAttendeeTicket({ status: 'confirmed', paymentStatus: null })).toBe(true)
  })
})

// ─── C. Dashboard ticket count ───────────────────────────────────────────────

describe('getAttendeeSummary — tickets = confirmed − fully refunded, equality filters only', () => {
  it('subtracts exactly the fully refunded confirmed registrations', async () => {
    h.counts[REG_CONFIRMED] = 7
    h.counts[REG_VOIDED] = 2
    const s = await getAttendeeSummary('a@rd.test')
    expect(s.tickets).toBe(5)
    expect(h.queried).toContain(REG_CONFIRMED)
    expect(h.queried).toContain(REG_VOIDED)
    // Never a `!=` (which would drop records with no paymentStatus) — the double throws on any non-equality.
  })

  it('zero confirmed ⇒ zero tickets', async () => {
    expect((await getAttendeeSummary('a@rd.test')).tickets).toBe(0)
  })

  it('every confirmed registration refunded ⇒ zero tickets', async () => {
    h.counts[REG_CONFIRMED] = 3
    h.counts[REG_VOIDED] = 3
    expect((await getAttendeeSummary('a@rd.test')).tickets).toBe(0)
  })

  it('can never go negative (two counts are not one snapshot: a refund can land between them)', async () => {
    h.counts[REG_CONFIRMED] = 1
    h.counts[REG_VOIDED] = 4
    expect((await getAttendeeSummary('a@rd.test')).tickets).toBe(0)
  })

  it('the other counts are unchanged', async () => {
    h.counts['registrations|attendee.email'] = 9
    // Attendee Auth Batch F (F4 · L-10) — donations count PAID ones only (successful + refunded); the unfiltered
    // total (which includes unpaid attempts) is deliberately no longer what the summary reports.
    h.counts['donations|donorEmail'] = 7
    h.counts['donations|donorEmail|status=successful'] = 3
    h.counts['donations|donorEmail|status=refunded'] = 1
    h.counts['certificates|attendeeEmail'] = 5
    h.counts['certificates|attendeeEmail|status=revoked'] = 1
    expect(await getAttendeeSummary('a@rd.test')).toEqual({ registrations: 9, tickets: 0, donations: 4, certificates: 4 })
  })
})

// ─── D. The public ticket page and its actions ───────────────────────────────

const actions = (cancelled: boolean) => renderToStaticMarkup(createElement(TicketActions, {
  eventName: 'City Marathon', eventSlug: 'city-marathon', pdfUrl: '/api/tickets/reg-1/pdf?token=abc', receiptUrl: '/receipt/x',
  directionsUrl: 'https://maps.example/x', contactHref: 'mailto:org@example.test', contactIsEmail: true,
  shareUrl: 'https://app.test/tickets/reg-1', calendar: null, cancelled,
}))

describe('TicketActions — a voided ticket offers no download and no share', () => {
  it('a valid ticket keeps Download, Share, receipt and directions', () => {
    const html = actions(false)
    expect(html).toContain('Download Ticket')
    expect(html).toContain('href="/api/tickets/reg-1/pdf?token=abc"')
    expect(html).toContain('Share Ticket')
    expect(html).toContain('/receipt/x')
    expect(html).toContain('https://maps.example/x')
  })

  it('a voided (refunded / cancelled) ticket shows neither Download nor Share, nor the PDF link', () => {
    const html = actions(true)
    expect(html).not.toContain('Download Ticket')
    expect(html).not.toContain('/pdf')
    expect(html).not.toContain('Share Ticket')
  })
})

describe('the ticket page decides through ticketValidity (source wiring)', () => {
  const src = readFileSync(resolve(__dirname, '../../app/tickets/[registrationId]/page.tsx'), 'utf8').replace(/\r\n/g, '\n')

  it('label, void state and note come from ticketValidity', () => {
    expect(src).toContain("import { ticketValidity }      from '@/lib/registrations/ticketValidity'")
    expect(src).toContain('const validity     = ticketValidity(reg)')
    expect(src).toContain('const isCancelled  = validity.voided')
    expect(src).toContain('const statusLabel  = validity.label')
    expect(src).not.toMatch(/const isCancelled\s*=\s*reg\.status === 'cancelled'/)
  })

  // M2-10 widened "voided" to "not usable" (lib/tickets/publicTicketAccess: voided by M0, OR not confirmed, OR no ticket
  // code). Voided remains a subset — publicTicketAccess returns usable:false for every M0-voided registration (pinned in
  // tests/unit/publicTicketAccess.test.ts) — so these assertions are strictly stronger than the PL-A7 originals.
  it('the QR is rendered only when the ticket is usable (never when voided)', () => {
    expect(src).toContain('const notUsable    = !access.usable')
    const at = src.indexOf('{notUsable || qrSvg === null || access.ticketCode === null ? (')
    expect(at).toBeGreaterThan(-1)
    const voidBranch = src.slice(at, src.indexOf(') : (', at))
    expect(voidBranch).toContain('data-testid="ticket-qr-void"')
    expect(voidBranch).toContain('Not valid for entry')
    expect(voidBranch).not.toContain('qrSvg }')
    // and no QR is even BUILT for a non-usable ticket
    expect(src).toContain('const qrValue = access.usable ? (reg.ticket?.qrValue ?? buildQrValue(reg.eventSlug, registrationId, reg.ticketCode)) : null')
  })

  it('the finalized footer wording, and actions told the ticket is not usable', () => {
    expect(src).toContain("{notUsable ? 'This ticket is not valid for entry' : 'Present this QR code or ticket code at the entry gate'}")
    expect(src).toContain('cancelled={notUsable}')
    // CERT-P4 — a certificate is offered only for a confirmed, usable, unrefunded booking (issued ones need no legacy template)
    expect(src).toContain("const certUsable = reg.status === 'confirmed' && !validity.voided && reg.paymentStatus !== 'refunded'")
  })
})
