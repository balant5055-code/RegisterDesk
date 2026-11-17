// M2-10 — the ticket PDF route and generator for every registration state, through the REAL route, the REAL
// ticketValidity / publicTicketAccess and the REAL pdf-lib generator. The QR drawer is wrapped (the real one still runs)
// so the test can see whether a QR was drawn at all; page text is read back with the shared geometry helper.
// Firestore, rate limiting and the event are doubles (same harness as attendeeTicketPdfVoid).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { readPdfGeometry, geometryText } from '../helpers/pdfGeometry'

const REG = 'reg_m210Pdf01'
const TICKET = 'RD-M210PDF1'
const SLUG = 'm210-marathon'
const QR = `RD:${SLUG}:${REG}:${TICKET}`

const h = vi.hoisted(() => ({ registration: {} as Record<string, unknown> | null, qrDraws: [] as string[], logs: [] as string[] }))

vi.mock('@/lib/qr/draw', async orig => {
  const real = await orig<typeof import('@/lib/qr/draw')>()
  return { ...real, drawQrToPdf: (...a: Parameters<typeof real.drawQrToPdf>) => { h.qrDraws.push(String(a[1])); return real.drawQrToPdf(...a) } }
})
vi.mock('@/lib/firebase/admin', () => ({
  adminDb: { collection: () => ({ doc: () => ({ get: async () => ({ exists: h.registration !== null, data: () => h.registration }) }) }) },
  adminAuth: { verifyIdToken: async (t: string) => { if (t !== 'organizer-token') throw new Error('bad'); return { uid: 'org_m210' } } },
}))
vi.mock('@/lib/firebase/firestore/events', () => ({
  getEventBySlug: async () => ({ eventDetails: { schedule: { startDate: '2099-08-22', startTime: '05:00 AM' }, venue: { type: 'physical', physical: { name: 'Stadium', city: 'Tirupur' } } } }),
}))
vi.mock('@/lib/rateLimit', () => ({ getClientIp: () => '203.0.113.9' }))
vi.mock('@/lib/rateLimit/policies', () => ({ RATE_POLICY: { pdfDownload: {} }, checkPolicy: () => ({ limited: false, retryAfter: 0 }) }))

import { GET } from '@/app/api/tickets/[registrationId]/pdf/route'
import { generateTicketPdf, type TicketData } from '@/lib/tickets/pdf'

const registration = (o: Record<string, unknown> = {}) => ({
  id: REG, eventSlug: SLUG, passId: 'p1', passName: '10K', eventName: 'M210 Marathon', organizerUid: 'org_m210',
  attendee: { name: 'Asha', email: 'asha@example.test', phone: '+919840012345' },
  status: 'confirmed', paymentStatus: 'paid', amount: 50_000, ticketCode: TICKET,
  paymentId: 'pay_M210SECRET', razorpayOrderId: 'order_M210SECRET', refundId: 'rfnd_M210SECRET',
  ticket: { ticketId: REG, qrValue: QR, qrGeneratedAt: null },
  registeredAt: { toDate: () => new Date('2026-06-02T09:15:00Z') },
  ...o,
})
const call = async (id = REG, headers: Record<string, string> = { authorization: 'Bearer organizer-token' }) =>
  GET(new NextRequest(`https://registerdesk.in/api/tickets/${encodeURIComponent(id)}/pdf`, { headers }), { params: Promise.resolve({ registrationId: id }) })
const pdfText = async (res: Response) => geometryText(await readPdfGeometry(new Uint8Array(await res.arrayBuffer())))
const SECRETS = ['pay_M210SECRET', 'order_M210SECRET', 'rfnd_M210SECRET', 'asha@example.test', '+919840012345']

beforeEach(() => { h.qrDraws = []; h.registration = registration() })

