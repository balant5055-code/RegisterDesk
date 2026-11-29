// P2.2A · Media Studio write-once uploads, end to end on REAL Firestore (private emulator).
//
// Real: /uploads/prepare (with the real `prepareUploads`), the real CloudflareR2Provider SIGNING
// (dummy credentials, `.invalid` endpoint — no network), the real browser PUT (`putRendition`), the
// real /uploads/complete with its P2 JPEG policy, the real asset DELETE route.
// Modelled: the bucket — `SignedPutStore` verifies each PUT's SigV4 signature against the headers a
// browser would send and enforces the INTENDED write-once contract. It is a model, not Cloudflare R2.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import fs from 'node:fs'
import nodePath from 'node:path'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `wo${process.pid}`

const h = vi.hoisted(() => ({ who: '', deleted: [] as string[], store: null as null | import('@/features/media-studio/tests/helpers/signedPutStore').SignedPutStore }))
vi.mock('@/features/platform-storage/providers/cloudflare-r2/config', async orig => {
  const { DUMMY_R2_CONFIG } = await import('@/features/media-studio/tests/helpers/signedPutStore')
  return { ...(await orig<typeof import('@/features/platform-storage/providers/cloudflare-r2/config')>()), requireR2Config: () => DUMMY_R2_CONFIG }
})
vi.mock('@/features/platform-storage', async orig => {
  const actual = await orig<typeof import('@/features/platform-storage')>()
  const { StorageService } = await import('@/features/platform-storage/services/StorageService')
  const { CloudflareR2Provider } = await import('@/features/platform-storage/providers/cloudflare-r2/CloudflareR2Provider')
  const signer = new StorageService(new CloudflareR2Provider())                  // REAL signing, dummy credentials
  return {
    ...actual,
    storage: {
      generateSignedUrl: (p: Parameters<typeof signer.generateSignedUrl>[0]) => signer.generateSignedUrl(p),
      getMetadata: async (k: string) => {
        const o = h.store!.objects.get(k)
        if (!o) throw new Error('not found')
        return { path: k, size: o.bytes.byteLength, mimeType: o.contentType, checksum: o.etag, updatedAt: null }
      },
      delete: async (k: string) => { h.deleted.push(k); h.store!.delete(k) },
      isConfigured: () => true,
    },
  }
})
vi.mock('@/lib/uploads/readObjectHead', () => ({
  readObjectHead: async (path: string, n: number) => h.store!.objects.get(path)?.bytes.slice(0, n) ?? null,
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
  isStorageReady: () => true,                    // prepareUploads is the REAL one
  resolveRenditionUrl: async () => null,
}))
vi.mock('@/lib/razorpay/client', () => new Proxy({}, {
  get(_t, key) {
    if (key === 'then' || typeof key === 'symbol') return undefined
    throw new Error(`payment provider touched: ${String(key)}`)
  },
}))

import { SignedPutStore, browserFetch } from '@/features/media-studio/tests/helpers/signedPutStore'
import { putRendition, STORAGE_WRITE_CONFLICT, STORAGE_SIGNATURE_REJECTED } from '@/features/media-studio/utils/renditionPut'
import { classifyUploadError } from '@/features/media-studio/utils/uploadErrors'
import type { PreparedRendition } from '@/features/media-studio/services/uploadService'

const fixture = (f: string) => new Uint8Array(fs.readFileSync(nodePath.join(process.cwd(), 'tests', 'fixtures', 'jpeg', 'browser', f)))
const BYTES = () => ({ original: fixture('chrome-master-balanced-q85.jpg'), medium: fixture('chrome-medium-q82.jpg'), thumbnail: fixture('chrome-thumbnail-q72.jpg') }) as Record<string, Uint8Array>
const ascii = (s: string) => Array.from(s, c => c.charCodeAt(0))
const seg = (m: number, p: number[]) => [0xff, m, ((p.length + 2) >> 8) & 0xff, (p.length + 2) & 0xff, ...p]
const withExif = (b: Uint8Array) => new Uint8Array([0xff, 0xd8, ...seg(0xe1, [...ascii('Exif\0\0'), ...ascii('GPS SECRET')]), ...b.subarray(2)])
const sameSize = (b: Uint8Array, L: number) => { const o = new Uint8Array(L); o.set(b.subarray(0, L)); return o }
const blobOf = (b: Uint8Array) => new Blob([b], { type: 'image/jpeg' })

