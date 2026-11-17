// PAID_AT-2 — the attendee payment date: the server projection (attendeePaidAtFields), the truthful wording
// (attendeeDisplayDate), the explicit Asia/Kolkata format (formatAttendeeDate), both views, and the allow-lists.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import { attendeePaidAtFields, attendeeDisplayDate, formatAttendeeDate, ATTENDEE_DATE_TIMEZONE } from '@/lib/attendee/paymentDate'
import { toAttendeeRegistrationResponse, type AttendeeRegistrationDetailResponse } from '@/lib/attendee/registrationDetailResponse'
import type { AttendeeRegistrationDetail } from '@/lib/attendee/registrationDetail'
import type { AttendeeRegistration } from '@/lib/attendee/data'
import { RegistrationTable, RegistrationCards } from '@/components/attendee/RegistrationList'
import { RegistrationDetailView } from '@/components/attendee/RegistrationDetailView'

const ISO = '2026-11-12T04:30:00.000Z'                      // 12 Nov 2026, 10:00 IST
const MS = Date.parse(ISO)
const src = (p: string) => readFileSync(resolve(__dirname, '../..', p), 'utf8').replace(/\r\n/g, '\n')

describe('PAID_AT-2 · attendeePaidAtFields (server projection — both or neither)', () => {
  it('gateway_capture and settlement pass through with an ISO time', () => {
    expect(attendeePaidAtFields({ paidAt: { toMillis: () => MS }, paidAtSource: 'gateway_capture' })).toEqual({ paidAt: ISO, paidAtSource: 'gateway_capture' })
    expect(attendeePaidAtFields({ paidAt: { toMillis: () => MS }, paidAtSource: 'settlement' })).toEqual({ paidAt: ISO, paidAtSource: 'settlement' })
  })
  it('every timestamp shape the shared normalizer (lib/reports/format.toISO) reads: Timestamp, ms, ISO string, {seconds}, {_seconds}', () => {
    for (const paidAt of [{ toMillis: () => MS }, MS, ISO, { seconds: MS / 1000, nanoseconds: 0 }, { _seconds: MS / 1000 }]) {
      expect(attendeePaidAtFields({ paidAt, paidAtSource: 'settlement' }), JSON.stringify(paidAt)).toEqual({ paidAt: ISO, paidAtSource: 'settlement' })
    }
  })
  it('LEGACY (neither field), a missing / invalid timestamp, or an unknown source → both null (never half a pair)', () => {
    const none = { paidAt: null, paidAtSource: null }
    expect(attendeePaidAtFields({})).toEqual(none)
    expect(attendeePaidAtFields(null)).toEqual(none)
    expect(attendeePaidAtFields({ paidAt: { toMillis: () => MS } })).toEqual(none)                                   // no source
    expect(attendeePaidAtFields({ paidAtSource: 'settlement' })).toEqual(none)                                       // no time
    expect(attendeePaidAtFields({ paidAt: 'not a date', paidAtSource: 'settlement' })).toEqual(none)
    expect(attendeePaidAtFields({ paidAt: 0, paidAtSource: 'settlement' })).toEqual(none)
    expect(attendeePaidAtFields({ paidAt: { toMillis: () => MS }, paidAtSource: 'browser' })).toEqual(none)        // not an approved source
    expect(attendeePaidAtFields({ paidAt: { toMillis: () => MS }, paidAtSource: ['settlement'] })).toEqual(none)
  })
})

describe('PAID_AT-2 · attendeeDisplayDate (truthful wording)', () => {
  it('gateway_capture → "Paid on"; settlement → "Payment confirmed" (never claimed as the moment the money moved)', () => {
    expect(attendeeDisplayDate({ paidAt: ISO, paidAtSource: 'gateway_capture', registeredAt: ISO })).toEqual({ kind: 'paid', label: 'Paid on', iso: ISO })
    expect(attendeeDisplayDate({ paidAt: ISO, paidAtSource: 'settlement', registeredAt: ISO })).toEqual({ kind: 'confirmed', label: 'Payment confirmed', iso: ISO })
  })
  it('LEGACY / invalid payment time → the registration date, labelled "Registered"; nothing valid → null', () => {
    const reg = '2026-10-01T10:00:00.000Z'
    expect(attendeeDisplayDate({ paidAt: null, paidAtSource: null, registeredAt: reg })).toEqual({ kind: 'registered', label: 'Registered', iso: reg })
    expect(attendeeDisplayDate({ paidAt: 'garbage', paidAtSource: 'settlement', registeredAt: reg })).toEqual({ kind: 'registered', label: 'Registered', iso: reg })
    expect(attendeeDisplayDate({ paidAt: ISO, paidAtSource: 'whatever', registeredAt: reg })).toEqual({ kind: 'registered', label: 'Registered', iso: reg })
    expect(attendeeDisplayDate({ paidAt: null, registeredAt: null })).toBeNull()
    expect(attendeeDisplayDate({ registeredAt: 'Invalid Date' })).toBeNull()
  })
})

