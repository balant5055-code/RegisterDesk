// P2.3 O-3 — OPT-IN real-emulator verification of the WP-10 counting port (createEmulatorFirestoreCounter).
//
// Runs ONLY when BOTH variables are set explicitly, and only for a LOOPBACK host and a `demo-` project:
//   RD_COUNTER_EMULATOR_HOST=127.0.0.1:<port>   RD_COUNTER_EMULATOR_PROJECT=demo-rdinv-<name>
// Otherwise the whole suite is SKIPPED (the default in every normal test run). A configured but unreachable
// emulator is also skipped; a configured NON-loopback host or NON-demo project FAILS (never silently skipped).
// It never reads .env.local or any env file, and never uses FIRESTORE_EMULATOR_HOST (so no other suite or SDK is
// redirected). Run it ALONE against a DEDICATED Firestore emulator — it seeds data and refuses a non-empty project.
//
// What it proves against the real emulator:
//   1. the real POST …/documents:runAggregationQuery response shape (one row with result.aggregateFields.n.integerValue
//      as a decimal string, plus readTime and done: true) — the shape emulatorCounter.ts parses;
//   2. the counts equal an independent oracle over the seeded documents, for every query shape WP-10 issues
//      (whole collection; one / three equality filters) — including zero;
//   3. the counter WRITES NOTHING: every request it sends is that one POST, and the documents (names, fields and
//      update times) are identical before and after;
//   4. the WP-10 cross-check over real counts: matched ⇒ complete; an extra document only in Firestore ⇒ mismatch.

