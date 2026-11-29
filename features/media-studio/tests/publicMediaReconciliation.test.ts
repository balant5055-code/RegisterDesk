// RD-STORAGE-04 Phase 2B.1 — READ-ONLY public media reconciliation.
//
// The engine runs against the REAL StorageService over the in-memory FakeStorageProvider (private +
// simulated public bucket) and an in-memory, DEEP-FROZEN set of media / event records. Every storage
// write method is spied and must never be called; the records are frozen and compared before/after.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MediaAssetDoc, MediaAssetStatus } from '@/features/media-studio/types'
import { StorageService } from '@/features/platform-storage/services/StorageService'
import { StorageError } from '@/features/platform-storage/types/errors'
import { FakeStorageProvider } from '@/features/platform-storage/tests/fakeProvider'
import { canExposePublicEvent } from '@/lib/events/publicVisibility'
import { isContentTakenDown } from '@/lib/admin/moderation'
import {
  FINDING_CATALOG, formatReconcileSummary, reconcilePublicMedia,
  type EventRecordView, type EventRef, type FindingCode, type ReconcileReader, type ReconcileReport,
} from '@/features/media-studio/reconciliation/publicMediaReconciliation'

const SLUG = 'kochi-marathon-YYw3OU'
const uuid = (n: number) => `${String(n).padStart(8, '0')}-d9cb-469f-a165-70867728950e`
const key = (r: string, n: number, slug = SLUG, ext = 'jpg') => `events/${slug}/photos/${r}/${uuid(n)}.${ext}`

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v) }
  return o
}

interface World {
  fake: FakeStorageProvider
  svc: StorageService
  assets: MediaAssetDoc[]
  events: Map<string, EventRecordView>
  gallery: Map<string, { enabled: boolean; source: 'event' | 'plan' | 'global' }>
  galleries: EventRef[]
  publicOn: boolean
  over: Partial<ReconcileReader>
  writes: ReturnType<typeof vi.spyOn>[]
}

function makeWorld(publicOn = true): World {
  const fake = new FakeStorageProvider({ publicBase: 'https://cdn.test', publicBucketWritable: publicOn })
  const w: World = {
    fake, svc: new StorageService(fake), assets: [], events: new Map(), gallery: new Map(), galleries: [], publicOn, over: {}, writes: [],
  }
  w.events.set(SLUG, { exists: true, uid: 'org1', draftId: 'ev1', lifecycleStatus: 'published', moderationStatus: 'active' })
  w.gallery.set('ev1', { enabled: true, source: 'global' })
  w.galleries.push({ organizerUid: 'org1', eventId: 'ev1', eventSlug: SLUG, galleryId: 'g-ev1' })
  // EVERY mutating storage method is a spy that must never fire.
  for (const m of ['upload', 'delete', 'copy', 'move', 'copyToPublic', 'deleteFromPublic', 'generateSignedUrl'] as const) {
    w.writes.push(vi.spyOn(fake, m))
  }
  return w
}

