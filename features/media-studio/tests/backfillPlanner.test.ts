// RD-STORAGE-04 Phase 2B.2 — DRY-RUN backfill planner. Exact classifications, exact byte totals,
// readiness rules, schema validation, offline execution and the absence of any write path.

import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PLAN_LABEL_INCOMPLETE, PLAN_LABEL_READY, SUPPORTED_REPORT_KIND, SUPPORTED_SCHEMA_VERSIONS,
  classifyRendition, formatBackfillPlanMarkdown, planBackfillFromUnverifiedReport, validateReconcileReport, type BackfillPlan, type PlanClass,
} from '@/features/media-studio/reconciliation/backfillPlanner'
import {
  RECONCILE_REPORT_KIND, RECONCILE_REPORT_SCHEMA_VERSION, reconcilePublicMedia,
  type InventoryEntry, type ReconcileReader, type ReconcileReport,
} from '@/features/media-studio/reconciliation/publicMediaReconciliation'
import type { MediaAssetDoc, MediaAssetStatus } from '@/features/media-studio/types'
import { StorageService } from '@/features/platform-storage/services/StorageService'
import { FakeStorageProvider } from '@/features/platform-storage/tests/fakeProvider'
import { serializeSignedArtifact } from '@/features/media-studio/inventory/integrity'
import { TEST_INTEGRITY_KEY, runInventoryCli } from './helpers/integrityTestKey'

const SLUG = 'kochi-marathon-YYw3OU'
const uuid = (n: number) => `${String(n).padStart(8, '0')}-d9cb-469f-a165-70867728950e`
const key = (r: string, n: number, ext = 'jpg') => `events/${SLUG}/photos/${r}/${uuid(n)}.${ext}`
const SIZE = { medium: 400_000, thumbnail: 30_000 } as const

/** A healthy, eligible, confirmed rendition; `mut` adjusts it for the case under test. */
function entry(n: number, r: 'medium' | 'thumbnail', mut: (e: InventoryEntry) => void = () => {}): InventoryEntry {
  const etag = `${r[0]}${n}`
  const e: InventoryEntry = {
    eventSlug: SLUG, eventId: 'ev1', assetId: `a${n}`, rendition: r, key: key(r, n), keyValid: true,
    photo: { status: 'ready', visibility: 'PUBLIC' }, eventEligibility: 'eligible',
    recorded:      { etag, size: SIZE[r], mimeType: 'image/jpeg' },
    privateSource: { state: 'present', etag, size: SIZE[r], mimeType: 'image/jpeg' },
    publicCopy:    { state: 'present', etag, size: SIZE[r], mimeType: 'image/jpeg' },
    confirmation: 'valid', findings: [],
  }
  mut(e)
  return e
}
const both = (n: number, mut?: (e: InventoryEntry) => void) => [entry(n, 'medium', mut), entry(n, 'thumbnail', mut)]

function report(inventory: InventoryEntry[], over: Partial<ReconcileReport> = {}): ReconcileReport {
  return {
    kind: RECONCILE_REPORT_KIND, schemaVersion: RECONCILE_REPORT_SCHEMA_VERSION, scanId: 'recon_test', scannedAt: '2026-11-18T10:00:00.000Z',
    mode: 'read-only',
    environment: {
      deploymentEnv: 'development', projectId: 'demo-rdinv-test', firestoreEmulatorHost: '127.0.0.1:18085',
      privateBucket: 'registerdesk-assets', publicBucket: 'registerdesk-public', publicState: 'ready', publicInspectable: true, privateInspectable: true,
    },
    scope: { kind: 'all' },
    limits: { maxEvents: 25, pageSize: 100, maxAssetsPerEvent: 3000, maxPublicListPages: 20, perCallTimeoutMs: 10000, timeBudgetMs: 50000, maxFindings: 2000, maxRootPages: 5, maxInventory: 20000, scanPublicRoot: false },
    publicInspection: 'performed', privateInspection: 'performed', inspectionNotes: {},
    counts: { events: 1, mediaRecords: 0, duplicateRecordsSkipped: 0, privateObjectsChecked: 0, publicObjectsListed: 0, publicObjectsChecked: 0, healthy: 0 },
    findings: [], findingsTruncated: false, byCode: {}, bySeverity: {}, errors: [], incomplete: [], events: [],
    inventory, inventoryTruncated: false, completed: true,
    ...over,
  }
}
const cls = (e: InventoryEntry, r: Partial<ReconcileReport> = {}) => classifyRendition(e, { publicInspection: 'performed', privateInspection: 'performed', ...r })
const classesOf = (p: BackfillPlan) => p.items.map(i => `${i.assetId}:${i.rendition}:${i.class}`)

