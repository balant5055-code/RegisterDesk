// F-08 — service sweep configuration, on REAL Firestore through the REAL sweep, cron route, metrics and health:
//
//   B  one parser for every sweep switch: only the normalized exact `enforce` enforces (route effectiveModes)
//   C  report mode covers the WHOLE eligible population across runs (its own report state, never the enforcement
//      checkpoints); an incomplete report is never clean; findings are committed with the cursor (never lost, never twice)
//   D  orders left unknown / authorised-not-captured past the 7-day window stay tracked as durable recovery cases and
//      are settled later through the SAME shared settlement; old orders no enforcing run saw are found by the history walk
//   E  effective modes + report completeness recorded on the cron metrics document and shown by Operations health
//
// Isolation: each test has its own organizer and sweep state path (scope), except the route tests, which run first in a
// private namespace before any order exists. Razorpay is an in-memory stub: nothing leaves the process, nothing is refunded.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const HOUR = 3_600_000, DAY = 24 * HOUR

const h = vi.hoisted(() => ({
  gateway: new Map<string, Array<Record<string, unknown>>>(),
  mode: 'normal' as 'normal' | 'throw' | 'hang',
  lookups: 0,
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_f08', RAZORPAY_KEY_SECRET: 'f08_key_secret',
  razorpay: {
    orders: { fetchPayments: async (rzp: string) => {
      h.lookups++
      if (h.mode === 'throw') throw new Error('simulated Razorpay outage')
      if (h.mode === 'hang') return new Promise(() => {})
      return { entity: 'collection', items: h.gateway.get(rzp) ?? [] }
    } },
    payments: {
      fetch: async (id: string) => ({ id, status: 'failed' }),
      refund: async () => { throw new Error('a refund must never be attempted in this suite') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/monitoring/sentry', () => ({
  captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {},
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => {} }))
vi.mock('@/lib/cron/auth', async orig => ({ ...(await orig<typeof import('@/lib/cron/auth')>()), isAuthorizedCron: () => true }))

describeEmu('F-08 · service sweep configuration: parsing, report coverage, durable recovery, visibility', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let SW: typeof import('@/lib/licensing/serviceOrderSweep')
  let n = 0
  const savedEnv = { s: process.env.SERVICE_ORDER_SWEEP_MODE, l: process.env.LICENCE_ACTIVATION_SWEEP_MODE, w: process.env.WALLET_TOPUP_SWEEP_MODE }

  const get = async (p: string) => (await db.doc(p).get()).data()
  const ago = (ms: number) => FS.Timestamp.fromMillis(Date.now() - ms)
  const status = async (orderId: string) => (await get(`licenseOrders/${orderId}`))?.status
  const capOf = async (slug: string) => (await get(`events/${slug}`))?.totalCapacity
  const history = async (orderId: string) => (await db.collection('licenseHistory').where('orderId', '==', orderId).get()).size
  const pay = (rzp: string, st: string, amount: number) => {
    const id = `pay_f08_${P}_${++n}`
    h.gateway.set(rzp, [...(h.gateway.get(rzp) ?? []), { id, status: st, amount, currency: 'INR', order_id: rzp }])
    return id
  }
  /** A fresh organizer + its own sweep state (the walks only see its orders). */
  const tenant = () => { const k = ++n; return { uid: `f08-org-${P}-${k}`, state: `system/serviceOrderSweep_f08_${P}_${k}` } }
  const sweep = (t: { uid: string; state: string }, o: Partial<Parameters<typeof SW.sweepServiceOrders>[0]> = {}) =>
    SW.sweepServiceOrders({ mode: 'report', budgetMs: 120_000, activation: false, scope: { organizerUid: t.uid, statePath: t.state }, ...o })
  /** A published, licensed event with a CREATED capacity order 500 → 700 (₹236), created `ageMs` ago. `key` sets its doc-id order. */
  async function capacityOrder(uid: string, o: { ageMs?: number; key?: string } = {}) {
    const k = ++n
    const slug = `f08-${o.key ?? 'm'}-ev${k}-${P}`, orderId = `cap_${slug}_1`, rzp = `order_f08_${P}_${k}`
    await db.doc(`events/${slug}`).set({ slug, uid, draftId: `f08-d${k}-${P}`, lifecycleStatus: 'published', totalCapacity: 500, capacityPlan: 'custom' })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 3 })
    await db.doc(`eventLicenses/${slug}`).set({ eventId: slug, organizerUid: uid, commercialModel: 'capacity', capacity: 500, tier: 'free', version: 2, status: 'active' })
    await db.doc(`licenseOrders/${orderId}`).set({
      orderId, eventId: slug, organizerUid: uid, purpose: 'capacity_increase', status: 'created', tier: 'free', commercialModel: 'capacity',
      amountPaise: 23_600, razorpayAmountPaise: 23_600, razorpayOrderId: rzp, currency: 'INR', createdAt: ago(o.ageMs ?? HOUR),
      capacityChange: { operation: 'increase', capacity: 700, previousCapacity: 500, chargeableCapacity: 200, activationRatePaise: 100, basePaise: 20_000, gstPaise: 3_600, totalPaise: 23_600 },
    })
    return { slug, orderId, rzp, amount: 23_600 }
  }
  const caseOf = async (orderId: string) => get(`serviceOrderRecovery/${orderId}`)
  const openCases = async (uid: string) => (await db.collection('serviceOrderRecovery').where('organizerUid', '==', uid).where('status', '==', 'open').get()).size

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    SW = await import('@/lib/licensing/serviceOrderSweep')
  }, T)
  beforeEach(() => { h.gateway.clear(); h.mode = 'normal'; h.lookups = 0 })
  afterAll(() => {
    for (const [k, v] of [['SERVICE_ORDER_SWEEP_MODE', savedEnv.s], ['LICENCE_ACTIVATION_SWEEP_MODE', savedEnv.l], ['WALLET_TOPUP_SWEEP_MODE', savedEnv.w]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
  })

  // ═══ B + E · the cron route (runs first: no order exists yet in this private namespace) ══════════════════════
  describe('B + E · the route parses every switch the same way and records what it ran as', () => {
    const run = async () => {
      const { POST } = await import('@/app/api/cron/service-orders-reconcile/route')
      const res = await POST(new NextRequest('http://localhost/api/cron/service-orders-reconcile', { method: 'POST', headers: { authorization: 'Bearer t' } }))
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }
    const lastRunInfo = async () => {
      for (let i = 0; i < 40; i++) {   // the metrics write is fire-and-forget
        const d = await get('operationsMetrics/service-orders-reconcile')
        if (d?.lastRunInfo && d.runCount !== undefined) return d.lastRunInfo as Record<string, unknown>
        await new Promise(r => setTimeout(r, 50))
      }
      return null
    }
    it('B.1 normalized values enforce (both switches); unset / unknown values report — effectiveModes says which ran', async () => {
      const cases: Array<[string | undefined, string]> = [[undefined, 'report'], ['', 'report'], ['true', 'report'], ['enforced', 'report'], ['"enforce"', 'report'], [' ENFORCE\n', 'enforce'], ['Enforce', 'enforce']]
      for (const [v, want] of cases) {
        if (v === undefined) { delete process.env.SERVICE_ORDER_SWEEP_MODE; delete process.env.LICENCE_ACTIVATION_SWEEP_MODE }
        else { process.env.SERVICE_ORDER_SWEEP_MODE = v; process.env.LICENCE_ACTIVATION_SWEEP_MODE = v }
        const r = await run()
        expect(r.status, JSON.stringify(v)).toBe(200)
        expect(r.body.effectiveModes, JSON.stringify(v)).toEqual({ serviceOrders: want, licenceActivation: want })
      }
      process.env.SERVICE_ORDER_SWEEP_MODE = 'report'; process.env.LICENCE_ACTIVATION_SWEEP_MODE = 'report'
    }, T)

    it('E.1 the cron metrics document carries the effective modes and the report completeness; Operations health shows them', async () => {
      process.env.SERVICE_ORDER_SWEEP_MODE = 'report'; process.env.LICENCE_ACTIVATION_SWEEP_MODE = 'report'
      await db.doc('operationsMetrics/service-orders-reconcile').delete().catch(() => null)
      const r = await run()
      expect(r.body.effectiveModes).toEqual({ serviceOrders: 'report', licenceActivation: 'report' })
      const info = await lastRunInfo()
      expect(info).toMatchObject({ serviceOrders: 'report', licenceActivation: 'report', serviceRecoveryOpen: 0 })
      expect(typeof info?.reportComplete).toBe('boolean')
      expect(info?.reportClean === true ? info.reportComplete === true : true).toBe(true)     // never clean while incomplete
      // the wallet sweep records its mode too
      process.env.WALLET_TOPUP_SWEEP_MODE = ' Report '
      const { POST } = await import('@/app/api/cron/wallet-reconciliation/route')
      expect((await POST(new NextRequest('http://localhost/api/cron/wallet-reconciliation', { method: 'POST', headers: { authorization: 'Bearer t' } }))).status).toBe(200)
      expect((await get('operationsMetrics/wallet-reconciliation'))?.lastRunInfo).toMatchObject({ walletTopups: 'report' })
      const { getOperationsHealth } = await import('@/lib/operations/healthMetrics')
      const hm = await getOperationsHealth()
      expect(hm.financial.sweepModes).toMatchObject({ serviceOrders: 'report', licenceActivation: 'report', walletTopups: 'report', serviceReportComplete: info?.reportComplete })
      expect(hm.financial.serviceOrderRecoveryOpen).toBe(0)
    }, T)
  })

  // ═══ C · report coverage ══════════════════════════════════════════════════════════════════════════════════
  describe('C · report mode covers the whole population across runs; incomplete is never clean', () => {
    it('C.1 a captured payment BEHIND a page of unpaid orders is reached by later report runs; incomplete runs are not clean; nothing is settled', async () => {
      const t = tenant()
      for (let i = 0; i < 4; i++) await capacityOrder(t.uid, { key: `a${i}` })          // unpaid, sorting first
      const late = await capacityOrder(t.uid, { key: 'z' })
      const p = pay(late.rzp, 'captured', late.amount)
      const runs = []
      for (let i = 0; i < 4; i++) runs.push(await sweep(t, { limit: 2 }))
      // run 1 sees only the first page: not complete, not clean, the captured payment not yet seen
      expect(runs[0].coverage).toMatchObject({ complete: false, clean: false })
      expect(runs[0].planned).toEqual([])
      // a later run reaches it
      const found = runs.findIndex(r => r.planned.some(e => e.paymentId === p))
      expect(found).toBeGreaterThan(0)
      const last = runs[runs.length - 1].coverage!
      expect(last.complete).toBe(true)
      expect(last.clean).toBe(false)                                                     // its last full pass found a payment
      expect(last.walks.pending.lastCycle).toMatchObject({ wouldSettle: 1, checked: 5 })
      // report mode settled nothing and wrote no enforcement state
      expect(await status(late.orderId)).toBe('created')
      expect(await get(t.state)).toBeUndefined()
      expect(await get(`${t.state}_report`)).toBeTruthy()
      expect(await openCases(t.uid)).toBe(0)
    }, T)

    it('C.2 a clean population: complete AND clean only after every walk finished a full pass', async () => {
      const t = tenant()
      for (let i = 0; i < 3; i++) await capacityOrder(t.uid)
      const a = await sweep(t, { limit: 2 })
      expect(a.coverage).toMatchObject({ complete: false, clean: false })
      const b = await sweep(t, { limit: 2 })
      expect(b.coverage).toMatchObject({ complete: true, clean: true })
      expect(b.coverage!.oldestCycleCompletedAtMs).toEqual(expect.any(Number))
      expect(b.coverage!.walks.pending.lastCycle).toMatchObject({ checked: 3, wouldSettle: 0, unresolved: 0 })
    }, T)

    it('C.3 an unresolved gateway answer keeps the report unclean (never "unpaid")', async () => {
      const t = tenant()
      await capacityOrder(t.uid)
      h.mode = 'throw'
      const r = await sweep(t)
      expect(r.coverage).toMatchObject({ complete: true, clean: false })
      expect(r.coverage!.walks.pending.lastCycle).toMatchObject({ unresolved: 1 })
    }, T)

    it('C.4 concurrent report runs never count a finding twice (compare-and-set)', async () => {
      const t = tenant()
      const c = await capacityOrder(t.uid)
      pay(c.rzp, 'captured', c.amount)
      await Promise.all([sweep(t), sweep(t), sweep(t)])
      const cov = await SW.readReportCoverage(`${t.state}_report`, 0)
      const passes = cov.walks.pending.lastCycle!.wouldSettle + cov.walks.pending.inProgress.wouldSettle
      expect(passes).toBeGreaterThanOrEqual(1)
      expect(cov.walks.pending.lastCycle!.wouldSettle).toBe(1)                            // one pass, one finding — never 2 or 3
    }, T)

    it('C.5 report state is independent of enforcement checkpoints: an enforcing run starts from its own cursor', async () => {
      const t = tenant()
      const cs = [await capacityOrder(t.uid, { key: 'a' }), await capacityOrder(t.uid, { key: 'b' })]
      for (const c of cs) pay(c.rzp, 'captured', c.amount)
      await sweep(t, { limit: 1 })                                                         // the report cursor moves past the first order
      const e = await sweep(t, { mode: 'enforce', limit: 5 })
      expect(e.applied).toBe(2)
      expect(e.coverage).toBeNull()
      for (const c of cs) { expect(await capOf(c.slug)).toBe(700); expect(await history(c.orderId)).toBe(1) }
    }, T)
  })

  // ═══ D · durable recovery past the window ═════════════════════════════════════════════════════════════════════
  describe('D · unknown / authorised orders stay tracked past seven days and settle through the shared settlement', () => {
    it('D.1 unknown at the gateway ⇒ an open case; aged past the window it is still revisited and settled ONCE; the case resolves', async () => {
      const t = tenant()
      const c = await capacityOrder(t.uid)
      h.mode = 'throw'
      const r1 = await sweep(t, { mode: 'enforce' })
      expect(r1).toMatchObject({ unresolved: 1, recovery: { enrolled: 1 } })
      expect(await caseOf(c.orderId)).toMatchObject({ status: 'open', lastReason: 'lookup_failed', attempts: 1, origin: 'window' })
      // eight days later: far outside the window — the walks skip it, the case does not
      await db.doc(`licenseOrders/${c.orderId}`).update({ createdAt: ago(8 * DAY) })
      h.mode = 'normal'; pay(c.rzp, 'captured', c.amount)
      const r2 = await sweep(t, { mode: 'enforce', nowMs: Date.now() + HOUR })
      expect(r2).toMatchObject({ applied: 1, recovery: { examined: 1, resolved: 1 } })
      expect(await caseOf(c.orderId)).toMatchObject({ status: 'resolved', resolution: 'settled' })
      expect(await capOf(c.slug)).toBe(700)
      const r3 = await sweep(t, { mode: 'enforce', nowMs: Date.now() + 2 * HOUR })
      expect(r3.applied).toBe(0)
      expect(await history(c.orderId)).toBe(1)
    }, T)

    it('D.2 authorised-not-captured ⇒ an open case that survives the window with back-off; captured later ⇒ settled', async () => {
      const t = tenant()
      const c = await capacityOrder(t.uid)
      pay(c.rzp, 'authorized', c.amount)
      await sweep(t, { mode: 'enforce' })
      expect(await caseOf(c.orderId)).toMatchObject({ status: 'open', lastReason: 'authorized', attempts: 1 })
      await db.doc(`licenseOrders/${c.orderId}`).update({ createdAt: ago(9 * DAY) })
      const notDue = await sweep(t, { mode: 'enforce' })                                  // back-off: deferred, not dropped
      expect(notDue.recovery).toMatchObject({ open: 1, deferred: 1, examined: 0 })
      const stillAuth = await sweep(t, { mode: 'enforce', nowMs: Date.now() + HOUR })
      expect(stillAuth.recovery).toMatchObject({ examined: 1 })
      expect(await caseOf(c.orderId)).toMatchObject({ status: 'open', attempts: 2, lastReason: 'authorized' })
      h.gateway.set(c.rzp, [{ id: `pay_f08_cap_${P}_${++n}`, status: 'captured', amount: c.amount, currency: 'INR', order_id: c.rzp }])
      const done = await sweep(t, { mode: 'enforce', nowMs: Date.now() + 3 * HOUR })
      expect(done).toMatchObject({ applied: 1, recovery: { resolved: 1 } })
      expect(await capOf(c.slug)).toBe(700)
    }, T)

    it('D.3 an old order no enforcing run ever saw (captured while only reporting) is found by the history walk, enrolled, then settled once', async () => {
      const t = tenant()
      const c = await capacityOrder(t.uid, { ageMs: 10 * DAY })
      pay(c.rzp, 'captured', c.amount)
      const rep = await sweep(t)                                                           // report: seen, never enrolled
      expect(rep.history).toMatchObject({ lookups: 1, withPayment: 1, enrolled: 0 })
      expect(rep.coverage!.clean).toBe(false)
      expect(await caseOf(c.orderId)).toBeUndefined()
      const e1 = await sweep(t, { mode: 'enforce' })
      expect(e1.history).toMatchObject({ withPayment: 1, enrolled: 1 })
      expect(e1.applied).toBe(0)                                                           // the history walk never settles
      expect(await caseOf(c.orderId)).toMatchObject({ status: 'open', origin: 'historical', lastReason: 'historical_payment' })
      const e2 = await sweep(t, { mode: 'enforce' })                                       // due now: the case revisit settles it
      expect(e2).toMatchObject({ applied: 1, recovery: { resolved: 1 } })
      expect(await capOf(c.slug)).toBe(700)
      await sweep(t, { mode: 'enforce' })
      expect(await history(c.orderId)).toBe(1)
    }, T)

    it('D.4 the history walk is bounded (10 lookups per run) and resumes; an old order with no payment is not enrolled', async () => {
      const t = tenant()
      const cs = []
      for (let i = 0; i < 12; i++) { const c = await capacityOrder(t.uid, { ageMs: 10 * DAY, key: `h${String(i).padStart(2, '0')}` }); pay(c.rzp, 'captured', c.amount); cs.push(c) }
      const none = await capacityOrder(t.uid, { ageMs: 10 * DAY, key: 'n' })
      const r1 = await sweep(t, { mode: 'enforce', recoveryMax: 0 })
      expect(r1.history).toMatchObject({ lookups: 10, enrolled: 10 })
      const r2 = await sweep(t, { mode: 'enforce', recoveryMax: 0 })
      expect(r2.history.enrolled).toBe(2)
      expect(r2.history.noPayment).toBe(1)
      expect(await caseOf(none.orderId)).toBeUndefined()
      expect(await openCases(t.uid)).toBe(12)
    }, T)

    it('D.5 report mode never writes a recovery case, even for an unknown answer', async () => {
      const t = tenant()
      await capacityOrder(t.uid)
      await capacityOrder(t.uid, { ageMs: 10 * DAY })
      h.mode = 'throw'
      const r = await sweep(t)
      expect(r.unresolved).toBe(1)
      expect(r.history.unknown).toBe(1)
      expect(await openCases(t.uid)).toBe(0)
      expect(await get(t.state)).toBeUndefined()
    }, T)

    it('D.6 health counts open cases and alerts on them', async () => {
      const t = tenant()
      await capacityOrder(t.uid)
      h.mode = 'throw'
      await sweep(t, { mode: 'enforce' })
      const { getOperationsHealth, evaluateAlerts } = await import('@/lib/operations/healthMetrics')
      const hm = await getOperationsHealth()
      expect(hm.financial.serviceOrderRecoveryOpen).toBeGreaterThanOrEqual(1)
      expect(evaluateAlerts(hm).map(a => a.id)).toContain('service_order_recovery_open')
    }, T)
  })

  // ═══ D (final) · a RESOLVED case is reopened only for a newly captured, unaccounted payment ════════════════════
  describe('D-final · resolved cases and new payments past the window', () => {
    const later = (h: number) => Date.now() + h * HOUR
    /** An order whose recovery case RESOLVED after settling payment `p` through the shared settlement, then refunded and aged past the window. */
    async function settledCaseThenRefunded(t: { uid: string; state: string }) {
      const c = await capacityOrder(t.uid)
      h.mode = 'throw'
      await sweep(t, { mode: 'enforce' })                                                  // unknown ⇒ an open case
      h.mode = 'normal'
      const p = pay(c.rzp, 'captured', c.amount)
      const s = await sweep(t, { mode: 'enforce', nowMs: later(1) })
      expect(s).toMatchObject({ applied: 1, recovery: { resolved: 1 } })
      expect(await caseOf(c.orderId)).toMatchObject({ status: 'resolved', resolution: 'settled', resolvedPaymentIds: [p] })
      await db.doc(`licenseOrders/${c.orderId}`).update({ status: 'refunded', createdAt: ago(10 * DAY) })
      return { c, p }
    }
    const holdsFor = async (orderId: string, ids: string[]) => {
      const keyed = await Promise.all(ids.flatMap(id => [get(`failedRefunds/license_dup_${id}`), get(`failedRefunds/license_review_${id}`)]))
      return keyed.filter(Boolean).length + ((await get(`failedRefunds/license_hold_${orderId}`)) ? 1 : 0)
    }

    it('DF.1 resolved case + no new payment ⇒ looked up, not reopened, no new case', async () => {
      const t = tenant()
      const c = await capacityOrder(t.uid)
      pay(c.rzp, 'authorized', c.amount)
      await sweep(t, { mode: 'enforce' })                                                  // authorised ⇒ open
      h.gateway.set(c.rzp, [{ id: `pay_f08_void_${P}_${++n}`, status: 'failed', amount: c.amount, currency: 'INR', order_id: c.rzp }])
      expect(await sweep(t, { mode: 'enforce', nowMs: later(1) })).toMatchObject({ recovery: { resolved: 1 } })
      expect(await caseOf(c.orderId)).toMatchObject({ status: 'resolved', resolution: 'no_captured_payment' })
      await db.doc(`licenseOrders/${c.orderId}`).update({ createdAt: ago(10 * DAY) })
      const r = await sweep(t, { mode: 'enforce', nowMs: later(2) })
      expect(r.history).toMatchObject({ lookups: 1, noPayment: 1, reopened: 0, enrolled: 0 })
      expect(await caseOf(c.orderId)).toMatchObject({ status: 'resolved', resolution: 'no_captured_payment' })
      expect((await caseOf(c.orderId))?.reopenCount).toBeUndefined()
    }, T)

    it('DF.2 resolved case + the same already-accounted payment ⇒ no reopen, no duplicate case, nothing settled', async () => {
      const t = tenant()
      const { c, p } = await settledCaseThenRefunded(t)
      const holds0 = await holdsFor(c.orderId, [p])
      const r = await sweep(t, { mode: 'enforce', nowMs: later(2) })
      expect(r.history).toMatchObject({ lookups: 1, alreadyAccounted: 1, reopened: 0, enrolled: 0 })
      expect(r.applied + r.held).toBe(0)
      expect(await caseOf(c.orderId)).toMatchObject({ status: 'resolved' })
      expect(await holdsFor(c.orderId, [p])).toBe(holds0)
      expect(await history(c.orderId)).toBe(1)
    }, T)

    it('DF.3 resolved case + a NEW captured payment ⇒ reopened (history kept), then settled ONCE through the shared settlement; repeated runs change nothing', async () => {
      const t = tenant()
      const { c, p } = await settledCaseThenRefunded(t)
      const p2 = pay(c.rzp, 'captured', c.amount)
      const r1 = await sweep(t, { mode: 'enforce', nowMs: later(2) })
      expect(r1.history).toMatchObject({ withPayment: 1, reopened: 1, enrolled: 1 })
      expect(r1.applied + r1.held).toBe(0)                                                 // the history walk never settles
      const reopened = await caseOf(c.orderId)
      expect(reopened).toMatchObject({ status: 'open', lastReason: 'historical_new_payment', reopenCount: 1, resolvedPaymentIds: [p] })
      expect(reopened?.reopenHistory).toEqual([expect.objectContaining({ priorResolution: 'settled', newPaymentIds: [p2] })])
      expect(reopened?.resolutionHistory).toHaveLength(1)                                  // the earlier resolution is kept
      const r2 = await sweep(t, { mode: 'enforce', nowMs: later(3) })                      // due now: the case revisit settles
      expect(r2.recovery).toMatchObject({ examined: 1, resolved: 1 })
      expect(r2.held).toBe(1)                                                              // a new capture on a refunded order is HELD, never granted
      const done = await caseOf(c.orderId)
      expect(done).toMatchObject({ status: 'resolved', resolution: 'settled' })
      expect([...done!.resolvedPaymentIds].sort()).toEqual([p, p2].sort())
      expect(done?.resolutionHistory).toHaveLength(2)
      const holds1 = await holdsFor(c.orderId, [p, p2])
      for (let i = 4; i < 7; i++) {
        const again = await sweep(t, { mode: 'enforce', nowMs: later(i) })
        expect(again.history).toMatchObject({ reopened: 0 })
        expect(again.applied + again.held).toBe(0)
      }
      expect(await holdsFor(c.orderId, [p, p2])).toBe(holds1)
      expect(await capOf(c.slug)).toBe(700)                                                // one entitlement, ever
      expect(await history(c.orderId)).toBe(1)
      expect((await caseOf(c.orderId))?.reopenCount).toBe(1)
    }, T)

    it('DF.4 concurrent history walks (separate leases) reopen a resolved case exactly once', async () => {
      const t = tenant()
      const { c } = await settledCaseThenRefunded(t)
      pay(c.rzp, 'captured', c.amount)
      const runs = await Promise.all([0, 1, 2].map(i => SW.sweepServiceOrders({
        mode: 'enforce', budgetMs: 120_000, activation: false, nowMs: later(2), scope: { organizerUid: t.uid, statePath: `${t.state}_c${i}` },
      })))
      expect(runs.reduce((s, r) => s + r.history.reopened, 0)).toBe(1)
      const k = await caseOf(c.orderId)
      expect(k).toMatchObject({ status: 'open', reopenCount: 1 })
      expect(k?.reopenHistory).toHaveLength(1)
      expect((await db.collection('serviceOrderRecovery').where('organizerUid', '==', t.uid).get()).size).toBe(1)
    }, T)

    it('DF.5 an OPEN case is untouched by the history walk (no lookup, no attempt) and retries on its back-off as before', async () => {
      const t = tenant()
      const c = await capacityOrder(t.uid)
      h.mode = 'throw'
      await sweep(t, { mode: 'enforce' })
      await db.doc(`licenseOrders/${c.orderId}`).update({ createdAt: ago(10 * DAY) })
      const before = await caseOf(c.orderId)
      h.lookups = 0
      const r = await sweep(t, { mode: 'enforce' })                                        // not due yet
      expect(r.recovery).toMatchObject({ open: 1, deferred: 1, examined: 0 })
      expect(r.history).toMatchObject({ alreadyEnrolled: 1, lookups: 0 })
      expect(h.lookups).toBe(0)
      expect((await caseOf(c.orderId))?.attempts).toBe(before?.attempts)
      const due = await sweep(t, { mode: 'enforce', nowMs: later(1) })
      expect(due.recovery).toMatchObject({ examined: 1 })
      expect((await caseOf(c.orderId))?.attempts).toBe((before?.attempts as number) + 1)
    }, T)

    it('DF.7 resolved case + an UNKNOWN gateway answer ⇒ counted, never reopened (only a captured payment reopens)', async () => {
      const t = tenant()
      const { c } = await settledCaseThenRefunded(t)
      h.mode = 'throw'
      const r = await sweep(t, { mode: 'enforce', nowMs: later(2) })
      expect(r.history).toMatchObject({ lookups: 1, unknown: 1, reopened: 0, enrolled: 0 })
      expect(await caseOf(c.orderId)).toMatchObject({ status: 'resolved' })
    }, T)

    it('DF.6 report mode: a new payment on a resolved case is a finding (never clean) but nothing is reopened or settled', async () => {
      const t = tenant()
      const { c } = await settledCaseThenRefunded(t)
      pay(c.rzp, 'captured', c.amount)
      const r = await sweep(t, { nowMs: later(2) })
      expect(r.mode).toBe('report')
      expect(r.history).toMatchObject({ withPayment: 1, reopened: 0, enrolled: 0 })
      expect(r.coverage?.clean).toBe(false)
      expect(await caseOf(c.orderId)).toMatchObject({ status: 'resolved' })
      expect(r.applied + r.held).toBe(0)
    }, T)
  })
})
