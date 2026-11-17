// M2-4 — the refund history through the REAL route GET /api/attendee/registrations/[id] and the REAL M2-1 service on
// the Firestore emulator, reading real registrationRefunds + manualRegistrationRefunds documents. Only the attendee
// session is stubbed (its cookie reader needs a request context). PRIVATE namespace (arh<pid>); all docs deleted after.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `arh${process.pid}`

const h = vi.hoisted(() => ({ session: null as null | { sessionId: string; email: string; normalizedEmail: string } }))
vi.mock('@/lib/attendee/auth', async orig => ({
  ...(await orig<typeof import('@/lib/attendee/auth')>()),
  requireAttendee:       async () => h.session,
  verifyAttendeeSession: async () => h.session,
}))

const A = `${P}-a@rd.test`
const B = `${P}-b@rd.test`
type Entry = { type: string; state: string; amountPaise: number | null; currency: string | null; date: string | null; dateKind: string | null }

describeEmu('M2-4 · refund history (real route, real emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let GET: typeof import('@/app/api/attendee/registrations/[id]/route').GET
  const written: string[] = []
  const id = (s: string) => `${P}-${s}`
  const as = (email: string | null) => { h.session = email ? { sessionId: 'x'.repeat(64), email, normalizedEmail: email } : null }
  async function call(regId: string) {
    const res = await GET(new Request(`http://x/api/attendee/registrations/${encodeURIComponent(regId)}`), { params: Promise.resolve({ id: regId }) })
    const text = await res.text()
    return { status: res.status, text, body: JSON.parse(text) as { registration?: { refunds: { available: boolean; history: Entry[] }; payment: Record<string, unknown> } } }
  }
  const at = (iso: string) => Timestamp.fromDate(new Date(iso))

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ GET } = await import('@/app/api/attendee/registrations/[id]/route'))
    const put = async (path: string, data: Record<string, unknown>) => { await db.doc(path).set(data); written.push(path) }
    const reg = (email: string, extra: Record<string, unknown> = {}) => ({
      attendee: { name: 'QA', email }, eventSlug: `${P}-ev`, eventName: 'Run', passId: 'p1', passName: 'General', organizerUid: `${P}-ORG`,
      status: 'confirmed', paymentStatus: 'paid', amount: 50_000, paymentProvider: 'razorpay', paymentId: `pay_${P}`, paymentOrderId: `order_${P}`,
      ticketCode: 'RD-REFHIST1', registeredAt: new Date('2026-11-01T09:00:00Z'), ...extra,
    })
    const gw = (refundId: string, regId: string | null, extra: Record<string, unknown>) => put(`registrationRefunds/${refundId}`, {
      id: refundId, razorpayRefundId: refundId, gatewayPaymentId: `pay_${P}`, gatewayOrderId: `order_${P}`, registrationId: regId, eventSlug: `${P}-ev`,
      organizerUid: `${P}-ORG`, amountPaise: 10_000, status: 'processed', origin: 'webhook', initiatedBy: 'webhook', reason: `${P}-REASON`, ...extra,
    })
    // the registration: ₹500 paid, ₹200 counted as refunded (the registration mirror — the M2-3 authority)
    await put(`registrations/${id('a')}`, reg(A, { gatewayRefundedPaise: 20_000 }))
    await gw(`rfnd_${P}_1`, id('a'), { amountPaise: 20_000, status: 'linked', reviewRequired: 'partial_refund', reviewOpen: true, createdAt: at('2026-11-02T10:00:00Z') })
    await gw(`rfnd_${P}_2`, id('a'), { status: 'failed', failedAt: at('2026-11-04T12:00:00Z'), failureReason: `${P}-BANK`, createdAt: at('2026-11-03T10:00:00Z') })
    await gw(`rfnd_${P}_3`, id('a'), { status: 'linked', origin: 'organizer', metadata: { gatewayStatus: 'pending' }, createdAt: at('2026-11-05T10:00:00Z') })
    await gw(`rfnd_${P}_4`, id('a'), { reviewRequired: 'failed_after_processed', reviewOpen: true, createdAt: 'not-a-timestamp' })
    await put(`manualRegistrationRefunds/mr_${P}_1`, { id: `mr_${P}_1`, registrationId: id('a'), status: 'pending', amountPaise: 5_000, requestedAt: at('2026-11-06T10:00:00Z'), recipient: { name: `${P}-RECIPIENT` }, reference: `${P}-UTR` })
    await put(`manualRegistrationRefunds/mr_${P}_2`, { id: `mr_${P}_2`, registrationId: id('a'), status: 'cancelled', amountPaise: 5_000, requestedAt: at('2026-11-01T10:00:00Z') })
    // unrelated records that must NEVER appear on A's registration
    await gw(`rfnd_${P}_unlinked`, null, { status: 'unlinked', createdAt: at('2026-11-02T10:00:00Z') })
    await put(`registrations/${id('a2')}`, reg(A))
    await gw(`rfnd_${P}_a2`, id('a2'), { createdAt: at('2026-11-02T10:00:00Z') })
    await put(`registrations/${id('b')}`, reg(B))
    await gw(`rfnd_${P}_b`, id('b'), { createdAt: at('2026-11-02T10:00:00Z') })
    // a full refund, and a registration with no refunds
    await put(`registrations/${id('full')}`, reg(A, { paymentStatus: 'refunded', refundAmount: 50_000, refundId: `rfnd_${P}_full` }))
    await gw(`rfnd_${P}_full`, id('full'), { amountPaise: 50_000, createdAt: at('2026-11-02T10:00:00Z'), processedAt: at('2026-11-02T10:05:00Z') })
    await put(`registrations/${id('none')}`, reg(A))
  }, T)

  afterAll(async () => { if (db) for (const p of written) await db.recursiveDelete(db.doc(p)).catch(() => null) }, T)

  it('every state, oldest first, each refund once — failed / pending / review never reduce the M2-3 totals', async () => {
    as(A)
    const r = await call(id('a'))
    expect(r.status).toBe(200)
    // M2-5 — a refund UNDER REVIEW: the counted total is withheld ("Refund total unavailable"), never shown as successful
    expect(r.body.registration!.refunds).toEqual({ available: true, totals: 'mismatch', line: 'Refund total unavailable', history: [
      { type: 'gateway', state: 'completed',    amountPaise: 20_000, currency: 'INR', date: '2026-11-02T10:00:00.000Z', dateKind: 'completed' },   // partial (webhook)
      { type: 'gateway', state: 'failed',       amountPaise: 10_000, currency: 'INR', date: '2026-11-04T12:00:00.000Z', dateKind: 'failed' },
      { type: 'gateway', state: 'processing',   amountPaise: 10_000, currency: 'INR', date: '2026-11-05T10:00:00.000Z', dateKind: 'requested' },
      { type: 'manual',  state: 'requested',    amountPaise: 5_000,  currency: 'INR', date: '2026-11-06T10:00:00.000Z', dateKind: 'requested' },
      { type: 'gateway', state: 'under_review', amountPaise: 10_000, currency: 'INR', date: null, dateKind: null },                                  // invalid timestamp: undated, last
    ] })
    // M2-6A · F3 — a refund UNDER REVIEW makes the totals untrustworthy: the API withholds the refunded total, net and
    // label (the original charge stays); the history above still lists every refund
    expect(r.body.registration!.payment).toMatchObject({ amountPaise: 50_000, refundedPaise: null, netPaise: null, refundLabel: null })
  }, T)

  it('a full gateway refund; a registration with no refunds → an empty (available) history', async () => {
    as(A)
    expect((await call(id('full'))).body.registration!.refunds.history).toEqual([
      { type: 'gateway', state: 'completed', amountPaise: 50_000, currency: 'INR', date: '2026-11-02T10:05:00.000Z', dateKind: 'completed' },
    ])
    expect((await call(id('none'))).body.registration!.refunds).toEqual({ available: true, history: [], totals: 'consistent', line: null })
  }, T)

  it('NO refund / payment / order id, recipient, reference, reason or gateway text in any response', async () => {
    as(A)
    for (const k of ['a', 'full', 'none']) {
      const { text } = await call(id(k))
      for (const s of [`rfnd_${P}`, `mr_${P}`, `pay_${P}`, `order_${P}`, `${P}-REASON`, `${P}-BANK`, `${P}-RECIPIENT`, `${P}-UTR`, `${P}-ORG`, 'gatewayStatus', 'failureReason', 'reviewRequired', 'razorpay']) {
        expect(text, `${k}:${s}`).not.toContain(s)
      }
    }
  }, T)

  it('UNAUTHORIZED: no session → 401; another attendee → the same 404 as missing (their refunds never read out); malformed ids → 404', async () => {
    as(null)
    expect((await call(id('a'))).status).toBe(401)
    as(B)
    const other = await call(id('a'))
    expect(other.status).toBe(404)
    expect(other.text).toBe((await call(id('missing'))).text)
    expect(other.text).not.toContain('refunds')
    for (const bad of ['a/b', '..', 'x'.repeat(2000)]) expect((await call(bad)).status, bad).toBe(404)
    // B sees only B's own refund
    expect((await call(id('b'))).body.registration!.refunds.history).toHaveLength(1)
  }, T)
})
