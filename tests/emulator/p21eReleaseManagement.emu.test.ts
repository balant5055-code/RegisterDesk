// P2.1E — Release Management on REAL Firestore (emulator). The releases, release records and attempts the views read
// are produced by the REAL release job (releaseEligibleFunds) and the EXISTING audited manual route
// (POST /api/admin/finance/release-funds) in this private namespace — never re-implemented here. Covers: exact zero vs
// failed reads; the preview = the job's query, order, rules and amounts; withheld rows; a partial run; duplicate and
// concurrent runs (each settlement released once); recovery of a refused row; missing / inconsistent release records;
// malformed amounts; run classification; paging without duplicates; Super Admin only; GET only; and that the read
// views write nothing. Stubbed: admin identity, Sentry, the organizer notification. Private namespace only.

import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 600_000
const DAY = 86_400_000

const h = vi.hoisted(() => ({ admin: 'p21e-super' as string | null }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => h.admin, resolveSuperAdminUid: async () => h.admin, legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))

type Json = Record<string, unknown>
type M = { valuePaise: number | null; count: number | null; state: string; issues: string[] }

describeEmu('P2.1E · Release Management', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let GET: (r: NextRequest) => Promise<Response>
  let RELEASE_POST: (r: NextRequest) => Promise<Response>
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let routeModule: Record<string, unknown>

  const view = async (qs: string) => {
    const r = await GET(new NextRequest(`http://localhost/api/admin/finance/release-management?${qs}`, { headers: { authorization: 'Bearer t' } }))
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  const rows = async (qs: string) => (await view(qs)).body.rows as Json[]
  const walk = async (qs: string, limit: number) => {
    const ids: string[] = []; let cursor: string | null = null, pages = 0
    do {
      const r = await view(`${qs}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      expect(r.status).toBe(200)
      const b = r.body as { rows?: Json[]; nextCursor?: string | null; preview?: { rows: Json[]; nextCursor: string | null } }
      const page = b.preview ? b.preview : { rows: b.rows ?? [], nextCursor: b.nextCursor ?? null }
      ids.push(...page.rows.map(x => x.id as string)); cursor = page.nextCursor
      if (++pages > 50) throw new Error('runaway')
    } while (cursor)
    return { ids, pages }
  }
  const manualRun = async (reason = 'P2.1E test run') => {
    const r = await RELEASE_POST(new NextRequest('http://localhost/api/admin/finance/release-funds', { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ reason }) }))
    return { status: r.status, body: await r.json() as Json }
  }
  let n = 0
  /** A COMPLETED, PENDING donation ledger row paid `ageMs` ago (no registration approval path); its net in pending. */
  async function row(uid: string, ageMs: number, extra: Json = {}, net: number | null = 1_000, fund = true) {
    const id = `ptx_p21e_${String(++n).padStart(3, '0')}`
    await db.doc(`platformTransactions/${id}`).set({
      id, type: 'donation', category: 'donation', organizerUid: uid, entityId: 'p21e-camp', entityType: 'campaign',
      sourceId: `p21e-don-${n}`, sourceType: 'donation', grossAmountPaise: net ?? 0, ...(net === null ? {} : { netSettlementPaise: net }),
      platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, currency: 'INR',
      status: 'completed', releaseStatus: 'pending', paidAt: FS.Timestamp.fromMillis(Date.now() - ageMs), ...extra,
    })
    if (fund) await db.doc(`organizerRevenueWallets/${uid}`).set({ organizerUid: uid, pendingPaise: FS.FieldValue.increment(net ?? 0), availablePaise: FS.FieldValue.increment(0), inTransitPaise: 0, settledPaise: 0 }, { merge: true })
    return id
  }
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (collection-wide reads)')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    routeModule = await import('@/app/api/admin/finance/release-management/route') as never
    GET = routeModule.GET as never
    RELEASE_POST = (await import('@/app/api/admin/finance/release-funds/route')).POST as never
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
  }, T)

  it('Z1 · nothing recorded: every figure is an EXACT zero and every list a genuine empty list (distinct from failed)', async () => {
    const o = (await view('view=overview'))
    expect(o.status).toBe(200); expect(o.cache).toBe('no-store')
    const ov = o.body.overview as Record<string, M & Json>
    for (const k of ['eligible', 'held', 'pendingRelease', 'released', 'recoveredDebt', 'failures']) {
      expect(ov[k], k).toMatchObject({ state: 'exact' }); expect(ov[k].valuePaise ?? ov[k].count, k).toBe(0)
    }
    expect(ov.latestSuccessfulRun).toMatchObject({ state: 'none_in_window' })
    expect(ov.latestReleases).toMatchObject({ state: 'ok', rows: [] })
    for (const qs of ['view=runs', 'view=releases', 'view=attempts&status=all']) {
      const r = await view(qs)
      expect(r.status, qs).toBe(200); expect(r.body, qs).toMatchObject({ rows: [], nextCursor: null })
    }
    expect((await view('view=preview')).body.preview).toMatchObject({ rows: [], complete: true, counts: { eligible: { rows: 0, amountPaise: 0 } } })
  }, T)

  it('P1 · the preview is the job’s own: its query, order (oldest first), rules and amounts; withheld rows named; held / not-yet-due rows absent', async () => {
    ids.e1 = await row('p21e-a', 10 * DAY, {}, 5_000)
    ids.e2 = await row('p21e-a', 9 * DAY, { manualRefund: { reversedNetPaise: 1_000 } }, 3_000)            // job amount 2,000
    ids.disp = await row('p21e-a', 8 * DAY, { disputeHolds: { d1: { amountPaise: 1 } } }, 4_000)
    // the dispute's own record (the F-09 writer sets both: the row marker and the active hold record)
    await db.doc('paymentDisputes/d1').set({ disputeId: 'd1', ptxId: ids.disp, organizerUid: 'p21e-a', holdActive: true, protection: 'hold', status: 'open', exposurePaise: 4_000 })
    ids.appr = await row('p21e-a', 7 * DAY, { sourceType: 'registration', sourceId: 'p21e-reg', approvalHold: { registrationId: 'p21e-reg' } }, 6_000)
    ids.short = await row('p21e-b', 6 * DAY, {}, 5_000, false)                                              // org b: under-funded
    await db.doc('organizerRevenueWallets/p21e-b').set({ organizerUid: 'p21e-b', pendingPaise: 100, availablePaise: 0, inTransitPaise: 0, settledPaise: 0 })
    ids.nonet = await row('p21e-c', 5 * DAY, {}, null)                                                     // net missing
    ids.fresh = await row('p21e-a', 3_600_000, {}, 7_000)                                                  // inside the hold period
    ids.held = await row('p21e-a', 10 * DAY, { releaseStatus: 'held', releaseHold: { reason: 'refund_review', refundIds: ['r'] } }, 8_000)

    const pv = (await view('view=preview')).body.preview as { rows: Json[]; counts: Record<string, { rows: number; amountPaise: number }>; complete: boolean }
    expect(pv.rows.map(r => r.id)).toEqual([ids.e1, ids.e2, ids.disp, ids.appr, ids.short, ids.nonet])     // paidAt ascending; fresh / held absent
    const byId = Object.fromEntries(pv.rows.map(r => [r.id as string, r]))
    expect(byId[ids.e1]).toMatchObject({ classification: 'eligible', amountPaise: 5_000 })
    expect(byId[ids.e2]).toMatchObject({ classification: 'eligible', amountPaise: 2_000 })
    expect(byId[ids.disp]).toMatchObject({ classification: 'dispute_held', amountPaise: 4_000 })
    expect(byId[ids.appr]).toMatchObject({ classification: 'awaiting_approval', decisionReason: 'approval_hold_present' })
    expect(byId[ids.short].simulation).toMatchObject({ outcome: 'insufficient', remainingBeforePaise: 100 })
    expect(byId[ids.nonet].simulation).toMatchObject({ outcome: 'invalid_amount' })
    expect(byId[ids.disp].simulation).toMatchObject({ outcome: 'withheld' })
    expect(byId[ids.e2].simulation).toMatchObject({ outcome: 'covered' })
    expect(byId[ids.nonet]).toMatchObject({ classification: 'eligible', amountPaise: 0, netPaise: null })
    expect((byId[ids.nonet].flags as string[]).join(' ')).toMatch(/INVALID_AMOUNT/)
    expect(pv.counts.eligible).toEqual({ rows: 4, amountPaise: 12_000 })
    // the overview's eligible figure is the preview's own (computeReleasePreview) — the same rows and amounts
    const ov = (await view('view=overview')).body.overview as Record<string, M & Json>
    expect(ov.eligible).toMatchObject({ state: 'exact', valuePaise: 12_000, count: 4, withheld: { awaitingApproval: 1, integrity: 0, disputeHeld: 1 } })
    expect(ov.held).toMatchObject({ state: 'exact', valuePaise: 8_000 + 4_000 })                         // held row + dispute-only row
    // paging in the job's order, no duplicates
    const w = await walk('view=preview', 1)
    expect(w.ids).toEqual(pv.rows.map(r => r.id)); expect(w.pages).toBe(6)
    expect((await walk('view=preview&filter=withheld', 1)).ids).toEqual([ids.disp, ids.appr])
  }, T)

  it('R1 · a real manual run (the existing audited route): partial completion; release records; attempts; the run’s own report', async () => {
    const run = await manualRun()
    expect(run.status).toBe(200)
    expect(run.body).toMatchObject({ releasedTransactions: 2, releasedAmountPaise: 7_000, skippedTransactions: 2 })   // short (INSUFFICIENT), nonet (INVALID_AMOUNT)
    const runs = await rows('view=runs')
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ kind: 'manual', status: 'partial', reason: 'P2.1E test run', operator: { uid: 'p21e-super', system: false }, report: { released: 2, amountPaise: 7_000, skipped: 2 } })
    expect((runs[0].notRecorded as string[])).toContain('which rows it released')
    // per-row evidence: release records written WITH the wallet move, consistent with their ledger rows
    const rel = await rows('view=releases')
    expect(rel.map(r => r.transactionId).sort()).toEqual([ids.e1, ids.e2].sort())
    for (const r of rel) expect(r).toMatchObject({ ledgerCheck: 'consistent', recoveredClawbackPaise: 0 })
    expect(rel.find(r => r.transactionId === ids.e2)).toMatchObject({ amountPaise: 2_000, creditedAvailablePaise: 2_000 })
    // the rows the job tried and could not release — an attempt is not a release
    const at = Object.fromEntries((await rows('view=attempts&status=open')).map(r => [r.id as string, r]))
    expect(at[ids.short]).toMatchObject({ classification: 'open_refused', lastCode: 'INSUFFICIENT', lastDetail: { pendingPaise: 100, amountPaise: 5_000 }, ledger: { releaseStatus: 'pending' } })
    expect(at[ids.nonet]).toMatchObject({ classification: 'open_error', lastCode: 'INVALID_AMOUNT' })
    const ov = (await view('view=overview')).body.overview as Record<string, M & Json>
    expect(ov.released).toMatchObject({ state: 'exact', valuePaise: 7_000, count: 2 })
    expect(ov.failures).toMatchObject({ state: 'exact', count: 2, valuePaise: 5_000 })                   // nonet's amount is 0
    expect(ov.latestSuccessfulRun).toMatchObject({ state: 'ok', run: { kind: 'manual', report: { released: 2 } } })
    // the approval-held row was converted to held by the job itself (no money moved) — it leaves the preview
    expect((await db.doc(`platformTransactions/${ids.appr}`).get()).get('releaseStatus')).toBe('held')
  }, T)

  it('D1 · duplicate and concurrent runs: every settlement released at most once; a refused row recovers later', async () => {
    await db.doc('organizerRevenueWallets/p21e-b').set({ pendingPaise: 100_000 }, { merge: true })          // fund org b
    ids.c1 = await row('p21e-d', 4 * DAY, {}, 1_500)
    const [a, b] = await Promise.all([release({ budgetMs: 120_000 }), release({ budgetMs: 120_000 })])
    expect(a.processed + b.processed).toBe(2)                                                             // short + c1, once each
    const all = (await db.collection('settlementReleases').get()).docs.map(d => d.get('transactionId') as string)
    expect(new Set(all).size).toBe(all.length)                                                            // no duplicate release record
    expect(all.sort()).toEqual([ids.e1, ids.e2, ids.short, ids.c1].sort())
    // a second manual run finds nothing new to release for them
    expect((await manualRun('again')).body).toMatchObject({ releasedTransactions: 0 })
    const resolved = Object.fromEntries((await rows('view=attempts&status=resolved')).map(r => [r.id as string, r]))
    expect(resolved[ids.short]).toMatchObject({ classification: 'resolved_released', ledger: { releaseStatus: 'released' } })
    expect(typeof resolved[ids.short].resolvedByReleaseId).toBe('string')
    expect((await rows('view=attempts&status=open')).map(r => r.id)).toEqual([ids.nonet])                // still refused, never retried by a view
  }, T)

  it('M1 · release records: a missing ledger row, a ledger row no longer released and a malformed record are named — never shown as consistent', async () => {
    const at = FS.Timestamp.fromMillis(Date.now() - 60_000)
    await db.doc('settlementReleases/rel_gone').set({ transactionId: 'ptx_p21e_gone', organizerUid: 'p21e-a', amountPaise: 900, releasedAt: at, daysHeld: 3, recoveredClawbackPaise: 0, creditedAvailablePaise: 900 })
    await db.doc('settlementReleases/rel_back').set({ transactionId: ids.e1, organizerUid: 'p21e-a', amountPaise: 5_000, releasedAt: at, daysHeld: 3, recoveredClawbackPaise: 0, creditedAvailablePaise: 4_000 })
    await db.doc('settlementReleases/rel_bad').set({ transactionId: ids.c1, organizerUid: 'p21e-d', amountPaise: 'x', releasedAt: at, daysHeld: 3 })
    await db.doc(`platformTransactions/${ids.held}`).update({ releaseStatus: 'held' })
    await db.doc('settlementReleases/rel_held').set({ transactionId: ids.held, organizerUid: 'p21e-a', amountPaise: 800, releasedAt: at, daysHeld: 3, recoveredClawbackPaise: 0, creditedAvailablePaise: 800 })
    const r = Object.fromEntries((await rows('view=releases&limit=100')).map(x => [x.id as string, x]))
    expect(r.rel_gone).toMatchObject({ ledgerCheck: 'ledger_missing' })
    expect(r.rel_held).toMatchObject({ ledgerCheck: 'ledger_not_released' })
    expect((r.rel_back.issues as string[]).join(' ')).toMatch(/Credited \+ recovered does not equal/)
    expect(r.rel_bad).toMatchObject({ amountPaise: null })
    expect((r.rel_bad.issues as string[]).join(' ')).toMatch(/no usable amount/)
    expect((r.rel_bad.issues as string[]).join(' ')).toMatch(/older release record/)
    // the overview's released figure names the malformed record (numeric completeness)
    const ov = (await view('view=overview')).body.overview as Record<string, M>
    expect(ov.released.state).toBe('incomplete')
  }, T)

  it('C1 · run classification and paging over recorded runs (manual and scheduled)', async () => {
    const at = (m: number) => FS.Timestamp.fromMillis(Date.now() - m)
    const audit = (id: string, action: string, metadata: Json, ago: number) => db.doc(`adminAuditLogs/${id}`).set({ action, entityType: 'finance', entityId: 'release-funds', adminUid: action === 'finance.auto_release' ? 'system:cron_release_funds' : 'p21e-super', actorRole: action === 'finance.auto_release' ? 'system' : 'super_admin', metadata, createdAt: at(ago) })
    await audit('run_auto_ok', 'finance.auto_release', { releasedTransactions: 4, releasedAmountPaise: 4_000, skippedTransactions: 0 }, 10 * DAY)
    await audit('run_auto_budget', 'finance.auto_release', { releasedTransactions: 1, releasedAmountPaise: 100, skippedTransactions: 0, stoppedByBudget: true, notStartedForBudget: 9 }, 9 * DAY)
    await audit('run_auto_refused', 'finance.auto_release', { releasedTransactions: 0, releasedAmountPaise: 0, skippedTransactions: 3 }, 8 * DAY)
    await audit('run_manual_bad', 'finance.release_funds', { releasedTransactions: 'many' }, 7 * DAY)
    await audit('not_a_run', 'finance.something_else', {}, 6 * DAY)
    const all = Object.fromEntries((await rows('view=runs&limit=100')).map(x => [x.id as string, x]))
    expect(all.run_auto_ok).toMatchObject({ kind: 'automatic', status: 'released', operator: { system: true } })
    expect(all.run_auto_budget).toMatchObject({ status: 'partial' })
    expect(all.run_auto_refused).toMatchObject({ status: 'refused' })
    expect(all.run_manual_bad).toMatchObject({ status: 'unknown' })
    expect(all.not_a_run).toBeUndefined()
    expect(Object.values(all).filter(x => x.kind === 'automatic')).toHaveLength(3)
    expect((await rows('view=runs&kind=automatic&limit=100')).map(x => x.id)).toEqual(['run_auto_refused', 'run_auto_budget', 'run_auto_ok'])
    const w = await walk('view=runs', 1)
    expect(new Set(w.ids).size).toBe(w.ids.length); expect(w.ids).toHaveLength(Object.keys(all).length)
    const wr = await walk('view=releases', 2)
    expect(new Set(wr.ids).size).toBe(wr.ids.length)
    expect((await view('view=runs&cursor=not_a_doc')).status).toBe(400)
  }, T)

  it('F1 · a failed read is FAILED (500 / failed metric) — never an empty list or a zero', async () => {
    const orig = db.collection.bind(db)
    const failing = new Proxy({}, { get: () => () => { throw new Error('9 FAILED_PRECONDITION: The query requires an index (simulated)') } })
    ;(db as unknown as { collection: (n: string) => unknown }).collection = (n: string) => (n === 'settlementReleases' ? failing : orig(n))
    try {
      const r = await view('view=releases')
      expect(r.status).toBe(500); expect(r.body.rows).toBeUndefined()
      const ov = (await view('view=overview')).body.overview as Record<string, M & Json>
      expect(ov.released).toMatchObject({ state: 'failed', valuePaise: null })
      expect(ov.latestReleases).toMatchObject({ state: 'failed' })
      expect(ov.pendingRelease.state).not.toBe('failed')                                                  // other figures unaffected
    } finally { (db as unknown as { collection: unknown }).collection = orig }
  }, T)

  it('S1 · Super Admin only; parameters validated; GET only', async () => {
    h.admin = null
    try { expect((await view('view=overview')).status).toBe(403) } finally { h.admin = 'p21e-super' }
    for (const qs of ['', 'view=everything', 'view=runs&limit=0', 'view=runs&kind=cron', 'view=attempts&status=failed', 'view=preview&cursor=garbage', 'view=overview&range=weekly']) expect((await view(qs)).status, qs).toBe(400)
    for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(routeModule[verb], verb).toBeUndefined()
  }, T)

  it('W1 · the read views write nothing (namespace snapshot before / after every view and page)', async () => {
    const cols = ['platformTransactions', 'organizerRevenueWallets', 'settlementReleases', 'settlementReleaseAttempts', 'walletClawbacks', 'adminAuditLogs', 'operationsMetrics', 'paymentDisputes', 'registrations', 'paymentIntents', 'notifications']
    const snap = async () => JSON.stringify(await Promise.all(cols.map(async c => (await db.collection(c).get()).docs.map(d => [d.id, d.updateTime.toMillis()]))))
    const before = await snap()
    for (const qs of ['view=overview', 'view=preview', 'view=preview&filter=withheld', 'view=runs', 'view=runs&kind=manual', 'view=releases', 'view=attempts&status=all', 'view=attempts&status=open']) await view(qs)
    await walk('view=preview', 1); await walk('view=releases', 1)
    expect(await snap()).toBe(before)
  }, T)

  it('B1 · the indicative balance check: oldest-first consumption matches the REAL job; the preview writes nothing; the job is unchanged', async () => {
    // one organizer: two rows that each fit its pending balance alone, but not together (6,000 pending; 4,000 then 3,000)
    await db.doc('organizerRevenueWallets/p21e-sim').set({ organizerUid: 'p21e-sim', pendingPaise: 6_000, availablePaise: 0, inTransitPaise: 0, settledPaise: 0 })
    ids.simOld = await row('p21e-sim', 3 * DAY + 2_000, {}, 4_000, false)
    ids.simNew = await row('p21e-sim', 3 * DAY + 1_000, {}, 3_000, false)
    const cols = ['platformTransactions', 'organizerRevenueWallets', 'settlementReleases', 'settlementReleaseAttempts', 'walletClawbacks', 'adminAuditLogs']
    const snap = async () => JSON.stringify(await Promise.all(cols.map(async c => (await db.collection(c).get()).docs.map(d => [d.id, d.updateTime.toMillis()]))))
    const before = await snap()
    const pv = (await view('view=preview&limit=100')).body.preview as { rows: Json[]; simulation: { state: string; counts: Record<string, { rows: number }> } }
    expect(await snap()).toBe(before)                                                                  // the preview wrote nothing — no balance reserved
    const order = pv.rows.map(r => r.id as string)
    expect(order.indexOf(ids.simOld)).toBeLessThan(order.indexOf(ids.simNew))                        // the job's order: oldest payment first
    const sim = Object.fromEntries(pv.rows.map(r => [r.id as string, r.simulation as Json]))
    expect(sim[ids.simOld]).toEqual({ outcome: 'covered', remainingBeforePaise: 6_000, remainingAfterPaise: 2_000 })
    expect(sim[ids.simNew]).toEqual({ outcome: 'insufficient', remainingBeforePaise: 2_000, remainingAfterPaise: 2_000 })
    expect(pv.simulation.state).toBe('exact')
    // the REAL job does exactly that: the older row released, the later one refused INSUFFICIENT; the wallet moved once
    const r = await release({ budgetMs: 120_000 })
    expect(r.processed).toBeGreaterThanOrEqual(1)
    expect((await db.doc(`platformTransactions/${ids.simOld}`).get()).get('releaseStatus')).toBe('released')
    expect((await db.doc(`platformTransactions/${ids.simNew}`).get()).get('releaseStatus')).toBe('pending')
    expect((await db.doc('organizerRevenueWallets/p21e-sim').get()).get('pendingPaise')).toBe(2_000)
    const att = (await rows('view=attempts&status=open')).find(x => x.id === ids.simNew)
    expect(att).toMatchObject({ classification: 'open_refused', lastCode: 'INSUFFICIENT', lastDetail: { pendingPaise: 2_000, amountPaise: 3_000 } })
    // and the next preview shows the remaining row against the balance the job left
    const pv2 = (await view('view=preview&limit=100')).body.preview as { rows: Json[] }
    expect(pv2.rows.find(x => x.id === ids.simNew)!.simulation).toEqual({ outcome: 'insufficient', remainingBeforePaise: 2_000, remainingAfterPaise: 2_000 })
  }, T)
})
