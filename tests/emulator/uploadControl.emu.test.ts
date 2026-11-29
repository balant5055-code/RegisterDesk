// RD-B5 · Task 7 — the platform File Uploads switch and the image content check, through the REAL
// routes on REAL Firestore (emulator). Object storage is stubbed exactly as in
// photoUploadSizeEnforcement.emu: sizes, leading bytes and deletes are set / recorded per test, and no
// byte moves. The switch document is removed again afterwards (default: uploads ON).
//
//   A  Super Admin only, reason required, audited in the same transaction
//   S  no document ⇒ ON; OFF ⇒ 423; malformed ⇒ 503 (fails closed)
//   M  Media Studio: OFF refuses /prepare; a URL issued before OFF is never registered at /complete;
//      ON keeps working; a non-image or unverifiable object is never registered; another organizer
//      cannot complete into this gallery
//   P  attendee photo: OFF refuses the upload, the existing photo stays viewable; ON uploads

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { VALID_JPEG_HEAD } from '@/tests/fixtures/jpeg/validJpegHead'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `upc${process.pid}`

// Task 1.1 P2 — a structurally valid JPEG header (Media Studio /complete now parses it).
const JPEG = VALID_JPEG_HEAD
const h = vi.hoisted(() => ({
  who: '', admin: '', seq: 0, deleted: [] as string[], uploads: 0,
  head: null as Uint8Array | null, attendee: null as null | { sessionId: string; email: string; normalizedEmail: string },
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
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => h.admin || null,
  resolveSuperAdminUid: async () => h.admin || null,
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/attendee/auth', async orig => ({
  ...(await orig<typeof import('@/lib/attendee/auth')>()),
  requireAttendee: async () => h.attendee,
}))
vi.mock('@/features/media-studio/services/uploadService', async orig => ({
  ...(await orig<typeof import('@/features/media-studio/services/uploadService')>()),
  isStorageReady: () => true,
  prepareUploads: async (p: { eventSlug: string; renditions: { rendition: string; mimeType: string }[] }) => ({
    ok: true,
    renditions: p.renditions.map(r => ({ rendition: r.rendition, path: `events/${p.eventSlug}/photos/${r.rendition}/o${++h.seq}`, uploadUrl: 'https://upload.invalid/', mimeType: r.mimeType })),
  }),
  resolveRenditionUrl: async () => null,
}))
vi.mock('@/lib/uploads/readObjectHead', () => ({ readObjectHead: async () => h.head }))
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<typeof import('@/features/platform-storage')>()),
  storage: {
    getMetadata: async () => ({ size: 1_000, mimeType: 'image/jpeg' }),
    delete:      async (k: string) => { h.deleted.push(k) },
    isConfigured: () => true,
    generateSignedUrl: async () => 'https://signed.invalid/read',
    upload: async (i: { eventSlug: string }) => { h.uploads++; return { metadata: { path: `events/${i.eventSlug}/attendee-photos/p${++h.seq}.jpg` } } },
  },
}))
vi.mock('@/lib/razorpay/client', () => new Proxy({}, {
  get(_t, key) {
    if (key === 'then' || typeof key === 'symbol') return undefined
    throw new Error(`payment provider touched: ${String(key)}`)
  },
}))