/** A ready PUBLIC photo whose private sources exist; `publish` adds verified public copies + confirmations. */
function addPhoto(w: World, n: number, opts: { publish?: boolean; over?: Partial<MediaAssetDoc>; slug?: string; eventId?: string } = {}): MediaAssetDoc {
  const slug = opts.slug ?? SLUG
  const a = {
    assetId: `a${n}`, schemaVersion: 1, organizerUid: 'org1', eventId: opts.eventId ?? 'ev1', eventSlug: slug, galleryId: 'g1', albumId: null,
    checksum: 'c', originalFilename: null,
    renditions: {
      original:  { path: key('original', n, slug),  size: 3, mimeType: 'image/jpeg', width: 1, height: 1, etag: `o${n}` },
      medium:    { path: key('medium', n, slug),    size: 3, mimeType: 'image/jpeg', width: 1, height: 1, etag: `m${n}` },
      thumbnail: { path: key('thumbnail', n, slug), size: 3, mimeType: 'image/jpeg', width: 1, height: 1, etag: `t${n}` },
    },
    bytesStored: 9, bytesOriginalSource: 9, mimeType: 'image/jpeg', width: 1, height: 1, profileId: 'p',
    status: 'ready', visibility: 'PUBLIC', uploadedBy: 'u', uploadedAt: 1, updatedAt: 1, downloadCount: 0,
    ...opts.over,
  } as MediaAssetDoc
  for (const r of ['original', 'medium', 'thumbnail'] as const) {
    const rec = a.renditions[r]!
    // `checksum` is what the fake's HEAD (getMetadata) reports — like R2, the object's ETag.
    w.fake.objects.set(rec.path, { body: new Uint8Array([1, 2, 3]), mimeType: 'image/jpeg', metadata: { etag: rec.etag!, checksum: rec.etag! }, cacheControl: null, updatedAt: '' })
  }
  if (opts.publish) {
    for (const r of ['medium', 'thumbnail'] as const) {
      const rec = a.renditions[r]!
      w.fake.publicObjects.set(rec.path, { body: new Uint8Array([1, 2, 3]), mimeType: 'image/jpeg', metadata: { etag: rec.etag! }, cacheControl: 'public, max-age=3600', updatedAt: '' })
    }
    a.publicCopies = {
      medium:    { path: a.renditions.medium!.path,    sourceEtag: a.renditions.medium!.etag!,    confirmedAt: 1_700_000_000_000 },
      thumbnail: { path: a.renditions.thumbnail!.path, sourceEtag: a.renditions.thumbnail!.etag!, confirmedAt: 1_700_000_000_000 },
    }
  }
  w.assets.push(a)
  return a
}

function reader(w: World): ReconcileReader {
  const page = <T,>(all: T[], cursor: string | null, limit: number, id: (x: T) => string) => {
    const start = cursor ? all.findIndex(x => id(x) === cursor) + 1 : 0
    const items = all.slice(start, start + limit)
    return { items, nextCursor: start + limit < all.length ? id(items[items.length - 1]) : null }
  }
  const base: ReconcileReader = {
    environment: () => ({
      deploymentEnv: 'development', privateBucket: 'registerdesk-assets', publicBucket: w.publicOn ? 'registerdesk-public' : '',
      publicState: w.publicOn ? 'ready' : 'not_configured', publicInspectable: w.publicOn, privateInspectable: true,
    }),
    listGalleriesPage: async (cursor, limit) => page(w.galleries, cursor, limit, g => g.galleryId ?? g.eventId),
    readEvent: async slug => w.events.get(slug) ?? { exists: false },
    galleryEnabled: async ref => w.gallery.get(ref.eventId) ?? { enabled: true, source: 'global' },
    authoritativeEligible: async slug => {
      const e = w.events.get(slug); if (!e?.exists) return false
      const g = w.gallery.get(e.draftId!) ?? { enabled: true }
      return canExposePublicEvent(e.lifecycleStatus ?? null) && !isContentTakenDown(e.moderationStatus ?? null) && g.enabled
    },
    listAssetsPage: async (ref, status: MediaAssetStatus, cursor, limit) =>
      page(w.assets.filter(a => a.organizerUid === ref.organizerUid && a.eventId === ref.eventId && a.status === status), cursor, limit, a => a.assetId),
    privateProbe: async slug => { await w.svc.listEvent(slug, { limit: 1 }) },
    privateHead: key => w.svc.getMetadata(key),
    publicList: async (prefix, cursor, limit) => { const p = await w.svc.listPublished(prefix, { cursor, limit }); return { items: p.objects, nextCursor: p.nextCursor } },
    publicHead: key => w.svc.publishedMetadata(key),
    publicScan: async (cursor, limit) => { const p = await w.svc.scanPublishedBucket({ cursor, limit }); return { items: p.objects, nextCursor: p.nextCursor } },
  }
  return { ...base, ...w.over }
}

