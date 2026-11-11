// P2.3 · WS1 + WS2 on REAL Firestore (emulator, private namespace). WS1: live queue counts, listings paged PAST 50
// with no duplicate or gap, filters, allowlisted fields, Super Admin only, GET only, nothing written. WS2: case open
// (only for an exception its source reports NOW), idempotent replay, REQUEST_ID_REUSED, transitions, assignment to a
// configured Super Admin only, notes, evidence, dismissal reason validation, reopen, the staged audit row (deterministic
// id), DERIVED resolution following the source record — and that no financial record is ever changed by a case.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 600_000
const SUPER = 'p23-super', SUPER2 = 'p23-super2'

const h = vi.hoisted(() => ({ admin: 'p23-super' as string | null, failPresence: false }))
// a source read that FAILS (for the 'unknown' resolution) — everything else is the real module
vi.mock('@/lib/finance/exceptions/inboxReads', async orig => {
  const m = await orig<typeof import('@/lib/finance/exceptions/inboxReads')>()
  return { ...m, readListingPresence: async (...a: Parameters<typeof m.readListingPresence>) => { if (h.failPresence) throw new Error('simulated source read failure'); return m.readListingPresence(...a) } }
})
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_p23', RAZORPAY_KEY_SECRET: 'p23',
  razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }),
}))
const who = (header: string | null) => (header?.startsWith('Bearer as:') ? header.slice('Bearer as:'.length) : h.admin)
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return u && ['p23-super', 'p23-super2'].includes(u) ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return u && ['p23-super', 'p23-super2'].includes(u) ? u : null },
  legacyAdminClaimOnly: async (hd: string | null) => who(hd) === 'p23-legacy',
}))

type Json = Record<string, unknown>
type CaseJ = { caseId: string; status: string; assignee: string | null; notes: Json[]; evidence: Json[]; history: Array<{ action: string; from: string | null; to: string | null }>; dismissal: Json | null; version: number; lastObservedOpen: boolean | null; resolution?: string }
const FIN = ['paymentDisputes', 'paymentReconciliationCases', 'refundLedgerReconciliation', 'refundHoldClosureReconciliation', 'registrationFinancialReconciliation', 'platformTransactions', 'settlementRequests', 'organizerWallets', 'walletTransactions', 'failedRefunds']

