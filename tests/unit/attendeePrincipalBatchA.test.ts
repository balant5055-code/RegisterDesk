// Attendee Auth · Batch A — principal and organizer isolation (E1–E5).
//
// Firebase Admin is mocked: every document read is recorded, every write-capable method is a spy.
// Proves, at the seams themselves:
//   • ANY non-null `rd_principal` claim (not only 'attendee') is refused by verifyCaller and admin auth;
//   • the authoritative attendees/{uid} record is honoured where the claim is absent;
//   • organizer profile creation (ensureOrganizerProfile) refuses an attendee and writes nothing;
//   • organizers, staff and UNCLASSIFIED legacy users (D4) keep today's behaviour;
//   • the client screens an attendee principal out of the default (organizer) Firebase app;
//   • every verifyIdToken caller in the codebase is inventoried and classified.
// The three organizer auth ROUTES are exercised against the emulator in
// tests/emulator/attendeePrincipalBatchA.emu.test.ts (real tokens, real Firestore).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const h = vi.hoisted(() => {
  process.env.ATTENDEE_SESSION_SECRET = 'unit-test-principal-secret-0123456789abcdefABCDEF'
  return {
    docs:  {} as Record<string, Record<string, unknown> | undefined>,
    reads: [] as string[],
    failPaths: new Set<string>(),
    decoded: null as null | Record<string, unknown>,
    authUser: null as null | Record<string, unknown>,
    writes: { set: vi.fn(), update: vi.fn(), delete: vi.fn(), create: vi.fn() },
    setCustomUserClaims: vi.fn(),
  }
})

vi.mock('@/lib/firebase/admin', () => {
  const docRef = (path: string) => ({
    id: path.split('/').pop(),
    get: async () => {
      h.reads.push(path)
      if (h.failPaths.has(path.split('/')[0]) || h.failPaths.has(path)) throw new Error('firestore unavailable')
      const data = h.docs[path]
      return { exists: data !== undefined, data: () => data }
    },
    set: h.writes.set, update: h.writes.update, delete: h.writes.delete, create: h.writes.create,
  })
  return {
    adminAuth: {
      verifyIdToken: vi.fn(async () => { if (!h.decoded) throw new Error('bad token'); return h.decoded }),
      getUser: vi.fn(async () => { if (!h.authUser) throw new Error('no user'); return h.authUser }),
      setCustomUserClaims: h.setCustomUserClaims,
    },
    adminDb: {
      doc: (path: string) => docRef(path),
      collection: (c: string) => ({ doc: (id: string) => docRef(`${c}/${id}`) }),
    },
  }
})

import { hasPrincipalClaim, PRINCIPAL_CLAIM, ATTENDEE_PRINCIPAL_ERROR, ATTENDEE_ACCOUNTS_COLLECTION } from '@/lib/auth/principalClaim'
import { classifyPrincipal, isAttendeeIdentity, logPrincipalOutcome } from '@/lib/auth/principal'
import { verifyCaller } from '@/lib/team/access'
import { resolveAdminUid, resolveSuperAdminUid } from '@/lib/admin/auth'
import { ensureOrganizerProfile } from '@/lib/organizer/ensureProfile'
import { isAttendeePrincipalUser, isAttendeePath, ATTENDEE_SIGN_IN_PATH } from '@/lib/auth/attendeePrincipalClient'

const UID = 'uid-batch-a-0001'
const req = (path = '/api/organizer/events') => new Request(`https://app.test${path}`, { headers: { authorization: 'Bearer tok' } })
const token = (extra: Record<string, unknown> = {}) => ({ uid: UID, email: 'person@example.test', email_verified: true, ...extra })
/** Every claim VALUE that must count as a principal — not only the string 'attendee' (N1). */
const PRINCIPAL_VALUES: unknown[] = ['attendee', 'organizer', 'ATTENDEE', '', 0, false, true, {}, ['attendee']]

