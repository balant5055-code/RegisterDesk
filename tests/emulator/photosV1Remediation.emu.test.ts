// Photos V1 remediation — regression tests on REAL Firestore (private emulator) through the REAL
// routes. Object storage is stubbed exactly as in mediaStudioJpegEnforcement.emu: stored sizes and
// leading bytes are set per test, deletes and public-copy publishes are recorded, no byte moves.
//
//   PH-02  a conflicting bulk visibility batch is refused, never reported as queued
//   PH-03  /complete needs the exact reserved rendition set; a repeat on a READY photo changes nothing
//   PH-05  the upload queue's clean-up (?pendingOnly=1) never deletes a READY photo
//   PH-17  a non-finite / absurd bytesOriginalSource is refused
//   PH-24  a FAILED bulk batch can be re-run

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { VALID_JPEG_HEAD } from '@/tests/fixtures/jpeg/validJpegHead'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `pv1${process.pid}`

const h = vi.hoisted(() => ({
  who: '', seq: 0, storedSize: 1_000, deleted: [] as string[], published: [] as string[], synced: [] as string[],
}))
vi.mock('@/lib/team/access', async orig => ({
  ...(await orig<typeof import('@/lib/team/access')>()),
  verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null),
}))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: h.who, workspaceUid: h.who, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return {
    ...(await orig<typeof import('@/lib/team/workspace')>()),
    resolveWorkspaceUid: async () => ctx(),
    authorizeWorkspace:  async () => (h.who ? { ...ctx(), ok: true, status: 200, error: '' } : { ok: false, status: 401, error: 'Unauthorized' }),
  }
})
vi.mock('@/features/media-studio/services/uploadService', async orig => ({
  ...(await orig<typeof import('@/features/media-studio/services/uploadService')>()),
  isStorageReady: () => true,
  prepareUploads: async (p: { eventSlug: string; renditions: { rendition: string; mimeType: string }[] }) => ({
    ok: true,
    renditions: p.renditions.map(r => ({ rendition: r.rendition, path: `events/${p.eventSlug}/photos/${r.rendition}/o${++h.seq}.jpg`, uploadUrl: 'https://upload.invalid/', mimeType: r.mimeType })),
  }),
  resolveRenditionUrl: async () => null,
  // Echoes the rendition the resolver PICKED (or null for PRIVATE, as the real one does).
  resolveAssetRenditionUrl: async (a: { visibility: string; renditions?: Record<string, { path: string } | undefined> }, order: string[]) => {
    if (a.visibility === 'PRIVATE') return null
    const r = order.find(k => a.renditions?.[k]?.path)
    return r ? `signed:${a.renditions![r]!.path}` : null
  },
  removeObjects: async (paths: string[]) => { h.deleted.push(...paths); return { removed: paths.length, failed: 0 } },
}))
vi.mock('@/features/media-studio/services/publicCopyLifecycle', async orig => ({
  ...(await orig<typeof import('@/features/media-studio/services/publicCopyLifecycle')>()),
  publishEligibleAssetCopies: async (a: { assetId: string }) => { h.published.push(a.assetId) },
  syncAssetPublicCopies:      async (a: { assetId: string }) => { h.synced.push(a.assetId) },
}))
vi.mock('@/lib/uploads/readObjectHead', () => ({ readObjectHead: async (_p: string, n: number) => new Uint8Array([...VALID_JPEG_HEAD, ...new Array(32).fill(0)]).slice(0, n) }))
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<typeof import('@/features/platform-storage')>()),
  storage: {
    getMetadata: async () => ({ size: h.storedSize, mimeType: 'image/jpeg', checksum: 'etag-1' }),
    delete:      async (k: string) => { h.deleted.push(k) },
    isConfigured: () => true,
  },
}))
vi.mock('@/lib/razorpay/client', () => new Proxy({}, {
  get(_t, key) {
    if (key === 'then' || typeof key === 'symbol') return undefined
    throw new Error(`payment provider touched: ${String(key)}`)
  },
}))

