// RD-STORAGE-04 Phase 2A — public-copy LIFECYCLE integration.
//
// What is real here: the route handlers (asset PATCH / DELETE, overrides PATCH), applyModeration,
// the bulk and revocation job strategies, publicCopyLifecycle, publicCopyService, removeObjects,
// the URL resolver, the StorageService (allow-list) and the public-write switch (env-driven
// `publicWritesEnabled`). What is substituted: Firestore (an in-memory asset store with the SAME rules
// as the repository), authorization, the job kernel, and the object store (FakeStorageProvider with a
// separate simulated public bucket). No network, no emulator, no real R2.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NextRequest } from 'next/server'
import type { MediaAssetDoc, PublicCopyRendition } from '@/features/media-studio/types'
import { FakeStorageProvider } from '@/features/platform-storage/tests/fakeProvider'

// The first boot imports every route and service cold (~5 s); a timed-out test would keep running
// and leak its writes into the next test's fresh state, so the per-test budget is generous.
vi.setConfig({ testTimeout: 30_000 })

// ─── in-memory state shared with the mocks ─────────────────────────────────────
const store = new Map<string, MediaAssetDoc>()
const events = new Map<string, Record<string, unknown>>()   // events/{slug} for applyModeration
const jobs = new Map<string, Record<string, unknown>>()
const calls: string[] = []
const state = { eligible: true, galleryEnabled: true }
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v))

vi.mock('@/lib/firebase/admin', () => ({
  adminDb: {
    collection: () => ({
      doc: (id: string) => ({
        id,
        get: async () => ({ exists: events.has(id), data: () => events.get(id) }),
        update: async (d: Record<string, unknown>) => { events.set(id, { ...(events.get(id) ?? {}), ...d }) },
      }),
    }),
    // RD-E360-P5 — only applyModeration (take-down + its audit row) runs a transaction here.
    runTransaction: async (fn: (t: unknown) => Promise<unknown>) => fn({
      get: (ref: { get: () => unknown }) => ref.get(), update: (ref: { update: (d: unknown) => unknown }, d: unknown) => ref.update(d),
    }),
  },
}))

vi.mock('@/features/media-studio/repositories/assetRepo', async importOriginal => {
  const actual = await importOriginal<typeof import('@/features/media-studio/repositories/assetRepo')>()
  return {
    ...actual,
    getOwnedAsset: async (id: string, uid: string) => { const a = store.get(id); return a && a.organizerUid === uid ? clone(a) : null },
    setAssetVisibility: async (p: { assetId: string; organizerUid: string; visibility: MediaAssetDoc['visibility'] }) => {
      const a = store.get(p.assetId)
      if (!a || a.organizerUid !== p.organizerUid) return { ok: false, status: 404, error: 'Photo not found' }
      if (a.status !== 'ready') return { ok: false, status: 409, error: 'not ready' }
      a.visibility = p.visibility
      if (p.visibility !== 'PUBLIC') delete a.publicCopies            // same write as the real repo
      return { ok: true, asset: clone(a) }
    },
    markAssetDeleted: async (id: string) => {
      const a = store.get(id)
      if (!a) return { ok: false }
      a.status = 'deleted'; delete a.publicCopies                     // same write as the real repo
      return { ok: true, paths: Object.values(a.renditions).map(r => r!.path) }
    },
    confirmPublicCopy: async (p: { assetId: string; organizerUid: string; rendition: PublicCopyRendition; path: string; sourceEtag: string }) => {
      calls.push(`confirm:${p.rendition}`)
      const a = store.get(p.assetId)
      if (!a || a.organizerUid !== p.organizerUid) return { ok: false, reason: 'not_found' }
      if (a.status !== 'ready') return { ok: false, reason: 'not_ready' }
      if (a.visibility !== 'PUBLIC') return { ok: false, reason: 'not_public' }
      const r = a.renditions[p.rendition]
      if (!r || r.path !== p.path) return { ok: false, reason: 'rendition_changed' }
      if (!r.etag || r.etag !== p.sourceEtag) return { ok: false, reason: 'source_changed' }
      a.publicCopies = { ...(a.publicCopies ?? {}), [p.rendition]: { path: p.path, sourceEtag: p.sourceEtag, confirmedAt: 1_700_000_000_000 } }
      return { ok: true }
    },
    invalidatePublicCopy: async (p: { assetId: string; rendition?: PublicCopyRendition }) => {
      calls.push(`invalidate:${p.rendition ?? 'all'}`)
      const a = store.get(p.assetId)
      if (!a) return
      if (p.rendition) delete a.publicCopies?.[p.rendition]
      else delete a.publicCopies
    },
    recordPendingPublicCleanup: async (id: string, paths: readonly string[]) => {
      const a = store.get(id); if (!a) return
      a.publicCleanupPending = true
      a.publicCleanupPaths = [...new Set([...(a.publicCleanupPaths ?? []), ...paths])]
    },
    clearPendingPublicCleanup: async (id: string, paths: readonly string[]) => {
      const a = store.get(id); if (!a) return
      const rest = (a.publicCleanupPaths ?? []).filter(p => !paths.includes(p))
      if (rest.length === 0) { delete a.publicCleanupPending; delete a.publicCleanupPaths } else a.publicCleanupPaths = rest
    },
    listPendingPublicCleanups: async () => [...store.values()].filter(a => a.publicCleanupPending).map(clone),
    listEventReadyAssetsPage: async (p: { organizerUid: string; eventId: string }) => ({
      assets: [...store.values()].filter(a => a.organizerUid === p.organizerUid && a.eventId === p.eventId && a.status === 'ready').map(clone),
      nextCursor: null,
    }),
  }
})

