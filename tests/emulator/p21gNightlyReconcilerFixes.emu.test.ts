// P2.1G corrections to the EXISTING nightly reconciler — on REAL Firestore with the REAL refund and release engine:
// the protected refund route's own store calls (claimRefundOperation → markGatewayAttempt → markOperationInitiated),
// the refund record writer, the gateway counting (accumulatePaymentRefund) and failure (recordRefundFailure), the
// release job (releaseEligibleFunds) and the release-evidence sweep. Covers: pending gateway refund; unknown gateway
// outcome; planned partial; confirmed partial (F-09, released money); fully confirmed refund; partial refund followed
// by settlement release (stuck report + evidence sweep); a legitimately stuck release; duplicate and out-of-order
// refund events. The reconciler itself stays report-only. Private / demo namespace only.

import { describe, it, expect, beforeAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000

vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))

describeEmu('P2.1G · nightly reconciler corrections (real engine)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let reverse: typeof import('@/lib/firebase/firestore/platformTransactions').reversePlatformTransactionAndDebit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let regRefunds: typeof import('@/lib/refunds/registrationRefunds')
  let store: typeof import('@/lib/refunds/refundOperationStore')
  let stuck: typeof import('@/lib/reconciliation/stuckReleases')
  let regRecon: typeof import('@/lib/reconciliation/registrationRefunds')
  let attempts: typeof import('@/lib/settlements/releaseAttempts')
  let n = 0

  async function payment(uid: string, net: number) {
    const id = `p21gn-${P}-${++n}`
    await db.doc(`registrations/${id}`).set({ organizerUid: uid, eventSlug: 'e', status: 'confirmed', paymentStatus: 'paid', amount: net })
    await credit({
      id: `ptx_${id}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: 'e', entityType: 'event', sourceId: id, sourceType: 'registration',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: net, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, netSettlementPaise: net,
      feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: `pay_${id}`, gatewayOrderId: `order_${id}`,
    } as never, { organizerUid: uid, grossAmountPaise: net, feesTotalPaise: 0, netSettlementPaise: net } as never)
    await db.doc(`paymentIntents/order_${id}`).set({ orderId: `order_${id}`, amount: net, registrationId: id, paymentId: `pay_${id}`, currency: 'INR', status: 'paid' })
    await db.doc(`registrations/${id}`).set({ paymentStatus: 'paid', organizerUid: uid, eventSlug: 'e', amount: net })
    return { id, ptxId: `ptx_${id}`, orderId: `order_${id}`, paymentId: `pay_${id}` }
  }
  const age = (ptxId: string, days: number) => db.doc(`platformTransactions/${ptxId}`).update({ paidAt: new Date(Date.now() - days * DAY) })
  const record = (p: { id: string; orderId: string; paymentId: string }, refundId: string, amount: number, extra: Record<string, unknown> = {}) =>
    regRefunds.ensureRegistrationRefundRecord({ razorpayRefundId: refundId, gatewayPaymentId: p.paymentId, gatewayOrderId: p.orderId, amountPaise: amount,
      origin: 'webhook', initiatedBy: 'webhook', reason: 'gateway_refund', registrationId: p.id, eventSlug: 'e', organizerUid: null, ...extra } as never)
  const verdict = async (orderId: string) => regRecon.evaluateRegistrationRefunds(await regRecon.readRegistrationRefundFacts(orderId))
  const fields = (v: { mismatches: Array<{ field: string }> }) => v.mismatches.map(m => m.field)
  /** the protected route's own sequence, up to "the gateway accepted it" (no confirmation yet) */
  async function plannedPartial(p: { id: string; orderId: string; paymentId: string }, amount: number, refundId: string) {
    const c = await store.claimRefundOperation({ registrationId: p.id, orderId: p.orderId, paymentId: p.paymentId, callerUid: 'p21gn-org', requestedPaise: amount, operationKey: null })
    if (!c.ok || !('operation' in c)) throw new Error(`claim failed: ${JSON.stringify(c)}`)
    const opId = c.operation.operationId
    expect(await store.markGatewayAttempt({ orderId: p.orderId, operationId: opId })).toBe(true)
    await store.markOperationInitiated({ orderId: p.orderId, registrationId: p.id, operationId: opId, refundId })
    await record(p, refundId, amount, { origin: 'organizer', initiatedBy: 'p21gn-org', reason: 'organizer refund', metadata: { refundOperationId: opId, refundKind: 'partial', gatewayStatus: 'pending' } })
    return opId
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ recordPlatformTransactionAndCredit: credit, reversePlatformTransactionAndDebit: reverse } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    regRefunds = await import('@/lib/refunds/registrationRefunds')
    store = await import('@/lib/refunds/refundOperationStore')
    stuck = await import('@/lib/reconciliation/stuckReleases')
    regRecon = await import('@/lib/reconciliation/registrationRefunds')
    attempts = await import('@/lib/settlements/releaseAttempts')
  }, T)

  it('1 · pending gateway refund → planned partial confirmed → partial followed by settlement release: never a false mismatch, never falsely stuck', async () => {
    const uid = `p21gn-org-${P}-1`
    const p = await payment(uid, 10_000)
    const rid = `rf_p21gn_plan_${P}`
    const opId = await plannedPartial(p, 3_000, rid)
    // accepted by the gateway, NOT confirmed, recorded 3 days ago: awaiting confirmation — formerly refundNotCounted
    await db.doc(`registrationRefunds/${rid}`).update({ createdAt: new Date(Date.now() - 3 * DAY) })
    const pending = await verdict(p.orderId)
    expect(pending.mismatches).toEqual([])
    expect(pending.unverifiable).toEqual([expect.objectContaining({ check: `refund:${rid}`, reason: 'awaiting_gateway_confirmation' })])
    // the gateway confirms: the real engine counts it, ACCOUNTS it (proportional reversal) and LIFTS the hold
    const acc = await regRefunds.accumulatePaymentRefund(p.orderId, rid, 3_000, { noteOperationId: opId })
    expect(acc).toMatchObject({ kind: 'partial', planned: true, holdLifted: true })
    const row = (await db.doc(`platformTransactions/${p.ptxId}`).get()).data()!
    expect(row).toMatchObject({ releaseStatus: 'pending', gatewayPartialRefund: { refundIds: [rid], refundedGrossPaise: 3_000, reversedNetPaise: 3_000 } })
    expect(row.releaseHold).toBeUndefined()
    expect(await verdict(p.orderId)).toEqual({ mismatches: [], unverifiable: [] })                                 // formerly partialRefundNotHeld
    // partial followed by release: pending now holds 7,000 = what the job will release; the replay used to price the row at 10,000
    await age(p.ptxId, 40)
    const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data()!
    expect(w.pendingPaise).toBe(7_000)
    const entry = (await stuck.reportStuckReleases()).entries.find(e => e.ptxId === p.ptxId)
    expect(entry).toMatchObject({ amountPaise: 7_000, verdict: 'unverifiable', reason: 'no_failure_evidence' })        // overdue, NOT stuck
    expect((await stuck.reconcileStuckReleases()).mismatches.filter(m => m.entityId === p.ptxId)).toEqual([])
    await release({ limit: 500 })
    expect((await db.doc(`platformTransactions/${p.ptxId}`).get()).get('releaseStatus')).toBe('released')
    const rel = await db.collection('settlementReleases').where('transactionId', '==', p.ptxId).get()
    expect(rel.docs.map(d => d.get('amountPaise'))).toEqual([7_000])
    // the release-evidence sweep confirms it (formerly inconsistent_release_amount: it compared 7,000 with 10,000)
    await db.doc(`settlementReleaseAttempts/${p.ptxId}`).set({ status: 'open', attempts: 1, lastCode: 'INSUFFICIENT', firstAttemptAt: new Date(), lastAttemptAt: new Date() })
    expect(await attempts.resolveConfirmedReleaseEvidence(p.ptxId)).toBe('resolved')
    expect(await verdict(p.orderId)).toEqual({ mismatches: [], unverifiable: [] })
  }, T)

  it('2 · confirmed partial of RELEASED money (F-09 accounts it) → clean; an UNACCOUNTED partial on released money is still the M4 gap', async () => {
    const uid = `p21gn-org-${P}-2`
    const p = await payment(uid, 10_000)
    await age(p.ptxId, 40); await release({ limit: 500 })
    const rid = `rf_p21gn_rel_${P}`
    await record(p, rid, 2_500)
    expect(await regRefunds.accumulatePaymentRefund(p.orderId, rid, 2_500)).toMatchObject({ kind: 'partial', settlementAlreadyReleased: true, partialReversal: expect.objectContaining({ reversalRowId: expect.any(String) }) })
    expect(await verdict(p.orderId)).toEqual({ mismatches: [], unverifiable: [] })
    // remove the accounting from the row (as on a record from before F-09): the gap is reported again, with its amount
    const { FieldValue } = await import('firebase-admin/firestore')
    await db.doc(`platformTransactions/${p.ptxId}`).update({ gatewayPartialRefund: FieldValue.delete() })
    expect((await verdict(p.orderId)).mismatches).toEqual([expect.objectContaining({ field: 'm4PartialRefundOnReleasedFunds', actual: 2_500 })])
  }, T)

  it('3 · unknown gateway outcome: an attempted operation with no refund — reported unverifiable, never a mismatch', async () => {
    const p = await payment(`p21gn-org-${P}-3`, 8_000)
    const c = await store.claimRefundOperation({ registrationId: p.id, orderId: p.orderId, paymentId: p.paymentId, callerUid: 'p21gn-org', requestedPaise: 2_000, operationKey: null })
    if (!c.ok || !('operation' in c)) throw new Error('claim failed')
    const opId = c.operation.operationId
    await store.markGatewayAttempt({ orderId: p.orderId, operationId: opId })
    expect(await verdict(p.orderId)).toEqual({ mismatches: [], unverifiable: [] })                                 // < 30 min: in flight
    await db.doc(`paymentIntents/${p.orderId}`).update({ [`refundOperations.${opId}.gatewayAttemptedAtMs`]: Date.now() - 60 * 60_000 })
    expect(await verdict(p.orderId)).toEqual({ mismatches: [], unverifiable: [expect.objectContaining({ check: `refund_operation:${opId}`, reason: 'gateway_outcome_unknown' })] })
  }, T)

  it('4 · fully confirmed refund: counted in full → reversal + registration refunded → clean; before them, the legitimate mismatches remain', async () => {
    const p = await payment(`p21gn-org-${P}-4`, 6_000)
    const rid = `rf_p21gn_full_${P}`
    await record(p, rid, 6_000)
    expect(await regRefunds.accumulatePaymentRefund(p.orderId, rid, 6_000)).toMatchObject({ kind: 'full' })
    expect(fields(await verdict(p.orderId))).toEqual(['missingLedgerReversal', 'registrationNotRefunded'])
    await reverse(p.ptxId)
    await db.doc(`registrations/${p.id}`).update({ paymentStatus: 'refunded' })
    expect(await verdict(p.orderId)).toEqual({ mismatches: [], unverifiable: [] })
  }, T)

  it('5 · duplicate and out-of-order refund events: counted once; processed→failed and failed→processed leave nothing counted — no mismatch', async () => {
    // duplicate: the same refund.processed delivered twice
    const a = await payment(`p21gn-org-${P}-5`, 10_000)
    const ra = `rf_p21gn_dup_${P}`
    await record(a, ra, 1_000)
    expect(await regRefunds.accumulatePaymentRefund(a.orderId, ra, 1_000)).toMatchObject({ kind: 'partial' })
    expect(await regRefunds.accumulatePaymentRefund(a.orderId, ra, 1_000)).toMatchObject({ kind: 'duplicate' })
    expect((await db.doc(`paymentIntents/${a.orderId}`).get()).get('gatewayRefundsPaise')).toEqual({ [ra]: 1_000 })
    expect(await verdict(a.orderId)).toEqual({ mismatches: [], unverifiable: [] })
    // processed, then a late failure: the count is removed; the record is failed
    const b = await payment(`p21gn-org-${P}-5b`, 10_000)
    const rb = `rf_p21gn_pf_${P}`
    await record(b, rb, 1_500)
    await regRefunds.accumulatePaymentRefund(b.orderId, rb, 1_500)
    await regRefunds.recordRefundFailure({ razorpayRefundId: rb, gatewayPaymentId: b.paymentId, gatewayOrderId: b.orderId, amountPaise: 1_500, origin: 'webhook', initiatedBy: 'webhook', reason: 'gateway_refund', registrationId: b.id, eventSlug: 'e', organizerUid: null, failureReason: 'bank rejected' } as never)
    expect((await db.doc(`paymentIntents/${b.orderId}`).get()).get('gatewayRefundsPaise') ?? {}).toEqual({})
    expect((await verdict(b.orderId)).mismatches).toEqual([])
    // failed first, then a late processed: never counted
    const c = await payment(`p21gn-org-${P}-5c`, 10_000)
    const rc = `rf_p21gn_fp_${P}`
    await regRefunds.recordRefundFailure({ razorpayRefundId: rc, gatewayPaymentId: c.paymentId, gatewayOrderId: c.orderId, amountPaise: 2_000, origin: 'webhook', initiatedBy: 'webhook', reason: 'gateway_refund', registrationId: c.id, eventSlug: 'e', organizerUid: null, failureReason: 'bank rejected' } as never)
    expect(await regRefunds.accumulatePaymentRefund(c.orderId, rc, 2_000)).toMatchObject({ kind: 'refund_failed' })
    expect(await verdict(c.orderId)).toEqual({ mismatches: [], unverifiable: [] })
  }, T)

  it('6 · a LEGITIMATELY stuck release (pending below the real, partial-adjusted amount) is still reported — and the real job refuses it', async () => {
    const uid = `p21gn-org-${P}-6`
    const p = await payment(uid, 10_000)
    const rid = `rf_p21gn_stk_${P}`
    const opId = await plannedPartial(p, 2_000, rid)
    await regRefunds.accumulatePaymentRefund(p.orderId, rid, 2_000, { noteOperationId: opId })
    await age(p.ptxId, 40)
    await db.doc(`organizerRevenueWallets/${uid}`).update({ pendingPaise: 5_000 })                                  // below the 8,000 the job would release
    const entry = (await stuck.reportStuckReleases()).entries.find(e => e.ptxId === p.ptxId)
    expect(entry).toMatchObject({ amountPaise: 8_000, verdict: 'stuck', reason: 'pending_below_release', evidence: expect.objectContaining({ pendingBeforeTurnPaise: 5_000 }) })
    expect((await stuck.reconcileStuckReleases()).mismatches).toEqual(expect.arrayContaining([expect.objectContaining({ entityId: p.ptxId, field: 'stuckRelease:pending_below_release', expected: 8_000, actual: 5_000 })]))
    await release({ limit: 500 })
    expect((await db.doc(`platformTransactions/${p.ptxId}`).get()).get('releaseStatus')).toBe('pending')              // refused (INSUFFICIENT), as reported
    // remove the deliberately stuck fixture so it does not take part in later release runs on this emulator
    await db.doc(`platformTransactions/${p.ptxId}`).delete()
  }, T)
})
