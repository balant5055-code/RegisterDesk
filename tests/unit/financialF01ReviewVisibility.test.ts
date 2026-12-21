// F-01 final corrections · #5 — every Super Admin review case is reachable: the stranded-capture and refused-credit
// review lists of GET /api/admin/failed-refunds are paginated by document id; Operations health reports the review
// total EXACTLY and flags a capped split as a lower bound. Real route + real health snapshot over an in-memory double.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { NextRequest, NextResponse } from 'next/server'

type Doc = Record<string, unknown>
const h = vi.hoisted(() => ({ data: {} as Record<string, Map<string, Doc>>, superAdmin: true }))

vi.mock('@/lib/admin/financialGuard', () => ({
  requireSuperAdmin: async () => (h.superAdmin ? { uid: 'sa' } : { response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }),
}))
vi.mock('@/lib/operations/incidents', () => ({ countOpenIncidents: async () => 0 }))
vi.mock('@/lib/firebase/admin', () => {
  type F = [string, string, unknown]
  const query = (col: string, filters: F[] = [], after: string | null = null, lim = 1e9): Record<string, unknown> => {
    const rows = () => [...(h.data[col] ?? new Map()).entries()].sort(([a], [b]) => (a < b ? -1 : 1))
      .filter(([, d]) => filters.every(([f, op, v]) => op === '==' ? d[f] === v : op === 'in' ? (v as unknown[]).includes(d[f]) : op === '>=' ? d[f] !== undefined : true))
      .filter(([id]) => after === null || id > after)
    const q: Record<string, unknown> = {
      where: (f: string, op: string, v: unknown) => query(col, [...filters, [f, op, v]], after, lim),
      orderBy: () => q, select: () => q,
      startAfter: (id: string) => query(col, filters, id, lim),
      limit: (n: number) => query(col, filters, after, n),
      count: () => ({ get: async () => ({ data: () => ({ count: rows().length }) }) }),
      get: async () => {
        const docs = rows().slice(0, lim).map(([id, d]) => ({ id, data: () => d, get: (k: string) => d[k] }))
        return { docs, size: docs.length, empty: docs.length === 0 }
      },
    }
    return q
  }
  return { adminAuth: {}, adminDb: { collection: (c: string) => query(c), doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }) } }
})

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const { GET } = await import('@/app/api/admin/failed-refunds/route')
const { getOperationsHealth, evaluateAlerts } = await import('@/lib/operations/healthMetrics')
type Body = import('@/app/api/admin/failed-refunds/route').FailedRefundsResponse

const pad = (i: number) => String(i).padStart(4, '0')
beforeEach(() => {
  h.superAdmin = true
  const cases = new Map<string, Doc>()
  for (let i = 0; i < 250; i++) {
    cases.set(`order_${pad(i)}`, { orderId: `order_${pad(i)}`, paymentId: `pay_${pad(i)}`, amountPaise: 1000 + i, eventSlug: 'evt', eventName: 'Evt', organizerUid: 'org-1',
      strandedState: 'review', strandedReviewReason: i % 2 ? 'gate_blocked:EVENT_CANCELLED' : 'no_matching_payment' })
  }
  cases.set('order_open', { orderId: 'order_open', strandedState: 'open', strandedNextCheckAt: 1 })
  const refused = new Map<string, Doc>()
  for (let i = 0; i < 130; i++) {
    refused.set(`reg_${pad(i)}`, { status: 'needs_review', reviewReason: 'credit_refused_registration_deleted', organizerUid: 'org-1', orderId: `order_r${pad(i)}`, paymentId: `pay_r${pad(i)}`,
      ledger: { entityId: 'evt-deleted', grossAmountPaise: 50_000, gatewayOrderId: `order_r${pad(i)}`, gatewayPaymentId: `pay_r${pad(i)}`, organizerUid: 'org-1' },
      refusalEvidence: { chargedPaise: 50_000 } })
  }
  refused.set('reg_pending', { status: 'pending' })
  h.data = { failedRefunds: new Map(), paymentReconciliationCases: cases, registrationFinancialReconciliation: refused }
})

async function list(params: Record<string, string> = {}) {
  const res = await GET(new NextRequest(`http://x/api/admin/failed-refunds?${new URLSearchParams(params)}`))
  return { status: res.status, body: await res.json() as Body }
}

