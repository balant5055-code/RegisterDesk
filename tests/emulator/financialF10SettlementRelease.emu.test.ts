// F-10 — settlement release schedule consistency on REAL Firestore through the REAL release service, cron route,
// release preview, stuck-release report, ledger credit and Operations health. The eligibility rule is UNCHANGED:
// paidAt (ledger credit) ≤ now − holdHours, exact elapsed time, oldest first. Synthetic emulator data only; no gateway.
//
//   A  the exact boundary (now − 48 h + 1 s: not released; now − 48 h: released) and holdHours overrides 0 / 72
//   B  repeated / overlapping runs of the hourly route are idempotent
//   C  autoRelease false: a DISTINCT skip state, shown (and warned) by Operations health, never a release
//   D  dispute-held rows: excluded from the eligible preview, shown separately, not stuck, never mutated
//   E  > 500 eligible rows: oldest first across runs; row-cap visibility; persistent backlog / cap alerting
//   G  a late (reconciliation-recovered) credit starts the hold at the ledger credit

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const HOUR = 3_600_000
const ADMIN = `f10-admin-${P}`

vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/cron/auth', async orig => ({ ...(await orig<typeof import('@/lib/cron/auth')>()), isAuthorizedCron: () => true }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => ADMIN, legacyAdminClaimOnly: async () => false, resolveSuperAdminUid: async () => ADMIN,
}))

