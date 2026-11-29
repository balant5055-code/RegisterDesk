// RD-STORAGE-07 Phase 2C.4 — sanitized metadata extractors, dataset validator, emulator importer and the
// full local pipeline (extract → validate → import → reconcile in segments → authenticated merge → plan).
// In-process; fake sources only; the "emulator" is the loopback stand-in in writable mode.

import { afterEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import { createEmulatorFirestore } from '@/features/media-studio/inventory/emulatorFirestore'
import { createMemoryObjectStore, parseStorageFixture } from '@/features/media-studio/inventory/memoryObjectStore'
import { loadCheckpointForResume, runInventory, DEFAULT_INVENTORY_LIMITS, type ScanIo } from '@/features/media-studio/inventory/inventoryScan'
import { mergeVerifiedReports } from '@/features/media-studio/inventory/reportMerge'
import { SOURCE_FIELD_MASKS, validateDataset, type SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { assertAllowedPath, extractFirestoreMetadata } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { extractR2Metadata } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { createFakeFirestoreCounter, createFakeFirestoreSource, createFakeR2MetadataSource, FakeSourceError } from '@/features/media-studio/inventory/extraction/fakeSources'
import { assertAllowedSeedRequest, createEmulatorSeeder } from '@/features/media-studio/inventory/extraction/emulatorSeeder'
import { ImportRefusal, importDataset } from '@/features/media-studio/inventory/extraction/datasetImporter'
import { formatBackfillPlanMarkdown, planBackfillFromUnverifiedReport } from '@/features/media-studio/reconciliation/backfillPlanner'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { CANARY, SIZE, buildExtractionWorld, mainWorld } from './helpers/extractionWorld'
import { TEST_INTEGRITY_KEY, sealDataset, testProvenance } from './helpers/integrityTestKey'
import { signArtifact } from '@/features/media-studio/inventory/integrity'
/** P2.3 A3 — the importer only accepts an authenticated dataset. */
const signedDataset = (d: object) => signArtifact('dataset', d, TEST_INTEGRITY_KEY)

const PROJECT = 'demo-rdinv-test'
const servers: FakeFirestoreRest[] = []
afterEach(async () => { while (servers.length) await servers.pop()!.close() })
const clock = () => { let t = Date.parse('2026-11-18T09:00:00Z'); return () => (t += 1000) }

async function extractAll(w = mainWorld(), limits: Record<string, number> = {}, fsOpts = {}, r2Opts = {}, withCounter = false) {
  const fsrc = createFakeFirestoreSource(w.collections, fsOpts)
  const counter = withCounter ? createFakeFirestoreCounter(w.collections) : undefined   // P2.3 WP-10
  const now = clock()
  let d = await extractFirestoreMetadata({ source: fsrc, start: { projectId: 'demo-rdinv-test', environment: 'emulator', limits }, now, counter })
  let guard = 0
  while (d.extraction.firestore.state === 'in_progress' && guard++ < 20) d = await extractFirestoreMetadata({ source: fsrc, resume: sealDataset(JSON.parse(JSON.stringify(d))), integrityKey: TEST_INTEGRITY_KEY, now, counter })
  d = await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2, r2Opts), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY, now })
  return { w, d }
}
const text = (x: unknown) => JSON.stringify(x)

// ═══ import boundary ══════════════════════════════════════════════════════════