async function scan(w: World, opts: Partial<Parameters<typeof reconcilePublicMedia>[1]> = {}): Promise<ReconcileReport> {
  w.assets.forEach(deepFreeze)
  const before = JSON.stringify(w.assets)
  const privBefore = [...w.fake.objects.keys()].sort().join('|')
  const pubBefore  = [...w.fake.publicObjects.keys()].sort().join('|')
  const report = await reconcilePublicMedia(reader(w), { scope: { kind: 'all' }, scanId: 'test-scan', ...opts })
  // ── 22 / 23: NOTHING was mutated, on any run ──
  for (const spy of w.writes) expect(spy, String(spy.getMockName())).not.toHaveBeenCalled()
  expect(JSON.stringify(w.assets)).toBe(before)
  expect([...w.fake.objects.keys()].sort().join('|')).toBe(privBefore)
  expect([...w.fake.publicObjects.keys()].sort().join('|')).toBe(pubBefore)
  return report
}

const codes = (r: ReconcileReport) => r.findings.map(f => f.code)
const has = (r: ReconcileReport, code: FindingCode, pred: (f: ReconcileReport['findings'][number]) => boolean = () => true) =>
  r.findings.some(f => f.code === code && pred(f))
const notFound = () => new StorageError('NOT_FOUND', 'x')
const denied   = () => new StorageError('INVALID_CREDENTIALS', 'x', 'AccessDenied')
const noBucket = () => new StorageError('BUCKET_NOT_FOUND', 'x', 'NoSuchBucket')

beforeEach(() => { vi.restoreAllMocks() })

describe('reconciliation — healthy and public-copy findings', () => {
  it('1. a healthy eligible photo with matching private and public objects is healthy (no findings)', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true })
    const r = await scan(w)
    expect(r.findings).toEqual([])
    expect(r.counts).toMatchObject({ events: 1, mediaRecords: 1, privateObjectsChecked: 2, publicObjectsChecked: 2, healthy: 2 })
    expect(r.completed).toBe(true)
    expect(r.mode).toBe('read-only')
  })

  it('2. eligible photo missing its public copy → PUBLIC_COPY_MISSING (+ event aggregate)', async () => {
    const w = makeWorld(); addPhoto(w, 1)
    const r = await scan(w)
    expect(codes(r).filter(c => c === 'PUBLIC_COPY_MISSING')).toHaveLength(2)
    expect(has(r, 'EVENT_ELIGIBLE_PHOTOS_UNPUBLISHED')).toBe(true)
    expect(r.findings.find(f => f.code === 'PUBLIC_COPY_MISSING')!.action).toBe('COPY_PUBLIC_RENDITION')
  })

  it('3. public copy present but no confirmation → PUBLIC_COPY_UNCONFIRMED', async () => {
    const w = makeWorld(); const a = addPhoto(w, 1, { publish: true }); delete a.publicCopies
    const r = await scan(w)
    expect(codes(r).filter(c => c === 'PUBLIC_COPY_UNCONFIRMED')).toHaveLength(2)
    expect(r.findings.find(f => f.code === 'PUBLIC_COPY_UNCONFIRMED')!.action).toBe('REBUILD_CONFIRMATION')
  })

  it('4. confirmation for a stale source ETag → CONFIRMATION_SOURCE_STALE', async () => {
    const w = makeWorld(); const a = addPhoto(w, 1, { publish: true })
    a.publicCopies!.medium = { path: a.renditions.medium!.path, sourceEtag: 'OLD', confirmedAt: 1 }
    const r = await scan(w)
    expect(has(r, 'CONFIRMATION_SOURCE_STALE', f => f.rendition === 'medium')).toBe(true)
  })

  it('5. confirmation present but the public object is missing → CONFIRMED_PUBLIC_COPY_MISSING', async () => {
    const w = makeWorld(); const a = addPhoto(w, 1, { publish: true })
    w.fake.publicObjects.delete(a.renditions.medium!.path)
    const r = await scan(w)
    expect(has(r, 'CONFIRMED_PUBLIC_COPY_MISSING', f => f.rendition === 'medium' && f.severity === 'high')).toBe(true)
  })

  it('9b. public object whose version/type differs from the source → PUBLIC_COPY_MISMATCH', async () => {
    const w = makeWorld(); const a = addPhoto(w, 1, { publish: true })
    w.fake.publicObjects.get(a.renditions.medium!.path)!.metadata.etag = 'something-else'
    w.fake.publicObjects.get(a.renditions.thumbnail!.path)!.mimeType = 'text/html'
    const r = await scan(w)
    expect(has(r, 'PUBLIC_COPY_MISMATCH', f => f.rendition === 'medium' && /version/.test(f.detail ?? ''))).toBe(true)
    expect(has(r, 'PUBLIC_COPY_MISMATCH', f => f.rendition === 'thumbnail')).toBe(true)
  })

  it('10b. public object for a NON-PUBLIC or deleted photo → PUBLIC_COPY_FOR_INELIGIBLE_PHOTO (critical)', async () => {
    const w = makeWorld()
    addPhoto(w, 1, { publish: true, over: { visibility: 'SIGNED_URL' } })
    addPhoto(w, 2, { publish: true, over: { status: 'deleted' } })
    const r = await scan(w)
    expect(has(r, 'PUBLIC_COPY_FOR_INELIGIBLE_PHOTO', f => f.assetId === 'a1' && f.severity === 'critical')).toBe(true)
    expect(has(r, 'PUBLIC_COPY_FOR_INELIGIBLE_PHOTO', f => f.assetId === 'a2')).toBe(true)
    expect(has(r, 'CONFIRMATION_ON_INELIGIBLE_PHOTO', f => f.assetId === 'a1')).toBe(true)
  })
})

