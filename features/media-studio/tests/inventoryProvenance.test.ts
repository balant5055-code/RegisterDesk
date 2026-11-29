// RD-STORAGE Commit 1 — dataset provenance and freshness across the offline inventory pipeline.
//
//   • the signed import marker binds the emulator's documents and the storage fixture to ONE dataset;
//   • a scan refuses a missing / forged / foreign marker, a replaced fixture, any document changed after the import,
//     and a dataset older than 30 days;
//   • a verified merge refuses inputs without provenance, from different datasets, or older than 30 days;
//   • a plan records its dataset and is NOT_READY when it is older than 7 days;
//   • every age is computed from ISO-8601 timestamps WITH a zone, as UTC epoch milliseconds (timezone-safe).

import { afterEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import { createEmulatorFirestore } from '@/features/media-studio/inventory/emulatorFirestore'
import {
  FUTURE_SKEW_MS, IMPORT_MARKER_COLLECTION, IMPORT_MARKER_ID, MAX_DATASET_AGE_FOR_PLAN_MS, MAX_DATASET_AGE_FOR_SCAN_MS,
  datasetFreshnessError, isDatasetProvenance, isoToEpochMs, verifyImportMarker,
} from '@/features/media-studio/inventory/datasetProvenance'
import { mergeVerifiedReports, type StoredReportInput } from '@/features/media-studio/inventory/reportMerge'
import { planBackfillFromSignedMergedReport } from '@/features/media-studio/inventory/verifiedPlanner'
import { formatSignedArtifact } from '@/features/media-studio/inventory/integrity'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { buildWorld, simpleEvents } from './helpers/inventoryWorld'
import { OUT, harness } from './helpers/inventoryHarness'
import { OTHER_INTEGRITY_KEY, TEST_INTEGRITY_KEY, seedImportMarker } from './helpers/integrityTestKey'

const PROJECT = 'demo-rdinv-prov'
const DAY = 24 * 60 * 60 * 1000
const servers: FakeFirestoreRest[] = []
afterEach(async () => { while (servers.length) await servers.pop()!.close() })
const register = (s: FakeFirestoreRest) => { servers.push(s) }
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString()

describe('freshness rules (timezone-safe)', () => {
  const now = Date.parse('2026-11-29T12:00:00.000Z')
  it('the limits are 30 days for scans and merges, 7 days for plans', () => {
    expect(MAX_DATASET_AGE_FOR_SCAN_MS).toBe(30 * DAY)
    expect(MAX_DATASET_AGE_FOR_PLAN_MS).toBe(7 * DAY)
  })
  it('the same instant in different zones is the same age; a timestamp without a zone is refused', () => {
    expect(isoToEpochMs('2026-11-29T05:30:00+05:30')).toBe(isoToEpochMs('2026-11-29T00:00:00Z'))
    expect(isoToEpochMs('2026-11-29T00:00:00')).toBeNull()                          // local time — ambiguous
    expect(isoToEpochMs('29/11/2026')).toBeNull()
    expect(datasetFreshnessError('2026-11-29T00:00:00', now, MAX_DATASET_AGE_FOR_SCAN_MS)).toMatch(/time zone/)
  })
  it('exactly at the limit passes; one millisecond over is refused; the future beyond the skew is refused', () => {
    expect(datasetFreshnessError(new Date(now - 7 * DAY).toISOString(), now, MAX_DATASET_AGE_FOR_PLAN_MS)).toBeNull()
    expect(datasetFreshnessError(new Date(now - 7 * DAY - 1).toISOString(), now, MAX_DATASET_AGE_FOR_PLAN_MS)).toMatch(/7 day\(s\) old \(the limit is 7 days\)/)
    expect(datasetFreshnessError(new Date(now - 31 * DAY).toISOString(), now, MAX_DATASET_AGE_FOR_SCAN_MS)).toMatch(/31 day\(s\) old/)
    expect(datasetFreshnessError(new Date(now + FUTURE_SKEW_MS).toISOString(), now, MAX_DATASET_AGE_FOR_SCAN_MS)).toBeNull()
    expect(datasetFreshnessError(new Date(now + FUTURE_SKEW_MS + 1).toISOString(), now, MAX_DATASET_AGE_FOR_SCAN_MS)).toMatch(/future/)
  })
  it('provenance has exactly four well-formed fields', () => {
    const ok = { datasetId: 'ds_testabc1_0a1b2c3d', extractedAt: '2026-11-28T00:00:00Z', datasetTag: 'a'.repeat(64), fixtureSha256: 'b'.repeat(64) }
    expect(isDatasetProvenance(ok)).toBe(true)
    expect(isDatasetProvenance({ ...ok, extra: 1 })).toBe(false)
    expect(isDatasetProvenance({ ...ok, datasetTag: 'zz' })).toBe(false)
    expect(isDatasetProvenance({ ...ok, extractedAt: '2026-11-28T00:00:00' })).toBe(false)
  })
})

describe('the signed import marker gates every scan', () => {
  async function world() {
    const w = buildWorld(simpleEvents(3))
    const server = await startFakeFirestoreRest(PROJECT, w.collections); register(server)
    const fixtureText = JSON.stringify(w.fixture)
    const reader = createEmulatorFirestore({ hostPort: server.hostPort, projectId: PROJECT })
    return { server, fixtureText, reader }
  }
  const sha = async (t: string) => (await import('node:crypto')).createHash('sha256').update(t).digest('hex')

  it('a genuine marker verifies and yields the provenance', async () => {
    const { server, fixtureText, reader } = await world()
    const seeded = await seedImportMarker(server, PROJECT, fixtureText)
    const v = await verifyImportMarker({ reader, integrityKey: TEST_INTEGRITY_KEY, projectId: PROJECT, fixtureSha256: await sha(fixtureText), nowMs: Date.now() })
    expect(v).toEqual({ ok: true, provenance: seeded })
  })

  it('refuses: no marker · wrong key · another project · a replaced fixture', async () => {
    const { server, fixtureText, reader } = await world()
    const fx = await sha(fixtureText)
    const verify = (o: Partial<Parameters<typeof verifyImportMarker>[0]> = {}) =>
      verifyImportMarker({ reader, integrityKey: TEST_INTEGRITY_KEY, projectId: PROJECT, fixtureSha256: fx, nowMs: Date.now(), ...o })
    expect(await verify()).toMatchObject({ ok: false, error: expect.stringMatching(/no import marker/) })
    await seedImportMarker(server, PROJECT, fixtureText)
    expect(await verify({ integrityKey: OTHER_INTEGRITY_KEY })).toMatchObject({ ok: false, error: expect.stringMatching(/does not verify/) })
    expect(await verify({ projectId: 'demo-rdinv-other' })).toMatchObject({ ok: false, error: expect.stringMatching(/different emulator project/) })
    expect(await verify({ fixtureSha256: 'c'.repeat(64) })).toMatchObject({ ok: false, error: expect.stringMatching(/storage fixture is not the one/) })
  })

  it('refuses any emulator document changed, added or removed after the import', async () => {
    const { server, fixtureText, reader } = await world()
    await seedImportMarker(server, PROJECT, fixtureText)
    const fx = await sha(fixtureText)
    const verify = () => verifyImportMarker({ reader, integrityKey: TEST_INTEGRITY_KEY, projectId: PROJECT, fixtureSha256: fx, nowMs: Date.now() })
    expect((await verify()).ok).toBe(true)
    const [eid] = Object.keys(server.data.events)
    const original = server.data.events[eid]
    server.data.events[eid] = { ...original, lifecycleStatus: 'unpublished' }                 // modified
    expect(await verify()).toMatchObject({ ok: false, error: expect.stringMatching(/changed after the import/) })
    server.data.events[eid] = original
    expect((await verify()).ok).toBe(true)
    server.data.events.injected = { uid: 'x' }                                               // added
    expect(await verify()).toMatchObject({ ok: false, error: expect.stringMatching(/changed after the import/) })
    delete server.data.events.injected
    delete server.data.events[eid]                                                           // removed
    expect(await verify()).toMatchObject({ ok: false, error: expect.stringMatching(/changed after the import/) })
  })

  it('refuses a dataset older than 30 days, and a forged marker text', async () => {
    const { server, fixtureText, reader } = await world()
    const fx = await sha(fixtureText)
    await seedImportMarker(server, PROJECT, fixtureText, daysAgo(31))
    expect(await verifyImportMarker({ reader, integrityKey: TEST_INTEGRITY_KEY, projectId: PROJECT, fixtureSha256: fx, nowMs: Date.now() }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/31 day\(s\) old/) })
    const m = server.data[IMPORT_MARKER_COLLECTION][IMPORT_MARKER_ID] as { signedMarker: string }
    m.signedMarker = m.signedMarker.replace(/"documentCount": \d+/, '"documentCount": 0')
    expect(await verifyImportMarker({ reader, integrityKey: TEST_INTEGRITY_KEY, projectId: PROJECT, fixtureSha256: fx, nowMs: Date.now() }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/does not verify/) })
  })
})

