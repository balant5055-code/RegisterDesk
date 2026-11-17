// Phase 1B-1 — positive principal classification (lib/auth/principal) and its LOG-ONLY
// integration into verifyCaller (lib/team/access). Firebase Admin is mocked: every read is
// recorded, and every write-capable method is a spy that must never be called.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => {
  // A strong secret so the keyed log reference can be derived (tests/setup.ts's default is short).
  process.env.ATTENDEE_SESSION_SECRET = 'unit-test-principal-secret-0123456789abcdefABCDEF'
  return {
    docs:  {} as Record<string, Record<string, unknown> | undefined>,
    reads: [] as string[],
    failReads: false,
    decoded: null as null | Record<string, unknown>,
    writes: { set: vi.fn(), update: vi.fn(), delete: vi.fn(), create: vi.fn() },
    setCustomUserClaims: vi.fn(),
  }
})

vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {
    verifyIdToken: vi.fn(async () => { if (!h.decoded) throw new Error('bad token'); return h.decoded }),
    setCustomUserClaims: h.setCustomUserClaims,
  },
  adminDb: {
    doc: (path: string) => ({
      get: async () => {
        h.reads.push(path)
        if (h.failReads) throw new Error('firestore unavailable')
        const data = h.docs[path]
        return { exists: data !== undefined, data: () => data }
      },
      set: h.writes.set, update: h.writes.update, delete: h.writes.delete, create: h.writes.create,
    }),
    collection: () => { throw new Error('unexpected collection() read in this test') },
  },
}))

import { classifyPrincipal, logPrincipalOutcome } from '@/lib/auth/principal'
import { verifyCaller } from '@/lib/team/access'
import { isModerated } from '@/lib/admin/organizerStatus'

const UID = 'uid-principal-test-0001'
const req = (path = '/api/organizer/events') => new Request(`https://app.test${path}`, { headers: { authorization: 'Bearer tok' } })
const token = (extra: Record<string, unknown> = {}) => ({ uid: UID, email: 'person@example.test', email_verified: true, ...extra })

beforeEach(() => {
  h.docs = {}; h.reads = []; h.failReads = false; h.decoded = null
  for (const w of Object.values(h.writes)) w.mockClear()
  h.setCustomUserClaims.mockClear()
})
afterEach(() => vi.restoreAllMocks())

describe('classifyPrincipal — priority: attendee claim → staff → organizer profile → unknown', () => {
  it('the attendee claim wins over an organizer profile, and needs no read', async () => {
    h.docs[`users/${UID}`] = { role: 'organizer', workspaceOwner: true }
    const r = await classifyPrincipal(token({ rd_principal: 'attendee' }))
    expect(r.principal).toEqual({ kind: 'attendee', basis: 'attendee_claim' })
    expect(h.reads).toEqual([])
  })

  it('a staff credential address is staff, with no read', async () => {
    const r = await classifyPrincipal(token({ email: 'gate1@staff.registerdesk.invalid' }))
    expect(r.principal).toEqual({ kind: 'staff', basis: 'staff_email' })
    expect(h.reads).toEqual([])
  })

  it('a staffAccounts record is staff even with an organizer-shaped profile (healed staff)', async () => {
    h.docs[`staffAccounts/${UID}`] = { status: 'active' }
    h.docs[`users/${UID}`] = { role: 'organizer', workspaceOwner: false }
    const r = await classifyPrincipal(token())
    expect(r.principal).toEqual({ kind: 'staff', basis: 'staff_account' })
  })

  it('an existing users profile with role organizer is an organizer', async () => {
    h.docs[`users/${UID}`] = { role: 'organizer', workspaceOwner: true, accountStatus: 'active' }
    const r = await classifyPrincipal(token())
    expect(r.principal).toEqual({ kind: 'organizer', basis: 'organizer_profile' })
    expect(r.profileSnap?.exists).toBe(true)
  })

  it('a verified identity with no profile, staff record or claim is UNKNOWN — never organizer', async () => {
    const r = await classifyPrincipal(token({ email_verified: true }))
    expect(r.principal).toEqual({ kind: 'unknown', basis: 'no_positive_evidence' })
  })

  it('email verification alone, or a non-organizer role, does not make an organizer', async () => {
    h.docs[`users/${UID}`] = { role: 'attendee' }
    expect((await classifyPrincipal(token({ email_verified: true }))).principal.kind).toBe('unknown')
    h.docs[`users/${UID}`] = { name: 'no role at all' }
    expect((await classifyPrincipal(token())).principal.kind).toBe('unknown')
  })

  it('classifying a missing profile creates nothing and changes no claim', async () => {
    await classifyPrincipal(token())
    for (const w of Object.values(h.writes)) expect(w).not.toHaveBeenCalled()
    expect(h.setCustomUserClaims).not.toHaveBeenCalled()
    // Attendee Auth Batch A — the otherwise-unknown case also reads the attendees/{uid} record (read-only).
    expect(h.reads.sort()).toEqual([`attendees/${UID}`, `staffAccounts/${UID}`, `users/${UID}`])
  })

  it('a read failure classifies as unknown/classification_error and never throws', async () => {
    h.failReads = true
    await expect(classifyPrincipal(token())).resolves.toEqual({ principal: { kind: 'unknown', basis: 'classification_error' } })
  })
})