// ═══ classification — exact ════════════════════════════════════════════════════

describe('2B.2 · rendition classification (exact)', () => {
  it('1/5. healthy eligible photo with confirmed public copies → ALREADY_CONFIRMED (no bytes)', () => {
    const p = planBackfillFromUnverifiedReport(report(both(1)))
    expect(classesOf(p)).toEqual(['a1:medium:ALREADY_CONFIRMED', 'a1:thumbnail:ALREADY_CONFIRMED'])
    expect(p.bytes).toEqual({ knownToCopy: 0, medium: 0, thumbnail: 0, unknownSizeCount: 0 })
    expect(p.items.every(i => i.action === 'NONE')).toBe(true)
    expect(p.readiness).toBe('READY_FOR_REVIEW')
    expect(p.label).toBe(PLAN_LABEL_READY)
  })

  it('2. missing medium → medium COPY_REQUIRED with its exact source size', () => {
    const p = planBackfillFromUnverifiedReport(report([entry(1, 'medium', e => { e.publicCopy = { state: 'missing', etag: null, size: null, mimeType: null }; e.confirmation = 'absent' }), entry(1, 'thumbnail')]))
    expect(classesOf(p)).toEqual(['a1:medium:COPY_REQUIRED', 'a1:thumbnail:ALREADY_CONFIRMED'])
    expect(p.items[0]).toMatchObject({ action: 'COPY_PUBLIC_RENDITION', bytes: SIZE.medium })
    expect(p.bytes).toEqual({ knownToCopy: SIZE.medium, medium: SIZE.medium, thumbnail: 0, unknownSizeCount: 0 })
  })

  it('3. missing thumbnail → thumbnail COPY_REQUIRED', () => {
    const p = planBackfillFromUnverifiedReport(report([entry(1, 'medium'), entry(1, 'thumbnail', e => { e.publicCopy.state = 'missing'; e.confirmation = 'absent' })]))
    expect(classesOf(p)).toEqual(['a1:medium:ALREADY_CONFIRMED', 'a1:thumbnail:COPY_REQUIRED'])
    expect(p.bytes).toEqual({ knownToCopy: SIZE.thumbnail, medium: 0, thumbnail: SIZE.thumbnail, unknownSizeCount: 0 })
  })

  it('4. both missing → both COPY_REQUIRED; a stale confirmation on a missing copy is noted', () => {
    const p = planBackfillFromUnverifiedReport(report(both(1, e => { e.publicCopy.state = 'missing'; e.confirmation = 'invalid' })))
    expect(classesOf(p)).toEqual(['a1:medium:COPY_REQUIRED', 'a1:thumbnail:COPY_REQUIRED'])
    expect(p.items[0].reason).toMatch(/confirmation must be rebuilt after copying/)
    expect(p.bytes.knownToCopy).toBe(SIZE.medium + SIZE.thumbnail)
  })

  it('6. public copy present but unconfirmed → CONFIRMATION_REQUIRED', () => {
    expect(cls(entry(1, 'medium', e => { e.confirmation = 'absent' }))).toMatchObject({ class: 'CONFIRMATION_REQUIRED', action: 'REBUILD_CONFIRMATION', reason: 'public copy matches; confirmation is missing' })
  })

  it('7. stale confirmation ETag, public copy matching the source → CONFIRMATION_REQUIRED', () => {
    expect(cls(entry(1, 'medium', e => { e.confirmation = 'invalid' }))).toMatchObject({ class: 'CONFIRMATION_REQUIRED', reason: 'public copy matches; confirmation is stale' })
  })

  it('8. missing recorded source ETag → INVESTIGATION_REQUIRED (no reliable version fingerprint)', () => {
    expect(cls(entry(1, 'medium', e => { e.recorded.etag = null; e.publicCopy.state = 'missing' }))).toMatchObject({ class: 'INVESTIGATION_REQUIRED', action: 'INVESTIGATE_SOURCE_METADATA', reason: 'no recorded source version (ETag)' })
    // a private ETag that no longer matches the record is stale, never copied
    expect(cls(entry(1, 'medium', e => { e.privateSource.etag = 'other'; e.publicCopy.state = 'missing' })).reason).toMatch(/stale ETag/)
  })

  it('9. missing private source → INVESTIGATION_REQUIRED', () => {
    expect(cls(entry(1, 'medium', e => { e.privateSource = { state: 'missing', etag: null, size: null, mimeType: null }; e.publicCopy.state = 'missing' }))).toMatchObject({ class: 'INVESTIGATION_REQUIRED', reason: 'private source object is missing' })
  })

  it('10. invalid source MIME (disallowed, or not matching the key extension) → INVESTIGATION_REQUIRED', () => {
    expect(cls(entry(1, 'medium', e => { e.privateSource.mimeType = 'text/html'; e.publicCopy.state = 'missing' })).reason).toMatch(/not allowed/)
    expect(cls(entry(1, 'medium', e => { e.privateSource.mimeType = 'image/png'; e.publicCopy.state = 'missing' })).reason).toMatch(/does not match the \.jpg key/)
    expect(cls(entry(1, 'medium', e => { e.privateSource.size = 11 * 1024 * 1024; e.recorded.size = 11 * 1024 * 1024; e.publicCopy.state = 'missing' })).reason).toMatch(/outside the medium limit/)
    expect(cls(entry(1, 'medium', e => { e.publicCopy.etag = 'different' })).reason).toMatch(/public copy does not match the source \(version\)/)
  })

  it('11/12. private or deleted photo → NOT_ELIGIBLE (EXCLUDE_FROM_MIGRATION)', () => {
    for (const [status, visibility] of [['ready', 'SIGNED_URL'], ['ready', 'PRIVATE'], ['deleted', 'PUBLIC'], ['pending', 'PUBLIC']] as const) {
      expect(cls(entry(1, 'medium', e => { e.photo = { status, visibility } }))).toMatchObject({ class: 'NOT_ELIGIBLE', action: 'EXCLUDE_FROM_MIGRATION', reason: `photo ${status}/${visibility}` })
    }
  })

  it('13–16. unpublished, taken-down, gallery-disabled (event) and global/plan gallery-disabled events → NOT_ELIGIBLE', () => {
    for (const elig of ['unpublished', 'taken_down', 'gallery_disabled_event', 'gallery_disabled_global', 'not_found'] as const) {
      expect(cls(entry(1, 'medium', e => { e.eventEligibility = elig }))).toMatchObject({ class: 'NOT_ELIGIBLE', reason: `event ${elig}` })
    }
    const p = planBackfillFromUnverifiedReport(report(both(1, e => { e.eventEligibility = 'taken_down' })))
    expect(p.warnings.some(w => /still have a public copy/.test(w))).toBe(true)   // stale copies are surfaced, not planned
    expect(p.counts.renditionsExcluded).toBe(2)
    expect(p.counts.ineligiblePhotos).toBe(1)
  })

  it('17. public inspection skipped → PUBLIC_STORAGE_UNAVAILABLE and NOT READY', () => {
    const inv = both(1, e => { e.publicCopy = { state: 'skipped', etag: null, size: null, mimeType: null } })
    const p = planBackfillFromUnverifiedReport(report(inv, { publicInspection: 'skipped' }))
    expect(classesOf(p)).toEqual(['a1:medium:PUBLIC_STORAGE_UNAVAILABLE', 'a1:thumbnail:PUBLIC_STORAGE_UNAVAILABLE'])
    expect(p.readiness).toBe('NOT_READY')
    expect(p.blockers).toContain('public storage inspection was skipped')
  })

  it('18. private inspection skipped → INVESTIGATION_REQUIRED and NOT READY', () => {
    const inv = both(1, e => { e.privateSource = { state: 'skipped', etag: null, size: null, mimeType: null } })
    const p = planBackfillFromUnverifiedReport(report(inv, { privateInspection: 'skipped' }))
    expect(p.items.every(i => i.class === 'INVESTIGATION_REQUIRED' && i.reason === 'private storage was not inspected')).toBe(true)
    expect(p.blockers).toContain('private storage inspection was skipped')
  })

  it('19. indeterminate inspection (private, public or event) → INVESTIGATION_REQUIRED (RETRY_INSPECTION)', () => {
    expect(cls(entry(1, 'medium', e => { e.privateSource = { state: 'indeterminate', etag: null, size: null, mimeType: null, cause: 'ACCESS_DENIED' } }))).toMatchObject({ class: 'INVESTIGATION_REQUIRED', action: 'RETRY_INSPECTION', reason: 'private source inspection indeterminate (ACCESS_DENIED)' })
    expect(cls(entry(1, 'medium', e => { e.publicCopy = { state: 'indeterminate', etag: null, size: null, mimeType: null, cause: 'TIMEOUT' } })).reason).toBe('public copy inspection indeterminate (TIMEOUT)')
    expect(cls(entry(1, 'medium', e => { e.eventEligibility = 'unknown' })).reason).toBe('event eligibility could not be established')
    const p = planBackfillFromUnverifiedReport(report([entry(1, 'medium', e => { e.privateSource = { state: 'indeterminate', etag: null, size: null, mimeType: null, cause: 'TIMEOUT' } })],
      { errors: [{ where: 'private head x', cause: 'TIMEOUT', detail: 'timed out' }], byCode: { INSPECTION_INDETERMINATE: 1 } }))
    expect(p.readiness).toBe('NOT_READY')
    expect(p.counts.inaccessibleOrIndeterminate).toBe(1)
  })
})

