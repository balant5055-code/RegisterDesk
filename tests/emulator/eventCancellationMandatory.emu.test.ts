// Phase 5F.1 — event cancellation email is MANDATORY and reliable, on REAL Firestore (private emulator).
//
// Real: the lifecycle transition (applyLifecycleTransition through POST /status), the cancellation protection pass,
// the attendee outbox (stage, lease, retry, backoff, attempt cap, 'unconfirmed'), the update-notice job. Stubbed: the
// email ENGINE (sends recorded; availability and results scripted — nothing reaches a provider), workspace auth,
// WhatsApp, Razorpay, Sentry, Next's after() (recorded, flushed by the test).

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `ecm${process.pid}`

type Script = 'ok' | 'fail' | 'unknown'
const h = vi.hoisted(() => ({
  sends: [] as Array<{ type: string; to: string }>,
  available: true,
  next: [] as Array<'ok' | 'fail' | 'unknown'>,
  afters: [] as Array<() => unknown>,
  uid: '',
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => h.available,
      send: async (type: string, p: Record<string, unknown>) => {
        h.sends.push({ type, to: String(p.to) })
        const s = h.next.shift() ?? 'ok'
        if (s === 'fail') return { success: false, error: 'throttled' }
        if (s === 'unknown') return { success: false, error: 'timeout', deliveryUnknown: true }
        return { success: true }
      },
    },
  }
})
vi.mock('@/lib/team/workspace', () => ({ authorizeWorkspace: async () => ({ ok: true, workspaceUid: h.uid, callerUid: h.uid }) }))
vi.mock('@/lib/registrations/sendWhatsAppConfirmation', () => ({ sendWhatsAppConfirmation: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_ecm', RAZORPAY_KEY_SECRET: 'x',
  razorpay: { orders: { fetchPayments: async () => ({ items: [] }) }, payments: { fetchMultipleRefund: async () => ({ items: [] }), refund: async () => { throw new Error('no refund in this suite') } } },
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => { h.afters.push(fn) } }))