vi.mock('@/features/media-studio/services/authorize', () => ({
  authorizeMedia: async () => ({ ok: true, callerUid: 'u1', workspaceUid: 'org1' }),
  resolveOwnedEvent: async () => ({ ok: true, eventId: 'ev1', eventSlug: SLUG }),
}))
vi.mock('@/features/bib-detection/repositories/photoBibLinkRepo', () => ({ deleteLinksForAsset: async () => 0 }))
vi.mock('@/features/public-gallery/services/publicGalleryService', () => ({
  resolvePublicEvent: async () => (state.eligible ? { organizerUid: 'org1', eventId: 'ev1', eventSlug: SLUG } : null),
}))
vi.mock('@/features/media-studio/repositories/settingsRepo', () => ({ getEventOverride: async () => ({}), saveEventOverride: async () => undefined }))
vi.mock('@/lib/config/resolveMediaConfig', () => ({ resolveMediaConfig: async () => ({ publicGalleryEnabled: state.galleryEnabled }) }))
vi.mock('@/lib/admin/audit', () => ({ logAdminAction: async () => undefined, stageAdminAudit: () => undefined }))
vi.mock('@/lib/jobs/kernel', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/jobs/kernel')>()),
  getJob: async (_c: string, id: string) => jobs.get(id) ?? null,
  createJob: async (_c: string, id: string, seed: Record<string, unknown>) => { const j = { ...seed, jobId: id, status: 'pending' }; jobs.set(id, j); return j },
}))

const SLUG = 'kochi-marathon-YYw3OU'
const key = (r: string, n: number, ext = 'jpg') => `events/${SLUG}/photos/${r}/${String(n).padStart(8, '0')}-d9cb-469f-a165-70867728950e.${ext}`

function seedAsset(id: string, n: number, over: Partial<MediaAssetDoc> = {}): MediaAssetDoc {
  const a = {
    assetId: id, schemaVersion: 1, organizerUid: 'org1', eventId: 'ev1', eventSlug: SLUG, galleryId: 'g1', albumId: null,
    checksum: 'c', originalFilename: null,
    renditions: {
      original:  { path: key('original', n),  size: 5, mimeType: 'image/jpeg', width: 1, height: 1, etag: `o${n}` },
      medium:    { path: key('medium', n),    size: 5, mimeType: 'image/jpeg', width: 1, height: 1, etag: `m${n}` },
      thumbnail: { path: key('thumbnail', n), size: 5, mimeType: 'image/jpeg', width: 1, height: 1, etag: `t${n}` },
    },
    bytesStored: 15, bytesOriginalSource: 15, mimeType: 'image/jpeg', width: 1, height: 1, profileId: 'p',
    status: 'ready', visibility: 'PUBLIC', uploadedBy: 'u1', uploadedAt: 1, updatedAt: 1, downloadCount: 0,
    ...over,
  } as MediaAssetDoc
  store.set(id, a)
  for (const r of Object.values(a.renditions)) {
    fake.objects.set(r!.path, { body: new Uint8Array([1, 2, 3]), mimeType: 'image/jpeg', metadata: { etag: r!.etag! }, cacheControl: null, updatedAt: '' })
  }
  return a
}

