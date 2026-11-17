// Attendee Auth · Batch F — session epoch + revocation (F1), the attendee's own cookie secret (F2), the rolling
// 24-hour wrong-code window (F3, pure), paid-donation eligibility (F4) and the runner-photo guard (F5).
// Firebase Admin and next/headers are mocked in memory; transactions are SERIALIZED by the mock (one at a time),
// which is what Firestore guarantees for conflicting transactions. Real-Firestore behaviour (concurrent wrong
// codes, OTP expiry/single-use, donation queries) is in tests/emulator/attendeeSessionBatchF.emu.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const h = vi.hoisted(() => ({
  store: new Map<string, Record<string, unknown>>(),
  writes: [] as string[],
  jar: new Map<string, string>(),
  failReadsFor: null as null | string,
  txQueue: Promise.resolve() as Promise<unknown>,
}))

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (n: string) => (h.jar.has(n) ? { name: n, value: h.jar.get(n)! } : undefined),
    set: (n: string, v: string, o?: { maxAge?: number }) => { if (o?.maxAge === 0 || v === '') h.jar.delete(n); else h.jar.set(n, v) },
  }),
}))

vi.mock('firebase-admin/firestore', () => ({ FieldValue: { serverTimestamp: () => '__ST__' } }))

vi.mock('@/lib/firebase/admin', () => {
  const ref = (path: string) => ({
    path,
    get: async () => {
      if (h.failReadsFor && path.startsWith(h.failReadsFor)) throw new Error('firestore unavailable')
      const d = h.store.get(path)
      return { exists: d !== undefined, data: () => d }
    },
    set: async (d: Record<string, unknown>) => { h.writes.push(path); h.store.set(path, { ...d }) },
    delete: async () => { h.writes.push(`delete:${path}`); h.store.delete(path) },
  })
  return {
    adminDb: {
      collection: (c: string) => ({ doc: (id: string) => ref(`${c}/${id}`) }),
      doc: (p: string) => ref(p),
      // Serialized transactions: each runs to completion before the next starts (Firestore's conflict guarantee).
      runTransaction: <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
        const run = h.txQueue.then(async () => {
          const pending: Array<() => void> = []
          const tx = {
            get: async (r: { get: () => Promise<unknown> }) => r.get(),
            set: (r: { path: string }, d: Record<string, unknown>) => pending.push(() => { h.writes.push(r.path); h.store.set(r.path, { ...d }) }),
          }
          const out = await fn(tx)
          for (const p of pending) p()
          return out
        })
        h.txQueue = run.catch(() => undefined)
        return run
      },
    },
    adminAuth: {},
  }
})

const SECRET = process.env.ATTENDEE_SESSION_SECRET!          // tests/setup.ts — a TEST-ONLY attendee secret
const TICKET = process.env.TICKET_SECRET!
const EMAIL = 'runner@example.test'
const sig = (secret: string, id: string) => createHmac('sha256', secret).update(id).digest('hex')

async function loadAuth() { return import('@/lib/attendee/auth') }

beforeEach(() => {
  h.store.clear(); h.writes = []; h.jar.clear(); h.failReadsFor = null
})

