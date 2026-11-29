// P2.3 O-2 (WP-7 offline hardening) — stray public-listing keys and ETag normalization.
//
//   1. A SAFE key listed under an approved public photo prefix that is not itself an approved photo key is never
//      HEADed: it becomes a declared stray object (OUTSIDE_ALLOW_LIST finding) and the stage CONTINUES. Carried
//      through import → in-memory store → offline scan, the engine reports PUBLIC_OBJECT_OUTSIDE_ALLOWLIST and the
//      dry-run plan is NOT_READY. An UNSAFE key is non-resumable incompleteness (never echoed, never HEADed); a key
//      outside the REQUESTED prefix is a tripwire; private-bucket and approved-key protections are unchanged.
//   2. ETags compare in one canonical unquoted form ("abc" ≡ abc); weak (W/"abc") never equals strong; empty or
//      quote-only is no version (investigation). Firestore values are kept as observed.
// Fakes and a local in-memory REST stand-in only — no network, no cloud, no credential.

import { afterEach, describe, expect, it } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import { createEmulatorFirestore } from '@/features/media-studio/inventory/emulatorFirestore'
import { createMemoryObjectStore, parseStorageFixture } from '@/features/media-studio/inventory/memoryObjectStore'
import { runInventory, DEFAULT_INVENTORY_LIMITS, type ScanIo } from '@/features/media-studio/inventory/inventoryScan'
import { mergeVerifiedReports } from '@/features/media-studio/inventory/reportMerge'
import { STRAY_FINDING_COLLECTION, datasetToStorageFixture, validateDataset, type SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { extractFirestoreMetadata } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { extractR2Metadata, restrictToApprovedKeys, type R2MetadataSource } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { createFakeFirestoreCounter, createFakeFirestoreSource, createFakeR2MetadataSource, type FakeR2Object } from '@/features/media-studio/inventory/extraction/fakeSources'
import { createEmulatorSeeder } from '@/features/media-studio/inventory/extraction/emulatorSeeder'
import { importDataset } from '@/features/media-studio/inventory/extraction/datasetImporter'
import { classifyRendition, planBackfillFromUnverifiedReport } from '@/features/media-studio/reconciliation/backfillPlanner'
import type { InventoryEntry, ReconcileReport } from '@/features/media-studio/reconciliation/publicMediaReconciliation'
import { normalizeEtag, sameEtag } from '@/features/media-studio/reconciliation/etagNormalization'
import { signArtifact } from '@/features/media-studio/inventory/integrity'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { CANARY, SIZE, buildExtractionWorld } from './helpers/extractionWorld'
import { TEST_INTEGRITY_KEY, sealDataset, testProvenance } from './helpers/integrityTestKey'

/* eslint-disable @typescript-eslint/no-explicit-any */
const PROJECT = 'demo-rdinv-test'
const SLUG = 'race-a-Ab12'
const MEDIUM = `events/${SLUG}/photos/medium/`
const servers: FakeFirestoreRest[] = []
afterEach(async () => { while (servers.length) await servers.pop()!.close() })
const clock = () => { let t = Date.parse('2026-11-24T09:00:00Z'); return () => (t += 1000) }

/** One eligible event: a1 published + confirmed (both renditions), a2 not yet copied — a plan READY for review. */
const cleanWorld = () => buildExtractionWorld([{ slug: SLUG, eventId: 'evA', uid: 'org1', galleries: ['g01'], assets: [{ publish: ['medium', 'thumbnail'], confirm: ['medium', 'thumbnail'] }, {}] }])
type World = ReturnType<typeof cleanWorld>
const stray = (key: string, etag = '"s-1"'): FakeR2Object => ({ key, size: 11, contentType: 'application/pdf', etag, lastModified: '2026-11-18T08:00:00.000Z', body: 'CANARY-STRAY-BYTES' })

/** Firestore (with the WP-10 counter) → R2 over a fake source; records every R2 call that reaches the source. */
async function extract(w: World, src?: R2MetadataSource) {
  const now = clock()
  const counter = createFakeFirestoreCounter(w.collections)
  let d = await extractFirestoreMetadata({ source: createFakeFirestoreSource(w.collections), start: { projectId: PROJECT, environment: 'emulator' }, now, counter })
  expect(d.extraction.firestore.state).toBe('exhausted')
  const calls: string[] = []
  const r2 = src ?? createFakeR2MetadataSource(w.r2, { onCall: (side, op, k) => calls.push(`${side}:${op}:${k}`) })
  d = await extractR2Metadata({ source: r2, dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY, now })
  return { d, calls }
}

/** import → in-memory store → offline scan (all segments) → authenticated merge → dry-run plan. */
async function pipeline(d: SanitizedDataset, editFixture?: (fx: any) => void) {
  const server = await startFakeFirestoreRest(PROJECT, {}, { writable: true }); servers.push(server)
  const imp = await importDataset({ raw: signArtifact('dataset', d, TEST_INTEGRITY_KEY), integrityKey: TEST_INTEGRITY_KEY, seeder: createEmulatorSeeder({ hostPort: server.hostPort, projectId: PROJECT }) })
  const fixture = JSON.parse(JSON.stringify(imp.fixture))
  editFixture?.(fixture)
  const fx = parseStorageFixture(JSON.stringify(fixture)); if (!fx.ok) throw new Error(fx.error)
  const store = createMemoryObjectStore(fx.fixture, fx.sha256)
  const firestore = createEmulatorFirestore({ hostPort: server.hostPort, projectId: PROJECT })
  const identity = { mode: 'emulator' as const, deploymentEnv: 'emulator' as const, storage: 'fake' as const, projectId: PROJECT, firestoreEmulatorHost: server.hostPort, privateBucket: store.privateBucket, publicBucket: store.publicBucket, fixtureSha256: store.fixtureSha256, provenance: testProvenance(store.fixtureSha256) }
  const files = new Map<string, string>()
  const io: ScanIo = { readText: f => files.get(path.resolve(f)) ?? null, writeTextAtomic: (f, t) => { files.set(path.resolve(f), t) } }
  const out = path.resolve(os.tmpdir(), 'rd-o2-pipeline')
  const done = await runInventory({ firestore, store, identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 20, start: { outDir: out, limits: { ...DEFAULT_INVENTORY_LIMITS } } })
  expect(done.checkpoint.state).toBe('covered')
  const m = mergeVerifiedReports(done.checkpoint.segments.map(s => ({ label: s.reportFile, text: files.get(path.join(out, s.reportFile))!, expectedTag: s.reportTag })), TEST_INTEGRITY_KEY)
  if (!m.ok) throw new Error(m.errors.join('; '))
  return { imp, report: m.report as ReconcileReport, plan: planBackfillFromUnverifiedReport(m.report) }
}
const classes = (plan: ReturnType<typeof planBackfillFromUnverifiedReport>) => Object.fromEntries(plan.items.map(i => [`${i.assetId}/${i.rendition}`, i.class]))

// ═══ 1. stray public-listing keys ═════════════════════════════════════════════
describe('O-2 · a safe stray public key is recorded, never HEADed, and the stage continues', () => {
  it('the baseline world is complete and its plan is READY_FOR_REVIEW (so the blocker below is the stray alone)', async () => {
    const { d } = await extract(cleanWorld())
    expect(d.extraction.r2.state).toBe('complete')
    const { plan } = await pipeline(d)
    expect(plan.readiness).toBe('READY_FOR_REVIEW')
  })

  it('strays (wrong extension, nested path, original-like name) → declared, never HEADed; approved keys still HEADed', async () => {
    const w = cleanWorld()
    const keys = [`${MEDIUM}notes.pdf`, `${MEDIUM}nested/${'0'.repeat(8)}-d9cb-469f-a165-70867728950e.jpg`, `${MEDIUM}original.jpg`]
    for (const k of keys) w.r2.public.push(stray(k))
    const { d, calls } = await extract(w)
    expect(d.extraction.r2.state).toBe('complete')
    expect(d.incomplete).toEqual([]); expect(d.errors).toEqual([])
    for (const k of keys) {
      expect(calls).not.toContain(`public:head:${k}`)                               // never HEADed
      expect(d.objects.public).toContainEqual({ key: k, size: 11, contentType: null, etag: 's-1', lastModified: null })
    }
    expect(d.findings.filter(f => f.code === 'OUTSIDE_ALLOW_LIST')).toEqual(keys.map(() => ({ code: 'OUTSIDE_ALLOW_LIST', collection: STRAY_FINDING_COLLECTION, id: SLUG, field: 'medium' })))
    expect(calls.filter(c => c.startsWith('public:head:')).length).toBe(2)          // a1's two approved public copies
    expect(validateDataset(JSON.parse(JSON.stringify(d))).ok).toBe(true)
    expect(JSON.stringify(d)).not.toContain('CANARY-STRAY-BYTES')
    expect(JSON.stringify(d)).not.toContain('application/pdf')                       // no type: it was never inspected
  })

  it('end to end: imported, scanned → PUBLIC_OBJECT_OUTSIDE_ALLOWLIST (critical) → the plan is NOT_READY', async () => {
    const w = cleanWorld()
    w.r2.public.push(stray(`${MEDIUM}notes.pdf`), stray(`${MEDIUM}original.jpg`, 'plain-etag'))
    const { d } = await extract(w)
    const { imp, report, plan } = await pipeline(d)
    expect(imp.complete).toBe(true)
    expect(imp.findings).toEqual({ OUTSIDE_ALLOW_LIST: 2 })
    expect(imp.fixture.public.filter((o: any) => o.mimeType === null).map((o: any) => o.key).sort()).toEqual([`${MEDIUM}notes.pdf`, `${MEDIUM}original.jpg`])
    expect(report.byCode.PUBLIC_OBJECT_OUTSIDE_ALLOWLIST).toBe(2)
    expect(report.counts.publicObjectsChecked).toBe(2)                              // only a1's two approved copies were HEADed
    expect(plan.readiness).toBe('NOT_READY')
    expect(plan.blockers).toContain('2 public object(s) outside the photo allow-list in the source report')
    const clean = await pipeline((await extract(cleanWorld())).d)
    expect(classes(plan)).toEqual(classes(clean.plan))                               // the photos themselves are classified unchanged
  })

  it('an UNSAFE listed key → non-resumable incompleteness, never echoed, never HEADed (the importer refuses the dataset)', async () => {
    const ctl = String.fromCharCode(1)
    for (const bad of [`${MEDIUM}../original/x.jpg`, `${MEDIUM}a${ctl}.jpg`, `${MEDIUM}a\\b.jpg`]) {
      const w = cleanWorld()
      w.r2.public.push(stray(bad))
      const { d, calls } = await extract(w)
      expect(calls).not.toContain(`public:head:${bad}`)
      expect(d.extraction.r2.state).toBe('stopped')
      expect(d.incomplete).toContainEqual({ stage: 'r2', reason: `a listed public key of event ${SLUG} is unsafe and was not inspected`, resumable: false })
      expect(JSON.stringify(d)).not.toContain(bad.slice(MEDIUM.length))
      expect(d.objects.public.some(o => o.key === bad)).toBe(false)
      expect(d.findings.some(f => f.code === 'OUTSIDE_ALLOW_LIST')).toBe(false)
    }
  })

  it('a listed key OUTSIDE the requested prefix is a TRIPWIRE (even an approved photo key of another event)', async () => {
    const w = cleanWorld()
    const fake = createFakeR2MetadataSource(w.r2)
    const foreign = `events/race-z-Ab12/photos/medium/${'1'.repeat(8)}-d9cb-469f-a165-70867728950e.jpg`
    const headed: string[] = []
    const lying: R2MetadataSource = {
      bucketIdentity: () => fake.bucketIdentity(),
      list: async (side, prefix, cursor, limit) => { const p = await fake.list(side, prefix, cursor, limit); return { ...p, items: [...p.items, { key: foreign, size: 1, etag: 'x', lastModified: null }] } },
      head: async (side, key) => { headed.push(key); return fake.head(side, key) },
    }
    await expect(extract(w, lying)).rejects.toThrow(InventoryTripwireError)
    await expect(extract(w, lying)).rejects.toThrow(/outside the requested prefix/)
    const nonString: R2MetadataSource = { ...lying, list: async () => ({ items: [{ key: 42 as any, size: 1, etag: null, lastModified: null }], nextCursor: null }) }
    await expect(extract(w, nonString)).rejects.toThrow(/outside the requested prefix/)
    const badSize: R2MetadataSource = { ...lying, list: async (_s, prefix) => ({ items: [{ key: `${prefix}x.pdf`, size: -1, etag: null, lastModified: null }], nextCursor: null }) }
    await expect(extract(w, badSize)).rejects.toThrow(/invalid size/)
    expect(headed).not.toContain(foreign)                                            // the foreign key was never inspected
  })

  it('private-bucket and approved-key protections are unchanged', async () => {
    const guarded = restrictToApprovedKeys(createFakeR2MetadataSource(cleanWorld().r2))
    await expect(guarded.head('public', `events/${SLUG}/photos/original/${'2'.repeat(8)}-d9cb-469f-a165-70867728950e.jpg`)).rejects.toThrow(InventoryTripwireError)
    await expect(guarded.head('public', `${MEDIUM}notes.pdf`)).rejects.toThrow(InventoryTripwireError)
    await expect(guarded.list('private', MEDIUM, null, 10)).rejects.toThrow(/private bucket/)
    await expect(guarded.list('public', `events/${SLUG}/photos/original/`, null, 10)).rejects.toThrow(/not an approved photo prefix/)
  })

  it('strays count toward the per-prefix and record limits', async () => {
    const w = cleanWorld()
    for (let i = 0; i < 5; i++) w.r2.public.push(stray(`${MEDIUM}z-${i}.pdf`))
    const now = clock()
    let d = await extractFirestoreMetadata({ source: createFakeFirestoreSource(w.collections), start: { projectId: PROJECT, environment: 'emulator', limits: { maxObjectsPerPrefix: 3 } }, now, counter: createFakeFirestoreCounter(w.collections) })
    d = await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY, now })
    expect(d.incomplete).toContainEqual({ stage: 'r2', reason: `public listing truncated for event ${SLUG} (3)`, resumable: false })
    expect(validateDataset(JSON.parse(JSON.stringify(d))).ok).toBe(true)              // every recorded stray is still declared
  })

  it('a stray in the THUMBNAIL prefix is declared with that rendition', async () => {
    const w = cleanWorld()
    w.r2.public.push(stray(`events/${SLUG}/photos/thumbnail/readme.txt`))
    const { d } = await extract(w)
    expect(d.findings).toContainEqual({ code: 'OUTSIDE_ALLOW_LIST', collection: STRAY_FINDING_COLLECTION, id: SLUG, field: 'thumbnail' })
  })
})