describe('PAID_AT-2 · formatAttendeeDate (explicit Asia/Kolkata)', () => {
  it('formats in IST, explicitly', () => {
    expect(ATTENDEE_DATE_TIMEZONE).toBe('Asia/Kolkata')
    expect(formatAttendeeDate(ISO)).toBe('12 Nov 2026')
  })
  it('the IST midnight boundary: 18:29:59Z is still the 11th in India, 18:30:00Z is the 12th', () => {
    expect(formatAttendeeDate('2026-11-11T18:29:59.000Z')).toBe('11 Nov 2026')
    expect(formatAttendeeDate('2026-11-11T18:30:00.000Z')).toBe('12 Nov 2026')
  })
  it('never "Invalid Date": invalid / missing → "—"', () => {
    for (const v of [null, undefined, '', 'Invalid Date', 'tomorrow', 42, {}]) expect(formatAttendeeDate(v)).toBe('—')
  })
})

// ─── views ───────────────────────────────────────────────────────────────────

const item = (over: Partial<AttendeeRegistration> = {}): AttendeeRegistration => ({
  registrationId: 'r1', eventName: 'City Marathon', eventSlug: 'city-marathon', status: 'confirmed', registeredAt: '2026-11-11T18:00:00.000Z',
  ticketCode: 'RD-ABCD2345', paymentStatus: 'paid', amountPaid: 50_000, eventDate: '2099-03-01', eventTiming: 'upcoming',
  refundLabel: null, refundedPaise: 0, ticketPageUrl: null, paidAt: null, paidAtSource: null, ...over,
})
const dateCell = (html: string) => html.match(/<[^>]*data-testid="registration-date"[^>]*>(.*?)<\/(span|dd)>(?=<\/td>|<dt|$)/)?.[0] ?? html
const detail = (over: Partial<AttendeeRegistrationDetailResponse> = {}): AttendeeRegistrationDetailResponse => ({
  registrationId: 'r1', ticketCode: 'RD-ABCD2345', paymentStatusLabel: 'Paid', paymentTone: 'ok',
  registeredAt: '2026-11-11T18:00:00.000Z', paidAt: null, paidAtSource: null,
  pass: { name: '10K' }, attendee: { name: 'Asha', email: 'asha@example.test', phone: null },
  ticket: { label: 'Confirmed', note: 'This ticket is valid for entry.', pageUrl: null },
  event: { slug: 'city-marathon', name: 'City Marathon', publiclyVisible: false, schedule: null, timing: 'unknown', location: null, imageUrl: null, publicUrl: null },
  ...over,
})
const renderDetail = (d: AttendeeRegistrationDetailResponse) => renderToStaticMarkup(createElement(RegistrationDetailView, { detail: d }))

describe('PAID_AT-2 · list (table + cards) and detail render the same date the same way', () => {
  const cases = [
    { name: 'gateway', over: { paidAt: ISO, paidAtSource: 'gateway_capture' as const }, label: 'Paid on', date: '12 Nov 2026', kind: 'paid' },
    { name: 'settlement', over: { paidAt: ISO, paidAtSource: 'settlement' as const }, label: 'Payment confirmed', date: '12 Nov 2026', kind: 'confirmed' },
    // legacy: registeredAt 18:00Z on the 11th is 23:30 IST — the 11th in India, whatever the browser's own zone
    { name: 'legacy', over: {}, label: 'Registered', date: '11 Nov 2026', kind: 'registered' },
  ]
  for (const c of cases) {
    it(`${c.name}: "${c.label}" · ${c.date}`, () => {
      const t = renderToStaticMarkup(createElement(RegistrationTable, { items: [item(c.over)] }))
      const k = renderToStaticMarkup(createElement(RegistrationCards, { items: [item(c.over)] }))
      expect(t).toContain(`data-kind="${c.kind}"`)
      expect(dateCell(t)).toContain(c.label)
      expect(dateCell(t)).toContain(c.date)
      expect(k).toContain(`<dt class="text-muted-foreground">${c.label}</dt>`)
      expect(k).toMatch(new RegExp(`data-kind="${c.kind}">${c.date}<`))
      const d = renderDetail(detail(c.over))
      if (c.kind === 'registered') {
        expect(d).not.toContain('data-testid="payment-date"')                              // nothing invented
      } else {
        expect(d).toMatch(new RegExp(`${c.label}<\\/dt>`))
        expect(d).toMatch(new RegExp(`data-testid="payment-date" data-kind="${c.kind}">${c.date}<`))
      }
      expect(d).toMatch(/data-testid="registered-date">11 Nov 2026</)                      // the registration date, IST
      for (const html of [t, k, d]) expect(html).not.toContain('Invalid Date')
    })
  }
  it('an invalid payment time never renders "Invalid Date": the list falls back, the detail omits the row', () => {
    const bad = { paidAt: 'garbage', paidAtSource: 'settlement' as const }
    const t = renderToStaticMarkup(createElement(RegistrationTable, { items: [item(bad)] }))
    expect(t).toContain('data-kind="registered"')
    const none = renderToStaticMarkup(createElement(RegistrationTable, { items: [item({ ...bad, registeredAt: null })] }))
    expect(dateCell(none)).toContain('—')
    const d = renderDetail(detail({ ...bad, registeredAt: null }))
    expect(d).not.toContain('payment-date')
    expect(d).toMatch(/data-testid="registered-date">—</)
    for (const html of [t, none, d]) expect(html).not.toContain('Invalid Date')
  })
})

