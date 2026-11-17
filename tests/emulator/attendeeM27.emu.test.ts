// M2-7 — on the Firestore emulator, through the REAL code paths:
//   #4 GET /api/attendee/me applies the SAME session rule as every guarded attendee route (requireAttendee): a session
//      whose stored email is empty / malformed / not normalized is NOT "authenticated" (before: { authenticated: true,
//      email: '' } while the data routes answered 401). A valid session is unchanged, and verifyAttendeeSession — which the
//      approved-contact access check reads — still returns the raw session record (its behaviour is not changed here).
//   #3 a still-open refund claim (refund_pending) whose only gateway attempt FAILED reads the SAME line in the list
//      (listAttendeeRegistrations) and the detail (getAttendeeRegistrationDetail → toAttendeeRegistrationResponse).
// PRIVATE namespace (m27<pid>); every document written is deleted afterwards.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `m27${process.pid}`
const A = `${P}-a@rd.test`

const h = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (h.jar.has(name) ? { name, value: h.jar.get(name)! } : undefined),
    set: (name: string, value: string, opts?: { maxAge?: number }) => {
      if (opts?.maxAge === 0 || value === '') h.jar.delete(name)
      else h.jar.set(name, value)
    },
  }),
}))

describeEmu('M2-7 — /me session rule (#4) and failed-attempt refund wording parity (#3)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let auth: typeof import('@/lib/attendee/auth')
  let me: () => Promise<Response>
  const written: string[] = []

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    auth = await import('@/lib/attendee/auth')
    ;({ GET: me } = await import('@/app/api/attendee/me/route') as never)
  }, T)

  beforeEach(() => { h.jar.clear() })

  afterAll(async () => { if (db) for (const p of written) await db.recursiveDelete(db.doc(p)).catch(() => null) }, T)

  /** A real session record + signed cookie, written by the production helper. */
  async function signIn(email: string, normalizedEmail: string) {
    const s = await auth.createAttendeeSession({ email, normalizedEmail, ip: '127.0.0.1', userAgent: 'm27-test' })
    written.push(`attendeeSessions/${s.sessionId}`)
    return s
  }
  const body = async () => (await me()).json()

  it('#4: a valid session is unchanged — authenticated, with its display email', async () => {
    await signIn(`${P}-Valid@rd.test`, `${P}-valid@rd.test`)
    expect(await body()).toEqual({ authenticated: true, email: `${P}-Valid@rd.test` })
    expect(await auth.requireAttendee()).not.toBeNull()
  }, T)

  it('#4: empty / blank / malformed / not-normalized stored emails → { authenticated: false }, exactly as requireAttendee says', async () => {
    // Attendee Auth Batch F (F1) — an EMPTY email has no session epoch, so no session can be issued for it at all, and
    // a pre-existing record carrying one is rejected outright (verifyAttendeeSession → null; stricter than before).
    await expect(auth.createAttendeeSession({ email: 'Display Name', normalizedEmail: '', ip: '127.0.0.1', userAgent: 'm27-test' })).rejects.toThrow()
    {
      const { createHmac } = await import('node:crypto')
      const id = 'e'.repeat(63) + '7'
      await db.doc(`attendeeSessions/${id}`).set({ attendeeEmail: 'Display Name', attendeeEmailNormalized: '', expiresAt: new Date(Date.now() + 86_400_000) })
      written.push(`attendeeSessions/${id}`)
      h.jar.set(auth.ATTENDEE_COOKIE, `${id}.${createHmac('sha256', process.env.ATTENDEE_SESSION_SECRET!).update(id).digest('hex')}`)
      expect(await body()).toEqual({ authenticated: false })
      expect(await auth.verifyAttendeeSession()).toBeNull()
    }
    for (const bad of [' ', 'not-an-email', `${P}-UPPER@rd.test`, ` ${P}-pad@rd.test`, `${P}@`, '@rd.test']) {
      h.jar.clear()
      const s = await signIn('Display Name', bad)
      expect(await body(), JSON.stringify(bad)).toEqual({ authenticated: false })
      expect(await auth.requireAttendee(), JSON.stringify(bad)).toBeNull()
      // approved-contact reads verifyAttendeeSession: its result for the same record is unchanged by M2-7
      expect((await auth.verifyAttendeeSession())?.sessionId, JSON.stringify(bad)).toBe(s.sessionId)
    }
  }, T)

  it('#4: no cookie, a forged cookie and an expired session stay { authenticated: false }; nothing else is sent', async () => {
    expect(await body()).toEqual({ authenticated: false })
    h.jar.set(auth.ATTENDEE_COOKIE, `${'a'.repeat(64)}.${'0'.repeat(64)}`)
    expect(await body()).toEqual({ authenticated: false })
    h.jar.clear()
    const s = await signIn(`${P}-exp@rd.test`, `${P}-exp@rd.test`)
    await db.doc(`attendeeSessions/${s.sessionId}`).update({ expiresAt: new Date(Date.now() - 60_000) })
    const r = await body()
    expect(r).toEqual({ authenticated: false })
    expect(Object.keys(r)).toEqual(['authenticated'])
  }, T)

  it('#3: list and detail say the SAME thing for an open claim whose only attempt failed; nothing claims completion', async () => {
    const { listAttendeeRegistrations } = await import('@/lib/attendee/data')
    const { getAttendeeRegistrationDetail } = await import('@/lib/attendee/registrationDetail')
    const { toAttendeeRegistrationResponse } = await import('@/lib/attendee/registrationDetailResponse')
    const { REFUND_LINE_ATTEMPT_FAILED } = await import('@/lib/attendee/refundConsistency')
    const put = async (p: string, d: Record<string, unknown>) => { await db.doc(p).set(d); written.push(p) }
    const at = new Date('2026-11-04T08:00:00Z')
    const reg = (k: string, extra: Record<string, unknown> = {}) => put(`registrations/${P}-${k}`, {
      attendee: { name: 'QA', email: A }, eventSlug: `${P}-ev`, eventName: 'Run', status: 'confirmed', paymentStatus: 'refund_pending',
      amount: 50_000, paymentProvider: 'razorpay', ticketCode: `RD-${k.toUpperCase().slice(0, 6)}`, registeredAt: new Date(),
      refundClaim: { amountPaise: 50_000 }, ...extra,
    })
    const gw = (rid: string, regKey: string, extra: Record<string, unknown>) => put(`registrationRefunds/${rid}`, {
      id: rid, registrationId: `${P}-${regKey}`, amountPaise: 50_000, origin: 'organizer', createdAt: at, ...extra,
    })
    await reg('failed')                                   // only attempt failed → the new wording
    await gw(`rfnd_${P}_f`, 'failed', { status: 'failed', failedAt: at })
    await reg('retrying')                                 // failed, then a new attempt is processing → ordinary wording
    await gw(`rfnd_${P}_r1`, 'retrying', { status: 'failed', failedAt: at })
    await gw(`rfnd_${P}_r2`, 'retrying', { status: 'linked', processedAt: null, metadata: { gatewayStatus: 'pending' } })

    const items = (await listAttendeeRegistrations(A, { limit: 20 })).items
    const detail = async (k: string) => toAttendeeRegistrationResponse((await getAttendeeRegistrationDetail(`${P}-${k}`, A))!)

    const f = items.find(r => r.registrationId === `${P}-failed`)!
    const fd = await detail('failed')
    expect(f.refundLine).toBe(REFUND_LINE_ATTEMPT_FAILED)
    expect(fd.refunds.line).toBe(REFUND_LINE_ATTEMPT_FAILED)
    expect(fd.paymentStatusLabel).toBe('Refund in progress')           // the authoritative claim state is NOT re-labelled
    expect(fd.refunds.history.map(e => e.state)).toEqual(['failed'])
    expect(JSON.stringify(fd.refunds)).not.toMatch(/completed/i)               // no refund is called completed
    expect(fd.payment.refundedPaise).toBe(0)                           // nothing returned is claimed

    const r = items.find(x => x.registrationId === `${P}-retrying`)!
    const rd = await detail('retrying')
    expect(r.refundLine).not.toBe(REFUND_LINE_ATTEMPT_FAILED)
    expect(rd.refunds.line).toBe(r.refundLine)                         // still the same in both views
    expect(rd.refunds.history.map(e => e.state).sort()).toEqual(['failed', 'processing'])
  }, T)
})
