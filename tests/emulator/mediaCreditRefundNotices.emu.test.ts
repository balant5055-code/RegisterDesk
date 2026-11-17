// Phase 5C — Media Credits refund notices are DURABLE outbox messages, on REAL Firestore (emulator).
//
// Real: the refund service (request / reject / approve / settle), its transactions, the wallet, ledger and lots,
// the notification outbox (stage, enqueue, lease, retry, settle). Stubbed: Razorpay (an external paid service),
// the email transport (scripted success / failure), Next's after() (recorded instead of run, so this test drives
// delivery exactly as the ops-alerts cron drain does).
//
// Media Credits are RETIRED in production (getCreditPolicy() reports credits off), which makes request / approve
// unreachable there; the policy is re-enabled HERE ONLY, as tests/emulator/creditRefunds.emu.test.ts did, so the
// four notice paths can be exercised. Reject and settle do not consult the policy and stay reachable for legacy refunds.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const SECRET = 'test_key_secret'

interface StubRefund { id: string; notes: Record<string, unknown>; amount: number; status: string }
const h = vi.hoisted(() => ({
  orderSeq: 0, refundSeq: 0,
  payments: new Map<string, Record<string, unknown>>(),
  refunds: [] as Array<{ id: string; notes: Record<string, unknown>; amount: number; status: string }>,
  failRefund: false, refundCreateCalls: 0,
  emails: [] as Array<{ to: string; subject: string; html: string }>,
  failSends: 0,
  scheduled: 0,
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_stub',
  RAZORPAY_KEY_SECRET: 'test_key_secret',
  razorpay: {
    orders: { create: async (o: { amount: number; currency: string }) => ({ id: `order_5C_${process.pid}_${++h.orderSeq}`, amount: o.amount, currency: o.currency }) },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      fetchMultipleRefund: async (paymentId: string) => ({ items: h.refunds.filter(r => r.notes.paymentId === paymentId) }),
      refund: async (paymentId: string, params: { amount: number; notes: Record<string, unknown> }) => {
        h.refundCreateCalls++
        if (h.failRefund) throw new Error('gateway declined')
        const r: StubRefund = { id: `rfnd_5C_${++h.refundSeq}`, notes: { ...params.notes, paymentId }, amount: params.amount, status: 'processed' }
        h.refunds.push(r)
        return r
      },
    },
  },
}))
// TEST ONLY — re-enable the retired credits engine (production keeps MEDIA_CREDITS_RETIRED = true).
vi.mock('@/features/media-credits/services', async orig => {
  const real = await orig<typeof import('@/features/media-credits/services')>()
  return { ...real, getCreditPolicy: async () => Object.freeze({ ...(await real.getCreditPolicy()), creditsEnabled: true }) }
})
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (_type: string, p: { to: string; subject: string; html: string }) => {
        if (h.failSends > 0) { h.failSends--; return { success: false, error: 'SMTP 451 temporary failure' } }
        h.emails.push({ to: p.to, subject: p.subject, html: p.html })
        return { success: true, messageId: `m_${h.emails.length}` }
      },
    },
  }
})
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => { h.scheduled++ } }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))