describeEmu('Phase 5F.1 · mandatory event cancellation email (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let outbox: typeof import('@/lib/notifications/outbox')
  let ao: typeof import('@/lib/notifications/attendeeOutbox')
  let notices: typeof import('@/lib/notifications/attendeeEventNotices')
  let prot: typeof import('@/lib/registrations/eventCancellationProtection')
  const ORG_OFF = `${P}-org-off`, ORG_MISSING = `${P}-org-missing`
  let n = 0

  const sends = (to?: string) => h.sends.filter(s => s.type === 'EVENT_CANCELLED' && (to === undefined || s.to === to))
  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  const tick = () => new Promise(r => setTimeout(r, 60))
  const flush = async () => { for (let i = 0; i < 5; i++) { await tick(); if (!h.afters.length) break; while (h.afters.length) await h.afters.shift()!() } }
  const drainAll = async () => { await flush(); for (let i = 0; i < 4; i++) await outbox.drainOutbox(50) }

  /** A live event AND its organizer draft — what the real lifecycle transition reads. */
  async function seedEvent(slug: string, org: string) {
    await db.doc(`users/${org}/eventDrafts/${slug}`).set({
      lifecycleStatus: 'published', status: 'published',
      eventDetails: { info: { name: `Event ${slug}` }, seo: { urlSlug: slug }, schedule: { startDate: '2099-01-01', startTime: '06:00' } },
    })
    await db.collection('events').doc(slug).set({
      slug, uid: org, draftId: slug, lifecycleStatus: 'published', totalCapacity: null, planType: 'paid_event',
      eventDetails: { info: { name: `Event ${slug}` }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02', startTime: '06:00', endTime: '12:00', timezone: 'Asia/Kolkata' }, venue: { type: 'physical', physical: { name: 'Marina', city: 'Chennai' } } },
      pricing: { passes: [{ id: 'p1', name: '5K', price: 0, status: 'active', unlimited: true, quantity: null }] },
    })
  }
  async function seedReg(slug: string, org: string, o: Record<string, unknown> = {}) {
    const id = `${P}-r${++n}`
    const email = `att.${P}.${n}@example.test`
    await db.collection('registrations').doc(id).set({
      id, eventSlug: slug, eventName: `Event ${slug}`, passId: 'p1', passName: '5K', organizerUid: org,
      attendee: { name: `Attendee ${n}`, email, phone: '' }, status: 'confirmed', paymentStatus: 'not_required', amount: 0,
      ticketCode: `RD-${String(n).padStart(8, '0')}`, registeredAt: FS.Timestamp.now(), ...o,
    })
    return { id, email }
  }
  /** Cancels through the REAL organizer route — the path this batch makes start protection immediately. */
  async function statusCancel(slug: string, org: string, action = 'cancel') {
    h.uid = org
    const { POST } = await import('@/app/api/organizer/events/[eventId]/status/route')
    const res = await POST(new NextRequest(`http://x/api/organizer/events/${slug}/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, cancelReason: 'Venue flooded' }) }), { params: Promise.resolve({ eventId: slug }) })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  const cancelledAtOf = async (slug: string) => ((await db.collection('events').doc(slug).get()).get('cancelledAt') as { toMillis(): number }).toMillis()

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    outbox = await import('@/lib/notifications/outbox')
    ao = await import('@/lib/notifications/attendeeOutbox')
    notices = await import('@/lib/notifications/attendeeEventNotices')
    prot = await import('@/lib/registrations/eventCancellationProtection')
    await db.doc(`users/${ORG_OFF}`).set({ uid: ORG_OFF, role: 'organizer', accountStatus: 'active', workspaceOwner: true, email: `${ORG_OFF}@example.test`, communications: { sendEventCancellation: false, sendEventUpdates: false } })
    await db.doc(`users/${ORG_MISSING}`).set({ uid: ORG_MISSING, role: 'organizer', accountStatus: 'active', workspaceOwner: true, email: `${ORG_MISSING}@example.test` })
  }, T)
  beforeEach(async () => { await flush(); h.afters.length = 0; h.sends.length = 0; h.next.length = 0; h.available = true }, T)
  afterAll(async () => {
    for (const c of ['registrations', 'notificationOutbox', 'emailLogs', 'eventUpdateNotices', 'eventCancellationProtection', 'events', 'cancellationLiabilities']) {
      const snap = await db.collection(c).get()
      for (const d of snap.docs) if (d.id.includes(P) || JSON.stringify(d.data()).includes(P)) await d.ref.delete().catch(() => null)
    }
  }, T)

  it('organizer preference FALSE does not suppress staging or delivery; /status starts the pass immediately', async () => {
    const slug = `${P}-ev-off`
    await seedEvent(slug, ORG_OFF)
    const a = await seedReg(slug, ORG_OFF), b = await seedReg(slug, ORG_OFF, { status: 'pending' })
    const r = await statusCancel(slug, ORG_OFF)
    expect(r).toMatchObject({ status: 200, body: { success: true, lifecycleStatus: 'cancelled' } })
    // the pass ran during the request — no cron involved
    expect((await db.collection('eventCancellationProtection').doc(slug).get()).get('status')).toBe('completed')
    const at = await cancelledAtOf(slug)
    for (const x of [a, b]) expect(await box(ao.eventCancelledOutboxId(slug, at, x.id)), x.id).toMatchObject({ status: 'pending' })
    await drainAll()
    expect(sends().map(s => s.to).sort()).toEqual([a.email, b.email].sort())
  }, T)

  it('a MISSING preference (legacy organizer) still sends', async () => {
    const slug = `${P}-ev-missing`
    await seedEvent(slug, ORG_MISSING)
    const a = await seedReg(slug, ORG_MISSING)
    expect((await statusCancel(slug, ORG_MISSING)).status).toBe(200)
    await drainAll()
    expect(sends(a.email)).toHaveLength(1)
  }, T)

  it('the EVENT-UPDATE preference is unchanged: OFF still means no update notice', async () => {
    const slug = `${P}-ev-upd`
    await seedEvent(slug, ORG_OFF)
    await seedReg(slug, ORG_OFF)
    expect(await notices.queueEventUpdateNotice({ eventSlug: slug, organizerUid: ORG_OFF, eventName: 'x', impactfulFields: ['startTime'], before: { startTime: '06:00' }, after: { startTime: '07:00' } })).toBe('disabled')
    expect(notices.preferenceAllows({ sendEventUpdates: false }, 'sendEventUpdates')).toBe(false)
  }, T)

  it('ineligible recipients stay excluded (no email address, already cancelled, refunded)', async () => {
    const slug = `${P}-ev-elig`
    await seedEvent(slug, ORG_OFF)
    const ok = await seedReg(slug, ORG_OFF)
    const noEmail = await seedReg(slug, ORG_OFF, { attendee: { name: 'No Mail', email: '', phone: '' } })
    const cancelled = await seedReg(slug, ORG_OFF, { status: 'cancelled' })
    const refunded = await seedReg(slug, ORG_OFF, { paymentStatus: 'refunded' })
    await statusCancel(slug, ORG_OFF)
    const at = await cancelledAtOf(slug)
    expect(await box(ao.eventCancelledOutboxId(slug, at, ok.id))).toBeDefined()
    for (const x of [noEmail, cancelled, refunded]) expect(await box(ao.eventCancelledOutboxId(slug, at, x.id)), x.id).toBeUndefined()
  }, T)

  it('a repeated cancellation and a cron replay never duplicate the pass, the notice or the email', async () => {
    const slug = `${P}-ev-dup`
    await seedEvent(slug, ORG_OFF)
    const a = await seedReg(slug, ORG_OFF)
    expect((await statusCancel(slug, ORG_OFF)).status).toBe(200)
    const at = await cancelledAtOf(slug)
    const marker = JSON.stringify((await db.collection('eventCancellationProtection').doc(slug).get()).data())
    expect((await statusCancel(slug, ORG_OFF)).status).toBe(409)                 // already cancelled: refused, no new pass
    expect(JSON.stringify((await db.collection('eventCancellationProtection').doc(slug).get()).data())).toBe(marker)
    await drainAll()
    // cron replay of the pass + repeated drains
    await db.collection('eventCancellationProtection').doc(slug).update({ status: 'running', cursor: null })
    await prot.drainEventCancellationProtections({ budgetMs: 20_000 })
    await drainAll(); await drainAll()
    expect(sends(a.email)).toHaveLength(1)
    expect((await db.collection('notificationOutbox').where('audience.registrationId', '==', a.id).get()).docs.map(d => d.id)).toEqual([ao.eventCancelledOutboxId(slug, at, a.id)])
  }, T)

  it('restore and re-cancel: each cancellation is announced once, under its own cancellation timestamp', async () => {
    const slug = `${P}-ev-recancel`
    await seedEvent(slug, ORG_OFF)
    const a = await seedReg(slug, ORG_OFF)
    await statusCancel(slug, ORG_OFF)
    const at1 = await cancelledAtOf(slug)
    await drainAll()
    // restored (the organizer's own restore path is a lifecycle change; simulated at the document level here)
    await db.collection('events').doc(slug).update({ lifecycleStatus: 'published' })
    await db.doc(`users/${ORG_OFF}/eventDrafts/${slug}`).update({ lifecycleStatus: 'published' })
    await new Promise(r => setTimeout(r, 5))
    await statusCancel(slug, ORG_OFF)
    const at2 = await cancelledAtOf(slug)
    expect(at2).not.toBe(at1)
    expect(await box(ao.eventCancelledOutboxId(slug, at2, a.id))).toBeDefined()
    await drainAll()
    expect(sends(a.email)).toHaveLength(2)                                       // once per cancellation
    expect(await box(ao.eventCancelledOutboxId(slug, at1, a.id))).toMatchObject({ status: 'sent' })
    expect(await box(ao.eventCancelledOutboxId(slug, at2, a.id))).toMatchObject({ status: 'sent' })
  }, T)

  it('an UNAVAILABLE email provider is a retryable failure (not a skip): backoff, then sent once it returns', async () => {
    const slug = `${P}-ev-noprov`
    await seedEvent(slug, ORG_OFF)
    const a = await seedReg(slug, ORG_OFF)
    h.available = false
    await statusCancel(slug, ORG_OFF)
    const id = ao.eventCancelledOutboxId(slug, await cancelledAtOf(slug), a.id)
    await flush()
    expect(await box(id)).toMatchObject({ status: 'pending', attempts: 1 })
    expect(String((await box(id))?.lastError)).toContain('email provider unavailable')
    expect(sends()).toHaveLength(0)
    h.available = true
    await db.collection('notificationOutbox').doc(id).update({ nextAttemptAt: FS.Timestamp.now() })
    expect(await outbox.deliverOutboxMessage(id)).toBe('sent')
    expect(sends(a.email)).toHaveLength(1)
  }, T)

  it('retry EXHAUSTION ends visibly as "failed" (the existing attempt cap)', async () => {
    const slug = `${P}-ev-exhaust`
    await seedEvent(slug, ORG_OFF)
    const a = await seedReg(slug, ORG_OFF)
    h.available = false
    await statusCancel(slug, ORG_OFF)
    const id = ao.eventCancelledOutboxId(slug, await cancelledAtOf(slug), a.id)
    await flush()
    await db.collection('notificationOutbox').doc(id).update({ attempts: outbox.OUTBOX_MAX_ATTEMPTS - 1, nextAttemptAt: FS.Timestamp.now() })
    expect(await outbox.deliverOutboxMessage(id)).toBe('failed')
    const m = await box(id)
    expect(m).toMatchObject({ status: 'failed', attempts: outbox.OUTBOX_MAX_ATTEMPTS })
    expect(m?.failedAt).toBeTruthy()
    expect(m?.nextAttemptAt).toBeUndefined()                                     // the drain never picks it again
  }, T)

  it('an UNCONFIRMED delivery (no definite answer) is never automatically resent', async () => {
    const slug = `${P}-ev-unk`
    await seedEvent(slug, ORG_OFF)
    const a = await seedReg(slug, ORG_OFF)
    h.next.push('unknown')
    await statusCancel(slug, ORG_OFF)
    const id = ao.eventCancelledOutboxId(slug, await cancelledAtOf(slug), a.id)
    await drainAll(); await drainAll()
    expect(await box(id)).toMatchObject({ status: 'unconfirmed' })
    expect(sends(a.email)).toHaveLength(1)
  }, T)

  it('a non-cancellation status action never starts cancellation protection', async () => {
    const slug = `${P}-ev-close`
    await seedEvent(slug, ORG_OFF)
    await seedReg(slug, ORG_OFF)
    expect((await statusCancel(slug, ORG_OFF, 'close_registrations')).status).toBe(200)
    expect((await db.collection('eventCancellationProtection').doc(slug).get()).exists).toBe(false)
    await drainAll()
    expect(sends()).toHaveLength(0)
  }, T)
})

export type _Unused = Script
