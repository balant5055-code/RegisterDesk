// M1-5 — the attendee registrations API's payment / refund / ticket-link fields, against the
// REAL Firestore emulator and the real route. Additive fields only: ownership, ordering and
// keyset pagination must be exactly as before.
//
// Real: GET /api/attendee/registrations, lib/attendee/data, paymentDisplay, ticketValidity.
// Stubbed: the attendee session (covered by attendeeOtpAuth.emu). PRIVATE namespace; every
// document written is deleted in afterAll (which runs even when assertions fail).

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `ard${process.pid}`

const h = vi.hoisted(() => ({ session: null as null | { sessionId: string; email: string; normalizedEmail: string } }))
vi.mock('@/lib/attendee/auth', async orig => ({
  ...(await orig<typeof import('@/lib/attendee/auth')>()),
  requireAttendee:       async () => h.session,
  verifyAttendeeSession: async () => h.session,
}))

type Json = Record<string, unknown>
const A = `${P}-a@rd.test`
const B = `${P}-b@rd.test`

// [name, fields, expected {refundLabel, refundedPaise, ticket}] — newest first (registeredAt desc)
const ROWS: Array<[string, Json, { refundLabel: string | null; refundedPaise: number; ticket: boolean }]> = [
  ['paid',            { status: 'confirmed', paymentStatus: 'paid', amount: 50_000 },                                              { refundLabel: null,                 refundedPaise: 0,      ticket: true  }],
  ['no paymentStatus', { status: 'confirmed', amount: 25_000 },                                                                    { refundLabel: null,                 refundedPaise: 0,      ticket: true  }],
  ['refund pending',  { status: 'confirmed', paymentStatus: 'refund_pending', amount: 50_000 },                                    { refundLabel: 'Refund pending',     refundedPaise: 0,      ticket: true  }],
  ['partial gateway', { status: 'confirmed', paymentStatus: 'paid', amount: 50_000, gatewayRefundedPaise: 20_000 },                { refundLabel: 'Partially refunded', refundedPaise: 20_000, ticket: true  }],
  ['partial manual',  { status: 'confirmed', paymentStatus: 'paid', amount: 50_000, manualRefunds: { refundedPaise: 10_000 } },    { refundLabel: 'Partially refunded', refundedPaise: 10_000, ticket: true  }],
  ['fully refunded',  { status: 'confirmed', paymentStatus: 'refunded', amount: 50_000, refundAmount: 50_000 },                    { refundLabel: 'Refunded',           refundedPaise: 50_000, ticket: false }],
  ['cancelled',       { status: 'cancelled', paymentStatus: 'paid', amount: 50_000 },                                              { refundLabel: null,                 refundedPaise: 0,      ticket: false }],
  ['pending payment', { status: 'pending', paymentStatus: 'pending', amount: 50_000 },                                             { refundLabel: null,                 refundedPaise: 0,      ticket: false }],
  ['free',            { status: 'confirmed', paymentStatus: 'not_required', amount: 0 },                                           { refundLabel: null,                 refundedPaise: 0,      ticket: true  }],
]

describeEmu('M1-5 · attendee registrations: payment, refund and ticket-link fields', () => {
  let db: import('firebase-admin/firestore').Firestore
  let GET: (r: NextRequest) => Promise<Response>
  const written: string[] = []
  const ids: string[] = []

  const as = (email: string | null) => { h.session = email ? { sessionId: 'x'.repeat(64), email, normalizedEmail: email } : null }
  async function page(params: Record<string, string> = {}) {
    const url = new URL('http://x/api/attendee/registrations')
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    const res = await GET(new NextRequest(url))
    return { status: res.status, body: await res.json() as Json }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    const { Timestamp } = await import('firebase-admin/firestore')
    ;({ GET } = await import('@/app/api/attendee/registrations/route'))
    const S0 = 1_800_000_000
    const batch = db.batch()
    ROWS.forEach(([, fields], i) => {
      const id = `${P}-r-${String(i).padStart(2, '0')}`
      ids.push(id)
      const path = `registrations/${id}`
      batch.set(db.doc(path), { attendee: { email: A, name: 'Pay' }, eventSlug: `${P}-ev`, eventName: `E${i}`, ticketCode: `RD-${P.toUpperCase()}${i}`, registeredAt: new Timestamp(S0 - i * 10, 0), ...fields })
      written.push(path)
    })
    const bPath = `registrations/${P}-b-0`
    batch.set(db.doc(bPath), { attendee: { email: B, name: 'Other' }, eventSlug: `${P}-ev`, eventName: 'B', status: 'confirmed', paymentStatus: 'refunded', amount: 99_900, refundAmount: 99_900, ticketCode: 'RD-B', registeredAt: new Timestamp(S0, 0) })
    written.push(bPath)
    await batch.commit()
  }, T)

  afterAll(async () => {
    if (!db) return
    for (const p of written) await db.recursiveDelete(db.doc(p)).catch(() => null)
  }, T)

  it('every state carries the shared refund label, the counted refund total and an M0-gated ticket link', async () => {
    as(A)
    const items: Json[] = []
    let cursor: string | null = null
    for (let i = 0; i < 10; i++) {
      const r = await page({ limit: '4', ...(cursor ? { cursor } : {}) })
      expect(r.status).toBe(200)
      items.push(...(r.body.items as Json[]))
      cursor = r.body.nextCursor as string | null
      if (!cursor) break
    }
    expect(items.map(i => i.registrationId)).toEqual(ids)                      // order + completeness unchanged
    ROWS.forEach(([name, fields, exp], i) => {
      const it = items[i]
      expect({ name, refundLabel: it.refundLabel, refundedPaise: it.refundedPaise }).toEqual({ name, refundLabel: exp.refundLabel, refundedPaise: exp.refundedPaise })
      expect({ name, ticketPageUrl: it.ticketPageUrl }).toEqual({ name, ticketPageUrl: exp.ticket ? `/tickets/${ids[i]}` : null })
      expect({ name, amountPaid: it.amountPaid }).toEqual({ name, amountPaid: fields.amount ?? 0 })   // the charged amount
    })
  }, T)

  it('pagination is unchanged: limit 4 → pages of 4, 4, 1 with a cursor until the end', async () => {
    as(A)
    const sizes: number[] = []
    let cursor: string | null = null
    for (let i = 0; i < 10; i++) {
      const r = await page({ limit: '4', ...(cursor ? { cursor } : {}) })
      sizes.push((r.body.items as Json[]).length)
      cursor = r.body.nextCursor as string | null
      if (!cursor) break
    }
    expect(sizes).toEqual([4, 4, 1])
  }, T)

  it('ownership is unchanged: another attendee sees only their own row (and its refund), never A\'s', async () => {
    as(B)
    const r = await page()
    expect((r.body.items as Json[]).map(i => i.registrationId)).toEqual([`${P}-b-0`])
    expect((r.body.items as Json[])[0]).toMatchObject({ refundLabel: 'Refunded', refundedPaise: 99_900, ticketPageUrl: null })
    as(null)
    expect((await page()).status).toBe(401)
  }, T)
})
