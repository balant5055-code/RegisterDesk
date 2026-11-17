// Attendee OTP issuance + delivery (Phase 1A) — against the REAL Firestore emulator.
//
// Proves:
//   • concurrent requests cannot bypass the per-email cooldown or the hourly cap
//     (the limit check and both writes commit in one transaction);
//   • a flood of requests cannot reset a live code's attempt counter;
//   • the request-otp / verify-otp per-IP limits are the SHARED ones, at the approved values;
//   • every delivery outcome is recorded in attendeeAuthEmailLogs — without the code, its
//     hash, the address or provider internals — and never changes the public response;
//   • the emailed lifetime is the configured one.
//
// Real: both routes, lib/attendee/otpIssuance, lib/rateLimit/shared, lib/attendee/authEmailLog,
// getSecurityConfig, Firestore. Stubbed: the email transport (configurable outcome) and
// `after()` (queued, drained by the test).

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `aoi${process.pid}`

type SendResult = { success: boolean; messageId?: string; error?: string; errorDetail?: string; suppressed?: boolean; deliveryUnknown?: boolean }

const h = vi.hoisted(() => ({
  after:     [] as Array<() => unknown>,
  sent:      [] as Array<Record<string, unknown>>,
  available: true,
  outcome:   { success: true, messageId: 'msg-ok' } as SendResult | 'throw',
}))

vi.mock('next/server', async orig => ({
  ...(await orig<typeof import('next/server')>()),
  after: (fn: () => unknown) => { h.after.push(fn) },
}))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => undefined }) }))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      isAvailable: () => h.available,
      send: async (_type: unknown, payload: Record<string, unknown>) => {
        h.sent.push(payload)
        if (h.outcome === 'throw') throw new Error('transport exploded with secret detail')
        return h.outcome
      },
    },
  }
})

