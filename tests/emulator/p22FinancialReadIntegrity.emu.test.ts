// P2.2 A+B on REAL Firestore (emulator, private namespace):
//   A · G6 clawback dates in the query + cursor pages (inclusive UTC-day boundaries, nothing lost after the limit)
//       G7 payout-profile cursor pages + exact total + batched user reads (missing users fall back)
//       G8 organizer settlements beyond 100, cursor isolation between workspaces
//       G9 the financial guard on the three reads (Super Admin 200, non-admin 403, legacy claim 403 SUPER_ADMIN_REQUIRED)
//   B · G3 by-design refunds through the REAL refund writers (duplicate-payment, pre-settlement, after-full)
//       G5 a gateway-partial refund AFTER a REAL release: the evidence sweep confirms the release (was inconsistent);
//          ambiguous evidence stays open (unverifiable); a genuinely wrong release amount is still inconsistent
// Fixtures are synthetic. Nothing here moves money outside the emulator.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000

const h = vi.hoisted(() => ({ admin: 'p22-super' as string | null, legacy: false, who: '' }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => h.admin, resolveSuperAdminUid: async () => h.admin, legacyAdminClaimOnly: async () => h.legacy,
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))

type Json = Record<string, unknown>
const get = (url: string) => new NextRequest(`http://localhost${url}`, { headers: { authorization: 'Bearer t' } })
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Json })

