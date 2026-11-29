// PO-1 · Optimized JPEG only — enforced at the REAL /prepare and /complete routes (and the settings
// route's write-time profile ids), on REAL Firestore (private emulator).
//
// The browser always re-encodes to JPEG, but a direct API caller holds the same session. These
// tests act as that caller: they declare PNG/WebP/AVIF at /prepare, and they "upload" PNG/WebP/
// AVIF objects (valid signatures, matching Content-Type) and call /complete. Object storage is
// stubbed: the stored Content-Type and leading bytes are set per test, deletes are recorded.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { VALID_JPEG_HEAD } from '@/tests/fixtures/jpeg/validJpegHead'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `po1${process.pid}`

const SIG = {
  jpeg: Array.from(VALID_JPEG_HEAD),   // Task 1.1 P2 — a structurally valid header (JFIF, DQT, SOF0, SOS)
  png:  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13],
  webp: [0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
  avif: [0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66],
}
const h = vi.hoisted(() => ({ who: '', seq: 0, storedSize: 1_000, storedMime: 'image/jpeg', head: [0xff, 0xd8, 0xff, 0xe0] as number[], deleted: [] as string[], prepared: [] as string[] }))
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
  prepareUploads: async (p: { eventSlug: string; renditions: { rendition: string; mimeType: string }[] }) => {
    for (const r of p.renditions) h.prepared.push(r.mimeType)
    return {
      ok: true,
      renditions: p.renditions.map(r => ({ rendition: r.rendition, path: `events/${p.eventSlug}/photos/${r.rendition}/o${++h.seq}`, uploadUrl: 'https://upload.invalid/', mimeType: r.mimeType })),
    }
  },
  resolveRenditionUrl: async () => null,
}))
// The first N bytes requested (Task 1.1 P2: /complete reads up to 64 KB, not 32).
vi.mock('@/lib/uploads/readObjectHead', () => ({ readObjectHead: async (_p: string, n: number) => new Uint8Array([...h.head, ...new Array(32).fill(0)]).slice(0, n) }))
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<typeof import('@/features/platform-storage')>()),
  storage: {
    getMetadata: async () => ({ size: h.storedSize, mimeType: h.storedMime, checksum: 'etag-1' }),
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
const req = (method: string, body: unknown) => new NextRequest('http://localhost/api/test', {
  method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify(body),
})

describeEmu('PO-1 · optimized JPEG enforced at the real Media Studio upload routes', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let prepare: (r: NextRequest) => Promise<Response>
  let complete: (r: NextRequest) => Promise<Response>
  let settingsPatch: (r: NextRequest) => Promise<Response>
  const U = `${P}_org`
  const docs: string[] = []
  const events: string[] = []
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
    return { draftId, galleryId }
  }
  const prep = (galleryId: string, renditions: Array<{ rendition: string; mimeType: string; size?: number }>) =>
    prepare(req('POST', { galleryId, renditions: renditions.map(r => ({ size: 1_000, ...r })) })).then(json)
  async function reserved(galleryId: string) {
    const p = await prep(galleryId, [{ rendition: 'original', mimeType: 'image/jpeg' }])
    expect(p.status).toBe(200)
    const r = (p.body.renditions as { rendition: string; path: string }[])[0]
    return { assetId: p.body.assetId as string, path: r.path }
  }
  const finish = async (galleryId: string, assetId: string, path: string) =>
    json(await complete(req('POST', { assetId, galleryId, checksum: 'a'.repeat(64), renditions: [{ rendition: 'original', path, width: 10, height: 10 }] })))
  const assetsOf = async (draftId: string) => (await adminDb.collection('mediaAssets').where('eventId', '==', draftId).get()).docs
  const status = async (assetId: string) => (await adminDb.doc(`mediaAssets/${assetId}`).get()).get('status') as string | undefined

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ POST: prepare } = await import('@/app/api/organizer/media-studio/uploads/prepare/route'))
    ;({ POST: complete } = await import('@/app/api/organizer/media-studio/uploads/complete/route'))
    ;({ PATCH: settingsPatch } = await import('@/app/api/organizer/media-studio/settings/route'))
    await put(`users/${U}`, { uid: U, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
  }, T)
  beforeEach(() => { h.who = U; h.storedSize = 1_000; h.storedMime = 'image/jpeg'; h.head = SIG.jpeg; h.deleted.length = 0; h.prepared.length = 0 })
  afterAll(async () => {
    for (const d of events) {
      for (const s of await assetsOf(d)) await s.ref.delete()
      await adminDb.recursiveDelete(adminDb.doc(`eventServiceAllowances/${d}`)).catch(() => null)
      await adminDb.doc(`eventPhotoUsage/${d}`).delete().catch(() => null)
    }
    await adminDb.doc(`mediaSettings/${U}`).delete().catch(() => null)
    for (const p of docs) await adminDb.doc(p).delete().catch(() => null)
  }, T)

  // ── /prepare ───────────────────────────────────────────────────────────────
  it('/prepare refuses PNG, WebP, AVIF and GIF renditions (any rendition) — nothing reserved, no URL minted', async () => {
    const { draftId, galleryId } = await event('prep-refuse')
    for (const renditions of [
      [{ rendition: 'original', mimeType: 'image/png' }],
      [{ rendition: 'original', mimeType: 'image/webp' }],
      [{ rendition: 'original', mimeType: 'image/avif' }],
      [{ rendition: 'original', mimeType: 'image/gif' }],
      [{ rendition: 'original', mimeType: 'image/jpeg' }, { rendition: 'thumbnail', mimeType: 'image/png' }],
    ]) {
      const r = await prep(galleryId, renditions)
      expect(r.status, JSON.stringify(renditions)).toBe(415)
      expect(r.body.code).toBe('UPLOAD_FORMAT_REJECTED')
    }
    expect(h.prepared).toEqual([])
    expect(await assetsOf(draftId)).toHaveLength(0)
  })

  it('/prepare accepts JPEG and passes exactly image/jpeg on (the browser\'s normal output)', async () => {
    const { galleryId } = await event('prep-ok')
    const r = await prep(galleryId, [{ rendition: 'original', mimeType: 'image/jpeg' }, { rendition: 'medium', mimeType: 'image/jpeg' }, { rendition: 'thumbnail', mimeType: 'image/jpeg' }])
    expect(r.status).toBe(200)
    expect(h.prepared).toEqual(['image/jpeg', 'image/jpeg', 'image/jpeg'])
  })

  it('a refused /prepare consumes no paid capacity (capacity reservation unchanged)', async () => {
    const { galleryId } = await event('capacity', 1)
    expect((await prep(galleryId, [{ rendition: 'original', mimeType: 'image/png' }])).status).toBe(415)
    expect((await prep(galleryId, [{ rendition: 'original', mimeType: 'image/jpeg' }])).status).toBe(200)   // the one unit is still free
    const full = await prep(galleryId, [{ rendition: 'original', mimeType: 'image/jpeg' }])
    expect(full.status).toBe(409)                                                                          // and now it is used
    expect(full.body.code).toBe('PHOTO_CAPACITY_FULL')
  })

  // ── /complete ──────────────────────────────────────────────────────────────
  it.each([
    ['PNG', 'image/png', SIG.png],
    ['WebP', 'image/webp', SIG.webp],
    ['AVIF', 'image/avif', SIG.avif],
  ])('direct API bypass: a %s object with a VALID signature is refused at /complete; own pending objects deleted; not recorded', async (_n, mime, sig) => {
    const { galleryId } = await event(`direct-${mime.split('/')[1]}`)
    const { assetId, path } = await reserved(galleryId)
    h.storedMime = mime; h.head = sig
    const r = await finish(galleryId, assetId, path)
    expect(r.status).toBe(415)
    expect(r.body.code).toBe('UPLOAD_CONTENT_REJECTED')
    expect(String(r.body.error)).toMatch(/JPEG/)
    expect(await status(assetId)).toBe('pending')
    expect(h.deleted).toEqual([path])
  })

  it('a JPEG Content-Type over PNG bytes is refused (mismatch) exactly as before', async () => {
    const { galleryId } = await event('mismatch')
    const { assetId, path } = await reserved(galleryId)
    h.head = SIG.png
    const r = await finish(galleryId, assetId, path)
    expect(r).toMatchObject({ status: 415, body: { code: 'UPLOAD_CONTENT_REJECTED' } })
    expect(await status(assetId)).toBe('pending')
  })

  it('a genuine JPEG of exactly the declared size completes, with its ETag recorded', async () => {
    const { galleryId } = await event('jpeg-ok')
    const { assetId, path } = await reserved(galleryId)
    const r = await finish(galleryId, assetId, path)
    expect(r.status).toBe(201)
    expect(await status(assetId)).toBe('ready')
    const doc = (await adminDb.doc(`mediaAssets/${assetId}`).get()).data()!
    expect((doc.renditions as Record<string, { mimeType: string; etag?: string }>).original).toMatchObject({ mimeType: 'image/jpeg', etag: 'etag-1' })
    expect(doc.mimeType).toBe('image/jpeg')
    expect(h.deleted).toEqual([])
  })

  it('exact HEAD size verification is unchanged: a JPEG of a different size is refused (413)', async () => {
    const { galleryId } = await event('size')
    const { assetId, path } = await reserved(galleryId)
    h.storedSize = 1_001
    const r = await finish(galleryId, assetId, path)
    expect(r).toMatchObject({ status: 413, body: { code: 'UPLOAD_SIZE_REJECTED' } })
    expect(await status(assetId)).toBe('pending')
  })

  // ── write-time profile ids ─────────────────────────────────────────────────
  it('the settings route refuses `custom` (and withdrawn ids) and accepts a preset', async () => {
    for (const id of ['custom', 'original', 'premium']) {
      const r = await json(await settingsPatch(req('PATCH', { defaultProfileId: id })))
      expect(r.status, id).toBe(400)
    }
    expect((await json(await settingsPatch(req('PATCH', { defaultProfileId: 'web' })))).status).toBe(200)
  })
})
