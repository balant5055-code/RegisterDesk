// Release Engine — event-wise eligible funds breakdown on REAL Firestore (emulator), against the REAL preview route
// (GET /api/admin/finance/release-preview — the Release Engine tiles), the REAL global release (POST
// /api/admin/finance/release-funds → releaseEligibleFunds) and the new GET /api/admin/finance/release-breakdown.
// Covers: Super Admin only; zero eligible; several events and organizers grouped by their actual event; the
// reconciliation with the tiles to the paisa; withheld rows excluded; missing event / organizer references in the
// "Unmapped / Data issue" group; the read writes nothing; a row becoming eligible after a snapshot (stale data);
// concurrent global releases while the breakdown is read (each settlement released once; the breakdown follows);
// a large set (paging-scale) reconciling exactly. Stubbed: admin identity, Sentry, the organizer notification.
// Private namespace only (collection-wide reads).

import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 600_000
const H = 3_600_000
const HOLD = 48 * H

const h = vi.hoisted(() => ({ admin: 'rb-super' as string | null }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => h.admin, resolveSuperAdminUid: async () => h.admin, legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))

type Json = Record<string, unknown>
type Breakdown = import('@/lib/settlements/releaseBreakdown').ReleaseBreakdownResponse
type Preview = import('@/lib/settlements/releasePreview').ReleasePreviewResponse

