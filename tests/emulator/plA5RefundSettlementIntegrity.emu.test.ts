// PL-A5 — attendee refund, settlement hold and payout integrity, on REAL Firestore + Auth (emulator), through the real
// protected refund route, the Razorpay webhook, the release job, the payout exposure read, the Super Admin refund-hold
// review, the stalled-refund finalizer, the legacy failed-refund retry route and the manual-refund maker-checker.
//   P2-01 an in-flight full refund holds the unreleased settlement · P2-02 payout eligibility reserves in-flight refunds
//   on released settlements · P2-03 an external partial refund hold can be resolved (evidence-gated, audited) · P2-04 a
//   stalled full refund is finalized from the gateway's own record · P2-05 the retry route obeys the refund model ·
//   P2-08 manual refunds keep their maker-checker.
// Harness: the p1bPartialRefunds head (built by the scratchpad pla5_emu_build.mjs). Stubbed: the Razorpay SDK (in memory
// — no money moves), the webhook secret, Sentry, notifications, `after`, the refund route's rate limit. PRIVATE namespace.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `pla5${process.pid}`
const WHSEC = 'p1b_webhook_secret'
const DAY = 86_400_000

type Gw = { id: string; amount: number; status: string; payment_id: string; notes: Record<string, string> }
const h = vi.hoisted(() => ({
  seq: 0,
  refunds: new Map<string, Gw[]>(),
  calls: [] as Array<{ paymentId: string; amount: number; notes: Record<string, string> }>,
  status: 'pending' as 'pending' | 'processed' | 'failed',
  /** refused: Razorpay answers 4xx (no refund) · lost: the refund IS created, then the response is lost (network) ·
   *  unreached: the call fails BEFORE reaching Razorpay (no refund exists — but the caller cannot know that) */
  mode: 'ok' as 'ok' | 'refused' | 'lost' | 'unreached',
  lookupFails: false,
  gate: null as null | Promise<void>,
  /** P1-B review — a STALE refund list: these refund ids are missing from fetchMultipleRefund */
  hidden: new Set<string>(),
  /** P1-B review — override the payment entity's amount_refunded (else: Σ live refunds actually created) */
  amountRefundedOverride: null as null | number,
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_p1b', RAZORPAY_KEY_SECRET: 'p1b_key_secret',
  razorpay: {
    payments: {
      refund: async (paymentId: string, opts: { amount: number; notes?: Record<string, string> }) => {
        if (h.gate) await h.gate
        if (h.mode === 'refused') throw Object.assign(new Error('BAD_REQUEST_ERROR (test)'), { statusCode: 400 })
        if (h.mode === 'unreached') throw new Error('ECONNRESET before the request reached Razorpay (test)')
        h.calls.push({ paymentId, amount: opts.amount, notes: opts.notes ?? {} })
        const r: Gw = { id: `rfnd_${process.pid}_${++h.seq}`, amount: opts.amount, status: h.status, payment_id: paymentId, notes: opts.notes ?? {} }
        h.refunds.set(paymentId, [...(h.refunds.get(paymentId) ?? []), r])
        if (h.mode === 'lost') throw new Error('ETIMEDOUT (test)')
        return r
      },
      fetchMultipleRefund: async (paymentId: string) => {
        if (h.lookupFails) throw new Error('lookup down (test)')
        const items = (h.refunds.get(paymentId) ?? []).filter(r => !h.hidden.has(r.id))
        return { entity: 'collection', count: items.length, items }
      },
      // the payment entity: its own amount_refunded counter (independent of the possibly stale refund list)
      fetch: async (paymentId: string) => ({
        id: paymentId, entity: 'payment', status: 'captured', order_id: paymentId.replace(/^pay_/, 'order_'),
        amount_refunded: h.amountRefundedOverride ?? (h.refunds.get(paymentId) ?? []).filter(r => r.status !== 'failed').reduce((s, r) => s + r.amount, 0),
      }),
    },
  },
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/registrations/sendRefundEmail', () => ({ sendRefundEmail: async () => undefined }))
vi.mock('@/lib/rateLimit', async orig => {
  const real = await orig<typeof import('@/lib/rateLimit')>()
  return { ...real, checkRateLimit: (id: string, route: string, limit: number, windowMs: number) =>
    (route === 'organizer-refund' ? { limited: false, remaining: limit } as unknown as ReturnType<typeof real.checkRateLimit> : real.checkRateLimit(id, route, limit, windowMs)) }
})

type Json = Record<string, unknown>
type Route<C> = (req: NextRequest, ctx: { params: Promise<C> }) => Promise<Response>

describeEmu('PL-A5 · refund, settlement hold & payout integrity', () => {
  let db: import('firebase-admin/firestore').Firestore
  let auth: import('firebase-admin/auth').Auth
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let reconcile: typeof import('@/lib/reconciliation/wallets').reconcileOneWallet
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let refundRoute: Route<{ registrationId: string }>
  let webhook: (req: NextRequest) => Promise<Response>
  let retryRoute: Route<{ id: string }>
  let readExposure: typeof import('@/lib/settlements/payoutExposure').readPayoutExposure
  let withdrawableAfter: typeof import('@/lib/settlements/payoutExposure').withdrawableAfterExposure
  let resolveHold: typeof import('@/lib/settlements/refundHoldReview').resolveRefundHold
  let finalize: typeof import('@/lib/refunds/pendingRefundFinalizer').finalizeStalledRefunds
  let requestManual: typeof import('@/lib/refunds/manualRefunds').requestManualRefund
  let completeManual: typeof import('@/lib/refunds/manualRefunds').completeManualRefund
  let holdsRoute: (req: NextRequest) => Promise<Response>
  let getHold: typeof import('@/lib/settlements/refundHoldReview').getRefundHold

  const SUPER = `${P}-super`, SUPER2 = `${P}-super2`
  const tokens: Record<string, string> = {}
  const users: string[] = []
  let prevAdmins: string | undefined
  let n = 0

  async function idToken(uid: string): Promise<string> {
    if (tokens[uid]) return tokens[uid]
    if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error('auth emulator only')
    await auth.createUser({ uid, email: `${uid}@rd.test`, emailVerified: true }).catch(() => null)
    users.push(uid)
    const p = process.env.GCLOUD_PROJECT!, now = Math.floor(Date.now() / 1000)
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
    // unsigned emulator token for THIS private project (the Admin SDK accepts alg:none ONLY against the Auth emulator)
    return (tokens[uid] = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
      iss: `https://securetoken.google.com/${p}`, aud: p, sub: uid, user_id: uid, auth_time: now - 5, iat: now - 5, exp: now + 3600,
      email: `${uid}@rd.test`, email_verified: true, firebase: { sign_in_provider: 'custom', identities: {} },
    })}.`)
  }

  /** A paid registration (default ₹1,000: platform fee ₹70, gateway ₹30 → ₹900 net) credited through the REAL ledger. */
  async function paidRegistration(o: { gross?: number; platform?: number; gw?: number } = {}) {
    const gross = o.gross ?? 100_000, platform = o.platform ?? 7_000, gw = o.gw ?? 3_000, net = gross - platform - gw
    const k = ++n
    const organizerUid = `${P}-org-${k}`, regId = `${P}-reg-${k}`, orderId = `order_${P}_${k}`, paymentId = `pay_${P}_${k}`
    await db.doc(`registrations/${regId}`).set({
      id: regId, organizerUid, eventSlug: `${P}-ev`, eventName: 'P1B Synthetic Run', paymentStatus: 'paid', status: 'confirmed', amount: gross, paymentId,
      ticketCode: `TC-${k}`, attendee: { name: 'Synthetic Attendee', email: `att${k}@rd.test` }, createdAt: new Date(),
    })
    await db.doc(`paymentIntents/${orderId}`).set({ orderId, registrationId: regId, organizerUid, eventSlug: `${P}-ev`, amount: gross, currency: 'INR', paymentId, status: 'paid', provider: 'razorpay' })
    const base = Math.round(platform / 1.18)
    await credit({
      id: `ptx_${regId}`, type: 'event_registration', category: 'ticketed', organizerUid, entityId: `${P}-ev`, entityType: 'event',
      sourceId: regId, sourceType: 'registration', payerName: 'Synthetic Attendee', payerEmail: `att${k}@rd.test`,
      grossAmountPaise: gross, platformFeeBasePaise: base, platformFeeGstPaise: platform - base, platformFeeTotalPaise: platform,
      gatewayFeeEstimatePaise: gw, netSettlementPaise: net, feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x',
      currency: 'INR', gateway: 'razorpay', gatewayPaymentId: paymentId, gatewayOrderId: orderId,
    } as never, { organizerUid, grossAmountPaise: gross, feesTotalPaise: platform + gw, netSettlementPaise: net } as never)
    return { organizerUid, regId, orderId, paymentId, gross, net, ptxId: `ptx_${regId}` }
  }
  type Reg = Awaited<ReturnType<typeof paidRegistration>>

  const doc = async (path: string) => (await db.doc(path).get()).data() as Json | undefined
  const wallet = async (uid: string) => {
    const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data() ?? {}
    return { pending: Number(w.pendingPaise ?? 0), available: Number(w.availablePaise ?? 0) }
  }
  const reconClean = async (uid: string) =>
    expect(await reconcile(uid, (await db.doc(`organizerRevenueWallets/${uid}`).get()).data()!)).toEqual([])
  const ops = async (r: Reg) => ((await doc(`paymentIntents/${r.orderId}`))?.refundOperations ?? {}) as Record<string, Json>
  const json = async (res: Response) => ({ status: res.status, body: await res.json() as Json })
  const nreq = (url: string, tok: string | null, body?: unknown) => new NextRequest(new Request(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  /** the PROTECTED route, called as a Super Admin */
  const refund = async (r: Reg, body: Json = {}) =>
    json(await refundRoute(nreq(`http://x/api/organizer/registrations/${r.regId}/refund`, await idToken(SUPER), { reason: 'Attendee refund (test)', ...body }), { params: Promise.resolve({ registrationId: r.regId }) }))
  const releaseNow = async (r: Reg) => {
    await db.doc(`platformTransactions/${r.ptxId}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
    await release({ limit: 500 })
  }
  function refundEvent(event: 'refund.processed' | 'refund.failed', r: Reg, g: { id: string; amount: number; notes?: Record<string, string> }) {
    const body = JSON.stringify({ event, payload: {
      refund: { entity: { id: g.id, entity: 'refund', amount: g.amount, currency: 'INR', payment_id: r.paymentId, notes: g.notes ?? {}, status: event === 'refund.failed' ? 'failed' : 'processed', created_at: Math.floor(Date.now() / 1000) } },
      payment: { entity: { id: r.paymentId, entity: 'payment', amount: r.gross, currency: 'INR', status: 'captured', order_id: r.orderId } },
    } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body })).then(x => x.status)
  }
  const gwRefund = (id: string) => [...h.refunds.values()].flat().find(x => x.id === id)!
  /** the gateway confirms refund `id` (its status moves too, as Razorpay's would) and delivers refund.processed */
  const confirm = async (r: Reg, id: string) => { const g = gwRefund(id); g.status = 'processed'; return refundEvent('refund.processed', r, g) }
  const partialRow = (r: Reg, refundId: string) => doc(`platformTransactions/ptx_${r.regId}_partial_${refundId}`)

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db, adminAuth: auth } = await import('@/lib/firebase/admin'))
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    ;({ reconcileOneWallet: reconcile } = await import('@/lib/reconciliation/wallets'))
    ;({ releaseEligibleFunds: release } = await import('@/lib/settlements/releaseFunds'))
    ;({ POST: refundRoute } = await import('@/app/api/organizer/registrations/[registrationId]/refund/route') as never)
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route') as never)
    ;({ POST: retryRoute } = await import('@/app/api/admin/failed-refunds/[id]/retry/route') as never)
    ;({ readPayoutExposure: readExposure, withdrawableAfterExposure: withdrawableAfter } = await import('@/lib/settlements/payoutExposure'))
    ;({ resolveRefundHold: resolveHold, getRefundHold: getHold } = await import('@/lib/settlements/refundHoldReview'))
    ;({ POST: holdsRoute } = await import('@/app/api/admin/finance/refund-holds/route') as never)
    ;({ finalizeStalledRefunds: finalize } = await import('@/lib/refunds/pendingRefundFinalizer'))
    ;({ requestManualRefund: requestManual, completeManualRefund: completeManual } = await import('@/lib/refunds/manualRefunds'))
    prevAdmins = process.env.ADMIN_UIDS
    process.env.ADMIN_UIDS = [prevAdmins, SUPER, SUPER2].filter(Boolean).join(',')
    await idToken(SUPER); await idToken(SUPER2)
  }, T)

  afterAll(async () => {
    if (prevAdmins === undefined) delete process.env.ADMIN_UIDS; else process.env.ADMIN_UIDS = prevAdmins
    for (const u of users) await auth.deleteUser(u).catch(() => null)
  }, T)

  beforeEach(() => { h.calls = []; h.status = 'pending'; h.mode = 'ok'; h.lookupFails = false; h.gate = null; h.hidden = new Set(); h.amountRefundedOverride = null })

  // ₹1,000 charge · ₹70 platform fee · ₹30 gateway fee · ₹900 organizer net (paidRegistration defaults)
  const NET = 90_000
  const opOf = async (r: Reg) => Object.values(await ops(r))[0] as Json
  const refundIdOf = async (r: Reg) => String((await opOf(r)).refundId)
  const ptxOf = (r: Reg) => doc(`platformTransactions/${r.ptxId}`)
  const exposure = async (uid: string) => { const e = await readExposure(uid); if (!e.ok) throw new Error(e.reason); return e.exposure }
  const withdrawable = async (uid: string) => { const w = await wallet(uid); return withdrawableAfter(w.available, 0, await exposure(uid)) }
  const releasedOnly = async (r: Reg) => { await releaseNow(r); expect((await ptxOf(r))!.releaseStatus).toBe('released'); expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: NET }) }
  const age = (r: Reg, ms = 2 * 60 * 60 * 1000) => db.doc(`registrations/${r.regId}`).update({ 'refundClaim.at': new Date(Date.now() - ms) })

  // ═══ P2-01 · an in-flight FULL refund holds the unreleased settlement ═══════════════════════════════════════════
  it('A1 · full refund before release (accepted, pending): held at claim, never released; processed ⇒ reversed from pending, hold closed', async () => {
    const r = await paidRegistration()
    expect((await refund(r)).body.pending).toBe(true)
    let ptx = (await ptxOf(r))!
    expect(ptx.releaseStatus).toBe('held')
    expect((ptx.releaseHold as Json).placedBy).toBe('refund_operation')
    expect((await doc(`paymentIntents/${r.orderId}`))!.refundOpsInFlight).toBe(true)
    await releaseNow(r)
    expect((await ptxOf(r))!.releaseStatus).toBe('held')
    expect(await wallet(r.organizerUid)).toEqual({ pending: NET, available: 0 })      // nothing released while in flight
    expect(await confirm(r, await refundIdOf(r))).toBe(200)
    ptx = (await ptxOf(r))!
    expect(ptx.status).toBe('refunded')
    expect(ptx.releaseHold).toBeUndefined()
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refunded')
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })        // ₹900 reversed once, from pending
    expect((await doc(`paymentIntents/${r.orderId}`))!.refundOpsInFlight).toBe(false)
    await releaseNow(r)
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    await reconClean(r.organizerUid)
  }, T)

  it('A2 · full refund whose gateway response was LOST: refund_pending AND held — the release job refuses it', async () => {
    const r = await paidRegistration()
    h.mode = 'lost'
    await refund(r)
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refund_pending')
    expect(((await ptxOf(r))!.releaseHold as Json).placedBy).toBe('refund_operation')
    await releaseNow(r)
    expect(await wallet(r.organizerUid)).toEqual({ pending: NET, available: 0 })
  }, T)

  it('A3 · a LEGACY claim (refund_pending, no hold): the release job skips it without writing; released normally once resolved', async () => {
    const r = await paidRegistration()
    await db.doc(`registrations/${r.regId}`).update({ paymentStatus: 'refund_pending', refundClaim: { paymentId: r.paymentId, amountPaise: r.gross, by: SUPER, at: new Date() } })
    await releaseNow(r)
    expect((await ptxOf(r))!.releaseStatus).toBe('pending')
    expect(await wallet(r.organizerUid)).toEqual({ pending: NET, available: 0 })
    await db.doc(`registrations/${r.regId}`).update({ paymentStatus: 'paid', refundClaim: null })
    await releasedOnly(r)
  }, T)

  it('A4 · settlement recovery: a REFUSED full refund (no money left) lifts the operation hold; the release then pays the whole ₹900', async () => {
    const r = await paidRegistration()
    h.mode = 'refused'
    expect((await refund(r)).status).toBeGreaterThanOrEqual(400)
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('paid')
    const ptx = (await ptxOf(r))!
    expect(ptx.releaseHold).toBeUndefined()
    expect(ptx.releaseStatus).toBe('pending')
    await releasedOnly(r)
    expect(await withdrawable(r.organizerUid)).toBe(NET)
  }, T)

  it('A5 · the gateway FAILS an accepted full refund: flagged, the hold is KEPT for review, never released; no longer in flight', async () => {
    const r = await paidRegistration()
    await refund(r)
    const g = gwRefund(await refundIdOf(r)); g.status = 'failed'
    expect(await refundEvent('refund.failed', r, g)).toBe(200)
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refund_pending')
    expect((await doc(`registrationRefunds/${g.id}`))!.status).toBe('failed')
    expect((await ptxOf(r))!.releaseStatus).toBe('held')
    expect((await doc(`paymentIntents/${r.orderId}`))!.refundOpsInFlight).toBe(false)
    await releaseNow(r)
    expect(await wallet(r.organizerUid)).toEqual({ pending: NET, available: 0 })
  }, T)

  // ═══ P2-02 · payout eligibility reserves refunds in flight against RELEASED settlements ═══════════════════════════
  it('B1 · full refund AFTER release, before payout: the ₹900 is reserved (withdrawable 0); processed ⇒ debited, reservation gone', async () => {
    const r = await paidRegistration()
    await releasedOnly(r)
    expect(await withdrawable(r.organizerUid)).toBe(NET)
    await refund(r)
    const e = await exposure(r.organizerUid)
    expect(e.refundReservedPaise).toBe(NET)
    expect(e.refundCount).toBe(1)
    expect(e.totalPaise).toBe(NET)
    expect(await withdrawable(r.organizerUid)).toBe(0)
    expect(await confirm(r, await refundIdOf(r))).toBe(200)
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    expect((await exposure(r.organizerUid)).totalPaise).toBe(0)
    await reconClean(r.organizerUid)
  }, T)

  it('B2 · ₹400 partial AFTER release: ₹360 reserved (withdrawable ₹540); processed ⇒ ₹360 debited, the ₹28 platform-fee share never counted as organizer money', async () => {
    const r = await paidRegistration()
    await releasedOnly(r)
    await refund(r, { amountPaise: 40_000 })
    expect((await exposure(r.organizerUid)).refundReservedPaise).toBe(36_000)
    expect(await withdrawable(r.organizerUid)).toBe(54_000)
    const id = await refundIdOf(r)
    expect(await confirm(r, id)).toBe(200)
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 54_000 })
    expect((await partialRow(r, id))!.netSettlementPaise).toBe(-36_000)
    expect(((await ptxOf(r))!.gatewayPartialRefund as Json)).toMatchObject({ reversedNetPaise: 36_000, refundedGrossPaise: 40_000, platformFeeReversedPaise: 2_800 })
    expect((await exposure(r.organizerUid)).totalPaise).toBe(0)
    expect(await withdrawable(r.organizerUid)).toBe(54_000)
    await reconClean(r.organizerUid)
  }, T)

  it('B3 · a partial refund that FAILS at the gateway releases its reservation (nothing debited)', async () => {
    const r = await paidRegistration()
    await releasedOnly(r)
    await refund(r, { amountPaise: 40_000 })
    expect(await withdrawable(r.organizerUid)).toBe(54_000)
    const g = gwRefund(await refundIdOf(r)); g.status = 'failed'
    expect(await refundEvent('refund.failed', r, g)).toBe(200)
    expect((await exposure(r.organizerUid)).totalPaise).toBe(0)
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: NET })
    expect(await withdrawable(r.organizerUid)).toBe(NET)
  }, T)

  it('B4 · concurrent partial refunds of a released payment: one is reserved and sent; the reservation is its share only', async () => {
    const r = await paidRegistration()
    await releasedOnly(r)
    const [a, b] = await Promise.all([refund(r, { amountPaise: 60_000 }), refund(r, { amountPaise: 60_000 })])
    expect([a.status, b.status].filter(s => s === 200)).toHaveLength(1)
    expect(h.calls).toHaveLength(1)
    expect((await exposure(r.organizerUid)).refundReservedPaise).toBe(54_000)
  }, T)

  it('B5 · ₹400 + ₹300 + ₹300 processed at once on a released payment: ₹360 + ₹270 + ₹270 = ₹900 debited; a fourth refund is refused; nothing stays reserved', async () => {
    const r = await paidRegistration()
    await releasedOnly(r)
    h.status = 'processed'
    for (const amountPaise of [40_000, 30_000, 30_000]) expect((await refund(r, { amountPaise })).status).toBe(200)
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    expect((await refund(r, { amountPaise: 100 })).status).toBe(409)
    expect((await exposure(r.organizerUid)).totalPaise).toBe(0)
    await reconClean(r.organizerUid)
  }, T)

  // ═══ P2-03 · an external partial refund hold has an auditable way out ═══════════════════════════════════════════
  const external = (r: Reg, amount: number, status = 'processed') => {
    const g: Gw = { id: `rfnd_ext_${P}_${++n}`, amount, status, payment_id: r.paymentId, notes: {} }
    h.refunds.set(r.paymentId, [...(h.refunds.get(r.paymentId) ?? []), g])
    return g
  }
  const resolve = (r: Reg, ids: string[], requestId: string) => resolveHold({
    ptxId: r.ptxId, outcome: 'apply_partial_refund_and_release', reason: 'Dashboard partial refund verified at Razorpay', adminUid: SUPER, expectedRefundIds: ids, requestId,
  })

  it('C1 · external ₹400 dashboard refund on an UNRELEASED settlement: held; the Super Admin applies the ₹360 share once; release pays ₹540', async () => {
    const r = await paidRegistration()
    const g = external(r, 40_000)
    expect(await refundEvent('refund.processed', r, g)).toBe(200)
    expect(((await ptxOf(r))!.releaseHold as Json).refundIds).toEqual([g.id])
    await releaseNow(r)
    expect(await wallet(r.organizerUid)).toEqual({ pending: NET, available: 0 })           // held, nothing released
    const out = await resolve(r, [g.id], `pla5c1req${n}x`)
    expect(out).toMatchObject({ ok: true, releaseStatus: 'pending' })
    expect((await partialRow(r, g.id))!.netSettlementPaise).toBe(-36_000)
    expect(((await ptxOf(r))!.gatewayPartialRefund as Json)).toMatchObject({ reversedNetPaise: 36_000, refundedGrossPaise: 40_000, platformFeeReversedPaise: 2_800 })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 54_000, available: 0 })
    expect((await doc(`registrationRefunds/${g.id}`))!.reviewOpen).toBe(false)
    // a duplicate submission changes nothing; a second decision finds no hold
    expect(await resolve(r, [g.id], `pla5c1req${n}x`)).toMatchObject({ ok: true, duplicate: true })
    expect(await resolve(r, [g.id], `pla5c1req${n}y`)).toMatchObject({ ok: false, code: 'NO_HOLD' })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 54_000, available: 0 })
    await releaseNow(r)
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 54_000 })        // net − share released
    await reconClean(r.organizerUid)
  }, T)

  it('C2 · never applied on incomplete or contradictory evidence: two refunds, a pending refund at Razorpay, a dispute hold, or an unreadable gateway', async () => {
    const two = await paidRegistration()
    const g1 = external(two, 20_000), g2 = external(two, 10_000)
    await refundEvent('refund.processed', two, g1); await refundEvent('refund.processed', two, g2)
    expect(await resolve(two, [g1.id, g2.id].sort(), `pla5c2a${n}x`)).toMatchObject({ ok: false, why: 'not_exactly_one_refund' })

    const pend = await paidRegistration()
    const p1 = external(pend, 20_000)
    await refundEvent('refund.processed', pend, p1)
    external(pend, 5_000, 'pending')                                                       // Razorpay shows another, unconcluded refund
    expect(await resolve(pend, [p1.id], `pla5c2b${n}x`)).toMatchObject({ ok: false, why: 'gateway_disagrees' })

    const disp = await paidRegistration()
    const d1 = external(disp, 20_000)
    await refundEvent('refund.processed', disp, d1)
    await db.doc(`platformTransactions/${disp.ptxId}`).update({ 'disputeHolds.dsp_test': { amountPaise: 100_000 } })
    expect(await resolve(disp, [d1.id], `pla5c2c${n}x`)).toMatchObject({ ok: false, why: 'dispute_hold' })

    const down = await paidRegistration()
    const x1 = external(down, 20_000)
    await refundEvent('refund.processed', down, x1)
    h.lookupFails = true
    expect(await resolve(down, [x1.id], `pla5c2d${n}x`)).toMatchObject({ ok: false, code: 'GATEWAY_UNVERIFIED' })
    h.lookupFails = false

    for (const r of [two, pend, disp, down]) {
      expect((await ptxOf(r))!.releaseStatus).toBe('held')
      expect(((await ptxOf(r))!.gatewayPartialRefund as Json | undefined)?.reversedNetPaise ?? 0).toBe(0)
      expect(await wallet(r.organizerUid)).toEqual({ pending: NET, available: 0 })
    }
  }, T)

  // ═══ P2-04 · a stalled full refund reaches its terminal state from the GATEWAY's record ═══════════════════════
  it('D1 · processed at Razorpay, webhook lost: the finalizer completes it once (reversal, hold closed, audit); a late webhook changes nothing', async () => {
    const r = await paidRegistration()
    await db.doc(`registrations/${r.regId}`).update({ paymentOrderId: r.orderId })
    await refund(r)
    const id = await refundIdOf(r)
    gwRefund(id).status = 'processed'                                                     // Razorpay processed it; no event arrives
    expect((await finalize({ maxLookups: 50 })).processed).toBe(0)                         // within the grace period: untouched
    await age(r)
    await finalize({ maxLookups: 50 })
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refunded')
    expect((await ptxOf(r))!.status).toBe('refunded')
    expect((await ptxOf(r))!.releaseHold).toBeUndefined()
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    const audits = await db.collection('adminAuditLogs').where('entityId', '==', r.regId).where('action', '==', 'registration.refund_finalized_from_gateway').get()
    expect(audits.size).toBe(1)
    await finalize({ maxLookups: 50 })                                                     // no longer a candidate
    expect(await confirm(r, id)).toBe(200)                                                  // the delayed webhook
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    await reconClean(r.organizerUid)
  }, T)

  it('D2 · FAILED at Razorpay: recorded failed + flagged once (never retried); still pending at Razorpay: nothing changes', async () => {
    const f = await paidRegistration()
    await db.doc(`registrations/${f.regId}`).update({ paymentOrderId: f.orderId })
    await refund(f)
    const fid = await refundIdOf(f)
    gwRefund(fid).status = 'failed'
    await age(f)
    const p = await paidRegistration()
    await db.doc(`registrations/${p.regId}`).update({ paymentOrderId: p.orderId })
    await refund(p)
    await age(p)
    const callsBefore = h.calls.length
    await finalize({ maxLookups: 50 }); await finalize({ maxLookups: 50 })
    expect(h.calls.length).toBe(callsBefore)                                              // never a refund call
    expect((await doc(`registrationRefunds/${fid}`))!.status).toBe('failed')
    expect((await doc(`registrations/${f.regId}`))!.paymentStatus).toBe('refund_pending')
    expect((await doc(`registrations/${p.regId}`))!.paymentStatus).toBe('refund_pending')
    expect(await wallet(p.organizerUid)).toEqual({ pending: NET, available: 0 })
    expect((await ptxOf(p))!.releaseStatus).toBe('held')
  }, T)

  it('D3 · a legacy claim with TWO live refunds on the payment is ambiguous: never finalized', async () => {
    const r = await paidRegistration()
    await db.doc(`registrations/${r.regId}`).update({ paymentOrderId: r.orderId, paymentStatus: 'refund_pending', refundClaim: { paymentId: r.paymentId, amountPaise: r.gross, by: SUPER, at: new Date(Date.now() - 3 * 60 * 60 * 1000) } })
    external(r, r.gross); external(r, 100)
    await finalize({ maxLookups: 50 })
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refund_pending')
    expect(await wallet(r.organizerUid)).toEqual({ pending: NET, available: 0 })
  }, T)

  // ═══ P2-05 · the legacy failed-refund retry obeys the refund model ════════════════════════════════════════════
  const failedRefund = async (r: Reg, amountPaise = r.gross) => {
    const id = `fr_${P}_${++n}`
    await db.doc(`failedRefunds/${id}`).set({ orderId: r.orderId, paymentId: r.paymentId, amountPaise, reason: 'refund failed earlier', registrationId: r.regId, status: 'open', createdAt: new Date() })
    return id
  }
  const retry = async (id: string, uid = SUPER) => json(await retryRoute(nreq(`http://x/api/admin/failed-refunds/${id}/retry`, await idToken(uid), { reason: 'Retrying the failed refund (test)' }), { params: Promise.resolve({ id }) }))

  it('E1 · retry with an OPEN dispute on the payment ⇒ refused; nothing sent', async () => {
    const r = await paidRegistration()
    await db.doc(`paymentDisputes/dsp_${P}_${++n}`).set({ paymentId: r.paymentId, status: 'open', holdActive: true, ptxId: r.ptxId, exposurePaise: r.gross, organizerUid: r.organizerUid })
    const id = await failedRefund(r)
    const res = await retry(id)
    expect(res.status).toBe(409)
    expect(String(res.body.error)).toMatch(/dispute/i)
    expect(h.calls).toHaveLength(0)
    expect((await doc(`failedRefunds/${id}`))!.status).toBe('open')
  }, T)

  it('E2 · retry while the registration already has a refund claim, or a refund operation is in flight ⇒ refused; nothing sent', async () => {
    const claimed = await paidRegistration()
    await refund(claimed)                                                                  // a pending full refund (claim)
    const before = h.calls.length
    expect((await retry(await failedRefund(claimed))).status).toBe(409)
    const inflight = await paidRegistration()
    h.mode = 'unreached'
    await refund(inflight, { amountPaise: 40_000 })                                        // an operation reserved, gateway never reached
    h.mode = 'ok'
    expect((await retry(await failedRefund(inflight))).status).toBe(409)
    expect(h.calls.length).toBe(before)
  }, T)

  it('E3 · a retry the gateway only ACCEPTS is not counted as money out: refund_pending + held; the webhook then completes it once', async () => {
    const r = await paidRegistration()
    const id = await failedRefund(r)
    const res = await retry(id)
    expect(res.status).toBe(200)
    expect(h.calls).toHaveLength(1)
    const reg = (await doc(`registrations/${r.regId}`))!
    expect(reg.paymentStatus).toBe('refund_pending')
    expect((reg.refundClaim as Json).origin).toBe('failed_refund_retry')
    expect((await ptxOf(r))!.status).toBe('completed')                                    // NOT reversed yet
    expect(await wallet(r.organizerUid)).toEqual({ pending: NET, available: 0 })
    await releaseNow(r)
    expect(await wallet(r.organizerUid)).toEqual({ pending: NET, available: 0 })          // and not released
    expect(await confirm(r, String(res.body.refundId))).toBe(200)
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refunded')
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    await reconClean(r.organizerUid)
  }, T)

  it('E4 · a retry the gateway PROCESSES at once keeps the existing completion (reversed once)', async () => {
    const r = await paidRegistration()
    h.status = 'processed'
    expect((await retry(await failedRefund(r))).status).toBe(200)
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refunded')
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
  }, T)

  // ═══ P2-08 / PL-A5B · the single Super Admin model ═════════════════════════════════════════════════════════════
  it('F1 · ONE Super Admin requests AND completes a manual refund (audited same_admin); a different one still can too', async () => {
    const r = await paidRegistration()
    const req = await requestManual({ registrationId: r.regId, requestKey: `pla5mrr${n}xx`, amountPaise: r.gross, method: 'upi', recipientName: 'Synthetic Attendee', recipientDetail: 'att@upi', reason: 'Gateway refund impossible (test)', adminUid: SUPER })
    expect(req.ok).toBe(true)
    const mid = req.ok ? req.record.id : ''
    const same = await completeManual({ id: mid, adminUid: SUPER, reference: `UTR${n}SAME01`, transferredOn: '2026-11-08', note: 'paid' })
    expect(same).toMatchObject({ ok: true, duplicate: false })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })              // ₹900 reversed once
    const audit = (await db.doc(`adminAuditLogs/manual_refund_completed_${mid}`).get()).data()!
    expect(audit).toMatchObject({ adminUid: SUPER, actorRole: 'super_admin', reason: 'paid',
      metadata: { amountPaise: r.gross, requestedBy: SUPER, completedBy: SUPER, makerChecker: 'same_admin', authorizationModel: 'single_super_admin' } })
    expect(audit.createdAt ?? audit.timestamp ?? audit.at).toBeTruthy()
    // duplicate completions never apply twice
    expect(await completeManual({ id: mid, adminUid: SUPER, reference: `UTR${n}SAME01`, transferredOn: '2026-11-08', note: 'paid' })).toMatchObject({ ok: true, duplicate: true })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    // a distinct approver remains valid (audited as such)
    const r2 = await paidRegistration()
    const q2 = await requestManual({ registrationId: r2.regId, requestKey: `pla5mrs${n}xx`, amountPaise: r2.gross, method: 'upi', recipientName: 'Synthetic Attendee', recipientDetail: 'att@upi', reason: 'Gateway refund impossible (test)', adminUid: SUPER })
    const id2 = q2.ok ? q2.record.id : ''
    expect((await completeManual({ id: id2, adminUid: SUPER2, reference: `UTR${n}OTHER1`, transferredOn: '2026-11-08', note: 'paid' })).ok).toBe(true)
    expect(((await db.doc(`adminAuditLogs/manual_refund_completed_${id2}`).get()).data()!.metadata as Json).makerChecker).toBe('distinct_approver')
  }, T)

  it('F2 · single-admin approval keeps every financial check: a manual refund beyond the charge, or on a payment with a gateway refund, is refused', async () => {
    const r = await paidRegistration()
    const over = await requestManual({ registrationId: r.regId, requestKey: `pla5mro${n}xx`, amountPaise: r.gross + 1, method: 'upi', recipientName: 'Synthetic Attendee', recipientDetail: 'att@upi', reason: 'over the charge (test)', adminUid: SUPER })
    expect(over.ok).toBe(false)
    const g = await paidRegistration()
    h.status = 'processed'
    expect((await refund(g, { amountPaise: 40_000 })).status).toBe(200)                    // a gateway partial refund exists
    const excl = await requestManual({ registrationId: g.regId, requestKey: `pla5mrg${n}xx`, amountPaise: 10_000, method: 'upi', recipientName: 'Synthetic Attendee', recipientDetail: 'att@upi', reason: 'after a gateway refund (test)', adminUid: SUPER })
    expect(excl.ok).toBe(false)
    expect(await wallet(g.organizerUid)).toEqual({ pending: 54_000, available: 0 })        // only the gateway share reversed
  }, T)

  // ═══ PL-A5B · the Super Admin UI control for apply_partial_refund_and_release (UI verdict ⇔ API) ═══════════════
  const holdsPost = async (body: Json, uid: string) => json(await holdsRoute(nreq('http://x/api/admin/finance/refund-holds', await idToken(uid), body)))

  it('G1 · the screen\'s verdict and the route agree: enabled ⇒ the route applies it (one Super Admin, audited); refused ⇒ the same reason', async () => {
    const ok = await paidRegistration()
    const g = external(ok, 40_000)
    await refundEvent('refund.processed', ok, g)
    const view = (await getHold(ok.ptxId))!
    expect(view.partialApplicable).toEqual({ ok: true, why: null, refundId: g.id, amountPaise: 40_000 })
    const res = await holdsPost({ ptxId: ok.ptxId, outcome: 'apply_partial_refund_and_release', reason: 'Dashboard partial refund verified', confirm: true, expectedRefundIds: [g.id], requestId: `pla5g1req${n}x` }, SUPER)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, outcome: 'apply_partial_refund_and_release', releaseStatus: 'pending', reversalNetPaise: 36_000 })
    expect(await wallet(ok.organizerUid)).toEqual({ pending: 54_000, available: 0 })
    const audit = (await db.collection('adminAuditLogs').where('entityId', '==', ok.ptxId).where('action', '==', 'settlement.refund_hold_partial_applied').get()).docs
    expect(audit).toHaveLength(1)
    expect(audit[0].data()).toMatchObject({ adminUid: SUPER, reason: 'Dashboard partial refund verified', metadata: { refundId: g.id, refundGrossPaise: 40_000 } })
    expect(await getHold(ok.ptxId)).toBeNull()                                              // no longer held

    const two = await paidRegistration()
    const a = external(two, 20_000), b = external(two, 10_000)
    await refundEvent('refund.processed', two, a); await refundEvent('refund.processed', two, b)
    const v2 = (await getHold(two.ptxId))!
    expect(v2.partialApplicable).toMatchObject({ ok: false, why: 'not_exactly_one_refund' })
    const refused = await holdsPost({ ptxId: two.ptxId, outcome: 'apply_partial_refund_and_release', reason: 'attempt anyway (test)', confirm: true, expectedRefundIds: [a.id, b.id].sort(), requestId: `pla5g1ref${n}x` }, SUPER)
    expect(refused.status).toBe(409)
    expect(refused.body).toMatchObject({ code: 'PARTIAL_NOT_APPLICABLE', why: 'not_exactly_one_refund' })
    expect(await wallet(two.organizerUid)).toEqual({ pending: NET, available: 0 })
  }, T)

  it('G2 · unauthorized users perform NO financial operation (organizer, staff, plain admin, anonymous)', async () => {
    const r = await paidRegistration()
    const g = external(r, 40_000)
    await refundEvent('refund.processed', r, g)
    const fr = await failedRefund(r)
    const before = await wallet(r.organizerUid)
    for (const uid of [r.organizerUid, `${P}-staff`, `${P}-plainadmin`]) {
      expect((await holdsPost({ ptxId: r.ptxId, outcome: 'apply_partial_refund_and_release', reason: 'not allowed (test)', confirm: true, expectedRefundIds: [g.id], requestId: `pla5g2${uid.length}${n}x` }, uid)).status).toBe(403)
      expect((await retry(fr, uid)).status).toBe(403)
      expect((await json(await refundRoute(nreq(`http://x/api/organizer/registrations/${r.regId}/refund`, await idToken(uid), { reason: 'not allowed (test)' }), { params: Promise.resolve({ registrationId: r.regId }) }))).status).toBe(403)
    }
    expect((await json(await holdsRoute(nreq('http://x/api/admin/finance/refund-holds', null, { ptxId: r.ptxId, outcome: 'record_review', reason: 'anon (test)', confirm: true, expectedRefundIds: [g.id], requestId: `pla5g2anon${n}x` })))).status).toBe(403)
    expect(h.calls).toHaveLength(0)
    expect(await wallet(r.organizerUid)).toEqual(before)
    expect((await ptxOf(r))!.releaseStatus).toBe('held')
  }, T)
})