describe('2B.2 · readiness, sizes, duplicates', () => {
  it('20. an incomplete reconciliation report → INCOMPLETE — NOT READY FOR MIGRATION (still a preliminary plan)', () => {
    const p = planBackfillFromUnverifiedReport(report(both(1, e => { e.publicCopy.state = 'missing'; e.confirmation = 'absent' }), { completed: false, incomplete: [{ reason: 'time budget reached', eventSlug: SLUG }] }))
    expect(p.label).toBe(PLAN_LABEL_INCOMPLETE)
    expect(p.readiness).toBe('NOT_READY')
    expect(p.writesAuthorized).toBe(false)
    expect(p.blockers[0]).toMatch(/incomplete \(time budget reached\)/)
    expect(p.counts.byClass.COPY_REQUIRED).toBe(2)            // the preliminary numbers are still produced
    const truncated = planBackfillFromUnverifiedReport(report(both(1), { inventoryTruncated: true }))
    expect(truncated.blockers).toContain('reconciliation inventory was truncated')
    const noEnv = planBackfillFromUnverifiedReport(report(both(1), { environment: { ...report([]).environment, projectId: '' } }))
    expect(noEnv.blockers).toContain('the source report environment / project is not identified')
  })

  it('21. unknown source size → COPY_REQUIRED, counted separately, excluded from byte totals', () => {
    const p = planBackfillFromUnverifiedReport(report([
      entry(1, 'medium', e => { e.publicCopy.state = 'missing'; e.confirmation = 'absent'; e.privateSource.size = null; e.recorded.size = null }),
      entry(2, 'medium', e => { e.publicCopy.state = 'missing'; e.confirmation = 'absent' }),
    ]))
    expect(classesOf(p)).toEqual(['a1:medium:COPY_REQUIRED', 'a2:medium:COPY_REQUIRED'])
    expect(p.items[0].bytes).toBeNull()
    expect(p.bytes).toEqual({ knownToCopy: SIZE.medium, medium: SIZE.medium, thumbnail: 0, unknownSizeCount: 1 })
    expect(p.warnings.some(w => /unknown size/.test(w))).toBe(true)
  })

  it('22. accurate byte totals and counts over a mixed inventory', () => {
    const missing = (e: InventoryEntry) => { e.publicCopy.state = 'missing'; e.confirmation = 'absent' }
    const inv = [
      ...both(1),                                                               // confirmed
      ...both(2, missing),                                                      // copy both
      entry(3, 'medium', missing), entry(3, 'thumbnail', e => { e.confirmation = 'absent' }),  // copy + confirm
      ...both(4, e => { e.photo.visibility = 'SIGNED_URL' }),                   // excluded
      entry(5, 'medium', e => { missing(e); e.privateSource.size = 123_456; e.recorded.size = 123_456 }),
    ]
    const p = planBackfillFromUnverifiedReport(report(inv))
    const expectBytes = SIZE.medium + SIZE.thumbnail + SIZE.medium + 123_456
    expect(p.bytes).toEqual({ knownToCopy: expectBytes, medium: SIZE.medium * 2 + 123_456, thumbnail: SIZE.thumbnail, unknownSizeCount: 0 })
    expect(p.counts.byClass).toEqual({ ALREADY_CONFIRMED: 2, COPY_REQUIRED: 4, CONFIRMATION_REQUIRED: 1, INVESTIGATION_REQUIRED: 0, NOT_ELIGIBLE: 2, PUBLIC_STORAGE_UNAVAILABLE: 0 })
    expect(p.counts.byRendition.medium.COPY_REQUIRED).toBe(3)
    expect(p.counts.byRendition.thumbnail.COPY_REQUIRED).toBe(1)
    expect(p.counts).toMatchObject({ mediaAssetsInspected: 5, eligiblePhotos: 4, ineligiblePhotos: 1, undeterminedPhotos: 0, mediumRenditions: 5, thumbnailRenditions: 4, renditionsExcluded: 2 })
    expect(p.events[0]).toMatchObject({ eventSlug: SLUG, assets: 5, knownBytesToCopy: expectBytes })
    expect(p.readiness).toBe('READY_FOR_REVIEW')
  })

  it('23. duplicate inventory entries are counted once and reported', () => {
    const e = entry(1, 'medium', x => { x.publicCopy.state = 'missing'; x.confirmation = 'absent' })
    const p = planBackfillFromUnverifiedReport(report([e, { ...e }, entry(1, 'thumbnail')]))
    expect(p.items).toHaveLength(2)
    expect(p.counts.duplicateEntriesSkipped).toBe(1)
    expect(p.bytes.knownToCopy).toBe(SIZE.medium)
    expect(p.warnings).toContain('1 duplicate inventory entry was skipped')
  })
})

