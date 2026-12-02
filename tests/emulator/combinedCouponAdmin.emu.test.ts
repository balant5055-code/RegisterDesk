// RD-COUPON-COMBINED · Stage 8 — Admin coupon management on REAL Firestore (private emulator):
//   scope stored at creation (default activation) · scope IMMUTABLE on edit (D2) · conversion by CLONE with audit ·
//   range validation · redemption-record reporting. Identity is mocked at the token boundary only.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const SUPER = `ccadm-super-${P}`
const C = (x: string) => `CCADM${P}${x}`

const h = vi.hoisted(() => ({ who: '' }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => (h.who || null),
  legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.who || null),
}))
vi.mock('@/lib/razorpay/client', () => new Proxy({}, {
  get(_t, key) {
    if (key === 'then' || typeof key === 'symbol') return undefined
    throw new Error(`payment provider touched: ${String(key)}`)
  },
}))

describeEmu('RD-COUPON-COMBINED · admin coupon management', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let svc: typeof import('@/lib/admin/licenseCouponService')
  const codes: string[] = []
  const REASON = 'Combined coupon launch test'

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    svc = await import('@/lib/admin/licenseCouponService')
  }, T)
  afterAll(async () => {
    for (const c of codes) await adminDb.doc(`licenseCoupons/${c}`).delete().catch(() => null)
    const r = await adminDb.collection('licenseCouponRedemptions').where('code', '==', C('RPT')).get().catch(() => null)
    for (const d of r?.docs ?? []) await d.ref.delete().catch(() => null)
    const a = await adminDb.collection('adminAuditLogs').where('adminUid', '==', SUPER).get().catch(() => null)
    for (const d of a?.docs ?? []) await d.ref.delete().catch(() => null)
  }, T)

  const get = async (code: string) => (await adminDb.doc(`licenseCoupons/${code}`).get()).data() as Record<string, unknown>
  const audits = async (code: string) => (await adminDb.collection('adminAuditLogs').where('entityId', '==', code).get()).docs.map(d => d.data())

  it('scope is stored at creation: explicit combined, default activation; invalid scope refused', async () => {
    codes.push(C('A'), C('B'))
    await svc.createCoupon({ code: C('A'), type: 'fixed', value: 50_000, scope: 'combined' }, SUPER, REASON)
    await svc.createCoupon({ code: C('B'), type: 'percentage', value: 10 }, SUPER, REASON)
    expect(await get(C('A'))).toMatchObject({ scope: 'combined', value: 50_000 })
    expect(await get(C('B'))).toMatchObject({ scope: 'activation' })
    await expect(svc.createCoupon({ code: C('X'), type: 'percentage', value: 10, scope: 'everything' as never }, SUPER, REASON)).rejects.toThrow(/scope must be one of/)
    expect((await audits(C('A')))[0]).toMatchObject({ action: 'license_coupon.created' })
    expect((await audits(C('A')))[0].metadata).toMatchObject({ scope: 'combined' })
  }, T)

  it('ranges that can never match are refused (create and edit)', async () => {
    await expect(svc.createCoupon({ code: C('R1'), type: 'percentage', value: 10, minPurchasePaise: 500, maxPurchasePaise: 100 }, SUPER, REASON)).rejects.toThrow(/minPurchasePaise cannot exceed/)
    await expect(svc.createCoupon({ code: C('R2'), type: 'percentage', value: 10, activatesAt: '2027-02-01T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z' }, SUPER, REASON)).rejects.toThrow(/activatesAt must be before/)
    codes.push(C('R3'))
    await svc.createCoupon({ code: C('R3'), type: 'percentage', value: 10, maxPurchasePaise: 1_000 }, SUPER, REASON)
    // an edit is checked against the STORED other end of the range
    await expect(svc.updateCoupon(C('R3'), { minPurchasePaise: 2_000 }, SUPER, REASON)).rejects.toThrow(/minPurchasePaise cannot exceed/)
  }, T)

  it('D2 — the scope cannot be changed by an edit (other fields can)', async () => {
    await expect(svc.updateCoupon(C('B'), { scope: 'combined' }, SUPER, REASON)).rejects.toThrow(/scope cannot be changed/)
    await expect(svc.updateCoupon(C('A'), { scope: 'activation' }, SUPER, REASON)).rejects.toThrow(/scope cannot be changed/)
    await svc.updateCoupon(C('A'), { scope: 'combined', description: 'same scope is fine' }, SUPER, REASON)
    expect(await get(C('A'))).toMatchObject({ scope: 'combined', description: 'same scope is fine', version: 2 })
    // a legacy coupon with NO scope field reads as activation, and stays so
    codes.push(C('L'))
    await adminDb.doc(`licenseCoupons/${C('L')}`).set({ ...(await get(C('B'))), code: C('L') })
    await adminDb.doc(`licenseCoupons/${C('L')}`).update({ scope: (await import('firebase-admin/firestore')).FieldValue.delete() })
    await expect(svc.updateCoupon(C('L'), { scope: 'combined' }, SUPER, REASON)).rejects.toThrow(/scope cannot be changed/)
    await svc.updateCoupon(C('L'), { scope: 'activation', campaign: 'x' }, SUPER, REASON)
  }, T)

  it('D2 — conversion by CLONE through the real route: new code, new scope, disabled, unused; source untouched; audited', async () => {
    h.who = SUPER
    const { POST } = await import('@/app/api/admin/license-coupons/[code]/route')
    const call = (code: string, body: Record<string, unknown>) => POST(
      new NextRequest(`http://localhost/api/admin/license-coupons/${code}`, { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ code }) },
    )
    const bad = await call(C('L'), { action: 'clone', newCode: C('LX'), scope: 'all', reason: REASON })
    expect(bad.status).toBe(400)
    codes.push(C('LC'), C('LK'))
    const ok = await call(C('L'), { action: 'clone', newCode: C('LC'), scope: 'combined', reason: REASON })
    expect(ok.status).toBe(201)
    expect(await get(C('LC'))).toMatchObject({ scope: 'combined', enabled: false, currentUses: 0, version: 1 })
    expect((await get(C('L'))).scope).toBeUndefined()   // the source is untouched
    const a = (await audits(C('LC'))).find(x => x.action === 'license_coupon.cloned')!
    expect(a.metadata).toMatchObject({ from: C('L'), fromScope: 'activation', toScope: 'combined' })
    // no scope ⇒ the clone keeps the source's scope
    expect((await call(C('L'), { action: 'clone', newCode: C('LK'), reason: REASON })).status).toBe(201)
    expect(await get(C('LK'))).toMatchObject({ scope: 'activation' })
    h.who = ''
  }, T)

  it('usage reports the redemption records by order type, discount and free orders', async () => {
    codes.push(C('RPT'))
    await svc.createCoupon({ code: C('RPT'), type: 'percentage', value: 20, scope: 'combined' }, SUPER, REASON)
    const FS = await import('firebase-admin/firestore')
    const rec = (id: string, orderType: string, payable: number, red: number, mode: string, tax: number) =>
      adminDb.doc(`licenseCouponRedemptions/${id}`).set({
        redemptionId: id, orderId: `${orderType}_${id}`, orderType, code: C('RPT'), couponVersion: 1, scope: 'combined', organizerUid: 'o', eventId: 'e',
        pricingVersion: 2, discountTaxablePaise: tax, payableReductionPaise: red, payablePaise: payable, settlementMode: mode,
        razorpayOrderId: null, razorpayPaymentId: null, settledBy: 'test', createdAt: FS.Timestamp.fromMillis(Date.now() - payable),
      })
    await rec(`${C('RPT')}_1`, 'lic', 80_000, 23_600, 'razorpay', 20_000)
    await rec(`${C('RPT')}_2`, 'add', 4_000, 1_180, 'razorpay', 1_000)
    await rec(`${C('RPT')}_3`, 'cap', 0, 5_900, 'free_coupon', 5_000)
    const u = await svc.getCouponUsage(C('RPT'))
    expect(u.redemptions).toMatchObject({
      total: 3, truncated: false, byOrderType: { lic: 1, add: 1, cap: 1 }, discountTaxablePaise: 26_000, payableReductionPaise: 30_680, freeOrders: 1,
    })
    expect(u.redemptions!.recent.map(r => r.orderType)).toEqual(['cap', 'add', 'lic'])   // newest first
  }, T)
})
