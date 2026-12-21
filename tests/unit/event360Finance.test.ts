// RD-E360-P4 · Event 360 Finance — pure classification, cursors, parameters, deep links, and source contracts.
//
//   • classification: each status derives only from the record's own fields; "reconciled" only from a closed record
//   • cursors: bound to one event and one view; malformed / foreign cursors refused
//   • parameters: unknown statuses, bad dates, reversed ranges refused
//   • deep links: only a valid event slug is accepted; no organizer uid in any link
//   • source contracts: Super Admin gate, GET only, no-store, no writes, owner-scoped queries, //     no PII projected, no polling, Finance Console unchanged without parameters

import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import {
  classifyPayment, classifyRefund, classifyFailedRefund, paymentMatches, refundMatches,
  encodeCursor, decodeCursor, parseListParams, dayMs, PAYMENT_FILTERS, REFUND_FILTERS,
} from '@/lib/admin/event360FinanceModel'
import { eventParam, tabParam, financeLinks, LINKABLE_CONSOLE_TABS } from '@/lib/admin/financeDeepLink'
import { paymentRow, refundRow } from '@/lib/admin/event360Finance'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
const params = (o: Record<string, string>) => (k: string) => o[k] ?? null

describe('payment classification', () => {
  it('maps each intent status, and never calls a payment reconciled', () => {
    expect(classifyPayment({ status: 'paid' })).toBe('succeeded')
    expect(classifyPayment({ status: 'created' })).toBe('pending')
    expect(classifyPayment({ status: 'failed' })).toBe('payment_failed')
    expect(classifyPayment({ status: 'registration_failed' })).toBe('payment_failed')
    expect(classifyPayment({ status: 'registration_failed', registrationId: 'r1' })).toBe('succeeded')
    // the hold pointer is never cleared: only the held-payment verdict says the money is still held
    expect(classifyPayment({ status: 'paid', capturedHold: { holdId: 'h1' } })).toBe('succeeded')
    expect(classifyPayment({ status: 'registration_failed' }, 'awaiting_review')).toBe('pending_reconciliation')
    expect(classifyPayment({ status: 'registration_failed' }, 'refund_in_progress')).toBe('pending_reconciliation')
    expect(classifyPayment({ status: 'registration_failed' }, 'refunded')).toBe('refunded')
    expect(classifyPayment({ status: 'weird' })).toBe('unknown')
    expect(classifyPayment({})).toBe('unknown')
  })
  it('filters by class family', () => {
    expect(paymentMatches('payment_failed', 'failed')).toBe(true)
    expect(paymentMatches('pending_reconciliation', 'held')).toBe(true)
    expect(paymentMatches('succeeded', 'pending')).toBe(false)
    expect(paymentMatches('unknown', null)).toBe(true)
    for (const f of PAYMENT_FILTERS) expect(paymentMatches('refunded', f)).toBe(false)   // neither held, failed nor successful
  })
})

describe('refund classification', () => {
  it('open review ⇒ confirmed discrepancy; closed review ⇒ reconciled; failed ⇒ refund failure', () => {
    expect(classifyRefund({ status: 'processed', reviewOpen: true })).toBe('confirmed_discrepancy')
    expect(classifyRefund({ status: 'processed', reviewOpen: false, reviewClosed: { at: 1, by: 'x', reason: 'r' } })).toBe('reconciled')
    expect(classifyRefund({ status: 'failed' })).toBe('refund_failed')
    expect(classifyRefund({ status: 'recorded' })).toBe('pending_reconciliation')
    expect(classifyRefund({ status: 'unlinked' })).toBe('pending_reconciliation')
    expect(classifyRefund({ status: 'processed', origin: 'webhook' })).toBe('completed')
    expect(classifyRefund({ status: 'mystery' })).toBe('unknown')
  })
  it('an organizer refund the gateway only ACCEPTED is pending, not completed (canonical refundPolicy rule)', () => {
    const accepted = { status: 'linked', origin: 'organizer', metadata: { refundOperationId: 'op1', gatewayStatus: 'pending' } }
    expect(classifyRefund(accepted)).toBe('pending_reconciliation')
    expect(classifyRefund({ ...accepted, metadata: { refundOperationId: 'op1', gatewayStatus: 'processed' } })).toBe('completed')
  })
  it('filters', () => {
    expect(refundMatches('confirmed_discrepancy', 'review')).toBe(true)
    expect(refundMatches('completed', 'reconciled')).toBe(false)
  })
})

