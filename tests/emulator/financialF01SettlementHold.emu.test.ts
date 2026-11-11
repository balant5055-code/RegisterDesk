// F-01 follow-up — the captured-payment HOLD is durable: a refused settlement marks its intent terminal and writes
// its review record in ONE transaction (lib/payments/settleCapturedRegistration.ts parkCapturedPayment), so a failed
// write can no longer leave a terminal intent with no record. REAL Firestore (demo emulator). Real: create-order,
// verify-payment, settleCapturedRegistration (incl. the recovery path the webhook and the capture sweep use), the
// deletion gate, the Super Admin review route. Stubbed: the Razorpay SDK (a refund call is RECORDED and fails the
// suite), fee config, rate limits, email, notifications, Sentry, workspace identity, the Super Admin check.
//
// Write boundaries: (B1) the park fails before its writes, (B2) the park fails at commit, (B3) a legacy partial state
// — intent terminal, no record — and (B4) the other legacy partial state — record present, intent still open.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const OWNER = `f01h-owner-${P}`
const KEY_SECRET = 'f01h_key_secret'
const PRICE = 50_000

const h = vi.hoisted(() => ({
  seq: 0,
  payments: new Map<string, Array<Record<string, unknown>>>(),
  refunds: [] as string[],
  /** Fail the park transaction of this order: 'read' throws on its first read, 'commit' after its callback ran. */
  failPark: null as null | { orderId: string; at: 'read' | 'commit'; times: number },
  /** The pre-transaction registration gate (checkRegistrationGate): open unless a reason is set. */
  gateBlocked: null as null | string,
  /** Fail the REGISTRATION transaction of this order (it reads the event): a transient settlement failure. */
  failSettle: null as null | { orderId: string; times: number },
  /** Gateway reads (orders.fetchPayments) by order id, and orders whose read throws. */
  fetchCalls: [] as string[],
  fetchThrows: new Set<string>(),
  /** The late pass reads EVERY actionable case: on the shared emulator it is scoped to this suite's orders. */
  caseScope: null as null | Set<string>,
  /** Make one order's hold read (adminDb.getAll of its failedRefunds docs) throw: a case that fails inside the late pass. */
  failHoldReadFor: null as null | string,
  /** Runs while the gateway is being asked about this order: another process acting mid-check. */
  onFetch: null as null | { orderId: string; run: () => Promise<void> },
}))

vi.mock('@/lib/firebase/admin', async orig => {
  const real = await orig<typeof import('@/lib/firebase/admin')>()
  const db = real.adminDb
  const isPark = (reads: string[], orderId: string) =>
    reads.includes(`paymentIntents/${orderId}`) && reads.some(r => r.startsWith('failedRefunds/') && r.endsWith(`_hold_${orderId}`))
  const adminDb = new Proxy(db, {
    get(t, k) {
      if (k === 'runTransaction') {
        return <R>(fn: (tx: FirebaseFirestore.Transaction) => Promise<R>, opts?: FirebaseFirestore.ReadWriteTransactionOptions) =>
          t.runTransaction(async tx => {
            const reads: string[] = []
            const traced = new Proxy(tx, {
              get(x, kk) {
                const v = Reflect.get(x, kk, x) as unknown
                if (kk === 'get') {
                  return (r: { path?: string }, ...rest: unknown[]) => {
                    if (typeof r?.path === 'string') reads.push(r.path)
                    const f = h.failPark
                    if (f && f.at === 'read' && f.times > 0 && typeof r?.path === 'string' && r.path.endsWith(`_hold_${f.orderId}`)) {
                      f.times--; throw new Error('simulated Firestore failure (park read)')
                    }
                    return (v as (...a: unknown[]) => unknown).call(x, r, ...rest)
                  }
                }
                return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(x) : v
              },
            })
            const out = await fn(traced)
            const fsx = h.failSettle
            if (fsx && fsx.times > 0 && reads.includes(`paymentIntents/${fsx.orderId}`) && reads.some(r => r.startsWith('events/'))) {
              fsx.times--; throw new Error('simulated Firestore failure (settlement)')
            }
            const f = h.failPark
            if (f && f.at === 'commit' && f.times > 0 && isPark(reads, f.orderId)) { f.times--; throw new Error('simulated Firestore failure (park commit)') }
            return out
          }, opts)
      }
      if (k === 'getAll') {
        return (...refs: Array<{ path?: string }>) => {
          const f = h.failHoldReadFor
          if (f && refs.some(r => r?.path === `failedRefunds/settlement_hold_${f}`)) return Promise.reject(new Error('simulated failure reading the hold records'))
          return (t.getAll as (...a: unknown[]) => Promise<unknown>).apply(t, refs)
        }
      }
      if (k === 'collection') {
        return (name: string) => {
          const c = t.collection(name)
          if (name !== 'paymentReconciliationCases') return c
          const scoped = (q: FirebaseFirestore.Query): FirebaseFirestore.Query => new Proxy(q, {
            get(x, kk) {
              if (kk === 'limit') return (n: number) => scoped(x.limit(n))
              if (kk === 'orderBy') return (...a: unknown[]) => scoped((x.orderBy as (...b: unknown[]) => FirebaseFirestore.Query)(...a))
              if (kk === 'get') {
                return async () => {
                  const snap = await x.get()
                  if (!h.caseScope) return snap
                  const docs = snap.docs.filter(d => h.caseScope!.has(d.id))
                  return { docs, size: docs.length, empty: docs.length === 0 }
                }
              }
              const v = Reflect.get(x, kk, x) as unknown
              return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(x) : v
            },
          })
          return new Proxy(c, {
            get(x, kk) {
              if (kk === 'where') return (...a: unknown[]) => scoped((x.where as (...b: unknown[]) => FirebaseFirestore.Query)(...a))
              const v = Reflect.get(x, kk, x) as unknown
              return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(x) : v
            },
          })
        }
      }
      const v = Reflect.get(t, k, t) as unknown
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v
    },
  })
  return { ...real, adminDb }
})
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_f01h', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_f01h_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
      fetchPayments: async (orderId: string) => {
        h.fetchCalls.push(orderId)
        const hook = h.onFetch
        if (hook && hook.orderId === orderId) { h.onFetch = null; await hook.run() }
        if (h.fetchThrows.has(orderId)) throw new Error('gateway unreachable')
        return { items: h.payments.get(orderId) ?? [] }
      },
    },
    payments: {
      fetch: async (id: string) => {
        for (const list of h.payments.values()) { const p = list.find(x => x.id === id); if (p) return p }
        throw new Error('payment not found')
      },
      refund: async (id: string) => { h.refunds.push(id); throw new Error('no refunds in this suite') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/rateLimit/redis', () => ({ checkDistributedRateLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }) }))
vi.mock('@/lib/platform/pricing/resolver', async orig => ({
  ...(await orig<typeof import('@/lib/platform/pricing/resolver')>()),
  resolvePlatformPricing: async () => ({ features: { pricingEngineEnabled: false } }),
}))
vi.mock('@/lib/billing/feeEngine', async orig => ({
  ...(await orig<typeof import('@/lib/billing/feeEngine')>()),
  getFeePlanForOrganizer: async () => ({ planTier: 'starter', feeConfigId: 'plan:starter' }),
}))
vi.mock('@/lib/fees/resolveFeeConfig', async orig => ({
  ...(await orig<typeof import('@/lib/fees/resolveFeeConfig')>()),
  resolveFeeConfig: async () => ({ platformFeePercentBps: 200, platformFeeFixedPaise: 500, platformFeeMinPaise: 500, platformFeeMaxPaise: 0,
    gatewayFeePercentBps: 200, gatewayFeeFixedPaise: 0, gstRatePercent: 18 }),
}))
vi.mock('@/lib/registrations/gate', async orig => ({
  ...(await orig<typeof import('@/lib/registrations/gate')>()),
  checkRegistrationGate: async () => (h.gateBlocked ? { allowed: false, reason: h.gateBlocked } : { allowed: true }),
}))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()),
  notifyPaymentReceived: async () => undefined, notifySettlement: async () => undefined,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: `f01h-owner-${process.pid}`, callerUid: `f01h-owner-${process.pid}`, isOwner: true }),
}))
vi.mock('@/lib/admin/financialGuard', async orig => ({
  ...(await orig<typeof import('@/lib/admin/financialGuard')>()),
  requireSuperAdmin: async () => ({ uid: `f01h-sa-${process.pid}` }),
}))
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<typeof import('@/features/platform-storage')>()),
  storage: { listEvent: async () => ({ objects: [], nextCursor: null }), delete: async () => undefined },
}))

