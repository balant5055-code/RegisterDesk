// M2-3 — the payment summary + history through the REAL route GET /api/attendee/registrations/[id] and the REAL
// M2-1 service on the Firestore emulator. Only the attendee session is stubbed (its cookie reader needs a request
// context). PRIVATE namespace (aps<pid>); every document written is deleted in afterAll.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `aps${process.pid}`

const h = vi.hoisted(() => ({ session: null as null | { sessionId: string; email: string; normalizedEmail: string } }))
vi.mock('@/lib/attendee/auth', async orig => ({
  ...(await orig<typeof import('@/lib/attendee/auth')>()),
  requireAttendee:       async () => h.session,
  verifyAttendeeSession: async () => h.session,
}))

const A = `${P}-a@rd.test`
const B = `${P}-b@rd.test`

describeEmu('M2-3 · payment summary + history (real route, real emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let GET: typeof import('@/app/api/attendee/registrations/[id]/route').GET
  const written: string[] = []
  const id = (s: string) => `${P}-${s}`
  const as = (email: string | null) => { h.session = email ? { sessionId: 'x'.repeat(64), email, normalizedEmail: email } : null }
  async function call(regId: string) {
    const res = await GET(new Request(`http://x/api/attendee/registrations/${encodeURIComponent(regId)}`), { params: Promise.resolve({ id: regId }) })
    const text = await res.text()
    return { status: res.status, text, body: JSON.parse(text) as { registration?: { payment: Record<string, unknown> } & Record<string, unknown> } }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ GET } = await import('@/app/api/attendee/registrations/[id]/route'))
    const put = async (path: string, data: Record<string, unknown>) => { await db.doc(path).set(data); written.push(path) }
    const reg = (email: string, extra: Record<string, unknown> = {}) => ({
      attendee: { name: 'QA', email }, eventSlug: `${P}-ev`, eventName: 'Run', passId: 'p1', passName: 'General', organizerUid: `${P}-ORG`,
      status: 'confirmed', paymentStatus: 'paid', amount: 49_900, attendeeFeePaise: 900, paymentProvider: 'razorpay',
      paymentId: `pay_${P}`, paymentOrderId: `order_${P}`, razorpayOrderId: `order_${P}`, ticketCode: 'RD-PAYSUMM1',
      registeredAt: new Date('2026-11-01T10:00:00Z'), ...extra,
    })
    await put(`registrations/${id('paid')}`, reg(A))
    await put(`registrations/${id('partial')}`, reg(A, { gatewayRefundedPaise: 9_900 }))
    await put(`registrations/${id('full')}`, reg(A, { paymentStatus: 'refunded', refundAmount: 49_900, refundId: `rfnd_${P}` }))
    await put(`registrations/${id('pending')}`, reg(A, { paymentStatus: 'pending' }))
    const noAmount = reg(A) as Record<string, unknown>; delete noAmount.amount
    await put(`registrations/${id('noamount')}`, noAmount)
    await put(`registrations/${id('walkin')}`, { ...reg(A, { paymentMethod: 'cash' }), paymentProvider: null, paymentId: null, paymentOrderId: null, razorpayOrderId: null })
    await put(`registrations/${id('free')}`, reg(A, { paymentStatus: 'not_required', amount: 0, paymentProvider: null, paymentId: null }))
    await put(`registrations/${id('b')}`, reg(B))
  }, T)

  afterAll(async () => { if (db) for (const p of written) await db.recursiveDelete(db.doc(p)).catch(() => null) }, T)

  it('successful payment: original amount, INR, online, one completed payment', async () => {
    as(A)
    const r = await call(id('paid'))
    expect(r.status).toBe(200)
    expect(r.body.registration!.payment).toEqual({
      kind: 'online', amountPaise: 49_900, currency: 'INR', refundedPaise: 0, netPaise: null, refundLabel: null,
      methodLabel: 'Online payment', history: [{ type: 'payment', state: 'completed', amountPaise: 49_900 }],
    })
  }, T)

  it('partial and full refunds: original kept, refunded + net separate; pending → awaiting; missing amount → null; walk-in / free', async () => {
    as(A)
    expect((await call(id('partial'))).body.registration!.payment).toMatchObject({ amountPaise: 49_900, refundedPaise: 9_900, netPaise: 40_000, refundLabel: 'Partially refunded' })
    expect((await call(id('full'))).body.registration!.payment).toMatchObject({ amountPaise: 49_900, refundedPaise: 49_900, netPaise: 0, refundLabel: 'Refunded', history: [{ type: 'payment', state: 'completed', amountPaise: 49_900 }] })
    expect((await call(id('pending'))).body.registration!.payment).toMatchObject({ history: [{ type: 'payment', state: 'pending', amountPaise: 49_900 }], netPaise: null })
    expect((await call(id('noamount'))).body.registration!.payment).toMatchObject({ amountPaise: null, currency: null, history: [{ type: 'payment', state: 'completed', amountPaise: null }] })
    expect((await call(id('walkin'))).body.registration!.payment).toMatchObject({ kind: 'walk_in', methodLabel: 'Paid at venue (cash)' })
    expect((await call(id('free'))).body.registration!.payment).toEqual({ kind: 'free', amountPaise: null, currency: null, refundedPaise: 0, netPaise: null, refundLabel: null, methodLabel: null, history: [] })
  }, T)

  it('NO gateway id, order id, refund id, fee or organizer value in any response', async () => {
    as(A)
    for (const k of ['paid', 'partial', 'full', 'pending', 'noamount', 'walkin', 'free']) {
      const { text } = await call(id(k))
      for (const s of [`pay_${P}`, `order_${P}`, `rfnd_${P}`, `${P}-ORG`, 'paymentId', 'paymentOrderId', 'razorpay', 'attendeeFeePaise', '"900"', ':900,', 'organizerUid']) {
        expect(text, `${k}:${s}`).not.toContain(s)
      }
    }
  }, T)

  it('UNAUTHORIZED: no session → 401; another attendee → the same 404 as a missing id; malformed ids → 404', async () => {
    as(null)
    expect((await call(id('paid'))).status).toBe(401)
    as(B)
    const other = await call(id('paid'))
    const missing = await call(id('does-not-exist'))
    expect(other.status).toBe(404)
    expect(other.text).toBe(missing.text)                                   // indistinguishable from "missing"
    for (const bad of ['a/b', '..', '', 'x'.repeat(2000)]) expect((await call(bad)).status, bad).toBe(404)
  }, T)
})
