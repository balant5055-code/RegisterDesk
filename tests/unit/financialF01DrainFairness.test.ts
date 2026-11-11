// F-01 final corrections · #1 / #2 — the registration-credit drain is FAIR over the WHOLE pending queue (a persistent
// round-robin cursor) and SAFE under concurrency: each run CLAIMS its window with an atomic compare-and-set on the
// shared cursor (lib/reconciliation/cursor.ts compareAndSetCursor) BEFORE processing it, so overlapping runs take
// different windows and a delayed run can never move the cursor backwards. Driven through the REAL
// retryPendingRegistrationFinancials against an in-memory Firestore double whose transactions are serialized.

import { describe, it, expect, vi, beforeEach } from 'vitest'

type Doc = Record<string, unknown>
const h = vi.hoisted(() => ({
  recs: new Map<string, Doc>(),
  cursor: { exists: false, after: null as string | null },
  cursorHistory: [] as Array<string | null>,
  failing: new Set<string>(),
  attempts: new Map<string, number>(),
  credited: new Map<string, number>(),          // successful (created) credits per registration
  reads: 0,
  /** When set, the next cursor read waits on it (a run delayed between reading and claiming). */
  pauseCursorRead: null as null | Promise<void>,
}))

vi.mock('@/lib/firebase/admin', () => {
  const docRef = (id: string) => ({
    id,
    set: async (d: Doc) => { h.recs.set(id, { ...(h.recs.get(id) ?? {}), ...d }) },
  })
  const cursorRef = {
    get: async () => {
      const pause = h.pauseCursorRead
      if (pause) { h.pauseCursorRead = null; await pause }
      return { exists: h.cursor.exists, data: () => ({ after: h.cursor.after }) }
    },
    set: async (d: { after?: string | null }) => { h.cursor = { exists: true, after: d.after ?? null }; h.cursorHistory.push(h.cursor.after) },
  }
  const query = (filters: Array<[string, unknown]>, after: string | null, lim: number) => ({
    where: (f: string, _o: string, v: unknown) => query([...filters, [f, v]], after, lim),
    orderBy: () => query(filters, after, lim),
    startAfter: (id: string) => query(filters, id, lim),
    limit: (n: number) => query(filters, after, n),
    get: async () => {
      const ids = [...h.recs.keys()].sort()
        .filter(id => filters.every(([f, v]) => h.recs.get(id)![f] === v))
        .filter(id => after === null || id > after)
        .slice(0, lim)
      h.reads += ids.length
      const docs = ids.map(id => ({ id, ref: docRef(id), data: () => h.recs.get(id)!, get: (k: string) => h.recs.get(id)![k] }))
      return { docs, size: docs.length, empty: docs.length === 0 }
    },
  })
  // a SERIALIZED transaction: one at a time, like Firestore's conflict resolution on the single cursor document
  let chain: Promise<unknown> = Promise.resolve()
  const runTransaction = <T>(fn: (tx: { get: (r: typeof cursorRef) => Promise<unknown>; set: (r: typeof cursorRef, d: Doc) => void }) => Promise<T>): Promise<T> => {
    const run = chain.then(async () => {
      const writes: Array<() => Promise<void>> = []
      const out = await fn({
        get: async () => ({ exists: h.cursor.exists, data: () => ({ after: h.cursor.after }) }),   // reads inside the transaction never pause
        set: (r, d) => { writes.push(() => r.set(d as { after?: string | null })) },
      })
      for (const w of writes) await w()
      return out
    })
    chain = run.catch(() => undefined)
    return run
  }
  return {
    adminAuth: {},
    adminDb: {
      collection: (name: string) => name === 'reconciliationCursors'
        ? { doc: () => cursorRef }
        : { where: (f: string, _o: string, v: unknown) => query([[f, v]], null, 1e9), doc: (id: string) => docRef(id) },
      runTransaction,
    },
  }
})
vi.mock('@/lib/firebase/firestore/platformTransactions', () => ({
  // IDEMPOTENT like the real one: a second credit of the same registration creates nothing
  recordPlatformTransactionAndCredit: async (ledger: { sourceId: string }) => {
    h.attempts.set(ledger.sourceId, (h.attempts.get(ledger.sourceId) ?? 0) + 1)
    await new Promise(r => setTimeout(r, 0))
    if (h.failing.has(ledger.sourceId)) throw new Error('simulated permanent ledger failure')
    if (h.credited.has(ledger.sourceId)) return { created: false }
    h.credited.set(ledger.sourceId, 1)
    return { created: true }
  },
  reversePlatformTransactionAndDebit: async () => ({}),
}))
vi.mock('@/lib/monitoring/sentry', () => ({ captureFinancialError: () => undefined, captureError: () => undefined }))

const { retryPendingRegistrationFinancials: drain } = await import('@/lib/payments/registrationReconciliation')