describe('failed-refund / hold classification', () => {
  it('distinguishes refund failure, holds awaiting a decision, resolved and ignored', () => {
    expect(classifyFailedRefund({ kind: 'failed_refund', status: 'open' })).toBe('refund_failed')
    expect(classifyFailedRefund({ status: 'pending' })).toBe('refund_failed')
    expect(classifyFailedRefund({ kind: 'failed_refund', status: 'retried' })).toBe('pending_reconciliation')
    expect(classifyFailedRefund({ kind: 'settlement_hold', status: 'review' })).toBe('pending_reconciliation')
    expect(classifyFailedRefund({ kind: 'duplicate_hold', status: 'open' })).toBe('pending_reconciliation')
    expect(classifyFailedRefund({ kind: 'settlement_hold', status: 'resolved' })).toBe('reconciled')
    expect(classifyFailedRefund({ kind: 'failed_refund', status: 'ignored' })).toBe('closed')
    expect(classifyFailedRefund({ kind: 'failed_refund', status: 'odd' })).toBe('unknown')
  })
})

describe('cursors', () => {
  const pos = { sec: 1_765_000_000, nanos: 123_456_789, id: 'order_ABC123' }
  it('round-trips the exact position', () => {
    const c = encodeCursor('ev-a', 'payments', pos)
    expect(decodeCursor(c, 'ev-a', 'payments')).toEqual({ ok: true, pos })
    expect(decodeCursor(null, 'ev-a', 'payments')).toEqual({ ok: true, pos: null })
  })
  it('refuses a cursor of another event or view, and malformed input', () => {
    const c = encodeCursor('ev-a', 'payments', pos)
    expect(decodeCursor(c, 'ev-b', 'payments').ok).toBe(false)
    expect(decodeCursor(c, 'ev-a', 'refunds').ok).toBe(false)
    expect(decodeCursor('not a cursor!', 'ev-a', 'payments').ok).toBe(false)
    expect(decodeCursor('x'.repeat(700), 'ev-a', 'payments').ok).toBe(false)
    expect(decodeCursor(Buffer.from('payments|ev-a|12|a/b').toString('base64url'), 'ev-a', 'payments').ok).toBe(false)
  })
})

describe('list parameters', () => {
  it('accepts known filters and India-time day bounds', () => {
    const r = parseListParams(params({ status: 'failed', from: '2026-12-01', to: '2026-12-02', provider: 'razorpay' }), PAYMENT_FILTERS)
    expect(r.ok && r.p).toEqual({ status: 'failed', provider: 'razorpay', fromMs: Date.parse('2026-12-01T00:00:00+05:30'), toMs: Date.parse('2026-12-02T23:59:59.999+05:30') })
  })
  it('refuses unknown values, bad dates and reversed ranges', () => {
    expect(parseListParams(params({ status: 'refunded' }), PAYMENT_FILTERS).ok).toBe(false)
    expect(parseListParams(params({ status: 'succeeded' }), REFUND_FILTERS).ok).toBe(false)
    expect(parseListParams(params({ from: '01-12-2026' }), PAYMENT_FILTERS).ok).toBe(false)
    expect(parseListParams(params({ from: '2026-12-05', to: '2026-12-01' }), PAYMENT_FILTERS).ok).toBe(false)
    expect(parseListParams(params({ provider: 'Razor Pay!' }), PAYMENT_FILTERS).ok).toBe(false)
    expect(dayMs(null, false)).toBeNull()
  })
})

describe('row projections carry no attendee personal data', () => {
  const pii = { attendee: { name: 'Priya Raman', email: 'priya@example.org', phone: '+919876543210' }, payerEmail: 'priya@example.org' }
  it('payment row', () => {
    const row = paymentRow({ id: 'order_SECRETXYZ9876', data: () => ({ ...pii, status: 'failed', amount: 50000, paymentId: 'pay_SECRETPAY1234', failureReason: 'Card declined for priya@example.org', provider: 'razorpay' }) })
    const s = JSON.stringify(row)
    for (const raw of ['Priya', 'priya@example.org', '9876543210', 'order_SECRETXYZ9876', 'pay_SECRETPAY1234']) expect(s).not.toContain(raw)
    expect(row.orderRef).toBe('…9876')
    expect(row.cls).toBe('payment_failed')
  })
  it('refund row', () => {
    const row = refundRow({ id: 'rfnd_SECRET5555', data: () => ({ ...pii, status: 'failed', amountPaise: 100, gatewayPaymentId: 'pay_SECRETPAY1234', failureReason: 'call +91 98765 43210', reason: 'Priya asked', reviewReasons: ['partial_refund'] }) })
    const s = JSON.stringify(row)
    for (const raw of ['Priya', 'priya@', '98765', 'rfnd_SECRET5555', 'pay_SECRETPAY1234']) expect(s).not.toContain(raw)
    expect(row.reviewReasons).toEqual(['partial_refund'])
  })
})

