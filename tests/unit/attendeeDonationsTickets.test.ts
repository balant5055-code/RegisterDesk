// M1-6 — attendee Donations (receipt link, layouts) and the tickets/registrations ticket-page URL.
// Real code: attendeeReceiptUrl (the EXISTING signReceiptToken, verified with the existing
// verifyReceiptToken), attendeeTicketUrl (M0's rule), the donation table/cards rendered to
// static markup. Firebase Admin is stubbed only because lib/attendee/data imports it.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import { attendeeReceiptUrl, attendeeTicketUrl, type AttendeeDonation } from '@/lib/attendee/data'
import { verifyReceiptToken } from '@/lib/donations/receiptToken'
import { DonationTable, DonationCards } from '@/components/attendee/DonationList'

// ─── Receipt URL ─────────────────────────────────────────────────────────────

describe('attendeeReceiptUrl — the existing signed receipt capability', () => {
  it('a receipt id → /donations/receipt/<id>?token=<the existing HMAC>, which the receipt page accepts', () => {
    const url = attendeeReceiptUrl('rcpt_ABC123')!
    const u = new URL(url, 'https://app.test')
    expect(u.pathname).toBe('/donations/receipt/rcpt_ABC123')
    const token = u.searchParams.get('token')!
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(verifyReceiptToken('rcpt_ABC123', token)).toBe(true)          // the receipt page's own check
    expect(verifyReceiptToken('rcpt_OTHER', token)).toBe(false)          // bound to THIS receipt only
  })

  it.each([
    ['missing', undefined], ['null', null], ['empty', ''], ['number', 42],
    ['slash (path escape)', 'a/b'], ['oversized', 'x'.repeat(1_600)],
  ])('%s receipt id → no link', (_l, id) => {
    expect(attendeeReceiptUrl(id)).toBeNull()
  })

  it('the id is URL-encoded in the path', () => {
    expect(attendeeReceiptUrl('r 1?x')).toMatch(/^\/donations\/receipt\/r%201%3Fx\?token=/)
  })

  it('no second token implementation: data.ts signs with lib/donations/receiptToken', () => {
    const src = readFileSync(resolve(__dirname, '../../lib/attendee/data.ts'), 'utf8')
    expect(src).toContain("import { signReceiptToken } from '@/lib/donations/receiptToken'")
    expect(src).not.toMatch(/createHmac/)
  })
})

// ─── Ticket page URL (shared with Registrations) ─────────────────────────────

describe('ticketPageUrl uses M0\'s rule (attendeeTicketUrl)', () => {
  it.each([
    ['valid paid',        { status: 'confirmed', paymentStatus: 'paid', ticketCode: 'RD-1' },           '/tickets/r1'],
    ['refund in progress', { status: 'confirmed', paymentStatus: 'refund_pending', ticketCode: 'RD-1' }, '/tickets/r1'],
    ['fully refunded',    { status: 'confirmed', paymentStatus: 'refunded', ticketCode: 'RD-1' },       null],
    ['missing code',      { status: 'confirmed', paymentStatus: 'paid', ticketCode: '' },               null],
    ['cancelled',         { status: 'cancelled', paymentStatus: 'paid', ticketCode: 'RD-1' },           null],
  ])('%s → %s', (_l, reg, url) => expect(attendeeTicketUrl('r1', reg)).toBe(url))

  it('the tickets list maps it from the same helper, and nulls it for a voided item', () => {
    const src = readFileSync(resolve(__dirname, '../../lib/attendee/data.ts'), 'utf8')
    expect(src).toContain('ticketPageUrl: attendeeTicketUrl(doc.id, d),')
    expect(src).toContain('ticketPageUrl:       t.voided ? null : t.ticketPageUrl,')
  })
})

// ─── Donations rendering ─────────────────────────────────────────────────────

const don = (id: string, over: Partial<AttendeeDonation> = {}): AttendeeDonation => ({
  donationId: id, campaignName: `Campaign ${id}`, amount: 150_050, status: 'successful', donatedAt: '2026-11-01T10:00:00.000Z',
  receiptNumber: `RD-DON-202611-${id}`, receiptUrl: `/donations/receipt/rc-${id}?token=${'a'.repeat(64)}`, ...over,
})
const ITEMS = [don('1'), don('2', { receiptUrl: null, receiptNumber: null }), don('3', { status: 'refunded' }),
  don('4', { campaignName: 'A Very Long Campaign Name For Clean Water Wells In Every Village Of The District' })]
