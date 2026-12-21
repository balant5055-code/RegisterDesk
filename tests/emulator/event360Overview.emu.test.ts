// RD-E360-P1 · GET /api/admin/events/[slug]/360 on REAL Firestore (emulator): the Overview's service
// allowances, effective features and health, read from the documents the live paths use.
//
//   • permissions: no Super Admin ⇒ 403; a malformed event id ⇒ 400 before any read; unknown ⇒ 404
//   • figures: the allowance ledger, the photo counts, the licence and the counters, exactly as stored
//   • isolation: an event whose draft id points at ANOTHER organizer's ledger counts none of it, and two
//     events never see each other's figures
//   • privacy: no registration document is read into the Overview — an attendee's details never appear
//
// Platform switches are the code defaults (nothing is stored in this emulator project's configuration).

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const SUPER = `e360-super-${P}`

const h = vi.hoisted(() => ({ admin: '' as string }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => (h.admin === SUPER ? h.admin : null),
  legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.admin === SUPER ? h.admin : null),
}))

type Body = {
  overview: {
    counters: Record<string, number | boolean | null>
    services: Array<{ key: string; state: string; allocated: number | null; consumed: number | null; remaining: number | null; usagePercent: number | null }>
    features: Array<{ key: string; state: string; reason: string }>
    health: Array<{ key: string; level: string; detail: string }>
  }
  error?: string
}

