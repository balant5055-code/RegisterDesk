// P1 — organizer refund requests: the PURE rules (eligibility, what the gateway service can approve, how its answer is
// read, rupee/paise parsing, one status vocabulary) plus a SOURCE-TEXT check of the wiring. The source-text cases read
// files; they do not render React — the behaviour is proved end to end in tests/emulator/p1RefundRequests.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))

import { computeRefundability, gatewayApprovable, REFUND_REQUEST_STATUSES, INELIGIBLE_MESSAGES } from '@/lib/refunds/refundRequests'
import { interpretGatewayResponse } from '@/lib/refunds/refundRequestGateway'
import {
  parseRupeesToPaise, paiseToRupeeInput, formatRefundPaise, REFUND_REQUEST_STATUS_LABEL, REFUND_REQUEST_STATUS_HINT, REFUND_REQUEST_STATUS_TONE,
} from '@/lib/refunds/refundRequestDisplay'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const paid = { paymentStatus: 'paid', amount: 3000 }
const intent = { amount: 3000, paymentId: 'pay_1', orderId: 'order_1', provider: 'razorpay' }

describe('computeRefundability (pure)', () => {
  it('a paid Razorpay registration: everything refundable, no reasons', () => {
    expect(computeRefundability(paid, intent, false)).toMatchObject({ chargedPaise: 3000, previouslyRefundedPaise: 0, remainingPaise: 3000, reasons: [], paymentId: 'pay_1', orderId: 'order_1' })
  })
  it('previously refunded = gateway refunds + manual refunds; remaining never negative', () => {
    const r = computeRefundability({ ...paid, manualRefunds: { refundedPaise: 500 } }, { ...intent, gatewayRefundsPaise: { a: 1000, b: 400 } }, false)
    expect(r).toMatchObject({ previouslyRefundedPaise: 1900, remainingPaise: 1100, reasons: [] })
    expect(computeRefundability(paid, { ...intent, gatewayRefundsPaise: { a: 9000 } }, false)).toMatchObject({ remainingPaise: 0, reasons: ['no_refundable_balance'] })
  })
  it('names every reason a request is not possible', () => {
    expect(computeRefundability({ ...paid, paymentStatus: 'refunded' }, intent, false).reasons).toEqual(['already_refunded'])
    expect(computeRefundability({ ...paid, paymentStatus: 'refund_pending' }, intent, false).reasons).toEqual(['refund_in_progress'])
    expect(computeRefundability({ ...paid, paymentStatus: 'pending' }, intent, false).reasons).toEqual(['not_paid'])
    expect(computeRefundability(paid, null, false).reasons).toEqual(['no_payment_record'])
    expect(computeRefundability(paid, { ...intent, provider: 'cashfree' }, false).reasons).toEqual(['provider_unsupported'])
    expect(computeRefundability(paid, intent, true).reasons).toEqual(['open_request'])
    for (const k of Object.keys(INELIGIBLE_MESSAGES)) expect(INELIGIBLE_MESSAGES[k as keyof typeof INELIGIBLE_MESSAGES].length).toBeGreaterThan(10)
  })
  it('ignores non-integer / negative paise values instead of trusting them', () => {
    expect(computeRefundability(paid, { ...intent, gatewayRefundsPaise: { a: -5, b: 1.5, c: '700' } }, false)).toMatchObject({ previouslyRefundedPaise: 0, remainingPaise: 3000 })
  })
})

describe('gatewayApprovable (pure) — P1-B: full and partial amounts up to what was left', () => {
  it('true for any positive amount up to the remaining balance', () => {
    expect(gatewayApprovable({ requestedPaise: 3000, chargedPaise: 3000, previouslyRefundedPaise: 0 })).toBe(true)
    expect(gatewayApprovable({ requestedPaise: 2999, chargedPaise: 3000, previouslyRefundedPaise: 0 })).toBe(true)
    expect(gatewayApprovable({ requestedPaise: 2000, chargedPaise: 3000, previouslyRefundedPaise: 1000 })).toBe(true)
    expect(gatewayApprovable({ requestedPaise: 2001, chargedPaise: 3000, previouslyRefundedPaise: 1000 })).toBe(false)
    expect(gatewayApprovable({ requestedPaise: 0, chargedPaise: 3000, previouslyRefundedPaise: 0 })).toBe(false)
    expect(gatewayApprovable({ requestedPaise: 0, chargedPaise: 0, previouslyRefundedPaise: 0 })).toBe(false)
  })
})