let fake: FakeStorageProvider

async function boot(publicOn = true) {
  vi.stubEnv('R2_BUCKET', 'registerdesk-assets')
  vi.stubEnv('R2_PUBLIC_BUCKET', publicOn ? 'registerdesk-public' : '')
  vi.stubEnv('R2_PUBLIC_BUCKET_ENV', publicOn ? 'development' : '')
  vi.stubEnv('VERCEL_ENV', '')
  vi.stubEnv('R2_PUBLIC_URL', '')
  vi.resetModules()
  const providers = await import('@/features/platform-storage/providers')
  fake = new FakeStorageProvider({ publicBase: 'https://cdn.test', publicBucketWritable: publicOn })
  providers.__setProviderForTests('cloudflare-r2', fake)
  return {
    life:    await import('@/features/media-studio/services/publicCopyLifecycle'),
    upload:  await import('@/features/media-studio/services/uploadService'),
    revoke:  await import('@/features/media-studio/jobs/publicCopyRevokeJob'),
    bulk:    await import('@/features/media-studio/jobs/bulkAssetJob'),
    maint:   await import('@/features/media-studio/services/maintenanceService'),
    route:   await import('@/app/api/organizer/media-studio/assets/[assetId]/route'),
    overr:   await import('@/app/api/organizer/media-studio/overrides/route'),
    moder:   await import('@/lib/admin/moderationService'),
  }
}

const req = (method: string, body?: unknown) =>
  new NextRequest('https://app.test/api/x', { method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) })
const params = (assetId: string) => ({ params: Promise.resolve({ assetId }) })
const pub = (n: number, r = 'medium') => fake.publicObjects.has(key(r, n))

beforeEach(() => {
  store.clear(); events.clear(); jobs.clear(); calls.length = 0
  state.eligible = true; state.galleryEnabled = true
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.resetModules() })

// ═══ publishing ═══════════════════════════════════════════════════════════════