describe('reconciliation — event eligibility (gate predicates, cross-checked)', () => {
  it('6. public object for an UNPUBLISHED event → PUBLIC_COPY_FOR_INELIGIBLE_EVENT', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true })
    w.events.set(SLUG, { ...w.events.get(SLUG)!, lifecycleStatus: 'archived' })
    const r = await scan(w)
    expect(r.events[0].eligibility).toBe('unpublished')
    expect(has(r, 'PUBLIC_COPY_FOR_INELIGIBLE_EVENT', f => f.detail === 'event unpublished' && f.severity === 'critical')).toBe(true)
  })

  it('7. public object for a TAKEN-DOWN event → PUBLIC_COPY_FOR_INELIGIBLE_EVENT', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true })
    w.events.set(SLUG, { ...w.events.get(SLUG)!, moderationStatus: 'taken_down' })
    const r = await scan(w)
    expect(r.events[0].eligibility).toBe('taken_down')
    expect(has(r, 'PUBLIC_COPY_FOR_INELIGIBLE_EVENT', f => f.detail === 'event taken_down')).toBe(true)
  })

  it('8. gallery disabled BY THE EVENT → gallery_disabled_event', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true })
    w.gallery.set('ev1', { enabled: false, source: 'event' })
    const r = await scan(w)
    expect(r.events[0].eligibility).toBe('gallery_disabled_event')
    expect(has(r, 'PUBLIC_COPY_FOR_INELIGIBLE_EVENT', f => f.detail === 'event gallery_disabled_event')).toBe(true)
    expect(has(r, 'GALLERY_DISABLED_GLOBALLY')).toBe(false)
  })

  it('9. gallery disabled GLOBALLY or by plan → GALLERY_DISABLED_GLOBALLY + stale public objects', async () => {
    for (const source of ['global', 'plan'] as const) {
      const w = makeWorld(); addPhoto(w, 1, { publish: true })
      w.gallery.set('ev1', { enabled: false, source })
      const r = await scan(w)
      expect(r.events[0].eligibility).toBe('gallery_disabled_global')
      expect(has(r, 'GALLERY_DISABLED_GLOBALLY')).toBe(true)
      expect(has(r, 'PUBLIC_COPY_FOR_INELIGIBLE_EVENT')).toBe(true)
    }
  })

  it('14. event eligible again but photos lack confirmed copies → EVENT_ELIGIBLE_PHOTOS_UNPUBLISHED', async () => {
    const w = makeWorld(); addPhoto(w, 1); addPhoto(w, 2)
    const r = await scan(w)
    expect(has(r, 'EVENT_ELIGIBLE_PHOTOS_UNPUBLISHED', f => /4 rendition/.test(f.detail ?? ''))).toBe(true)
  })

  it('16. unreadable event record, missing event record, gate disagreement → never healthy', async () => {
    let w = makeWorld(); addPhoto(w, 1, { publish: true })
    w.over.readEvent = async () => { throw Object.assign(new Error('UNAVAILABLE'), { code: 14 }) }
    let r = await scan(w)
    expect(has(r, 'EVENT_RECORD_UNREADABLE', f => f.cause === 'FIRESTORE_ERROR')).toBe(true)
    expect(r.counts.healthy).toBe(0)
    expect(has(r, 'INSPECTION_INDETERMINATE', f => f.detail === 'event eligibility could not be determined')).toBe(true)

    w = makeWorld(); addPhoto(w, 1, { publish: true }); w.events.delete(SLUG)
    r = await scan(w)
    expect(has(r, 'EVENT_RECORD_MISSING')).toBe(true)
    expect(has(r, 'PUBLIC_COPY_FOR_INELIGIBLE_EVENT', f => f.detail === 'event not_found')).toBe(true)

    w = makeWorld(); addPhoto(w, 1, { publish: true }); w.over.authoritativeEligible = async () => false
    r = await scan(w)
    expect(has(r, 'EVENT_ELIGIBILITY_MISMATCH')).toBe(true)
    expect(r.events[0].eligibility).toBe('unknown')
    expect(r.counts.healthy).toBe(0)
  })
})

