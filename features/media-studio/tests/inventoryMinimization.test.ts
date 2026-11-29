// RD-STORAGE-08 Phase 2C.5 — data-minimization changes: keyed organizer pseudonyms, no object
// lastModified, approved-key boundary. Verified against the seeded world end to end.

import { afterEach, describe, expect, it } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { createEmulatorFirestore } from '@/features/media-studio/inventory/emulatorFirestore'
import { createMemoryObjectStore, parseStorageFixture } from '@/features/media-studio/inventory/memoryObjectStore'
import { runInventory, DEFAULT_INVENTORY_LIMITS, type ScanIo } from '@/features/media-studio/inventory/inventoryScan'
import { mergeVerifiedReports } from '@/features/media-studio/inventory/reportMerge'
import { ORGANIZER_PSEUDONYM, validateDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { extractFirestoreMetadata, type FirestoreMetadataSource } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { extractR2Metadata } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { createFakeFirestoreCounter, createFakeFirestoreSource, createFakeR2MetadataSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { createEmulatorSeeder } from '@/features/media-studio/inventory/extraction/emulatorSeeder'
import { importDataset } from '@/features/media-studio/inventory/extraction/datasetImporter'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY, pseudonymKeyId, pseudonymizeOrganizer } from '@/features/media-studio/inventory/extraction/pseudonym'
import { formatBackfillPlanMarkdown, planBackfillFromUnverifiedReport } from '@/features/media-studio/reconciliation/backfillPlanner'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { CANARY, mainWorld } from './helpers/extractionWorld'
import { TEST_INTEGRITY_KEY, sealDataset, testProvenance } from './helpers/integrityTestKey'
import { signArtifact } from '@/features/media-studio/inventory/integrity'
/** P2.3 A3 — the importer only accepts an authenticated dataset. */
const signedDataset = (d: object) => signArtifact('dataset', d, TEST_INTEGRITY_KEY)

const PROJECT = 'demo-rdinv-test'
const servers: FakeFirestoreRest[] = []
afterEach(async () => { while (servers.length) await servers.pop()!.close() })
const text = (x: unknown) => JSON.stringify(x)
const RAW_UIDS = /\borg[12]\b/                      // the seeded raw organizer uids
const KEY_A = new Uint8Array(Buffer.from('operator-supplied-extraction-key-AAAAAAAAAAAAAAAAAAAAAA'))
const KEY_B = new Uint8Array(Buffer.from('operator-supplied-extraction-key-BBBBBBBBBBBBBBBBBBBBBB'))

describe('2C.5 · organizer pseudonyms', () => {
  it('replace every organizer uid consistently, so ownership, settings and asset queries still line up', async () => {
    const d = await extractFirestoreMetadata({ source: createFakeFirestoreSource(mainWorld().collections), start: { projectId: PROJECT, environment: 'emulator' } })
    const P = (u: string) => pseudonymizeOrganizer(FAKE_SOURCE_TEST_PSEUDONYM_KEY, u)
    expect(text(d)).not.toMatch(RAW_UIDS)
    for (const v of [...d.records.galleries.map(g => g.organizerUid), ...d.records.events.map(e => e.uid), ...d.records.mediaSettings.map(s => s.id), ...d.records.mediaAssets.map(a => a.organizerUid)]) expect(v).toMatch(ORGANIZER_PSEUDONYM)
    expect(new Set(d.records.galleries.map(g => g.organizerUid))).toEqual(new Set([P('org1'), P('org2')]))
    expect(d.records.events.find(e => e.id === 'race-d-Ab12')!.uid).toBe(d.records.galleries.find(g => g.id === 'g04')!.organizerUid)
    expect(d.records.mediaAssets.find(a => a.id === 'evD-a1')!.organizerUid).toBe(P('org2'))
    expect(d.findings.some(f => f.code === 'OWNERSHIP_MISMATCH')).toBe(false)              // ownership still validates
    expect(d.pseudonymization).toEqual({ organizerUid: 'hmac-sha256-96', keyId: pseudonymKeyId(FAKE_SOURCE_TEST_PSEUDONYM_KEY) })
  })

  it('are stable for one key and unlinkable across keys; the key itself is never stored', async () => {
    const run = (key: Uint8Array) => extractFirestoreMetadata({ source: createFakeFirestoreSource(mainWorld().collections), start: { projectId: PROJECT, environment: 'emulator' }, pseudonymKey: key })
    const [a1, a2, b] = await Promise.all([run(KEY_A), run(KEY_A), run(KEY_B)])
    expect(a1.records.galleries.map(g => g.organizerUid)).toEqual(a2.records.galleries.map(g => g.organizerUid))
    const aIds = new Set(a1.records.galleries.map(g => g.organizerUid)); const bIds = new Set(b.records.galleries.map(g => g.organizerUid))
    expect([...aIds].some(x => bIds.has(x))).toBe(false)
    expect(text(a1)).not.toContain(Buffer.from(KEY_A).toString('utf8'))
    expect(text(a1)).not.toContain(Buffer.from(KEY_A).toString('hex'))
  })

  it('a resume must use the same key; a non-fake source requires an explicit key and a pinned, verified identity', async () => {
    const src = createFakeFirestoreSource(mainWorld().collections)
    const p1 = await extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'emulator', limits: { maxGalleriesPerRun: 2 } }, pseudonymKey: KEY_A })
    await expect(extractFirestoreMetadata({ source: src, resume: sealDataset(JSON.parse(text(p1))), integrityKey: TEST_INTEGRITY_KEY, pseudonymKey: KEY_B })).rejects.toThrow(/different pseudonymization key/)
    await expect(extractFirestoreMetadata({ source: src, resume: sealDataset(JSON.parse(text(p1))), integrityKey: TEST_INTEGRITY_KEY })).rejects.toThrow(/different pseudonymization key/)   // fake default ≠ KEY_A
    expect((await extractFirestoreMetadata({ source: src, resume: sealDataset(JSON.parse(text(p1))), integrityKey: TEST_INTEGRITY_KEY, pseudonymKey: KEY_A })).extraction.firestore.runs).toBe(2)
    const pinned: FirestoreMetadataSource = { identity: () => ({ kind: 'impersonated-service-account', verified: true, principal: 'rd-inventory-extractor@demo-rdinv-test.iam.gserviceaccount.com', projectId: PROJECT, databaseId: '(default)' }), getDocument: src.getDocument, queryPage: src.queryPage }
    await expect(extractFirestoreMetadata({ source: pinned, start: { projectId: PROJECT, environment: 'emulator' } })).rejects.toThrow(/pseudonymization key is required/)
    await expect(extractFirestoreMetadata({ source: pinned, start: { projectId: 'demo-other', environment: 'emulator' }, pseudonymKey: KEY_A })).rejects.toThrow(/project differs/)
    await expect(extractFirestoreMetadata({ source: pinned, start: { projectId: PROJECT, environment: 'emulator' }, pseudonymKey: new Uint8Array(8) })).rejects.toThrow(/at least 32 bytes/)
  })

  it('the validator rejects a raw (non-pseudonymous) organizer uid, a collected lastModified and a v1 dataset', async () => {
    const w = mainWorld()
    let d = await extractFirestoreMetadata({ source: createFakeFirestoreSource(w.collections), start: { projectId: PROJECT, environment: 'emulator' } })
    d = await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY })
    expect(validateDataset(JSON.parse(text(d))).ok).toBe(true)
    const raw = JSON.parse(text(d)); raw.records.galleries[0].organizerUid = 'org1'
    expect(validateDataset(raw).ok).toBe(false)
    const lm = JSON.parse(text(d)); lm.objects.private[0].lastModified = '2026-11-18T08:00:00.000Z'
    expect(validateDataset(lm).ok).toBe(false)
    const server = await startFakeFirestoreRest(PROJECT, {}, { writable: true }); servers.push(server)
    await expect(importDataset({ raw: signedDataset({ ...JSON.parse(text(d)), schemaVersion: 1 }), integrityKey: TEST_INTEGRITY_KEY, seeder: createEmulatorSeeder({ hostPort: server.hostPort, projectId: PROJECT }) })).rejects.toThrow(/unsupported schema version/)
    expect(server.writes).toEqual([])
  })
})