// ═══ 1b. the validator and the fixture: null only for declared strays ═════════
describe('O-2 · the validator and fixture parser accept a null type/version ONLY for a declared stray public object', () => {
  let base: SanitizedDataset
  const fresh = async () => { if (!base) { const w = cleanWorld(); w.r2.public.push(stray(`${MEDIUM}notes.pdf`)); base = (await extract(w)).d } return JSON.parse(JSON.stringify(base)) as SanitizedDataset }
  const errors = (d: SanitizedDataset) => { const v = validateDataset(d); return v.ok ? [] : v.errors }
  const strayIdx = (d: SanitizedDataset) => d.objects.public.findIndex(o => o.key === `${MEDIUM}notes.pdf`)

  it('an UNDECLARED stray (finding removed) is refused; a finding without a stray is refused', async () => {
    const a = await fresh(); a.findings = a.findings.filter(f => f.code !== 'OUTSIDE_ALLOW_LIST')
    expect(errors(a).join()).toMatch(/do not match/)
    const b = await fresh(); b.findings.push({ code: 'OUTSIDE_ALLOW_LIST', collection: STRAY_FINDING_COLLECTION, id: SLUG, field: 'thumbnail' })
    expect(errors(b).join()).toMatch(/do not match/)
    const c = await fresh(); c.findings.find(f => f.code === 'OUTSIDE_ALLOW_LIST')!.collection = 'mediaAssets'
    expect(errors(c).join()).toMatch(/must name storage\/public/)
  })

  it('a stray with a content type, or outside every approved listing prefix, is refused', async () => {
    const a = await fresh(); a.objects.public[strayIdx(a)].contentType = 'application/pdf'
    expect(errors(a).join()).toMatch(/must be null for a stray public object/)
    const b = await fresh(); b.objects.public[strayIdx(b)].key = `events/${SLUG}/branding/logo.png`
    expect(errors(b).join()).toMatch(/outside every approved public listing prefix/)
  })

  it('an APPROVED object (either side) with a null type or version is refused; a stray key on the PRIVATE side is refused', async () => {
    const a = await fresh(); a.objects.public.find(o => o.contentType !== null)!.contentType = null
    expect(errors(a).join()).toMatch(/must have a content type and a version/)
    const b = await fresh(); b.objects.private[0].etag = null
    expect(errors(b).join()).toMatch(/must have a content type and a version/)
    const c = await fresh(); c.objects.private[0].key = `${MEDIUM}notes2.pdf`
    expect(errors(c).join()).toMatch(/not an approved photo key/)
  })

  it('the fixture: null mimeType/etag only for a public non-photo key; never private, never an approved key', async () => {
    const d = await fresh()
    const fx = datasetToStorageFixture(d)
    expect(fx.public.find(o => o.key === `${MEDIUM}notes.pdf`)).toMatchObject({ mimeType: null })
    expect(parseStorageFixture(JSON.stringify(fx)).ok).toBe(true)
    const approved = fx.public.find(o => o.mimeType !== null)!.key
    const mk = (edit: (f: any) => void) => { const f = JSON.parse(JSON.stringify(fx)); edit(f); return parseStorageFixture(JSON.stringify(f)) }
    expect(mk(f => { f.public.find((o: any) => o.key === approved).mimeType = null })).toMatchObject({ ok: false })
    expect(mk(f => { f.public.find((o: any) => o.key === approved).etag = null })).toMatchObject({ ok: false })
    expect(mk(f => { f.private[0].mimeType = null })).toMatchObject({ ok: false })
    expect(mk(f => { f.private.push({ key: `${MEDIUM}x.pdf`, size: 1, mimeType: null, etag: null }) })).toMatchObject({ ok: false })
    expect(mk(f => { f.public.find((o: any) => o.key === `${MEDIUM}notes.pdf`).etag = null })).toMatchObject({ ok: true })
  })

  it('leak check: no canary value from any source reaches the dataset', async () => {
    expect(JSON.stringify(await fresh())).not.toMatch(CANARY)
  })
})

