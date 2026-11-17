// EMAIL-REL-5 — on REAL Firestore (private emulator project): the organizer "Registration Confirmations" preference
// through the REAL registration creation + outbox worker, and the REAL suppression list against the REAL SES provider
// (its AWS client replaced by a recorder — nothing leaves the machine). Stubbed: the email ENGINE's send (recorded),
// the WhatsApp confirmation (recorded), next/server after().

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `er5${process.pid}`

const h = vi.hoisted(() => ({
  sends: [] as Array<{ type: string; to: string }>,
  whatsapp: [] as string[],
  afters: [] as Array<() => unknown>,
}))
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

describeEmu('EMAIL-REL-5 · preferences and suppression', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let outbox: typeof import('@/lib/notifications/outbox')
  let ao: typeof import('@/lib/notifications/attendeeOutbox')
  let regs: typeof import('@/lib/firebase/firestore/registrations')
  const ORG_OFF = `${P}-org-off`, ORG_LEGACY = `${P}-org-legacy`
  let n = 0

  const tick = () => new Promise(r => setTimeout(r, 60))
  const flush = async () => { for (let i = 0; i < 5; i++) { await tick(); if (!h.afters.length) break; while (h.afters.length) await h.afters.shift()!() } }
  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  async function seedEvent(slug: string, org: string) {
    await db.collection('events').doc(slug).set({
      slug, uid: org, draftId: slug, lifecycleStatus: 'published', totalCapacity: null, capacityPlan: 'unlimited', planType: 'paid_event',
      eventDetails: { info: { name: `Event ${slug}` }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02', startTime: '06:00', endTime: '12:00', timezone: 'Asia/Kolkata' }, venue: { type: 'physical', physical: { name: 'Marina', city: 'Chennai' } } },
      pricing: { passes: [{ id: 'p1', name: '5K', price: 0, status: 'active', unlimited: true, quantity: null }] },
      registrationForm: { sections: [], conditionalRules: [], registrationRules: {} }, accessControl: { type: 'public', confirmationMode: 'auto' },
    })
  }
  const register = (slug: string, org: string, o: Record<string, unknown> = {}) => {
    const email = `att.${P}.${++n}@example.co`
    return regs.createRegistration({
      eventSlug: slug, passId: 'p1', passName: '5K', passCapacity: null, eventName: `Event ${slug}`, organizerUid: org, limitPerEmail: false, limitPerMobile: false,
      registrationSource: 'walkin', stageConfirmationEmail: true, approvalMode: 'auto', attendee: { name: `A ${n}`, email }, paymentStatusOverride: 'not_required', ...o,
    } as never).then(r => ({ ...r, email }))
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    outbox = await import('@/lib/notifications/outbox')
    ao = await import('@/lib/notifications/attendeeOutbox')
    regs = await import('@/lib/firebase/firestore/registrations')
    await db.doc(`users/${ORG_OFF}`).set({ uid: ORG_OFF, role: 'organizer', accountStatus: 'active', email: `${ORG_OFF}@example.co`, communications: { sendRegistrationConfirmation: false, sendEventUpdates: true } })
    await db.doc(`users/${ORG_LEGACY}`).set({ uid: ORG_LEGACY, role: 'organizer', accountStatus: 'active', email: `${ORG_LEGACY}@example.co` })   // no communications field
    await seedEvent(`${P}-off`, ORG_OFF)
    await seedEvent(`${P}-legacy`, ORG_LEGACY)
    void FS
  }, T)
  beforeEach(async () => { await flush(); h.afters.length = 0; h.sends.length = 0; h.whatsapp.length = 0 })
  afterAll(async () => {
    for (const c of ['registrations', 'notificationOutbox', 'emailLogs', 'events', 'users', 'registrationCounters', 'emailSuppressionList', 'emailSuppressionAudit']) {
      const snap = await db.collection(c).get()
      for (const d of snap.docs) if (d.id.includes(P) || JSON.stringify(d.data()).includes(P)) await d.ref.delete().catch(() => null)
    }
  }, T)

  it('confirmations OFF: a free registration gets NO confirmation email (WhatsApp still attempted); a paid one still does', async () => {
    const free = await register(`${P}-off`, ORG_OFF)
    const paid = await register(`${P}-off`, ORG_OFF, { amountPaise: 50_000, paymentStatusOverride: 'paid', paymentMethod: 'cash' })
    for (const r of [free, paid]) await outbox.deliverOutboxMessage(ao.confirmationOutboxId(r.registrationId))
    expect(await box(ao.confirmationOutboxId(free.registrationId))).toMatchObject({ status: 'skipped', skipReason: 'organizer_disabled_confirmations' })
    expect(h.sends.filter(s => s.type === 'REGISTRATION_CONFIRMATION').map(s => s.to)).toEqual([paid.email])
    expect(h.whatsapp).toContain(free.registrationId)
  }, T)

  it('a legacy organizer with no preference fields keeps today\'s behaviour (sent)', async () => {
    const r = await register(`${P}-legacy`, ORG_LEGACY)
    expect(await outbox.deliverOutboxMessage(ao.confirmationOutboxId(r.registrationId))).toBe('sent')
    expect(h.sends.filter(s => s.type === 'REGISTRATION_CONFIRMATION').map(s => s.to)).toEqual([r.email])
  }, T)

  it('provider suppression: a hard-bounced address is not emailed; a MARKETING unsubscribe does not block transactional mail', async () => {
    const { suppressEmailPlatformWide, optOutOfOrganizer } = await import('@/lib/firebase/firestore/emailSuppressionList')
    const { SESProvider } = await import('@/lib/email/ses')
    const raw: string[] = []
    const ses = new SESProvider({ send: async (c: { input: { Content: { Raw: { Data: Uint8Array } } } }) => { raw.push(Buffer.from(c.input.Content.Raw.Data).toString('utf8')); return { MessageId: 'x' } } } as never, 'noreply@registerdesk.in', 'RegisterDesk')
    const bounced = `bounced.${P}@example.co`, unsub = `unsub.${P}@example.co`
    await suppressEmailPlatformWide(bounced, 'bounce')
    await optOutOfOrganizer(unsub, ORG_LEGACY, { source: 'unsubscribe_link' })
    expect(await ses.sendCustomEmail({ to: bounced, subject: 'Your ticket', html: '<p>x</p>' })).toMatchObject({ success: false, suppressed: true })
    expect(await ses.sendCustomEmail({ to: unsub, subject: 'Your ticket', html: '<p>x</p>' })).toMatchObject({ success: true })
    expect(raw).toHaveLength(1)
    expect(raw[0]).toContain(`To: ${unsub}`)
  }, T)
})