describe('reconciliation — private storage', () => {
  it('10. missing private source → PRIVATE_SOURCE_MISSING (only after the bucket probe succeeded)', async () => {
    const w = makeWorld(); const a = addPhoto(w, 1, { publish: true })
    w.fake.objects.delete(a.renditions.medium!.path)
    const r = await scan(w)
    expect(has(r, 'PRIVATE_SOURCE_MISSING', f => f.rendition === 'medium' && f.action === 'INVESTIGATE_MISSING_PRIVATE_SOURCE')).toBe(true)
  })

  it('3b. private metadata mismatch, unrecorded version, invalid key', async () => {
    const w = makeWorld(); const a = addPhoto(w, 1, { publish: true })
    Object.assign(w.fake.objects.get(a.renditions.medium!.path)!.metadata, { etag: 'changed', checksum: 'changed' })
    delete a.renditions.thumbnail!.etag
    const b = addPhoto(w, 2)
    b.renditions.medium = { ...b.renditions.medium!, path: key('medium', 2, 'other-event') }
    const r = await scan(w)
    expect(has(r, 'PRIVATE_SOURCE_METADATA_MISMATCH', f => f.assetId === 'a1' && f.rendition === 'medium' && f.detail === 'version')).toBe(true)
    expect(has(r, 'PRIVATE_SOURCE_VERSION_UNRECORDED', f => f.assetId === 'a1' && f.rendition === 'thumbnail')).toBe(true)
    expect(has(r, 'INVALID_RENDITION_KEY', f => f.assetId === 'a2' && f.detail === 'key belongs to another event')).toBe(true)
  })

  it('11. private source ACCESS DENIED → INSPECTION_INDETERMINATE, never "missing" or healthy', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true })
    w.over.privateHead = async () => { throw denied() }
    const r = await scan(w)
    expect(has(r, 'INSPECTION_INDETERMINATE', f => f.cause === 'ACCESS_DENIED')).toBe(true)
    expect(has(r, 'PRIVATE_SOURCE_MISSING')).toBe(false)
    expect(r.counts.healthy).toBe(0)
  })

  it('13. MISSING BUCKET: the probe fails → a HEAD 404 is never reported as "missing"', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true })
    w.over.privateProbe = async () => { throw noBucket() }
    w.over.privateHead  = async () => { throw notFound() }           // what an SDK HEAD would say
    const r = await scan(w)
    expect(has(r, 'INSPECTION_INDETERMINATE', f => f.cause === 'BUCKET_NOT_FOUND' && f.detail === 'private probe')).toBe(true)
    expect(has(r, 'PRIVATE_SOURCE_MISSING')).toBe(false)
    expect(r.counts.healthy).toBe(0)
  })
})