const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })
const req = (method: string, body?: unknown, url = 'http://localhost/api/test') => new NextRequest(url, {
  method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
  ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
})
const ALL = ['original', 'medium', 'thumbnail'] as const

describeEmu('Photos V1 remediation · upload completion, clean-up and bulk batches (real routes, real Firestore)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let prepare: (r: NextRequest) => Promise<Response>
  let complete: (r: NextRequest) => Promise<Response>
  let patchAsset: (r: NextRequest, ctx: { params: Promise<{ assetId: string }> }) => Promise<Response>
  let deleteAsset: (r: NextRequest, ctx: { params: Promise<{ assetId: string }> }) => Promise<Response>
  let createBulkJob: typeof import('@/features/media-studio/jobs/bulkAssetJob').createBulkJob
  let runBulkChunk: typeof import('@/features/media-studio/jobs/bulkAssetJob').runBulkChunk
  let links: (r: NextRequest, ctx: { params: Promise<{ assetId: string }> }) => Promise<Response>
  let deleteGallery: (r: NextRequest, ctx: { params: Promise<{ galleryId: string }> }) => Promise<Response>
  let assetRepo: typeof import('@/features/media-studio/repositories/assetRepo')
  const U = `${P}_org`
  const docs: string[] = []
  const events: string[] = []
  const jobs: string[] = []
  const put = async (path: string, data: Record<string, unknown>) => { await adminDb.doc(path).set(data); docs.push(path) }

  async function event(name: string, photos = 5) {
    const draftId = `${P}_${name}`, slug = `${P}-${name}`, galleryId = `${P}_g_${name}`
    events.push(draftId)
    await put(`users/${U}/eventDrafts/${draftId}`, { status: 'published', lifecycleStatus: 'published', eventDetails: { info: { name }, seo: { urlSlug: slug } }, updatedAt: FS.Timestamp.now() })
    await put(`events/${slug}`, { uid: U, draftId, slug, lifecycleStatus: 'published' })
    await put(`mediaGalleries/${galleryId}`, { galleryId, organizerUid: U, eventId: draftId, eventSlug: slug, name: 'Finish', schemaVersion: 1, assetCount: 0, bytesStored: 0, bytesOriginalSource: 0 })
    await adminDb.doc(`eventServiceAllowances/${draftId}`).set({ draftId, organizerUid: U, media: { purchased: photos, consumed: 0, onExhausted: 'block' } })
    await put(`licenseOrders/add_${draftId}`, {
      orderId: `add_${draftId}`, eventId: draftId, organizerUid: U, purpose: 'addon', status: 'paid', amountPaise: photos * 224,
      serviceItems: [{ service: 'media', quantity: photos, unitPricePaise: 190, basePaise: photos * 190, gstRatePercent: 18, gstPaise: photos * 34, totalPaise: photos * 224, onExhausted: 'block', baseCapAtPurchase: 0 }],
      createdAt: FS.Timestamp.now(), paidAt: FS.Timestamp.now(),
    })
    return { draftId, galleryId, slug }
  }
  async function reserve(galleryId: string) {
    const p = await json(await prepare(req('POST', { galleryId, renditions: ALL.map(r => ({ rendition: r, mimeType: 'image/jpeg', size: 1_000 })) })))
    expect(p.status).toBe(200)
    return { assetId: p.body.assetId as string, paths: p.body.renditions as { rendition: string; path: string }[] }
  }
  const finish = async (galleryId: string, assetId: string, renditions: { rendition: string; path: string }[], extra: Record<string, unknown> = {}) =>
    json(await complete(req('POST', { assetId, galleryId, checksum: 'a'.repeat(64), bytesOriginalSource: 5_000, renditions, ...extra })))
  const asset = async (assetId: string) => (await adminDb.doc(`mediaAssets/${assetId}`).get()).data() as Record<string, unknown> | undefined
  const gallery = async (galleryId: string) => (await adminDb.doc(`mediaGalleries/${galleryId}`).get()).data() as Record<string, number>
  const held = async (draftId: string) => (await adminDb.doc(`eventPhotoUsage/${draftId}`).get()).get('held') as number | undefined
  const params = (assetId: string) => ({ params: Promise.resolve({ assetId }) })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ POST: prepare } = await import('@/app/api/organizer/media-studio/uploads/prepare/route'))
    ;({ POST: complete } = await import('@/app/api/organizer/media-studio/uploads/complete/route'))
    ;({ PATCH: patchAsset, DELETE: deleteAsset } = await import('@/app/api/organizer/media-studio/assets/[assetId]/route'))
    ;({ createBulkJob, runBulkChunk } = await import('@/features/media-studio/jobs/bulkAssetJob'))
    ;({ GET: links } = await import('@/app/api/organizer/media-studio/assets/[assetId]/links/route'))
    ;({ DELETE: deleteGallery } = await import('@/app/api/organizer/media-studio/galleries/[galleryId]/route'))
    assetRepo = await import('@/features/media-studio/repositories/assetRepo')
    await put(`users/${U}`, { uid: U, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
  }, T)
  beforeEach(() => { h.who = U; h.storedSize = 1_000; h.deleted.length = 0; h.published.length = 0; h.synced.length = 0 })
  afterAll(async () => {
    for (const d of events) {
      for (const s of (await adminDb.collection('mediaAssets').where('eventId', '==', d).get()).docs) await s.ref.delete()
      for (const s of (await adminDb.collection('photoDeliveries').where('eventId', '==', d).get()).docs) await s.ref.delete().catch(() => null)
      await adminDb.recursiveDelete(adminDb.doc(`eventServiceAllowances/${d}`)).catch(() => null)
      await adminDb.doc(`eventPhotoUsage/${d}`).delete().catch(() => null)
    }
    for (const j of jobs) await adminDb.doc(`mediaJobs/${j}`).delete().catch(() => null)
    for (const p of docs) await adminDb.doc(p).delete().catch(() => null)
  }, T)

  // ── PH-03 ──────────────────────────────────────────────────────────────────
  it('PH-03 · a completion naming only a SUBSET of the reserved renditions is refused; nothing is registered', async () => {
    const { galleryId } = await event('subset')
    const { assetId, paths } = await reserve(galleryId)
    const r = await finish(galleryId, assetId, paths.filter(p => p.rendition === 'thumbnail'))
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('UPLOAD_NOT_RESERVED')
    expect((await asset(assetId))?.status).toBe('pending')
    expect((await gallery(galleryId)).assetCount).toBe(0)
    // the full set still completes afterwards
    expect((await finish(galleryId, assetId, paths)).status).toBe(201)
    expect((await asset(assetId))?.status).toBe('ready')
  })

  it('PH-03 · two CONCURRENT completions of one photo: one promotion, ONE publish, counters moved once', async () => {
    const { galleryId, draftId } = await event('concurrent-complete')
    const { assetId, paths } = await reserve(galleryId)
    const [a, b] = await Promise.all([finish(galleryId, assetId, paths), finish(galleryId, assetId, paths)])
    expect([a.status, b.status]).toEqual([201, 201])
    expect(h.published).toEqual([assetId])                                 // decided inside the transaction
    expect((await gallery(galleryId)).assetCount).toBe(1)
    expect(await held(draftId)).toBe(1)
    expect((await asset(assetId))?.status).toBe('ready')
  })

  it('PH-03 · a rendition named twice is refused before any storage call', async () => {
    const { galleryId } = await event('dupe-rendition')
    const { assetId, paths } = await reserve(galleryId)
    const r = await finish(galleryId, assetId, [...paths, paths[0]])
    expect(r.status).toBe(400)
    expect((await asset(assetId))?.status).toBe('pending')
  })

  it('PH-03 · repeating /complete on a READY photo keeps the organizer\'s visibility, renditions and counters, and never re-publishes', async () => {
    const { galleryId, draftId } = await event('replay')
    const { assetId, paths } = await reserve(galleryId)
    expect((await finish(galleryId, assetId, paths)).status).toBe(201)
    expect(h.published).toEqual([assetId])
    const before = await gallery(galleryId)
    const heldBefore = await held(draftId)

    const p = await json(await patchAsset(req('PATCH', { visibility: 'PRIVATE' }), params(assetId)))
    expect(p.status).toBe(200)
    const privateDoc = await asset(assetId)
    expect(privateDoc?.visibility).toBe('PRIVATE')

    h.published.length = 0
    const again = await finish(galleryId, assetId, paths, { originalFilename: 'changed.jpg', checksum: 'b'.repeat(64) })
    expect(again.status).toBe(201)   // the same answer an idempotent replay always gave
    const after = await asset(assetId)
    expect(after?.visibility).toBe('PRIVATE')
    expect(after?.status).toBe('ready')
    expect(after?.renditions).toEqual(privateDoc?.renditions)
    expect(after?.checksum).toBe(privateDoc?.checksum)
    expect(after?.originalFilename).toBe(privateDoc?.originalFilename)
    expect(h.published).toEqual([])
    expect(await gallery(galleryId)).toMatchObject({ assetCount: before.assetCount, bytesStored: before.bytesStored, bytesOriginalSource: before.bytesOriginalSource })
    expect(await held(draftId)).toBe(heldBefore)

    // …and a repeat naming a subset of a READY photo is refused and strips nothing
    const subset = await finish(galleryId, assetId, paths.filter(x => x.rendition === 'thumbnail'))
    expect(subset.status).toBe(409)
    expect((await asset(assetId))?.renditions).toEqual(privateDoc?.renditions)
  })

  // ── PH-05 ──────────────────────────────────────────────────────────────────
  it('PH-05 · the upload queue\'s clean-up cannot delete a photo whose completion already committed', async () => {
    const { galleryId, draftId } = await event('cleanup-ready')
    const { assetId, paths } = await reserve(galleryId)
    expect((await finish(galleryId, assetId, paths)).status).toBe(201)   // the 201 the browser never received
    const g = await gallery(galleryId)
    const heldBefore = await held(draftId)

    const r = await json(await deleteAsset(req('DELETE', undefined, `http://localhost/api/organizer/media-studio/assets/${assetId}?pendingOnly=1`), params(assetId)))
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'ASSET_NOT_PENDING', status: 'ready' })
    expect((await asset(assetId))?.status).toBe('ready')
    expect(await gallery(galleryId)).toMatchObject({ assetCount: g.assetCount, bytesStored: g.bytesStored })
    expect(await held(draftId)).toBe(heldBefore)
    expect(h.deleted).toEqual([])
  })

  it('PH-05 · the clean-up still releases a PENDING reservation at once: capacity unit freed, objects removed', async () => {
    const { galleryId, draftId } = await event('cleanup-pending')
    const { assetId, paths } = await reserve(galleryId)
    expect(await held(draftId)).toBe(1)
    const r = await json(await deleteAsset(req('DELETE', undefined, `http://localhost/api/organizer/media-studio/assets/${assetId}?pendingOnly=1`), params(assetId)))
    expect(r.status).toBe(200)
    expect((await asset(assetId))?.status).toBe('deleted')
    expect(await held(draftId)).toBe(0)
    expect([...h.deleted].sort()).toEqual(paths.map(p => p.path).sort())
    expect((await gallery(galleryId)).assetCount).toBe(0)
  })

  it('PH-05 · an organizer DELETE without the flag still deletes a ready photo (unchanged behaviour)', async () => {
    const { galleryId } = await event('organizer-delete')
    const { assetId, paths } = await reserve(galleryId)
    expect((await finish(galleryId, assetId, paths)).status).toBe(201)
    const r = await json(await deleteAsset(req('DELETE'), params(assetId)))
    expect(r.status).toBe(200)
    expect((await asset(assetId))?.status).toBe('deleted')
    expect((await gallery(galleryId)).assetCount).toBe(0)
  })

  // ── PH-17 ──────────────────────────────────────────────────────────────────
  it('PH-17 · a non-finite or absurd bytesOriginalSource is refused; gallery counters untouched', async () => {
    const { galleryId } = await event('source-size')
    const { assetId, paths } = await reserve(galleryId)
    const base = { assetId, galleryId, checksum: 'a'.repeat(64), renditions: paths }
    const infinite = JSON.stringify(base).replace(/}$/, ',"bytesOriginalSource":1e400}')
    expect((await complete(req('POST', infinite))).status).toBe(400)
    expect((await finish(galleryId, assetId, paths, { bytesOriginalSource: 1e15 })).status).toBe(400)
    expect((await finish(galleryId, assetId, paths, { bytesOriginalSource: -5 })).status).toBe(400)
    expect((await asset(assetId))?.status).toBe('pending')
    expect(await gallery(galleryId)).toMatchObject({ assetCount: 0, bytesOriginalSource: 0 })
    expect((await finish(galleryId, assetId, paths, { bytesOriginalSource: 5_000 })).status).toBe(201)
    expect((await gallery(galleryId)).bytesOriginalSource).toBe(5_000)
  })

  // ── PH-02 / PH-24 ──────────────────────────────────────────────────────────
  it('PH-02 · "Withdraw all" while "Publish all" is running is refused (409), never returned as the publish batch', async () => {
    const { galleryId } = await event('bulk-conflict')
    const pub = await createBulkJob({ organizerUid: U, createdBy: U, action: 'visibility', galleryId, albumId: null, visibility: 'PUBLIC' })
    expect(pub.ok).toBe(true)
    if (pub.ok) jobs.push(pub.job.jobId)
    const withdraw = await createBulkJob({ organizerUid: U, createdBy: U, action: 'visibility', galleryId, albumId: null, visibility: 'PRIVATE' })
    expect(withdraw).toMatchObject({ ok: false, status: 409 })
    // the same request still resumes the running batch (double-click safety is kept)
    const again = await createBulkJob({ organizerUid: U, createdBy: U, action: 'visibility', galleryId, albumId: null, visibility: 'PUBLIC' })
    expect(again.ok && pub.ok && again.job.jobId === pub.job.jobId).toBe(true)
    const stored = (await adminDb.doc(`mediaJobs/${pub.ok ? pub.job.jobId : ''}`).get()).data()
    expect(stored?.visibility).toBe('PUBLIC')
  })

  it('PH-24 · a FAILED batch is replaced by a new request instead of being returned dead', async () => {
    const { galleryId } = await event('bulk-failed')
    const first = await createBulkJob({ organizerUid: U, createdBy: U, action: 'visibility', galleryId, albumId: null, visibility: 'PUBLIC' })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    jobs.push(first.job.jobId)
    await adminDb.doc(`mediaJobs/${first.job.jobId}`).update({ status: 'failed', error: 'Destination gallery not found.' })
    const rerun = await createBulkJob({ organizerUid: U, createdBy: U, action: 'visibility', galleryId, albumId: null, visibility: 'PRIVATE' })
    expect(rerun.ok).toBe(true)
    const stored = (await adminDb.doc(`mediaJobs/${first.job.jobId}`).get()).data()
    expect(stored).toMatchObject({ status: 'pending', visibility: 'PRIVATE' })
  })

  // ── PH-12 / PH-22 ──────────────────────────────────────────────────────────
  async function album(galleryId: string, draftId: string, slug: string, name: string) {
    const albumId = `${galleryId}_a_${name}`
    await put(`mediaAlbums/${albumId}`, {
      albumId, schemaVersion: 1, organizerUid: U, eventId: draftId, eventSlug: slug, galleryId, name, slug: name,
      description: null, assetCount: 0, bytesStored: 0, bytesOriginalSource: 0, coverAssetId: null, createdBy: U,
      createdAt: FS.Timestamp.now(), updatedAt: FS.Timestamp.now(),
    })
    await adminDb.doc(`mediaGalleries/${galleryId}`).update({ albumCount: FS.FieldValue.increment(1) })
    return albumId
  }
  async function readyPhotos(galleryId: string, n: number) {
    const ids: string[] = []
    for (let i = 0; i < n; i++) {
      const { assetId, paths } = await reserve(galleryId)
      expect((await finish(galleryId, assetId, paths)).status).toBe(201)
      ids.push(assetId)
    }
    return ids
  }
  async function runToEnd(jobId: string) {
    for (let i = 0; i < 12; i++) {
      await runBulkChunk(jobId, 20_000)
      const s = (await adminDb.doc(`mediaJobs/${jobId}`).get()).get('status') as string
      if (s === 'completed' || s === 'failed' || s === 'cancelled') return { status: s, chunks: i + 1 }
    }
    return { status: 'still running after 12 chunks', chunks: 12 }
  }

  it('PH-12 · a whole-gallery move into an album of the SAME gallery finishes (it used to drain forever)', async () => {
    const { galleryId, draftId, slug } = await event('bulk-move', 10)
    const ids = await readyPhotos(galleryId, 5)
    const albumId = await album(galleryId, draftId, slug, 'finish')
    const job = await createBulkJob({ organizerUid: U, createdBy: U, action: 'move', galleryId, albumId: null, toGalleryId: galleryId, toAlbumId: albumId })
    expect(job.ok).toBe(true)
    if (!job.ok) return
    jobs.push(job.job.jobId)
    const end = await runToEnd(job.job.jobId)
    expect(end.status).toBe('completed')
    for (const id of ids) expect((await asset(id))?.albumId).toBe(albumId)
    expect((await adminDb.doc(`mediaAlbums/${albumId}`).get()).get('assetCount')).toBe(5)
    expect((await gallery(galleryId)).assetCount).toBe(5)
    const counts = (await adminDb.doc(`mediaJobs/${job.job.jobId}`).get()).get('counts') as Record<string, number>
    expect(counts).toMatchObject({ processed: 5, succeeded: 5, failed: 0 })        // each photo exactly once, never re-moved
  })

  it('PH-12 · the panel\'s request shape (toGalleryId + toAlbumId) is accepted; the old one (toAlbumId only) was a 400', async () => {
    const { galleryId, draftId, slug } = await event('bulk-move-shape')
    const albumId = await album(galleryId, draftId, slug, 'expo')
    const old = await createBulkJob({ organizerUid: U, createdBy: U, action: 'move', galleryId, albumId: null, toAlbumId: albumId })
    expect(old).toMatchObject({ ok: false, status: 400 })
    const fixed = await createBulkJob({ organizerUid: U, createdBy: U, action: 'move', galleryId, albumId: null, toGalleryId: galleryId, toAlbumId: albumId })
    expect(fixed.ok).toBe(true)
    if (fixed.ok) jobs.push(fixed.job.jobId)
  })

  it('PH-12 / PH-22 · bulk delete pages to the end, removes every photo once, and takes their bib links with them', async () => {
    const { galleryId, draftId } = await event('bulk-delete', 10)
    const ids = await readyPhotos(galleryId, 4)
    for (const id of ids) await put(`photoBibLinks/${id}_link`, { linkId: `${id}_link`, assetId: id, organizerUid: U, bibNumber: '101' })
    const job = await createBulkJob({ organizerUid: U, createdBy: U, action: 'delete', galleryId, albumId: null })
    expect(job.ok).toBe(true)
    if (!job.ok) return
    jobs.push(job.job.jobId)
    expect((await runToEnd(job.job.jobId)).status).toBe('completed')
    for (const id of ids) expect((await asset(id))?.status).toBe('deleted')
    expect((await gallery(galleryId)).assetCount).toBe(0)
    expect(await held(draftId)).toBe(0)
    for (const id of ids) expect((await adminDb.doc(`photoBibLinks/${id}_link`).get()).exists).toBe(false)
  })

  // ── PH-14 / PH-15 ──────────────────────────────────────────────────────────
  it('PH-14 / PH-15 · /links gives the MASTER for download and MEDIUM for preview; owned + ready only; PRIVATE has none', async () => {
    const { galleryId } = await event('links')
    const [id] = await readyPhotos(galleryId, 1)
    const doc = await asset(id) as { renditions: Record<string, { path: string }> }
    const r = await json(await links(req('GET'), params(id)))
    expect(r.status).toBe(200)
    expect(r.body.downloadUrl).toBe(`signed:${doc.renditions.original.path}`)
    expect(r.body.previewUrl).toBe(`signed:${doc.renditions.medium.path}`)

    await patchAsset(req('PATCH', { visibility: 'PRIVATE' }), params(id))
    expect((await json(await links(req('GET'), params(id)))).body).toMatchObject({ downloadUrl: null, previewUrl: null })

    h.who = `${P}_other`
    expect((await links(req('GET'), params(id))).status).toBe(404)                 // another workspace
    h.who = U
    const pending = await reserve(galleryId)
    expect((await links(req('GET'), params(pending.assetId))).status).toBe(404)   // not ready yet
  })

  // ── PH-18 ──────────────────────────────────────────────────────────────────
  it('PH-18 · no upload is prepared into a gallery whose event was permanently deleted; no capacity taken', async () => {
    const { galleryId, draftId } = await event('deleted-event')
    await adminDb.doc(`users/${U}/eventDrafts/${draftId}`).delete()
    const r = await json(await prepare(req('POST', { galleryId, renditions: ALL.map(x => ({ rendition: x, mimeType: 'image/jpeg', size: 1_000 })) })))
    expect(r.status).toBe(404)
    expect(await held(draftId)).toBeFalsy()
    expect((await adminDb.collection('mediaAssets').where('eventId', '==', draftId).get()).size).toBe(0)
  })

  // ── PH-20 ──────────────────────────────────────────────────────────────────
  it('PH-20 · a reservation old enough for the reclamation sweep is never promoted (a fresh one still is)', async () => {
    const { galleryId } = await event('late-complete')
    const stale = await reserve(galleryId)
    await adminDb.doc(`mediaAssets/${stale.assetId}`).update({ updatedAt: FS.Timestamp.fromMillis(Date.now() - 5.5 * 3600_000) })
    const r = await finish(galleryId, stale.assetId, stale.paths)
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('UPLOAD_NOT_RESERVED')
    expect((await asset(stale.assetId))?.status).toBe('pending')
    expect((await gallery(galleryId)).assetCount).toBe(0)
    const fresh = await reserve(galleryId)
    expect((await finish(galleryId, fresh.assetId, fresh.paths)).status).toBe(201)
  })

  // ── PH-23 ──────────────────────────────────────────────────────────────────
  it('PH-23 · a gallery with an upload in flight cannot be deleted; an abandoned (stale) reservation does not block it', async () => {
    const { galleryId } = await event('gallery-delete')
    const r1 = await reserve(galleryId)
    const refused = await json(await deleteGallery(req('DELETE'), { params: Promise.resolve({ galleryId }) }))
    expect(refused.status).toBe(409)
    expect(String(refused.body.error)).toMatch(/still uploading/)
    const old = FS.Timestamp.fromMillis(Date.now() - 2 * 3600_000)
    await adminDb.doc(`mediaAssets/${r1.assetId}`).update({ uploadedAt: old, updatedAt: old })
    expect((await deleteGallery(req('DELETE'), { params: Promise.resolve({ galleryId }) })).status).toBe(200)
  })

  it('PH-23 · a completion whose gallery vanished inside the transaction is a structured 409 error, not a plain 500', async () => {
    const { galleryId, draftId, slug } = await event('gallery-gone')
    const { assetId, paths } = await reserve(galleryId)
    await adminDb.doc(`mediaGalleries/${galleryId}`).delete()
    const renditions = Object.fromEntries(paths.map(p => [p.rendition, { path: p.path, size: 1_000, mimeType: 'image/jpeg', width: 10, height: 10 }]))
    await expect(assetRepo.registerAsset({
      assetId, organizerUid: U, eventId: draftId, eventSlug: slug, galleryId, albumId: null, checksum: 'a'.repeat(64),
      originalFilename: null, renditions, bytesStored: 3_000, bytesOriginalSource: 3_000, mimeType: 'image/jpeg',
      width: 10, height: 10, profileId: 'balanced', visibility: 'PUBLIC', uploadedBy: U,
    } as Parameters<typeof assetRepo.registerAsset>[0])).rejects.toBeInstanceOf(assetRepo.UnreservedAssetError)
  })
})
