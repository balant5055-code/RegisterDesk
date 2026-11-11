// P2.3 · WS4-D1 — a dispute WON and then reported LOST on REAL Firestore (emulator, private namespace), through the real
// signed webhook, the real release job and the real payout-exposure read. D-P1: the LOST restores THIS dispute's protection
// (unreleased → hold, released → reservation, reversed → none, recorded), keeps the status WON and the review open, and
// applies no loss. D-P3: the reconciler flags an UNPROTECTED lost-after-won record and never a protected / reversed one.
// Every scenario: wallet balances unchanged, no reversal row, no clawback, no other hold touched.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23d1_emu'

vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_d1', RAZORPAY_KEY_SECRET: 'd1', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))

type Json = Record<string, unknown>

describeEmu('P2.3 · WS4-D1 · protection restored on LOST after WON', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let reverse: typeof import('@/lib/firebase/firestore/platformTransactions').reversePlatformTransactionAndDebit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let exposureOf: typeof import('@/lib/settlements/payoutExposure').readPayoutExposure
  let n = 0

  async function organizer(tag: string) {
    const uid = `d1-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: 1, rejectionNote: null, createdAt: t, updatedAt: t })
    return uid
  }
  /** a credited registration payment (the real credit path); released through the real job unless release: false */
  async function paid(uid: string, net: number, o: { release?: boolean } = {}) {
    const id = `d1-${P}-${++n}`, ev = `d1-ev-${P}`
    await db.doc(`registrations/${id}`).set({ organizerUid: uid, eventSlug: ev, status: 'confirmed', paymentStatus: 'paid', amount: net, passId: 'p1', paymentId: `p_${id}`, orderId: `o_${id}` })
    await db.doc(`paymentIntents/o_${id}`).set({ amount: net, registrationId: id, eventSlug: ev, organizerUid: uid, status: 'paid', paymentId: `p_${id}`, currency: 'INR' })
    await credit({
      id: `ptx_${id}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: ev, entityType: 'event', sourceId: id, sourceType: 'registration',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: net, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, netSettlementPaise: net,
      feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: `p_${id}`, gatewayOrderId: `o_${id}`,
    } as never, { organizerUid: uid, grossAmountPaise: net, feesTotalPaise: 0, netSettlementPaise: net } as never)
    if (o.release !== false) {
      await db.doc(`platformTransactions/ptx_${id}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
      await release({ limit: 500 })
      expect((await ptx(`ptx_${id}`))?.releaseStatus).toBe('released')
    }
    return { id, ptxId: `ptx_${id}`, orderId: `o_${id}`, paymentId: `p_${id}` }
  }
  async function hook(eventType: string, a: { paymentId: string; orderId: string }, id: string, amount: number) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const status = eventType.endsWith('.won') ? 'won' : eventType.endsWith('.lost') ? 'lost' : 'open'
    const body = JSON.stringify({ entity: 'event', event: eventType, contains: ['payment', 'dispute'], created_at: 1_800_000_000, payload: {
      dispute: { entity: { id, entity: 'dispute', payment_id: a.paymentId, amount, currency: 'INR', amount_deducted: status === 'lost' ? amount : 0, reason_code: 'chargeback_test', status, phase: 'chargeback', created_at: 1_800_000_000 } },
      payment: { entity: { id: a.paymentId, order_id: a.orderId, amount, currency: 'INR', status: 'captured' } },
    } })
    const sig = createHmac('sha256', WHSEC).update(body).digest('hex')
    const r = await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))
    expect(r.status, eventType).toBe(200)
  }
  const ptx = async (id: string) => (await db.doc(`platformTransactions/${id}`).get()).data() as Json | undefined
  const dispute = async (id: string) => (await db.doc(`paymentDisputes/${id}`).get()).data() as Json
  const disputeId = () => `disp_d1_${P}_${++n}`
  const balances = async (uid: string) => { const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data()!; return { pending: w.pendingPaise, available: w.availablePaise, inTransit: w.inTransitPaise ?? 0, settled: w.settledPaise ?? 0 } }
  /** the financial footprint of one organizer: wallet BALANCES, clawbacks, ledger rows (incl. reversal rows) */
  const footprint = async (uid: string) => ({
    balances: await balances(uid),
    clawbacks: (await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).docs.map(d => d.id),
    rows: (await db.collection('platformTransactions').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.get('status'), d.get('netSettlementPaise')]).sort(),
  })
  const reconFindings = async () => {
    const { readReconciliation } = await import('@/lib/finance/reconciliation/reconReads')
    const { resolveRange } = await import('@/lib/finance/dateRange')
    const all = resolveRange({ preset: 'all' }); if (!all.ok) throw new Error('range')
    const r = await readReconciliation(all.range)
    const cat = r.categories.find(c => c.key === 'dispute_holds')!
    expect(cat.state, cat.reason).not.toBe('failed')
    return r.exceptions.filter(x => x.kind === 'dispute_lost_after_won_unprotected').map(x => x.record.id)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit, reversePlatformTransactionAndDebit: reverse } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    exposureOf = (await import('@/lib/settlements/payoutExposure')).readPayoutExposure
  }, T)
  afterAll(() => undefined)
  beforeEach(() => undefined)

  const ids: Record<string, string> = {}

  it('E1 · UNRELEASED settlement: the LOST restores this dispute\'s hold — status stays WON, review open, release still refused, nothing financial', async () => {
    const uid = await organizer('e1')
    const a = await paid(uid, 20_000, { release: false })
    await db.doc(`platformTransactions/${a.ptxId}`).update({ approvalHold: { reason: 'unrelated', by: 'x' } })   // an unrelated hold
    const id = ids.e1 = disputeId()
    await hook('payment.dispute.created', a, id, 20_000)
    await hook('payment.dispute.won', a, id, 20_000)
    expect(await dispute(id)).toMatchObject({ status: 'won', holdActive: false })
    expect((await ptx(a.ptxId))?.disputeHolds ?? {}).toEqual({})
    const before = await footprint(uid)
    await hook('payment.dispute.lost', a, id, 20_000)
    const d = await dispute(id)
    expect(d).toMatchObject({ status: 'won', outcome: 'won', reviewOpen: true, holdActive: true, protection: 'hold', exposurePaise: 20_000, protectionRestoration: { trigger: 'lost_after_won', outcome: 'hold', exposurePaise: 20_000 } })
    expect(d.reviewReasons).toContain('lost_after_won')
    expect(d.lossApplied).toBeUndefined()
    const row = await ptx(a.ptxId)
    expect((row?.disputeHolds as Json)[id]).toMatchObject({ amountPaise: 20_000, exposurePaise: 20_000 })
    expect(row).toMatchObject({ status: 'completed', releaseStatus: 'pending', approvalHold: { reason: 'unrelated', by: 'x' } })
    // the release job refuses it (the restored hold), even with the approval hold lifted
    await db.doc(`platformTransactions/${a.ptxId}`).update({ approvalHold: null, paidAt: new Date(Date.now() - 30 * DAY) })
    await release({ limit: 500 })
    expect((await ptx(a.ptxId))?.releaseStatus).toBe('pending')
    await db.doc(`platformTransactions/${a.ptxId}`).update({ approvalHold: { reason: 'unrelated', by: 'x' } })
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('E2 · RELEASED settlement: the LOST restores the reservation (wallet touched, balances unchanged) — withdrawable reflects it', async () => {
    const uid = await organizer('e2')
    const a = await paid(uid, 30_000)
    const id = ids.e2 = disputeId()
    await hook('payment.dispute.created', a, id, 30_000)
    await hook('payment.dispute.won', a, id, 30_000)
    const ex0 = await exposureOf(uid)
    expect(ex0).toMatchObject({ ok: true, exposure: { disputeReservedPaise: 0 } })
    const before = await footprint(uid)
    const touched0 = (await db.doc(`organizerRevenueWallets/${uid}`).get()).get('exposureChangedAt')?.toMillis?.() ?? 0
    await hook('payment.dispute.lost', a, id, 30_000)
    expect(await dispute(id)).toMatchObject({ status: 'won', reviewOpen: true, holdActive: true, protection: 'reservation', exposurePaise: 30_000, protectionRestoration: { outcome: 'reservation' } })
    expect((await ptx(a.ptxId))?.disputeHolds ?? {}).toEqual({})                                     // a released row is never held
    expect((await ptx(a.ptxId))).toMatchObject({ status: 'completed', releaseStatus: 'released' })
    const ex1 = await exposureOf(uid)
    expect(ex1).toMatchObject({ ok: true, exposure: { disputeReservedPaise: 30_000, disputeCount: 1 } })
    const { withdrawableAfterExposure } = await import('@/lib/settlements/payoutExposure')
    const b = await balances(uid)
    expect(withdrawableAfterExposure(b.available, b.inTransit, (ex1 as { exposure: { totalPaise: number } }).exposure)).toBe(0)
    expect((await db.doc(`organizerRevenueWallets/${uid}`).get()).get('exposureChangedAt').toMillis()).toBeGreaterThanOrEqual(touched0)
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('E3 · WON arrived BEFORE created (never protected): the LOST protects it for the first time', async () => {
    const uid = await organizer('e3')
    const a = await paid(uid, 15_000, { release: false })
    const id = disputeId()
    await hook('payment.dispute.won', a, id, 15_000)
    await hook('payment.dispute.created', a, id, 15_000)                                                // late created: evidence only
    expect(await dispute(id)).toMatchObject({ status: 'won', holdActive: false, protection: 'none' })
    const before = await footprint(uid)
    await hook('payment.dispute.lost', a, id, 15_000)
    expect(await dispute(id)).toMatchObject({ status: 'won', reviewOpen: true, holdActive: true, protection: 'hold', reviewReasons: expect.arrayContaining(['lost_after_won']) })
    expect(((await ptx(a.ptxId))?.disputeHolds as Json)[id]).toMatchObject({ amountPaise: 15_000 })
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('E4 · a repeated LOST changes nothing: the restored hold is not rewritten, no second hold, no loss', async () => {
    const id = ids.e1
    const d0 = await dispute(id)
    const row0 = await ptx(String(d0.ptxId))
    await hook('payment.dispute.lost', { paymentId: String(d0.paymentId), orderId: String(d0.orderId) }, id, 20_000)
    const d1 = await dispute(id), row1 = await ptx(String(d0.ptxId))
    expect(d1).toMatchObject({ status: 'won', holdActive: true, protection: 'hold' })
    expect((d1.protectionRestoration as Json).at).toEqual((d0.protectionRestoration as Json).at)       // not re-applied
    expect(row1?.disputeHolds).toEqual(row0?.disputeHolds)
    expect(Object.keys(row1?.disputeHolds as Json)).toEqual([id])
  }, T)

  it('E5 · two CONCURRENT identical LOST deliveries: one hold, one restoration, no loss', async () => {
    const uid = await organizer('e5')
    const a = await paid(uid, 12_000, { release: false })
    const id = disputeId()
    await hook('payment.dispute.created', a, id, 12_000)
    await hook('payment.dispute.won', a, id, 12_000)
    const before = await footprint(uid)
    await Promise.all([hook('payment.dispute.lost', a, id, 12_000), hook('payment.dispute.lost', a, id, 12_000)])
    const d = await dispute(id)
    expect(d).toMatchObject({ status: 'won', holdActive: true, protection: 'hold', reviewOpen: true })
    expect(Object.keys((await ptx(a.ptxId))?.disputeHolds as Json)).toEqual([id])
    expect(d.lossApplied).toBeUndefined()
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('E6 · settlement REVERSED (refunded) before the LOST: no protection is restored (recorded as not applicable), nothing reversed again', async () => {
    const uid = await organizer('e6')
    const a = await paid(uid, 10_000)
    const id = ids.e6 = disputeId()
    await hook('payment.dispute.created', a, id, 10_000)
    await hook('payment.dispute.won', a, id, 10_000)
    await reverse(a.ptxId, 'refunded')                                                                  // fixture: the row was refunded elsewhere
    const before = await footprint(uid)
    await hook('payment.dispute.lost', a, id, 10_000)
    expect(await dispute(id)).toMatchObject({ status: 'won', reviewOpen: true, holdActive: false, protection: 'ledger_reversed', protectionRestoration: { outcome: 'not_applicable_ledger_reversed', exposurePaise: 0 }, reviewReasons: expect.arrayContaining(['lost_after_won']) })
    expect((await ptx(a.ptxId))).toMatchObject({ status: 'refunded' })
    expect((await ptx(a.ptxId))?.disputeHolds ?? {}).toEqual({})
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('E7 · another dispute\'s hold on the same settlement stays exactly as it was', async () => {
    const uid = await organizer('e7')
    const a = await paid(uid, 20_000, { release: false })
    const x = disputeId(), y = disputeId()
    await hook('payment.dispute.created', a, x, 5_000)
    await hook('payment.dispute.created', a, y, 5_000)
    await hook('payment.dispute.won', a, x, 5_000)
    const yHold = ((await ptx(a.ptxId))?.disputeHolds as Json)[y]
    expect(yHold).toBeTruthy()
    const before = await footprint(uid)
    await hook('payment.dispute.lost', a, x, 5_000)
    const holds = (await ptx(a.ptxId))?.disputeHolds as Json
    expect(Object.keys(holds).sort()).toEqual([x, y].sort())
    expect(holds[y]).toEqual(yHold)
    expect(await dispute(y)).toMatchObject({ status: 'open', holdActive: true })
    expect(await dispute(x)).toMatchObject({ status: 'won', holdActive: true, protection: 'hold' })
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('E8 · reconciliation: an UNPROTECTED legacy lost-after-won record is flagged; protected and reversed ones are not', async () => {
    // legacy records (as written BEFORE D-P1): won, then lost — protection never restored
    const uid = await organizer('e8')
    const rel = await paid(uid, 8_000)
    const unrel = await paid(uid, 9_000, { release: false })
    const legacyRel = disputeId(), legacyUnrel = disputeId()
    const legacy = (a: { id: string; ptxId: string; paymentId: string; orderId: string }, amount: number) => ({ disputeId: 'x', provider: 'razorpay', paymentId: a.paymentId, orderId: a.orderId, registrationId: a.id, ptxId: a.ptxId, organizerUid: uid, amountPaise: amount, exposurePaise: amount, status: 'won', outcome: 'won', protection: 'reservation', holdActive: false, reviewOpen: true, reviewReasons: ['lost_after_won'] })
    await db.doc(`paymentDisputes/${legacyRel}`).set({ ...legacy(rel, 8_000), disputeId: legacyRel })
    await db.doc(`paymentDisputes/${legacyUnrel}`).set({ ...legacy(unrel, 9_000), disputeId: legacyUnrel, protection: 'hold' })
    const before = await footprint(uid)
    const flagged = await reconFindings()
    expect(flagged).toEqual(expect.arrayContaining([legacyRel, legacyUnrel]))
    // never flagged: the protected E1 (hold) / E2 (reservation) records and the reversed E6 record
    for (const ok of [ids.e1, ids.e2, ids.e6]) expect(flagged, ok).not.toContain(ok)
    // the reconciler is read-only
    expect(await footprint(uid)).toEqual(before)
    expect(await dispute(legacyRel)).toMatchObject({ holdActive: false, reviewOpen: true })
  }, T)
})