describe('Finance Console deep links', () => {
  it('accepts only a single valid slug and a known tab', () => {
    expect(eventParam({ event: 'city-marathon-2026' })).toBe('city-marathon-2026')
    expect(eventParam({ event: ['a', 'b'] })).toBeNull()
    expect(eventParam({ event: '../x' })).toBeNull()
    expect(eventParam({})).toBeNull()
    expect(tabParam({ tab: 'refund-requests' }, LINKABLE_CONSOLE_TABS)).toBe('refund-requests')
    expect(tabParam({ tab: 'failed-refunds' }, LINKABLE_CONSOLE_TABS)).toBe('failed-refunds')
    expect(tabParam({ tab: 'release' }, LINKABLE_CONSOLE_TABS)).toBeNull()
  })
  it('links carry the event only — never an organizer uid', () => {
    expect(financeLinks('ev-1').failedRefunds).toBe('/admin/finance?tab=failed-refunds&event=ev-1')
    const l = financeLinks('my event')
    for (const v of Object.values(l)) { expect(v).toContain('event=my%20event'); expect(v).not.toMatch(/organizer/) }
  })
})

describe('source contracts', () => {
  const route = code('app/api/admin/events/[slug]/finance/route.ts')
  const lib = code('lib/admin/event360Finance.ts')

  it('route: Super Admin gate first, GET only, no-store, cursor + parameters validated before any read', () => {
    expect(route.indexOf('requireSuperAdmin(req)')).toBeGreaterThan(0)
    expect(route.indexOf('requireSuperAdmin(req)')).toBeLessThan(route.indexOf('financeScope('))
    expect(route.indexOf('decodeCursor(')).toBeLessThan(route.indexOf('financeScope('))
    expect(route).toMatch(/status: 405/)
    expect(route).not.toMatch(/export async function (PUT|PATCH|DELETE)/)
    expect(route).toMatch(/no-store/)
  })

  it('reader: no writes, owner from the event record, every query owner- or event-scoped, no collectionGroup', () => {
    expect(lib).not.toMatch(/\.(set|update|delete|create|add)\(\s*[{a-zA-Z]/)
    expect(lib).toMatch(/eventIdentity\(slug\)/)
    expect(lib).not.toMatch(/collectionGroup\(/)
    for (const l of lib.split('\n').filter(x => /adminDb\.collection\(/.test(x))) {
      expect(/where\('organizerUid', '==', s\.owner\)|where\('eventSlug', '==', s\.slug\)/.test(l), l).toBe(true)
    }
    // every listed row re-checked against the event AND the owner
    expect(lib).toMatch(/data\.eventSlug === s\.slug && data\.organizerUid === s\.owner/)
  })

  it('reader: lists are bounded and resume from a cursor; no attendee field is read into a row', () => {
    expect(lib).toMatch(/SCAN_CAP = 1_000/)
    expect(lib).toMatch(/limit\(ISSUE_CAP \+ 1\)/)
    expect(lib).not.toMatch(/attendee|payerName|payerEmail|attendeeEmail/)
  })

  it('UI: lazy, no polling, no execution controls', () => {
    const ui = code('app/(admin)/admin/events/[slug]/FinanceSections.tsx')
    expect(ui).not.toMatch(/setInterval|onSnapshot|refreshInterval|visibilitychange/)
    expect(ui).not.toMatch(/method: '(POST|PUT|PATCH|DELETE)'/)
    expect(ui).not.toMatch(/\/retry|release-funds|\/refund['`]/)
    const pc = code('app/(admin)/admin/events/[slug]/PageClient.tsx')
    expect(pc).toMatch(/needAnalytics = tab === 'operations' \|\| tab === 'business' \|\| tab === 'finance'/)
  })

  it('Finance Console: without parameters every page starts exactly as before', () => {
    const fc = code('app/(admin)/admin/finance/PageClient.tsx')
    expect(fc).toMatch(/useState<TabId>\(initialTab \?\? 'overview'\)/)
    const rr = code('components/admin/RefundRequestsPanel.tsx')
    expect(rr).toMatch(/initialEvent \? 'all' : 'pending_review'/)
    expect(rr).toMatch(/initialEvent \? 'event' : 'registration'/)
    const sq = code('app/(admin)/admin/finance/settlement-queue/PageClient.tsx')
    expect(sq).toMatch(/const start: Filters = initialEvent \? \{ \.\.\.DEFAULTS, event: \{ id: initialEvent, label: initialEvent \} \} : DEFAULTS/)
    const rc = code('app/(admin)/admin/finance/reconciliation/PageClient.tsx')
    expect(rc).toMatch(/useState<Tab>\(initialEvent \? 'exceptions' : 'summary'\)/)
    for (const p of ['app/(admin)/admin/finance/page.tsx', 'app/(admin)/admin/finance/settlement-queue/page.tsx', 'app/(admin)/admin/finance/reconciliation/page.tsx']) {
      expect(code(p)).toMatch(/eventParam\(/)
    }
  })
})