describe('Phase 2A · publishing', () => {
  it('1. eligible PUBLIC photo: each rendition copied, THEN confirmed; the URL becomes public', async () => {
    const m = await boot()
    const a = seedAsset('a1', 1)
    const report = await m.life.publishEligibleAssetCopies(clone(a))
    expect(report).toMatchObject({ results: { medium: { ok: true }, thumbnail: { ok: true } } })
    expect(pub(1, 'medium') && pub(1, 'thumbnail')).toBe(true)
    expect(pub(1, 'original')).toBe(false)
    expect(calls).toEqual(['confirm:medium', 'confirm:thumbnail'])
    expect(await m.upload.resolveAssetRenditionUrl(store.get('a1')!, ['medium'])).toBe(`https://cdn.test/${key('medium', 1)}`)
  })

  it('2. private, non-ready, or ineligible-event photo: no public copy', async () => {
    const m = await boot()
    for (const [i, over] of [[2, { visibility: 'SIGNED_URL' }], [3, { visibility: 'PRIVATE' }], [4, { status: 'pending' }], [5, { status: 'deleted' }]] as const) {
      const a = seedAsset(`a${i}`, i, over as Partial<MediaAssetDoc>)
      expect(await m.life.publishEligibleAssetCopies(clone(a))).toEqual({ skipped: 'not_public' })
    }
    state.eligible = false
    const b = seedAsset('a6', 6)
    expect(await m.life.publishEligibleAssetCopies(clone(b))).toEqual({ skipped: 'event_ineligible' })
    expect(fake.publicObjects.size).toBe(0)
    expect(calls).toEqual([])
  })

  it('3. non-allow-listed renditions are never copied (originals, a branding key in a rendition slot)', async () => {
    const m = await boot()
    const a = seedAsset('a1', 1)
    const brand = `events/${SLUG}/branding/00000001-d9cb-469f-a165-70867728950e.png`
    a.renditions.medium = { path: brand, size: 5, mimeType: 'image/png', width: 1, height: 1, etag: 'b' }
    fake.objects.set(brand, { body: new Uint8Array([1]), mimeType: 'image/png', metadata: { etag: 'b' }, cacheControl: null, updatedAt: '' })
    const report = await m.life.publishEligibleAssetCopies(clone(a))
    expect(report).toMatchObject({ results: { thumbnail: { ok: true } } })
    expect('medium' in (report as { results: object }).results).toBe(false)
    expect(fake.publicObjects.has(brand)).toBe(false)
    expect([...fake.publicObjects.keys()]).toEqual([key('thumbnail', 1)])
    expect(m.life.publicPathsOf(a)).toEqual([key('thumbnail', 1)])
  })

  it('4. one rendition fails verification: it is NOT confirmed; the other still is', async () => {
    const m = await boot()
    const a = seedAsset('a1', 1)
    fake.objects.get(key('thumbnail', 1))!.mimeType = 'application/octet-stream'   // F3 refuses it
    const report = await m.life.publishEligibleAssetCopies(clone(a))
    expect(report).toMatchObject({ results: { medium: { ok: true }, thumbnail: { ok: false, stage: 'copy' } } })
    expect(store.get('a1')!.publicCopies?.medium).toBeTruthy()
    expect(store.get('a1')!.publicCopies?.thumbnail).toBeUndefined()
    expect(pub(1, 'thumbnail')).toBe(false)
    const thumbUrl = await m.upload.resolveAssetRenditionUrl(store.get('a1')!, ['thumbnail'])
    expect(thumbUrl?.startsWith(`https://signed.test/${key('thumbnail', 1)}?`)).toBe(true)
  })

  it('5. source ETag changed before copying: no copy, no confirmation', async () => {
    const m = await boot()
    const a = seedAsset('a1', 1)
    fake.objects.get(key('medium', 1))!.metadata.etag = 'm1-REPLACED'
    const report = await m.life.publishEligibleAssetCopies(clone(a))
    expect(report).toMatchObject({ results: { medium: { ok: false, stage: 'copy' }, thumbnail: { ok: true } } })
    expect(pub(1, 'medium')).toBe(false)
    expect(store.get('a1')!.publicCopies?.medium).toBeUndefined()
  })
})

// ═══ unpublish / delete ═══════════════════════════════════════════════════════

