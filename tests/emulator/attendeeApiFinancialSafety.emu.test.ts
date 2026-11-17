// M2-6A · F3 — through the REAL list (listAttendeeRegistrations) and detail (getAttendeeRegistrationDetail →
// toAttendeeRegistrationResponse) services on the Firestore emulator: refund figures are SENT only when the refund
// totals are trustworthy (consistent / legacy); mismatch / unverified withhold refundedPaise, netPaise and refundLabel,
// keep the original charge, and the line never states an unchecked amount. `unverified` is produced by the shared
// refund reader reporting a failed read (what a real Firestore error yields). PRIVATE namespace (afs<pid>).

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `afs${process.pid}`
const A = `${P}-a@rd.test`

const h = vi.hoisted(() => ({ failReads: false }))
vi.mock('@/lib/attendee/refundRecords', async orig => {
  const real = await orig<typeof import('@/lib/attendee/refundRecords')>()
  return {
    ...real,
    readAttendeeRefundHistory: async (id: string) => (h.failReads ? null : real.readAttendeeRefundHistory(id)),
    readAttendeeRefundHistories: async (ids: string[]) => (h.failReads ? new Map(ids.map(i => [i, null])) : real.readAttendeeRefundHistories(ids)),
  }
})

describeEmu('M2-6A · F3 — API financial safety (real services, real emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let list: typeof import('@/lib/attendee/data').listAttendeeRegistrations
  let getDetail: typeof import('@/lib/attendee/registrationDetail').getAttendeeRegistrationDetail
  let toResponse: typeof import('@/lib/attendee/registrationDetailResponse').toAttendeeRegistrationResponse
  const written: string[] = []
  const id = (k: string) => `${P}-${k}`

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ listAttendeeRegistrations: list } = await import('@/lib/attendee/data'))
    ;({ getAttendeeRegistrationDetail: getDetail } = await import('@/lib/attendee/registrationDetail'))
    ;({ toAttendeeRegistrationResponse: toResponse } = await import('@/lib/attendee/registrationDetailResponse'))
    const put = async (p: string, d: Record<string, unknown>) => { await db.doc(p).set(d); written.push(p) }
    const reg = (k: string, extra: Record<string, unknown>) => put(`registrations/${id(k)}`, {
      attendee: { name: 'QA', email: A }, eventSlug: `${P}-ev`, eventName: 'Run', status: 'confirmed', paymentStatus: 'paid', amount: 50_000,
      paymentProvider: 'razorpay', ticketCode: `RD-${k.toUpperCase().padEnd(8, 'X').slice(0, 8)}`, registeredAt: new Date(), ...extra,
    })
    const at = Timestamp.fromMillis(Date.parse('2026-11-02T10:00:00Z'))
    // consistent: a ₹200 manual refund, counted AND recorded
    await reg('consistent', { manualRefunds: { refundedPaise: 20_000 } })
    await put(`manualRegistrationRefunds/mr_${P}_c`, { id: `mr_${P}_c`, registrationId: id('consistent'), status: 'completed', amountPaise: 20_000, requestedAt: at, completedAt: at })
    // legacy: refunded in full, no refund record
    await reg('legacy', { paymentStatus: 'refunded', refundAmount: 50_000 })
    // mismatch: a ₹200 gateway refund recorded, but the registration counts ₹100 (manual) only
    await reg('mismatch', { manualRefunds: { refundedPaise: 10_000 } })
    await put(`registrationRefunds/rfnd_${P}_m`, { id: `rfnd_${P}_m`, registrationId: id('mismatch'), status: 'processed', origin: 'webhook', amountPaise: 20_000, createdAt: at, processedAt: at })
    await put(`manualRegistrationRefunds/mr_${P}_m`, { id: `mr_${P}_m`, registrationId: id('mismatch'), status: 'completed', amountPaise: 10_000, requestedAt: at, completedAt: at })
  }, T)

  afterAll(async () => { h.failReads = false; if (db) for (const p of written) await db.recursiveDelete(db.doc(p)).catch(() => null) }, T)

  async function both(k: string) {
    const item = (await list(A, { limit: 20 })).items.find(r => r.registrationId === id(k))!
    const det = toResponse((await getDetail(id(k), A))!)
    return { item, det }
  }

  it('consistent and legacy: the approved refund figures are sent (list + detail)', async () => {
    const c = await both('consistent')
    expect(c.det.refunds.totals).toBe('consistent')
    expect(c.det.payment).toMatchObject({ amountPaise: 50_000, refundedPaise: 20_000, netPaise: 30_000, refundLabel: 'Partially refunded' })
    expect(c.item).toMatchObject({ amountPaid: 50_000, refundedPaise: 20_000, refundLabel: 'Partially refunded', refundLine: 'Partially refunded · ₹200' })
    const l = await both('legacy')
    expect(l.det.refunds.totals).toBe('legacy')
    expect(l.det.payment).toMatchObject({ refundedPaise: 50_000, netPaise: 0, refundLabel: 'Refunded' })
    expect(l.item).toMatchObject({ refundedPaise: 50_000, refundLabel: 'Refunded', refundLine: '₹500 refunded' })
  }, T)

  it('mismatch: refund figures withheld from BOTH APIs; the original charge and the history stay', async () => {
    const m = await both('mismatch')
    expect(m.det.refunds.totals).toBe('mismatch')
    expect(m.det.payment).toMatchObject({ amountPaise: 50_000, refundedPaise: null, netPaise: null, refundLabel: null })
    expect(m.det.refunds.history.map(e => [e.type, e.state, e.amountPaise])).toEqual([['gateway', 'completed', 20_000], ['manual', 'completed', 10_000]])
    expect(m.item).toMatchObject({ amountPaid: 50_000, refundedPaise: null, refundLabel: null, refundLine: 'Refund total unavailable' })
  }, T)

  it('UNVERIFIED (refund reads fail): nothing unchecked is sent — no refunded total, net, label or amount-bearing line', async () => {
    h.failReads = true
    try {
      for (const k of ['consistent', 'legacy', 'mismatch']) {
        const u = await both(k)
        expect(u.det.refunds, k).toMatchObject({ available: false, totals: 'unverified', history: [], line: 'Refund details unavailable' })
        expect(u.det.payment, k).toMatchObject({ amountPaise: 50_000, refundedPaise: null, netPaise: null, refundLabel: null })
        expect(u.item, k).toMatchObject({ refundedPaise: null, refundLabel: null, refundLine: 'Refund details unavailable' })
        for (const blob of [JSON.stringify(u.det.payment), JSON.stringify(u.det.refunds), JSON.stringify(u.item)]) {
          for (const leak of ['20000', '30000', '10000', '₹']) expect(blob, `${k}:${leak}`).not.toContain(leak)
        }
      }
    } finally { h.failReads = false }
  }, T)
})