describeEmu('P2.2 · read integrity, pagination, authorization, reconciliation precision', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  const route = async <M>(p: string) => (await import(p)) as M
  type G = { GET: (r: NextRequest) => Promise<Response> }

  async function writeAll(docs: Array<[string, Json]>) {
    for (let i = 0; i < docs.length; i += 400) { const b = db.batch(); for (const [p, d] of docs.slice(i, i + 400)) b.set(db.doc(p), d); await b.commit() }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (collection-wide reads)')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
  }, T)
  beforeEach(() => { h.admin = 'p22-super'; h.legacy = false; h.who = '' })

  it('G6 · clawback dates are applied IN THE QUERY: every in-range clawback across pages, inclusive boundaries, none outside — nothing lost after the limit', async () => {
    const org = `p22-org-claw-${P}`
    const t = (iso: string) => FS.Timestamp.fromDate(new Date(iso))
    const docs: Array<[string, Json]> = []
    const add = (id: string, at: string, status = 'open') => docs.push([`walletClawbacks/${id}`, { clawbackId: id, organizerUid: org, sourceType: 'registration', sourceId: id, transactionId: id,
      reversalAmountPaise: 1_000, recoveredAmountPaise: 0, outstandingAmountPaise: 1_000, status, reason: 'refund', createdAt: t(at), updatedAt: t(at) }])
    // 210 inside 2026-10-10 (UTC), the two exact boundary instants, and NEWER rows outside that used to fill the 100-row limit
    for (let i = 0; i < 210; i++) add(`p22c_in_${String(i).padStart(3, '0')}`, new Date(Date.UTC(2026, 9, 10, 0, 1) + i * 60_000).toISOString(), i % 7 === 0 ? 'recovered' : 'open')
    add('p22c_edge_start', '2026-10-10T00:00:00.000Z'); add('p22c_edge_end', '2026-10-10T23:59:59.999Z')
    for (let i = 0; i < 120; i++) add(`p22c_after_${i}`, new Date(Date.UTC(2026, 9, 11, 0, 0) + i * 1_000).toISOString())
    for (let i = 0; i < 5; i++) add(`p22c_before_${i}`, new Date(Date.UTC(2026, 9, 9, 23, 59, 59, 999) - i).toISOString())
    await writeAll(docs)
    const { GET } = await route<G>('@/app/api/admin/clawbacks/route')
    const walk = async (qs: string, limit: number) => {
      const ids: string[] = []; let cursor: string | null = null, pages = 0
      do {
        const r = await json(await GET(get(`/api/admin/clawbacks?organizer=${org}&${qs}&limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`)))
        expect(r.status).toBe(200)
        ids.push(...(r.body.clawbacks as Array<{ clawbackId: string }>).map(c => c.clawbackId)); cursor = r.body.nextCursor as string | null
        if (++pages > 40) throw new Error('runaway')
      } while (cursor)
      return { ids, pages }
    }
    const w = await walk('startDate=2026-10-10&endDate=2026-10-10', 100)
    expect(w.ids.length).toBe(212); expect(new Set(w.ids).size).toBe(212); expect(w.pages).toBe(3)
    expect(w.ids).toEqual(expect.arrayContaining(['p22c_edge_start', 'p22c_edge_end']))
    expect(w.ids.some(id => id.startsWith('p22c_after_') || id.startsWith('p22c_before_'))).toBe(false)
    expect(w.ids[0]).toBe('p22c_edge_end'); expect(w.ids.at(-1)).toBe('p22c_edge_start')                         // newest first
    // the old behaviour (limit, THEN filter) would have returned 0 here: the 100 newest rows are all after the range
    const first = await json(await GET(get(`/api/admin/clawbacks?organizer=${org}&startDate=2026-10-10&endDate=2026-10-10`)))
    expect((first.body.clawbacks as unknown[]).length).toBe(100)
    // status + dates together (index (organizerUid, status, createdAt↓))
    const rec = await walk('status=recovered&startDate=2026-10-10&endDate=2026-10-10', 7)
    expect(rec.ids.length).toBe(30); expect(new Set(rec.ids).size).toBe(30)
    // only a lower bound / only an upper bound
    expect((await walk('startDate=2026-10-11', 100)).ids.length).toBe(120)
    expect((await walk('endDate=2026-10-09', 100)).ids.length).toBe(5)
    // invalid input is named
    for (const qs of ['startDate=10-10-2026', 'endDate=2026-13-45', 'startDate=2026-10-11&endDate=2026-10-10', 'limit=0', 'limit=201', 'cursor=..%2Fx', 'cursor=no_such_clawback']) {
      expect((await GET(get(`/api/admin/clawbacks?organizer=${org}&${qs}`))).status, qs).toBe(400)
    }
  }, T)

  it('G7 · payout profiles: cursor pages cover every profile once, exact total, batched user reads with a fallback, masking kept', async () => {
    const docs: Array<[string, Json]> = []
    const base = Date.UTC(2026, 8, 1)
    for (let i = 0; i < 45; i++) {
      const uid = `p22pp_${String(i).padStart(2, '0')}`
      docs.push([`organizerPayoutProfiles/${uid}`, { uid, accountHolderName: `Holder ${i}`, payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: `12345678${String(1000 + i)}`,
        ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: i % 3 === 0, createdAt: FS.Timestamp.fromMillis(base + i * 60_000), updatedAt: FS.Timestamp.fromMillis(base + i * 60_000) }])
      if (i % 9 !== 4) docs.push([`users/${uid}`, { name: `Organizer ${i}`, email: `o${i}@example.test` }])               // 5 profiles have NO user document
    }
    await writeAll(docs)
    const { GET } = await route<G>('@/app/api/admin/payout-profiles/route')
    const walk = async (status: string) => {
      const ids: string[] = []; let cursor: string | null = null, page = 1, total = -1
      for (;;) {
        const r = await json(await GET(get(`/api/admin/payout-profiles?status=${status}&pageSize=20&page=${page}${cursor ? `&cursor=${cursor}` : ''}`)))
        expect(r.status).toBe(200)
        total = r.body.total as number
        ids.push(...(r.body.profiles as Array<{ uid: string }>).map(p => p.uid))
        cursor = r.body.nextCursor as string | null
        if (!cursor) break
        if (++page > 20) throw new Error('runaway')
      }
      return { ids, total }
    }
    const all = await walk('all')
    const mine = all.ids.filter(id => id.startsWith('p22pp_'))
    expect(mine.length).toBe(45); expect(new Set(all.ids).size).toBe(all.ids.length); expect(all.total).toBe(all.ids.length)
    expect(mine[0]).toBe('p22pp_44')                                                                                 // newest first
    const verified = await walk('verified')
    expect(verified.ids.filter(id => id.startsWith('p22pp_')).length).toBe(15); expect(verified.total).toBe(verified.ids.length)
    const p1 = await json(await GET(get('/api/admin/payout-profiles?status=all&pageSize=50')))
    const profiles = p1.body.profiles as Array<{ uid: string; organizerName: string; organizerEmail: string; accountNumberMasked: string; panNumberMasked: string }>
    const missing = profiles.find(p => p.uid === 'p22pp_04')!, present = profiles.find(p => p.uid === 'p22pp_05')!
    expect(missing).toMatchObject({ organizerName: 'p22pp_04', organizerEmail: '' })                                // no user doc → the uid
    expect(present).toMatchObject({ organizerName: 'Organizer 5', organizerEmail: 'o5@example.test', accountNumberMasked: '•••• 1005', panNumberMasked: 'ABCDE****F' })
    expect(JSON.stringify(p1.body)).not.toContain('123456781005')
    expect((await GET(get('/api/admin/payout-profiles?page=2'))).status).toBe(400)                                // a later page needs its cursor
    expect((await GET(get('/api/admin/payout-profiles?cursor=no_such_profile'))).status).toBe(400)
  }, T)

  it('G8 · organizer settlements: older requests beyond 100 are reachable; a cursor never crosses workspaces', async () => {
    const A = `p22-org-a-${P}`, B = `p22-org-b-${P}`
    for (const u of [A, B]) await db.doc(`users/${u}`).set({ uid: u, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    const docs: Array<[string, Json]> = []
    const base = Date.UTC(2026, 5, 1)
    for (let i = 0; i < 130; i++) docs.push([`settlementRequests/p22s_a_${String(i).padStart(3, '0')}`, { organizerUid: A, amountPaise: 1_000 + i, status: i < 129 ? 'paid' : 'pending', requestedAt: FS.Timestamp.fromMillis(base + i * 3_600_000) }])
    for (let i = 0; i < 3; i++) docs.push([`settlementRequests/p22s_b_${i}`, { organizerUid: B, amountPaise: 500, status: 'paid', requestedAt: FS.Timestamp.fromMillis(base + i * 3_600_000) }])
    await writeAll(docs)
    const { GET } = await route<G>('@/app/api/organizer/settlements/route')
    h.who = A
    const p1 = await json(await GET(get('/api/organizer/settlements')))
    expect(p1.status).toBe(200)
    const r1 = p1.body.requests as Array<{ id: string; status: string }>
    expect(r1.length).toBe(100); expect(r1[0]).toMatchObject({ id: 'p22s_a_129', status: 'pending' })              // newest first, the open request on page 1
    expect(typeof p1.body.nextCursor).toBe('string')
    const p2 = await json(await GET(get(`/api/organizer/settlements?cursor=${p1.body.nextCursor}`)))
    const r2 = p2.body.requests as Array<{ id: string }>
    expect(r2.length).toBe(30); expect(p2.body.nextCursor).toBeNull()
    const all = [...r1, ...r2].map(r => r.id)
    expect(new Set(all).size).toBe(130); expect(all.every(id => id.startsWith('p22s_a_'))).toBe(true); expect(all.at(-1)).toBe('p22s_a_000')
    // isolation: B cannot position its read with A's request, and sees only its own
    h.who = B
    expect((await GET(get(`/api/organizer/settlements?cursor=${p1.body.nextCursor}`))).status).toBe(400)
    const b = await json(await GET(get('/api/organizer/settlements')))
    expect((b.body.requests as Array<{ id: string }>).map(r => r.id).sort()).toEqual(['p22s_b_0', 'p22s_b_1', 'p22s_b_2'])
    for (const qs of ['limit=0', 'limit=101', 'cursor=a/b']) expect((await GET(get(`/api/organizer/settlements?${qs}`))).status, qs).toBe(400)
    h.who = ''
    expect((await GET(get('/api/organizer/settlements'))).status).toBeGreaterThanOrEqual(401)
  }, T)

  it('G9 · the three finance reads: Super Admin 200; non-admin 403 Forbidden; legacy-claim-only 403 SUPER_ADMIN_REQUIRED', async () => {
    const routes: Array<[string, string]> = [['@/app/api/admin/settlements/route', '/api/admin/settlements'], ['@/app/api/admin/finance/release-preview/route', '/api/admin/finance/release-preview'], ['@/app/api/admin/payout-profiles/route', '/api/admin/payout-profiles']]
    for (const [mod, url] of routes) {
      const { GET } = await route<G>(mod)
      h.admin = 'p22-super'; h.legacy = false
      expect((await GET(get(url))).status, url).toBe(200)
      h.admin = null
      const r = await json(await GET(get(url)))
      expect(r.status, url).toBe(403); expect(r.body.error).toBe('Forbidden')
      h.legacy = true
      const l = await json(await GET(get(url)))
      expect(l.status, url).toBe(403); expect(l.body.code).toBe('SUPER_ADMIN_REQUIRED')
    }
  }, T)

  // ─── B · real refund / release engine ─────────────────────────────────────────────────────────────────────────
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let regRefunds: typeof import('@/lib/refunds/registrationRefunds')
  let regRecon: typeof import('@/lib/reconciliation/registrationRefunds')
  let n = 0
  async function payment(uid: string, net: number) {
    const id = `p22r-${P}-${++n}`
    await db.doc(`registrations/${id}`).set({ organizerUid: uid, eventSlug: 'e', status: 'confirmed', paymentStatus: 'paid', amount: net })
    await credit({
      id: `ptx_${id}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: 'e', entityType: 'event', sourceId: id, sourceType: 'registration',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: net, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, netSettlementPaise: net,
      feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: `pay_${id}`, gatewayOrderId: `order_${id}`,
    } as never, { organizerUid: uid, grossAmountPaise: net, feesTotalPaise: 0, netSettlementPaise: net } as never)
    await db.doc(`paymentIntents/order_${id}`).set({ orderId: `order_${id}`, amount: net, registrationId: id, paymentId: `pay_${id}`, currency: 'INR', status: 'paid', organizerUid: uid })
    await db.doc(`registrations/${id}`).set({ paymentStatus: 'paid', organizerUid: uid, eventSlug: 'e', amount: net })
    return { id, ptxId: `ptx_${id}`, orderId: `order_${id}`, paymentId: `pay_${id}` }
  }
  const record = (p: { id: string | null; orderId: string; paymentId: string }, refundId: string, amount: number, extra: Json = {}) =>
    regRefunds.ensureRegistrationRefundRecord({ razorpayRefundId: refundId, gatewayPaymentId: p.paymentId, gatewayOrderId: p.orderId, amountPaise: amount,
      origin: 'webhook', initiatedBy: 'webhook', reason: 'gateway_refund_processed', registrationId: p.id, eventSlug: 'e', organizerUid: null, ...extra } as never)
  const age = (path: string, days: number) => db.doc(path).update({ createdAt: new Date(Date.now() - days * DAY) })
  const verdict = async (orderId: string) => regRecon.evaluateRegistrationRefunds(await regRecon.readRegistrationRefundFacts(orderId))

  it('G3 · by-design refunds through the REAL writers: duplicate-payment and pre-settlement EXCLUDED, after-full UNVERIFIABLE — none is refundNotCounted', async () => {
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    regRefunds = await import('@/lib/refunds/registrationRefunds')
    regRecon = await import('@/lib/reconciliation/registrationRefunds')
    const uid = `p22-org-r-${P}`
    // a refund of ANOTHER captured payment on this order — exactly what the webhook records (RD-FIN-02 · B6)
    const a = await payment(uid, 10_000)
    const dup = `rfnd_p22dup${P}`
    await record({ id: a.id, orderId: a.orderId, paymentId: `pay_other_${P}` }, dup, 10_000, { status: 'processed', metadata: { duplicatePaymentRefund: true } })
    await age(`registrationRefunds/${dup}`, 3)
    expect(await verdict(a.orderId)).toEqual({ mismatches: [], unverifiable: [], excluded: [{ refundId: dup, reason: 'duplicate_payment_refund' }] })
    // a refund processed BEFORE settlement: stamped on the intent by the real writer; the record is unlinked
    const preOrder = `order_p22pre_${P}`
    await db.doc(`paymentIntents/${preOrder}`).set({ orderId: preOrder, amount: 5_000, currency: 'INR', status: 'created', organizerUid: uid })
    const pre = `rfnd_p22pre${P}`
    expect(await (await import('@/lib/payments/preSettlementRefund')).recordPreSettlementRefund({ orderId: preOrder, refundId: pre, paymentId: `pay_p22pre_${P}`, amountPaise: 5_000, currency: 'INR', status: 'processed' })).not.toBe('unusable')
    await record({ id: null, orderId: preOrder, paymentId: `pay_p22pre_${P}` }, pre, 5_000)
    await age(`registrationRefunds/${pre}`, 3)
    const pv = await verdict(preOrder)
    expect(pv.mismatches).toEqual([]); expect(pv.excluded).toEqual([{ refundId: pre, reason: 'pre_settlement_refund' }])
    // a refund AFTER a full refund: recorded, deliberately not counted (reviewReasons refund_after_full)
    const c = await payment(uid, 6_000)
    const full = `rfnd_p22full${P}`, late = `rfnd_p22late${P}`
    await record(c, full, 6_000)
    expect(await regRefunds.accumulatePaymentRefund(c.orderId, full, 6_000)).toMatchObject({ kind: 'full' })
    await record(c, late, 500)
    expect(await regRefunds.accumulatePaymentRefund(c.orderId, late, 500)).toMatchObject({ kind: 'already_full' })
    expect((await db.doc(`registrationRefunds/${late}`).get()).get('reviewReasons')).toContain('refund_after_full')
    await age(`registrationRefunds/${late}`, 3)
    const cv = await verdict(c.orderId)
    expect(cv.mismatches.map(m => m.field)).not.toContain(`refundNotCounted:${late}`)
    expect(cv.unverifiable).toEqual(expect.arrayContaining([expect.objectContaining({ check: `refund:${late}`, reason: 'not_counted_by_design:refund_after_full' })]))
    // the legitimate findings of that payment remain (its full refund was never reversed on the ledger)
    expect(cv.mismatches.map(m => m.field)).toEqual(expect.arrayContaining(['missingLedgerReversal', 'registrationNotRefunded']))
  }, T)

  it('G5 · a PLANNED partial refund AFTER a REAL release: the sweep confirms the release (was inconsistent); ambiguous evidence stays open; a wrong amount is still inconsistent; an unplanned (held) one is unchanged', async () => {
    const release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    const sweep = await import('@/lib/settlements/releaseAttempts')
    const store = await import('@/lib/refunds/refundOperationStore')
    const uid = `p22-org-rel-${P}`
    const mk = async (net: number) => { const p = await payment(uid, net); await db.doc(`platformTransactions/${p.ptxId}`).update({ paidAt: new Date(Date.now() - 40 * DAY) }); return p }
    const ps = { ok: await mk(10_000), amb: await mk(8_000), bad: await mk(9_000), held: await mk(7_000) }
    await release({ limit: 500 })
    for (const p of Object.values(ps)) expect((await db.doc(`platformTransactions/${p.ptxId}`).get()).get('releaseStatus')).toBe('released')
    /** the protected refund route's own sequence (claim → gateway attempt → initiated → recorded), then the gateway confirms */
    const planned = async (p: Awaited<ReturnType<typeof payment>>, amount: number, rid: string) => {
      const c = await store.claimRefundOperation({ registrationId: p.id, orderId: p.orderId, paymentId: p.paymentId, callerUid: 'p22-admin', requestedPaise: amount, operationKey: null })
      if (!c.ok || !('operation' in c)) throw new Error(`claim failed: ${JSON.stringify(c)}`)
      const opId = c.operation.operationId
      await store.markGatewayAttempt({ orderId: p.orderId, operationId: opId })
      await store.markOperationInitiated({ orderId: p.orderId, registrationId: p.id, operationId: opId, refundId: rid })
      await record(p, rid, amount, { origin: 'organizer', initiatedBy: 'p22-admin', reason: 'organizer refund', metadata: { refundOperationId: opId, refundKind: 'partial', gatewayStatus: 'pending' } })
      expect(await regRefunds.accumulatePaymentRefund(p.orderId, rid, amount, { noteOperationId: opId })).toMatchObject({ kind: 'partial', planned: true })   // released: the claim places no hold, so none is lifted
    }
    const open = (ptxId: string) => db.doc(`settlementReleaseAttempts/${ptxId}`).set({ status: 'open', attempts: 1, lastCode: 'INSUFFICIENT', firstAttemptAt: new Date(), lastAttemptAt: new Date() })
    // 1 · confirmed: the refund came AFTER the release; the row is clean (hold lifted), its current amount is lower
    const okRid = `rfnd_p22ok${P}`
    await planned(ps.ok, 2_500, okRid)
    const okRow = (await db.doc(`platformTransactions/${ps.ok.ptxId}`).get()).data()!
    expect(okRow.releaseHold).toBeUndefined(); expect(okRow.gatewayPartialRefund).toMatchObject({ refundIds: [okRid], reversedNetPaise: 2_500 })
    await open(ps.ok.ptxId)
    expect(await sweep.resolveConfirmedReleaseEvidence(ps.ok.ptxId)).toBe('resolved')
    expect((await db.doc(`settlementReleaseAttempts/${ps.ok.ptxId}`).get()).data()).toMatchObject({ status: 'resolved', resolution: 'confirmed_release_before_later_refund' })
    // 2 · ambiguous: the reversal row's commit time is unreadable → left OPEN, reported unverifiable (never a guess)
    const ambRid = `rfnd_p22amb${P}`
    await planned(ps.amb, 1_000, ambRid)
    await db.doc(`platformTransactions/ptx_${ps.amb.id}_partial_${ambRid}`).update({ createdAt: FS.FieldValue.delete() })
    await open(ps.amb.ptxId)
    expect(await sweep.resolveConfirmedReleaseEvidence(ps.amb.ptxId)).toBe('release_amount_unverifiable')
    expect((await db.doc(`settlementReleaseAttempts/${ps.amb.ptxId}`).get()).get('status')).toBe('open')
    // 3 · genuine mismatch: a release amount that is neither the current nor the release-time amount
    await planned(ps.bad, 3_000, `rfnd_p22bad${P}`)
    const rel = (await db.collection('settlementReleases').where('transactionId', '==', ps.bad.ptxId).get()).docs[0]
    await rel.ref.update({ amountPaise: 8_500 })
    await open(ps.bad.ptxId)
    expect(await sweep.resolveConfirmedReleaseEvidence(ps.bad.ptxId)).toBe('inconsistent_release_amount')
    // 4 · unchanged: an UNPLANNED partial of released money keeps its review hold — the sweep reports row_held, as before
    const heldRid = `rfnd_p22held${P}`
    await record(ps.held, heldRid, 1_500)
    expect(await regRefunds.accumulatePaymentRefund(ps.held.orderId, heldRid, 1_500)).toMatchObject({ kind: 'partial', settlementAlreadyReleased: true })
    await open(ps.held.ptxId)
    expect(await sweep.resolveConfirmedReleaseEvidence(ps.held.ptxId)).toBe('row_held')
  }, T)
})
