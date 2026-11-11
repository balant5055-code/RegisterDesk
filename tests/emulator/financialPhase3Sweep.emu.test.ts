// Financial remediation · Phase 3 — the capacity / add-on RECOVERY SWEEP on REAL Firestore.
//
//   • a captured payment the browser confirm and the webhook never applied is applied ONCE; a payment
//     that can never be applied is durably HELD once; unknown / authorised-only / unusable gateway
//     answers are left UNRESOLVED (reported, nothing written) — never "unpaid";
//   • repeated, concurrent (lease) and overlapping (expired lease) runs never grant or hold twice;
//   • paging, a deadline mid-batch, a lost checkpoint and a dead run's lease all resume safely;
//   • refunded / refunding / expired / failed orders: the order's own payment changes nothing, a NEW
//     captured payment is held for review; mismatched amount / currency / order identity is held or unresolved;
//   • browser confirm → sweep, webhook → sweep, sweep → webhook: exactly one entitlement;
//   • report mode writes nothing.
// Isolation: every order belongs to this run's organizer, and the sweep is scoped to it with its own state
// document (scope.organizerUid / scope.statePath) — no other suite's data is read or written. Razorpay is
// an in-memory stub: no request leaves the process; nothing is refunded.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const UID = `p3s-org-${P}`
const OTHER = `p3s-other-${P}`
const STATE = `system/serviceOrderSweep_p3s_${P}`
const WEBHOOK_SECRET = 'whsec_p3s_test_only'
const KEY_SECRET = 'p3s_key_secret'
const HOUR = 3_600_000

