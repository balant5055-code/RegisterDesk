// RD-STORAGE-09 · P2.3 WP-8 — bounded retry of transient per-event Firestore errors.
//
//   • the policy: bounded attempts, exponential capped backoff, refused (not clamped) when out of range
//   • only TRANSIENT failures are retried; permanent ones are final at once; a tripwire is never retried
//   • success after retry yields exactly the clean result: no duplicate records, other events read once
//   • exhaustion keeps the previous behaviour (last cause + non-resumable incomplete entry)
//   • global reads (business configuration, gallery listing) are unchanged — not retried

import { describe, expect, it } from 'vitest'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import { validateDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { extractFirestoreMetadata, type FirestoreMetadataSource } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { FakeSourceError, createFakeFirestoreCounter, createFakeFirestoreSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import {
  DEFAULT_TRANSIENT_RETRY, RETRY_CEILING, isTransientSourceError, resolveRetryPolicy, retryDelayMs, retryTransientRead,
} from '@/features/media-studio/inventory/extraction/transientRetry'
import { mainWorld } from './helpers/extractionWorld'

const START = { projectId: 'demo-rdinv-test', environment: 'emulator' as const }
const noSleep = () => { const slept: number[] = []; return { slept, sleep: async (ms: number) => { slept.push(ms) } } }

/** A fake source whose reads fail per path for the first `n` calls (then behave normally); counts every call. */
function flaky(failFirst: Record<string, { n: number; err: () => Error }>, extra: { hangFirst?: Record<string, number> } = {}) {
  const calls: Record<string, number> = {}
  const src = createFakeFirestoreSource(mainWorld().collections, {
    onCall: () => {},
    fail: path => {
      calls[path] = (calls[path] ?? 0) + 1
      const f = failFirst[path]
      return f && calls[path] <= f.n ? f.err() : null
    },
    hang: path => {
      const h = extra.hangFirst?.[path]
      if (!h) return false
      const k = `hang:${path}`
      calls[k] = (calls[k] ?? 0) + 1
      return calls[k] <= h
    },
  })
  return { src, calls }
}
const clean = () => extractFirestoreMetadata({ source: createFakeFirestoreSource(mainWorld().collections), start: START, now: () => 0 })
const strip = (d: Awaited<ReturnType<typeof clean>>) => ({ records: d.records, findings: d.findings, totals: d.totals, errors: d.errors, incomplete: d.incomplete })

describe('WP-8 · the policy', () => {
  it('defaults are bounded: 3 attempts, 500 ms → 1 s (cap 4 s)', () => {
    expect(DEFAULT_TRANSIENT_RETRY).toEqual({ maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 4_000 })
    const p = resolveRetryPolicy()
    expect([1, 2, 3, 4, 5].map(n => retryDelayMs(p, n))).toEqual([500, 1_000, 2_000, 4_000, 4_000])
  })
  it('an out-of-range policy is REFUSED, never clamped', () => {
    for (const bad of [{ maxAttempts: 0 }, { maxAttempts: RETRY_CEILING.maxAttempts + 1 }, { maxAttempts: 2.5 }, { baseDelayMs: -1 },
      { maxDelayMs: RETRY_CEILING.maxDelayMs + 1 }, { baseDelayMs: 2_000, maxDelayMs: 1_000 }, { maxAttempts: Number.NaN }]) {
      expect(() => resolveRetryPolicy(bad)).toThrow(/retry policy refused/)
    }
  })
  it('only transient failures are retryable; a tripwire never is', () => {
    for (const c of [429, 500, 502, 503, 504, 'TIMEOUT', 'UNAVAILABLE', 'deadline-exceeded', 'RESOURCE_EXHAUSTED', 'ABORTED', 'INTERNAL']) {
      expect(isTransientSourceError(Object.assign(new Error('x'), { code: c }))).toBe(true)
    }
    for (const c of [400, 401, 403, 404, 409, 'PERMISSION_DENIED', 'NOT_FOUND', 'UNAUTHENTICATED', undefined]) {
      expect(isTransientSourceError(Object.assign(new Error('x'), { code: c }))).toBe(false)
    }
    expect(isTransientSourceError(Object.assign(new InventoryTripwireError('trip'), { code: 503 }))).toBe(false)
    expect(isTransientSourceError(null)).toBe(false)
  })
})

describe('WP-8 · retryTransientRead', () => {
  const p = resolveRetryPolicy()
  const err = (code: string | number) => Object.assign(new Error('e'), { code })
  it('success on the first attempt: no sleep', async () => {
    const s = noSleep()
    expect(await retryTransientRead(async () => 7, p, s.sleep)).toEqual({ ok: true, value: 7, attempts: 1 })
    expect(s.slept).toEqual([])
  })
  it('transient failures then success: recovers, backoff 500 → 1000', async () => {
    const s = noSleep(); let n = 0
    const r = await retryTransientRead(async () => { if (++n < 3) throw err(503); return 'ok' }, p, s.sleep)
    expect(r).toEqual({ ok: true, value: 'ok', attempts: 3 })
    expect(s.slept).toEqual([500, 1_000])
  })
  it('exhaustion: exactly maxAttempts calls, the LAST error returned, marked transient', async () => {
    const s = noSleep(); let n = 0
    const r = await retryTransientRead(async () => { n++; throw err(`UNAVAILABLE`) }, p, s.sleep)
    expect(n).toBe(3)
    expect(r).toMatchObject({ ok: false, attempts: 3, transient: true })
    expect(s.slept).toEqual([500, 1_000])
  })
  it('a permanent failure is final at once (one call, no sleep)', async () => {
    const s = noSleep(); let n = 0
    const r = await retryTransientRead(async () => { n++; throw err(403) }, p, s.sleep)
    expect(n).toBe(1)
    expect(r).toMatchObject({ ok: false, attempts: 1, transient: false })
    expect(s.slept).toEqual([])
  })
  it('a tripwire is re-thrown at once, never retried', async () => {
    let n = 0
    await expect(retryTransientRead(async () => { n++; throw new InventoryTripwireError('unexpected field') }, p, noSleep().sleep)).rejects.toBeInstanceOf(InventoryTripwireError)
    expect(n).toBe(1)
  })
})

describe('WP-8 · extraction', () => {
  it('a transient event read RECOVERS: the dataset equals a clean extraction (no error, no incomplete)', async () => {
    const s = noSleep()
    const { src, calls } = flaky({ 'events/race-b-Ab12': { n: 2, err: () => new FakeSourceError(503, 'CANARY upstream') } })
    const d = await extractFirestoreMetadata({ source: src, start: START, retry: { sleep: s.sleep } })
    expect(strip(d)).toEqual(strip(await clean()))
    expect(calls['events/race-b-Ab12']).toBe(3)
    expect(calls['events/race-a-Ab12']).toBe(1)                                          // other events read once
    expect(s.slept).toEqual([500, 1_000])
    expect(validateDataset(JSON.parse(JSON.stringify(d))).ok).toBe(true)
  })

  it('a transient LATER asset page recovers without duplicating a record (same page re-read)', async () => {
    const base = await extractFirestoreMetadata({ source: createFakeFirestoreSource(mainWorld().collections), start: { ...START, limits: { galleryPageSize: 2 } }, now: () => 0 })
    // the second page of race-a's ready assets (cursor = the 2nd ready asset id)
    const readyA = base.records.mediaAssets.filter(a => a.eventId === 'evA' && a.status === 'ready').map(a => a.id).sort()
    const page2 = `query:mediaAssets:org1,evA,ready:${readyA[1]}`
    const { src, calls } = flaky({ [page2]: { n: 1, err: () => Object.assign(new Error('t'), { code: 'UNAVAILABLE' }) } })
    const d = await extractFirestoreMetadata({ source: src, start: { ...START, limits: { galleryPageSize: 2 } }, now: () => 0, retry: { sleep: noSleep().sleep }, counter: createFakeFirestoreCounter(mainWorld().collections) })
    expect(calls[page2]).toBe(2)
    expect(d.records.mediaAssets.map(a => a.id).sort()).toEqual(base.records.mediaAssets.map(a => a.id).sort())
    expect(new Set(d.records.mediaAssets.map(a => a.id)).size).toBe(d.records.mediaAssets.length)
    expect(d.incomplete).toEqual([]); expect(d.errors).toEqual([])
  })

  it('a timed-out read is retried (bounded by its own per-call timeout) and recovers', async () => {
    const { src, calls } = flaky({}, { hangFirst: { 'mediaSettings/org2': 1 } })
    const d = await extractFirestoreMetadata({ source: src, start: { ...START, limits: { perCallTimeoutMs: 50 } }, now: () => 0, retry: { sleep: noSleep().sleep }, counter: createFakeFirestoreCounter(mainWorld().collections) })
    expect(calls['hang:mediaSettings/org2']).toBe(2)
    expect(d.errors).toEqual([]); expect(d.incomplete).toEqual([])
    expect(d.records.mediaSettings).toHaveLength(2)
  })

  it('EXHAUSTION keeps the previous behaviour: last cause + non-resumable incomplete; exactly maxAttempts calls', async () => {
    const s = noSleep()
    const { src, calls } = flaky({ 'events/race-b-Ab12': { n: 99, err: () => new FakeSourceError(503, 'CANARY upstream detail') } })
    const d = await extractFirestoreMetadata({ source: src, start: START, now: () => 0, retry: { sleep: s.sleep } })
    expect(calls['events/race-b-Ab12']).toBe(3)
    expect(d.errors).toEqual([{ stage: 'firestore', where: 'events/race-b-Ab12', cause: 'HTTP_503' }])
    expect(d.incomplete).toContainEqual({ stage: 'firestore', reason: 'event race-b-Ab12 unreadable', resumable: false })
    expect(JSON.stringify(d)).not.toMatch(/CANARY/)
    expect(d.extraction.firestore.state).toBe('exhausted')                                   // the walk itself completed
  })

  it('a configured policy is honoured (maxAttempts 5) and still bounded', async () => {
    const { src, calls } = flaky({ 'events/race-c-Ab12': { n: 99, err: () => new FakeSourceError(429, 'x') } })
    await extractFirestoreMetadata({ source: src, start: START, now: () => 0, retry: { maxAttempts: 5, sleep: noSleep().sleep } })
    expect(calls['events/race-c-Ab12']).toBe(5)
  })

  it('a PERMANENT failure (403) is recorded at once — one call, no retry', async () => {
    const { src, calls } = flaky({ 'events/race-b-Ab12': { n: 99, err: () => new FakeSourceError(403, 'denied') } })
    const d = await extractFirestoreMetadata({ source: src, start: START, now: () => 0, retry: { sleep: noSleep().sleep } })
    expect(calls['events/race-b-Ab12']).toBe(1)
    expect(d.errors).toEqual([{ stage: 'firestore', where: 'events/race-b-Ab12', cause: 'HTTP_403' }])
  })

  it('a TRIPWIRE from the source aborts the extraction at once — never retried', async () => {
    const { src, calls } = flaky({ 'events/race-a-Ab12': { n: 99, err: () => new InventoryTripwireError('unexpected field') } })
    await expect(extractFirestoreMetadata({ source: src, start: START, now: () => 0, retry: { sleep: noSleep().sleep } })).rejects.toBeInstanceOf(InventoryTripwireError)
    expect(calls['events/race-a-Ab12']).toBe(1)
  })

  it('global reads are unchanged — business configuration and the gallery listing are NOT retried', async () => {
    const { src, calls } = flaky({
      'system/businessConfiguration': { n: 99, err: () => new FakeSourceError(503, 'x') },
      'query:mediaGalleries::': { n: 99, err: () => new FakeSourceError(503, 'x') },
    })
    const d = await extractFirestoreMetadata({ source: src, start: START, now: () => 0, retry: { sleep: noSleep().sleep } })
    expect(calls['system/businessConfiguration']).toBe(1)
    expect(calls['query:mediaGalleries::']).toBe(1)
    expect(d.incomplete).toContainEqual({ stage: 'firestore', reason: 'gallery listing failed', resumable: true })
  })

  it('an invalid retry policy is refused BEFORE any source read', async () => {
    let reads = 0
    const inner = createFakeFirestoreSource(mainWorld().collections)
    const counting: FirestoreMetadataSource = {
      identity: () => inner.identity(),
      getDocument: (...a: Parameters<FirestoreMetadataSource['getDocument']>) => { reads++; return inner.getDocument(...a) },
      queryPage: (...a: Parameters<FirestoreMetadataSource['queryPage']>) => { reads++; return inner.queryPage(...a) },
    }
    await expect(extractFirestoreMetadata({ source: counting, start: START, retry: { maxAttempts: 0 } })).rejects.toThrow(/retry policy refused/)
    expect(reads).toBe(0)
  })
})