describe('2B.2 · input validation', () => {
  it('pins the supported kind/version to the engine\'s', () => {
    expect(SUPPORTED_REPORT_KIND).toBe(RECONCILE_REPORT_KIND)
    expect(SUPPORTED_SCHEMA_VERSIONS).toContain(RECONCILE_REPORT_SCHEMA_VERSION)
  })

  it('24. malformed input is rejected safely', () => {
    for (const raw of [null, 42, 'x', [], {}, { ...report([]), inventory: 'nope' }, { ...report([]), inventory: [{ assetId: 1 }] },
      { ...report([]), inventory: [{ ...entry(1, 'medium'), rendition: 'original' }] }, { ...report([]), publicInspection: 'maybe' }]) {
      const v = validateReconcileReport(raw)
      expect(v.ok, JSON.stringify(raw).slice(0, 60)).toBe(false)
    }
    expect(validateReconcileReport(report(both(1))).ok).toBe(true)
  })

  it('25. an unsupported schema version (or a pre-2B.2 report without one) is rejected', () => {
    for (const schemaVersion of [0, 2, '1', undefined]) {
      const v = validateReconcileReport({ ...report([]), schemaVersion })
      expect(v.ok).toBe(false)
      if (!v.ok) expect(v.error).toMatch(/Unsupported reconciliation report schema version/)
    }
    const legacy = { ...report([]) } as Record<string, unknown>
    delete legacy.kind
    expect(validateReconcileReport(legacy).ok).toBe(false)
  })
})