const PASS = {
  id: 'p1', name: 'General', type: 'paid', price: PRICE / 100, earlyBirdEnabled: false, unlimited: false, quantity: 200,
  visibility: 'public', status: 'active', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] },
}
const sign = (orderId: string, payId: string) => crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${payId}`).digest('hex')
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })

describeEmu('F-01 follow-up · the captured-payment hold is durable: never a terminal intent without its review record', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let reviewRoute: (r: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response>
  let settleCaptured: typeof import('@/lib/payments/settleCapturedRegistration').settleCapturedRegistration
  let G: typeof import('@/lib/events/eventDeletionGate')
  let late: typeof import('@/lib/payments/registrationReconciliation').recoverStrandedCaptures
  const slugs: string[] = []
  let n = 0

  async function seedEvent() {
    const slug = `f01h-${P}-${++n}`
    slugs.push(slug)
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 200,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: `F-01h ${n}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: 'auto' },
    })
    await db.doc(`users/${OWNER}/eventDrafts/${slug}-draft`).set({ lifecycleStatus: 'archived', archivedAt: new Date(), eventDetails: { seo: { urlSlug: slug } } })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
    return slug
  }
  const target = (slug: string) => ({ eventSlug: slug, eventId: `${slug}-draft`, organizerUid: OWNER })
  async function order(slug: string, email?: string) {
    const k = ++n
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email: email ?? `f01h-${P}-${k}@test.dev` }, formResponses: {}, idempotencyKey: `f01hk${P}x${k}AAAAAAAAAA`, termsAccepted: true }),
    })))
    expect(o.status, JSON.stringify(o.body)).toBe(200)
    const orderId = o.body.orderId as string
    const payId = `pay_f01h_${P}_${k}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'INR' }])
    return { orderId, payId }
  }
  const verifyPay = (o: { orderId: string; payId: string }) => verify(new NextRequest('http://x/api/registrations/verify-payment', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ razorpay_order_id: o.orderId, razorpay_payment_id: o.payId, razorpay_signature: sign(o.orderId, o.payId) }),
  })).then(json)
  const intentOf = async (orderId: string) => ({ ...(await db.doc(`paymentIntents/${orderId}`).get()).data(), orderId } as Parameters<typeof settleCaptured>[0]['intent'])
  /** A replay exactly as the webhook / capture sweep issue it: the latest intent, the recovery token for a terminal one. */
  async function replay(o: { orderId: string; payId: string }, source: 'webhook' | 'sweep' = 'webhook') {
    const intent = await intentOf(o.orderId)
    const terminalNoRegistration = intent.status === 'registration_failed' && !intent.registrationId
    return settleCaptured({ orderId: o.orderId, paymentId: o.payId, intent, source,
      ...(terminalNoRegistration ? { recovery: { verifiedCapturedPaymentId: o.payId } } : {}) })
  }
  const holdsOf = async (orderId: string) => (await db.collection('failedRefunds').where('orderId', '==', orderId).get()).docs
  const regsOf = async (slug: string) => (await db.collection('registrations').where('eventSlug', '==', slug).get()).docs
  const openGate = async (slug: string) => expect(await G.openDeletionGate(target(slug))).toMatchObject({ ok: true })
  const review = (id: string, action: 'approve_refund' | 'resolve') => reviewRoute(new NextRequest(`http://x/api/admin/failed-refunds/${id}/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, reason: 'F-01h emulator review' }),
  }), { params: Promise.resolve({ id }) }).then(json)
  /** The one invariant: the intent is terminal ⇔ its review record exists, and the record carries the payment's identity. */
  async function expectParked(o: { orderId: string; payId: string }, slug: string, reason: string) {
    const holds = await holdsOf(o.orderId)
    expect(holds.map(d => d.id)).toEqual([`settlement_hold_${o.orderId}`])
    expect(holds[0].data()).toMatchObject({
      orderId: o.orderId, paymentId: o.payId, amountPaise: PRICE, eventSlug: slug, organizerUid: OWNER,
      kind: 'settlement_hold', status: 'review', registrationId: null, reason,
    })
    const intent = (await db.doc(`paymentIntents/${o.orderId}`).get()).data()!
    expect(intent).toMatchObject({ status: 'registration_failed', capturedHold: { holdId: `settlement_hold_${o.orderId}`, kind: 'settlement_hold', paymentId: o.payId } })
    expect(await regsOf(slug)).toHaveLength(0)
    return holds[0]
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route'))
    ;({ POST: verify } = await import('@/app/api/registrations/verify-payment/route'))
    ;({ POST: reviewRoute } = await import('@/app/api/admin/failed-refunds/[id]/review/route') as never)
    ;({ settleCapturedRegistration: settleCaptured } = await import('@/lib/payments/settleCapturedRegistration'))
    G = await import('@/lib/events/eventDeletionGate')
    ;({ recoverStrandedCaptures: late } = await import('@/lib/payments/registrationReconciliation'))
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)
  beforeEach(() => { h.failPark = null; h.gateBlocked = null; h.refunds = []; h.failSettle = null; h.fetchCalls = []; h.fetchThrows.clear(); h.caseScope = new Set(); h.failHoldReadFor = null; h.onFetch = null })
  afterAll(async () => {
    h.failPark = null
    expect(h.refunds, 'a refund was attempted').toEqual([])
    for (const slug of slugs) {
      for (const [col, f] of [['registrations', 'eventSlug'], ['paymentIntents', 'eventSlug'], ['paymentIntentClaims', 'eventSlug'], ['failedRefunds', 'eventSlug'],
        ['registrationClaims', 'eventSlug'], ['ticketCodeClaims', 'eventSlug'], ['organizerDailyStats', 'eventSlug'], ['paymentReconciliationCases', 'eventSlug']] as const) {
        const qs = await db.collection(col).where(f, '==', slug).get().catch(() => null)
        for (const d of qs?.docs ?? []) await d.ref.delete()
      }
      await db.recursiveDelete(db.doc(`registrationCounters/${slug}`)).catch(() => null)
      await db.recursiveDelete(db.doc(`events/${slug}`)).catch(() => null)
      await db.recursiveDelete(db.doc(`users/${OWNER}/eventDrafts/${slug}-draft`)).catch(() => null)
      await db.doc(`eventDeletionGates/${slug}`).delete().catch(() => null)
    }
    for (const col of ['platformTransactions', 'registrationFinancialReconciliation', 'adminAuditLogs', 'organizerDailyStats', 'registrations', 'failedRefunds']) {
      const qs = await db.collection(col).where('organizerUid', '==', OWNER).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    const audits = await db.collection('adminAuditLogs').where('adminUid', '==', `f01h-sa-${P}`).get().catch(() => null)
    for (const d of audits?.docs ?? []) await d.ref.delete()
    await db.recursiveDelete(db.doc(`users/${OWNER}`)).catch(() => null)
    await db.doc(`organizerRevenueWallets/${OWNER}`).delete().catch(() => null)
  }, T)

  // ═══ B · the write boundaries ════════════════════════════════════════════════════════════════════
  for (const at of ['read', 'commit'] as const) {
    it(`B${at === 'read' ? 1 : 2} · the park fails at its ${at} ⇒ NOTHING is written, the intent stays open, the payment is deferred; a replay parks it exactly once`, async () => {
      const slug = await seedEvent()
      const o = await order(slug)
      await openGate(slug)                                                   // the refusal: deletion in progress
      h.failPark = { orderId: o.orderId, at, times: 1 }
      const v = await verifyPay(o)
      expect(v.status, JSON.stringify(v.body)).toBe(503)                     // "could not be verified right now — do not pay again"
      expect(h.failPark.times).toBe(0)
      expect(await holdsOf(o.orderId)).toHaveLength(0)
      const open = (await db.doc(`paymentIntents/${o.orderId}`).get()).data()!
      expect(open.status).toBe('created')                                    // NOT terminal: every retry path still sees it
      expect(open.capturedHold).toBeUndefined()
      expect(await regsOf(slug)).toHaveLength(0)
      // the webhook replay (not terminal ⇒ no recovery token) re-runs the settlement, is refused again, parks
      expect(await replay(o)).toEqual({ kind: 'held', reason: 'EVENT_DELETION_IN_PROGRESS' })
      const first = await expectParked(o, slug, 'EVENT_DELETION_IN_PROGRESS')
      // every later replay (webhook and sweep, now WITH the recovery token) finds the record: no second one, no change
      for (const source of ['webhook', 'sweep', 'webhook'] as const) {
        expect(await replay(o, source)).toMatchObject({ kind: 'held' })
      }
      const again = await expectParked(o, slug, 'EVENT_DELETION_IN_PROGRESS')
      expect(again.get('createdAt').isEqual(first.get('createdAt'))).toBe(true)
    }, T)
  }

  it('B3 · legacy partial state — intent terminal, review record MISSING ⇒ the next webhook / sweep replay writes it (once)', async () => {
    const slug = await seedEvent()
    const o = await order(slug)
    await openGate(slug)
    // exactly what the pre-fix code left behind when its second write failed
    await db.doc(`paymentIntents/${o.orderId}`).update({ status: 'registration_failed', failureReason: 'EVENT_DELETION_IN_PROGRESS' })
    expect(await holdsOf(o.orderId)).toHaveLength(0)
    expect(await replay(o, 'sweep')).toEqual({ kind: 'held', reason: 'EVENT_DELETION_IN_PROGRESS' })
    await expectParked(o, slug, 'EVENT_DELETION_IN_PROGRESS')
    expect(await replay(o, 'webhook')).toMatchObject({ kind: 'held' })   // now HELD_FOR_REVIEW: the record exists
    await expectParked(o, slug, 'EVENT_DELETION_IN_PROGRESS')
  }, T)

  it('B4 · legacy partial state — record PRESENT, intent still open ⇒ the replay marks the intent, never rewrites the record', async () => {
    const slug = await seedEvent()
    const o = await order(slug)
    await openGate(slug)
    await db.doc(`failedRefunds/settlement_hold_${o.orderId}`).create({
      orderId: o.orderId, paymentId: o.payId, amountPaise: PRICE, reason: 'EVENT_DELETION_IN_PROGRESS', eventSlug: slug,
      attendeeEmail: 'legacy@test.dev', organizerUid: OWNER, registrationId: null, kind: 'settlement_hold', status: 'review',
      createdAt: new Date('2026-10-01T00:00:00Z'), legacyMarker: 'kept',
    })
    expect(await replay(o)).toEqual({ kind: 'held', reason: 'EVENT_DELETION_IN_PROGRESS' })
    const rec = await expectParked(o, slug, 'EVENT_DELETION_IN_PROGRESS')
    expect(rec.get('legacyMarker')).toBe('kept')
    expect(rec.get('attendeeEmail')).toBe('legacy@test.dev')
    expect(rec.get('createdAt').toDate().toISOString()).toBe('2026-10-01T00:00:00.000Z')
  }, T)

  it('B5 · verify and the webhook refuse the same payment at once ⇒ one record, both held', async () => {
    const slug = await seedEvent()
    const o = await order(slug)
    await openGate(slug)
    const intent = await intentOf(o.orderId)
    const outs = await Promise.all([
      settleCaptured({ orderId: o.orderId, paymentId: o.payId, intent, source: 'verify' }),
      settleCaptured({ orderId: o.orderId, paymentId: o.payId, intent, source: 'webhook' }),
    ])
    for (const out of outs) expect(out.kind === 'held' || (out.kind === 'deferred' && out.reason === 'intent_terminal'), JSON.stringify(out)).toBe(true)
    await expectParked(o, slug, 'EVENT_DELETION_IN_PROGRESS')
  }, T)

  it('B6 · another path settled the intent after this caller read it ⇒ the park sees PAID in its own transaction and writes NO record (RD-FIN-01 kept)', async () => {
    const slug = await seedEvent()
    const o = await order(slug)
    const stale = await intentOf(o.orderId)                              // read while still 'created'
    // another path (verify / webhook / sweep) settled it meanwhile
    await db.doc(`paymentIntents/${o.orderId}`).update({ status: 'paid', registrationId: `reg-elsewhere-${P}`, paymentId: o.payId })
    h.gateBlocked = 'EVENT_CAPACITY_FULL'                                // the pre-transaction gate refuses on the stale view
    expect(await settleCaptured({ orderId: o.orderId, paymentId: o.payId, intent: stale, source: 'webhook' }))
      .toEqual({ kind: 'already_settled', registrationId: `reg-elsewhere-${P}` })
    expect(await holdsOf(o.orderId)).toHaveLength(0)
    expect((await db.doc(`paymentIntents/${o.orderId}`).get()).data()).toMatchObject({ status: 'paid', registrationId: `reg-elsewhere-${P}` })
  }, T)

  it('B7 · the gate-blocked refusal (event closed under the payment) parks through the same atomic write', async () => {
    const slug = await seedEvent()
    const o = await order(slug)
    h.gateBlocked = 'EVENT_CANCELLED'
    h.failPark = { orderId: o.orderId, at: 'commit', times: 1 }
    expect(await settleCaptured({ orderId: o.orderId, paymentId: o.payId, intent: await intentOf(o.orderId), source: 'verify' }))
      .toEqual({ kind: 'deferred', reason: 'hold_not_recorded' })
    expect(await holdsOf(o.orderId)).toHaveLength(0)
    expect((await db.doc(`paymentIntents/${o.orderId}`).get()).get('status')).toBe('created')
    expect(await replay(o)).toEqual({ kind: 'held', reason: 'EVENT_CANCELLED', gateBlocked: true })
    await expectParked(o, slug, 'gate_blocked:EVENT_CANCELLED')
  }, T)

  // ═══ D · a payment held under a deletion gate that is then ABORTED ════════════════════════════════
  it('D1 · deletion aborted after a hold: the payment can NOT be recovered into a registration; the attendee can register by paying again; refund is the only resolution', async () => {
    const slug = await seedEvent()
    const email = `f01h-${P}-aborted@test.dev`
    const o = await order(slug, email)
    await openGate(slug)
    const v = await verifyPay(o)
    expect(v.status).toBe(409)
    expect(String(v.body.error)).toMatch(/payment has been received and is under review/)
    await expectParked(o, slug, 'EVENT_DELETION_IN_PROGRESS')
    // the deletion is refused / cancelled before anything was destroyed ⇒ the gate is aborted
    expect(await G.abandonUnstartedDeletionGate(target(slug))).toBe(true)
    // 1. recovery (webhook / sweep / organizer "payment issues" — all the recovery token) refuses: a hold decides it
    for (const source of ['webhook', 'sweep'] as const) expect(await replay(o, source)).toEqual({ kind: 'held', reason: 'HELD_FOR_REVIEW' })
    expect(await regsOf(slug)).toHaveLength(0)
    // 2. "resolve" needs a verified outcome — there is none (no registration on this order, no gateway refund)
    const resolved = await review(`settlement_hold_${o.orderId}`, 'resolve')
    expect(resolved.status).toBe(409)
    expect(resolved.body.code).toBe('HOLD_OUTCOME_UNVERIFIED')
    // 3. the attendee CAN register — with a NEW order and payment (the held one is never converted)
    const o2 = await order(slug, email)
    const v2 = await verifyPay(o2)
    expect(v2.status, JSON.stringify(v2.body)).toBe(200)
    expect(await regsOf(slug)).toHaveLength(1)
    expect((await db.doc(`failedRefunds/settlement_hold_${o.orderId}`).get()).get('status')).toBe('review')   // still undecided
    // 4. the only in-app resolution: a Super Admin approves the refund (no money moves here; the retry would issue it)
    const approved = await review(`settlement_hold_${o.orderId}`, 'approve_refund')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    const after = (await db.doc(`failedRefunds/settlement_hold_${o.orderId}`).get()).data()!
    expect(after).toMatchObject({ status: 'open', orderId: o.orderId, paymentId: o.payId, amountPaise: PRICE })
    expect(after.reviewApproval).toBeTruthy()
    expect(h.refunds).toEqual([])
  }, T)
  // ═══ L · the LATE capture pass: captures older than the capture sweep's 24 h window ═══════════════════
  // `later` = a clock 31 h ahead: the intents are past the sweep's window and their strands are due.
  const later = () => Date.now() + 31 * 60 * 60 * 1000
  const H7 = 7 * 3_600_000
  const caseOf = async (orderId: string) => (await db.doc(`paymentReconciliationCases/${orderId}`).get()).data()
  const ptxOfReg = async (regId: string) => (await db.collection('platformTransactions').where('sourceId', '==', regId).get()).size
  /** A captured payment whose verify could not settle or park it: nothing written but its case (and its strand). */
  async function stranded(slug: string, how: 'park' | 'settlement') {
    const o = await order(slug)
    h.caseScope!.add(o.orderId)
    if (how === 'park') h.failPark = { orderId: o.orderId, at: 'commit', times: 1 }
    else h.failSettle = { orderId: o.orderId, times: 1 }
    const v = await verifyPay(o)
    expect(v.status, JSON.stringify(v.body)).toBe(503)
    expect((await db.doc(`paymentIntents/${o.orderId}`).get()).get('status')).toBe('created')
    expect(await holdsOf(o.orderId)).toHaveLength(0)
    expect(await regsOf(slug)).toHaveLength(0)
    // the durable pointer, written by the caller that verified the capture — and its strand, opened once
    const c = await caseOf(o.orderId)
    expect(c).toMatchObject({
      orderId: o.orderId, paymentId: o.payId, paymentState: 'captured', status: 'actionable', amountPaise: PRICE,
      eventSlug: slug, organizerUid: OWNER, reason: `deferred:${how === 'park' ? 'hold_not_recorded' : 'transaction_error'}`,
      strandedState: 'open', strandedEvidence: 'captured',
    })
    expect(c?.strandedAt).toBeDefined()
    expect(c?.strandedNextCheckAt).toBeDefined()
    return o
  }

  it('L1 · a failed park outside the sweep window: re-verified at the gateway, parked ONCE; later runs make no call and no record', async () => {
    const slug = await seedEvent()
    await openGate(slug)
    const o = await stranded(slug, 'park')
    const r = await late(25, later())
    expect(r).toMatchObject({ scanned: 1, gatewayCalls: 1, held: 1, recovered: 0, failures: 0 })
    expect(h.fetchCalls).toEqual([o.orderId])
    await expectParked(o, slug, 'EVENT_DELETION_IN_PROGRESS')
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'requires_review', reason: 'late_recovery:held:EVENT_DELETION_IN_PROGRESS', paymentId: o.payId, strandedState: 'held' })
    expect((await caseOf(o.orderId))?.strandedNextCheckAt).toBeUndefined()
    // idempotent: the strand is closed — nothing is read from the gateway, nothing is written again
    h.fetchCalls = []
    expect(await late(25, later() + H7)).toMatchObject({ scanned: 0, gatewayCalls: 0 })
    expect(h.fetchCalls).toEqual([])
    await expectParked(o, slug, 'EVENT_DELETION_IN_PROGRESS')
  }, T)

  it('L2 · a failed settlement outside the window: re-verified, settled into ONE registration with ONE ledger row; the case is resolved', async () => {
    const slug = await seedEvent()
    const o = await stranded(slug, 'settlement')
    expect(await late(25, later())).toMatchObject({ gatewayCalls: 1, recovered: 1 })
    const regs = await regsOf(slug)
    expect(regs).toHaveLength(1)
    expect(await ptxOfReg(regs[0].id)).toBe(1)
    expect((await db.doc(`paymentIntents/${o.orderId}`).get()).data()).toMatchObject({ status: 'paid', registrationId: regs[0].id })
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'resolved', reason: 'recovered', registrationId: regs[0].id, strandedState: 'resolved' })
    expect(await holdsOf(o.orderId)).toHaveLength(0)
    // a second run and a late webhook replay change nothing
    expect(await late(25, later() + H7)).toMatchObject({ scanned: 0 })
    expect(await replay(o)).toMatchObject({ kind: 'already_settled', registrationId: regs[0].id })
    expect(await regsOf(slug)).toHaveLength(1)
    expect(await ptxOfReg(regs[0].id)).toBe(1)
  }, T)

  it('L3 · inside the sweep window it is re-scheduled to the window end; a strand not yet due is not read — no gateway call', async () => {
    const slug = await seedEvent()
    const o = await stranded(slug, 'settlement')
    expect(await late(25)).toMatchObject({ scanned: 1, inWindow: 1, gatewayCalls: 0 })                       // now: the sweep owns it
    const next = (await caseOf(o.orderId))?.strandedNextCheckAt as { toMillis(): number }
    expect(next.toMillis()).toBeGreaterThan(Date.now() + 23 * 3_600_000)                                       // created + 24 h
    expect(await late(25)).toMatchObject({ scanned: 0 })                                                       // not due: not even read
    const at = later()
    const { Timestamp } = await import('firebase-admin/firestore')
    await db.doc(`paymentReconciliationCases/${o.orderId}`).update({ strandedNextCheckAt: Timestamp.fromMillis(at + 3_600_000) })
    expect(await late(25, at)).toMatchObject({ scanned: 0, gatewayCalls: 0 })
    expect(h.fetchCalls).toEqual([])
    expect(await regsOf(slug)).toHaveLength(0)
  }, T)

  it('L4 · the local record already answers it — no gateway call: a PAID intent resolves the case; an existing hold goes to review untouched', async () => {
    const slug = await seedEvent()
    const paid = await stranded(slug, 'settlement')
    await db.doc(`paymentIntents/${paid.orderId}`).update({ status: 'paid', registrationId: `reg-elsewhere-${P}`, paymentId: paid.payId })
    const heldO = await stranded(slug, 'settlement')
    await db.doc(`failedRefunds/settlement_hold_${heldO.orderId}`).create({
      orderId: heldO.orderId, paymentId: heldO.payId, amountPaise: PRICE, reason: 'EVENT_CAPACITY_FULL', eventSlug: slug, attendeeEmail: 'x@test.dev',
      organizerUid: OWNER, registrationId: null, kind: 'settlement_hold', status: 'review', createdAt: new Date(),
    })
    expect(await late(25, later())).toMatchObject({ scanned: 2, alreadySettled: 1, alreadyHeld: 1, gatewayCalls: 0 })
    expect(h.fetchCalls).toEqual([])
    expect(await caseOf(paid.orderId)).toMatchObject({ status: 'resolved', registrationId: `reg-elsewhere-${P}`, strandedState: 'resolved' })
    expect(await caseOf(heldO.orderId)).toMatchObject({ status: 'requires_review', reason: 'held:settlement_hold', strandedState: 'held' })
    expect((await db.doc(`paymentIntents/${heldO.orderId}`).get()).get('status')).toBe('created')     // never settled from here
    expect(await regsOf(slug)).toHaveLength(0)
  }, T)

  it('L5 · a verified capture the gateway no longer shows → Super Admin review; an unreachable gateway → re-scheduled, settled once it answers', async () => {
    const slug = await seedEvent()
    const none = await stranded(slug, 'settlement')
    h.payments.set(none.orderId, [])                                         // the observer saw a capture; the gateway shows none
    const down = await stranded(slug, 'settlement')
    h.fetchThrows.add(down.orderId)
    expect(await late(25, later())).toMatchObject({ gatewayCalls: 2, needsReview: 1, retryLater: 1, recovered: 0 })
    expect(await caseOf(none.orderId)).toMatchObject({ status: 'requires_review', paymentState: 'not_captured', reason: 'late_recovery:no_matching_payment', strandedState: 'review', strandedReviewReason: 'no_matching_payment' })
    expect(await caseOf(down.orderId)).toMatchObject({ status: 'actionable', paymentState: 'captured', reason: 'late_recovery:razorpay_unreachable', strandedState: 'open' })
    expect(await regsOf(slug)).toHaveLength(0)                              // nothing settled on an inconclusive answer
    // back online, 6 h+ later: re-verified and settled — exactly once
    h.fetchThrows.clear()
    expect(await late(25, later() + H7)).toMatchObject({ gatewayCalls: 1, recovered: 1 })
    expect(await regsOf(slug)).toHaveLength(1)
    expect(await late(25, later() + 2 * H7)).toMatchObject({ scanned: 0 })
    expect(await regsOf(slug)).toHaveLength(1)
  }, T)

  it('L6 · the gateway budget bounds a run; the rest stay due and come first next run', async () => {
    const slug = await seedEvent()
    await stranded(slug, 'settlement')
    await stranded(slug, 'settlement')
    expect(await late(1, later())).toMatchObject({ gatewayCalls: 1, recovered: 1, deferredForNextRun: 1 })
    expect(await late(1, later())).toMatchObject({ gatewayCalls: 1, recovered: 1, deferredForNextRun: 0 })
    expect(await regsOf(slug)).toHaveLength(2)
  }, T)

  it('L7 · a transient settlement error, then a gateway outage past 24 h that the SWEEP records over the case: still found, settled once', async () => {
    const slug = await seedEvent()
    const o = await stranded(slug, 'settlement')
    // exactly what the capture sweep writes on every tick of a gateway outage (it rewrites the verdict, not the strand)
    const { upsertReconciliationCase } = await import('@/lib/payments/reconciliationCases')
    const intent = await intentOf(o.orderId)
    for (let i = 0; i < 3; i++) {
      await upsertReconciliationCase({ orderId: o.orderId, organizerUid: OWNER, eventSlug: slug, eventName: intent.eventName, attendeeName: 'Attendee', attendeePhone: '',
        amountPaise: PRICE, currency: 'INR', paymentState: 'unverified', paymentId: null, status: 'requires_review', reason: 'razorpay_unreachable' })
    }
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'requires_review', paymentState: 'unverified', strandedState: 'open', strandedEvidence: 'captured' })
    // after the window, the gateway answers again
    expect(await late(25, later())).toMatchObject({ scanned: 1, gatewayCalls: 1, recovered: 1 })
    const regs = await regsOf(slug)
    expect(regs).toHaveLength(1)
    expect(await ptxOfReg(regs[0].id)).toBe(1)
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'resolved', strandedState: 'resolved' })
    expect(await late(25, later() + H7)).toMatchObject({ scanned: 0 })
    expect(await regsOf(slug)).toHaveLength(1)
    expect(await ptxOfReg(regs[0].id)).toBe(1)
  }, T)

  it('L8 · the organizer Recover button changing the case to requires_review does not hide it: settled once later', async () => {
    const slug = await seedEvent()
    const o = await stranded(slug, 'settlement')
    const { POST: recover } = await import('@/app/api/organizer/payment-issues/[orderId]/recover/route') as unknown as { POST: (r: NextRequest, c: { params: Promise<{ orderId: string }> }) => Promise<Response> }
    const res = await json(await recover(new NextRequest(`http://x/api/organizer/payment-issues/${o.orderId}/recover`, { method: 'POST' }), { params: Promise.resolve({ orderId: o.orderId }) }))
    expect(res.status, JSON.stringify(res.body)).toBe(409)                      // the intent is still 'created': not an orphan
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'requires_review', strandedState: 'open' })
    expect(await regsOf(slug)).toHaveLength(0)
    expect(await late(25, later())).toMatchObject({ gatewayCalls: 1, recovered: 1 })
    expect(await regsOf(slug)).toHaveLength(1)
    expect(await late(25, later() + H7)).toMatchObject({ scanned: 0 })
  }, T)

  it('L9 · an inconclusive gateway answer never settles: authorized-only is re-scheduled, not registered or credited', async () => {
    const slug = await seedEvent()
    const o = await stranded(slug, 'settlement')
    h.payments.set(o.orderId, [{ id: o.payId, order_id: o.orderId, status: 'authorized', amount: PRICE, currency: 'INR' }])
    expect(await late(25, later())).toMatchObject({ gatewayCalls: 1, retryLater: 1, recovered: 0 })
    expect(await regsOf(slug)).toHaveLength(0)
    expect(await holdsOf(o.orderId)).toHaveLength(0)
    expect(await caseOf(o.orderId)).toMatchObject({ strandedState: 'open', strandedNote: 'authorized_not_captured' })
    expect((await db.doc(`paymentIntents/${o.orderId}`).get()).get('status')).toBe('created')
  }, T)

  it('L10 · one failing case is recorded on itself and re-scheduled; the next case in the same run is still recovered', async () => {
    const slug = await seedEvent()
    const bad = await stranded(slug, 'settlement')
    const good = await stranded(slug, 'settlement')
    h.failHoldReadFor = bad.orderId
    const r = await late(25, later())
    expect(r).toMatchObject({ scanned: 2, failures: 1, recovered: 1 })
    expect(await caseOf(bad.orderId)).toMatchObject({ strandedState: 'open', strandedAttempts: 1 })
    expect(String((await caseOf(bad.orderId))?.strandedLastError)).toMatch(/simulated failure reading the hold records/)
    expect(await caseOf(good.orderId)).toMatchObject({ strandedState: 'resolved' })
    // the failure clears: the bad case recovers on a later run
    h.failHoldReadFor = null
    expect(await late(25, later() + H7)).toMatchObject({ recovered: 1, failures: 0 })
    expect(await regsOf(slug)).toHaveLength(2)
  }, T)

  it('L12 · no strand is retried for ever: at the re-check cap an unreachable gateway sends it to Super Admin review', async () => {
    const slug = await seedEvent()
    const o = await stranded(slug, 'settlement')
    await db.doc(`paymentReconciliationCases/${o.orderId}`).update({ strandedChecks: 11 })   // eleven re-checks already spent
    h.fetchThrows.add(o.orderId)
    expect(await late(25, later())).toMatchObject({ gatewayCalls: 1, retryLater: 1, needsReview: 1, recovered: 0 })
    expect(await caseOf(o.orderId)).toMatchObject({ strandedState: 'review', strandedReviewReason: 'retry_exhausted:gateway_unreachable', strandedChecks: 12 })
    expect((await caseOf(o.orderId))?.strandedNextCheckAt).toBeUndefined()
    h.fetchCalls = []
    expect(await late(25, later() + H7)).toMatchObject({ scanned: 0 })
    expect(h.fetchCalls).toEqual([])
    expect(await regsOf(slug)).toHaveLength(0)
  }, T)

  /** What a concurrent resolution leaves on the case (the sweep / recover route after a webhook settled the payment). */
  async function resolveConcurrently(o: { orderId: string; payId: string }, slug: string) {
    const { upsertReconciliationCase } = await import('@/lib/payments/reconciliationCases')
    await db.doc(`paymentIntents/${o.orderId}`).update({ status: 'paid', registrationId: `reg-webhook-${o.orderId}`, paymentId: o.payId })
    await upsertReconciliationCase({ orderId: o.orderId, organizerUid: OWNER, eventSlug: slug, eventName: 'x', attendeeName: 'Attendee', attendeePhone: '',
      amountPaise: PRICE, currency: 'INR', paymentState: 'captured', paymentId: o.payId, status: 'resolved', reason: 'recovered', registrationId: `reg-webhook-${o.orderId}` })
  }

  it('L13 · a webhook resolution lands while the late pass checks the gateway: its older "review" verdict is NOT applied', async () => {
    const slug = await seedEvent()
    const o = await stranded(slug, 'settlement')
    h.payments.set(o.orderId, [])                                            // the late pass would conclude "no matching payment → review"
    h.onFetch = { orderId: o.orderId, run: () => resolveConcurrently(o, slug) }
    const r = await late(25, later())
    expect(r).toMatchObject({ gatewayCalls: 1, superseded: 1 })
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'resolved', reason: 'recovered', registrationId: `reg-webhook-${o.orderId}`, strandedState: 'resolved' })
    expect((await caseOf(o.orderId))?.strandedReviewReason).toBeUndefined()
    expect(await late(25, later() + H7)).toMatchObject({ scanned: 0 })
  }, T)

  it('L14 · a resolution lands while the late pass finds the recovery gate-blocked: the review is NOT written over it', async () => {
    const slug = await seedEvent()
    const o = await stranded(slug, 'settlement')
    await db.doc(`paymentIntents/${o.orderId}`).update({ status: 'registration_failed', failureReason: 'payment_failed:BAD_REQUEST_ERROR:declined' })
    h.gateBlocked = 'EVENT_CANCELLED'
    // the case is resolved mid-check; the intent stays terminal, so this pass still computes "gate_blocked → review"
    h.onFetch = { orderId: o.orderId, run: async () => {
      const { upsertReconciliationCase } = await import('@/lib/payments/reconciliationCases')
      await upsertReconciliationCase({ orderId: o.orderId, organizerUid: OWNER, eventSlug: slug, eventName: 'x', attendeeName: 'Attendee', attendeePhone: '',
        amountPaise: PRICE, currency: 'INR', paymentState: 'captured', paymentId: o.payId, status: 'resolved', reason: 'recovered', registrationId: `reg-elsewhere-${o.orderId}` })
    } }
    const r = await late(25, later())
    expect(r).toMatchObject({ gatewayCalls: 1, gateBlocked: 1, superseded: 1 })
    expect(await caseOf(o.orderId)).toMatchObject({ status: 'resolved', strandedState: 'resolved', registrationId: `reg-elsewhere-${o.orderId}` })
    expect((await caseOf(o.orderId))?.reason).not.toMatch(/gate_blocked/)
    expect(await holdsOf(o.orderId)).toHaveLength(0)
  }, T)

  it('L11 · OWNER DECISION — a recovery blocked by the event gate goes to Super Admin review: visible, no hold/registration/credit, no more gateway calls', async () => {
    const slug = await seedEvent()
    const o = await stranded(slug, 'settlement')
    // the payment.failed trap: the intent was marked failed, a later capture on the same order was never settled
    await db.doc(`paymentIntents/${o.orderId}`).update({ status: 'registration_failed', failureReason: 'payment_failed:BAD_REQUEST_ERROR:declined' })
    h.gateBlocked = 'EVENT_CANCELLED'
    expect(await late(25, later())).toMatchObject({ gatewayCalls: 1, gateBlocked: 1, recovered: 0, held: 0 })
    expect(await caseOf(o.orderId)).toMatchObject({
      status: 'requires_review', reason: 'gate_blocked:EVENT_CANCELLED', paymentId: o.payId, amountPaise: PRICE, eventSlug: slug, organizerUid: OWNER,
      strandedState: 'review', strandedReviewReason: 'gate_blocked:EVENT_CANCELLED',
    })
    expect(await holdsOf(o.orderId)).toHaveLength(0)
    expect(await regsOf(slug)).toHaveLength(0)
    // no more gateway calls for it
    h.fetchCalls = []
    expect(await late(25, later() + H7)).toMatchObject({ scanned: 0, gatewayCalls: 0 })
    expect(h.fetchCalls).toEqual([])
    // visible to the Super Admin review surface…
    const { GET: list } = await import('@/app/api/admin/failed-refunds/route')
    const l = await json(await list(new NextRequest('http://x/api/admin/failed-refunds')))
    expect(l.status).toBe(200)
    expect((l.body.strandedCaptureReviews as Array<Record<string, unknown>>).find(r => r.orderId === o.orderId)).toMatchObject({
      paymentId: o.payId, amountPaise: PRICE, eventSlug: slug, organizerUid: OWNER, reviewReason: 'gate_blocked:EVENT_CANCELLED',
    })
    // …and to Operations health (counts are global on the shared emulator: at least this one)
    const { getOperationsHealth, evaluateAlerts } = await import('@/lib/operations/healthMetrics')
    const health = await getOperationsHealth()
    expect(health.financial.strandedCapturesNeedingReview ?? 0).toBeGreaterThanOrEqual(1)
    expect(health.financial.strandedCapturesGateBlocked ?? 0).toBeGreaterThanOrEqual(1)
    expect(evaluateAlerts(health).some(a => a.id === 'stranded_captures_review' && a.severity === 'critical')).toBe(true)
  }, T)
})
