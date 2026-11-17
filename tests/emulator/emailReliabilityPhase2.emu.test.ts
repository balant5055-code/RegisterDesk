// EMAIL-REL-2 — complete attendee notifications, end to end on REAL Firestore (private emulator project): the REAL
// event-cancellation pass (protectCancelledEvent), the REAL update-notice job, the REAL settlement
// (settleCapturedRegistration) and approval, the REAL registration creation (walk-in / import style), the REAL donation
// completion, and the REAL outbox worker / cron drain. Stubbed: the email ENGINE (every send recorded, results scripted),
// WhatsApp, Razorpay (never called for money), Sentry. No provider is reachable.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `er2${process.pid}`

type SendResult = { success: boolean; error?: string; deliveryUnknown?: boolean; suppressed?: boolean }
const h = vi.hoisted(() => ({
  sends: [] as Array<{ type: string; to: string; p: Record<string, unknown> }>,
  failTo: new Map<string, number>(),
  delayMs: 0,
  /** after()-scheduled work, run only when a test flushes it (deterministic: nothing leaks into the next test) */
  afters: [] as Array<() => unknown>,
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (type: string, p: Record<string, unknown>): Promise<SendResult> => {
        if (h.delayMs) await new Promise(r => setTimeout(r, h.delayMs))
        h.sends.push({ type, to: String(p.to), p })
        const n = h.failTo.get(String(p.to)) ?? 0
        if (n > 0) { h.failTo.set(String(p.to), n - 1); return { success: false, error: 'throttled' } }
        return { success: true }
      },
    },
  }
})
vi.mock('@/lib/registrations/sendWhatsAppConfirmation', () => ({ sendWhatsAppConfirmation: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_er2', RAZORPAY_KEY_SECRET: 'x',
  razorpay: {
    orders: { fetchPayments: async () => ({ items: [] }) },
    payments: { fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }), refund: async () => { throw new Error('no refund in this suite') } },
  },
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => { h.afters.push(fn) } }))