beforeEach(() => {
  h.docs = {}; h.reads = []; h.failPaths = new Set(); h.decoded = null; h.authUser = null
  for (const w of Object.values(h.writes)) w.mockClear()
  h.setCustomUserClaims.mockClear()
  delete process.env.ADMIN_UIDS
})
afterEach(() => vi.restoreAllMocks())

describe('1–2 · the claim rule: ANY non-null rd_principal value is a principal', () => {
  it('every non-null value counts; absent and null do not', () => {
    for (const v of PRINCIPAL_VALUES) expect(hasPrincipalClaim({ [PRINCIPAL_CLAIM]: v }), String(v)).toBe(true)
    expect(hasPrincipalClaim({})).toBe(false)
    expect(hasPrincipalClaim({ [PRINCIPAL_CLAIM]: null })).toBe(false)
    expect(hasPrincipalClaim({ [PRINCIPAL_CLAIM]: undefined })).toBe(false)
    expect(hasPrincipalClaim(null)).toBe(false)
    expect(hasPrincipalClaim(undefined)).toBe(false)
    expect(hasPrincipalClaim({ admin: true, role: 'attendee' })).toBe(false)   // other claims are not the principal claim
  })

  it('the rules carry the SAME rule (get(\'rd_principal\', null) != null), so server and rules agree', () => {
    const fs = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8')
    const st = readFileSync(resolve(process.cwd(), 'storage.rules'), 'utf8')
    expect(fs).toContain("request.auth.token.get('rd_principal', null) != null")
    expect(st).toContain("request.auth.token.get('rd_principal', null) == null")   // isOrganizerCapable = NOT a principal
  })
})

describe('1–2 · classifyPrincipal', () => {
  it('any principal claim value classifies as attendee with no read', async () => {
    for (const v of PRINCIPAL_VALUES) {
      h.reads = []
      h.docs[`users/${UID}`] = { role: 'organizer' }   // even with an organizer profile
      const r = await classifyPrincipal(token({ rd_principal: v }))
      expect(r.principal, String(v)).toEqual({ kind: 'attendee', basis: 'attendee_claim' })
      expect(h.reads).toEqual([])
    }
  })

  it('no claim, no staff, no organizer profile, but an attendees/{uid} record → attendee (attendee_record)', async () => {
    h.docs[`${ATTENDEE_ACCOUNTS_COLLECTION}/${UID}`] = { email: 'person@example.test' }
    const r = await classifyPrincipal(token())
    expect(r.principal).toEqual({ kind: 'attendee', basis: 'attendee_record' })
  })

  it('organizers and staff pay NO extra read (the record is read only in the otherwise-unknown case)', async () => {
    h.docs[`users/${UID}`] = { role: 'organizer' }
    expect((await classifyPrincipal(token())).principal.kind).toBe('organizer')
    expect(h.reads.sort()).toEqual([`staffAccounts/${UID}`, `users/${UID}`])
    h.reads = []; h.docs = { [`staffAccounts/${UID}`]: { username: 'gate' } }
    expect((await classifyPrincipal(token())).principal.kind).toBe('staff')
    expect(h.reads).not.toContain(`${ATTENDEE_ACCOUNTS_COLLECTION}/${UID}`)
  })

  it('D4 · an attendee-record READ FAILURE leaves the caller unknown (never newly blocked by an outage)', async () => {
    h.failPaths.add(ATTENDEE_ACCOUNTS_COLLECTION)
    const r = await classifyPrincipal(token())
    expect(r.principal).toEqual({ kind: 'unknown', basis: 'classification_error' })
    expect(r.profileSnap).toBeDefined()   // the moderation check still reuses the profile snapshot
  })
})