describe('PAID_AT-2 · allow-lists: only the two approved fields, never payment / gateway data', () => {
  const base: AttendeeRegistrationDetail = {
    registrationId: 'r1', ticketCode: 'RD-ABCD2345', status: 'confirmed', paymentStatus: 'paid', paymentStatusLabel: 'Paid',
    registeredAt: ISO, updatedAt: ISO, paidAt: ISO, paidAtSource: 'settlement',
    payment: { kind: 'online', amountPaise: 1000, currency: 'INR', refundedPaise: 0, netPaise: null, refundLabel: null, methodLabel: 'Online payment', history: [{ type: 'payment', state: 'completed', amountPaise: 1000 }] },
    refunds: { available: true, history: [] },
    pass: { id: 'p1', name: '10K' }, attendee: { name: 'Asha', email: 'asha@example.test', phone: null },
    ticket: { valid: true, voided: false, label: 'Confirmed', note: null, pageUrl: null },
    event: { slug: 's', name: 'E', publiclyVisible: false, schedule: null, timing: 'unknown', location: null, imageUrl: null, publicUrl: null },
  }
  it('the response carries paidAt + paidAtSource (and the M2-3 payment summary) — extra service fields never reach the browser', () => {
    const polluted = { ...base, paymentId: 'pay_SECRET', paymentOrderId: 'order_SECRET', gatewayRefundedPaise: 3000, intent: { razorpayPaymentId: 'pay_X' } } as unknown as AttendeeRegistrationDetail
    const r = toAttendeeRegistrationResponse(polluted)
    expect(Object.keys(r).sort()).toEqual(['attendee', 'event', 'paidAt', 'paidAtSource', 'pass', 'payment', 'paymentStatusLabel', 'paymentTone', 'refunds', 'registeredAt', 'registrationId', 'ticket', 'ticketCode'])
    expect(r).toMatchObject({ paidAt: ISO, paidAtSource: 'settlement' })
    const json = JSON.stringify(r)
    for (const leak of ['pay_', 'order_', 'paymentId', 'gateway', 'razorpay', 'intent', 'paymentStatus"']) expect(json, leak).not.toContain(leak)
  })
  it('the list and detail services both project through attendeePaidAtFields and the SAME normalizer for registeredAt', () => {
    const data = src('lib/attendee/data.ts'), det = src('lib/attendee/registrationDetail.ts')
    expect(data).toMatch(/const paid = attendeePaidAtFields\(d as/)
    expect(data).toMatch(/registeredAt: +toISO\(d\.registeredAt\)/)
    expect(data).toMatch(/paidAt: +paid\.paidAt,\n\s+paidAtSource: +paid\.paidAtSource,/)
    expect(det).toMatch(/const paid = attendeePaidAtFields\(reg as/)
    expect(det).toMatch(/registeredAt: +toISO\(reg\.registeredAt\)/)
    // the list keeps its other projections exactly as they were (no payment id / order / intent fields added)
    expect(data).not.toMatch(/paymentId:|paymentOrderId:|razorpay/)
  })
  it('client components never touch Firestore; event dates keep their own formatting', () => {
    for (const f of ['components/attendee/RegistrationList.tsx', 'components/attendee/RegistrationDetailView.tsx', 'lib/attendee/paymentDate.ts']) {
      expect(src(f), f).not.toMatch(/firebase-admin|@\/lib\/firebase\/admin|firebase\/firestore/)
    }
    expect(src('components/attendee/RegistrationDetailView.tsx')).toMatch(/fmtDate\(s\.startDate\)/)                 // event dates unchanged
    expect(src('components/attendee/ui.tsx')).toMatch(/toLocaleDateString\(undefined, \{ year: 'numeric', month: 'short', day: 'numeric' \}\)/)
  })
})
