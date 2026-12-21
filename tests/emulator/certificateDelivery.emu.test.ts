// CERT-P4 — confirmed certificate delivery, end to end on the Firestore emulator: the REAL delivery, records, process
// and cancel routes, the delivery job, the email and WhatsApp senders, their claims, the message allowance and the
// webhook updates. The email service and Meta are STUBBED: nothing leaves the machine.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { withWaOptIn } from '../helpers/whatsappConsentFixture'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 180_000
const P = `cdl${process.pid}`
const UID = `${P}-org`
const ACTOR = `${P}-staff`

const h = vi.hoisted(() => ({
  mail: [] as string[], wa: [] as { to: string; callbackData?: string }[], seq: 0, moderated: false,
  mailResult: (() => ({ success: true })) as (to: string) => { success: boolean; error?: string; deliveryUnknown?: boolean; messageId?: string },
  waResult: (() => ({})) as (to: string) => Record<string, unknown>,
}))

vi.mock('@/lib/communications/resolveCommunicationConfig', async orig => {
  const real = await orig<typeof import('@/lib/communications/resolveCommunicationConfig')>()
  return { ...real, getCommunicationConfig: async () => { const c = await real.getCommunicationConfig(); return { ...c, email: { ...c.email, enabled: true }, whatsapp: { ...c.whatsapp, enabled: true } } } }
})
vi.mock('@/lib/whatsapp', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp')>()),
  isMetaConfigured: () => true,
  getMetaProvider: async () => ({ sendTemplate: async (m: { to: string; callbackData?: string }) => { h.wa.push(m); return { success: true, messageId: `wamid.${P}.${++h.seq}`, ...h.waResult(m.to) } } }),
}))
vi.mock('@/lib/notifications', async orig => ({
  ...(await orig<typeof import('@/lib/notifications')>()),
  notificationEngine: { isAvailable: () => true, send: async (_t: unknown, p: { to: string }) => { h.mail.push(p.to); return { messageId: `ses-${P}-${++h.seq}`, ...h.mailResult(p.to) } } },
}))
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: UID, callerUid: ACTOR, role: 'admin', permissions: ['certificates'], isOwner: false, eventIds: [], isStaffCredential: false }),
}))
vi.mock('@/lib/admin/organizerStatus', async orig => ({ ...(await orig<typeof import('@/lib/admin/organizerStatus')>()), isModerated: async () => h.moderated }))
vi.mock('@/lib/rateLimit/policies', async orig => ({ ...(await orig<typeof import('@/lib/rateLimit/policies')>()), rateLimitedResponse: () => null }))

type Body = Record<string, unknown>
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>
type Plan = { selected: number; eligible: number; notValid: number; ineligible: number; messages: number; email: Body & { toSend: number }; whatsapp: Body & { toSend: number } }