describe('2C.5 · approved-key boundary', () => {
  it('a recorded rendition path that points at an original is never HEADed and is rejected during extraction (INVALID_FIELD_VALUE)', async () => {
    const w = mainWorld()
    const rec = w.collections.mediaAssets['evB-a1'].renditions as Record<string, { path: string }>
    rec.medium.path = rec.original.path                                                        // corrupt record → original key
    const calls: string[] = []
    const d = await extractFirestoreMetadata({ source: createFakeFirestoreSource(w.collections), start: { projectId: PROJECT, environment: 'emulator' } })
    // P2.3 A1 — the original key never reaches the dataset: it is refused at extraction and declared by a finding
    expect(d.findings).toContainEqual({ code: 'INVALID_FIELD_VALUE', collection: 'mediaAssets', id: 'evB-a1', field: 'renditions.medium.path' })
    expect(d.records.mediaAssets.find(a => a.id === 'evB-a1')?.renditions.medium?.path).toBeNull()
    expect(JSON.stringify(d)).not.toContain(rec.original.path)
    const out = await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2, { onCall: (s, op, k) => calls.push(`${s}:${op}:${k}`) }), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY })
    expect(calls.some(c => c.includes('/original/'))).toBe(false)
    expect(JSON.stringify(out)).not.toContain(rec.original.path)
  })
})