describe('interpretGatewayResponse (pure)', () => {
  it('accepted only on 200 + success', () => {
    expect(interpretGatewayResponse(200, { success: true, refundId: 'rfnd_1', pending: true })).toEqual({ kind: 'accepted', refundId: 'rfnd_1', pending: true })
    expect(interpretGatewayResponse(200, { success: false })).toMatchObject({ kind: 'unknown' })
  })
  it('a gateway refusal / not refundable → failed (the route released its claim; no money moved)', () => {
    for (const s of [400, 404, 422, 502]) expect(interpretGatewayResponse(s, { error: 'x' })).toEqual({ kind: 'failed', reason: 'x' })
  })
  it('in progress / rate limited / server error → unknown (never treated as failed, never re-sent blindly)', () => {
    for (const s of [409, 429, 500, 503]) expect(interpretGatewayResponse(s, {})).toMatchObject({ kind: 'unknown' })
  })
})

describe('rupees ↔ paise (pure, exact — never through a float)', () => {
  it('parses', () => {
    expect(parseRupeesToPaise('30')).toBe(3000)
    expect(parseRupeesToPaise('30.5')).toBe(3050)
    expect(parseRupeesToPaise('₹1,234.05')).toBe(123405)
    expect(parseRupeesToPaise('0.29')).toBe(29)
    expect(parseRupeesToPaise(' 19.99 ')).toBe(1999)
  })
  it('rejects', () => {
    for (const v of ['', '1.234', '-5', 'abc', '1e3', '12.', '.5']) expect(parseRupeesToPaise(v)).toBeNull()
  })
  it('formats', () => {
    expect(paiseToRupeeInput(3050)).toBe('30.50')
    expect(paiseToRupeeInput(5)).toBe('0.05')
    expect(formatRefundPaise(12345678)).toBe('₹1,23,456.78')
    expect(formatRefundPaise(0)).toBe('₹0.00')
  })
})

describe('one status vocabulary for both dashboards', () => {
  it('every lifecycle status has a label, a hint and a tone', () => {
    expect([...REFUND_REQUEST_STATUSES].sort()).toEqual(['approved', 'failed', 'pending_review', 'processed', 'processing', 'rejected'])
    for (const s of REFUND_REQUEST_STATUSES) {
      expect(REFUND_REQUEST_STATUS_LABEL[s]).toBeTruthy()
      expect(REFUND_REQUEST_STATUS_HINT[s]).toBeTruthy()
      expect(REFUND_REQUEST_STATUS_TONE[s]).toBeTruthy()
    }
  })
})

describe('wiring (SOURCE TEXT — not a rendered UI test)', () => {
  const drawer = src('app/(dashboard)/dashboard/events/[eventId]/registrations/RegistrationsClient.tsx')
  const orgPanel = src('components/registrations/RefundRequestPanel.tsx')
  const adminPanel = src('components/admin/RefundRequestsPanel.tsx')
  const finance = src('app/(admin)/admin/finance/PageClient.tsx')
  const gateway = src('lib/refunds/refundRequestGateway.ts')
  const service = src('lib/refunds/refundRequests.ts')
  const orgRoute = src('app/api/organizer/registrations/[registrationId]/refund-requests/route.ts')

  it('the organizer drawer no longer calls the Super-Admin-only gateway refund route; it renders Request Refund', () => {
    expect(drawer).not.toMatch(/^\s*Issue Refund\s*$|Yes, Issue Refund|handleRefund/m)
    expect(drawer).not.toMatch(/registrations\/\$\{reg\.id\}\/refund[`'"]/)
    expect(drawer).toMatch(/<RefundRequestPanel\s/)
    expect(orgPanel).toMatch(/Request Refund/)
    expect(orgPanel).toMatch(/\/refund-requests`/)
    expect(orgPanel).not.toMatch(/\/refund`/)
  })
  it('the organizer path never touches the gateway', () => {
    for (const s of [orgPanel, orgRoute, service]) {
      expect(s).not.toMatch(/razorpay\.payments\.refund|from '@\/lib\/razorpay\/client'/)
    }
  })
  it('approval reaches the gateway ONLY through the existing protected refund route', () => {
    expect(gateway).toMatch(/import\('@\/app\/api\/organizer\/registrations\/\[registrationId\]\/refund\/route'\)/)
    expect(gateway).not.toMatch(/razorpay\.payments\.refund|from '@\/lib\/razorpay\/client'/)
  })
  it('the Super Admin Finance Console has a Refund Requests tab using the admin routes', () => {
    expect(finance).toMatch(/id: 'refund-requests', label: 'Refund Requests'/)
    expect(finance).toMatch(/activeTab === 'refund-requests' && <RefundRequestsPanel (initialEvent=\{initialEvent\} )?\/>/)   // RD-E360-P4: optional ?event= prefill
    expect(adminPanel).toMatch(/\/api\/admin\/refund-requests/)
    expect(adminPanel).toMatch(/action: 'approve'|'approve'/)
  })
})