describe('1 · verifyCaller REFUSES an attendee principal; 8–9 · everyone else is unchanged', () => {
  it('any principal claim value → null (the route\'s existing 401), with no read at all', async () => {
    for (const v of PRINCIPAL_VALUES) {
      h.reads = []
      h.decoded = token({ rd_principal: v })
      h.docs[`users/${UID}`] = { role: 'organizer', accountStatus: 'active' }
      expect(await verifyCaller(req()), String(v)).toBeNull()
      expect(h.reads).toEqual([])
    }
  })

  it('refused under skipModeration too (the two workspace authorizers)', async () => {
    h.decoded = token({ rd_principal: 'attendee' })
    expect(await verifyCaller(req(), { skipModeration: true })).toBeNull()
  })

  it('an attendees/{uid} record without a claim → null', async () => {
    h.decoded = token()
    h.docs[`${ATTENDEE_ACCOUNTS_COLLECTION}/${UID}`] = { email: 'person@example.test' }
    expect(await verifyCaller(req())).toBeNull()
  })

  it('8 · an organizer is authorized exactly as before', async () => {
    h.decoded = token()
    h.docs[`users/${UID}`] = { role: 'organizer', accountStatus: 'active' }
    expect(await verifyCaller(req())).toEqual({ uid: UID, email: 'person@example.test', principal: { kind: 'organizer', basis: 'organizer_profile' } })
  })

  it('8 · staff (credential address or staffAccounts record) are authorized exactly as before', async () => {
    h.decoded = { uid: UID, email: 'gate1@staff.registerdesk.invalid', email_verified: true }
    expect((await verifyCaller(req()))?.principal?.kind).toBe('staff')
    h.decoded = token(); h.docs[`staffAccounts/${UID}`] = { username: 'gate' }
    expect((await verifyCaller(req()))?.principal?.kind).toBe('staff')
  })

  it('9 · D4 — an UNCLASSIFIED legacy user is still authorized (log-only), as before Batch A', async () => {
    h.decoded = token()
    expect(await verifyCaller(req())).toEqual({ uid: UID, email: 'person@example.test', principal: { kind: 'unknown', basis: 'no_positive_evidence' } })
  })

  it('9 · the email-verification gate and a suspended organizer are unchanged', async () => {
    h.decoded = token({ email_verified: false })
    expect(await verifyCaller(req())).toBeNull()
    h.decoded = token(); h.docs[`users/${UID}`] = { role: 'organizer', accountStatus: 'suspended' }
    expect(await verifyCaller(req())).toBeNull()
  })

  it('never writes and never changes a custom claim', async () => {
    h.decoded = token({ rd_principal: 'attendee' }); await verifyCaller(req())
    h.decoded = token(); await verifyCaller(req())
    for (const w of Object.values(h.writes)) expect(w).not.toHaveBeenCalled()
    expect(h.setCustomUserClaims).not.toHaveBeenCalled()
  })

  it('the refusal is logged privacy-safely (enforcement: refused; never uid, email or claim payload)', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {})
    h.decoded = token({ rd_principal: 'attendee' })
    await verifyCaller(req('/api/organizer/team'))
    const [msg, payload] = spy.mock.calls[0] as [string, Record<string, unknown>]
    expect(msg).toMatch(/attendee principal refused/)
    expect(payload).toMatchObject({ kind: 'attendee', basis: 'attendee_claim', path: '/api/organizer/team', enforcement: 'refused' })
    const blob = JSON.stringify(spy.mock.calls)
    expect(blob).not.toContain(UID); expect(blob).not.toContain('person@example.test'); expect(blob).not.toContain('rd_principal')
  })

  it('unknown outcomes stay log-only (enforcement: off)', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {})
    logPrincipalOutcome({ kind: 'unknown', basis: 'no_positive_evidence' }, UID, req())
    expect(spy.mock.calls[0][1]).toMatchObject({ enforcement: 'off' })
  })
})

