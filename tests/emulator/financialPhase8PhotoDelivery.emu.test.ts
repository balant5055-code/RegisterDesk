// Financial remediation · Phase 8 (P2-6) — delivered photos stay USED for refunds, on REAL Firestore
// (private emulator), through the REAL upload routes (/uploads/prepare + /complete + DELETE asset), the
// REAL service-refund services and the REAL licence refund.
//
//   • delivery = the server-verified pending → ready promotion: one photoDeliveries/{assetId} record,
//     never two (replays, duplicate callbacks, concurrent completions);
//   • failed uploads, failed verification and a signed URL alone deliver nothing;
//   • deleting / replacing / re-uploading frees the upload slot but never the delivered unit; the record
//     outlives the asset record (purge);
//   • refunds: consumed = held + delivered-then-deleted; unknown or contradictory history ⇒ review;
//   • races with service-refund approval and licence refund; idempotent read-only assessment; nothing is
//     ever restored or refunded automatically.
// Identity is stubbed at the token boundary; object storage is stubbed; Razorpay is an in-memory stub.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `fp8${process.pid}`

const h = vi.hoisted(() => ({
  who: '', superUid: '', seq: 0,
  missing: false, head: 'jpeg' as 'jpeg' | 'null' | 'text',
  refunds: [] as Array<{ paymentId: string; amount: number }>,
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
  resolveAdminUid:      async () => (h.who && h.who === h.superUid ? h.who : null),
  resolveSuperAdminUid: async () => (h.who && h.who === h.superUid ? h.superUid : null),
  legacyAdminClaimOnly: async () => false,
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
// Task 1.1 P2 — 'jpeg' is a structurally valid JPEG header: /complete now parses it.
vi.mock('@/lib/uploads/readObjectHead', async () => {
  const { VALID_JPEG_HEAD } = await import('@/tests/fixtures/jpeg/validJpegHead')
  return { readObjectHead: async () => (h.head === 'null' ? null : h.head === 'text' ? new Uint8Array([0x3c, 0x68, 0x74, 0x6d]) : VALID_JPEG_HEAD) }
})
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<typeof import('@/features/platform-storage')>()),
  storage: {
    getMetadata: async () => { if (h.missing) throw new Error('not found'); return { size: 1_000, mimeType: 'image/jpeg' } },
    delete: async () => undefined, isConfigured: () => true,
  },
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_fp8', RAZORPAY_KEY_SECRET: 'fp8',
  razorpay: {
    orders: { fetchPayments: async () => ({ items: [] }) },
    payments: {
      refund: async (paymentId: string, o: { amount: number }) => {
        h.refunds.push({ paymentId, amount: o.amount })
        return { id: `rfnd_fp8_${h.refunds.length}`, amount: o.amount, status: 'processed' }
      },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/monitoring/sentry', () => ({
  captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {},
}))
vi.mock('@/lib/notifications', async orig => ({
  ...(await orig<typeof import('@/lib/notifications')>()),
  notificationEngine: { isAvailable: () => false, send: async () => ({ success: true }) },
}))

const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })
const post = (body: unknown) => new NextRequest('http://localhost/api/test', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify(body),
})

