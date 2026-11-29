// RD-STORAGE-04 F2 — a public URL requires a VERIFIED public-copy confirmation for the rendition's
// CURRENT source version. Every test asserts the URL the real resolver RETURNS:
//   • signed  ⇒ https://signed.test/<key>?…   (the FakeStorageProvider's private signed URL)
//   • public  ⇒ https://cdn.test/<key>        (the public bucket's base URL)
// The real StorageService (with its public-object allow-list) runs over the in-memory fake provider.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MediaAssetDoc, PublicCopyRendition } from '@/features/media-studio/types'
import { FakeStorageProvider } from '@/features/platform-storage/tests/fakeProvider'

// The repository module is imported (transitively) by publicCopyService — Firestore is never reached:
// every Firestore-touching dependency is injected or captured below.
const txUpdates: Array<Record<string, unknown>> = []
let txDoc: Record<string, unknown> | null = null
vi.mock('@/lib/firebase/admin', () => ({
  adminDb: {
    collection: () => ({ doc: () => ({ id: 'a1' }) }),
    runTransaction: async (fn: (tx: unknown) => unknown) => fn({
      get: async () => ({ exists: !!txDoc, data: () => txDoc }),
      update: (_ref: unknown, data: Record<string, unknown>) => { txUpdates.push(data) },
    }),
  },
}))

const SLUG  = 'kochi-marathon-YYw3OU'
const MED   = `events/${SLUG}/photos/medium/0f8fad5b-d9cb-469f-a165-70867728950e.jpg`
const THUMB = `events/${SLUG}/photos/thumbnail/1f8fad5b-d9cb-469f-a165-70867728950e.jpg`
const ORIG  = `events/${SLUG}/photos/original/2f8fad5b-d9cb-469f-a165-70867728950e.jpg`
const BRAND = `events/${SLUG}/branding/3f8fad5b-d9cb-469f-a165-70867728950e.png`
const CERT  = `events/${SLUG}/certificates/4f8fad5b-d9cb-469f-a165-70867728950e.pdf`
const ETAG  = 'etag-v1'
const NOW   = { toMillis: () => 1_700_000_000_000 }

function asset(over: Partial<MediaAssetDoc> = {}): MediaAssetDoc {
  return {
    assetId: 'a1', schemaVersion: 1, organizerUid: 'org1', eventId: 'ev1', eventSlug: SLUG,
    galleryId: 'g1', albumId: null, checksum: 'c', originalFilename: null,
    renditions: {
      original:  { path: ORIG,  size: 10, mimeType: 'image/jpeg', width: 1, height: 1, etag: 'etag-o' },
      medium:    { path: MED,   size: 10, mimeType: 'image/jpeg', width: 1, height: 1, etag: ETAG },
      thumbnail: { path: THUMB, size: 10, mimeType: 'image/jpeg', width: 1, height: 1, etag: 'etag-t' },
    },
    bytesStored: 30, bytesOriginalSource: 30, mimeType: 'image/jpeg', width: 1, height: 1,
    profileId: 'p', status: 'ready', visibility: 'PUBLIC', uploadedBy: 'u', uploadedAt: NOW, updatedAt: NOW,
    downloadCount: 0,
    ...over,
  } as MediaAssetDoc
}
const confirmed = (over: Partial<MediaAssetDoc> = {}) =>
  asset({ publicCopies: { medium: { path: MED, sourceEtag: ETAG, confirmedAt: NOW } }, ...over })

const isSigned = (url: string | null, key: string) => !!url && url.startsWith(`https://signed.test/${key}?`)
const isPublic = (url: string | null, key: string) => url === `https://cdn.test/${key}`

/** Loads the REAL resolver over a fake provider (public storage on unless `publicBase: ''`). */
async function load(opts: { publicBase?: string } = {}) {
  vi.resetModules()
  const providers = await import('@/features/platform-storage/providers')
  const fake = new FakeStorageProvider({ publicBase: opts.publicBase ?? 'https://cdn.test', publicBucketWritable: true })
  providers.__setProviderForTests('cloudflare-r2', fake)
  const upload = await import('@/features/media-studio/services/uploadService')
  const svc    = await import('@/features/media-studio/services/publicCopyService')
  const conf   = await import('@/features/media-studio/utils/publicCopyConfirmation')
  const { storage } = await import('@/features/platform-storage')
  return { fake, storage, ...upload, ...svc, ...conf }
}