describe('7 · admin authorization refuses an attendee principal', () => {
  it('a claim refuses even a uid listed in ADMIN_UIDS; the same uid without a claim is admin', async () => {
    process.env.ADMIN_UIDS = `other, ${UID}`
    for (const v of PRINCIPAL_VALUES) {
      h.decoded = token({ rd_principal: v })
      expect(await resolveAdminUid('Bearer tok'), String(v)).toBeNull()
      expect(await resolveSuperAdminUid('Bearer tok'), String(v)).toBeNull()
    }
    h.decoded = token()
    expect(await resolveAdminUid('Bearer tok')).toBe(UID)
    expect(await resolveSuperAdminUid('Bearer tok')).toBe(UID)
  })

  it('a non-admin without a claim is still refused (ADMIN_UIDS-only, unchanged)', async () => {
    process.env.ADMIN_UIDS = 'someone-else'
    h.decoded = token({ admin: true })
    expect(await resolveAdminUid('Bearer tok')).toBeNull()
  })
})

describe('5 · isAttendeeIdentity — the gate of every organizer-profile WRITE path', () => {
  it('claim → true with no read; record → true; neither → false', async () => {
    expect(await isAttendeeIdentity(UID, { rd_principal: '' })).toBe(true)
    expect(h.reads).toEqual([])
    h.docs[`${ATTENDEE_ACCOUNTS_COLLECTION}/${UID}`] = {}
    expect(await isAttendeeIdentity(UID, {})).toBe(true)
    h.docs = {}
    expect(await isAttendeeIdentity(UID, {})).toBe(false)
  })
  it('FAILS CLOSED: an unreadable record, or no uid, is treated as an attendee (refuse the write)', async () => {
    h.failPaths.add(ATTENDEE_ACCOUNTS_COLLECTION)
    expect(await isAttendeeIdentity(UID, {})).toBe(true)
    expect(await isAttendeeIdentity('', {})).toBe(true)
  })
})

describe('5 · ensureOrganizerProfile never creates or repairs an organizer profile for an attendee', () => {
  const organizerAuth = { uid: UID, email: 'person@example.test', displayName: 'Person', emailVerified: true, customClaims: {} }

  it('attendees/{uid} record → null, nothing written', async () => {
    h.docs[`${ATTENDEE_ACCOUNTS_COLLECTION}/${UID}`] = {}
    h.authUser = organizerAuth
    expect(await ensureOrganizerProfile(UID)).toBeNull()
    expect(h.writes.set).not.toHaveBeenCalled()
  })

  it('a principal claim on the Auth record (any value) → null, nothing written', async () => {
    for (const v of PRINCIPAL_VALUES) {
      h.writes.set.mockClear()
      h.authUser = { ...organizerAuth, customClaims: { rd_principal: v } }
      expect(await ensureOrganizerProfile(UID), String(v)).toBeNull()
      expect(h.writes.set).not.toHaveBeenCalled()
    }
  })

  it('an unreadable attendee record refuses (fail-closed) and writes nothing', async () => {
    h.failPaths.add(ATTENDEE_ACCOUNTS_COLLECTION)
    h.authUser = organizerAuth
    expect(await ensureOrganizerProfile(UID)).toBeNull()
    expect(h.writes.set).not.toHaveBeenCalled()
  })

  it('8 · a genuine missing organizer profile is still healed exactly as before', async () => {
    h.authUser = organizerAuth
    const p = await ensureOrganizerProfile(UID)
    expect(p).toMatchObject({ uid: UID, role: 'organizer', accountStatus: 'active', workspaceOwner: true, profileHealed: true })
    expect(h.writes.set).toHaveBeenCalledTimes(1)
  })

  it('8 · an EXISTING profile is returned untouched, with no attendee read and no write', async () => {
    h.docs[`users/${UID}`] = { role: 'organizer', name: 'Existing' }
    expect(await ensureOrganizerProfile(UID)).toEqual({ role: 'organizer', name: 'Existing' })
    expect(h.reads).toEqual([`users/${UID}`])
    expect(h.writes.set).not.toHaveBeenCalled()
  })
})

