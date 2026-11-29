// P2.3 WP-1 — OPT-IN real-emulator verification of the Firestore REST source and counter.
//
// Runs ONLY when BOTH variables are set explicitly, for a LOOPBACK host and a `demo-` project:
//   RD_REST_EMULATOR_HOST=127.0.0.1:<port>   RD_REST_EMULATOR_PROJECT=demo-rdinv-<name>
// Otherwise the suite is SKIPPED (the default in every normal run). Configured but unreachable → skipped with a
// warning; configured but NOT loopback / NOT demo- → FAILS. It never reads .env.local or any env file and never
// sets FIRESTORE_EMULATOR_HOST. Use a DEDICATED emulator and project (separate from O-3); a non-empty project is
// refused. It seeds the FULL sensitive world (contacts, passcodes, invite codes, pricing) and proves:
//   1. the REAL server honours the field masks — those values are stored, yet never returned (mask check passes,
//      and the raw responses contain no canary value);
//   2. extraction through the REST source + REST counter equals extraction through the in-memory fake source
//      (records, findings, errors, completeness), also with small pages (cursor / pagination);
//   3. a missing document is null; the counts equal an oracle; only the four permitted shapes are ever sent and
//      no document changes (no writes);
//   4. the database metadata GET — if the emulator implements projects.databases.get (otherwise SKIPPED, stated).

