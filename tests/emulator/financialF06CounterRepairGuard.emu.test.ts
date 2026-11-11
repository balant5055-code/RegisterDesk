// F-06 — the nightly counter repair (lib/reconciliation/events.ts reconcileOneEvent, sessions.ts) used to write ABSOLUTE
// recomputed values outside any transaction, after a snapshot it compared against; a live registration landing between
// the snapshot and the counts, and another between the counts and the write, was overwritten — an oversell (3 confirmed /
// capacity 2) even on a counter that was correct. The repair now writes only in a transaction that re-reads the counter
// and finds every protected field unchanged; otherwise it skips and reports 'concurrent_change'.
// Real registration, settlement, approval, cancellation, restore, refund-release and session-allocation transactions on
// the Firestore emulator (PRIVATE namespace), deterministic seams (no sleeps). Harness: the RD-B11 reservation suite's.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `f06r${process.pid}`
const OWNER = `${P}-owner`

const h = vi.hoisted(() => ({
  seq: 0, orders: [] as string[], emails: [] as string[], emailThrows: false,
  /** F-06 seams (each runs ONCE): just after the repair read its counter snapshot; between its counts and its write;
   *  just before the next transaction starts (the reconciler's guarded write). */
  afterSnapshot: null as null | (() => Promise<void>),
  mid: null as null | (() => Promise<void>),
  beforeTxn: null as null | (() => Promise<void>),
  /** just after the repair read the attendance shards (before its check-in count) */
  afterShards: null as null | (() => Promise<void>),
}))
vi.mock('@/lib/firebase/firestore/registrationCounters', async orig => {
  const real = await orig<typeof import('@/lib/firebase/firestore/registrationCounters')>()
  return { ...real,
    getAttendanceShardSums: async (...a: Parameters<typeof real.getAttendanceShardSums>) => {
      if (h.afterSnapshot) { const f = h.afterSnapshot; h.afterSnapshot = null; await f() }
      const r = await real.getAttendanceShardSums(...a)
      if (h.afterShards) { const f = h.afterShards; h.afterShards = null; await f() }
      return r
    },
    sumConfirmedRevenueFromLedgerChecked: async (...a: Parameters<typeof real.sumConfirmedRevenueFromLedgerChecked>) => {
      const r = await real.sumConfirmedRevenueFromLedgerChecked(...a)
      if (h.mid) { const f = h.mid; h.mid = null; await f() }
      return r
    },
  }
})
vi.mock('@/lib/firebase/admin', async orig => {
  const real = await orig<typeof import('@/lib/firebase/admin')>()
  const db = real.adminDb as unknown as { runTransaction: (...a: unknown[]) => Promise<unknown> }
  const run = db.runTransaction.bind(db)
  db.runTransaction = async (...a: unknown[]) => { if (h.beforeTxn) { const f = h.beforeTxn; h.beforeTxn = null; await f() } return run(...a) }
  return real
})

vi.mock('@/lib/platform/pricing/resolver', async orig => ({
  ...(await orig<typeof import('@/lib/platform/pricing/resolver')>()),
  resolvePlatformPricing: async () => ({ features: { pricingEngineEnabled: false } }),
}))
vi.mock('@/lib/billing/feeEngine', async orig => ({
  ...(await orig<typeof import('@/lib/billing/feeEngine')>()),
  getFeePlanForOrganizer: async () => ({ planTier: 'starter', feeConfigId: 'plan:starter' }),
}))
vi.mock('@/lib/rateLimit/redis', () => ({ checkDistributedRateLimit: async () => ({ allowed: true, resetAt: 0 }) }))
vi.mock('@/lib/rateLimit', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit')>()),
  checkRateLimit: () => ({ allowed: true, limited: false, remaining: 99, resetAt: 0 }),
}))
vi.mock('@/lib/registrations/gate', async orig => ({
  ...(await orig<typeof import('@/lib/registrations/gate')>()),
  checkRegistrationGate: async () => ({ allowed: true }),
}))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({
  sendConfirmationEmail: async (a: { registrationId: string }) => {
    h.emails.push(a.registrationId)
    if (h.emailThrows) throw new Error('email provider exploded (stub)')
  },
}))
vi.mock('@/lib/payments/providers', async orig => {
  const real = await orig<typeof import('@/lib/payments/providers')>()
  const adapter = {
    createOrder: async () => {
      const id = `order_${P}_${++h.seq}`
      h.orders.push(id)
      return { providerOrderId: id, checkout: { provider: 'razorpay', keyId: 'rzp_test_stub' } }
    },
    getCheckoutHandoff: async () => ({ provider: 'razorpay', keyId: 'rzp_test_stub' }),
    fetchOrderPayments: async () => [],
  }
  return { ...real, resolveActivePaymentProviderForNewOrder: async () => ({ ok: true, provider: 'razorpay' }), resolvePaymentProvider: () => adapter }
})
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_stub', RAZORPAY_KEY_SECRET: 'stub',
  razorpay: { orders: { fetchPayments: async () => ({ items: [] }) }, payments: { refund: async () => { throw new Error('no refunds in this suite') } } },
}))
vi.mock('@/lib/firebase/firestore/platformTransactions', () => ({
  recordPlatformTransactionAndCredit: async () => {}, reversePlatformTransactionAndDebit: async () => {},
}))
vi.mock('@/lib/monitoring/sentry', () => ({
  captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {},
}))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()),
  notifyPaymentReceived: async () => undefined,
}))