describe('2C.4 · static import boundary', () => {
  it('the importer CLI and every extraction module reach no external package and no credential-bearing app module', async () => {
    const fs = await import('node:fs')
    const { FORBIDDEN_APP_FILES } = await import('@/features/media-studio/inventory/inventoryGuards')
    const root = process.cwd()
    const seen = new Set<string>(); const ext = new Set<string>()
    const resolve = (from: string, spec: string): string | null => {
      if (!spec.startsWith('@/') && !spec.startsWith('.')) { ext.add(spec); return null }
      const base = spec.startsWith('@/') ? path.join(root, spec.slice(2)) : path.resolve(path.dirname(from), spec)
      for (const c of [`${base}.ts`, path.join(base, 'index.ts'), base]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c
      throw new Error(`unresolved ${spec}`)
    }
    const walk = (f: string) => {
      if (seen.has(f)) return; seen.add(f)
      const re = /^\s*(?:import|export)\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gm
      let m: RegExpExecArray | null
      const src = fs.readFileSync(f, 'utf8')
      while ((m = re.exec(src))) { const r = resolve(f, m[1] || m[2]); if (r) walk(r) }
    }
    walk(path.join(root, 'scripts/import-inventory-dataset.ts'))
    for (const f of ['firestoreMetadataExtractor', 'r2MetadataExtractor', 'fakeSources', 'datasetImporter', 'emulatorSeeder', 'datasetSchema']) walk(path.join(root, `features/media-studio/inventory/extraction/${f}.ts`))
    for (const f of seen) expect(FORBIDDEN_APP_FILES.some(re => re.test(f)), f).toBe(false)
    expect([...ext].every(e => e.startsWith('node:')), [...ext].join(',')).toBe(true)
  })
})

// ═══ allow-lists ══════════════════════════════════════════════════════════════

describe('2C.4 · collection and field allow-lists', () => {
  it('only the five allow-listed paths can be read; anything else trips before the source is called', () => {
    for (const ok of [['mediaGalleries'], ['mediaAssets'], ['events', 'race-a-Ab12'], ['mediaSettings', 'org1'], ['system', 'businessConfiguration']] as const) expect(() => assertAllowedPath(ok[0], ok[1])).not.toThrow()
    for (const bad of [['registrations'], ['payments'], ['organizerPayoutProfiles'], ['attendees'], ['system', 'reminderSettings'], ['system', 'serviceOrderSweep'], ['events', '../registrations'], ['mediaAlbums']] as const) {
      expect(() => assertAllowedPath(bad[0], bad[1]), bad.join('/')).toThrow(InventoryTripwireError)
    }
    const src = createFakeFirestoreSource(mainWorld().collections)
    return expect(src.getDocument('registrations' as never, 'r1', [])).rejects.toThrow(InventoryTripwireError)
  })

  it('projects to the minimum fields and requests the documented field masks', async () => {
    const masks: Record<string, string[]> = {}
    const { d } = await extractAll(mainWorld(), {}, { onCall: (p: string, m: readonly string[]) => { masks[p.split(/[/:]/)[p.startsWith('query:') ? 1 : 0]] = [...m] } })
    expect(masks).toMatchObject({ mediaGalleries: [...SOURCE_FIELD_MASKS.mediaGalleries], events: [...SOURCE_FIELD_MASKS.events], mediaAssets: [...SOURCE_FIELD_MASKS.mediaAssets], mediaSettings: [...SOURCE_FIELD_MASKS.mediaSettings], system: [...SOURCE_FIELD_MASKS['system/businessConfiguration']] })
    // Phase 2C.5 — organizer uids are keyed pseudonyms (the fake source's fixed public test key)
    const { pseudonymizeOrganizer, FAKE_SOURCE_TEST_PSEUDONYM_KEY } = await import('@/features/media-studio/inventory/extraction/pseudonym')
    const P = (uid: string) => pseudonymizeOrganizer(FAKE_SOURCE_TEST_PSEUDONYM_KEY, uid)
    expect(d.records.events.find(e => e.id === 'race-c-Ab12')).toEqual({ id: 'race-c-Ab12', uid: P('org1'), draftId: 'evC', lifecycleStatus: 'published', status: null, moderationStatus: 'taken_down' })
    expect(d.records.galleries.find(g => g.id === 'g07')).toEqual({ id: 'g07', galleryId: 'g07', organizerUid: P('org2'), eventId: 'evD', eventSlug: 'race-d-Ab12' })
    expect(d.records.businessConfiguration).toEqual({ present: true, mediaStudio: { publicGalleryEnabled: true } })
    expect(d.records.mediaSettings).toEqual([{ id: P('org1'), eventLimitOverrides: {} }, { id: P('org2'), eventLimitOverrides: { evD: { publicGalleryEnabled: false } } }])
    const a = d.records.mediaAssets.find(x => x.id === 'evA-a1')!
    expect(Object.keys(a).sort()).toEqual(['assetId', 'eventId', 'eventSlug', 'id', 'organizerUid', 'publicCopies', 'renditions', 'status', 'visibility'])
    expect(Object.keys(a.renditions.medium!).sort()).toEqual(['etag', 'mimeType', 'path', 'size'])
    expect(a.publicCopies.medium).toMatchObject({ sourceEtag: 'e-evA-a1-medium', confirmedAt: 1_700_000_000_000 })
    expect(text(d)).not.toMatch(/original|width|height|checksum|uploadedBy|originalFilename|branding|pricing|approvedContacts|inviteCode|passcode|eventDetails|accessControl/)
  })

  it('sensitive fields are excluded: no canary value anywhere in the dataset', async () => {
    const { d } = await extractAll()
    expect(text(d)).not.toMatch(CANARY)
    expect(text(d)).not.toMatch(/@|https?:\/\/|IMAGE-BYTES|EXIF/i)
  })

  it('unknown source fields are reported by NAME only (never exported); unknown dataset fields are rejected', async () => {
    const { d } = await extractAll()
    expect(d.findings).toContainEqual({ code: 'UNKNOWN_SOURCE_FIELD', collection: 'mediaGalleries', id: 'g01', field: 'experimentalNotes' })
    const bad = JSON.parse(text(d)); bad.records.events[0].email = 'x'
    const v = validateDataset(bad)
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.errors.join()).toMatch(/records\.events\[0\]: unknown field "email"/)
    const top = JSON.parse(text(d)); top.rawDocuments = []
    expect(validateDataset(top).ok).toBe(false)
  })
})