describe('2B.2 · end to end: real reconciliation engine → planner', () => {
  it('the engine\'s inventory feeds the planner with exact classes and source sizes', async () => {
    const fake = new FakeStorageProvider({ publicBase: 'https://cdn.test', publicBucketWritable: true })
    const svc = new StorageService(fake)
    const assets: MediaAssetDoc[] = []
    const add = (n: number, publish: Array<'medium' | 'thumbnail'>, confirm: Array<'medium' | 'thumbnail'>, over: Partial<MediaAssetDoc> = {}) => {
      const a = {
        assetId: `a${n}`, schemaVersion: 1, organizerUid: 'org1', eventId: 'ev1', eventSlug: SLUG, galleryId: 'g1', albumId: null, checksum: 'c', originalFilename: null,
        renditions: {
          original:  { path: key('original', n),  size: 9, mimeType: 'image/jpeg', width: 1, height: 1, etag: `o${n}` },
          medium:    { path: key('medium', n),    size: 5 * n, mimeType: 'image/jpeg', width: 1, height: 1, etag: `m${n}` },
          thumbnail: { path: key('thumbnail', n), size: n, mimeType: 'image/jpeg', width: 1, height: 1, etag: `t${n}` },
        },
        bytesStored: 1, bytesOriginalSource: 1, mimeType: 'image/jpeg', width: 1, height: 1, profileId: 'p',
        status: 'ready', visibility: 'PUBLIC', uploadedBy: 'u', uploadedAt: 1, updatedAt: 1, downloadCount: 0, ...over,
      } as MediaAssetDoc
      for (const r of ['original', 'medium', 'thumbnail'] as const) {
        const rec = a.renditions[r]!
        fake.objects.set(rec.path, { body: new Uint8Array(rec.size), mimeType: 'image/jpeg', metadata: { etag: rec.etag!, checksum: rec.etag! }, cacheControl: null, updatedAt: '' })
      }
      for (const r of publish) {
        const rec = a.renditions[r]!
        fake.publicObjects.set(rec.path, { body: new Uint8Array(rec.size), mimeType: 'image/jpeg', metadata: { etag: rec.etag! }, cacheControl: null, updatedAt: '' })
      }
      a.publicCopies = Object.fromEntries(confirm.map(r => [r, { path: a.renditions[r]!.path, sourceEtag: a.renditions[r]!.etag!, confirmedAt: 1 }]))
      assets.push(a)
    }
    add(1, ['medium', 'thumbnail'], ['medium', 'thumbnail'])   // confirmed
    add(2, [], [])                                               // copy both: 10 + 2 bytes
    add(3, ['medium'], [])                                       // confirm medium, copy thumbnail (3 bytes)
    add(4, [], [], { visibility: 'PRIVATE' })                    // excluded
    const reader: ReconcileReader = {
      environment: () => ({ deploymentEnv: 'development', projectId: 'demo-rdinv-test', firestoreEmulatorHost: '127.0.0.1:18085', privateBucket: 'registerdesk-assets', publicBucket: 'registerdesk-public', publicState: 'ready', publicInspectable: true, privateInspectable: true }),
      listGalleriesPage: async () => ({ items: [{ organizerUid: 'org1', eventId: 'ev1', eventSlug: SLUG, galleryId: 'g1' }], nextCursor: null }),
      readEvent: async () => ({ exists: true, uid: 'org1', draftId: 'ev1', lifecycleStatus: 'published', moderationStatus: 'active' }),
      galleryEnabled: async () => ({ enabled: true, source: 'global' }),
      authoritativeEligible: async () => true,
      listAssetsPage: async (_r, status: MediaAssetStatus) => ({ items: assets.filter(a => a.status === status), nextCursor: null }),
      privateProbe: async slug => { await svc.listEvent(slug, { limit: 1 }) },
      privateHead: k => svc.getMetadata(k),
      publicList: async (prefix, cursor, limit) => { const p = await svc.listPublished(prefix, { cursor, limit }); return { items: p.objects, nextCursor: p.nextCursor } },
      publicHead: k => svc.publishedMetadata(k),
      publicScan: async () => ({ items: [], nextCursor: null }),
    }
    const rec = await reconcilePublicMedia(reader, { scope: { kind: 'all' }, scanId: 'e2e' })
    expect(rec.inventory).toHaveLength(8)
    const plan = planBackfillFromUnverifiedReport(rec, { planId: 'plan_e2e', now: () => Date.parse('2026-11-18T10:00:00Z') })
    const by = (c: PlanClass) => plan.items.filter(i => i.class === c).map(i => `${i.assetId}:${i.rendition}`).sort()
    expect(by('ALREADY_CONFIRMED')).toEqual(['a1:medium', 'a1:thumbnail'])
    expect(by('COPY_REQUIRED')).toEqual(['a2:medium', 'a2:thumbnail', 'a3:thumbnail'])
    expect(by('CONFIRMATION_REQUIRED')).toEqual(['a3:medium'])
    expect(by('NOT_ELIGIBLE')).toEqual(['a4:medium', 'a4:thumbnail'])
    expect(plan.bytes).toEqual({ knownToCopy: 10 + 2 + 3, medium: 10, thumbnail: 5, unknownSizeCount: 0 })
    expect(plan.readiness).toBe('READY_FOR_REVIEW')
    expect(plan.source).toMatchObject({ scanId: 'e2e', environment: { deploymentEnv: 'development', projectId: 'demo-rdinv-test' } })
    const sampleDir = process.env.RD_PLAN_SAMPLE_DIR
    if (sampleDir) {
      writeFileSync(join(sampleDir, 'sample-plan.json'), JSON.stringify(plan, null, 2))
      writeFileSync(join(sampleDir, 'sample-plan.md'), formatBackfillPlanMarkdown(plan))
    }
  })
})

