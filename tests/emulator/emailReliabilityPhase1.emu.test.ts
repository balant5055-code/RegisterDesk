// EMAIL-REL-1 — Email reliability Phase 1, end to end on REAL Firestore (private emulator project): the REAL email-log
// retry route, the REAL outbox re-arm and worker (deliverOutboxMessage / drainOutbox), the REAL registration transactions
// (rejectRegistration / cancelRegistration / restoreRegistration), the REAL ticket resend, the REAL organizer verify-OTP
// route and the REAL attendee login-code route. Stubbed: the email ENGINE (no email leaves — every send is recorded and its
// result scripted), the WhatsApp sender, Sentry, and the caller identity (verifyCaller). No provider is reachable.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `er1${process.pid}`

type SendResult = { success: boolean; error?: string; deliveryUnknown?: boolean; suppressed?: boolean; messageId?: string }
const h = vi.hoisted(() => ({
  sends: [] as Array<{ type: string; to: string; reason?: string; registrationId?: string }>,
  next: [] as Array<SendResult | 'throw'>,
  delayMs: 0,
  who: '',
  /** fail the next N sends of exactly this type (other sends are unaffected) */
  failType: '' as string, failCount: 0,
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (type: string, p: Record<string, unknown>) => {
        if (h.delayMs) await new Promise(r => setTimeout(r, h.delayMs))
        const scripted = h.failType === type && h.failCount > 0 ? (h.failCount--, 'throw' as const) : undefined
        const r = scripted ?? h.next.shift() ?? { success: true, messageId: `m_${h.sends.length + 1}` }
        h.sends.push({ type, to: String(p.to), reason: p.reason as string | undefined, registrationId: p.registrationId as string | undefined })
        if (r === 'throw') throw new Error(`provider down for ${String(p.to)}`)
        return r
      },
    },
  }
})
vi.mock('@/lib/registrations/sendWhatsAppConfirmation', () => ({ sendWhatsAppConfirmation: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))
// delivery is driven explicitly below (after() outside a request runs nothing)
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => { throw new Error('no request scope') } }))