describeEmu('P2.3 · Financial Exception Inbox + case tracking', () => {
  let db: import('firebase-admin/firestore').Firestore
  let RECON: { GET: (r: NextRequest) => Promise<Response>; [k: string]: unknown }
  let CASES: { GET: (r: NextRequest) => Promise<Response>; POST: (r: NextRequest) => Promise<Response>; [k: string]: unknown }
  let auditIdFor: (c: string, r: string) => string
  const saved = process.env.ADMIN_UIDS
  let n = 0
  const rid = () => `p23req_${Date.now()}_${++n}`

  const recon = async (qs: string, auth = 'Bearer t') => {
    const r = await RECON.GET(new NextRequest(`http://localhost/api/admin/finance/reconciliation?${qs}`, { headers: { authorization: auth } }))
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  const cget = async (qs: string, auth = 'Bearer t') => {
    const r = await CASES.GET(new NextRequest(`http://localhost/api/admin/finance/exception-cases?${qs}`, { headers: { authorization: auth } }))
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  const act = async (body: Json, auth = 'Bearer t') => {
    const r = await CASES.POST(new NextRequest('http://localhost/api/admin/finance/exception-cases', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: auth }, body: JSON.stringify(body) }))
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  /** a byte-level snapshot of every financial collection the inbox reads */
  const snapshot = async () => {
    const out: Record<string, string> = {}
    for (const c of FIN) for (const d of (await db.collection(c).get()).docs) out[`${c}/${d.id}`] = JSON.stringify(d.data())
    return out
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (collection-wide reads)')
    process.env.ADMIN_UIDS = `${SUPER},${SUPER2}`
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    RECON = await import('@/app/api/admin/finance/reconciliation/route') as never
    CASES = await import('@/app/api/admin/finance/exception-cases/route') as never
    ;({ auditIdFor } = await import('@/lib/finance/exceptions/caseService'))
    // fixtures: 63 disputes under review (paging past 50), 2 lost + loss pending, 1 won (closed)
    const b = db.batch()
    for (let i = 0; i < 63; i++) b.set(db.doc(`paymentDisputes/disp_${String(i).padStart(3, '0')}`), { status: 'open', reviewOpen: true, holdActive: i % 3 === 0, lossApplied: false, amountPaise: 1000 + i, organizerUid: 'p23-org', eventSlug: 'p23-ev', attendeeEmail: 'secret@x.test', attendeeName: 'Secret Person' })
    b.set(db.doc('paymentDisputes/disp_lost1'), { status: 'lost', reviewOpen: false, holdActive: false, lossApplied: false, amountPaise: 5 })
    b.set(db.doc('paymentDisputes/disp_lost2'), { status: 'lost', reviewOpen: false, holdActive: false, lossApplied: false, amountPaise: 6 })
    b.set(db.doc('paymentDisputes/disp_won'), { status: 'won', reviewOpen: false, holdActive: false, lossApplied: false, amountPaise: 7 })
    b.set(db.doc('paymentReconciliationCases/order_p23_a'), { status: 'requires_review', amountPaise: 900, attendeeEmail: 'secret@x.test', attendeeName: 'Secret Person', attendeePhone: '999' })
    b.set(db.doc('paymentReconciliationCases/order_p23_b'), { status: 'resolved', strandedState: 'review', amountPaise: 901 })
    b.set(db.doc('paymentReconciliationCases/order_p23_done'), { status: 'resolved', amountPaise: 902 })
    b.set(db.doc('refundLedgerReconciliation/rl_1'), { status: 'needs_review', ledger: { payerEmail: 'secret@x.test' } })
    b.set(db.doc('refundHoldClosureReconciliation/hc_1'), { status: 'refused' })
    b.set(db.doc('registrationFinancialReconciliation/reg_p23'), { status: 'pending', credit: { netSettlementPaise: 500, organizerUid: 'o' }, ledger: { payerName: 'Secret Person' } })
    await b.commit()
  }, T)
  afterAll(() => { process.env.ADMIN_UIDS = saved })
  beforeEach(() => { h.admin = SUPER; h.failPresence = false; process.env.ADMIN_UIDS = `${SUPER},${SUPER2}` })

  it('W1 · live queue counts (exact) from each source; every queue has a class and a workflow link or "none yet"', async () => {
    const r = await recon('view=queues')
    expect(r.status).toBe(200); expect(r.cache).toBe('no-store')
    const qs = r.body.queues as Array<{ key: string; cls: string; workflow: { href: string } | null; count: { state: string; count: number | null } }>
    expect(qs).toHaveLength(31)
    const c = (k: string) => qs.find(q => q.key === k)!.count
    for (const q of qs) expect(q.count.state, q.key).toBe('exact')
    expect(c('disputes_review').count).toBe(63); expect(c('disputes_protected').count).toBe(21); expect(c('disputes_loss_pending').count).toBe(2)
    expect(c('payment_cases_review').count).toBe(1); expect(c('stranded_captures_review').count).toBe(1); expect(c('payment_cases_actionable').count).toBe(0)
    expect(c('ledger_reversals_review').count).toBe(1); expect(c('hold_closures_refused').count).toBe(1); expect(c('refused_credits_pending').count).toBe(1)
    expect(qs.find(q => q.key === 'disputes_review')!.workflow).toMatchObject({ inPage: true })   // WS4-A: the in-inbox dispute review (detail drawer)    expect(qs.find(q => q.key === 'captured_holds')!.workflow!.href.startsWith('/admin/')).toBe(true)
  }, T)

  it('W2 · disputes are paged PAST 50 server-side: every record exactly once, filters applied, personal fields never returned', async () => {
    const seen: string[] = []; let cursor: string | null = null, pages = 0
    do {
      const r = await recon(`view=listing&listing=disputes&filter=review&limit=25${cursor ? `&cursor=${cursor}` : ''}`)
      expect(r.status).toBe(200); expect(r.cache).toBe('no-store')
      const rows = r.body.rows as Json[]
      for (const x of rows) { expect(x.openException).toBe(true); expect(JSON.stringify(x)).not.toMatch(/secret|Secret/) }
      seen.push(...rows.map(x => String(x.id))); cursor = r.body.nextCursor as string | null
      if (++pages > 10) throw new Error('runaway')
    } while (cursor)
    expect(pages).toBe(3); expect(seen).toHaveLength(63); expect(new Set(seen).size).toBe(63)
    const lost = await recon('view=listing&listing=disputes&filter=lost&limit=100')
    expect((lost.body.rows as Json[]).map(x => x.id)).toEqual(['disp_lost1', 'disp_lost2'])
    const all = await recon('view=listing&listing=disputes&filter=all&limit=100')
    expect((all.body.rows as Json[]).find(x => x.id === 'disp_won')!.openException).toBe(false)
    const pc = await recon('view=listing&listing=payment_cases&filter=all')
    expect(JSON.stringify(pc.body.rows)).not.toMatch(/secret|Secret|999/)
    const rc = await recon('view=listing&listing=refused_credits&filter=all')
    expect(rc.body.rows).toEqual([expect.objectContaining({ id: 'reg_p23', 'credit.netSettlementPaise': 500 })]); expect(JSON.stringify(rc.body.rows)).not.toMatch(/Secret|organizerUid|ledger/)
    expect((await recon('view=listing&listing=wallets')).status).toBe(400)
  }, T)

  it('W3 · Super Admin only (both routes, both methods); no write methods on the reconciliation route', async () => {
    for (const auth of ['Bearer as:p23-nobody', 'Bearer as:p23-legacy']) {
      expect((await recon('view=queues', auth)).status).toBe(403)
      expect((await recon('view=listing&listing=disputes', auth)).status).toBe(403)
      expect((await cget('view=list', auth)).status).toBe(403)
      expect((await act({ action: 'open', source: 'domain', ref: 'payment_cases:order_p23_a', requestId: rid() }, auth)).status).toBe(403)
    }
    expect((await recon('view=queues', 'Bearer as:p23-legacy')).body.code).toBe('SUPER_ADMIN_REQUIRED')
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(RECON[m], m).toBeUndefined()
    for (const m of ['PUT', 'PATCH', 'DELETE']) expect(CASES[m], m).toBeUndefined()
    expect(await db.collection('financialExceptionCases').get().then(s => s.size)).toBe(0)
  }, T)

  it('C1 · open → idempotent replay → REQUEST_ID_REUSED; only an exception reported NOW can be opened; audit staged with the deterministic id', async () => {
    const before = await snapshot()
    const ref = 'payment_cases:order_p23_a', id = 'domain~payment_cases:order_p23_a', r1 = rid()
    const o = await act({ action: 'open', source: 'domain', ref, requestId: r1, title: 'Review payment case' })
    expect(o.status).toBe(200); expect(o.cache).toBe('no-store'); expect(o.body).toMatchObject({ replayed: false, changed: true })
    expect((o.body.case as CaseJ)).toMatchObject({ caseId: id, status: 'open', assignee: null, version: 1, lastObservedOpen: true })
    const audit = await db.doc(`adminAuditLogs/${auditIdFor(id, r1)}`).get()
    expect(audit.exists).toBe(true)
    expect(audit.data()).toMatchObject({ adminUid: SUPER, action: 'finance.exception_opened', entityType: 'financial_exception', entityId: id, metadata: expect.objectContaining({ caseId: id, from: null, to: 'open', requestId: r1, sourceStillReported: true }) })
    // replay of the same request: nothing changes, no second audit row
    const rp = await act({ action: 'open', source: 'domain', ref, requestId: r1 })
    expect(rp.body).toMatchObject({ replayed: true, changed: false }); expect((rp.body.case as CaseJ).version).toBe(1)
    expect((await db.collection('adminAuditLogs').where('entityId', '==', id).get()).size).toBe(1)
    // the same requestId for a different action
    expect(await act({ action: 'note', source: 'domain', ref, requestId: r1, text: 'x' })).toMatchObject({ status: 409, body: { code: 'REQUEST_ID_REUSED' } })
    // a second open (new requestId) on an existing case is a noop — no audit row
    expect((await act({ action: 'open', source: 'domain', ref, requestId: rid() })).body).toMatchObject({ changed: false })
    // records that are not an open exception now — or do not exist — cannot be opened
    expect(await act({ action: 'open', source: 'domain', ref: 'payment_cases:order_p23_done', requestId: rid() })).toMatchObject({ status: 409, body: { code: 'NOT_AN_OPEN_EXCEPTION' } })
    expect(await act({ action: 'open', source: 'domain', ref: 'disputes:nope', requestId: rid() })).toMatchObject({ status: 409, body: { code: 'NOT_AN_OPEN_EXCEPTION' } })
    expect(await act({ action: 'open', source: 'reconciliation', ref: 'amount_mismatch:paymentIntents/order_none', requestId: rid() })).toMatchObject({ status: 409, body: { code: 'NOT_AN_OPEN_EXCEPTION' } })
    expect(await act({ action: 'note', source: 'domain', ref: 'disputes:disp_000', requestId: rid(), text: 'x' })).toMatchObject({ status: 404, body: { code: 'CASE_NOT_FOUND' } })
    expect(await db.collection('financialExceptionCases').get().then(s => s.docs.map(d => d.id))).toEqual([id])
    expect(await snapshot()).toEqual(before)
  }, T)

  it('C2 · transitions, assignment (Super Admins only), notes, evidence, dismissal (reason 3–500) and reopen — the source record never changes', async () => {
    const before = await snapshot()
    const ref = 'payment_cases:order_p23_a', base = { source: 'domain', ref }
    const ok = async (b: Json) => { const r = await act({ ...base, requestId: rid(), ...b }); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body.case as CaseJ }
    expect((await ok({ action: 'set_status', to: 'investigating' })).status).toBe('investigating')
    expect(await act({ ...base, requestId: rid(), action: 'set_status', to: 'resolved' })).toMatchObject({ status: 409, body: { code: 'INVALID_STATUS' } })
    expect((await ok({ action: 'set_status', to: 'awaiting_external' })).status).toBe('awaiting_external')
    expect(await act({ ...base, requestId: rid(), action: 'assign', assignee: 'p23-org' })).toMatchObject({ status: 400, body: { code: 'ASSIGNEE_NOT_SUPER_ADMIN' } })
    expect((await ok({ action: 'assign', assignee: SUPER2 })).assignee).toBe(SUPER2)
    // one Super Admin may do every step (no two-person rule): SUPER acts on a case assigned to SUPER2
    expect((await ok({ action: 'note', text: 'Asked the gateway for the settlement report.' })).notes.at(-1)).toMatchObject({ by: SUPER, text: 'Asked the gateway for the settlement report.' })
    expect((await ok({ action: 'evidence', evidence: { kind: 'record', reference: 'paymentIntents/order_p23_a' } })).evidence).toHaveLength(1)
    expect(await act({ ...base, requestId: rid(), action: 'dismiss', reason: 'no' })).toMatchObject({ status: 400, body: { field: 'reason' } })
    expect(await act({ ...base, requestId: rid(), action: 'dismiss', reason: 'x'.repeat(501) })).toMatchObject({ status: 400, body: { field: 'reason' } })
    const d = await ok({ action: 'dismiss', reason: 'Tracked elsewhere — duplicate of a gateway ticket.' })
    expect(d).toMatchObject({ status: 'dismissed', dismissal: expect.objectContaining({ reason: 'Tracked elsewhere — duplicate of a gateway ticket.', by: SUPER }) })
    expect(await act({ ...base, requestId: rid(), action: 'set_status', to: 'open' })).toMatchObject({ status: 409, body: { code: 'CASE_DISMISSED' } })
    expect(await act({ ...base, requestId: rid(), action: 'open' })).toMatchObject({ status: 409, body: { code: 'CASE_DISMISSED' } })
    // dismissal is TRACKING ONLY: the source still reports the exception, and the derived resolution says so
    expect((await db.doc('paymentReconciliationCases/order_p23_a').get()).get('status')).toBe('requires_review')
    const det = await cget('view=detail&id=domain~payment_cases:order_p23_a')
    expect(det.status).toBe(200); expect((det.body.case as CaseJ).resolution).toBe('reported')
    expect((await recon('view=queues')).body.queues as Array<{ key: string; count: { count: number } }>).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'payment_cases_review', count: expect.objectContaining({ count: 1 }) })]))
    const re = await ok({ action: 'reopen', reason: 'The gateway ticket was closed without an answer.' })
    expect(re).toMatchObject({ status: 'open', dismissal: null })
    expect(re.history.map(x => x.action)).toEqual(['opened', 'status_changed', 'status_changed', 'assigned', 'note_added', 'evidence_added', 'dismissed', 'reopened'])
    const actions = (det.body.audit as Array<{ action: string }>).map(a => a.action)
    expect(actions).toContain('finance.exception_dismissed'); expect(actions).toContain('finance.exception_assigned')
    const dis = await db.collection('adminAuditLogs').where('entityId', '==', 'domain~payment_cases:order_p23_a').where('action', '==', 'finance.exception_dismissed').get()
    expect(dis.size).toBe(1); expect(dis.docs[0].get('reason')).toBe('Tracked elsewhere — duplicate of a gateway ticket.')
    expect(await snapshot()).toEqual(before)
  }, T)

  it('C3 · resolution is DERIVED from the source: it follows the record, never the case; list + refs views', async () => {
    const id = 'domain~payment_cases:order_p23_a'
    expect(((await cget(`view=detail&id=${id}`)).body.case as CaseJ).resolution).toBe('reported')
    // the domain workflow (simulated here by the fixture) resolves the record → the case shows it, with no case write
    const v0 = (await db.doc(`financialExceptionCases/${id}`).get()).get('version')
    await db.doc('paymentReconciliationCases/order_p23_a').update({ status: 'resolved' })
    expect(((await cget(`view=detail&id=${id}`)).body.case as CaseJ)).toMatchObject({ resolution: 'no_longer_reported', status: 'open' })
    expect((await db.doc(`financialExceptionCases/${id}`).get()).get('version')).toBe(v0)
    // the next tracking action records the observation (lastObservedOpen false) — the case stays a case, still 'open'
    const n1 = await act({ action: 'note', source: 'domain', ref: 'payment_cases:order_p23_a', requestId: rid(), text: 'Resolved by the domain workflow.' })
    expect((n1.body.case as CaseJ)).toMatchObject({ status: 'open', lastObservedOpen: false })
    // a DELETED source record is NOT a resolution: it is unknown
    await db.doc('paymentReconciliationCases/order_p23_a').delete()
    expect(((await cget(`view=detail&id=${id}`)).body.case as CaseJ).resolution).toBe('unknown')
    const list = await cget('view=list&status=open')
    expect(list.status).toBe(200); expect((list.body.rows as CaseJ[]).map(c => c.caseId)).toEqual([id])
    expect((list.body.rows as CaseJ[])[0].resolution).toBe('unknown')
    expect((await cget('view=list&status=resolved')).status).toBe(400)
    const refs = await cget('view=refs&source=domain&refs=payment_cases:order_p23_a,disputes:disp_000')
    expect(refs.body.cases).toEqual({ 'payment_cases:order_p23_a': { caseId: id, status: 'open', assignee: SUPER2 } })
  }, T)

  it('C4 · resolution matrix: exists + reported → reported; exists + not reported → no_longer_reported; missing → unknown; failed read → unknown', async () => {
    const before = await snapshot()
    const ref = 'hold_closures:hc_1', id = 'domain~hold_closures:hc_1'
    expect((await act({ action: 'open', source: 'domain', ref, requestId: rid() })).status).toBe(200)
    const res = async () => { const r = await cget(`view=detail&id=${id}`); expect(r.status).toBe(200); return (r.body.case as CaseJ).resolution }
    expect(await res()).toBe('reported')
    // the source read FAILS → unknown (never a 500, never "no longer reported"); the list view too
    h.failPresence = true
    expect(await res()).toBe('unknown')
    const l = await cget('view=list&limit=100'); expect(l.status).toBe(200)
    expect((l.body.rows as CaseJ[]).every(c => c.resolution === 'unknown')).toBe(true)
    h.failPresence = false
    expect(await res()).toBe('reported')
    expect(await snapshot()).toEqual(before)
    // exists, no longer an exception → no_longer_reported; then deleted → unknown
    await db.doc('refundHoldClosureReconciliation/hc_1').update({ status: 'resolved' })
    expect(await res()).toBe('no_longer_reported')
    await db.doc('refundHoldClosureReconciliation/hc_1').delete()
    expect(await res()).toBe('unknown')
    // the case itself was never written by these reads
    expect((await db.doc(`financialExceptionCases/${id}`).get()).get('version')).toBe(1)
  }, T)
})