describe('verifyCaller — LOG-ONLY: every decision unchanged, principal attached', () => {
  it('an unknown verified identity is still authorized exactly as before (not blocked yet)', async () => {
    h.decoded = token()
    const r = await verifyCaller(req())
    expect(r).toEqual({ uid: UID, email: 'person@example.test', principal: { kind: 'unknown', basis: 'no_positive_evidence' } })
  })

  // Attendee Auth Batch A — the 1B-1 "not blocked yet" expectation is superseded: an attendee
  // principal is now REFUSED (tests/unit/attendeePrincipalBatchA.test.ts covers every claim value).
  it('an attendee-claim identity is REFUSED since Attendee Auth Batch A', async () => {
    h.decoded = token({ rd_principal: 'attendee' })
    expect(await verifyCaller(req())).toBeNull()
  })

  it('an organizer is returned with its principal; the profile is read ONCE (shared with moderation)', async () => {
    h.docs[`users/${UID}`] = { role: 'organizer', accountStatus: 'active' }
    h.decoded = token()
    expect((await verifyCaller(req()))?.principal).toEqual({ kind: 'organizer', basis: 'organizer_profile' })
    expect(h.reads.filter(p => p === `users/${UID}`)).toHaveLength(1)
  })

  it('moderation is unchanged: a suspended organizer is still refused', async () => {
    h.docs[`users/${UID}`] = { role: 'organizer', accountStatus: 'suspended' }
    h.decoded = token()
    expect(await verifyCaller(req())).toBeNull()
  })

  it('moderation is unchanged under skipModeration: the authorizers still decide it themselves', async () => {
    h.docs[`users/${UID}`] = { role: 'organizer', accountStatus: 'suspended' }
    h.decoded = token()
    expect((await verifyCaller(req(), { skipModeration: true }))?.uid).toBe(UID)
  })

  it('the email-verification gate is unchanged', async () => {
    h.decoded = token({ email_verified: false })
    expect(await verifyCaller(req())).toBeNull()
    expect(h.reads).toEqual([])                     // refused before any classification read
  })

  it('a missing or invalid token is unchanged', async () => {
    expect(await verifyCaller(new Request('https://app.test/x'))).toBeNull()
    h.decoded = null
    expect(await verifyCaller(req())).toBeNull()
  })

  it('a classification read failure behaves exactly as before: moderation re-reads and fails → null', async () => {
    h.decoded = token(); h.failReads = true
    expect(await verifyCaller(req())).toBeNull()                              // as before: the moderation read throws
    expect((await verifyCaller(req(), { skipModeration: true }))?.principal)   // the authorizer path is unaffected
      .toEqual({ kind: 'unknown', basis: 'classification_error' })
  })

  it('a logging failure never affects authorization', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => { throw new Error('log sink down') })
    h.decoded = token()
    expect((await verifyCaller(req()))?.uid).toBe(UID)
  })

  it('verifyCaller never writes and never changes custom claims', async () => {
    h.decoded = token()
    await verifyCaller(req())
    h.decoded = token({ rd_principal: 'attendee' })
    await verifyCaller(req())
    for (const w of Object.values(h.writes)) expect(w).not.toHaveBeenCalled()
    expect(h.setCustomUserClaims).not.toHaveBeenCalled()
  })
})

describe('log-only records are privacy-safe', () => {
  it('logs unknown/attendee outcomes with kind, basis, path and a keyed reference — never uid, email or token', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {})
    h.decoded = token({ rd_principal: 'attendee' })
    await verifyCaller(req('/api/organizer/team'))
    expect(spy).toHaveBeenCalledTimes(1)
    const [msg, payload] = spy.mock.calls[0] as [string, Record<string, unknown>]
    // Attendee Auth Batch A — an attendee outcome is now a REFUSAL (unknown outcomes stay log-only / 'off').
    expect(msg).toMatch(/attendee principal refused/)
    expect(payload).toMatchObject({ kind: 'attendee', basis: 'attendee_claim', path: '/api/organizer/team', enforcement: 'refused' })
    expect(payload.ref).toMatch(/^[0-9a-f]{16}$/)
    const blob = JSON.stringify(spy.mock.calls)
    expect(blob).not.toContain(UID)
    expect(blob).not.toContain('person@example.test')
    expect(blob).not.toContain('Bearer')
    expect(blob).not.toContain('rd_principal')
  })

  it('does not log organizer or staff outcomes (enforcement leaves them unchanged)', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {})
    logPrincipalOutcome({ kind: 'organizer', basis: 'organizer_profile' }, UID, req())
    logPrincipalOutcome({ kind: 'staff', basis: 'staff_email' }, UID, req())
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('isModerated — the optional preloaded snapshot', () => {
  it('ignores a non-snapshot second argument (e.g. an Array.map index) and reads as before', async () => {
    h.docs[`users/${UID}`] = { role: 'organizer', accountStatus: 'banned' }
    expect(await isModerated(UID, 0 as unknown)).toBe(true)
    expect(await isModerated(UID, 1 as unknown)).toBe(true)
    expect(h.reads).toEqual([`users/${UID}`, `users/${UID}`])
  })

  it('uses a genuine snapshot without reading', async () => {
    const snap = { exists: true, data: () => ({ accountStatus: 'suspended' }) }
    expect(await isModerated(UID, snap)).toBe(true)
    expect(h.reads).toEqual([])
  })

  it('a missing profile still fails open to active (unchanged)', async () => {
    expect(await isModerated(UID)).toBe(false)
  })
})