describe('reconciliation — public bucket', () => {
  it('12. public bucket ACCESS DENIED → INSPECTION_INDETERMINATE; nothing is called healthy or orphaned', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true })
    w.over.publicList = async () => { throw denied() }
    const r = await scan(w)
    expect(has(r, 'INSPECTION_INDETERMINATE', f => f.cause === 'ACCESS_DENIED' && /public list/.test(f.detail ?? ''))).toBe(true)
    expect(r.counts.healthy).toBe(0)
    expect(has(r, 'ORPHANED_PUBLIC_OBJECT')).toBe(false)
  })

  it('14b. orphaned public object (approved shape, no record) → REVIEW, never "safe to delete"', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true })
    w.fake.publicObjects.set(key('medium', 99), { body: new Uint8Array([1]), mimeType: 'image/jpeg', metadata: { etag: 'z' }, cacheControl: null, updatedAt: '' })
    const r = await scan(w)
    const f = r.findings.find(x => x.code === 'ORPHANED_PUBLIC_OBJECT')!
    expect(f).toMatchObject({ key: key('medium', 99), action: 'REVIEW_ORPHANED_PUBLIC_OBJECT' })
    expect(Object.values(FINDING_CATALOG).some(c => (c.action as string).includes('DELETE'))).toBe(false)
  })

  it('15. object outside the allow-list (in an event prefix, and via the bounded root scan)', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true })
    const odd = `events/${SLUG}/photos/medium/${uuid(5)}.jpg.html`
    w.fake.publicObjects.set(odd, { body: new Uint8Array([1]), mimeType: 'text/html', metadata: {}, cacheControl: null, updatedAt: '' })
    w.fake.publicObjects.set('certificates/leak.pdf', { body: new Uint8Array([1]), mimeType: 'application/pdf', metadata: {}, cacheControl: null, updatedAt: '' })
    w.fake.publicObjects.set(key('medium', 7, 'another-event-AB12cd'), { body: new Uint8Array([1]), mimeType: 'image/jpeg', metadata: {}, cacheControl: null, updatedAt: '' })
    const r = await scan(w, { scanPublicRoot: true })
    expect(has(r, 'PUBLIC_OBJECT_OUTSIDE_ALLOWLIST', f => f.key === odd)).toBe(true)
    expect(has(r, 'PUBLIC_OBJECT_OUTSIDE_ALLOWLIST', f => f.key === 'certificates/leak.pdf')).toBe(true)
    expect(has(r, 'PUBLIC_OBJECTS_UNVERIFIED', f => /^1 /.test(f.detail ?? ''))).toBe(true)
  })

  it('17. public listing is paginated (cursor followed across pages)', async () => {
    const w = makeWorld()
    for (let i = 1; i <= 7; i++) addPhoto(w, i, { publish: true })
    const listCalls: Array<string | null> = []
    const real = reader(w).publicList
    w.over.publicList = async (prefix, cursor, limit) => { listCalls.push(cursor); return real(prefix, cursor, limit) }
    const r = await scan(w, { pageSize: 3 })
    expect(listCalls.length).toBe(6)                                  // 3 pages × 2 rendition prefixes
    expect(r.counts.publicObjectsListed).toBe(14)
    expect(r.findings).toEqual([])
  })
})