describeEmu('RD-E360-P1 · Event 360 Overview on the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let GET: typeof import('@/app/api/admin/events/[slug]/360/route').GET
  const paths = new Set<string>()
  const put = async (path: string, data: Record<string, unknown>) => { paths.add(path); await adminDb.doc(path).set(data) }

  const call = async (slug: string, admin = SUPER) => {
    h.admin = admin
    const r = await GET(new NextRequest(`http://x/api/admin/events/${encodeURIComponent(slug)}/360`, { headers: { authorization: 'Bearer t' } }), { params: Promise.resolve({ slug }) } as never)
    return { status: r.status, body: await r.json() as Body }
  }

  /** A published event with a licence, counters, an allowance ledger, photos and coupons. */
  async function seed(k: string, o: { ledgerOwner?: string; whatsapp?: [number, number]; photos?: number } = {}) {
    const uid = `e360-org-${k}-${P}`, d = `e360-d-${k}-${P}`, slug = `e360-ev-${k}-${P}`
    await put(`events/${slug}`, {
      slug, uid, draftId: d, lifecycleStatus: 'published', reviewStatus: 'approved',
      eventDetails: { info: { name: `E360 ${k}` }, organizer: { name: 'Acme Events' }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02', startTime: '09:00', timezone: 'Asia/Kolkata' } },
      pricing: { eventType: 'paid', whatsappEnabled: true },
      registrationForm: { sections: [], registrationRules: { waitlistEnabled: true, waitlistCapacity: 25 } },
    })
    await put(`users/${uid}`, { name: 'Acme Owner', organizationName: 'Acme' })
    await put(`registrationCounters/${slug}`, {
      eventSlug: slug, totalCount: 40, passCounts: {}, checkedInCount: 10, pendingCount: 2, cancelledCount: 3, rejectedCount: 1,
      reservedCount: 1, revenuePaise: 400_000, statsVersion: 2,
    })
    await put(`eventLicenses/${slug}`, { eventId: slug, organizerUid: uid, commercialModel: 'capacity', capacity: 100, tier: 'free', version: 2, status: 'active' })
    const [bought, used] = o.whatsapp ?? [200, 50]
    await put(`eventServiceAllowances/${d}`, {
      draftId: d, organizerUid: o.ledgerOwner ?? uid,
      whatsapp: { purchased: bought, consumed: used, onExhausted: 'block' },
      certificates: { purchased: 100, consumed: 0, onExhausted: 'block' },
      media: { purchased: 500, consumed: 0, onExhausted: 'block' },
    })
    for (let i = 0; i < (o.photos ?? 3); i++) await put(`mediaAssets/e360-${k}-${i}-${P}`, { organizerUid: uid, eventId: d, status: 'ready' })
    await put(`events/${slug}/coupons/c1`, { code: 'SAVE10' })
    await put(`events/${slug}/coupons/c2`, { code: 'SAVE20' })
    // An attendee — present in Firestore, never part of the Overview.
    await put(`registrations/e360-reg-${k}-${P}`, { eventSlug: slug, organizerUid: uid, status: 'confirmed', attendee: { name: 'Private Person', email: `private-${k}@example.com`, phone: '+919800000000' } })
    return { uid, d, slug }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ GET } = await import('@/app/api/admin/events/[slug]/360/route'))
  }, T)
  afterAll(async () => { for (const p of paths) await adminDb.doc(p).delete().catch(() => null) }, T)

  it('refuses a non-admin (403), a malformed id (400) and an unknown event (404)', async () => {
    const e = await seed('perm')
    expect((await call(e.slug, 'organizer')).status).toBe(403)
    expect((await call('bad/slug')).status).toBe(400)
    expect((await call('has space')).status).toBe(400)
    expect((await call(`e360-missing-${P}`)).status).toBe(404)
  }, T)

  it('services, features and health come from the stored documents', async () => {
    const e = await seed('main')
    const { status, body } = await call(e.slug)
    expect(status).toBe(200)
    const o = body.overview
    expect(o.counters).toMatchObject({ totalRegistrations: 40, pending: 2, cancelled: 3, rejected: 1, reserved: 1, checkedIn: 10, attendancePercent: 25, statsComplete: true })

    const svc = Object.fromEntries(o.services.map(s => [s.key, s]))
    expect(svc.registrations).toMatchObject({ state: 'available', allocated: 100, consumed: 40, remaining: 60, usagePercent: 40 })
    expect(svc.whatsapp).toMatchObject({ state: 'available', allocated: 200, consumed: 50, remaining: 150, usagePercent: 25 })
    expect(svc.certificates).toMatchObject({ state: 'available', allocated: 100, consumed: 0, remaining: 100 })
    expect(svc.media).toMatchObject({ state: 'available', allocated: 500, consumed: 3, remaining: 497 })

    const feat = Object.fromEntries(o.features.map(f => [f.key, f]))
    expect(feat.coupons).toMatchObject({ state: 'on', reason: expect.stringMatching(/2 coupon/) })                 // default coupons flag: on
    expect(feat.waitlist).toMatchObject({ state: 'on', reason: expect.stringMatching(/25/) })
    expect(feat.certificates.state).toBe('on')                                                                       // default certificates flag: on
    expect(feat.photoUploads.state).toBe('on')
    expect(feat.participantUploads.state).toBe('off')                                                                // no admin control ⇒ not allowed
    expect(feat.pdfBranding.state).toBe('not_available')                                                             // default brandedTickets: off
    expect(feat.whatsappQr.state).toBe('not_available')                                                              // default whatsappTicketQr: off

    expect(o.health.map(x => x.key)).toEqual(['registrations', 'payments', 'communications', 'tickets', 'attendance', 'certificates', 'media', 'license'])
    expect(o.health.find(x => x.key === 'registrations')).toMatchObject({ level: 'yellow', detail: '2 awaiting approval' })
    expect(o.health.find(x => x.key === 'attendance')).toMatchObject({ level: 'green', detail: '10 checked in (25%)' })
    expect(o.health.find(x => x.key === 'media')!.level).toBe('green')

    // Privacy: the attendee in registrations/ is not read into the Overview.
    const text = JSON.stringify(body)
    for (const secret of ['Private Person', 'private-main@example.com', '+919800000000']) expect(text).not.toContain(secret)
  }, T)

  it('a ledger owned by another organizer is never counted, and events never see each other’s figures', async () => {
    const a = await seed('iso-a', { whatsapp: [500, 400], photos: 2 })
    const b = await seed('iso-b', { ledgerOwner: 'someone-else', photos: 0 })
    const A = (await call(a.slug)).body.overview
    const B = (await call(b.slug)).body.overview
    const svcB = Object.fromEntries(B.services.map(s => [s.key, s]))
    for (const k of ['whatsapp', 'certificates', 'media']) expect(svcB[k]).toMatchObject({ state: 'unavailable', allocated: null, consumed: null })
    expect(B.features.find(f => f.key === 'certificates')).toMatchObject({ state: 'not_available', reason: expect.stringMatching(/another organizer/) })
    expect(A.services.find(s => s.key === 'whatsapp')).toMatchObject({ allocated: 500, consumed: 400, remaining: 100 })
    expect(A.services.find(s => s.key === 'media')).toMatchObject({ consumed: 2 })
  }, T)

  it('a used-up WhatsApp allowance shows as exhausted, and the platform blocker is reported first', async () => {
    const e = await seed('full', { whatsapp: [10, 10] })
    const o = (await call(e.slug)).body.overview
    expect(o.services.find(s => s.key === 'whatsapp')).toMatchObject({ state: 'exhausted', remaining: 0, usagePercent: 100 })
    // WhatsApp is not connected in the emulator profile, so the platform — not capacity — is the first blocker.
    expect(o.features.find(f => f.key === 'whatsappNotifications')!.state).toBe('not_available')
  }, T)
})
