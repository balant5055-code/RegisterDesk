// PL-A8C — free-registration and approval confirmations on the durable attendee outbox (PL-A8B), over real Firestore
// (private namespace) and the REAL transactions: createRegistration (stageConfirmationEmail — the public submit's
// opt-in), approveRegistration, rejectRegistration, and the REAL outbox worker. Stubbed: the email ENGINE (every
// "send" recorded, nothing leaves) and the WhatsApp sender (counted). No production service is touched.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `pa8c${process.pid}`

type SendResult = { success: boolean; error?: string; deliveryUnknown?: boolean }
const h = vi.hoisted(() => ({
  sends: [] as Array<{ type: string; to: string; registrationId?: string }>,
  next: [] as Array<SendResult | 'throw'>,
  whatsapp: [] as string[],
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (type: string, p: Record<string, unknown>) => {
        const r = h.next.shift() ?? { success: true }
        h.sends.push({ type, to: String(p.to), registrationId: p.registrationId as string | undefined })
        if (r === 'throw') throw new Error('provider down')
        return r
      },
    },
  }
})
vi.mock('@/lib/registrations/sendWhatsAppConfirmation', () => ({
  sendWhatsAppConfirmation: async (a: { registrationId: string }) => { h.whatsapp.push(a.registrationId) },
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))

describeEmu('PL-A8C · free + approval confirmations on the durable outbox', () => {
  let db: import('firebase-admin/firestore').Firestore
  let regs: typeof import('@/lib/firebase/firestore/registrations')
  let outbox: typeof import('@/lib/notifications/outbox')
  const OWNER = `${P}-owner`
  let n = 0

  async function seedEvent(passQuantity: number | null = null) {
    const slug = `${P}-ev-${++n}`
    await db.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-d`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: null,
      pricing: { passes: [{ id: 'p1', name: 'General', price: 0, unlimited: passQuantity === null, quantity: passQuantity }] },
      eventDetails: { info: { name: 'PL-A8C Event' }, schedule: { startDate: '2099-12-31', startTime: '09:00', timezone: 'Asia/Kolkata' } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: 'auto' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 2 })
    return slug
  }
  type Input = Parameters<typeof regs.createRegistration>[0]
  const input = (slug: string, o: Partial<Input> = {}): Input => ({
    eventSlug: slug, passId: 'p1', passName: 'General', passCapacity: null, eventName: 'PL-A8C Event', organizerUid: OWNER,
    attendee: { name: 'Asha Synthetic', email: `asha.${P}.${++n}@example.test` },
    approvalMode: 'auto', registrationSource: 'online', paymentStatusOverride: 'not_required', amountPaise: 0, ...o,
  })
  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  const allBoxes = async () => (await db.collection('notificationOutbox').get()).size

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    regs = await import('@/lib/firebase/firestore/registrations')
    outbox = await import('@/lib/notifications/outbox')
  }, T)
  beforeEach(() => { h.sends.length = 0; h.next.length = 0; h.whatsapp.length = 0 })

  // ── free registration ─────────────────────────────────────────────────────────────────────────────
  describe('free registration (createRegistration, the submit opt-in)', () => {
    it('a CONFIRMED free registration stages exactly one confirmation; delivered once, with its WhatsApp once', async () => {
      const slug = await seedEvent()
      const i = input(slug, { stageConfirmationEmail: true, idempotencyKey: `${P}-idem-1` })
      const r = await regs.createRegistration(i)
      const id = `reg_confirm_${r.registrationId}`
      expect(await box(id)).toMatchObject({ status: 'pending', audience: { kind: 'attendee', notification: 'registration_confirmation', registrationId: r.registrationId } })
      expect(await outbox.deliverOutboxMessage(id)).toBe('sent')
      expect(await outbox.deliverOutboxMessage(id)).toBe('done')
      expect(h.sends).toEqual([expect.objectContaining({ type: 'REGISTRATION_CONFIRMATION', to: i.attendee.email, registrationId: r.registrationId })])
      expect(h.whatsapp).toEqual([r.registrationId])
      // 🔒 references only
      const json = JSON.stringify(await box(id))
      expect(json).not.toContain(i.attendee.email)
      expect(json).not.toContain('Asha')
    }, T)

    it('a duplicate submission (same idempotency key) is answered from the first registration — no second message', async () => {
      const slug = await seedEvent()
      const i = input(slug, { stageConfirmationEmail: true, idempotencyKey: `${P}-idem-dup` })
      const first = await regs.createRegistration(i)
      const before = await allBoxes()
      await expect(regs.createRegistration(i)).rejects.toMatchObject({ name: 'IdempotencyHitError', registrationId: first.registrationId })
      expect(await allBoxes()).toBe(before)
    }, T)

    it('concurrent identical submissions → one registration, one message', async () => {
      const slug = await seedEvent()
      const i = input(slug, { stageConfirmationEmail: true, idempotencyKey: `${P}-idem-race` })
      const before = await allBoxes()
      const out = await Promise.allSettled([regs.createRegistration(i), regs.createRegistration(i), regs.createRegistration(i)])
      expect(out.filter(o => o.status === 'fulfilled').length).toBe(1)
      expect(await allBoxes()).toBe(before + 1)
    }, T)

    it('a PENDING (manual approval) registration stages nothing', async () => {
      const slug = await seedEvent()
      const before = await allBoxes()
      const r = await regs.createRegistration(input(slug, { stageConfirmationEmail: true, approvalMode: 'manual' }))
      expect((await db.doc(`registrations/${r.registrationId}`).get()).get('status')).toBe('pending')
      expect(await box(`reg_confirm_${r.registrationId}`)).toBeUndefined()
      expect(await allBoxes()).toBe(before)
    }, T)

    it('a FAILED registration transaction (duplicate email claim) stages nothing', async () => {
      const slug = await seedEvent()
      const email = `dup.${P}@example.test`
      await regs.createRegistration(input(slug, { stageConfirmationEmail: true, limitPerEmail: true, attendee: { name: 'A', email } }))
      const before = await allBoxes()
      await expect(regs.createRegistration(input(slug, { stageConfirmationEmail: true, limitPerEmail: true, attendee: { name: 'B', email } })))
        .rejects.toMatchObject({ name: 'DuplicateRegistrationError' })
      expect(await allBoxes()).toBe(before)
    }, T)

    it('walk-in / import (no opt-in) never stage a confirmation — unchanged: they never sent one', async () => {
      const slug = await seedEvent()
      const before = await allBoxes()
      // INTEGRATION — the Combined Release requires a complimentary registration to carry its reason, the granting
      // operator and its audit record (ComplimentaryAuditRequiredError otherwise): the fixture now supplies them, as the
      // walk-in route does. What this case pins is unchanged: without the opt-in, nothing is staged.
      await regs.createRegistration(input(slug, {
        registrationSource: 'walkin', paymentMethod: 'complimentary',
        complimentary: { reason: 'Sponsor guest', grantedBy: OWNER },
        auditOnCreate: { action: 'walkin_created', actor: OWNER, actorType: 'organizer', workspaceUid: OWNER },
      }))
      await regs.createRegistration(input(slug, { registrationSource: 'walkin', idempotencyKey: `imp_${P}_x` }))
      expect(await allBoxes()).toBe(before)
      // ...and the requirement itself still holds: no reason → refused before anything is written
      await expect(regs.createRegistration(input(slug, { registrationSource: 'walkin', paymentMethod: 'complimentary' })))
        .rejects.toMatchObject({ name: 'ComplimentaryAuditRequiredError' })
      expect(await allBoxes()).toBe(before)
    }, T)

    it('an email failure never undoes the registration; the message is retried by the cron', async () => {
      const slug = await seedEvent()
      const r = await regs.createRegistration(input(slug, { stageConfirmationEmail: true }))
      const id = `reg_confirm_${r.registrationId}`
      h.next.push('throw')
      expect(await outbox.deliverOutboxMessage(id)).toBe('retry')
      expect((await db.doc(`registrations/${r.registrationId}`).get()).data()).toMatchObject({ status: 'confirmed' })
      expect(await box(id)).toMatchObject({ status: 'pending', attempts: 1 })
      await outbox.drainOutbox(50, Date.now() + 2 * 60_000)
      expect(await box(id)).toMatchObject({ status: 'sent' })
    }, T)
  })

  // ── approval ──────────────────────────────────────────────────────────────────────────────────────
  describe('approval (approveRegistration — the single and bulk approve routes)', () => {
    const pending = async (slug: string) =>
      (await regs.createRegistration(input(slug, { stageConfirmationEmail: true, approvalMode: 'manual' }))).registrationId

    it('approval stages exactly one message (REGISTRATION_APPROVED); delivered once; no WhatsApp from the outbox (the approval queue owns it)', async () => {
      const slug = await seedEvent()
      const id = await pending(slug)
      await regs.approveRegistration(id, OWNER)
      const m = await box(`reg_confirm_${id}`)
      expect(m).toMatchObject({ status: 'pending', audience: { kind: 'attendee', notification: 'registration_approved', registrationId: id } })
      expect((await db.doc(`registrations/${id}`).get()).get('approvalWhatsAppState')).toBe('queued')   // unchanged
      expect(await outbox.deliverOutboxMessage(`reg_confirm_${id}`)).toBe('sent')
      expect(h.sends).toEqual([expect.objectContaining({ type: 'REGISTRATION_APPROVED', registrationId: id })])
      expect(h.whatsapp).toEqual([])
    }, T)

    it('a repeated approval is refused before any write — still one message', async () => {
      const slug = await seedEvent()
      const id = await pending(slug)
      await regs.approveRegistration(id, OWNER)
      const before = await allBoxes()
      await expect(regs.approveRegistration(id, OWNER)).rejects.toMatchObject({ name: 'NotPendingError' })
      expect(await allBoxes()).toBe(before)
    }, T)

    it('concurrent approvals → exactly one succeeds, exactly one message', async () => {
      const slug = await seedEvent()
      const id = await pending(slug)
      const before = await allBoxes()
      const out = await Promise.allSettled([regs.approveRegistration(id, OWNER), regs.approveRegistration(id, OWNER), regs.approveRegistration(id, OWNER)])
      expect(out.filter(o => o.status === 'fulfilled').length).toBe(1)
      expect(await allBoxes()).toBe(before + 1)
      expect((await box(`reg_confirm_${id}`))?.audience).toMatchObject({ notification: 'registration_approved' })
    }, T)

    it('a rejection stages no confirmation', async () => {
      const slug = await seedEvent()
      const id = await pending(slug)
      const before = await allBoxes()
      await regs.rejectRegistration(id, OWNER)
      expect((await db.doc(`registrations/${id}`).get()).get('status')).toBe('rejected')
      expect(await allBoxes()).toBe(before)
    }, T)

    it('a FAILED approval (pass full) stages nothing and leaves the registration pending', async () => {
      const slug = await seedEvent(1)
      const id = await pending(slug)                                              // pending: not a seat yet
      await regs.createRegistration(input(slug, { passCapacity: 1 }))            // a confirmed one takes the only seat
      const before = await allBoxes()
      await expect(regs.approveRegistration(id, OWNER)).rejects.toMatchObject({ name: 'CapacityBlocksApprovalError' })
      expect((await db.doc(`registrations/${id}`).get()).get('status')).toBe('pending')
      expect(await allBoxes()).toBe(before)
    }, T)

    it('an approved registration later cancelled before delivery gets no email (skipped)', async () => {
      const slug = await seedEvent()
      const id = await pending(slug)
      await regs.approveRegistration(id, OWNER)
      await db.doc(`registrations/${id}`).update({ status: 'cancelled' })
      expect(await outbox.deliverOutboxMessage(`reg_confirm_${id}`)).toBe('skipped')
      expect(h.sends).toEqual([])
    }, T)
  })
})
