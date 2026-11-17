// M0 — the ticket PDF never carries a scannable QR for a voided (fully refunded / cancelled)
// registration, and keeps it for every ticket the gate admits.
//
// Real: the PDF route, ticketValidity, lib/tickets/pdf (pdf-lib). The QR drawer is wrapped (the
// real one still runs) so the test can see whether a QR was drawn at all; the page text is
// read back with the shared geometry helper. Firestore, rate limiting and the event are doubles.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { readPdfGeometry, geometryText } from '../helpers/pdfGeometry'

const REG    = 'reg_m0Void01'
const TICKET = 'RD-M0VOID01'
const SLUG   = 'm0-void-marathon'
const QR     = `RD:${SLUG}:${REG}:${TICKET}`

const h = vi.hoisted(() => ({
  registration: {} as Record<string, unknown>,
  qrDraws: [] as string[],
}))

vi.mock('@/lib/qr/draw', async orig => {
  const real = await orig<typeof import('@/lib/qr/draw')>()
  return {
    ...real,
    drawQrToPdf: (...args: Parameters<typeof real.drawQrToPdf>) => {
      h.qrDraws.push(String(args[1]))
      return real.drawQrToPdf(...args)
    },
  }
})
vi.mock('@/lib/firebase/admin', () => ({
  adminDb: { collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => h.registration }) }) }) },
  adminAuth: { verifyIdToken: async () => ({ uid: 'org_m0' }) },
}))
vi.mock('@/lib/firebase/firestore/events', () => ({
  getEventBySlug: async () => ({ eventDetails: { info: { name: 'M0 Marathon' }, schedule: { startDate: '2099-08-22', startTime: '05:00 AM' }, venue: { type: 'physical', physical: { name: 'Stadium', city: 'Tirupur' } } } }),
}))
vi.mock('@/lib/rateLimit', () => ({ getClientIp: () => '203.0.113.9' }))
vi.mock('@/lib/rateLimit/policies', () => ({ RATE_POLICY: { pdfDownload: {} }, checkPolicy: () => ({ limited: false, retryAfter: 0 }) }))

import { GET } from '@/app/api/tickets/[registrationId]/pdf/route'
import { generateTicketPdf } from '@/lib/tickets/pdf'

const registration = (o: Record<string, unknown> = {}) => ({
  id: REG, eventSlug: SLUG, passId: 'p1', passName: '10K', eventName: 'M0 Marathon', organizerUid: 'org_m0',
  attendee: { name: 'Asha', email: 'asha@example.test', phone: '+919840012345' },
  status: 'confirmed', paymentStatus: 'paid', amount: 50_000, ticketCode: TICKET,
  ticket: { ticketId: REG, qrValue: QR, qrGeneratedAt: null },
  registeredAt: { toDate: () => new Date('2026-06-02T09:15:00Z') },
  ...o,
})

async function download() {
  const req = new NextRequest(`https://registerdesk.in/api/tickets/${REG}/pdf`, { headers: { authorization: 'Bearer organizer-token' } })
  const res = await GET(req, { params: Promise.resolve({ registrationId: REG }) })
  expect(res.status).toBe(200)
  return geometryText(await readPdfGeometry(new Uint8Array(await res.arrayBuffer())))
}

beforeEach(() => { h.qrDraws = []; h.registration = registration() })

describe('generateTicketPdf — voided: true', () => {
  const data = { qrValue: QR, ticketCode: TICKET, registrationId: REG, attendeeName: 'Asha', passName: '10K', eventName: 'M0 Marathon' }

  it('prints NOT VALID / FOR ENTRY and draws NO QR', async () => {
    const text = geometryText(await readPdfGeometry(await generateTicketPdf({ ...data, status: 'refunded', voided: true })))
    expect(text).toContain('NOT VALID')
    expect(text).toContain('FOR ENTRY')
    expect(text).toContain('REFUNDED')
    expect(h.qrDraws).toEqual([])
  })

  it('without voided, the QR is drawn with the payload passed through untouched', async () => {
    const text = geometryText(await readPdfGeometry(await generateTicketPdf({ ...data, status: 'confirmed' })))
    expect(h.qrDraws).toEqual([QR])
    expect(text).not.toContain('NOT VALID')
  })
})

describe('the ticket PDF route — the gate verdict decides the QR', () => {
  it.each([
    ['fully refunded',         { paymentStatus: 'refunded', refundAmount: 50_000 }, 'REFUNDED'],
    ['cancelled',              { status: 'cancelled' },                             'CANCELLED'],
    ['cancelled + refunded',   { status: 'cancelled', paymentStatus: 'refunded' },  'CANCELLED'],
  ])('%s → status printed, "NOT VALID FOR ENTRY", no scannable QR', async (_n, patch, label) => {
    h.registration = registration(patch)
    const text = await download()
    expect(text).toContain(label)
    expect(text).toContain('NOT VALID')
    expect(text).toContain('FOR ENTRY')
    expect(text).not.toContain('CONFIRMED')
    expect(h.qrDraws).toEqual([])
  })

  it.each([
    ['paid',                  {}],
    ['refund in progress',    { paymentStatus: 'refund_pending' }],
    ['partial gateway refund', { gatewayRefundedPaise: 20_000 }],
    ['partial manual refund', { manualRefunds: { refundedPaise: 10_000 } }],
  ])('%s → CONFIRMED with the scannable QR, exactly as before', async (_n, patch) => {
    h.registration = registration(patch)
    const text = await download()
    expect(text).toContain('CONFIRMED')
    expect(text).not.toContain('NOT VALID')
    expect(h.qrDraws).toEqual([QR])
  })
})
