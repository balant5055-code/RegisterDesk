// Team Registration 2.0 · Phase 1 — the member data foundation, against REAL Firestore (emulator).
//
// Paid paths go through the REAL routes — create-order → verify-payment and the Razorpay `payment.captured`
// webhook — and the REAL recovery sweep (recoverCapturedPaymentIntents); free paths through the real
// createRegistration. Only the gateway, outbound notifications and pricing/fee config are stubbed, as in the
// repo's financial suites. The `teamMembersV2` flag is the one switch under test, flipped through the real
// resolver's module.
//
// Runs in its OWN emulator project: the recovery sweep is unscoped by design (it reads every stuck intent).

import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const OWN_PROJECT = 'demo-registerdesk-team-members'
const T = 180_000
const P = process.pid
const OWNER  = `tm-owner-${P}`
const OTHER  = `tm-other-${P}`
const KEY_SECRET = 'tm_key_secret'
const WHSEC      = 'tm_webhook_secret'
const PRICE = 40_000

const h = vi.hoisted(() => ({
  seq: 0,
  flag: 'off' as 'on' | 'off' | 'throw',
  forcedCodes: [] as string[],
  payments: new Map<string, Array<Record<string, unknown>>>(),
}))

// ── The switch under test ─────────────────────────────────────────────────────
vi.mock('@/lib/config/resolveFeatureFlags', async orig => {
  const real = await orig<typeof import('@/lib/config/resolveFeatureFlags')>()
  return {
    ...real,
    getFeatureFlags: async (...a: Parameters<typeof real.getFeatureFlags>) => {
      if (h.flag === 'throw') throw new Error('config unreadable')
      return { ...(await real.getFeatureFlags(...a)), teamMembersV2: h.flag === 'on' }
    },
  }
})
// Ticket codes: real generator unless a test queues specific codes (to force a collision).
vi.mock('@/lib/registrations/ticketCode', async orig => {
  const real = await orig<typeof import('@/lib/registrations/ticketCode')>()
  return { ...real, generateTicketCode: () => h.forcedCodes.shift() ?? real.generateTicketCode() }
})
// ── Gateway + outbound stubs (same set as the repo's financial route suites) ──
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_tm', RAZORPAY_KEY_SECRET: KEY_SECRET,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => ({ id: `order_tm_${process.pid}_${++h.seq}`, amount: o.amount, currency: o.currency, status: 'created' }),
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
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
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
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({
  sendConfirmationEmail: async () => undefined, sendConfirmationEmailOutcome: async () => ({ kind: 'sent' }), sendConfirmationWhatsApp: async () => undefined,
}))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()),
  notifyPaymentReceived: async () => undefined, notifySettlement: async () => undefined,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))
// The gate scan (leader backward compatibility): who is calling.
vi.mock('@/lib/team/access', async orig => {
  const actual = await orig<typeof import('@/lib/team/access')>()
  return { ...actual, verifyCaller: async () => ({ uid: OWNER, email: null }) }
})

