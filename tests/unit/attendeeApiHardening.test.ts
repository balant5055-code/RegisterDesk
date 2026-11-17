// M2-6A — F1: a session whose stored email is empty / invalid is treated as NO session (generic 401, no registration
// query); F3: the detail API withholds refund figures (refundedPaise / netPaise / refundLabel) whenever the refund
// totals are not trustworthy, and the refund line never states an unverified amount as fact.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHmac } from 'node:crypto'
import { NextRequest } from 'next/server'

const SECRET = 'm26a-test-secret-'.padEnd(64, 'x')
const h = vi.hoisted(() => ({ cookie: undefined as string | undefined, session: undefined as Record<string, unknown> | undefined, queries: [] as string[] }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), ATTENDEE_SESSION_SECRET: 'm26a-test-secret-'.padEnd(64, 'x') }))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => (h.cookie ? { value: h.cookie } : undefined), set: () => undefined }) }))
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: {
    collection: (c: string) => ({
      doc: () => ({ get: async () => ({ exists: c === 'attendeeSessions' && h.session !== undefined, data: () => h.session }) }),
      where: (f: string, _op: string, v: unknown) => { h.queries.push(`${c}?${f}==${String(v)}`); return { limit: () => ({ get: async () => ({ size: 0, docs: [] }) }) } },
    }),
  },
}))
const summary = vi.hoisted(() => ({ calls: [] as string[] }))
vi.mock('@/lib/attendee/data', async orig => ({ ...(await orig<typeof import('@/lib/attendee/data')>()), getAttendeeSummary: async (e: string) => { summary.calls.push(e); return { registrations: 0, tickets: 0 } } }))

import { requireAttendee, isUsableSessionEmail } from '@/lib/attendee/auth'
import { handleAttendeeList } from '@/lib/attendee/listRoute'
import { toAttendeeRegistrationResponse } from '@/lib/attendee/registrationDetailResponse'
import { attendeePaymentSummary } from '@/lib/attendee/paymentSummary'
import { attendeeRefundLine, refundFiguresTrusted, REFUND_DETAILS_UNAVAILABLE, REFUND_TOTAL_UNAVAILABLE, type RefundTotalsState } from '@/lib/attendee/refundConsistency'
import type { AttendeeRegistrationDetail } from '@/lib/attendee/registrationDetail'

const SID = 'a'.repeat(64)
const signed = (sid: string) => `${sid}.${createHmac('sha256', SECRET).update(sid).digest('hex')}`
const futureSession = (email: unknown) => ({ attendeeEmail: email, attendeeEmailNormalized: email, expiresAt: { toMillis: () => Date.now() + 60_000 } })

beforeEach(() => { h.cookie = undefined; h.session = undefined; h.queries = []; summary.calls = [] })

describe('M2-6A · F1 — an empty / invalid session email is no session', () => {
  it('isUsableSessionEmail: only a valid address already in normalized form', () => {
    for (const ok of ['asha@example.test', 'a.b+c@x.co']) expect(isUsableSessionEmail(ok), ok).toBe(true)
    for (const bad of ['', '   ', 'Asha@Example.test', ' asha@example.test', 'not-an-email', 'a@', '@x.co', null, undefined, 42, {}]) {
      expect(isUsableSessionEmail(bad), JSON.stringify(bad)).toBe(false)
    }
  })
  it('requireAttendee: a validly SIGNED, unexpired session with an empty / invalid stored email → null', async () => {
    h.cookie = signed(SID)
    for (const email of ['', undefined, 'Not@Normalized.Test', 'garbage']) {
      h.session = futureSession(email)
      expect(await requireAttendee(), String(email)).toBeNull()
    }
    h.session = futureSession('asha@example.test')
    expect(await requireAttendee()).toMatchObject({ normalizedEmail: 'asha@example.test' })
  })
  it('handleAttendeeList: an invalid session → generic 401 and the list (registration query) NEVER runs', async () => {
    const list = vi.fn(async () => ({ items: [], nextCursor: null }))
    h.cookie = signed(SID); h.session = futureSession('')
    const r = await handleAttendeeList(new NextRequest('http://x/api/attendee/registrations'), list, 'registrations')
    expect(r.status).toBe(401)
    expect(await r.json()).toEqual({ error: 'Unauthorized' })
    expect(list).not.toHaveBeenCalled()
    expect(h.queries).toEqual([])
  })
  it('handleAttendeeList: a missing session stays 401; a valid one lists THAT session\'s email (never the request\'s)', async () => {
    const list = vi.fn(async () => ({ items: [], nextCursor: null }))
    expect((await handleAttendeeList(new NextRequest('http://x/api/attendee/registrations'), list, 'registrations')).status).toBe(401)
    h.cookie = signed(SID); h.session = futureSession('asha@example.test')
    const r = await handleAttendeeList(new NextRequest('http://x/api/attendee/registrations?email=evil@x.test&limit=5'), list, 'registrations')
    expect(r.status).toBe(200)
    expect(list).toHaveBeenCalledWith('asha@example.test', { limit: 5, cursor: undefined })
  })
  it('the summary and detail routes refuse an invalid session the same way (no count, no read)', async () => {
    h.cookie = signed(SID); h.session = futureSession('')
    const { GET: summaryGET } = await import('@/app/api/attendee/summary/route')
    expect((await summaryGET()).status).toBe(401)
    expect(summary.calls).toEqual([])
    const { GET: detailGET } = await import('@/app/api/attendee/registrations/[id]/route')
    const res = await detailGET(new Request('http://x/api/attendee/registrations/r1'), { params: Promise.resolve({ id: 'r1' }) })
    expect(res.status).toBe(401)
    expect(h.queries).toEqual([])
  })
})