describeEmu('attendee OTP issuance, shared limits and delivery logging', () => {
  let adminDb:   import('firebase-admin/firestore').Firestore
  let issue:     typeof import('@/lib/attendee/otpIssuance').issueAttendeeOtp
  let lim:       typeof import('@/lib/rateLimit/shared')
  let tagOf:     (email: string) => string
  let requestOtp: (r: NextRequest) => Promise<Response>
  let verifyOtp:  (r: NextRequest) => Promise<Response>
  let sec:       { otpTtlSeconds: number; otpResendWaitSeconds: number; otpMaxSendsPerHour: number; otpDigits: number }
  let seq = 0
  const emails: string[] = []
  const regIds: string[] = []
  const limitKeys: Array<[string, string]> = []

  const post = (path: string, ip: string, body: Record<string, unknown>) => new NextRequest(`http://x/api/attendee/auth/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body),
  })
  const call = async (route: (r: NextRequest) => Promise<Response>, path: string, ip: string, body: Record<string, unknown>) => {
    const res = await route(post(path, ip, body))
    return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown>, cookie: res.headers.get('set-cookie') }
  }
  const drainAfter = async () => { while (h.after.length) await h.after.shift()!() }
  const otpDoc   = (e: string) => adminDb.doc(`attendeeOtpRequests/${e}`).get()
  const limitDoc = (e: string) => adminDb.doc(`attendeeOtpRateLimits/${e}`).get()
  const logsFor  = async (e: string) => (await adminDb.collection('attendeeAuthEmailLogs').where('emailTag', '==', tagOf(e)).get()).docs.map(d => d.data())
  const ipFor = (label: string) => { const ip = `${P}-${label}`; return ip }
  const sessionsFor = async (e: string) =>
    (await adminDb.collection('attendeeSessions').where('attendeeEmailNormalized', '==', e).get()).docs
  const trackIp = (scope: string, ip: string) => limitKeys.push([scope, ip])

  async function attendee(): Promise<string> {
    const email = `${P}-${++seq}@rd.test`
    emails.push(email)
    const id = `${P}-reg-${seq}`
    regIds.push(id)
    await adminDb.doc(`registrations/${id}`).set({ attendee: { email, name: 'Issuance Test' }, eventSlug: `${P}-evt`, status: 'confirmed' })
    return email
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ issueAttendeeOtp: issue } = await import('@/lib/attendee/otpIssuance'))
    lim = await import('@/lib/rateLimit/shared')
    const log = await import('@/lib/attendee/authEmailLog')
    tagOf = log.attendeeEmailTag
    ;({ POST: requestOtp } = await import('@/app/api/attendee/auth/request-otp/route') as never)
    ;({ POST: verifyOtp } = await import('@/app/api/attendee/auth/verify-otp/route') as never)
    const { getSecurityConfig } = await import('@/lib/config/resolveSecurityConfig')
    sec = await getSecurityConfig()
  }, T)

  beforeEach(() => { h.after.length = 0; h.sent.length = 0; h.available = true; h.outcome = { success: true, messageId: 'msg-ok' } })

  afterAll(async () => {
    for (const e of emails) {
      await adminDb.doc(`attendeeOtpRequests/${e}`).delete().catch(() => null)
      await adminDb.doc(`attendeeOtpRateLimits/${e}`).delete().catch(() => null)
      for (const s of await sessionsFor(e).catch(() => [])) await s.ref.delete().catch(() => null)
      for (const d of (await adminDb.collection('attendeeAuthEmailLogs').where('emailTag', '==', tagOf(e)).get().catch(() => null))?.docs ?? []) await d.ref.delete().catch(() => null)
    }
    for (const id of regIds) await adminDb.doc(`registrations/${id}`).delete().catch(() => null)
    for (const [scope, key] of limitKeys) await adminDb.collection('rateLimits').doc(lim.sharedLimitDocId(scope, key)).delete().catch(() => null)
  }, T)

  // ── Atomic issuance: cooldown + hourly cap under concurrency ──────────────

  it('simultaneous requests for one email issue EXACTLY ONE code (cooldown cannot be bypassed)', async () => {
    expect(sec.otpResendWaitSeconds).toBeGreaterThan(0)
    const email = await attendee()
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => issue(email, 'test-ip')))
    expect(outcomes.filter(o => o.kind === 'issued')).toHaveLength(1)
    expect(outcomes.filter(o => o.kind === 'cooldown')).toHaveLength(7)
    expect((await limitDoc(email)).data()?.count).toBe(1)
  }, T)

  it('simultaneous requests cannot push past the HOURLY cap', async () => {
    const email = await attendee()
    const now = Date.now()
    // One send left in this hour; the cooldown from the last send has already passed.
    await adminDb.doc(`attendeeOtpRateLimits/${email}`).set({
      count: sec.otpMaxSendsPerHour - 1,
      windowStart: new Date(now - 10 * 60_000),
      lastSentAt:  new Date(now - (sec.otpResendWaitSeconds + 30) * 1_000),
    })
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => issue(email, 'test-ip')))
    expect(outcomes.filter(o => o.kind === 'issued')).toHaveLength(1)
    expect((await limitDoc(email)).data()?.count).toBe(sec.otpMaxSendsPerHour)

    // Once the cooldown passes again, the cap — not the cooldown — refuses.
    await adminDb.doc(`attendeeOtpRateLimits/${email}`).update({ lastSentAt: new Date(Date.now() - (sec.otpResendWaitSeconds + 30) * 1_000) })
    expect((await issue(email, 'test-ip')).kind).toBe('capped')
    expect((await limitDoc(email)).data()?.count).toBe(sec.otpMaxSendsPerHour)
  }, T)

  it('a flood of requests cannot reset a live code\'s attempt counter', async () => {
    const email = await attendee()
    expect((await issue(email, 'test-ip')).kind).toBe('issued')
    const before = (await otpDoc(email)).data()!
    await adminDb.doc(`attendeeOtpRequests/${email}`).update({ attempts: 3 })

    const flood = await Promise.all(Array.from({ length: 6 }, () => issue(email, 'test-ip')))
    expect(flood.every(o => o.kind === 'cooldown')).toBe(true)
    const after = (await otpDoc(email)).data()!
    expect(after.attempts).toBe(3)
    expect(after.codeHash).toBe(before.codeHash)
  }, T)

  it('after a legitimate replacement, the OLDER code is refused and only the new one signs in', async () => {
    const email = await attendee()
    const first = await issue(email, 'test-ip')
    expect(first.kind).toBe('issued')
    const codeA = (first as { code: string }).code

    // Let the cooldown pass, then issue again through the same (real) path.
    await adminDb.doc(`attendeeOtpRateLimits/${email}`).update({ lastSentAt: new Date(Date.now() - (sec.otpResendWaitSeconds + 30) * 1_000) })
    const second = await issue(email, 'test-ip')
    expect(second.kind).toBe('issued')
    const codeB = (second as { code: string }).code
    // Two independent random codes can coincide (1 in 10^digits); that run proves nothing.
    if (codeA === codeB) return

    const ip = ipFor('replace')
    trackIp('attendee-otp-verify-ip-hour', ip)
    const old = await call(verifyOtp, 'verify-otp', ip, { email, otp: codeA })
    expect(old).toMatchObject({ status: 400, body: { error: 'Invalid or expired code.' } })
    expect(await sessionsFor(email)).toHaveLength(0)

    const fresh = await call(verifyOtp, 'verify-otp', ip, { email, otp: codeB })
    expect(fresh).toMatchObject({ status: 200, body: { authenticated: true, email } })
    expect(await sessionsFor(email)).toHaveLength(1)
  }, T)

  it('an ineligible email writes nothing at all', async () => {
    const email = `${P}-nobody@rd.test`
    emails.push(email)
    expect((await issue(email, 'test-ip')).kind).toBe('not_eligible')
    expect((await otpDoc(email)).exists).toBe(false)
    expect((await limitDoc(email)).exists).toBe(false)
  }, T)

  it('a legacy limit document (no expiresAt, stale window) still works and gains the TTL field', async () => {
    const email = await attendee()
    await adminDb.doc(`attendeeOtpRateLimits/${email}`).set({ count: 4, windowStart: new Date(Date.now() - 2 * 3600_000), lastSentAt: new Date(Date.now() - 2 * 3600_000) })
    expect((await issue(email, 'test-ip')).kind).toBe('issued')
    const d = (await limitDoc(email)).data()!
    expect(d.count).toBe(1)
    expect(d.expiresAt.toMillis()).toBeGreaterThan(Date.now())
  }, T)

  it('the code\'s stored expiry matches the configured lifetime that is emailed', async () => {
    const email = await attendee()
    const t0 = Date.now()
    const out = await issue(email, 'test-ip')
    expect(out).toMatchObject({ kind: 'issued', expiresInSeconds: sec.otpTtlSeconds })
    const exp = (await otpDoc(email)).data()!.expiresAt.toMillis()
    expect(Math.abs(exp - (t0 + sec.otpTtlSeconds * 1_000))).toBeLessThan(5_000)
  }, T)

  // ── Per-IP limits on the routes are the shared ones ───────────────────────

  it('request-otp: the 11th request in a minute from one IP gets 429 (shared 10/min)', async () => {
    const ip = ipFor('rq-minute')
    trackIp('attendee-otp-request-ip-minute', ip); trackIp('attendee-otp-request-ip-hour', ip)
    const statuses: number[] = []
    for (let i = 0; i < 11; i++) statuses.push((await call(requestOtp, 'request-otp', ip, { email: `${P}-ipm${i}@rd.test` })).status)
    expect(statuses.slice(0, 10).every(s => s === 200)).toBe(true)
    expect(statuses[10]).toBe(429)
    h.after.length = 0
  }, T)

  it('request-otp: an IP at 60 in the hour gets 429 (shared 60/hour)', async () => {
    const ip = ipFor('rq-hour')
    trackIp('attendee-otp-request-ip-minute', ip); trackIp('attendee-otp-request-ip-hour', ip)
    await adminDb.collection('rateLimits').doc(lim.sharedLimitDocId('attendee-otp-request-ip-hour', ip)).set({
      scope: 'attendee-otp-request-ip-hour', count: 60, windowStart: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 7200_000),
    })
    expect((await call(requestOtp, 'request-otp', ip, { email: `${P}-iph@rd.test` })).status).toBe(429)
  }, T)

  it('verify-otp: an IP at 120 in the hour gets 429; at 119 it is still served (shared 120/hour)', async () => {
    const ip = ipFor('vf-hour')
    trackIp('attendee-otp-verify-ip-hour', ip)
    const ref = adminDb.collection('rateLimits').doc(lim.sharedLimitDocId('attendee-otp-verify-ip-hour', ip))
    const seed = (count: number) => ref.set({ scope: 'attendee-otp-verify-ip-hour', count, windowStart: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 7200_000) })
    const otp = '1'.repeat(sec.otpDigits)
    await seed(119)
    expect((await call(verifyOtp, 'verify-otp', ip, { email: `${P}-vf@rd.test`, otp })).status).toBe(400)   // served: uniform failure
    expect((await call(verifyOtp, 'verify-otp', ip, { email: `${P}-vf@rd.test`, otp })).status).toBe(429)   // the 121st
  }, T)

  // ── Delivery outcomes are observable, isolated and PII-free ───────────────

  const cases: Array<{ label: string; set: () => void; status: string; error?: string }> = [
    { label: 'sent',        set: () => { h.outcome = { success: true, messageId: 'msg-123' } },                                                        status: 'sent' },
    { label: 'failed',      set: () => { h.outcome = { success: false, error: 'Email rejected by SES', errorDetail: 'MessageRejected · to=SECRET@x.test · req=abc' } }, status: 'failed', error: 'Email rejected by SES' },
    { label: 'suppressed',  set: () => { h.outcome = { success: false, suppressed: true, error: 'Recipient suppressed' } },                              status: 'suppressed' },
    { label: 'unknown',     set: () => { h.outcome = { success: false, deliveryUnknown: true, error: 'Delivery status unknown' } },                      status: 'unknown' },
    { label: 'thrown',      set: () => { h.outcome = 'throw' },                                                                                         status: 'failed', error: 'send_threw' },
    { label: 'unavailable', set: () => { h.available = false },                                                                                         status: 'unavailable', error: 'provider_unavailable' },
  ]

  for (const c of cases) {
    it(`delivery "${c.label}" is logged as "${c.status}", response unchanged, nothing sensitive stored`, async () => {
      const email = await attendee()
      const ip = ipFor(`dl-${c.label}`)
      trackIp('attendee-otp-request-ip-minute', ip); trackIp('attendee-otp-request-ip-hour', ip)
      c.set()

      const r = await call(requestOtp, 'request-otp', ip, { email })
      expect(r).toMatchObject({ status: 200, body: { success: true } })
      expect(r.cookie).toBeNull()
      await drainAfter()

      const rows = await logsFor(email)
      expect(rows).toHaveLength(1)
      const row = rows[0]
      expect(row.status).toBe(c.status)
      expect(row.purpose).toBe('login')
      expect(row.emailTag).toBe(tagOf(email))
      if (c.error) expect(row.error).toBe(c.error)
      if (c.status === 'sent') expect(row.providerMessageId).toBe('msg-123')
      expect(row.expiresAt.toMillis()).toBeGreaterThan(Date.now())

      const otp = (await otpDoc(email)).data()!
      const blob = JSON.stringify(row)
      expect(blob).not.toContain(email)
      expect(blob).not.toContain(otp.codeHash)
      expect(blob).not.toContain(otp.salt)
      expect(blob).not.toContain(ip)
      expect(blob).not.toContain('SECRET@x.test')            // errorDetail never persisted
      if (h.sent.length) expect(blob).not.toContain(String(h.sent[0].code))
    }, T)
  }

  it('the emailed payload is the attendee variant with the configured lifetime', async () => {
    const email = await attendee()
    const ip = ipFor('payload')
    trackIp('attendee-otp-request-ip-minute', ip); trackIp('attendee-otp-request-ip-hour', ip)
    await call(requestOtp, 'request-otp', ip, { email })
    await drainAfter()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({ to: email, variant: 'attendee_signin', expiresInSeconds: sec.otpTtlSeconds })
    expect(String(h.sent[0].code)).toMatch(new RegExp(`^\\d{${sec.otpDigits}}$`))
  }, T)

  it('an ineligible email: same response, no send, no log row', async () => {
    const email = `${P}-ghost@rd.test`
    emails.push(email)
    const ip = ipFor('ghost')
    trackIp('attendee-otp-request-ip-minute', ip); trackIp('attendee-otp-request-ip-hour', ip)
    const r = await call(requestOtp, 'request-otp', ip, { email })
    expect(r).toMatchObject({ status: 200, body: { success: true } })
    await drainAfter()
    expect(h.sent).toHaveLength(0)
    expect(await logsFor(email)).toHaveLength(0)
  }, T)
})
