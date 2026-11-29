// RD-STORAGE-09 · P2.3 WP-10 — independent count() completeness cross-check.
//
//   • runs ONLY when the Firestore walk reaches `exhausted`; it can only ADD incompleteness (or a notice)
//   • galleries (whole collection) and assets per (organizer, event, status) must match EXACTLY
//   • collection-wide per status: higher → non-blocking COUNT_EXCEEDS_EXTRACTED notice; lower → blocking
//   • missing counter, count failure, invalid count, a counter reading as someone else → non-resumable incomplete
//   • the importer refuses every blocked dataset; a matched (or notice-only) one imports
//   • the counting port is separate: the extraction source surface is unchanged; both ports trip on anything else
//   • the emulator counter can issue exactly one request shape, to a loopback demo- emulator only

import { afterEach, describe, expect, it } from 'vitest'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import { isDatasetComplete, validateDataset, type SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { FIRESTORE_SOURCE_SURFACE, extractFirestoreMetadata, type FirestoreMetadataSource } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { extractR2Metadata } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { FakeSourceError, createFakeFirestoreCounter, createFakeFirestoreSource, createFakeR2MetadataSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { FIRESTORE_COUNT_SURFACE, assertAllowedCount, checkCount, counterIdentityMatches } from '@/features/media-studio/inventory/extraction/countCrossCheck'
import { assertAllowedCountRequest, createEmulatorFirestoreCounter } from '@/features/media-studio/inventory/extraction/emulatorCounter'
import { ImportRefusal, importDataset } from '@/features/media-studio/inventory/extraction/datasetImporter'
import { createEmulatorSeeder } from '@/features/media-studio/inventory/extraction/emulatorSeeder'
import { signArtifact } from '@/features/media-studio/inventory/integrity'
import { buildExtractionWorld, mainWorld } from './helpers/extractionWorld'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { TEST_INTEGRITY_KEY, sealDataset } from './helpers/integrityTestKey'

const PROJECT = 'demo-rdinv-test'
const START = { projectId: PROJECT, environment: 'emulator' as const }
const noSleep = { sleep: async () => {} }
const servers: FakeFirestoreRest[] = []
afterEach(async () => { while (servers.length) await servers.pop()!.close() })

type World = ReturnType<typeof mainWorld>
async function extract(w: World, counter: Parameters<typeof extractFirestoreMetadata>[0]['counter'], extra: Partial<Parameters<typeof extractFirestoreMetadata>[0]> = {}) {
  return extractFirestoreMetadata({ source: createFakeFirestoreSource(w.collections), start: START, counter, retry: noSleep, ...extra })
}
const countReasons = (d: SanitizedDataset) => d.incomplete.filter(i => /^count /.test(i.reason))
async function importIt(d: SanitizedDataset, w: World) {
  const full = await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY })
  const server = await startFakeFirestoreRest(PROJECT, {}, { writable: true }); servers.push(server)
  const seeder = createEmulatorSeeder({ hostPort: server.hostPort, projectId: PROJECT })
  return { full, run: () => importDataset({ raw: signArtifact('dataset', full, TEST_INTEGRITY_KEY), integrityKey: TEST_INTEGRITY_KEY, seeder }) }
}

describe('WP-10 · matching counts', () => {
  it('a counted extraction that matches is complete and imports; no notice, no count entry', async () => {
    const w = mainWorld()
    const calls: string[] = []
    const d = await extract(w, createFakeFirestoreCounter(w.collections, { onCall: c => calls.push(c) }))
    expect(countReasons(d)).toEqual([])
    expect(d.findings.filter(f => f.code === 'COUNT_EXCEEDS_EXTRACTED')).toEqual([])
    const pairs = new Set(d.records.galleries.filter(g => g.organizerUid && g.eventId).map(g => `${g.organizerUid}/${g.eventId}`)).size
    expect(calls).toHaveLength(1 + pairs * 3 + 3)                                         // galleries + per-pair×3 + collection-wide×3
    const { full, run } = await importIt(d, w)
    expect(isDatasetComplete(full)).toBe(true)
    expect((await run()).complete).toBe(true)
  })

  it('EMPTY collections: 0 = 0 everywhere — matched and complete', async () => {
    const w = buildExtractionWorld([])
    const d = await extract(w as World, createFakeFirestoreCounter(w.collections))
    expect(d.extraction.firestore.state).toBe('exhausted')
    expect(d.records.galleries).toEqual([]); expect(d.incomplete).toEqual([]); expect(d.errors).toEqual([])
    expect(validateDataset(JSON.parse(JSON.stringify(d))).ok).toBe(true)
  })
})

