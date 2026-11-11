// PL-A7 closure (Option B) — platform revenue over REAL ledger rows written by the REAL money paths, on a PRIVATE
// namespace (so "platform-wide" = exactly the rows this suite writes):
//   credit             recordPlatformTransactionAndCredit (organizer-pays sale)
//   full refund        reversePlatformTransactionAndDebit(…, 'refunded')      — replayed: no second reversal
//   full dispute loss  reversePlatformTransactionAndDebit(…, 'disputed')
//   gateway partial    prepareGatewayPartialReversal + stage (the webhook's writer) — replayed: skipped
//   manual refunds     requestManualRefund + completeManualRefund (maker-checker) — partial, then the rest; replayed
//   dispute partial    the writer's row shape (ptx_{reg}_dsppartial_{id}) — its own writer needs a full dispute fixture
// Checked: readPlatformRevenue (aggregates + bounded reads) === platformRevenueOfRows over every row read back, and both
// equal the hand-computed figure; GST / gateway / organizer money never in it; an attendee-pays row ⇒ refused.
// No money moves: Razorpay is stubbed and never asked to refund.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `pr${process.pid}`

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_pr', RAZORPAY_KEY_SECRET: 'x',
  razorpay: { payments: {
    fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    refund: async () => { throw new Error('no gateway refund may be created in this suite') },
  } },
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))