type Json = Record<string, unknown>

describeEmu('F-06 · counter repair never overwrites a live counter change (guarded transactional reconciliation)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let submit: (r: NextRequest) => Promise<Response>
  let createOrder: (r: NextRequest) => Promise<Response>
  let settle: typeof import('@/lib/payments/settleCapturedRegistration')['settleCapturedRegistration']
  let regsLib: typeof import('@/lib/firebase/firestore/registrations')
  const slugs: string[] = []
  let keySeq = 0

  async function seedEvent(key: string, o: { paid?: boolean; manual?: boolean; capacity?: number; passQty?: number } = {}) {
    const slug = `${P}-${key}`
    slugs.push(slug)
    const paid = o.paid !== false
    await adminDb.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: o.capacity ?? 500,
      eventType: 'conference', eventSubtype: null,
      pricing: { eventType: paid ? 'paid' : 'free', passes: [{ id: 'p1', name: 'Entry', type: paid ? 'paid' : 'free', price: paid ? 500 : 0,
        earlyBirdEnabled: false, unlimited: false, quantity: o.passQty ?? 500, visibility: 'public', status: 'active' }] },
      eventDetails: { info: { name: `Reserve ${key}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [], registrationRules: {} },
      accessControl: { type: 'open', confirmationMode: o.manual === false ? 'auto' : 'manual' },
    })
    return slug
  }
  const body = (slug: string, n: number) => JSON.stringify({
    slug, passId: 'p1', attendee: { name: 'Attendee', email: `r${n}@rd.test`, phone: `+9171000${String(n).padStart(5, '0')}` },
    formResponses: {}, idempotencyKey: `${P}key${String(n).padStart(12, '0')}`, termsAccepted: true,
  })
  const call = async (route: (r: NextRequest) => Promise<Response>, p: string, raw: string) => {
    const res = await route(new NextRequest(`http://x/api/registrations/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw }))
    return { status: res.status, body: await res.json().catch(() => ({})) as Json }
  }
  const reg = async (id: unknown) => (await adminDb.doc(`registrations/${String(id)}`).get()).data() as Json
  const regs = async (slug: string) => (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).docs
  const counter = async (slug: string) => ((await adminDb.doc(`registrationCounters/${slug}`).get()).data() ?? {}) as Json
  const seats = async (slug: string) => {
    const c = await counter(slug)
    return {
      total: Number(c.totalCount ?? 0), reserved: Number(c.reservedCount ?? 0), pending: Number(c.pendingCount ?? 0),
      passTotal: Number((c.passCounts as Json | undefined)?.p1 ?? 0), passReserved: Number((c.reservedPassCounts as Json | undefined)?.p1 ?? 0),
    }
  }

  /** create-order → the captured payment settled (webhook path). Returns the settle outcome. */
  async function pay(slug: string) {
    const n = ++keySeq
    const r = await call(createOrder, 'create-order', body(slug, n))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const orderId = String(r.body.orderId)
    const intent = (await adminDb.doc(`paymentIntents/${orderId}`).get()).data() as Json
    return settle({ orderId, paymentId: `pay_${P}_${n}`, intent: { ...intent, provider: 'razorpay' } as never, source: 'webhook' }) as Promise<{ kind: string; registrationId?: string; reason?: string }>
  }
  async function paidPending(slug: string) {
    const res = await pay(slug)
    expect(res.kind).toBe('settled')
    return String(res.registrationId)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ POST: submit } = await import('@/app/api/registrations/submit/route') as never)
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route') as never)
    ;({ settleCapturedRegistration: settle } = await import('@/lib/payments/settleCapturedRegistration'))
    regsLib = await import('@/lib/firebase/firestore/registrations')
  }, T)
  beforeEach(() => { h.emails = []; h.emailThrows = false; h.afterSnapshot = null; h.mid = null; h.beforeTxn = null; h.afterShards = null })

  afterAll(async () => {
    for (const slug of slugs) {
      for (const d of await regs(slug)) await adminDb.recursiveDelete(d.ref).catch(() => null)
      for (const c of (await adminDb.collection('registrationClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      for (const c of (await adminDb.collection('paymentAttemptClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      await adminDb.recursiveDelete(adminDb.doc(`events/${slug}`)).catch(() => null)
      await adminDb.doc(`registrationCounters/${slug}`).delete().catch(() => null)
    }
    for (const o of h.orders) await adminDb.doc(`paymentIntents/${o}`).delete().catch(() => null)
  }, T)

  // ═══ F-06 helpers ════════════════════════════════════════════════════════════════════════════════════════════
  const guard = () => { if (!(process.env.GCLOUD_PROJECT ?? '').includes('private')) throw new Error('runs global reconcilers: private namespace only') }
  const recon = async (slug: string, repair = true) => (await import('@/lib/reconciliation/events')).reconcileOneEvent(slug, { events: true, passes: true }, repair)
  const fmt = (m: Array<{ field: string; actual: number; expected: number; repaired: boolean; skipped?: string }>) =>
    m.map(x => `${x.field}:${x.actual}->${x.expected}:${x.skipped ?? (x.repaired ? 'repaired' : 'reported')}`)
  /** A free registration through the real submit route; null when refused. */
  async function free(slug: string): Promise<string | null> {
    const n = ++keySeq
    const r = await call(submit, 'submit', body(slug, n))
    return r.status === 200 ? String(r.body.registrationId ?? r.body.id ?? `ok-${n}`) : null
  }
  const ids = async (slug: string, status: string) => (await adminDb.collection('registrations').where('eventSlug', '==', slug).where('status', '==', status).get()).docs.map(d => d.id)
  /** Seats actually taken, counted from the registrations (confirmed + pending with a reserved seat). */
  async function truth(slug: string) {
    const all = (await regs(slug)).map(d => d.data() as Json)
    return {
      confirmed: all.filter(r => r.status === 'confirmed').length,
      reserved: all.filter(r => r.status === 'pending' && r.capacityReserved === true).length,
    }
  }
  const drift = (slug: string, patch: Json) => adminDb.doc(`registrationCounters/${slug}`).set(patch, { merge: true })
  async function refundPending(id: string) {
    const r = await reg(id)
    await adminDb.doc(`registrations/${id}`).update({ paymentStatus: 'refund_pending' })
    return { refundId: `rfnd_${id}`, amountPaise: Number(r.amount), gatewayPaymentId: String(r.paymentId) }
  }

  // ═══ registration counters ═══════════════════════════════════════════════════════════════════════════════════
  it('T2 · S7 — a CORRECT counter; one registration between the repair snapshot and its counts, another before its write ⇒ the repair is skipped (concurrent_change), nothing is overwritten, a third registration on capacity 2 is refused', async () => {
    const slug = await seedEvent('t2', { paid: false, manual: false, capacity: 2 })
    await drift(slug, { eventSlug: slug, totalCount: 0 })
    h.afterSnapshot = async () => { expect(await free(slug)).not.toBeNull() }
    h.mid = async () => { expect(await free(slug)).not.toBeNull() }
    const m = await recon(slug)
    expect(fmt(m).filter(x => x.startsWith('totalCount') || x.startsWith('registrationCount'))).toEqual(['totalCount:0->1:concurrent_change', 'registrationCount:0->1:concurrent_change'])
    expect(m.every(x => !x.repaired)).toBe(true)
    expect(await seats(slug)).toMatchObject({ total: 2, passTotal: 2 })                         // both live increments kept
    expect(await free(slug)).toBeNull()                                                         // capacity 2 holds
    expect((await truth(slug)).confirmed).toBe(2)
    expect(await recon(slug)).toEqual([])                                                       // a quiet run: nothing to fix
  }, T)

  it('T1 + T14 · S2 — a counter drifted LOW; a registration during the repair ⇒ skipped (the live increment kept); the next QUIET run repairs it; the event never exceeds capacity after it', async () => {
    const slug = await seedEvent('t1', { paid: false, manual: false, capacity: 2 })
    expect(await free(slug)).not.toBeNull()
    await drift(slug, { totalCount: 0, passCounts: { p1: 0 } })                               // pre-existing drift
    h.mid = async () => { expect(await free(slug)).not.toBeNull() }
    expect(fmt(await recon(slug)).filter(x => x.startsWith('totalCount'))).toEqual(['totalCount:0->1:concurrent_change'])
    expect(await seats(slug)).toMatchObject({ total: 1 })                                       // 0 + the live +1 (not overwritten to a stale 1 … nor lost)
    // the next quiet run repairs from the registrations
    expect(fmt(await recon(slug)).filter(x => x.startsWith('totalCount'))).toEqual(['totalCount:1->2:repaired'])
    expect(await seats(slug)).toMatchObject({ total: 2, passTotal: 2 })
    expect(await free(slug)).toBeNull()
    expect((await truth(slug)).confirmed).toBe(2)
  }, T)

  it('T3 · S4 — a CANCELLATION during the repair ⇒ skipped (the live decrement kept); the next quiet run repairs; the freed seat is sold, not blocked', async () => {
    const slug = await seedEvent('t3', { paid: false, manual: false, capacity: 2 })
    await free(slug); await free(slug)
    await drift(slug, { totalCount: 3, passCounts: { p1: 3 } })                               // drifted high
    const [first] = await ids(slug, 'confirmed')
    h.mid = async () => { await regsLib.cancelRegistration(first, OWNER) }
    expect(fmt(await recon(slug)).filter(x => x.startsWith('totalCount'))).toEqual(['totalCount:3->2:concurrent_change'])
    expect(await seats(slug)).toMatchObject({ total: 2 })                                       // 3 − the live −1
    await recon(slug)                                                                           // quiet run
    expect(await seats(slug)).toMatchObject({ total: 1 })
    expect(await free(slug)).not.toBeNull()                                                     // the freed seat is available
    expect(await free(slug)).toBeNull()
    expect((await truth(slug)).confirmed).toBe(2)
  }, T)

  it('T4 · PAYMENT confirmation (paid, auto-approve) racing the repair ⇒ skipped; never beyond capacity', async () => {
    const slug = await seedEvent('t4', { paid: true, manual: false, capacity: 2 })
    await drift(slug, { eventSlug: slug, totalCount: 0 })
    h.afterSnapshot = async () => { expect((await pay(slug)).kind).toBe('settled') }
    h.mid = async () => { expect((await pay(slug)).kind).toBe('settled') }
    expect(fmt(await recon(slug)).some(x => x.includes('concurrent_change'))).toBe(true)
    expect(await seats(slug)).toMatchObject({ total: 2 })
    expect((await pay(slug)).kind).not.toBe('settled')                                          // a third payment is not registered
    expect(await truth(slug)).toMatchObject({ confirmed: 2 })
  }, T)

  it('T5 · MANUAL-APPROVAL reservations racing the repair ⇒ skipped; the reservations are kept; a third payment on capacity 2 is held, never reserved', async () => {
    const slug = await seedEvent('t5', { paid: true, manual: true, capacity: 2 })
    await drift(slug, { eventSlug: slug, totalCount: 0 })
    h.afterSnapshot = async () => { await paidPending(slug) }
    h.mid = async () => { await paidPending(slug) }
    expect(fmt(await recon(slug)).some(x => x.startsWith('reservedCount') && x.endsWith('concurrent_change'))).toBe(true)
    expect(await seats(slug)).toMatchObject({ reserved: 2, passReserved: 2, total: 0 })
    expect((await pay(slug)).kind).not.toBe('settled')
    expect(await truth(slug)).toEqual({ confirmed: 0, reserved: 2 })
  }, T)

  it('T6 · APPROVAL and REJECTION racing the repair ⇒ skipped each time; seats stay exact (reserved → confirmed; a refunded rejection releases once)', async () => {
    const slug = await seedEvent('t6', { paid: true, manual: true, capacity: 3 })
    const a = await paidPending(slug), b = await paidPending(slug)
    await drift(slug, { pendingCount: 9 })                                                      // forces a repair attempt
    h.mid = async () => { await regsLib.approveRegistration(a, OWNER) }
    expect(fmt(await recon(slug)).some(x => x.includes('concurrent_change'))).toBe(true)
    expect(await seats(slug)).toMatchObject({ total: 1, reserved: 1 })
    await drift(slug, { pendingCount: 9 })
    const { finalizePendingRegistrationRefund } = await import('@/lib/refunds/registrationRefunds')
    expect(await finalizePendingRegistrationRefund(b, await refundPending(b))).toBe('won')
    h.mid = async () => { await regsLib.rejectRegistration(b, OWNER) }
    expect(fmt(await recon(slug)).some(x => x.includes('concurrent_change'))).toBe(true)
    expect(await seats(slug)).toMatchObject({ total: 1, reserved: 0 })
    await recon(slug)
    expect(await recon(slug)).toEqual([])
    expect(await truth(slug)).toEqual({ confirmed: 1, reserved: 0 })
  }, T)

  it('T7 · RESTORE racing the repair ⇒ skipped; the restored seat is counted; capacity holds', async () => {
    const slug = await seedEvent('t7', { paid: false, manual: false, capacity: 2 })
    await free(slug); await free(slug)
    const [x] = await ids(slug, 'confirmed')
    await regsLib.cancelRegistration(x, OWNER)
    await drift(slug, { cancelledCount: 5 })
    h.mid = async () => { await regsLib.restoreRegistration(x, OWNER) }
    expect(fmt(await recon(slug)).some(s => s.includes('concurrent_change'))).toBe(true)
    expect(await seats(slug)).toMatchObject({ total: 2 })
    expect(await free(slug)).toBeNull()
    await recon(slug)
    expect(await recon(slug)).toEqual([])
  }, T)

  it('T8 · a REFUND-driven reservation release racing the repair ⇒ skipped; the released seat is free once, never twice', async () => {
    const slug = await seedEvent('t8', { paid: true, manual: true, capacity: 2 })
    const a = await paidPending(slug); await paidPending(slug)
    await drift(slug, { pendingCount: 7 })
    const { finalizePendingRegistrationRefund } = await import('@/lib/refunds/registrationRefunds')
    h.mid = async () => { expect(await finalizePendingRegistrationRefund(a, await refundPending(a))).toBe('won') }
    expect(fmt(await recon(slug)).some(x => x.includes('concurrent_change'))).toBe(true)
    expect(await seats(slug)).toMatchObject({ reserved: 1 })
    expect((await pay(slug)).kind).toBe('settled')                                              // the released seat is sold
    expect((await pay(slug)).kind).not.toBe('settled')
    await recon(slug)
    expect(await truth(slug)).toMatchObject({ reserved: 2 })
  }, T)

  it('T9 · a CAPACITY increase racing the repair ⇒ skipped; confirmed never exceeds the (new) capacity', async () => {
    const slug = await seedEvent('t9', { paid: false, manual: false, capacity: 2 })
    await drift(slug, { eventSlug: slug, totalCount: 0 })
    h.afterSnapshot = async () => { await free(slug) }
    h.mid = async () => { await adminDb.doc(`events/${slug}`).update({ totalCapacity: 3 }); await free(slug) }
    expect(fmt(await recon(slug)).some(x => x.includes('concurrent_change'))).toBe(true)
    expect(await seats(slug)).toMatchObject({ total: 2 })
    expect(await free(slug)).not.toBeNull()
    expect(await free(slug)).toBeNull()
    expect((await truth(slug)).confirmed).toBe(3)
  }, T)

  it('T10 · PASS capacity (event 10, pass 2) under the S7 race ⇒ skipped; the pass cap holds', async () => {
    const slug = await seedEvent('t10', { paid: false, manual: false, capacity: 10, passQty: 2 })
    await drift(slug, { eventSlug: slug, totalCount: 0 })
    h.afterSnapshot = async () => { await free(slug) }
    h.mid = async () => { await free(slug) }
    expect(fmt(await recon(slug)).some(x => x.includes('concurrent_change'))).toBe(true)
    expect(await seats(slug)).toMatchObject({ passTotal: 2 })
    expect(await free(slug)).toBeNull()
    expect((await truth(slug)).confirmed).toBe(2)
  }, T)

  it('T15 · capacity 2, THREE concurrent registration attempts while a repair is mid-flight ⇒ at most two seats; the repair is skipped, then exact', async () => {
    const slug = await seedEvent('t15', { paid: false, manual: false, capacity: 2 })
    await drift(slug, { pendingCount: 4 })
    h.mid = async () => { expect((await Promise.all([free(slug), free(slug), free(slug)])).filter(Boolean)).toHaveLength(2) }
    expect(fmt(await recon(slug)).some(x => x.includes('concurrent_change'))).toBe(true)
    expect(await seats(slug)).toMatchObject({ total: 2 })
    await recon(slug)
    expect(await recon(slug)).toEqual([])
    expect((await truth(slug)).confirmed).toBe(2)
  }, T)

  it('T16 · an UNCAPPED event (totalCapacity null) under the race ⇒ the counter keeps every live increment', async () => {
    const slug = await seedEvent('t16', { paid: false, manual: false, capacity: 2, passQty: 1000 })
    await adminDb.doc(`events/${slug}`).update({ totalCapacity: null })
    await drift(slug, { eventSlug: slug, totalCount: 0 })
    h.afterSnapshot = async () => { await free(slug) }
    h.mid = async () => { await free(slug); await free(slug) }
    await recon(slug)
    expect(await seats(slug)).toMatchObject({ total: 3 })
    expect((await truth(slug)).confirmed).toBe(3)
  }, T)

  it('T12 + T13 · concurrent repairs on a drifted counter ⇒ one applies, the other is skipped; repeated quiet repairs are idempotent', async () => {
    const slug = await seedEvent('t12', { paid: false, manual: false, capacity: 5 })
    await free(slug); await free(slug)
    await drift(slug, { totalCount: 7, passCounts: { p1: 7 } })
    const [r1, r2] = await Promise.all([recon(slug), recon(slug)])
    const states = [r1, r2].map(r => r.find(m => m.field === 'totalCount' && m.entityType === 'event'))
    expect(states.filter(s => s?.repaired).length).toBeLessThanOrEqual(1)
    expect(states.every(s => s?.repaired || s?.skipped === 'concurrent_change')).toBe(true)
    expect(await seats(slug)).toMatchObject({ total: 2, passTotal: 2 })
    expect(await recon(slug)).toEqual([]); expect(await recon(slug)).toEqual([])
    // dry run still reports and writes nothing
    await drift(slug, { totalCount: 1 })
    expect(fmt(await recon(slug, false)).filter(x => x.startsWith('totalCount'))).toEqual(['totalCount:1->2:reported'])
    expect((await seats(slug)).total).toBe(1)
  }, T)

  // ═══ attendance (sharded) ═══════════════════════════════════════════════════════════════════════════════════
  it('T17 · ATTENDANCE — a check-in between the snapshot and the counts ⇒ the recon-shard correction is skipped (no double count); the next quiet run is exact', async () => {
    const slug = await seedEvent('t17', { paid: false, manual: false, capacity: 5 })
    await free(slug); await free(slug)
    const [a, b] = await ids(slug, 'confirmed')
    await regsLib.checkInRegistration(a, OWNER, { byUid: OWNER, workspaceUid: OWNER })
    // drift the attendance: the base counter says 3 checked in (truth 1)
    await drift(slug, { checkedInCount: 3 })
    h.afterShards = async () => { await regsLib.checkInRegistration(b, OWNER, { byUid: OWNER, workspaceUid: OWNER }) }
    const m = await recon(slug)
    expect(fmt(m).filter(x => x.startsWith('checkedInCount') && !x.includes('->0'))).toEqual(expect.arrayContaining([expect.stringContaining('concurrent_change')]))
    const { getRegistrationCounter } = await import('@/lib/firebase/firestore/registrationCounters')
    const effBefore = (await getRegistrationCounter(slug))?.checkedInCount
    await recon(slug)                                                                            // quiet run
    expect((await getRegistrationCounter(slug))?.checkedInCount).toBe(2)
    expect(effBefore).toBe(5)                                                                   // 3 (drift) + a + the live b, NO correction applied (it would have double-corrected to 3)
  }, T)

  // ═══ sessions ═══════════════════════════════════════════════════════════════════════════════════════════════
  it('T11 · a SESSION allocation committing just before the session repair writes ⇒ skipped; the next quiet run repairs; SESSION_FULL holds', async () => {
    guard()
    const slug = await seedEvent('t11', { paid: false, manual: false, capacity: 10 })
    const sid = `${P}-s11`
    await adminDb.doc(`eventSessions/${sid}`).set({ sessionId: sid, organizerUid: OWNER, eventSlug: slug, title: 'Keynote', description: '', trackId: null, hallId: null,
      speakerIds: [], startTime: 0, endTime: 1, capacity: 2, status: 'published', registeredCount: 0, checkedInCount: 0 })
    const holder = async (n: number) => {
      const { readSessionSnaps, applyRestoreWrites } = await import('@/lib/sessions/allocation')
      const regRef = adminDb.doc(`registrations/${P}-s11-r${n}`)
      await adminDb.runTransaction(async tx => {
        const snaps = await readSessionSnaps(tx as never, [sid])
        applyRestoreWrites(tx as never, [sid], snaps)
        tx.set(regRef, { eventSlug: slug, status: 'confirmed', paymentStatus: 'not_required', selectedSessions: [sid], organizerUid: OWNER })
      })
    }
    await adminDb.doc(`registrations/${P}-s11-r0`).set({ eventSlug: slug, status: 'confirmed', paymentStatus: 'not_required', selectedSessions: [sid], organizerUid: OWNER })   // held, counter drifted to 0
    const { reconcileSessions } = await import('@/lib/reconciliation/sessions')
    h.beforeTxn = async () => { await holder(1) }                                                // commits after the snapshot + counts
    const r = await reconcileSessions({ limit: 500 })
    const mine = r.mismatches.filter(m => m.entityId === sid && m.field === 'registeredCount')
    expect(mine).toEqual([expect.objectContaining({ expected: 1, actual: 0, repaired: false, skipped: 'concurrent_change' })])
    expect((await adminDb.doc(`eventSessions/${sid}`).get()).get('registeredCount')).toBe(1)    // 0 + the live +1, not overwritten
    await reconcileSessions({ limit: 500 })                                                       // quiet run
    expect((await adminDb.doc(`eventSessions/${sid}`).get()).get('registeredCount')).toBe(2)
    await expect(holder(2)).rejects.toThrow(/SESSION_FULL|full/i)                                // capacity 2 holds
    for (const n of [0, 1, 2]) await adminDb.doc(`registrations/${P}-s11-r${n}`).delete().catch(() => null)
    await adminDb.doc(`eventSessions/${sid}`).delete()
  }, T)

  // ═══ the read-only oversell diagnostic (Phase 0) ════════════════════════════════════════════════════════════
  it('P0 · reportOversoldEvents lists events whose confirmed + reserved seats exceed capacity (event-wide and per pass), from the registrations; it changes nothing', async () => {
    const over = await seedEvent('p0o', { paid: false, manual: false, capacity: 1, passQty: 1 })
    const ok = await seedEvent('p0k', { paid: false, manual: false, capacity: 5 })
    await free(over); await free(ok)
    // an oversold state as a past race could have left it (written directly — the gate would refuse it now)
    await adminDb.doc(`registrations/${P}-p0o-extra`).set({ eventSlug: over, passId: 'p1', status: 'confirmed', organizerUid: OWNER })
    await adminDb.doc(`registrations/${P}-p0o-held`).set({ eventSlug: over, passId: 'p1', status: 'pending', capacityReserved: true, organizerUid: OWNER })
    const before = JSON.stringify((await adminDb.collection('registrations').where('eventSlug', '==', over).get()).docs.map(d => d.id).sort())
    const { reportOversoldEvents } = await import('@/lib/reports/financialPhase0')
    const r = await reportOversoldEvents(adminDb, { docIdPrefix: P })
    expect(r.rows.map(x => x.eventSlug)).toEqual([over])
    expect(r.rows[0]).toMatchObject({ configuredCapacity: 1, confirmed: 2, reserved: 1, seatsTaken: 3, excess: 2, passes: [{ passId: 'p1', quantity: 1, confirmed: 2, reserved: 1, excess: 2 }] })
    expect(r.totals).toMatchObject({ oversoldEvents: 1, excessSeats: 2 })
    expect(JSON.stringify((await adminDb.collection('registrations').where('eventSlug', '==', over).get()).docs.map(d => d.id).sort())).toBe(before)
    expect((await adminDb.doc(`events/${over}`).get()).get('totalCapacity')).toBe(1)
    void ok
    for (const id of [`${P}-p0o-extra`, `${P}-p0o-held`]) await adminDb.doc(`registrations/${id}`).delete()
  }, T)
})
