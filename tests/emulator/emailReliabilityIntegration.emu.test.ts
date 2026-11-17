// INTEGRATION (Email Reliability × Combined Release) — the REAL walk-in route of the Combined Release (complimentary
// admissions, audit + history in the transaction, idempotency) with Email Reliability's durable confirmation, on REAL
// Firestore (private emulator project), delivered by the REAL outbox worker. Stubbed: the caller (verifyCaller), the
// email ENGINE's send (recorded), the WhatsApp confirmation (recorded), webhooks / CRM, next/server after().
//
//   Registration Confirmations   ON (legacy: no saved setting)    OFF
//     free walk-in                send                              suppressed
//     complimentary walk-in       send                              suppressed
//     paid (cash) walk-in         send                              send (always)
//   An idempotent replay of a walk-in stages and sends nothing more.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const PID = `ei${process.pid}`
const ORG_ON = `ei-on-${PID}`, ORG_OFF = `ei-off-${PID}`
const EV_ON = `ei-ev-on-${PID}`, EV_OFF = `ei-ev-off-${PID}`

const h = vi.hoisted(() => ({
  uid: null as string | null,
  sends: [] as Array<{ type: string; to: string }>,
  whatsapp: [] as string[],
  afters: [] as Array<() => unknown>,
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.uid ? { uid: h.uid, email: null } : null) }))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (type: string, p: Record<string, unknown>) => { h.sends.push({ type, to: String(p.to) }); return { success: true } },
    },
  }
})
vi.mock('@/lib/registrations/sendWhatsAppConfirmation', () => ({ sendWhatsAppConfirmation: async (a: { registrationId: string }) => { h.whatsapp.push(a.registrationId) } }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => { h.afters.push(fn) } }))

