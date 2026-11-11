// Financial remediation · Phase 0 — the four READ-ONLY sizing reports against seeded emulator data.
// Every fixture id starts with a per-process prefix and every report runs with that prefix, so the
// shared emulator's other data never affects (or is affected by) this suite. The suite also proves the
// reports WROTE NOTHING: every seeded document's updateTime is unchanged after all reports ran.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `fp0${process.pid}`
const NOW = Date.parse('2026-10-30T12:00:00.000Z')
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000)

describeEmu('Phase 0 financial reports — read-only, against isolated seeded data', () => {
  let db: import('firebase-admin/firestore').Firestore
  let R: typeof import('@/lib/reports/financialPhase0')
  const seeded: string[] = []
  const put = async (p: string, data: Record<string, unknown>) => { await db.doc(p).set(data); seeded.push(p) }
  const updateTimes = async () => Promise.all(seeded.map(async p => (await db.doc(p).get()).updateTime?.toMillis() ?? -1))
  let before: number[] = []

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    R = await import('@/lib/reports/financialPhase0')

    // a · licence orders
    const order = (purpose: string, status: string, extra: Record<string, unknown>) =>
      ({ purpose, status, eventId: `${P}-event`, organizerUid: `${P}-org`, razorpayAmountPaise: 17700, ...extra })
    await put(`licenseOrders/${P}_cap_old_paid`, order('capacity_increase', 'created', { razorpayOrderId: 'order_x1', razorpayPaymentId: 'pay_x1', createdAt: hoursAgo(48) }))
    await put(`licenseOrders/${P}_cap_old_unknown`, order('capacity_increase', 'created', { razorpayOrderId: 'order_x2', razorpayPaymentId: null, createdAt: hoursAgo(30), manualRefundHoldId: `license_hold_${P}_cap_old_unknown` }))
    await put(`failedRefunds/license_hold_${P}_cap_old_unknown`, { status: 'open' })
    await put(`licenseOrders/${P}_dec_old_unknown`, order('capacity_decrease', 'created', { razorpayOrderId: 'order_x5', createdAt: hoursAgo(26) }))
    await put(`licenseOrders/${P}_add_old_norzp`, order('addon', 'created', { razorpayOrderId: null, createdAt: hoursAgo(72), razorpayAmountPaise: 5900 }))
    await put(`licenseOrders/${P}_cap_recent`, order('capacity_increase', 'created', { razorpayOrderId: 'order_x3', createdAt: hoursAgo(1) }))
    await put(`licenseOrders/${P}_cap_paid`, order('capacity_increase', 'paid', { razorpayOrderId: 'order_x4', createdAt: hoursAgo(100) }))
    await put(`licenseOrders/${P}_lic_created`, order('license', 'created', { razorpayOrderId: 'order_x6', createdAt: hoursAgo(100) }))

    // b · certificate units
    await put(`eventServiceAllowances/${P}_d1`, { organizerUid: `${P}-org`, certificates: { purchased: 10, consumed: 3 } })
    await put(`eventServiceAllowances/${P}_d1/usage/cert_${P}c1`, { service: 'certificates', quantity: 1, createdAt: hoursAgo(5) })
    await put(`eventServiceAllowances/${P}_d1/usage/cert_${P}c2`, { service: 'certificates', quantity: 1, createdAt: hoursAgo(5) })
    await put(`eventServiceAllowances/${P}_d1/usage/cert_${P}c3`, { service: 'certificates', quantity: 1, createdAt: hoursAgo(0) })
    await put(`eventServiceAllowances/${P}_d1/usage/wa_reg_${P}r1`, { service: 'whatsapp', quantity: 1 })
    await put(`eventServiceAllowances/${P}_d2`, { organizerUid: `${P}-org` })
    await put(`certificates/${P}c1`, { certificateId: `${P}c1` })
    await put(`certificateClaims/${P}_claim3`, { certificateId: `${P}c3` })

    // c · legacy wallets
    await put(`organizerWallets/${P}_w1`, { balancePaise: 0 })
    await put(`organizerWallets/${P}_w2`, { balancePaise: 12345, updatedAt: hoursAgo(500) })
    await put(`organizerWallets/${P}_w3`, { balancePaise: 'bad' })
    await put(`organizerWallets/${P}_w4`, { balancePaise: -10 })
    await put(`organizerWallets/${P}_w5`, { balancePaise: 655 })

    // d · retired media credits
    await put(`mediaCreditPurchases/${P}_p1`, { status: 'paid', organizerUid: `${P}-org`, credits: 100, amountPaise: 10000, createdAt: hoursAgo(900) })
    await put(`mediaCreditPurchases/${P}_p2`, { status: 'pending', organizerUid: `${P}-org`, credits: 50, amountPaise: 5000, gatewayPaymentId: 'pay_mc2' })
    await put(`mediaCreditPurchases/${P}_p3`, { status: 'pending', organizerUid: `${P}-org`, credits: 50, amountPaise: 5000, gatewayPaymentId: null })
    await put(`mediaCreditPurchases/${P}_p4`, { status: 'granted', organizerUid: `${P}-org`, credits: 50, amountPaise: 5000 })
    await put(`mediaCreditRefunds/${P}_r1`, { status: 'approved', organizerUid: `${P}-org`, credits: 5, refundAmountPaise: 500 })
    await put(`mediaCreditRefunds/${P}_r2`, { status: 'settling', organizerUid: `${P}-org`, credits: 2, refundAmountPaise: 200 })
    await put(`mediaCreditRefunds/${P}_r3`, { status: 'settled', organizerUid: `${P}-org`, credits: 1, refundAmountPaise: 100 })

    before = await updateTimes()
  }, T)

  afterAll(async () => {
    for (const p of [...seeded].reverse()) await db.doc(p).delete().catch(() => null)   // only this suite's own documents
  }, T)

  it('a · capacity / add-on orders still created after the window, classified from local evidence only', async () => {
    const r = await R.reportCapacityAddonOrders(db, { docIdPrefix: P, nowMs: NOW, olderThanHours: 24 })
    const byId = Object.fromEntries(r.rows.map(x => [x.orderId, x]))
    expect(Object.keys(byId).sort()).toEqual([`${P}_add_old_norzp`, `${P}_cap_old_paid`, `${P}_cap_old_unknown`, `${P}_dec_old_unknown`].sort())
    expect(byId[`${P}_cap_old_paid`].evidence).toBe('payment_recorded_not_applied')
    expect(byId[`${P}_cap_old_unknown`]).toMatchObject({ evidence: 'gateway_status_unknown', holdRecordExists: true, ageHours: 30 })
    expect(byId[`${P}_add_old_norzp`].evidence).toBe('no_razorpay_order')
    expect(r.totals).toMatchObject({ ordersOlderThanWindow: 4, paymentRecordedNotApplied: 1, gatewayStatusUnknown: 2, noRazorpayOrder: 1, withHoldRecord: 1, amountPaiseAtStake: 3 * 17700 })
    expect(r.limitations.join(' ')).toMatch(/NOT checked against Razorpay/)
  }, T)

  it('b · certificate units with no certificate: a probable leak vs an issuance still holding its claim', async () => {
    const r = await R.reportOrphanedCertificateUnits(db, { docIdPrefix: P, nowMs: NOW })
    expect(r.rows.map(x => [x.certificateId, x.state]).sort()).toEqual([[`${P}c2`, 'no_certificate_no_claim'], [`${P}c3`, 'no_certificate_claim_exists']])
    expect(r.totals).toMatchObject({ ledgersScanned: 2, certificateUnitsScanned: 3, orphanedNoClaim: 1, noCertificateClaimExists: 1, unitsAtStake: 1 })
  }, T)

  it('c · legacy wallet balances: positive balances totalled, invalid ones flagged, zero ones counted', async () => {
    const r = await R.reportLegacyWalletBalances(db, { docIdPrefix: P, nowMs: NOW })
    expect(r.totals).toEqual({ walletsScanned: 5, walletsAtZero: 1, walletsWithBalance: 2, totalBalancePaise: 13000, walletsWithInvalidBalance: 2 })
    expect(r.rows.find(x => x.organizerUid === `${P}_w3`)).toMatchObject({ balancePaise: null, balanceValid: false })
    expect(r.rows.find(x => x.organizerUid === `${P}_w4`)).toMatchObject({ balancePaise: -10, balanceValid: false })
  }, T)

  it('d · retired media credits: paid-not-granted, pending-with-payment, approved-not-settled', async () => {
    const r = await R.reportRetiredMediaCredits(db, { docIdPrefix: P, nowMs: NOW })
    expect(r.rows.map(x => [x.id, x.finding]).sort()).toEqual([
      [`${P}_p1`, 'purchase_paid_not_granted'], [`${P}_p2`, 'purchase_pending_with_payment'],
      [`${P}_r1`, 'refund_approved_not_settled'], [`${P}_r2`, 'refund_approved_not_settled'],
    ])
    expect(r.totals).toMatchObject({ purchasesPaidNotGranted: 1, purchasesPendingWithPayment: 1, refundsApprovedNotSettled: 2, purchaseAmountPaise: 15000, refundAmountPaise: 700 })
  }, T)

  it('pagination and the document cap: page size 1 gives the same answer; a cap reports truncation', async () => {
    const paged = await R.reportLegacyWalletBalances(db, { docIdPrefix: P, nowMs: NOW, pageSize: 1 })
    expect(paged.totals.totalBalancePaise).toBe(13000)
    expect(paged.truncated).toBe(false)
    const capped = await R.reportLegacyWalletBalances(db, { docIdPrefix: P, nowMs: NOW, pageSize: 2, maxDocs: 3 })
    expect(capped).toMatchObject({ scanned: 3, truncated: true })
  }, T)

  it('the reports wrote NOTHING: every seeded document is unchanged', async () => {
    expect(await updateTimes()).toEqual(before)
  }, T)
})