describeEmu('PL-A7 closure · platform revenue (accounting only)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let reverse: typeof import('@/lib/firebase/firestore/platformTransactions').reversePlatformTransactionAndDebit
  let svc: typeof import('@/lib/refunds/manualRefunds')
  let partial: typeof import('@/lib/refunds/gatewayPartialReversal')
  let readPlatformRevenue: typeof import('@/lib/finance/platformRevenueReader').readPlatformRevenue
  let pure: typeof import('@/lib/finance/platformRevenue')
  const MAKER = `${P}-maker`, CHECKER = `${P}-checker`
  let prevAdmins: string | undefined
  let n = 0

  // ₹1,000 organizer-pays ticket: base ₹10 + GST ₹1.80 platform fee, gateway ₹20 → organizer net ₹968.20
  const GROSS = 100_000, BASE = 1_000, GST = 180, GW = 2_000, NET = GROSS - BASE - GST - GW
  async function paid() {
    const organizerUid = `${P}-org-${++n}`, regId = `${P}-reg-${n}`, orderId = `order_${P}_${n}`, paymentId = `pay_${P}_${n}`
    await db.doc(`registrations/${regId}`).set({ id: regId, organizerUid, eventSlug: `${P}-ev`, paymentStatus: 'paid', status: 'confirmed', amount: GROSS, paymentId,
      attendee: { name: 'Synthetic Attendee', email: `a${n}@rd.test` }, createdAt: new Date() })
    await db.doc(`paymentIntents/${orderId}`).set({ orderId, registrationId: regId, organizerUid, eventSlug: `${P}-ev`, amount: GROSS, currency: 'INR', paymentId, status: 'paid', provider: 'razorpay' })
    await credit({
      id: `ptx_${regId}`, type: 'event_registration', category: 'ticketed', organizerUid, entityId: `${P}-ev`, entityType: 'event',
      sourceId: regId, sourceType: 'registration', payerName: 'Synthetic Attendee', payerEmail: `a${n}@rd.test`,
      grossAmountPaise: GROSS, platformFeeBasePaise: BASE, platformFeeGstPaise: GST, platformFeeTotalPaise: BASE + GST,
      gatewayFeeEstimatePaise: GW, netSettlementPaise: NET, feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x',
      currency: 'INR', gateway: 'razorpay', gatewayPaymentId: paymentId, gatewayOrderId: orderId,
    } as never, { organizerUid, grossAmountPaise: GROSS, feesTotalPaise: BASE + GST + GW, netSettlementPaise: NET } as never)
    return { organizerUid, regId, orderId, ptxId: `ptx_${regId}` }
  }
  const gatewayPartial = async (s: { regId: string; ptxId: string }, refundId: string, amount: number) =>
    db.runTransaction(async tx => {
      const ref = db.doc(`platformTransactions/${s.ptxId}`)
      const ptx = (await tx.get(ref)).data() as never
      const p = await partial.prepareGatewayPartialReversal(tx, { ptxRef: ref, ptx, registrationId: s.regId, refundId, refundGrossPaise: amount, chargedPaise: GROSS, bucket: 'pending' })
      if (p.kind === 'apply') p.stage(tx)
      return p.kind === 'apply' ? 'apply' : (p as { reason: string }).reason
    })
  const manual = async (s: { regId: string }, amount: number, tag: string) => {
    const q = await svc.requestManualRefund({ registrationId: s.regId, requestKey: `${P}k${tag}${String(++n).padStart(6, '0')}`, amountPaise: amount, method: 'upi',
      recipientName: 'Synthetic Attendee', recipientDetail: 'synthetic@okaxis', reason: 'synthetic platform revenue test', adminUid: MAKER })
    if (!q.ok) throw new Error(`request refused: ${q.code}`)
    const c1 = await svc.completeManualRefund({ id: q.record.id, adminUid: CHECKER, reference: `UTR${P}${tag}`, transferredOn: '2026-11-08', note: 'synthetic' })
    const c2 = await svc.completeManualRefund({ id: q.record.id, adminUid: CHECKER, reference: `UTR${P}${tag}`, transferredOn: '2026-11-08', note: 'synthetic' })
    return { c1, c2 }
  }
  const allRows = async () => (await db.collection('platformTransactions').get()).docs.map(d => ({ id: d.id, ...d.data() }) as { id: string } & Record<string, unknown>)
  const both = async () => {
    const live = await readPlatformRevenue()
    const ref = pure.platformRevenueOfRows(await allRows())
    expect(live).toEqual(ref)
    return live
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').includes('-private-')) throw new Error('private demo namespace only (the reader is platform-wide)')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ recordPlatformTransactionAndCredit: credit, reversePlatformTransactionAndDebit: reverse } = await import('@/lib/firebase/firestore/platformTransactions'))
    svc = await import('@/lib/refunds/manualRefunds')
    partial = await import('@/lib/refunds/gatewayPartialReversal')
    ;({ readPlatformRevenue } = await import('@/lib/finance/platformRevenueReader'))
    pure = await import('@/lib/finance/platformRevenue')
    prevAdmins = process.env.ADMIN_UIDS
    process.env.ADMIN_UIDS = [prevAdmins, MAKER, CHECKER].filter(Boolean).join(',')
  }, T)
  afterAll(() => { if (prevAdmins === undefined) delete process.env.ADMIN_UIDS; else process.env.ADMIN_UIDS = prevAdmins })

  // the expected figure, built up as the scenarios run
  let expected = 0, expFull = 0, expPartial = 0, sales = 0

  it('empty ledger → ₹0, stated (not refused)', async () => {
    expect(await both()).toMatchObject({ ok: true, platformRevenuePaise: 0, feeBaseRecordedPaise: 0 })
  }, T)

  it('organizer-pays sale, no refund → its fee BASE only; GST, gateway and organizer gross excluded', async () => {
    await paid(); sales++; expected += BASE
    const r = await both()
    expect(r).toMatchObject({ ok: true, platformRevenuePaise: expected, excluded: { platformFeeGstPaise: GST * sales, gatewayFeeEstimatePaise: GW * sales } })
    if (r.ok) expect(r.platformRevenuePaise).not.toBe(GROSS)
  }, T)

  it('organizer-pays FULL refund → base given up; replaying the reversal gives up nothing more', async () => {
    const s = await paid(); sales++
    const a = await reverse(s.ptxId, 'refunded')
    const b = await reverse(s.ptxId, 'refunded')   // a replayed webhook / retried refund
    expect(a).toMatchObject({ found: true, reversed: true })
    expect(b).toMatchObject({ found: true, reversed: false, debited: 0 })
    expFull += BASE
    expect(await both()).toMatchObject({ ok: true, platformRevenuePaise: expected, fullReversalsPaise: expFull })
  }, T)

  it('FULL dispute loss → base given up', async () => {
    const s = await paid(); sales++
    await reverse(s.ptxId, 'disputed'); expFull += BASE
    expect(await both()).toMatchObject({ ok: true, platformRevenuePaise: expected, fullReversalsPaise: expFull })
  }, T)

  it('organizer-pays PARTIAL gateway refund 30% → proportional base share; the replay is skipped', async () => {
    const s = await paid(); sales++; expected += BASE
    expect(await gatewayPartial(s, `rfnd_${P}_a`, 30_000)).toBe('apply')
    expect(await gatewayPartial(s, `rfnd_${P}_a`, 30_000)).toBe('already_applied')
    expected -= 300; expPartial += 300
    expect(await both()).toMatchObject({ ok: true, platformRevenuePaise: expected, partialReversalsPaise: expPartial })
    // …and the final refund later flips it: the whole base, counted ONCE (not 300 + 1,000)
    await reverse(s.ptxId, 'refunded'); expected -= BASE - 300; expPartial -= 300; expFull += BASE
    expect(await both()).toMatchObject({ ok: true, platformRevenuePaise: expected, fullReversalsPaise: expFull, partialReversalsPaise: expPartial })
  }, T)

  it('MANUAL refunds: a partial, then the rest; each completion replayed → counted once; the rest gives up the whole base', async () => {
    const s = await paid(); sales++; expected += BASE
    const first = await manual(s, 25_000, 'm1')
    expect(first.c1.ok).toBe(true)
    expect((first.c2 as { duplicate?: boolean }).duplicate).toBe(true)
    expected -= 250; expPartial += 250
    expect(await both()).toMatchObject({ ok: true, platformRevenuePaise: expected, partialReversalsPaise: expPartial })
    const rest = await manual(s, 75_000, 'm2')
    expect(rest.c1.ok).toBe(true)
    expected -= 750; expPartial += 750
    const r = await both()
    expect(r).toMatchObject({ ok: true, platformRevenuePaise: expected, partialReversalsPaise: expPartial })
    const row = (await db.doc(`platformTransactions/${s.ptxId}`).get()).data() as { status: string; manualRefund?: { fullyRefunded?: boolean } }
    expect(row.status).toBe('completed')             // the manual workflow never flips the row…
    expect(row.manualRefund?.fullyRefunded).toBe(true)   // …it marks it fully refunded, and the whole base is given up
  }, T)

  it('a manual refund only REQUESTED (not completed) gives up nothing', async () => {
    const s = await paid(); sales++; expected += BASE
    const q = await svc.requestManualRefund({ registrationId: s.regId, requestKey: `${P}kpend${String(++n).padStart(6, '0')}`, amountPaise: 40_000, method: 'upi',
      recipientName: 'Synthetic Attendee', recipientDetail: 'synthetic@okaxis', reason: 'synthetic pending refund', adminUid: MAKER })
    expect(q.ok).toBe(true)
    expect(await both()).toMatchObject({ ok: true, platformRevenuePaise: expected })
  }, T)

  it('PARTIAL dispute loss (writer row shape) → proportional base share', async () => {
    const s = await paid(); sales++; expected += BASE
    const id = `${s.ptxId}_dsppartial_dp_${P}`
    await db.doc(`platformTransactions/${id}`).set({ id, type: 'event_registration', organizerUid: s.organizerUid, sourceId: s.regId, sourceType: 'registration',
      grossAmountPaise: 0, lossGrossPaise: 40_000, platformFeeReversalPaise: 472, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0,
      netSettlementPaise: -38_728, feeModel: 'organizer_pays', status: 'disputed', parentTransactionId: s.ptxId, disputeId: `dp_${P}`, reversalMethod: 'dispute_partial_loss', paidAt: new Date() })
    expected -= 400; expPartial += 400
    expect(await both()).toMatchObject({ ok: true, platformRevenuePaise: expected, partialReversalsPaise: expPartial })
  }, T)

  it('the final reconciliation: formula holds over everything written', async () => {
    const r = await both()
    expect(r).toEqual({
      ok: true, platformRevenuePaise: expected, feeBaseRecordedPaise: BASE * sales, fullReversalsPaise: expFull, partialReversalsPaise: expPartial,
      excluded: { platformFeeGstPaise: GST * sales, gatewayFeeEstimatePaise: GW * sales }, partiallyReversedSales: (r as { partiallyReversedSales: number }).partiallyReversedSales,
    })
    if (r.ok) expect(r.platformRevenuePaise).toBe(r.feeBaseRecordedPaise - r.fullReversalsPaise - r.partialReversalsPaise)
  }, T)

  it('⛔ an attendee-pays ledger row → the figure is refused (policy not implemented); removing it restores the figure', async () => {
    const id = `ptx_${P}_ap`
    await db.doc(`platformTransactions/${id}`).set({ id, sourceType: 'registration', status: 'completed', feeModel: 'customer_pays', grossAmountPaise: 100_000,
      platformFeeBasePaise: 1_000, platformFeeGstPaise: 180, platformFeeTotalPaise: 1_180, gatewayFeeEstimatePaise: 2_000, netSettlementPaise: 100_000, paidAt: new Date() })
    expect(await readPlatformRevenue()).toMatchObject({ ok: false, reason: 'attendee_pays_policy_not_implemented' })
    await db.doc(`platformTransactions/${id}`).delete()
    expect(await both()).toMatchObject({ ok: true, platformRevenuePaise: expected })
  }, T)
})
