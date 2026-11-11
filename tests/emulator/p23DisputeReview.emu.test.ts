// P2.3 · WS4-A — dispute review acknowledgement on REAL Firestore (emulator, private namespace). The route and its one
// transaction: an eligible dispute is acknowledged (review metadata + audit row, together, once); protection, a pending /
// unapplied / refused loss and unresolved reasons are refused with nothing written; invalid reasons; idempotent and
// concurrent duplicates; Super Admin only; and NO settlement row, hold, wallet or clawback changes.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 600_000
const SUPER = 'p23d-super'

const h = vi.hoisted(() => ({ admin: 'p23d-super' as string | null, failAudit: false }))
// A6 — on demand, the staged audit write is a create() of a document that ALREADY exists, so the commit must fail
vi.mock('@/lib/admin/audit', async orig => {
  const m = await orig<typeof import('@/lib/admin/audit')>()
  const { adminDb } = await import('@/lib/firebase/admin')
  return { ...m, stageAdminAudit: ((tx: FirebaseFirestore.Transaction, params: never, id?: string) => {
    if (h.failAudit) { tx.create(adminDb.doc('adminAuditLogs/p23d_existing_blocker'), { x: 1 }); return }
    return (m.stageAdminAudit as (...a: unknown[]) => unknown)(tx, params, id)
  }) as typeof m.stageAdminAudit }
})
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'x', RAZORPAY_KEY_SECRET: 'x', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
const who = (header: string | null) => (header?.startsWith('Bearer as:') ? header.slice('Bearer as:'.length) : h.admin)
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23d-super' ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23d-super' ? u : null },
  legacyAdminClaimOnly: async (hd: string | null) => who(hd) === 'p23d-legacy',
}))

type Json = Record<string, unknown>
const FIN = ['platformTransactions', 'organizerRevenueWallets', 'walletClawbacks', 'paymentIntents', 'registrations', 'settlementRequests']