describe('F1 · session epoch and revocation', () => {
  it('1 · a new Email-OTP session is valid and records epoch, auth method and (no) uid', async () => {
    const a = await loadAuth()
    const s = await a.createAttendeeSession({ email: EMAIL, normalizedEmail: EMAIL, ip: '1.1.1.1', userAgent: 'ua' })
    const rec = h.store.get(`attendeeSessions/${s.sessionId}`)!
    expect(rec).toMatchObject({ attendeeEmailNormalized: EMAIL, epoch: 0, authMethod: 'email_otp', uid: null })
    expect(await a.verifyAttendeeSession()).toMatchObject({ sessionId: s.sessionId, normalizedEmail: EMAIL })
    expect(await a.requireAttendee()).not.toBeNull()
  })

  it('2 · a LEGACY session (no epoch / authMethod / uid fields) stays valid while its email was never revoked', async () => {
    const a = await loadAuth()
    const id = 'a'.repeat(64)
    h.store.set(`attendeeSessions/${id}`, { attendeeEmail: EMAIL, attendeeEmailNormalized: EMAIL, expiresAt: new Date(Date.now() + 86_400_000) })
    h.jar.set(a.ATTENDEE_COOKIE, `${id}.${sig(SECRET, id)}`)
    expect(await a.verifyAttendeeSession()).toMatchObject({ sessionId: id })
  })

  it('3 · revocation rejects the existing session AND a legacy one for the same email; another email is untouched', async () => {
    const a = await loadAuth()
    const s = await a.createAttendeeSession({ email: EMAIL, normalizedEmail: EMAIL, ip: 'i', userAgent: 'u' })
    const legacy = 'b'.repeat(64)
    h.store.set(`attendeeSessions/${legacy}`, { attendeeEmail: EMAIL, attendeeEmailNormalized: EMAIL, expiresAt: new Date(Date.now() + 86_400_000) })
    const other = 'c'.repeat(64)
    h.store.set(`attendeeSessions/${other}`, { attendeeEmail: 'other@example.test', attendeeEmailNormalized: 'other@example.test', expiresAt: new Date(Date.now() + 86_400_000) })

    expect(await a.revokeAttendeeSessions(EMAIL, 'test')).toBe(1)
    h.jar.set(a.ATTENDEE_COOKIE, `${s.sessionId}.${sig(SECRET, s.sessionId)}`)
    expect(await a.verifyAttendeeSession()).toBeNull()
    h.jar.set(a.ATTENDEE_COOKIE, `${legacy}.${sig(SECRET, legacy)}`)
    expect(await a.verifyAttendeeSession()).toBeNull()
    h.jar.set(a.ATTENDEE_COOKIE, `${other}.${sig(SECRET, other)}`)
    expect(await a.verifyAttendeeSession()).not.toBeNull()
  })

  it('3 · a session issued AFTER the revocation is valid (sign-in again works)', async () => {
    const a = await loadAuth()
    await a.revokeAttendeeSessions(EMAIL, 'test')
    const s = await a.createAttendeeSession({ email: EMAIL, normalizedEmail: EMAIL, ip: 'i', userAgent: 'u' })
    expect(h.store.get(`attendeeSessions/${s.sessionId}`)!.epoch).toBe(1)
    expect(await a.verifyAttendeeSession()).not.toBeNull()
  })

  it('4 · epoch mismatch: a LOWER session epoch is revoked; an equal one is valid', async () => {
    const a = await loadAuth()
    const id = 'd'.repeat(64)
    h.store.set(`attendeeSessionEpochs/${EMAIL}`, { epoch: 3 })
    h.jar.set(a.ATTENDEE_COOKIE, `${id}.${sig(SECRET, id)}`)
    h.store.set(`attendeeSessions/${id}`, { attendeeEmail: EMAIL, attendeeEmailNormalized: EMAIL, expiresAt: new Date(Date.now() + 86_400_000), epoch: 2 })
    expect(await a.verifyAttendeeSession()).toBeNull()
    h.store.set(`attendeeSessions/${id}`, { attendeeEmail: EMAIL, attendeeEmailNormalized: EMAIL, expiresAt: new Date(Date.now() + 86_400_000), epoch: 3 })
    expect(await a.verifyAttendeeSession()).not.toBeNull()
  })

  it('5 · concurrent revocations never lose an increment; a session created against a stale epoch is rejected', async () => {
    const a = await loadAuth()
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => a.revokeAttendeeSessions(EMAIL, 'race')))
    expect(results.sort()).toEqual([1, 2, 3, 4, 5])
    expect(h.store.get(`attendeeSessionEpochs/${EMAIL}`)!.epoch).toBe(5)

    // a session whose epoch was read just before another revocation landed: it carries 5, the current is 6
    const s = await a.createAttendeeSession({ email: EMAIL, normalizedEmail: EMAIL, ip: 'i', userAgent: 'u' })
    await a.revokeAttendeeSessions(EMAIL, 'race-after-read')
    h.jar.set(a.ATTENDEE_COOKIE, `${s.sessionId}.${sig(SECRET, s.sessionId)}`)
    expect(await a.verifyAttendeeSession()).toBeNull()
  })

  it('an unreadable epoch fails CLOSED (no session), and an expired session stays rejected', async () => {
    const a = await loadAuth()
    const s = await a.createAttendeeSession({ email: EMAIL, normalizedEmail: EMAIL, ip: 'i', userAgent: 'u' })
    h.failReadsFor = 'attendeeSessionEpochs/'
    expect(await a.verifyAttendeeSession()).toBeNull()
    h.failReadsFor = null
    h.store.set(`attendeeSessions/${s.sessionId}`, { ...h.store.get(`attendeeSessions/${s.sessionId}`)!, expiresAt: new Date(Date.now() - 1) })
    expect(await a.verifyAttendeeSession()).toBeNull()
  })

  it('8 · revocation writes ONLY the attendee epoch document — never an organizer collection or claim', async () => {
    const a = await loadAuth()
    await a.revokeAttendeeSessions(EMAIL, 'scope')
    expect(h.writes).toEqual([`attendeeSessionEpochs/${EMAIL}`])
    const src = readFileSync(resolve(process.cwd(), 'lib/attendee/auth.ts'), 'utf8')
    expect(src).not.toMatch(/collection\('users'\)|revokeRefreshTokens|adminAuth/)
    const access = readFileSync(resolve(process.cwd(), 'lib/team/access.ts'), 'utf8')
    expect(access).not.toMatch(/attendeeSessionEpochs|lib\/attendee\/auth/)   // organizer auth never reads attendee sessions
  })

  it('an email containing "/" can never hold or keep a session (no document path injection)', async () => {
    const a = await loadAuth()
    await expect(a.createAttendeeSession({ email: 'x/y@e.test', normalizedEmail: 'x/y@e.test', ip: 'i', userAgent: 'u' })).rejects.toThrow()
    await expect(a.revokeAttendeeSessions('x/y@e.test', 'r')).rejects.toThrow()
  })
})

