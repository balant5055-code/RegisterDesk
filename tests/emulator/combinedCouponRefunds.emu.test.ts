// RD-COUPON-COMBINED · Stage 6 — a refund request on units bought in a version-2 (combined-coupon) order is
// capped at the units' NET value (after the discount, incl. GST), valued exactly; a version-1 order's cap is
// unchanged. Real organizer route on real Firestore (private emulator). No payment provider is reachable.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { listLinesFrom, priceCombinedOrder, type CombinedCouponTerms } from '@/lib/licensing/coupons/combinedPricing'
import { buildCouponApplication, buildPricedOrderFields } from '@/lib/licensing/coupons/pricedOrder'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `ccref${process.pid}`

const h = vi.hoisted(() => ({ who: '' }))
vi.mock('@/lib/team/access', async orig => ({
  ...(await orig<typeof import('@/lib/team/access')>()),
  verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null),
}))
vi.mock('@/lib/razorpay/client', () => new Proxy({}, {
  get(_t, key) {
    if (key === 'then' || typeof key === 'symbol') return undefined
    throw new Error(`payment provider touched: ${String(key)}`)
  },
}))

type Body = Record<string, unknown>

describeEmu('RD-COUPON-COMBINED · refund caps on version-2 orders use the net line value', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  const cleanup: string[] = []
  const ledgers: string[] = []
  const U = `${P}_org`
  const [V2, V1] = ['V2', 'V1'].map(x => `${P}_${x}`)

  const waItem = (quantity: number) => ({
    service: 'whatsapp' as const, quantity, unitPricePaise: 1000, basePaise: quantity * 1000, gstRatePercent: 18,
    gstPaise: quantity * 180, totalPaise: quantity * 1180, onExhausted: 'block' as const,
  })
  const terms: CombinedCouponTerms = {
    code: 'SAVE15', type: 'percentage', value: 15, maxDiscountPaise: null, minPurchasePaise: null, maxPurchasePaise: null,
    eventTypes: [], expiresAt: null, couponVersion: 1, campaign: '', description: '',
  }
  const config = { maxPercentageDiscount: 100, maxFixedDiscountPaise: 10_000_000, allowFreeOrder: false }
  let netWa = 0

  const put = async (path: string, data: Record<string, unknown>) => { await adminDb.doc(path).set(data); cleanup.push(path) }
  const closedHoursAgo = (hours: number) => FS.Timestamp.fromMillis(Date.now() - hours * 3_600_000)
  const draft = (name: string, completedAt: unknown) => ({
    eventDetails: { info: { name }, seo: { urlSlug: '' } }, status: 'published', lifecycleStatus: 'completed', completedAt, updatedAt: completedAt,
  })
  const seedClosed = async (id: string, name: string) => {
    const at = closedHoursAgo(3)
    await put(`users/${U}/eventDrafts/${id}`, { ...draft(name, at), eventDetails: { info: { name }, seo: { urlSlug: id } } })
    await put(`events/${id}`, { uid: U, draftId: id, lifecycleStatus: 'completed', completedAt: at })
  }
  const ledger = async (draftId: string, orderId: string, purchased: number, used: number) => {
    await adminDb.doc(`eventServiceAllowances/${draftId}`).set({ draftId, organizerUid: U, whatsapp: { purchased, consumed: used, onExhausted: 'block' }, appliedOrders: { [orderId]: true } })
    ledgers.push(draftId)
    await adminDb.doc(`eventServiceAllowances/${draftId}/usage/seed_whatsapp`).set({ service: 'whatsapp', quantity: used, source: 'seed', createdAt: closedHoursAgo(30) })
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    await put(`users/${U}`, { uid: U, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })

    // V2 — an add-on order priced by the engine with a 15 % combined coupon: 101 WhatsApp units, 30 used.
    const items = [waItem(101)]
    const ll = listLinesFrom(null, items)
    if (!ll.ok) throw new Error('lines')
    const priced = priceCombinedOrder(ll.lines, terms, config)
    if (!priced.ok) throw new Error(`priced: ${priced.failure}`)
    const v2 = buildPricedOrderFields({ lines: priced.lines, totals: priced.totals, application: buildCouponApplication({ terms, config, pricedAtMs: Date.now(), businessConfigVersion: 1 }) })
    netWa = priced.lines.find(l => l.line === 'whatsapp')!.netTotalPaise
    await seedClosed(V2, 'Coupon Marathon')
    await put(`licenseOrders/add_${V2}_1`, {
      orderId: `add_${V2}_1`, eventId: V2, organizerUid: U, purpose: 'addon', status: 'paid', serviceItems: items,
      servicesTotalPaise: 119_180, couponCode: 'SAVE15', createdAt: closedHoursAgo(40), ...v2,
    })
    await ledger(V2, `add_${V2}_1`, 101, 30)

    // V1 — the same purchase at list price (no coupon): the historical valuation, unchanged.
    await seedClosed(V1, 'List Price Marathon')
    await put(`licenseOrders/add_${V1}_1`, {
      orderId: `add_${V1}_1`, eventId: V1, organizerUid: U, purpose: 'addon', status: 'paid', serviceItems: [waItem(101)],
      amountPaise: 119_180, servicesTotalPaise: 119_180, createdAt: closedHoursAgo(40),
    })
    await ledger(V1, `add_${V1}_1`, 101, 30)
  }, T)

  afterAll(async () => {
    for (const p of cleanup) await adminDb.doc(p).delete().catch(() => null)
    for (const id of ledgers) await adminDb.recursiveDelete(adminDb.doc(`eventServiceAllowances/${id}`)).catch(() => null)
    for (const c of ['walletServiceRequests', 'walletServiceRequestsLocks']) {
      const qs = await adminDb.collection(c).where('organizerUid', '==', U).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete().catch(() => null)
    }
  }, T)
  afterEach(() => { h.who = '' })

  const json = async (res: Response) => ({ status: res.status, body: await res.json() as Body })
  const req = (url: string, method = 'GET', body?: unknown) => new NextRequest(`http://localhost${url}`, {
    method, headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const orgGet = async (qs: string) => { h.who = U; const { GET } = await import('@/app/api/organizer/wallet/service-requests/route'); return json(await GET(req(`/api/organizer/wallet/service-requests${qs}`))) }
  const orgPost = async (body: Body) => { h.who = U; const { POST } = await import('@/app/api/organizer/wallet/service-requests/route'); return json(await POST(req('/api/organizer/wallet/service-requests', 'POST', body))) }
  const wa = (body: Body) => (body.services as Array<{ state: Body; refund: Body }>).find(x => x.state.service === 'whatsapp')!

  it('version-2: the unused units are capped at their exact NET value — never the list value', async () => {
    expect(netWa).toBe(101_303) // ⌊101,000 × 0.85⌋ = 85,850 taxable + 18 % GST 15,453
    const F = (n: number) => Math.floor((n * netWa) / 101)
    const expected = netWa - F(30)
    const r = await orgGet(`?event=${V2}`)
    expect(r.status).toBe(200)
    expect(wa(r.body).refund).toMatchObject({ eligible: true, quantity: 71, upperBoundPaise: expected })
    expect(expected).toBeLessThan(71 * 1180)
    const s = await orgPost({ kind: 'refund', draftId: V2, service: 'whatsapp' })
    expect(s.status).toBe(201)
    expect(s.body.request).toMatchObject({ quantity: 71, refundUpperBoundPaise: expected })
  }, T)

  it('version-1: the same purchase at list price keeps the historical per-part valuation', async () => {
    const r = await orgGet(`?event=${V1}`)
    expect(wa(r.body).refund).toMatchObject({ eligible: true, quantity: 71, upperBoundPaise: Math.floor((71 * 119_180) / 101) })
  }, T)
})