describe('Phase 2A · unpublishing and deletion (real routes and job strategies)', () => {
  async function publishedAsset(m: Awaited<ReturnType<typeof boot>>, id: string, n: number) {
    const a = seedAsset(id, n)
    await m.life.publishEligibleAssetCopies(clone(a))
    expect(pub(n, 'medium') && pub(n, 'thumbnail')).toBe(true)
    return a
  }

  it('6. single unpublish (PATCH route): confirmation invalidated BEFORE the public copy is deleted', async () => {
    const m = await boot()
    await publishedAsset(m, 'a1', 1)
    const order: string[] = []
    const origDelete = fake.deleteFromPublic.bind(fake)
    fake.deleteFromPublic = async (k: string) => { order.push(`delete:${k.includes('/medium/') ? 'medium' : 'thumbnail'}`); return origDelete(k) }
    calls.length = 0
    const res = await m.route.PATCH(req('PATCH', { visibility: 'SIGNED_URL' }), params('a1'))
    expect(res.status).toBe(200)
    order.unshift(...calls)
    // The visibility write itself cleared the confirmation; the sync invalidates again, then deletes.
    expect(order.indexOf('invalidate:all')).toBeLessThan(order.indexOf('delete:medium'))
    expect(pub(1, 'medium') || pub(1, 'thumbnail')).toBe(false)
    expect(store.get('a1')!.publicCopies).toBeUndefined()
    expect(fake.objects.has(key('original', 1))).toBe(true)       // private originals untouched
    const body = await res.json() as { asset: { thumbnailUrl?: string | null } }
    expect(JSON.stringify(body)).not.toContain('https://cdn.test/')
  })

  it('6b. PATCH to PUBLIC publishes through the same route', async () => {
    const m = await boot()
    seedAsset('a1', 1, { visibility: 'SIGNED_URL' })
    const res = await m.route.PATCH(req('PATCH', { visibility: 'PUBLIC' }), params('a1'))
    expect(res.status).toBe(200)
    expect(pub(1, 'medium') && pub(1, 'thumbnail')).toBe(true)
    expect(store.get('a1')!.publicCopies?.medium?.sourceEtag).toBe('m1')
  })

  it('7. bulk unpublish (bulk job strategy): every affected confirmation invalidated and copy removed', async () => {
    const m = await boot()
    for (let i = 1; i <= 3; i++) await publishedAsset(m, `a${i}`, i)
    const ctx = { organizerUid: 'org1', action: 'visibility', toGalleryId: null, toAlbumId: null, visibility: 'PRIVATE' }
    for (let i = 1; i <= 3; i++) {
      const out = await m.bulk.bulkAssetStrategy.processItem(clone(store.get(`a${i}`)!), {} as never, ctx as never)
      expect(out.ok).toBe(true)
    }
    for (let i = 1; i <= 3; i++) {
      expect(store.get(`a${i}`)!.publicCopies).toBeUndefined()
      expect(pub(i, 'medium') || pub(i, 'thumbnail')).toBe(false)
    }
  })

  it('8. single deletion (DELETE route): public copies and private objects removed; response unchanged', async () => {
    const m = await boot()
    await publishedAsset(m, 'a1', 1)
    const res = await m.route.DELETE(req('DELETE'), params('a1'))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ deleted: true, objectsRemoved: 3, objectsFailed: 0, linksRemoved: 0 })
    expect(fake.objects.has(key('original', 1))).toBe(false)
    expect(pub(1, 'medium') || pub(1, 'thumbnail')).toBe(false)
    expect(store.get('a1')!.status).toBe('deleted')
    expect(store.get('a1')!.publicCopies).toBeUndefined()
  })

  it('8b. a failed public removal during deletion is COUNTED, so the record is kept for the reclamation sweep', async () => {
    const m = await boot()
    await publishedAsset(m, 'a1', 1)
    fake.failPublicDeletes.add(key('medium', 1))
    const res = await m.route.DELETE(req('DELETE'), params('a1'))
    expect(await res.json()).toMatchObject({ deleted: true, objectsFailed: 1 })
    expect(store.get('a1')!.publicCopies).toBeUndefined()                 // confirmation still gone
    expect(await m.upload.resolveAssetRenditionUrl(store.get('a1')!, ['medium'])).not.toBe(`https://cdn.test/${key('medium', 1)}`)
  })

  it('9. bulk deletion (bulk job strategy): same protections', async () => {
    const m = await boot()
    for (let i = 1; i <= 2; i++) await publishedAsset(m, `a${i}`, i)
    const ctx = { organizerUid: 'org1', action: 'delete', toGalleryId: null, toAlbumId: null, visibility: null }
    for (let i = 1; i <= 2; i++) {
      expect((await m.bulk.bulkAssetStrategy.processItem(clone(store.get(`a${i}`)!), {} as never, ctx as never)).ok).toBe(true)
      expect(store.get(`a${i}`)!.status).toBe('deleted')
      expect(store.get(`a${i}`)!.publicCopies).toBeUndefined()
      expect(pub(i, 'medium') || pub(i, 'thumbnail') || fake.objects.has(key('original', i))).toBe(false)
    }
  })
})

// ═══ event-level eligibility ══════════════════════════════════════════════════

