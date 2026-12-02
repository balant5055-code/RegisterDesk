// RD-PASS-ACCESS G-5 — the organizer's Private-pass link email, on REAL Firestore (emulator).
//
// Real: syncPrivatePassLinkNotices (ledger transaction + outbox staging), the REAL registration gate it uses
// for eligibility, the durable outbox (stage, lease, retry, settle) and its organizer recipient resolution
// (users/{uid}). Stubbed: the email transport (scripted — nothing leaves the machine) and Next's after().

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `ppl${process.pid}`
const ORG = `${P}-org`
const ORG_EMAIL = `organizer.${P}@example.test`

const h = vi.hoisted(() => ({
  emails: [] as Array<{ to: string; subject: string; html: string }>,
  failSends: 0,
}))

vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (_type: string, p: { to: string; subject: string; html: string }) => {
        if (h.failSends > 0) { h.failSends--; return { success: false, error: 'SES 454 temporary failure' } }
        h.emails.push({ to: p.to, subject: p.subject, html: p.html })
        return { success: true, messageId: `m_${h.emails.length}` }
      },
    },
  }
})
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureError: () => undefined, flushMonitoring: async () => undefined }))

type Pass = Record<string, unknown>
const pass = (id: string, over: Pass = {}): Pass => ({
  id, name: `Pass ${id}`, type: 'paid', price: 500, unlimited: false, quantity: 100, status: 'active', visibility: 'public', ...over,
})