// ─── F3 ──────────────────────────────────────────────────────────────────────

const detail = (totals: RefundTotalsState): AttendeeRegistrationDetail => {
  const payment = attendeePaymentSummary({ paymentStatus: 'paid', amount: 50_000, gatewayRefundedPaise: 20_000, paymentProvider: 'razorpay' } as never)
  return {
    registrationId: 'r1', ticketCode: 'RD-ABCD2345', status: 'confirmed', paymentStatus: 'paid', paymentStatusLabel: 'Paid',
    registeredAt: null, updatedAt: null, paidAt: null, paidAtSource: null, payment,
    refunds: { available: totals !== 'unverified', history: [], totals, line: attendeeRefundLine({ paymentStatus: 'paid', refundLabel: payment.refundLabel, refundedPaise: payment.refundedPaise, totals }) },
    pass: { id: 'p1', name: '10K' }, attendee: { name: 'Asha', email: 'asha@example.test', phone: null },
    ticket: { valid: true, voided: false, label: 'Confirmed', note: null, pageUrl: null },
    event: { slug: 's', name: 'E', publiclyVisible: false, schedule: null, timing: 'unknown', location: null, imageUrl: null, publicUrl: null },
  }
}

describe('M2-6A · F3 — the detail API withholds untrusted refund figures', () => {
  it('consistent / legacy: the approved figures are sent unchanged', () => {
    for (const t of ['consistent', 'legacy'] as const) {
      expect(toAttendeeRegistrationResponse(detail(t)).payment, t).toMatchObject({ amountPaise: 50_000, refundedPaise: 20_000, netPaise: 30_000, refundLabel: 'Partially refunded' })
    }
  })
  it('mismatch / unverified: refundedPaise, netPaise and refundLabel are NULL in the API; the original charge stays', () => {
    for (const t of ['mismatch', 'unverified'] as const) {
      const r = toAttendeeRegistrationResponse(detail(t))
      expect(r.payment, t).toMatchObject({ amountPaise: 50_000, currency: 'INR', refundedPaise: null, netPaise: null, refundLabel: null })
      const json = JSON.stringify(r)
      for (const leak of ['20000', '30000', 'Partially refunded', '₹200', '₹300']) expect(json, `${t}:${leak}`).not.toContain(leak)
      expect(r.refunds.totals).toBe(t)                                          // the reason stays explicit
    }
  })
  it('the refund line never states an unverified amount: "Refund details unavailable" (or nothing, when no refund is indicated)', () => {
    expect(toAttendeeRegistrationResponse(detail('unverified')).refunds.line).toBe(REFUND_DETAILS_UNAVAILABLE)
    expect(toAttendeeRegistrationResponse(detail('mismatch')).refunds.line).toBe(REFUND_TOTAL_UNAVAILABLE)
    expect(attendeeRefundLine({ paymentStatus: 'paid', refundLabel: null, refundedPaise: 0, totals: 'unverified' })).toBeNull()
    expect(attendeeRefundLine({ paymentStatus: 'refund_pending', refundLabel: 'Refund pending', refundedPaise: 0, totals: 'unverified' })).toBe(REFUND_DETAILS_UNAVAILABLE)
  })
  it('the gate itself: only consistent / legacy totals are trusted', () => {
    expect((['consistent', 'legacy', 'unverified', 'mismatch'] as const).map(refundFiguresTrusted)).toEqual([true, true, false, false])
  })
})