describe('reconciliation — bounds, duplicates, configuration, partial scans', () => {
  it('18. large scan stays bounded: events, assets, list pages and findings are capped and reported', async () => {
    const w = makeWorld()
    for (let i = 1; i <= 60; i++) addPhoto(w, i)                       // 120 PUBLIC_COPY_MISSING
    for (let e = 2; e <= 5; e++) w.galleries.push({ organizerUid: 'org1', eventId: `ev${e}`, eventSlug: `e${e}-AB12cd`, galleryId: `g-ev${e}` })
    const pageSizes: number[] = []
    const real = reader(w).listAssetsPage
    w.over.listAssetsPage = async (ref, s, c, limit) => { pageSizes.push(limit); return real(ref, s, c, limit) }
    const r = await scan(w, { maxEvents: 2, pageSize: 10, maxAssetsPerEvent: 25, maxFindings: 30 })
    expect(r.counts.events).toBe(2)
    expect(r.counts.mediaRecords).toBe(25)
    expect(Math.max(...pageSizes)).toBe(10)
    expect(r.findings.length).toBe(30)
    expect(r.findingsTruncated).toBe(true)
    expect(r.byCode.PUBLIC_COPY_MISSING).toBe(50)                     // counts stay exact past the cap
    expect(r.incomplete.map(i => i.reason)).toEqual(expect.arrayContaining(['event limit reached (2)', 'asset limit reached (25)']))
    // Resumable: the next scan starts after the last gallery actually consumed.
    expect(r.incomplete.find(i => i.reason === 'event limit reached (2)')!.resumeGalleryCursor).toBe('g-ev2')
    expect(r.completed).toBe(false)
    const next = await scan(w, { scope: { kind: 'all', galleryCursor: 'g-ev2' }, maxEvents: 10 })
    expect(next.events.map(e => e.eventId)).toEqual(['ev3', 'ev4', 'ev5'])
  })

  it('19. duplicate records across pages are skipped; repeated scans give identical findings', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true }); addPhoto(w, 2)
    const real = reader(w).listAssetsPage
    w.over.listAssetsPage = async (ref, s, c, l) => { const p = await real(ref, s, c, l); return { items: [...p.items, ...p.items], nextCursor: p.nextCursor } }
    const r1 = await scan(w)
    const r2 = await scan(w)
    expect(r1.counts.duplicateRecordsSkipped).toBe(2)
    expect(r1.counts.mediaRecords).toBe(2)
    const strip = (r: ReconcileReport) => JSON.stringify({ f: r.findings, c: r.counts, b: r.byCode })
    expect(strip(r1)).toBe(strip(r2))
  })

  it('2B.1.1: R2 NOT configured → private inspection SKIPPED explicitly (no probe, no per-event "indeterminate")', async () => {
    const w = makeWorld(false); addPhoto(w, 1)
    const probe = vi.fn(async () => { throw new StorageError('NOT_CONFIGURED', 'x') })
    const head  = vi.fn(async () => { throw new StorageError('NOT_CONFIGURED', 'x') })
    const base = reader(w)
    w.over.environment = () => ({ ...base.environment(), privateInspectable: false, privateSkipReason: 'R2 not configured' })
    w.over.privateProbe = probe
    w.over.privateHead = head
    const r = await scan(w)
    expect(r.privateInspection).toBe('skipped')
    expect(r.inspectionNotes).toEqual({ private: 'R2 not configured', public: 'public storage not_configured' })
    expect(r.byCode.PRIVATE_INSPECTION_SKIPPED).toBe(1)
    expect(has(r, 'INSPECTION_INDETERMINATE')).toBe(false)
    expect(probe).not.toHaveBeenCalled()
    expect(head).not.toHaveBeenCalled()
    expect(r.counts.privateObjectsChecked).toBe(0)
    expect(r.counts.healthy).toBe(0)
    const s = formatReconcileSummary(r)
    expect(s).toContain('private inspection: skipped (R2 not configured)')
    expect(s).toContain('public inspection: skipped (public storage not_configured)')
  })

  it('20. public storage NOT configured → public inspection SKIPPED (not "healthy")', async () => {
    const w = makeWorld(false); addPhoto(w, 1)
    const r = await scan(w)
    expect(r.publicInspection).toBe('skipped')
    expect(has(r, 'PUBLIC_INSPECTION_SKIPPED')).toBe(true)
    expect(r.counts.healthy).toBe(0)
    expect(r.counts.privateObjectsChecked).toBe(2)                     // private side still inspected
    expect(codes(r).some(c => c.startsWith('PUBLIC_COPY'))).toBe(false)
  })

  it('21. partial scan: a per-call TIMEOUT is indeterminate; the time budget stops the scan with a resume point', async () => {
    let w = makeWorld(); addPhoto(w, 1, { publish: true })
    w.over.publicHead = () => new Promise(() => { /* never resolves */ })
    let r = await scan(w, { perCallTimeoutMs: 20 })
    expect(has(r, 'INSPECTION_INDETERMINATE', f => f.cause === 'TIMEOUT')).toBe(true)
    expect(r.counts.healthy).toBe(0)

    w = makeWorld(); addPhoto(w, 1)
    w.galleries.push({ organizerUid: 'org1', eventId: 'ev2', eventSlug: 'e2-AB12cd', galleryId: 'g-ev2' })
    let clock = 0
    r = await scan(w, { now: () => (clock += 30_000), timeBudgetMs: 50_000 })
    expect(r.completed).toBe(false)
    expect(r.incomplete.some(i => i.reason === 'time budget reached')).toBe(true)
  })

  it('16b. Firestore failure while paging assets → INDETERMINATE + orphan check incomplete', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true })
    w.over.listAssetsPage = async () => { throw Object.assign(new Error('DEADLINE_EXCEEDED'), { code: 4 }) }
    const r = await scan(w)
    expect(has(r, 'INSPECTION_INDETERMINATE', f => f.cause === 'FIRESTORE_ERROR')).toBe(true)
    expect(has(r, 'ORPHAN_CHECK_INCOMPLETE')).toBe(true)
    expect(has(r, 'ORPHANED_PUBLIC_OBJECT')).toBe(false)               // never infer orphans from a failed read
  })

  it('single-event scope and the summary carry no URLs or secrets', async () => {
    const w = makeWorld(); addPhoto(w, 1, { publish: true }); addPhoto(w, 2)
    const r = await scan(w, { scope: { kind: 'event', eventSlug: SLUG } })
    expect(r.scope).toEqual({ kind: 'event', eventSlug: SLUG })
    const text = formatReconcileSummary(r) + JSON.stringify(r)
    expect(text).not.toMatch(/https?:\/\//)
    expect(text).not.toMatch(/X-Amz|signature|secret/i)
    expect(formatReconcileSummary(r)).toMatch(/READ-ONLY/)
    if (process.env.RD_PRINT_RECON_SAMPLE) console.log(formatReconcileSummary(r) + '\n' + JSON.stringify(r, null, 2))
  })
})