describeEmu('CERT-P4 · confirmed certificate delivery (real Firestore, stubbed providers)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let delivery: { GET: Handler; POST: Handler }
  let processRoute: Handler, cancelRoute: Handler, records: Handler, download: Handler
  let emailEvent: typeof import('@/lib/certificates/emailEvents').applyCertificateEmailEvent
  let waWebhook: typeof import('@/lib/whatsapp/acceptanceRecovery').reconcileWhatsAppAcceptance
  let processChunk: typeof import('@/lib/certificates/emailJobs').processEmailJobChunk
  const trees = new Set<string>()
  let n = 0

  const req = (body?: unknown, query = '', auth = true) => new NextRequest(`http://localhost/x${query}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(auth ? { authorization: 'Bearer t' } : {}), 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const call = async (handler: Handler, params: Record<string, string>, body?: unknown, query = '') => {
    const res = await handler(req(body, query), { params: Promise.resolve(params) })
    return { status: res.status, body: await res.json() as Body }
  }

  /** An event with `people` registrations, each with one issued certificate. */
  async function event(people: { phone?: string | null; email?: string; status?: string; paymentStatus?: string; revoked?: boolean }[], o: { wa?: number; whatsappEnabled?: boolean } = {}) {
    const k = ++n, d = `${P}-d${k}`, slug = `${P}-ev${k}`
    const shared = { eventDetails: { info: { name: 'Delivery Run' }, seo: { urlSlug: slug } }, pricing: { whatsappEnabled: o.whatsappEnabled ?? true }, lifecycleStatus: 'published', status: 'published' }
    for (const t of [`events/${slug}`, `users/${UID}/eventDrafts/${d}`, `eventServiceAllowances/${d}`, `certificateSettings/${d}`, `certificateDeliveryLocks/${d}`]) trees.add(t)
    await db.doc(`events/${slug}`).set({ uid: UID, draftId: d, slug, ...shared })
    await db.doc(`users/${UID}/eventDrafts/${d}`).set({ id: d, uid: UID, publishedAt: new Date(), publishedSlug: slug, ...shared })
    await db.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, whatsapp: { purchased: o.wa ?? 50, consumed: 0, onExhausted: 'block' }, certificates: { purchased: 50, consumed: people.length, onExhausted: 'block' } })
    const certs: string[] = [], regs: string[] = []
    for (const [i, p] of people.entries()) {
      const r = `${P}-r${k}-${i}`, c = `CERT-${P}-${k}-${String(i).padStart(3, '0')}`
      regs.push(r); certs.push(c)
      trees.add(`registrations/${r}`); trees.add(`certificates/${c}`)
      await db.doc(`registrations/${r}`).set(withWaOptIn({
        id: r, organizerUid: UID, eventSlug: slug, eventName: 'Delivery Run', status: p.status ?? 'confirmed', paymentStatus: p.paymentStatus ?? 'paid', checkedIn: true, ticketCode: `T${k}${i}`,
        attendee: { name: `Person ${i}`, email: p.email ?? `p${k}-${i}@rd.test`, ...(p.phone === null ? {} : { phone: p.phone ?? `+9197${String(k * 100 + i).padStart(8, '0')}` }) },
      }))
      await db.doc(`certificates/${c}`).set({
        certificateId: c, eventId: d, eventSlug: slug, eventName: 'Delivery Run', organizerUid: UID, registrationId: r, memberId: null,
        attendeeName: `Person ${i}`, attendeeEmail: p.email ?? `p${k}-${i}@rd.test`, certificateType: 'participation', status: p.revoked ? 'revoked' : 'generated',
        verificationToken: 'a'.repeat(64), fileKey: `events/${slug}/certificates/${c}.pdf`, generatedAt: Timestamp.fromMillis(Date.now() - (100 - i) * 1000),
        emailStatus: null, whatsappStatus: null, data: { ticketCode: `T${k}${i}` }, downloadCount: 0, schemaVersion: 1,
      })
    }
    return { d, slug, certs, regs }
  }
  const all = (channels = { email: true, whatsapp: true }, extra: Body = {}) => ({ scope: { kind: 'all' }, channels, ...extra })
  const review = async (d: string, body: Body = all()) => {
    const r = await call(delivery.POST, { eventId: d }, body)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    return r.body.plan as Plan
  }
  let keyN = 0
  const confirm = async (d: string, body: Body = all(), key = `${P}-key-${++keyN}-padding`) => {
    const plan = await review(d, body)
    return call(delivery.POST, { eventId: d }, { ...body, confirm: { email: plan.email.toSend, whatsapp: plan.whatsapp.toSend }, requestKey: key })
  }
  const run = async (d: string, jobId: string) => {
    for (let i = 0; i < 30; i++) {
      const r = await call(processRoute, { eventId: d, jobId }, {})
      if ((r.body.result as { done?: boolean }).done) return r.body.job as Body & { results: Record<string, number>; status: string }
    }
    throw new Error('delivery did not finish')
  }
  const deliver = async (d: string, body: Body = all()) => {
    const r = await confirm(d, body)
    expect(r.status, JSON.stringify(r.body)).toBe(202)
    return run(d, (r.body.job as { jobId: string }).jobId)
  }
  const cert = async (id: string) => (await db.doc(`certificates/${id}`).get()).data() as Body
  const used = async (d: string) => { const a = (await db.doc(`eventServiceAllowances/${d}`).get()).data()!; return { whatsapp: a.whatsapp.consumed as number, certificates: a.certificates.consumed as number } }
  const jobsOf = async (d: string) => (await db.collection('certificateEmailJobs').where('eventId', '==', d).get()).docs.map(x => x.data())

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    const E = '@/app/api/organizer/events/[eventId]/certificates'
    delivery     = await import(`${E}/delivery/route`) as never
    processRoute = (await import(`${E}/email-jobs/[jobId]/process/route`)).POST as never
    cancelRoute  = (await import(`${E}/email-jobs/[jobId]/cancel/route`)).POST as never
    records      = (await import(`${E}/records/route`)).GET as never
    download     = (await import('@/app/api/certificates/download/[registrationId]/route')).GET as never
    emailEvent   = (await import('@/lib/certificates/emailEvents')).applyCertificateEmailEvent
    waWebhook    = (await import('@/lib/whatsapp/acceptanceRecovery')).reconcileWhatsAppAcceptance
    processChunk = (await import('@/lib/certificates/emailJobs')).processEmailJobChunk
  }, T)
  beforeEach(() => { h.mail = []; h.wa = []; h.moderated = false; h.mailResult = () => ({ success: true }); h.waResult = () => ({}) })
  afterAll(async () => {
    const jobs = await db.collection('certificateEmailJobs').where('organizerUid', '==', UID).get()
    const sets = await db.collection('certificateDeliveryTargets').where('organizerUid', '==', UID).get()
    const audits = await db.collection('teamAuditLogs').where('organizerUid', '==', UID).get()
    await Promise.all([...[...trees].map(t => db.recursiveDelete(db.doc(t))), ...[...jobs.docs, ...sets.docs, ...audits.docs].map(x => x.ref.delete())])
  }, T)

  it('reviewing counts recipients and missing contacts, and sends and stores nothing', async () => {
    const e = await event([{}, { phone: null }, { email: 'not-an-address' }, { status: 'cancelled' }, { revoked: true }])
    const plan = await review(e.d)
    expect([plan.selected, plan.eligible, plan.ineligible, plan.notValid]).toEqual([5, 3, 1, 1])
    expect([plan.email.toSend, plan.email.missing, plan.whatsapp.toSend, plan.whatsapp.missing, plan.messages]).toEqual([2, 1, 2, 1, 4])
    expect([h.mail.length, h.wa.length, (await jobsOf(e.d)).length]).toEqual([0, 0, 0])
    const overview = await call(delivery.GET, { eventId: e.d })
    expect(overview.body.running).toBeNull()
  }, T)

  it('a confirmed delivery sends exactly what was confirmed, on both channels, and records who did it', async () => {
    const e = await event([{}, {}, { phone: null }])
    const job = await deliver(e.d)
    expect([h.mail.length, h.wa.length]).toEqual([3, 2])
    expect(job.status).toBe('completed')
    expect(job.results).toMatchObject({ email_sent: 3, whatsapp_sent: 2 })
    const c = await cert(e.certs[0])
    expect([c.emailStatus, c.whatsappStatus]).toEqual(['sent', 'sent'])
    expect((c.emailHistory as Body[]).at(-1)).toMatchObject({ status: 'sent', actorUid: ACTOR })
    expect((c.whatsappHistory as Body[]).at(-1)).toMatchObject({ status: 'sent', actorUid: ACTOR })
    expect(await used(e.d)).toEqual({ whatsapp: 2, certificates: 3 })          // certificate credits untouched
    const audit = await db.collection('teamAuditLogs').where('organizerUid', '==', UID).where('entityId', '==', e.d).get()
    expect(audit.docs.map(x => x.get('action'))).toContain('certificates.delivery_started')
  }, T)

  it('the same confirmation sent several times at once is one delivery; replayed chunks send nothing more', async () => {
    const e = await event([{}, {}])
    const plan = await review(e.d)
    const body = { ...all(), confirm: { email: plan.email.toSend, whatsapp: plan.whatsapp.toSend }, requestKey: `${P}-same-key-0001` }
    const answers = await Promise.all([1, 2, 3].map(() => call(delivery.POST, { eventId: e.d }, body)))
    const ids = new Set(answers.map(a => (a.body.job as { jobId?: string } | undefined)?.jobId).filter(Boolean))
    expect(ids.size).toBe(1)
    expect((await jobsOf(e.d)).length).toBe(1)
    const [jobId] = [...ids] as string[]
    await Promise.all([run(e.d, jobId), run(e.d, jobId), processChunk(jobId)])
    await processChunk(jobId)
    expect([h.mail.length, h.wa.length]).toEqual([2, 2])
    expect((await call(delivery.POST, { eventId: e.d }, body)).status).toBe(200)  // the same key again: the same job
    expect((await jobsOf(e.d)).length).toBe(1)
  }, T)

  it('numbers that changed since the review, or a second delivery while one runs, are refused before anything is sent', async () => {
    const e = await event([{}, {}])
    const stale = await call(delivery.POST, { eventId: e.d }, { ...all(), confirm: { email: 5, whatsapp: 2 }, requestKey: `${P}-stale-key-0001` })
    expect([stale.status, stale.body.code]).toEqual([409, 'PLAN_CHANGED'])
    const first = await confirm(e.d)
    expect(first.status).toBe(202)
    const second = await confirm(e.d, all({ email: true, whatsapp: false }))
    expect([second.status, second.body.code]).toEqual([409, 'DELIVERY_RUNNING'])
    expect([h.mail.length, h.wa.length]).toEqual([0, 0])
    // Stopped: nothing more goes out, and the event is free for the next delivery.
    const jobId = (first.body.job as { jobId: string }).jobId
    expect((await call(cancelRoute, { eventId: e.d, jobId }, {})).status).toBe(200)
    await processChunk(jobId)
    expect([h.mail.length, h.wa.length]).toEqual([0, 0])
    expect((await confirm(e.d)).status).toBe(202)
  }, T)

  it('the email and WhatsApp switches are independent', async () => {
    const e = await event([{}])
    await db.doc(`certificateSettings/${e.d}`).set({ eventId: e.d, organizerUid: UID, delivery: { email: false } }, { merge: true })
    const off = await review(e.d)
    expect([off.email.toSend, off.whatsapp.toSend]).toEqual([0, 1])
    await deliver(e.d)
    expect([h.mail.length, h.wa.length]).toEqual([0, 1])

    const f = await event([{}])
    await db.doc(`events/${f.slug}`).update({ whatsappNotifications: { version: 1, categories: { certificateReady: false } } })
    const channels = (await call(delivery.GET, { eventId: f.d })).body.channels as { email: { on: boolean }; whatsapp: { on: boolean } }
    expect([channels.email.on, channels.whatsapp.on]).toEqual([true, false])
    await deliver(f.d)
    expect([h.mail.length, h.wa.length]).toEqual([1, 1])                         // only the email of the second event
  }, T)

  it('a failed email is retried without regenerating or using credits; a later delivery leaves sent ones alone', async () => {
    const e = await event([{}, {}])
    const failing = (await cert(e.certs[1])).attendeeEmail as string
    h.mailResult = to => (to === failing ? { success: false, error: 'Mailbox unavailable' } : { success: true })
    const first = await deliver(e.d, all({ email: true, whatsapp: false }))
    expect(first.results).toMatchObject({ email_sent: 1, email_failed: 1 })
    expect((await cert(e.certs[1])).emailStatus).toBe('failed')
    const before = await cert(e.certs[1])

    h.mailResult = () => ({ success: true }); h.mail = []
    const plan = await review(e.d, all({ email: true, whatsapp: false }))
    expect([plan.email.toSend, plan.email.retries, plan.email.alreadySent]).toEqual([1, 1, 1])
    await deliver(e.d, all({ email: true, whatsapp: false }))
    expect(h.mail).toEqual([failing])
    const after = await cert(e.certs[1])
    expect([after.emailStatus, after.fileKey, (after.generatedAt as { toMillis(): number }).toMillis()]).toEqual(['sent', before.fileKey, (before.generatedAt as { toMillis(): number }).toMillis()])
    expect(await used(e.d)).toEqual({ whatsapp: 0, certificates: 2 })
  }, T)

  it('an email whose outcome is unknown is never sent again unless the organizer includes it', async () => {
    const e = await event([{}])
    h.mailResult = () => ({ success: false, deliveryUnknown: true, error: 'timeout' })
    const first = await deliver(e.d, all({ email: true, whatsapp: false }))
    expect(first.results).toMatchObject({ email_unknown: 1 })
    expect((await cert(e.certs[0])).emailStatus).toBe('unknown')

    h.mailResult = () => ({ success: true }); h.mail = []
    const plan = await review(e.d, all({ email: true, whatsapp: false }))
    expect([plan.email.toSend, plan.email.unknown]).toEqual([0, 1])
    expect((await confirm(e.d, all({ email: true, whatsapp: false }))).body.code).toBe('NOTHING_TO_SEND')
    await deliver(e.d, all({ email: true, whatsapp: false }, { includeUnknown: true }))
    expect([h.mail.length, (await cert(e.certs[0])).emailStatus]).toEqual([1, 'sent'])
  }, T)

  it('provider reports update each channel on its own: email delivered or returned, WhatsApp delivered', async () => {
    const e = await event([{}, {}])
    await deliver(e.d)
    const [a, b] = [await cert(e.certs[0]), await cert(e.certs[1])]
    await emailEvent(a.emailMessageId as string, 'delivered')
    await emailEvent(b.emailMessageId as string, 'bounced')
    await emailEvent(b.emailMessageId as string, 'delivered')                   // after a bounce: changes nothing
    const sent = h.wa.find(m => m.callbackData?.includes(e.certs[0]))!
    await waWebhook({ wamid: `wamid.${P}.x`, status: 'delivered', timestampMs: Date.now(), callbackData: sent.callbackData })
    const [a2, b2] = [await cert(e.certs[0]), await cert(e.certs[1])]
    expect([a2.emailStatus, b2.emailStatus, a2.whatsappStatus, b2.whatsappStatus]).toEqual(['delivered', 'failed', 'delivered', 'sent'])
  }, T)

  it('not enough WhatsApp messages: refused before anything is sent', async () => {
    const e = await event([{}, {}, {}], { wa: 2 })
    const r = await confirm(e.d)
    expect([r.status, r.body.code, h.mail.length, h.wa.length]).toEqual([409, 'NOT_ENOUGH_MESSAGES', 0, 0])
    await deliver(e.d, all({ email: true, whatsapp: false }))
    expect([h.mail.length, h.wa.length]).toEqual([3, 0])
  }, T)

  it('a registration cancelled after the confirmation, or a suspended organizer, gets nothing more', async () => {
    const e = await event([{}, {}])
    const r = await confirm(e.d)
    await db.doc(`registrations/${e.regs[0]}`).update({ status: 'cancelled' })
    const job = await run(e.d, (r.body.job as { jobId: string }).jobId)
    expect([h.mail.length, h.wa.length]).toEqual([1, 1])
    expect(job.results).toMatchObject({ email_skipped: 1, whatsapp_skipped: 1 })

    const f = await event([{}])
    const s = await confirm(f.d)
    h.moderated = true
    await processChunk((s.body.job as { jobId: string }).jobId)
    expect([h.mail.length, h.wa.length]).toEqual([1, 1])
  }, T)

  it('search and filters cover the whole event; "select all" returns every match, not one page', async () => {
    const e = await event(Array.from({ length: 60 }, (_, i) => (i % 3 === 0 ? { phone: null } : {})))
    const page = await call(records, { eventId: e.d }, undefined, '?limit=50&missing=whatsapp&total=1&delivery=1')
    expect([page.body.total, (page.body.certificates as Body[]).length]).toEqual([20, 20])
    const all60 = await call(records, { eventId: e.d }, undefined, '?limit=50&total=1')
    expect([all60.body.total, (all60.body.certificates as Body[]).length, all60.body.hasMore]).toEqual([60, 50, true])
    const ids = await call(records, { eventId: e.d }, undefined, '?ids=1&q=person')
    expect((ids.body.ids as string[]).length).toBe(60)
    const one = await call(records, { eventId: e.d }, undefined, '?ids=1&q=Person%2059')
    expect(one.body.ids).toEqual([e.certs[59]])
    const masked = ((page.body.certificates as Body[])[0].delivery as { contact: { whatsapp: Body } }).contact.whatsapp
    expect(masked.masked).toBeUndefined()                                        // no phone: nothing shown
    const withPhone = await call(records, { eventId: e.d }, undefined, '?limit=50&delivery=1')
    const shown = JSON.stringify(withPhone.body)
    expect(shown).not.toMatch(/\+?9197\d{8}/)                                    // phone numbers never leave in full
  }, T)

  it('the ticket download finds a Certificate Center certificate without the old settings record, and never another one', async () => {
    const e = await event([{}, { revoked: true }, { paymentStatus: 'refunded' }])
    const get = async (registrationId: string, query = '') => {
      const res = await download(req(undefined, query, false), { params: Promise.resolve({ registrationId }) })
      return { status: res.status, location: res.headers.get('location') ?? '' }
    }
    const ok = await get(e.regs[0])
    expect(ok.status).toBe(307)
    expect(ok.location).toContain(`/api/certificates/${e.certs[0]}/file`)
    expect((await get(e.regs[0], `?certificate=${e.certs[1]}`)).status).toBe(404)  // someone else's certificate
    expect((await get(e.regs[1])).status).toBe(410)                               // revoked
    expect((await get(e.regs[2])).status).toBe(403)                               // refunded
    await db.doc(`certificates/${e.certs[0]}`).update({ status: 'replaced' })
    expect((await get(e.regs[0])).status).toBe(404)
    expect(await used(e.d)).toEqual({ whatsapp: 0, certificates: 3 })            // no certificate made, no credit used
  }, T)

  // ─── CERT-P4 correction · one status for both channels, per person and for the event ─────────────────────────────
  describe('delivery status across email and WhatsApp', () => {
    type Row = Body & { certificateId: string; delivery: { email: { state: string }; whatsapp: { state: string } } }
    let overallOf: typeof import('@/lib/certificates/delivery').overallDelivery
    beforeAll(async () => { ({ overallDelivery: overallOf } = await import('@/lib/certificates/delivery')) })
    const summary = async (d: string) => {
      const r = await call(delivery.GET, { eventId: d }, undefined, '?summary=1')
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      return r.body.summary as { certificates: number; overall: Record<string, number>; email: Record<string, number>; whatsapp: Record<string, number> }
    }
    const rows = async (d: string) => (await call(records, { eventId: d }, undefined, '?limit=50&delivery=1')).body.certificates as Row[]
    // As the screen does: a revoked or replaced row shows that, not a delivery status (RecipientsPanel DeliveryCell).
    const overall = async (d: string) => Object.fromEntries((await rows(d)).filter(r => r.delivery && r.status === 'generated').map(r => [r.certificateId, overallOf(r.delivery.email.state as never, r.delivery.whatsapp.state as never)]))
    /** The event's summary is exactly the recipients' own statuses, and each overall filter lists exactly those people. */
    async function agrees(d: string) {
      const s = await summary(d), mine = Object.values(await overall(d))
      for (const k of ['sent', 'partly_sent', 'not_sent', 'failed', 'unconfirmed']) {
        expect(s.overall[k], k).toBe(mine.filter(o => o === k).length)
        expect((await call(records, { eventId: d }, undefined, `?limit=50&overall=${k}&total=1`)).body.total, `filter ${k}`).toBe(s.overall[k])
      }
      expect(s.certificates).toBe(mine.length)
      return s
    }
    const waFails = (to: string) => ({ success: false, httpStatus: 400, code: 131026, error: 'Message undeliverable', providerMessage: 'undeliverable', to })
    const waUnknown = () => ({ success: false, httpStatus: 503, error: 'Service unavailable' })

    it('email only: everyone is Sent; WhatsApp stays not sent; the summary agrees with every person', async () => {
      const e = await event([{}, {}, {}])
      await deliver(e.d, all({ email: true, whatsapp: false }))
      const s = await agrees(e.d)
      expect(s).toMatchObject({ certificates: 3, overall: { sent: 3, not_sent: 0 }, email: { sent: 3 }, whatsapp: { not_sent: 3 } })
      expect([h.mail.length, h.wa.length]).toEqual([3, 0])
    }, T)

    it('WhatsApp only: everyone is Sent — never "Not sent" because email was not used', async () => {
      const e = await event([{}, {}, {}])
      await deliver(e.d, all({ email: false, whatsapp: true }))
      const s = await agrees(e.d)
      expect(s).toMatchObject({ overall: { sent: 3, not_sent: 0 }, email: { not_sent: 3 }, whatsapp: { sent: 3 } })
      expect(Object.values(await overall(e.d))).toEqual(['sent', 'sent', 'sent'])
      expect([h.mail.length, h.wa.length]).toEqual([0, 3])
    }, T)

    it('both channels: Sent on each; before anything, Not sent', async () => {
      const e = await event([{}, {}])
      expect((await agrees(e.d)).overall).toMatchObject({ not_sent: 2, sent: 0 })
      await deliver(e.d)
      expect(await agrees(e.d)).toMatchObject({ overall: { sent: 2 }, email: { sent: 2 }, whatsapp: { sent: 2 } })
    }, T)

    it('one channel succeeds and the other fails: Partly sent; a retry sends only the failed channel, without regenerating or credits', async () => {
      const e = await event([{}, {}, {}])
      const [p0, p1] = await Promise.all([db.doc(`registrations/${e.regs[0]}`).get(), db.doc(`registrations/${e.regs[1]}`).get()])
      const phone0 = String(p0.get('attendee.phone')).replace('+', ''), mail1 = String(p1.get('attendee.email'))
      h.waResult = to => (to.replace('+', '').endsWith(phone0.slice(-8)) ? waFails(to) : {})
      h.mailResult = to => (to === mail1 ? { success: false, error: 'Mailbox unavailable' } : { success: true })
      await deliver(e.d)
      const s = await agrees(e.d)
      expect(s.overall).toMatchObject({ sent: 1, partly_sent: 2, not_sent: 0, failed: 0 })
      expect(await overall(e.d)).toEqual({ [e.certs[0]]: 'partly_sent', [e.certs[1]]: 'partly_sent', [e.certs[2]]: 'sent' })
      expect([s.email.failed, s.whatsapp.failed]).toEqual([1, 1])
      const before = await used(e.d), files = await Promise.all(e.certs.map(cert))
      h.waResult = () => ({}); h.mailResult = () => ({ success: true }); h.mail = []; h.wa = []
      await deliver(e.d)                                                          // the next delivery retries what failed
      expect([h.mail, h.wa.length]).toEqual([[mail1], 1])                          // only the failed channel of each person
      expect((await agrees(e.d)).overall).toMatchObject({ sent: 3, partly_sent: 0 })
      expect((await used(e.d)).certificates).toBe(before.certificates)            // no certificate credit
      expect((await used(e.d)).whatsapp).toBe(before.whatsapp + 1)                // one more message, for the retried one
      for (const [i, c] of e.certs.entries()) expect((await cert(c)).fileKey).toBe(files[i].fileKey)   // not regenerated
    }, T)

    it('unknown outcomes: Not confirmed, or Partly sent beside a sent channel — never Not sent, never sent again by itself', async () => {
      const e = await event([{ phone: null }, {}, { phone: null }])
      const mail0 = String((await db.doc(`registrations/${e.regs[0]}`).get()).get('attendee.email'))
      const mail1 = String((await db.doc(`registrations/${e.regs[1]}`).get()).get('attendee.email'))
      h.mailResult = to => (to === mail0 || to === mail1 ? { success: false, deliveryUnknown: true, error: 'timeout' } : { success: true })
      await deliver(e.d)
      expect(await overall(e.d)).toEqual({ [e.certs[0]]: 'unconfirmed', [e.certs[1]]: 'partly_sent', [e.certs[2]]: 'sent' })
      await agrees(e.d)
      h.mailResult = () => ({ success: true }); h.mail = []
      await confirm(e.d).then(r => expect(r.status).toBe(409))                    // nothing left to send without the organizer's say
      expect(h.mail).toEqual([])
      // WhatsApp with no answer from Meta: also Not confirmed, and its hold is kept
      const w = await event([{}])
      h.waResult = waUnknown
      await deliver(w.d, all({ email: false, whatsapp: true }))
      expect(await overall(w.d)).toEqual({ [w.certs[0]]: 'unconfirmed' })
      expect((await agrees(w.d)).whatsapp.unconfirmed).toBe(1)
    }, T)

    it('everything tried failed: Failed (not Not sent); a WhatsApp sent before CERT-P4 counts as sent; revoked certificates are left out', async () => {
      const e = await event([{ phone: null }, {}, { revoked: true }])
      h.mailResult = () => ({ success: false, error: 'Mailbox unavailable' })
      await deliver(e.d, all({ email: true, whatsapp: false }))
      // person 1 had a WhatsApp from the old generation-time sender: no state on the certificate, only its allowance record
      await db.doc(`certificates/${e.certs[1]}`).update({ whatsappStatus: (await import('firebase-admin/firestore')).FieldValue.delete() })
      await db.doc(`eventServiceAllowances/${e.d}/usage/wa_cert_${e.certs[1]}`).set({ service: 'whatsapp', quantity: 1, acceptedWamid: `wamid.old.${P}` })
      expect(await overall(e.d)).toEqual({ [e.certs[0]]: 'failed', [e.certs[1]]: 'partly_sent' })
      const s = await agrees(e.d)
      expect(s).toMatchObject({ certificates: 2, overall: { failed: 1, partly_sent: 1, not_sent: 0 }, whatsapp: { sent: 1 } })
    }, T)
  })
})
