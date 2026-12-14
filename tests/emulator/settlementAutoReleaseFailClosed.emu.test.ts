// RD-FIN-AUTOREL — the hourly release cron is FAIL-CLOSED, on REAL Firestore through the REAL cron route
// (app/api/cron/release-funds) and the REAL manual Super Admin route (app/api/admin/finance/release-funds):
//   • config document MISSING                       → cron skips (auto_release_disabled); nothing moves
//   • config document UNREADABLE (stored true!)     → cron skips; nothing moves
//   • settlements section INVALID (asks for true)   → cron skips; nothing moves
//   • valid autoRelease false (production's value)  → cron skips; nothing moves
//   • valid autoRelease true                        → cron releases
//   • the MANUAL Super Admin release works in every one of those states (it never reads autoRelease)
// Emulator only (demo-* project); the namespace is wiped before each test.

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const PROJECT = process.env.GCLOUD_PROJECT ?? ''
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const HOUR = 3_600_000
const SUPER = 'autorel-super-admin'

vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/cron/auth', async orig => ({ ...(await orig<typeof import('@/lib/cron/auth')>()), isAuthorizedCron: () => true }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => SUPER, legacyAdminClaimOnly: async () => false, resolveSuperAdminUid: async () => SUPER,
}))

const ORG = 'autorel-org'
const ROW = 'ptx_autorel-row-1'
const CONFIG = 'system/businessConfiguration'

describeEmu('RD-FIN-AUTOREL · release cron is fail-closed on settlement configuration', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let cfg: typeof import('@/lib/config/businessConfigService').businessConfig
  let failConfigRead = false

  const wipe = async () => {
    const r = await fetch(`http://${EMULATOR}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' })
    if (!r.ok) throw new Error(`emulator wipe failed: ${r.status}`)
  }
  const seedRow = async () => {
    await db.doc(`platformTransactions/${ROW}`).set({
      id: ROW, type: 'donation', category: 'donation', organizerUid: ORG, entityId: 'autorel-camp', entityType: 'campaign',
      sourceId: 'autorel-don-1', sourceType: 'donation', grossAmountPaise: 5_000, netSettlementPaise: 5_000, currency: 'INR',
      status: 'completed', releaseStatus: 'pending', paidAt: FS.Timestamp.fromMillis(Date.now() - 50 * HOUR),
    })
    await db.doc(`organizerRevenueWallets/${ORG}`).set({ organizerUid: ORG, pendingPaise: 5_000, availablePaise: 0, inTransitPaise: 0, settledPaise: 0 })
  }
  const storeSettlements = (settlements: Record<string, unknown>) => db.doc(CONFIG).set({ _meta: { version: 1 }, settlements })
  const cron = async () => {
    cfg.invalidateCache()
    const { POST } = await import('@/app/api/cron/release-funds/route')
    const res = await POST(new NextRequest('http://localhost/api/cron/release-funds', { method: 'POST', headers: { authorization: 'Bearer t' } }))
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  const manual = async () => {
    cfg.invalidateCache()
    const { POST } = await import('@/app/api/admin/finance/release-funds/route')
    const res = await POST(new NextRequest('http://localhost/api/admin/finance/release-funds', {
      method: 'POST', headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'RD-FIN-AUTOREL manual release verification' }),
    }))
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  const state = async () => ({
    row: (await db.doc(`platformTransactions/${ROW}`).get()).get('releaseStatus'),
    wallet: (await db.doc(`organizerRevenueWallets/${ORG}`).get()).data(),
    releases: (await db.collection('settlementReleases').get()).size,
    health: (await db.doc('operationsMetrics/release-funds').get()).get('lastDetail'),
  })
  const expectSkipped = async (r: { status: number; body: Record<string, unknown> }) => {
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ processed: 0, skipped: 'auto_release_disabled' })
    expect(await state()).toMatchObject({ row: 'pending', wallet: { pendingPaise: 5_000, availablePaise: 0 }, releases: 0, health: 'skipped:auto_release_disabled' })
  }
  const expectReleased = async () => {
    expect(await state()).toMatchObject({ row: 'released', wallet: { pendingPaise: 0, availablePaise: 5_000 }, releases: 1 })
  }

  beforeAll(async () => {
    if (!PROJECT.startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    cfg = (await import('@/lib/config/businessConfigService')).businessConfig
    // An UNREADABLE config document: only reads of system/businessConfiguration fail, while failConfigRead is set.
    const orig = FS.DocumentReference.prototype.get
    vi.spyOn(FS.DocumentReference.prototype, 'get').mockImplementation(function (this: import('firebase-admin/firestore').DocumentReference, ...a: unknown[]) {
      if (failConfigRead && this.path === CONFIG) return Promise.reject(new Error('14 UNAVAILABLE: simulated config read failure'))
      return (orig as (...x: unknown[]) => Promise<unknown>).apply(this, a) as never
    } as never)
  }, T)
  beforeEach(async () => { failConfigRead = false; cfg.clearRuntimeOverrides(); await wipe(); await seedRow() }, T)
  afterEach(() => { failConfigRead = false; cfg.clearRuntimeOverrides(); cfg.invalidateCache() })

  it('MISSING config document: the cron skips and moves nothing; the manual Super Admin release still releases', async () => {
    expect((await db.doc(CONFIG).get()).exists).toBe(false)
    await expectSkipped(await cron())
    const m = await manual()
    expect(m.status).toBe(200)
    expect(m.body).toMatchObject({ releasedTransactions: 1 })
    await expectReleased()
  }, T)

  it('UNREADABLE config document — production-like stored autoRelease TRUE — the cron skips; manual release still works', async () => {
    await storeSettlements({ autoRelease: true, holdHours: 48, enabled: true, frozen: false })
    failConfigRead = true
    const layer = await (cfg.invalidateCache(), cfg.getStoredLayer())
    expect(layer.loadFailed).toBe(true)
    await expectSkipped(await cron())
    const m = await manual()
    expect(m.status).toBe(200)
    expect(m.body).toMatchObject({ releasedTransactions: 1 })
    await expectReleased()
  }, T)

  it('INVALID settlements section (asking for autoRelease true) — the cron skips; manual release still works', async () => {
    await storeSettlements({ autoRelease: true, holdHours: -1 })
    await expectSkipped(await cron())
    expect((await manual()).body).toMatchObject({ releasedTransactions: 1 })
    await expectReleased()
  }, T)

  it('valid autoRelease FALSE (production’s value) — the cron skips; manual release still works', async () => {
    await storeSettlements({ autoRelease: false, holdHours: 48, enabled: true, frozen: false, schedule: 'manual', mode: 'automatic' })
    await expectSkipped(await cron())
    expect((await manual()).body).toMatchObject({ releasedTransactions: 1 })
    await expectReleased()
  }, T)

  it('valid autoRelease TRUE — the cron releases (behaviour preserved for a deliberately enabled config)', async () => {
    await storeSettlements({ autoRelease: true, holdHours: 48, enabled: true, frozen: false, schedule: 'manual', mode: 'automatic' })
    const r = await cron()
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ processed: 1, releasedAmountPaise: 5_000, failures: 0 })
    await expectReleased()
    expect(await state()).toMatchObject({ health: expect.stringContaining('"processed":1') })
  }, T)

  it('a recovered read after an unreadable one: the next run uses the stored value again (true releases)', async () => {
    await storeSettlements({ autoRelease: true })
    failConfigRead = true
    await expectSkipped(await cron())
    failConfigRead = false
    expect((await cron()).body).toMatchObject({ processed: 1 })
    await expectReleased()
  }, T)
})
