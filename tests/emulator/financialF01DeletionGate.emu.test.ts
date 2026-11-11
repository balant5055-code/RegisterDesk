// F-01 follow-up — the event-deletion GATE (lib/events/eventDeletionGate.ts): no registration financial obligation
// is created or settled concurrently with a permanent event deletion. REAL Firestore (demo emulator). Real:
// create-order, verify-payment + settleCapturedRegistration (incl. orphaned-capture recovery), the credit and its
// replay, the release job, the restore route, the DELETE route, runEventDeletion and every gate transaction.
// Stubbed: the Razorpay SDK, fee config, rate limits, email, notifications, Sentry, workspace identity, storage.
//
// THE INTERLEAVING PROOFS (G1–G3). `adminDb.runTransaction` is wrapped (the real one runs): a chosen transaction is
// paused AFTER its callback ran — every read done, every write staged — and BEFORE its commit, while the rival
// transaction runs. The rival either commits during the pause (then the paused one must be retried by Firestore
// and must decide again on the new state) or waits for it. Each test asserts the invariant for both outcomes.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const OWNER = `f01g-owner-${P}`
const KEY_SECRET = 'f01g_key_secret'
const PRICE = 50_000
const OLD = () => new Date(Date.now() - 4 * 86_400_000)   // past the default 48 h hold

type Pause = { when: (reads: string[]) => boolean; hits: number; hold: Promise<void> }
const h = vi.hoisted(() => ({
  seq: 0,
  payments: new Map<string, Array<Record<string, unknown>>>(),
  failCreditOnce: false,
  /** Runs once, right after the Nth (1-based) deletion financial check returns. */
  afterGuard: null as null | { call: number; run: () => Promise<void> },
  guardCalls: 0,
  /** The first transaction attempt whose reads match is held between its callback and its commit. */
  pause: null as null | Pause,
}))

vi.mock('@/lib/firebase/admin', async orig => {
  const real = await orig<typeof import('@/lib/firebase/admin')>()
  const db = real.adminDb
  const traced = (tx: FirebaseFirestore.Transaction, reads: string[]) => new Proxy(tx, {
    get(t, k) {
      const v = Reflect.get(t, k, t) as unknown
      if (k === 'get') return (r: { path?: string }, ...rest: unknown[]) => { if (typeof r?.path === 'string') reads.push(r.path); return (v as (...a: unknown[]) => unknown).call(t, r, ...rest) }
      if (k === 'getAll') return (...rs: Array<{ path?: string }>) => { for (const r of rs) if (typeof r?.path === 'string') reads.push(r.path); return (v as (...a: unknown[]) => unknown).apply(t, rs) }
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v
    },
  })
  const adminDb = new Proxy(db, {
    get(t, k) {
      if (k === 'runTransaction') {
        return <R>(fn: (tx: FirebaseFirestore.Transaction) => Promise<R>, opts?: FirebaseFirestore.ReadWriteTransactionOptions) =>
          t.runTransaction(async tx => {
            const reads: string[] = []
            const out = await fn(traced(tx, reads))
            const p = h.pause
            if (p && p.when(reads)) { p.hits++; if (p.hits === 1) await p.hold }
            return out
          }, opts)
      }
      const v = Reflect.get(t, k, t) as unknown
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v
    },
  })
  return { ...real, adminDb }
})
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_f01g', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_f01g_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
      fetchPayments: async (orderId: string) => ({ items: h.payments.get(orderId) ?? [] }),
    },
    payments: {
      fetch: async (id: string) => {
        for (const list of h.payments.values()) { const p = list.find(x => x.id === id); if (p) return p }
        throw new Error('payment not found')
      },
      refund: async () => { throw new Error('no refunds in this suite') },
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
// The pre-transaction gate is stubbed OPEN: it stands for the timing bypass of orphaned-capture recovery (an
// archived event answers REGISTRATION_CLOSED, which recovery lets through). The in-transaction gate is real.
vi.mock('@/lib/registrations/gate', async orig => ({ ...(await orig<typeof import('@/lib/registrations/gate')>()), checkRegistrationGate: async () => ({ allowed: true }) }))
// createRegistration's fire-and-forget side effects (organizer webhook, CRM upsert) stay out of the shared emulator
vi.mock('@/lib/crm/service', async orig => ({ ...(await orig<typeof import('@/lib/crm/service')>()), crmRecordRegistration: () => undefined }))
vi.mock('@/lib/integrations/webhooks', async orig => ({ ...(await orig<typeof import('@/lib/integrations/webhooks')>()), enqueueWebhook: async () => undefined }))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()),
  notifyPaymentReceived: async () => undefined, notifySettlement: async () => undefined,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: `f01g-owner-${process.pid}`, callerUid: `f01g-owner-${process.pid}`, isOwner: true }),
}))
vi.mock('@/lib/settlements/resolveSettlementConfig', async orig => {
  const real = await orig<typeof import('@/lib/settlements/resolveSettlementConfig')>()
  return { ...real, getSettlementConfig: async () => ({ ...(await real.getSettlementConfig()), enabled: true, frozen: false, autoRelease: true }) }
})
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<typeof import('@/features/platform-storage')>()),
  storage: { listEvent: async () => ({ objects: [], nextCursor: null }), delete: async () => undefined },
}))
vi.mock('@/lib/firebase/firestore/platformTransactions', async orig => {
  const real = await orig<typeof import('@/lib/firebase/firestore/platformTransactions')>()
  return {
    ...real,
    recordPlatformTransactionAndCredit: async (...a: Parameters<typeof real.recordPlatformTransactionAndCredit>) => {
      if (h.failCreditOnce) { h.failCreditOnce = false; throw new Error('simulated transient ledger failure') }
      return real.recordPlatformTransactionAndCredit(...a)
    },
  }
})
// the checks themselves are real; this seam only lets a payment land right AFTER the Nth check returns
vi.mock('@/lib/events/eventDeletionFinancialGuard', async orig => {
  const real = await orig<typeof import('@/lib/events/eventDeletionFinancialGuard')>()
  return {
    ...real,
    checkEventDeletionFinancials: async (...a: Parameters<typeof real.checkEventDeletionFinancials>) => {
      const out = await real.checkEventDeletionFinancials(...a)
      h.guardCalls++
      const hook = h.afterGuard
      if (hook && hook.call === h.guardCalls) { h.afterGuard = null; await hook.run() }
      return out
    },
  }
})