describe('E5 · the client screens an attendee principal out of the DEFAULT (organizer) Firebase app', () => {
  const user = (claims: Record<string, unknown> | Error) => ({
    getIdTokenResult: async () => { if (claims instanceof Error) throw claims; return { claims } },
  }) as unknown as Parameters<typeof isAttendeePrincipalUser>[0]

  it('isAttendeePrincipalUser follows the same rule; unreadable claims keep today\'s behaviour', async () => {
    for (const v of PRINCIPAL_VALUES) expect(await isAttendeePrincipalUser(user({ rd_principal: v })), String(v)).toBe(true)
    expect(await isAttendeePrincipalUser(user({}))).toBe(false)
    expect(await isAttendeePrincipalUser(user(new Error('offline')))).toBe(false)
    expect(await isAttendeePrincipalUser(null)).toBe(false)
  })

  it('the attendee sign-in destination and the attendee-path test', () => {
    expect(ATTENDEE_SIGN_IN_PATH).toBe('/attendee/login')
    expect(isAttendeePath('/attendee')).toBe(true)
    expect(isAttendeePath('/attendee/login')).toBe(true)
    expect(isAttendeePath('/attendeeX')).toBe(false)
    expect(isAttendeePath('/dashboard')).toBe(false)
  })

  const src = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

  it('AuthProvider screens the user in BOTH listeners before publishing it, and signs out only the default app', () => {
    const c = src('components/auth/AuthProvider.tsx')
    expect(c).toContain('void screenDefaultAppUser(raw).then(u => {')
    expect(c).toContain('const u = await screenDefaultAppUser(raw)')
    expect(c.indexOf('void screenDefaultAppUser(raw).then(u => {')).toBeLessThan(c.indexOf('setUser(u)'))
    expect(c).not.toMatch(/onAuthStateChanged\(auth, u => \{\s*setUser\(u\)/)
    expect(c).not.toMatch(/onIdTokenChanged\(auth, async u => \{\s*setUser\(u\)/)
    expect(c).toContain('await signOutDefaultAppPrincipal(auth)')   // the default app's Auth — nothing else
    expect(c).not.toMatch(/initializeApp|getApp\(|getAuth\(/)           // never touches another Firebase app
    expect(c).toContain('window.location.replace(ATTENDEE_SIGN_IN_PATH)')
  })

  it('the organizer login page checks the principal FIRST in the shared post-auth routing', () => {
    const c = src('app/(auth)/login/page.tsx')
    const route = c.slice(c.indexOf('const routeAfterAuth = async'), c.indexOf('// ── handlers'))
    const check = route.indexOf('if (current && await isAttendeePrincipalUser(current)) {')
    expect(check).toBeGreaterThan(0)
    expect(check).toBeLessThan(route.indexOf('router.push(safeRedirectTarget() ?? ROUTES.DASHBOARD)'))
    expect(check).toBeLessThan(route.indexOf("fetch('/api/auth/send-otp'"))
    expect(route).toContain('await signOutDefaultAppPrincipal(auth)')
    expect(route).toContain('router.replace(ATTENDEE_SIGN_IN_PATH)')
  })
})

describe('6 · the three organizer auth routes refuse BEFORE their first write (source order; behaviour in the emulator suite)', () => {
  const src = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
  const refusal = 'if (await isAttendeeIdentity(uid, decoded))'

  it('send-otp: before the limit read and every write', () => {
    const c = src('app/api/auth/send-otp/route.ts')
    const at = c.indexOf(refusal)
    expect(at).toBeGreaterThan(c.indexOf('decoded = await adminAuth.verifyIdToken(bearer, true)'))
    for (const w of ["adminDb.collection('otpRateLimits')", "adminDb.collection('otpRequests')", 'batch.set(', 'writeEmailLog(']) {
      expect(at, w).toBeLessThan(c.indexOf(w))
    }
    expect(c).toContain('{ error: ATTENDEE_PRINCIPAL_ERROR }, { status: 403 }')
  })

  it('verify-otp: before the body, the rate-limit write and the transaction — and re-checked IN the transaction', () => {
    const c = src('app/api/auth/verify-otp/route.ts')
    const at = c.indexOf(refusal)
    for (const w of ['await req.json()', 'checkDistributedRateLimit(', 'adminDb.runTransaction']) expect(at, w).toBeLessThan(c.indexOf(w))
    const tx = c.slice(c.indexOf('adminDb.runTransaction'))
    expect(tx).toContain('tx.get(adminDb.collection(ATTENDEE_ACCOUNTS_COLLECTION).doc(uid))')
    expect(tx.indexOf("if (attendeeSnapT.exists) return { kind: 'attendee' }")).toBeLessThan(tx.indexOf('tx.update('))
    expect(c).toContain("case 'attendee':  return NextResponse.json({ error: ATTENDEE_PRINCIPAL_ERROR }, { status: 403 })")
  })

  it('social-profile: before the Auth lookup and ensureOrganizerProfile; the Auth record\'s claims are checked too', () => {
    const c = src('app/api/auth/social-profile/route.ts')
    const at = c.indexOf("if (await isAttendeeIdentity(uid, decoded)) return done('attendee')")
    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThan(c.indexOf('authUser = await adminAuth.getUser(uid)'))
    expect(c.indexOf("if (hasPrincipalClaim(authUser.customClaims)) return done('attendee')")).toBeLessThan(c.indexOf('await ensureOrganizerProfile(uid)'))
  })

  it('the error code is shared', () => expect(ATTENDEE_PRINCIPAL_ERROR).toBe('ATTENDEE_ACCOUNT'))
})

// ── 10 · every verifyIdToken caller, inventoried and classified ─────────────────────────────────────
// A new caller FAILS this test until it is classified here — so no route can quietly start trusting a
// Firebase token without someone deciding what an attendee principal means for it.
type Klass =
  | 'organizer-seam: refuses attendee principal'
  | 'admin-seam: refuses attendee principal'
  | 'organizer-profile route: refuses attendee principal before writing'
  | 'resource-owner match (uid === organizerUid / owner uid): grants nothing by principal kind'
  | 'optional guest identity: uid/email recorded, never organizer access'
  | 'comment only (no call)'
  // Attendee Auth Batch C — the ONE place an attendee principal's token is ACCEPTED, and only for the attendee
  // cookie session (never organizer access): rd_principal === 'attendee', password sign-in, fresh, active account.
  | 'attendee-session exchange: REQUIRES the attendee principal; grants the attendee session only'

const INVENTORY: Record<string, Klass> = {
  'lib/attendee/passwordSession.ts':                                'attendee-session exchange: REQUIRES the attendee principal; grants the attendee session only',
  'lib/team/access.ts':                                             'organizer-seam: refuses attendee principal',
  'lib/admin/auth.ts':                                              'admin-seam: refuses attendee principal',
  'lib/staff/service.ts':                                           'comment only (no call)',
  'app/api/auth/send-otp/route.ts':                                 'organizer-profile route: refuses attendee principal before writing',
  'app/api/auth/verify-otp/route.ts':                               'organizer-profile route: refuses attendee principal before writing',
  'app/api/auth/social-profile/route.ts':                           'organizer-profile route: refuses attendee principal before writing',
  'app/api/certificates/[certificateId]/route.ts':                  'resource-owner match (uid === organizerUid / owner uid): grants nothing by principal kind',
  'app/api/certificates/[certificateId]/file/route.ts':             'resource-owner match (uid === organizerUid / owner uid): grants nothing by principal kind',
  'app/api/certificates/[certificateId]/file/personalized/route.ts':'resource-owner match (uid === organizerUid / owner uid): grants nothing by principal kind',
  'app/api/donations/receipt/[receiptId]/route.ts':                 'resource-owner match (uid === organizerUid / owner uid): grants nothing by principal kind',
  'app/api/receipts/[registrationId]/route.ts':                     'resource-owner match (uid === organizerUid / owner uid): grants nothing by principal kind',
  'app/api/tickets/[registrationId]/pdf/route.ts':                  'resource-owner match (uid === organizerUid / owner uid): grants nothing by principal kind',
  // Team Registration 2.0 · Phase 7 — a member's ticket PDF: the member token, or the event organizer's ID token.
  'app/api/tickets/[registrationId]/members/[memberId]/pdf/route.ts': 'resource-owner match (uid === organizerUid / owner uid): grants nothing by principal kind',
  'app/api/donations/create-order/route.ts':                        'optional guest identity: uid/email recorded, never organizer access',
  'app/api/registrations/check-duplicate/route.ts':                 'optional guest identity: uid/email recorded, never organizer access',
  'app/api/registrations/create-order/route.ts':                    'optional guest identity: uid/email recorded, never organizer access',
  'app/api/registrations/submit/route.ts':                          'optional guest identity: uid/email recorded, never organizer access',
  'app/api/registrations/uploads/prepare/route.ts':                 'optional guest identity: uid/email recorded, never organizer access',
  'app/api/registrations/verify-payment/route.ts':                  'optional guest identity: uid/email recorded, never organizer access',
  'app/api/report/route.ts':                                        'optional guest identity: uid/email recorded, never organizer access',
  'app/api/waitlist/join/route.ts':                                 'optional guest identity: uid/email recorded, never organizer access',
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (name !== 'node_modules') walk(p, out) }
    else if (/\.(ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}

describe('10 · verifyIdToken inventory', () => {
  const root = process.cwd()
  const callers = ['app', 'lib', 'features', 'components']
    .flatMap(d => walk(resolve(root, d)))
    .filter(f => readFileSync(f, 'utf8').includes('verifyIdToken'))
    .map(f => relative(root, f).replace(/\\/g, '/'))
    .sort()

  it('exactly the inventoried files call (or mention) verifyIdToken: 18 routes + 4 libraries (Batch C: +passwordSession; Team 2.0: +member PDF)', () => {
    expect(callers).toEqual(Object.keys(INVENTORY).sort())
    expect(callers.filter(f => f.startsWith('app/'))).toHaveLength(18)
    expect(callers.filter(f => f.startsWith('lib/'))).toHaveLength(4)
  })

  it('Batch C · the attendee-session exchange accepts ONLY a fresh attendee password sign-in for an ACTIVE account', () => {
    const c = readFileSync(resolve(root, 'lib/attendee/passwordSession.ts'), 'utf8')
    expect(c).toContain('adminAuth.verifyIdToken(idToken, true)')                                   // revocation-checked
    expect(c).toContain("decoded.firebase?.sign_in_provider !== 'password'")
    expect(c).toContain('decoded[PRINCIPAL_CLAIM] !== ATTENDEE_PRINCIPAL')
    expect(c).toContain("state.kind !== 'active' || state.uid !== decoded.uid")
    expect(c).toContain('(await adminDb.doc(`users/${decoded.uid}`).get()).exists')
    expect(c).not.toMatch(/authorizeWorkspace|requireOwner\(|requirePermission\(|ensureOrganizerProfile/)
  })

  it('every seam classified as refusing actually contains its refusal', () => {
    const c = (p: string) => readFileSync(resolve(root, p), 'utf8')
    expect(c('lib/team/access.ts')).toContain("if (principal.kind === 'attendee') {")
    expect(c('lib/admin/auth.ts')).toContain('if (hasPrincipalClaim(decoded)) return null')
    for (const [f, k] of Object.entries(INVENTORY)) {
      if (k.startsWith('organizer-profile route')) expect(c(f), f).toContain('isAttendeeIdentity(uid, decoded)')
    }
  })

  it('no organizer-grant decision exists in the guest/owner routes: none reads role, users/{uid} or a workspace', () => {
    for (const [f, k] of Object.entries(INVENTORY)) {
      if (!k.startsWith('resource-owner') && !k.startsWith('optional guest')) continue
      const c = readFileSync(resolve(root, f), 'utf8')
      expect(c, f).not.toMatch(/authorizeWorkspace|authorizeAnyWorkspace|requireOwner\(|requirePermission\(/)
    }
  })
})