describe('2B.2 · safety', () => {
  it('26. plan JSON and Markdown contain no URLs, signatures or secrets; never claim authorization', () => {
    const p = planBackfillFromUnverifiedReport(report([...both(1), ...both(2, e => { e.publicCopy.state = 'missing'; e.confirmation = 'absent' })]))
    const text = JSON.stringify(p) + formatBackfillPlanMarkdown(p)
    expect(text).not.toMatch(/https?:\/\//)
    expect(text).not.toMatch(/X-Amz|signature|secret|password|token|@[a-z0-9.-]+\.[a-z]{2,}/i)
    expect(p.writesAuthorized).toBe(false)
    expect(formatBackfillPlanMarkdown(p)).toMatch(/authorizes \*\*no\*\* writes/)
    expect(text).not.toMatch(/(?<!NO )WRITES AUTHORIZED/)
    expect(text).not.toMatch(/"writesAuthorized":true/)
  })

  it('28. no mutation path: the planner module has no I/O and no write API; actions are descriptive', () => {
    const src = readFileSync(join(process.cwd(), 'features/media-studio/reconciliation/backfillPlanner.ts'), 'utf8').replace(/^\s*\/\/.*$/gm, '')
    expect(src).not.toMatch(/\b(publishCopy|unpublish|copyToPublic|deleteFromPublic|confirmPublicCopy|invalidatePublicCopy|runTransaction|adminDb|FieldValue|createJob|enqueue\w*|fetch\(|writeFile|S3Client|firebase-admin)\b/)
    const runtimeImports = (src.match(/^import (?!type).*$/gm) ?? [])
    expect(runtimeImports.every(l => /platform-storage\/utils\/(publicObjects|validation|objectKey)'|media-studio\/inventory\/provenanceRules'/.test(l))).toBe(true)
    // RD-STORAGE Commit 1 — the provenance rules it uses are themselves pure: no imports at all
    expect(readFileSync(join(process.cwd(), 'features/media-studio/inventory/provenanceRules.ts'), 'utf8')).not.toMatch(/^import /m)
    const p = planBackfillFromUnverifiedReport(report([...both(1), ...both(2, e => { e.publicCopy.state = 'missing'; e.confirmation = 'absent' }), ...both(3, e => { e.recorded.etag = null })]))
    expect(new Set(p.items.map(i => i.action))).toEqual(new Set(['NONE', 'COPY_PUBLIC_RENDITION', 'INVESTIGATE_SOURCE_METADATA']))
  })

  it('27. the CLI runs OFFLINE: no Firebase, no AWS SDK, no network, no .env read (child process with tripwires)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-plan-'))
    const input = join(dir, 'merged-report.json')
    // P2.3 A3.1 — the planner only accepts a SIGNED merged report; the key is handed over in memory (IPC).
    // RD-STORAGE Commit 1 — a signed merged report always names its source dataset (the verified planner requires it).
    const provenance = { datasetId: 'ds_testabc1_0a1b2c3d', extractedAt: new Date(Date.now() - 3_600_000).toISOString(), datasetTag: 'a'.repeat(64), fixtureSha256: 'b'.repeat(64) }
    writeFileSync(input, serializeSignedArtifact('merged-report', report([...both(1), ...both(2, e => { e.publicCopy.state = 'missing'; e.confirmation = 'absent' })], { environment: { ...report([]).environment, datasetProvenance: provenance } }), TEST_INTEGRITY_KEY))
    const guard = join(dir, 'guard.cjs')
    writeFileSync(guard, `
      const Module = require('module'); const net = require('net'); const tls = require('tls'); const fs = require('fs'); const path = require('path')
      const origLoad = Module._load
      Module._load = function (req, ...rest) {
        if (/^(firebase-admin|@aws-sdk|@google-cloud|@smithy)(\\/|$)/.test(req)) throw new Error('TRIPWIRE: loaded ' + req)
        return origLoad.call(this, req, ...rest)
      }
      for (const m of [net, tls]) m.connect = m.createConnection = () => { throw new Error('TRIPWIRE: network') }
      const wrap = (fn) => function (p, ...a) { if (typeof p === 'string' && /^\\.env(\\.|$)/.test(path.basename(p))) throw new Error('TRIPWIRE: env file ' + p); return fn.call(this, p, ...a) }
      fs.readFileSync = wrap(fs.readFileSync); fs.openSync = wrap(fs.openSync)
      process.stderr.write('GUARD_ACTIVE\\n')
    `)
    const repo = process.cwd()
    const env = { ...process.env, JITI_TSCONFIG_PATHS: join(repo, 'tsconfig.json'), NODE_OPTIONS: `--require "${guard.replace(/\\/g, '/')}"` }
    const jiti = join(repo, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
    const out = join(dir, 'plan.json')
    const run = await runInventoryCli(jiti, repo, 'scripts/plan-public-backfill.ts', ['--dry-run', '--input', input, '--output', out], env, TEST_INTEGRITY_KEY)
    expect(run.stderr).toContain("GUARD_ACTIVE")              // the tripwires really were installed
    expect(run.stderr).not.toMatch(/TRIPWIRE/)
    expect(run.status, run.stdout + run.stderr).toBe(0)
    expect(run.stdout).toContain(PLAN_LABEL_READY)
    const plan = JSON.parse(readFileSync(out, 'utf8')) as BackfillPlan
    expect(plan.counts.byClass.COPY_REQUIRED).toBe(2)
    expect(plan.bytes.knownToCopy).toBe(SIZE.medium + SIZE.thumbnail)
    expect(existsSync(join(dir, 'plan.md'))).toBe(true)

    // the tripwire works: the guard really refuses firebase-admin
    expect(() => execFileSync(process.execPath, ['-e', 'require("firebase-admin")'], { cwd: repo, env, stdio: 'pipe' })).toThrow(/TRIPWIRE/)

    // flags and inputs are refused with exit 2 (flag errors before any key is requested: no key channel given)
    const refuse = (args: string[], key?: Uint8Array) => runInventoryCli(jiti, repo, 'scripts/plan-public-backfill.ts', args, env, key)
    expect((await refuse(['--input', input, '--output', out])).status).toBe(2)                      // no --dry-run
    expect((await refuse(['--dry-run', '--output', out])).status).toBe(2)                           // no --input
    expect((await refuse(['--dry-run', '--input', input])).status).toBe(2)                          // no --output
    writeFileSync(join(dir, 'bad.json'), '{ not json')
    // RD-STORAGE Commit 1 — an existing plan is never overwritten (exclusive creation); later runs use fresh outputs
    expect((await refuse(['--dry-run', '--input', input, '--output', out], TEST_INTEGRITY_KEY)).stderr).toMatch(/already exists/)
    const bad = await refuse(['--dry-run', '--input', join(dir, 'bad.json'), '--output', join(dir, 'plan-bad.json')], TEST_INTEGRITY_KEY)
    expect(bad.status).toBe(2); expect(bad.stderr).toMatch(/could not be read as JSON/)
    writeFileSync(join(dir, 'v2.json'), serializeSignedArtifact('merged-report', { ...report([]), schemaVersion: 2 }, TEST_INTEGRITY_KEY))
    expect((await refuse(['--dry-run', '--input', join(dir, 'v2.json'), '--output', join(dir, 'plan-v2.json')], TEST_INTEGRITY_KEY)).stderr).toMatch(/Unsupported reconciliation report schema version/)
    expect((await refuse(['--dry-run', '--input', input, '--output', input])).stderr).toMatch(/must not overwrite the input/)
    // an UNSIGNED Phase 2B report (the planner's former input) is refused before any of it is used
    writeFileSync(join(dir, 'unsigned.json'), JSON.stringify(report([...both(1)])))
    const unsigned = await refuse(['--dry-run', '--input', join(dir, 'unsigned.json'), '--output', join(dir, 'u.json')], TEST_INTEGRITY_KEY)
    expect(unsigned.status).toBe(2); expect(unsigned.stderr).toMatch(/no integrity tag/); expect(existsSync(join(dir, 'u.json'))).toBe(false)
  }, 120_000)
})
