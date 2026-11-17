// PL-A8B — durable attendee notifications on the EXISTING outbox, over real Firestore (private namespace), the REAL
// settlement (settleCapturedRegistration), the REAL refund transitions (finalizePendingRegistrationRefund,
// claimRefundSideEffects, accumulatePaymentRefund, completeManualRefund) and the REAL outbox worker (deliverOutboxMessage /
// drainOutbox). Stubbed: the email ENGINE (no email leaves — every "send" is recorded), the WhatsApp sender (counted),
// Razorpay (never asked to refund), Sentry. No production service is touched.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { Timestamp } from 'firebase-admin/firestore'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `pa8b${process.pid}`

type SendResult = { success: boolean; error?: string; deliveryUnknown?: boolean; suppressed?: boolean }
const h = vi.hoisted(() => ({
  sends: [] as Array<{ type: string; to: string; refundAmount?: number; refundId?: string; registrationId?: string }>,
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
        h.sends.push({ type, to: String(p.to), refundAmount: p.refundAmount as number | undefined, refundId: p.refundId as string | undefined, registrationId: p.registrationId as string | undefined })
        if (r === 'throw') throw new Error(`smtp down for ${String(p.to)}`)
        return r
      },
    },
  }
})
vi.mock('@/lib/registrations/sendWhatsAppConfirmation', () => ({
  sendWhatsAppConfirmation: async (a: { registrationId: string }) => { h.whatsapp.push(a.registrationId) },
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_pa8b', RAZORPAY_KEY_SECRET: 'x',
  razorpay: {
    orders: { fetchPayments: async () => ({ items: [] }) },
    payments: {
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
      refund: async () => { throw new Error('no gateway refund may be created in this suite') },
    },
  },
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))   // delivery is driven explicitly below

describeEmu('PL-A8B · durable attendee notifications', () => {
  let db: import('firebase-admin/firestore').Firestore
  let settle: typeof import('@/lib/payments/settleCapturedRegistration').settleCapturedRegistration
  let refunds: typeof import('@/lib/refunds/registrationRefunds')
  let manual: typeof import('@/lib/refunds/manualRefunds')
  let outbox: typeof import('@/lib/notifications/outbox')
  let ao: typeof import('@/lib/notifications/attendeeOutbox')
  const SUPER = `${P}-super`
  const saved = process.env.ADMIN_UIDS
  let n = 0

  const SLUG = `${P}-ev`
  async function seedEvent(slug: string, approval: 'auto' | 'manual' = 'auto') {
    await db.collection('events').doc(slug).set({
      slug, uid: `${P}-org`, draftId: slug, lifecycleStatus: 'published', totalCapacity: null, capacityPlan: 'unlimited', planType: 'paid_event',
      eventDetails: { info: { name: 'PL-A8B Event' }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02', startTime: '09:00', endTime: '18:00', timezone: 'Asia/Kolkata' } },
      pricing: { passes: [{ id: 'p1', name: 'Pass A', price: 100, status: 'active', unlimited: true, quantity: null }] },
      registrationForm: { sections: [], conditionalRules: [], registrationRules: {} },
      accessControl: { type: 'public', confirmationMode: approval },
    })
    await db.collection('registrationCounters').doc(slug).set({ eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 3 })
  }
  async function seedIntent(slug = SLUG, extra: Record<string, unknown> = {}) {
    const orderId = `order_${P}_${++n}`
    const email = `attendee.${P}.${n}@example.test`
    await db.collection('paymentIntents').doc(orderId).set({
      orderId, eventSlug: slug, passId: 'p1', passName: 'Pass A', passCapacity: null, eventName: 'PL-A8B Event', organizerUid: `${P}-org`,
      amount: 10000, currency: 'INR', provider: 'razorpay', attendee: { name: 'Priya Synthetic', email, formResponses: {} },
      status: 'created', createdAt: Timestamp.now(), updatedAt: Timestamp.now(), ...extra,
    })
    return { orderId, email }
  }
  const intentOf = async (orderId: string) => (await db.collection('paymentIntents').doc(orderId).get()).data() as never
  const settleOne = async (orderId: string, paymentId: string) => settle({ orderId, paymentId, intent: await intentOf(orderId), source: 'verify' })
  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  const boxesFor = async (registrationId: string) =>
    (await db.collection('notificationOutbox').where('audience.registrationId', '==', registrationId).get()).docs.map(d => ({ id: d.id, ...d.data() }))

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    process.env.ADMIN_UIDS = SUPER
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ settleCapturedRegistration: settle } = await import('@/lib/payments/settleCapturedRegistration'))
    refunds = await import('@/lib/refunds/registrationRefunds')
    manual = await import('@/lib/refunds/manualRefunds')
    outbox = await import('@/lib/notifications/outbox')
    ao = await import('@/lib/notifications/attendeeOutbox')
    await seedEvent(SLUG)
    await seedEvent(`${SLUG}-appr`, 'manual')
  }, T)
  afterAll(() => { process.env.ADMIN_UIDS = saved })
  beforeEach(() => { h.sends.length = 0; h.next.length = 0; h.whatsapp.length = 0 })

  // ── confirmation ──────────────────────────────────────────────────────────────────────────────────
  describe('registration confirmation', () => {
    it('a successful settlement stages EXACTLY ONE confirmation, delivers it, and the replay stages / sends nothing more', async () => {
      const { orderId, email } = await seedIntent()
      const r = await settleOne(orderId, `pay_${P}_a`)
      expect(r.kind).toBe('settled')
      const regId = (r as { registrationId: string }).registrationId
      const msgs = await boxesFor(regId)
      expect(msgs.map(m => m.id)).toEqual([`reg_confirm_${regId}`])
      expect(msgs[0]).toMatchObject({ status: 'sent', delivered: { attendee: true } })
      expect(h.sends.filter(s => s.type === 'REGISTRATION_CONFIRMATION')).toEqual([expect.objectContaining({ to: email, registrationId: regId })])
      expect(h.whatsapp).toEqual([regId])
      // replays: the browser verify again, the webhook, a sweep — the intent gate returns before any write
      for (const src of ['verify', 'webhook', 'sweep'] as const) {
        const again = await settle({ orderId, paymentId: `pay_${P}_a`, intent: await intentOf(orderId), source: src })
        expect(again.kind).toBe('already_settled')
      }
      expect((await boxesFor(regId)).length).toBe(1)
      expect(h.sends.length).toBe(1)
      // a cron drain long after: a 'sent' message is never re-sent
      await outbox.drainOutbox(50, Date.now() + 24 * 3600_000)
      expect(h.sends.length).toBe(1)
    }, T)

    it('🔒 the outbox document holds references only — no attendee name, address, subject or body; no in-app item', async () => {
      const { orderId, email } = await seedIntent()
      const r = await settleOne(orderId, `pay_${P}_priv`)
      const regId = (r as { registrationId: string }).registrationId
      const doc = await box(`reg_confirm_${regId}`)
      const json = JSON.stringify(doc)
      expect(json).not.toContain(email)
      expect(json).not.toContain('Priya')
      expect(doc).not.toHaveProperty('subject')
      expect(doc).not.toHaveProperty('facts')
      expect(doc?.audience).toEqual({ kind: 'attendee', notification: 'registration_confirmation', registrationId: regId })
      expect((await db.collection('adminNotifications').doc(`reg_confirm_${regId}`).get()).exists).toBe(false)
    }, T)

    it('CRASH after the settlement commit: the message is already durable; the cron delivers it', async () => {
      const { orderId, email } = await seedIntent()
      h.next.push('throw')   // the inline delivery dies (provider down / process gone) — the settlement is unaffected
      const r = await settleOne(orderId, `pay_${P}_crash`)
      expect(r.kind).toBe('settled')
      const regId = (r as { registrationId: string }).registrationId
      const reg = (await db.collection('registrations').doc(regId).get()).data()!
      expect(reg).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' })           // money outcome untouched
      let m = await box(`reg_confirm_${regId}`)
      expect(m).toMatchObject({ status: 'pending', attempts: 1 })
      expect(String(m?.lastError)).not.toContain(email)                                      // scrubbed
      expect(String(m?.lastError)).toContain('[address]')
      const drained = await outbox.drainOutbox(50, Date.now() + 2 * 60_000)
      expect(drained.sent).toBeGreaterThanOrEqual(1)
      m = await box(`reg_confirm_${regId}`)
      expect(m).toMatchObject({ status: 'sent', delivered: { attendee: true } })
      expect(h.sends.filter(s => s.to === email).length).toBe(2)   // one failed attempt + one delivery
      expect(h.whatsapp.filter(x => x === regId).length).toBeGreaterThanOrEqual(1)          // its own once-guard dedupes
    }, T)

    it('a driver that died MID-SEND (lease lapsed, recipient in flight) is settled unconfirmed — never re-sent', async () => {
      const { orderId } = await seedIntent()
      h.next.push('throw')
      const r = await settleOne(orderId, `pay_${P}_lease`)
      const regId = (r as { registrationId: string }).registrationId
      const id = `reg_confirm_${regId}`
      await db.collection('notificationOutbox').doc(id).update({ status: 'sending', leaseId: 'dead-driver', leaseUntil: Timestamp.fromMillis(Date.now() - 1000), nextAttemptAt: Timestamp.fromMillis(Date.now() - 1000), 'inflight.attendee': 'dead-driver' })
      const before = h.sends.length
      await outbox.drainOutbox(50, Date.now())
      expect(await box(id)).toMatchObject({ status: 'unconfirmed', skipped: { attendee: 'unconfirmed' } })
      expect(h.sends.length).toBe(before)
    }, T)

    it('a lease still HELD by another driver is not taken (busy)', async () => {
      const { orderId } = await seedIntent()
      h.next.push('throw')
      const r = await settleOne(orderId, `pay_${P}_busy`)
      const id = `reg_confirm_${(r as { registrationId: string }).registrationId}`
      await db.collection('notificationOutbox').doc(id).update({ status: 'sending', leaseId: 'live', leaseUntil: Timestamp.fromMillis(Date.now() + 60_000) })
      expect(await outbox.deliverOutboxMessage(id)).toBe('busy')
    }, T)

    it('no definite answer from the provider → unconfirmed, and the cron never sends it again', async () => {
      const { orderId } = await seedIntent()
      h.next.push({ success: false, error: 'timeout', deliveryUnknown: true })
      const r = await settleOne(orderId, `pay_${P}_unk`)
      const regId = (r as { registrationId: string }).registrationId
      const id = `reg_confirm_${regId}`
      expect(await box(id)).toMatchObject({ status: 'unconfirmed' })
      const mine = () => h.sends.filter(s => s.registrationId === regId).length
      const before = mine()
      // (the drain may legitimately deliver OTHER due messages of this namespace; this one must not be sent again)
      await outbox.drainOutbox(50, Date.now() + 24 * 3600_000)
      expect(mine()).toBe(before)
      expect(await box(id)).toMatchObject({ status: 'unconfirmed' })
    }, T)

    it('a registration awaiting APPROVAL stages NO confirmation (it is confirmed by email when approved — unchanged)', async () => {
      const { orderId } = await seedIntent(`${SLUG}-appr`, { approvalMode: 'manual' })
      const r = await settleOne(orderId, `pay_${P}_appr`)
      const regId = (r as { registrationId: string }).registrationId
      expect((await db.collection('registrations').doc(regId).get()).get('status')).toBe('pending')
      // EMAIL-REL-2 — the ONLY message is the paid pending-approval acknowledgement (no ticket); never a confirmation
      expect((await boxesFor(regId)).map(b => b.id)).toEqual([`reg_pending_${regId}`])
      expect(await box(`reg_confirm_${regId}`)).toBeUndefined()
      expect(h.sends.map(s => s.type)).toEqual(['REGISTRATION_PENDING_APPROVAL'])
    }, T)

    it('a registration refunded before its confirmation was delivered gets NO confirmation (skipped, terminal)', async () => {
      const { orderId } = await seedIntent()
      h.next.push('throw')
      const r = await settleOne(orderId, `pay_${P}_late`)
      const regId = (r as { registrationId: string }).registrationId
      await db.collection('registrations').doc(regId).update({ paymentStatus: 'refunded' })
      const before = h.sends.length
      await outbox.drainOutbox(50, Date.now() + 2 * 60_000)
      expect(await box(`reg_confirm_${regId}`)).toMatchObject({ status: 'skipped', skipReason: 'payment_refunded' })
      expect(h.sends.length).toBe(before)
    }, T)

    it('a definite rejection is retried with backoff, then FAILED after the max attempts — observable, the registration untouched', async () => {
      const { orderId } = await seedIntent()
      for (let i = 0; i < 20; i++) h.next.push({ success: false, error: 'rejected by provider' })
      const r = await settleOne(orderId, `pay_${P}_fail`)
      const regId = (r as { registrationId: string }).registrationId
      const id = `reg_confirm_${regId}`
      let t = Date.now()
      for (let i = 0; i < outbox.OUTBOX_MAX_ATTEMPTS + 2; i++) { t += 13 * 3600_000; await outbox.drainOutbox(50, t) }
      expect(await box(id)).toMatchObject({ status: 'failed', attempts: outbox.OUTBOX_MAX_ATTEMPTS })
      expect((await db.collection('registrations').doc(regId).get()).data()).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' })
    }, T)
  })

  // ── refunds ───────────────────────────────────────────────────────────────────────────────────────
  describe('refund emails', () => {
    async function paidReg() {
      const { orderId, email } = await seedIntent()
      const paymentId = `pay_${P}_${++n}`
      const r = await settleOne(orderId, paymentId)
      h.sends.length = 0; h.whatsapp.length = 0
      return { orderId, email, paymentId, regId: (r as { registrationId: string }).registrationId }
    }
    const recordRefund = (refundId: string, s: { orderId: string; paymentId: string; regId: string }, amountPaise: number, status: 'pending' | 'processed' | 'failed' = 'pending') =>
      db.collection('registrationRefunds').doc(refundId).set({
        razorpayRefundId: refundId, gatewayPaymentId: s.paymentId, gatewayOrderId: s.orderId, amountPaise, status,
        origin: 'organizer', registrationId: s.regId, eventSlug: SLUG, organizerUid: `${P}-org`, createdAt: Timestamp.now(),
      })

    it('FULL in-app refund (finalize): exactly one email with THIS refund\'s amount; route + webhook racing → one', async () => {
      const s = await paidReg()
      await db.collection('registrations').doc(s.regId).update({ paymentStatus: 'refund_pending', refundClaim: { paymentId: s.paymentId, amountPaise: 10000 } })
      const refundId = `rfnd_${P}_full`
      await recordRefund(refundId, s, 10000)
      const [a, b] = await Promise.all([
        refunds.finalizePendingRegistrationRefund(s.regId, { refundId, amountPaise: 10000, gatewayPaymentId: s.paymentId }, { orderId: s.orderId }),
        refunds.finalizePendingRegistrationRefund(s.regId, { refundId, amountPaise: 10000, gatewayPaymentId: s.paymentId }, { orderId: s.orderId, claimRecord: true }),
      ])
      expect([a, b].filter(x => x === 'won').length).toBe(1)
      const msgs = await boxesFor(s.regId)
      expect(msgs.filter(m => m.id.startsWith('refund_email_')).map(m => m.id)).toEqual([`refund_email_${refundId}`])
      expect((msgs.find(m => m.id === `refund_email_${refundId}`) as Record<string, unknown>).audience)
        .toEqual({ kind: 'attendee', notification: 'refund_completed', registrationId: s.regId, refundId, refundAmountPaise: 10000, refundSource: 'gateway_full' })
      await outbox.deliverOutboxMessage(`refund_email_${refundId}`)
      await outbox.deliverOutboxMessage(`refund_email_${refundId}`)
      expect(h.sends.filter(x => x.type === 'REFUND_SUCCESS')).toEqual([expect.objectContaining({ to: s.email, refundAmount: 10000, refundId })])
      // a later redelivery of the event: the transition is not won again, nothing new is staged
      expect(await refunds.finalizePendingRegistrationRefund(s.regId, { refundId, amountPaise: 10000, gatewayPaymentId: s.paymentId }, { orderId: s.orderId })).toBe('already_refunded')
      expect((await boxesFor(s.regId)).filter(m => m.id.startsWith('refund_email_')).length).toBe(1)
    }, T)

    it('FULL refund made outside the app (webhook claim + markRegistration): one email; a replayed claim stages none', async () => {
      const s = await paidReg()
      const refundId = `rfnd_${P}_ext`
      await recordRefund(refundId, s, 10000)
      const c1 = await refunds.claimRefundSideEffects(refundId, { markRegistration: { registrationId: s.regId, refundAmountPaise: 10000 } })
      const c2 = await refunds.claimRefundSideEffects(refundId, { markRegistration: { registrationId: s.regId, refundAmountPaise: 10000 } })
      expect([c1.claimed, c2.claimed]).toEqual([true, false])
      expect((await boxesFor(s.regId)).filter(m => m.id.startsWith('refund_email_')).map(m => m.id)).toEqual([`refund_email_${refundId}`])
    }, T)

    it('PARTIAL processed refund (accumulate): one email for its own amount; the redelivered event stages none', async () => {
      const s = await paidReg()
      const refundId = `rfnd_${P}_part`
      await recordRefund(refundId, s, 2500, 'processed')
      const a1 = await refunds.accumulatePaymentRefund(s.orderId, refundId, 2500)
      const a2 = await refunds.accumulatePaymentRefund(s.orderId, refundId, 2500)
      expect(a1.kind).toBe('partial')
      expect(a2.kind).toBe('duplicate')
      const msgs = (await boxesFor(s.regId)).filter(m => m.id.startsWith('refund_email_'))
      expect(msgs.map(m => m.id)).toEqual([`refund_email_${refundId}`])
      expect((msgs[0] as Record<string, unknown>).audience).toMatchObject({ refundAmountPaise: 2500, refundSource: 'gateway_partial' })
      await outbox.deliverOutboxMessage(`refund_email_${refundId}`)
      expect(h.sends.filter(x => x.type === 'REFUND_SUCCESS')).toEqual([expect.objectContaining({ refundAmount: 2500, refundId })])
      expect((await db.collection('registrations').doc(s.regId).get()).get('paymentStatus')).toBe('paid')   // still a partial
    }, T)

    it('a refund recorded FAILED stages nothing; a pending (not processed) refund stages nothing', async () => {
      const s = await paidReg()
      const failed = `rfnd_${P}_failed`
      await recordRefund(failed, s, 2500, 'failed')
      expect((await refunds.accumulatePaymentRefund(s.orderId, failed, 2500)).kind).toBe('refund_failed')
      // pending: the registration is refund_pending, nothing finalized → no email
      await db.collection('registrations').doc(s.regId).update({ paymentStatus: 'refund_pending', refundClaim: { paymentId: s.paymentId, amountPaise: 10000 } })
      await recordRefund(`rfnd_${P}_pend`, s, 10000, 'pending')
      expect((await boxesFor(s.regId)).filter(m => m.id.startsWith('refund_email_'))).toEqual([])
      // finalize refuses a refund the gateway reported failed → still nothing
      await recordRefund(`rfnd_${P}_pf`, s, 10000, 'failed')
      expect(await refunds.finalizePendingRegistrationRefund(s.regId, { refundId: `rfnd_${P}_pf`, amountPaise: 10000, gatewayPaymentId: s.paymentId }, { orderId: s.orderId })).toBe('refund_failed')
      expect((await boxesFor(s.regId)).filter(m => m.id.startsWith('refund_email_'))).toEqual([])
    }, T)

    it('MANUAL refund (also every Cashfree refund): requested → nothing; completed → one email; completion replayed → none', async () => {
      const s = await paidReg()
      const q = await manual.requestManualRefund({ registrationId: s.regId, requestKey: `${P}mr${String(++n).padStart(6, '0')}`, amountPaise: 4000, method: 'upi',
        recipientName: 'Priya Synthetic', recipientDetail: 'synthetic@okaxis', reason: 'synthetic manual refund', adminUid: SUPER })
      expect(q.ok).toBe(true)
      if (!q.ok) return
      expect((await boxesFor(s.regId)).filter(m => m.id.startsWith('refund_email_'))).toEqual([])
      const c1 = await manual.completeManualRefund({ id: q.record.id, adminUid: SUPER, reference: `UTR${P}A1`, transferredOn: '2026-11-08', note: 'synthetic' })
      const c2 = await manual.completeManualRefund({ id: q.record.id, adminUid: SUPER, reference: `UTR${P}A1`, transferredOn: '2026-11-08', note: 'synthetic' })
      expect(c1.ok).toBe(true)
      expect((c2 as { duplicate?: boolean }).duplicate).toBe(true)
      const msgs = (await boxesFor(s.regId)).filter(m => m.id.startsWith('refund_email_'))
      expect(msgs.map(m => m.id)).toEqual([ao.refundEmailOutboxId(q.record.id)])
      expect((msgs[0] as Record<string, unknown>).audience).toMatchObject({ refundAmountPaise: 4000, refundSource: 'manual', refundId: q.record.id })
    }, T)

    it('an email failure never alters the refund: the registration stays refunded, the message retries', async () => {
      const s = await paidReg()
      await db.collection('registrations').doc(s.regId).update({ paymentStatus: 'refund_pending', refundClaim: { paymentId: s.paymentId, amountPaise: 10000 } })
      const refundId = `rfnd_${P}_efail`
      await recordRefund(refundId, s, 10000)
      expect(await refunds.finalizePendingRegistrationRefund(s.regId, { refundId, amountPaise: 10000, gatewayPaymentId: s.paymentId }, { orderId: s.orderId })).toBe('won')
      h.next.push({ success: false, error: 'rejected' })
      expect(await outbox.deliverOutboxMessage(`refund_email_${refundId}`)).toBe('retry')
      expect((await db.collection('registrations').doc(s.regId).get()).data()).toMatchObject({ paymentStatus: 'refunded', refundId, refundAmount: 10000 })
      expect(await box(`refund_email_${refundId}`)).toMatchObject({ status: 'pending', attempts: 1 })
    }, T)
  })

  // ── compatibility ─────────────────────────────────────────────────────────────────────────────────
  describe('compatibility', () => {
    it('an attendee message cannot be staged through the organizer / admin path (which would copy content)', () => {
      expect(() => outbox.stageOutboxMessage(db.batch(), { id: 'x_1', audience: { kind: 'attendee', notification: 'registration_confirmation', registrationId: 'r' }, subject: 's', heading: 'h', intro: 'i', facts: [], path: '/', ctaLabel: 'c' }))
        .toThrow(/attendeeOutbox/)
    })
    it('organizer messages still deliver through the unchanged per-mailbox path', async () => {
      const org = `${P}-orgmail`
      await db.collection('users').doc(org).set({ uid: org, role: 'organizer', email: `${org}@example.test`, accountStatus: 'active' })
      const id = `${P}_org_msg`
      expect(await outbox.enqueueOutboxMessage({ id, audience: { kind: 'organizer', organizerUid: org }, subject: 'Hello', heading: 'Hello', intro: 'Test', facts: [], path: '/dashboard', ctaLabel: 'Open' })).toBe('queued')
      expect(await outbox.enqueueOutboxMessage({ id, audience: { kind: 'organizer', organizerUid: org }, subject: 'Hello', heading: 'Hello', intro: 'Test', facts: [], path: '/dashboard', ctaLabel: 'Open' })).toBe('duplicate')
      const o = await outbox.deliverOutboxMessage(id)
      expect(['sent', 'retry']).toContain(o)   // 'retry' only when the organizer has no resolvable address in this fixture
      expect(h.sends.every(x => x.type === 'CUSTOM_EMAIL')).toBe(true)
    }, T)
  })
})
