// F-01 follow-up — a registration settlement whose registration is MISSING never becomes withdrawable without
// evidence (only an intent proving approvalMode 'auto' keeps it ordinary), and an event cannot be permanently
// deleted while registration money is unsettled. REAL Firestore (demo emulator). Real: create-order, verify-payment
// (the one settlement), the credit + its replay, the release job and BOTH release routes (scheduled cron, Super
// Admin manual), the refund-hold lift, the event DELETE route and runEventDeletion. Stubbed: the Razorpay SDK,
// fee config, rate limits, email, notifications, Sentry, admin + workspace identity, cron auth, object storage.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const OWNER = `f01i-owner-${P}`
const KEY_SECRET = 'f01i_key_secret'
const PRICE = 50_000
const OLD = () => new Date(Date.now() - 4 * 86_400_000)   // past the default 48 h hold

const h = vi.hoisted(() => ({
  seq: 0,
  payments: new Map<string, Array<Record<string, unknown>>>(),
  refunds: new Map<string, Array<Record<string, unknown>>>(),
  failCreditOnce: false,
  /** Runs once, right after the NEXT deletion financial check returns (a payment / credit landing in the window). */
  afterGuard: null as null | (() => Promise<void>),
  guardCalls: 0,
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_f01i', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_f01i_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
      fetchPayments: async (orderId: string) => ({ items: h.payments.get(orderId) ?? [] }),
    },
    payments: {
      fetch: async (id: string) => {
        for (const list of h.payments.values()) { const p = list.find(x => x.id === id); if (p) return p }
        throw new Error('payment not found')
      },
      refund: async () => { throw new Error('no refunds in this suite') },
      fetchMultipleRefund: async (paymentId: string) => ({ entity: 'collection', count: (h.refunds.get(paymentId) ?? []).length, items: h.refunds.get(paymentId) ?? [] }),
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
vi.mock('@/lib/registrations/gate', async orig => ({ ...(await orig<typeof import('@/lib/registrations/gate')>()), checkRegistrationGate: async () => ({ allowed: true }) }))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()),
  notifyPaymentReceived: async () => undefined, notifySettlement: async () => undefined,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async (hd: string | null) => (hd === 'Bearer super' ? `f01i-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hd: string | null) => (hd === 'Bearer super' ? `f01i-super-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: `f01i-owner-${process.pid}`, callerUid: `f01i-owner-${process.pid}`, isOwner: true }),
}))
vi.mock('@/lib/cron/auth', async orig => ({ ...(await orig<typeof import('@/lib/cron/auth')>()), isAuthorizedCron: () => true }))
// the scheduled release must actually run in this suite whatever the shared emulator's config says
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
// the deletion gate itself is real; this seam only lets a payment / credit land right AFTER a check returns
vi.mock('@/lib/events/eventDeletionFinancialGuard', async orig => {
  const real = await orig<typeof import('@/lib/events/eventDeletionFinancialGuard')>()
  return {
    ...real,
    checkEventDeletionFinancials: async (...a: Parameters<typeof real.checkEventDeletionFinancials>) => {
      const out = await real.checkEventDeletionFinancials(...a)
      h.guardCalls++
      const hook = h.afterGuard
      if (hook) { h.afterGuard = null; await hook() }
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

describeEmu('F-01 follow-up · missing registrations are integrity-held; event deletion waits for settled money', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FieldValue: typeof import('firebase-admin/firestore').FieldValue
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let deleteRoute: (r: NextRequest, c: never) => Promise<Response>
  let cronRelease: (r: NextRequest) => Promise<Response>
  let manualRelease: (r: NextRequest) => Promise<Response>
  let realCredit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let approve: typeof import('@/lib/firebase/firestore/registrations').approveRegistration
  let resolveHold: typeof import('@/lib/settlements/refundHoldReview').resolveRefundHold
  // an out-of-band / legacy deletion: the ungated engine, reachable only from tests (lib/events/eventDeletion.ts)
  let runEventDeletion: typeof import('@/lib/events/eventDeletion').runUngatedEventDeletionForTests
  let readBucketLedger: typeof import('@/lib/reconciliation/walletBuckets').readBucketLedger
  const slugs: string[] = []
  let n = 0

  async function seedEvent(mode: 'auto' | 'manual') {
    const slug = `f01i-${P}-${++n}`
    slugs.push(slug)
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 200,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes: [PASS], advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name: `F-01i ${n}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: mode },
    })
    // the organizer's draft, ARCHIVED — what the DELETE route requires (it never trusts the client)
    await db.doc(`users/${OWNER}/eventDrafts/${slug}-draft`).set({ lifecycleStatus: 'archived', archivedAt: new Date(), eventDetails: { seo: { urlSlug: slug } } })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
    return slug
  }
  /** An order whose payment is captured at the gateway (not yet verified / settled). */
  async function order(slug: string) {
    const k = ++n
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, passId: 'p1', attendee: { name: 'Attendee', email: `f01i-${k}@test.dev` }, formResponses: {}, idempotencyKey: `f01ik${P}x${k}AAAAAAAAAA`, termsAccepted: true }),
    })))
    expect(o.status, JSON.stringify(o.body)).toBe(200)
    const orderId = o.body.orderId as string
    const payId = `pay_f01i_${P}_${k}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount: PRICE, currency: 'INR' }])
    return { orderId, payId }
  }
  /** Settle a captured order; `strict: false` returns the verify outcome instead of asserting it (deletion races). */
  async function settle(o: { orderId: string; payId: string }, opts: { deferCredit?: boolean; strict?: boolean } = {}) {
    h.failCreditOnce = !!opts.deferCredit
    const v = await json(await verify(new NextRequest('http://x/api/registrations/verify-payment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ razorpay_order_id: o.orderId, razorpay_payment_id: o.payId, razorpay_signature: sign(o.orderId, o.payId) }),
    })))
    h.failCreditOnce = false
    if (opts.strict !== false) expect(v.status, JSON.stringify(v.body)).toBe(200)
    return { ...o, id: v.body.registrationId as string, status: v.status }
  }
  const paid = async (slug: string, opts: { deferCredit?: boolean } = {}) => settle(await order(slug), opts)
  async function replay(registrationId: string) {
    const recs = (await db.collection('registrationFinancialReconciliation').where('registrationId', '==', registrationId).get()).docs
    expect(recs.length).toBe(1)
    const d = recs[0].data() as { ledger: Parameters<typeof realCredit>[0]; credit: Parameters<typeof realCredit>[1] }
    return realCredit(d.ledger, d.credit)
  }
  const del = (slug: string) => deleteRoute(new NextRequest(`http://x/api/organizer/events/${slug}-draft`, { method: 'DELETE' }),
    { params: Promise.resolve({ eventId: `${slug}-draft` }) } as never).then(json)
  const wallet = async () => {
    const d = (await db.doc(`organizerRevenueWallets/${OWNER}`).get()).data() ?? {}
    return { pending: (d.pendingPaise as number) ?? 0, available: (d.availablePaise as number) ?? 0 }
  }
  const ptx = async (id: string) => (await db.doc(`platformTransactions/ptx_${id}`).get()).data() as Record<string, unknown> | undefined
  const releasesOf = async (id: string) => (await db.collection('settlementReleases').where('transactionId', '==', `ptx_${id}`).get()).size
  const backdate = (id: string) => db.doc(`platformTransactions/ptx_${id}`).update({ paidAt: OLD() })
  /** As a pre-F-01 credit wrote it: 'pending', no approval marker. */
  const makeLegacy = (id: string) => db.doc(`platformTransactions/ptx_${id}`).update({ releaseStatus: 'pending', approvalHold: FieldValue.delete(), paidAt: OLD() })
  const dropRegistration = (id: string) => db.doc(`registrations/${id}`).delete()
  const run = () => release({ limit: 500 })
  const exists = async (p: string) => (await db.doc(p).get()).exists

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ FieldValue } = await import('firebase-admin/firestore'))
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route'))
    ;({ POST: verify } = await import('@/app/api/registrations/verify-payment/route'))
    ;({ DELETE: deleteRoute } = await import('@/app/api/organizer/events/[eventId]/route') as never)
    ;({ GET: cronRelease } = await import('@/app/api/cron/release-funds/route'))
    ;({ POST: manualRelease } = await import('@/app/api/admin/finance/release-funds/route'))
    realCredit = (await vi.importActual<typeof import('@/lib/firebase/firestore/platformTransactions')>('@/lib/firebase/firestore/platformTransactions')).recordPlatformTransactionAndCredit
    ;({ releaseEligibleFunds: release } = await import('@/lib/settlements/releaseFunds'))
    ;({ approveRegistration: approve } = await import('@/lib/firebase/firestore/registrations'))
    ;({ resolveRefundHold: resolveHold } = await import('@/lib/settlements/refundHoldReview'))
    ;({ runUngatedEventDeletionForTests: runEventDeletion } = await import('@/lib/events/eventDeletion'))
    ;({ readBucketLedger } = await import('@/lib/reconciliation/walletBuckets'))
    await db.doc(`users/${OWNER}`).set({ uid: OWNER, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)
  beforeEach(() => { h.failCreditOnce = false; h.afterGuard = null })
  afterAll(async () => {
    for (const slug of slugs) {
      for (const [col, f] of [['registrations', 'eventSlug'], ['paymentIntents', 'eventSlug'], ['paymentIntentClaims', 'eventSlug'], ['failedRefunds', 'eventSlug'],
        ['registrationClaims', 'eventSlug'], ['ticketCodeClaims', 'eventSlug'], ['registrationRefunds', 'eventSlug'], ['organizerDailyStats', 'eventSlug']] as const) {
        const qs = await db.collection(col).where(f, '==', slug).get().catch(() => null)
        for (const d of qs?.docs ?? []) await d.ref.delete()
      }
      await db.recursiveDelete(db.doc(`registrationCounters/${slug}`)).catch(() => null)
      await db.recursiveDelete(db.doc(`events/${slug}`)).catch(() => null)
      await db.doc(`eventDeletionGates/${slug}`).delete().catch(() => null)
    }
    for (const col of ['platformTransactions', 'registrationFinancialReconciliation', 'refundLedgerReconciliation', 'registrationRefunds', 'walletClawbacks',
      'settlementReleases', 'settlementReleaseAttempts', 'adminAuditLogs', 'organizerDailyStats', 'registrations']) {
      const qs = await db.collection(col).where('organizerUid', '==', OWNER).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
    await db.recursiveDelete(db.doc(`users/${OWNER}`)).catch(() => null)
    await db.doc(`organizerRevenueWallets/${OWNER}`).delete().catch(() => null)
  }, T)

  // ═══ A · the integrity rule at release ═════════════════════════════════════════════════════════
  it('A1 · missing registration + intent "auto" ⇒ ordinary release (the evidence proves it was confirmed)', async () => {
    const r = await paid(await seedEvent('auto'))
    await backdate(r.id)
    await dropRegistration(r.id)
    const amt = (await ptx(r.id))!.netSettlementPaise as number
    const w0 = await wallet()
    await run()
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'released' })
    expect((await ptx(r.id))!.integrityHold).toBeUndefined()
    expect(await wallet()).toEqual({ pending: w0.pending - amt, available: w0.available + amt })
  }, T)

  it('A2 · missing registration + intent "manual" (legacy row) ⇒ integrity-held at release, nothing moves', async () => {
    const r = await paid(await seedEvent('manual'))
    await makeLegacy(r.id)
    await dropRegistration(r.id)
    const w0 = await wallet()
    const out = await run()
    expect(out.integrityHeld ?? 0).toBeGreaterThanOrEqual(1)
    const row = (await ptx(r.id))!
    expect(row).toMatchObject({ status: 'completed', releaseStatus: 'held',
      integrityHold: { reason: 'registration_missing', detectedBy: 'release', approvalMode: 'manual', evidence: 'intent_manual' } })
    expect((row.integrityHold as { detectedAt?: unknown }).detectedAt).toBeDefined()
    expect(row.approvalHold).toBeUndefined()
    expect(row.releaseHold).toBeUndefined()
    await run()
    expect(await releasesOf(r.id)).toBe(0)
    expect(await wallet()).toEqual(w0)
  }, T)

  it('A3 · missing registration + MISSING intent ⇒ integrity-held', async () => {
    const r = await paid(await seedEvent('auto'))
    await backdate(r.id)
    await dropRegistration(r.id)
    await db.doc(`paymentIntents/${r.orderId}`).delete()
    const w0 = await wallet()
    await run()
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', integrityHold: { evidence: 'intent_missing', approvalMode: null, detectedBy: 'release' } })
    expect(await releasesOf(r.id)).toBe(0)
    expect(await wallet()).toEqual(w0)
  }, T)

  it('A4 · missing registration + UNREADABLE or CONFLICTING intent ⇒ integrity-held', async () => {
    const slug = await seedEvent('auto')
    const a = await paid(slug)
    const b = await paid(slug)
    for (const r of [a, b]) { await backdate(r.id); await dropRegistration(r.id) }
    await db.doc(`paymentIntents/${a.orderId}`).update({ approvalMode: 42 })
    await db.doc(`paymentIntents/${b.orderId}`).update({ registrationId: 'someone-else' })   // still says 'auto'
    const w0 = await wallet()
    await run()
    expect(await ptx(a.id)).toMatchObject({ releaseStatus: 'held', integrityHold: { evidence: 'intent_approval_mode_unreadable', approvalMode: null } })
    expect(await ptx(b.id)).toMatchObject({ releaseStatus: 'held', integrityHold: { evidence: 'intent_identity_mismatch', approvalMode: 'auto' } })
    expect(await wallet()).toEqual(w0)
  }, T)

  it('A5 · an integrity-held row is released by NEITHER the scheduled cron route NOR the Super Admin manual route', async () => {
    const r = await paid(await seedEvent('manual'))
    await makeLegacy(r.id)
    await dropRegistration(r.id)
    await run()
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', integrityHold: { reason: 'registration_missing' } })
    // even a row put back to 'pending' by some other path is refused while its marker remains
    await db.doc(`platformTransactions/ptx_${r.id}`).update({ releaseStatus: 'pending' })
    const w0 = await wallet()
    const cron = await json(await cronRelease(new NextRequest('http://x/api/cron/release-funds', { headers: { authorization: 'Bearer cron' } })))
    expect(cron.status, JSON.stringify(cron.body)).toBe(200)
    expect(cron.body.skipped).toBeUndefined()
    const manual = await json(await manualRelease(new NextRequest('http://x/api/admin/finance/release-funds', { method: 'POST',
      headers: { authorization: 'Bearer super', 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'F-01 follow-up integrity regression' }) })))
    expect(manual.status, JSON.stringify(manual.body)).toBe(200)
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', integrityHold: { reason: 'registration_missing', detectedBy: 'release' } })
    expect(await releasesOf(r.id)).toBe(0)
    expect(await wallet()).toEqual(w0)
  }, T)

  it('A6 · the refund-hold lift leaves the integrity hold (and the row held)', async () => {
    const slug = await seedEvent('auto')
    const r = await paid(slug)
    await backdate(r.id)
    await dropRegistration(r.id)
    await db.doc(`paymentIntents/${r.orderId}`).delete()
    await run()
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', integrityHold: { evidence: 'intent_missing' } })
    const rid = `rfnd_f01i_lift_${r.id}`
    await db.doc(`registrationRefunds/${rid}`).set({ id: rid, registrationId: r.id, eventSlug: slug, organizerUid: OWNER, gatewayPaymentId: r.payId, amountPaise: 10_000, status: 'failed' })
    await db.doc(`platformTransactions/ptx_${r.id}`).update({ releaseHold: { reason: 'refund_review', refundIds: [rid], heldAt: new Date() } })
    const out = await resolveHold({ ptxId: `ptx_${r.id}`, outcome: 'lift_hold_no_refund', reason: 'F-01 follow-up regression lift — failed refund only',
      adminUid: `f01i-super-${P}`, expectedRefundIds: [rid], requestId: `f01ilift${P}${r.id.slice(-6)}` })
    expect(out, JSON.stringify(out)).toMatchObject({ ok: true, releaseStatus: 'held' })
    const row = (await ptx(r.id))!
    expect(row.releaseHold).toBeUndefined()
    expect(row).toMatchObject({ releaseStatus: 'held', integrityHold: { reason: 'registration_missing', evidence: 'intent_missing' } })
    const audit = (await db.collection('adminAuditLogs').doc(`settlement_hold_ptx_${r.id}_f01ilift${P}${r.id.slice(-6)}`).get()).data()
    expect(audit?.metadata).toMatchObject({ releaseStatusAfter: 'held', integrityHoldRemains: true, approvalHoldRemains: false })
    await run()
    expect(await releasesOf(r.id)).toBe(0)
  }, T)

  // ═══ B · the credit side: deferred credit replayed after the event was deleted ═══════════════════
  it('B1 · deferred credit replayed AFTER deletion: manual ⇒ credited integrity-held (credit); auto ⇒ ordinary', async () => {
    const manual = await seedEvent('manual')
    const auto = await seedEvent('auto')
    const m = await paid(manual, { deferCredit: true })
    const a = await paid(auto, { deferCredit: true })
    // an out-of-band / pre-guard deletion (runEventDeletion directly): registrations go, the credit records stay
    for (const slug of [manual, auto]) {
      const out = await runEventDeletion({ eventSlug: slug, eventId: `${slug}-draft`, organizerUid: OWNER })
      expect(out.finished).toBe(true)
    }
    expect(await exists(`registrations/${m.id}`)).toBe(false)
    const w0 = await wallet()
    expect(await replay(m.id)).toEqual({ created: true, integrityHeld: true })
    expect(await replay(m.id)).toEqual({ created: false })                    // idempotent: no double credit
    const mRow = (await ptx(m.id))!
    expect(mRow).toMatchObject({ status: 'completed', releaseStatus: 'held',
      integrityHold: { reason: 'registration_missing', detectedBy: 'credit', approvalMode: 'manual', evidence: 'intent_manual' } })
    expect(mRow.approvalHold).toBeUndefined()
    expect(await replay(a.id)).toEqual({ created: true })
    const aRow = (await ptx(a.id))!
    expect(aRow).toMatchObject({ status: 'completed', releaseStatus: 'pending' })
    expect(aRow.integrityHold).toBeUndefined()
    const mNet = mRow.netSettlementPaise as number, aNet = aRow.netSettlementPaise as number
    expect(await wallet()).toEqual({ pending: w0.pending + mNet + aNet, available: w0.available })   // both credited to PENDING
    await backdate(m.id); await backdate(a.id)
    await run()
    expect(await releasesOf(m.id)).toBe(0)
    expect(await ptx(a.id)).toMatchObject({ releaseStatus: 'released' })
    expect(await wallet()).toEqual({ pending: w0.pending + mNet, available: w0.available + aNet })
  }, T)

  it('B2 · an approval-held row whose event is deleted stays approval-held (never converted, never released)', async () => {
    const slug = await seedEvent('manual')
    const r = await paid(slug)
    await backdate(r.id)
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'held', approvalHold: { registrationId: r.id } })
    await runEventDeletion({ eventSlug: slug, eventId: `${slug}-draft`, organizerUid: OWNER })
    const w0 = await wallet()
    await run()
    const row = (await ptx(r.id))!
    expect(row).toMatchObject({ releaseStatus: 'held', approvalHold: { registrationId: r.id } })
    expect(row.integrityHold).toBeUndefined()
    expect(await releasesOf(r.id)).toBe(0)
    expect(await wallet()).toEqual(w0)
    await expect(approve(r.id, OWNER)).rejects.toMatchObject({ name: 'RegistrationNotFoundError' })   // stranded: no in-app resolution (owner decision)
  }, T)

  // ═══ C · the deletion gate ═════════════════════════════════════════════════════════════════════
  const codes = (b: Record<string, unknown>) => ((b.blockers as Array<{ code: string }> | undefined) ?? []).map(x => x.code).sort()

  it('C1 · a paid registration awaiting approval blocks deletion (nothing is deleted)', async () => {
    const slug = await seedEvent('manual')
    const id = `f01i-pend-${P}`
    await db.doc(`registrations/${id}`).set({ id, eventSlug: slug, organizerUid: OWNER, passId: 'p1', status: 'pending', paymentStatus: 'paid', amount: PRICE })
    const res = await del(slug)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('FINANCIAL_OBLIGATIONS_OPEN')
    expect(codes(res.body)).toEqual(['PAID_REGISTRATIONS_AWAITING_APPROVAL'])
    expect(String(res.body.error)).toMatch(/awaiting your approval/)
    for (const p of [`registrations/${id}`, `events/${slug}`, `users/${OWNER}/eventDrafts/${slug}-draft`, `registrationCounters/${slug}`]) expect(await exists(p), p).toBe(true)
  }, T)

  it('C2 · an unreleased registration settlement blocks deletion', async () => {
    const slug = await seedEvent('auto')
    const r = await paid(slug)
    const res = await del(slug)
    expect(res.status).toBe(409)
    expect(codes(res.body)).toEqual(['UNRELEASED_REGISTRATION_SETTLEMENTS'])
    expect(await exists(`registrations/${r.id}`)).toBe(true)
  }, T)

  it('C3 · a pending deferred credit blocks deletion', async () => {
    const slug = await seedEvent('auto')
    const r = await paid(slug, { deferCredit: true })
    expect(await ptx(r.id)).toBeUndefined()
    const res = await del(slug)
    expect(res.status).toBe(409)
    expect(codes(res.body)).toEqual(['PENDING_REGISTRATION_CREDITS'])
    expect(await exists(`registrations/${r.id}`)).toBe(true)
  }, T)

  it('C4 · nothing unsettled ⇒ deletion proceeds; the ledger is kept; a free pending registration does not block', async () => {
    const slug = await seedEvent('auto')
    const r = await paid(slug)
    await backdate(r.id)
    await run()
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'released' })
    const freeId = `f01i-free-${P}`
    await db.doc(`registrations/${freeId}`).set({ id: freeId, eventSlug: slug, organizerUid: OWNER, passId: 'p1', status: 'pending', paymentStatus: 'not_required', amount: 0 })
    const res = await del(slug)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.success).toBe(true)
    for (const p of [`registrations/${r.id}`, `registrations/${freeId}`, `events/${slug}`, `users/${OWNER}/eventDrafts/${slug}-draft`]) expect(await exists(p), p).toBe(false)
    expect(await ptx(r.id)).toMatchObject({ releaseStatus: 'released' })   // financial records are retained
    // a retry after a completed deletion is the existing idempotent success
    expect(await del(slug)).toMatchObject({ status: 200, body: { success: true, alreadyDeleted: true } })
  }, T)

  // ═══ D · races between the gate and the deletion ════════════════════════════════════════════════
  it('D1 · a payment settling AFTER the pre-check (before the gate): the gated re-check refuses BEFORE anything is deleted; the money stays held', async () => {
    const slug = await seedEvent('manual')
    let late!: Awaited<ReturnType<typeof paid>>
    h.afterGuard = async () => { late = await paid(slug) }                  // lands between the pre-check and the gate
    const res = await del(slug)
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(codes(res.body)).toContain('UNRELEASED_REGISTRATION_SETTLEMENTS')
    expect(String(res.body.error)).not.toMatch(/already removed/)
    // the gate was opened, the re-check under it refused, nothing was destroyed, and the gate was closed again
    for (const p of [`registrations/${late.id}`, `events/${slug}`, `users/${OWNER}/eventDrafts/${slug}-draft`, `registrationCounters/${slug}`]) expect(await exists(p), p).toBe(true)
    expect((await db.doc(`eventDeletionGates/${slug}`).get()).get('state')).toBe('aborted')
    const w0 = await wallet()
    await backdate(late.id)
    await run()
    expect(await ptx(late.id)).toMatchObject({ releaseStatus: 'held', approvalHold: { registrationId: late.id } })
    expect(await releasesOf(late.id)).toBe(0)
    expect(await wallet()).toEqual(w0)
    // the registration still exists, so the organizer can still approve it in-app (nothing is stranded)
    const again = await del(slug)
    expect(again.status).toBe(409)
    expect(codes(again.body)).toEqual(['PAID_REGISTRATIONS_AWAITING_APPROVAL', 'UNRELEASED_REGISTRATION_SETTLEMENTS'])
    expect(await exists(`events/${slug}`)).toBe(true)
  }, T)

  it('D2 · a deferred credit appearing AFTER the pre-check (before the gate): refused before anything is deleted; the replay credits normally', async () => {
    const slug = await seedEvent('manual')
    let late!: Awaited<ReturnType<typeof paid>>
    h.afterGuard = async () => { late = await paid(slug, { deferCredit: true }) }
    const res = await del(slug)
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(codes(res.body)).toEqual(['PAID_REGISTRATIONS_AWAITING_APPROVAL', 'PENDING_REGISTRATION_CREDITS'])
    expect(await exists(`events/${slug}`)).toBe(true)
    expect(await exists(`registrations/${late.id}`)).toBe(true)
    // the registration survived, so the replay sees it: approval-held (not an integrity case any more)
    expect(await replay(late.id)).toEqual({ created: true, approvalHeld: true })
    expect(await ptx(late.id)).toMatchObject({ releaseStatus: 'held', approvalHold: { registrationId: late.id } })
    expect((await ptx(late.id))?.integrityHold).toBeUndefined()
  }, T)

  it('D3 · deletion and a payment truly concurrent ⇒ whatever the order, no ledger row outlives its registration and nothing becomes releasable', async () => {
    const slug = await seedEvent('manual')
    const o = await order(slug)                                              // captured before the deletion starts
    const [res, p] = await Promise.all([del(slug), settle(o, { strict: false })])
    const rowId = p.id
    if (rowId) {
      // settled before the gate: a manual-approval payment is approval-held, and its registration was NOT deleted
      expect(await exists(`registrations/${rowId}`), JSON.stringify(res)).toBe(true)
      await backdate(rowId).catch(() => undefined)
      await run()
      const row = await ptx(rowId)
      if (row) {
        expect(row.releaseStatus, JSON.stringify({ res, row })).toBe('held')
        expect(!!row.approvalHold || !!row.integrityHold).toBe(true)
        expect(await releasesOf(rowId)).toBe(0)
      }
      expect(res.status).toBe(409)
      expect(await exists(`events/${slug}`)).toBe(true)
    } else {
      // refused under the gate: no registration, no ledger row; the captured payment is parked for review
      const hold = await db.doc(`failedRefunds/settlement_hold_${o.orderId}`).get()
      expect(hold.exists, JSON.stringify({ res, p })).toBe(true)
      expect(hold.get('reason')).toBe('EVENT_DELETION_IN_PROGRESS')
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(await exists(`events/${slug}`)).toBe(false)
    }
  }, T)

  // ═══ E · wallet accounting ═════════════════════════════════════════════════════════════════════
  it('E · wallet reconciliation: pending = Σ unreleased (incl. approval- and integrity-held) nets; available = Σ released nets', async () => {
    const ledger = await readBucketLedger(db, OWNER)
    const w = await wallet()
    expect(ledger.why).toBeUndefined()
    expect(ledger.expectedPending).toBe(w.pending)
    const released = await db.collection('platformTransactions').where('organizerUid', '==', OWNER).where('status', '==', 'completed').where('releaseStatus', '==', 'released').get()
    expect(released.docs.reduce((s, d) => s + (d.get('netSettlementPaise') as number), 0)).toBe(w.available)
    const integrity = await db.collection('platformTransactions').where('organizerUid', '==', OWNER).where('integrityHold.reason', '==', 'registration_missing').get()
    expect(integrity.size).toBeGreaterThan(0)
    for (const d of integrity.docs) expect(d.get('releaseStatus'), d.id).toBe('held')
    expect((await db.collection('walletClawbacks').where('organizerUid', '==', OWNER).get()).size).toBe(0)
  }, T)
})
