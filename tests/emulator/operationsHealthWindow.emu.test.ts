// RD-READS-01 — getOperationsHealth() reads only the last 48h of reconciliationReports, on REAL Firestore (emulator).
// It used to read the newest 1,000 reports and discard the old ones in memory, so every call was billed for them.
//   1 · the boundary: exactly 48h old counts, 1 ms older does not — and older reports are not READ, only skipped
//   2 · every tally equals what the former query produced from the same rows
//   3 · a recent run summary still takes precedence; an old one does not
//   4 · the other consumers (evaluateAlerts / the ops-alerts job, getCronHealthSummary) see the same thing
// Private demo- namespace: these are whole-collection reads, so no other suite's rows may be present.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'

const PROJECT = vi.hoisted(() => {
  const p = `demo-readcost-${process.pid}`
  if (process.env.FIRESTORE_EMULATOR_HOST) process.env.GCLOUD_PROJECT = p
  return p
})
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const H = 3_600_000
const NOW = Date.UTC(2026, 11, 18, 6, 0, 0)
const CUTOFF = NOW - 48 * H

describeEmu('RD-READS-01 · the 48h data-integrity window', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Ts: typeof import('firebase-admin/firestore').Timestamp
  let Query: typeof import('firebase-admin/firestore').Query
  let mod: typeof import('@/lib/operations/healthMetrics')

  const report = (id: string, atMs: number, entityType: string, kind = 'mismatch') =>
    db.doc(`reconciliationReports/${id}`).set({ kind, entityType, entityId: id, createdAt: Ts.fromMillis(atMs) })
  const clear = async (c: string) => { for (const d of (await db.collection(c).get()).docs) await d.ref.delete() }

  /** Runs getOperationsHealth and returns it with the documents it read from each root collection. */
  const measured = async () => {
    const reads: Record<string, number> = {}
    const real = Query.prototype.get
    const spy = vi.spyOn(Query.prototype, 'get').mockImplementation(async function (this: import('firebase-admin/firestore').Query) {
      const s = await real.call(this)
      const name = s.docs[0]?.ref.parent.id
      if (name) reads[name] = (reads[name] ?? 0) + s.size
      return s
    })
    try { return { health: await mod.getOperationsHealth(), reads } } finally { spy.mockRestore() }
  }

  beforeAll(async () => {
    const fs = await import('firebase-admin/firestore'); Ts = fs.Timestamp; Query = fs.Query
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    mod = await import('@/lib/operations/healthMetrics')
    // never anything but the private emulator namespace
    expect((db as unknown as { projectId: string }).projectId).toBe(PROJECT)
  }, 60_000)
  beforeEach(async () => {
    vi.useRealTimers()
    await clear('reconciliationReports'); await clear('reconciliationRuns')
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  })
  afterAll(() => { vi.useRealTimers() })

  it('1 · exactly 48h old is included, 1 ms older is excluded and never read', async () => {
    await report('new', NOW - 1000, 'wallet')
    await report('edge', CUTOFF, 'wallet')
    await report('past', CUTOFF - 1, 'wallet')
    const batch = db.batch()
    for (let i = 0; i < 300; i++) batch.set(db.doc(`reconciliationReports/old-${i}`), { kind: 'mismatch', entityType: 'wallet', createdAt: Ts.fromMillis(CUTOFF - (i + 1) * H) })
    await batch.commit()
    const { health, reads } = await measured()
    expect(health.dataIntegrity.walletMismatches).toBe(2)
    expect(reads.reconciliationReports).toBe(2)          // the former query read 303
  }, 60_000)

  it('2 · every tally equals the former query + in-memory filter over the same rows', async () => {
    const types = ['event', 'pass', 'campaign', 'session', 'wallet', 'donation', 'registration', 'release', 'unknown-type']
    let n = 0
    for (const [i, t] of types.entries()) for (const kind of ['mismatch', 'unverifiable']) {
      for (let k = 0; k <= i; k++) await report(`r${n++}`, NOW - (k + 1) * H, t, kind)
      await report(`r${n++}`, CUTOFF - 5_000 - n, t, kind)
    }
    await db.doc('reconciliationReports/no-date').set({ kind: 'mismatch', entityType: 'wallet' })   // never ordered, never counted
    const old = (await db.collection('reconciliationReports').orderBy('createdAt', 'desc').limit(1000).get()).docs
      .map(d => d.data()).filter(r => r.createdAt.toMillis() >= CUTOFF)
    const was = (type: string, kind: string) => old.filter(r => r.entityType === type && r.kind === kind).length
    const { dataIntegrity: d } = (await measured()).health
    expect(d).toEqual({
      eventMismatches: was('event', 'mismatch'), passMismatches: was('pass', 'mismatch'), campaignMismatches: was('campaign', 'mismatch'),
      sessionMismatches: was('session', 'mismatch'), walletMismatches: was('wallet', 'mismatch'), donationMismatches: was('donation', 'mismatch'),
      registrationMismatches: was('registration', 'mismatch'), stuckReleases: was('release', 'mismatch'),
      walletUnverifiable: was('wallet', 'unverifiable'), donationUnverifiable: was('donation', 'unverifiable'),
      registrationUnverifiable: was('registration', 'unverifiable'), releaseUnverifiable: was('release', 'unverifiable'),
    })
    expect(d.stuckReleases).toBe(8)
  }, 60_000)

  it('3 · a run summary inside the window still wins; one outside it falls back to the tally', async () => {
    await report('a', NOW - H, 'wallet')
    await db.doc('reconciliationRuns/run').set({ finishedAt: Ts.fromMillis(NOW - H), mismatchesByType: { wallet: 7 }, unverifiableByType: {} })
    expect((await measured()).health.dataIntegrity.walletMismatches).toBe(7)
    await db.doc('reconciliationRuns/run').update({ finishedAt: Ts.fromMillis(CUTOFF - 1) })
    expect((await measured()).health.dataIntegrity.walletMismatches).toBe(1)
  }, 60_000)

  it('4 · no reports at all is zero (never -1), and only an in-window mismatch raises the alert', async () => {
    const ids = async () => mod.evaluateAlerts((await measured()).health).map(a => a.id)
    expect((await measured()).health.dataIntegrity.walletMismatches).toBe(0)
    await report('old', CUTOFF - 1, 'wallet')
    expect(await ids()).not.toContain('wallet_mismatch')
    await report('new', NOW - H, 'wallet')
    expect(await ids()).toContain('wallet_mismatch')
    expect((await mod.getCronHealthSummary()).tracked).toBeGreaterThan(0)
  }, 60_000)
})