describe('Phase 2A · event and gallery eligibility', () => {
  async function runRevocation(m: Awaited<ReturnType<typeof boot>>, jobId: string) {
    const job = jobs.get(jobId) as never
    const strat = m.revoke.revokeStrategy(m.life.defaultLifecycleDeps, (async (p: { organizerUid: string; eventId: string }) => ({
      assets: [...store.values()].filter(a => a.organizerUid === p.organizerUid && a.eventId === p.eventId && a.status === 'ready').map(clone),
      nextCursor: null,
    })) as never)
    const ctx = await strat.loadContext(job)
    expect(ctx.ok).toBe(true)
    if (!ctx.ok) return
    const page = await strat.fetchPage(job, ctx.ctx, null, 100)
    for (const item of page.items) expect((await strat.processItem(item, job, ctx.ctx)).ok).toBe(true)
  }

  it('10. gallery disabled (overrides PATCH route): revocation enqueued; running it invalidates and removes', async () => {
    const m = await boot()
    for (let i = 1; i <= 2; i++) { seedAsset(`a${i}`, i); await m.life.publishEligibleAssetCopies(clone(store.get(`a${i}`)!)) }
    state.galleryEnabled = false                                   // the EFFECTIVE switch after the save
    const res = await m.overr.PATCH(req('PATCH', { eventId: 'ev1', overrides: { publicGalleryEnabled: false } }))
    expect(res.status).toBe(200)
    expect(jobs.get('pubrevoke_ev1')).toMatchObject({ kind: 'public_copy_revoke', reason: 'gallery_disabled', eventId: 'ev1' })
    await runRevocation(m, 'pubrevoke_ev1')
    for (let i = 1; i <= 2; i++) {
      expect(store.get(`a${i}`)!.publicCopies).toBeUndefined()
      expect(pub(i, 'medium') || pub(i, 'thumbnail')).toBe(false)
      expect(fake.objects.has(key('original', i))).toBe(true)
    }
  })

  it('10b. an override save that leaves the gallery ENABLED enqueues nothing', async () => {
    const m = await boot()
    const res = await m.overr.PATCH(req('PATCH', { eventId: 'ev1', overrides: {} }))
    expect(res.status).toBe(200)
    expect(jobs.size).toBe(0)
  })

  it('11. event takedown (applyModeration): revocation enqueued; delivery stops at the existing gate', async () => {
    const m = await boot()
    seedAsset('a1', 1); await m.life.publishEligibleAssetCopies(clone(store.get('a1')!))
    events.set(SLUG, { uid: 'org1', draftId: 'ev1', moderationStatus: 'active', title: 'Kochi' })
    const out = await m.moder.applyModeration({
      collection: 'events', slug: SLUG, action: 'take_down', reason: 'policy', adminUid: 'admin1',
      auditAction: 'event.take_down' as never, entityType: 'event' as never, titleOf: () => 'Kochi',
    } as never)
    expect(out).toMatchObject({ ok: true, newStatus: 'taken_down' })
    expect(jobs.get('pubrevoke_ev1')).toMatchObject({ reason: 'takedown', eventSlug: SLUG, organizerUid: 'org1' })
    // Delivery stops at once: the authoritative gate refuses a taken-down event.
    const { isContentTakenDown } = await import('@/lib/admin/moderation')
    expect(isContentTakenDown(events.get(SLUG)!.moderationStatus as never)).toBe(true)
    await runRevocation(m, 'pubrevoke_ev1')
    expect(store.get('a1')!.publicCopies).toBeUndefined()
    expect(pub(1, 'medium') || pub(1, 'thumbnail')).toBe(false)
  })

  it('12. event deletion: the public prefix sweep removes copies and is RETRYABLE when a removal fails', async () => {
    const m = await boot()
    for (let i = 1; i <= 2; i++) { seedAsset(`a${i}`, i); await m.life.publishEligibleAssetCopies(clone(store.get(`a${i}`)!)) }
    fake.failPublicDeletes.add(key('medium', 2))
    let r = await m.life.sweepEventPublicPrefixes(SLUG)
    expect(r).toMatchObject({ removed: 3, failed: [key('medium', 2)], done: false })
    fake.failPublicDeletes.clear()
    r = await m.life.sweepEventPublicPrefixes(SLUG)                // the manifest repeats the step
    expect(r).toMatchObject({ removed: 1, failed: [], done: false })
    r = await m.life.sweepEventPublicPrefixes(SLUG)
    expect(r).toEqual({ removed: 0, failed: [], done: true })
    expect(fake.publicObjects.size).toBe(0)
    expect(fake.objects.size).toBe(6)                               // private objects are the private step's job
    // …and the manifest runs it BEFORE the private sweep and the anchors.
    const { buildDeletionManifest } = await import('@/lib/events/eventDeletion')
    const labels = buildDeletionManifest({ eventSlug: SLUG, eventId: 'ev1', organizerUid: 'org1' }).map(s => s.label)
    expect(labels.indexOf(`r2-public:events/${SLUG}`)).toBeGreaterThanOrEqual(0)
    expect(labels.indexOf(`r2-public:events/${SLUG}`)).toBeLessThan(labels.indexOf(`r2:events/${SLUG}`))
  })
})