describe('WP-10 · mismatches block', () => {
  it('gallery total differs → non-resumable entry; the importer refuses', async () => {
    const w = mainWorld()
    const d = await extract(w, createFakeFirestoreCounter(w.collections, { adjust: (c, n) => (c === 'count:mediaGalleries:' ? n + 1 : n) }))
    expect(countReasons(d)).toEqual([{ stage: 'firestore', reason: `count mismatch: mediaGalleries counted ${d.records.galleries.length + 1}, extracted ${d.records.galleries.length}`, resumable: false }])
    const { run } = await importIt(d, w)
    await expect(run()).rejects.toThrow(ImportRefusal)
  })

  it('a per-pair, per-status count differs (a truncated listing still reporting exhausted) → blocked', async () => {
    const w = mainWorld()
    const d = await extract(w, createFakeFirestoreCounter(w.collections, { adjust: (c, n) => (c === 'count:mediaAssets:org1,evA,ready' ? n + 2 : n) }))
    expect(d.extraction.firestore.state).toBe('exhausted')                                 // the walk itself looked complete
    expect(countReasons(d)).toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/^count mismatch: assets of event evA \(ready\): counted \d+, extracted \d+$/), resumable: false }))
    expect(isDatasetComplete({ ...d, extraction: { ...d.extraction, r2: { ...d.extraction.r2, state: 'complete' } } })).toBe(false)
  })

  it('collection-wide HIGHER than extracted → a non-blocking notice only; still complete and importable', async () => {
    const w = mainWorld()
    const d = await extract(w, createFakeFirestoreCounter(w.collections, { adjust: (c, n) => (c === 'count:mediaAssets:ready' ? n + 4 : n) }))
    expect(countReasons(d)).toEqual([])
    expect(d.findings).toContainEqual({ code: 'COUNT_EXCEEDS_EXTRACTED', collection: 'mediaAssets', id: 'ready' })
    expect(validateDataset(JSON.parse(JSON.stringify(d))).ok).toBe(true)
    const { run } = await importIt(d, w)
    const r = await run()
    expect(r.complete).toBe(true)
    expect(r.findings.COUNT_EXCEEDS_EXTRACTED).toBe(1)
  })

  it('collection-wide LOWER than extracted → blocked', async () => {
    const w = mainWorld()
    const d = await extract(w, createFakeFirestoreCounter(w.collections, { adjust: (c, n) => (c === 'count:mediaAssets:pending' ? Math.max(0, n - 1) : n) }))
    expect(countReasons(d)).toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/^count mismatch: mediaAssets \(pending\) collection total \d+ is lower than extracted \d+$/), resumable: false }))
  })

  it('a gallery whose organizer changed after extraction no longer matches → blocked', async () => {
    const w = mainWorld()
    const inner = createFakeFirestoreSource(w.collections)
    let listings = 0
    const src: FirestoreMetadataSource = {
      identity: () => inner.identity(),
      getDocument: (...a: Parameters<FirestoreMetadataSource['getDocument']>) => inner.getDocument(...a),
      queryPage: async q => {
        const rows = await inner.queryPage(q)
        if (q.collection === 'mediaGalleries' && q.startAfterId === null && ++listings === 2) return rows.map(r => (r.id === 'g01' ? { ...r, data: { ...r.data, organizerUid: 'someone-else' } } : r))
        return rows
      },
    }
    const d = await extractFirestoreMetadata({ source: src, start: START, counter: createFakeFirestoreCounter(w.collections), retry: noSleep })
    expect(countReasons(d)).toContainEqual({ stage: 'firestore', reason: 'count mismatch: gallery g01 no longer matches its extracted organizer', resumable: false })
  })
})