describe('merge and plan carry and enforce the provenance', () => {
  const stored = async (extractedAt?: string): Promise<{ inputs: StoredReportInput[] }> => {
    const h = await harness(simpleEvents(4), { register, extractedAt })
    const cp = await h.run({ maxEvents: 2 })
    return { inputs: cp.segments.map(s => ({ label: s.reportFile, text: h.io.files.get(path.join(OUT, s.reportFile))! })) }
  }

  it('a fresh dataset merges, and the plan records it and is not blocked by age', async () => {
    const { inputs } = await stored()
    const m = mergeVerifiedReports(inputs, TEST_INTEGRITY_KEY)
    expect(m.ok, JSON.stringify(m)).toBe(true)
    const merged = (m as { report: { environment: { datasetProvenance?: { datasetId: string } } } }).report
    expect(merged.environment.datasetProvenance?.datasetId).toBe('ds_testabc1_0a1b2c3d')
    const p = planBackfillFromSignedMergedReport(formatSignedArtifact('merged-report', merged), TEST_INTEGRITY_KEY)
    expect(p.ok).toBe(true)
    const plan = (p as { plan: { source: { dataset: unknown }; blockers: string[] } }).plan
    expect(plan.source.dataset).toMatchObject({ datasetId: 'ds_testabc1_0a1b2c3d' })
    expect(plan.blockers.some(b => /source dataset/.test(b))).toBe(false)
  })

  it('a dataset older than 7 days makes the plan NOT_READY; older than 30 days is refused by the merge', async () => {
    const eight = await stored(daysAgo(8))
    const m8 = mergeVerifiedReports(eight.inputs, TEST_INTEGRITY_KEY)
    expect(m8.ok).toBe(true)
    const p8 = planBackfillFromSignedMergedReport(formatSignedArtifact('merged-report', (m8 as { report: object }).report), TEST_INTEGRITY_KEY)
    const plan8 = (p8 as { plan: { readiness: string; blockers: string[] } }).plan
    expect(plan8.readiness).toBe('NOT_READY')
    expect(plan8.blockers.join('\n')).toMatch(/source dataset ds_testabc1_0a1b2c3d: the dataset is 8 day\(s\) old \(the limit is 7 days\)/)

    const old = await stored(daysAgo(31))
    const m31 = mergeVerifiedReports(old.inputs, TEST_INTEGRITY_KEY)
    expect(m31.ok).toBe(false)
    expect((m31 as { errors: string[] }).errors.join('\n')).toMatch(/31 day\(s\) old/)
  })

  it('a merge refuses inputs from DIFFERENT datasets', async () => {
    const a = await stored(daysAgo(1))
    const b = await stored(daysAgo(2))
    const m = mergeVerifiedReports([a.inputs[0], b.inputs[1]], TEST_INTEGRITY_KEY)
    expect(m.ok).toBe(false)
    expect((m as { errors: string[] }).errors.join('\n')).toMatch(/source dataset \(provenance\) differs/)
  })
})
