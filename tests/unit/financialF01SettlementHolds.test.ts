// F-01 follow-up — captured-payment SETTLEMENT holds (failedRefunds kind 'settlement_hold'): their own kind in the
// Super Admin API, shown by default in the review list, counted in Operations health by kind and per payment, and
// never as an ordinary (open) failed refund. The durability of the hold itself (one atomic park) is exercised on
// real Firestore: tests/emulator/financialF01SettlementHold.emu.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { NextRequest, NextResponse } from 'next/server'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')

const h = vi.hoisted(() => ({ superAdmin: true, docs: [] as Array<{ id: string; data: Record<string, unknown> }> }))
vi.mock('@/lib/admin/financialGuard', () => ({
  requireSuperAdmin: async () => (h.superAdmin ? { uid: 'sa' } : { response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }),
}))
vi.mock('@/lib/firebase/admin', () => ({
  adminDb: { collection: () => ({ orderBy: () => ({ get: async () => ({ docs: h.docs.map(d => ({ id: d.id, data: () => d.data })) }) }) }) },
}))

const ts = (iso: string) => ({ toDate: () => new Date(iso) })
const rec = (id: string, o: Record<string, unknown>) => ({
  id, data: { orderId: `order_${id}`, paymentId: `pay_${id}`, amountPaise: 10_000, reason: 'r', eventSlug: 'evt', attendeeEmail: `${id}@x.dev`, registrationId: null, ...o },
})
// newest first, as the route's orderBy('createdAt', 'desc') returns them
const DOCS = [
  rec('fr1',  { status: 'open',   createdAt: ts('2026-11-02T09:00:00Z') }),                                     // ordinary failed refund
  rec('sh3',  { status: 'open',   kind: 'settlement_hold', reviewApproval: { by: 'sa' }, createdAt: ts('2026-11-02T08:00:00Z') }),  // approved
  rec('dh1',  { status: 'review', kind: 'duplicate_hold', createdAt: ts('2026-11-02T07:00:00Z') }),
  rec('sh2',  { status: 'review', kind: 'settlement_hold', reason: 'EVENT_DELETION_IN_PROGRESS', organizerUid: 'org-1', createdAt: ts('2026-11-02T06:00:00Z') }),
  rec('dh2',  { status: 'open',   kind: 'duplicate_hold', reviewApproval: { by: 'sa' }, createdAt: ts('2026-11-02T05:00:00Z') }),           // approved duplicate
  rec('sh1',  { status: 'review', kind: 'settlement_hold', reason: 'EVENT_CAPACITY_FULL', createdAt: ts('2026-11-02T04:00:00Z') }),
  rec('fr0',  { status: 'retried', createdAt: ts('2026-11-01T04:00:00Z') }),
]

async function list(status?: string) {
  const { GET } = await import('@/app/api/admin/failed-refunds/route')
  const res = await GET(new NextRequest(`http://x/api/admin/failed-refunds${status ? `?status=${status}` : ''}`))
  return { status: res.status, body: await res.json() as import('@/app/api/admin/failed-refunds/route').FailedRefundsResponse }
}

beforeEach(() => { h.superAdmin = true; h.docs = DOCS })

