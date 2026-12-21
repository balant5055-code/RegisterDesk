// CERT-P1 follow-up — the same service through two kinds of order, and purchase links while a certificate request is open.
import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { addonClaimSells, isAbandonedCapacityOrder, isOpenOrderSelling, servicesBought, CAPACITY_ORDER_STARTING_WINDOW_MS } from '@/lib/licensing/openServiceOrders'
import { strictestPendingState } from '@/lib/licensing/pendingServicePayment'
import { certificateIssueGate } from '@/lib/certificates/capacityGate'
import { CERTIFICATE_REQUEST_OPEN_MESSAGE } from '@/lib/licensing/certificatePurchaseRules'

vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'x', razorpay: {} }))
vi.mock('@/lib/firebase/auth', () => ({ auth: { currentUser: null } }))

const line = (service: string, quantity = 1) => ({ service, quantity })
const order = (o: Record<string, unknown> = {}) => ({ status: 'created', organizerUid: 'u', serviceItems: [line('whatsapp', 200)], ...o }) as never

describe('which open order already sells a service', () => {
  it('matches only an unsettled, unheld order of the same workspace that sells the same service', () => {
    expect(isOpenOrderSelling(order(), 'u', ['whatsapp'])).toBe(true)
    expect(isOpenOrderSelling(order(), 'u', ['media', 'certificates'])).toBe(false)
    for (const o of [{ status: 'paid' }, { status: 'failed' }, { manualRefundHoldId: 'h' }, { organizerUid: 'x' }, { serviceItems: [] }, { serviceItems: [line('whatsapp', 0)] }]) {
      expect(isOpenOrderSelling(order(o), 'u', ['whatsapp']), JSON.stringify(o)).toBe(false)
    }
    expect(isOpenOrderSelling(undefined, 'u', ['whatsapp'])).toBe(false)
    expect(servicesBought([line('media', 2), line('whatsapp', 0)])).toEqual(['media'])
  })
  it('an add-on being opened right now counts, for its own services only; an expired claim does not', () => {
    const l = (c: unknown) => ({ addonCheckoutClaim: c }) as never
    expect(addonClaimSells(l({ id: 'a', expiresAtMs: 10, services: ['media'] }), ['media'], 5)).toBe(true)
    expect(addonClaimSells(l({ id: 'a', expiresAtMs: 10, services: ['media'] }), ['whatsapp'], 5)).toBe(false)
    expect(addonClaimSells(l({ id: 'a', expiresAtMs: 10 }), ['whatsapp'], 5)).toBe(true)
    expect(addonClaimSells(l({ id: 'a', expiresAtMs: 10, services: ['media'] }), ['media'], 10)).toBe(false)
    expect(addonClaimSells(undefined, ['media'], 5)).toBe(false)
  })
  it('a capacity order whose Razorpay step failed blocks for ten minutes only; one with a checkout is never "abandoned"', () => {
    const at = (ms: number) => ({ toMillis: () => ms })
    expect(isAbandonedCapacityOrder(order({ createdAt: at(0) }), CAPACITY_ORDER_STARTING_WINDOW_MS - 1)).toBe(false)
    expect(isAbandonedCapacityOrder(order({ createdAt: at(0) }), CAPACITY_ORDER_STARTING_WINDOW_MS)).toBe(true)
    expect(isAbandonedCapacityOrder(order({ createdAt: at(0), razorpayOrderId: 'order_1' }), 1e12)).toBe(false)
  })
  it('several unfinished payments: the answer is the one that most restricts paying again', () => {
    expect(strictestPendingState(['clear', 'applied', 'in_progress'])).toBe('in_progress')
    expect(strictestPendingState(['in_progress', 'unknown'])).toBe('unknown')
    expect(strictestPendingState(['applied', 'held'])).toBe('held')
    expect(strictestPendingState(['clear'])).toBe('clear')
  })
})

describe('certificate purchase links while a certificate request awaits a decision', () => {
  const cap = (x: Record<string, unknown> = {}) => ({ state: 'exhausted', purchased: 10, used: 10, available: 0, manageHref: '/buy', ...x }) as never
  it('Certificates tab: no link, and the reason is given — in every capacity state', () => {
    for (const state of ['none', 'exhausted', 'available']) {
      const g = certificateIssueGate(cap({ state, canPurchase: false, purchasePaused: 'request_open' }))
      expect(g.href, state).toBeNull(); expect(g.message).toContain(CERTIFICATE_REQUEST_OPEN_MESSAGE)
    }
    expect(certificateIssueGate(cap({ canPurchase: true })).href).toBe('/buy')
  })
  it('Wallet: the certificates card loses its link; the other services keep theirs', async () => {
    const { ServiceCard } = await import('@/app/(dashboard)/dashboard/wallet/EventWalletClient')
    const no = { eligible: false, code: 'NOT_CLOSED', reason: 'x' }
    const card = (service: string, certificateRequestOpen: boolean, lifecycle: string) => renderToStaticMarkup(createElement(ServiceCard as never, {
      svc: { state: { service, applicable: true, notApplicableReason: null, purchased: 10, used: 0, carriedIn: 0, carriedOut: 0, refunded: 0, remaining: 10, ownUnused: 10, paidPaise: 100, facts: {}, problem: null }, refund: no, carryForward: no },
      detail: { event: { draftId: 'd', lifecycle, phase: 'live', photos: { state: 'limited', maxAdditional: 100 }, registrations: { state: 'ok' } } },
      closed: lifecycle !== 'published', canSubmit: true, certificateRequestOpen, onRefund: () => {}, onCarry: () => {},
    } as never))
    expect(card('certificates', false, 'completed')).toContain('Increase limit')
    const paused = card('certificates', true, 'completed')
    expect(paused).not.toContain('Increase limit'); expect(paused).toContain('Paused — request awaiting a decision')
    for (const s of ['whatsapp', 'media']) expect(card(s, true, 'published'), s).toContain('Increase limit')
    expect(card('certificates', true, 'cancelled')).not.toContain('Paused')
  })
})