import { beforeAll, describe, expect, it } from 'vitest'
import { isDedicatedInventoryProject, parseLoopbackHost, InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import { documentsBase } from '@/features/media-studio/inventory/emulatorFirestore'
import { createEmulatorSeeder } from '@/features/media-studio/inventory/extraction/emulatorSeeder'
import { createEmulatorFirestoreCounter } from '@/features/media-studio/inventory/extraction/emulatorCounter'
import { COUNT_STATUSES, type CountQuery } from '@/features/media-studio/inventory/extraction/countCrossCheck'
import { createFakeFirestoreSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { extractFirestoreMetadata } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { isDatasetComplete } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { mainWorld } from './helpers/extractionWorld'

/* eslint-disable @typescript-eslint/no-explicit-any */
const HOST_VAR = process.env.RD_COUNTER_EMULATOR_HOST
const PROJECT_VAR = process.env.RD_COUNTER_EMULATOR_PROJECT
const configured = !!HOST_VAR && !!PROJECT_VAR
const host = configured ? parseLoopbackHost(HOST_VAR!) : null
const configValid = configured && !!host && isDedicatedInventoryProject(PROJECT_VAR!)

/** A configured, valid emulator that answers on its root within 2 s; never throws. */
async function reachable(): Promise<boolean> {
  if (!configValid) return false
  try { const r = await fetch(`http://${host!.hostPort}/`, { signal: AbortSignal.timeout(2000) }); return r.ok } catch { return false }
}
const up = await reachable()
if (configured && configValid && !up) console.warn(`[O-3] RD_COUNTER_EMULATOR_HOST=${HOST_VAR} is not reachable — the real-emulator counter suite is SKIPPED`)

describe.runIf(configured && !configValid)('O-3 · refused configuration', () => {
  it('a configured target must be a loopback host and a demo- project', () => {
    throw new Error('RD_COUNTER_EMULATOR_HOST must be loopback host:port and RD_COUNTER_EMULATOR_PROJECT a dedicated demo-rdinv- project')
  })
})

describe.runIf(configValid && up)('O-3 · WP-10 counter against a REAL Firestore emulator (opt-in)', { timeout: 60_000 }, () => {
  // A skipped suite's body still runs at collection: when unconfigured these are inert placeholders (loopback, demo-;
  // nothing is contacted at construction and no test body runs).
  const hostPort = host?.hostPort ?? '127.0.0.1:9'
  const projectId = configValid ? PROJECT_VAR! : 'demo-rdinv-o3-unconfigured'
  const base = documentsBase(hostPort, projectId)
  const world = mainWorld()
  const galleries = world.collections.mediaGalleries as Record<string, Record<string, unknown>>
  const assets = world.collections.mediaAssets as Record<string, Record<string, unknown>>
  const EXTRA_ID = 'o3-extra-asset'

  /** Every request the counter sends, with the raw JSON body it received. */
  const seen: Array<{ method: string; url: string; status: number; body: unknown }> = []
  const recordingFetch = (async (url: string, init: RequestInit) => {
    const res = await fetch(url, init)
    seen.push({ method: String(init?.method ?? 'GET'), url, status: res.status, body: await res.clone().json() })
    return res
  }) as unknown as typeof fetch
  const counter = createEmulatorFirestoreCounter({ hostPort, projectId, fetchImpl: recordingFetch })

  /** Independent oracle: the seeded raw documents, filtered in memory. */
  const oracle = (q: CountQuery, extra: Record<string, Record<string, unknown>> = {}) => {
    const all = q.collection === 'mediaGalleries' ? galleries : { ...assets, ...extra }
    return Object.values(all).filter(d => q.equals.every(([k, v]) => d[k] === v)).length
  }

  /** Every document of a collection — name, fields and update time (the write evidence). Read-only GET. */
  const snapshot = async (collection: string) => {
    const res = await fetch(`${base}/${collection}?pageSize=300`, { headers: { Authorization: 'Bearer owner' } })
    expect(res.ok).toBe(true)
    const j = await res.json() as { documents?: Array<{ name: string; fields: unknown; updateTime: string; createTime: string }> }
    return (j.documents ?? []).map(d => ({ name: d.name, fields: d.fields, updateTime: d.updateTime, createTime: d.createTime })).sort((a, b) => (a.name < b.name ? -1 : 1))
  }

  beforeAll(async () => {
    const seeder = createEmulatorSeeder({ hostPort, projectId })
    // Never mix with data this suite did not create: a dedicated, EMPTY project is required.
    if (!(await seeder.isEmpty())) throw new Error(`[O-3] project ${projectId} on ${hostPort} is not empty — use a dedicated, fresh emulator`)
    for (const [id, d] of Object.entries(galleries)) await seeder.write('mediaGalleries', id, d)
    for (const [id, d] of Object.entries(assets)) await seeder.write('mediaAssets', id, d)
    expect((await snapshot('mediaGalleries')).length).toBe(Object.keys(galleries).length)
    expect((await snapshot('mediaAssets')).length).toBe(Object.keys(assets).length)
  })

  // Every query shape WP-10 issues, over every seeded pair and status — plus pairs that must count zero.
  const pairs = () => {
    const set = new Map<string, [string, string]>()
    for (const g of Object.values(galleries)) set.set(`${g.organizerUid}/${g.eventId}`, [String(g.organizerUid), String(g.eventId)])
    set.set('org9/evZ', ['org9', 'evZ']); set.set('org1/evD', ['org1', 'evD'])       // nobody / the wrong owner
    return [...set.values()]
  }
  const queries = (): CountQuery[] => [
    { collection: 'mediaGalleries', equals: [] },
    ...COUNT_STATUSES.map(s => ({ collection: 'mediaAssets' as const, equals: [['status', s]] as Array<[string, string]> })),
    ...pairs().flatMap(([o, e]) => COUNT_STATUSES.map(s => ({ collection: 'mediaAssets' as const, equals: [['organizerUid', o], ['eventId', e], ['status', s]] as Array<[string, string]> }))),
    { collection: 'mediaAssets', equals: [['organizerUid', 'org1']] },
  ]

  it('the real :runAggregationQuery response has the shape the counter parses, and every count equals the oracle', async () => {
    seen.length = 0
    const qs = queries()
    let nonZero = 0
    for (const q of qs) {
      const n = await counter.count(q)
      expect(n, JSON.stringify(q)).toBe(oracle(q))
      if (n > 0) nonZero++
    }
    expect(nonZero).toBeGreaterThan(3)                                                    // the matrix is not trivially zero
    expect(seen).toHaveLength(qs.length)
    for (const r of seen) {
      expect(r.status).toBe(200)
      expect(Array.isArray(r.body)).toBe(true)
      const rows = r.body as any[]
      const results = rows.filter(x => x && x.result)
      expect(results).toHaveLength(1)
      // Observed on the real emulator (v1.22.0): ONE row { result, readTime, done: true } — `done` is the stream's end marker.
      for (const row of rows) {
        for (const k of Object.keys(row)) expect(['result', 'readTime', 'done', 'explainMetrics', 'transaction']).toContain(k)
        if ('done' in row) expect(row.done).toBe(true)
      }
      expect(Object.keys(results[0].result)).toEqual(['aggregateFields'])
      expect(Object.keys(results[0].result.aggregateFields)).toEqual(['n'])
      expect(results[0].result.aggregateFields.n).toEqual({ integerValue: expect.stringMatching(/^\d+$/) })
      expect(typeof results[0].readTime).toBe('string')
      expect(Number.isNaN(Date.parse(results[0].readTime))).toBe(false)
    }
    // the exact documented values of the seeded world (independent of the oracle code)
    expect(await counter.count({ collection: 'mediaGalleries', equals: [] })).toBe(7)
    expect(await counter.count({ collection: 'mediaAssets', equals: [['status', 'ready']] })).toBe(8)
  })

  it('the counter WRITES NOTHING: only POST :runAggregationQuery is sent and every document is unchanged', async () => {
    const before = { g: await snapshot('mediaGalleries'), a: await snapshot('mediaAssets') }
    seen.length = 0
    for (const q of queries()) await counter.count(q)
    const after = { g: await snapshot('mediaGalleries'), a: await snapshot('mediaAssets') }
    expect(after).toEqual(before)                                                         // names, fields, create AND update times
    expect(seen.length).toBeGreaterThan(0)
    for (const r of seen) { expect(r.method).toBe('POST'); expect(r.url).toBe(`${base}:runAggregationQuery`) }
  })

  it('a query off the allow-list never reaches the emulator', async () => {
    seen.length = 0
    await expect(counter.count({ collection: 'mediaAssets', equals: [['status', 'failed']] })).rejects.toThrow(InventoryTripwireError)
    await expect(counter.count({ collection: 'mediaAssets', equals: [['uploadedBy', 'x']] })).rejects.toThrow(InventoryTripwireError)
    await expect(counter.count({ collection: 'registrations' as any, equals: [] })).rejects.toThrow(InventoryTripwireError)
    expect(seen).toEqual([])
  })

  it('WP-10 over REAL counts: the seeded world cross-checks as matched (complete); an extra Firestore document is a blocking mismatch', async () => {
    const extract = () => extractFirestoreMetadata({ source: createFakeFirestoreSource(world.collections), start: { projectId: 'demo-rdinv-test', environment: 'emulator' }, counter, retry: { sleep: async () => {} } })
    const d = await extract()
    expect(d.extraction.firestore.state).toBe('exhausted')
    expect(d.incomplete.filter(i => /^count /.test(i.reason))).toEqual([])
    expect(d.findings.filter(f => f.code === 'COUNT_EXCEEDS_EXTRACTED')).toEqual([])
    expect(isDatasetComplete({ ...d, extraction: { ...d.extraction, r2: { ...d.extraction.r2, state: 'complete' } } })).toBe(true)

    // A document the extraction did not see (it exists only in the emulator) must block, never pass.
    const extra = { assetId: EXTRA_ID, organizerUid: 'org1', eventId: 'evA', eventSlug: 'race-a-Ab12', status: 'ready', visibility: 'PUBLIC' }
    await createEmulatorSeeder({ hostPort, projectId }).write('mediaAssets', EXTRA_ID, extra)
    expect(await counter.count({ collection: 'mediaAssets', equals: [['organizerUid', 'org1'], ['eventId', 'evA'], ['status', 'ready']] })).toBe(oracle({ collection: 'mediaAssets', equals: [['organizerUid', 'org1'], ['eventId', 'evA'], ['status', 'ready']] }, { [EXTRA_ID]: extra }))
    const m = await extract()
    expect(m.incomplete.some(i => /^count mismatch: assets of event evA \(ready\)/.test(i.reason) && i.resumable === false)).toBe(true)
  })
})