type Pay = { id: string; status: string; amount: number; currency: string; order_id?: string }
const h = vi.hoisted(() => ({
  gateway: new Map<string, Array<Record<string, unknown>>>(),
  mode: 'normal' as 'normal' | 'throw' | 'hang' | 'unusable',
  payments: new Map<string, Record<string, unknown>>(),
  applyThrows: 0, lookups: 0, gate: null as null | Promise<void>,
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_p3s_test_only' }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_p3s', RAZORPAY_KEY_SECRET: 'p3s_key_secret',
  razorpay: {
    orders: { fetchPayments: async (rzp: string) => {
      h.lookups++
      if (h.gate) await h.gate
      if (h.mode === 'throw') throw new Error('simulated Razorpay outage')
      if (h.mode === 'hang') return new Promise(() => {})
      if (h.mode === 'unusable') return { error: 'bad gateway' }
      return { entity: 'collection', items: h.gateway.get(rzp) ?? [] }
    } },
    payments: {
      fetch: async (id: string) => h.payments.get(id) ?? { id, status: 'failed' },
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
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: 'p3s-org-' + process.pid, workspaceUid: 'p3s-org-' + process.pid, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx(), authorizeWorkspace: async () => ({ ...ctx(), ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/licensing/capacityChange', async orig => {
  const real = await orig<typeof import('@/lib/licensing/capacityChange')>()
  return { ...real, applyCapacityChange: async (...a: Parameters<typeof real.applyCapacityChange>) => {
    if (h.applyThrows > 0) { h.applyThrows--; throw new Error('14 UNAVAILABLE: simulated transient Firestore failure') }
    return real.applyCapacityChange(...a)
  } }
})

const WA = (q: number) => ({ service: 'whatsapp', quantity: q, unitPricePaise: 100, basePaise: q * 100, gstRatePercent: 18, gstPaise: q * 18, totalPaise: q * 118, onExhausted: 'block' })

describeEmu('Phase 3 · captured capacity / add-on payments are recovered exactly once, or held, or left unresolved', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let SW: typeof import('@/lib/licensing/serviceOrderSweep')
  let S: typeof import('@/lib/licensing/serviceOrderSettlement')
  const paths = new Set<string>(), trees = new Set<string>(), payIds = new Set<string>(), orderIds = new Set<string>()
  let n = 0

  const put = async (p: string, data: Record<string, unknown>) => { paths.add(p); await adminDb.doc(p).set(data) }
  const get = async (p: string) => (await adminDb.doc(p).get()).data()
  const ago = (ms: number) => FS.Timestamp.fromMillis(Date.now() - ms)
  const pay = (tag: string) => { const id = `pay_p3s_${P}_${++n}_${tag}`; payIds.add(id); ['license_review_', 'license_dup_'].forEach(x => paths.add(`failedRefunds/${x}${id}`)); return id }
  const captured = (rzp: string, ...ps: Array<Partial<Pay> & { id: string }>) =>
    h.gateway.set(rzp, [...(h.gateway.get(rzp) ?? []), ...ps.map(p => ({ status: 'captured', currency: 'INR', order_id: rzp, ...p }))])
  const sweep = (o: Partial<Parameters<typeof SW.sweepServiceOrders>[0]> = {}) =>
    SW.sweepServiceOrders({ mode: 'enforce', budgetMs: 120_000, scope: { organizerUid: UID, statePath: STATE }, ...o })   // cold module loads must not eat the budget
  const history = async (orderId: string) => (await adminDb.collection('licenseHistory').where('orderId', '==', orderId).get()).size
  const holds = async (orderId: string) => (await adminDb.collection('failedRefunds').where('licenseOrderId', '==', orderId).get()).size

  /** A published, licensed event with a CREATED capacity order 500 → 700 (₹236), created `ageMs` ago. */
  async function capacityOrder(o: { ageMs?: number; razorpayAmountPaise?: number } = {}) {
    const k = ++n
    const slug = `p3s-ev${k}-${P}`, orderId = `cap_${slug}_1`, rzp = `order_p3s_${P}_${k}`
    orderIds.add(orderId); paths.add(`failedRefunds/license_hold_${orderId}`)
    await put(`events/${slug}`, { slug, uid: UID, draftId: `p3s-d${k}-${P}`, lifecycleStatus: 'published', totalCapacity: 500, capacityPlan: 'custom' })
    await put(`registrationCounters/${slug}`, { eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 3 })
    await put(`eventLicenses/${slug}`, { eventId: slug, organizerUid: UID, commercialModel: 'capacity', capacity: 500, tier: 'free', version: 2, status: 'active' })
    await put(`licenseOrders/${orderId}`, {
      orderId, eventId: slug, organizerUid: UID, purpose: 'capacity_increase', status: 'created', tier: 'free', commercialModel: 'capacity',
      amountPaise: 23_600, razorpayAmountPaise: o.razorpayAmountPaise ?? 23_600, razorpayOrderId: rzp, currency: 'INR', createdAt: ago(o.ageMs ?? HOUR),
      capacityChange: { operation: 'increase', capacity: 700, previousCapacity: 500, chargeableCapacity: 200, activationRatePaise: 100, basePaise: 20_000, gstPaise: 3_600, totalPaise: 23_600 },
    })
    return { slug, orderId, rzp, amount: o.razorpayAmountPaise ?? 23_600 }
  }
  /** A pre-publish ADD-ON order holding the draft's add-on slot. */
  async function addonOrder(o: { ledgerOwner?: string; ageMs?: number } = {}) {
    const k = ++n
    const d = `p3s-ad${k}-${P}`, orderId = `add_${d}_1`, rzp = `order_p3s_${P}_${k}`
    orderIds.add(orderId); trees.add(`eventServiceAllowances/${d}`); paths.add(`failedRefunds/license_hold_${orderId}`)
    await adminDb.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: o.ledgerOwner ?? UID, pendingAddonOrderId: orderId })
    await put(`licenseOrders/${orderId}`, {
      orderId, eventId: d, organizerUid: UID, purpose: 'addon', status: 'created', tier: 'free', amountPaise: 1_180, razorpayAmountPaise: 1_180,
      razorpayOrderId: rzp, currency: 'INR', serviceItems: [WA(10)], capacityChange: null, createdAt: ago(o.ageMs ?? HOUR),
    })
    return { d, orderId, rzp, amount: 1_180 }
  }
  const capOf = async (slug: string) => (await get(`events/${slug}`))!.totalCapacity
  const status = async (orderId: string) => (await get(`licenseOrders/${orderId}`))!.status

  async function webhook(entity: { id: string; order_id: string; amount: number }) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { status: 'captured', currency: 'INR', ...entity } } } })
    const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')
    return POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))
  }
  async function confirmCapacity(c: { slug: string; orderId: string; rzp: string; amount: number }, paymentId: string) {
    h.payments.set(paymentId, { id: paymentId, status: 'captured', amount: c.amount, currency: 'INR', order_id: c.rzp })
    const { POST } = await import('@/app/api/licensing/capacity/confirm/route')
    const signature = crypto.createHmac('sha256', KEY_SECRET).update(`${c.rzp}|${paymentId}`).digest('hex')
    const res = await POST(new NextRequest('http://localhost/api/licensing/capacity/confirm', {
      method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({ eventId: c.slug, orderId: c.orderId, razorpay_order_id: c.rzp, razorpay_payment_id: paymentId, razorpay_signature: signature }),
    }))
    return res.status
  }

  async function wipe() {
    for (const p of paths) await adminDb.doc(p).delete().catch(() => null)
    for (const p of trees) await adminDb.recursiveDelete(adminDb.doc(p)).catch(() => null)
    await adminDb.doc(STATE).delete().catch(() => null)
    for (const id of payIds) for (const x of (await adminDb.collection('suspiciousPayments').where('paymentId', '==', id).get()).docs) await x.ref.delete()
    for (const id of orderIds) for (const x of (await adminDb.collection('licenseHistory').where('orderId', '==', id).get()).docs) await x.ref.delete()
    paths.clear(); trees.clear(); payIds.clear(); orderIds.clear()
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    SW = await import('@/lib/licensing/serviceOrderSweep')
    S = await import('@/lib/licensing/serviceOrderSettlement')
  }, T)
  beforeEach(async () => { h.gateway.clear(); h.payments.clear(); h.mode = 'normal'; h.applyThrows = 0; h.lookups = 0; h.gate = null; await wipe() }, T)
  afterAll(wipe, T)

  // ═══ recovery ════════════════════════════════════════════════════════════════════════════════════
  it('RECOVERY · a captured capacity and add-on payment nobody applied is applied once by the sweep', async () => {
    const c = await capacityOrder(), a = await addonOrder()
    const pc = pay('cap'), pa = pay('add')
    captured(c.rzp, { id: pc, amount: c.amount }); captured(a.rzp, { id: pa, amount: a.amount })
    const r = await sweep()
    expect(r).toMatchObject({ mode: 'enforce', skipped: null, applied: 2, held: 0, unresolved: 0, errors: 0 })
    expect(await capOf(c.slug)).toBe(700)
    expect(await get(`licenseOrders/${c.orderId}`)).toMatchObject({ status: 'paid', razorpayPaymentId: pc })
    expect((await get(`eventServiceAllowances/${a.d}`))!.whatsapp.purchased).toBe(10)
    expect(await history(c.orderId)).toBe(1)
  }, T)

  // F-08 D — an order older than the window is no longer invisible: the bounded HISTORY walk looks it up once and, finding a
  // captured payment, enrols a recovery case (settled by a later run through the same examination). The window walks still skip it.
  it('GRACE + WATCH · a fresh order is left to confirm / webhook; one older than the watch window is not looked up by the window walks (the history walk enrols it — F-08 D)', async () => {
    const fresh = await capacityOrder({ ageMs: 5 * 60_000 }), old = await capacityOrder({ ageMs: 8 * 24 * HOUR })
    captured(fresh.rzp, { id: pay('f'), amount: fresh.amount }); captured(old.rzp, { id: pay('o'), amount: old.amount })
    const r = await sweep()
    expect(r.checked).toBe(0)
    expect(h.lookups).toBe(1)                                                       // F-08 D — the history walk's one lookup
    expect(r.history).toMatchObject({ lookups: 1, withPayment: 1, enrolled: 1 })
    expect(await get(`serviceOrderRecovery/${old.orderId}`)).toMatchObject({ status: 'open', origin: 'historical', lastReason: 'historical_payment' })
    expect(await status(fresh.orderId)).toBe('created')
    expect(await status(old.orderId)).toBe('created')                                // enrolled, never settled by the history walk
    // isolation: the later tests of this suite count their own settlements
    await adminDb.doc(`serviceOrderRecovery/${old.orderId}`).delete(); await adminDb.doc(`licenseOrders/${old.orderId}`).delete()
  }, T)

  it('ALREADY APPLIED + DUPLICATE RUNS · repeated sweeps change nothing; a second captured payment is a duplicate hold, never a second grant', async () => {
    const c = await capacityOrder()
    const p1 = pay('a1'), p2 = pay('a2')
    captured(c.rzp, { id: p1, amount: c.amount }, { id: p2, amount: c.amount })
    const r1 = await sweep()
    expect(r1).toMatchObject({ applied: 1, held: 1 })
    expect(await get(`failedRefunds/license_dup_${p2}`)).toMatchObject({ kind: 'license_duplicate_payment', paymentId: p2, creditedPaymentId: p1 })
    for (let i = 0; i < 3; i++) expect(await sweep()).toMatchObject({ applied: 0, held: 0, checked: 0 })     // paid: no longer pending
    // The shared dispatcher on the paid order: its own payment is already applied; the other stays the same hold.
    const order = { ...(await get(`licenseOrders/${c.orderId}`))!, orderId: c.orderId }
    const base = { razorpayOrderId: c.rzp, amountPaise: c.amount, currency: 'INR', gatewayStatus: 'captured', source: 'sweep' as const }
    expect(await S.settleServiceOrderCapture({ ...base, order: order as never, paymentId: p1 })).toMatchObject({ kind: 'already_applied' })
    expect(await S.settleServiceOrderCapture({ ...base, order: order as never, paymentId: p2 })).toMatchObject({ kind: 'held', holdId: `license_dup_${p2}`, created: false })
    expect(await capOf(c.slug)).toBe(700)
    expect(await history(c.orderId)).toBe(1)
  }, T)

  it('RACE · the order was read as created, but another path applied a DIFFERENT payment first: duplicate hold, never "already applied"', async () => {
    for (const kind of ['capacity', 'addon'] as const) {
      const c = kind === 'capacity' ? await capacityOrder() : await addonOrder()
      const stale = { ...(await get(`licenseOrders/${c.orderId}`))!, orderId: c.orderId }      // read while still `created`
      const p1 = pay(`r1${kind}`), p2 = pay(`r2${kind}`)
      const base = { razorpayOrderId: c.rzp, amountPaise: c.amount, currency: 'INR', gatewayStatus: 'captured', source: 'sweep' as const }
      expect(await S.settleServiceOrderCapture({ ...base, order: stale as never, paymentId: p1 })).toMatchObject({ kind: 'applied' })
      expect(await S.settleServiceOrderCapture({ ...base, order: stale as never, paymentId: p2 }), kind)
        .toMatchObject({ kind: 'held', reason: 'duplicate_payment', holdId: `license_dup_${p2}`, created: true })
      expect(await S.settleServiceOrderCapture({ ...base, order: stale as never, paymentId: p1 }), kind).toMatchObject({ kind: 'already_applied' })
      expect(await history(c.orderId)).toBe(1)
    }
  }, T)

  it('CONCURRENT · two runs at once: one holds the lease, the other does nothing — one grant', async () => {
    const c = await capacityOrder()
    captured(c.rzp, { id: pay('cc'), amount: c.amount })
    // Deterministic overlap: the first run is held INSIDE its gateway lookup (lease taken) while the second starts.
    let open!: () => void
    h.gate = new Promise<void>(r => { open = r })
    const first = sweep()
    const until = Date.now() + 15_000
    while (!(await get(STATE))?.lease && Date.now() < until) await new Promise(r => setTimeout(r, 25))
    const b = await sweep()
    expect(b).toMatchObject({ skipped: 'overlap', applied: 0, checked: 0 })
    open()
    const a = await first
    expect(a).toMatchObject({ skipped: null, applied: 1 })
    expect(await history(c.orderId)).toBe(1)
    expect((await get(STATE))!.lease).toBeUndefined()                                    // released
  }, T)

  it('OVERLAP WITHOUT THE LEASE (it expired) · runs settling the same orders at once still grant and hold exactly once', async () => {
    const cs = await Promise.all([capacityOrder(), capacityOrder(), addonOrder({ ledgerOwner: OTHER })])
    for (const c of cs) captured(c.rzp, { id: pay('ov'), amount: c.amount })
    const runs = await Promise.all([1, 2, 3].map(() => sweep({ leaseMs: 1 })))
    expect(runs.reduce((s, r) => s + r.applied, 0)).toBe(2)
    for (const c of cs.slice(0, 2)) { expect(await history(c.orderId)).toBe(1); expect(await capOf((c as { slug: string }).slug)).toBe(700) }
    expect(await holds(cs[2].orderId)).toBe(1)
    expect(await get(`failedRefunds/license_hold_${cs[2].orderId}`)).toMatchObject({ reason: 'addon_unapplicable', failDetail: 'ledger_owner_mismatch' })
  }, T)

  // ═══ failures ════════════════════════════════════════════════════════════════════════════════════
  it('TRANSIENT · a Firestore failure during settlement is counted, nothing is recorded, and the next run applies it', async () => {
    const c = await capacityOrder()
    captured(c.rzp, { id: pay('tr'), amount: c.amount })
    h.applyThrows = 1
    expect(await sweep()).toMatchObject({ errors: 1, applied: 0, held: 0 })
    expect(await status(c.orderId)).toBe('created')
    expect(await holds(c.orderId)).toBe(0)
    expect(await sweep()).toMatchObject({ errors: 0, applied: 1 })
    expect(await capOf(c.slug)).toBe(700)
  }, T)

  it('GATEWAY UNAVAILABLE / UNUSABLE / FOREIGN PAYMENT · unresolved and reported; nothing written, never treated as unpaid', async () => {
    const c = await capacityOrder()
    captured(c.rzp, { id: pay('gw'), amount: c.amount })
    for (const mode of ['throw', 'unusable'] as const) {
      h.mode = mode
      const r = await sweep()
      expect(r).toMatchObject({ unresolved: 1, unpaid: 0, applied: 0 })
      expect(r.unresolvedEntries[0]).toMatchObject({ orderId: c.orderId, detail: mode === 'throw' ? 'lookup_failed' : 'unusable_response' })
    }
    h.mode = 'normal'
    h.gateway.set(c.rzp, [{ id: pay('foreign'), status: 'captured', amount: c.amount, currency: 'INR', order_id: 'order_SOMEONE_ELSE' }])
    expect((await sweep()).unresolvedEntries[0]).toMatchObject({ detail: 'payment_order_mismatch' })
    expect(await status(c.orderId)).toBe('created')
    expect(await holds(c.orderId)).toBe(0)
    expect(await capOf(c.slug)).toBe(500)
  }, T)

  it('GATEWAY TIMEOUTS · each is unknown; consecutive timeouts trip the breaker and the run stops looking up', async () => {
    await capacityOrder(); await capacityOrder(); await capacityOrder()
    h.mode = 'hang'
    const r = await sweep({ lookupTimeoutMs: 20 })
    expect(r).toMatchObject({ lookupTimeouts: 2, gatewayHalted: true, unresolved: 2, applied: 0 })
    expect(r.walks.pending!.stoppedBy).toBe('gateway')
    expect(r.walks.failed).toBeUndefined()
  }, T)

  it('UNKNOWN STATUS · authorised-only is waiting; nothing captured is counted as unpaid — neither writes or expires anything', async () => {
    const a = await capacityOrder(), b = await capacityOrder()
    h.gateway.set(a.rzp, [{ id: pay('auth'), status: 'authorized', amount: a.amount, currency: 'INR', order_id: a.rzp }])
    h.gateway.set(b.rzp, [{ id: pay('failedpay'), status: 'failed', amount: b.amount, currency: 'INR', order_id: b.rzp }])
    expect(await sweep()).toMatchObject({ waitingAuthorized: 1, unpaid: 1, applied: 0, held: 0 })
    expect([await status(a.orderId), await status(b.orderId)]).toEqual(['created', 'created'])
  }, T)

  it('PERMANENT · an unfulfillable payment is held once (capacity event missing); later runs add nothing', async () => {
    const c = await capacityOrder()
    await adminDb.doc(`events/${c.slug}`).delete()
    const p = pay('perm')
    captured(c.rzp, { id: p, amount: c.amount })
    expect(await sweep()).toMatchObject({ held: 1, applied: 0 })
    const hold = await get(`failedRefunds/license_hold_${c.orderId}`)
    expect(hold).toMatchObject({ status: 'open', reason: 'capacity_event_missing', paymentId: p, amountPaise: c.amount, currency: 'INR', detectedBy: ['sweep'] })
    const t0 = (await adminDb.doc(`failedRefunds/license_hold_${c.orderId}`).get()).updateTime!.toMillis()
    expect(await sweep()).toMatchObject({ held: 0, alreadyHeld: 1 }); await sweep()
    expect((await adminDb.doc(`failedRefunds/license_hold_${c.orderId}`).get()).updateTime!.toMillis()).toBe(t0)
    expect(await holds(c.orderId)).toBe(1)
  }, T)

  it('MISMATCH · a capture with the wrong amount or currency is a review hold (order untouched); the right payment still applies', async () => {
    const c = await capacityOrder()
    const low = pay('low'), usd = pay('usd'), good = pay('good')
    captured(c.rzp, { id: low, amount: c.amount - 100 }, { id: usd, amount: c.amount, currency: 'USD' })
    expect(await sweep()).toMatchObject({ held: 2, applied: 0 })
    expect(await get(`failedRefunds/license_review_${low}`)).toMatchObject({ status: 'review', reason: 'amount_mismatch', amountPaise: c.amount - 100 })
    expect(await get(`failedRefunds/license_review_${usd}`)).toMatchObject({ status: 'review', reason: 'currency_mismatch', currency: 'USD' })
    expect(await status(c.orderId)).toBe('created')
    captured(c.rzp, { id: good, amount: c.amount })
    expect(await sweep()).toMatchObject({ applied: 1 })
    expect(await capOf(c.slug)).toBe(700)
  }, T)

  // ═══ orders that cannot take a payment ═══════════════════════════════════════════════════════════
  it('REFUNDED / EXPIRED / FAILED · the order’s own payment changes nothing; a NEW captured payment is a review hold', async () => {
    for (const s of ['refunded', 'expired', 'failed'] as const) {
      const c = await capacityOrder()
      const own = pay(`own_${s}`), fresh = pay(`new_${s}`)
      await adminDb.doc(`licenseOrders/${c.orderId}`).set({ status: s, razorpayPaymentId: own, ...(s === 'failed' ? { failReason: `p3s_other_${P}` } : {}) }, { merge: true })
      captured(c.rzp, { id: own, amount: c.amount }, { id: fresh, amount: c.amount })
      const r = await sweep()
      expect(r.held, s).toBe(1)
      expect(await get(`failedRefunds/license_review_${own}`)).toBeUndefined()
      expect(await get(`failedRefunds/license_review_${fresh}`)).toMatchObject({ status: 'review', reason: 'order_not_payable', paymentId: fresh })
      expect(await status(c.orderId)).toBe(s)
      expect(await capOf(c.slug)).toBe(500)
      expect(await sweep(), `${s} rerun`).toMatchObject({ held: 0, applied: 0 })           // the same hold, not a new one
      expect((await adminDb.collection('failedRefunds').where('paymentId', '==', fresh).get()).size).toBe(1)
    }
  }, T)

  it('REFUNDED (no other payment recorded) and REFUNDING · already accounted — no hold (RD-L6 D2, unchanged)', async () => {
    const c = await capacityOrder()
    const p = pay('ref')
    await adminDb.doc(`licenseOrders/${c.orderId}`).set({ status: 'refunded' }, { merge: true })
    captured(c.rzp, { id: p, amount: c.amount })
    expect(await sweep()).toMatchObject({ held: 0, applied: 0 })
    const order = { ...(await get(`licenseOrders/${c.orderId}`))!, orderId: c.orderId, status: 'refunding' }
    expect(await S.settleServiceOrderCapture({ order: order as never, razorpayOrderId: c.rzp, paymentId: p, amountPaise: c.amount, currency: 'INR', gatewayStatus: 'captured', source: 'sweep' }))
      .toEqual({ kind: 'no_action', reason: 'payment_already_accounted' })
    expect(await get(`failedRefunds/license_review_${p}`)).toBeUndefined()
  }, T)

  it('HELD ORDER · its held payment again is a replay; a different payment on it is a duplicate hold', async () => {
    const c = await capacityOrder()
    await adminDb.doc(`events/${c.slug}`).delete()
    const first = pay('h1')
    captured(c.rzp, { id: first, amount: c.amount })
    await sweep()                                                                     // held: order failed + hold
    const second = pay('h2')
    captured(c.rzp, { id: second, amount: c.amount })
    expect(await sweep()).toMatchObject({ held: 1, alreadyHeld: 1 })                   // failed walk: replay + new duplicate
    expect(await get(`failedRefunds/license_dup_${second}`)).toMatchObject({ creditedPaymentId: first })
    expect(await holds(c.orderId)).toBe(2)
  }, T)

  // ═══ paging, interruption, resume ═════════════════════════════════════════════════════════════════
  it('PAGINATION · a small page size reaches every order across runs, each applied once, and the cursor wraps', async () => {
    const cs = []
    for (let i = 0; i < 5; i++) cs.push(await capacityOrder())
    for (const c of cs) captured(c.rzp, { id: pay('pg'), amount: c.amount })
    const runs = []
    for (let i = 0; i < 3; i++) runs.push(await sweep({ limit: 2, checkpointEvery: 1 }))
    expect(runs.map(r => r.applied)).toEqual([2, 2, 1])
    expect(runs[2].walks.pending!.wrapped).toBe(true)
    for (const c of cs) expect(await history(c.orderId)).toBe(1)
    expect(await sweep({ limit: 2 })).toMatchObject({ applied: 0 })
  }, T)

  it('INTERRUPTED BATCH · a deadline mid-page saves progress at the last order processed; the next run resumes', async () => {
    const cs = []
    for (let i = 0; i < 4; i++) cs.push(await capacityOrder())
    for (const c of cs) captured(c.rzp, { id: pay('dl'), amount: c.amount })
    let ticks = 0
    const clock = () => Date.now() + (ticks++ >= 3 ? 10 * 60_000 : 0)             // the budget runs out after ~2 orders
    const first = await sweep({ clock, budgetMs: 60_000, lookupTimeoutMs: 1_000, recoveryMax: 0 })   // F-08 D — earlier tests' recovery cases must not take this budget
    expect(first.walks.pending!.stoppedBy).toBe('deadline')
    expect(first.applied).toBeGreaterThan(0)
    expect(first.applied).toBeLessThan(4)
    const rest = await sweep()
    expect(first.applied + rest.applied).toBe(4)
    for (const c of cs) expect(await history(c.orderId)).toBe(1)
  }, T)

  it('RETRY AFTER A CRASH · a dead run’s lease blocks only until it expires; a lost checkpoint re-visits orders without a second grant or hold', async () => {
    const ok = await capacityOrder(), bad = await capacityOrder()
    await adminDb.doc(`events/${bad.slug}`).delete()
    captured(ok.rzp, { id: pay('k1'), amount: ok.amount }); captured(bad.rzp, { id: pay('k2'), amount: bad.amount })
    await sweep()
    // The process "died": its checkpoints were never saved and its lease was never released.
    await adminDb.doc(STATE).set({ lease: { runId: 'dead-run', expiresAtMs: Date.now() + 60_000 } })
    expect(await sweep()).toMatchObject({ skipped: 'overlap', applied: 0 })
    const after = await sweep({ nowMs: Date.now() + 2 * 60_000 })                  // the dead lease has expired
    expect(after).toMatchObject({ skipped: null, applied: 0 })
    expect(await history(ok.orderId)).toBe(1)
    expect(await holds(bad.orderId)).toBe(1)
    expect(await capOf(ok.slug)).toBe(700)
  }, T)

  // ═══ the three settlement paths together ══════════════════════════════════════════════════════════
  it('BROWSER CONFIRM → SWEEP · the confirmed payment is not applied again', async () => {
    const c = await capacityOrder()
    const p = pay('bc')
    expect(await confirmCapacity(c, p)).toBe(200)
    captured(c.rzp, { id: p, amount: c.amount })
    expect(await sweep()).toMatchObject({ applied: 0, held: 0 })
    expect(await history(c.orderId)).toBe(1)
    expect(await capOf(c.slug)).toBe(700)
  }, T)

  it('BROWSER CONFIRM FAILED (permanent) → SWEEP · the payment the confirm could not apply is held', async () => {
    const a = await addonOrder({ ledgerOwner: OTHER })
    const p = pay('bcf')
    // The add-on confirm hits LEDGER_OWNER_MISMATCH and nothing is written; here the confirm step is the
    // shared apply transaction it calls, failing the same way.
    const { activateAddonOrder } = await import('@/lib/licensing/draftCommerce')
    await expect(activateAddonOrder({ orderId: a.orderId, razorpayOrderId: a.rzp, razorpayPaymentId: p })).rejects.toThrow('LEDGER_OWNER_MISMATCH')
    expect(await status(a.orderId)).toBe('created')
    captured(a.rzp, { id: p, amount: a.amount })
    expect(await sweep()).toMatchObject({ held: 1 })
    expect(await get(`failedRefunds/license_hold_${a.orderId}`)).toMatchObject({ reason: 'addon_unapplicable', paymentId: p, detectedBy: ['sweep'] })
    expect((await get(`eventServiceAllowances/${a.d}`))!.pendingAddonOrderId).toBeNull()
  }, T)

  it('WEBHOOK → SWEEP and SWEEP → WEBHOOK · exactly one entitlement either way', async () => {
    const w = await capacityOrder(), s = await capacityOrder()
    const pw = pay('w'), ps = pay('s')
    captured(w.rzp, { id: pw, amount: w.amount }); captured(s.rzp, { id: ps, amount: s.amount })
    expect((await webhook({ id: pw, order_id: w.rzp, amount: w.amount })).status).toBe(200)
    const r = await sweep()
    expect(r.applied).toBe(1)                                                      // only `s`; `w` was already paid
    expect((await webhook({ id: ps, order_id: s.rzp, amount: s.amount })).status).toBe(200)
    for (const c of [w, s]) { expect(await history(c.orderId)).toBe(1); expect(await capOf(c.slug)).toBe(700) }
    expect(await holds(w.orderId) + await holds(s.orderId)).toBe(0)
  }, T)

  // ═══ report mode ══════════════════════════════════════════════════════════════════════════════════
  it('REPORT MODE · looks up and lists what it would settle, writing nothing (no settlement, lease or cursor)', async () => {
    const c = await capacityOrder()
    const p = pay('rep')
    captured(c.rzp, { id: p, amount: c.amount })
    const r = await sweep({ mode: 'report' })
    expect(r).toMatchObject({ mode: 'report', applied: 0, held: 0, checked: 1 })
    expect(r.planned).toEqual([{ orderId: c.orderId, razorpayOrderId: c.rzp, paymentId: p, detail: `would_settle:created:${c.amount}:INR` }])
    expect(await status(c.orderId)).toBe('created')
    expect(await adminDb.doc(STATE).get().then(x => x.exists)).toBe(false)
  }, T)
})