describeEmu('G-5 · Private-pass link email (real Firestore, real gate, real outbox)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let ppl: typeof import('@/lib/notifications/privatePassLink')
  let outbox: typeof import('@/lib/notifications/outbox')
  const slugs: string[] = []
  let n = 0

  async function seed(passes: Pass[], over: Record<string, unknown> = {}) {
    const slug = `${P}-${++n}`
    slugs.push(slug)
    await db.doc(`events/${slug}`).set({
      uid: ORG, draftId: `${slug}-d`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 500,
      pricing: { eventType: 'paid', feeModel: 'organizer_absorbs', passes },
      eventDetails: { info: { name: `Synthetic Summit ${n}` }, schedule: { startDate: '2099-12-30', endDate: '2099-12-31', timezone: 'Asia/Kolkata' } },
      registrationForm: { sections: [] }, accessControl: { type: 'open' },
      ...over,
    })
    return slug
  }
  const setPasses = (slug: string, passes: Pass[]) => db.doc(`events/${slug}`).update({ 'pricing.passes': passes })
  const outboxFor = async (slug: string) =>
    (await db.collection('notificationOutbox').get()).docs.filter(d => d.id.startsWith(`ppl_${slug}_`))
  const deliverAll = async (slug: string) => { for (const d of await outboxFor(slug)) await outbox.deliverOutboxMessage(d.id) }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ppl = await import('@/lib/notifications/privatePassLink')
    outbox = await import('@/lib/notifications/outbox')
    await db.doc(`users/${ORG}`).set({ email: ORG_EMAIL, name: 'Synthetic Organizer' })
  }, T)

  beforeEach(() => { h.emails.length = 0; h.failSends = 0 })

  afterAll(async () => {
    for (const slug of slugs) {
      for (const d of await outboxFor(slug)) {
        await d.ref.delete().catch(() => null)
        await db.doc(`users/${ORG}/notifications/${d.id}`).delete().catch(() => null)
      }
      for (const l of (await db.collection(ppl.PRIVATE_PASS_LINK_LEDGER).where('slug', '==', slug).get()).docs) await l.ref.delete()
      await db.recursiveDelete(db.doc(`events/${slug}`)).catch(() => null)
    }
    await db.recursiveDelete(db.doc(`users/${ORG}`)).catch(() => null)
  }, T)

  it('publish: ONE email per eligible Private pass, to the organizer, with the canonical link — public / invite passes get none', async () => {
    const slug = await seed([pass('pub'), pass('pass_scozan73', { name: 'Partner Pass', visibility: 'private' }), pass('vip', { visibility: 'invite_only', inviteCode: 'VIPGUEST26' })])
    const r = await ppl.syncPrivatePassLinkNotices(slug)
    expect(r.queued).toEqual([ppl.privatePassOutboxId(slug, 'pass_scozan73', 1)])
    await deliverAll(slug)
    expect(h.emails).toHaveLength(1)
    const [e] = h.emails
    expect(e.to).toBe(ORG_EMAIL)
    expect(e.subject).toContain('Partner Pass')
    expect(e.subject).toContain(`Synthetic Summit ${n}`)
    expect(e.html).toContain(`/events/${slug}/register?passId=pass_scozan73`)
    expect(e.html).toMatch(/not listed on your public event page/)
    // the in-app copy lands in the ORGANIZER's own inbox only
    const inbox = await db.doc(`users/${ORG}/notifications/${r.queued[0]}`).get()
    expect(inbox.exists).toBe(true)
  }, T)

  it('duplicate publication / duplicate invocation sends nothing new', async () => {
    const slug = await seed([pass('p1', { visibility: 'private' })])
    expect((await ppl.syncPrivatePassLinkNotices(slug)).queued).toHaveLength(1)
    expect((await ppl.syncPrivatePassLinkNotices(slug)).queued).toHaveLength(0)
    expect((await ppl.syncPrivatePassLinkNotices(slug)).queued).toHaveLength(0)
    await deliverAll(slug); await deliverAll(slug)
    expect(h.emails).toHaveLength(1)
    expect(await outboxFor(slug)).toHaveLength(1)
  }, T)

  it('concurrent executions stage exactly one message', async () => {
    const slug = await seed([pass('p1', { visibility: 'private' })])
    const rs = await Promise.all(Array.from({ length: 6 }, () => ppl.syncPrivatePassLinkNotices(slug)))
    expect(rs.flatMap(r => r.queued)).toHaveLength(1)
    expect(await outboxFor(slug)).toHaveLength(1)
  }, T)

  it('ineligible passes and events send nothing', async () => {
    const past = '2020-01-01'
    const slug = await seed([
      pass('off', { visibility: 'private', status: 'inactive' }),
      pass('ended', { visibility: 'private', salesEndDate: past }),
      pass('noname', { visibility: 'private', name: '  ' }),
    ])
    expect((await ppl.syncPrivatePassLinkNotices(slug)).queued).toEqual([])
    const closed = await seed([pass('p1', { visibility: 'private' })], { lifecycleStatus: 'registration_closed' })
    expect((await ppl.syncPrivatePassLinkNotices(closed)).queued).toEqual([])
    const review = await seed([pass('p1', { visibility: 'private' })], { lifecycleStatus: 'pending_review' })
    expect((await ppl.syncPrivatePassLinkNotices(review)).queued).toEqual([])
    const taken = await seed([pass('p1', { visibility: 'private' })], { moderationStatus: 'taken_down' })
    expect((await ppl.syncPrivatePassLinkNotices(taken)).queued).toEqual([])
    const sold = await seed([pass('p1', { visibility: 'private', quantity: 1 })])
    await db.doc(`registrationCounters/${sold}`).set({ totalCount: 1, passCounts: { p1: 1 } })
    expect((await ppl.syncPrivatePassLinkNotices(sold)).queued).toEqual([])
    await db.doc(`registrationCounters/${sold}`).delete()
  }, T)

  it('a pass whose sales open later is emailed with the opening date (never "open now")', async () => {
    const slug = await seed([pass('later', { visibility: 'private', salesStartDate: '2099-06-01' })])
    const r = await ppl.syncPrivatePassLinkNotices(slug)
    expect(r.queued).toHaveLength(1)
    await deliverAll(slug)
    expect(h.emails[0].html).toContain('2099-06-01')
    expect(h.emails[0].html).toMatch(/opens on 2099-06-01/)
  }, T)

  it('a pass newly made Private on a live event emails THAT pass only', async () => {
    const slug = await seed([pass('a', { visibility: 'private' }), pass('b')])
    expect((await ppl.syncPrivatePassLinkNotices(slug)).queued).toEqual([ppl.privatePassOutboxId(slug, 'a', 1)])
    await setPasses(slug, [pass('a', { visibility: 'private' }), pass('b', { visibility: 'private' })])
    expect((await ppl.syncPrivatePassLinkNotices(slug)).queued).toEqual([ppl.privatePassOutboxId(slug, 'b', 1)])
    await deliverAll(slug)
    expect(h.emails).toHaveLength(2)
  }, T)

  it('Private → Public → Private is a new activation (episode 2); close + reopen of the event is not', async () => {
    const slug = await seed([pass('a', { visibility: 'private' })])
    await ppl.syncPrivatePassLinkNotices(slug)
    await setPasses(slug, [pass('a', { visibility: 'public' })])
    expect(await ppl.syncPrivatePassLinkNotices(slug)).toMatchObject({ queued: [], reset: 1 })
    await setPasses(slug, [pass('a', { visibility: 'private' })])
    expect((await ppl.syncPrivatePassLinkNotices(slug)).queued).toEqual([ppl.privatePassOutboxId(slug, 'a', 2)])
    // event closed, synced, reopened, synced → nothing new
    await db.doc(`events/${slug}`).update({ lifecycleStatus: 'registration_closed' })
    expect((await ppl.syncPrivatePassLinkNotices(slug)).queued).toEqual([])
    await db.doc(`events/${slug}`).update({ lifecycleStatus: 'published' })
    expect((await ppl.syncPrivatePassLinkNotices(slug)).queued).toEqual([])
  }, T)

  it('SES failure: retried by the outbox, delivered once, never duplicated after success', async () => {
    const slug = await seed([pass('p1', { visibility: 'private' })])
    const [id] = (await ppl.syncPrivatePassLinkNotices(slug)).queued
    h.failSends = 1
    expect(await outbox.deliverOutboxMessage(id)).toBe('retry')
    const after1 = (await db.doc(`notificationOutbox/${id}`).get()).data()!
    expect(after1.status).not.toBe('sent')
    expect(String(after1.lastError ?? '')).toMatch(/temporary failure/)
    expect(h.emails).toHaveLength(0)
    // the next drain (forced due now) delivers it
    await db.doc(`notificationOutbox/${id}`).update({ nextAttemptAt: new Date(0) })
    expect(await outbox.deliverOutboxMessage(id)).toBe('sent')
    expect(h.emails).toHaveLength(1)
    // any further drain / sync does not send again
    expect(['done', 'missing']).toContain(await outbox.deliverOutboxMessage(id))
    expect((await ppl.syncPrivatePassLinkNotices(slug)).queued).toEqual([])
    expect(h.emails).toHaveLength(1)
  }, T)

  it('no attendee is ever emailed, and the link stays out of the public page data', async () => {
    const slug = await seed([pass('pub'), pass('secret_pass', { visibility: 'private', name: 'Hidden Partner' })])
    await db.collection('registrations').doc(`${slug}-r1`).set({ eventSlug: slug, organizerUid: ORG, attendee: { email: `attendee.${P}@example.test` }, status: 'confirmed', passId: 'pub' })
    await ppl.syncPrivatePassLinkNotices(slug)
    await deliverAll(slug)
    expect(h.emails.map(e => e.to)).toEqual([ORG_EMAIL])
    const { loadEventPageData, buildEventPageProps } = await import('@/lib/events/eventPageProps')
    const ev = (await db.doc(`events/${slug}`).get()).data() as never
    const built = buildEventPageProps(slug, ev, await loadEventPageData(slug, ev))
    const json = JSON.stringify(built)
    expect(json).not.toContain('secret_pass')
    expect(json).not.toContain('Hidden Partner')
    expect(built.props.hiddenPasses).toEqual({ linkOnly: true, inviteOnly: false })
    await db.doc(`registrations/${slug}-r1`).delete()
  }, T)
})
