// RD-E360-P5 · "Email" restricted — the REAL notification engine, outbox, senders and resend routes on REAL Firestore
// (private emulator namespace). Only the email TRANSPORT is stubbed: every message handed to it is recorded.
//
// Restricted ⇒ the transport is never called for the event's attendee mail, and the message is settled as skipped, so the
// cron never sends it later. Allowed again ⇒ the existing resend actions work, once per message.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 180_000
const P = `e360m${process.pid}`
const ORG = `${P}-org`, SUPER = `${P}-super`
const RESTRICTED = 'Not sent — email has been restricted for this event by RegisterDesk'

const h = vi.hoisted(() => ({ sent: [] as string[], who: '' }))
vi.mock('@/lib/email', async orig => {
  const transport = new Proxy({}, { get: (_t, k) => (k === 'then' || typeof k === 'symbol' || k === 'setDefaultReplyTo' ? undefined : async (p: { to?: string }) => { h.sent.push(String(p?.to)); return { success: true, messageId: `m${h.sent.length}` } }) })
  return { ...(await orig<typeof import('@/lib/email')>()), getEmailProvider: () => transport }
})
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.who === SUPER ? SUPER : null), resolveSuperAdminUid: async () => (h.who === SUPER ? SUPER : null), legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: ORG, callerUid: ORG, isOwner: true }),
}))
vi.mock('@/lib/registrations/sendWhatsAppConfirmation', () => ({ sendWhatsAppConfirmation: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
// delivery is driven explicitly below
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

describeEmu('RD-E360-P5 · email restricted: nothing sent, nothing queued, resend works afterwards', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let outbox: typeof import('@/lib/notifications/outbox')
  let ao: typeof import('@/lib/notifications/attendeeOutbox')
  let N: typeof import('@/lib/notifications')
  let n = 0
  type Handler = (r: NextRequest, c: never) => Promise<Response>
  const R: Record<string, Handler> = {}
  const call = async (name: string, params: Json, body: Json = {}, method = 'POST') => {
    const r = await R[name](new NextRequest('http://x/api/t', { method, headers: { 'content-type': 'application/json', authorization: 'Bearer t' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) }), { params: Promise.resolve(params) } as never)
    return { status: r.status, body: await r.json() as Json }
  }
  const CANCELLED_AT = 1_780_000_000_000
  async function event(o: Json = {}) {
    const slug = `${P}-ev${++n}`
    const doc = {
      uid: ORG, draftId: slug, slug, status: 'published', lifecycleStatus: 'published',
      eventDetails: { info: { name: 'Mail Run' }, seo: { urlSlug: slug }, schedule: { startDate: '2099-01-01', startTime: '06:00', timezone: 'Asia/Kolkata' }, venue: { type: 'physical', physical: { name: 'Marina', city: 'Chennai' } } },
      pricing: { passes: [{ id: 'p1', name: '5K', price: 0, status: 'active', unlimited: true, quantity: null }] }, ...o,
    }
    await db.doc(`events/${slug}`).set(doc)
    await db.doc(`users/${ORG}/eventDrafts/${slug}`).set(doc)
    return slug
  }
  async function reg(slug: string, o: Json = {}) {
    const id = `${P}-r${++n}`, email = `att${n}.${P}@example.test`
    await db.doc(`registrations/${id}`).set({
      id, eventSlug: slug, eventName: 'Mail Run', passId: 'p1', passName: '5K', organizerUid: ORG,
      attendee: { name: 'Priya Synthetic', email, phone: '' }, status: 'confirmed', paymentStatus: 'not_required', amount: 0,
      ticketCode: `RD-${String(n).padStart(8, '0')}`, registeredAt: FS.Timestamp.now(), ...o,
    })
    return { id, email }
  }
  const restrict = async (slug: string, restricted = true) => {
    h.who = SUPER
    expect(await call('restrict', { slug }, { service: 'email', restricted, reason: 'Complaints under review' })).toMatchObject({ status: 200, body: { changed: true } })
  }
  const box = async (id: string) => (await db.doc(`notificationOutbox/${id}`).get()).data() as Json
  const stage = async (id: string, a: Json) => { await ao.createAttendeeNotification(id, { kind: 'attendee', ...a } as never); return id }
  const drain = async () => { for (let i = 0; i < 3; i++) await outbox.drainOutbox(100) }
  /** what the cron would see a day later */
  const drainLater = async (ids: string[]) => { for (const id of ids) expect(await box(id)).not.toHaveProperty('nextAttemptAt'); await drain() }
  const logsOf = async (registrationId: string) => (await db.collection('emailLogs').where('registrationId', '==', registrationId).get()).docs

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (the drain reads the whole outbox)')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    for (const d of (await db.collection('notificationOutbox').get()).docs) await d.ref.delete()
    outbox = await import('@/lib/notifications/outbox')
    ao = await import('@/lib/notifications/attendeeOutbox')
    N = await import('@/lib/notifications')
    R.restrict = (await import('@/app/api/admin/events/[slug]/service-restrictions/route')).POST as never
    R.resendTicket = (await import('@/app/api/organizer/registrations/[registrationId]/resend-email/route')).POST as never
    R.adminResend = (await import('@/app/api/admin/registrations/[registrationId]/resend-email/route')).POST as never
    R.logRetry = (await import('@/app/api/organizer/email-logs/[logId]/retry/route')).POST as never
    const notices = await import('@/app/api/organizer/events/[eventId]/cancellation-notices/route')
    R.noticesGet = notices.GET as never; R.noticesResend = notices.POST as never
    await db.doc(`users/${ORG}`).set({ uid: ORG, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true, email: `${ORG}@example.test`, name: 'Org' })
  }, T)
  beforeEach(() => { h.sent.length = 0 })
  afterAll(async () => {
    for (const c of ['registrations', 'emailLogs', 'events', 'certificates']) {
      for (const d of (await db.collection(c).get()).docs) if (JSON.stringify(d.data()).includes(P)) { await db.doc(`eventAdminControls/${d.id}`).delete(); await d.ref.delete() }
    }
    for (const d of (await db.collection('notificationOutbox').get()).docs) await d.ref.delete()
    await db.recursiveDelete(db.doc(`users/${ORG}`))
  }, T)

  it('1 · every attendee notice is skipped, not queued: ticket, approval, rejection, cancellation, refund, event cancelled, event updated, pending approval', async () => {
    const slug = await event({ lifecycleStatus: 'cancelled', cancelledAt: FS.Timestamp.fromMillis(CANCELLED_AT) }), live = await event()
    await db.doc(`eventUpdateNotices/${P}-u`).set({ changes: ['Start time is now 07:00'], eventName: 'Mail Run' })
    await restrict(slug); await restrict(live)
    const paid = { amount: 50_000, paymentStatus: 'paid' }
    const all: Array<[string, string]> = []
    const add = async (name: string, r: { id: string }, a: Json) => { all.push([name, await stage(`${P}-${name}`, { registrationId: r.id, ...a })]) }
    await add('ticket', await reg(live), { notification: 'registration_confirmation' })
    await add('approved', await reg(live), { notification: 'registration_approved' })
    await add('rejected', await reg(live, { status: 'rejected' }), { notification: 'registration_rejected' })
    await add('cancelled', await reg(live, { status: 'cancelled', cancellation: { noticeId: 'c1' } }), { notification: 'registration_cancelled', cancellationId: 'c1' })
    await add('refund', await reg(live, { ...paid, status: 'cancelled', paymentStatus: 'refunded' }), { notification: 'refund_completed', refundId: 'rf1', refundAmountPaise: 50_000, refundSource: 'gateway_full' })
    await add('pending', await reg(live, { ...paid, status: 'pending' }), { notification: 'registration_pending_approval' })
    await add('updated', await reg(live), { notification: 'event_updated', eventSlug: live, noticeId: `${P}-u` })
    await add('evcancelled', await reg(slug), { notification: 'event_cancelled', eventSlug: slug, cancelledAtMs: CANCELLED_AT })
    await drain()
    for (const [name, id] of all) expect([name, (await box(id)).status, (await box(id)).skipReason]).toEqual([name, 'skipped', 'email_restricted_by_admin'])
    expect(h.sent).toEqual([])
    // allowed again: the cron sends none of them, ever
    await restrict(slug, false); await restrict(live, false)
    await drainLater(all.map(([, id]) => id))
    for (const [name, id] of all) expect([name, (await box(id)).status]).toEqual([name, 'skipped'])
    expect(h.sent).toEqual([])
  }, T)

  it('2 · waitlist, member and certificate mail is refused too; the certificate stays resendable', async () => {
    const slug = await event()
    await restrict(slug)
    const { sendWaitlistJoinedEmail } = await import('@/lib/waitlist/sendWaitlistJoinedEmail')
    const { sendSpotAvailableEmail } = await import('@/lib/waitlist/sendSpotAvailableEmail')
    const w = { id: `${P}-w`, eventSlug: slug, eventName: 'Mail Run', organizerUid: ORG, passId: 'p1', passName: '5K', name: 'W', email: `w.${P}@example.test`, position: 1, status: 'waiting' }
    await sendWaitlistJoinedEmail(w as never).catch(() => undefined)
    await (sendSpotAvailableEmail as unknown as (...a: unknown[]) => Promise<void>)(w, new Date(Date.now() + 86_400_000), 'tok').catch(() => undefined)
    expect(h.sent).toEqual([])
    const { emailCertificate } = await import('@/lib/certificates/email')
    const cert = { certificateId: `${P}-cert`, eventId: slug, eventSlug: slug, organizerUid: ORG, attendeeEmail: `c.${P}@example.test`, participantName: 'C', status: 'generated', data: {}, emailStatus: 'pending' }
    await db.doc(`certificates/${P}-cert`).set(cert)
    expect(await emailCertificate(cert as never)).toMatchObject({ success: false, error: RESTRICTED })
    expect((await db.doc(`certificates/${P}-cert`).get()).get('emailStatus')).toBe('failed')
    expect(h.sent).toEqual([])
    await restrict(slug, false)
    expect(await emailCertificate(cert as never, { force: true })).toMatchObject({ success: true })
    expect(h.sent).toEqual([cert.attendeeEmail])
  }, T)

  it('3 · not affected: sign-in codes, organizer, admin and support mail — with every event restricted', async () => {
    const slug = await event()
    await restrict(slug)
    const to = `staff.${P}@example.test`
    for (const type of ['CUSTOM_EMAIL'] as const) expect(await N.notificationEngine.send(N.NotificationType[type], { to, subject: 's', html: '<p>x</p>' } as never)).toMatchObject({ success: true })
    expect(h.sent).toEqual([to])
    // an organizer notice ABOUT the restricted event, through the same outbox
    expect(await outbox.enqueueOutboxMessage({ id: `${P}-orgnotice`, audience: { kind: 'organizer', organizerUid: ORG }, subject: 'About Mail Run', heading: 'H', intro: `About ${slug}`, facts: [], path: '/dashboard', ctaLabel: 'Open' })).toBe('queued')
    await drain()
    expect(await box(`${P}-orgnotice`)).toMatchObject({ status: 'sent' })
    expect(h.sent).toEqual([to, `${ORG}@example.test`])
  }, T)

  it('4 · ticket resend (organizer and admin): refused with the reason while restricted, works straight after — once', async () => {
    const slug = await event(), r = await reg(slug)
    await restrict(slug)
    const refused = await call('resendTicket', { registrationId: r.id })
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(refused.body.error).toContain(RESTRICTED)
    h.who = SUPER
    expect((await call('adminResend', { registrationId: r.id })).body.error).toContain(RESTRICTED)
    expect(h.sent).toEqual([])
    await restrict(slug, false)
    expect(await call('resendTicket', { registrationId: r.id })).toMatchObject({ status: 200, body: { success: true } })   // no cool-down left behind
    expect(h.sent).toEqual([r.email])
    expect((await call('resendTicket', { registrationId: r.id })).status).toBe(429)
    expect(h.sent).toHaveLength(1)
  }, T)

  it('5 · email-log Retry: refused with the true reason while restricted, and STILL retryable afterwards — sent once', async () => {
    const slug = await event(), r = await reg(slug)
    await restrict(slug)
    await stage(ao.confirmationOutboxId(r.id), { notification: 'registration_confirmation', registrationId: r.id })
    await drain()
    await vi.waitFor(async () => expect(await logsOf(r.id)).toHaveLength(1), { timeout: 5_000 })
    const [log] = await logsOf(r.id)
    expect(log.data()).toMatchObject({ status: 'failed', error: RESTRICTED, templateKey: 'registration_submitted' })
    for (let i = 0; i < 2; i++) {
      const refused = await call('logRetry', { logId: log.id })
      expect(refused).toMatchObject({ status: 409, body: { success: false, error: RESTRICTED } })
      expect((await log.ref.get()).get('status')).toBe('failed')
    }
    expect(h.sent).toEqual([])
    await restrict(slug, false)
    expect(await call('logRetry', { logId: log.id })).toMatchObject({ status: 200, body: { success: true } })
    expect((await log.ref.get()).get('status')).toBe('sent')
    expect((await call('logRetry', { logId: log.id })).status).toBe(409)
    expect(h.sent).toEqual([r.email])
  }, T)

  it('6 · event-cancellation Resend: counted and refused while restricted, then sends exactly the skipped ones, once', async () => {
    const slug = await event({ lifecycleStatus: 'cancelled', cancelledAt: FS.Timestamp.fromMillis(CANCELLED_AT) })
    const [a, b, gone, done] = [await reg(slug), await reg(slug), await reg(slug), await reg(slug)]
    const id = (r: { id: string }) => ao.eventCancelledOutboxId(slug, CANCELLED_AT, r.id)
    const msg = (r: { id: string }) => stage(id(r), { notification: 'event_cancelled', registrationId: r.id, eventSlug: slug, cancelledAtMs: CANCELLED_AT })
    await msg(done); await drain()                                                        // told before the restriction
    expect(h.sent).toEqual([done.email])
    await restrict(slug)
    await msg(a); await msg(b)
    await db.doc(`registrations/${gone.id}`).update({ status: 'cancelled' }); await msg(gone)   // skipped for its own reason
    await drain()
    const counts = async () => (await call('noticesGet', { eventId: slug }, {}, 'GET')).body.email
    expect(await counts()).toMatchObject({ sent: 1, skipped: 3, restricted: 2 })
    const refused = await call('noticesResend', { eventId: slug })
    expect(refused).toMatchObject({ status: 409, body: { success: false, error: expect.stringContaining('restricted for this event by RegisterDesk') } })
    expect(h.sent).toEqual([done.email])
    await restrict(slug, false)
    expect(await call('noticesResend', { eventId: slug })).toMatchObject({ status: 200, body: { success: true, resent: 2 } })
    expect((await call('noticesResend', { eventId: slug })).body.resent).toBe(0)
    await drain()
    expect(h.sent.slice(1).sort()).toEqual([a.email, b.email].sort())
    expect(await counts()).toMatchObject({ sent: 3, skipped: 1, restricted: 0 })
    expect((await box(id(a))).manualRetries).toEqual([expect.objectContaining({ by: ORG, previousStatus: 'skipped' })])
  }, T)
})