describeEmu('Phase 5C · Media Credits refund notices are durable outbox messages (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let businessConfig: typeof import('@/lib/config/businessConfigService')['businessConfig']
  let purchases: typeof import('@/features/media-credits/services/purchaseService')
  let refunds: typeof import('@/features/media-credits/services/refundService')
  let walletService: typeof import('@/features/media-credits/services')['walletService']
  let outbox: typeof import('@/lib/notifications/outbox')
  let notices: typeof import('@/features/media-credits/services/refundNotifications')
  let sign: (o: string, p: string, s: string) => string

  const UID = `emu-5c-org-${process.pid}`
  const EMAIL = `org.${process.pid}@example.test`
  const ADMIN = 'emu-5c-admin'

  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  const myNotices = async () => (await db.collection('notificationOutbox').where('audience.organizerUid', '==', UID).get()).docs
  const ledgerCount = async () => (await db.collection('mediaCreditLedger').where('organizerUid', '==', UID).get()).size
  const refundDoc = async (id: string) => (await db.collection('mediaCreditRefunds').doc(id).get()).data() as Record<string, unknown>
  const flush = () => new Promise(r => setTimeout(r, 50))

  async function reset() {
    businessConfig.clearRuntimeOverrides()
    h.payments.clear(); h.refunds = []; h.failRefund = false; h.refundCreateCalls = 0; h.emails = []; h.failSends = 0; h.scheduled = 0
    // Phase 5C.2 — the backlog tests seed > 1,000 refunds: deletes are committed in chunks (a batch holds 500).
    const refs: FirebaseFirestore.DocumentReference[] = [db.doc(`mediaCreditWallets/${UID}`)]
    for (const col of ['mediaCreditLedger', 'mediaCreditPurchases', 'mediaCreditReservations', 'mediaCreditSessions', 'mediaCreditReconciliations', 'mediaCreditRefunds']) {
      for (const d of (await db.collection(col).where('organizerUid', '==', UID).get()).docs) refs.push(d.ref)
    }
    for (const d of await myNotices()) refs.push(d.ref)
    // Phase 5C.1 — the recovery pass's one state document (its first-run anchor + 5C.2 cursor)
    refs.push(db.doc('notificationRecovery/mediaCreditRefundPaid'))
    for (let i = 0; i < refs.length; i += 400) {
      const batch = db.batch()
      for (const r of refs.slice(i, i + 400)) batch.delete(r)
      await batch.commit()
    }
    businessConfig.setRuntimeOverride('mediaStudio', {
      creditsEnabled: true, creditsPerPhoto: 1, creditUnitPricePaise: 100, minCreditPurchase: 1, refundsEnabled: true, refundWindowDays: 30,
      refundServiceChargeMethod: 'percent', refundServiceChargePercent: 10, refundServiceChargeFixedPaise: 0, minRefundablePaise: 100,
    } as never)
  }
  async function buy(credits: number): Promise<string> {
    const intent = await purchases.createPurchaseIntent({ organizerUid: UID, credits, actorUid: UID })
    const paymentId = `pay_for_${intent.gatewayOrderId}`
    h.payments.set(paymentId, { amount: intent.amountPaise, currency: 'INR', status: 'captured', order_id: intent.gatewayOrderId })
    await purchases.completePurchase({ organizerUid: UID, orderId: intent.gatewayOrderId, paymentId, signature: sign(intent.gatewayOrderId, paymentId, SECRET), actorUid: UID })
    return intent.purchaseId
  }
  const request = async () => refunds.createRefundRequest({ organizerUid: UID, purchaseId: await buy(100), reason: 'no longer needed', requestedBy: UID })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ businessConfig } = await import('@/lib/config/businessConfigService'))
    purchases = await import('@/features/media-credits/services/purchaseService')
    refunds = await import('@/features/media-credits/services/refundService')
    ;({ walletService } = await import('@/features/media-credits/services'))
    outbox = await import('@/lib/notifications/outbox')
    notices = await import('@/features/media-credits/services/refundNotifications')
    ;({ signPaymentVerification: sign } = await import('../mocks/razorpay'))
    await db.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', email: EMAIL, name: 'Org 5C', accountStatus: 'active' })
  }, T)
  beforeEach(async () => { await reset() }, T)
  afterAll(async () => { await reset(); businessConfig.clearRuntimeOverrides(); await db.doc(`users/${UID}`).delete() }, T)

  it('request ⇒ the notice is staged WITH the request (same commit), scheduled, and delivered once by the outbox', async () => {
    const r = await request()
    const id = notices.refundNoticeId('requested', r.refundId)
    const m = await box(id)
    expect(m).toMatchObject({ audience: { kind: 'organizer', organizerUid: UID }, subject: 'Your Media Credits refund request', heading: 'Refund request received', status: 'pending', attempts: 0 })
    expect(m?.template).toBeUndefined()                                         // generic layout: no template exists
    await flush()
    expect(h.scheduled).toBeGreaterThanOrEqual(1)                              // delivery requested after the commit
    expect(await outbox.deliverOutboxMessage(id)).toBe('sent')
    expect(h.emails).toHaveLength(1)
    expect(h.emails[0]).toMatchObject({ to: EMAIL, subject: 'Your Media Credits refund request' })
    expect(h.emails[0].html).toContain('Refund request received')
    expect(await outbox.deliverOutboxMessage(id)).toBe('done')                 // never twice
    expect(h.emails).toHaveLength(1)
  }, T)

  it('a refused request stages NO notice (it exists only if the request committed)', async () => {
    const purchaseId = await buy(100)
    await refunds.createRefundRequest({ organizerUid: UID, purchaseId, reason: 'first', requestedBy: UID })
    const before = (await myNotices()).length
    await expect(refunds.createRefundRequest({ organizerUid: UID, purchaseId, reason: 'second', requestedBy: UID })).rejects.toThrow()
    expect((await myNotices()).length).toBe(before)
  }, T)

  it('reject ⇒ one rejected notice with the reason; a replayed rejection stages nothing new', async () => {
    const r = await request()
    await refunds.rejectRefund({ refundId: r.refundId, adminUid: ADMIN, note: 'Outside the refund window' })
    const id = notices.refundNoticeId('rejected', r.refundId)
    const m = await box(id)
    expect(m).toMatchObject({ heading: 'Refund request declined', status: 'pending' })
    expect(m?.facts).toContainEqual({ label: 'Reason', value: 'Outside the refund window' })
    const snap = JSON.stringify(m)
    await refunds.rejectRefund({ refundId: r.refundId, adminUid: ADMIN, note: 'again' })      // double-click
    expect(JSON.stringify(await box(id))).toBe(snap)
    expect((await myNotices()).map(d => d.id).sort()).toEqual([notices.refundNoticeId('rejected', r.refundId), notices.refundNoticeId('requested', r.refundId)].sort())
  }, T)

  it('approve + settle ⇒ approved (staged in the debit transaction) and paid (enqueued after markSettled), one each; replays add nothing', async () => {
    const r = await request()
    const out = await refunds.approveRefund({ refundId: r.refundId, adminUid: ADMIN, note: null })
    expect(out.settled).toBe(true)
    const approved = await box(notices.refundNoticeId('approved', r.refundId))
    const paid = await box(notices.refundNoticeId('paid', r.refundId))
    expect(approved).toMatchObject({ heading: 'Refund approved', status: 'pending' })
    expect(paid).toMatchObject({ heading: 'Refund paid', status: 'pending' })
    expect(paid?.facts).toContainEqual({ label: 'Reference (appears on your card statement)', value: out.gatewayRefundId })
    const ids0 = (await myNotices()).map(d => d.id).sort()
    expect(ids0).toHaveLength(3)

    // Replays: a second approve, the reconciler / admin retry re-running the settlement.
    await refunds.approveRefund({ refundId: r.refundId, adminUid: ADMIN, note: null })
    await refunds.settleApprovedRefund(r.refundId)
    await refunds.settleApprovedRefund(r.refundId)
    expect((await myNotices()).map(d => d.id).sort()).toEqual(ids0)
    expect(h.refundCreateCalls).toBe(1)                                         // the money moved once
  }, T)

  it('a crash between markSettled and the paid enqueue is recovered by the next replay — exactly one paid notice', async () => {
    const r = await request()
    await refunds.approveRefund({ refundId: r.refundId, adminUid: ADMIN, note: null })
    const paidId = notices.refundNoticeId('paid', r.refundId)
    await db.collection('notificationOutbox').doc(paidId).delete()           // simulate the lost enqueue
    const calls0 = h.refundCreateCalls, ledger0 = await ledgerCount(), refund0 = await refundDoc(r.refundId)
    const again = await refunds.settleApprovedRefund(r.refundId)
    expect(again.settled).toBe(true)
    expect(await box(paidId)).toMatchObject({ heading: 'Refund paid', status: 'pending' })
    expect(h.refundCreateCalls).toBe(calls0)                                    // no second payout
    expect(await ledgerCount()).toBe(ledger0)
    expect((await refundDoc(r.refundId)).status).toBe(refund0.status)
  }, T)

  it('the worker FAILS, then retries successfully — the refund, wallet and ledger never move', async () => {
    const r = await request()
    await refunds.approveRefund({ refundId: r.refundId, adminUid: ADMIN, note: null })
    const paidId = notices.refundNoticeId('paid', r.refundId)
    const wallet0 = await walletService.getBalance(UID), ledger0 = await ledgerCount(), refund0 = JSON.stringify(await refundDoc(r.refundId))
    h.failSends = 1
    expect(await outbox.deliverOutboxMessage(paidId)).toBe('retry')
    const failed = await box(paidId)
    expect(failed).toMatchObject({ status: 'pending', attempts: 1 })
    expect(String(failed?.lastError)).toContain('SMTP 451')
    expect(h.emails).toHaveLength(0)
    // the cron drain picks it up later; force the backoff over
    await db.collection('notificationOutbox').doc(paidId).update({ nextAttemptAt: (await import('firebase-admin/firestore')).Timestamp.fromMillis(Date.now() - 1000) })
    expect(await outbox.deliverOutboxMessage(paidId)).toBe('sent')
    expect(h.emails.map(e => e.subject)).toEqual(['Your Media Credits refund has been paid'])
    expect(await walletService.getBalance(UID)).toEqual(wallet0)
    expect(await ledgerCount()).toBe(ledger0)
    expect(JSON.stringify(await refundDoc(r.refundId))).toBe(refund0)
    expect(h.refundCreateCalls).toBe(1)
  }, T)

  it('a gateway failure leaves the refund approved with NO paid notice; the reconciler-style retry settles it and only then enqueues it', async () => {
    const r = await request()
    h.failRefund = true
    await expect(refunds.approveRefund({ refundId: r.refundId, adminUid: ADMIN, note: null })).rejects.toThrow()
    expect(await box(notices.refundNoticeId('approved', r.refundId))).toBeTruthy()
    expect(await box(notices.refundNoticeId('paid', r.refundId))).toBeUndefined()
    h.failRefund = false
    expect((await refunds.settleApprovedRefund(r.refundId)).settled).toBe(true)
    expect(await box(notices.refundNoticeId('paid', r.refundId))).toMatchObject({ heading: 'Refund paid' })
    expect(h.refundCreateCalls).toBe(2)                                         // one failed attempt, one success
  }, T)

  it('two concurrent approvals ⇒ one approved notice, one paid notice, one payout', async () => {
    const r = await request()
    const results = await Promise.allSettled([
      refunds.approveRefund({ refundId: r.refundId, adminUid: ADMIN, note: null }),
      refunds.approveRefund({ refundId: r.refundId, adminUid: ADMIN, note: null }),
    ])
    expect(results.some(x => x.status === 'fulfilled')).toBe(true)
    await refunds.settleApprovedRefund(r.refundId).catch(() => undefined)
    const ids = (await myNotices()).map(d => d.id).sort()
    expect(ids).toEqual(['approved', 'paid', 'requested'].map(k => notices.refundNoticeId(k as never, r.refundId)).sort())
    expect(h.refundCreateCalls).toBe(1)
  }, T)

  // ─── Phase 5C.1 · recovery of a missing PAID notice ───────────────────────────────────────────────

  const anchorAt = async (ms: number) => {
    const { Timestamp } = await import('firebase-admin/firestore')
    await db.doc('notificationRecovery/mediaCreditRefundPaid').set({ since: Timestamp.fromMillis(ms) })
  }
  /** A refund that is settled, whose paid notice was then lost (the crash between markSettled and the enqueue). */
  const settledWithoutNotice = async () => {
    const r = await request()
    await refunds.approveRefund({ refundId: r.refundId, adminUid: ADMIN, note: null })
    await db.collection('notificationOutbox').doc(notices.refundNoticeId('paid', r.refundId)).delete()
    return r.refundId
  }
  const financial = async (refundId: string) => JSON.stringify({
    refund: await refundDoc(refundId), wallet: await walletService.getBalance(UID), ledger: await ledgerCount(), gateway: h.refundCreateCalls,
    claims: (await db.collection('mediaCreditRefunds').where('organizerUid', '==', UID).get()).docs.map(d => [d.id, d.get('status'), d.get('settlingSince') ?? null]),
  })

  it('5C.1 · a settled refund with NO paid notice gets exactly one; a repeat finds it; nothing financial moves', async () => {
    await anchorAt(Date.now() - 3_600_000)
    const id = await settledWithoutNotice()
    const before = await financial(id)
    expect(await notices.recoverMissingPaidNotices()).toMatchObject({ scanned: 1, enqueued: 1, existing: 0, failed: 0, complete: true })
    expect(await box(notices.refundNoticeId('paid', id))).toMatchObject({ heading: 'Refund paid', status: 'pending', attempts: 0 })
    expect(await notices.recoverMissingPaidNotices()).toMatchObject({ scanned: 1, enqueued: 0, existing: 1 })
    expect(await notices.recoverMissingPaidNotices()).toMatchObject({ enqueued: 0, existing: 1 })
    expect((await myNotices()).filter(d => d.id.startsWith('mc_refund_paid_'))).toHaveLength(1)
    expect(await financial(id)).toBe(before)                                   // no gateway call, no refund / wallet / ledger / claim write
  }, T)

  it('5C.1 · an EXISTING paid notice — even one that failed and awaits retry — is never recreated or reset; no duplicate email', async () => {
    await anchorAt(Date.now() - 3_600_000)
    const r = await request()
    await refunds.approveRefund({ refundId: r.refundId, adminUid: ADMIN, note: null })
    const paidId = notices.refundNoticeId('paid', r.refundId)
    h.failSends = 1
    expect(await outbox.deliverOutboxMessage(paidId)).toBe('retry')
    const failed = JSON.stringify(await box(paidId))
    expect(await notices.recoverMissingPaidNotices()).toMatchObject({ existing: 1, enqueued: 0 })
    expect(JSON.stringify(await box(paidId))).toBe(failed)                     // attempts / lastError / backoff untouched
    expect(await outbox.deliverOutboxMessage(paidId)).toBe('sent')
    await notices.recoverMissingPaidNotices()
    expect(await outbox.deliverOutboxMessage(paidId)).toBe('done')
    expect(h.emails.filter(e => e.subject === 'Your Media Credits refund has been paid')).toHaveLength(1)
  }, T)

  it('5C.1 · requested, rejected and approved-but-unpaid refunds are ignored', async () => {
    await anchorAt(Date.now() - 3_600_000)
    const pending = await request()
    const rejected = await request()
    await refunds.rejectRefund({ refundId: rejected.refundId, adminUid: ADMIN, note: 'no' })
    const unpaid = await request()
    h.failRefund = true
    await expect(refunds.approveRefund({ refundId: unpaid.refundId, adminUid: ADMIN, note: null })).rejects.toThrow()
    h.failRefund = false
    expect(await notices.recoverMissingPaidNotices()).toMatchObject({ scanned: 0, enqueued: 0 })
    for (const id of [pending.refundId, rejected.refundId, unpaid.refundId]) expect(await box(notices.refundNoticeId('paid', id))).toBeUndefined()
  }, T)

  it('5C.1 · refunds settled BEFORE the first run (old code, emailed directly) are never re-notified; later ones are', async () => {
    const old = await settledWithoutNotice()
    await new Promise(res => setTimeout(res, 20))
    expect(await notices.recoverMissingPaidNotices()).toMatchObject({ scanned: 0, enqueued: 0 })   // first run anchors NOW
    expect(await box(notices.refundNoticeId('paid', old))).toBeUndefined()
    const anchor = (await db.doc('notificationRecovery/mediaCreditRefundPaid').get()).get('since')
    expect(anchor).toBeTruthy()
    await new Promise(res => setTimeout(res, 20))
    const fresh = await settledWithoutNotice()
    expect(await notices.recoverMissingPaidNotices()).toMatchObject({ scanned: 1, enqueued: 1 })
    expect(await box(notices.refundNoticeId('paid', fresh))).toBeTruthy()
    expect(await box(notices.refundNoticeId('paid', old))).toBeUndefined()
    expect((await db.doc('notificationRecovery/mediaCreditRefundPaid').get()).get('since').toMillis()).toBe(anchor.toMillis())   // anchored once
  }, T)

  it('5C.1 · recovery CONCURRENT with a settlement replay ⇒ exactly one paid notice, no second payout', async () => {
    await anchorAt(Date.now() - 3_600_000)
    for (let round = 0; round < 4; round++) {
      const id = await settledWithoutNotice()
      const calls0 = h.refundCreateCalls
      const [rec] = await Promise.all([notices.recoverMissingPaidNotices(), refunds.settleApprovedRefund(id), refunds.settleApprovedRefund(id)])
      expect(rec.failed).toBe(0)
      expect((await myNotices()).filter(d => d.id === notices.refundNoticeId('paid', id))).toHaveLength(1)
      expect(h.refundCreateCalls).toBe(calls0)
    }
  }, T)

  it('5C.1 · paging: small pages cover the whole window in one run; a page budget stops early and reports it', async () => {
    await anchorAt(Date.now() - 3_600_000)
    const ids: string[] = []
    for (let i = 0; i < 5; i++) ids.push(await settledWithoutNotice())
    expect(await notices.recoverMissingPaidNotices({ pageSize: 2, maxPages: 1 })).toMatchObject({ scanned: 2, enqueued: 2, pages: 1, complete: false })
    expect(await notices.recoverMissingPaidNotices({ pageSize: 2, maxPages: 5 })).toMatchObject({ scanned: 5, enqueued: 3, existing: 2, pages: 3, complete: true })
    for (const id of ids) expect(await box(notices.refundNoticeId('paid', id))).toBeTruthy()
    expect((await myNotices()).filter(d => d.id.startsWith('mc_refund_paid_'))).toHaveLength(5)
  }, T)

  // ─── Phase 5C.2 · resumable recovery (real Firestore ordering, cursors and transactions) ──────────
  // The pass only READS refunds, so these seed settled refund records directly (thousands of real refunds would
  // take an hour to create); the records carry the fields the pass reads, under this suite's organizer.

  const LONG = 600_000
  const paidCount = async () => (await db.collection('notificationOutbox').where('audience.organizerUid', '==', UID).get()).docs.filter(d => d.id.startsWith('mc_refund_paid_')).length
  async function seedSettled(count: number, at: (i: number) => import('firebase-admin/firestore').Timestamp, prefix = 'bk') {
    const ids: string[] = []
    for (let i = 0; i < count; i += 400) {
      const batch = db.batch()
      for (let j = i; j < Math.min(count, i + 400); j++) {
        const id = `${prefix}${process.pid}_${String(j).padStart(5, '0')}`
        ids.push(id)
        batch.set(db.collection('mediaCreditRefunds').doc(id), {
          refundId: id, organizerUid: UID, credits: 1, refundAmountPaise: 90, purchaseId: 'p', status: 'settled', settledAt: at(j), gatewayRefundId: `rfnd_${id}`,
        })
      }
      await batch.commit()
    }
    return ids
  }
  const runUntilComplete = async (max = 30) => {
    const runs: Array<Awaited<ReturnType<typeof notices.recoverMissingPaidNotices>>> = []
    for (let i = 0; i < max; i++) { const r = await notices.recoverMissingPaidNotices(); runs.push(r); if (r.complete) break }
    return runs
  }
  const stateDoc = async () => (await db.doc('notificationRecovery/mediaCreditRefundPaid').get()).data() as Record<string, unknown>

  it('5C.2 · 1,100 settled refunds: the ones beyond the first 500 are reached on later runs — each notice exactly once; money untouched', async () => {
    await anchorAt(Date.now() - 3_600_000)
    const { Timestamp } = await import('firebase-admin/firestore')
    const base = Date.now() - 60_000
    await seedSettled(1100, i => Timestamp.fromMillis(base - i * 10))
    const refundsBefore = JSON.stringify((await db.collection('mediaCreditRefunds').where('organizerUid', '==', UID).get()).docs.map(d => [d.id, d.data()]).sort())
    const runs = await runUntilComplete()
    expect(runs[0]).toMatchObject({ pages: 5, enqueued: 500, complete: false, cursorAdvanced: true })
    expect(runs.length).toBeGreaterThanOrEqual(3)
    expect(runs.at(-1)?.complete).toBe(true)
    expect(runs.reduce((s, r) => s + r.enqueued, 0)).toBe(1100)
    expect(await paidCount()).toBe(1100)
    expect(await stateDoc()).toMatchObject({ cursor: null, cycle: 1 })
    expect(JSON.stringify((await db.collection('mediaCreditRefunds').where('organizerUid', '==', UID).get()).docs.map(d => [d.id, d.data()]).sort())).toBe(refundsBefore)
    expect(h.refundCreateCalls).toBe(0)
    expect(await ledgerCount()).toBe(0)
    expect((await db.doc(`mediaCreditWallets/${UID}`).get()).exists).toBe(false)
  }, LONG)

  it('5C.2 · a refund settled DURING the backlog is reached on the next run', async () => {
    await anchorAt(Date.now() - 3_600_000)
    const { Timestamp } = await import('firebase-admin/firestore')
    const base = Date.now() - 60_000
    await seedSettled(700, i => Timestamp.fromMillis(base - i * 10))
    expect(await notices.recoverMissingPaidNotices()).toMatchObject({ enqueued: 500, complete: false })
    const [fresh] = await seedSettled(1, () => Timestamp.fromMillis(Date.now()), 'fresh')
    const r = await notices.recoverMissingPaidNotices()
    expect(r.headPages).toBe(1)
    expect(await box(notices.refundNoticeId('paid', fresh))).toBeTruthy()
  }, LONG)

  it('5C.2 · 230 refunds settled at the SAME instant: real Firestore id tie-break — none skipped, none repeated', async () => {
    await anchorAt(Date.now() - 3_600_000)
    const { Timestamp } = await import('firebase-admin/firestore')
    const same = new Timestamp(Math.floor((Date.now() - 60_000) / 1000), 123_456_000)
    const ids = await seedSettled(230, () => same, 'tie')
    let total = 0
    for (let i = 0; i < 10; i++) { const r = await notices.recoverMissingPaidNotices({ pageSize: 40, maxPages: 2 }); total += r.enqueued + r.duplicates; if (r.complete) break }
    expect(total).toBe(230)
    for (const id of ids) expect(await box(notices.refundNoticeId('paid', id))).toBeTruthy()
    expect(await paidCount()).toBe(230)
  }, LONG)

  it('5C.2 · CONCURRENT runs (3 at a time) never lose cursor progress or duplicate a notice', async () => {
    await anchorAt(Date.now() - 3_600_000)
    const { Timestamp } = await import('firebase-admin/firestore')
    const base = Date.now() - 60_000
    await seedSettled(900, i => Timestamp.fromMillis(base - i * 10))
    let completedCycles = 0
    for (let round = 0; round < 15 && completedCycles === 0; round++) {
      const rs = await Promise.all([notices.recoverMissingPaidNotices(), notices.recoverMissingPaidNotices(), notices.recoverMissingPaidNotices()])
      for (const r of rs) expect(r.failed).toBe(0)
      completedCycles = rs.filter(r => r.complete && r.cursorAdvanced).length
    }
    expect(completedCycles).toBe(1)                                             // the cycle completes ONCE
    expect(await paidCount()).toBe(900)                                        // every refund exactly once
    expect(await stateDoc()).toMatchObject({ cursor: null, cycle: 1 })
  }, LONG)

  it('5C.2 · existing pending / failed / sent notices stay byte-identical; repeated complete scans are idempotent', async () => {
    await anchorAt(Date.now() - 3_600_000)
    const { Timestamp } = await import('firebase-admin/firestore')
    const base = Date.now() - 60_000
    const ids = await seedSettled(150, i => Timestamp.fromMillis(base - i * 10))
    const pre = [ids[3], ids[70], ids[140]].map(id => notices.refundNoticeId('paid', id))
    await db.doc(`notificationOutbox/${pre[0]}`).set({ audience: { kind: 'organizer', organizerUid: UID }, status: 'pending', attempts: 0, marker: 'P' })
    await db.doc(`notificationOutbox/${pre[1]}`).set({ audience: { kind: 'organizer', organizerUid: UID }, status: 'failed', attempts: 5, lastError: 'SMTP 550', marker: 'F' })
    await db.doc(`notificationOutbox/${pre[2]}`).set({ audience: { kind: 'organizer', organizerUid: UID }, status: 'sent', marker: 'S' })
    const snap = async () => JSON.stringify(await Promise.all(pre.map(async id => (await db.doc(`notificationOutbox/${id}`).get()).data())))
    const before = await snap()
    await runUntilComplete()
    expect(await paidCount()).toBe(150)
    await runUntilComplete(); await runUntilComplete()
    expect(await paidCount()).toBe(150)
    expect(await snap()).toBe(before)
    expect((await stateDoc()).cycle).toBe(3)
  }, LONG)
})