describeEmu('EMAIL-REL-2 · complete attendee notifications', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let outbox: typeof import('@/lib/notifications/outbox')
  let ao: typeof import('@/lib/notifications/attendeeOutbox')
  let notices: typeof import('@/lib/notifications/attendeeEventNotices')
  let regs: typeof import('@/lib/firebase/firestore/registrations')
  const ORG = `${P}-org`, ORG_OFF = `${P}-org-off`
  let n = 0

  // Batch 7.1.1 — the outbox drain is emulator-wide, so a message another suite left pending can be delivered here. Every
  // recipient this suite seeds carries its namespace P; assertions read only those sends (each one still exact: a send to
  // ANY of this suite's addresses that should not happen is still counted and still fails).
  const sendsOf = (type: string, to?: string) => h.sends.filter(s => s.type === type && s.to.includes(P) && (to === undefined || s.to === to))
  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  // scheduling goes through a dynamic import, so after() work is queued a moment later: yield, then run until quiet
  const tick = () => new Promise(r => setTimeout(r, 60))
  const flush = async () => { for (let i = 0; i < 5; i++) { await tick(); if (!h.afters.length) break; while (h.afters.length) await h.afters.shift()!() } }
  const drainAll = async () => { await flush(); for (let i = 0; i < 4; i++) await outbox.drainOutbox(50) }

  async function seedEvent(slug: string, o: { org?: string; lifecycle?: string; approval?: 'auto' | 'manual'; price?: number } = {}) {
    await db.collection('events').doc(slug).set({
      slug, uid: o.org ?? ORG, draftId: slug, lifecycleStatus: o.lifecycle ?? 'published', totalCapacity: null, capacityPlan: 'unlimited', planType: 'paid_event',
      eventDetails: { info: { name: `Event ${slug}` }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02', startTime: '06:00', endTime: '12:00', timezone: 'Asia/Kolkata' }, venue: { type: 'physical', physical: { name: 'Marina', city: 'Chennai' } } },
      pricing: { passes: [{ id: 'p1', name: '5K', price: o.price ?? 0, status: 'active', unlimited: true, quantity: null }] },
      registrationForm: { sections: [], conditionalRules: [], registrationRules: {} },
      accessControl: { type: 'public', confirmationMode: o.approval ?? 'auto' },
    })
    await db.collection('registrationCounters').doc(slug).set({ eventSlug: slug, totalCount: 10, passCounts: { p1: 10 }, pendingCount: 5, revenuePaise: 0, statsVersion: 3 })
  }
  async function seedReg(slug: string, o: Record<string, unknown> = {}) {
    const id = `${P}-r${++n}`
    const email = `att.${P}.${n}@example.test`
    await db.collection('registrations').doc(id).set({
      id, eventSlug: slug, eventName: `Event ${slug}`, passId: 'p1', passName: '5K', organizerUid: (o.organizerUid as string) ?? ORG,
      attendee: { name: `Attendee ${n}`, email, phone: '' }, status: 'confirmed', paymentStatus: 'not_required', amount: 0,
      ticketCode: `RD-${String(n).padStart(8, '0')}`, registeredAt: FS.Timestamp.now(), ...o,
    })
    return { id, email }
  }
  async function cancelEvent(slug: string, reason: string) {
    const at = FS.Timestamp.fromMillis(Date.now())
    await db.collection('events').doc(slug).update({ lifecycleStatus: 'cancelled', cancelledAt: at, cancelReason: reason, cancelledBy: ORG })
    return at.toMillis()
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    outbox = await import('@/lib/notifications/outbox')
    ao = await import('@/lib/notifications/attendeeOutbox')
    notices = await import('@/lib/notifications/attendeeEventNotices')
    regs = await import('@/lib/firebase/firestore/registrations')
    await db.doc(`users/${ORG}`).set({ uid: ORG, role: 'organizer', accountStatus: 'active', workspaceOwner: true, email: `${ORG}@example.test` })
    await db.doc(`users/${ORG_OFF}`).set({ uid: ORG_OFF, role: 'organizer', accountStatus: 'active', workspaceOwner: true, communications: { sendEventCancellation: false, sendEventUpdates: false } })
  }, T)
  beforeEach(async () => { await flush(); h.afters.length = 0; h.sends.length = 0; h.failTo.clear(); h.delayMs = 0 })
  afterAll(async () => {
    for (const c of ['registrations', 'notificationOutbox', 'emailLogs', 'eventUpdateNotices', 'eventCancellationProtection', 'paymentIntents', 'donations', 'donationReceipts', 'donationPayments']) {
      const snap = await db.collection(c).get()
      for (const d of snap.docs) if (d.id.includes(P) || JSON.stringify(d.data()).includes(P)) await d.ref.delete().catch(() => null)
    }
  }, T)

  // ═══ Event cancellation ══════════════════════════════════════════════════════════════════════════
  describe('event cancelled', () => {
    it('every attendee who still holds a place is told once — with the reason, never a refund claim; others are not', async () => {
      const { protectCancelledEvent } = await import('@/lib/registrations/eventCancellationProtection')
      const slug = `${P}-ev-cancel`
      await seedEvent(slug)
      const a = await seedReg(slug)                                  // confirmed
      const b = await seedReg(slug, { status: 'pending' })           // awaiting approval
      const c = await seedReg(slug, { status: 'cancelled' })         // already cancelled on its own
      const other = await seedReg(`${P}-ev-other`)                   // another event
      const cancelledAtMs = await cancelEvent(slug, 'Venue unavailable')
      await protectCancelledEvent(slug, { budgetMs: 20_000 })
      for (const r of [a, b]) expect(await box(ao.eventCancelledOutboxId(slug, cancelledAtMs, r.id)), r.id).toBeDefined()
      for (const r of [c, other]) expect(await box(ao.eventCancelledOutboxId(slug, cancelledAtMs, r.id)), r.id).toBeUndefined()
      await drainAll()
      expect(sendsOf('EVENT_CANCELLED').map(s => s.to).sort()).toEqual([a.email, b.email].sort())
      expect(sendsOf('EVENT_CANCELLED', a.email)[0].p).toMatchObject({ eventName: `Event ${slug}`, cancelReason: 'Venue unavailable' })
      // the pass re-run (cron) creates nothing new and sends nothing again
      await db.collection('eventCancellationProtection').doc(slug).update({ status: 'running', cursor: null })
      await protectCancelledEvent(slug, { budgetMs: 20_000 })
      await drainAll()
      expect(sendsOf('EVENT_CANCELLED')).toHaveLength(2)
    }, T)

    it('one recipient\'s failure never blocks another; the failed one keeps retryable state and is delivered later', async () => {
      const { protectCancelledEvent } = await import('@/lib/registrations/eventCancellationProtection')
      const slug = `${P}-ev-iso`
      await seedEvent(slug)
      const a = await seedReg(slug), b = await seedReg(slug)
      h.failTo.set(a.email, 1)
      const at = await cancelEvent(slug, 'Storm')
      await protectCancelledEvent(slug, { budgetMs: 20_000 })
      await flush()
      expect(sendsOf('EVENT_CANCELLED', b.email)).toHaveLength(1)
      const failed = await box(ao.eventCancelledOutboxId(slug, at, a.id))
      expect(failed).toMatchObject({ status: 'pending', attempts: 1 })
      await db.collection('notificationOutbox').doc(ao.eventCancelledOutboxId(slug, at, a.id)).update({ nextAttemptAt: FS.Timestamp.now() })
      await outbox.drainOutbox(50)
      expect(sendsOf('EVENT_CANCELLED', a.email)).toHaveLength(2)    // the failed attempt + the delivered one
      expect(await box(ao.eventCancelledOutboxId(slug, at, a.id))).toMatchObject({ status: 'sent' })
    }, T)

    // Phase 5F.1 (documented correction) — the cancellation notice is MANDATORY: the legacy setting no longer suppresses it
    it('the organizer\'s legacy "event cancellation" setting OFF ⇒ the notice is STILL staged and sent', async () => {
      const { protectCancelledEvent } = await import('@/lib/registrations/eventCancellationProtection')
      const slug = `${P}-ev-off`
      await seedEvent(slug, { org: ORG_OFF })
      const a = await seedReg(slug, { organizerUid: ORG_OFF })
      const at = await cancelEvent(slug, 'x')
      await protectCancelledEvent(slug, { budgetMs: 20_000 })
      expect(await box(ao.eventCancelledOutboxId(slug, at, a.id))).toBeDefined()
      await drainAll()
      expect(sendsOf('EVENT_CANCELLED', a.email)).toHaveLength(1)
    }, T)

    it('an event restored before delivery is not announced as cancelled; concurrent workers send at most once', async () => {
      const slug = `${P}-ev-restored`
      await seedEvent(slug)
      const a = await seedReg(slug), b = await seedReg(slug)
      const at = await cancelEvent(slug, 'x')
      await notices.stageEventCancelledNotice(a.id, (await db.collection('registrations').doc(a.id).get()).data()!, slug, at)
      await notices.stageEventCancelledNotice(b.id, (await db.collection('registrations').doc(b.id).get()).data()!, slug, at)
      // concurrent workers on b's message → one email
      h.delayMs = 100
      await Promise.all([1, 2, 3].map(() => outbox.deliverOutboxMessage(ao.eventCancelledOutboxId(slug, at, b.id))))
      h.delayMs = 0
      expect(sendsOf('EVENT_CANCELLED', b.email)).toHaveLength(1)
      // restore → a's (still pending) message is skipped
      await db.collection('events').doc(slug).update({ lifecycleStatus: 'published' })
      expect(await outbox.deliverOutboxMessage(ao.eventCancelledOutboxId(slug, at, a.id))).toBe('skipped')
      expect(sendsOf('EVENT_CANCELLED', a.email)).toHaveLength(0)
    }, T)
  })

  // ═══ Event update ════════════════════════════════════════════════════════════════════════════════
  describe('event updated', () => {
    it('a material change of a live event tells confirmed attendees, with the changes; a re-save of the same change does not', async () => {
      const slug = `${P}-ev-upd`
      await seedEvent(slug)
      const a = await seedReg(slug), p = await seedReg(slug, { status: 'pending' }), x = await seedReg(slug, { status: 'cancelled' })
      const args = { eventSlug: slug, organizerUid: ORG, eventName: `Event ${slug}`, impactfulFields: ['startDate', 'venueName'], before: { startDate: '2099-01-01', venueName: 'Marina' }, after: { startDate: '2099-01-08', venueName: 'Besant Nagar' } }
      expect(await notices.queueEventUpdateNotice(args)).toBe('queued')
      expect(await notices.queueEventUpdateNotice(args)).toBe('duplicate')
      await drainAll()
      expect(sendsOf('EVENT_UPDATED').map(s => s.to)).toEqual([a.email])
      expect(sendsOf('EVENT_UPDATED', a.email)[0].p.changes).toEqual(['Date: 2099-01-01 → 2099-01-08', 'Venue: Marina → Besant Nagar'])
      void p; void x
      // a further change is a new notice
      expect(await notices.queueEventUpdateNotice({ ...args, after: { startDate: '2099-01-15', venueName: 'Besant Nagar' } })).toBe('queued')
      await drainAll()
      expect(sendsOf('EVENT_UPDATED', a.email)).toHaveLength(2)
    }, T)

    it('cosmetic edits, a setting OFF, or an event that is not live send nothing', async () => {
      const live = `${P}-ev-upd2`, draft = `${P}-ev-upd3`, off = `${P}-ev-upd4`
      await seedEvent(live); await seedEvent(draft, { lifecycle: 'unpublished' }); await seedEvent(off, { org: ORG_OFF })
      await seedReg(live); await seedReg(draft); await seedReg(off, { organizerUid: ORG_OFF })
      expect(await notices.queueEventUpdateNotice({ eventSlug: live, organizerUid: ORG, eventName: 'x', impactfulFields: [], before: { name: 'a' }, after: { name: 'b' } })).toBe('no_material_change')
      expect(await notices.queueEventUpdateNotice({ eventSlug: off, organizerUid: ORG_OFF, eventName: 'x', impactfulFields: ['startTime'], before: { startTime: '06:00' }, after: { startTime: '07:00' } })).toBe('disabled')
      expect(await notices.queueEventUpdateNotice({ eventSlug: draft, organizerUid: ORG, eventName: 'x', impactfulFields: ['startTime'], before: { startTime: '06:00' }, after: { startTime: '07:00' } })).toBe('queued')
      await drainAll()
      expect(sendsOf('EVENT_UPDATED')).toHaveLength(0)
      const nDoc = (await db.collection(notices.EVENT_UPDATE_NOTICES).where('eventSlug', '==', draft).get()).docs[0]
      expect(nDoc.get('status')).toBe('skipped_not_live')
    }, T)
  })

  // ═══ Paid, awaiting approval ═════════════════════════════════════════════════════════════════════
  describe('paid registration awaiting approval', () => {
    it('acknowledged once (payment received, not confirmed — no ticket); the approval then sends the confirmation', async () => {
      const { settleCapturedRegistration } = await import('@/lib/payments/settleCapturedRegistration')
      const slug = `${P}-ev-appr`
      await seedEvent(slug, { approval: 'manual', price: 100 })
      const orderId = `order_${P}_appr`
      const email = `payer.${P}@example.test`
      await db.collection('paymentIntents').doc(orderId).set({
        orderId, eventSlug: slug, passId: 'p1', passName: '5K', passCapacity: null, eventName: `Event ${slug}`, organizerUid: ORG,
        amount: 10000, currency: 'INR', provider: 'razorpay', approvalMode: 'manual', attendee: { name: 'Payer', email, formResponses: {} },
        status: 'created', createdAt: FS.Timestamp.now(), updatedAt: FS.Timestamp.now(),
      })
      const intentOf = async () => (await db.collection('paymentIntents').doc(orderId).get()).data() as never
      await settleCapturedRegistration({ orderId, paymentId: `pay_${P}_1`, intent: await intentOf(), source: 'verify' })
      // a duplicate (webhook after the browser return) never acknowledges twice
      await settleCapturedRegistration({ orderId, paymentId: `pay_${P}_1`, intent: await intentOf(), source: 'webhook' }).catch(() => undefined)
      await drainAll()
      expect(sendsOf('REGISTRATION_PENDING_APPROVAL', email)).toHaveLength(1)
      expect(sendsOf('REGISTRATION_CONFIRMATION', email)).toHaveLength(0)              // no premature ticket
      expect(sendsOf('REGISTRATION_PENDING_APPROVAL', email)[0].p).toMatchObject({ eventName: `Event ${slug}`, amountPaid: '₹100.00' })
      const regId = (await db.collection('paymentIntents').doc(orderId).get()).get('registrationId') as string
      expect((await db.collection('registrations').doc(regId).get()).get('status')).toBe('pending')
      // approval → the existing approval email (the confirmation with the ticket)
      await regs.approveRegistration(regId, ORG)
      await ao.deliverAttendeeNow(ao.confirmationOutboxId(regId))
      expect(sendsOf('REGISTRATION_APPROVED', email)).toHaveLength(1)
      // an acknowledgement still queued after approval is NOT sent (it would now mislead)
      await db.collection('notificationOutbox').doc(ao.pendingApprovalOutboxId(regId)).update({ status: 'pending', 'delivered': {}, nextAttemptAt: FS.Timestamp.now() })
      expect(await outbox.deliverOutboxMessage(ao.pendingApprovalOutboxId(regId))).toBe('skipped')
    }, T)
  })

  // ═══ Walk-in (an import sends nothing — RD-IMPORT-EMAIL-01, proven by registrationImportRules.emu) ═══
  describe('walk-in registrations', () => {
    it('a confirmed walk-in (paid or free) gets its confirmation; a manual-approval one does not', async () => {
      const slug = `${P}-ev-walk`
      await seedEvent(slug)
      const base = { eventSlug: slug, passId: 'p1', passName: '5K', passCapacity: null, eventName: `Event ${slug}`, organizerUid: ORG, limitPerEmail: false, limitPerMobile: false, registrationSource: 'walkin' as const, stageConfirmationEmail: true }
      const paid = await regs.createRegistration({ ...base, attendee: { name: 'Walk In', email: `walk.${P}@example.test` }, approvalMode: 'auto', amountPaise: 50000, paymentStatusOverride: 'paid', paymentMethod: 'cash' })
      const free = await regs.createRegistration({ ...base, attendee: { name: 'Free Walk In', email: `imp.${P}@example.test` }, approvalMode: 'auto', paymentStatusOverride: 'not_required' })
      const pend = await regs.createRegistration({ ...base, attendee: { name: 'Needs Approval', email: `pend.${P}@example.test` }, approvalMode: 'manual', paymentStatusOverride: 'not_required' })
      expect(await box(ao.confirmationOutboxId(pend.registrationId))).toBeUndefined()
      await drainAll()
      expect(sendsOf('REGISTRATION_CONFIRMATION').map(s => s.to).sort()).toEqual([`imp.${P}@example.test`, `walk.${P}@example.test`].sort())
      void paid; void free
    }, T)
  })

  // ═══ Bulk / legacy cancellation history ═══════════════════════════════════════════════════════════
  describe('bulk / legacy cancellation (the Phase 1 notice)', () => {
    it('cancel → restore → cancel through the bulk path: two notices, each delivered once', async () => {
      const slug = `${P}-ev-bulk`
      await seedEvent(slug)
      const r = await seedReg(slug)
      const a = await regs.cancelRegistration(r.id, ORG, { source: 'organizer_bulk', actorUid: ORG, reason: 'first', notifyAttendee: true })
      await regs.restoreRegistration(r.id, ORG)
      await new Promise(x => setTimeout(x, 5))
      const b = await regs.cancelRegistration(r.id, ORG, { source: 'organizer_legacy', actorUid: ORG, reason: 'second', notifyAttendee: true })
      expect(a.notificationOutboxId).not.toBe(b.notificationOutboxId)
      await drainAll()
      // the first cancellation was restored before its delivery → not announced; the second is
      expect(sendsOf('REGISTRATION_CANCELLED', r.email).map(s => s.p.reason)).toEqual(['second'])
      // a registration that was NOT cancelled (an error) stages nothing
      await expect(regs.cancelRegistration(r.id, ORG, { source: 'organizer_bulk', notifyAttendee: true })).rejects.toThrow()
    }, T)
  })

  // ═══ Donation receipts ═════════════════════════════════════════════════════════════════════════════
  describe('donation receipts', () => {
    async function seedDonation(slug: string, taxConfig: Record<string, unknown> | null) {
      await db.collection('donationCampaigns').doc(slug).set({ slug, uid: ORG, title: `Campaign ${slug}`, campaignDetails: { organizer: { name: 'Green Hands' }, ...(taxConfig ? { taxConfig } : {}) } })
      const id = `${P}-don${++n}`
      await db.collection('donations').doc(id).set({ id, campaignSlug: slug, campaignId: slug, organizerUid: ORG, donorName: 'Donor', donorEmail: `donor.${P}.${n}@example.test`, amountPaise: 50000, status: 'pending', paymentStatus: 'pending', razorpayOrderId: `order_${id}`, createdAt: FS.Timestamp.now() })
      return id
    }
    const gateway = { createOrder: async () => { throw new Error('unused') }, verifySignature: () => true }
    const complete = async (id: string, slug: string, is80G: boolean) => {
      const { completeDonation } = await import('@/lib/donations/donationService')
      const d = (await db.collection('donations').doc(id).get()).data()!
      return completeDonation({ donationId: id, razorpayOrderId: d.razorpayOrderId, razorpayPaymentId: `pay_${id}`, razorpaySignature: 'sig' }, gateway as never, {
        campaignSlug: slug, campaignTitle: `Campaign ${slug}`, organizerUid: ORG, donorName: 'Donor', donorEmail: d.donorEmail, amountPaise: 50000, amountRupees: 500, isAnonymous: false, is80G,
      } as never).catch((e: Error) => ({ error: e.message }))
    }
    it('a completed donation gets ONE receipt email (a repeat completion sends nothing more)', async () => {
      const slug = `${P}-camp-a`
      const id = await seedDonation(slug, null)
      const r1 = await complete(id, slug, false) as { receiptId: string }
      await complete(id, slug, false)                                    // the webhook after the browser verify
      await drainAll()
      const email = (await db.collection('donations').doc(id).get()).get('donorEmail')
      expect(sendsOf('DONATION_RECEIPT', email)).toHaveLength(1)
      expect(sendsOf('DONATION_RECEIPT', email)[0].p).toMatchObject({ receiptNumber: expect.stringMatching(/^RD-DON-/), amountRupees: 500, campaignTitle: `Campaign ${slug}` })
      expect(String(sendsOf('DONATION_RECEIPT', email)[0].p.downloadUrl)).toContain(`/api/donations/receipt/${r1.receiptId}?token=`)
    }, T)
    it('80G: the 80G receipt only with a complete, current 80G record; otherwise the standard receipt', async () => {
      const ok = `${P}-camp-80g`, expired = `${P}-camp-exp`
      const a = await seedDonation(ok, { enabled: true, organizationPan: 'AAATR1234F', registrationNumber: 'AAATR1234FE20214', certificateExpiry: '2099-03-31' })
      const b = await seedDonation(expired, { enabled: true, organizationPan: 'AAATR1234F', registrationNumber: 'AAATR1234FE20214', certificateExpiry: '2020-01-01' })
      await complete(a, ok, true); await complete(b, expired, true)
      await drainAll()
      const ea = (await db.collection('donations').doc(a).get()).get('donorEmail'), eb = (await db.collection('donations').doc(b).get()).get('donorEmail')
      expect(sendsOf('DONATION_80G_RECEIPT', ea)).toHaveLength(1)
      expect(sendsOf('DONATION_80G_RECEIPT', ea)[0].p).toMatchObject({ organizerPan: 'AAATR1234F', reg80GNumber: 'AAATR1234FE20214' })
      expect(sendsOf('DONATION_80G_RECEIPT', eb)).toHaveLength(0)
      expect(sendsOf('DONATION_RECEIPT', eb)).toHaveLength(1)            // never a tax claim the record does not support
    }, T)
    it('an incomplete / failed donation gets no receipt email', async () => {
      const slug = `${P}-camp-f`
      const id = await seedDonation(slug, null)
      await db.collection('donations').doc(id).update({ status: 'refunded' })
      expect(await complete(id, slug, false)).toMatchObject({ error: expect.any(String) })
      await drainAll()
      expect(sendsOf('DONATION_RECEIPT')).toHaveLength(0)
    }, T)
  })
})