describeEmu('Financial remediation Phase 8 · delivered-photo refund eligibility (real Firestore)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let prepare: (r: NextRequest) => Promise<Response>
  let complete: (r: NextRequest) => Promise<Response>
  let del: (r: NextRequest, c: never) => Promise<Response>
  let repo: typeof import('@/features/media-studio/repositories/assetRepo')
  let ledger: typeof import('@/features/media-studio/repositories/photoDeliveryLedger')
  let gate: typeof import('@/features/media-studio/services/photoCapacityGate')
  let requests: typeof import('@/lib/wallet/serviceRequests')
  let svc: typeof import('@/lib/admin/licenseAdminService')
  const U = `${P}_org`, SUPER = `${P}_super`
  const docs: string[] = []
  const drafts: string[] = []
  const slugs: string[] = []

  const put = async (path: string, data: Record<string, unknown>) => { await adminDb.doc(path).set(data); docs.push(path) }
  const get = async (path: string) => (await adminDb.doc(path).get()).data()

  /** A published event of U with one gallery and `photos` paid photo units (an add-on order). */
  async function event(name: string, photos?: number) {
    const draftId = `${P}_${name}`, slug = `${P}-${name}`, galleryId = `${P}_g_${name}`
    drafts.push(draftId); slugs.push(slug)
    await put(`users/${U}/eventDrafts/${draftId}`, { status: 'published', lifecycleStatus: 'published', eventDetails: { info: { name }, seo: { urlSlug: slug } }, updatedAt: FS.Timestamp.now() })
    await put(`events/${slug}`, { uid: U, draftId, slug, lifecycleStatus: 'published' })
    await put(`mediaGalleries/${galleryId}`, { galleryId, organizerUid: U, eventId: draftId, eventSlug: slug, name: 'Finish', schemaVersion: 1, assetCount: 0, bytesStored: 0, bytesOriginalSource: 0 })
    if (photos !== undefined) {
      await adminDb.doc(`eventServiceAllowances/${draftId}`).set({ draftId, organizerUid: U, media: { purchased: photos, consumed: 0, onExhausted: 'block' } })
      await put(`licenseOrders/add_${draftId}`, {
        orderId: `add_${draftId}`, eventId: draftId, organizerUid: U, purpose: 'addon', status: 'paid', amountPaise: photos * 224,
        serviceItems: [{ service: 'media', quantity: photos, unitPricePaise: 190, basePaise: photos * 190, gstRatePercent: 18, gstPaise: photos * 34, totalPaise: photos * 224, onExhausted: 'block', baseCapAtPurchase: 0 }],
        createdAt: FS.Timestamp.now(), paidAt: FS.Timestamp.now(),
      })
    }
    return { draftId, slug, galleryId }
  }
  const close = (slug: string) => adminDb.doc(`events/${slug}`).set({ lifecycleStatus: 'completed', completedAt: FS.Timestamp.fromMillis(Date.now() - 3 * 3_600_000) }, { merge: true })
  const prep = (galleryId: string) => prepare(post({ galleryId, renditions: [{ rendition: 'original', mimeType: 'image/jpeg', size: 1_000 }] })).then(json)
  const completeBody = (p: { body: Record<string, unknown> }, galleryId: string, checksum = 'a'.repeat(64)) => {
    const r = (p.body.renditions as { rendition: string; path: string }[])[0]
    return { assetId: p.body.assetId, galleryId, checksum, renditions: [{ rendition: r.rendition, path: r.path, width: 10, height: 10 }] }
  }
  async function upload(galleryId: string, checksum?: string) {
    const p = await prep(galleryId)
    expect(p.status).toBe(200)
    const c = await json(await complete(post(completeBody(p, galleryId, checksum))))
    expect(c.status).toBe(201)
    return p.body.assetId as string
  }
  const deleteViaRoute = (assetId: string) => del(new NextRequest('http://localhost/api/test', { method: 'DELETE', headers: { Authorization: 'Bearer t' } }), { params: Promise.resolve({ assetId }) } as never)
  const records = async (draftId: string) => (await adminDb.collection('photoDeliveries').where('draftId', '==', draftId).get()).docs
  const consumption = (draftId: string) => ledger.readPhotoConsumption(U, draftId)
  const mediaView = async (draftId: string) => (await requests.getEventRequests(U, draftId))!.services.find(s => s.state.service === 'media')!

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    h.superUid = SUPER
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ POST: prepare } = await import('@/app/api/organizer/media-studio/uploads/prepare/route'))
    ;({ POST: complete } = await import('@/app/api/organizer/media-studio/uploads/complete/route'))
    ;({ DELETE: del } = await import('@/app/api/organizer/media-studio/assets/[assetId]/route') as never)
    repo = await import('@/features/media-studio/repositories/assetRepo')
    ledger = await import('@/features/media-studio/repositories/photoDeliveryLedger')
    gate = await import('@/features/media-studio/services/photoCapacityGate')
    requests = await import('@/lib/wallet/serviceRequests')
    svc = await import('@/lib/admin/licenseAdminService')
    await put(`users/${U}`, { uid: U, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
  }, T)
  beforeEach(() => { h.who = U; h.missing = false; h.head = 'jpeg'; h.refunds.length = 0 })
  afterAll(async () => {
    for (const d of drafts) {
      for (const col of ['mediaAssets', 'photoDeliveries'] as const) {
        const field = col === 'mediaAssets' ? 'eventId' : 'draftId'
        for (const s of (await adminDb.collection(col).where(field, '==', d).get()).docs) await s.ref.delete()
      }
      await adminDb.recursiveDelete(adminDb.doc(`eventServiceAllowances/${d}`)).catch(() => null)
      for (const p of [`eventPhotoUsage/${d}`, `walletServiceRequestGuards/${d}`]) await adminDb.doc(p).delete().catch(() => null)
      for (const x of (await adminDb.collection('walletServiceRequests').where('sourceDraftId', '==', d).get()).docs) await x.ref.delete()
    }
    for (const slug of slugs) {
      for (const [col, field] of [['licenseHistory', 'eventId'], ['adminAuditLogs', 'entityId'], ['licenseOrders', 'eventId']] as const) {
        for (const x of (await adminDb.collection(col).where(field, '==', slug).get()).docs) await x.ref.delete()
      }
    }
    for (const p of docs) await adminDb.doc(p).delete().catch(() => null)
    for (const c of ['walletServiceRequestsLocks', 'adminAuditLogs']) {
      const qs = await adminDb.collection(c).where('organizerUid', '==', U).get().catch(() => null)
      for (const d of qs?.docs ?? []) await d.ref.delete()
    }
  }, T)

  // ═══ 1 · what counts as delivery ════════════════════════════════════════════════════════════════
  it('a successful delivery writes ONE delivery record and starts a complete (genesis) history', async () => {
    const { draftId, galleryId, slug } = await event('ok', 5)
    const id = await upload(galleryId)
    const rec = await get(`photoDeliveries/${id}`)
    expect(rec).toMatchObject({ assetId: id, organizerUid: U, draftId, eventSlug: slug, galleryId, recordedOn: 'delivery', releasedAt: null })
    expect(rec!.deliveredAt).toBeTruthy()
    expect((await get(`eventPhotoUsage/${draftId}`))!.delivery).toMatchObject({ origin: 'genesis', releasedDelivered: 0, anomalies: 0 })
    expect(await consumption(draftId)).toMatchObject({ status: 'verified', consumed: 1, held: 1, releasedDelivered: 0 })
  }, T)

  it('a failed upload, failed verification or a signed URL alone delivers nothing', async () => {
    const { draftId, galleryId } = await event('fail', 5)
    // temporary storage URL issued, nothing completed
    const urlOnly = await prep(galleryId)
    expect(urlOnly.status).toBe(200)
    // failed upload: the object is not in storage
    const a = await prep(galleryId); h.missing = true
    expect((await json(await complete(post(completeBody(a, galleryId))))).status).toBe(409)
    h.missing = false
    // failed processing: the bytes could not be verified / are not an image
    const b = await prep(galleryId); h.head = 'null'
    expect((await json(await complete(post(completeBody(b, galleryId))))).status).toBe(503)
    const c = await prep(galleryId); h.head = 'text'
    expect((await json(await complete(post(completeBody(c, galleryId))))).status).toBe(415)
    h.head = 'jpeg'
    expect(await records(draftId)).toHaveLength(0)
    // in flight: held, not delivered — reclaiming them gives the units back, never a delivered unit
    expect(await consumption(draftId)).toMatchObject({ status: 'verified', consumed: 4, held: 4, releasedDelivered: 0 })
    for (const p of [urlOnly, a, b, c]) await repo.purgeReclaimedAsset(p.body.assetId as string)
    expect(await consumption(draftId)).toMatchObject({ status: 'verified', consumed: 0, held: 0 })
  }, T)

  it('a duplicate callback and 6 concurrent completions of one photo record ONE delivery', async () => {
    const { draftId, galleryId } = await event('dup', 5)
    const p = await prep(galleryId)
    const body = completeBody(p, galleryId)
    // (a completion that loses the transaction race past its retries throws — it never double-counts)
    const rs = await Promise.allSettled(Array.from({ length: 6 }, () => complete(post(body)).then(json)))
    expect(rs.some(r => r.status === 'fulfilled' && r.value.status === 201)).toBe(true)
    expect(rs.every(r => r.status === 'rejected' || r.value.status === 201)).toBe(true)
    const first = (await get(`photoDeliveries/${p.body.assetId}`))!.createdAt
    expect((await json(await complete(post(body)))).status).toBe(201)          // a later replay
    expect(await records(draftId)).toHaveLength(1)
    expect((await get(`photoDeliveries/${p.body.assetId}`))!.createdAt).toEqual(first)
    expect(await consumption(draftId)).toMatchObject({ status: 'verified', consumed: 1 })
  }, T)

  it('concurrent deliveries of different photos: one record each, exact consumption', async () => {
    const { draftId, galleryId } = await event('conc', 10)
    const ps = []
    for (let i = 0; i < 6; i++) ps.push(await prep(galleryId))
    const rs = await Promise.all(ps.map(p => complete(post(completeBody(p, galleryId))).then(json)))
    expect(rs.map(r => r.status)).toEqual(Array(6).fill(201))
    expect(await records(draftId)).toHaveLength(6)
    expect(await consumption(draftId)).toMatchObject({ status: 'verified', consumed: 6, held: 6 })
  }, T)

  // ═══ 2 · deletion, replacement, re-upload ═══════════════════════════════════════════════════════
  it('deleting a delivered photo frees its upload slot but keeps it USED; the record survives the purge', async () => {
    const { draftId, galleryId } = await event('delete', 2)
    const id = await upload(galleryId)
    expect((await deleteViaRoute(id)).status).toBe(200)
    expect((await get(`eventPhotoUsage/${draftId}`))!).toMatchObject({ held: 0, delivery: { origin: 'genesis', releasedDelivered: 1 } })
    expect((await get(`photoDeliveries/${id}`))!.releasedAt).toBeTruthy()
    expect(await consumption(draftId)).toMatchObject({ status: 'verified', consumed: 1, held: 0, releasedDelivered: 1 })
    // the delete is idempotent: a repeat counts nothing
    expect((await repo.markAssetDeleted(id)).ok).toBe(true)
    expect((await get(`eventPhotoUsage/${draftId}`))!.delivery.releasedDelivered).toBe(1)
    // the reclamation sweep removes the asset RECORD; the delivery history stays
    expect(await repo.purgeReclaimedAsset(id)).toBe(true)
    expect((await adminDb.doc(`mediaAssets/${id}`).get()).exists).toBe(false)
    expect((await adminDb.doc(`photoDeliveries/${id}`).get()).exists).toBe(true)
    expect(await consumption(draftId)).toMatchObject({ status: 'verified', consumed: 1 })
    // the upload gate is unchanged: the slot is free again
    expect((await prep(galleryId)).status).toBe(200)
  }, T)

  it('a pending reservation deleted before delivery was never delivered', async () => {
    const { draftId, galleryId } = await event('delpend', 2)
    const p = await prep(galleryId)
    expect((await deleteViaRoute(p.body.assetId as string)).status).toBe(200)
    expect(await records(draftId)).toHaveLength(0)
    expect(await consumption(draftId)).toMatchObject({ status: 'verified', consumed: 0, held: 0 })
  }, T)

  it('a replacement (new photo, original deleted) and a re-upload of the same bytes both stay counted', async () => {
    const { draftId, galleryId } = await event('replace', 10)
    const original = await upload(galleryId, 'c'.repeat(64))
    const replacement = await upload(galleryId, 'd'.repeat(64))
    expect((await repo.markAssetDeleted(original)).ok).toBe(true)
    expect(await consumption(draftId)).toMatchObject({ status: 'verified', consumed: 2, held: 1, releasedDelivered: 1 })
    // the same photo uploaded again after its deletion is a NEW delivery; the original's history stays
    const again = await upload(galleryId, 'c'.repeat(64))
    expect(again).not.toBe(original)
    expect((await get(`photoDeliveries/${original}`))!.releasedAt).toBeTruthy()
    expect(await records(draftId)).toHaveLength(3)
    expect(await consumption(draftId)).toMatchObject({ status: 'verified', consumed: 3, held: 2 })
    expect(replacement).toBeTruthy()
  }, T)

  it('deletion racing delivery: either delivered-then-released or never delivered — never lost', async () => {
    const { draftId, galleryId } = await event('delrace', 10)
    for (let i = 0; i < 4; i++) {
      const p = await prep(galleryId)
      const [c] = await Promise.allSettled([complete(post(completeBody(p, galleryId))).then(json), repo.markAssetDeleted(p.body.assetId as string)])
      const rec = await adminDb.doc(`photoDeliveries/${p.body.assetId}`).get()
      if (c.status === 'fulfilled' && c.value.status === 201) expect(rec.exists).toBe(true)
      else if (c.status === 'fulfilled') expect(c.value.status).toBe(409)
      if (rec.exists) expect(rec.get('releasedAt') ?? null).not.toBeNull()   // delivered, then deleted
    }
    const r = await records(draftId)
    expect(await consumption(draftId)).toMatchObject({ status: 'verified', consumed: r.length, held: 0, releasedDelivered: r.length })
  }, T)

  // ═══ 3 · refund eligibility ═════════════════════════════════════════════════════════════════════
  it('refund assessment after deletion / replacement counts every delivered photo (partial usage)', async () => {
    const { draftId, galleryId, slug } = await event('refund', 10)
    const ids = [await upload(galleryId), await upload(galleryId), await upload(galleryId), await upload(galleryId)]
    for (const id of ids.slice(0, 3)) await repo.markAssetDeleted(id)        // 4 delivered, 3 deleted
    await upload(galleryId)                                                 // a replacement
    expect((await prep(galleryId)).status).toBe(200)                        // one in flight
    await close(slug)
    const m = await mediaView(draftId)
    // consumed = held 3 (2 stored + 1 uploading) + 3 delivered-then-deleted = 6  ⇒ 4 refundable, never 7
    expect(m.state).toMatchObject({ purchased: 10, used: 6, ownUnused: 4, remaining: 7, problem: null })
    expect(m.state.facts).toMatchObject({ storedPhotos: 3, deliveredThenDeleted: 3, photoUnitsConsumed: 6 })
    expect(m.refund).toMatchObject({ eligible: true, quantity: 4 })
    const admin = await requests.getAdminServiceFigures(U, draftId)
    expect(admin!.media).toMatchObject({ used: 6, refundableUnits: 4, problem: null })
  }, T)

  it('separate events keep separate allowances and histories', async () => {
    const a = await event('evA', 5), b = await event('evB', 5)
    const ida = await upload(a.galleryId); await upload(b.galleryId)
    await repo.markAssetDeleted(ida)
    expect(await consumption(a.draftId)).toMatchObject({ status: 'verified', consumed: 1, held: 0, releasedDelivered: 1 })
    expect(await consumption(b.draftId)).toMatchObject({ status: 'verified', consumed: 1, held: 1, releasedDelivered: 0 })
    await close(a.slug); await close(b.slug)
    expect((await mediaView(a.draftId)).refund).toMatchObject({ eligible: true, quantity: 4 })
    expect((await mediaView(b.draftId)).refund).toMatchObject({ eligible: true, quantity: 4 })
  }, T)

  it('service refund approval racing deliveries and deletions: the approved units were never delivered', async () => {
    const { draftId, galleryId, slug } = await event('srrace', 10)
    const delivered = [await upload(galleryId), await upload(galleryId)]
    const pending = [await prep(galleryId), await prep(galleryId), await prep(galleryId)]
    await close(slug)
    const req = await requests.submitServiceRequest({ uid: U, callerUid: U, kind: 'refund', draftId, service: 'media', note: 'unused' })
    expect(req.quantity).toBe(5)                                           // 10 − (2 delivered + 3 in flight)
    // UCR-1 (2026-11-10) — a photo refund carries the 2% deduction, frozen at submission; approval is capped at the NET.
    expect(req.deduction).toMatchObject({ grossPaise: 5 * 224, deductionPaise: 22, netPaise: 5 * 224 - 22 })
    const [decision, ...rest] = await Promise.allSettled([
      requests.decideServiceRequest({ adminUid: SUPER, id: req.id, action: 'approve', reason: 'Approved after review.', approvedAmountPaise: 5 * 224 - 22 }),
      ...pending.map(p => complete(post(completeBody(p, galleryId))).then(json)),
      ...delivered.map(id => repo.markAssetDeleted(id)),
    ])
    expect(decision.status).toBe('fulfilled')
    expect(rest.every(r => r.status === 'fulfilled')).toBe(true)
    const l = (await get(`eventServiceAllowances/${draftId}`))!.media as { purchased: number; refunded?: number }
    const c = await consumption(draftId)
    expect(c).toMatchObject({ status: 'verified', consumed: 5 })
    expect((l.refunded ?? 0) + (c.consumed ?? 0)).toBeLessThanOrEqual(l.purchased)
    expect(l.refunded).toBe(5)
  }, T)

  // ═══ 4 · fail closed ════════════════════════════════════════════════════════════════════════════
  it('incomplete history (activity before the record existed) ⇒ Super Admin review, never unused', async () => {
    // a counter without a delivery history (an RD-PHOTO-01 event from before this phase)
    const a = await event('legacy', 10)
    await adminDb.doc(`eventPhotoUsage/${a.draftId}`).set({ draftId: a.draftId, organizerUid: U, held: 0, writes: 3 })
    await upload(a.galleryId)                                              // new deliveries are recorded…
    expect((await get(`eventPhotoUsage/${a.draftId}`))!.delivery).toMatchObject({ origin: 'legacy' })
    expect(await consumption(a.draftId)).toMatchObject({ status: 'incomplete', consumed: null, held: 1 })
    await close(a.slug)
    const m = await mediaView(a.draftId)
    expect(m.state.problem).toMatchObject({ code: 'PHOTO_HISTORY_INCOMPLETE' })
    expect(m.refund).toMatchObject({ eligible: false, code: 'PHOTO_HISTORY_INCOMPLETE' })
    await expect(requests.submitServiceRequest({ uid: U, callerUid: U, kind: 'refund', draftId: a.draftId, service: 'media', note: 'x' })).rejects.toBeTruthy()
    // no counter at all, but a deleted asset record from before it ⇒ the first reservation stamps 'legacy'
    const b = await event('legacy2', 10)
    await put(`mediaAssets/${P}_old_b`, { assetId: `${P}_old_b`, organizerUid: U, eventId: b.draftId, galleryId: b.galleryId, status: 'deleted', renditions: {} })
    expect(await consumption(b.draftId)).toMatchObject({ status: 'incomplete' })
    expect((await prep(b.galleryId)).status).toBe(200)
    expect((await get(`eventPhotoUsage/${b.draftId}`))!.delivery).toMatchObject({ origin: 'legacy' })
    // a legacy READY photo deleted now is still preserved as delivered (a record is written)
    await put(`mediaAssets/${P}_old_c`, { assetId: `${P}_old_c`, organizerUid: U, eventId: b.draftId, eventSlug: b.slug, galleryId: b.galleryId, checksum: '', status: 'ready', renditions: {}, bytesStored: 0, bytesOriginalSource: 0 })
    await repo.markAssetDeleted(`${P}_old_c`)
    expect(await get(`photoDeliveries/${P}_old_c`)).toMatchObject({ recordedOn: 'deletion', draftId: b.draftId })
    expect((await get(`eventPhotoUsage/${b.draftId}`))!.delivery).toMatchObject({ origin: 'legacy', releasedDelivered: 1, anomalies: 0 })
  }, T)

  it('contradictory usage and delivery records ⇒ review', async () => {
    const a = await event('contra', 10)
    await upload(a.galleryId); await upload(a.galleryId)
    await put(`photoDeliveries/${P}_ghost`, { assetId: `${P}_ghost`, organizerUid: U, draftId: a.draftId, releasedAt: null })
    expect(await consumption(a.draftId)).toMatchObject({ status: 'contradictory' })
    await close(a.slug)
    expect((await mediaView(a.draftId)).refund).toMatchObject({ eligible: false, code: 'PHOTO_HISTORY_CONTRADICTORY' })
    // a genesis photo deleted without its delivery record is an anomaly
    const b = await event('anomaly', 10)
    const id = await upload(b.galleryId)
    await adminDb.doc(`photoDeliveries/${id}`).delete()
    await repo.markAssetDeleted(id)
    expect((await get(`eventPhotoUsage/${b.draftId}`))!.delivery).toMatchObject({ origin: 'genesis', anomalies: 1 })
    expect(await consumption(b.draftId)).toMatchObject({ status: 'contradictory' })
  }, T)

  it('the read-only assessment is idempotent and writes nothing; nothing is restored or refunded', async () => {
    const { draftId, galleryId } = await event('assess', 10)
    const ids = [await upload(galleryId), await upload(galleryId)]
    await repo.markAssetDeleted(ids[0])
    const before = await adminDb.doc(`eventPhotoUsage/${draftId}`).get()
    const ledgerBefore = await get(`eventServiceAllowances/${draftId}`)
    const x = await ledger.assessPhotoDeliveryHistory(U, draftId)
    const y = await ledger.assessPhotoDeliveryHistory(U, draftId)
    expect(x).toEqual(y)
    expect(x).toMatchObject({
      origin: 'genesis', held: 1, assets: { pending: 0, ready: 1, deleted: 1 }, deliveryRecords: { total: 2, released: 1 },
      deletedWithoutRecord: 0, requiresSuperAdminReview: false, consumption: { status: 'verified', consumed: 2 },
    })
    const after = await adminDb.doc(`eventPhotoUsage/${draftId}`).get()
    expect(after.updateTime!.isEqual(before.updateTime!)).toBe(true)
    expect(await get(`eventServiceAllowances/${draftId}`)).toEqual(ledgerBefore)
    expect((await adminDb.collection('walletServiceRequests').where('sourceDraftId', '==', draftId).get()).size).toBe(0)
    expect(h.refunds).toHaveLength(0)
    // legacy evidence is reported, not repaired
    await put(`mediaAssets/${P}_old_x`, { assetId: `${P}_old_x`, organizerUid: U, eventId: draftId, galleryId, status: 'deleted', renditions: {} })
    expect(await ledger.assessPhotoDeliveryHistory(U, draftId)).toMatchObject({ deletedWithoutRecord: 1, requiresSuperAdminReview: false })
    expect((await gate.readEventPhotoCapacity(U, draftId)).used).toBe(1)
  }, T)

  // ═══ 5 · the licence refund ═════════════════════════════════════════════════════════════════════
  async function licensed(name: string, media: number) {
    const e = await event(name)
    const orderId = `lic_${e.draftId}`, paymentId = `pay_${P}_${name}`
    await put(`events/${e.slug}`, {
      slug: e.slug, uid: U, draftId: e.draftId, lifecycleStatus: 'published', totalCapacity: 250, capacityPlan: 'custom',
      eventDetails: { info: { name }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02', startTime: '09:00', endTime: '18:00', timezone: 'Asia/Kolkata' } },
      pricing: { eventType: 'paid', passes: [] }, accessControl: { type: 'public', confirmationMode: 'auto' },
    })
    await put(`registrationCounters/${e.slug}`, { eventSlug: e.slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 3 })
    await put(`eventLicenses/${e.slug}`, { eventId: e.slug, organizerUid: U, orderId, commercialModel: 'capacity', capacity: 250, tier: 'free', version: 2, status: 'active' })
    await put(`licenseOrders/${orderId}`, {
      orderId, eventId: e.draftId, organizerUid: U, status: 'paid', amountPaise: 17_700, razorpayPaymentId: paymentId,
      purpose: 'purchase', commercialModel: 'capacity',
      serviceItems: [{ service: 'media', quantity: media, unitPricePaise: 100, basePaise: media * 100, gstRatePercent: 18, gstPaise: media * 18, totalPaise: media * 118, onExhausted: 'block' }],
      capacityChange: { operation: 'activation', capacity: 250, previousCapacity: null, freeCapacity: 100, chargeableCapacity: 0, totalPaise: 17_700 },
    })
    await adminDb.doc(`eventServiceAllowances/${e.draftId}`).set({ draftId: e.draftId, organizerUid: U, appliedOrders: { [orderId]: true }, media: { purchased: media, consumed: 0, onExhausted: 'block' } })
    return { ...e, orderId, paymentId }
  }
  const refund = (slug: string) => svc.applyLicenseAction(slug, { action: 'refund', reason: 'test reason' } as never, SUPER, { actorRole: 'super_admin' })

  it('licence refund: delivered-then-deleted photos are used — the full refund needs review, no money moves', async () => {
    const e = await licensed('licdel', 5)
    const ids = [await upload(e.galleryId), await upload(e.galleryId)]
    for (const id of ids) await repo.markAssetDeleted(id)                 // nothing stored any more
    await expect(refund(e.slug)).rejects.toMatchObject({
      status: 409, details: { code: 'REFUND_REVIEW_REQUIRED', refundAssessment: { conflicts: [{ code: 'SERVICE_UNITS_CONSUMED' }], services: [{ service: 'media', retirable: 3, consumed: 2 }] } },
    })
    expect(h.refunds).toHaveLength(0)
    expect((await get(`eventServiceAllowances/${e.draftId}`))!.media).toMatchObject({ purchased: 5 })
  }, T)

  it('licence refund racing deliveries: in-flight units are never refunded, whichever commits first', async () => {
    const e = await licensed('licrace', 5)
    const ps = [await prep(e.galleryId), await prep(e.galleryId)]
    const [r, ...cs] = await Promise.allSettled([refund(e.slug), ...ps.map(p => complete(post(completeBody(p, e.galleryId))).then(json))])
    expect(r.status).toBe('rejected')
    expect((r as PromiseRejectedResult).reason).toMatchObject({ status: 409, details: { code: 'REFUND_REVIEW_REQUIRED' } })
    expect(cs.every(c => c.status === 'fulfilled')).toBe(true)
    expect(h.refunds).toHaveLength(0)
    expect(await consumption(e.draftId)).toMatchObject({ status: 'verified', consumed: 2 })
  }, T)

  it('licence refund with unknown photo history ⇒ PHOTO_HISTORY_UNVERIFIED review; with none at all ⇒ proceeds', async () => {
    const legacy = await licensed('liclegacy', 5)
    await adminDb.doc(`eventPhotoUsage/${legacy.draftId}`).set({ draftId: legacy.draftId, organizerUid: U, held: 0, writes: 4 })
    await expect(refund(legacy.slug)).rejects.toMatchObject({ status: 409, details: { code: 'REFUND_REVIEW_REQUIRED' } })
    const lic = (await get(`eventLicenses/${legacy.slug}`))!
    expect(lic.refundReview.conflicts).toEqual(['PHOTO_HISTORY_UNVERIFIED'])
    expect(h.refunds).toHaveLength(0)
    // an event that never had a photo: the history is complete (nothing delivered) — the refund runs
    const clean = await licensed('licclean', 5)
    const res = await refund(clean.slug)
    expect(res.refund).toMatchObject({ gatewayRefunded: true, servicesRetired: { media: 5 } })
    expect(h.refunds).toEqual([{ paymentId: clean.paymentId, amount: 17_700 }])
  }, T)
})