const PASS = {
  id: 'p1', name: 'General', type: 'paid', price: PRICE / 100, earlyBirdEnabled: false, unlimited: false, quantity: 200,
  visibility: 'public', status: 'active', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] },
}
const sign = (orderId: string, payId: string) => crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${payId}`).digest('hex')
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 20_000) {
  const end = Date.now() + ms
  while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(20) }
}

describeEmu('F-01 follow-up · the event-deletion gate: no registration money is created or settled concurrently with deletion', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let deleteRoute: (r: NextRequest, c: never) => Promise<Response>
  let restoreRoute: (r: NextRequest, c: never) => Promise<Response>
  let realCredit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let settleCaptured: typeof import('@/lib/payments/settleCapturedRegistration').settleCapturedRegistration
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let G: typeof import('@/lib/events/eventDeletionGate')
  let runEventDeletion: typeof import('@/lib/events/eventDeletion').runEventDeletion
  let createRegistration: typeof import('@/lib/firebase/firestore/registrations').createRegistration
  const slugs: string[] = []
  let n = 0

  async function seedEvent(mode: 'auto' | 'manual', reuse?: string) {
    const slug = reuse ?? `f01g-${P}-${++n}`
    if (!reuse) slugs.push(slug)
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 200,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: `F-01g ${n}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: mode },
    })
    await db.doc(`users/${OWNER}/eventDrafts/${slug}-draft`).set({ lifecycleStatus: 'archived', archivedAt: new Date(), eventDetails: { seo: { urlSlug: slug } } })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
    return slug
  }
  const target = (slug: string) => ({ eventSlug: slug, eventId: `${slug}-draft`, organizerUid: OWNER })
  async function order(slug: string) {
    const k = ++n
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email: `f01g-${k}@test.dev` }, formResponses: {}, idempotencyKey: `f01gk${P}x${k}AAAAAAAAAA`, termsAccepted: true }),
    })))
    expect(o.status, JSON.stringify(o.body)).toBe(200)
    const orderId = o.body.orderId as string
    const payId = `pay_f01g_${P}_${k}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'INR' }])
    return { orderId, payId }
  }
  async function settle(o: { orderId: string; payId: string }, opts: { deferCredit?: boolean } = {}) {
    h.failCreditOnce = !!opts.deferCredit
    const v = await json(await verify(new NextRequest('http://x/api/registrations/verify-payment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ razorpay_order_id: o.orderId, razorpay_payment_id: o.payId, razorpay_signature: sign(o.orderId, o.payId) }),
    })))
    h.failCreditOnce = false
    return { ...o, id: v.body.registrationId as string | undefined, status: v.status }
  }
  /** A captured, settled registration whose credit was deferred: returns the replayable ledger payload. */
  async function deferred(slug: string) {
    const s = await settle(await order(slug), { deferCredit: true })
    expect(s.status).toBe(200)
    const rec = await db.doc(`registrationFinancialReconciliation/${s.id}`).get()
    expect(rec.get('status')).toBe('pending')
    return { ...s, id: s.id as string, ledger: rec.get('ledger') as Parameters<typeof realCredit>[0], credit: rec.get('credit') as Parameters<typeof realCredit>[1] }
  }
  const del = (slug: string) => deleteRoute(new NextRequest(`http://x/api/organizer/events/${slug}-draft`, { method: 'DELETE' }),
    { params: Promise.resolve({ eventId: `${slug}-draft` }) } as never).then(json)
  const restore = (slug: string) => restoreRoute(new NextRequest(`http://x/api/organizer/events/${slug}-draft/restore`, { method: 'POST' }),
    { params: Promise.resolve({ eventId: `${slug}-draft` }) } as never).then(json)
  const exists = async (p: string) => (await db.doc(p).get()).exists
  const ptx = async (id: string) => (await db.doc(`platformTransactions/ptx_${id}`).get()).data() as Record<string, unknown> | undefined
  const gateState = async (slug: string) => (await db.doc(`eventDeletionGates/${slug}`).get()).get('state') as string | undefined
  const hold = async (orderId: string) => (await db.doc(`failedRefunds/settlement_hold_${orderId}`).get()).data()
  const wallet = async () => {
    const d = (await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data() ?? {}
    return { pending: (d.pendingPaise as number) ?? 0, available: (d.availablePaise as number) ?? 0 }
  }
  const releaseAll = async (id: string) => { await db.doc(`platformTransactions/ptx_${id}`).update({ paidAt: OLD() }); await release({ limit: 500 }) }
  /** Open the gate and mark destruction started — exactly the route's sequence, without its checks. */
  async function openGated(slug: string) {
    expect(await G.openDeletionGate(target(slug))).toMatchObject({ ok: true })
    expect(await G.markDeletionDestructionStarted(target(slug))).toBe(true)
  }
  function pauseWhen(when: Pause['when']) {
    let free!: () => void
    const hold = new Promise<void>(r => { free = r })
    h.pause = { when, hits: 0, hold }
    return { free, get hits() { return h.pause?.hits ?? 0 } }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route'))
    ;({ POST: verify } = await import('@/app/api/registrations/verify-payment/route'))
    ;({ DELETE: deleteRoute } = await import('@/app/api/organizer/events/[eventId]/route') as never)
    ;({ POST: restoreRoute } = await import('@/app/api/organizer/events/[eventId]/restore/route') as never)
    realCredit = (await vi.importActual<typeof import('@/lib/firebase/firestore/platformTransactions')>('@/lib/firebase/firestore/platformTransactions')).recordPlatformTransactionAndCredit
    ;({ settleCapturedRegistration: settleCaptured } = await import('@/lib/payments/settleCapturedRegistration'))
    ;({ releaseEligibleFunds: release } = await import('@/lib/settlements/releaseFunds'))
    G = await import('@/lib/events/eventDeletionGate')
    ;({ runEventDeletion } = await import('@/lib/events/eventDeletion'))
    ;({ createRegistration } = await import('@/lib/firebase/firestore/registrations'))
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)
  beforeEach(() => { h.failCreditOnce = false; h.afterGuard = null; h.pause = null; h.guardCalls = 0 })
  afterAll(async () => {
    h.pause = null
    for (const slug of slugs) {
      for (const [col, f] of [['registrations', 'eventSlug'], ['paymentIntents', 'eventSlug'], ['paymentIntentClaims', 'eventSlug'], ['failedRefunds', 'eventSlug'],
        ['registrationClaims', 'eventSlug'], ['ticketCodeClaims', 'eventSlug'], ['organizerDailyStats', 'eventSlug']] as const) {
        const qs = await db.collection(col).where(f, '==', slug).get().catch(() => null)
        for (const d of qs?.docs ?? []) await d.ref.delete()
      }
      await db.recursiveDelete(db.doc(`registrationCounters/${slug}`)).catch(() => null)
      await db.recursiveDelete(db.doc(`events/${slug}`)).catch(() => null)
      await db.doc(`eventDeletionGates/${slug}`).delete().catch(() => null)
    }
    for (const col of ['platformTransactions', 'registrationFinancialReconciliation', 'settlementReleases', 'settlementReleaseAttempts', 'adminAuditLogs', 'organizerDailyStats', 'registrations', 'failedRefunds']) {
      const qs = await db.collection(col).where('organizerUid', '==', OWNER).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    await db.recursiveDelete(db.doc(`users/${OWNER}`)).catch(() => null)
    await db.doc(`organizerRevenueWallets/${OWNER}`).delete().catch(() => null)
  }, T)

  // ═══ G · the interleavings, forced inside the real transactions ═══════════════════════════════════
  it('G1 · settlement paused between its gate read and its commit while the gate opens ⇒ never a registration committed past an open gate', async () => {
    const slug = await seedEvent('auto')
    const o = await order(slug)
    const p = pauseWhen(reads => reads.includes(`paymentIntents/${o.orderId}`) && reads.includes(`eventDeletionGates/${slug}`) && reads.includes(`events/${slug}`))
    const settling = settle(o)
    await until(() => p.hits >= 1)                                        // read the (absent) gate; writes staged
    let gateAt = 0
    const opening = G.openDeletionGate(target(slug)).then(r => { gateAt = Date.now(); return r })
    await sleep(1500)
    const freedAt = Date.now()
    p.free()
    const [s, g] = await Promise.all([settling, opening])
    expect(g).toMatchObject({ ok: true })
    const registered = !!s.id && await exists(`registrations/${s.id}`)
    // THE PROOF: the gate committed while the settlement held a stale "no gate" read ⇒ that settlement can NOT
    // have committed; Firestore rejected its commit, re-ran it (a second callback), and it saw the gate.
    if (gateAt && gateAt < freedAt) {
      expect(registered, 'a registration committed past an open gate').toBe(false)
      expect(p.hits, 'settlement re-ran').toBeGreaterThanOrEqual(2)
    }
    if (registered) {
      // it committed BEFORE the gate (the gate waited for it): the deletion's listing will see it
      expect(await ptx(s.id as string)).toMatchObject({ releaseStatus: 'pending' })
    } else {
      expect(await hold(o.orderId)).toMatchObject({ reason: 'EVENT_DELETION_IN_PROGRESS', status: 'review', amountPaise: PRICE })
      expect((await db.doc(`paymentIntents/${o.orderId}`).get()).get('status')).toBe('registration_failed')
    }
    process.stderr.write(`[G1] gate ${gateAt && gateAt < freedAt ? 'committed DURING' : 'waited for'} the paused settlement; settlement attempts=${p.hits}; registered=${registered}\n`)
    expect(await gateState(slug)).toBe('in_progress')
  }, T)

  it('G2 · credit paused before its commit while the verified page deletes ⇒ never a ledger row for a registration the deletion removed', async () => {
    const slug = await seedEvent('auto')
    const r = await deferred(slug)
    // refunded with unproven evidence ⇒ owes no row (the page may delete it) but F-02 credits it HELD (a write)
    await db.doc(`registrations/${r.id}`).update({ paymentStatus: 'refunded' })
    await db.doc(`registrationFinancialReconciliation/${r.id}`).delete()
    await openGated(slug)
    const p = pauseWhen(reads => reads.includes(`platformTransactions/ptx_${r.id}`) && reads.includes(`eventDeletionGates/${slug}`) && reads.includes(`registrations/${r.id}`) && reads.some(x => x.startsWith('paymentIntents/')))
    const crediting = realCredit(r.ledger, r.credit).then(v => ({ ok: true as const, v }), (e: Error) => ({ ok: false as const, e }))
    await until(() => p.hits >= 1)
    let pageAt = 0
    const paging = G.deleteVerifiedRegistrationPage(target(slug)).then(v => { pageAt = Date.now(); return v })
    await sleep(1500)
    const freedAt = Date.now()
    p.free()
    const [c, page] = await Promise.all([crediting, paging])
    const regLeft = await exists(`registrations/${r.id}`)
    const row = await ptx(r.id)
    // THE PROOF: the page deleted the registration while the credit held a stale "registration exists" read ⇒
    // the credit can NOT have committed; it re-ran, found the registration gone, and the gate refused it.
    if (pageAt && pageAt < freedAt) {
      expect(page).toMatchObject({ deleted: 1 })
      expect(p.hits, 'credit re-ran').toBeGreaterThanOrEqual(2)
    }
    if ('deleted' in page) {
      expect(regLeft).toBe(false)
      expect(c.ok).toBe(false)
      expect(!c.ok && c.e.name).toBe('EventDeletionCreditRefusedError')
      expect(row).toBeUndefined()
    } else {
      // the credit committed first (held); the page saw that row and deleted nothing
      expect(c).toMatchObject({ ok: true, v: { created: true, held: true } })
      expect(page).toMatchObject({ blocked: [{ code: 'UNRELEASED_REGISTRATION_SETTLEMENTS', count: 1 }] })
      expect(regLeft).toBe(true)
      expect(row).toMatchObject({ releaseStatus: 'held' })
    }
    process.stderr.write(`[G2] page ${pageAt && pageAt < freedAt ? 'committed DURING' : 'waited for'} the paused credit; credit attempts=${p.hits}; outcome=${'deleted' in page ? 'deleted, credit refused' : 'credited, page blocked'}\n`)
    expect(regLeft || row === undefined, 'a ledger row outlived its registration').toBe(true)
  }, T)

  it('G3 · verified page paused before its commit while the credit runs ⇒ the same invariant from the other side', async () => {
    const slug = await seedEvent('auto')
    const r = await deferred(slug)
    await db.doc(`registrations/${r.id}`).update({ paymentStatus: 'refunded' })
    await db.doc(`registrationFinancialReconciliation/${r.id}`).delete()
    await openGated(slug)
    const p = pauseWhen(reads => reads.includes(`eventDeletionGates/${slug}`) && reads.includes(`registrations/${r.id}`) && !reads.some(x => x.startsWith('paymentIntents/')))
    const paging = G.deleteVerifiedRegistrationPage(target(slug))
    await until(() => p.hits >= 1)
    let creditAt = 0
    const crediting = realCredit(r.ledger, r.credit).then(v => { creditAt = Date.now(); return { ok: true as const, v } }, (e: Error) => { creditAt = Date.now(); return { ok: false as const, e } })
    await sleep(1500)
    const freedAt = Date.now()
    p.free()
    const [page, c] = await Promise.all([paging, crediting])
    const regLeft = await exists(`registrations/${r.id}`)
    const row = await ptx(r.id)
    // THE PROOF: the credit committed while the page held a stale "no ledger row" read ⇒ the page can NOT have
    // deleted; it re-ran, saw the held row, and deleted nothing.
    if (creditAt && creditAt < freedAt && c.ok) {
      expect(page, 'a registration was deleted past its new ledger row').toMatchObject({ blocked: [{ code: 'UNRELEASED_REGISTRATION_SETTLEMENTS', count: 1 }] })
      expect(p.hits, 'page re-ran').toBeGreaterThanOrEqual(2)
    }
    if ('deleted' in page) {
      expect(regLeft).toBe(false)
      expect(c.ok).toBe(false)
      expect(!c.ok && c.e.name).toBe('EventDeletionCreditRefusedError')
      expect(row).toBeUndefined()
    } else {
      expect(c).toMatchObject({ ok: true, v: { created: true, held: true } })
      expect(regLeft).toBe(true)
      expect(row).toMatchObject({ releaseStatus: 'held' })
    }
    process.stderr.write(`[G3] credit ${creditAt && creditAt < freedAt ? 'committed DURING' : 'waited for'} the paused page; page attempts=${p.hits}; outcome=${'deleted' in page ? 'deleted, credit refused' : 'credited, page blocked'}\n`)
    expect(regLeft || row === undefined, 'a ledger row outlived its registration').toBe(true)
  }, T)

  // ═══ H · captured payments refused by the gate are durably parked ═══════════════════════════════════
  it('H1 · a payment captured after the gated re-check: refused, parked for review (not refunded); the deletion completes', async () => {
    const slug = await seedEvent('auto')
    const o = await order(slug)
    let s!: Awaited<ReturnType<typeof settle>>
    h.afterGuard = { call: 2, run: async () => { s = await settle(o) } }   // call 1 = pre-check, 2 = under the gate
    const w0 = await wallet()
    const res = await del(slug)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(s.id).toBeUndefined()
    expect(await hold(o.orderId)).toMatchObject({ kind: 'settlement_hold', reason: 'EVENT_DELETION_IN_PROGRESS', status: 'review', amountPaise: PRICE, paymentId: o.payId })
    expect((await db.doc(`paymentIntents/${o.orderId}`).get()).data()).toMatchObject({ status: 'registration_failed' })
    expect((await db.collection('registrations').where('eventSlug', '==', slug).get()).size).toBe(0)
    expect((await db.collection('platformTransactions').where('entityId', '==', slug).get()).size).toBe(0)
    expect(await wallet()).toEqual(w0)
    expect(await gateState(slug)).toBe('completed')
    // the intent and the hold are retained (the deletion never touches them): the review can still act on it
    expect(await exists(`paymentIntents/${o.orderId}`)).toBe(true)
  }, T)

  it('H2 · orphaned-capture RECOVERY (which bypasses the timing gate) is refused in the transaction while the gate is open', async () => {
    const slug = await seedEvent('auto')
    const o = await order(slug)
    await openGated(slug)
    const snap = await db.doc(`paymentIntents/${o.orderId}`).get()
    const intent = { ...snap.data(), orderId: o.orderId } as Parameters<typeof settleCaptured>[0]['intent']
    const out = await settleCaptured({ orderId: o.orderId, paymentId: o.payId, intent, source: 'sweep', recovery: { verifiedCapturedPaymentId: o.payId } })
    expect(out).toEqual({ kind: 'held', reason: 'EVENT_DELETION_IN_PROGRESS' })
    expect(await hold(o.orderId)).toMatchObject({ reason: 'EVENT_DELETION_IN_PROGRESS', status: 'review' })
    expect((await db.collection('registrations').where('eventSlug', '==', slug).get()).size).toBe(0)
    // a replay of the same capture changes nothing (terminal intent + one hold)
    const fresh = { ...(await db.doc(`paymentIntents/${o.orderId}`).get()).data(), orderId: o.orderId } as typeof intent
    expect(await settleCaptured({ orderId: o.orderId, paymentId: o.payId, intent: fresh, source: 'webhook' })).toEqual({ kind: 'deferred', reason: 'intent_terminal' })
  }, T)

  it('H3 · a deferred credit replayed AFTER the deletion completed is refused — even with an "auto" intent (formerly releasable)', async () => {
    const slug = await seedEvent('auto')
    const r = await deferred(slug)
    // the residual edge: a registration removed OUTSIDE the deletion (and its record lost) — nothing blocks
    await db.doc(`registrations/${r.id}`).delete()
    await db.doc(`registrationFinancialReconciliation/${r.id}`).delete()
    const res = await del(slug)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(await gateState(slug)).toBe('completed')
    const w0 = await wallet()
    await expect(realCredit(r.ledger, r.credit)).rejects.toMatchObject({ name: 'EventDeletionCreditRefusedError' })
    expect(await ptx(r.id)).toBeUndefined()
    expect(await wallet()).toEqual(w0)
    // through the settlement's own post-commit path: the throw is recorded as a pending reconciliation (durable)
    const { recordRegistrationFinancialReconciliation } = await import('@/lib/payments/registrationReconciliation')
    try { await realCredit(r.ledger, r.credit) } catch (e) {
      await recordRegistrationFinancialReconciliation({ registrationId: r.id, orderId: r.orderId, paymentId: r.payId, ledger: r.ledger, credit: r.credit, error: (e as Error).message })
    }
    const rec = await db.doc(`registrationFinancialReconciliation/${r.id}`).get()
    expect(rec.data()).toMatchObject({ status: 'pending', orderId: r.orderId, paymentId: r.payId })
    expect(String(rec.get('lastError'))).toMatch(/^event_deletion_gate:/)
  }, T)

  // ═══ I · interrupted deletion, retry and recovery ═══════════════════════════════════════════════════
  it('I1 · a paid registration whose credit never landed (hard-kill gap): the verified page refuses it; the gate HOLDS; retry completes after release', async () => {
    const slug = await seedEvent('auto')
    const r = await deferred(slug)
    await db.doc(`registrationFinancialReconciliation/${r.id}`).delete()   // the record write itself was lost
    const first = await del(slug)
    expect(first.status, JSON.stringify(first.body)).toBe(409)
    expect(first.body.code).toBe('FINANCIAL_OBLIGATIONS_OPEN')
    expect((first.body.blockers as Array<{ code: string }>).map(b => b.code)).toEqual(['PENDING_REGISTRATION_CREDITS'])
    expect(await exists(`registrations/${r.id}`)).toBe(true)
    expect(await exists(`events/${slug}`)).toBe(true)
    // destruction had started: the gate stays open (never reopened for sales)
    const gate = (await db.doc(`eventDeletionGates/${slug}`).get()).data()
    expect(gate).toMatchObject({ state: 'in_progress', eventId: `${slug}-draft`, organizerUid: OWNER })
    expect(gate?.destructionStartedAt).toBeDefined()
    // …so in this interrupted state: no new sale settles, the event cannot be restored
    const o2 = await order(slug)
    expect((await settle(o2)).id).toBeUndefined()
    expect(await hold(o2.orderId)).toMatchObject({ reason: 'EVENT_DELETION_IN_PROGRESS' })
    expect(await restore(slug)).toMatchObject({ status: 409, body: { success: false } })
    // …but the existing registration's credit is still applied (it exists), and money settles normally
    expect(await realCredit(r.ledger, r.credit)).toEqual({ created: true })
    const blocked = await del(slug)
    expect(blocked.status).toBe(409)
    expect((blocked.body.blockers as Array<{ code: string }>).map(b => b.code)).toEqual(['UNRELEASED_REGISTRATION_SETTLEMENTS'])
    await releaseAll(r.id)
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'released' })
    const done = await del(slug)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(await gateState(slug)).toBe('completed')
    for (const p of [`registrations/${r.id}`, `events/${slug}`, `users/${OWNER}/eventDrafts/${slug}-draft`]) expect(await exists(p), p).toBe(false)
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'released' })   // the ledger is retained
  }, T)

  it('I2 · interrupted after the registrations were deleted (budget exhausted): the gate holds; late credits are refused; the retry finishes', async () => {
    const slug = await seedEvent('auto')
    const free = `f01g-free-${P}-${n}`
    await db.doc(`registrations/${free}`).set({ id: free, eventSlug: slug, organizerUid: OWNER, passId: 'p1', status: 'confirmed', paymentStatus: 'not_required', amount: 0 })
    await openGated(slug)
    const partial = await runEventDeletion(target(slug), 2)   // the run dies early
    expect(partial.finished).toBe(false)
    expect(await exists(`registrations/${free}`)).toBe(false)
    expect(await exists(`events/${slug}`)).toBe(true)
    expect(await gateState(slug)).toBe('in_progress')
    // a credit for a registration of this event that the deletion removed is refused while interrupted
    const fake = { id: `ptx_${free}`, sourceType: 'registration', sourceId: free, entityId: slug, organizerUid: OWNER,
      grossAmountPaise: PRICE, netSettlementPaise: PRICE - 2000, gatewayOrderId: 'order_missing', gatewayPaymentId: 'pay_missing' } as unknown as Parameters<typeof realCredit>[0]
    await expect(realCredit(fake, { organizerUid: OWNER, grossAmountPaise: PRICE, feesTotalPaise: 2000, netSettlementPaise: PRICE - 2000 }))
      .rejects.toMatchObject({ name: 'EventDeletionCreditRefusedError' })
    expect(await ptx(free)).toBeUndefined()
    // the organizer's retry resumes the SAME gate (attempt count grows) and finishes
    const res = await del(slug)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect((await db.doc(`eventDeletionGates/${slug}`).get()).data()).toMatchObject({ state: 'completed', attempts: 2 })
    expect(await exists(`events/${slug}`)).toBe(false)
  }, T)

  it('I3 · a refused pre-destruction check closes the gate ("aborted"): sales and restore work again; nothing was deleted', async () => {
    const slug = await seedEvent('auto')
    let r!: Awaited<ReturnType<typeof settle>>
    h.afterGuard = { call: 1, run: async () => { r = await settle(await order(slug)) } }   // after the pre-check, before the gate
    const res = await del(slug)
    expect(res.status).toBe(409)
    expect(await gateState(slug)).toBe('aborted')
    expect(await exists(`registrations/${r.id}`)).toBe(true)
    const again = await settle(await order(slug))
    expect(again.status).toBe(200)
    expect(await exists(`registrations/${again.id}`)).toBe(true)
  }, T)

  it('I4 · two deletions at once: both resume the one gate; the event ends deleted exactly once, the gate completed', async () => {
    const slug = await seedEvent('auto')
    const [a, b] = await Promise.all([del(slug), del(slug)])
    expect([a.status, b.status], JSON.stringify([a, b])).toContain(200)
    for (const x of [a, b]) expect([200, 409, 500]).toContain(x.status)
    expect(await exists(`events/${slug}`)).toBe(false)
    expect(await gateState(slug)).toBe('completed')
    expect(await del(slug)).toMatchObject({ status: 200, body: { alreadyDeleted: true } })
  }, T)

  it('I5 · the slug reused by a later event after a completed deletion: its sales and credits are NOT refused', async () => {
    const slug = await seedEvent('auto')
    expect((await del(slug)).status).toBe(200)
    expect(await gateState(slug)).toBe('completed')
    await seedEvent('auto', slug)
    const s = await settle(await order(slug))
    expect(s.status, JSON.stringify(s)).toBe(200)
    expect(await ptx(s.id as string)).toMatchObject({ releaseStatus: 'pending', status: 'completed' })
  }, T)
  // ═══ J · every OTHER registration-creation path (createRegistration): free online, manual approval, walk-in,
  //        complimentary, import — the same in-transaction gate as settlement ══════════════════════════════
  type RegInput = Parameters<typeof createRegistration>[0]
  const regInput = (slug: string, k: string, o: Partial<RegInput> = {}): RegInput => ({
    eventSlug: slug, passId: 'p1', passName: 'General', passCapacity: 200, eventName: 'F-01g', organizerUid: OWNER,
    attendee: { name: 'Walk In', email: `f01g-j-${P}-${k}@test.dev` }, approvalMode: 'auto', ...o,
  })
  const SHAPES: Array<[string, Partial<RegInput>]> = [
    ['online free',         { registrationSource: 'online', paymentStatusOverride: 'not_required', amountPaise: 0 }],
    ['manual approval',     { registrationSource: 'online', approvalMode: 'manual', paymentStatusOverride: 'not_required', amountPaise: 0 }],
    ['walk-in cash',        { registrationSource: 'walkin', paymentMethod: 'cash', amountPaise: PRICE, paymentStatusOverride: 'paid', referenceNumber: 'CASH-1' }],
    ['walk-in complimentary', { registrationSource: 'walkin', paymentMethod: 'complimentary', amountPaise: 0, paymentStatusOverride: 'not_required' }],
    ['import',              { registrationSource: 'walkin', amountPaise: 0, paymentStatusOverride: 'not_required', idempotencyKey: `imp_${P}`, limitPerEmail: true }],
  ]
  const regsOf = async (slug: string) => (await db.collection('registrations').where('eventSlug', '==', slug).get()).docs
  const attempt = (i: RegInput) => createRegistration(i).then(v => ({ ok: true as const, v }), (e: Error) => ({ ok: false as const, e }))

  it('J1 · every createRegistration shape is refused while the gate is open (nothing written); after an aborted deletion the same inputs register normally', async () => {
    const slug = await seedEvent('auto')
    expect(await G.openDeletionGate(target(slug))).toMatchObject({ ok: true })        // opened, destruction not started
    for (const [name, o] of SHAPES) {
      const r = await attempt(regInput(slug, `a-${name.replace(/\W/g, '')}`, { ...o, idempotencyKey: o.idempotencyKey ? `${o.idempotencyKey}_a${name.length}` : undefined }))
      expect(r.ok, name).toBe(false)
      expect(!r.ok && r.e.name, name).toBe('EventDeletionInProgressError')
    }
    expect(await regsOf(slug)).toHaveLength(0)
    expect((await db.doc(`registrationCounters/${slug}`).get()).get('totalCount')).toBe(0)
    expect((await db.collection('registrationClaims').where('eventSlug', '==', slug).get()).size).toBe(0)
    // the deletion is refused before destruction ⇒ the gate is abandoned ⇒ normal behaviour, every shape
    expect(await G.abandonUnstartedDeletionGate(target(slug))).toBe(true)
    expect(await gateState(slug)).toBe('aborted')
    for (const [name, o] of SHAPES) {
      const r = await attempt(regInput(slug, `b-${name.replace(/\W/g, '')}`, o))
      expect(r.ok, `${name}: ${!r.ok ? r.e.message : ''}`).toBe(true)
    }
    const regs = await regsOf(slug)
    expect(regs).toHaveLength(SHAPES.length)
    expect(regs.map(d => d.get('status')).sort()).toEqual(['confirmed', 'confirmed', 'confirmed', 'confirmed', 'pending'])
  }, T)

  it('J2 · a free registration paused between its gate read and its commit while the gate opens ⇒ never committed past an open gate', async () => {
    const slug = await seedEvent('auto')
    const p = pauseWhen(reads => reads.includes(`eventDeletionGates/${slug}`) && reads.includes(`events/${slug}`) && reads.some(x => x.startsWith('ticketCodeClaims/')))
    const creating = attempt(regInput(slug, 'race', SHAPES[0][1]))
    await until(() => p.hits >= 1)                                        // read the (absent) gate; writes staged
    let gateAt = 0
    const opening = G.openDeletionGate(target(slug)).then(r => { gateAt = Date.now(); return r })
    await sleep(1500)
    const freedAt = Date.now()
    p.free()
    const [c, g] = await Promise.all([creating, opening])
    expect(g).toMatchObject({ ok: true })
    const registered = c.ok && await exists(`registrations/${c.v.registrationId}`)
    if (gateAt && gateAt < freedAt) {
      expect(registered, 'a registration committed past an open gate').toBe(false)
      expect(p.hits, 'createRegistration re-ran').toBeGreaterThanOrEqual(2)
    }
    if (!registered) expect(!c.ok && c.e.name).toBe('EventDeletionInProgressError')
    process.stderr.write(`[J2] gate ${gateAt && gateAt < freedAt ? 'committed DURING' : 'waited for'} the paused registration; attempts=${p.hits}; registered=${registered}\n`)
    // either way the deletion then completes with NO registration left behind
    expect(await G.markDeletionDestructionStarted(target(slug))).toBe(true)
    expect(await runEventDeletion(target(slug))).toMatchObject({ finished: true })
    expect(await regsOf(slug)).toHaveLength(0)
    expect(await gateState(slug)).toBe('completed')
  }, T)

  it('J3 · after the registration pages were processed and before the anchors: no path can add a registration', async () => {
    const slug = await seedEvent('auto')
    const before = await attempt(regInput(slug, 'pre', SHAPES[0][1]))      // an ordinary free registration first
    expect(before.ok).toBe(true)
    await openGated(slug)
    const late: Array<{ name: string; r: Awaited<ReturnType<typeof attempt>> }> = []
    const out = await runEventDeletion(target(slug), undefined, undefined, {
      // runs at the anchor step: every registration page is done, the anchors are next
      beforeAnchor: async () => {
        expect(await regsOf(slug)).toHaveLength(0)
        for (const [name, o] of SHAPES) late.push({ name, r: await attempt(regInput(slug, `late-${name.replace(/\W/g, '')}`, o)) })
        const s = await settle(await order(slug).catch(() => ({ orderId: '', payId: '' })))   // and a paid one, if an order can still be made
        late.push({ name: 'paid settlement', r: s.id ? { ok: true, v: { registrationId: s.id, ticketCode: '' } } : { ok: false, e: new Error(String(s.status)) } })
        return null
      },
    })
    expect(out, JSON.stringify(out.summary)).toMatchObject({ finished: true })
    for (const { name, r } of late) {
      expect(r.ok, name).toBe(false)
      if (name !== 'paid settlement') expect(!r.ok && r.e.name, name).toBe('EventDeletionInProgressError')
    }
    expect(await regsOf(slug)).toHaveLength(0)
    expect(await exists(`events/${slug}`)).toBe(false)
    expect(await gateState(slug)).toBe('completed')
  }, T)

  it('J4 · a reused slug after a COMPLETED deletion registers normally on every path', async () => {
    const slug = await seedEvent('auto')
    await openGated(slug)
    expect(await runEventDeletion(target(slug))).toMatchObject({ finished: true })
    expect(await gateState(slug)).toBe('completed')
    await seedEvent('auto', slug)
    for (const [name, o] of SHAPES) {
      const r = await attempt(regInput(slug, `reuse-${name.replace(/\W/g, '')}`, { ...o, idempotencyKey: o.idempotencyKey ? `${o.idempotencyKey}_reuse` : undefined }))
      expect(r.ok, `${name}: ${!r.ok ? r.e.message : ''}`).toBe(true)
    }
    expect(await regsOf(slug)).toHaveLength(SHAPES.length)
  }, T)
})
