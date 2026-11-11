// P1 — organizer refund REQUESTS and Super Admin approval, proved on REAL Firestore + Auth (emulator) through the
// REAL routes: the organizer refund-requests route, the Super Admin list / detail / action routes, the EXISTING
// protected gateway refund route (invoked by an approval — never a second refund path) and the Razorpay webhook.
// Organizers request; only a Super Admin approves; completion comes from the gateway (webhook / reconciliation).
// Stubbed: the Razorpay SDK (in memory — no money moves), the webhook secret, Sentry, notifications, `after`.
// Isolated pid-suffixed ids. Run in a PRIVATE emulator namespace (GCLOUD_PROJECT=demo-registerdesk-private-…).

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `p1r${process.pid}`
const WHSEC = 'p1_webhook_secret'

const h = vi.hoisted(() => ({
  refunds: new Map<string, Array<{ id: string; amount: number; status: string; payment_id: string }>>(),
  refundCalls: [] as Array<{ paymentId: string; amount: number }>,
  /** gateway refund ids are unique for the whole run (a reused id would collide with an earlier test's refund) */
  seq: 0,
  lastRefundId: '',
  refundStatus: 'pending' as 'pending' | 'processed' | 'failed',
  refundThrows: false,
  /** the gateway refund call waits on this (an approval is then paused AFTER its claim) */
  gate: null as null | Promise<void>,
  /** the request-status write after the gateway answered fails once (a crash between the two) */
  failRecordOnce: false,
  failSyncOnce: false,
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_p1', RAZORPAY_KEY_SECRET: 'p1_key_secret',
  razorpay: {
    payments: {
      refund: async (paymentId: string, opts: { amount: number }) => {
        if (h.gate) await h.gate
        // P1-B review — a gateway REFUSAL is a 4xx answer (statusCode), as the Razorpay SDK reports it; an error without
        // one is an UNKNOWN outcome (the refund may exist) and fails closed (tests/emulator/p1bPartialRefunds R1–R4)
        if (h.refundThrows) throw Object.assign(new Error('gateway refused (test)'), { statusCode: 400 })
        h.refundCalls.push({ paymentId, amount: opts.amount })
        const r = { id: `rfnd_${process.pid}_${++h.seq}`, amount: opts.amount, status: h.refundStatus, payment_id: paymentId }
        h.lastRefundId = r.id
        h.refunds.set(paymentId, [...(h.refunds.get(paymentId) ?? []), r])
        return r
      },
      fetchMultipleRefund: async (paymentId: string) => ({ entity: 'collection', count: (h.refunds.get(paymentId) ?? []).length, items: h.refunds.get(paymentId) ?? [] }),
    },
  },
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/refunds/refundRequests', async orig => {
  const real = await orig<typeof import('@/lib/refunds/refundRequests')>()
  return {
    ...real,
    recordApprovalOutcome: async (...a: Parameters<typeof real.recordApprovalOutcome>) => {
      if (h.failRecordOnce) { h.failRecordOnce = false; throw new Error('simulated lost status write') }
      return real.recordApprovalOutcome(...a)
    },
    syncRefundRequest: async (...a: Parameters<typeof real.syncRefundRequest>) => {
      if (h.failSyncOnce) { h.failSyncOnce = false; throw new Error('simulated lost reconciliation') }
      return real.syncRefundRequest(...a)
    },
  }
})

type Json = Record<string, unknown>
type Route<C> = (req: NextRequest, ctx: { params: Promise<C> }) => Promise<Response>

describeEmu('P1 · organizer refund requests + Super Admin approval', () => {
  let db: import('firebase-admin/firestore').Firestore
  let auth: import('firebase-admin/auth').Auth
  let svc: typeof import('@/lib/refunds/refundRequests')
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let reconcile: typeof import('@/lib/reconciliation/wallets').reconcileOneWallet
  let orgGet: Route<{ registrationId: string }>
  let orgPost: Route<{ registrationId: string }>
  let adminList: (req: NextRequest) => Promise<Response>
  let adminGet: Route<{ id: string }>
  let adminPost: Route<{ id: string }>
  let webhook: (req: NextRequest) => Promise<Response>

  const SUPER = `${P}-super`, SUPER2 = `${P}-super2`
  const tokens: Record<string, string> = {}
  const users: string[] = []
  let prevAdmins: string | undefined
  let n = 0

  /**
   * A real Auth-emulator user and an ID token for THIS (private) project. The emulator's sign-in endpoint only issues
   * tokens for the project it was started with, so the token is minted unsigned — which the Admin SDK accepts ONLY
   * against the Auth emulator (FIREBASE_AUTH_EMULATOR_HOST). verifyIdToken(token, checkRevoked) still reads the user.
   */
  async function idToken(uid: string): Promise<string> {
    if (tokens[uid]) return tokens[uid]
    if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error('auth emulator only')
    await auth.createUser({ uid, email: `${uid}@rd.test`, emailVerified: true }).catch(() => null)
    users.push(uid)
    const p = process.env.GCLOUD_PROJECT!, now = Math.floor(Date.now() / 1000)
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
    return (tokens[uid] = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
      iss: `https://securetoken.google.com/${p}`, aud: p, sub: uid, user_id: uid, auth_time: now - 5, iat: now - 5, exp: now + 3600,
      email: `${uid}@rd.test`, email_verified: true, firebase: { sign_in_provider: 'custom', identities: {} },
    })}.`)
  }

  /** A paid ₹30 registration exactly as checkout leaves it, its settlement credited through the REAL ledger path. */
  async function paidRegistration(opts: { gross?: number; eventSlug?: string; organizerUid?: string; email?: string; name?: string } = {}) {
    const gross = opts.gross ?? 3000, platform = 35, gw = 75, net = gross - platform - gw
    const organizerUid = opts.organizerUid ?? `${P}-org-${++n}`
    const k = ++n
    const regId = `${P}-reg-${k}`, orderId = `order_${P}_${k}`, paymentId = `pay_${P}_${k}`
    const eventSlug = opts.eventSlug ?? `${P}-ev`
    const email = opts.email ?? `att${k}@rd.test`, name = opts.name ?? 'Synthetic Attendee'
    await db.doc(`registrations/${regId}`).set({
      id: regId, organizerUid, eventSlug, eventName: 'P1 Synthetic Run', paymentStatus: 'paid', status: 'confirmed', amount: gross, paymentId,
      ticketCode: `TC-${k}`, attendee: { name, email }, createdAt: new Date(),
    })
    await db.doc(`paymentIntents/${orderId}`).set({
      orderId, registrationId: regId, organizerUid, eventSlug, amount: gross, currency: 'INR', paymentId, status: 'paid', provider: 'razorpay',
    })
    await credit({
      id: `ptx_${regId}`, type: 'event_registration', category: 'ticketed', organizerUid, entityId: eventSlug, entityType: 'event',
      sourceId: regId, sourceType: 'registration', payerName: name, payerEmail: email,
      grossAmountPaise: gross, platformFeeBasePaise: 30, platformFeeGstPaise: platform - 30, platformFeeTotalPaise: platform,
      gatewayFeeEstimatePaise: gw, netSettlementPaise: net, feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x',
      currency: 'INR', gateway: 'razorpay', gatewayPaymentId: paymentId, gatewayOrderId: orderId,
    } as never, { organizerUid, grossAmountPaise: gross, feesTotalPaise: platform + gw, netSettlementPaise: net } as never)
    return { organizerUid, regId, orderId, paymentId, gross, net, eventSlug }
  }

  const doc = async (path: string) => (await db.doc(path).get()).data() as Json | undefined
  const wallet = async (uid: string) => {
    const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data() ?? {}
    return { pending: Number(w.pendingPaise ?? 0), available: Number(w.availablePaise ?? 0) }
  }
  const reconClean = async (uid: string) =>
    expect(await reconcile(uid, (await db.doc(`organizerRevenueWallets/${uid}`).get()).data()!)).toEqual([])
  const json = async (r: Response) => ({ status: r.status, body: await r.json() as Json })
  const reqKey = () => `${P}k${String(++n).padStart(6, '0')}`
  const nreq = (url: string, tok: string | null, body?: unknown) => new NextRequest(new Request(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))

  const orgView = async (regId: string, uid: string) =>
    json(await orgGet(nreq(`http://x/api/organizer/registrations/${regId}/refund-requests`, await idToken(uid)), { params: Promise.resolve({ registrationId: regId }) }))
  const request = async (regId: string, uid: string, body: Json) =>
    json(await orgPost(nreq(`http://x/api/organizer/registrations/${regId}/refund-requests`, await idToken(uid), body), { params: Promise.resolve({ registrationId: regId }) }))
  const fullRequest = async (r: { regId: string; organizerUid: string; gross: number }, reason = 'Attendee cannot attend; event date moved') => {
    const out = await request(r.regId, r.organizerUid, { amountPaise: r.gross, reason, requestKey: reqKey() })
    expect(out.status).toBe(201)
    return (out.body.request as Json).requestId as string
  }
  const act = async (id: string, body: Json, uid = SUPER) =>
    json(await adminPost(nreq(`http://x/api/admin/refund-requests/${id}`, await idToken(uid), body), { params: Promise.resolve({ id }) }))
  const approve = (id: string, uid = SUPER) => act(id, { action: 'approve', reason: 'Verified with organizer; full refund due', confirm: true }, uid)
  const list = async (qs: string, uid = SUPER) => json(await adminList(nreq(`http://x/api/admin/refund-requests?${qs}`, await idToken(uid))))
  const reqDoc = (id: string) => doc(`organizerRefundRequests/${id}`)
  const audits = async (regId: string) =>
    (await db.collection('adminAuditLogs').where('entityId', '==', regId).get()).docs.map(d => d.get('action') as string).filter(a => a.startsWith('registration.refund'))

  function refundEvent(event: 'refund.processed' | 'refund.failed', o: { refundId: string; paymentId: string; orderId: string; amount: number }) {
    const status = event === 'refund.failed' ? 'failed' : 'processed'
    const body = JSON.stringify({ event, payload: {
      refund: { entity: { id: o.refundId, entity: 'refund', amount: o.amount, currency: 'INR', payment_id: o.paymentId, notes: {}, status, created_at: Math.floor(Date.now() / 1000) } },
      payment: { entity: { id: o.paymentId, entity: 'payment', amount: o.amount, currency: 'INR', status: 'captured', order_id: o.orderId } },
    } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body })).then(r => r.status)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db, adminAuth: auth } = await import('@/lib/firebase/admin'))
    svc = await import('@/lib/refunds/refundRequests')
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    ;({ reconcileOneWallet: reconcile } = await import('@/lib/reconciliation/wallets'))
    ;({ GET: orgGet, POST: orgPost } = await import('@/app/api/organizer/registrations/[registrationId]/refund-requests/route') as never)
    ;({ GET: adminList } = await import('@/app/api/admin/refund-requests/route') as never)
    ;({ GET: adminGet, POST: adminPost } = await import('@/app/api/admin/refund-requests/[id]/route') as never)
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route') as never)
    prevAdmins = process.env.ADMIN_UIDS
    process.env.ADMIN_UIDS = [prevAdmins, SUPER, SUPER2].filter(Boolean).join(',')
    await idToken(SUPER); await idToken(SUPER2)
  }, T)

  afterAll(async () => {
    if (prevAdmins === undefined) delete process.env.ADMIN_UIDS; else process.env.ADMIN_UIDS = prevAdmins
    for (const u of users) await auth.deleteUser(u).catch(() => null)
  }, T)

  beforeEach(() => {
    h.refundCalls = []; h.refundStatus = 'pending'; h.refundThrows = false; h.gate = null
    h.failRecordOnce = false; h.failSyncOnce = false
  })

  // ─── O · organizer ─────────────────────────────────────────────────────────────────────────────

  it('O1 · a valid request is recorded for review — server-computed amounts, a lock, an audit row; no money moves', async () => {
    const r = await paidRegistration()
    const before = await wallet(r.organizerUid)
    const view = await orgView(r.regId, r.organizerUid)
    expect(view.status).toBe(200)
    expect(view.body.eligibility).toMatchObject({ eligible: true, chargedPaise: 3000, previouslyRefundedPaise: 0, remainingPaise: 3000, registrationRef: `TC-${r.regId.split('-').pop()}`, eventName: 'P1 Synthetic Run' })
    const id = await fullRequest(r)
    const d = (await reqDoc(id))!
    expect(d).toMatchObject({ status: 'pending_review', registrationId: r.regId, organizerUid: r.organizerUid, requestedPaise: 3000, chargedPaise: 3000,
      previouslyRefundedPaise: 0, remainingAtRequestPaise: 3000, refundType: 'full', paymentId: r.paymentId, orderId: r.orderId, attendeeEmailLower: expect.any(String) })
    expect((await doc(`organizerRefundRequestLocks/${r.regId}`))!.requestId).toBe(id)
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('paid')
    expect(await wallet(r.organizerUid)).toEqual(before)
    expect(h.refundCalls).toHaveLength(0)
    expect(await audits(r.regId)).toEqual(['registration.refund_request_created'])
    await reconClean(r.organizerUid)
  }, T)

  it('O2 · unpaid, no payment record and a manual-refund claim are refused with the reason', async () => {
    const a = await paidRegistration()
    await db.doc(`registrations/${a.regId}`).update({ paymentStatus: 'pending' })
    expect(await request(a.regId, a.organizerUid, { amountPaise: 3000, reason: 'attendee asked', requestKey: reqKey() })).toMatchObject({ status: 409, body: { code: 'NOT_PAID' } })
    const b = await paidRegistration()
    await db.doc(`paymentIntents/${b.orderId}`).delete()
    expect(await request(b.regId, b.organizerUid, { amountPaise: 3000, reason: 'attendee asked', requestKey: reqKey() })).toMatchObject({ status: 409, body: { code: 'NO_PAYMENT_RECORD' } })
    const c = await paidRegistration()
    await db.doc(`registrations/${c.regId}`).update({ paymentStatus: 'refund_pending', refundClaim: { kind: 'manual', amountPaise: 3000 } })
    const v = await orgView(c.regId, c.organizerUid)
    expect(v.body.eligibility).toMatchObject({ eligible: false, reasons: ['refund_in_progress'] })
    expect(await request(c.regId, c.organizerUid, { amountPaise: 3000, reason: 'attendee asked', requestKey: reqKey() })).toMatchObject({ status: 409, body: { code: 'REFUND_IN_PROGRESS' } })
    expect((await db.collection('organizerRefundRequests').where('registrationId', 'in', [a.regId, b.regId, c.regId]).get()).size).toBe(0)
  }, T)

  it('O3 · another organizer (wrong workspace) and an unauthenticated caller cannot read or request', async () => {
    const r = await paidRegistration()
    const other = `${P}-intruder`
    expect((await orgView(r.regId, other)).status).toBe(403)
    expect((await request(r.regId, other, { amountPaise: 3000, reason: 'not mine', requestKey: reqKey() })).status).toBe(403)
    const anon = await orgPost(nreq('http://x/api', null, { amountPaise: 3000, reason: 'anon', requestKey: reqKey() }), { params: Promise.resolve({ registrationId: r.regId }) })
    expect(anon.status).toBe(401)
    expect((await db.collection('organizerRefundRequests').where('registrationId', '==', r.regId).get()).size).toBe(0)
  }, T)

  it('O4 · reason, amount and request key are validated on the server (paise only, never above what is left)', async () => {
    const r = await paidRegistration()
    const bad = async (body: Json, code: string, status = 400) =>
      expect(await request(r.regId, r.organizerUid, body)).toMatchObject({ status, body: { code } })
    await bad({ amountPaise: 3000, requestKey: reqKey() }, 'REASON_REQUIRED')
    await bad({ amountPaise: 3000, reason: 'ok', requestKey: reqKey() }, 'REASON_TOO_SHORT')
    for (const amountPaise of [0, -100, 10.5, '3000', null]) await bad({ amountPaise, reason: 'valid reason', requestKey: reqKey() }, 'INVALID_AMOUNT')
    await bad({ amountPaise: 3000, reason: 'valid reason' }, 'INVALID_REQUEST_KEY')
    await bad({ amountPaise: 3001, reason: 'valid reason', requestKey: reqKey() }, 'AMOUNT_EXCEEDS_REFUNDABLE', 422)
    expect((await db.collection('organizerRefundRequests').where('registrationId', '==', r.regId).get()).size).toBe(0)
  }, T)

  it('O5 · duplicate prevention: same key → same request; another open request → 409; concurrent submits → exactly one', async () => {
    const r = await paidRegistration()
    const k = reqKey()
    const a = await request(r.regId, r.organizerUid, { amountPaise: 3000, reason: 'double click', requestKey: k })
    const b = await request(r.regId, r.organizerUid, { amountPaise: 3000, reason: 'double click', requestKey: k })
    expect(a.status).toBe(201); expect(b.status).toBe(200)
    expect((b.body.request as Json).requestId).toBe((a.body.request as Json).requestId)
    expect(await request(r.regId, r.organizerUid, { amountPaise: 3000, reason: 'second attempt', requestKey: reqKey() })).toMatchObject({ status: 409, body: { code: 'OPEN_REQUEST' } })

    const c = await paidRegistration()
    const results = await Promise.all([0, 1, 2, 3].map(() => request(c.regId, c.organizerUid, { amountPaise: 3000, reason: 'racing submit', requestKey: reqKey() })))
    expect(results.filter(x => x.status === 201)).toHaveLength(1)
    expect(results.filter(x => x.status === 409)).toHaveLength(3)
    expect((await db.collection('organizerRefundRequests').where('registrationId', '==', c.regId).get()).size).toBe(1)
  }, T)

  it('O6 · after a rejection the organizer may request again; history shows both with the same statuses as the admin view', async () => {
    const r = await paidRegistration()
    const first = await fullRequest(r)
    expect(await act(first, { action: 'reject', reason: 'Outside the refund window' })).toMatchObject({ status: 200 })
    const v1 = await orgView(r.regId, r.organizerUid)
    expect(v1.body.eligibility).toMatchObject({ eligible: true })
    const second = await fullRequest(r, 'Organizer cancelled the session; second request')
    const v2 = await orgView(r.regId, r.organizerUid)
    const hist = v2.body.requests as Json[]
    expect(hist.map(x => [x.requestId, x.status])).toEqual([[second, 'pending_review'], [first, 'rejected']])
    expect(hist[1].reviewReason).toBe('Outside the refund window')
    const adminView = await list(`field=registration&q=${r.regId}&status=`)
    expect((adminView.body.items as Json[]).map(x => [x.requestId, x.status])).toEqual(hist.map(x => [x.requestId, x.status]))
  }, T)

  // ─── S · Super Admin ───────────────────────────────────────────────────────────────────────────

  it('S1 · only a Super Admin can list, read or act (an organizer and an anonymous caller are refused)', async () => {
    const r = await paidRegistration()
    const id = await fullRequest(r)
    expect((await list('', r.organizerUid)).status).toBe(403)
    expect((await adminGet(nreq('http://x', await idToken(r.organizerUid)), { params: Promise.resolve({ id }) })).status).toBe(403)
    expect((await act(id, { action: 'approve', reason: 'self approval attempt', confirm: true }, r.organizerUid)).status).toBe(403)
    expect((await adminPost(nreq('http://x', null, { action: 'reject', reason: 'anon' }), { params: Promise.resolve({ id }) })).status).toBe(403)
    expect((await reqDoc(id))!.status).toBe('pending_review')
    expect(h.refundCalls).toHaveLength(0)
  }, T)

  it('S2 · list: status filter, exact search (registration, event, organizer, attendee email/name — case-insensitive), dates and cursor pages', async () => {
    const slug = `${P}-paged`
    const rs = [] as Array<Awaited<ReturnType<typeof paidRegistration>>>
    for (let i = 0; i < 3; i++) rs.push(await paidRegistration({ eventSlug: slug, email: `Paged${i}.${P}@RD.test`, name: `Paged Person ${P} ${i}` }))
    const ids = [] as string[]
    for (const r of rs) ids.push(await fullRequest(r))
    const p1 = await list(`field=event&q=${slug}&limit=2`)
    expect(p1.status).toBe(200)
    expect((p1.body.items as Json[]).map(x => x.requestId)).toEqual([ids[2], ids[1]])
    expect(p1.body.nextCursor).toBe(ids[1])
    const p2 = await list(`field=event&q=${slug}&limit=2&cursor=${p1.body.nextCursor}`)
    expect((p2.body.items as Json[]).map(x => x.requestId)).toEqual([ids[0]])
    expect(p2.body.nextCursor).toBeNull()
    expect(typeof p1.body.pendingReview).toBe('number')

    await act(ids[0], { action: 'reject', reason: 'Duplicate of another request' })
    expect(((await list(`status=pending_review&field=event&q=${slug}`)).body.items as Json[]).map(x => x.requestId).sort()).toEqual([ids[1], ids[2]].sort())
    expect(((await list(`status=rejected&field=event&q=${slug}`)).body.items as Json[]).map(x => x.requestId)).toEqual([ids[0]])
    expect(((await list(`field=attendeeEmail&q=paged1.${P}@rd.TEST`)).body.items as Json[]).map(x => x.requestId)).toEqual([ids[1]])
    expect(((await list(`field=attendeeName&q=${encodeURIComponent(`PAGED PERSON ${P} 2`)}`)).body.items as Json[]).map(x => x.requestId)).toEqual([ids[2]])
    expect(((await list(`field=organizer&q=${rs[0].organizerUid}`)).body.items as Json[]).map(x => x.requestId)).toEqual([ids[0]])
    expect(((await list(`field=registration&q=${rs[2].regId}`)).body.items as Json[]).map(x => x.requestId)).toEqual([ids[2]])
    const today = new Date().toISOString().slice(0, 10)
    expect(((await list(`field=event&q=${slug}&from=${today}&to=${today}`)).body.items as Json[])).toHaveLength(3)
    expect(((await list(`field=event&q=${slug}&from=2099-01-01`)).body.items as Json[])).toHaveLength(0)
  }, T)

  it('S3 · reject: a reason is required; the request ends rejected and audited; it cannot then be approved or rejected again', async () => {
    const r = await paidRegistration()
    const id = await fullRequest(r)
    expect(await act(id, { action: 'reject' })).toMatchObject({ status: 400, body: { code: 'REASON_REQUIRED' } })
    expect(await act(id, { action: 'approve', reason: 'no confirm given' })).toMatchObject({ status: 400, body: { code: 'CONFIRMATION_REQUIRED' } })
    expect(await act(id, { action: 'bogus', reason: 'x y z' })).toMatchObject({ status: 400, body: { code: 'INVALID_ACTION' } })
    expect(await act(id, { action: 'reject', reason: 'Policy: no refunds after bib collection' })).toMatchObject({ status: 200, body: { request: { status: 'rejected' } } })
    expect(await act(id, { action: 'reject', reason: 'again' })).toMatchObject({ status: 409, body: { code: 'ALREADY_REVIEWED' } })
    expect(await approve(id)).toMatchObject({ status: 409, body: { code: 'ALREADY_REVIEWED' } })
    expect(await doc(`organizerRefundRequestLocks/${r.regId}`)).toBeUndefined()
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('paid')
    expect(h.refundCalls).toHaveLength(0)
    expect((await audits(r.regId)).sort()).toEqual(['registration.refund_request_created', 'registration.refund_request_rejected'])
  }, T)

  // ─── G · gateway (through the EXISTING protected refund route) ─────────────────────────────────

  it('G1 · approve → ONE gateway refund through the protected route → processing; refund.processed webhook → processed (duplicate event harmless)', async () => {
    const r = await paidRegistration()
    const id = await fullRequest(r)
    const res = await approve(id)
    expect(res.status).toBe(200)
    expect(res.body.outcome).toMatchObject({ kind: 'accepted', pending: true })
    expect(h.refundCalls).toEqual([{ paymentId: r.paymentId, amount: 3000 }])
    const refundId = h.lastRefundId
    expect(await reqDoc(id)).toMatchObject({ status: 'processing', gatewayRefundId: refundId, approvedPaise: 3000, reviewedBy: SUPER })
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refund_pending')
    expect((await orgView(r.regId, r.organizerUid)).body.requests).toMatchObject([{ requestId: id, status: 'processing' }])

    expect(await refundEvent('refund.processed', { refundId, paymentId: r.paymentId, orderId: r.orderId, amount: 3000 })).toBe(200)
    expect(await reqDoc(id)).toMatchObject({ status: 'processed', gatewayRefundId: refundId })
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refunded')
    expect(await doc(`organizerRefundRequestLocks/${r.regId}`)).toBeUndefined()
    expect(await refundEvent('refund.processed', { refundId, paymentId: r.paymentId, orderId: r.orderId, amount: 3000 })).toBe(200)
    expect((await reqDoc(id))!.status).toBe('processed')
    expect(h.refundCalls).toHaveLength(1)
    const v = await orgView(r.regId, r.organizerUid)
    expect(v.body.requests).toMatchObject([{ requestId: id, status: 'processed' }])
    expect(v.body.eligibility).toMatchObject({ eligible: false, reasons: ['already_refunded'] })
    expect(new Set(await audits(r.regId))).toEqual(new Set(['registration.refund_request_created', 'registration.refund_request_approved',
      'registration.refund_initiated', 'registration.refund_request_outcome']))
    await reconClean(r.organizerUid)
  }, T)

  it('G2 · a refund the gateway processes immediately ends processed straight away', async () => {
    h.refundStatus = 'processed'
    const r = await paidRegistration()
    const id = await fullRequest(r)
    expect((await approve(id)).body.outcome).toMatchObject({ kind: 'accepted' })
    expect((await reqDoc(id))!.status).toBe('processed')
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refunded')
    await reconClean(r.organizerUid)
  }, T)

  it('G3 · the gateway refuses → request failed, registration back to paid, nothing moved; the organizer may request again', async () => {
    h.refundThrows = true
    const r = await paidRegistration()
    const before = await wallet(r.organizerUid)
    const id = await fullRequest(r)
    const res = await approve(id)
    expect(res.body.outcome).toMatchObject({ kind: 'failed' })
    expect(await reqDoc(id)).toMatchObject({ status: 'failed', failureReason: expect.stringMatching(/Razorpay refund failed/) })
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('paid')
    expect(await wallet(r.organizerUid)).toEqual(before)
    expect(await doc(`organizerRefundRequestLocks/${r.regId}`)).toBeUndefined()
    expect(await act(id, { action: 'retry', reason: 'retry a failed one' })).toMatchObject({ status: 409, body: { code: 'NOT_RETRYABLE' } })
    h.refundThrows = false
    await fullRequest(r, 'Second attempt after gateway refusal')
    await reconClean(r.organizerUid)
  }, T)

  it('G4 · two Super Admins approving at once → exactly one approval, ONE gateway refund', async () => {
    const r = await paidRegistration()
    const id = await fullRequest(r)
    const [a, b] = await Promise.all([approve(id, SUPER), approve(id, SUPER2)])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect([a, b].find(x => x.status === 409)!.body.code).toBe('ALREADY_REVIEWED')
    expect(h.refundCalls).toHaveLength(1)
    expect((await reqDoc(id))!.status).toBe('processing')
  }, T)

  it('G5 · refund.failed webhook: the request and the registration tell the same story in both dashboards', async () => {
    const r = await paidRegistration()
    const id = await fullRequest(r)
    await approve(id)
    const refundId = h.lastRefundId
    expect(await refundEvent('refund.failed', { refundId, paymentId: r.paymentId, orderId: r.orderId, amount: 3000 })).toBe(200)
    const reg = (await doc(`registrations/${r.regId}`))!
    const rq = (await reqDoc(id))!
    if (reg.paymentStatus === 'refund_pending') {
      expect(rq.status).toBe('processing')
      expect(rq.failureReason).toEqual(expect.any(String))
    } else {
      expect(reg.paymentStatus).toBe('paid')
      expect(rq.status).toBe('failed')
    }
    const admin = (await list(`field=registration&q=${r.regId}`)).body.items as Json[]
    const org = (await orgView(r.regId, r.organizerUid)).body.requests as Json[]
    expect(admin[0].status).toBe(org[0].status)
    expect(h.refundCalls).toHaveLength(1)
  }, T)

  it('G6 · out of order: refund.processed lands while the request status write was LOST → reconciled to processed', async () => {
    const r = await paidRegistration()
    const id = await fullRequest(r)
    h.failRecordOnce = true; h.failSyncOnce = true
    const res = await approve(id)
    expect(res.status).toBe(200)
    expect((await reqDoc(id))!.status).toBe('approved')                   // the lost write
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('refund_pending')
    expect(await refundEvent('refund.processed', { refundId: h.lastRefundId, paymentId: r.paymentId, orderId: r.orderId, amount: 3000 })).toBe(200)
    expect(await reqDoc(id)).toMatchObject({ status: 'processed', gatewayRefundId: h.lastRefundId })
    expect(h.refundCalls).toHaveLength(1)
  }, T)

  it('G7 · recovery: the gateway accepted but the status write failed → Retry reconciles to processing and NEVER refunds twice', async () => {
    const r = await paidRegistration()
    const id = await fullRequest(r)
    h.failRecordOnce = true; h.failSyncOnce = true
    await approve(id)
    expect((await reqDoc(id))!.status).toBe('approved')
    expect(await act(id, { action: 'retry', reason: 'Outcome unknown after timeout' })).toMatchObject({ status: 409, body: { code: 'NOT_RETRYABLE' } })
    expect((await reqDoc(id))!.status).toBe('processing')
    expect(h.refundCalls).toHaveLength(1)
    // the detail read reconciles too, and the withdraw escape hatch is refused once a refund is linked
    const detail = await json(await adminGet(nreq('http://x', await idToken(SUPER)), { params: Promise.resolve({ id }) }))
    expect(detail.body.request).toMatchObject({ status: 'processing' })
    expect((await act(id, { action: 'withdraw', reason: 'try to withdraw', confirm: true })).status).toBe(409)
  }, T)

  it('G8 · an approved request whose refund never started: Retry sends it once; Withdraw ends it failed with nothing sent', async () => {
    const r = await paidRegistration()
    const id = await fullRequest(r)
    expect((await svc.claimRefundRequestApproval(id, SUPER, 'approved; gateway call lost')).ok).toBe(true)
    const retry = await act(id, { action: 'retry', reason: 'Gateway call never happened' })
    expect(retry.body.outcome).toMatchObject({ kind: 'accepted' })
    expect(h.refundCalls).toHaveLength(1)
    expect((await reqDoc(id))!.status).toBe('processing')

    const s = await paidRegistration()
    const id2 = await fullRequest(s)
    expect((await svc.claimRefundRequestApproval(id2, SUPER, 'approved')).ok).toBe(true)
    expect(await act(id2, { action: 'withdraw', reason: 'Organizer resolved it with attendee' })).toMatchObject({ status: 400, body: { code: 'CONFIRMATION_REQUIRED' } })
    expect(await act(id2, { action: 'withdraw', reason: 'Organizer resolved it with attendee', confirm: true })).toMatchObject({ status: 200, body: { request: { status: 'failed' } } })
    expect(h.refundCalls).toHaveLength(1)
    expect(await doc(`organizerRefundRequestLocks/${s.regId}`)).toBeUndefined()
    expect((await doc(`registrations/${s.regId}`))!.paymentStatus).toBe('paid')
  }, T)

  // P1-B — the protected service now refunds a stated amount: a partial request is approvable and EXACTLY its amount
  // reaches the gateway (the full partial lifecycle is proved in tests/emulator/p1bPartialRefunds.emu.test.ts).
  it('G9 · a partial request is approved and exactly its amount reaches the gateway (P1-B)', async () => {
    const r = await paidRegistration()
    const out = await request(r.regId, r.organizerUid, { amountPaise: 1000, reason: 'Partial goodwill refund', requestKey: reqKey() })
    expect(out).toMatchObject({ status: 201, body: { request: { refundType: 'partial', gatewayApprovable: true } } })
    const id = (out.body.request as Json).requestId as string
    expect(await approve(id)).toMatchObject({ status: 200, body: { outcome: { kind: 'accepted' } } })
    expect(h.refundCalls).toEqual([{ paymentId: r.paymentId, amount: 1000 }])
    expect(await reqDoc(id)).toMatchObject({ status: 'processing', approvedPaise: 1000 })
    expect((await doc(`registrations/${r.regId}`))!.paymentStatus).toBe('paid')
  }, T)

  // ─── F · financial regressions ─────────────────────────────────────────────────────────────────

  it('F1 · approval re-checks the payment: a refund that started elsewhere after the request blocks it (no second refund)', async () => {
    const r = await paidRegistration()
    const id = await fullRequest(r)
    await db.doc(`paymentIntents/${r.orderId}`).update({ gatewayRefundsPaise: { rfnd_dashboard: 3000 } })
    const res = await approve(id)
    expect(res.status).toBe(409)
    expect(['NO_REFUNDABLE_BALANCE', 'AMOUNT_EXCEEDS_REFUNDABLE']).toContain(res.body.code)
    expect(h.refundCalls).toHaveLength(0)
    expect((await reqDoc(id))!.status).toBe('pending_review')
  }, T)

  it('F2 · a partial MANUAL refund already made: the request is partial and the gateway route stays closed to it', async () => {
    const r = await paidRegistration()
    await db.doc(`registrations/${r.regId}`).update({ manualRefunds: { refundedPaise: 1000 } })
    const v = await orgView(r.regId, r.organizerUid)
    expect(v.body.eligibility).toMatchObject({ eligible: true, previouslyRefundedPaise: 1000, remainingPaise: 2000 })
    expect((await request(r.regId, r.organizerUid, { amountPaise: 2001, reason: 'too much', requestKey: reqKey() })).status).toBe(422)
    const out = await request(r.regId, r.organizerUid, { amountPaise: 2000, reason: 'Remainder of the payment', requestKey: reqKey() })
    expect(out.body.request).toMatchObject({ refundType: 'partial' })
    // P1-B — the gateway refund service stays closed to a payment with a manual refund (manual workflow owns the rest)
    expect(await approve((out.body.request as Json).requestId as string)).toMatchObject({ status: 409, body: { code: 'MANUAL_REFUND_PRESENT' } })
    expect(h.refundCalls).toHaveLength(0)
  }, T)
})
