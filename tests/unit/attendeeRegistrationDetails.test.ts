// M1-5 — attendee Registrations: amount, payment status, refund details, ticket link, layout.
//
// Real code: the shared payment rules (refundLabel / totalRefundedPaise), M0's validity rule
// via attendeeTicketUrl, the wording helper, and the table / cards rendered to static markup.
// Firebase Admin is stubbed only because lib/attendee/data imports it (nothing here queries).

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import { refundLabel, totalRefundedPaise } from '@/lib/registrations/paymentDisplay'
import { attendeeTicketUrl, type AttendeeRegistration } from '@/lib/attendee/data'
import { registrationPaymentView, paymentStatusView, formatRupees, UNKNOWN_PAYMENT_STATUS } from '@/lib/attendee/registrationDisplay'
import { RegistrationTable, RegistrationCards } from '@/components/attendee/RegistrationList'
import { attendeeRefundLine, refundTotalsState } from '@/lib/attendee/refundConsistency'

type Raw = { status: string; paymentStatus?: string; amount?: number; ticketCode?: string; refundAmount?: number; gatewayRefundedPaise?: number; manualRefunds?: { refundedPaise: number }; refundId?: string }

/** Exactly what listAttendeeRegistrations maps for one raw registration (the M1-5 fields). */
function item(id: string, raw: Raw, eventName = `Event ${id}`): AttendeeRegistration {
  return {
    registrationId: id, eventName, eventSlug: 'ev', status: raw.status, registeredAt: '2026-11-01T10:00:00.000Z',
    ticketCode: raw.ticketCode ?? '', paymentStatus: raw.paymentStatus as string,
    // M2-5 — as the projection: an invalid / missing amount is null ("Amount unavailable"), never ₹0
    amountPaid: typeof raw.amount === 'number' && Number.isSafeInteger(raw.amount) && raw.amount >= 0 ? raw.amount : null,
    eventDate: null, eventTiming: 'upcoming',
    refundLabel: refundLabel(raw), refundedPaise: totalRefundedPaise(raw), ticketPageUrl: attendeeTicketUrl(id, raw),
    paidAt: null, paidAtSource: null,
    // M2-5 / M2-6A — exactly as the server builds it for a registration with NO refund records (read successfully):
    // the shared cross-check gives consistent / legacy, so the registration's own figures stand
    refundLine: attendeeRefundLine({ paymentStatus: raw.paymentStatus, refundLabel: refundLabel(raw), refundedPaise: totalRefundedPaise(raw), totals: refundTotalsState(totalRefundedPaise(raw), []) }),
  }
}

// The states the brief lists, as the database holds them.
const S = {
  paid:        item('r-paid',     { status: 'confirmed', paymentStatus: 'paid', amount: 50_000, ticketCode: 'RD-PAID' }),
  free:        item('r-free',     { status: 'confirmed', paymentStatus: 'not_required', amount: 0, ticketCode: 'RD-FREE' }),
  missing:     item('r-missing',  { status: 'confirmed', amount: 25_000, ticketCode: 'RD-MISS' }),
  pending:     item('r-pending',  { status: 'pending', paymentStatus: 'pending', amount: 50_000, ticketCode: 'RD-PEND' }),
  inProgress:  item('r-progress', { status: 'confirmed', paymentStatus: 'refund_pending', amount: 50_000, ticketCode: 'RD-PROG' }),
  partial:     item('r-partial',  { status: 'confirmed', paymentStatus: 'paid', amount: 50_000, gatewayRefundedPaise: 20_000, ticketCode: 'RD-PART' }),
  partialMan:  item('r-partman',  { status: 'confirmed', paymentStatus: 'paid', amount: 50_000, manualRefunds: { refundedPaise: 10_050 }, ticketCode: 'RD-PMAN' }),
  refunded:    item('r-refunded', { status: 'confirmed', paymentStatus: 'refunded', amount: 50_000, refundAmount: 50_000, ticketCode: 'RD-REFD' }),
  cancelled:   item('r-cancel',   { status: 'cancelled', paymentStatus: 'paid', amount: 50_000, ticketCode: 'RD-CANC' }),
  cancelRef:   item('r-cancref',  { status: 'cancelled', paymentStatus: 'refunded', amount: 50_000, refundAmount: 50_000, ticketCode: 'RD-CREF' }),
  rejected:    item('r-reject',   { status: 'rejected', paymentStatus: 'paid', amount: 50_000, ticketCode: 'RD-REJ' }),
  noCode:      item('r-nocode',   { status: 'confirmed', paymentStatus: 'paid', amount: 50_000 }),
  issued:      item('r-issued',   { status: 'confirmed', paymentStatus: 'paid', amount: 50_000, refundId: 'rfnd_1', ticketCode: 'RD-ISS' }),
}