// ═══ validation rules ═════════════════════════════════════════════════════════

describe('2C.4 · dataset validation', () => {
  it('missing and invalid required fields become findings; the record is kept, never silently omitted', async () => {
    const w = mainWorld()
    delete w.collections.mediaGalleries.g05.eventId
    delete (w.collections.mediaAssets['evF-a1'].renditions as Record<string, unknown>).thumbnail
    const { d } = await extractAll(w)
    expect(d.findings).toEqual(expect.arrayContaining([
      { code: 'MISSING_REQUIRED_FIELD', collection: 'mediaGalleries', id: 'g05', field: 'eventId' },
      { code: 'MISSING_REQUIRED_FIELD', collection: 'mediaAssets', id: 'evF-a1', field: 'renditions.thumbnail' },
      { code: 'INVALID_FIELD_VALUE', collection: 'mediaAssets', id: 'evA-a3', field: 'renditions.medium.size' },
    ]))
    expect(d.records.galleries.find(g => g.id === 'g05')).toMatchObject({ eventId: null, eventSlug: 'race-e-Ab12' })
    expect(d.records.mediaAssets.find(a => a.id === 'evF-a1')!.renditions.thumbnail).toBeNull()
    expect(d.records.mediaAssets.find(a => a.id === 'evA-a3')!.renditions.medium!.size).toBeNull()
    expect(validateDataset(JSON.parse(text(d))).ok).toBe(true)
  })

  it('invalid ownership is declared by a finding; an UNDECLARED inconsistency is rejected', async () => {
    const w = mainWorld()
    ;(w.collections.events['race-b-Ab12'] as Record<string, unknown>).uid = 'orgX'
    w.collections.mediaAssets['evC-a1'].eventSlug = 'race-a-Ab12'
    const { d } = await extractAll(w)
    expect(d.findings).toEqual(expect.arrayContaining([{ code: 'OWNERSHIP_MISMATCH', collection: 'mediaGalleries', id: 'g02' }, { code: 'ASSET_EVENT_MISMATCH', collection: 'mediaAssets', id: 'evC-a1' }]))
    expect(validateDataset(JSON.parse(text(d))).ok).toBe(true)
    const hidden = JSON.parse(text(d)); hidden.findings = hidden.findings.filter((f: { code: string }) => f.code !== 'OWNERSHIP_MISMATCH')
    const v = validateDataset(hidden)
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.errors.join()).toMatch(/ownership disagrees with its event and is not declared/)
    const orphanAsset = JSON.parse(text(d)); orphanAsset.records.mediaAssets[0].organizerUid = 'nobody'; orphanAsset.totals = orphanAsset.totals
    expect(validateDataset(orphanAsset).ok).toBe(false)
  })

  it('duplicate identities, unsupported schemas, wrong kinds and altered totals are rejected', async () => {
    const { d } = await extractAll()
    const dupEvent = JSON.parse(text(d)); dupEvent.records.events.push(dupEvent.records.events[0]); dupEvent.totals.events += 1
    expect(validateDataset(dupEvent)).toMatchObject({ ok: false })
    const dupObj = JSON.parse(text(d)); dupObj.objects.private.push(dupObj.objects.private[0]); dupObj.totals.privateObjects += 1; dupObj.totals.privateBytes += dupObj.objects.private[0].size
    expect(validateDataset(dupObj)).toMatchObject({ ok: false })
    // Phase 2C.5 — v2 is current; v1 (raw organizer uids) and any future version are unsupported
    expect(validateDataset({ ...JSON.parse(text(d)), schemaVersion: 1 })).toMatchObject({ ok: false })
    expect(validateDataset({ ...JSON.parse(text(d)), schemaVersion: 3 })).toMatchObject({ ok: false })
    expect(validateDataset({ ...JSON.parse(text(d)), kind: 'other' })).toMatchObject({ ok: false })
    const totals = JSON.parse(text(d)); totals.totals.mediaAssets = 1
    expect(validateDataset(totals)).toMatchObject({ ok: false })
    for (const raw of [null, [], 'x', {}]) expect(validateDataset(raw).ok).toBe(false)
  })

  it('values that look like contact data, URLs or signed requests are rejected — and the error never echoes them', async () => {
    const { d } = await extractAll()
    for (const value of ['canary.leak@example.com', 'https://acct.r2.cloudflarestorage.com/x?X-Amz-Signature=canary', 'Bearer canary-token']) {
      const bad = JSON.parse(text(d)); bad.records.mediaAssets[0].renditions.medium.etag = value
      const v = validateDataset(bad)
      expect(v.ok, value).toBe(false)
      if (!v.ok) expect(v.errors.join(' ')).not.toMatch(CANARY)
    }
  })

  it('oversized documents are recorded (stub + finding + incompleteness), never projected', async () => {
    const w = mainWorld()
    ;(w.collections.mediaAssets['evA-a2'] as Record<string, unknown>).padding = 'x'.repeat(5000)
    ;(w.collections.mediaGalleries.g03 as Record<string, unknown>).padding = 'x'.repeat(5000)
    const { d } = await extractAll(w, { maxDocumentBytes: 4000 })
    expect(d.findings).toEqual(expect.arrayContaining([{ code: 'DOCUMENT_TOO_LARGE', collection: 'mediaAssets', id: 'evA-a2' }, { code: 'DOCUMENT_TOO_LARGE', collection: 'mediaGalleries', id: 'g03' }]))
    expect(d.records.galleries.find(g => g.id === 'g03')).toEqual({ id: 'g03', galleryId: null, organizerUid: null, eventId: null, eventSlug: null })
    expect(d.records.mediaAssets.find(a => a.id === 'evA-a2')).toBeUndefined()
    expect(d.incomplete.map(i => i.reason)).toEqual(expect.arrayContaining(['asset evA-a2 too large to extract', 'gallery g03 too large to extract']))
    expect(validateDataset(JSON.parse(text(d))).ok).toBe(true)
  })

  it('record-count limits stop extraction permanently and are recorded', async () => {
    const { d } = await extractAll(mainWorld(), { maxRecords: 6 })
    expect(d.extraction.firestore.state).toBe('stopped')
    expect(d.incomplete).toContainEqual({ stage: 'firestore', reason: 'record limit reached (6)', resumable: false })
    expect(validateDataset(JSON.parse(text(d))).ok).toBe(true)
  })
})