describe('1 · the admin API classifies a settlement hold as itself', () => {
  it('kind settlement_hold is returned as settlement_hold; duplicate and ordinary kinds unchanged', async () => {
    const { body } = await list('all')
    const kind = Object.fromEntries(body.refunds.map(r => [r.id, r.kind]))
    expect(kind).toMatchObject({ sh1: 'settlement_hold', sh2: 'settlement_hold', sh3: 'settlement_hold', dh1: 'duplicate_hold', dh2: 'duplicate_hold', fr1: 'failed_refund', fr0: 'failed_refund' })
  })

  it('open stats count ordinary failed refunds (and approved duplicate holds, as before) — never a settlement hold', async () => {
    const { body } = await list()
    expect(body.stats.openCount).toBe(2)                               // fr1 + dh2 — NOT the approved settlement hold sh3
    expect(body.stats.openAmountPaise).toBe(20_000)
    expect(body.refunds.map(r => r.id)).toEqual(['fr1', 'sh3', 'dh2'])  // the Open LIST still offers sh3's retry
    expect(body.stats.settlementHolds).toEqual({
      awaitingReview:    { count: 2, amountPaise: 20_000, oldestCreatedAt: '2026-11-02T04:00:00.000Z' },
      approvedForRefund: { count: 1, amountPaise: 10_000 },
    })
    expect(body.stats.duplicateHolds).toEqual({ awaitingReview: { count: 1, amountPaise: 10_000 } })
  })

  it('every outstanding settlement hold is delivered on EVERY call (default filter included), oldest first, with its identifiers', async () => {
    for (const status of [undefined, 'open', 'retried', 'all']) {
      const { body } = await list(status)
      expect(body.settlementHoldsAwaitingReview?.map(r => r.id), String(status)).toEqual(['sh1', 'sh2'])
    }
    const { body } = await list()
    expect(body.settlementHoldsAwaitingReview?.[1]).toMatchObject({
      orderId: 'order_sh2', paymentId: 'pay_sh2', eventSlug: 'evt', attendeeEmail: 'sh2@x.dev', amountPaise: 10_000,
      reason: 'EVENT_DELETION_IN_PROGRESS', kind: 'settlement_hold', status: 'review', organizerUid: 'org-1',
    })
    expect(body.settlementHoldsAwaitingReview?.[0].organizerUid).toBeNull()   // a hold written before the field
  })

  it('Super Admin only: anyone else gets 403 and no records', async () => {
    h.superAdmin = false
    const { status, body } = await list()
    expect(status).toBe(403)
    expect((body as unknown as Record<string, unknown>).refunds).toBeUndefined()
  })
})