import { beforeAll, describe, expect, it } from 'vitest'
import { isDedicatedInventoryProject, parseLoopbackHost } from '@/features/media-studio/inventory/inventoryGuards'
import { documentsBase } from '@/features/media-studio/inventory/emulatorFirestore'
import { createEmulatorSeeder } from '@/features/media-studio/inventory/extraction/emulatorSeeder'
import { createFirestoreRestReaders, FirestoreRestError } from '@/features/media-studio/inventory/extraction/production/firestoreRestClient'
import { SOURCE_FIELD_MASKS, validateDataset, type SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { extractFirestoreMetadata, type FirestoreSourceIdentity } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { createFakeFirestoreCounter, createFakeFirestoreSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY } from '@/features/media-studio/inventory/extraction/pseudonym'
import { CANARY, mainWorld } from './helpers/extractionWorld'

const HOST_VAR = process.env.RD_REST_EMULATOR_HOST
const PROJECT_VAR = process.env.RD_REST_EMULATOR_PROJECT
const configured = !!HOST_VAR && !!PROJECT_VAR
const host = configured ? parseLoopbackHost(HOST_VAR!) : null
const configValid = configured && !!host && isDedicatedInventoryProject(PROJECT_VAR!)

async function reachable(): Promise<boolean> {
  if (!configValid) return false
  try { const r = await fetch(`http://${host!.hostPort}/`, { signal: AbortSignal.timeout(2000) }); return r.ok } catch { return false }
}
const up = await reachable()
if (configured && configValid && !up) console.warn(`[WP-1] RD_REST_EMULATOR_HOST=${HOST_VAR} is not reachable — the real-emulator REST suite is SKIPPED`)

describe.runIf(configured && !configValid)('WP-1 · refused configuration', () => {
  it('a configured target must be a loopback host and a demo- project', () => {
    throw new Error('RD_REST_EMULATOR_HOST must be loopback host:port and RD_REST_EMULATOR_PROJECT a dedicated demo-rdinv- project')
  })
})

describe.runIf(configValid && up)('WP-1 · Firestore REST source against a REAL emulator (opt-in)', { timeout: 60_000 }, () => {
  // A skipped suite's body still runs at collection: inert placeholders when unconfigured (nothing is contacted).
  const hostPort = host?.hostPort ?? '127.0.0.1:9'
  const projectId = configValid ? PROJECT_VAR! : 'demo-rdinv-wp1-unconfigured'
  const base = documentsBase(hostPort, projectId)
  const world = mainWorld()
  const identity: FirestoreSourceIdentity = { kind: 'fake', verified: true, principal: null, projectId, testPseudonymKey: FAKE_SOURCE_TEST_PSEUDONYM_KEY }
  const seen: Array<{ method: string; url: string; body: string }> = []
  const recording = (async (url: string, init: RequestInit) => {
    const res = await fetch(url, init)
    seen.push({ method: String(init.method ?? 'GET'), url, body: await res.clone().text() })
    return res
  }) as unknown as typeof fetch
  const make = () => createFirestoreRestReaders({ target: { kind: 'emulator', hostPort, projectId }, identity, timeoutMs: 10_000, fetchImpl: recording })
  const SEEDED = ['events', 'mediaGalleries', 'mediaAssets', 'mediaSettings', 'system'] as const
  const comparable = (d: SanitizedDataset) => ({ records: d.records, findings: d.findings.filter(f => f.code !== 'UNKNOWN_SOURCE_FIELD'), errors: d.errors, incomplete: d.incomplete, totals: d.totals, state: d.extraction.firestore.state })
  const snapshot = async () => {
    const all: unknown[] = []
    for (const c of SEEDED) {
      const r = await fetch(`${base}/${c}?pageSize=300`, { headers: { Authorization: 'Bearer owner' } })
      expect(r.ok).toBe(true)
      const j = await r.json() as { documents?: Array<{ name: string; fields: unknown; updateTime: string }> }
      all.push(...(j.documents ?? []).map(d => [d.name, d.updateTime, d.fields]))
    }
    return JSON.stringify(all)
  }

  beforeAll(async () => {
    const seeder = createEmulatorSeeder({ hostPort, projectId })
    if (!(await seeder.isEmpty())) throw new Error(`[WP-1] project ${projectId} on ${hostPort} is not empty — use a dedicated, fresh emulator`)
    for (const c of SEEDED) for (const [id, d] of Object.entries(world.collections[c] ?? {})) await seeder.write(c, id, d as Record<string, unknown>)
  })

  it('the REAL server honours the masks: sensitive values are stored, yet never returned', async () => {
    // they ARE stored (read the full document directly, outside the source)
    const full = await (await fetch(`${base}/events/race-a-Ab12`, { headers: { Authorization: 'Bearer owner' } })).text()
    expect(full).toMatch(/CANARY-PASSCODE-4321/)
    seen.length = 0
    const { source } = make()
    const ev = await source.getDocument('events', 'race-a-Ab12', SOURCE_FIELD_MASKS.events)
    expect(Object.keys(ev!).every(k => (SOURCE_FIELD_MASKS.events as readonly string[]).includes(k))).toBe(true)
    const page = await source.queryPage({ collection: 'mediaAssets', equals: [], startAfterId: null, limit: 500, mask: SOURCE_FIELD_MASKS.mediaAssets })
    expect(page.length).toBe(Object.keys(world.collections.mediaAssets).length)
    for (const a of page) expect(Object.keys(a.data).every(k => ['assetId', 'organizerUid', 'eventId', 'eventSlug', 'status', 'visibility', 'renditions', 'publicCopies'].includes(k))).toBe(true)
    for (const a of page) if (a.data.renditions) expect(Object.keys(a.data.renditions as object).every(k => k === 'medium' || k === 'thumbnail')).toBe(true)
    for (const s of seen) expect(s.body, s.url).not.toMatch(CANARY)                                 // the RAW server responses
  })

  it('extraction through REST equals the in-memory fake source — also with small pages; counts match; no writes', async () => {
    const before = await snapshot()
    seen.length = 0
    const viaFake = await extractFirestoreMetadata({ source: createFakeFirestoreSource(world.collections), counter: createFakeFirestoreCounter(world.collections), start: { projectId, environment: 'emulator' }, retry: { sleep: async () => {} } })
    for (const limits of [{}, { galleryPageSize: 2 }]) {
      const r = make()
      const viaRest = await extractFirestoreMetadata({ source: r.source, counter: r.counter, start: { projectId, environment: 'emulator', limits }, retry: { sleep: async () => {} } })
      const fake = Object.keys(limits).length ? await extractFirestoreMetadata({ source: createFakeFirestoreSource(world.collections), counter: createFakeFirestoreCounter(world.collections), start: { projectId, environment: 'emulator', limits }, retry: { sleep: async () => {} } }) : viaFake
      expect(comparable(viaRest)).toEqual(comparable(fake))
      expect(viaRest.extraction.firestore.state).toBe('exhausted')
      expect(viaRest.incomplete.filter(i => /^count /.test(i.reason))).toEqual([])                 // WP-10 matched on real counts
      expect(validateDataset(JSON.parse(JSON.stringify(viaRest))).ok).toBe(true)
      expect(JSON.stringify(viaRest)).not.toMatch(CANARY)
    }
    expect(await snapshot()).toEqual(before)
    const shapes = new Set(seen.map(s => `${s.method} ${s.url.startsWith(`${base}/`) ? 'document' : s.url.slice(base.length)}`))
    expect([...shapes].sort()).toEqual(['GET document', 'POST :runAggregationQuery', 'POST :runQuery'])
    for (const s of seen) if (s.method === 'GET') expect(s.url).toMatch(/\?mask\.fieldPaths=/)
  })

  it('a missing document is null; a missing collection counts zero', async () => {
    const { source, counter } = make()
    expect(await source.getDocument('events', 'no-such-event-Ab12', SOURCE_FIELD_MASKS.events)).toBeNull()
    expect(await counter.count({ collection: 'mediaAssets', equals: [['organizerUid', 'org9'], ['eventId', 'evZ'], ['status', 'ready']] })).toBe(0)
    expect(await counter.count({ collection: 'mediaGalleries', equals: [] })).toBe(Object.keys(world.collections.mediaGalleries).length)
  })

  it('database metadata GET (projects.databases.get) — verified if the emulator implements it', async (ctx) => {
    const { readDatabaseMetadata } = make()
    try {
      expect(await readDatabaseMetadata()).toEqual({ name: `projects/${projectId}/databases/(default)`, type: 'FIRESTORE_NATIVE' })
    } catch (e) {
      if (e instanceof FirestoreRestError && typeof e.code === 'number' && [400, 404, 501].includes(e.code)) {
        console.warn(`[WP-1] the emulator does not implement projects.databases.get (HTTP ${e.code}) — verified by unit tests only; real proof is WP-11`)
        ctx.skip()
      }
      throw e
    }
  })
})