describe('F2 · the attendee cookie uses its OWN secret, with no fallback', () => {
  it('6 · the cookie is signed with ATTENDEE_SESSION_SECRET; a cookie signed with TICKET_SECRET is rejected', async () => {
    const a = await loadAuth()
    const s = await a.createAttendeeSession({ email: EMAIL, normalizedEmail: EMAIL, ip: 'i', userAgent: 'u' })
    expect(h.jar.get(a.ATTENDEE_COOKIE)).toBe(`${s.sessionId}.${sig(SECRET, s.sessionId)}`)
    expect(SECRET).not.toBe(TICKET)
    h.jar.set(a.ATTENDEE_COOKIE, `${s.sessionId}.${sig(TICKET, s.sessionId)}`)
    expect(await a.verifyAttendeeSession()).toBeNull()
  })

  it('7 · MISSING or WEAK secret: no session is issued (nothing written) and none is accepted — never a fallback', async () => {
    for (const bad of ['', 'short-secret', 'a'.repeat(40)]) {
      vi.resetModules()
      const prev = process.env.ATTENDEE_SESSION_SECRET
      process.env.ATTENDEE_SESSION_SECRET = bad
      try {
        const a = await loadAuth()
        h.writes = []
        await expect(a.createAttendeeSession({ email: EMAIL, normalizedEmail: EMAIL, ip: 'i', userAgent: 'u' })).rejects.toThrow(/server key secret/)
        expect(h.writes).toEqual([])
        const id = 'e'.repeat(64)
        h.store.set(`attendeeSessions/${id}`, { attendeeEmail: EMAIL, attendeeEmailNormalized: EMAIL, expiresAt: new Date(Date.now() + 86_400_000) })
        h.jar.set(a.ATTENDEE_COOKIE, `${id}.${sig(TICKET, id)}`)          // even a ticket-secret signature
        expect(await a.verifyAttendeeSession()).toBeNull()
        const { attendeeSessionSecret } = await import('@/lib/security/serverKeys')
        expect(() => attendeeSessionSecret()).toThrow()
        const grant = await import('@/lib/certificates/photoGrant')
        await expect(grant.createCertificatePhotoGrant({ certificateId: 'c1', registrationId: 'r1', eventSlug: 's' } as never)).rejects.toThrow()
        expect(h.writes).toEqual([])                                     // the grant threw BEFORE its write
      } finally {
        process.env.ATTENDEE_SESSION_SECRET = prev
        vi.resetModules()
      }
    }
  })

  it('lib/env no longer falls back to TICKET_SECRET for the attendee secret', () => {
    const env = readFileSync(resolve(process.cwd(), 'lib/env.ts'), 'utf8').replace(/\r\n/g, '\n')
    expect(env).toContain("export const ATTENDEE_SESSION_SECRET = optional('ATTENDEE_SESSION_SECRET')\n")
    expect(env).not.toMatch(/optional\('ATTENDEE_SESSION_SECRET'\)\s*\|\|/)
  })

  it('the OTP routes answer a generic 503 BEFORE the limiter and before any code is read when the secret is missing', () => {
    for (const p of ['app/api/attendee/auth/verify-otp/route.ts', 'app/api/attendee/auth/request-otp/route.ts']) {
      const c = readFileSync(resolve(process.cwd(), p), 'utf8')
      const guard = c.indexOf('if (!isStrongServerSecret(ATTENDEE_SESSION_SECRET)) {')
      expect(guard, p).toBeGreaterThan(0)
      expect(guard, p).toBeLessThan(c.indexOf('await consumeSharedLimit('))
    }
  })
})