describe('M2-10 · ticket PDF route — the nine scenarios', () => {
  it('1 · paid confirmed: 200 PDF, QR drawn with the stored payload byte-for-byte, entry instruction', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="ticket-${TICKET}.pdf"`)
    const text = await pdfText(res)
    expect(h.qrDraws).toEqual([QR])
    expect(text).toContain('CONFIRMED')
    expect(text).toContain('Show this QR code at the event entrance')
    expect(text).not.toContain('NOT VALID')
  })
  it('1b · a legacy registration without ticket.qrValue: payload derived exactly as before', async () => {
    h.registration = registration({ ticket: undefined })
    await pdfText(await call())
    const { buildQrValue } = await import('@/lib/tickets/generate')
    expect(h.qrDraws).toEqual([buildQrValue(SLUG, REG, TICKET)])
    expect(h.qrDraws[0]).toContain(TICKET)
    expect(h.qrDraws[0]).not.toContain('undefined')
  })
  it('2 · free confirmed: 200 PDF with a QR', async () => {
    h.registration = registration({ paymentStatus: 'not_required', amount: 0 })
    await pdfText(await call())
    expect(h.qrDraws).toEqual([QR])
  })
  for (const [name, o, word] of [
    ['3 · pending payment (with a code)', { status: 'pending_payment', paymentStatus: 'pending' }, 'NOT CONFIRMED'],
    ['3b · awaiting approval', { status: 'pending', paymentStatus: 'pending' }, 'PENDING'],
    ['4 · failed payment, unconfirmed', { status: 'pending_payment', paymentStatus: 'failed' }, 'NOT CONFIRMED'],
    ['5 · fully refunded', { paymentStatus: 'refunded', refundAmount: 50_000 }, 'REFUNDED'],
    ['7 · cancelled', { status: 'cancelled' }, 'CANCELLED'],
    ['7b · rejected', { status: 'rejected' }, 'NOT APPROVED'],
    ['7c · waitlisted', { status: 'waitlisted' }, 'NOT CONFIRMED'],
  ] as const) {
    it(`${name}: no QR at all, "NOT VALID FOR ENTRY", no gate instruction, a plain status word`, async () => {
      h.registration = registration(o)
      const res = await call()
      expect(res.status).toBe(200)
      const text = await pdfText(res)
      expect(h.qrDraws).toEqual([])
      expect(text).toContain('NOT VALID')
      expect(text).toContain(word)
      expect(text).not.toContain('Show this QR code at the event entrance')
      expect(text).not.toMatch(/PENDING_PAYMENT|pending_payment|undefined|null/)
    })
  }
  it('6 · partially refunded / refund in progress: still a valid ticket with a QR (M0 policy)', async () => {
    for (const o of [{ manualRefunds: { refundedPaise: 20_000 } }, { paymentStatus: 'refund_pending' }]) {
      h.qrDraws = []; h.registration = registration(o)
      const text = await pdfText(await call())
      expect(h.qrDraws, JSON.stringify(o)).toEqual([QR])
      expect(text).not.toContain('NOT VALID')
    }
  })
  it('8 · missing registration → 404; malformed id → 404 without touching Firestore', async () => {
    h.registration = null
    expect((await call()).status).toBe(404)
    for (const bad of ['..', '__x__']) {
      const res = await call(bad)
      expect(res.status, bad).toBe(404)
      expect(await res.json()).toEqual({ error: 'Not found' })
    }
  })
  it('9 · missing ticket code → 409 with one neutral sentence, no-store, no QR, nothing about the registration', async () => {
    for (const ticketCode of [undefined, null, '', '  ']) {
      h.qrDraws = []; h.registration = registration({ ticketCode, ticket: undefined })
      const res = await call()
      expect(res.status, String(ticketCode)).toBe(409)
      expect(res.headers.get('cache-control')).toBe('no-store')
      const body = await res.text()
      expect(JSON.parse(body)).toEqual({ error: 'This ticket is not available. Please contact the organizer.' })
      for (const s of [...SECRETS, 'confirmed', 'Asha', REG]) expect(body).not.toContain(s)
      expect(h.qrDraws).toEqual([])
    }
  })
  it('9b · missing attendee / event name / pass name / dates: a PDF, never a crash, never "undefined"', async () => {
    h.registration = registration({ attendee: undefined, eventName: undefined, passName: null, registeredAt: undefined, eventSlug: undefined })
    const res = await call()
    expect(res.status).toBe(200)
    const text = await pdfText(res)
    expect(text).not.toMatch(/undefined|null|NaN/)
    expect(h.qrDraws.length).toBe(1)
  })
})

describe('M2-10 · authorization and privacy', () => {
  it('no credentials → 403 before ANY state is revealed (a ticketless registration answers 403, not 409)', async () => {
    h.registration = registration({ ticketCode: null })
    const res = await call(REG, {})
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Forbidden' })
    const res2 = await call(REG, { authorization: 'Bearer someone-else' })
    expect(res2.status).toBe(403)
  })
  it('the PDF never carries gateway ids, email or phone', async () => {
    for (const o of [{}, { status: 'pending_payment' }, { paymentStatus: 'refunded' }]) {
      h.registration = registration(o)
      const text = await pdfText(await call())
      for (const s of SECRETS) expect(text, `${JSON.stringify(o)} ${s}`).not.toContain(s)
    }
  })
})

describe('M2-10 · generator null-safety (ascii(null) and every other field)', () => {
  const base: TicketData = { qrValue: QR, ticketCode: TICKET, registrationId: REG, attendeeName: 'Asha', passName: '10K', eventName: 'M210 Marathon', status: 'confirmed' }
  it('every text field may be null / undefined / non-string: no throw, nothing printed as "null" / "undefined"', async () => {
    const holes = { ticketCode: null, registrationId: undefined, attendeeName: null, passName: 42, eventName: undefined, eventDate: null, eventTime: {}, venue: null, registeredOn: undefined, status: null }
    const text = geometryText(await readPdfGeometry(await generateTicketPdf({ ...base, ...holes, voided: true } as unknown as TicketData)))
    expect(text).toContain('NOT VALID')
    expect(text).not.toMatch(/undefined|null|\[object Object\]|NaN/)
    for (const [k, v] of Object.entries(holes)) {
      await expect(generateTicketPdf({ ...base, [k]: v } as unknown as TicketData), k).resolves.toBeInstanceOf(Uint8Array)
    }
  })
  it('a valid ticket\'s layout and wording are unchanged; voided swaps the instruction box only', async () => {
    const ok = geometryText(await readPdfGeometry(await generateTicketPdf(base)))
    expect(ok).toContain('KEEP THIS TICKET READY')
    expect(ok).toContain('Show this QR code at the event entrance for check-in.')
    const v = geometryText(await readPdfGeometry(await generateTicketPdf({ ...base, status: 'cancelled', voided: true })))
    expect(v).not.toContain('KEEP THIS TICKET READY')
    expect(v).toContain('This ticket cannot be used for check-in. Please contact the organizer.')
  })
})