describe('2C.5 · end to end with minimized data: same seeded outcome, no raw organizer uid anywhere', () => {
  it('extract → import → reconcile (segments) → merge → plan', async () => {
    const w = mainWorld()
    const src = createFakeFirestoreSource(w.collections)
    const counter = createFakeFirestoreCounter(w.collections)                              // P2.3 WP-10
    let d = await extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'emulator', limits: { maxGalleriesPerRun: 3 } }, pseudonymKey: KEY_A, counter })
    while (d.extraction.firestore.state === 'in_progress') d = await extractFirestoreMetadata({ source: src, resume: sealDataset(JSON.parse(text(d))), integrityKey: TEST_INTEGRITY_KEY, pseudonymKey: KEY_A, counter })
    d = await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY })
    const server = await startFakeFirestoreRest(PROJECT, {}, { writable: true }); servers.push(server)
    const imp = await importDataset({ raw: signedDataset(JSON.parse(text(d))), integrityKey: TEST_INTEGRITY_KEY, seeder: createEmulatorSeeder({ hostPort: server.hostPort, projectId: PROJECT }) })
    const fx = parseStorageFixture(JSON.stringify(imp.fixture)); if (!fx.ok) throw new Error(fx.error)
    const store = createMemoryObjectStore(fx.fixture, fx.sha256)
    const identity = { mode: 'emulator' as const, deploymentEnv: 'emulator' as const, storage: 'fake' as const, projectId: PROJECT, firestoreEmulatorHost: server.hostPort, privateBucket: store.privateBucket, publicBucket: store.publicBucket, fixtureSha256: store.fixtureSha256, provenance: testProvenance(store.fixtureSha256) }
    const files = new Map<string, string>()
    const io: ScanIo = { readText: f => files.get(path.resolve(f)) ?? null, writeTextAtomic: (f, t) => { files.set(path.resolve(f), t) } }
    const res = await runInventory({ firestore: createEmulatorFirestore({ hostPort: server.hostPort, projectId: PROJECT }), store, identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 10, start: { outDir: path.resolve(os.tmpdir(), 'rd-2c5'), limits: { ...DEFAULT_INVENTORY_LIMITS, maxEvents: 2 } } })
    // P2.3 A3 — authenticated merge: every report verified against the tag the checkpoint recorded
    const inputs = res.checkpoint.segments.map(s => ({ label: s.reportFile, text: files.get(path.join(path.resolve(os.tmpdir(), 'rd-2c5'), s.reportFile))!, expectedTag: s.reportTag }))
    const m = mergeVerifiedReports(inputs, TEST_INTEGRITY_KEY); if (!m.ok) throw new Error(m.errors.join())
    const plan = planBackfillFromUnverifiedReport(m.report)
    expect(plan.counts.byClass).toEqual({ ALREADY_CONFIRMED: 2, COPY_REQUIRED: 4, CONFIRMATION_REQUIRED: 0, INVESTIGATION_REQUIRED: 2, NOT_ELIGIBLE: 12, PUBLIC_STORAGE_UNAVAILABLE: 0 })
    expect(Object.fromEntries(m.report.events.map(e => [e.eventSlug, e.eligibility]))['race-d-Ab12']).toBe('gallery_disabled_event')   // settings matched via pseudonym
    const artefacts = [text(d), text(server.data), text(imp.fixture), ...files.values(), text(m.report), text(plan), formatBackfillPlanMarkdown(plan)]
    for (const a of artefacts) { expect(a).not.toMatch(RAW_UIDS); expect(a).not.toMatch(CANARY) }
    // object timestamps are no longer present anywhere downstream
    expect(text(imp.fixture)).not.toMatch(/2026-11-18T08:00:00/)
  })
})