// ═══ fail-safe, retry, idempotency ════════════════════════════════════════════

describe('Phase 2A · fail-safe, retry and idempotency', () => {
  it('13. public storage NOT configured: every integration is a no-op; private behaviour unchanged', async () => {
    const m = await boot(false)
    const a = seedAsset('a1', 1)
    expect(m.upload.publicWritesEnabled()).toBe(false)
    expect(await m.life.publishEligibleAssetCopies(clone(a))).toEqual({ skipped: 'public_storage_off' })
    expect(await m.life.revokeAssetPublicCopies(clone(a))).toEqual({ invalidated: false, removed: [], pending: [] })
    expect(await m.revoke.enqueueEventPublicCopyRevocation({ organizerUid: 'org1', eventId: 'ev1', reason: 'lifecycle' }))
      .toEqual({ enqueued: false, reason: 'public_storage_off' })
    expect(await m.maint.retryPendingPublicCleanups()).toBeNull()
    expect(await m.life.sweepEventPublicPrefixes(SLUG)).toEqual({ removed: 0, failed: [], done: true })
    const res = await m.route.DELETE(req('DELETE'), params('a1'))
    expect(await res.json()).toMatchObject({ deleted: true, objectsRemoved: 3, objectsFailed: 0 })
    expect(calls).toEqual([])
    expect(jobs.size).toBe(0)
    // The PATCH route's URL stays a private signed URL.
    seedAsset('a2', 2, { visibility: 'SIGNED_URL' })
    const patched = await m.route.PATCH(req('PATCH', { visibility: 'PUBLIC' }), params('a2'))
    expect(JSON.stringify(await patched.json())).not.toContain('https://cdn.test/')
    expect(fake.publicObjects.size).toBe(0)
  })

  it('14. a public-copy removal failure leaves the confirmation INVALIDATED and records the path', async () => {
    const m = await boot()
    const a = seedAsset('a1', 1); await m.life.publishEligibleAssetCopies(clone(a))
    fake.failPublicDeletes.add(key('thumbnail', 1))
    const r = await m.life.revokeAssetPublicCopies(clone(store.get('a1')!))
    expect(r).toEqual({ invalidated: true, removed: [key('medium', 1)], pending: [key('thumbnail', 1)] })
    expect(store.get('a1')!.publicCopies).toBeUndefined()
    expect(store.get('a1')!.publicCleanupPaths).toEqual([key('thumbnail', 1)])
    store.get('a1')!.visibility = 'PUBLIC'
    expect(await m.upload.resolveAssetRenditionUrl(store.get('a1')!, ['thumbnail'])).not.toBe(`https://cdn.test/${key('thumbnail', 1)}`)
  })

  it('14b. if the INVALIDATION itself fails, nothing is removed and the caller is told (never a false "private")', async () => {
    const m = await boot()
    const a = seedAsset('a1', 1); await m.life.publishEligibleAssetCopies(clone(a))
    const deps = { ...m.life.defaultLifecycleDeps, invalidate: async () => { throw new Error('firestore down') } }
    await expect(m.life.revokeAssetPublicCopies(clone(store.get('a1')!), deps)).rejects.toThrow('firestore down')
    expect(pub(1, 'medium')).toBe(true)
  })

  it('15. retry after a cleanup failure (maintenance step): removes, clears the record, and is idempotent', async () => {
    const m = await boot()
    const a = seedAsset('a1', 1); await m.life.publishEligibleAssetCopies(clone(a))
    fake.failPublicDeletes.add(key('medium', 1))
    await m.life.revokeAssetPublicCopies(clone(store.get('a1')!))
    expect(store.get('a1')!.publicCleanupPending).toBe(true)
    // Still failing: stays pending.
    expect(await m.maint.retryPendingPublicCleanups()).toEqual({ scanned: 1, removed: 0, stillPending: 1 })
    fake.failPublicDeletes.clear()
    expect(await m.maint.retryPendingPublicCleanups()).toEqual({ scanned: 1, removed: 1, stillPending: 0 })
    expect(store.get('a1')!.publicCleanupPending).toBeUndefined()
    expect(pub(1, 'medium')).toBe(false)
    expect(await m.maint.retryPendingPublicCleanups()).toEqual({ scanned: 0, removed: 0, stillPending: 0 })
    expect(await m.life.retryPendingPublicCleanup({ assetId: 'a1', publicCleanupPaths: [key('medium', 1)] }))
      .toEqual({ removed: [key('medium', 1)], stillPending: [] })      // re-deleting an absent object is safe
  })

  it('16. duplicate lifecycle events: one revocation job, one confirmation, no duplicate records', async () => {
    const m = await boot()
    const a = seedAsset('a1', 1)
    await m.life.publishEligibleAssetCopies(clone(a))
    await m.life.publishEligibleAssetCopies(clone(store.get('a1')!))
    expect(store.size).toBe(1)
    expect(Object.keys(store.get('a1')!.publicCopies ?? {}).sort()).toEqual(['medium', 'thumbnail'])
    expect(fake.publicObjects.size).toBe(2)

    const first  = await m.revoke.enqueueEventPublicCopyRevocation({ organizerUid: 'org1', eventId: 'ev1', reason: 'lifecycle' })
    const second = await m.revoke.enqueueEventPublicCopyRevocation({ organizerUid: 'org1', eventId: 'ev1', reason: 'takedown' })
    expect(first).toEqual({ enqueued: true, jobId: 'pubrevoke_ev1', reused: false })
    expect(second).toEqual({ enqueued: true, jobId: 'pubrevoke_ev1', reused: true })
    expect(jobs.size).toBe(1)
    jobs.get('pubrevoke_ev1')!.status = 'completed'                 // a later, separate ineligibility
    const third = await m.revoke.enqueueEventPublicCopyRevocation({ organizerUid: 'org1', eventId: 'ev1', reason: 'lifecycle' })
    expect(third.enqueued && !third.reused && third.jobId.startsWith('pubrevoke_ev1_')).toBe(true)
    expect(jobs.size).toBe(2)

    await m.life.revokeAssetPublicCopies(clone(store.get('a1')!))
    await m.life.revokeAssetPublicCopies(clone(store.get('a1')!))   // idempotent
    expect(store.get('a1')!.publicCopies).toBeUndefined()
    expect(store.get('a1')!.publicCleanupPending).toBeUndefined()
    expect(store.size).toBe(1)
  })
})

