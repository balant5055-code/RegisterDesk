// Attendee Auth · Batch E (G2) — an APPROVED CONTACT of a live, open event can receive an attendee email code without
// any prior registration or donation; nobody else gains anything. Against the Firestore + Auth EMULATORS with the REAL
// registration gate (lifecycle, windows, pass status) and the real request-otp / verify-otp routes.
// External effects are faked exactly as in attendeeOtpAuth.emu: email sending is captured, `after()` is run by hand,
// the per-IP limiter always allows (covered elsewhere), and the cookie jar is in memory.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `bE${process.pid}`

const h = vi.hoisted(() => ({
  after: [] as Array<() => unknown>,
  sent:  [] as Array<{ to: string; code: string }>,
  jar:   new Map<string, string>(),
}))

vi.mock('next/server', async orig => ({
  ...(await orig<typeof import('next/server')>()),
  after: (fn: () => unknown) => { h.after.push(fn) },
}))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (h.jar.has(name) ? { name, value: h.jar.get(name)! } : undefined),
    set: (name: string, value: string, opts?: { maxAge?: number }) => {
      if (opts?.maxAge === 0 || value === '') h.jar.delete(name)
      else h.jar.set(name, value)
    },
  }),
}))
vi.mock('@/lib/rateLimit/shared', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit/shared')>()),
  consumeSharedLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }),
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      isAvailable: () => true,
      send: async (_type: unknown, payload: { to: string; code: string }) => {
        h.sent.push({ to: payload.to, code: payload.code })
        return { success: true, messageId: `msg-${payload.to}` }
      },
    },
  }
})