describeEmu('EMAIL-REL-1 · delivery safety, retry integrity, duplicate prevention', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let outbox: typeof import('@/lib/notifications/outbox')
  let ao: typeof import('@/lib/notifications/attendeeOutbox')
  let regs: typeof import('@/lib/firebase/firestore/registrations')
  const ORG = `${P}-org`, OTHER = `${P}-other`, SLUG = `${P}-ev`
  let n = 0

  const sendsOf = (type: string, to?: string) => h.sends.filter(s => s.type === type && (to === undefined || s.to === to))
  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  const reg = async (id: string) => (await db.collection('registrations').doc(id).get()).data() as Record<string, unknown>

  /** A registration as the platform writes it. Free by default (no money moves in this suite). */
  async function seedReg(o: Record<string, unknown> = {}) {
    const id = `${P}-r${++n}`
    const email = `attendee.${P}.${n}@example.test`
    await db.collection('registrations').doc(id).set({
      id, eventSlug: SLUG, eventName: 'Reliability Run', passId: 'p1', passName: '5K', organizerUid: ORG,
      attendee: { name: 'Priya Synthetic', email, phone: '' }, status: 'confirmed', paymentStatus: 'not_required', amount: 0,
      ticketCode: `RD-${String(n).padStart(8, '0')}`, registeredAt: FS.Timestamp.now(), ...o,
    })
    return { id, email }
  }
  async function failedLog(registrationId: string, templateKey = 'registration_submitted', extra: Record<string, unknown> = {}) {
    const ref = db.collection('emailLogs').doc()
    await ref.set({
      organizerUid: ORG, eventId: SLUG, eventSlug: SLUG, eventName: 'Reliability Run', templateKey, registrationId,
      recipientEmail: 'x@example.test', recipientName: 'X', subject: "You're registered: Reliability Run", status: 'failed', provider: 'ses',
      createdAt: FS.Timestamp.now(), updatedAt: FS.Timestamp.now(), ...extra,
    })
    return ref.id
  }
  const retry = async (logId: string, who = ORG) => {
    h.who = who
    const { POST } = await import('@/app/api/organizer/email-logs/[logId]/retry/route')
    const res = await POST(new NextRequest(`http://localhost/api/organizer/email-logs/${logId}/retry`, { method: 'POST', headers: { authorization: 'Bearer t' } }), { params: Promise.resolve({ logId }) })
    return { status: res.status, body: await res.json() as { success: boolean; error?: string } }
  }
  const log = async (id: string) => (await db.collection('emailLogs').doc(id).get()).data() as Record<string, unknown>

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    outbox = await import('@/lib/notifications/outbox')
    ao = await import('@/lib/notifications/attendeeOutbox')
    regs = await import('@/lib/firebase/firestore/registrations')
    for (const uid of [ORG, OTHER]) await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true, email: `${uid}@example.test`, name: 'Org' })
    await db.collection('events').doc(SLUG).set({
      slug: SLUG, uid: ORG, draftId: SLUG, lifecycleStatus: 'published',
      eventDetails: { info: { name: 'Reliability Run' }, schedule: { startDate: '2099-01-01', startTime: '06:00' }, venue: { type: 'physical', physical: { name: 'Marina', city: 'Chennai' } } },
      pricing: { passes: [{ id: 'p1', name: '5K', price: 0, status: 'active', unlimited: true, quantity: null }] },
    })
    await db.collection('registrationCounters').doc(SLUG).set({ eventSlug: SLUG, totalCount: 50, passCounts: { p1: 50 }, pendingCount: 10, revenuePaise: 0, statsVersion: 3 })
  }, T)
  beforeEach(() => { h.sends.length = 0; h.next.length = 0; h.delayMs = 0; h.failType = ''; h.failCount = 0 })
  afterAll(async () => {
    for (const c of ['registrations', 'notificationOutbox', 'emailLogs', 'attendeeOtpRequests', 'attendeeOtpRateLimits', 'otpRequests']) {
      const snap = await db.collection(c).get()
      for (const d of snap.docs) if (d.id.includes(P) || JSON.stringify(d.data()).includes(P)) await d.ref.delete().catch(() => null)
    }
    for (const p of [`events/${SLUG}`, `registrationCounters/${SLUG}`, `users/${ORG}`, `users/${OTHER}`]) await db.doc(p).delete().catch(() => null)
  }, T)

  // ═══ 1 · registration retry safety ═══════════════════════════════════════════════════════════════
  describe('the email-log retry re-checks the authoritative registration', () => {
    it('a confirmed registration: retried through its outbox message — sent once, recorded on the log and the outbox', async () => {
      const r = await seedReg()
      const logId = await failedLog(r.id)
      const res = await retry(logId)
      expect(res).toMatchObject({ status: 200, body: { success: true } })
      expect(sendsOf('REGISTRATION_CONFIRMATION', r.email)).toHaveLength(1)
      const m = await box(ao.confirmationOutboxId(r.id))
      expect(m).toMatchObject({ status: 'sent', delivered: { attendee: true }, audience: { notification: 'registration_confirmation', registrationId: r.id } })
      expect((m!.manualRetries as unknown[]).length).toBe(1)
      const l = await log(logId)
      expect(l.status).toBe('sent')
      expect(l.retries).toEqual([expect.objectContaining({ by: ORG, via: 'outbox', outcome: 'sent', outboxId: ao.confirmationOutboxId(r.id) })])
    }, T)

    it.each([
      ['cancelled', { status: 'cancelled' }],
      ['rejected', { status: 'rejected' }],
      ['fully refunded', { paymentStatus: 'refunded', amount: 50_000 }],
      ['refund in progress (follows the outbox policy: not confirmed again)', { paymentStatus: 'refund_pending', amount: 50_000 }],
      ['paid but payment incomplete', { paymentStatus: 'pending', amount: 50_000 }],
      ['pending approval', { status: 'pending' }],
    ])('%s → refused, nothing sent, the log settles skipped with the reason', async (_n, patch) => {
      const r = await seedReg(patch)
      const logId = await failedLog(r.id)
      const res = await retry(logId)
      expect(res.status).toBe(409)
      expect(res.body.success).toBe(false)
      expect(h.sends).toHaveLength(0)
      expect(await box(ao.confirmationOutboxId(r.id))).toBeUndefined()
      const l = await log(logId)
      expect(l.status).toBe('skipped')
      expect(l.retries).toHaveLength(1)
    }, T)

    it('another organizer cannot retry the log (403), and nothing is sent', async () => {
      const r = await seedReg()
      const logId = await failedLog(r.id)
      expect((await retry(logId, OTHER)).status).toBe(403)
      expect(h.sends).toHaveLength(0)
    }, T)

    it('a status change immediately before delivery is respected (delivery re-reads the registration)', async () => {
      const r = await seedReg()
      const armed = await ao.rearmConfirmationForRetry(r.id, 'registration_confirmation', ORG)
      expect(armed.kind).toBe('armed')
      await db.collection('registrations').doc(r.id).update({ status: 'cancelled' })   // cancelled a moment before the send
      expect(await outbox.deliverOutboxMessage(ao.confirmationOutboxId(r.id))).toBe('skipped')
      expect(h.sends).toHaveLength(0)
    }, T)
  })

  // ═══ 2 · idempotency across delivery paths ═══════════════════════════════════════════════════════
  describe('one logical notification, whichever path delivers it', () => {
    it('concurrent retries of two failed logs of the same registration: exactly ONE email', async () => {
      const r = await seedReg()
      const [a, b] = [await failedLog(r.id), await failedLog(r.id)]
      h.delayMs = 150   // keep the first send in flight while the second arrives
      const [ra, rb] = await Promise.all([retry(a), retry(b)])
      expect(sendsOf('REGISTRATION_CONFIRMATION', r.email)).toHaveLength(1)
      expect([ra.status, rb.status].sort()).toEqual([200, 409])
    }, T)

    it('direct (inline outbox) delivery first, then a manual retry: refused as already delivered, no second email', async () => {
      const r = await seedReg()
      await ao.rearmConfirmationForRetry(r.id, 'registration_confirmation', 'system')
      expect(await ao.deliverAttendeeNow(ao.confirmationOutboxId(r.id))).toBe('sent')
      const logId = await failedLog(r.id)   // an older failed log of the same confirmation
      const res = await retry(logId)
      expect(res.status).toBe(409)
      expect(res.body.error).toMatch(/already delivered/)
      expect(sendsOf('REGISTRATION_CONFIRMATION', r.email)).toHaveLength(1)
      expect((await log(logId)).status).toBe('skipped')
    }, T)

    it('manual retry racing the cron drain: exactly ONE email', async () => {
      const r = await seedReg()
      const logId = await failedLog(r.id)
      h.delayMs = 150
      const [res] = await Promise.all([retry(logId), (async () => { await new Promise(x => setTimeout(x, 20)); return outbox.drainOutbox(50) })()])
      expect(sendsOf('REGISTRATION_CONFIRMATION', r.email)).toHaveLength(1)
      expect([200, 409]).toContain(res.status)
    }, T)

    it('a failed delivery keeps retryable state; an exhausted message is re-armed by a retry and history is kept', async () => {
      const r = await seedReg()
      h.next.push({ success: false, error: 'throttled' })
      await ao.rearmConfirmationForRetry(r.id, 'registration_confirmation', 'system')
      expect(await ao.deliverAttendeeNow(ao.confirmationOutboxId(r.id))).toBe('retry')
      let m = await box(ao.confirmationOutboxId(r.id))
      expect(m).toMatchObject({ status: 'pending', attempts: 1 })
      expect(String(m!.lastError)).toMatch(/throttled/)
      // exhausted (as after 8 attempts)
      await db.collection('notificationOutbox').doc(ao.confirmationOutboxId(r.id)).update({ status: 'failed', attempts: 8 })
      const res = await retry(await failedLog(r.id))
      expect(res.status).toBe(200)
      m = await box(ao.confirmationOutboxId(r.id))
      expect(m).toMatchObject({ status: 'sent' })
      expect((m!.manualRetries as Array<{ previousStatus?: string }>).map(x => x.previousStatus ?? null)).toEqual([null, 'failed'])
      expect(sendsOf('REGISTRATION_CONFIRMATION', r.email)).toHaveLength(2)   // the failed attempt + the one that went out
    }, T)

    it('a no-definite-answer delivery is never resent by a retry', async () => {
      const r = await seedReg()
      h.next.push({ success: false, deliveryUnknown: true, error: 'timeout' })
      await ao.rearmConfirmationForRetry(r.id, 'registration_confirmation', 'system')
      expect(await ao.deliverAttendeeNow(ao.confirmationOutboxId(r.id))).toBe('unconfirmed')
      const res = await retry(await failedLog(r.id))
      expect(res.status).toBe(409)
      expect(sendsOf('REGISTRATION_CONFIRMATION', r.email)).toHaveLength(1)
    }, T)

    it('distinct legitimate notices are NOT collapsed: cancel → restore → cancel sends two cancellation notices', async () => {
      const r = await seedReg()
      const a = await regs.cancelRegistration(r.id, ORG, { source: 'organizer', actorUid: ORG, reason: 'first', notifyAttendee: true })
      expect(await ao.deliverAttendeeNow(a.notificationOutboxId!)).toBe('sent')
      await regs.restoreRegistration(r.id, ORG)
      await new Promise(x => setTimeout(x, 5))
      const b = await regs.cancelRegistration(r.id, ORG, { source: 'organizer', actorUid: ORG, reason: 'second', notifyAttendee: true })
      expect(b.notificationOutboxId).not.toBe(a.notificationOutboxId)
      expect(await ao.deliverAttendeeNow(b.notificationOutboxId!)).toBe('sent')
      expect(sendsOf('REGISTRATION_CANCELLED', r.email).map(s => s.reason)).toEqual(['first', 'second'])
      // a repeat delivery of either is a no-op
      expect(await outbox.deliverOutboxMessage(b.notificationOutboxId!)).toBe('done')
      expect(sendsOf('REGISTRATION_CANCELLED', r.email)).toHaveLength(2)
    }, T)

    it('the ticket resend refuses a registration that changed state, and never touches the outbox confirmation', async () => {
      const { resendRegistrationTicketEmail } = await import('@/lib/registrations/resendTicketEmail')
      const ok = await seedReg()
      expect(await resendRegistrationTicketEmail(ok.id)).toEqual({ ok: true })
      expect(sendsOf('TICKET_RESENT', ok.email)).toHaveLength(1)
      for (const patch of [{ status: 'pending' }, { paymentStatus: 'refund_pending', amount: 1000 }, { paymentStatus: 'pending', amount: 1000 }]) {
        const r = await seedReg(patch)
        expect(await resendRegistrationTicketEmail(r.id), JSON.stringify(patch)).toMatchObject({ ok: false, status: 422 })
      }
      expect(h.sends).toHaveLength(1)
    }, T)
  })

  // ═══ 3 · durable delivery ════════════════════════════════════════════════════════════════════════
  describe('notices that used to be fire-and-forget are durable', () => {
    it('rejection: staged IN the rejection transaction with the reason stored; delivered by the cron; confirmation status untouched', async () => {
      const r = await seedReg({ status: 'pending', emailStatus: 'sent' })
      const res = await regs.rejectRegistration(r.id, ORG, { reason: 'Event is full', notifyAttendee: true })
      expect(res.notificationOutboxId).toBe(ao.rejectionOutboxId(r.id))
      expect(await box(res.notificationOutboxId!)).toMatchObject({ status: 'pending', audience: { notification: 'registration_rejected' } })
      // the process "dies" here — nothing was sent; the cron drain delivers it
      expect(h.sends).toHaveLength(0)
      await outbox.drainOutbox(50)
      expect(sendsOf('REGISTRATION_REJECTED', r.email)).toEqual([expect.objectContaining({ reason: 'Event is full' })])
      const after = await reg(r.id)
      expect(after.rejection).toMatchObject({ reason: 'Event is full' })
      expect(after.rejectionEmail).toMatchObject({ status: 'sent' })
      expect(after.emailStatus).toBe('sent')                               // the CONFIRMATION's status is not overwritten
      const logs = (await db.collection('emailLogs').where('registrationId', '==', r.id).get()).docs.map(d => d.data())
      expect(logs).toEqual([expect.objectContaining({ templateKey: 'registration_rejected', subject: 'Registration update for Reliability Run', status: 'sent' })])
    }, T)

    it('a cancellation restored before delivery is NOT announced', async () => {
      const r = await seedReg()
      const c = await regs.cancelRegistration(r.id, ORG, { source: 'organizer', actorUid: ORG, notifyAttendee: true })
      await regs.restoreRegistration(r.id, ORG)
      expect(await outbox.deliverOutboxMessage(c.notificationOutboxId!)).toBe('skipped')
      expect(h.sends).toHaveLength(0)
    }, T)

    it('bulk-style cancellation (no notice requested) stages nothing — behaviour unchanged', async () => {
      const r = await seedReg()
      const c = await regs.cancelRegistration(r.id, ORG, { source: 'organizer_bulk', actorUid: ORG })
      expect(c.notificationOutboxId).toBeNull()
    }, T)

    it('a suppressed recipient settles unconfirmed (never retried, never re-sent)', async () => {
      const r = await seedReg({ status: 'pending' })
      const res = await regs.rejectRegistration(r.id, ORG, { notifyAttendee: true })
      h.next.push({ success: false, suppressed: true })
      expect(await ao.deliverAttendeeNow(res.notificationOutboxId!)).toBe('unconfirmed')
      await outbox.drainOutbox(50)
      expect(sendsOf('REGISTRATION_REJECTED', r.email)).toHaveLength(1)
    }, T)

    // INTEGRATION — retired: the EMAIL-REL-1 attendee login-code case (delivery + cooldown release on a definite failure).
    // The Combined Release's hardened route is authoritative (shared per-IP limits, atomic per-email issuance, deferred
    // send, auth email log); it is covered by tests/emulator/attendeeOtpAuth.emu.test.ts and attendeeOtpIssuance.emu.test.ts.

    it('organizer welcome: committed WITH the activation, survives a failed / interrupted first delivery, never sent twice', async () => {
      const { adminAuth } = await import('@/lib/firebase/admin')
      const { hashCode, generateSalt } = await import('@/lib/otp')
      const { POST } = await import('@/app/api/auth/verify-otp/route')
      const email = `${P}-welcome@example.test`
      const user = await adminAuth.createUser({ email, emailVerified: false, password: 'Welcome-Passw0rd!' })
      const uid = user.uid
      await db.doc(`users/${uid}`).set({
        uid, name: 'Asha Menon', email, organizationName: 'Marina Runners', role: 'organizer', accountStatus: 'pending', emailVerified: false,
        verification: { email: { verified: false, verifiedAt: null, verifiedMethod: null } }, trust: { level: 'unverified', score: 0, badges: [] },
      })
      // an emulator-style (unsigned) ID token for THIS private project — the Admin SDK accepts it only against the emulator
      const project = process.env.GCLOUD_PROJECT as string
      const token = () => {
        const now = Math.floor(Date.now() / 1000)
        const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
        return `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ iss: `https://securetoken.google.com/${project}`, aud: project, auth_time: now, user_id: uid, sub: uid, iat: now, exp: now + 3600, email, email_verified: false, firebase: { identities: { email: [email] }, sign_in_provider: 'password' } })}.`
      }
      const verify = async () => {
        const salt = generateSalt()
        const ref = db.collection('otpRequests').doc()
        await ref.set({ uid, channel: 'email', recipient: email, codeHash: hashCode('246810', salt), salt, expiresAt: new Date(Date.now() + 600_000), attempts: 0, verified: false, verifiedAt: null, createdAt: new Date(), ip: P })
        const res = await POST(new Request('http://localhost/api/auth/verify-otp', {
          method: 'POST', headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' }, body: JSON.stringify({ otpId: ref.id, code: '246810' }),
        }) as never)
        return res.status
      }
      // the FIRST delivery attempt fails (as if the instance died mid-send / the provider refused): nothing is lost
      h.failType = 'ACCOUNT_WELCOME'; h.failCount = 1
      expect(await verify()).toBe(200)
      const id = `welcome_${uid}`
      expect(await box(id)).toMatchObject({ audience: { kind: 'organizer', organizerUid: uid }, template: 'account_welcome' })
      // wait for the failed FIRST ATTEMPT to be recorded. (The message is staged as 'pending' with 0 attempts, so waiting
      // for 'pending' alone could return before the fire-and-forget delivery had even claimed it — an intermittent race
      // in this test, not in the outbox. The assertion below is unchanged.)
      const firstAttemptSettled = (b: Record<string, unknown> | undefined) => b?.status === 'pending' && b?.attempts === 1
      for (let i = 0; i < 200 && !firstAttemptSettled(await box(id)); i++) await new Promise(x => setTimeout(x, 100))
      expect(await box(id)).toMatchObject({ status: 'pending', attempts: 1 })
      // the cron delivers it, with the EXISTING template and the organizer's name read now
      await db.collection('notificationOutbox').doc(id).update({ nextAttemptAt: FS.Timestamp.now() })
      await outbox.drainOutbox(50)
      expect(await box(id)).toMatchObject({ status: 'sent' })
      expect(sendsOf('ACCOUNT_WELCOME', email)).toHaveLength(2)   // the failed attempt + the delivered one
      // re-verifying (already active) never stages or sends a second welcome
      await adminAuth.updateUser(uid, { emailVerified: false })
      expect([200, 409]).toContain(await verify())
      await outbox.drainOutbox(50)
      expect(sendsOf('ACCOUNT_WELCOME', email)).toHaveLength(2)
      await adminAuth.deleteUser(uid).catch(() => null)
      await db.doc(`users/${uid}`).delete().catch(() => null)
    }, T)

    it('organizer suspension: the notice is on the outbox when the call returns; delivered once; reactivation is its own notice', async () => {
      const { setOrganizerAccountStatus } = await import('@/lib/admin/organizerService')
      const res = await setOrganizerAccountStatus(OTHER, 'suspend', `${P}-admin`, 'Spam reports')
      expect(res).toMatchObject({ ok: true, notice: 'queued' })
      const queued = (await db.collection('notificationOutbox').where('audience.organizerUid', '==', OTHER).get()).docs
      expect(queued.map(d => d.get('subject'))).toContain('Your RegisterDesk account has been suspended')
      // delivery was scheduled after the call (outside a request it runs detached); wait for the message to settle,
      // then drain again — a delivered message is never sent twice
      const settled = async (count: number) => {
        for (let i = 0; i < 60; i++) {
          const docs = (await db.collection('notificationOutbox').where('audience.organizerUid', '==', OTHER).get()).docs
          if (docs.length === count && docs.every(d => d.get('status') === 'sent')) return docs
          await outbox.drainOutbox(50)
          await new Promise(x => setTimeout(x, 100))
        }
        throw new Error('outbox did not settle')
      }
      await settled(1)
      await outbox.drainOutbox(50)
      expect(sendsOf('CUSTOM_EMAIL', `${OTHER}@example.test`)).toHaveLength(1)
      await setOrganizerAccountStatus(OTHER, 'reactivate', `${P}-admin`, '')
      await settled(2)
      expect(sendsOf('CUSTOM_EMAIL', `${OTHER}@example.test`)).toHaveLength(2)
    }, T)
  })
})