describe('F3 · rolling 24-hour wrong-code window (pure)', () => {
  it('9 · 20 failures inside 24 h reach the cap; the window ROLLS (no permanent lockout); malformed entries ignored', async () => {
    const w = await import('@/lib/attendee/otpFailureWindow')
    expect(w.OTP_DAILY_FAILURE_CAP).toBe(20)
    const now = 1_800_000_000_000
    const H = 3_600_000
    let list: number[] = []
    for (let i = 0; i < 19; i++) list = w.withFailure(w.recentFailures(list, now - (19 - i) * 60_000), now - (19 - i) * 60_000)
    expect(w.isDailyCapReached(w.recentFailures(list, now))).toBe(false)          // 19
    list = w.withFailure(w.recentFailures(list, now), now)
    expect(w.isDailyCapReached(w.recentFailures(list, now))).toBe(true)           // 20
    // 24 h after the OLDEST failure it ages out: one more attempt is allowed again
    const oldest = list[0]
    expect(w.isDailyCapReached(w.recentFailures(list, oldest + 24 * H))).toBe(false)
    expect(w.recentFailures(['x', null, -5, now + 1, now - 25 * H, now - H], now)).toEqual([now - H])
    expect(w.withFailure(Array.from({ length: 20 }, (_, i) => i + 1), 99)).toHaveLength(20)   // bounded
    expect(w.failureRecordExpiry([now - H, now]).getTime()).toBe(now + 24 * H)
  })

  it('the route checks the cap BEFORE the code (even a right code is refused), counts only wrong codes, same generic failure', () => {
    const c = readFileSync(resolve(process.cwd(), 'app/api/attendee/auth/verify-otp/route.ts'), 'utf8')
    // Attendee Auth Batch B — the transaction moved VERBATIM into the one shared verifier (also used by account
    // creation); the route calls it for purpose 'login'.
    expect(c).toContain("verifyAndConsumeAttendeeOtp({ normalizedEmail: normalized, otp, purpose: 'login', maxAttempts: sec.otpMaxAttempts })")
    const v = readFileSync(resolve(process.cwd(), 'lib/attendee/otpVerification.ts'), 'utf8')
    const tx = v.slice(v.indexOf('adminDb.runTransaction'))
    expect(tx).toContain('const [snap, failSnap] = await Promise.all([tx.get(otpRef), tx.get(failRef)])')
    expect(tx.indexOf("if (isDailyCapReached(recent)) return { kind: 'daily_cap' }")).toBeLessThan(tx.indexOf('verifyCode(otp, d.salt, d.codeHash)'))
    const wrong = tx.slice(tx.indexOf('if (!verifyCode('), tx.indexOf("return { kind: 'invalid'"))
    expect(wrong).toContain('tx.set(failRef, { failures, expiresAt: failureRecordExpiry(failures), updatedAt: new Date(now) })')
    expect(c).toContain("if (outcome.kind !== 'ok') {")   // every non-ok outcome (daily_cap included) → the one failure()
  })
})