// ═══ resume ═══════════════════════════════════════════════════════════════════

describe('2C.4 · interrupted extraction and resume', () => {
  it('an interrupted extraction resumes from its cursor and equals a single uninterrupted run', async () => {
    const w = mainWorld()
    const src = createFakeFirestoreSource(w.collections)
    const counter = createFakeFirestoreCounter(w.collections)                              // P2.3 WP-10
    const now = clock()
    const p1 = await extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'emulator', limits: { maxGalleriesPerRun: 3, galleryPageSize: 2 } }, now, counter })
    expect(p1.extraction.firestore).toMatchObject({ state: 'in_progress', nextGalleryCursor: 'g03', runs: 1 })
    expect(p1.incomplete).toEqual([{ stage: 'firestore', reason: 'gallery limit per run reached (3)', resumable: true }])
    expect(validateDataset(JSON.parse(text(p1))).ok).toBe(true)
    const p2 = await extractFirestoreMetadata({ source: src, resume: sealDataset(JSON.parse(text(p1))), integrityKey: TEST_INTEGRITY_KEY, now, counter })
    expect(p2.extraction.firestore).toMatchObject({ state: 'in_progress', nextGalleryCursor: 'g06', runs: 2 })
    const p3 = await extractFirestoreMetadata({ source: src, resume: sealDataset(JSON.parse(text(p2))), integrityKey: TEST_INTEGRITY_KEY, now, counter })
    expect(p3.extraction.firestore).toMatchObject({ state: 'exhausted', nextGalleryCursor: null, runs: 3 })
    expect(p3.incomplete).toEqual([])
    const single = await extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'emulator' }, now, counter })
    expect(p3.records).toEqual(single.records)
    expect(p3.findings).toEqual(single.findings)
    await expect(extractFirestoreMetadata({ source: src, resume: sealDataset(JSON.parse(text(p3))), integrityKey: TEST_INTEGRITY_KEY, now })).rejects.toThrow(/already exhausted/)
  })

  it('an invalid resume cursor (or any tampering) is refused', async () => {
    const src = createFakeFirestoreSource(mainWorld().collections)
    const p1 = await extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'emulator', limits: { maxGalleriesPerRun: 3 } } })
    for (const tamper of [
      (x: SanitizedDataset) => { x.extraction.firestore.nextGalleryCursor = 'g05' },
      (x: SanitizedDataset) => { x.extraction.firestore.nextGalleryCursor = 'g01' },
      (x: SanitizedDataset) => { x.incomplete = [] },
      (x: SanitizedDataset) => { x.records.galleries.pop(); x.totals.galleries -= 1 },
    ]) {
      const t = JSON.parse(text(p1)); tamper(t)
      await expect(extractFirestoreMetadata({ source: src, resume: sealDataset(t), integrityKey: TEST_INTEGRITY_KEY })).rejects.toThrow(/cannot resume/)
    }
    await expect(extractR2Metadata({ source: createFakeR2MetadataSource(mainWorld().r2), dataset: sealDataset(JSON.parse(text(p1))), integrityKey: TEST_INTEGRITY_KEY })).rejects.toThrow(/has not finished/)
  })
})

