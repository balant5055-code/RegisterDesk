// RD-E360-P2 · Event 360 Operations + Business on REAL Firestore (emulator).
//
//   GET /api/admin/events/[slug]/services   allowances (event Wallet figures), galleries, usage history, orders,
//                                           service requests — scoped to the event's own owner
//   GET /api/admin/events/[slug]/refunds    refund-request counts by status, failed / held refund records, one page
//
//   • permissions: not a Super Admin ⇒ 403; malformed id ⇒ 400; unknown ⇒ 404
//   • isolation: another organizer's ledger / galleries / requests under the SAME draft id never appear, and a
//     refund-request cursor from another event is not followed
//   • bounded reads + paging: usage history pages through rows written at ONE instant without loss or repeats
//   • privacy: refund rows carry no attendee name, email, payment or order id
//   • read-only: no document changes

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const SUPER = `e360s-super-${P}`

const h = vi.hoisted(() => ({ admin: '' as string }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => (h.admin === SUPER ? h.admin : null),
  legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.admin === SUPER ? h.admin : null),
}))

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

describeEmu('RD-E360-P2 · Event 360 services + refunds on the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let servicesGET: typeof import('@/app/api/admin/events/[slug]/services/route').GET
  let refundsGET: typeof import('@/app/api/admin/events/[slug]/refunds/route').GET
  const paths = new Set<string>()
  const put = async (path: string, data: Record<string, unknown>) => { paths.add(path); await adminDb.doc(path).set(data) }

  const call = async (route: 'services' | 'refunds', slug: string, qs = '', admin = SUPER) => {
    h.admin = admin
    const fn = route === 'services' ? servicesGET : refundsGET
    const r = await fn(new NextRequest(`http://x/api/admin/events/${encodeURIComponent(slug)}/${route}${qs}`, { headers: { authorization: 'Bearer t' } }), { params: Promise.resolve({ slug }) } as never)
    return { status: r.status, body: await r.json() as Json }
  }

  const ids = (k: string) => ({ uid: `e360s-org-${k}-${P}`, d: `e360s-d-${k}-${P}`, slug: `e360s-ev-${k}-${P}` })

  async function event(k: string, o: { draftId?: string; ledgerOwner?: string } = {}) {
    const { uid, slug } = ids(k)
    const d = o.draftId ?? ids(k).d
    await put(`events/${slug}`, { slug, uid, draftId: d, lifecycleStatus: 'published', eventDetails: { info: { name: `E360S ${k}` } } })
    await put(`eventLicenses/${slug}`, { eventId: slug, organizerUid: uid, commercialModel: 'capacity', capacity: 300, tier: 'free', version: 2, status: 'active' })
    await put(`registrationCounters/${slug}`, { eventSlug: slug, totalCount: 12, passCounts: {}, statsVersion: 2 })
    await put(`eventServiceAllowances/${d}`, {
      draftId: d, organizerUid: o.ledgerOwner ?? uid,
      whatsapp: { purchased: 100, consumed: 30, carriedIn: 20, carriedOut: 5, refunded: 10, onExhausted: 'block' },
      certificates: { purchased: 50, consumed: 50, onExhausted: 'block' },
      print_badges: { purchased: 40, consumed: 4, onExhausted: 'block' },
    })
    return { uid, d, slug }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ GET: servicesGET } = await import('@/app/api/admin/events/[slug]/services/route'))
    ;({ GET: refundsGET } = await import('@/app/api/admin/events/[slug]/refunds/route'))
  }, T)
  afterAll(async () => { for (const p of paths) await adminDb.doc(p).delete().catch(() => null) }, T)

  it('permissions: 403 for a non-Super-Admin, 400 for a malformed id, 404 for an unknown event — both routes', async () => {
    const e = await event('perm')
    for (const r of ['services', 'refunds'] as const) {
      expect((await call(r, e.slug, '', 'organizer')).status).toBe(403)
      expect((await call(r, 'bad/slug')).status).toBe(400)
      expect((await call(r, `e360s-missing-${P}`)).status).toBe(404)
    }
  }, T)

  it('allowances, galleries, requests: the event owner’s figures only', async () => {
    const e = await event('main')
    const other = `e360s-intruder-${P}`
    // Galleries: two of the owner's, one of another organizer under the SAME draft id.
    await put(`mediaGalleries/g1-${P}`, { galleryId: `g1-${P}`, organizerUid: e.uid, eventId: e.d, name: 'Start', assetCount: 120, albumCount: 2, bytesStored: 3_000_000, createdAt: FS.Timestamp.fromMillis(1) })
    await put(`mediaGalleries/g2-${P}`, { galleryId: `g2-${P}`, organizerUid: e.uid, eventId: e.d, name: 'Finish', assetCount: 30, albumCount: 1, bytesStored: 1_000_000, createdAt: FS.Timestamp.fromMillis(2) })
    await put(`mediaGalleries/gx-${P}`, { galleryId: `gx-${P}`, organizerUid: other, eventId: e.d, name: 'NOT THIS EVENT', assetCount: 999, albumCount: 9, bytesStored: 9e9, createdAt: FS.Timestamp.fromMillis(3) })
    // Service requests: one of the owner's, one of another organizer naming the same draft id.
    await put(`walletServiceRequests/r1-${P}`, { organizerUid: e.uid, sourceDraftId: e.d, kind: 'refund', service: 'whatsapp', quantity: 5, status: 'requested', createdAt: FS.Timestamp.now() })
    await put(`walletServiceRequests/rx-${P}`, { organizerUid: other, sourceDraftId: e.d, kind: 'refund', service: 'whatsapp', quantity: 77, status: 'requested', createdAt: FS.Timestamp.now() })

    const { status, body } = await call('services', e.slug)
    expect(status).toBe(200)
    // purchased 100 + carried in 20 − used 30 − carried out 5 − refunded 10 = 75
    expect(body.allowances.whatsapp).toMatchObject({ purchased: 100, carriedIn: 20, carriedOut: 5, consumed: 30, refunded: 10, available: 75, balanced: true })
    expect(body.allowances.certificates).toMatchObject({ purchased: 50, consumed: 50, available: 0 })
    expect(body.allowances.print_badges).toMatchObject({ source: 'ledger', purchased: 40, consumed: 4, available: 36 })
    // No organizer draft is seeded, so the event Wallet's figures are unavailable: the raw ledger answers, and a
    // service with no ledger line (media here) is 'none' — never a fabricated zero balance.
    expect(body.allowances.whatsapp.source).toBe('ledger')
    expect(body.allowances.media).toMatchObject({ source: 'none', purchased: 0 })

    expect(body.media.ok).toBe(true)
    expect(body.media.summary.totals).toEqual({ galleries: 2, albums: 3, photos: 150, bytesStored: 4_000_000 })
    expect(JSON.stringify(body.media)).not.toContain('NOT THIS EVENT')

    expect(body.detail.requests.map((r: Json) => r.quantity)).toEqual([5])
    expect(body.detail.requestsTruncated).toBe(false)
  }, T)

  it('a ledger owned by another organizer is never counted, nor its usage listed', async () => {
    const e = await event('foreign', { ledgerOwner: `e360s-someone-${P}` })
    await put(`eventServiceAllowances/${e.d}/usage/u1`, { service: 'whatsapp', quantity: 1, source: 'x', createdAt: FS.Timestamp.now() })
    const { body } = await call('services', e.slug)
    for (const k of ['whatsapp', 'certificates', 'print_badges']) expect(body.allowances[k].source).not.toBe('ledger')
    expect(body.allowances.print_badges.source).toBe('none')
    expect(body.usage.page.rows).toEqual([])
    const page = await call('services', e.slug, '?view=usage')
    expect(page.body.rows).toEqual([])
  }, T)

  it('usage history: newest first, pages through rows sharing one instant without loss or repeats, no unit keys', async () => {
    const e = await event('usage')
    const base = Date.UTC(2026, 0, 1)
    // 25 rows; eight of them (#10–#17) written at ONE instant, straddling the 20-row page boundary.
    for (let i = 0; i < 25; i++) {
      const at = i >= 10 && i <= 17 ? base + 10_000 : base + i * 1000
      await put(`eventServiceAllowances/${e.d}/usage/reg_secret_${i}`, { service: i % 2 ? 'whatsapp' : 'certificates', quantity: 1, source: `src-${i}`, createdAt: FS.Timestamp.fromMillis(at) })
    }
    const first = (await call('services', e.slug)).body.usage.page
    expect(first.rows).toHaveLength(20)
    const seen = first.rows.map((r: Json) => r.source)
    let cursor = first.nextCursor as string | null
    let guard = 0
    while (cursor && guard++ < 5) {
      const next = (await call('services', e.slug, `?view=usage&cursor=${encodeURIComponent(cursor)}`)).body
      seen.push(...next.rows.map((r: Json) => r.source))
      cursor = next.nextCursor
    }
    expect(seen).toHaveLength(25)
    expect(new Set(seen).size).toBe(25)
    expect(JSON.stringify(first)).not.toContain('reg_secret')
    expect(first.nextCursor).not.toContain('reg_secret')
    // A forged cursor is ignored (the first page is served), never an error or an unbounded read.
    expect((await call('services', e.slug, '?view=usage&cursor=99999999999.0:9999')).body.rows).toHaveLength(20)
  }, T)

  it('refunds: counts by status, failed / held records, a page without personal data, and cursor isolation', async () => {
    const e = await event('refunds')
    const o = await event('refunds-other')
    const statuses = ['pending_review', 'pending_review', 'approved', 'processing', 'processed', 'processed', 'processed', 'rejected', 'failed', 'failed', 'processed', 'pending_review']
    for (const [i, s] of statuses.entries()) {
      await put(`organizerRefundRequests/rr-${i}-${P}`, {
        eventSlug: e.slug, organizerUid: e.uid, registrationId: `reg-${i}`, status: s, createdAtMs: 1_000 + i,
        attendeeName: 'Private Person', attendeeEmail: `private-${i}@example.com`, paymentId: `pay_${i}`, orderId: `order_${i}`,
        requestedPaise: 50_000, chargedPaise: 50_000, previouslyRefundedPaise: 0, refundType: 'full', reason: 'personal reason text',
      })
    }
    await put(`organizerRefundRequests/rr-other-${P}`, { eventSlug: o.slug, organizerUid: o.uid, registrationId: 'reg-o', status: 'failed', createdAtMs: 5_000, requestedPaise: 1, chargedPaise: 1, previouslyRefundedPaise: 0 })
    await put(`failedRefunds/fr1-${P}`, { eventSlug: e.slug, status: 'open' })
    await put(`failedRefunds/fr2-${P}`, { eventSlug: e.slug, status: 'pending' })
    await put(`failedRefunds/fr3-${P}`, { eventSlug: e.slug, status: 'review' })
    await put(`failedRefunds/fr4-${P}`, { eventSlug: e.slug, status: 'resolved' })
    await put(`failedRefunds/fr5-${P}`, { eventSlug: o.slug, status: 'open' })

    const { status, body } = await call('refunds', e.slug)
    expect(status).toBe(200)
    expect(body.summary).toEqual({ requests: 12, pending: 5, completed: 4, failed: 2, rejected: 1, openFailures: 3, closedFailures: 1 })
    expect(body.requests).toHaveLength(10)
    expect(body.requests[0].registrationId).toBe('reg-11')                 // newest first
    const text = JSON.stringify(body)
    for (const secret of ['Private Person', '@example.com', 'pay_', 'order_', 'personal reason text']) expect(text).not.toContain(secret)

    const next = (await call('refunds', e.slug, `?cursor=${body.nextCursor}`)).body
    expect(next.requests.map((r: Json) => r.registrationId)).toEqual(['reg-1', 'reg-0'])
    expect(next.nextCursor).toBeNull()
    // Another event's cursor is not followed: the first page is served instead.
    expect((await call('refunds', e.slug, `?cursor=rr-other-${P}`)).body.requests[0].registrationId).toBe('reg-11')
    // The other event never sees this one's figures.
    expect((await call('refunds', o.slug)).body.summary).toMatchObject({ requests: 1, failed: 1, openFailures: 1 })
  }, T)

  it('reading changes nothing', async () => {
    const e = await event('readonly')
    const before = JSON.stringify((await adminDb.doc(`eventServiceAllowances/${e.d}`).get()).data())
    await call('services', e.slug); await call('refunds', e.slug); await call('services', e.slug, '?view=usage')
    expect(JSON.stringify((await adminDb.doc(`eventServiceAllowances/${e.d}`).get()).data())).toBe(before)
  }, T)
})
