// Task 1.1 P2 · server-side JPEG upload policy, enforced at the REAL /prepare and /complete routes on
// REAL Firestore (private emulator).
//
// The caller here is a DIRECT API client: it holds a valid session but ignores the browser encoder.
// Object storage is stubbed — each rendition's stored bytes are set per test (REAL Chrome/Firefox
// canvas output from tests/fixtures/jpeg/browser, or crafted structures), `readObjectHead` serves
// their first N bytes and records each read size, and deletes are recorded.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import fs from 'node:fs'
import nodePath from 'node:path'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `jp2${process.pid}`

const h = vi.hoisted(() => ({ who: '', seq: 0, bytes: {} as Record<string, Uint8Array>, reads: [] as number[], deleted: [] as string[], prepared: 0 }))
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
    h.prepared++
    return {
      ok: true,
      renditions: p.renditions.map(r => ({ rendition: r.rendition, path: `events/${p.eventSlug}/photos/${r.rendition}/IMG_SECRET_${++h.seq}.jpg`, uploadUrl: 'https://upload.invalid/', mimeType: r.mimeType })),
    }
  },
  resolveRenditionUrl: async () => null,
}))
const renditionOf = (path: string) => path.split('/photos/')[1].split('/')[0]
vi.mock('@/lib/uploads/readObjectHead', () => ({
  readObjectHead: async (path: string, n: number) => {
    h.reads.push(n)
    const b = h.bytes[renditionOf(path)]
    return b ? b.slice(0, n) : null
  },
}))
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<typeof import('@/features/platform-storage')>()),
  storage: {
    getMetadata: async (k: string) => ({ size: h.bytes[renditionOf(k)]?.length ?? 0, mimeType: 'image/jpeg', checksum: 'etag-1' }),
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

// ── stored bytes ─────────────────────────────────────────────────────────────
const fixture = (f: string) => new Uint8Array(fs.readFileSync(nodePath.join(process.cwd(), 'tests', 'fixtures', 'jpeg', 'browser', f)))
const ascii = (s: string) => Array.from(s, c => c.charCodeAt(0))
const seg = (m: number, p: number[]) => [0xff, m, ((p.length + 2) >> 8) & 0xff, (p.length + 2) & 0xff, ...p]
/** A structurally valid JPEG header (synthetic) with the given frame size, plus optional extra segments. */
const synthetic = (w: number, h: number, extra: number[][] = [], comps = 3) => {
  const sofP = [8, h >> 8, h & 0xff, w >> 8, w & 0xff, comps]
  for (let i = 0; i < comps; i++) sofP.push(i + 1, 0x11, 0)
  return new Uint8Array([0xff, 0xd8, ...seg(0xe0, [...ascii('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]), ...extra.flat(),
    ...seg(0xdb, [0, ...new Array(64).fill(1)]), ...seg(0xc0, sofP), ...seg(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]), 0, 0xff, 0xd9])
}
/** A REAL browser file with one extra segment inserted right after SOI. */
const inject = (b: Uint8Array, s: number[]) => new Uint8Array([0xff, 0xd8, ...s, ...b.subarray(2)])
const EXIF = seg(0xe1, [...ascii('Exif\0\0'), ...ascii('GPS 12.9716N 77.5946E SECRET-OWNER')])
const XMP = seg(0xe1, [...ascii('http://ns.adobe.com/xap/1.0/\0'), ...ascii('<x:xmpmeta>SECRET-CREATOR</x:xmpmeta>')])
const IPTC = seg(0xed, [...ascii('Photoshop 3.0\0'), ...ascii('8BIM SECRET-CAPTION')])
const COM = seg(0xfe, ascii('SECRET-COMMENT +91-9999999999'))

const chrome = () => ({ original: fixture('chrome-master-balanced-q85.jpg'), medium: fixture('chrome-medium-q82.jpg'), thumbnail: fixture('chrome-thumbnail-q72.jpg') })
const firefox = () => ({ original: fixture('firefox-master-balanced-q85.jpg'), medium: fixture('firefox-medium-q82.jpg'), thumbnail: fixture('firefox-thumbnail-q72.jpg') })
const set = (original: Uint8Array) => ({ ...chrome(), original })

const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })
const req = (method: string, body?: unknown) => new NextRequest('http://localhost/api/test', {
  method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

describeEmu('Task 1.1 P2 · JPEG upload policy at the real Media Studio routes', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let prepare: (r: NextRequest) => Promise<Response>
  let complete: (r: NextRequest) => Promise<Response>
  let deleteAsset: (r: NextRequest, ctx: { params: Promise<{ assetId: string }> }) => Promise<Response>
  const U = `${P}_org`
  const docs: string[] = []
  const events: string[] = []
  let output: string[] = []
  const spies: Array<{ mockRestore: () => void }> = []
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

  const RENDITIONS = ['original', 'medium', 'thumbnail'] as const
  /** /prepare with the CURRENT stored bytes' sizes. `profile` undefined = field omitted. */
  async function prep(galleryId: string, profile?: unknown) {
    const body: Record<string, unknown> = { galleryId, renditions: RENDITIONS.map(r => ({ rendition: r, mimeType: 'image/jpeg', size: h.bytes[r].length })) }
    if (profile !== undefined) body.profileId = profile
    return json(await prepare(req('POST', body)))
  }
  /** /complete as a direct client: claims the given profile and FAKE dimensions. */
  async function finish(galleryId: string, assetId: string, paths: string[], claimedProfile = 'balanced') {
    return json(await complete(req('POST', {
      assetId, galleryId, checksum: 'a'.repeat(64), profileId: claimedProfile, originalFilename: 'IMG_SECRET_FAMILY.jpg',
      renditions: paths.map(p => ({ rendition: renditionOf(p), path: p, width: 1, height: 1 })),
    })))
  }
  async function upload(galleryId: string, profile?: unknown, claimedProfile?: string) {
    const p = await prep(galleryId, profile)
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    const assetId = p.body.assetId as string
    const paths = (p.body.renditions as { path: string }[]).map(r => r.path)
    return { assetId, paths, ...(await finish(galleryId, assetId, paths, claimedProfile)) }
  }
  const asset = async (id: string) => (await adminDb.doc(`mediaAssets/${id}`).get()).data()
  const gallery = async (id: string) => (await adminDb.doc(`mediaGalleries/${id}`).get()).data()!
  const delivery = async (id: string) => (await adminDb.doc(`photoDeliveries/${id}`).get()).exists

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ POST: prepare } = await import('@/app/api/organizer/media-studio/uploads/prepare/route'))
    ;({ POST: complete } = await import('@/app/api/organizer/media-studio/uploads/complete/route'))
    ;({ DELETE: deleteAsset } = await import('@/app/api/organizer/media-studio/assets/[assetId]/route'))
    await put(`users/${U}`, { uid: U, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
  }, T)
  beforeEach(() => {
    h.who = U; h.bytes = chrome(); h.reads.length = 0; h.deleted.length = 0; h.prepared = 0
    output = []
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      spies.push(vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { output.push(a.map(x => typeof x === 'string' ? x : x instanceof Error ? x.message : JSON.stringify(x)).join(' ')) }))
    }
  })
  afterEach(() => { while (spies.length) spies.pop()!.mockRestore() })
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

  // ── profile binding at /prepare ────────────────────────────────────────────
  it('/prepare binds the chosen profile to the reservation; an omitted profile binds Balanced', async () => {
    const { galleryId } = await event('bind')
    for (const [sent, stored] of [['web', 'web'], ['ultra', 'ultra'], ['balanced', 'balanced'], [undefined, 'balanced'], [null, 'balanced']] as const) {
      const p = await prep(galleryId, sent)
      expect(p.status).toBe(200)
      const doc = await asset(p.body.assetId as string)
      expect(doc).toMatchObject({ status: 'pending', profileId: stored })
    }
  }, T)

  it('/prepare refuses an invalid profile before any URL, reservation or capacity unit', async () => {
    const { draftId, galleryId } = await event('badprofile', 1)
    for (const bad of ['custom', 'original', 'premium', 'unknown', 'WEB', '', 2560, { id: 'web' }]) {
      const p = await prep(galleryId, bad)
      expect(p.status, JSON.stringify(bad)).toBe(400)
      expect(p.body.code).toBe('UPLOAD_PROFILE_REJECTED')
    }
    expect(h.prepared).toBe(0)
    expect((await adminDb.collection('mediaAssets').where('eventId', '==', draftId).get()).size).toBe(0)
    expect((await prep(galleryId, 'web')).status).toBe(200)                         // the single unit was never taken
  }, T)

  // ── legitimate browser output ──────────────────────────────────────────────
  it.each([['Chrome (ICC embedded)', chrome], ['Firefox (no ICC)', firefox]])('real %s canvas output completes under every profile; REAL dimensions stored, ETag recorded', async (_n, bytes) => {
    const { galleryId } = await event(`legit-${_n.slice(0, 6).toLowerCase()}`)
    for (const profile of ['balanced', 'web', 'ultra']) {
      h.bytes = bytes(); h.reads.length = 0
      const r = await upload(galleryId, profile)
      expect(r.status, JSON.stringify(r.body)).toBe(201)
      const doc = (await asset(r.assetId))!
      expect(doc).toMatchObject({ status: 'ready', profileId: profile, width: 1200, height: 800 })   // not the claimed 1×1
      expect(doc.renditions.original).toMatchObject({ width: 1200, height: 800, etag: 'etag-1', mimeType: 'image/jpeg' })
      expect(doc.renditions.medium).toMatchObject({ width: 800, height: 533, etag: 'etag-1' })
      expect(doc.renditions.thumbnail).toMatchObject({ width: 400, height: 267, etag: 'etag-1' })
      expect(h.reads).toEqual([65_536, 65_536, 65_536])                                // bounded, one per rendition, never the whole object
      expect(await delivery(r.assetId)).toBe(true)
    }
    expect(h.deleted).toEqual([])
  }, T)

  // ── dimensions ─────────────────────────────────────────────────────────────
  it.each([
    ['balanced', 4000], ['web', 2560], ['ultra', 1920],
  ])('%s master: exactly %ipx (landscape and portrait) completes; one pixel more is refused', async (profile, edge) => {
    const { galleryId } = await event(`edge-${profile}`)
    const short = Math.round(edge * 0.75)
    for (const [w, hh] of [[edge, short], [short, edge]]) {
      h.bytes = set(synthetic(w, hh))
      const r = await upload(galleryId, profile)
      expect(r.status, `${w}x${hh}`).toBe(201)
      expect(await asset(r.assetId)).toMatchObject({ width: w, height: hh, profileId: profile })
    }
    for (const [w, hh] of [[edge + 1, short], [short, edge + 1]]) {
      h.bytes = set(synthetic(w, hh))
      const r = await upload(galleryId, profile)
      expect(r.status, `${w}x${hh}`).toBe(422)
      expect(r.body).toMatchObject({ code: 'UPLOAD_JPEG_DIMENSIONS' })
      expect(String(r.body.error)).toContain(`${edge}px`)
      expect((await asset(r.assetId))!.status).toBe('pending')
    }
  }, T)

  it('medium is held to 1600px and thumbnail to 400px whatever the profile', async () => {
    const { galleryId } = await event('derivatives')
    h.bytes = { original: synthetic(1600, 1000), medium: synthetic(1600, 1000), thumbnail: synthetic(400, 250) }
    expect((await upload(galleryId, 'ultra')).status).toBe(201)
    for (const [bytes, rendition] of [
      [{ original: synthetic(1600, 1000), medium: synthetic(1000, 1601), thumbnail: synthetic(400, 250) }, 'medium'],
      [{ original: synthetic(1600, 1000), medium: synthetic(1600, 1000), thumbnail: synthetic(401, 250) }, 'thumbnail'],
    ] as const) {
      h.bytes = { ...bytes }
      const r = await upload(galleryId, 'balanced')
      expect(r).toMatchObject({ status: 422, body: { code: 'UPLOAD_JPEG_DIMENSIONS' } })
      expect(String(r.body.error)).toContain(rendition)
    }
  }, T)

  it('a direct API caller uploading a 20,000px JPEG is refused', async () => {
    const { galleryId } = await event('huge')
    h.bytes = set(synthetic(20_000, 15_000))
    const r = await upload(galleryId)
    expect(r).toMatchObject({ status: 422, body: { code: 'UPLOAD_JPEG_DIMENSIONS' } })
  }, T)

  it('the client cannot loosen the bound profile at completion: Ultra-bound + 2560px master + "balanced" claimed → refused, profile unchanged', async () => {
    const { galleryId } = await event('swap')
    h.bytes = set(synthetic(2560, 1440))
    const r = await upload(galleryId, 'ultra', 'balanced')
    expect(r).toMatchObject({ status: 422, body: { code: 'UPLOAD_JPEG_DIMENSIONS' } })
    expect(String(r.body.error)).toContain('1920px')
    expect(await asset(r.assetId)).toMatchObject({ status: 'pending', profileId: 'ultra' })
    // …and a valid Ultra upload claiming another profile is RECORDED as Ultra
    h.bytes = set(synthetic(1920, 1080))
    const ok = await upload(galleryId, 'ultra', 'balanced')
    expect(ok.status).toBe(201)
    expect(await asset(ok.assetId)).toMatchObject({ status: 'ready', profileId: 'ultra' })
  }, T)

  it('a legacy client (no profile at prepare) is held to Balanced: 4000px completes, 4001px is refused', async () => {
    const { galleryId } = await event('legacy')
    h.bytes = set(synthetic(4000, 3000))
    const a = await upload(galleryId, undefined, 'ultra')
    expect(a.status).toBe(201)
    expect(await asset(a.assetId)).toMatchObject({ profileId: 'balanced' })
    h.bytes = set(synthetic(4001, 3000))
    expect((await upload(galleryId, undefined, 'balanced')).body.code).toBe('UPLOAD_JPEG_DIMENSIONS')
  }, T)

  // ── metadata ───────────────────────────────────────────────────────────────
  it.each([['EXIF', EXIF], ['XMP', XMP], ['IPTC', IPTC], ['COM', COM]])('%s in a real browser JPEG is refused; nothing sensitive is returned or logged', async (kind, s) => {
    const { slug, galleryId } = await event(`meta-${kind.toLowerCase()}`)
    h.bytes = set(inject(fixture('chrome-master-balanced-q85.jpg'), s))
    const r = await upload(galleryId)
    expect(r).toMatchObject({ status: 422, body: { code: 'UPLOAD_JPEG_METADATA' } })
    const text = JSON.stringify(r.body) + '\n' + output.join('\n')
    for (const leak of ['SECRET', 'GPS', '12.9716', '9999999999', 'xmpmeta', '8BIM', 'IMG_SECRET', 'FAMILY', slug, r.assetId, 'events/', 'http', 'upload.invalid'])
      expect(text, leak).not.toContain(leak)
    expect(output.some(l => l.includes('media_jpeg_policy_rejected') && l.includes(`"reason":"${kind}"`))).toBe(true)
  }, T)

  it('ICC profiles are allowed (Chrome/Edge embed one in every canvas JPEG; a P3 profile too)', async () => {
    const { galleryId } = await event('icc')
    h.bytes = set(fixture('chrome-display-p3-q85.jpg'))
    const r = await upload(galleryId)
    expect(r.status).toBe(201)
  }, T)

  // ── structure ──────────────────────────────────────────────────────────────
  it.each([
    ['malformed', () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...ascii('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0, 0x12, 0x34, ...new Array(64).fill(0x55)])],
    ['truncated', () => fixture('chrome-master-balanced-q85.jpg').slice(0, 300)],
    ['oversized header (scan beyond 64 KB)', () => inject(fixture('chrome-master-balanced-q85.jpg'), seg(0xe2, [...ascii('ICC_PROFILE\0'), 1, 1, ...new Array(65_500).fill(7)]))],
    ['CMYK', () => synthetic(100, 100, [seg(0xee, [...ascii('Adobe'), 0, 100, 0, 0, 0, 0, 2])], 4)],
  ])('a %s JPEG is refused (fail closed)', async (_n, make) => {
    const { galleryId } = await event(`bad-${_n.slice(0, 5)}`)
    h.bytes = set(make())
    const r = await upload(galleryId)
    expect(r).toMatchObject({ status: 422, body: { code: 'UPLOAD_JPEG_INVALID' } })
  }, T)

  // ── capacity, reservations, replay ─────────────────────────────────────────
  it('a refusal records nothing: reservation stays pending (unit held as for every refusal), own objects deleted, counters and delivery untouched; releasing it frees the unit', async () => {
    const { galleryId } = await event('capacity', 1)
    h.bytes = set(synthetic(20_000, 15_000))
    const r = await upload(galleryId)
    expect(r.status).toBe(422)
    expect(h.deleted.sort()).toEqual([...r.paths].sort())                                // exactly this upload's own objects
    expect((await asset(r.assetId))!.status).toBe('pending')
    expect(await gallery(galleryId)).toMatchObject({ assetCount: 0, bytesStored: 0 })
    expect(await delivery(r.assetId)).toBe(false)
    expect((await prep(galleryId, 'web')).body.code).toBe('PHOTO_CAPACITY_FULL')         // the pending reservation still holds the one unit
    const del = await deleteAsset(req('DELETE'), { params: Promise.resolve({ assetId: r.assetId }) })
    expect(del.status).toBe(200)                                                         // what the browser does after a failed upload
    h.bytes = chrome()
    const again = await upload(galleryId, 'balanced')
    expect(again.status).toBe(201)                                                       // the unit came back; consumed exactly once
    expect(await gallery(galleryId)).toMatchObject({ assetCount: 1 })
  }, T)

  it('replay: a ready asset is re-registered idempotently with valid bytes, and a replay with policy-violating bytes changes nothing and deletes nothing', async () => {
    const { galleryId } = await event('replay', 1)
    const first = await upload(galleryId, 'web')
    expect(first.status).toBe(201)
    const before = (await asset(first.assetId))!
    const gBefore = await gallery(galleryId)

    // valid replay (dropped response) — same result, counters net out
    const again = await finish(galleryId, first.assetId, first.paths, 'ultra')
    expect(again.status).toBe(201)
    expect(await asset(first.assetId)).toMatchObject({ status: 'ready', profileId: 'web' })
    expect(await gallery(galleryId)).toMatchObject({ assetCount: gBefore.assetCount, bytesStored: gBefore.bytesStored })

    // hostile replay — the stored original was overwritten. A different size is already refused by
    // the exact-size check (413); bytes of EXACTLY the declared size reach the JPEG policy (422).
    const L = before.renditions.original.size as number
    const sameSize = (b: Uint8Array) => { const o = new Uint8Array(L); o.set(b.subarray(0, L)); return o }
    for (const [bad, status] of [
      [synthetic(20_000, 100), 413],
      [sameSize(inject(fixture('chrome-master-balanced-q85.jpg'), EXIF)), 422],
      [sameSize(synthetic(4000, 3000)), 422],
      [sameSize(synthetic(20_000, 100)), 422],
    ] as const) {
      h.bytes = set(bad); h.deleted.length = 0
      const r = await finish(galleryId, first.assetId, first.paths, 'balanced')
      expect(r.status).toBe(status)
      expect(h.deleted).toEqual([])                                                      // a ready asset's objects are never deleted
      const now = (await asset(first.assetId))!
      expect(now.status).toBe('ready')
      expect(now.profileId).toBe('web')
      expect(now.renditions).toEqual(before.renditions)
      expect(now.width).toBe(before.width)
      expect(await gallery(galleryId)).toMatchObject({ assetCount: gBefore.assetCount, bytesStored: gBefore.bytesStored })
    }
  }, T)
})
