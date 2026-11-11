// P2.1A — financial READ integrity, on REAL Firestore (emulator), through the real routes:
//   • the admin payout totals are aggregates over EVERY request (not the newest 500), exact / incomplete / failed;
//   • the open queue is complete; the history is cursor-paged, every request exactly once;
//   • the release preview is bounded (≤ PREVIEW_SCAN_CAP rows + an exact match count), states 'incomplete' instead of
//     presenting a truncated figure as complete, and uses the job's releasable amount;
//   • the manual release-run history is cursor-paged; the latest run is one row.
// Stubbed: admin identity (resolveAdminUid / resolveSuperAdminUid), Sentry. Seeds its OWN private namespace (the
// queries are collection-wide): GCLOUD_PROJECT=demo-registerdesk-private-…

import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const DAY = 86_400_000

const h = vi.hoisted(() => ({ admin: 'p21a-super' as string | null, failCount: false }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => h.admin, resolveSuperAdminUid: async () => h.admin, legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))

type Json = Record<string, unknown>

describeEmu('P2.1A · financial read integrity', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let settlementsGET: (r: NextRequest) => Promise<Response>
  let previewGET: (r: NextRequest) => Promise<Response>
  let historyGET: (r: NextRequest) => Promise<Response>
  const req = (url: string) => new NextRequest(`http://localhost${url}`, { headers: { authorization: 'Bearer t' } })
  const json = async (r: Response) => ({ status: r.status, body: await r.json() as Json })

  async function writeAll(docs: Array<[string, Json]>) {
    for (let i = 0; i < docs.length; i += 400) {
      const b = db.batch()
      for (const [path, data] of docs.slice(i, i + 400)) b.set(db.doc(path), data)
      await b.commit()
    }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (collection-wide reads)')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ GET: settlementsGET } = await import('@/app/api/admin/settlements/route') as never)
    ;({ GET: previewGET } = await import('@/app/api/admin/finance/release-preview/route') as never)
    ;({ GET: historyGET } = await import('@/app/api/admin/finance/release-history/route') as never)
  }, T)

  // ─── payout totals and lists ──────────────────────────────────────────────────────────────────

  const expected = { pending: { n: 0, p: 0 }, approved: { n: 0, p: 0 }, paid: { n: 0, p: 0 }, rejected: { n: 0, p: 0 } }
  const allIds: string[] = []

  it('S1 · 620 payout requests: the totals cover ALL of them (not the newest 500); exact', async () => {
    const t0 = Date.now() - 400 * DAY
    const docs: Array<[string, Json]> = []
    for (let i = 0; i < 620; i++) {
      // 505 open (pending / approved) so the open queue also exceeds its cap; the rest paid / rejected
      const status = i < 300 ? 'pending' : i < 505 ? 'approved' : i < 600 ? 'paid' : 'rejected'
      const amountPaise = 10_000 + i * 7
      expected[status].n++; expected[status].p += amountPaise
      const id = `p21a_req_${String(i).padStart(4, '0')}`
      allIds.push(id)
      docs.push([`settlementRequests/${id}`, { organizerUid: `p21a-org-${i % 7}`, amountPaise, status, requestedAt: FS.Timestamp.fromMillis(t0 + i * 60_000), approvedAt: null, paidAt: null, adminNote: '' }])
    }
    await writeAll(docs)
    const r = await json(await settlementsGET(req('/api/admin/settlements')))
    expect(r.status).toBe(200)
    expect(r.body.statsState).toBe('exact')
    expect(r.body.stats).toEqual({
      pendingCount: expected.pending.n, pendingPaise: expected.pending.p,
      approvedCount: expected.approved.n, approvedPaise: expected.approved.p,
      paidCount: expected.paid.n, paidPaise: expected.paid.p,
      rejectedCount: expected.rejected.n,
      outstandingPaise: expected.pending.p + expected.approved.p,
    })
    expect(expected.pending.n + expected.approved.n + expected.paid.n + expected.rejected.n).toBe(620)
  }, T)

  it('S2 · the open queue holds only pending / approved requests, flags truncation past its cap — totals unaffected', async () => {
    const { OPEN_QUEUE_CAP } = await import('@/lib/settlements/payoutTotals')
    const r = await json(await settlementsGET(req('/api/admin/settlements')))
    const rows = r.body.settlements as Array<{ id: string; status: string }>
    expect(rows).toHaveLength(OPEN_QUEUE_CAP)
    expect(rows.every(x => x.status === 'pending' || x.status === 'approved')).toBe(true)
    expect(r.body.truncated).toBe(true)                                                   // 505 open > 500
    expect((r.body.stats as Json).pendingCount).toBe(expected.pending.n)
  }, T)

  it('S3 · the history pages traverse every request exactly once, newest first; a bad cursor is refused', async () => {
    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const r = await json(await settlementsGET(req(`/api/admin/settlements?scope=all&limit=150${cursor ? `&cursor=${cursor}` : ''}`)))
      expect(r.status).toBe(200)
      seen.push(...(r.body.settlements as Array<{ id: string }>).map(x => x.id))
      cursor = r.body.nextCursor as string | null
      pages++
    } while (cursor && pages < 20)
    expect(pages).toBe(5)                                                                  // 150 × 4 + 20
    expect(new Set(seen).size).toBe(seen.length)                                           // no duplicates
    expect([...seen].sort()).toEqual([...allIds].sort())                                   // none missing
    expect(seen[0]).toBe(allIds[allIds.length - 1])                                        // newest first
    expect((await settlementsGET(req('/api/admin/settlements?scope=all&cursor=no_such_doc'))).status).toBe(400)
    expect((await settlementsGET(req('/api/admin/settlements?scope=all&cursor=bad%20cursor!'))).status).toBe(400)
  }, T)

  it('S4 · a request without a usable amount makes the totals INCOMPLETE (named), never silently exact', async () => {
    await db.doc('settlementRequests/p21a_req_noamount').set({ organizerUid: 'p21a-org-x', status: 'paid', requestedAt: FS.Timestamp.now(), adminNote: '' })
    const r = await json(await settlementsGET(req('/api/admin/settlements')))
    expect(r.body.statsState).toBe('incomplete')
    expect((r.body.statsIssues as string[]).some(i => i.startsWith('paid:') && i.includes('1 request'))).toBe(true)
    expect((r.body.stats as Json).paidCount).toBe(expected.paid.n + 1)
    expect((r.body.stats as Json).paidPaise).toBe(expected.paid.p)                         // a lower bound, labelled as such
    await db.doc('settlementRequests/p21a_req_noamount').delete()
  }, T)

  it('S4b · P2.1F correction — missing, null, text and fractional amounts each make the totals INCOMPLETE; valid amounts stay EXACT', async () => {
    const base = await json(await settlementsGET(req('/api/admin/settlements')))
    expect(base.body.statsState).toBe('exact')
    const cases: Array<[string, Json[], RegExp]> = [
      ['missing', [{}], /approved: 1 request\(s\) carry no usable amountPaise/],
      ['null', [{ amountPaise: null }], /approved: 1 request\(s\) carry no usable amountPaise/],                 // orderBy KEPT null: was silently "exact"
      ['text', [{ amountPaise: '700' }], /approved: 1 request\(s\) carry no usable amountPaise/],               // likewise
      ['fractional', [{ amountPaise: 100.5 }, { amountPaise: 99.5 }], /approved: 2 request\(s\) have an amountPaise that is not a whole number of paise/],   // Σ = 200: a WHOLE sum
    ]
    for (const [name, amounts, issue] of cases) {
      const ids = amounts.map((_, i) => `p21a_bad_${name}_${i}`)
      await Promise.all(amounts.map((a, i) => db.doc(`settlementRequests/${ids[i]}`).set({ organizerUid: 'p21a-org-x', status: 'approved', requestedAt: FS.Timestamp.now(), adminNote: '', ...a })))
      try {
        const r = await json(await settlementsGET(req('/api/admin/settlements')))
        expect(r.body.statsState, name).toBe('incomplete')
        expect((r.body.statsIssues as string[]).some(i => issue.test(i)), `${name}: ${JSON.stringify(r.body.statsIssues)}`).toBe(true)
        expect((r.body.stats as Json).approvedCount, name).toBe((base.body.stats as Json).approvedCount as number + amounts.length)
      } finally { await Promise.all(ids.map(id => db.doc(`settlementRequests/${id}`).delete())) }
    }
    // a valid whole amount keeps the totals exact and is counted in full
    await db.doc('settlementRequests/p21a_good_1').set({ organizerUid: 'p21a-org-x', status: 'approved', requestedAt: FS.Timestamp.now(), adminNote: '', amountPaise: 1_234 })
    try {
      const r = await json(await settlementsGET(req('/api/admin/settlements')))
      expect(r.body.statsState).toBe('exact')
      expect((r.body.stats as Json).approvedPaise).toBe((base.body.stats as Json).approvedPaise as number + 1_234)
    } finally { await db.doc('settlementRequests/p21a_good_1').delete() }
    // a malformed REJECTED amount does not affect the totals (no rejected amount figure exists)
    await db.doc('settlementRequests/p21a_bad_rej').set({ organizerUid: 'p21a-org-x', status: 'rejected', requestedAt: FS.Timestamp.now(), adminNote: '', amountPaise: 'oops' })
    try { expect((await json(await settlementsGET(req('/api/admin/settlements')))).body.statsState).toBe('exact') } finally { await db.doc('settlementRequests/p21a_bad_rej').delete() }
  }, T)

  it('S4c · a failed whole-paise check is FAILED (no figures) — never "no defect"', async () => {
    const proto = FS.Query.prototype as unknown as { select: (...a: unknown[]) => unknown }
    const orig = proto.select
    proto.select = function (this: unknown) { throw new Error('simulated projection outage') }
    try {
      const r = await json(await settlementsGET(req('/api/admin/settlements')))
      expect(r.body.statsState).toBe('failed'); expect(r.body.stats).toBeNull()
    } finally { proto.select = orig }
  }, T)

  it('S5 · a FAILED totals read is "failed" with no figures — never zeros; the list still loads', async () => {
    const proto = FS.Query.prototype as unknown as { count: () => unknown }
    const orig = proto.count
    proto.count = function (this: unknown) { throw new Error('simulated aggregate outage') }
    try {
      const r = await json(await settlementsGET(req('/api/admin/settlements')))
      expect(r.status).toBe(200)
      expect(r.body.statsState).toBe('failed')
      expect(r.body.stats).toBeNull()
      expect((r.body.settlements as unknown[]).length).toBeGreaterThan(0)
    } finally { proto.count = orig }
  }, T)

  it('S6 · Super Admin only', async () => {
    h.admin = null
    expect((await settlementsGET(req('/api/admin/settlements'))).status).toBe(403)
    expect((await historyGET(req('/api/admin/finance/release-history'))).status).toBe(403)
    expect((await previewGET(req('/api/admin/finance/release-preview'))).status).toBe(403)
    h.admin = 'p21a-super'
  }, T)

  // ─── release history ──────────────────────────────────────────────────────────────────────────

  it('R1 · release history: cursor pages, newest first, every run once; the preview reads only the latest run', async () => {
    const t0 = Date.now() - 30 * DAY
    const runs: Array<[string, Json]> = []
    for (let i = 0; i < 25; i++) {
      runs.push([`adminAuditLogs/p21a_run_${String(i).padStart(2, '0')}`, {
        action: 'finance.release_funds', adminUid: `p21a-admin-${i % 2}`, entityType: 'finance', entityId: 'release-funds', reason: `run ${i}`,
        createdAt: FS.Timestamp.fromMillis(t0 + i * 3_600_000), metadata: { releasedTransactions: i, releasedAmountPaise: i * 100, skippedTransactions: 0 },
      }])
    }
    await writeAll(runs)
    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const r = await json(await historyGET(req(`/api/admin/finance/release-history?limit=10${cursor ? `&cursor=${cursor}` : ''}`)))
      expect(r.status).toBe(200)
      seen.push(...(r.body.runs as Array<{ id: string }>).map(x => x.id))
      cursor = r.body.nextCursor as string | null
      pages++
    } while (cursor && pages < 10)
    expect(pages).toBe(3)
    expect(seen).toEqual(runs.map(([p]) => p.split('/')[1]).reverse())
    const first = (await json(await historyGET(req('/api/admin/finance/release-history?limit=1')))).body.runs as Array<Json>
    expect(first[0]).toMatchObject({ id: 'p21a_run_24', releasedTransactions: 24, releasedAmountPaise: 2400, reason: 'run 24' })
    expect((await historyGET(req('/api/admin/finance/release-history?cursor=p21a_req_0001'))).status).toBe(400)   // not a run
    const pv = await json(await previewGET(req('/api/admin/finance/release-preview')))
    expect(pv.body.latestReleaseAt).toBe(new Date(t0 + 24 * 3_600_000).toISOString())
    expect(pv.body.latestReleaseState).toBe('ok')
  }, T)

  // ─── release preview ──────────────────────────────────────────────────────────────────────────

  const ptx = (id: string, o: Json = {}): [string, Json] => [`platformTransactions/${id}`, {
    id, organizerUid: 'p21a-org-r', entityId: 'p21a-ev', sourceId: id.replace('ptx_', ''), sourceType: 'registration',
    status: 'completed', releaseStatus: 'pending', netSettlementPaise: 9_000, grossAmountPaise: 10_000,
    paidAt: FS.Timestamp.fromMillis(Date.now() - 10 * DAY), ...o,
  }]

  it('P1 · exact preview under the cap; the amount is what the job releases (net − manual − partial reversals)', async () => {
    await writeAll([
      ptx('ptx_p21a_a'),
      ptx('ptx_p21a_b', { manualRefund: { reversedNetPaise: 2_000 } }),
      ptx('ptx_p21a_c', { gatewayPartialRefund: { reversedNetPaise: 3_600, refundedGrossPaise: 4_000, refundIds: ['r'] } }),
      ptx('ptx_p21a_young', { paidAt: FS.Timestamp.now() }),                                   // not yet eligible
    ])
    const pv = await json(await previewGET(req('/api/admin/finance/release-preview')))
    expect(pv.status).toBe(200)
    expect(pv.body).toMatchObject({ eligibleState: 'exact', scannedTransactions: 3, matchedTransactions: 3 })
    // these rows have no registration: the job's own rule withholds them for integrity review — same amounts
    const w = pv.body.withheld as { integrity: { transactions: number; amountPaise: number } }
    const total = (pv.body.eligibleAmountPaise as number) + w.integrity.amountPaise
    expect((pv.body.eligibleTransactions as number) + w.integrity.transactions).toBe(3)
    expect(total).toBe(9_000 + 7_000 + 5_400)                                                     // not 27,000
  }, T)

  it('P2 · more eligible rows than one preview evaluates: "incomplete" with the exact match count — never shown as complete', async () => {
    const { PREVIEW_SCAN_CAP } = await import('@/app/api/admin/finance/release-preview/route')
    const docs: Array<[string, Json]> = []
    for (let i = 0; i < PREVIEW_SCAN_CAP; i++) docs.push(ptx(`ptx_p21a_bulk_${String(i).padStart(5, '0')}`, { paidAt: FS.Timestamp.fromMillis(Date.now() - 20 * DAY + i * 1000) }))
    await writeAll(docs)
    const pv = await json(await previewGET(req('/api/admin/finance/release-preview')))
    expect(pv.status).toBe(200)
    expect(pv.body.eligibleState).toBe('incomplete')
    expect(pv.body.scannedTransactions).toBe(PREVIEW_SCAN_CAP)
    expect(pv.body.matchedTransactions).toBe(PREVIEW_SCAN_CAP + 3)                               // exact count of every match
    expect(pv.body.scanCap).toBe(PREVIEW_SCAN_CAP)
  }, T)

  it('P3 · a failed latest-run read is "failed", not "never run"', async () => {
    const proto = FS.Query.prototype as unknown as { orderBy: (...a: unknown[]) => unknown }
    const orig = proto.orderBy
    proto.orderBy = function (this: unknown, ...a: unknown[]) {
      if (a[0] === 'createdAt') throw new Error('simulated index outage')
      return orig.apply(this, a)
    }
    try {
      const pv = await json(await previewGET(req('/api/admin/finance/release-preview')))
      expect(pv.status).toBe(200)
      expect(pv.body).toMatchObject({ latestReleaseState: 'failed', latestReleaseAt: null })
    } finally { proto.orderBy = orig }
  }, T)
})