// ═══ 2. ETag normalization ════════════════════════════════════════════════════
describe('O-2 · ETags: one canonical unquoted form', () => {
  it('normalizeEtag / sameEtag rules', () => {
    expect(normalizeEtag('"abc"')).toBe('abc'); expect(normalizeEtag('abc')).toBe('abc'); expect(normalizeEtag('  "abc"  ')).toBe('abc')
    expect(sameEtag('"abc"', 'abc')).toBe(true)
    expect(sameEtag('abc', 'abd')).toBe(false)
    expect(normalizeEtag('W/"abc"')).toBe('W/"abc'); expect(sameEtag('W/"abc"', 'abc')).toBe(false); expect(sameEtag('W/"abc"', '"abc"')).toBe(false)
    for (const e of ['', '   ', '"', '""', null, undefined]) expect(normalizeEtag(e as any)).toBeNull()
    expect(sameEtag(null, null)).toBe(false); expect(sameEtag('""', '""')).toBe(false)
  })

  it('newly extracted objects carry the unquoted form; Firestore values are kept as observed', async () => {
    const w = cleanWorld()
    for (const o of [...w.r2.private, ...w.r2.public]) o.etag = `"${o.etag}"`                  // an S3-style source
    const a1 = (w.collections.mediaAssets as any)['evA-a1']
    a1.renditions.medium.etag = `"${a1.renditions.medium.etag}"`                                  // a quoted Firestore record
    const { d } = await extract(w)
    for (const o of [...d.objects.private, ...d.objects.public]) expect(o.etag).not.toMatch(/"/)
    expect(d.records.mediaAssets.find(a => a.id === 'evA-a1')!.renditions.medium!.etag).toBe(`"e-evA-a1-medium"`)
  })

  it('end to end: quoted vs unquoted ETags produce no version mismatch and the SAME plan', async () => {
    const clean = await pipeline((await extract(cleanWorld())).d)
    // the store reports QUOTED ETags (as an S3 HEAD would); Firestore still records them unquoted
    const quoted = await pipeline((await extract(cleanWorld())).d, fx => { for (const o of [...fx.private, ...fx.public]) o.etag = `"${o.etag}"` })
    expect(quoted.report.byCode.PRIVATE_SOURCE_METADATA_MISMATCH ?? 0).toBe(0)
    expect(quoted.report.byCode.PUBLIC_COPY_MISMATCH ?? 0).toBe(0)
    expect(quoted.plan.readiness).toBe('READY_FOR_REVIEW')
    expect(classes(quoted.plan)).toEqual(classes(clean.plan))
  })

  it('a genuinely different or WEAK ETag still mismatches (investigation, NOT_READY)', async () => {
    for (const bad of ['e-other', 'W/"e-evA-a1-medium"']) {
      const r = await pipeline((await extract(cleanWorld())).d, fx => { for (const o of fx.private) if (o.key.includes('/medium/') && o.etag === 'e-evA-a1-medium') o.etag = bad })
      expect(r.report.byCode.PRIVATE_SOURCE_METADATA_MISMATCH).toBe(1)
      expect(classes(r.plan)['evA-a1/medium']).toBe('INVESTIGATION_REQUIRED')
      expect(r.plan.readiness).toBe('NOT_READY')
    }
  })

  it('an empty or quote-only recorded ETag is no version: the planner requires investigation', () => {
    const entry = (etag: string | null, observed: string | null): InventoryEntry => ({
      eventSlug: SLUG, eventId: 'evA', assetId: 'a1', rendition: 'medium', key: `${MEDIUM}${'3'.repeat(8)}-d9cb-469f-a165-70867728950e.jpg`,
      photo: { status: 'ready', visibility: 'PUBLIC' }, eventEligibility: 'eligible', keyValid: true, confirmation: 'absent',
      recorded: { etag, size: SIZE.medium, mimeType: 'image/jpeg' },
      privateSource: { state: 'present', etag: observed, size: SIZE.medium, mimeType: 'image/jpeg' },
      publicCopy: { state: 'missing', etag: null, size: null, mimeType: null }, findings: [],
    } as unknown as InventoryEntry)
    const rep = { publicInspection: 'complete', privateInspection: 'complete' } as any
    for (const e of ['', '""', '"']) expect(classifyRendition(entry(e, 'abc'), rep)).toMatchObject({ class: 'INVESTIGATION_REQUIRED', reason: 'no recorded source version (ETag)' })
    expect(classifyRendition(entry('"abc"', 'abc'), rep).class).toBe('COPY_REQUIRED')
    expect(classifyRendition(entry('abc', '"abc"'), rep).class).toBe('COPY_REQUIRED')
    expect(classifyRendition(entry('abc', 'W/"abc"'), rep)).toMatchObject({ class: 'INVESTIGATION_REQUIRED', reason: 'private source version differs from the record (stale ETag)' })
    expect(classifyRendition(entry('abc', '""'), rep)).toMatchObject({ class: 'INVESTIGATION_REQUIRED' })
  })
})