// ─── Payment and refund wording ──────────────────────────────────────────────

describe('registrationPaymentView — every listed state', () => {
  it.each([
    ['confirmed + paid',             S.paid,       '₹500', 'Paid',                       null],
    ['free registration',            S.free,       'Free', 'No payment needed',          null],
    ['missing paymentStatus',        S.missing,    '₹250', 'Payment status unavailable', null],
    ['pending payment',              S.pending,    '₹500', 'Payment pending',            null],
    ['refund in progress',           S.inProgress, '₹500', 'Refund in progress',         null],
    ['partial gateway refund',       S.partial,    '₹500', 'Paid',                       'Partially refunded · ₹200'],
    ['partial manual refund',        S.partialMan, '₹500', 'Paid',                       'Partially refunded · ₹100.50'],
    ['fully refunded',               S.refunded,   '₹500', 'Refunded',                   '₹500 refunded'],
    ['cancelled (paid, no refund)',  S.cancelled,  '₹500', 'Paid',                       null],
    ['cancelled + refunded',         S.cancelRef,  '₹500', 'Refunded',                   '₹500 refunded'],
    ['refund issued at gateway',     S.issued,     '₹500', 'Paid',                       'Refund issued'],
  ])('%s → amount %s · %s · refund %s', (_l, r, amount, status, refund) => {
    const v = registrationPaymentView(r)
    expect(v.amount).toBe(amount)
    expect(v.status.label).toBe(status)
    expect(v.refund).toBe(refund)
  })

  it('the amount is the CHARGED amount (amountPaid = registration.amount) — never net of refunds', () => {
    expect(registrationPaymentView(S.partial).amount).toBe('₹500')            // not ₹300
    expect(registrationPaymentView(S.refunded).amount).toBe('₹500')           // not ₹0
  })

  it('missing or unknown payment status is NEVER shown as paid', () => {
    for (const s of [undefined, null, '', 'captured', 'PAID', 'toString', '__proto__']) {
      expect(paymentStatusView(s)).toEqual(UNKNOWN_PAYMENT_STATUS)
    }
    expect(UNKNOWN_PAYMENT_STATUS.label).not.toMatch(/paid/i)
  })

  it('a ₹0 charge that was not "no payment needed" reads ₹0, not Free', () => {
    expect(registrationPaymentView({ amountPaid: 0, paymentStatus: 'paid', refundLabel: null, refundedPaise: 0 }).amount).toBe('₹0')
  })

  it('formatRupees: Indian grouping, paise only when present, safe on bad input', () => {
    expect(formatRupees(150_000_00)).toBe('₹1,50,000')
    expect(formatRupees(150_050)).toBe('₹1,500.50')
    expect(formatRupees(Number.NaN)).toBe('₹0')
  })

  it('the refund words come from the shared rule (refundLabel), unchanged', () => {
    expect(S.partial.refundLabel).toBe('Partially refunded')
    expect(S.refunded.refundLabel).toBe('Refunded')
    expect(S.inProgress.refundLabel).toBe('Refund pending')
    expect(S.paid.refundLabel).toBeNull()
    expect(S.inProgress.refundedPaise).toBe(0)                                // in-flight never counted
  })
})

// ─── Ticket link = M0 validity ───────────────────────────────────────────────

describe('ticketPageUrl — only for a ticket M0 deems valid', () => {
  it.each([
    ['paid',               S.paid,       '/tickets/r-paid'],
    ['free',               S.free,       '/tickets/r-free'],
    ['no paymentStatus',   S.missing,    '/tickets/r-missing'],
    ['refund in progress', S.inProgress, '/tickets/r-progress'],
    ['partial refund',     S.partial,    '/tickets/r-partial'],
    ['fully refunded',     S.refunded,   null],
    ['cancelled',          S.cancelled,  null],
    ['cancelled+refunded', S.cancelRef,  null],
    ['pending',            S.pending,    null],
    ['rejected',           S.rejected,   null],
    ['no usable code',     S.noCode,     null],
  ])('%s → %s', (_l, r, url) => expect(r.ticketPageUrl).toBe(url))

  it('the id is URL-encoded', () => {
    expect(attendeeTicketUrl('a/b?c', { status: 'confirmed', paymentStatus: 'paid', ticketCode: 'X' })).toBe('/tickets/a%2Fb%3Fc')
  })
})

// ─── Rendering ───────────────────────────────────────────────────────────────

const ALL = Object.values(S)
const table = (items = ALL) => renderToStaticMarkup(createElement(RegistrationTable, { items }))
const cards = (items = ALL) => renderToStaticMarkup(createElement(RegistrationCards, { items }))
const ticketHrefs = (html: string) => [...html.matchAll(/href="(\/tickets\/[^"]+)"/g)].map(m => m[1]).sort()
const VALID = ['/tickets/r-free', '/tickets/r-missing', '/tickets/r-paid', '/tickets/r-partial', '/tickets/r-partman', '/tickets/r-progress', '/tickets/r-issued'].sort()