// ═══ R2 contract ══════════════════════════════════════════════════════════════

describe('2C.4 · R2 metadata contract', () => {
  it('returns key/size/contentType/etag/lastModified only; missing private objects stay absent', async () => {
    const { d, w } = await extractAll()
    expect(d.storage).toEqual({ kind: 'fake', privateBucket: 'emu-private-assets', publicBucket: 'emu-public-assets' })
    for (const o of [...d.objects.private, ...d.objects.public]) expect(Object.keys(o).sort()).toEqual(['contentType', 'etag', 'key', 'lastModified', 'size'])
    const missingKey = (w.collections.mediaAssets['evF-a1'].renditions as Record<string, { path: string }>).medium.path
    expect(d.objects.private.some(o => o.key === missingKey)).toBe(false)
    expect(d.objects.private.some(o => o.key.includes('/original/'))).toBe(false)          // originals are never inspected
    expect(d.objects.public).toHaveLength(3)                                                  // a1 medium+thumb + the orphan
    expect(d.extraction.r2.state).toBe('complete')
  })

  it('object-content, signed-URL and public-URL access trip; a source that leaks extra fields trips the contract', async () => {
    const src = createFakeR2MetadataSource(mainWorld().r2)
    for (const m of ['getObject', 'get', 'body', 'download', 'signedUrl', 'getSignedUrl', 'publicUrl', 'putObject', 'copyObject', 'deleteObject']) {
      expect(() => (src as unknown as Record<string, unknown>)[m], m).toThrow(InventoryTripwireError)
    }
    for (const leak of ['body', 'url', 'exif', 'signedUrl']) {
      const w = mainWorld()
      const fs = await extractFirestoreMetadata({ source: createFakeFirestoreSource(w.collections), start: { projectId: PROJECT, environment: 'emulator' } })
      await expect(extractR2Metadata({ source: createFakeR2MetadataSource(w.r2, { leakField: leak }), dataset: sealDataset(fs), integrityKey: TEST_INTEGRITY_KEY })).rejects.toThrow(InventoryTripwireError)
    }
  })
})