describeEmu('Release Engine · event-wise eligible funds breakdown', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let BREAKDOWN: (r: NextRequest) => Promise<Response>
  let PREVIEW: (r: NextRequest) => Promise<Response>
  let RELEASE: (r: NextRequest) => Promise<Response>

  const get = async <B,>(fn: (r: NextRequest) => Promise<Response>, path: string) => {
    const r = await fn(new NextRequest(`http://localhost${path}`, { headers: { authorization: 'Bearer t' } }))
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as B }
  }
  const breakdown = () => get<Breakdown>(BREAKDOWN, '/api/admin/finance/release-breakdown')
  const preview = () => get<Preview>(PREVIEW, '/api/admin/finance/release-preview')
  const release = async (reason: string) => {
    const r = await RELEASE(new NextRequest('http://localhost/api/admin/finance/release-funds', { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ reason }) }))
    return { status: r.status, body: await r.json() as Json }
  }
  /** the tiles and the breakdown, read together, must agree to the paisa */
  const expectReconciled = (b: Breakdown, p: Preview) => {
    expect(b.reconciliation.reconciled).toBe(true)
    expect(b.totals.eligibleTransactions).toBe(p.eligibleTransactions)
    expect(b.totals.eligibleAmountPaise).toBe(p.eligibleAmountPaise)
    expect(b.groups.reduce((t, g) => t + g.transactions, 0)).toBe(p.eligibleTransactions)
    expect(b.groups.reduce((t, g) => t + g.amountPaise, 0)).toBe(p.eligibleAmountPaise)
  }

  let n = 0
  /** A confirmed registration and its COMPLETED, PENDING ledger row paid `ageMs` ago; its net funded in pending. */
  async function reg(o: { event: string | null; org: string | null; net: number; ageMs?: number; extra?: Json; registration?: boolean; fund?: boolean }) {
    const rid = `rb-reg-${String(++n).padStart(4, '0')}`
    const id = `ptx_${rid}`
    if (o.registration !== false) await db.doc(`registrations/${rid}`).set({ id: rid, status: 'confirmed', eventSlug: o.event ?? '' })
    await db.doc(`platformTransactions/${id}`).set({
      id, type: 'registration', category: 'event_ticket', organizerUid: o.org ?? null, entityId: o.event ?? null, entityType: 'event',
      sourceId: rid, sourceType: 'registration', payerName: 'Asha Rao', payerEmail: 'asha.rao@example.com',
      grossAmountPaise: o.net + 300, platformFeeBasePaise: 200, platformFeeGstPaise: 36, platformFeeTotalPaise: 236, gatewayFeeEstimatePaise: 64,
      netSettlementPaise: o.net, currency: 'INR', status: 'completed', releaseStatus: 'pending',
      paidAt: FS.Timestamp.fromMillis(Date.now() - (o.ageMs ?? 72 * H)), ...o.extra,
    })
    if (o.org && o.fund !== false) await db.doc(`organizerRevenueWallets/${o.org}`).set({ organizerUid: o.org, pendingPaise: FS.FieldValue.increment(o.net), availablePaise: FS.FieldValue.increment(0), inTransitPaise: 0, settledPaise: 0 }, { merge: true })
    return id
  }
  async function donation(campaign: string, org: string, net: number) {
    const id = `ptx_rb-don-${String(++n).padStart(4, '0')}`
    await db.doc(`platformTransactions/${id}`).set({
      id, type: 'donation', category: 'donation', organizerUid: org, entityId: campaign, entityType: 'campaign',
      sourceId: id.slice(4), sourceType: 'donation', payerName: 'Donor', payerEmail: 'donor@example.com',
      grossAmountPaise: net, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0,
      netSettlementPaise: net, currency: 'INR', status: 'completed', releaseStatus: 'pending', paidAt: FS.Timestamp.fromMillis(Date.now() - 80 * H),
    })
    await db.doc(`organizerRevenueWallets/${org}`).set({ organizerUid: org, pendingPaise: FS.FieldValue.increment(net), availablePaise: FS.FieldValue.increment(0), inTransitPaise: 0, settledPaise: 0 }, { merge: true })
    return id
  }
  /** Every document of the money collections, serialized — the "nothing was written" check. */
  async function moneyState(): Promise<string> {
    const cols = ['platformTransactions', 'organizerRevenueWallets', 'settlementReleases', 'settlementReleaseAttempts', 'adminAuditLogs', 'walletClawbacks', 'registrations', 'events', 'users']
    const parts: string[] = []
    for (const c of cols) for (const d of (await db.collection(c).orderBy(FS.FieldPath.documentId()).get()).docs) parts.push(`${c}/${d.id}:${JSON.stringify(d.data())}`)
    return parts.join('\n')
  }
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (collection-wide reads)')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    BREAKDOWN = (await import('@/app/api/admin/finance/release-breakdown/route')).GET as never
    PREVIEW = (await import('@/app/api/admin/finance/release-preview/route')).GET as never
    RELEASE = (await import('@/app/api/admin/finance/release-funds/route')).POST as never
  }, T)

  it('A1 · Super Admin only: a non-admin caller gets 403 and no figures', async () => {
    h.admin = null
    const r = await breakdown()
    expect(r.status).toBe(403)
    expect(r.body).not.toHaveProperty('groups')
    expect(r.body).not.toHaveProperty('totals')
    h.admin = 'rb-super'
  }, T)

  it('Z1 · zero eligible: an exact, reconciled, empty breakdown (not an error)', async () => {
    const [b, p] = [await breakdown(), await preview()]
    expect(b.status).toBe(200); expect(b.cache).toBe('no-store')
    expect(b.body).toMatchObject({ state: 'exact', groups: [], totals: { eligibleTransactions: 0, eligibleAmountPaise: 0, eligibleEvents: 0 }, reconciliation: { reconciled: true } })
    expectReconciled(b.body, p.body)
  }, T)

  it('G1 · several events and organizers, grouped by the actual event; withheld rows excluded; data issues explicit; reconciles with the tiles', async () => {
    await db.doc('users/rb-org-a').set({ uid: 'rb-org-a', role: 'organizer', organizationName: 'Runners Club', email: 'ops@runners.example' })
    await db.doc('users/rb-org-b').set({ uid: 'rb-org-b', role: 'organizer', name: 'Summit Co' })
    await db.doc('events/rb-ev-a').set({ uid: 'rb-org-a', eventDetails: { info: { name: 'City Marathon' } } })
    await db.doc('events/rb-ev-b').set({ uid: 'rb-org-a', eventDetails: { info: { name: 'Night Run' } } })
    await db.doc('events/rb-ev-c').set({ uid: 'rb-org-b', eventDetails: { info: { name: 'Tech Summit' } } })
    await db.doc('events/rb-ev-ghost').set({ uid: 'rb-org-ghost', eventDetails: { info: { name: 'Orphan Fest' } } })
    await db.doc('donationCampaigns/rb-cmp').set({ uid: 'rb-org-b', title: 'Clean River' })

    ids.a1 = await reg({ event: 'rb-ev-a', org: 'rb-org-a', net: 5_000, ageMs: 100 * H })
    ids.a2 = await reg({ event: 'rb-ev-a', org: 'rb-org-a', net: 3_000, ageMs: 60 * H, extra: { manualRefund: { reversedNetPaise: 1_000, refundIds: ['m1'] } } })  // job amount 2,000
    ids.b1 = await reg({ event: 'rb-ev-b', org: 'rb-org-a', net: 4_000 })
    ids.c1 = await reg({ event: 'rb-ev-c', org: 'rb-org-b', net: 9_000 })
    ids.d1 = await donation('rb-cmp', 'rb-org-b', 700)
    // withheld — the tiles exclude them, so must the breakdown
    ids.appr = await reg({ event: 'rb-ev-a', org: 'rb-org-a', net: 6_000, extra: { approvalHold: { registrationId: 'x' } } })
    ids.integ = await reg({ event: 'rb-ev-c', org: 'rb-org-b', net: 2_500, registration: false })       // registration missing
    ids.disp = await reg({ event: 'rb-ev-c', org: 'rb-org-b', net: 1_500, extra: { disputeHolds: { d1: { amountPaise: 1_500 } } } })
    // not yet due — absent everywhere
    ids.fresh = await reg({ event: 'rb-ev-a', org: 'rb-org-a', net: 8_000, ageMs: H })
    // data issues — eligible money that must still be shown
    ids.noEvent = await reg({ event: null, org: 'rb-org-a', net: 111 })
    ids.goneEvent = await reg({ event: 'rb-ev-deleted', org: 'rb-org-a', net: 222 })
    ids.ghostOrg = await reg({ event: 'rb-ev-ghost', org: 'rb-org-ghost', net: 333 })
    ids.noOrg = await reg({ event: 'rb-ev-b', org: null, net: 444 })

    const [b, p] = [await breakdown(), await preview()]
    expect(b.status).toBe(200); expect(p.status).toBe(200)
    expectReconciled(b.body, p.body)
    expect(p.body).toMatchObject({ eligibleTransactions: 9, eligibleAmountPaise: 5_000 + 2_000 + 4_000 + 9_000 + 700 + 111 + 222 + 333 + 444 })

    const g = b.body.groups
    expect(g.map(x => [x.kind, x.entityId, x.organizerUid, x.transactions, x.amountPaise])).toEqual([
      ['unmapped', null, null, 4, 111 + 222 + 333 + 444],
      ['event', 'rb-ev-c', 'rb-org-b', 1, 9_000],
      ['event', 'rb-ev-a', 'rb-org-a', 2, 7_000],
      ['event', 'rb-ev-b', 'rb-org-a', 1, 4_000],
      ['campaign', 'rb-cmp', 'rb-org-b', 1, 700],
    ])
    expect(g.find(x => x.entityId === 'rb-ev-a')).toMatchObject({ entityName: 'City Marathon', organizerName: 'Runners Club' })
    expect(g.find(x => x.entityId === 'rb-ev-c')).toMatchObject({ entityName: 'Tech Summit', organizerName: 'Summit Co' })
    expect(g.find(x => x.kind === 'campaign')).toMatchObject({ entityName: 'Clean River' })
    expect(Object.fromEntries(g[0].rows.map(r => [r.id, r.issue]))).toEqual({
      [ids.noEvent]: 'missing_entity_reference', [ids.goneEvent]: 'event_not_found', [ids.ghostOrg]: 'organizer_not_found', [ids.noOrg]: 'missing_organizer_reference',
    })
    expect(b.body.totals).toMatchObject({ eligibleEvents: 3, eligibleCampaigns: 1, unmappedTransactions: 4 })

    const a = g.find(x => x.entityId === 'rb-ev-a')!
    expect(a.rows.map(r => r.id)).toEqual([ids.a1, ids.a2])                                     // the job's order
    expect(a.rows[1]).toMatchObject({ grossPaise: 3_300, platformFeePaise: 236, gatewayFeePaise: 64, gatewayFeeSource: 'estimate', netSettlementPaise: 3_000, refundReversalsPaise: 1_000, releasablePaise: 2_000, releaseStatus: 'pending', sourceType: 'registration' })
    expect(new Date(a.rows[0].eligibleAt!).getTime() - new Date(a.rows[0].paidAt!).getTime()).toBe(HOLD)
    expect(a.oldestPaidAt).toBe(a.rows[0].paidAt); expect(a.latestPaidAt).toBe(a.rows[1].paidAt)

    const all = g.flatMap(x => x.rows.map(r => r.id))
    for (const absent of [ids.appr, ids.integ, ids.disp, ids.fresh]) expect(all).not.toContain(absent)
    expect(b.body.withheld).toEqual(p.body.withheld)
    const json = JSON.stringify(b.body)
    expect(json).not.toMatch(/asha\.rao@example\.com|Asha Rao|donor@example\.com|ops@runners\.example/)   // no payer / contact data
  }, T)

  it('R1 · the breakdown writes nothing (wallets, ledger, releases, attempts, audit unchanged)', async () => {
    const before = await moneyState()
    await Promise.all([breakdown(), breakdown(), breakdown()])
    expect(await moneyState()).toBe(before)
  }, T)

  it('S1 · stale eligibility: a row that becomes eligible after a snapshot appears on the next read, still reconciled', async () => {
    const first = (await breakdown()).body
    ids.soon = await reg({ event: 'rb-ev-b', org: 'rb-org-a', net: 1_234, ageMs: HOLD - 4_000 })
    const still = (await breakdown()).body
    expect(still.groups.flatMap(x => x.rows.map(r => r.id))).not.toContain(ids.soon)
    expect(still.totals.eligibleAmountPaise).toBe(first.totals.eligibleAmountPaise)
    await new Promise(r => setTimeout(r, 5_000))
    const [b, p] = [(await breakdown()).body, (await preview()).body]
    expect(b.groups.find(x => x.entityId === 'rb-ev-b')!.rows.map(r => r.id)).toContain(ids.soon)
    expectReconciled(b, p)
    // the older snapshot no longer matches the tiles — exactly what the panel reports as "changed between the two reads"
    expect(first.totals.eligibleAmountPaise).not.toBe(p.eligibleAmountPaise)
    expect(new Date(b.generatedAt).getTime()).toBeGreaterThan(new Date(first.generatedAt).getTime())
  }, T)

  it('C1 · concurrent global releases while the breakdown is read: every settlement released once; the breakdown follows the release', async () => {
    const snapshot = (await breakdown()).body
    const shown = snapshot.groups.flatMap(x => x.rows.map(r => ({ id: r.id, amount: r.releasablePaise, org: r.organizerUid })))
    const walletsBefore = Object.fromEntries((await db.collection('organizerRevenueWallets').get()).docs.map(d => [d.id, d.get('availablePaise') as number]))

    const [r1, r2, mid, r3] = await Promise.all([release('RB concurrent 1'), release('RB concurrent 2'), breakdown(), release('RB concurrent 3')])
    for (const r of [r1, r2, r3]) expect(r.status).toBe(200)
    expect(mid.status).toBe(200)
    expect(mid.body.reconciliation.reconciled).toBe(true)                                       // a mid-release read still adds up

    // each shown row: exactly one release record; released at most once across the three runs
    const released = (r1.body.releasedTransactions as number) + (r2.body.releasedTransactions as number) + (r3.body.releasedTransactions as number)
    let releasedRows = 0, releasedPaise = 0
    for (const s of shown) {
      const recs = await db.collection('settlementReleases').where('transactionId', '==', s.id).get()
      const st = (await db.doc(`platformTransactions/${s.id}`).get()).get('releaseStatus')
      if (st === 'released') { expect(recs.size, s.id).toBe(1); releasedRows++; releasedPaise += s.amount } else expect(recs.size, s.id).toBe(0)
    }
    expect(releasedRows).toBe(released)
    const releasedAmount = (r1.body.releasedAmountPaise as number) + (r2.body.releasedAmountPaise as number) + (r3.body.releasedAmountPaise as number)
    expect(releasedPaise).toBe(releasedAmount)
    // the wallets moved by exactly what was released — no double credit
    const walletsAfter = Object.fromEntries((await db.collection('organizerRevenueWallets').get()).docs.map(d => [d.id, d.get('availablePaise') as number]))
    const moved = Object.keys(walletsAfter).reduce((t, k) => t + (walletsAfter[k] - (walletsBefore[k] ?? 0)), 0)
    expect(moved).toBe(releasedAmount)

    // afterwards the breakdown shows only what is still pending, and still matches the tiles
    const [b, p] = [(await breakdown()).body, (await preview()).body]
    expectReconciled(b, p)
    const after = new Set(b.groups.flatMap(x => x.rows.map(r => r.id)))
    for (const s of shown) {
      const st = (await db.doc(`platformTransactions/${s.id}`).get()).get('releaseStatus')
      expect(after.has(s.id), s.id).toBe(st === 'pending')
    }
    // a second global run releases nothing new that was already released (idempotent)
    const again = await release('RB repeat')
    expect(again.status).toBe(200)
    for (const s of shown) expect((await db.collection('settlementReleases').where('transactionId', '==', s.id).get()).size).toBeLessThanOrEqual(1)
  }, T)

  it('L1 · a large set (1,200 rows, 60 events, 15 organizers) reconciles with the tiles exactly; no row twice', async () => {
    const batchSize = 400
    let bw = db.batch(), inBatch = 0
    const flush = async () => { if (inBatch) { await bw.commit(); bw = db.batch(); inBatch = 0 } }
    const pendingByOrg: Record<string, number> = {}
    for (let o = 0; o < 15; o++) await db.doc(`users/rb-big-org-${o}`).set({ uid: `rb-big-org-${o}`, role: 'organizer', organizationName: `Big Org ${o}` })
    for (let e = 0; e < 60; e++) await db.doc(`events/rb-big-ev-${e}`).set({ uid: `rb-big-org-${e % 15}`, eventDetails: { info: { name: `Big Event ${e}` } } })
    for (let i = 0; i < 1_200; i++) {
      const e = i % 60, org = `rb-big-org-${e % 15}`, rid = `rb-big-reg-${String(i).padStart(5, '0')}`, net = 100 + ((i * 7919) % 50_000)
      bw.set(db.doc(`registrations/${rid}`), { id: rid, status: 'confirmed' }); inBatch++
      bw.set(db.doc(`platformTransactions/ptx_${rid}`), {
        id: `ptx_${rid}`, type: 'registration', category: 'event_ticket', organizerUid: org, entityId: `rb-big-ev-${e}`, entityType: 'event',
        sourceId: rid, sourceType: 'registration', grossAmountPaise: net, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, netSettlementPaise: net,
        currency: 'INR', status: 'completed', releaseStatus: 'pending', paidAt: FS.Timestamp.fromMillis(Date.now() - (49 * H + i * 1_000)),
      }); inBatch++
      pendingByOrg[org] = (pendingByOrg[org] ?? 0) + net
      if (inBatch >= batchSize) await flush()
    }
    await flush()
    for (const [org, p] of Object.entries(pendingByOrg)) await db.doc(`organizerRevenueWallets/${org}`).set({ organizerUid: org, pendingPaise: FS.FieldValue.increment(p), availablePaise: FS.FieldValue.increment(0), inTransitPaise: 0, settledPaise: 0 }, { merge: true })

    const [b, p] = [(await breakdown()).body, (await preview()).body]
    expect(b.state).toBe('exact')
    expectReconciled(b, p)
    const big = b.groups.filter(x => x.entityId?.startsWith('rb-big-ev-'))
    expect(big).toHaveLength(60)
    for (const x of big) { expect(x.transactions).toBe(20); expect(x.organizerName).toMatch(/^Big Org \d+$/) }
    const allIds = b.groups.flatMap(x => x.rows.map(r => r.id))
    expect(new Set(allIds).size).toBe(allIds.length)
    expect(allIds.length).toBe(p.eligibleTransactions)
  }, T)
})