describeEmu('P2.3 · WS4-A · dispute review acknowledgement', () => {
  let db: import('firebase-admin/firestore').Firestore
  let ROUTE: { GET: (r: NextRequest, c: { params: Promise<{ disputeId: string }> }) => Promise<Response>; POST: (r: NextRequest, c: { params: Promise<{ disputeId: string }> }) => Promise<Response>; [k: string]: unknown }
  let auditIdFor: (d: string, r: string) => string
  const saved = process.env.ADMIN_UIDS
  let n = 0
  const rid = () => `p23dreq_${Date.now()}_${++n}`
  const ctx = (disputeId: string) => ({ params: Promise.resolve({ disputeId }) })
  const ack = async (disputeId: string, body: Json, auth = 'Bearer t') => {
    const r = await ROUTE.POST(new NextRequest(`http://localhost/api/admin/disputes/${disputeId}`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: auth }, body: JSON.stringify(body) }), ctx(disputeId))
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  const detail = async (disputeId: string, auth = 'Bearer t') => {
    const r = await ROUTE.GET(new NextRequest(`http://localhost/api/admin/disputes/${disputeId}`, { headers: { authorization: auth } }), ctx(disputeId))
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  const snapshot = async () => {
    const out: Record<string, string> = {}
    for (const c of FIN) for (const d of (await db.collection(c).get()).docs) out[`${c}/${d.id}`] = JSON.stringify(d.data())
    return out
  }
  const dispute = async (id: string) => (await db.doc(`paymentDisputes/${id}`).get()).data() as Json
  const audits = async (id: string) => (await db.collection('adminAuditLogs').where('entityId', '==', id).get()).docs

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    process.env.ADMIN_UIDS = SUPER
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ROUTE = await import('@/app/api/admin/disputes/[disputeId]/route') as never
    ;({ disputeAckAuditId: auditIdFor } = await import('@/lib/disputes/disputeReview'))
    const b = db.batch()
    const row = (id: string, extra: Json) => b.set(db.doc(`platformTransactions/${id}`), { organizerUid: 'p23d-org', netSettlementPaise: 900, status: 'completed', releaseStatus: 'pending', disputeHolds: {}, ...extra })
    const disp = (id: string, extra: Json) => b.set(db.doc(`paymentDisputes/${id}`), { disputeId: id, provider: 'razorpay', paymentId: `pay_${id}`, registrationId: `reg_${id}`, organizerUid: 'p23d-org', amountPaise: 1000, exposurePaise: 900, reviewOpen: true, reviewReasons: ['closed_without_outcome'], events: { payment_dispute_closed: { entityStatus: 'closed', amountPaise: 1000 } }, ...extra })
    b.set(db.doc('organizerRevenueWallets/p23d-org'), { organizerUid: 'p23d-org', availablePaise: 5000, pendingPaise: 900, inTransitPaise: 0 })
    // eligible: WON (protection removed), then a `closed` with no outcome flagged the review
    row('ptx_won', {}); disp('d_won', { status: 'won', outcome: 'won', protection: 'hold', holdActive: false, ptxId: 'ptx_won' })
    // eligible: LOST, loss applied (row reversed as 'disputed', a dispute clawback recorded), then `closed`
    row('ptx_lost', { status: 'disputed' }); disp('d_lost', { status: 'lost', outcome: 'lost', protection: 'reservation', holdActive: false, lossApplied: true, loss: { reversed: true, debitedPaise: 400, insolvent: true, rowStatus: 'disputed' }, ptxId: 'ptx_lost' })
    b.set(db.doc('walletClawbacks/clawback_ptx_lost'), { organizerUid: 'p23d-org', status: 'open', reason: 'dispute', outstandingAmountPaise: 500 })
    // refused: protection active (record) ; hold still on the row ; loss pending ; loss refused ; contradictory ; still open
    row('ptx_prot', { releaseStatus: 'released' }); disp('d_prot', { status: 'won', protection: 'reservation', holdActive: true, ptxId: 'ptx_prot' })
    row('ptx_rowhold', { disputeHolds: { d_rowhold: { amountPaise: 1000, exposurePaise: 900 } } }); disp('d_rowhold', { status: 'won', protection: 'hold', holdActive: false, ptxId: 'ptx_rowhold' })
    row('ptx_pend', { disputeHolds: { d_pend: { amountPaise: 1000 } } }); disp('d_pend', { status: 'lost', protection: 'hold', holdActive: true, lossApplied: false, ptxId: 'ptx_pend' })
    row('ptx_refused', {}); disp('d_refused', { status: 'lost', protection: 'hold', holdActive: false, lossApplied: false, lossError: 'REVERSAL_BUCKET_UNKNOWN:ptx_refused:x', reviewReasons: ['loss_reversal_refused'], ptxId: 'ptx_refused' })
    row('ptx_contra', { status: 'disputed' }); disp('d_contra', { status: 'lost', protection: 'hold', holdActive: false, lossApplied: true, reviewReasons: ['won_after_lost'], ptxId: 'ptx_contra' })
    row('ptx_open', { disputeHolds: { d_open: { amountPaise: 1000 } } }); disp('d_open', { status: 'review', protection: 'hold', holdActive: true, reviewReasons: ['closed_without_outcome'], ptxId: 'ptx_open' })
    await b.commit()
  }, T)
  afterAll(() => { process.env.ADMIN_UIDS = saved })
  beforeEach(() => { h.admin = SUPER; process.env.ADMIN_UIDS = SUPER })

  it('A1 · an eligible (won) dispute: review metadata + audit row written together; nothing financial changes', async () => {
    const before = await snapshot(), d0 = await dispute('d_won')
    const det = await detail('d_won')
    expect(det.status).toBe(200); expect(det.cache).toBe('no-store')
    expect(det.body.dispute).toMatchObject({ disputeId: 'd_won', status: 'won', holdActive: false, acknowledgement: { eligible: true, blockers: [] } })
    expect(JSON.stringify(det.body)).not.toMatch(/attendee|payer|email|phone/i)
    const req = rid()
    const r = await ack('d_won', { action: 'acknowledge', reason: '  Closed event after the win — evidence only.  ', requestId: req })
    expect(r.status).toBe(200); expect(r.cache).toBe('no-store')
    expect(r.body).toMatchObject({ ok: true, replayed: false, acknowledgedReasons: ['closed_without_outcome'] })
    const d1 = await dispute('d_won')
    expect(d1).toMatchObject({ reviewOpen: false, reviewAcknowledgement: expect.objectContaining({ by: SUPER, reason: 'Closed event after the win — evidence only.', requestId: req }) })
    // ONLY review metadata changed
    for (const k of ['status', 'outcome', 'protection', 'holdActive', 'reviewReasons', 'events', 'exposurePaise', 'ptxId']) expect(d1[k], k).toEqual(d0[k])
    expect(Object.keys(d1).filter(k => !(k in d0)).sort()).toEqual(['reviewAcknowledgement', 'reviewAcknowledgements', 'updatedAt'].filter(k => !(k in d0)).sort())
    const a = await db.doc(`adminAuditLogs/${auditIdFor('d_won', req)}`).get()
    expect(a.data()).toMatchObject({ adminUid: SUPER, action: 'dispute.review_acknowledged', entityType: 'dispute', entityId: 'd_won', reason: 'Closed event after the win — evidence only.', metadata: expect.objectContaining({ requestId: req, metadataOnly: true }) })
    expect(await snapshot()).toEqual(before)
    // the detail now reports it as not in review
    expect((await detail('d_won')).body.dispute).toMatchObject({ reviewOpen: false, acknowledgement: { eligible: false } })
  }, T)

  it('A2 · a LOST dispute whose loss is applied: acknowledged; the clawback, wallet and reversed row are untouched', async () => {
    const before = await snapshot()
    const det = (await detail('d_lost')).body.dispute as Json
    expect(det).toMatchObject({ lossApplied: true, organizerDebitedPaise: 400, clawback: { id: 'clawback_ptx_lost', exists: true, status: 'open', reason: 'dispute', outstandingPaise: 500 }, acknowledgement: { eligible: true } })
    expect((await ack('d_lost', { action: 'acknowledge', reason: 'Loss applied; closed is evidence only.', requestId: rid() })).status).toBe(200)
    expect(await snapshot()).toEqual(before)
    expect(await dispute('d_lost')).toMatchObject({ status: 'lost', lossApplied: true, reviewOpen: false })
  }, T)

  it('A3 · refused — protection active, a hold on the row, a pending / unapplied / refused loss, contradictory, not final — nothing written', async () => {
    const before = await snapshot()
    const cases: Array<[string, string]> = [
      ['d_prot', 'protection_active'], ['d_rowhold', 'hold_on_settlement_row'], ['d_pend', 'loss_not_applied'], ['d_pend', 'protection_active'],
      ['d_refused', 'loss_reversal_refused'], ['d_refused', 'unresolved_reason:loss_reversal_refused'], ['d_contra', 'unresolved_reason:won_after_lost'], ['d_open', 'outcome_not_final'],
    ]
    for (const [id, code] of cases) {
      const d0 = await dispute(id)
      const r = await ack(id, { action: 'acknowledge', reason: 'Trying to acknowledge.', requestId: rid() })
      expect(r.status, `${id} ${code}`).toBe(409)
      expect(r.body.code).toBe('NOT_ACKNOWLEDGEABLE')
      expect((r.body.blockers as Array<{ code: string }>).map(b => b.code), id).toContain(code)
      expect(await dispute(id), id).toEqual(d0)
      expect(await audits(id), id).toHaveLength(0)
      expect(((await detail(id)).body.dispute as Json).acknowledgement).toMatchObject({ eligible: false })
    }
    expect(await snapshot()).toEqual(before)
    // already acknowledged → not in review
    expect((await ack('d_won', { action: 'acknowledge', reason: 'Again.', requestId: rid() })).body).toMatchObject({ code: 'NOT_ACKNOWLEDGEABLE', blockers: [{ code: 'not_in_review' }] })
    expect(await ack('nope', { action: 'acknowledge', reason: 'Missing.', requestId: rid() })).toMatchObject({ status: 404 })
  }, T)

  it('A4 · invalid input: reason 3–500, requestId, action — 400, nothing written', async () => {
    const d0 = await dispute('d_prot')
    for (const reason of [undefined, '', ' ab ', 'x'.repeat(501)]) expect(await ack('d_prot', { action: 'acknowledge', reason, requestId: rid() }), String(reason)).toMatchObject({ status: 400, body: { field: 'reason' } })
    expect(await ack('d_prot', { action: 'acknowledge', reason: 'Valid reason.', requestId: 'short' })).toMatchObject({ status: 400, body: { field: 'requestId' } })
    for (const action of ['release', 'apply_loss', undefined]) expect(await ack('d_prot', { action, reason: 'Valid reason.', requestId: rid() }), String(action)).toMatchObject({ status: 400, body: { field: 'action' } })
    expect(await dispute('d_prot')).toEqual(d0)
  }, T)

  it('A5 · idempotent: a replay, and two CONCURRENT identical requests, commit ONE acknowledgement and ONE audit row', async () => {
    // a fresh eligible dispute
    await db.doc('platformTransactions/ptx_won2').set({ organizerUid: 'p23d-org', netSettlementPaise: 900, status: 'completed', releaseStatus: 'pending', disputeHolds: {} })
    await db.doc('paymentDisputes/d_won2').set({ disputeId: 'd_won2', status: 'won', outcome: 'won', protection: 'hold', holdActive: false, ptxId: 'ptx_won2', reviewOpen: true, reviewReasons: ['closed_without_outcome'] })
    const req = rid(), body = { action: 'acknowledge', reason: 'Concurrent duplicate.', requestId: req }
    const [x, y] = await Promise.all([ack('d_won2', body), ack('d_won2', body)])
    expect([x.status, y.status]).toEqual([200, 200])
    expect([x.body.replayed, y.body.replayed].sort()).toEqual([false, true])
    const z = await ack('d_won2', body)
    expect(z.body).toMatchObject({ ok: true, replayed: true, acknowledgedReasons: ['closed_without_outcome'] })
    expect(await audits('d_won2')).toHaveLength(1)
    expect((await dispute('d_won2')).reviewAcknowledgements).toHaveLength(1)
    // the same requestId for ANOTHER dispute is a separate request (the key is dispute + request)
    expect((await ack('d_prot', body)).body).toMatchObject({ code: 'NOT_ACKNOWLEDGEABLE' })
  }, T)

  it('A6 · atomic: when the audit row cannot be created, the review metadata is NOT written either', async () => {
    await db.doc('platformTransactions/ptx_won3').set({ organizerUid: 'p23d-org', netSettlementPaise: 900, status: 'completed', releaseStatus: 'pending', disputeHolds: {} })
    await db.doc('paymentDisputes/d_won3').set({ disputeId: 'd_won3', status: 'won', outcome: 'won', protection: 'hold', holdActive: false, ptxId: 'ptx_won3', reviewOpen: true, reviewReasons: ['closed_without_outcome'] })
    const req = rid()
    // a row already at the deterministic audit id, written for something else → the request is refused, nothing written
    await db.doc(`adminAuditLogs/${auditIdFor('d_won3', req)}`).set({ action: 'finance.export', entityId: 'other' })
    expect(await ack('d_won3', { action: 'acknowledge', reason: 'Audit id taken.', requestId: req })).toMatchObject({ status: 409, body: { code: 'REQUEST_ID_REUSED' } })
    expect(await dispute('d_won3')).toMatchObject({ reviewOpen: true })
    expect((await dispute('d_won3')).reviewAcknowledgement).toBeUndefined()
    // the audit row's create() fails at commit → the WHOLE transaction rolls back: no review metadata either
    await db.doc('adminAuditLogs/p23d_existing_blocker').set({ blocker: true })
    const req2 = rid()
    h.failAudit = true
    try {
      const r = await ack('d_won3', { action: 'acknowledge', reason: 'Must roll back.', requestId: req2 })
      expect(r.status).toBe(500)
    } finally { h.failAudit = false }
    expect(await dispute('d_won3')).toMatchObject({ reviewOpen: true })
    expect((await dispute('d_won3')).reviewAcknowledgement).toBeUndefined()
    expect((await db.doc('adminAuditLogs/p23d_existing_blocker').get()).data()).toEqual({ blocker: true })
    // and with the audit working again, the same dispute is acknowledged normally
    expect((await ack('d_won3', { action: 'acknowledge', reason: 'Now it commits.', requestId: rid() })).status).toBe(200)
    expect(await dispute('d_won3')).toMatchObject({ reviewOpen: false })
  }, T)

  it('A7 · Super Admin only (GET and POST); no other method', async () => {
    for (const auth of ['Bearer as:p23d-nobody', 'Bearer as:p23d-legacy']) {
      expect((await detail('d_prot', auth)).status).toBe(403)
      expect((await ack('d_prot', { action: 'acknowledge', reason: 'Not allowed.', requestId: rid() }, auth)).status).toBe(403)
    }
    expect((await detail('d_prot', 'Bearer as:p23d-legacy')).body.code).toBe('SUPER_ADMIN_REQUIRED')
    for (const m of ['PUT', 'PATCH', 'DELETE']) expect(ROUTE[m]).toBeUndefined()
  }, T)
})