const table = (items = ITEMS) => renderToStaticMarkup(createElement(DonationTable, { items }))
const cards = (items = ITEMS) => renderToStaticMarkup(createElement(DonationCards, { items }))
const receiptHrefs = (html: string) => [...html.matchAll(/href="(\/donations\/receipt\/[^"]+)"/g)].map(m => m[1].replace(/&amp;/g, '&')).sort()
const WITH_RECEIPT = [ITEMS[0], ITEMS[2], ITEMS[3]].map(d => d.receiptUrl).sort()

describe('donations — desktop table', () => {
  it('shows from lg up, with a caption and the existing columns plus Receipt', () => {
    const html = table()
    expect(html).toMatch(/class="hidden overflow-x-auto rounded-2xl border border-border lg:block"/)
    expect(html).toContain('<caption class="sr-only">Your donations and receipts</caption>')
    expect([...html.matchAll(/<th scope="col"[^>]*>([^<]+)<\/th>/g)].map(m => m[1])).toEqual(['Campaign', 'Amount', 'Status', 'Date', 'Receipt No.', 'Receipt'])
  })

  it('View receipt only where a receiptUrl exists; others say "No receipt" to screen readers', () => {
    const html = table()
    expect(receiptHrefs(html)).toEqual(WITH_RECEIPT)
    expect(html.match(/<span class="sr-only">No receipt<\/span>/g)).toHaveLength(1)
  })

  it('amount, date, campaign and receipt number are preserved', () => {
    const html = table([ITEMS[0]])
    for (const t of ['Campaign 1', '₹1,500.5', 'RD-DON-202611-1']) expect(html).toContain(t)
  })

  it('the receipt link is named, opens safely in a new tab, and shows focus', () => {
    const html = table([ITEMS[0]])
    expect(html).toContain('aria-label="View receipt RD-DON-202611-1 for Campaign 1 (opens in a new tab)"')
    expect(html).toContain('target="_blank" rel="noopener noreferrer"')
    expect(html).toContain('focus-visible:ring-2')
  })
})

describe('donations — mobile cards', () => {
  it('show below lg as a labelled list; nothing forces a horizontal scroll', () => {
    const html = cards()
    expect(html).toMatch(/<ul class="flex flex-col gap-3 lg:hidden" data-testid="donations-cards" aria-label="Your donations">/)
    expect(html.match(/<li /g)).toHaveLength(ITEMS.length)
    expect(html).not.toMatch(/min-w-\[\d+px\]/)
    expect(html).not.toContain('overflow-x-auto')
    expect(html).toContain('break-words')
    expect(html).toContain('break-all font-mono')
  })

  it('View receipt only where a receiptUrl exists (same rule as the table)', () => {
    expect(receiptHrefs(cards())).toEqual(WITH_RECEIPT)
  })

  it('a donation without a receipt number omits that row instead of a blank', () => {
    expect(cards([ITEMS[1]])).not.toContain('Receipt No.')
  })
})

describe('the Donations page', () => {
  const src = readFileSync(resolve(__dirname, '../../app/attendee/donations/page.tsx'), 'utf8').replace(/\r\n/g, '\n')
  it('renders both layouts and keeps loading / error / empty / pagination unchanged', () => {
    expect(src).toContain("useAttendeeList<AttendeeDonation>('/api/attendee/donations')")
    expect(src).toContain('{loading ? <ListSkeleton />')
    expect(src).toContain(': error ? <ErrorState message={error} onRetry={reload} />')
    expect(src).toContain('<EmptyState title="No donations yet"')
    expect(src).toContain('<DonationTable items={items} />')
    expect(src).toContain('<DonationCards items={items} />')
    expect(src).toContain('<LoadMoreButton hasMore={hasMore} loading={loadingMore} error={loadMoreError} onClick={loadMore} />')
  })
})