describe('reconciliation — read-only by construction (source contracts)', () => {
  const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  // Write APIs, Firestore handles and storage write methods. (In-memory Set.add / Map.set used for
  // bookkeeping inside the engine are not writes to anything external, so they are not listed.)
  const WRITES = /\b(publishCopy|unpublish|copyToPublic|deleteFromPublic|confirmPublicCopy|invalidatePublicCopy|recordPendingPublicCleanup|clearPendingPublicCleanup|markAssetDeleted|setAssetVisibility|registerAsset|removeObjects|runTransaction|adminDb|FieldValue|createJob|enqueue\w*)\b|storage\.(upload|delete|copy|move|generateSignedUrl)\b/

  it('23/22. neither the engine nor its reader references any write API', () => {
    expect(src('features/media-studio/reconciliation/publicMediaReconciliation.ts')).not.toMatch(WRITES)
    expect(src('features/media-studio/reconciliation/reconciliationReader.ts')).not.toMatch(WRITES)
    expect(src('scripts/reconcile-public-media.ts')).not.toMatch(/\b(publishCopy|unpublish|confirmPublicCopy|invalidatePublicCopy|enqueue)/)
  })

  it('the engine imports no repository, storage service or Firestore module', () => {
    const imports = src('features/media-studio/reconciliation/publicMediaReconciliation.ts').match(/^import .*$/gm) ?? []
    for (const line of imports) expect(line).not.toMatch(/repositories|services\/|firebase|platform-storage'$|StorageService/)
  })

  it('the default reader binds ONLY these read functions', () => {
    const s = src('features/media-studio/reconciliation/reconciliationReader.ts')
    for (const fn of ['getEventBySlug', 'resolveMediaConfig', 'resolvePublicEvent', 'listEventAssetsByStatusPage', 'listGalleriesPage',
      'storage.listEvent', 'storage.getMetadata', 'storage.listPublished', 'storage.publishedMetadata', 'storage.scanPublishedBucket']) {
      expect(s, fn).toContain(fn)
    }
    expect(s.match(/storage\.\w+/g)?.every(m => ['storage.listEvent', 'storage.getMetadata', 'storage.listPublished', 'storage.publishedMetadata', 'storage.scanPublishedBucket'].includes(m))).toBe(true)
  })
})