describe('desktop table', () => {
  it("shows from xl up only (M2-7 · #1: lg could not fit it beside the sidebar), with a caption and the Amount + Payment columns", () => {
    const html = table()
    expect(html).toMatch(/class="hidden overflow-x-auto rounded-2xl border border-border xl:block"/)
    expect(html).toContain('<caption class="sr-only">Your registrations, with payment and refund details</caption>')
    const heads = [...html.matchAll(/<th scope="col"[^>]*>([^<]+)<\/th>/g)].map(m => m[1])
    expect(heads).toEqual(['Event', 'Status', 'Date', 'Amount', 'Payment', 'Action'])
    // the ticket code sits under the event name, announced as such
    expect(table([S.paid])).toContain('<span class="sr-only">Ticket code </span>RD-PAID')
  })

  it('View Ticket links exist exactly for the valid tickets', () => {
    expect(ticketHrefs(table())).toEqual(VALID)
  })

  it('voided / ticketless rows say "No ticket" to screen readers, with no link', () => {
    const html = table([S.refunded])
    expect(html).not.toContain('/tickets/')
    expect(html).toContain('<span class="sr-only">No ticket</span>')
  })

  it('amount, payment badge and refund line render', () => {
    const html = table([S.partial, S.refunded])
    expect(html).toContain('Partially refunded · ₹200')
    expect(html).toContain('₹500 refunded')
    expect(html).toMatch(/>Refunded<\/span>/)
  })

  it('badges, codes and links never wrap mid-word in the table', () => {
    const html = table([S.inProgress])
    expect(html).toMatch(/inline-flex whitespace-nowrap rounded-full[^"]*">Refund in progress</)
    expect(html).toMatch(/whitespace-nowrap font-mono[^"]*"><span class="sr-only">Ticket code </)
    expect(html).toMatch(/inline-flex items-center gap-1 whitespace-nowrap rounded-md/)
  })

  it('ticket links are named per event and show a focus ring', () => {
    const html = table([S.paid])
    expect(html).toContain('aria-label="View ticket for Event r-paid"')
    expect(html).toContain('focus-visible:ring-2')
  })
})

describe('mobile cards', () => {
  it("show below xl only (M2-7 · #1), as a labelled list of cards", () => {
    const html = cards()
    expect(html).toMatch(/<ul class="flex flex-col gap-3 xl:hidden" data-testid="registrations-cards" aria-label="Your registrations">/)
    expect(html.match(/<li /g)).toHaveLength(ALL.length)
  })

  it('nothing forces a horizontal scroll: no fixed min-width, long text wraps', () => {
    const html = cards()
    expect(html).not.toMatch(/min-w-\[\d+px\]/)
    expect(html).not.toContain('overflow-x-auto')
    expect(html).toContain('break-words')
    expect(html).toContain('break-all font-mono')
    expect(html).toContain('min-w-0')
  })

  it('every field is labelled (dt/dd) and the same facts as the table appear', () => {
    const html = cards([S.partial])
    for (const dt of ['Registered', 'Payment', 'Ticket code']) expect(html).toContain(`<dt class="text-muted-foreground">${dt}</dt>`)
    expect(html).toContain('₹500')
    expect(html).toContain('Partially refunded · ₹200')
    expect(html).toContain('RD-PART')
  })

  it('View Ticket links exist exactly for the valid tickets (same rule as the table)', () => {
    expect(ticketHrefs(cards())).toEqual(VALID)
  })

  it('a ticketless card omits the ticket-code row instead of showing a blank', () => {
    expect(cards([S.noCode])).not.toContain('Ticket code')
  })
})

// ─── Page wiring ─────────────────────────────────────────────────────────────

describe('the Registrations page', () => {
  const src = readFileSync(resolve(__dirname, '../../app/attendee/registrations/page.tsx'), 'utf8').replace(/\r\n/g, '\n')
  it('renders both layouts and keeps loading / error / empty / pagination unchanged', () => {
    expect(src).toContain("useAttendeeList<AttendeeRegistration>('/api/attendee/registrations')")
    expect(src).toContain('{loading ? <ListSkeleton />')
    expect(src).toContain(': error ? <ErrorState message={error} onRetry={reload} />')
    expect(src).toContain('<EmptyState title="No registrations yet"')
    expect(src).toContain('<RegistrationTable items={items} />')
    expect(src).toContain('<RegistrationCards items={items} />')
    expect(src).toContain('<LoadMoreButton hasMore={hasMore} loading={loadingMore} error={loadMoreError} onClick={loadMore} />')
    expect(src).not.toContain('href="/attendee/tickets"')        // the old link to the generic list is gone
  })
})