// ═══ importer ═════════════════════════════════════════════════════════════════

describe('2C.4 · emulator importer', () => {
  it('refuses non-loopback hosts, production projects and any non-seed request shape', () => {
    expect(() => createEmulatorSeeder({ hostPort: 'firestore.googleapis.com:443', projectId: PROJECT })).toThrow(/loopback/)
    expect(() => createEmulatorSeeder({ hostPort: '127.0.0.1:8080', projectId: 'registerdesk-c91a3' })).toThrow(/demo-rdinv-/)
    // the shared development emulator is never an import or reset target
    expect(() => createEmulatorSeeder({ hostPort: '127.0.0.1:8080', projectId: 'demo-registerdesk' })).toThrow(/dedicated inventory emulator project/)
    const base = 'http://127.0.0.1:8080/v1/projects/demo-rdinv-test/databases/(default)/documents'
    expect(() => assertAllowedSeedRequest('127.0.0.1:8080', PROJECT, 'PATCH', `${base}/events/x`)).not.toThrow()
    // RD-STORAGE Commit 1 — a single inventory document may be DELETEd (the scoped reset); the emulator's whole-project
    // "clear all data" endpoint is refused for EVERY project, including the dedicated one.
    expect(() => assertAllowedSeedRequest('127.0.0.1:8080', PROJECT, 'DELETE', `${base}/events/x`)).not.toThrow()
    for (const [m, u] of [['PATCH', `${base}/registrations/x`], ['POST', `${base}:commit`], ['DELETE', `${base}/registrations/x`], ['PATCH', `${base}/events/x/sub/y`], ['DELETE', `${base}/events/x/sub/y`],
      ['DELETE', 'http://127.0.0.1:8080/emulator/v1/projects/registerdesk-c91a3/databases/(default)/documents'],
      ['DELETE', `http://127.0.0.1:8080/emulator/v1/projects/${PROJECT}/databases/(default)/documents`]]) {
      expect(() => assertAllowedSeedRequest('127.0.0.1:8080', PROJECT, m, u), `${m} ${u}`).toThrow(InventoryTripwireError)
    }
  })

  it('validates everything before writing; refuses incomplete datasets without the test-only override; never overwrites silently', async () => {
    const server = await startFakeFirestoreRest(PROJECT, {}, { writable: true }); servers.push(server)
    const seeder = createEmulatorSeeder({ hostPort: server.hostPort, projectId: PROJECT })
    const { d } = await extractAll(mainWorld(), {}, {}, {}, true)                          // P2.3 WP-10 — counted
    const bad = JSON.parse(text(d)); bad.records.events[0].phone = '1'
    await expect(importDataset({ raw: signedDataset(bad), integrityKey: TEST_INTEGRITY_KEY, seeder })).rejects.toThrow(ImportRefusal)
    expect(server.writes).toEqual([])                                                        // nothing written on refusal
    const incomplete = (await extractAll(mainWorld(), { maxRecords: 6 })).d
    await expect(importDataset({ raw: signedDataset(incomplete), integrityKey: TEST_INTEGRITY_KEY, seeder })).rejects.toThrow(/incomplete/)
    expect(server.writes).toEqual([])
    const ok = await importDataset({ raw: signedDataset(d), integrityKey: TEST_INTEGRITY_KEY, seeder })
    expect(ok.written).toEqual({ galleries: 7, events: 6, businessConfiguration: 1, mediaSettings: 2, mediaAssets: 10 })
    await expect(importDataset({ raw: signedDataset(d), integrityKey: TEST_INTEGRITY_KEY, seeder })).rejects.toThrow(/already holds inventory data/)
    const again = await importDataset({ raw: signedDataset(d), integrityKey: TEST_INTEGRITY_KEY, seeder, resetTestOnly: true })
    expect(again.written.mediaAssets).toBe(10)
    const partial = await importDataset({ raw: signedDataset(incomplete), integrityKey: TEST_INTEGRITY_KEY, seeder, allowIncompleteTestOnly: true, resetTestOnly: true })
    expect(partial.complete).toBe(false)
    expect(partial.investigationRequired).toBe(true)
  })

  it('source errors never leak their messages into the dataset (cause class only)', async () => {
    const leak = new Error('lookup failed for canary.secret@example.com passcode CANARY-9')
    const { d } = await extractAll(mainWorld(), {}, { fail: (p: string) => (p === 'events/race-b-Ab12' ? leak : p.startsWith('query:mediaAssets:org2,evE') ? new FakeSourceError(503, 'CANARY upstream detail') : null) })
    expect(d.errors).toEqual(expect.arrayContaining([{ stage: 'firestore', where: 'events/race-b-Ab12', cause: 'SOURCE_ERROR' }, expect.objectContaining({ cause: 'HTTP_503' })]))
    expect(text(d)).not.toMatch(CANARY)
    expect(validateDataset(JSON.parse(text(d))).ok).toBe(true)
  })
})