describe('#5 · every review case is reachable (paginated)', () => {
  it('stranded-capture reviews: walking the cursor reaches all 250, each once, in pages of ≤ 100', async () => {
    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const { body } = await list(cursor ? { reviewCursor: cursor } : {})
      expect(body.strandedCaptureReviews!.length).toBeLessThanOrEqual(100)
      seen.push(...body.strandedCaptureReviews!.map(r => r.orderId))
      cursor = body.strandedCaptureReviewsNextCursor ?? null
      pages++
    } while (cursor && pages < 10)
    expect(pages).toBe(3)
    expect(new Set(seen).size).toBe(250)
    expect(seen).not.toContain('order_open')
  })
  it('refused-credit reviews: all 130 reachable, with registration, event, organizer, order, payment, amount and reason', async () => {
    const first = await list()
    expect(first.body.refusedCreditReviews).toHaveLength(100)
    expect(first.body.refusedCreditReviews![0]).toEqual({
      registrationId: 'reg_0000', eventSlug: 'evt-deleted', organizerUid: 'org-1', orderId: 'order_r0000', paymentId: 'pay_r0000',
      amountPaise: 50_000, reason: 'credit_refused_registration_deleted', escalatedAt: null,
    })
    const second = await list({ refusedCursor: first.body.refusedCreditReviewsNextCursor! })
    expect(second.body.refusedCreditReviews).toHaveLength(30)
    expect(second.body.refusedCreditReviewsNextCursor).toBeNull()
    const ids = [...first.body.refusedCreditReviews!, ...second.body.refusedCreditReviews!].map(r => r.registrationId)
    expect(new Set(ids).size).toBe(130)
    expect(ids).not.toContain('reg_pending')
  })
  it('a smaller page size is honoured (≤ 100)', async () => {
    const { body } = await list({ reviewPageSize: '25' })
    expect(body.strandedCaptureReviews).toHaveLength(25)
    expect(body.strandedCaptureReviewsNextCursor).toBe('order_0024')
  })
  it('Super Admin only', async () => {
    h.superAdmin = false
    expect((await list()).status).toBe(403)
  })
})

describe('#5 · Operations health: exact totals; a capped split is a lower bound', () => {
  it('the stranded-review total is exact even past the split cap; the gate-blocked split is flagged capped', async () => {
    const cases = h.data.paymentReconciliationCases
    for (let i = 250; i < 650; i++) cases.set(`order_${pad(i)}`, { orderId: `order_${pad(i)}`, strandedState: 'review', strandedReviewReason: 'gate_blocked:EVENT_CANCELLED' })
    const { financial } = await getOperationsHealth()
    expect(financial.strandedCapturesNeedingReview).toBe(650)                    // exact (count)
    expect(financial.strandedCapturesGateCapped).toBe(true)                        // the split read hit its cap
    expect(financial.strandedCapturesGateBlocked).toBeLessThanOrEqual(500)
    expect(financial.refusedCreditsNeedingReview).toBe(130)
    const alert = evaluateAlerts({ financial, webhook: {}, broadcast: {}, dataIntegrity: {}, crons: [], generatedAt: '' } as never).find(a => a.id === 'stranded_captures_review')
    expect(alert?.message).toMatch(/^650 captured payment\(s\)[\s\S]*\d+\+ with recovery blocked/)
  })
  it('the Operations tiles render a capped count as "N+"', () => {
    const page = code('app/(admin)/admin/operations/PageClient.tsx')
    expect(page).toContain("return capped ? `${n}+` : n")
    expect(page.match(/lowerBound\(health\.financial\.[a-zA-Z]+, health\.financial\.capturedHoldsCapped\)/g)).toHaveLength(3)
  })
})