const PAID_PASS = {
  id: 'p-team', name: 'Relay team', type: 'paid', price: PRICE / 100, earlyBirdEnabled: false, unlimited: true, quantity: null,
  visibility: 'public', status: 'active', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] },
}
const FREE_PASS = { id: 'p-free', name: 'Community team', price: 0, unlimited: true, quantity: null, status: 'active' }
const TEAM_RULES = { registrationMode: 'both', teamSettings: { minTeamSize: 2, maxTeamSize: 6, teamNameRequired: true } }
const sign = (orderId: string, payId: string) => crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${payId}`).digest('hex')
const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => null) as Record<string, unknown> })

const team = (name: string, extra = 3, captainIndex?: number) => ({
  name,
  members: Array.from({ length: extra }, (_, i) => ({
    name: `Member ${i + 2}`,
    ...(i === 0 ? { email: `Member2.${name.replace(/\s+/g, '')}@Example.TEST`, phone: '+91 90000 0000' + (i + 2) } : {}),
  })),
  size: extra + 1,
  ...(captainIndex !== undefined ? { captainIndex } : {}),
})

describeEmu('Team Registration 2.0 · Phase 1 — member data foundation', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Transaction: typeof import('firebase-admin/firestore').Transaction
  let createRegistration: typeof import('@/lib/firebase/firestore/registrations').createRegistration
  let IdempotencyHitError: typeof import('@/lib/firebase/firestore/registrations').IdempotencyHitError
  let readRegistrationMembers: typeof import('@/lib/registrations/teamMembers').readRegistrationMembers
  let recoverCapturedPaymentIntents: typeof import('@/lib/payments/registrationReconciliation').recoverCapturedPaymentIntents
  let createOrder: (r: NextRequest) => Promise<Response>
  let verify: (r: NextRequest) => Promise<Response>
  let webhook: (r: NextRequest) => Promise<Response>
  let scan: (r: NextRequest) => Promise<Response>
  const FREE_EV = `tm-free-${P}`, PAID_EV = `tm-paid-${P}`
  let n = 0

  const membersOf = async (registrationId: string) =>
    (await db.collection('registrationMembers').where('registrationId', '==', registrationId).get()).docs
      .map(d => ({ id: d.id, ...d.data() } as Record<string, unknown> & { id: string }))
      .sort((a, b) => (a.memberIndex as number) - (b.memberIndex as number))
  const claim = async (code: string) => (await db.doc(`ticketCodeClaims/${code}`).get()).data()
  const reg = async (id: string) => (await db.doc(`registrations/${id}`).get()).data() as Record<string, unknown>

  async function free(teamRec: ReturnType<typeof team> | null, over: Record<string, unknown> = {}) {
    const k = ++n
    return createRegistration({
      eventSlug: FREE_EV, passId: 'p-free', passName: 'Community team', passCapacity: null, eventName: 'TM Free',
      organizerUid: OWNER, attendee: { name: `Lead ${k}`, email: `lead${k}.${P}@test.dev`, phone: '9876500000' },
      approvalMode: 'auto', ...(teamRec ? { team: teamRec } : {}), ...over,
    })
  }
  async function order(teamRec: ReturnType<typeof team>) {
    const k = ++n
    // The exact request body, returned too so a test can REPLAY the same attempt (same idempotency key).
    const body = { slug: PAID_EV, passId: 'p-team', attendee: { name: `Payer ${k}`, email: `payer${k}.${P}@test.dev` }, formResponses: {},
      idempotencyKey: `tmk${P}x${k}AAAAAAAAAAAA`, termsAccepted: true, registrationType: 'team', team: teamRec }
    const o = await json(await createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })))
    expect(o.status, JSON.stringify(o.body)).toBe(200)
    const orderId = o.body.orderId as string
    const amount  = (await db.doc(`paymentIntents/${orderId}`).get()).data()!.amount as number
    const payId = `pay_tm_${P}_${k}`
    h.payments.set(orderId, [{ id: payId, order_id: orderId, status: 'captured', amount, currency: 'INR' }])
    return { orderId, payId, amount, body }
  }
  const verifyCall = (orderId: string, payId: string) => verify(new NextRequest('http://x/api/registrations/verify-payment', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: payId, razorpay_signature: sign(orderId, payId) }),
  })).then(json)
  const capturedWebhook = (orderId: string, payId: string, amount: number) => {
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: {
      id: payId, entity: 'payment', amount, currency: 'INR', status: 'captured', order_id: orderId, notes: {},
    } } } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body })).then(json)
  }
  const regIdForOrder = async (orderId: string) => (await db.doc(`paymentIntents/${orderId}`).get()).data()?.registrationId as string | undefined

  beforeAll(async () => {
    vi.stubEnv('GCLOUD_PROJECT', OWN_PROJECT)
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Transaction } = await import('firebase-admin/firestore'))
    ;({ createRegistration, IdempotencyHitError } = await import('@/lib/firebase/firestore/registrations'))
    ;({ readRegistrationMembers } = await import('@/lib/registrations/teamMembers'))
    ;({ recoverCapturedPaymentIntents } = await import('@/lib/payments/registrationReconciliation'))
    ;({ POST: createOrder } = await import('@/app/api/registrations/create-order/route'))
    ;({ POST: verify } = await import('@/app/api/registrations/verify-payment/route'))
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    ;({ POST: scan } = await import('@/app/api/checkin/scan/route'))

    const base = (slug: string, passes: unknown[], name: string) => ({
      uid: OWNER, draftId: slug, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 500,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes, advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] } },
      eventDetails: { info: { name }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [], registrationRules: TEAM_RULES },
      accessControl: { type: 'open', confirmationMode: 'auto' },
    })
    await db.doc(`events/${FREE_EV}`).set(base(FREE_EV, [FREE_PASS], 'TM Free'))
    await db.doc(`events/${PAID_EV}`).set(base(PAID_EV, [PAID_PASS], 'TM Paid'))
    await db.doc(`users/${OWNER}/eventDrafts/${FREE_EV}`).set({ status: 'published', eventDetails: { seo: { urlSlug: FREE_EV } } })
    for (const ev of [FREE_EV, PAID_EV]) {
      await db.doc(`registrationCounters/${ev}`).set({ eventSlug: ev, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
      await db.doc(`identifierConfigs/${ev}`).set({ eventSlug: ev, enabled: false })
    }
  }, T)

  afterAll(async () => {
    vi.unstubAllEnvs()
    h.flag = 'off'
  })

  // ── Creation: free path ─────────────────────────────────────────────────────
  it('flag ON · a free team booking writes N member documents with stable ids, own codes and claims — once', async () => {
    h.flag = 'on'
    const t = team('Rockets', 3, 2)
    const out = await free(t)
    const r = await reg(out.registrationId)
    const ms = await membersOf(out.registrationId)

    expect(ms.map(m => m.id)).toEqual([1, 2, 3, 4].map(i => `${out.registrationId}_m${i}`))
    expect(out.memberIds).toEqual(ms.map(m => m.id))
    expect(r).toMatchObject({ memberModel: 'v2', headcount: 4, memberIds: ms.map(m => m.id), registrationType: 'team' })
    expect(r.team).toEqual(t)                                                      // frozen snapshot unchanged
    // Leader backward compatibility: m1 IS the booking's code; the others are new and distinct.
    expect(ms[0]).toMatchObject({ role: 'leader', memberIndex: 1, ticketCode: r.ticketCode, name: r && (r.attendee as { name: string }).name })
    const codes = ms.map(m => m.ticketCode as string)
    expect(new Set(codes).size).toBe(4)
    for (const m of ms.slice(1)) expect(m).toMatchObject({ role: 'member', ticketCode: expect.stringMatching(/^RD-[A-Z0-9]{8}$/) })
    // Claims: the lead's existing claim gains memberId; each member code has its own claim.
    expect(await claim(r.ticketCode as string)).toMatchObject({ registrationId: out.registrationId, memberId: ms[0].id })
    for (const m of ms.slice(1)) expect(await claim(m.ticketCode as string)).toMatchObject({ registrationId: out.registrationId, memberId: m.id, eventSlug: FREE_EV })
    // Identity, normalisation, captain, QR, no money, no invented attendance.
    expect(ms[1]).toMatchObject({ email: `member2.rockets@example.test`, phoneNormalized: '919000000002', nameLower: 'member 2' })
    expect(ms[2].isCaptain).toBe(true)
    expect(ms[0].isCaptain).toBe(false)
    for (const m of ms) {
      expect(m).toMatchObject({ organizerUid: OWNER, eventSlug: FREE_EV, passId: 'p-free', teamName: 'Rockets', teamNameLower: 'rockets', teamSize: 4,
        status: 'active', checkin: { state: 'not_checked_in' }, schemaVersion: 1,
        qrValue: expect.stringContaining(`${FREE_EV}`) })
      expect(m.qrValue).toContain(`${out.registrationId}`)
      expect(m.qrValue).toContain(m.ticketCode as string)
      for (const money of ['amount', 'paymentStatus', 'paymentId', 'refundAmount', 'revenuePaise']) expect(m).not.toHaveProperty(money)
    }
    expect(ms[3]).not.toHaveProperty('email')   // absent contact details are omitted, never undefined
  }, T)

  it('flag ON · a retried free submission (same idempotency key) creates no second booking and no second member set', async () => {
    h.flag = 'on'
    const t = team('Echoes', 2)
    const key = `tmidem${P}AAAAAAAAAA`
    const first = await free(t, { idempotencyKey: key })
    await expect(free(t, { idempotencyKey: key })).rejects.toBeInstanceOf(IdempotencyHitError)
    expect(await membersOf(first.registrationId)).toHaveLength(3)
    const byLead = await db.collection('registrationMembers').where('eventSlug', '==', FREE_EV).where('teamName', '==', 'Echoes').get()
    expect(byLead.size).toBe(3)
  }, T)

  it('flag ON · a member-code COLLISION retries the whole transaction with new codes; the failed attempt leaves nothing', async () => {
    h.flag = 'on'
    const taken = `RD-TMCOL${String(P).slice(-3)}`.padEnd(11, 'X').slice(0, 11)
    await db.doc(`ticketCodeClaims/${taken}`).set({ registrationId: 'someone-else', eventSlug: 'elsewhere' })
    const leadA = `RD-TMLA${String(P).slice(-4)}`.padEnd(11, 'A').slice(0, 11)
    h.forcedCodes = [leadA, taken]                 // attempt 1: lead ok, member 2 collides
    const out = await free(team('Comets', 2))
    expect(h.forcedCodes).toEqual([])
    const ms = await membersOf(out.registrationId)
    expect(ms).toHaveLength(3)
    expect(ms.map(m => m.ticketCode)).not.toContain(taken)
    expect(ms[0].ticketCode).not.toBe(leadA)        // attempt 2 drew fresh codes for everyone
    expect(await claim(leadA)).toBeUndefined()      // nothing from the failed attempt was committed
    expect(await claim(taken)).toMatchObject({ registrationId: 'someone-else' })   // untouched
  }, T)

  it('flag ON · if staging a member FAILS, the whole booking rolls back (no booking, member, claim or count); a retry succeeds', async () => {
    h.flag = 'on'
    const counter = async () => ((await db.doc(`registrationCounters/${FREE_EV}`).get()).data()?.totalCount as number) ?? 0
    const before = await counter()
    const leadCode = `RD-TMRB${String(P).slice(-4)}`.padEnd(11, 'B').slice(0, 11)
    h.forcedCodes = [leadCode]
    const orig = Transaction.prototype.create
    const spy = vi.spyOn(Transaction.prototype, 'create').mockImplementation(function (this: InstanceType<typeof Transaction>, ref, data) {
      if ((ref as { path: string }).path.startsWith('registrationMembers/')) throw new Error('simulated member write failure')
      return orig.call(this, ref, data)
    } as typeof orig)
    const email = `rollback.${P}@test.dev`
    await expect(free(team('Novas', 2), { attendee: { name: 'Rolled Back', email } })).rejects.toThrow('simulated member write failure')
    spy.mockRestore()
    expect((await db.collection('registrations').where('attendee.email', '==', email).get()).size).toBe(0)
    expect((await db.collection('registrationMembers').where('eventSlug', '==', FREE_EV).where('teamName', '==', 'Novas').get()).size).toBe(0)
    expect(await claim(leadCode)).toBeUndefined()
    expect(await counter()).toBe(before)
    const again = await free(team('Novas', 2), { attendee: { name: 'Rolled Back', email } })
    expect(await membersOf(again.registrationId)).toHaveLength(3)
    expect(await counter()).toBe(before + 1)       // capacity semantics unchanged: one booking, one count
  }, T)

  // ── Creation: paid paths ────────────────────────────────────────────────────
  it('flag ON · paid: verify-payment settles the team with members; the payment.captured WEBHOOK replay adds nothing', async () => {
    h.flag = 'on'
    const o = await order(team('Falcons', 4))
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    const id = v.body.registrationId as string
    expect(await membersOf(id)).toHaveLength(5)
    const w = await capturedWebhook(o.orderId, o.payId, o.amount)
    expect(w.status).toBe(200)
    const ms = await membersOf(id)
    expect(ms).toHaveLength(5)
    expect((await db.collection('registrations').where('razorpayOrderId', '==', o.orderId).get()).size).toBe(1)
    const r = await reg(id)
    expect(r).toMatchObject({ memberModel: 'v2', headcount: 5, paymentStatus: 'paid', amount: o.amount })
    expect(ms[0].ticketCode).toBe(r.ticketCode)
    for (const m of ms.slice(1)) expect(await claim(m.ticketCode as string)).toMatchObject({ registrationId: id, memberId: m.id })
    // Money stays on the booking: amount is the team's single charge; members carry none.
    for (const m of ms) expect(m).not.toHaveProperty('amount')
  }, T)

  it('flag ON · paid: the WEBHOOK settles first (browser never returned); a late verify adds nothing', async () => {
    h.flag = 'on'
    const o = await order(team('Hawks', 2))
    const w = await capturedWebhook(o.orderId, o.payId, o.amount)
    expect(w.status, JSON.stringify(w.body)).toBe(200)
    const id = await regIdForOrder(o.orderId)
    expect(id).toBeTruthy()
    expect(await membersOf(id!)).toHaveLength(3)
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status).toBe(200)
    expect(v.body.registrationId).toBe(id)
    expect(await membersOf(id!)).toHaveLength(3)
  }, T)

  it('flag ON · paid: duplicate callbacks RACING (verify + webhook + webhook) settle exactly one booking and one member set', async () => {
    h.flag = 'on'
    const o = await order(team('Ravens', 3))
    await Promise.all([verifyCall(o.orderId, o.payId), capturedWebhook(o.orderId, o.payId, o.amount), capturedWebhook(o.orderId, o.payId, o.amount)])
    const regs = await db.collection('registrations').where('razorpayOrderId', '==', o.orderId).get()
    expect(regs.size).toBe(1)
    expect(await membersOf(regs.docs[0].id)).toHaveLength(4)
    const claims = await db.collection('ticketCodeClaims').where('registrationId', '==', regs.docs[0].id).get()
    expect(claims.size).toBe(4)
  }, T)

  it('flag ON · paid: the RECOVERY sweep settles a captured order nobody confirmed, with members, and a re-run adds nothing', async () => {
    h.flag = 'on'
    const o = await order(team('Owls', 2))
    // The browser and the webhook never arrived; the intent is old enough for the sweep.
    const { Timestamp } = await import('firebase-admin/firestore')
    await db.doc(`paymentIntents/${o.orderId}`).update({ createdAt: Timestamp.fromMillis(Date.now() - 20 * 60_000) })
    await recoverCapturedPaymentIntents(200)
    const id = await regIdForOrder(o.orderId)
    expect(id, 'the sweep should have settled the order').toBeTruthy()
    expect(await membersOf(id!)).toHaveLength(3)
    expect(await reg(id!)).toMatchObject({ recoveredBySweep: true, memberModel: 'v2' })
    await recoverCapturedPaymentIntents(200)
    expect(await membersOf(id!)).toHaveLength(3)
  }, T)

  // ── Feature switch and compatibility ────────────────────────────────────────
  it('flag OFF (default) · team bookings are written exactly as before: no members, no marker fields, no member claims', async () => {
    h.flag = 'off'
    const out = await free(team('Legacy Free', 2))
    expect(out.memberIds).toBeUndefined()
    const r = await reg(out.registrationId)
    for (const f of ['memberModel', 'headcount', 'memberIds']) expect(r).not.toHaveProperty(f)
    expect(await membersOf(out.registrationId)).toHaveLength(0)
    expect(await claim(r.ticketCode as string)).not.toHaveProperty('memberId')

    const o = await order(team('Legacy Paid', 2))
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status).toBe(200)
    expect(await membersOf(v.body.registrationId as string)).toHaveLength(0)
    expect(await reg(v.body.registrationId as string)).not.toHaveProperty('memberModel')
  }, T)

  it('config UNREADABLE · fail-closed: written exactly as with the flag off', async () => {
    h.flag = 'throw'
    const out = await free(team('Unreadable', 2))
    expect(await membersOf(out.registrationId)).toHaveLength(0)
    expect(await reg(out.registrationId)).not.toHaveProperty('memberModel')
    h.flag = 'off'
  }, T)

  it('flag ON · an INDIVIDUAL registration is untouched: no members, no marker fields', async () => {
    h.flag = 'on'
    const out = await free(null)
    expect(out.memberIds).toBeUndefined()
    const r = await reg(out.registrationId)
    expect(r).not.toHaveProperty('memberModel')
    expect(r).not.toHaveProperty('registrationType')
    expect(await membersOf(out.registrationId)).toHaveLength(0)
  }, T)

  // ── Final-audit B2 follow-up — the registration SUCCESS page and its "View full ticket" link ────────────────────
  // The REAL server components are called (no rendering): what they decide is visible in the element tree they return.
  type El = { type?: unknown; props?: Record<string, unknown> }
  const findEl = (node: unknown, pred: (e: El) => boolean): El | null => {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) { for (const c of node) { const f = findEl(c, pred); if (f) return f } return null }
    const e = node as El
    if (pred(e)) return e
    return findEl(e.props?.children, pred)
  }
  const nameOf = (e: El) => (typeof e.type === 'function' ? (e.type as { name?: string }).name : undefined)
  const successPage = async (id: string, slug: string, token?: string) => {
    const { default: Page } = await import('@/app/events/[slug]/register/success/page')
    return Page({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({ id, fresh: '1', ...(token !== undefined ? { token } : {}) }) })
  }
  const successClientOf = (tree: unknown) => findEl(tree, e => nameOf(e) === 'SuccessClient')
  const lockedOf = (tree: unknown) => findEl(tree, e => nameOf(e) === 'LockedTeamSuccess')
  const ticketTitle = async (id: string, token?: string) => {
    const { generateMetadata } = await import('@/app/tickets/[registrationId]/page')
    const m = await generateMetadata({ params: Promise.resolve({ registrationId: id }), searchParams: Promise.resolve(token ? { token } : {}) } as never)
    return String(m.title ?? '')
  }
  const memberPage = async (id: string, memberId: string, token?: string) => {
    const { default: Page } = await import('@/app/tickets/[registrationId]/members/[memberId]/page')
    return Page({ params: Promise.resolve({ registrationId: id, memberId }), searchParams: Promise.resolve(token ? { token } : {}) })
  }

  it('B2 success · a TEAM booking: the success page needs the holder token; its link opens the team ticket; members keep their own', async () => {
    h.flag = 'on'
    const { signTicketToken, verifyTicketToken } = await import('@/lib/tickets/generate')
    const { signMemberTicketToken } = await import('@/lib/tickets/memberTickets')
    const out = await free(team('Vegas', 2))
    const id = out.registrationId
    expect((await reg(id)).memberModel).toBe('v2')
    const ms = await membersOf(id)
    const other = (await free(team('Other', 2))).registrationId

    // Without a token, with another booking's token, or with a MEMBER's own token: locked — no SuccessClient (no QR,
    // code, PDF, receipt or token) for anyone holding only the booking id.
    for (const tok of [undefined, '', 'garbage', signTicketToken(other), signMemberTicketToken(ms[1].id)]) {
      const tree = await successPage(id, FREE_EV, tok)
      expect(lockedOf(tree), String(tok)).not.toBeNull()
      expect(successClientOf(tree), String(tok)).toBeNull()
    }

    // The holder's token (what the registration API returns to the registering browser): the full page, and the
    // "View full ticket" link carries a token valid for THIS booking only.
    const tree = await successPage(id, FREE_EV, signTicketToken(id))
    expect(lockedOf(tree)).toBeNull()
    const sc = successClientOf(tree)!.props!
    expect(sc.registrationId).toBe(id)
    expect(String(sc.qrSvg)).toContain('<svg')
    const href = String(sc.ticketPageUrl)
    expect(href).toMatch(new RegExp(`^/tickets/${id}\\?token=[^&]+&success=1$`))
    const linkToken = new URL(href, 'http://x').searchParams.get('token')!
    expect(verifyTicketToken(id, linkToken)).toBe(true)
    expect(verifyTicketToken(other, linkToken)).toBe(false)

    // The ticket page itself: opened by that link; without it, the neutral team stub.
    expect(await ticketTitle(id, linkToken)).toMatch(/^Ticket – /)
    expect(await ticketTitle(id)).toBe('Team ticket – RegisterDesk')
    expect(await ticketTitle(id, signMemberTicketToken(ms[1].id))).toBe('Team ticket – RegisterDesk')

    // Members: each opens their OWN ticket with their own token; never with no token or a teammate's token. The holder's
    // booking token opens any member's page (the leader holds the whole booking).
    await expect(memberPage(id, ms[1].id, signMemberTicketToken(ms[1].id))).resolves.toBeTruthy()
    await expect(memberPage(id, ms[1].id)).rejects.toThrow()
    await expect(memberPage(id, ms[1].id, signMemberTicketToken(ms[2].id))).rejects.toThrow()
    await expect(memberPage(id, ms[2].id, linkToken)).resolves.toBeTruthy()
  }, T)

  it('B2 success · an INDIVIDUAL booking is unchanged: no token needed, the plain link, the ticket page as before', async () => {
    for (const flag of ['on', 'off'] as const) {
      h.flag = flag
      const out = await free(null)
      const id = out.registrationId
      expect((await reg(id)).memberModel).toBeUndefined()
      const tree = await successPage(id, FREE_EV)
      expect(lockedOf(tree), flag).toBeNull()
      const sc = successClientOf(tree)!.props!
      expect(sc.ticketPageUrl, flag).toBe(`/tickets/${id}?success=1`)
      expect(String(sc.qrSvg)).toContain('<svg')
      expect(await ticketTitle(id), flag).toMatch(/^Ticket – /)
    }
  }, T)

  it('B2 success · verify-payment, payment-status and a replayed create-order hand the PAYER the booking token (team only)', async () => {
    const { verifyTicketToken } = await import('@/lib/tickets/generate')
    const { POST: paymentStatus } = await import('@/app/api/registrations/payment-status/route')
    const status = (b: Record<string, unknown>) => paymentStatus(new NextRequest('http://x/api/registrations/payment-status', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) })).then(json)
    const replay = (b: Record<string, unknown>) => createOrder(new NextRequest('http://x/api/registrations/create-order', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) })).then(json)

    h.flag = 'on'
    const o = await order(team('Hawks', 2))
    const v = await verifyCall(o.orderId, o.payId)
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    const id = v.body.registrationId as string
    const tok = v.body.bookingToken as string
    expect(typeof tok).toBe('string')
    expect(verifyTicketToken(id, tok)).toBe(true)
    // payment-status (the caller holds the gateway order id) and the SAME attempt replayed: the same token.
    const s = await status({ orderId: o.orderId })
    expect(s.body).toMatchObject({ state: 'confirmed', registrationId: id, bookingToken: tok })
    const r = await replay(o.body)
    expect(r.body).toMatchObject({ alreadyRegistered: true, registrationId: id, bookingToken: tok })

    // Flag OFF: a team is a legacy booking (no member model) — every answer is exactly as before, with no token.
    h.flag = 'off'
    const o2 = await order(team('Owls', 2))
    const v2 = await verifyCall(o2.orderId, o2.payId)
    expect(v2.status).toBe(200)
    expect(v2.body).not.toHaveProperty('bookingToken')
    expect((await status({ orderId: o2.orderId })).body).not.toHaveProperty('bookingToken')
    expect((await replay(o2.body)).body).not.toHaveProperty('bookingToken')
  }, T)

  it('an EXISTING team booking (written before the flag) is never back-filled or given invented members', async () => {
    h.flag = 'off'
    const legacy = await free(team('Before', 2))
    h.flag = 'on'
    expect(await readRegistrationMembers(legacy.registrationId, OWNER)).toEqual({ ok: false, reason: 'NOT_MEMBER_MODEL' })
    expect(await membersOf(legacy.registrationId)).toHaveLength(0)
  }, T)

  it('leader backward compatibility · the lead’s existing ticket still works at the gate — since Phase 5 it admits the leader (m1) only', async () => {
    h.flag = 'on'
    const out = await free(team('Gate', 2))
    const r = await reg(out.registrationId)
    const res = await json(await scan(new NextRequest('http://x/api/checkin/scan', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticketCode: r.ticketCode, source: 'qr', eventSlug: FREE_EV }),
    })))
    expect(res.body).toMatchObject({ success: true, alreadyCheckedIn: false, member: { memberIndex: 1, role: 'leader' } })
    // Phase 5: the lead's code admits the leader only; the second member is not marked present, nor is the booking.
    const [m1, m2] = await membersOf(out.registrationId)
    expect(m1.checkin).toMatchObject({ state: 'checked_in' })
    expect(m2.checkin).toEqual({ state: 'not_checked_in' })
    expect((await reg(out.registrationId)).checkedIn).toBe(false)
    // A member code is now that member's own gate credential (tests/emulator/teamMembersCheckin.emu.test.ts).
    const res2 = await json(await scan(new NextRequest('http://x/api/checkin/scan', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticketCode: m2.ticketCode, source: 'qr', eventSlug: FREE_EV }),
    })))
    expect(res2.body).toMatchObject({ success: true, alreadyCheckedIn: false, member: { memberIndex: 2 } })
    // Two of the three are in: the booking is still not checked in as a whole.
    expect(await reg(out.registrationId)).toMatchObject({ checkedIn: false, memberCheckin: { admitted: 2, total: 3, complete: false } })
  }, T)

  // ── Authorization and isolation ─────────────────────────────────────────────
  it('the guarded reader: own workspace only, refused while the flag is off', async () => {
    h.flag = 'on'
    const out = await free(team('Readers', 2))
    const mine = await readRegistrationMembers(out.registrationId, OWNER)
    expect(mine.ok && mine.members.map(m => m.memberIndex)).toEqual([1, 2, 3])
    expect(await readRegistrationMembers(out.registrationId, OTHER)).toEqual({ ok: false, reason: 'NOT_FOUND' })
    expect(await readRegistrationMembers('no-such-registration', OWNER)).toEqual({ ok: false, reason: 'NOT_FOUND' })
    h.flag = 'off'
    expect(await readRegistrationMembers(out.registrationId, OWNER)).toEqual({ ok: false, reason: 'DISABLED' })
  }, T)

  it('Firestore rules · a signed-in client (even the owner) can neither read nor write a member document', async () => {
    h.flag = 'on'
    const out = await free(team('Rules', 2))
    const rules = (await import('node:fs')).readFileSync((await import('node:path')).resolve(process.cwd(), 'firestore.rules'), 'utf8')
    const put = await fetch(`http://${EMULATOR}/emulator/v1/projects/${OWN_PROJECT}:securityRules`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content: rules }] } }),
    })
    expect(put.ok).toBe(true)
    const { initializeApp, deleteApp } = await import('firebase/app')
    const fs = await import('firebase/firestore')
    const app = initializeApp({ apiKey: 'demo-key', projectId: OWN_PROJECT }, `tm-rules-${P}`)
    const cdb = fs.getFirestore(app)
    const [host, port] = EMULATOR!.split(':')
    fs.connectFirestoreEmulator(cdb, host, Number(port), { mockUserToken: { sub: OWNER, user_id: OWNER, email: 'o@x.test', email_verified: true } })
    const id = `${out.registrationId}_m2`
    await expect(fs.getDoc(fs.doc(cdb, 'registrationMembers', id))).rejects.toMatchObject({ code: 'permission-denied' })
    await expect(fs.setDoc(fs.doc(cdb, 'registrationMembers', `${out.registrationId}_m9`), { name: 'x' })).rejects.toMatchObject({ code: 'permission-denied' })
    await expect(fs.getDocs(fs.query(fs.collection(cdb, 'registrationMembers'), fs.where('organizerUid', '==', OWNER)))).rejects.toMatchObject({ code: 'permission-denied' })
    await deleteApp(app)
  }, T)
})