const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })
const req = (method: string, body?: unknown) => new NextRequest('http://localhost/api/test', {
  method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

describeEmu('P2.2A · Media Studio write-once uploads (real routes, real signing, modelled bucket)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let prepare: (r: NextRequest) => Promise<Response>
  let complete: (r: NextRequest) => Promise<Response>
  let deleteAsset: (r: NextRequest, ctx: { params: Promise<{ assetId: string }> }) => Promise<Response>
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
    return { draftId, slug, galleryId }
  }

  /** /prepare for the given bytes; returns the prepared renditions as the browser receives them. */
  async function prep(galleryId: string, bytes: Record<string, Uint8Array>) {
    const p = await json(await prepare(req('POST', { galleryId, profileId: 'balanced', renditions: Object.entries(bytes).map(([r, b]) => ({ rendition: r, mimeType: 'image/jpeg', size: b.byteLength })) })))
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    return { assetId: p.body.assetId as string, renditions: p.body.renditions as PreparedRendition[] }
  }
  /** The browser PUT, through a browser-faithful fetch into the modelled bucket. */
  async function browserPut(r: PreparedRendition, body: Uint8Array, declared = body.byteLength) {
    vi.stubGlobal('fetch', browserFetch(h.store!))
    try { await putRendition(r, blobOf(body), declared) } finally { vi.unstubAllGlobals() }
  }
  const finish = async (galleryId: string, assetId: string, renditions: PreparedRendition[]) =>
    json(await complete(req('POST', { assetId, galleryId, checksum: 'a'.repeat(64), profileId: 'balanced', renditions: renditions.map(r => ({ rendition: r.rendition, path: r.path })) })))
  async function upload(galleryId: string, bytes = BYTES()) {
    const p = await prep(galleryId, bytes)
    for (const r of p.renditions) await browserPut(r, bytes[r.rendition])
    return { ...p, ...(await finish(galleryId, p.assetId, p.renditions)) }
  }
  const asset = async (id: string) => (await adminDb.doc(`mediaAssets/${id}`).get()).data()
  const gallery = async (id: string) => (await adminDb.doc(`mediaGalleries/${id}`).get()).data()!

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ POST: prepare } = await import('@/app/api/organizer/media-studio/uploads/prepare/route'))
    ;({ POST: complete } = await import('@/app/api/organizer/media-studio/uploads/complete/route'))
    ;({ DELETE: deleteAsset } = await import('@/app/api/organizer/media-studio/assets/[assetId]/route'))
    await put(`users/${U}`, { uid: U, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
  }, T)
  beforeEach(() => { h.who = U; h.deleted.length = 0; h.store = new SignedPutStore(); process.env.MEDIA_UPLOAD_WRITE_ONCE = 'on' })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.MEDIA_UPLOAD_WRITE_ONCE })
  afterAll(async () => {
    for (const d of events) {
      for (const s of (await adminDb.collection('mediaAssets').where('eventId', '==', d).get()).docs) {
        await adminDb.doc(`photoDeliveries/${s.id}`).delete().catch(() => null)
        await s.ref.delete()
      }
      await adminDb.recursiveDelete(adminDb.doc(`eventServiceAllowances/${d}`)).catch(() => null)
      await adminDb.doc(`eventPhotoUsage/${d}`).delete().catch(() => null)
    }
    for (const p of docs) await adminDb.doc(p).delete().catch(() => null)
  }, T)

  it('switch ON: /prepare returns write-once URLs that bind each rendition\'s declared size; the first upload completes normally', async () => {
    const { galleryId } = await event('first')
    const bytes = BYTES()
    const p = await prep(galleryId, bytes)
    for (const r of p.renditions) {
      expect(r.writeOnce).toBe(true)
      expect(new URL(r.uploadUrl).searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host;if-none-match')
      expect(new URL(r.uploadUrl).searchParams.get('X-Amz-Expires')).toBe('900')
    }
    for (const r of p.renditions) await browserPut(r, bytes[r.rendition])
    expect(h.store!.log.map(l => l.status)).toEqual([200, 200, 200])
    const c = await finish(galleryId, p.assetId, p.renditions)
    expect(c.status, JSON.stringify(c.body)).toBe(201)
    const doc = (await asset(p.assetId))!
    expect(doc).toMatchObject({ status: 'ready', width: 1200, height: 800 })
    expect(doc.renditions.original.etag).toBe(h.store!.objects.get(p.renditions.find(r => r.rendition === 'original')!.path)!.etag)
    expect(await gallery(galleryId)).toMatchObject({ assetCount: 1 })
  }, T)

  it('after completion, the same URLs cannot overwrite: every re-PUT is refused, objects and the ready record unchanged; a replay stays idempotent', async () => {
    const { galleryId } = await event('overwrite')
    const first = await upload(galleryId)
    expect(first.status).toBe(201)
    const before = (await asset(first.assetId))!
    const gBefore = await gallery(galleryId)
    const original = first.renditions.find(r => r.rendition === 'original')!
    const stored = h.store!.objects.get(original.path)!.bytes.slice()

    // the browser path (same headers it always sends) → 412
    const conflict = await browserPut(original, sameSize(withExif(stored), stored.byteLength)).catch(e => e)
    expect(conflict).toMatchObject({ status: 412, code: STORAGE_WRITE_CONFLICT })
    expect(classifyUploadError(conflict).kind).toBe('write_conflict')
    // a raw client: dropping the condition, or sending a bigger body → 403
    expect(h.store!.put(original.uploadUrl, { 'content-type': 'image/jpeg', 'content-length': String(stored.byteLength) }, stored).status).toBe(403)
    expect(h.store!.put(original.uploadUrl, { 'content-type': 'image/jpeg', 'if-none-match': '*', 'content-length': '50000000' }, new Uint8Array(50_000_000)).status).toBe(403)
    for (const r of first.renditions.filter(x => x.rendition !== 'original')) {
      await expect(browserPut(r, h.store!.objects.get(r.path)!.bytes)).rejects.toMatchObject({ code: STORAGE_WRITE_CONFLICT })
    }
    expect(Buffer.compare(Buffer.from(h.store!.objects.get(original.path)!.bytes), Buffer.from(stored))).toBe(0)

    const replay = await finish(galleryId, first.assetId, first.renditions)
    expect(replay.status).toBe(201)
    const after = (await asset(first.assetId))!
    expect(after.status).toBe('ready')
    expect(after.renditions).toEqual(before.renditions)
    expect(await gallery(galleryId)).toMatchObject({ assetCount: gBefore.assetCount, bytesStored: gBefore.bytesStored })
    expect(h.deleted).toEqual([])
  }, T)

  it('a duplicate PUT before completion is refused (412) and the first bytes are the ones completed', async () => {
    const { galleryId } = await event('dup')
    const bytes = BYTES()
    const p = await prep(galleryId, bytes)
    for (const r of p.renditions) await browserPut(r, bytes[r.rendition])
    const original = p.renditions.find(r => r.rendition === 'original')!
    await expect(browserPut(original, sameSize(withExif(bytes.original), bytes.original.byteLength))).rejects.toMatchObject({ code: STORAGE_WRITE_CONFLICT })
    const c = await finish(galleryId, p.assetId, p.renditions)
    expect(c.status).toBe(201)                                                     // P2 sees the original, clean bytes
  }, T)

  it('a wrong-length body is refused at the store (403); the failed upload is released and a retry with NEW keys succeeds — capacity used exactly once', async () => {
    const { galleryId } = await event('length', 1)
    const bytes = BYTES()
    const p = await prep(galleryId, bytes)
    const original = p.renditions.find(r => r.rendition === 'original')!
    const bigger = new Uint8Array(bytes.original.byteLength + 1); bigger.set(bytes.original)
    const err = await browserPut(original, bigger).catch(e => e)
    expect(err).toMatchObject({ status: 403, code: STORAGE_SIGNATURE_REJECTED })
    expect(classifyUploadError(err)).toMatchObject({ kind: 'signature_rejected', retryable: true })
    expect(h.store!.objects.has(original.path)).toBe(false)

    // what the queue does on any PUT failure: release THIS reservation (frees its capacity unit)…
    expect((await deleteAsset(req('DELETE'), { params: Promise.resolve({ assetId: p.assetId }) })).status).toBe(200)
    // …and the retry prepares a NEW reservation with NEW keys — never the old URL again
    const retry = await upload(galleryId, bytes)
    expect(retry.status, JSON.stringify(retry.body)).toBe(201)
    expect(retry.assetId).not.toBe(p.assetId)
    for (const r of retry.renditions) expect(p.renditions.map(x => x.path)).not.toContain(r.path)
    expect(await gallery(galleryId)).toMatchObject({ assetCount: 1 })
    const next = await json(await prepare(req('POST', { galleryId, profileId: 'balanced', renditions: [{ rendition: 'original', mimeType: 'image/jpeg', size: 10 }] })))
    expect(next.body.code).toBe('PHOTO_CAPACITY_FULL')                             // the single unit is consumed exactly once
  }, T)

  it('P2 JPEG enforcement is intact: a write-once upload carrying EXIF is still refused at /complete and its own pending objects removed', async () => {
    const { galleryId } = await event('p2')
    const bytes = { ...BYTES() }
    bytes.original = withExif(bytes.original)
    const r = await upload(galleryId, bytes)
    expect(r).toMatchObject({ status: 422, body: { code: 'UPLOAD_JPEG_METADATA' } })
    expect((await asset(r.assetId))!.status).toBe('pending')
    expect(h.deleted.sort()).toEqual(r.renditions.map(x => x.path).sort())
  }, T)

  it('switch OFF (the default): URLs are signed exactly as before and the browser sends no condition', async () => {
    delete process.env.MEDIA_UPLOAD_WRITE_ONCE
    const { galleryId } = await event('off')
    const bytes = BYTES()
    const p = await prep(galleryId, bytes)
    for (const r of p.renditions) {
      expect(r.writeOnce).toBeUndefined()
      expect(new URL(r.uploadUrl).searchParams.get('X-Amz-SignedHeaders')).toBe('content-type;host')
    }
    const sent: Array<{ url: string; headers: Record<string, string> }> = []
    vi.stubGlobal('fetch', browserFetch(h.store!, sent))
    for (const r of p.renditions) await putRendition(r, blobOf(bytes[r.rendition]), bytes[r.rendition].byteLength)
    vi.unstubAllGlobals()
    for (const s of sent) expect(s.headers).toEqual({ 'content-type': 'image/jpeg' })
    expect((await finish(galleryId, p.assetId, p.renditions)).status).toBe(201)
  }, T)
})
