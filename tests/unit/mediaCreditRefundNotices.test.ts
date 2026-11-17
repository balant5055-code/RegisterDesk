// Phase 5C — Media Credits refund notices: durable outbox messages, never detached sends.
//
// The four former `void notifyRefund*()` calls (request, reject, approve, paid) are now notification-outbox
// messages with a deterministic id per refund + transition. This file pins the message contract, the
// never-throwing enqueue (the paid notice sits inside the settlement's try-block, whose catch releases the claim),
// and — at the source level — that the refund's financial code is exactly what it was at 79244d3.
// Real Firestore + the real outbox worker: tests/emulator/mediaCreditRefundNotices.emu.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

type Doc = Record<string, unknown>
const h = vi.hoisted(() => ({
  enqueue: 'queued' as 'queued' | 'duplicate' | 'failed' | 'throw', enqueued: [] as Array<Record<string, unknown>>, scheduled: [] as string[],
  // Phase 5C.1 — an in-memory Firestore for the recovery pass (refunds, outbox, the anchor document)
  store: new Map<string, Map<string, Record<string, unknown>>>(),
  queryFails: false, creditsEnabled: false, reconciled: 0,
  // Phase 5C.2 — fail one specific page read (by count), or the enqueue of specific notice ids
  queries: 0, failQueryNo: null as number | null, failIds: new Set<string>(), stateFails: false,
}))
const col = (name: string) => { if (!h.store.has(name)) h.store.set(name, new Map()); return h.store.get(name)! }
vi.mock('@/lib/notifications/outbox', () => ({
  enqueueOutboxMessage: async (m: Record<string, unknown>) => {
    if (h.enqueue === 'throw') throw new Error('outbox module exploded')
    if (h.failIds.has(String(m.id))) return 'failed'
    h.enqueued.push(m)
    if (h.enqueue === 'queued') {
      const box = col('notificationOutbox')
      if (box.has(String(m.id))) return 'duplicate'                       // the outbox's create semantics
      box.set(String(m.id), { ...m, status: 'pending' })
    }
    return h.enqueue
  },
  scheduleOutboxDelivery: (...ids: string[]) => { h.scheduled.push(...ids) },
  stageOutboxMessage: () => undefined,
}))
vi.mock('@/lib/firebase/admin', () => {
  const ms = (v: unknown) => (v && typeof (v as { toMillis?: unknown }).toMillis === 'function' ? (v as { toMillis(): number }).toMillis() : NaN)
  // Firestore's exact order for the recovery query: settledAt DESC (seconds, then nanoseconds), then document id DESC.
  type TS = { seconds: number; nanoseconds: number }
  const cmpDesc = (a: [string, Doc], b: [string, Doc]) => {
    const ta = a[1].settledAt as TS, tb = b[1].settledAt as TS
    if (ta.seconds !== tb.seconds) return tb.seconds - ta.seconds
    if (ta.nanoseconds !== tb.nanoseconds) return tb.nanoseconds - ta.nanoseconds
    return a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0
  }
  const query = (name: string) => {
    let from = -Infinity, lim = Infinity, after: [TS, string] | null = null
    const q = {
      where: (_f: string, _op: string, v: unknown) => { from = ms(v); return q },
      orderBy: () => q,
      limit: (n: number) => { lim = n; return q },
      startAfter: (t: TS, id: string) => { after = [t, id]; return q },
      get: async () => {
        h.queries++
        if (h.queryFails || (h.failQueryNo !== null && h.queries === h.failQueryNo)) throw new Error('Firestore unavailable')
        let rows = [...col(name).entries()].filter(([, d]) => ms(d.settledAt) >= from).sort(cmpDesc)
        if (after) { const pos: [string, Doc] = [after[1], { settledAt: after[0] }]; rows = rows.filter(r => cmpDesc(r, pos) > 0) }
        rows = rows.slice(0, lim)
        return { size: rows.length, docs: rows.map(([id, d]) => ({ id, data: () => d, get: (k: string) => d[k] })) }
      },
    }
    return q
  }
  const docRef = (name: string, id: string) => ({
    id, __col: name,
    create: async (data: Doc) => {
      if (h.stateFails && name === 'notificationRecovery') throw new Error('Firestore unavailable')
      if (col(name).has(id)) throw Object.assign(new Error('6 ALREADY_EXISTS: Document already exists'), { code: 6 })
      col(name).set(id, data)
    },
    get: async () => { const d = col(name).get(id); return { exists: !!d, get: (k: string) => d?.[k] } },
  })
  return {
    adminAuth: {},
    adminDb: {
      collection: (name: string) => ({ ...query(name), doc: (id: string) => docRef(name, id) }),
      getAll: async (...refs: Array<{ id: string; __col: string }>) => refs.map(r => ({ id: r.id, exists: col(r.__col).has(r.id) })),
      // The cursor's compare-and-set (serialised here; real concurrency is on the emulator).
      runTransaction: async (fn: (t: unknown) => Promise<unknown>) => fn({
        get: async (ref: { id: string; __col: string }) => { const d = col(ref.__col).get(ref.id); return { exists: !!d, get: (k: string) => d?.[k] } },
        update: (ref: { id: string; __col: string }, patch: Doc) => { col(ref.__col).set(ref.id, { ...col(ref.__col).get(ref.id), ...patch }) },
      }),
    },
  }
})
// The cron route's other collaborators (its financial drain is NOT under test here).
vi.mock('@/lib/cron/auth', () => ({ isAuthorizedCron: () => true, cronUnauthorized: () => new Response(null, { status: 401 }) }))
vi.mock('@/lib/monitoring/cronMetrics', () => ({ recordCronExecution: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/features/media-credits/services', () => ({ getCreditPolicy: async () => ({ creditsEnabled: h.creditsEnabled }) }))
vi.mock('@/features/media-credits/services/reconciliation', () => ({
  runReconciliation: async () => { h.reconciled++; return { grants: { resolved: 0, scanned: 0 }, refundsAwaitingManualPayout: 0, orphans: { unrecordedPaidPurchases: [], stuckRefunds: [] } } },
}))

const n = await import('@/features/media-credits/services/refundNotifications')
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const flush = () => new Promise(r => setTimeout(r, 0))
const N = { organizerUid: 'org-1', credits: 1250, refundAmountPaise: 112_500, purchaseId: 'pur-1' }

beforeEach(() => {
  h.enqueue = 'queued'; h.enqueued.length = 0; h.scheduled.length = 0
  h.store.clear(); h.queryFails = false; h.creditsEnabled = false; h.reconciled = 0
  h.queries = 0; h.failQueryNo = null; h.failIds.clear(); h.stateFails = false
})

describe('the outbox message for each refund transition', () => {
  it('one deterministic id per refund per transition (the idempotency key); outbox-safe characters only', () => {
    expect(n.refundNoticeId('requested', 'abcDEF123')).toBe('mc_refund_requested_abcDEF123')
    expect(n.refundNoticeId('paid', 'abcDEF123')).toBe('mc_refund_paid_abcDEF123')
    expect(n.refundNoticeId('approved', 'a/b c')).toBe('mc_refund_approved_a_b_c')
    for (const k of ['requested', 'approved', 'rejected', 'paid'] as const) {
      expect(n.refundNoticeId(k, 'x'.repeat(500))).toMatch(/^[A-Za-z0-9_:.-]{1,200}$/)       // the outbox's ID rule
    }
  })

  it.each([
    ['requested', 'Your Media Credits refund request', 'Refund request received', 'We have received your request to refund 1,250 Media Credits.'],
    ['approved', 'Your Media Credits refund was approved', 'Refund approved', 'Your refund of ₹1,125.00 has been approved.'],
    ['rejected', 'Your Media Credits refund request', 'Refund request declined', 'We were not able to approve this refund request.'],
    ['paid', 'Your Media Credits refund has been paid', 'Refund paid', '₹1,125.00 has been returned to your original payment method.'],
  ] as const)('%s keeps the former email’s subject, heading and wording', (kind, subject, heading, opening) => {
    const m = n.refundNoticeMessage(kind, 'r1', N)
    expect(m).toMatchObject({ id: `mc_refund_${kind}_r1`, subject, heading, path: '/dashboard/media-studio/credits', ctaLabel: 'View Media Credits' })
    expect(m.intro.startsWith(opening)).toBe(true)
  })

  it('addressed to the ORGANIZER only (they bought the credits) — no attendee, no WhatsApp, no template', () => {
    for (const k of ['requested', 'approved', 'rejected', 'paid'] as const) {
      const m = n.refundNoticeMessage(k, 'r1', N)
      expect(m.audience).toEqual({ kind: 'organizer', organizerUid: 'org-1' })
      expect(m.template).toBeUndefined()
      expect(m.inbox).toBeUndefined()
    }
    // Code only (the header comment explains what this module no longer does).
    const code = read('features/media-credits/services/refundNotifications.ts').split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    expect(code).not.toMatch(/whatsapp|WhatsApp|sendTemplate|notificationEngine/)
  })

  it('the rejection reason and the gateway reference are carried as facts (as the former emails did)', () => {
    expect(n.refundNoticeMessage('rejected', 'r1', { ...N, note: 'Outside the window' }).facts).toContainEqual({ label: 'Reason', value: 'Outside the window' })
    expect(n.refundNoticeMessage('rejected', 'r1', N).facts.map(f => f.label)).not.toContain('Reason')
    expect(n.refundNoticeMessage('paid', 'r1', { ...N, gatewayRefundId: 'rfnd_9' }).facts).toContainEqual({ label: 'Reference (appears on your card statement)', value: 'rfnd_9' })
  })
})

describe('enqueueRefundNotice never throws and never repeats a delivery', () => {
  it('queued ⇒ delivery scheduled', async () => {
    expect(await n.enqueueRefundNotice('paid', 'r1', N)).toBe('queued')
    await flush()
    expect(h.scheduled).toEqual(['mc_refund_paid_r1'])
    expect(h.enqueued[0]).toMatchObject({ id: 'mc_refund_paid_r1' })
  })
  it('duplicate (a replay) ⇒ nothing new scheduled', async () => {
    h.enqueue = 'duplicate'
    expect(await n.enqueueRefundNotice('paid', 'r1', N)).toBe('duplicate')
    await flush()
    expect(h.scheduled).toEqual([])
  })
  it('a failed enqueue is reported, never thrown', async () => {
    h.enqueue = 'failed'
    await expect(n.enqueueRefundNotice('paid', 'r1', N)).resolves.toBe('failed')
  })
  it('even an exploding outbox module resolves to failed — the settlement try-block can never see a throw', async () => {
    h.enqueue = 'throw'
    await expect(n.enqueueRefundNotice('paid', 'r1', N)).resolves.toBe('failed')
  })
})

describe('refundService: the four call sites, and nothing financial changed', () => {
  const src = read('features/media-credits/services/refundService.ts')

  it('no detached notification remains', () => {
    expect(src).not.toMatch(/void notifyRefund|notifyRefund(Requested|Approved|Rejected|Paid)/)
    expect(src).not.toContain('notificationEngine')
  })

  it('request / reject / approve stage the notice INSIDE their transaction, on the branch that performs the transition', () => {
    const body = (from: string) => src.slice(src.indexOf(from))
    const create = body('export async function createRefundRequest')
    expect(create.indexOf("await stageRefundNotice(tx, 'requested'")).toBeGreaterThan(create.indexOf('lotRepo.reserveLotInTx(tx'))
    expect(create.indexOf("await stageRefundNotice(tx, 'requested'")).toBeLessThan(create.indexOf('return created'))
    const reject = body('export async function rejectRefund')
    expect(reject.indexOf("if (refund.status === 'rejected') return null")).toBeLessThan(reject.indexOf("await stageRefundNotice(tx, 'rejected'"))
    const approve = body('export async function approveRefund')
    expect(approve.indexOf("if (r.status === 'approved' || r.status === 'settling' || r.status === 'settled') return r"))
      .toBeLessThan(approve.indexOf("await stageRefundNotice(tx, 'approved'"))
    expect(approve.indexOf("refundRepo.decideInTx(tx, r.refundId, 'approved'")).toBeLessThan(approve.indexOf("await stageRefundNotice(tx, 'approved'"))
  })

  it('paid is enqueued after markSettled, and re-enqueued (idempotently) when a replay finds it settled', () => {
    const settle = src.slice(src.indexOf('export async function settleApprovedRefund'))
    expect(settle.indexOf("await enqueueRefundNotice('paid'", settle.indexOf('await refundRepo.markSettled('))).toBeGreaterThan(settle.indexOf('await refundRepo.markSettled('))
    const settled = settle.slice(settle.indexOf("if (claim.reason === 'already_settled')"), settle.indexOf("if (claim.reason === 'in_progress')"))
    expect(settled).toContain("await enqueueRefundNotice('paid', refundId")
  })

  it('every financial call appears exactly as often as at 79244d3 (counts taken from that commit)', () => {
    const baseline: Record<string, number> = {
      'debitInTx(': 1, 'decideInTx(': 3, 'writeBalancesInTx(': 3, 'restoreLotInTx(': 2, 'reserveLotInTx(': 1,
      'applyDebitsInTx(': 1, 'refundPayment(': 1, 'markSettled(': 1, 'releaseClaim(': 2, 'claimForSettlement(': 1,
      'createRequestedInTx(': 1, 'releaseRefundHold(': 3, 'refundAmountFor(': 3, 'serviceChargeFor(': 3, 'refundBaseFor(': 3,
      'runTransaction': 4,
    }
    for (const [call, count] of Object.entries(baseline)) expect(src.split(call).length - 1, call).toBe(count)
  })

  it('cancellation still sends nothing (the organizer’s own click)', () => {
    const cancel = src.slice(src.indexOf('export async function cancelRefund'), src.indexOf('export interface ApproveResult'))
    expect(cancel).not.toMatch(/stageRefundNotice|enqueueRefundNotice|deliverRefundNotices/)
  })
})

// ─── Phase 5C.1 · recovery of a missing paid notice ─────────────────────────────────────────────────

describe('5C.1 · recoverMissingPaidNotices', async () => {
  const { Timestamp } = await import('firebase-admin/firestore')
  const NOW = 1_800_000_000_000
  const HOUR = 3_600_000, DAY = 24 * HOUR
  const anchor = (ms: number) => col('notificationRecovery').set('mediaCreditRefundPaid', { since: Timestamp.fromMillis(ms) })
  const settled = (id: string, settledAgoMs: number, over: Doc = {}) => col('mediaCreditRefunds').set(id, {
    refundId: id, organizerUid: 'org-1', credits: 10, refundAmountPaise: 900, purchaseId: 'p1', gatewayRefundId: `rfnd_${id}`,
    status: 'settled', settledAt: Timestamp.fromMillis(NOW - settledAgoMs), ...over,
  })
  const paidBox = (id: string) => col('notificationOutbox').get(n.refundNoticeId('paid', id))

  it('creates the missing notice from the refund’s own record, with the gateway reference', async () => {
    anchor(NOW - DAY); settled('r1', HOUR)
    expect(await n.recoverMissingPaidNotices({ now: NOW })).toMatchObject({ scanned: 1, enqueued: 1, existing: 0, failed: 0, complete: true })
    expect(paidBox('r1')).toMatchObject({ heading: 'Refund paid', audience: { kind: 'organizer', organizerUid: 'org-1' } })
    expect((paidBox('r1')?.facts as Doc[])).toContainEqual({ label: 'Reference (appears on your card statement)', value: 'rfnd_r1' })
  })

  it('an existing notice is detected by one batched read and never re-enqueued', async () => {
    anchor(NOW - DAY); settled('r1', HOUR)
    col('notificationOutbox').set(n.refundNoticeId('paid', 'r1'), { status: 'failed', attempts: 5, lastError: 'x' })
    expect(await n.recoverMissingPaidNotices({ now: NOW })).toMatchObject({ existing: 1, enqueued: 0 })
    expect(h.enqueued).toEqual([])
    expect(paidBox('r1')).toEqual({ status: 'failed', attempts: 5, lastError: 'x' })      // untouched
  })

  it('an enqueue FAILURE is counted, leaves nothing behind, and the next run recovers it', async () => {
    anchor(NOW - DAY); settled('r1', HOUR)
    h.enqueue = 'failed'
    expect(await n.recoverMissingPaidNotices({ now: NOW })).toMatchObject({ enqueued: 0, failed: 1 })
    expect(paidBox('r1')).toBeUndefined()
    h.enqueue = 'queued'
    expect(await n.recoverMissingPaidNotices({ now: NOW })).toMatchObject({ enqueued: 1, failed: 0 })
    expect(paidBox('r1')).toBeTruthy()
    h.enqueue = 'throw'                                                       // even an exploding outbox never throws out
    settled('r2', HOUR)
    await expect(n.recoverMissingPaidNotices({ now: NOW })).resolves.toMatchObject({ failed: 1 })
  })

  it('only status "settled" counts; a refund record without an organizer is reported, not notified', async () => {
    anchor(NOW - DAY)
    settled('odd', HOUR, { status: 'approved' })                              // defensive: settledAt but not settled
    settled('bad', HOUR, { organizerUid: '' })
    expect(await n.recoverMissingPaidNotices({ now: NOW })).toMatchObject({ scanned: 1, enqueued: 0, failed: 1 })
    expect(paidBox('odd')).toBeUndefined()
    expect(paidBox('bad')).toBeUndefined()
  })

  it('the FIRST run anchors itself: older settlements (notified by the old direct email) are never touched', async () => {
    settled('legacy', HOUR)
    expect(await n.recoverMissingPaidNotices({ now: NOW })).toMatchObject({ scanned: 0, enqueued: 0 })
    expect(col('notificationRecovery').get('mediaCreditRefundPaid')?.since).toEqual(Timestamp.fromMillis(NOW))
    settled('new', -HOUR)                                                     // settled after the anchor
    expect(await n.recoverMissingPaidNotices({ now: NOW + 2 * HOUR })).toMatchObject({ scanned: 1, enqueued: 1 })
    expect(paidBox('legacy')).toBeUndefined()
    expect(col('notificationRecovery').get('mediaCreditRefundPaid')?.since).toEqual(Timestamp.fromMillis(NOW))   // never moves
  })

  it('the window is bounded by the 30-day lookback even with an older anchor', async () => {
    anchor(NOW - 90 * DAY); settled('old', 40 * DAY); settled('recent', 2 * DAY)
    expect(await n.recoverMissingPaidNotices({ now: NOW })).toMatchObject({ scanned: 1, enqueued: 1 })
    expect(paidBox('old')).toBeUndefined()
    expect(n.PAID_NOTICE_RECOVERY_LOOKBACK_MS).toBe(30 * DAY)
  })

  it('pages newest-first within the page budget; the next run reads the head page, then RESUMES after the cursor (5C.2)', async () => {
    anchor(NOW - DAY)
    for (let i = 1; i <= 7; i++) settled(`r${i}`, i * 60_000)
    expect(await n.recoverMissingPaidNotices({ now: NOW, pageSize: 3, maxPages: 2 })).toMatchObject({ scanned: 6, enqueued: 6, pages: 2, headPages: 0, complete: false })
    expect(paidBox('r7')).toBeUndefined()                                     // the oldest waits for the next run
    expect(await n.recoverMissingPaidNotices({ now: NOW, pageSize: 3, maxPages: 3 })).toMatchObject({ scanned: 4, enqueued: 1, existing: 3, headPages: 1, pages: 2, complete: true })
    expect(paidBox('r7')).toBeTruthy()
    expect(n.PAID_NOTICE_RECOVERY_PAGE).toBe(100)
    expect(n.PAID_NOTICE_RECOVERY_MAX_PAGES).toBe(5)
  })

  it('logs counts only — never an address', async () => {
    anchor(NOW - DAY); settled('r1', HOUR)
    const spy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    await n.recoverMissingPaidNotices({ now: NOW })
    const logged = spy.mock.calls.flat().map(String).join(' ')
    spy.mockRestore()
    expect(logged).toContain('"enqueued":1')
    expect(logged).not.toMatch(/@|org-1/)
  })

  it('the pass is notification-only: no gateway, refund, wallet, ledger or claim code is reachable from it', () => {
    const src = read('features/media-credits/services/refundNotifications.ts')
    // Code only — the header comments name what it never does.
    const section = src.slice(src.indexOf('Phase 5C.1 · RECOVERY')).split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).map(l => l.replace(/\s\/\/.*$/, '')).join('\n')
    expect(section).not.toMatch(/refundPayment|markSettled|razorpay|refundRepo|walletRepo|lotRepo|debitInTx|\.set\(|\.delete\(/)
    // Phase 5C.2 — its only writes: the notice (create-only, via enqueueRefundNotice) and its OWN state document.
    const updates = [...section.matchAll(/(\w+)\.update\(([^,]+),/g)].map(m => `${m[1]}.update(${m[2]}`)
    expect(updates.length).toBeGreaterThan(0)
    for (const u of updates) expect(u, u).toBe('txn.update(stateRef()')
    expect(section).toContain("ref.create({ since: Timestamp.fromMillis(now), cursor: null, cycle: 0")
    expect(section).not.toMatch(/collection\(MEDIA_CREDIT_REFUNDS\)[^\n]*\.(update|set|create|delete)\(/)
    const imports = src.split('\n').filter(l => l.startsWith('import')).join('\n')
    expect(imports).not.toMatch(/razorpay|gatewayRefund|refundRepo|walletRepo|ledger/)
  })
})

// ─── Phase 5C.2 · resumable recovery ───────────────────────────────────────────────────────────────

describe('5C.2 · resumable recovery — no record starved', async () => {
  const { Timestamp } = await import('firebase-admin/firestore')
  const NOW = 1_800_000_000_000
  const anchor = (ms: number) => col('notificationRecovery').set('mediaCreditRefundPaid', { since: Timestamp.fromMillis(ms) })
  const seed = (id: string, ts: InstanceType<typeof Timestamp>, over: Doc = {}) => col('mediaCreditRefunds').set(id, {
    refundId: id, organizerUid: 'org-1', credits: 1, refundAmountPaise: 90, purchaseId: 'p', status: 'settled', settledAt: ts, ...over,
  })
  const paid = () => [...col('notificationOutbox').keys()].filter(k => k.startsWith('mc_refund_paid_'))
  const state = () => col('notificationRecovery').get('mediaCreditRefundPaid') as Doc
  const runUntilComplete = async (max = 20) => {
    const runs: Array<Awaited<ReturnType<typeof n.recoverMissingPaidNotices>>> = []
    for (let i = 0; i < max; i++) { const r = await n.recoverMissingPaidNotices({ now: NOW }); runs.push(r); if (r.complete) break }
    return runs
  }
  /** 1,234 settled refunds, a second apart, all missing their notice. */
  const backlog = (count = 1234) => { for (let i = 0; i < count; i++) seed(`b${String(i).padStart(5, '0')}`, Timestamp.fromMillis(NOW - 3_600_000 - i * 1000)) }

  it('more than 500 settled refunds: the ones beyond the first 500 are reached on later runs — every notice exactly once', async () => {
    anchor(NOW - 2 * 86_400_000); backlog()
    const runs = await runUntilComplete()
    expect(runs[0]).toMatchObject({ pages: 5, headPages: 0, enqueued: 500, complete: false, cursorAdvanced: true })
    expect(runs.length).toBeGreaterThan(2)
    expect(runs.at(-1)?.complete).toBe(true)
    expect(runs.reduce((s, r) => s + r.enqueued, 0)).toBe(1234)
    expect(new Set(h.enqueued.map(m => m.id)).size).toBe(1234)                 // never one twice
    expect(paid()).toHaveLength(1234)
    for (const r of runs) expect(r.pages).toBeLessThanOrEqual(5)              // the budget is kept
    expect(state()).toMatchObject({ cursor: null, cycle: 1 })                 // cycle completed, back to the top
  })

  it('refunds settled DURING the backlog are reached on the very next run (the head page)', async () => {
    anchor(NOW - 2 * 86_400_000); backlog()
    await n.recoverMissingPaidNotices({ now: NOW })                           // backlog: 500 done, cursor deep in the window
    seed('fresh', Timestamp.fromMillis(NOW - 1000))                           // newest of all
    const r = await n.recoverMissingPaidNotices({ now: NOW })
    expect(r.headPages).toBe(1)
    expect(col('notificationOutbox').has('mc_refund_paid_fresh')).toBe(true)
    expect(r.cursorAdvanced).toBe(true)                                        // and the backlog still moved on
  })

  it('EQUAL settledAt: 250 refunds settled at the same instant are each handled exactly once across pages', async () => {
    anchor(NOW - 2 * 86_400_000)
    const same = Timestamp.fromMillis(NOW - 3_600_000)
    for (let i = 0; i < 250; i++) seed(`t${String(i).padStart(3, '0')}`, same)
    const runs: number[] = []
    for (let i = 0; i < 6; i++) { const r = await n.recoverMissingPaidNotices({ now: NOW, pageSize: 40, maxPages: 2 }); runs.push(r.enqueued); if (r.complete) break }
    expect(runs.reduce((s, x) => s + x, 0)).toBe(250)
    expect(new Set(h.enqueued.map(m => m.id)).size).toBe(250)
    expect(paid()).toHaveLength(250)
  })

  it('a transient ENQUEUE failure stops the cursor on that record; the next run resumes there', async () => {
    anchor(NOW - 2 * 86_400_000); backlog(300)
    h.failIds.add('mc_refund_paid_b00149')                                    // the 150th in scan order
    const r1 = await n.recoverMissingPaidNotices({ now: NOW })
    expect(r1).toMatchObject({ enqueued: 149, failed: 1, stoppedOnFailure: true, complete: false })
    expect((state().cursor as { id: string }).id).toBe('b00148')              // last FULLY handled record
    h.failIds.clear()
    const r2 = await n.recoverMissingPaidNotices({ now: NOW })
    expect(col('notificationOutbox').has('mc_refund_paid_b00149')).toBe(true)
    expect(r2.enqueued).toBe(151)                                              // b00149 … b00299
    expect(paid()).toHaveLength(300)
  })

  it('a failed PAGE READ never advances past unread records', async () => {
    anchor(NOW - 2 * 86_400_000); backlog(300)
    h.failQueryNo = 2                                                          // the second page read of the run
    const r1 = await n.recoverMissingPaidNotices({ now: NOW })
    expect(r1).toMatchObject({ enqueued: 100, stoppedOnFailure: true, complete: false })
    expect((state().cursor as { id: string }).id).toBe('b00099')
    h.failQueryNo = null
    await runUntilComplete()
    expect(paid()).toHaveLength(300)
    expect(new Set(h.enqueued.map(m => m.id)).size).toBe(300)
  })

  it('a completed scan repeated is idempotent; existing pending / failed / sent notices stay byte-identical', async () => {
    anchor(NOW - 2 * 86_400_000); backlog(120)
    col('notificationOutbox').set('mc_refund_paid_b00003', { status: 'pending', attempts: 0, marker: 'P' })
    col('notificationOutbox').set('mc_refund_paid_b00050', { status: 'failed', attempts: 5, lastError: 'SMTP 550', marker: 'F' })
    col('notificationOutbox').set('mc_refund_paid_b00110', { status: 'sent', sentAt: 'T', marker: 'S' })
    const before = JSON.stringify([...col('notificationOutbox').entries()].filter(([k]) => ['mc_refund_paid_b00003', 'mc_refund_paid_b00050', 'mc_refund_paid_b00110'].includes(k)))
    const refunds = JSON.stringify([...col('mediaCreditRefunds').entries()])
    await runUntilComplete()
    expect(paid()).toHaveLength(120)
    const enq = h.enqueued.length
    await runUntilComplete(); await runUntilComplete()                        // two more full cycles
    expect(h.enqueued.length).toBe(enq)                                        // nothing re-enqueued
    expect(JSON.stringify([...col('notificationOutbox').entries()].filter(([k]) => ['mc_refund_paid_b00003', 'mc_refund_paid_b00050', 'mc_refund_paid_b00110'].includes(k)))).toBe(before)
    expect(JSON.stringify([...col('mediaCreditRefunds').entries()])).toBe(refunds)   // refunds only ever read
    expect(state().cycle).toBe(3)
  })

  it('the first-run anchor is kept across cycles; refunds settled before it are never touched', async () => {
    seed('legacy', Timestamp.fromMillis(NOW - 3_600_000))
    await n.recoverMissingPaidNotices({ now: NOW })                           // first run anchors at NOW
    const since = state().since
    seed('later', Timestamp.fromMillis(NOW + 60_000))
    await n.recoverMissingPaidNotices({ now: NOW + 120_000 })
    await n.recoverMissingPaidNotices({ now: NOW + 240_000 })
    expect(state().since).toEqual(since)
    expect(col('notificationOutbox').has('mc_refund_paid_later')).toBe(true)
    expect(col('notificationOutbox').has('mc_refund_paid_legacy')).toBe(false)
  })

  it('scan order is total: settledAt DESC (seconds, nanoseconds), then id DESC — the cursor never moves backwards', () => {
    const t = (s: number, ns = 0) => new Timestamp(s, ns)
    expect(n.isAfterInScan({ settledAt: t(10), id: 'a' }, { settledAt: t(11), id: 'a' })).toBe(true)   // older ⇒ after
    expect(n.isAfterInScan({ settledAt: t(10, 5), id: 'a' }, { settledAt: t(10, 6), id: 'a' })).toBe(true)
    expect(n.isAfterInScan({ settledAt: t(10), id: 'a' }, { settledAt: t(10), id: 'b' })).toBe(true)  // tie ⇒ id DESC
    expect(n.isAfterInScan({ settledAt: t(10), id: 'b' }, { settledAt: t(10), id: 'b' })).toBe(false)
    expect(n.isAfterInScan({ settledAt: t(11), id: 'a' }, { settledAt: t(10), id: 'z' })).toBe(false)
  })
})

describe('5C.1 · the media-credit-reconciliation cron runs the recovery', async () => {
  const { Timestamp } = await import('firebase-admin/firestore')
  const { NextRequest } = await import('next/server')
  const call = async () => {
    const { POST } = await import('@/app/api/cron/media-credit-reconciliation/route')
    const res = await POST(new NextRequest('http://x/api/cron/media-credit-reconciliation', { method: 'POST' }))
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }

  it('even while Media Credits are DISABLED (production): recovery runs, the financial drain does not', async () => {
    col('notificationRecovery').set('mediaCreditRefundPaid', { since: Timestamp.fromMillis(Date.now() - 3_600_000) })
    col('mediaCreditRefunds').set('rX', { organizerUid: 'org-1', credits: 1, refundAmountPaise: 90, purchaseId: 'p', status: 'settled', settledAt: Timestamp.fromMillis(Date.now() - 60_000) })
    const r = await call()
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ skipped: true, reason: 'credits_disabled', paidNotices: { enqueued: 1 } })
    expect(h.reconciled).toBe(0)                                              // the money drain stays off
  })

  it('a recovery failure never fails or blocks the cron', async () => {
    // 5C.2 — a failed page read is handled INSIDE the pass (it stops safely and says so)…
    h.queryFails = true
    h.creditsEnabled = true
    const r = await call()
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ paidNotices: { stoppedOnFailure: true, enqueued: 0 } })
    expect(h.reconciled).toBe(1)
    // …and a pass that throws outright (its state cannot be read) is caught by the route.
    h.queryFails = false
    h.stateFails = true
    const r2 = await call()
    expect(r2.status).toBe(200)
    expect(r2.body).toMatchObject({ paidNotices: null })
    expect(h.reconciled).toBe(2)
  })
})