describeEmu('F-10 · settlement release schedule consistency', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let cfg: typeof import('@/lib/config/businessConfigService').businessConfig
  let n = 0
  const cleanup = new Set<string>()

  const org = () => `f10-org-${P}-${++n}`
  /** A COMPLETED, PENDING donation ledger row paid at `paidAtMs` (no registration / approval path), its net in pending. */
  async function row(uid: string, paidAtMs: number, extra: Record<string, unknown> = {}, net = 100) {
    const id = `ptx_f10_${P}_${++n}`
    await db.doc(`platformTransactions/${id}`).set({
      id, type: 'donation', category: 'donation', organizerUid: uid, entityId: `f10-camp-${P}`, entityType: 'campaign',
      sourceId: `f10-don-${P}-${n}`, sourceType: 'donation', grossAmountPaise: net, netSettlementPaise: net,
      platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, currency: 'INR',
      status: 'completed', releaseStatus: 'pending', paidAt: FS.Timestamp.fromMillis(paidAtMs), ...extra,
    })
    cleanup.add(`platformTransactions/${id}`)
    await db.doc(`organizerRevenueWallets/${uid}`).set({ organizerUid: uid, pendingPaise: FS.FieldValue.increment(net), availablePaise: FS.FieldValue.increment(0), inTransitPaise: 0, settledPaise: 0 }, { merge: true })
    return id
  }
  const status = async (id: string) => (await db.doc(`platformTransactions/${id}`).get()).get('releaseStatus')
  const wallet = async (uid: string) => (await db.doc(`organizerRevenueWallets/${uid}`).get()).data()!
  /** release with a FROZEN clock (exact boundaries); a generous budget so only the rule decides */
  async function releaseAt(nowMs: number, o: { limit?: number } = {}) {
    const spy = vi.spyOn(Date, 'now').mockReturnValue(nowMs)
    try { return await release({ limit: o.limit ?? 500, budgetMs: 10 * 60_000 }) } finally { spy.mockRestore() }
  }
  const cron = async () => {
    const { POST } = await import('@/app/api/cron/release-funds/route')
    const res = await POST(new NextRequest('http://localhost/api/cron/release-funds', { method: 'POST', headers: { authorization: 'Bearer t' } }))
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  const releaseHealth = async () => (await db.doc('operationsMetrics/release-funds').get()).get('releaseHealth') as Record<string, unknown> | undefined
  const health = async () => {
    const H = await import('@/lib/operations/healthMetrics')
    const h = await H.getOperationsHealth()
    return { h, alerts: H.evaluateAlerts(h).map(a => a.id) }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    cfg = (await import('@/lib/config/businessConfigService')).businessConfig
  }, T)
  afterEach(async () => {
    cfg.clearRuntimeOverrides()
    // nothing a test leaves pending may become eligible inside a LATER test (release runs are platform-wide)
    for (const p of cleanup) await db.doc(p).delete().catch(() => null)
    cleanup.clear()
  }, T)
  afterAll(() => cfg.clearRuntimeOverrides())

  // ═══ A · exact boundary ═════════════════════════════════════════════════════════════════════════════════
  it('A.1 paidAt = now − 48 h + 1 s is NOT released; paidAt = now − 48 h IS released (exact elapsed time)', async () => {
    const uid = org()
    const now = Date.now()
    const early = await row(uid, now - 48 * HOUR + 1000), exact = await row(uid, now - 48 * HOUR)
    const r = await releaseAt(now)
    expect(await status(exact)).toBe('released')
    expect(await status(early)).toBe('pending')
    expect(r.processed).toBe(1)
    expect(await wallet(uid)).toMatchObject({ pendingPaise: 100, availablePaise: 100 })
    // one second later it is eligible too
    await releaseAt(now + 1000)
    expect(await status(early)).toBe('released')
  }, T)

  it('A.2 holdHours override 0 releases immediately; 72 holds a 48 h-old row and releases it at exactly 72 h', async () => {
    const uid = org()
    const now = Date.now()
    cfg.setRuntimeOverride('settlements', { holdHours: 0 })
    const fresh = await row(uid, now)
    await releaseAt(now)
    expect(await status(fresh)).toBe('released')
    cfg.setRuntimeOverride('settlements', { holdHours: 72 })
    const old = await row(uid, now - 48 * HOUR)
    await releaseAt(now)
    expect(await status(old)).toBe('pending')
    await releaseAt(now + 24 * HOUR - 1000)
    expect(await status(old)).toBe('pending')
    await releaseAt(now + 24 * HOUR)
    expect(await status(old)).toBe('released')
  }, T)

  // ═══ B · repeated runs ═══════════════════════════════════════════════════════════════════════════════════
  it('B.1 the hourly route run twice (and concurrently) releases each row exactly once', async () => {
    const uid = org()
    // RD-FIN-AUTOREL — the code default is fail-closed (false): automatic release is opted into explicitly
    cfg.setRuntimeOverride('settlements', { autoRelease: true })
    const ids = [await row(uid, Date.now() - 50 * HOUR), await row(uid, Date.now() - 49 * HOUR)]
    const [a, b] = await Promise.all([cron(), cron()])
    const c = await cron()
    expect(a.status).toBe(200); expect(b.status).toBe(200); expect(c.status).toBe(200)
    expect(Number(a.body.processed) + Number(b.body.processed) + Number(c.body.processed)).toBe(2)
    for (const id of ids) expect(await status(id)).toBe('released')
    expect(await wallet(uid)).toMatchObject({ pendingPaise: 0, availablePaise: 200 })
    expect((await db.collection('settlementReleases').where('organizerUid', '==', uid).get()).size).toBe(2)
    expect(await releaseHealth()).toMatchObject({ lastState: 'nothing_due' })
  }, T)

  // ═══ C · auto-release disabled ═══════════════════════════════════════════════════════════════════════════
  it('C.1 autoRelease false: a distinct skip (not a release), recorded and warned; nothing moves; switching it back works', async () => {
    const uid = org()
    const id = await row(uid, Date.now() - 50 * HOUR)
    cfg.setRuntimeOverride('settlements', { autoRelease: false })
    const r = await cron()
    expect(r.body).toMatchObject({ processed: 0, skipped: 'auto_release_disabled' })
    expect(await status(id)).toBe('pending')
    expect(await releaseHealth()).toMatchObject({ lastState: 'auto_release_disabled', lastProcessed: 0 })
    const m = (await db.doc('operationsMetrics/release-funds').get()).data()!
    expect(m.lastRunInfo).toMatchObject({ state: 'auto_release_disabled', processed: 0 })
    expect(m.lastDetail).toBe('skipped:auto_release_disabled')
    const { h, alerts } = await health()
    expect(h.financial.releaseEngine).toMatchObject({ state: 'auto_release_disabled' })
    expect(alerts).toContain('settlement_auto_release_disabled')
    cfg.setRuntimeOverride('settlements', { autoRelease: true })   // RD-FIN-AUTOREL — switched back ON explicitly
    expect((await cron()).body).toMatchObject({ processed: 1 })
    expect(await releaseHealth()).toMatchObject({ lastState: 'released', consecutiveDisabledRuns: 0 })
    expect((await health()).alerts).not.toContain('settlement_auto_release_disabled')
  }, T)

  // ═══ D · dispute-held rows ═══════════════════════════════════════════════════════════════════════════════
  it('D.1 a dispute-held pending row: excluded from the preview, shown as dispute-held, not a stuck release, never mutated', async () => {
    const uid = org()
    const now = Date.now()
    const held = await row(uid, now - 70 * HOUR, { disputeHolds: { disp_f10: { amountPaise: 100, exposurePaise: 100, heldAt: FS.Timestamp.now() } } })   // the OLDEST row
    const ok = await row(uid, now - 60 * HOUR)
    // the backlog figure skips the dispute-held row (not releasable): the oldest RELEASABLE row is `ok`
    const { readOldestOverdueRelease } = await import('@/lib/settlements/releaseRunHealth')
    expect(await readOldestOverdueRelease(48, now)).toMatchObject({ txId: ok })
    const disputeDoc = `paymentDisputes/disp_f10_${P}_${n}`
    await db.doc(disputeDoc).set({ disputeId: 'disp_f10', organizerUid: uid, ptxId: held, holdActive: true, protection: 'hold', status: 'open', exposurePaise: 100 })
    cleanup.add(disputeDoc)
    const before = (await db.doc(`platformTransactions/${held}`).get()).data()
    const { GET } = await import('@/app/api/admin/finance/release-preview/route')
    const pv = await (await GET(new NextRequest('http://localhost/api/admin/finance/release-preview', { headers: { authorization: 'Bearer t' } }))).json() as Record<string, unknown>
    expect(pv.withheld).toMatchObject({ disputeHeld: { transactions: 1, amountPaise: 100 } })
    const { reportStuckReleases } = await import('@/lib/reconciliation/stuckReleases')
    const stuck = await reportStuckReleases(now + 24 * HOUR)
    expect(stuck.entries.some(e => e.ptxId === held)).toBe(false)
    expect(stuck.withheld?.disputeHeld).toBeGreaterThanOrEqual(1)
    expect((await health()).h.financial.settlementsHeldForDispute).toBeGreaterThanOrEqual(1)
    expect((await db.doc(`platformTransactions/${held}`).get()).data()).toEqual(before)          // the reports wrote nothing
    // and the release still refuses it (F-09 unchanged), releasing the other
    await releaseAt(now)
    expect(await status(held)).toBe('pending')
    expect(await status(ok)).toBe('released')
  }, T)

  // ═══ E · backlog ═════════════════════════════════════════════════════════════════════════════════════════
  it('E.1 520 eligible rows: run 1 releases the 500 OLDEST and reports the row cap; run 2 drains the 20 newest', async () => {
    const uid = org()
    const now = Date.now()
    const ids: string[] = []
    let batch = db.batch(), inBatch = 0
    for (let i = 0; i < 520; i++) {
      const id = `ptx_f10_bl_${P}_${String(i).padStart(4, '0')}`
      batch.set(db.doc(`platformTransactions/${id}`), {
        id, type: 'donation', category: 'donation', organizerUid: uid, entityId: `f10-camp-${P}`, entityType: 'campaign', sourceId: `f10-bl-${i}`, sourceType: 'donation',
        grossAmountPaise: 10, netSettlementPaise: 10, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, currency: 'INR',
        status: 'completed', releaseStatus: 'pending', paidAt: FS.Timestamp.fromMillis(now - 100 * HOUR + i * 1000),   // i = 0 is the oldest
      })
      ids.push(id); cleanup.add(`platformTransactions/${id}`)
      if (++inBatch === 400) { await batch.commit(); batch = db.batch(); inBatch = 0 }
    }
    await batch.commit()
    await db.doc(`organizerRevenueWallets/${uid}`).set({ organizerUid: uid, pendingPaise: 5_200, availablePaise: 0, inTransitPaise: 0, settledPaise: 0 })
    const r1 = await releaseAt(now)
    expect(r1).toMatchObject({ processed: 500, stoppedByRowCap: true, rowCap: 500 })
    const st = await Promise.all(ids.map(status))
    expect(st.slice(0, 500).every(s => s === 'released')).toBe(true)                // oldest first
    expect(st.slice(500).every(s => s === 'pending')).toBe(true)
    const { readOldestOverdueRelease } = await import('@/lib/settlements/releaseRunHealth')
    expect(await readOldestOverdueRelease(48, now)).toMatchObject({ txId: ids[500] })     // the backlog's head, past eligibility
    const r2 = await releaseAt(now)
    expect(r2.processed).toBe(20)
    expect(r2.stoppedByRowCap).toBeUndefined()
    expect(await wallet(uid)).toMatchObject({ pendingPaise: 0, availablePaise: 5_200 })
  }, T)

  it('E.2 persistence: capped / budget-stopped / refused runs alert only after 3 in a row; a backlog overdue > 3 h alerts', async () => {
    const { recordReleaseRunHealth } = await import('@/lib/settlements/releaseRunHealth')
    await db.doc('operationsMetrics/release-funds').set({ releaseHealth: {} }, { merge: true })
    const capped = { processed: 500, releasedAmountPaise: 1, failures: 0, stoppedByRowCap: true, stoppedByBudget: true }
    await recordReleaseRunHealth({ state: 'released', result: capped, oldest: { overdueMs: HOUR, txId: 'a' } })
    let a = (await health()).alerts
    expect(a).not.toContain('settlement_release_row_cap')
    expect(a).not.toContain('settlement_release_backlog')
    await recordReleaseRunHealth({ state: 'released', result: capped, oldest: { overdueMs: 2 * HOUR, txId: 'a' } })
    await recordReleaseRunHealth({ state: 'released', result: capped, oldest: { overdueMs: 4 * HOUR, txId: 'a' } })
    a = (await health()).alerts
    expect(a).toEqual(expect.arrayContaining(['settlement_release_row_cap', 'settlement_release_budget', 'settlement_release_backlog']))
    // a single failed run is not an alert; three are
    await recordReleaseRunHealth({ state: 'failed' })
    expect((await health()).alerts).not.toContain('settlement_release_failing')
    await recordReleaseRunHealth({ state: 'failed' }); await recordReleaseRunHealth({ state: 'failed' })
    expect((await health()).alerts).toContain('settlement_release_failing')
    // a clean run clears the streaks and the backlog
    await recordReleaseRunHealth({ state: 'nothing_due', result: { processed: 0, releasedAmountPaise: 0, failures: 0 }, oldest: null })
    a = (await health()).alerts
    for (const id of ['settlement_release_row_cap', 'settlement_release_budget', 'settlement_release_backlog', 'settlement_release_failing']) expect(a).not.toContain(id)
  }, T)

  // ═══ G · the clock starts at the ledger credit ═════════════════════════════════════════════════════════════
  it('G.1 a late (reconciliation-recovered) credit: paidAt is the CREDIT time — even if the input carries an older time — so it is not released early', async () => {
    const uid = org()
    const { recordPlatformTransactionAndCredit } = await import('@/lib/firebase/firestore/platformTransactions')
    const id = `ptx_f10_late_${P}`
    cleanup.add(`platformTransactions/${id}`)
    const captureMs = Date.now() - 5 * 24 * HOUR                                   // captured 5 days ago, credited now
    await recordPlatformTransactionAndCredit({
      id, type: 'donation', category: 'donation', organizerUid: uid, entityId: `f10-camp-${P}`, entityType: 'campaign', sourceId: `f10-late-${P}`, sourceType: 'donation',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: 500, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0,
      netSettlementPaise: 500, feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: `pay_${id}`, gatewayOrderId: `order_${id}`,
      paidAt: FS.Timestamp.fromMillis(captureMs),
    } as never, { organizerUid: uid, grossAmountPaise: 500, feesTotalPaise: 0, netSettlementPaise: 500 } as never)
    const paidAt = ((await db.doc(`platformTransactions/${id}`).get()).get('paidAt') as import('firebase-admin/firestore').Timestamp).toMillis()
    expect(Math.abs(paidAt - Date.now())).toBeLessThan(60_000)                      // the credit, not the capture
    await release({ limit: 500, budgetMs: 60_000 })
    expect(await status(id)).toBe('pending')
  }, T)
})