describe('F4 · paid-donation eligibility', () => {
  it('12/13 · only successful and refunded donations are paid; initiated / pending / failed are not', async () => {
    const { isPaidDonationStatus, PAID_DONATION_STATUSES } = await import('@/lib/attendee/identity')
    expect([...PAID_DONATION_STATUSES]).toEqual(['successful', 'refunded'])
    for (const s of ['successful', 'refunded']) expect(isPaidDonationStatus(s)).toBe(true)
    for (const s of ['initiated', 'pending', 'failed', '', null, undefined, 'paid']) expect(isPaidDonationStatus(s)).toBe(false)
  })
  it('the list, the count and code eligibility all apply the SAME paid rule', () => {
    const d = readFileSync(resolve(process.cwd(), 'lib/attendee/data.ts'), 'utf8')
    const list = d.slice(d.indexOf('export async function listAttendeeDonations'), d.indexOf('// ─── Certificates'))
    expect(list).toContain('filtered:   true')
    expect(list).toContain('if (!isPaidDonationStatus(d.status)) return null')
    expect(d).toContain("count(donorDonations.where('status', '==', PAID_DONATION_STATUSES[0]))")
    expect(d).toContain("count(donorDonations.where('status', '==', PAID_DONATION_STATUSES[1]))")
    const i = readFileSync(resolve(process.cwd(), 'lib/attendee/identity.ts'), 'utf8')
    expect(i).toContain("...PAID_DONATION_STATUSES.map(s => donations.where('status', '==', s).limit(1).get())")
  })
})

describe('F5 · runner photos use the guard form of the session check', () => {
  it('14/15 · both photo paths call requireAttendee (valid, unexpired, NOT revoked, usable email) — never the weaker form', () => {
    const c = readFileSync(resolve(process.cwd(), 'features/runner-photos/services/photoAccess.ts'), 'utf8')
    expect(c.match(/await requireAttendee\(\)/g)).toHaveLength(2)
    expect(c).not.toMatch(/await verifyAttendeeSession\(\)/)
  })
  it('14/15 · requireAttendee refuses a revoked session and accepts a live one', async () => {
    const a = await loadAuth()
    const s = await a.createAttendeeSession({ email: EMAIL, normalizedEmail: EMAIL, ip: 'i', userAgent: 'u' })
    expect((await a.requireAttendee())?.sessionId).toBe(s.sessionId)
    await a.revokeAttendeeSessions(EMAIL, 'photo')
    expect(await a.requireAttendee()).toBeNull()
  })
})

describe('16 · guest registration is unaffected', () => {
  it('submit / create-order never issue, revoke, sign — or require — an attendee session', () => {
    for (const p of ['app/api/registrations/submit/route.ts', 'app/api/registrations/create-order/route.ts']) {
      const c = readFileSync(resolve(process.cwd(), p), 'utf8')
      expect(c, p).not.toMatch(/createAttendeeSession|attendeeSessionSecret|ATTENDEE_SESSION_SECRET|revokeAttendeeSessions/)
      // Product rule (2026-11-16): guest registration is always allowed — no route reads an attendee session as a gate.
      expect(c.match(/requireAttendee\(\)/g) ?? [], p).toHaveLength(0)
      expect(c, p).not.toMatch(/regRules\?\.requireLogin/)
    }
  })
})