describe('2 · Operations health: by kind and state, once per payment, never a failed refund', async () => {
  const { classifyCapturedHolds, evaluateAlerts } = await import('@/lib/operations/healthMetrics')

  it('classifies settlement holds awaiting review / approved, and duplicate holds awaiting review', () => {
    expect(classifyCapturedHolds([
      { kind: 'settlement_hold', status: 'review', orderId: 'o1', paymentId: 'p1' },
      { kind: 'settlement_hold', status: 'open', orderId: 'o2', paymentId: 'p2' },
      { kind: 'settlement_hold', status: 'retrying', orderId: 'o3', paymentId: 'p3' },
      { kind: 'settlement_hold', status: 'retried', orderId: 'o4', paymentId: 'p4' },      // refunded: nothing outstanding
      { kind: 'settlement_hold', status: 'resolved', orderId: 'o5', paymentId: 'p5' },
      { kind: 'duplicate_hold', status: 'review', orderId: 'o6', paymentId: 'p6' },
      { kind: 'duplicate_payment_hold', status: 'review', orderId: 'o7', paymentId: 'p7' },
      { kind: 'duplicate_hold', status: 'open', orderId: 'o8', paymentId: 'p8' },        // approved duplicate: a failed refund, as before
    ])).toEqual({ settlementAwaitingReview: 1, settlementApprovedForRefund: 2, settlementApprovedOpen: 1, duplicateAwaitingReview: 2, capped: false })
  })

  it('the same payment carrying two hold records is counted ONCE (the settlement hold wins)', () => {
    expect(classifyCapturedHolds([
      { kind: 'duplicate_hold', status: 'review', orderId: 'o1', paymentId: 'p1' },
      { kind: 'settlement_hold', status: 'review', orderId: 'o1', paymentId: 'p1' },
      { kind: 'settlement_hold', status: 'review', orderId: 'o2' },                       // no payment id: keyed by order
      { kind: 'duplicate_hold', status: 'review', orderId: 'o2' },
    ], true)).toEqual({ settlementAwaitingReview: 2, settlementApprovedForRefund: 0, settlementApprovedOpen: 0, duplicateAwaitingReview: 0, capped: true })
  })

  const health = (fin: Record<string, unknown>) => {
    const zeros = new Proxy({}, { get: () => 0 })
    return {
      financial: new Proxy(fin, { get: (t, k: string) => (k in t ? t[k] : 0) }),
      webhook: zeros, broadcast: zeros, dataIntegrity: zeros, crons: [], generatedAt: '',
    } as unknown as Parameters<typeof evaluateAlerts>[0]
  }
  const ids = (fin: Record<string, unknown>) => evaluateAlerts(health(fin)).map(a => `${a.id}:${a.severity}`)

  it('a settlement hold never raises the failed-refunds alert; it raises its own', () => {
    expect(ids({ settlementHoldsAwaitingReview: 3 })).toEqual(['settlement_holds_review:warning'])
    expect(ids({ settlementHoldsApprovedForRefund: 1 })).toEqual(['settlement_holds_refund_pending:critical'])
    expect(ids({ duplicatePaymentHoldsAwaitingReview: 2 })).toEqual(['duplicate_payment_holds_review:warning'])
    expect(ids({ failedRefunds: 1 })).toEqual(['failed_refunds:critical'])
    expect(evaluateAlerts(health({ settlementHoldsAwaitingReview: 3, capturedHoldsCapped: true }))[0].message).toMatch(/^3\+ captured payment/)
  })

  it('the open failed-refund count subtracts approved settlement holds — and stays unchanged when the hold read fails', () => {
    const s = code('lib/operations/healthMetrics.ts')
    expect(s).toContain('failedRefunds: fin[1] >= 0 && captured ? Math.max(0, fin[1] - captured.settlementApprovedOpen) : fin[1]')
    expect(s).toContain("settlementHoldsAwaitingReview: captured?.settlementAwaitingReview ?? -1")
    expect(s).toMatch(/where\('kind', 'in', \[\.\.\.CAPTURED_HOLD_KINDS\]\)/)
  })
})

describe('3 · the Super Admin review list shows settlement holds by default', () => {
  const page = code('app/(admin)/admin/finance/PageClient.tsx')
  it('both failed-refund fetches load the outstanding holds', () => {
    expect(page.match(/setSettlementHolds\(data\.settlementHoldsAwaitingReview \?\? \[\]\)/g)).toHaveLength(2)
  })
  it('the section sits at the top of the tab, before the filter, with order, payment, event, attendee and amount', () => {
    const tab = page.slice(page.indexOf("{activeTab === 'failed-refunds' && ("))
    const section = tab.slice(tab.indexOf('{settlementHolds.length > 0 && ('), tab.indexOf('{/* Filter pills + refresh */}'))
    expect(section.length).toBeGreaterThan(100)
    for (const col of ['Order ID', 'Payment ID', 'Event', 'Attendee', 'Amount', 'Reason']) expect(section).toContain(`>${col}</th>`)
    for (const f of ['{h.orderId}', '{h.paymentId}', '{h.eventSlug}', '{h.attendeeEmail}', '{paise(h.amountPaise)}']) expect(section).toContain(f)
    expect(section).toContain("runReview(h.id, 'approve_refund')")
    expect(section).toContain("runReview(h.id, 'resolve')")
    expect(section).not.toContain('setRetryModal')                    // no refund from the review list
  })
  it('the table labels a settlement hold and shows every record\'s order id', () => {
    expect(page).toContain("{fr.kind === 'settlement_hold' && (")
    expect(page).toContain('{fr.orderId && <p className="font-mono text-[11px] text-muted-foreground" title="Order ID">{fr.orderId}</p>}')
  })
  it('the overview names held payments apart from failed refunds', () => {
    expect(page).toContain('Captured Payment')
    expect(page).toContain('Awaiting Settlement Review')
  })
})