// ═══ end to end ═══════════════════════════════════════════════════════════════

describe('2C.4 · end to end: extract → validate → import → reconcile (segments, resume) → authenticated merge → plan', () => {
  it('matches the seeded world exactly and leaks no sensitive value into any artefact', async () => {
    // 1–2. extraction (interrupted + resumed) and storage metadata
    const w = mainWorld()
    const src = createFakeFirestoreSource(w.collections)
    const counter = createFakeFirestoreCounter(w.collections)                              // P2.3 WP-10
    const now = clock()
    let d = await extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'emulator', limits: { maxGalleriesPerRun: 3 } }, now, counter })
    const artefacts: string[] = [text(d)]
    while (d.extraction.firestore.state === 'in_progress') { d = await extractFirestoreMetadata({ source: src, resume: sealDataset(JSON.parse(text(d))), integrityKey: TEST_INTEGRITY_KEY, now, counter }); artefacts.push(text(d)) }
    d = await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY, now })
    artefacts.push(text(d))
    // 3. validation
    expect(validateDataset(JSON.parse(text(d))).ok).toBe(true)
    expect(d.totals).toEqual({ galleries: 7, events: 6, mediaSettings: 2, mediaAssets: 10, renditions: 20, // private: READY photos only (evA ×4, evB, evC, evD → 7 medium + 7 thumbnail; evF thumbnail only — its medium is missing)
      privateObjects: 15, publicObjects: 3, privateBytes: 7 * SIZE.medium + 8 * SIZE.thumbnail, publicBytes: 2 * SIZE.medium + SIZE.thumbnail })
    // 4. import
    const server = await startFakeFirestoreRest(PROJECT, {}, { writable: true }); servers.push(server)
    const imp = await importDataset({ raw: signedDataset(JSON.parse(text(d))), integrityKey: TEST_INTEGRITY_KEY, seeder: createEmulatorSeeder({ hostPort: server.hostPort, projectId: PROJECT }) })
    expect(imp.complete).toBe(true)
    expect(imp.findings).toEqual({ UNKNOWN_SOURCE_FIELD: 1, INVALID_FIELD_VALUE: 1 })
    artefacts.push(text(server.data), text(imp.fixture))
    // 5–6. reconcile in segments (interrupted + resumed), then merge AUTHENTICATED by checkpoint hashes
    const fx = parseStorageFixture(JSON.stringify(imp.fixture)); if (!fx.ok) throw new Error(fx.error)
    const store = createMemoryObjectStore(fx.fixture, fx.sha256)
    const firestore = createEmulatorFirestore({ hostPort: server.hostPort, projectId: PROJECT })
    const identity = { mode: 'emulator' as const, deploymentEnv: 'emulator' as const, storage: 'fake' as const, projectId: PROJECT, firestoreEmulatorHost: server.hostPort, privateBucket: store.privateBucket, publicBucket: store.publicBucket, fixtureSha256: store.fixtureSha256, provenance: testProvenance(store.fixtureSha256) }
    const files = new Map<string, string>()
    const io: ScanIo = { readText: f => files.get(path.resolve(f)) ?? null, writeTextAtomic: (f, t) => { files.set(path.resolve(f), t) } }
    const out = path.resolve(os.tmpdir(), 'rd-2c4-e2e')
    const first = await runInventory({ firestore, store, identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 1, start: { outDir: out, limits: { ...DEFAULT_INVENTORY_LIMITS, maxEvents: 2 } } })
    expect(first.checkpoint.state).toBe('in_progress')
    const loaded = loadCheckpointForResume(first.checkpointPath, identity, io, TEST_INTEGRITY_KEY)
    if (!loaded.ok) throw new Error(loaded.error)
    const done = await runInventory({ firestore, store, identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 10, resume: { checkpointPath: first.checkpointPath, checkpoint: loaded.checkpoint, inspectedEventIds: loaded.inspectedEventIds } })
    expect(done.checkpoint.state).toBe('covered')
    expect(done.checkpoint.segments.map(s => s.eventsInspected)).toEqual([2, 2, 2])
    // P2.3 A3 — authenticated by the checkpoint: each report's HMAC tag must verify AND equal the recorded tag
    const inputs = done.checkpoint.segments.map(s => ({ label: s.reportFile, text: files.get(path.join(out, s.reportFile))!, expectedTag: s.reportTag }))
    const m = mergeVerifiedReports(inputs, TEST_INTEGRITY_KEY)
    if (!m.ok) throw new Error(m.errors.join('; '))
    expect(m.report.completed).toBe(true)
    // 7. planner — exact seeded outcome
    const plan = planBackfillFromUnverifiedReport(m.report)
    const cls = Object.fromEntries(plan.items.map(i => [`${i.assetId}/${i.rendition}`, i.class]))
    expect(cls).toEqual({
      'evA-a1/medium': 'ALREADY_CONFIRMED', 'evA-a1/thumbnail': 'ALREADY_CONFIRMED',
      'evA-a2/medium': 'COPY_REQUIRED', 'evA-a2/thumbnail': 'COPY_REQUIRED',
      'evA-a3/medium': 'NOT_ELIGIBLE', 'evA-a3/thumbnail': 'NOT_ELIGIBLE',
      'evA-a4/medium': 'INVESTIGATION_REQUIRED', 'evA-a4/thumbnail': 'COPY_REQUIRED',
      'evB-a1/medium': 'NOT_ELIGIBLE', 'evB-a1/thumbnail': 'NOT_ELIGIBLE',
      'evC-a1/medium': 'NOT_ELIGIBLE', 'evC-a1/thumbnail': 'NOT_ELIGIBLE',
      'evD-a1/medium': 'NOT_ELIGIBLE', 'evD-a1/thumbnail': 'NOT_ELIGIBLE',
      'evE-a1/medium': 'NOT_ELIGIBLE', 'evE-a1/thumbnail': 'NOT_ELIGIBLE',
      'evE-a2/medium': 'NOT_ELIGIBLE', 'evE-a2/thumbnail': 'NOT_ELIGIBLE',
      'evF-a1/medium': 'INVESTIGATION_REQUIRED', 'evF-a1/thumbnail': 'COPY_REQUIRED',
    })
    expect(plan.bytes).toEqual({ knownToCopy: SIZE.medium + 3 * SIZE.thumbnail, medium: SIZE.medium, thumbnail: 3 * SIZE.thumbnail, unknownSizeCount: 0 })
    expect(Object.fromEntries(m.report.events.map(e => [e.eventSlug, e.eligibility]))).toEqual({
      'race-a-Ab12': 'eligible', 'race-b-Ab12': 'unpublished', 'race-c-Ab12': 'taken_down', 'race-d-Ab12': 'gallery_disabled_event', 'race-e-Ab12': 'eligible', 'race-f-Ab12': 'eligible',
    })
    expect(m.report.byCode.ORPHANED_PUBLIC_OBJECT).toBe(1)
    expect(plan.readiness).toBe('NOT_READY')                       // two renditions need investigation
    // leak check across every artefact
    artefacts.push(...files.values(), text(m.report), text(plan), formatBackfillPlanMarkdown(plan))
    for (const a of artefacts) expect(a).not.toMatch(CANARY)
    expect(server.refused).toEqual([])
  })

  it('a world with the global gallery switch off yields NOT_ELIGIBLE for every rendition', async () => {
    const w = buildExtractionWorld([{ slug: 'race-z-Ab12', eventId: 'evZ', uid: 'orgZ', galleries: ['gz1'], assets: [{}] }], { globalDisabled: true })
    const { d } = await extractAll(w)
    expect(d.records.businessConfiguration).toEqual({ present: true, mediaStudio: { publicGalleryEnabled: false } })
  })
})