type Json = Record<string, unknown>
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Json })
const req = (method: string, body?: unknown, url = 'http://localhost/api/test') => new NextRequest(url, {
  method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

describeEmu('File Uploads switch + content check — real routes on the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let adminPut: (r: NextRequest) => Promise<Response>
  let adminGet: (r: NextRequest) => Promise<Response>
  let status: () => Promise<Response>
  let prepare: (r: NextRequest) => Promise<Response>
  let complete: (r: NextRequest) => Promise<Response>
  let photoPost: (r: NextRequest) => Promise<Response>
  let photoGet: (r: NextRequest) => Promise<Response>
  const U = `${P}_org`, OTHER = `${P}_other`, ADMIN = `${P}_admin`
  const docs: string[] = []
  const events: string[] = []
  const put = async (p: string, data: Json) => { await adminDb.doc(p).set(data); docs.push(p) }
  const SWITCH = 'platformSettings/uploads'
  const setSwitch = async (data: Json | null) => { if (data) await adminDb.doc(SWITCH).set(data); else await adminDb.doc(SWITCH).delete() }

  async function event(name: string) {
    const draftId = `${P}_${name}`, slug = `${P}-${name}`, galleryId = `${P}_g_${name}`
    events.push(draftId)
    await put(`users/${U}/eventDrafts/${draftId}`, { status: 'published', lifecycleStatus: 'published', eventDetails: { info: { name }, seo: { urlSlug: slug } }, updatedAt: FS.Timestamp.now() })
    await put(`events/${slug}`, { uid: U, draftId, slug, lifecycleStatus: 'published' })
    await put(`mediaGalleries/${galleryId}`, { galleryId, organizerUid: U, eventId: draftId, eventSlug: slug, name: 'Finish', schemaVersion: 1, assetCount: 0, bytesStored: 0, bytesOriginalSource: 0 })
    await adminDb.doc(`eventServiceAllowances/${draftId}`).set({ draftId, organizerUid: U, media: { purchased: 10, consumed: 0, onExhausted: 'block' } })
    await put(`licenseOrders/add_${draftId}`, {
      orderId: `add_${draftId}`, eventId: draftId, organizerUid: U, purpose: 'addon', status: 'paid', amountPaise: 2240,
      serviceItems: [{ service: 'media', quantity: 10, unitPricePaise: 190, basePaise: 1900, gstRatePercent: 18, gstPaise: 340, totalPaise: 2240, onExhausted: 'block', baseCapAtPurchase: 0 }],
      createdAt: FS.Timestamp.now(), paidAt: FS.Timestamp.now(),
    })
    return { draftId, galleryId, slug }
  }
  const prep = async (galleryId: string) => json(await prepare(req('POST', { galleryId, renditions: [{ rendition: 'original', mimeType: 'image/jpeg', size: 1_000 }] })))
  const finish = async (galleryId: string, assetId: string, path: string) =>
    json(await complete(req('POST', { assetId, galleryId, checksum: 'a'.repeat(64), renditions: [{ rendition: 'original', path, width: 10, height: 10 }] })))
  const assetStatus = async (assetId: string) => (await adminDb.doc(`mediaAssets/${assetId}`).get()).get('status') as string | undefined
  const prepared = async (galleryId: string) => {
    const p = await prep(galleryId)
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    return { assetId: p.body.assetId as string, path: (p.body.renditions as { path: string }[])[0].path }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ PUT: adminPut, GET: adminGet } = await import('@/app/api/admin/settings/uploads/route'))
    ;({ GET: status } = await import('@/app/api/uploads/status/route') as never)
    ;({ POST: prepare } = await import('@/app/api/organizer/media-studio/uploads/prepare/route'))
    ;({ POST: complete } = await import('@/app/api/organizer/media-studio/uploads/complete/route'))
    ;({ POST: photoPost, GET: photoGet } = await import('@/app/api/attendee/photo/route') as never)
    await put(`users/${U}`, { uid: U, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await put(`users/${OTHER}`, { uid: OTHER, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
  }, T)
  beforeEach(async () => { h.who = U; h.admin = ''; h.deleted.length = 0; h.head = JPEG; h.attendee = null; await setSwitch(null) })
  afterAll(async () => {
    await setSwitch(null)   // leave the shared emulator with uploads ON (the default)
    for (const d of events) {
      for (const s of (await adminDb.collection('mediaAssets').where('eventId', '==', d).get()).docs) await s.ref.delete()
      await adminDb.recursiveDelete(adminDb.doc(`eventServiceAllowances/${d}`)).catch(() => null)
      await adminDb.doc(`eventPhotoUsage/${d}`).delete().catch(() => null)
    }
    for (const a of (await adminDb.collection('adminAuditLogs').where('adminUid', '==', ADMIN).get()).docs) await a.ref.delete()
    for (const p of docs) await adminDb.doc(p).delete().catch(() => null)
  }, T)

  // ─── A · Super Admin control ─────────────────────────────────────────────────

  it('A1 · only a Super Admin may read or change the switch; a reason and a boolean are required', async () => {
    expect((await adminGet(req('GET'))).status).toBe(403)
    expect((await adminPut(req('PUT', { enabled: false, reason: 'maintenance window' }))).status).toBe(403)
    expect((await adminGet(req('GET'))).status).toBe(403)
    expect(await adminDb.doc(SWITCH).get().then(s => s.exists)).toBe(false)

    h.admin = ADMIN
    expect((await json(await adminPut(req('PUT', { enabled: false })))).body.code).toBe('REASON_REQUIRED')
    expect((await json(await adminPut(req('PUT', { enabled: 'no', reason: 'maintenance window' })))).body.code).toBe('INVALID')
    expect(await adminDb.doc(SWITCH).get().then(s => s.exists)).toBe(false)
  }, T)

  it('A2 · a Super Admin turns uploads off and on; who, when and why are recorded with the change', async () => {
    h.admin = ADMIN
    const off = await json(await adminPut(req('PUT', { enabled: false, reason: 'storage incident #42' })))
    expect(off).toMatchObject({ status: 200, body: { ok: true, enabled: false, status: 'disabled' } })
    const doc = (await adminDb.doc(SWITCH).get()).data()!
    expect(doc).toMatchObject({ enabled: false, updatedBy: ADMIN, reason: 'storage incident #42' })
    expect(doc.updatedAt).toBeTruthy()
    const audit = (await adminDb.collection('adminAuditLogs').where('adminUid', '==', ADMIN).where('action', '==', 'platform.uploads_switch_changed').get()).docs.map(d => d.data())
    expect(audit.some(a => a.reason === 'storage incident #42' && (a.after as Json)?.enabled === false && (a.before as Json)?.enabled === true)).toBe(true)
    expect(await json(await adminGet(req('GET')))).toMatchObject({ status: 200, body: { enabled: false, status: 'disabled' } })
    expect((await json(await adminPut(req('PUT', { enabled: true, reason: 'incident resolved' })))).body).toMatchObject({ enabled: true })
  }, T)

  // ─── S · states ──────────────────────────────────────────────────────────────

  it('S1 · no document ⇒ ON; OFF ⇒ off; a malformed document ⇒ off (fails closed); status says so', async () => {
    expect(await json(await status())).toMatchObject({ body: { enabled: true, message: null } })
    await setSwitch({ enabled: false })
    expect(await json(await status())).toMatchObject({ body: { enabled: false } })
    await setSwitch({ enabled: 'maybe' })
    const bad = await json(await status())
    expect(bad.body.enabled).toBe(false)
    expect(String(bad.body.message)).toMatch(/couldn’t confirm/)
    const { galleryId } = await event('s1')
    const p = await prep(galleryId)
    expect(p.status).toBe(503)
    expect(p.body.code).toBe('UPLOADS_DISABLED')
  }, T)

  // ─── M · Media Studio ────────────────────────────────────────────────────────

  it('M1 · uploads ON: the existing flow works (prepare → complete → ready)', async () => {
    const { galleryId } = await event('m1')
    const { assetId, path } = await prepared(galleryId)
    const r = await finish(galleryId, assetId, path)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(await assetStatus(assetId)).toBe('ready')
  }, T)

  it('M2 · uploads OFF: /prepare issues no upload URL and reserves nothing', async () => {
    const { galleryId, draftId } = await event('m2')
    await setSwitch({ enabled: false })
    const p = await prep(galleryId)
    expect(p.status).toBe(423)
    expect(p.body).toMatchObject({ code: 'UPLOADS_DISABLED', success: false })
    expect(p.body).not.toHaveProperty('renditions')
    expect((await adminDb.collection('mediaAssets').where('eventId', '==', draftId).get()).size).toBe(0)
  }, T)

  it('M3 · a URL issued BEFORE uploads were turned off is never registered at /complete (left pending, nothing deleted)', async () => {
    const { galleryId } = await event('m3')
    const { assetId, path } = await prepared(galleryId)
    await setSwitch({ enabled: false })
    const r = await finish(galleryId, assetId, path)
    expect(r.status).toBe(423)
    expect(await assetStatus(assetId)).toBe('pending')
    expect(h.deleted).toEqual([])   // no new cleanup path — the existing reclamation sweep owns it
  }, T)

  it('M4 · a stored object that is not an image of its declared type is never registered', async () => {
    const { galleryId } = await event('m4')
    const { assetId, path } = await prepared(galleryId)
    h.head = new TextEncoder().encode('<html><script>alert(1)</script></html>')
    const r = await finish(galleryId, assetId, path)
    expect(r).toMatchObject({ status: 415, body: { code: 'UPLOAD_CONTENT_REJECTED' } })
    expect(await assetStatus(assetId)).toBe('pending')
    expect(h.deleted).toEqual([path])   // exactly this upload's own pending key, as for a size violation
  }, T)

  it('M5 · bytes that cannot be read are "not verified": refused, kept pending, nothing deleted', async () => {
    const { galleryId } = await event('m5')
    const { assetId, path } = await prepared(galleryId)
    h.head = null
    const r = await finish(galleryId, assetId, path)
    expect(r).toMatchObject({ status: 503, body: { code: 'UPLOAD_CONTENT_UNVERIFIED' } })
    expect(await assetStatus(assetId)).toBe('pending')
    expect(h.deleted).toEqual([])
  }, T)

  it('M6 · another organizer cannot upload into this organizer’s gallery', async () => {
    const { galleryId } = await event('m6')
    const { assetId, path } = await prepared(galleryId)
    h.who = OTHER
    expect((await prep(galleryId)).status).toBe(404)
    expect((await finish(galleryId, assetId, path)).status).toBe(404)
    expect(await assetStatus(assetId)).toBe('pending')
  }, T)

  // ─── P · attendee photo ──────────────────────────────────────────────────────

  it('P1 · uploads OFF refuses a new attendee photo; the existing one stays viewable; ON uploads again', async () => {
    const regId = `${P}_reg`, slug = `${P}-photo`
    await put(`registrations/${regId}`, { id: regId, eventSlug: slug, status: 'confirmed', attendee: { name: 'A', email: 'a@rd.test' }, attendeePhotoKey: `events/${slug}/attendee-photos/existing.jpg` })
    h.attendee = { sessionId: 's', email: 'a@rd.test', normalizedEmail: 'a@rd.test' }
    const url = `http://localhost/api/attendee/photo?registrationId=${regId}`
    const body = (bytes: Uint8Array) => new NextRequest(url, { method: 'POST', headers: { 'content-type': 'image/jpeg', 'content-length': String(bytes.byteLength) }, body: bytes })
    const before = h.uploads

    await setSwitch({ enabled: false })
    const off = await json(await photoPost(body(JPEG)))
    expect(off).toMatchObject({ status: 423, body: { code: 'UPLOADS_DISABLED' } })
    expect(h.uploads).toBe(before)
    expect((await adminDb.doc(`registrations/${regId}`).get()).get('attendeePhotoKey')).toBe(`events/${slug}/attendee-photos/existing.jpg`)
    const view = await json(await photoGet(new NextRequest(url)))
    expect(view.status).toBe(200)   // viewing is never blocked

    await setSwitch({ enabled: true })
    const on = await json(await photoPost(body(JPEG)))
    expect(on.status, JSON.stringify(on.body)).toBe(200)
    expect(h.uploads).toBe(before + 1)
  }, T)

  it('P2 · type validation still applies when uploads are ON (a non-image is refused)', async () => {
    const regId = `${P}_reg2`
    await put(`registrations/${regId}`, { id: regId, eventSlug: `${P}-photo2`, status: 'confirmed', attendee: { name: 'A', email: 'b@rd.test' } })
    h.attendee = { sessionId: 's', email: 'b@rd.test', normalizedEmail: 'b@rd.test' }
    const html = new TextEncoder().encode('<html>')
    const r = await photoPost(new NextRequest(`http://localhost/api/attendee/photo?registrationId=${regId}`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: html }))
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(r.status).not.toBe(423)
  }, T)
})