describe('#1 (final) · the Finance page pages both review lists 100 at a time, each with its own cursor, without duplicates', async () => {
  const { reviewPageQuery, mergeReviewPage, REVIEW_PAGE_SIZE } = await import('@/lib/admin/reviewPagination')
  /** Exactly what the page's "Load more" sends, against the real route. */
  const loadMore = async (kind: 'stranded' | 'refused', cursor: string) => {
    const res = await GET(new NextRequest(`http://x/api/admin/failed-refunds?${reviewPageQuery(kind, cursor)}`))
    return await res.json() as Body
  }

  it('the request asks for 100 review records and carries only its own list\'s cursor', () => {
    expect(REVIEW_PAGE_SIZE).toBe(100)
    const s = reviewPageQuery('stranded', 'order_0099')
    expect(s.get('reviewPageSize')).toBe('100')
    expect(s.get('reviewCursor')).toBe('order_0099')
    expect(s.has('refusedCursor')).toBe(false)
    const r = reviewPageQuery('refused', 'reg_0099')
    expect(r.get('reviewPageSize')).toBe('100')
    expect(r.get('refusedCursor')).toBe('reg_0099')
    expect(r.has('reviewCursor')).toBe(false)
  })

  it('both lists paginate independently to the end: 250 stranded in 3 pages, 130 refused in 2; the last page clears the cursor', async () => {
    const first = (await list()).body
    let stranded = first.strandedCaptureReviews!, sCursor = first.strandedCaptureReviewsNextCursor ?? null
    let refused = first.refusedCreditReviews!, rCursor = first.refusedCreditReviewsNextCursor ?? null
    expect(stranded).toHaveLength(100)
    expect(refused).toHaveLength(100)
    let sPages = 1, rPages = 1
    while (sCursor) {
      const page = await loadMore('stranded', sCursor)
      expect(page.strandedCaptureReviews!.length).toBeLessThanOrEqual(100)
      stranded = mergeReviewPage(stranded, page.strandedCaptureReviews!, x => x.orderId)
      sCursor = page.strandedCaptureReviewsNextCursor ?? null; sPages++
    }
    while (rCursor) {
      const page = await loadMore('refused', rCursor)
      refused = mergeReviewPage(refused, page.refusedCreditReviews!, x => x.registrationId)
      rCursor = page.refusedCreditReviewsNextCursor ?? null; rPages++
    }
    expect([sPages, rPages]).toEqual([3, 2])
    expect(new Set(stranded.map(x => x.orderId)).size).toBe(250)
    expect(stranded).toHaveLength(250)
    expect(new Set(refused.map(x => x.registrationId)).size).toBe(130)
    expect(refused).toHaveLength(130)
    expect(sCursor).toBeNull()                                                     // ⇒ the "Load more" button is gone
    expect(rCursor).toBeNull()
  })

  it('a repeated click (the same page requested twice) adds nothing twice', async () => {
    const first = (await list()).body
    const page = await loadMore('stranded', first.strandedCaptureReviewsNextCursor!)
    let merged = mergeReviewPage(first.strandedCaptureReviews!, page.strandedCaptureReviews!, x => x.orderId)
    merged = mergeReviewPage(merged, page.strandedCaptureReviews!, x => x.orderId)
    expect(merged).toHaveLength(200)
    expect(new Set(merged.map(x => x.orderId)).size).toBe(200)
  })

  it('the page uses exactly these helpers, guards a request in flight, and shows "Load more" only while a cursor remains', () => {
    const page = code('app/(admin)/admin/finance/PageClient.tsx')
    const fn = page.slice(page.indexOf('async function loadMoreReviews('), page.indexOf('async function runRetry('))
    expect(fn).toContain('fetch(`/api/admin/failed-refunds?${reviewPageQuery(kind, cursor, failedRefundsEvent)}`')
    expect(fn).toContain('if (!cursor || reviewInFlight.current[kind]) return')
    expect(fn).toContain('setStrandedReviews(prev => mergeReviewPage(prev, data.strandedCaptureReviews ?? [], r => r.orderId))')
    expect(fn).toContain('setRefusedReviews(prev => mergeReviewPage(prev, data.refusedCreditReviews ?? [], r => r.registrationId))')
    expect(fn).toContain('setStrandedCursor(data.strandedCaptureReviewsNextCursor ?? null)')
    expect(fn).toContain('setRefusedCursor(data.refusedCreditReviewsNextCursor ?? null)')
    expect(fn).not.toContain("pageSize: '1', [kind")                              // the old one-record request is gone
    expect(page).toContain("{strandedCursor && (")
    expect(page).toContain("{refusedCursor && (")
    expect(page).toContain("disabled={reviewLoading === 'stranded'}")
    expect(page).toContain("disabled={reviewLoading === 'refused'}")
  })
})