/** n pending credit records rec00000…; the first `failFirst` fail permanently. */
const seed = (n: number, failFirst: number) => {
  h.recs.clear(); h.failing.clear(); h.attempts.clear(); h.credited.clear(); h.reads = 0
  h.cursor = { exists: false, after: null }; h.cursorHistory = []; h.pauseCursorRead = null
  for (let i = 0; i < n; i++) {
    const id = `rec${String(i).padStart(5, '0')}`
    h.recs.set(id, { status: 'pending', ledger: { sourceId: id }, credit: { organizerUid: 'o1' } })
    if (i < failFirst) h.failing.add(id)
  }
}
const pending = () => [...h.recs.values()].filter(r => r.status === 'pending').length
const resolvedIds = () => [...h.recs.entries()].filter(([, r]) => r.status === 'resolved').map(([id]) => id)
const id = (i: number) => `rec${String(i).padStart(5, '0')}`

beforeEach(() => seed(0, 0))

describe('#1 · fair across the COMPLETE pending queue', () => {
  it('more records than the old 2,000 scan window, the whole first window failing for ever: every later record is processed', async () => {
    seed(2_600, 2_000)
    const limitN = 100
    let runs = 0
    while (resolvedIds().length < 600 && runs < 40) { await drain(limitN); runs++ }
    expect(resolvedIds()).toHaveLength(600)
    expect(runs).toBeLessThanOrEqual(Math.ceil(2_600 / limitN))
    expect(pending()).toBe(2_000)                                       // still pending, attempted, never lost
  }, 60_000)
  it('round-robin: within one lap every pending record is attempted', async () => {
    seed(250, 100)
    for (let i = 0; i < Math.ceil(250 / 40); i++) await drain(40)
    expect(h.attempts.size).toBe(250)
    expect(resolvedIds()).toHaveLength(150)
  })
  it('bounded: one run reads at most limitN records (plus the cursor)', async () => {
    seed(2_600, 0)
    await drain(100)
    expect(h.reads).toBeLessThanOrEqual(100)
  })
})

describe('#2 · cursor concurrency — claimed by compare-and-set, never moved backwards', () => {
  it('two OVERLAPPING invocations take DIFFERENT windows (no record attempted by both); the cursor ends after both', async () => {
    seed(200, 0)
    await Promise.all([drain(40), drain(40)])
    expect(h.attempts.size).toBe(80)                                    // 80 distinct records…
    expect([...h.attempts.values()].every(n => n === 1)).toBe(true)     // …each attempted once
    expect(h.cursor.after).toBe(id(79))
    expect(h.cursorHistory).toEqual([id(39), id(79)])                   // forward only
  })

  it('a DELAYED older invocation (read the cursor, then stalled) never writes an older cursor: it claims the next window', async () => {
    seed(200, 0)
    let release!: () => void
    h.pauseCursorRead = new Promise<void>(r => { release = r })
    const delayed = drain(40)                                           // reads the cursor (null) … and stalls before claiming
    await new Promise(r => setTimeout(r, 5))
    await drain(40); await drain(40)                                    // newer runs advance the cursor to rec00079
    expect(h.cursor.after).toBe(id(79))
    release()
    await delayed
    // its claim from the stale value failed, it re-read the cursor and took rec00080…rec00119
    expect(h.cursorHistory).toEqual([id(39), id(79), id(119)])
    expect(h.cursor.after).toBe(id(119))
    expect(h.attempts.size).toBe(120)
    expect([...h.attempts.values()].every(n => n === 1)).toBe(true)
  })

  it('overlapping pairs over more records than the batch, with repeated failures: no starvation, no duplicate credit', async () => {
    seed(500, 120)
    let rounds = 0
    while (resolvedIds().length < 380 && rounds < 20) { await Promise.all([drain(50), drain(50)]); rounds++ }
    expect(resolvedIds()).toHaveLength(380)                              // every non-failing record credited
    expect(rounds).toBeLessThanOrEqual(Math.ceil(500 / 100))            // one lap of paired runs
    expect([...h.credited.values()].every(n => n === 1)).toBe(true)      // never credited twice
    expect(h.credited.size).toBe(380)
    expect(pending()).toBe(120)                                          // the failing ones stay pending (retried, not lost)
    // the failing records keep being attempted lap after lap — they never block the rest
    await Promise.all([drain(50), drain(50)])
    expect(Math.max(...[...h.failing].map(f => h.attempts.get(f) ?? 0))).toBeGreaterThanOrEqual(1)
  })

  it('wrapping: with every record failing, paired runs keep turning laps and every record keeps its turn', async () => {
    seed(130, 130)
    for (let i = 0; i < 5; i++) await Promise.all([drain(30), drain(30)])     // 300 attempts over 130 records
    const counts = [...h.attempts.values()]
    expect(h.attempts.size).toBe(130)                                        // nobody starved
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1)  // turns are even round the queue
    expect(h.credited.size).toBe(0)
  })
})