describeEmu('INTEGRATION · walk-in confirmations under the organizer setting', () => {
  let db: import('firebase-admin/firestore').Firestore
  let walkinPOST: (req: NextRequest) => Promise<Response>
  let outbox: typeof import('@/lib/notifications/outbox')
  let ao: typeof import('@/lib/notifications/attendeeOutbox')
  const docs: string[] = []
  let n = 0

  const tick = () => new Promise(r => setTimeout(r, 60))
  const flush = async () => { for (let i = 0; i < 5; i++) { await tick(); if (!h.afters.length) break; while (h.afters.length) await h.afters.shift()!() } }
  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  const confirmationsTo = (email: string) => h.sends.filter(s => s.type === 'REGISTRATION_CONFIRMATION' && s.to === email)
  async function walkin(as: string, slug: string, body: Record<string, unknown>) {
    h.uid = as
    const res = await walkinPOST(new NextRequest('http://localhost/api/checkin/walkin', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug, name: `Walk ${++n}`, ...body }),
    }))
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  const email = (tag: string) => `${tag}.${n + 1}.${PID}@test.local`
  /** Delivers the walk-in's confirmation and reports what the outbox settled. */
  async function deliver(registrationId: string) {
    await flush()
    await outbox.deliverOutboxMessage(ao.confirmationOutboxId(registrationId))
    return box(ao.confirmationOutboxId(registrationId))
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: walkinPOST } = await import('@/app/api/checkin/walkin/route'))
    outbox = await import('@/lib/notifications/outbox')
    ao = await import('@/lib/notifications/attendeeOutbox')
    const passes = [
      { id: 'p-free', name: 'General', price: 0,   unlimited: true, quantity: null },
      { id: 'p-paid', name: 'VIP',     price: 500, unlimited: true, quantity: null },
    ]
    const seed = async (owner: string, ev: string, communications?: Record<string, boolean>) => {
      docs.push(`users/${owner}`, `users/${owner}/eventDrafts/${ev}`, `events/${ev}`, `identifierConfigs/${ev}`)
      await Promise.all([
        db.doc(`users/${owner}`).set({ uid: owner, role: 'organizer', accountStatus: 'active', workspaceOwner: true, email: `${owner}@test.local`, ...(communications ? { communications } : {}) }),
        db.doc(`users/${owner}/eventDrafts/${ev}`).set({ status: 'published', eventDetails: { seo: { urlSlug: ev }, info: { name: `Event ${ev}` } }, registrationForm: { fields: [], registrationRules: {} }, pricing: { passes } }),
        db.doc(`events/${ev}`).set({ uid: owner, lifecycleStatus: 'published', eventDetails: { seo: { urlSlug: ev }, info: { name: `Event ${ev}` } }, registrationForm: { fields: [], registrationRules: {} }, pricing: { passes } }),
        db.doc(`identifierConfigs/${ev}`).set({ eventSlug: ev, enabled: false }),
      ])
    }
    await seed(ORG_ON, EV_ON)                                                      // legacy: no saved preference
    await seed(ORG_OFF, EV_OFF, { sendRegistrationConfirmation: false, sendEventUpdates: true, sendEventCancellation: true, sendCertificateEmails: true })
  }, T)
  beforeEach(async () => { await flush(); h.afters.length = 0; h.sends.length = 0; h.whatsapp.length = 0 })
  afterAll(async () => {
    for (const c of ['registrations', 'notificationOutbox', 'freeRegIdempotencyKeys', 'ticketCodeClaims', 'emailLogs']) {
      const s = await db.collection(c).get()
      for (const d of s.docs) if (d.id.includes(PID) || JSON.stringify(d.data()).includes(PID)) await d.ref.delete().catch(() => null)
    }
    for (const p of docs) await db.doc(p).delete().catch(() => null)
    for (const ev of [EV_ON, EV_OFF]) await db.doc(`registrationCounters/${ev}`).delete().catch(() => null)
  }, T)

  it('setting OFF: free and complimentary walk-ins get NO confirmation email (WhatsApp still attempted); a paid one does', async () => {
    const free = await walkin(ORG_OFF, EV_OFF, { passId: 'p-free', email: email('free'), paymentMode: 'free' })
    const comp = await walkin(ORG_OFF, EV_OFF, { passId: 'p-paid', email: email('comp'), paymentMode: 'complimentary', reason: 'Sponsor guest' })
    const paid = await walkin(ORG_OFF, EV_OFF, { passId: 'p-paid', email: email('cash'), paymentMode: 'cash', referenceNumber: 'R-1' })
    for (const r of [free, comp, paid]) expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(await deliver(free.body.registrationId as string)).toMatchObject({ status: 'skipped', skipReason: 'organizer_disabled_confirmations' })
    expect(await deliver(comp.body.registrationId as string)).toMatchObject({ status: 'skipped', skipReason: 'organizer_disabled_confirmations' })
    expect(await deliver(paid.body.registrationId as string)).toMatchObject({ status: 'sent' })
    expect(h.sends.filter(s => s.type === 'REGISTRATION_CONFIRMATION')).toHaveLength(1)
    expect(h.whatsapp).toEqual(expect.arrayContaining([free.body.registrationId, comp.body.registrationId]))
    // the Combined Release's complimentary record is intact alongside the staged confirmation
    expect((await db.doc(`registrations/${comp.body.registrationId}`).get()).get('complimentary.reason')).toBe('Sponsor guest')
  }, T)

  it('setting ON (legacy: none saved): free and complimentary walk-ins get their confirmation', async () => {
    const fe = email('free-on'), free = await walkin(ORG_ON, EV_ON, { passId: 'p-free', email: fe, paymentMode: 'free' })
    const ce = email('comp-on'), comp = await walkin(ORG_ON, EV_ON, { passId: 'p-paid', email: ce, paymentMode: 'complimentary', reason: 'Press pass' })
    expect(await deliver(free.body.registrationId as string)).toMatchObject({ status: 'sent' })
    expect(await deliver(comp.body.registrationId as string)).toMatchObject({ status: 'sent' })
    expect(confirmationsTo(fe)).toHaveLength(1)
    expect(confirmationsTo(ce)).toHaveLength(1)
  }, T)

  it('an idempotent walk-in replay returns the first registration and stages / sends nothing more', async () => {
    const key = `eikey${PID}`.slice(0, 40)
    const e = email('replay')
    const first = await walkin(ORG_ON, EV_ON, { passId: 'p-free', email: e, paymentMode: 'free', idempotencyKey: key })
    expect(first.status).toBe(201)
    await deliver(first.body.registrationId as string)
    const again = await walkin(ORG_ON, EV_ON, { passId: 'p-free', email: e, paymentMode: 'free', idempotencyKey: key })
    expect(again).toMatchObject({ status: 200, body: { idempotentReplay: true, registrationId: first.body.registrationId } })
    await flush()
    for (let i = 0; i < 3; i++) await outbox.drainOutbox(50)
    expect(confirmationsTo(e)).toHaveLength(1)
    const msgs = (await db.collection('notificationOutbox').where('audience.registrationId', '==', first.body.registrationId).get()).docs
    expect(msgs.map(d => d.id)).toEqual([ao.confirmationOutboxId(first.body.registrationId as string)])
  }, T)
})