describeEmu('Attendee Auth Batch E · G2 approved-contact OTP eligibility (emulator)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let requestOtp: (r: NextRequest) => Promise<Response>
  let verifyOtp: (r: NextRequest) => Promise<Response>
  let checkRegistrationGate: typeof import('@/lib/registrations/gate').checkRegistrationGate
  let auth: typeof import('@/lib/attendee/auth')
  let data: typeof import('@/lib/attendee/data')
  const slugs: string[] = []
  const emails: string[] = []
  const created: string[] = []

  const email = (tag: string) => { const e = `${P}-${tag}@example.test`.toLowerCase(); emails.push(e); return e }
  const post = (path: string, body: unknown) => new NextRequest(`http://localhost${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.9.8.6' }, body: JSON.stringify(body),
  })
  async function runAfter() { const fns = h.after.splice(0); for (const f of fns) await f() }

  /** A live approved-contacts event the REAL registration gate accepts (sanity-checked in the first test). */
  async function seedEvent(key: string, contacts: string[], over: Record<string, unknown> = {}, pass: Record<string, unknown> = {}) {
    const slug = `${P}-${key}`.toLowerCase()
    slugs.push(slug)
    await adminDb.doc(`events/${slug}`).set({
      uid: `${P}-owner`, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 500,
      pricing: { eventType: 'free', feeModel: 'organizer_absorbs', passes: [{ id: 'p1', name: 'Entry', type: 'free', price: 0, unlimited: false, quantity: 500, visibility: 'public', status: 'active', ...pass }] },
      eventDetails: { info: { name: `BE ${key}` }, schedule: { startDate: '2099-12-30', endDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] },
      accessControl: { type: 'approved_contacts', approvedContacts: contacts.map((e, i) => ({ id: `c${i}`, name: `C${i}`, mobileNumber: '', email: e, memberId: `M${i}`, addedAt: '' })) },
      ...over,
    })
    return slug
  }
  /** Ask for a code (optionally from an event's registration page) and return what was sent to that email. */
  async function ask(e: string, eventSlug?: unknown): Promise<{ status: number; body: unknown; code: string | null }> {
    h.sent.length = 0
    await adminDb.doc(`attendeeOtpRateLimits/${e}`).delete().catch(() => null)
    const res = await requestOtp(post('/api/attendee/auth/request-otp', eventSlug === undefined ? { email: e } : { email: e, eventSlug }))
    const body = await res.json()
    await runAfter()
    return { status: res.status, body, code: h.sent.find(s => s.to === e)?.code ?? null }
  }
  const historyCount = async (e: string) =>
    (await adminDb.collection('registrations').where('attendee.email', '==', e).get()).size
    + (await adminDb.collection('donations').where('donorEmail', '==', e).get()).size

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ POST: requestOtp } = await import('@/app/api/attendee/auth/request-otp/route') as never)
    ;({ POST: verifyOtp } = await import('@/app/api/attendee/auth/verify-otp/route') as never)
    ;({ checkRegistrationGate } = await import('@/lib/registrations/gate'))
    auth = await import('@/lib/attendee/auth')
    data = await import('@/lib/attendee/data')
  }, T)

  beforeEach(() => { h.jar.clear(); h.after.length = 0; h.sent.length = 0 })

  afterAll(async () => {
    for (const p of created) await adminDb.doc(p).delete().catch(() => null)
    for (const s of slugs) await adminDb.recursiveDelete(adminDb.doc(`events/${s}`)).catch(() => null)
    for (const e of emails) {
      for (const c of ['attendeeOtpRequests', 'attendeeOtpRateLimits', 'attendeeOtpFailures', 'attendeeSessionEpochs']) await adminDb.doc(`${c}/${e}`).delete().catch(() => null)
      for (const d of (await adminDb.collection('attendeeSessions').where('attendeeEmailNormalized', '==', e).get()).docs) await d.ref.delete()
    }
  }, T)

  it('1, 2, 8, 9 · an approved contact with NO registration and NO donation gets a code — only from that event; nothing is written', async () => {
    const e = email('listed')
    const slug = await seedEvent('open', [`  ${e.toUpperCase()} `])           // normalised like the registration check
    expect((await checkRegistrationGate(slug, 'p1')).allowed).toBe(true)   // fixture sanity: the REAL gate accepts it
    expect(await historyCount(e)).toBe(0)

    const fromEvent = await ask(e, slug)
    expect(fromEvent.status).toBe(200)
    expect(fromEvent.body).toEqual({ success: true })
    expect(fromEvent.code).toMatch(/^\d+$/)

    const noEvent = await ask(e)                                            // the same email without the event: no history → nothing
    expect(noEvent.body).toEqual({ success: true })
    expect(noEvent.code).toBeNull()
    expect(await historyCount(e)).toBe(0)                                   // no registration / donation created
  }, T)

  it('3, 8 · an UNLISTED email gets nothing for that event — with the identical generic answer', async () => {
    const slug = await seedEvent('unlisted', [email('someone-listed')])
    const r = await ask(email('stranger'), slug)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ success: true })
    expect(r.code).toBeNull()
  }, T)

  it('4 · a contact REMOVED from the list (revoked) no longer gets a code', async () => {
    const e = email('revoked')
    const slug = await seedEvent('revoked', [e])
    expect((await ask(e, slug)).code).not.toBeNull()
    await adminDb.doc(`events/${slug}`).update({ 'accessControl.approvedContacts': [] })
    expect((await ask(e, slug)).code).toBeNull()
  }, T)

  it('5 · a cancelled, closed, unpublished or past event never grants a code', async () => {
    const e = email('closed')
    const cases: Array<[string, Record<string, unknown>]> = [
      ['cancelled',   { lifecycleStatus: 'cancelled' }],
      ['reg-closed',  { lifecycleStatus: 'registration_closed' }],
      ['draft',       { lifecycleStatus: 'draft' }],
      ['in-review',   { lifecycleStatus: 'pending_review' }],
      ['past',        { eventDetails: { info: { name: 'Past' }, schedule: { startDate: '2020-01-01', endDate: '2020-01-02', timezone: 'Asia/Kolkata' } } }],
    ]
    for (const [key, over] of cases) {
      const slug = await seedEvent(`closed-${key}`, [e], over)
      const r = await ask(e, slug)
      expect(r.body, key).toEqual({ success: true })
      expect(r.code, key).toBeNull()
    }
  }, T)

  it('6 · event limits: no open pass (inactive) or a closed registration window grants no code', async () => {
    const e = email('limits')
    const inactive = await seedEvent('pass-inactive', [e], {}, { status: 'inactive' })
    expect((await ask(e, inactive)).code).toBeNull()
    const windowClosed = await seedEvent('window-closed', [e], {
      pricing: { eventType: 'free', feeModel: 'organizer_absorbs', registrationEndDate: '2020-01-01',
        passes: [{ id: 'p1', name: 'Entry', type: 'free', price: 0, unlimited: false, quantity: 500, visibility: 'public', status: 'active' }] },
    })
    expect((await ask(e, windowClosed)).code).toBeNull()
  }, T)

  it('7 · an unknown or malformed event fails closed (no code), still the generic answer', async () => {
    const e = email('unknown')
    for (const slug of [`${P}-does-not-exist`, '../etc', 'a/b', { x: 1 }]) {
      const r = await ask(e, slug)
      expect(r.status).toBe(200)
      expect(r.body).toEqual({ success: true })
      expect(r.code).toBeNull()
    }
  }, T)

  it('10 · registration-based and PAID-donation-based access still work without any event', async () => {
    const reg = email('has-reg')
    const ref = adminDb.collection('registrations').doc(); created.push(ref.path)
    await ref.set({ eventSlug: `${P}-other`, organizerUid: `${P}-o`, status: 'confirmed', attendee: { name: 'R', email: reg } })
    expect((await ask(reg)).code).not.toBeNull()
    const don = email('has-don')
    const dref = adminDb.collection('donations').doc(); created.push(dref.path)
    await dref.set({ donorEmail: don, status: 'successful', amountPaise: 100, createdAt: new Date() })
    expect((await ask(don)).code).not.toBeNull()
  }, T)

  it('11 · the approved contact signs in → an epoch-stamped session scoped to its own (empty) history; revocation and the 24 h cap still apply', async () => {
    const e = email('signin')
    const slug = await seedEvent('signin', [e])
    const { code } = await ask(e, slug)
    const ok = await verifyOtp(post('/api/attendee/auth/verify-otp', { email: e, otp: code }))
    expect(ok.status).toBe(200)
    const sid = h.jar.get(auth.ATTENDEE_COOKIE)!.split('.')[0]
    expect((await adminDb.doc(`attendeeSessions/${sid}`).get()).data()).toMatchObject({ attendeeEmailNormalized: e, epoch: 0, authMethod: 'email_otp' })
    expect(await data.getAttendeeSummary(e)).toEqual({ registrations: 0, tickets: 0, donations: 0, certificates: 0 })   // nothing broader
    await auth.revokeAttendeeSessions(e, 'batch-e-test')
    expect(await auth.requireAttendee()).toBeNull()

    // the rolling 24 h wrong-code cap applies to the approved-contact path exactly as to any other
    h.jar.clear()
    const now = Date.now()
    await adminDb.doc(`attendeeOtpFailures/${e}`).set({ failures: Array.from({ length: 20 }, (_, i) => now - (i + 1) * 60_000) })
    const again = await ask(e, slug)
    const capped = await verifyOtp(post('/api/attendee/auth/verify-otp', { email: e, otp: again.code }))
    expect(capped.status).toBe(400)
    expect(await capped.json()).toEqual({ error: 'Invalid or expired code.' })
    expect(h.jar.has(auth.ATTENDEE_COOKIE)).toBe(false)
  }, T)
})