// ═══ structural: the remaining hooks exist where the lifecycle actually changes ═

describe('Phase 2A · hook placement (source contracts)', () => {
  const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

  it('lifecycle: leaving the public set enqueues a revocation, lazily and only with a public bucket', () => {
    const s = src('lib/events/lifecycle.ts')
    expect(s).toContain("if (!canExposePublicEvent(newStatus) && (process.env.R2_PUBLIC_BUCKET ?? '').trim())")
    expect(s).toContain("await import('@/features/media-studio/jobs/publicCopyRevokeJob')")
    expect(s).not.toMatch(/^import .*media-studio/m)              // no static media import into the lifecycle
  })

  it('upload completion publishes; the organizer cannot cancel a revocation job', () => {
    expect(src('app/api/organizer/media-studio/uploads/complete/route.ts')).toContain('await publishEligibleAssetCopies(asset)')
    expect(src('app/api/organizer/media-studio/jobs/route.ts')).toContain('|| isPublicCopyRevokeJob(job)')
  })

  it('the maintenance run drives revocation jobs and retries pending cleanups', () => {
    const s = src('features/media-studio/services/maintenanceService.ts')
    expect(s).toContain('if (isPublicCopyRevokeJob(job)) await runPublicCopyRevokeChunk(')
    expect(s).toContain('const publicCleanup = await retryPendingPublicCleanups()')
  })

  it('a replayed registration keeps a pending public cleanup', () => {
    expect(src('features/media-studio/repositories/assetRepo.ts')).toContain('previous?.publicCleanupPending && previous.publicCleanupPaths?.length')
  })
})