beforeEach(() => { txUpdates.length = 0; txDoc = null; vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(() => { vi.restoreAllMocks(); vi.resetModules() })

describe('F2 · URL decision (the URL actually returned)', () => {
  it('1. allow-listed key with NO confirmation → private signed URL', async () => {
    const m = await load()
    expect(isSigned(await m.resolveAssetRenditionUrl(asset(), ['medium']), MED)).toBe(true)
  })

  it('2. valid confirmation matching the current source version → public URL', async () => {
    const m = await load()
    expect(isPublic(await m.resolveAssetRenditionUrl(confirmed(), ['medium']), MED)).toBe(true)
    // …and only for the confirmed rendition: the thumbnail has no confirmation.
    expect(isSigned(await m.resolveAssetRenditionUrl(confirmed(), ['thumbnail']), THUMB)).toBe(true)
  })

  it('3. confirmation for a different source ETag (or path, or a legacy record without an etag) → signed', async () => {
    const m = await load()
    const otherEtag = asset({ publicCopies: { medium: { path: MED, sourceEtag: 'etag-OLD', confirmedAt: NOW } } })
    expect(isSigned(await m.resolveAssetRenditionUrl(otherEtag, ['medium']), MED)).toBe(true)
    const otherPath = asset({ publicCopies: { medium: { path: THUMB, sourceEtag: ETAG, confirmedAt: NOW } } })
    expect(isSigned(await m.resolveAssetRenditionUrl(otherPath, ['medium']), MED)).toBe(true)
    const legacy = confirmed()
    delete legacy.renditions.medium!.etag
    expect(isSigned(await m.resolveAssetRenditionUrl(legacy, ['medium']), MED)).toBe(true)
  })

  it('4. malformed confirmation metadata → signed', async () => {
    const m = await load()
    const bad: unknown[] = [
      'yes', [], 42, true, { medium: null }, { medium: 'x' }, { medium: [] },
      { medium: { path: 123, sourceEtag: ETAG, confirmedAt: NOW } },
      { medium: { path: MED, sourceEtag: '', confirmedAt: NOW } },
      { medium: { path: MED, sourceEtag: ETAG } },                       // no confirmation time
      { medium: { path: MED, sourceEtag: ETAG, confirmedAt: 'today' } },
      { medium: { path: MED, sourceEtag: ETAG, confirmedAt: -5 } },
    ]
    for (const publicCopies of bad) {
      const a = asset({ publicCopies: publicCopies as MediaAssetDoc['publicCopies'] })
      expect(isSigned(await m.resolveAssetRenditionUrl(a, ['medium']), MED), JSON.stringify(publicCopies)).toBe(true)
    }
  })

  it('5. after UNPUBLISH (and after leaving PUBLIC) → signed; invalidation happens BEFORE removal', async () => {
    const m = await load()
    m.fake.objects.set(MED, { body: new Uint8Array([1]), mimeType: 'image/jpeg', metadata: { etag: ETAG }, cacheControl: null, updatedAt: '' })
    await m.storage.publishCopy(MED)
    const a = confirmed()
    const calls: string[] = []
    await m.unpublishAssetRendition(a, 'medium', {
      publishCopy: async () => { throw new Error('unused') },
      confirm:     async () => ({ ok: true }),
      invalidate:  async ({ rendition }) => { calls.push('invalidate'); delete a.publicCopies?.[rendition as PublicCopyRendition] },
      unpublish:   async (p) => { calls.push('unpublish'); await m.storage.unpublish(p) },
    })
    expect(calls).toEqual(['invalidate', 'unpublish'])
    expect(m.fake.publicObjects.has(MED)).toBe(false)
    expect(isSigned(await m.resolveAssetRenditionUrl(a, ['medium']), MED)).toBe(true)

    // A stale confirmation on a photo that left PUBLIC can never be honoured (defence in depth).
    for (const visibility of ['SIGNED_URL', 'PRIVATE'] as const) {
      const url = await m.resolveAssetRenditionUrl(confirmed({ visibility }), ['medium'])
      expect(url === null || isSigned(url, MED), visibility).toBe(true)
    }
  })

  it('5b. if removing the public object fails, the photo is ALREADY private (confirmation gone first)', async () => {
    const m = await load()
    const a = confirmed()
    await expect(m.unpublishAssetRendition(a, 'medium', {
      publishCopy: async () => ({ sourceEtag: ETAG }), confirm: async () => ({ ok: true }),
      invalidate:  async ({ rendition }) => { delete a.publicCopies?.[rendition as PublicCopyRendition] },
      unpublish:   async () => { throw new Error('R2 down') },
    })).rejects.toThrow('R2 down')
    expect(isSigned(await m.resolveAssetRenditionUrl(a, ['medium']), MED)).toBe(true)
  })

  it('6. deleted public copy / deleted asset → signed', async () => {
    const m = await load()
    // the public copy was removed through unpublish → its confirmation is gone (test 5); and a
    // DELETED asset never honours a confirmation even if one were left behind:
    expect(await m.resolveAssetRenditionUrl(confirmed({ status: 'deleted' }), ['medium'])).not.toBe(`https://cdn.test/${MED}`)
    expect(isSigned(await m.resolveAssetRenditionUrl(confirmed({ status: 'deleted' }), ['medium']), MED)).toBe(true)
  })

  it('9. originals, branding, certificates and non-allow-listed keys never get a public URL, even with forged confirmations', async () => {
    const m = await load()
    const forged = asset({
      renditions: {
        original: { path: ORIG, size: 1, mimeType: 'image/jpeg', width: 1, height: 1, etag: 'e' },
        medium:   { path: BRAND, size: 1, mimeType: 'image/png', width: 1, height: 1, etag: 'e' },
      },
      publicCopies: { medium: { path: BRAND, sourceEtag: 'e', confirmedAt: NOW } } as MediaAssetDoc['publicCopies'],
    })
    expect(isSigned(await m.resolveAssetRenditionUrl(forged, ['original']), ORIG)).toBe(true)
    expect(isSigned(await m.resolveAssetRenditionUrl(forged, ['medium']), BRAND)).toBe(true)
    // Even a caller that FORCES the flag cannot get a public URL for a non-allow-listed key:
    for (const key of [ORIG, BRAND, CERT]) {
      expect(isSigned(await m.resolveRenditionUrl(key, 'PUBLIC', { publicCopyConfirmed: true }), key), key).toBe(true)
    }
    // The branding overlay's existing call (no confirmation argument) stays signed.
    expect(isSigned(await m.resolveRenditionUrl(BRAND, 'PUBLIC'), BRAND)).toBe(true)
  })

  it('10. public storage NOT configured → unchanged behaviour: signed, confirmed or not', async () => {
    const m = await load({ publicBase: '' })
    expect(isSigned(await m.resolveAssetRenditionUrl(asset(), ['medium']), MED)).toBe(true)
    expect(isSigned(await m.resolveAssetRenditionUrl(confirmed(), ['medium']), MED)).toBe(true)
    expect(isSigned(await m.resolveRenditionUrl(MED, 'PUBLIC'), MED)).toBe(true)
    expect(await m.resolveRenditionUrl(MED, 'PRIVATE')).toBeNull()      // PRIVATE: no URL, as before
  })
})

describe('F2 · publish flow — confirmation only after a verified copy', () => {
  const seed = (m: Awaited<ReturnType<typeof load>>, etag = ETAG, mimeType = 'image/jpeg') =>
    m.fake.objects.set(MED, { body: new Uint8Array([1]), mimeType, metadata: { etag }, cacheControl: null, updatedAt: '' })

  /** Deps over the REAL storage service; confirm/invalidate mutate the in-memory record. */
  const deps = (m: Awaited<ReturnType<typeof load>>, a: MediaAssetDoc, over: Partial<Parameters<typeof m.publishAssetRendition>[2]> = {}) => ({
    publishCopy: (p: string, o: { expectedEtag: string }) => m.storage.publishCopy(p, o),
    unpublish:   (p: string) => m.storage.unpublish(p),
    confirm:     async (c: { rendition: PublicCopyRendition; path: string; sourceEtag: string }) => {
      a.publicCopies = { ...(a.publicCopies ?? {}), [c.rendition]: { path: c.path, sourceEtag: c.sourceEtag, confirmedAt: NOW } }
      return { ok: true as const }
    },
    invalidate:  async ({ rendition }: { rendition?: PublicCopyRendition }) => { if (rendition) delete a.publicCopies?.[rendition] },
    ...over,
  })

  it('a verified copy + confirmation → public URL', async () => {
    const m = await load(); seed(m)
    const a = asset()
    expect(await m.publishAssetRendition(a, 'medium', deps(m, a))).toEqual({ ok: true })
    expect(m.fake.publicObjects.has(MED)).toBe(true)
    expect(isPublic(await m.resolveAssetRenditionUrl(a, ['medium']), MED)).toBe(true)
  })

  it('7. failed verification (source changed since it was recorded) → no copy, no confirmation, stale one cleared → signed', async () => {
    const m = await load(); seed(m, 'etag-CHANGED')
    const a = confirmed()                                         // a stale confirmation exists
    const confirm = vi.fn(async () => ({ ok: true as const }))
    const out = await m.publishAssetRendition(a, 'medium', deps(m, a, { confirm }))
    expect(out).toMatchObject({ ok: false, stage: 'copy' })
    expect(confirm).not.toHaveBeenCalled()
    expect(m.fake.publicObjects.has(MED)).toBe(false)
    expect(isSigned(await m.resolveAssetRenditionUrl(a, ['medium']), MED)).toBe(true)
  })

  it('7b. a source failing content verification (F3) → no copy, no confirmation → signed', async () => {
    const m = await load(); seed(m, ETAG, 'application/octet-stream')
    const a = asset()
    expect(await m.publishAssetRendition(a, 'medium', deps(m, a))).toMatchObject({ ok: false, stage: 'copy' })
    expect(m.fake.publicObjects.has(MED)).toBe(false)
    expect(isSigned(await m.resolveAssetRenditionUrl(a, ['medium']), MED)).toBe(true)
  })

  it('8. Firestore failure while confirming → no confirmation → signed (the copy is never served)', async () => {
    const m = await load(); seed(m)
    const a = asset()
    const out = await m.publishAssetRendition(a, 'medium', deps(m, a, { confirm: async () => { throw new Error('firestore unavailable') } }))
    expect(out).toMatchObject({ ok: false, stage: 'confirm' })
    expect(isSigned(await m.resolveAssetRenditionUrl(a, ['medium']), MED)).toBe(true)
  })

  it('8b. a record that cannot be read cleanly (throwing accessor) → signed, never public', async () => {
    const m = await load()
    const a = confirmed()
    Object.defineProperty(a, 'publicCopies', { get() { throw new Error('corrupt read') } })
    expect(m.isPublicCopyConfirmed(a, 'medium')).toBe(false)
    expect(isSigned(await m.resolveAssetRenditionUrl(a, ['medium']), MED)).toBe(true)
  })

  it('precondition: not ready / not PUBLIC / no recorded version → nothing is copied', async () => {
    const m = await load(); seed(m)
    const legacy = asset(); delete legacy.renditions.medium!.etag
    for (const a of [asset({ status: 'pending' }), asset({ visibility: 'SIGNED_URL' }), legacy]) {
      expect(await m.publishAssetRendition(a, 'medium', deps(m, a))).toMatchObject({ ok: false, stage: 'precondition' })
    }
    expect(m.fake.publicObjects.size).toBe(0)
  })
})

describe('F2 · repository invalidation (Firestore captured, never reached)', () => {
  it('leaving PUBLIC clears publicCopies in the SAME write; staying PUBLIC does not', async () => {
    vi.resetModules()
    const repo = await import('@/features/media-studio/repositories/assetRepo')
    for (const visibility of ['SIGNED_URL', 'PRIVATE'] as const) {
      txUpdates.length = 0
      txDoc = confirmed() as unknown as Record<string, unknown>
      const out = await repo.setAssetVisibility({ assetId: 'a1', organizerUid: 'org1', visibility })
      expect(out.ok).toBe(true)
      expect(txUpdates).toHaveLength(1)
      expect(Object.keys(txUpdates[0])).toContain('publicCopies')
      if (out.ok) expect(out.asset.publicCopies).toBeUndefined()
    }
    txUpdates.length = 0
    txDoc = confirmed() as unknown as Record<string, unknown>
    await repo.setAssetVisibility({ assetId: 'a1', organizerUid: 'org1', visibility: 'PUBLIC' })
    expect(Object.keys(txUpdates[0])).not.toContain('publicCopies')
  })

  it('confirmPublicCopy writes ONLY for a ready PUBLIC asset whose recorded version matches', async () => {
    vi.resetModules()
    const repo = await import('@/features/media-studio/repositories/assetRepo')
    const base = { assetId: 'a1', organizerUid: 'org1', rendition: 'medium' as const, path: MED, sourceEtag: ETAG }
    const cases: [Partial<MediaAssetDoc> | null, string][] = [
      [null, 'not_found'],
      [{ organizerUid: 'someone-else' }, 'not_found'],
      [{ status: 'deleted' }, 'not_ready'],
      [{ visibility: 'SIGNED_URL' }, 'not_public'],
    ]
    for (const [over, reason] of cases) {
      txUpdates.length = 0
      txDoc = over === null ? null : asset(over) as unknown as Record<string, unknown>
      expect(await repo.confirmPublicCopy(base)).toEqual({ ok: false, reason })
      expect(txUpdates).toHaveLength(0)
    }
    txUpdates.length = 0; txDoc = asset() as unknown as Record<string, unknown>
    expect(await repo.confirmPublicCopy({ ...base, sourceEtag: 'etag-OTHER' })).toEqual({ ok: false, reason: 'source_changed' })
    expect(await repo.confirmPublicCopy({ ...base, path: THUMB })).toEqual({ ok: false, reason: 'rendition_changed' })
    expect(txUpdates).toHaveLength(0)
    expect(await repo.confirmPublicCopy(base)).toEqual({ ok: true })
    expect(Object.keys(txUpdates[0])).toEqual(['publicCopies.medium'])
    expect(txUpdates[0]['publicCopies.medium']).toMatchObject({ path: MED, sourceEtag: ETAG })
  })

  it('structural: delete clears the confirmation; re-registration rewrites the record; completion records the version', () => {
    const repoSrc = readFileSync(join(process.cwd(), 'features/media-studio/repositories/assetRepo.ts'), 'utf8')
    expect(repoSrc).toMatch(/status: 'deleted', publicCopies: FieldValue\.delete\(\)/)
    // registerAsset builds the record from scratch and `tx.set`s it, so `publicCopies` cannot survive.
    const reg = repoSrc.slice(repoSrc.indexOf('export async function registerAsset'), repoSrc.indexOf('export async function markAssetDeleted'))
    expect(reg).toContain('tx.set(ref, doc)')
    expect(reg).not.toContain('publicCopies')
    const complete = readFileSync(join(process.cwd(), 'app/api/organizer/media-studio/uploads/complete/route.ts'), 'utf8')
    expect(complete).toContain('...(meta.checksum ? { etag: meta.checksum } : {})')
    // The public gallery asks for a public URL only with the confirmation verdict.
    const gallery = readFileSync(join(process.cwd(), 'features/public-gallery/services/publicGalleryService.ts'), 'utf8')
    expect(gallery).toContain('publicCopyConfirmed: isPublicCopyConfirmed(asset, chosen.rendition)')
  })
})
