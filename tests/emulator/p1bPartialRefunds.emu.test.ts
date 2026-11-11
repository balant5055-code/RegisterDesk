// P1-B — FULL and PARTIAL registration gateway refunds through the ONE protected refund route, proved on REAL Firestore
// + Auth (emulator): the route (claim → gateway → link), the Razorpay webhook (refund.processed / refund.failed), the
// real ledger (F-09 proportional reversal, clawback), the real release job, wallet reconciliation, and the P1 organizer
// request → Super Admin approval workflow. Stubbed: the Razorpay SDK (in memory — no money moves), the webhook secret,
// Sentry, notifications, `after`, the refund route's hourly rate limit. Run in a PRIVATE emulator namespace.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `p1b${process.pid}`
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
        id: paymentId, entity: 'payment', status: 'captured',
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

describeEmu('P1-B · full and partial registration gateway refunds', () => {
  let db: import('firebase-admin/firestore').Firestore
  let auth: import('firebase-admin/auth').Auth
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let reconcile: typeof import('@/lib/reconciliation/wallets').reconcileOneWallet
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let refundRoute: Route<{ registrationId: string }>
  let orgPost: Route<{ registrationId: string }>
  let orgGet: Route<{ registrationId: string }>
  let adminPost: Route<{ id: string }>
  let webhook: (req: NextRequest) => Promise<Response>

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
    ;({ GET: orgGet, POST: orgPost } = await import('@/app/api/organizer/registrations/[registrationId]/refund-requests/route') as never)
    ;({ POST: adminPost } = await import('@/app/api/admin/refund-requests/[id]/route') as never)
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route') as never)
    prevAdmins = process.env.ADMIN_UIDS
    process.env.ADMIN_UIDS = [prevAdmins, SUPER, SUPER2].filter(Boolean).join(',')
    await idToken(SUPER); await idToken(SUPER2)
  }, T)

  afterAll(async () => {
    if (prevAdmins === undefined) delete process.env.ADMIN_UIDS; else process.env.ADMIN_UIDS = prevAdmins
    for (const u of users) await auth.deleteUser(u).catch(() => null)
  }, T)

  beforeEach(() => { h.calls = []; h.status = 'pending'; h.mode = 'ok'; h.lookupFails = false; h.gate = null; h.hidden = new Set(); h.amountRefundedOverride = null })

  // ─── A · FULL ─────────────────────────────────────────────────────────────────────────────────

  it('A1 · full refund with no previous refunds (no amount — the legacy default): unchanged lifecycle', async () => {
    const r = await paidRegistration()
    const res = await refund(r)
    expect(res).toMatchObject({ status: 200, body: { success: true, pending: true, refundAmount: 100_000 } })
    expect(h.calls).toEqual([expect.objectContaining({ amount: 100_000 })])
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refund_pending')
    expect(await confirm(r, res.body.refundId as string)).toBe(200)
    expect((await doc(`registrations/${r.regId}`))).toMatchObject({ paymentStatus: 'refunded' })
    expect((await doc(`platformTransactions/${r.ptxId}`))!.status).toBe('refunded')
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    expect(Object.values(await ops(r))).toEqual([expect.objectContaining({ kind: 'final', status: 'processed', amountPaise: 100_000 })])
    await reconClean(r.organizerUid)
  }, T)

  it('A2 · full refund AFTER a partial: exactly the remaining ₹600; the net reversal totals ₹900', async () => {
    const r = await paidRegistration()
    const p = await refund(r, { amountPaise: 40_000 })
    await confirm(r, p.body.refundId as string)
    expect(await refund(r)).toMatchObject({ status: 409, body: { code: 'AMOUNT_REQUIRED' } })     // never a silent "whatever is left"
    expect(await refund(r, { amountPaise: 60_001 })).toMatchObject({ status: 422, body: { code: 'AMOUNT_EXCEEDS_REFUNDABLE' } })
    const f = await refund(r, { amountPaise: 60_000 })
    expect(f).toMatchObject({ status: 200, body: { success: true, pending: true, refundAmount: 60_000 } })
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refund_pending')
    await confirm(r, f.body.refundId as string)
    expect(await doc(`registrations/${r.regId}`)).toMatchObject({ paymentStatus: 'refunded' })
    expect(await doc(`platformTransactions/${r.ptxId}`)).toMatchObject({ status: 'refunded', gatewayPartialRefund: { reversedNetPaise: 36_000, refundedGrossPaise: 40_000 } })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    expect(h.calls.map(c => c.amount)).toEqual([40_000, 60_000])
    await reconClean(r.organizerUid)
  }, T)

  // ─── B · PARTIAL ──────────────────────────────────────────────────────────────────────────────

  it('B1 · one partial (₹400 of ₹1,000, unreleased): held while pending; confirmed → ₹360 reversed from pending, ₹28 fee share tracked, hold lifted, release pays ₹540', async () => {
    const r = await paidRegistration()
    const res = await refund(r, { amountPaise: 40_000 })
    expect(res).toMatchObject({ status: 200, body: { success: true, pending: true, partial: true, refundAmount: 40_000 } })
    const opId = res.body.operationId as string
    expect(h.calls[0]).toMatchObject({ amount: 40_000, notes: { refundOperationId: opId } })
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('paid')
    expect(await doc(`platformTransactions/${r.ptxId}`)).toMatchObject({ releaseStatus: 'held', releaseHold: { placedBy: 'refund_operation', refundOperationIds: [opId], refundIds: [res.body.refundId] } })
    expect((await ops(r))[opId]).toMatchObject({ status: 'initiated', kind: 'partial', amountPaise: 40_000, refundId: res.body.refundId })
    // F · a pending partial blocks release
    await releaseNow(r)
    expect((await doc(`platformTransactions/${r.ptxId}`))!.releaseStatus).toBe('held')
    expect(await wallet(r.organizerUid)).toEqual({ pending: 90_000, available: 0 })

    expect(await confirm(r, res.body.refundId as string)).toBe(200)
    expect(await confirm(r, res.body.refundId as string)).toBe(200)                                   // duplicate: nothing more
    expect(await partialRow(r, res.body.refundId as string)).toMatchObject({ netSettlementPaise: -36_000, refundGrossPaise: 40_000, platformFeeReversalPaise: 2_800, status: 'refunded' })
    const ptx = (await doc(`platformTransactions/${r.ptxId}`))!
    expect(ptx).toMatchObject({ status: 'completed', releaseStatus: 'pending', gatewayPartialRefund: { reversedNetPaise: 36_000, refundedGrossPaise: 40_000, platformFeeReversedPaise: 2_800 } })
    expect(ptx.releaseHold).toBeUndefined()
    expect(await wallet(r.organizerUid)).toEqual({ pending: 54_000, available: 0 })
    const rec = (await doc(`registrationRefunds/${res.body.refundId}`))!
    expect(rec).toMatchObject({ status: 'processed' }); expect(rec.reviewOpen).toBeUndefined()
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('paid')
    await reconClean(r.organizerUid)
    await releaseNow(r)
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 54_000 })
    await reconClean(r.organizerUid)
  }, T)

  it('B2 · ₹400 → ₹300 → final ₹300 (each processed at once): ₹360 + ₹270 + ₹270 = ₹900; a further refund is refused', async () => {
    h.status = 'processed'
    const r = await paidRegistration()
    const a = await refund(r, { amountPaise: 40_000 })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 54_000, available: 0 })
    const b = await refund(r, { amountPaise: 30_000 })
    expect(await partialRow(r, b.body.refundId as string)).toMatchObject({ netSettlementPaise: -27_000, platformFeeReversalPaise: 2_100 })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 27_000, available: 0 })
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('paid')
    const c = await refund(r, { amountPaise: 30_000 })
    expect(c).toMatchObject({ status: 200, body: { success: true, refundAmount: 30_000 } })
    expect(c.body.partial).toBeUndefined()                                                             // the final refund
    expect(await doc(`registrations/${r.regId}`)).toMatchObject({ paymentStatus: 'refunded' })
    expect(await doc(`platformTransactions/${r.ptxId}`)).toMatchObject({ status: 'refunded', gatewayPartialRefund: { reversedNetPaise: 63_000, platformFeeReversedPaise: 4_900 } })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    // the gateway's echoes change nothing
    for (const x of [a, b, c]) await refundEvent('refund.processed', r, gwRefund(x.body.refundId as string))
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    expect(await refund(r, { amountPaise: 1 })).toMatchObject({ status: 409 })
    expect(h.calls.map(x => x.amount)).toEqual([40_000, 30_000, 30_000])
    await reconClean(r.organizerUid)
  }, T)

  it('B3 · zero, negative, fractional, string and over-remaining amounts are refused before anything is reserved', async () => {
    const r = await paidRegistration()
    for (const amountPaise of [0, -100, 10.5, '30000']) expect(await refund(r, { amountPaise })).toMatchObject({ status: 400, body: { code: 'INVALID_AMOUNT' } })
    expect(await refund(r, { amountPaise: 100_001 })).toMatchObject({ status: 422, body: { code: 'AMOUNT_EXCEEDS_REFUNDABLE' } })
    expect(await refund(r, { amountPaise: 1, operationKey: 'bad key!' })).toMatchObject({ status: 400, body: { code: 'INVALID_OPERATION_KEY' } })
    expect(await ops(r)).toEqual({})
    expect(h.calls).toHaveLength(0)
    expect((await doc(`platformTransactions/${r.ptxId}`))!.releaseStatus).toBe('pending')
  }, T)

  it('B4 · paise precision: ₹10.00 charge, 889 net, refunds 333 + 333 + 334 → reversals sum to exactly 889', async () => {
    h.status = 'processed'
    const r = await paidRegistration({ gross: 1_000, platform: 81, gw: 30 })
    const a = await refund(r, { amountPaise: 333 })
    const b = await refund(r, { amountPaise: 333 })
    await refund(r, { amountPaise: 334 })
    const ra = (await partialRow(r, a.body.refundId as string))!.netSettlementPaise as number
    const rb = (await partialRow(r, b.body.refundId as string))!.netSettlementPaise as number
    expect(ra).toBe(-Math.round(889 * 333 / 1000))
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    expect(-(ra + rb)).toBe(((await doc(`platformTransactions/${r.ptxId}`))!.gatewayPartialRefund as Json).reversedNetPaise)
    await reconClean(r.organizerUid)
  }, T)

  // ─── C · CONCURRENCY ──────────────────────────────────────────────────────────────────────────

  it('C1 · two simultaneous ₹600 partials of a ₹1,000 payment: exactly one is reserved and sent', async () => {
    const r = await paidRegistration()
    const out = await Promise.all([refund(r, { amountPaise: 60_000 }), refund(r, { amountPaise: 60_000 })])
    expect(out.map(x => x.status).sort()).toEqual([200, 422])
    expect(h.calls).toHaveLength(1)
    expect(Object.values(await ops(r))).toHaveLength(1)
  }, T)

  it('C2 · a concurrent partial and full refund: one wins, nothing over-refunds', async () => {
    const r = await paidRegistration()
    const out = await Promise.all([refund(r, { amountPaise: 40_000 }), refund(r)])
    expect(out.filter(x => x.status === 200)).toHaveLength(1)
    expect(out.find(x => x.status !== 200)!.status).toBeGreaterThanOrEqual(409)
    expect(h.calls).toHaveLength(1)
  }, T)

  it('C3 · duplicate retries of ONE operation (same key): a concurrent one is refused, a later one returns the recorded outcome — one gateway refund', async () => {
    const r = await paidRegistration()
    const key = `${P}keyC3x`
    let open!: () => void
    h.gate = new Promise<void>(res => { open = res })
    const first = refund(r, { amountPaise: 25_000, operationKey: key })
    await new Promise(res => setTimeout(res, 300))
    expect(await refund(r, { amountPaise: 25_000, operationKey: key })).toMatchObject({ status: 409, body: { code: 'REFUND_IN_PROGRESS' } })
    open(); h.gate = null
    expect(await first).toMatchObject({ status: 200, body: { success: true, operationId: key } })
    expect(await refund(r, { amountPaise: 25_000, operationKey: key })).toMatchObject({ status: 200, body: { success: true, pending: true, operationId: key } })
    expect(await refund(r, { amountPaise: 26_000, operationKey: key })).toMatchObject({ status: 409, body: { code: 'OPERATION_CONFLICT' } })
    expect(h.calls).toHaveLength(1)
  }, T)

  it('C4 · gateway succeeded but the response was lost: the amount stays reserved; the retry REUSES that refund (looked up by its operation id)', async () => {
    const r = await paidRegistration()
    const key = `${P}keyC4x`
    h.mode = 'lost'
    expect(await refund(r, { amountPaise: 40_000, operationKey: key })).toMatchObject({ status: 503, body: { code: 'GATEWAY_OUTCOME_UNKNOWN' } })
    h.mode = 'ok'
    expect((await ops(r))[key]).toMatchObject({ status: 'initiating', refundId: null })
    expect(await refund(r, { amountPaise: 60_001 })).toMatchObject({ status: 422 })                  // ₹400 still reserved
    expect(await refund(r, { amountPaise: 40_000, operationKey: key })).toMatchObject({ status: 409, body: { code: 'REFUND_IN_PROGRESS' } })  // lease
    await db.doc(`paymentIntents/${r.orderId}`).update({ [`refundOperations.${key}.leaseUntilMs`]: 0 })
    h.lookupFails = true
    expect(await refund(r, { amountPaise: 40_000, operationKey: key })).toMatchObject({ status: 503 })   // cannot see the gateway: never creates blind
    h.lookupFails = false
    await db.doc(`paymentIntents/${r.orderId}`).update({ [`refundOperations.${key}.leaseUntilMs`]: 0 })
    const again = await refund(r, { amountPaise: 40_000, operationKey: key })
    expect(again).toMatchObject({ status: 200, body: { success: true } })
    expect(h.calls).toHaveLength(1)                                                                   // created ONCE, reused
    expect((await ops(r))[key]).toMatchObject({ status: 'initiated', refundId: again.body.refundId })
  }, T)

  it('C5 · a gateway REFUSAL (4xx) releases the reservation and the operation\'s own hold', async () => {
    const r = await paidRegistration()
    h.mode = 'refused'
    expect(await refund(r, { amountPaise: 40_000 })).toMatchObject({ status: 502 })
    h.mode = 'ok'
    expect(Object.values(await ops(r))).toEqual([expect.objectContaining({ status: 'failed' })])
    const ptx = (await doc(`platformTransactions/${r.ptxId}`))!
    expect(ptx.releaseStatus).toBe('pending'); expect(ptx.releaseHold).toBeUndefined()
    expect(await refund(r, { amountPaise: 100_000 })).toMatchObject({ status: 200 })                 // the full balance is free again
  }, T)

  // ─── D · F-09 ─────────────────────────────────────────────────────────────────────────────────

  it('D1 · refund AFTER payout: the share is debited from what is available, the rest becomes clawback debt — once, even on redelivery', async () => {
    const r = await paidRegistration()
    await releaseNow(r)
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 90_000 })
    // ₹800 of the ₹900 was paid out to the organizer
    await db.doc(`organizerRevenueWallets/${r.organizerUid}`).update({ availablePaise: 10_000, settledPaise: 80_000 })
    const res = await refund(r, { amountPaise: 40_000 })
    expect((await doc(`platformTransactions/${r.ptxId}`))!.releaseStatus).toBe('released')          // nothing to hold
    await confirm(r, res.body.refundId as string)
    await confirm(r, res.body.refundId as string)
    const claw = (await doc(`walletClawbacks/clawback_ptx_${r.regId}_partial_${res.body.refundId}`))!
    expect(claw).toMatchObject({ outstandingAmountPaise: 26_000 })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    expect((await db.collection('walletClawbacks').where('sourceId', '==', r.regId).get()).size).toBe(1)
  }, T)

  // ─── E · WEBHOOK ──────────────────────────────────────────────────────────────────────────────

  it('E1 · refund.failed (twice) for a pending partial: reservation freed, hold KEPT for review, nothing reversed', async () => {
    const r = await paidRegistration()
    const res = await refund(r, { amountPaise: 40_000 })
    const g = gwRefund(res.body.refundId as string); g.status = 'failed'
    expect(await refundEvent('refund.failed', r, g)).toBe(200)
    expect(await refundEvent('refund.failed', r, g)).toBe(200)
    expect(Object.values(await ops(r))[0]).toMatchObject({ status: 'failed' })
    expect(await doc(`registrationRefunds/${g.id}`)).toMatchObject({ status: 'failed', reviewOpen: true, reviewReasons: ['failed_while_pending'] })
    expect(await doc(`platformTransactions/${r.ptxId}`)).toMatchObject({ releaseStatus: 'held', releaseHold: { placedBy: 'refund_operation' } })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 90_000, available: 0 })
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('paid')
    expect(await refund(r, { amountPaise: 100_000 })).toMatchObject({ status: 200 })                 // the balance is whole again
  }, T)

  it('E2 · out of order: refund.failed AFTER processed never undoes the accounting — it is flagged', async () => {
    const r = await paidRegistration()
    const res = await refund(r, { amountPaise: 40_000 })
    await confirm(r, res.body.refundId as string)
    expect(await refundEvent('refund.failed', r, { ...gwRefund(res.body.refundId as string), status: 'failed' })).toBe(200)
    expect(await doc(`registrationRefunds/${res.body.refundId}`)).toMatchObject({ status: 'processed', reviewOpen: true, reviewReasons: ['failed_after_processed'] })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 54_000, available: 0 })
  }, T)

  it('E3 · two partial refunds confirmed in REVERSE order: each accounted once; the hold lifts only when both are done', async () => {
    const r = await paidRegistration()
    const a = await refund(r, { amountPaise: 40_000 })
    const b = await refund(r, { amountPaise: 30_000 })
    expect((await doc(`platformTransactions/${r.ptxId}`))!.releaseHold).toMatchObject({ refundOperationIds: [a.body.operationId, b.body.operationId] })
    await confirm(r, b.body.refundId as string)
    expect(await doc(`platformTransactions/${r.ptxId}`)).toMatchObject({ releaseStatus: 'held', releaseHold: { placedBy: 'refund_operation' } })   // A still pending
    expect(await wallet(r.organizerUid)).toEqual({ pending: 63_000, available: 0 })
    await confirm(r, a.body.refundId as string)
    const ptx = (await doc(`platformTransactions/${r.ptxId}`))!
    expect(ptx.releaseHold).toBeUndefined(); expect(ptx.releaseStatus).toBe('pending')
    expect(await wallet(r.organizerUid)).toEqual({ pending: 27_000, available: 0 })
    expect(await partialRow(r, b.body.refundId as string)).toMatchObject({ netSettlementPaise: -27_000 })
    expect(await partialRow(r, a.body.refundId as string)).toMatchObject({ netSettlementPaise: -36_000 })
    await reconClean(r.organizerUid)
  }, T)

  it('E4 · the webhook arrives after the status write was LOST (refund id never linked): matched by its notes, accounted once', async () => {
    const r = await paidRegistration()
    h.mode = 'lost'
    const res = await refund(r, { amountPaise: 40_000, operationKey: `${P}keyE4x` })
    expect(res.status).toBe(503)
    h.mode = 'ok'
    const g = [...(h.refunds.get(r.paymentId) ?? [])][0]
    g.status = 'processed'
    expect(await refundEvent('refund.processed', r, g)).toBe(200)
    expect((await ops(r))[`${P}keyE4x`]).toMatchObject({ status: 'processed', refundId: g.id })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 54_000, available: 0 })
    expect((await doc(`registrationRefunds/${g.id}`))!.reviewOpen).toBeUndefined()
  }, T)

  it('E5 · recovery after a MISSED webhook: a retry of the same operation reads the gateway and accounts it (no new refund)', async () => {
    const r = await paidRegistration()
    const key = `${P}keyE5x`
    const res = await refund(r, { amountPaise: 40_000, operationKey: key })
    gwRefund(res.body.refundId as string).status = 'processed'                                        // the gateway finished; no webhook
    expect(await refund(r, { amountPaise: 40_000, operationKey: key })).toMatchObject({ status: 200, body: { success: true, partial: true } })
    expect((await ops(r))[key]).toMatchObject({ status: 'processed' })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 54_000, available: 0 })
    expect(h.calls).toHaveLength(1)
    expect(await confirm(r, res.body.refundId as string)).toBe(200)                                   // the late webhook: duplicate
    expect(await wallet(r.organizerUid)).toEqual({ pending: 54_000, available: 0 })
  }, T)

  // ─── F · SETTLEMENT ───────────────────────────────────────────────────────────────────────────

  it('F1 · an independent hold survives: the refund hold is removed but the row stays held (cancellation hold)', async () => {
    const r = await paidRegistration()
    const res = await refund(r, { amountPaise: 40_000 })
    await db.doc(`platformTransactions/${r.ptxId}`).update({ cancellationHold: { reason: 'test', heldAt: new Date() } })
    await confirm(r, res.body.refundId as string)
    const ptx = (await doc(`platformTransactions/${r.ptxId}`))!
    expect(ptx.releaseHold).toBeUndefined()
    expect(ptx.releaseStatus).toBe('held')
    await releaseNow(r)
    expect((await doc(`platformTransactions/${r.ptxId}`))!.releaseStatus).toBe('held')
  }, T)

  it('F2 · a hold placed by someone else (an existing refund review) is never lifted by an operation', async () => {
    const r = await paidRegistration()
    await db.doc(`platformTransactions/${r.ptxId}`).update({ releaseStatus: 'held', releaseHold: { reason: 'refund_review', refundIds: ['rfnd_external'], heldAt: new Date() } })
    const res = await refund(r, { amountPaise: 40_000 })
    await confirm(r, res.body.refundId as string)
    expect(await doc(`platformTransactions/${r.ptxId}`)).toMatchObject({ releaseStatus: 'held', releaseHold: { refundIds: ['rfnd_external'] } })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 54_000, available: 0 })
  }, T)

  // ─── G · P1 WORKFLOW ──────────────────────────────────────────────────────────────────────────

  const orgRequest = async (r: Reg, amountPaise: number) => json(await orgPost(nreq(`http://x/api`, await idToken(r.organizerUid), {
    amountPaise, reason: 'Attendee downgraded their pass', requestKey: `${P}rk${String(++n).padStart(6, '0')}`,
  }), { params: Promise.resolve({ registrationId: r.regId }) }))
  const act = async (id: string, body: Json, uid = SUPER) => json(await adminPost(nreq('http://x/api', await idToken(uid), body), { params: Promise.resolve({ id }) }))
  const approve = (id: string, uid = SUPER) => act(id, { action: 'approve', reason: 'Verified partial refund due', confirm: true }, uid)
  const reqDoc = (id: string) => doc(`organizerRefundRequests/${id}`)

  it('G1 · organizer partial request → Super Admin approval → EXACTLY that amount reaches the gateway; processing until confirmed, then processed', async () => {
    const r = await paidRegistration()
    const q = await orgRequest(r, 40_000)
    expect(q).toMatchObject({ status: 201, body: { request: { refundType: 'partial', gatewayApprovable: true } } })
    const id = (q.body.request as Json).requestId as string
    const [a, b] = await Promise.all([approve(id, SUPER), approve(id, SUPER2)])                      // duplicate approval
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect(h.calls).toEqual([expect.objectContaining({ amount: 40_000, notes: expect.objectContaining({ refundOperationId: `rr_${id}` }) })])
    expect(await reqDoc(id)).toMatchObject({ status: 'processing', approvedPaise: 40_000 })
    const view = await json(await orgGet(nreq('http://x/api', await idToken(r.organizerUid)), { params: Promise.resolve({ registrationId: r.regId }) }))
    expect((view.body.requests as Json[])[0]).toMatchObject({ requestId: id, status: 'processing' })
    await confirm(r, h.calls.length ? gwRefund((await reqDoc(id))!.gatewayRefundId as string).id : '')
    const view2 = await json(await orgGet(nreq('http://x/api', await idToken(r.organizerUid)), { params: Promise.resolve({ registrationId: r.regId }) }))
    expect((view2.body.requests as Json[])[0]).toMatchObject({ requestId: id, status: 'processed' })
    expect(view2.body.eligibility).toMatchObject({ eligible: true, previouslyRefundedPaise: 40_000, remainingPaise: 60_000 })
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('paid')
    expect(await wallet(r.organizerUid)).toEqual({ pending: 54_000, available: 0 })
    // the organizer can then request the rest, and its approval completes the refund
    const q2 = await orgRequest(r, 60_000)
    const id2 = (q2.body.request as Json).requestId as string
    expect((await approve(id2)).status).toBe(200)
    expect(await reqDoc(id2)).toMatchObject({ status: 'processing' })
    await confirm(r, (await reqDoc(id2))!.gatewayRefundId as string)
    expect(await reqDoc(id2)).toMatchObject({ status: 'processed' })                                 // the webhook syncs it
    expect(await doc(`registrations/${r.regId}`)).toMatchObject({ paymentStatus: 'refunded' })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    await reconClean(r.organizerUid)
  }, T)

  it('G2 · another refund changed the balance after the request: approval is refused for review (nothing sent)', async () => {
    h.status = 'processed'
    const r = await paidRegistration()
    const q = await orgRequest(r, 40_000)
    const id = (q.body.request as Json).requestId as string
    expect((await refund(r, { amountPaise: 10_000 })).status).toBe(200)                              // a direct Super Admin refund meanwhile
    expect(await approve(id)).toMatchObject({ status: 409, body: { code: 'BALANCE_CHANGED' } })
    expect(await reqDoc(id)).toMatchObject({ status: 'pending_review' })
    expect(h.calls).toHaveLength(1)
  }, T)

  it('G3 · approval whose gateway answer was lost: the request stays approved; Retry resumes the SAME refund (one gateway refund) → processing → processed', async () => {
    const r = await paidRegistration()
    const id = ((await orgRequest(r, 40_000)).body.request as Json).requestId as string
    h.mode = 'lost'
    const a = await approve(id)
    h.mode = 'ok'
    expect(a.body.outcome).toMatchObject({ kind: 'unknown' })
    expect(await reqDoc(id)).toMatchObject({ status: 'approved' })
    expect(await act(id, { action: 'withdraw', reason: 'try to withdraw blind', confirm: true })).toMatchObject({ status: 409, body: { code: 'REFUND_MAY_HAVE_STARTED' } })
    await db.doc(`paymentIntents/${r.orderId}`).update({ [`refundOperations.rr_${id}.leaseUntilMs`]: 0 })
    const retry = await act(id, { action: 'retry', reason: 'Gateway answer was lost' })
    expect(retry.body.outcome).toMatchObject({ kind: 'accepted' })
    expect(h.calls).toHaveLength(1)
    expect(await reqDoc(id)).toMatchObject({ status: 'processing' })
    // the webhook is missed: Retry on the processing partial re-reads the gateway and completes it
    gwRefund((await reqDoc(id))!.gatewayRefundId as string).status = 'processed'
    expect((await act(id, { action: 'retry', reason: 'Re-check the gateway' })).status).toBe(200)
    expect(await reqDoc(id)).toMatchObject({ status: 'processed' })
    expect(h.calls).toHaveLength(1)
    expect(await wallet(r.organizerUid)).toEqual({ pending: 54_000, available: 0 })
  }, T)

  // ─── R · P1-B review: retry safety with a STALE gateway listing ───────────────────────────────

  const expireLease = (r: Reg, opId: string) => db.doc(`paymentIntents/${r.orderId}`).update({ [`refundOperations.${opId}.leaseUntilMs`]: 0 })
  const ageAttempt = (r: Reg, opId: string) => db.doc(`paymentIntents/${r.orderId}`).update({ [`refundOperations.${opId}.gatewayAttemptedAtMs`]: Date.now() - 2 * 60 * 60 * 1000 })

  it('R1 · response lost + STALE listing + lease expired: the retry sends NOTHING (amount stays reserved); the refund.created event then links it', async () => {
    const r = await paidRegistration()
    const key = `${P}keyR1x`
    h.mode = 'lost'
    expect(await refund(r, { amountPaise: 40_000, operationKey: key })).toMatchObject({ status: 503, body: { code: 'GATEWAY_OUTCOME_UNKNOWN' } })
    h.mode = 'ok'
    const created = (h.refunds.get(r.paymentId) ?? [])[0]
    h.hidden.add(created.id)                                                                           // the list does not show it yet
    expect((await ops(r))[key]).toMatchObject({ status: 'initiating', refundId: null, gatewayAttemptedAtMs: expect.any(Number) })
    await expireLease(r, key)
    for (let i = 0; i < 3; i++) {
      expect(await refund(r, { amountPaise: 40_000, operationKey: key })).toMatchObject({ status: 503, body: { code: 'GATEWAY_OUTCOME_UNKNOWN' } })
      await expireLease(r, key)
    }
    expect(h.calls).toHaveLength(1)                                                                    // NEVER a second gateway refund
    expect(await refund(r, { amountPaise: 60_001 })).toMatchObject({ status: 422 })                   // ₹400 still reserved
    expect((await doc(`platformTransactions/${r.ptxId}`))!.releaseStatus).toBe('held')
    // the gateway's own event names the operation: linked (no list needed)
    const body = JSON.stringify({ event: 'refund.created', payload: {
      refund: { entity: { id: created.id, entity: 'refund', amount: 40_000, currency: 'INR', payment_id: r.paymentId, notes: created.notes, status: 'pending', created_at: Math.floor(Date.now() / 1000) } },
      payment: { entity: { id: r.paymentId, entity: 'payment', amount: r.gross, currency: 'INR', status: 'captured', order_id: r.orderId } },
    } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    expect((await webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))).status).toBe(200)
    expect((await ops(r))[key]).toMatchObject({ status: 'initiated', refundId: created.id })
    expect(await refund(r, { amountPaise: 40_000, operationKey: key })).toMatchObject({ status: 200, body: { pending: true, refundId: created.id } })
    expect(h.calls).toHaveLength(1)
  }, T)

  it('R2 · a stale listing is NOT evidence of "no refund": concluding is refused while the payment counter disagrees', async () => {
    const r = await paidRegistration()
    const id = ((await orgRequest(r, 40_000)).body.request as Json).requestId as string
    h.mode = 'lost'
    expect((await approve(id)).body.outcome).toMatchObject({ kind: 'unknown' })
    h.mode = 'ok'
    h.hidden.add((h.refunds.get(r.paymentId) ?? [])[0].id)
    // too recent first
    expect(await act(id, { action: 'conclude', reason: 'Gateway shows nothing', confirm: true, dashboardVerified: true })).toMatchObject({ status: 409, body: { code: 'NO_STRONG_EVIDENCE' } })
    await ageAttempt(r, `rr_${id}`); await expireLease(r, `rr_${id}`)
    // the list is stale, but amount_refunded (₹400) disagrees with it (₹0): refused, still reserved
    const out = await act(id, { action: 'conclude', reason: 'Gateway shows nothing', confirm: true, dashboardVerified: true })
    expect(out).toMatchObject({ status: 409, body: { code: 'NO_STRONG_EVIDENCE' } })
    expect(String(out.body.error)).toMatch(/listing_disagrees_with_payment/)
    expect(await reqDoc(id)).toMatchObject({ status: 'approved' })
    expect((await ops(r))[`rr_${id}`]).toMatchObject({ status: 'initiating' })
    expect((await act(id, { action: 'retry', reason: 'retry blind' })).body.outcome).toMatchObject({ kind: 'unknown' })
    expect(h.calls).toHaveLength(1)
  }, T)

  it('R3 · the call never reached Razorpay: fail closed until a Super Admin concludes on agreeing evidence — then the amount is free', async () => {
    const r = await paidRegistration()
    const id = ((await orgRequest(r, 40_000)).body.request as Json).requestId as string
    h.mode = 'unreached'
    expect((await approve(id)).body.outcome).toMatchObject({ kind: 'unknown' })
    h.mode = 'ok'
    await expireLease(r, `rr_${id}`)
    expect((await act(id, { action: 'retry', reason: 'retry' })).body.outcome).toMatchObject({ kind: 'unknown' })   // nothing sent blind
    expect(h.calls).toHaveLength(0)
    expect(await act(id, { action: 'conclude', reason: 'no refund', confirm: false })).toMatchObject({ status: 400, body: { code: 'CONFIRMATION_REQUIRED' } })
    await ageAttempt(r, `rr_${id}`); await expireLease(r, `rr_${id}`)
    // P1 final review — the gateway reads are necessary, not sufficient: the Super Admin must attest the Dashboard check
    expect(await act(id, { action: 'conclude', reason: 'Gateway list and payment agree: no refund', confirm: true })).toMatchObject({ status: 400, body: { code: 'DASHBOARD_VERIFICATION_REQUIRED' } })
    expect((await ops(r))[`rr_${id}`]).toMatchObject({ status: 'initiating' })                          // still reserved
    expect(await act(id, { action: 'conclude', reason: 'Gateway list and payment agree: no refund', confirm: true, dashboardVerified: true })).toMatchObject({ status: 200, body: { request: { status: 'failed' } } })
    expect((await ops(r))[`rr_${id}`]).toMatchObject({ status: 'failed', concluded: { evidence: { ok: true, listedLiveRefundsPaise: 0, paymentAmountRefundedPaise: 0 } } })
    const ptx = (await doc(`platformTransactions/${r.ptxId}`))!
    expect(ptx.releaseHold).toBeUndefined(); expect(ptx.releaseStatus).toBe('pending')
    expect(await refund(r, { amountPaise: 100_000 })).toMatchObject({ status: 200 })                 // the whole balance is free again
    expect(h.calls).toHaveLength(1)
  }, T)

  it('R4 · a FULL refund whose response was lost also fails closed: it stays refund_pending (no blind retry) and the webhook finishes it', async () => {
    const r = await paidRegistration()
    h.mode = 'lost'
    expect(await refund(r)).toMatchObject({ status: 503, body: { code: 'GATEWAY_OUTCOME_UNKNOWN' } })
    h.mode = 'ok'
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refund_pending')
    expect(await refund(r)).toMatchObject({ status: 409 })                                            // in progress — nothing sent
    expect(h.calls).toHaveLength(1)
    const g = (h.refunds.get(r.paymentId) ?? [])[0]
    expect(await confirm(r, g.id)).toBe(200)
    expect(await doc(`registrations/${r.regId}`)).toMatchObject({ paymentStatus: 'refunded', refundAmount: 100_000 })
    expect(await wallet(r.organizerUid)).toEqual({ pending: 0, available: 0 })
    await reconClean(r.organizerUid)
  }, T)

  // ─── K · P1-B review: cumulative refunded amounts ─────────────────────────────────────────────

  async function creditVerdict(r: Reg) {
    const { decideRegistrationCredit } = await import('@/lib/payments/registrationCreditGuard')
    const reg = (await doc(`registrations/${r.regId}`))!
    const intent = (await doc(`paymentIntents/${r.orderId}`))!
    const recs = (await db.collection('registrationRefunds').where('registrationId', '==', r.regId).get()).docs
    return decideRegistrationCredit({
      paymentId: r.paymentId,
      registration: { exists: true, paymentStatus: reg.paymentStatus, refundId: reg.refundId, refundAmount: reg.refundAmount, refundMethod: reg.refundMethod, manualRefunds: reg.manualRefunds },
      intent: { exists: true, ...intent },
      refundRecords: recs.map(d => ({ id: d.id, status: d.get('status'), amountPaise: d.get('amountPaise'), gatewayPaymentId: d.get('gatewayPaymentId') })),
      refundRecordsComplete: true,
    } as never)
  }
  async function ledgerTotal(r: Reg) {
    const { listOrganizerRefunds } = await import('@/lib/refunds/registrationRefunds')
    const read = await listOrganizerRefunds(r.organizerUid)
    return read.records.filter(x => x.registrationId === r.regId).reduce((s, x) => s + x.amountPaise, 0)
  }

  it('K1 · ₹400 + ₹300 + ₹300 (confirmed by webhook): every total-refunded figure is ₹1,000 — never the last ₹300; in-flight refunds count nowhere', async () => {
    const { totalRefundedPaise, refundLabel } = await import('@/lib/registrations/paymentDisplay')
    const r = await paidRegistration()
    const a = await refund(r, { amountPaise: 40_000 })
    // in flight: no record, no mirror, nothing in any total
    expect(await doc(`registrationRefunds/${a.body.refundId}`)).toBeUndefined()
    expect(totalRefundedPaise((await doc(`registrations/${r.regId}`))!)).toBe(0)
    expect(await ledgerTotal(r)).toBe(0)
    await confirm(r, a.body.refundId as string)
    await confirm(r, a.body.refundId as string)                                                         // duplicate event: no double count
    const b = await refund(r, { amountPaise: 30_000 })
    await confirm(r, b.body.refundId as string)
    let reg = (await doc(`registrations/${r.regId}`))!
    expect(reg).toMatchObject({ paymentStatus: 'paid', gatewayRefundedPaise: 70_000 })
    expect(totalRefundedPaise(reg)).toBe(70_000)
    expect(refundLabel(reg)).toBe('Partially refunded')
    expect(await ledgerTotal(r)).toBe(70_000)
    expect(await creditVerdict(r)).toMatchObject({ action: 'hold', reason: 'partial_refund' })
    const c = await refund(r, { amountPaise: 30_000 })                                                 // the final refund
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refund_pending')
    await confirm(r, c.body.refundId as string)
    reg = (await doc(`registrations/${r.regId}`))!
    expect(reg).toMatchObject({ paymentStatus: 'refunded', refundAmount: 100_000, gatewayRefundedPaise: 100_000, refundId: c.body.refundId })
    expect(totalRefundedPaise(reg)).toBe(100_000)
    expect(refundLabel(reg)).toBe('Refunded')
    expect(await ledgerTotal(r)).toBe(100_000)
    expect((await doc(`paymentIntents/${r.orderId}`))).toMatchObject({ gatewayRefundFullBy: c.body.refundId })
    expect(await creditVerdict(r)).toEqual({ action: 'skip', reason: 'registration_refunded' })
    // the refund email reads the registration's refundAmount: the total
    expect(reg.refundAmount).toBe(100_000)
  }, T)

  it('K2 · the same sequence processed at once (route finalizes the last): intent and registration both carry the ₹1,000 total', async () => {
    h.status = 'processed'
    const { totalRefundedPaise } = await import('@/lib/registrations/paymentDisplay')
    const r = await paidRegistration()
    await refund(r, { amountPaise: 40_000 })
    await refund(r, { amountPaise: 30_000 })
    const c = await refund(r, { amountPaise: 30_000 })
    const reg = (await doc(`registrations/${r.regId}`))!
    expect(reg).toMatchObject({ paymentStatus: 'refunded', refundAmount: 100_000, refundId: c.body.refundId })
    expect(totalRefundedPaise(reg)).toBe(100_000)
    expect(await doc(`paymentIntents/${r.orderId}`)).toMatchObject({ refundAmount: 100_000, refundId: c.body.refundId })
    // the gateway's echoes arrive later: counted once each; the guard then sees a conclusive, consistent full refund
    for (const g of h.refunds.get(r.paymentId) ?? []) await refundEvent('refund.processed', r, g)
    expect(await ledgerTotal(r)).toBe(100_000)
    expect((await doc(`registrations/${r.regId}`))!.gatewayRefundedPaise).toBe(100_000)
    expect(await creditVerdict(r)).toEqual({ action: 'skip', reason: 'registration_refunded' })
  }, T)

  it('T1 · a FULL refund the gateway only ACCEPTED (pending) is not a completed refund in any total until it is confirmed', async () => {
    const { totalRefundedPaise, refundLabel } = await import('@/lib/registrations/paymentDisplay')
    const r = await paidRegistration()
    const res = await refund(r)                                                                         // legacy full refund, pending at the gateway
    expect(res).toMatchObject({ status: 200, body: { pending: true } })
    expect(await doc(`registrationRefunds/${res.body.refundId}`)).toMatchObject({ status: 'linked', metadata: { gatewayStatus: 'pending' } })
    let reg = (await doc(`registrations/${r.regId}`))!
    expect(refundLabel(reg)).toBe('Refund pending')
    expect(totalRefundedPaise(reg)).toBe(0)
    expect(await ledgerTotal(r)).toBe(0)                                                                // dashboard / analytics / reports
    await confirm(r, res.body.refundId as string)
    reg = (await doc(`registrations/${r.regId}`))!
    expect(totalRefundedPaise(reg)).toBe(100_000)
    expect(await ledgerTotal(r)).toBe(100_000)
    expect(refundLabel(reg)).toBe('Refunded')
  }, T)
})