describe('WP-10 · missing counter, failures, identity', () => {
  it('no counter supplied → non-resumable entry; the importer refuses', async () => {
    const w = mainWorld()
    const d = await extract(w, undefined)
    expect(d.incomplete).toContainEqual({ stage: 'firestore', reason: 'count cross-check unavailable: no counter was supplied', resumable: false })
    const { run } = await importIt(d, w)
    await expect(run()).rejects.toThrow(ImportRefusal)
  })

  it('a count FAILURE (permanent) → error + entry at once; counting stops', async () => {
    const w = mainWorld()
    const calls: string[] = []
    const d = await extract(w, createFakeFirestoreCounter(w.collections, { onCall: c => calls.push(c), fail: c => (c === 'count:mediaGalleries:' ? new FakeSourceError(403, 'CANARY denied') : null) }))
    expect(calls).toEqual(['count:mediaGalleries:'])
    expect(d.errors).toContainEqual({ stage: 'firestore', where: 'count:mediaGalleries', cause: 'HTTP_403' })
    expect(d.incomplete).toContainEqual({ stage: 'firestore', reason: 'count cross-check failed: a count could not be read', resumable: false })
    expect(JSON.stringify(d)).not.toMatch(/CANARY/)
  })

  it('a TRANSIENT count failure is retried (WP-8 policy) and recovers', async () => {
    const w = mainWorld()
    let n = 0
    const d = await extract(w, createFakeFirestoreCounter(w.collections, { fail: c => (c === 'count:mediaAssets:ready' && ++n <= 2 ? new FakeSourceError(503, 'x') : null) }))
    expect(n).toBe(3)
    expect(countReasons(d)).toEqual([]); expect(d.errors).toEqual([])
  })

  it('a transient failure that persists is exhausted after maxAttempts and blocks', async () => {
    const w = mainWorld()
    let n = 0
    const d = await extract(w, createFakeFirestoreCounter(w.collections, { fail: c => (c === 'count:mediaAssets:deleted' ? (n++, new FakeSourceError(503, 'x')) : null) }))
    expect(n).toBe(3)
    expect(d.errors).toContainEqual({ stage: 'firestore', where: 'count:mediaAssets:<all:deleted>', cause: 'HTTP_503' })
  })

  it.each([[-1], [1.5], [Number.NaN], [Number.MAX_SAFE_INTEGER + 2]])('an invalid count (%s) is a failure, never a match', async bad => {
    const w = mainWorld()
    const d = await extract(w, createFakeFirestoreCounter(w.collections, { adjust: (c, n) => (c === 'count:mediaGalleries:' ? bad : n) }))
    expect(d.errors).toContainEqual({ stage: 'firestore', where: 'count:mediaGalleries', cause: 'INVALID_COUNT' })
  })

  it('a counter that does not read as the source is refused before any count', async () => {
    const w = mainWorld()
    const calls: string[] = []
    const d = await extract(w, createFakeFirestoreCounter(w.collections, {
      onCall: c => calls.push(c),
      identity: () => ({ kind: 'impersonated-service-account', verified: true, principal: 'x@y.iam.gserviceaccount.com', projectId: 'p', databaseId: '(default)' }),
    }))
    expect(calls).toEqual([])
    expect(d.incomplete).toContainEqual({ stage: 'firestore', reason: 'count cross-check refused: the counter does not read as the extraction source', resumable: false })
    expect(counterIdentityMatches({ kind: 'impersonated-service-account', verified: true, principal: 'a', projectId: 'p', databaseId: '(default)' },
      { kind: 'impersonated-service-account', verified: true, principal: 'b', projectId: 'p', databaseId: '(default)' })).toBe(false)
  })

  it('runs ONLY when the walk is exhausted: an in-progress run makes no count call', async () => {
    const w = mainWorld()
    const calls: string[] = []
    const d = await extract(w, createFakeFirestoreCounter(w.collections, { onCall: c => calls.push(c) }), { start: { ...START, limits: { maxGalleriesPerRun: 2 } } })
    expect(d.extraction.firestore.state).toBe('in_progress')
    expect(calls).toEqual([])
    expect(countReasons(d)).toEqual([])
  })
})

