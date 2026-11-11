// OP-A3 · LIC-5 — the pure "historical tier order needs review" rule and the source contracts that put it in front of
// (and inside) the publish transaction. Behaviour on real Firestore: tests/emulator/opA3Lic5TierMismatch.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
import { legacyTierOrderNeedsReview } from '@/lib/licensing/legacyTierReview'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8')
const paidTier = (over: Record<string, unknown> = {}) => ({ status: 'paid', tier: 'professional', ...over })

describe('legacyTierOrderNeedsReview', () => {
  it('a PAID non-capacity order with a real tier needs review — whatever the id (both-catalog, V1-only, V2-only)', () => {
    for (const tier of ['starter', 'professional', 'enterprise', 'growth', 'business']) expect(legacyTierOrderNeedsReview(paidTier({ tier })), tier).toBe(true)
  })
  it('never: capacity orders (any stamp), the free compatibility stamp, unpaid / failed / consumed orders, no order', () => {
    expect(legacyTierOrderNeedsReview(paidTier({ commercialModel: 'capacity' }))).toBe(false)
    expect(legacyTierOrderNeedsReview(paidTier({ commercialModel: 'capacity', tier: 'starter' }))).toBe(false)
    expect(legacyTierOrderNeedsReview(paidTier({ tier: 'free' }))).toBe(false)
    for (const status of ['created', 'failed', 'refunded', 'refunding']) expect(legacyTierOrderNeedsReview(paidTier({ status })), status).toBe(false)
    expect(legacyTierOrderNeedsReview(paidTier({ consumed: true }))).toBe(false)
    expect(legacyTierOrderNeedsReview(null)).toBe(false)
    expect(legacyTierOrderNeedsReview(paidTier({ tier: '' }))).toBe(false)
  })
  it('final verification — the commercial MODEL discriminates, money decides the free / snapshot-less edge cases', () => {
    const noMoney = { amountPaise: 0, razorpayPaymentId: null }
    expect(legacyTierOrderNeedsReview(paidTier({ tier: 'starter', ...noMoney }))).toBe(true)                    // ₹0 V1 Starter
    expect(legacyTierOrderNeedsReview(paidTier({ tier: 'free', amountPaise: 99_900 }))).toBe(true)             // priced "free"
    expect(legacyTierOrderNeedsReview(paidTier({ tier: 'free', amountPaise: 0, razorpayPaymentId: 'pay_x' }))).toBe(true)
    expect(legacyTierOrderNeedsReview(paidTier({ tier: 'free', ...noMoney }))).toBe(false)                     // ₹0 V2 free
    expect(legacyTierOrderNeedsReview(paidTier({ commercialModel: 'capacity', tier: 'free', amountPaise: 70_800, capacityChange: { capacity: 500 } }))).toBe(false)
    expect(legacyTierOrderNeedsReview(paidTier({ commercialModel: 'capacity', tier: 'free', amountPaise: 70_800 }))).toBe(true)   // money, no snapshot
    expect(legacyTierOrderNeedsReview(paidTier({ commercialModel: 'capacity', tier: 'free', amountPaise: 70_800, capacityChange: { capacity: 0 } }))).toBe(true)
    expect(legacyTierOrderNeedsReview(paidTier({ commercialModel: 'capacity', tier: 'enterprise', ...noMoney }))).toBe(false)
    expect(legacyTierOrderNeedsReview(paidTier({ tier: null, amountPaise: 49_900 }))).toBe(true)
    expect(legacyTierOrderNeedsReview(paidTier({ tier: null, ...noMoney }))).toBe(false)
  })
  it('only an honour_current DECISION releases it; an open review, or a refund_hold decision, does not', () => {
    expect(legacyTierOrderNeedsReview(paidTier({ legacyTierReview: { state: 'resolved', decision: 'honour_current' } }))).toBe(false)
    expect(legacyTierOrderNeedsReview(paidTier({ legacyTierReview: { state: 'open' } }))).toBe(true)
    expect(legacyTierOrderNeedsReview(paidTier({ legacyTierReview: { state: 'resolved', decision: 'refund_hold' } }))).toBe(true)
  })
})

describe('source contracts — publish', () => {
  const pub = src('app/api/events/publish/route.ts')
  it('the pre-check runs BEFORE the tier is resolved, only for the caller\'s own order, and refuses with 409', () => {
    const gate = pub.indexOf('if (legacyTierOrderNeedsReview(order as never) && (order as { organizerUid?: unknown } | null)?.organizerUid === uid) {')
    const resolve = pub.indexOf('const legacyTier: AnyEventLicenseTier | null = resolveLegacyTier(order, currentVersion)')
    expect(gate).toBeGreaterThan(-1)
    expect(resolve).toBeGreaterThan(gate)
    expect(pub.slice(gate, resolve)).toMatch(/flagLegacyTierReview\(`lic_\$\{draftId\}`, 'publish'\)[\s\S]*?reason: 'LEGACY_TIER_REVIEW_REQUIRED'[\s\S]*?status: 409/)
  })
  it('the same rule is re-checked INSIDE the transaction on the re-read order, before any write', () => {
    const inTxn = pub.indexOf('if (legacyTierOrderNeedsReview(orderNow as never)) {')
    const reRead = pub.indexOf('const orderNowSnap = await txn.get(orderRef)')
    const firstWrite = pub.indexOf('// ── WRITES (all atomic)')
    expect(reRead).toBeGreaterThan(-1)
    expect(inTxn).toBeGreaterThan(reRead)
    expect(firstWrite).toBeGreaterThan(inTxn)
  })
  it('a paid CAPACITY order is linked to the licence by its model, not by its tier stamp', () => {
    expect(pub).toContain("&& (order.tier === resolvedTier || (order.commercialModel === 'capacity' && legacyTier === null))")
  })
})

describe('source contracts — the Super Admin decision', () => {
  const svc = src('lib/licensing/legacyTierReview.ts')
  const route = src('app/api/admin/licenses/payment-reversals/route.ts')
  it('route: Super Admin only; GET lists, POST resolves', () => {
    expect(route).toContain("const guard = await requireSuperAdmin(req)")
    expect(route).toContain("req.nextUrl.searchParams.get('legacyTierReviews') === '1'")
    expect(route).toContain("if (body.action === 'resolve_legacy_tier') {")
  })
  it('one transaction: the audit row (idempotent by requestId), the order decision and — for refund_hold — THE hold', () => {
    expect(svc).toMatch(/runTransaction\(async tx => \{[\s\S]*?tx\.get\(auditRef\)[\s\S]*?tx\.create\(holdRef, manualRefundHoldDoc\([\s\S]*?stageAdminAudit\(tx,/)
    expect(svc).toContain("action: 'license.legacy_tier_reviewed'")
    expect(src('lib/admin/auditConstants.ts')).toContain("'license.legacy_tier_reviewed'")
  })
})