describe('WP-10 · surfaces and guards', () => {
  it('the extraction source surface is UNCHANGED; the counter has its own two-member surface; both trip on anything else', () => {
    expect([...FIRESTORE_SOURCE_SURFACE]).toEqual(['identity', 'getDocument', 'queryPage'])
    expect([...FIRESTORE_COUNT_SURFACE]).toEqual(['identity', 'count'])
    const c = createFakeFirestoreCounter(mainWorld().collections)
    expect(Object.keys(c).sort()).toEqual(['count', 'identity'])
    for (const m of ['queryPage', 'getDocument', 'set', 'delete']) expect(() => (c as unknown as Record<string, unknown>)[m], m).toThrow(InventoryTripwireError)
  })

  it('the count allow-list: two collections, allowed filter fields, safe values, allowed statuses', () => {
    expect(() => assertAllowedCount({ collection: 'mediaAssets', equals: [['organizerUid', 'org1'], ['eventId', 'evA'], ['status', 'ready']] })).not.toThrow()
    for (const q of [
      { collection: 'registrations', equals: [] },
      { collection: 'events', equals: [] },
      { collection: 'mediaGalleries', equals: [['organizerUid', 'org1']] },
      { collection: 'mediaAssets', equals: [['email', 'x']] },
      { collection: 'mediaAssets', equals: [['status', 'failed']] },
      { collection: 'mediaAssets', equals: [['eventId', 'a/b']] },
      { collection: 'mediaAssets', equals: [['eventId', 'a'], ['eventId', 'b']] },
    ]) expect(() => assertAllowedCount(q as never), JSON.stringify(q)).toThrow(InventoryTripwireError)
    expect(checkCount(0)).toBe(0)
    expect(() => checkCount('3')).toThrow(/invalid count/)
  })

  it('emulator counter: exactly ONE request shape, loopback + demo- only, count decoded', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return new Response(JSON.stringify([{ result: { aggregateFields: { n: { integerValue: '7' } } }, readTime: 'x' }]), { status: 200 })
    }) as unknown as typeof fetch
    const c = createEmulatorFirestoreCounter({ hostPort: '127.0.0.1:18086', projectId: PROJECT, fetchImpl })
    expect(await c.count({ collection: 'mediaAssets', equals: [['eventId', 'evA'], ['status', 'ready']] })).toBe(7)
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe('http://127.0.0.1:18086/v1/projects/demo-rdinv-test/databases/(default)/documents:runAggregationQuery')
    expect(seen[0].init.method).toBe('POST')
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ structuredAggregationQuery: {
      structuredQuery: { from: [{ collectionId: 'mediaAssets' }], where: { compositeFilter: { op: 'AND', filters: [
        { fieldFilter: { field: { fieldPath: 'eventId' }, op: 'EQUAL', value: { stringValue: 'evA' } } },
        { fieldFilter: { field: { fieldPath: 'status' }, op: 'EQUAL', value: { stringValue: 'ready' } } },
      ] } } },
      aggregations: [{ alias: 'n', count: {} }],
    } })
    expect(() => createEmulatorFirestoreCounter({ hostPort: 'firestore.googleapis.com:443', projectId: PROJECT })).toThrow(/loopback/)
    expect(() => createEmulatorFirestoreCounter({ hostPort: '127.0.0.1:8080', projectId: 'registerdesk-c91a3' })).toThrow(/demo-/)
    const base = 'http://127.0.0.1:8080/v1/projects/demo-rdinv-test/databases/(default)/documents'
    for (const [m, u] of [['POST', `${base}:runQuery`], ['POST', `${base}:commit`], ['GET', `${base}/mediaAssets/x`], ['DELETE', `${base}/mediaAssets/x`]]) {
      expect(() => assertAllowedCountRequest(base, m, u), `${m} ${u}`).toThrow(InventoryTripwireError)
    }
  })

  it('emulator counter: an HTTP error or a malformed count is a failure, never a number', async () => {
    const respond = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch
    await expect(createEmulatorFirestoreCounter({ hostPort: '127.0.0.1:18086', projectId: PROJECT, fetchImpl: respond(503, {}) }).count({ collection: 'mediaGalleries', equals: [] })).rejects.toMatchObject({ code: 503 })
    for (const bad of [[{ result: { aggregateFields: { n: { integerValue: '-1' } } } }], [{ result: {} }], []]) {
      await expect(createEmulatorFirestoreCounter({ hostPort: '127.0.0.1:18086', projectId: PROJECT, fetchImpl: respond(200, bad) }).count({ collection: 'mediaGalleries', equals: [] })).rejects.toMatchObject({ code: 'INVALID_COUNT' })
    }
  })
})
