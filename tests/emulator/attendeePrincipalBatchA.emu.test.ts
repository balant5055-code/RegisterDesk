// Attendee Auth · Batch A — principal and organizer isolation, against the EMULATORS with real
// Auth-emulator ID tokens.
//
//   RULES (Firestore)  firestore.rules loaded FROM DISK into this suite's own emulator project; every
//                      organizer-owned client path under users/{uid} refuses a token carrying ANY
//                      `rd_principal` claim, while the SAME uid without the claim keeps its access — so the
//                      claim is the only variable. attendees / attendeeSessionEpochs / attendeeAuthCodes are
//                      server-only for everyone.
//   RULES (Storage)    the three organizer {uid} paths refuse the claimed token for write, delete and (for
//                      certificate templates) read, while the same uid without the claim keeps working.
//   ROUTES / SEAMS     the three organizer auth routes, verifyCaller, admin auth and ensureOrganizerProfile
//                      refuse an attendee principal — by claim AND by attendees/{uid} record — and WRITE
//                      NOTHING; organizers, staff and unclassified legacy users (D4) are unchanged.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const FS_HOST   = process.env.FIRESTORE_EMULATOR_HOST
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST
const ST_HOST   = process.env.FIREBASE_STORAGE_EMULATOR_HOST
const describeEmu = FS_HOST && AUTH_HOST ? describe : describe.skip
const describeStorage = FS_HOST && AUTH_HOST && ST_HOST ? describe : describe.skip
const T = 120_000

const RULES_PROJECT = 'demo-registerdesk-attendee-principal-rules'
const API_KEY = process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? 'demo-api-key'
const BUCKET  = process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ?? 'demo-registerdesk.appspot.com'
const TAG = `bA-${process.pid}`
/** Every claim value must be refused — not only 'attendee' (N1). */
const CLAIM_VALUES: unknown[] = ['attendee', 'organizer', '']

let adminAuth: import('firebase-admin/auth').Auth
let adminDb: import('firebase-admin/firestore').Firestore
const createdUids: string[] = []

async function newUser(tag: string, opts: { emailVerified?: boolean; email?: string } = {}): Promise<string> {
  const u = await adminAuth.createUser({
    email: opts.email ?? `${TAG}-${tag}-${createdUids.length}@rd.test`,
    password: 'BatchAPassw0rd!', emailVerified: opts.emailVerified ?? true,
  })
  createdUids.push(u.uid)
  return u.uid
}

/** A real ID token for `uid`; `claims` become developer claims IN the token (as a server-set claim would). */
async function idToken(uid: string, claims?: Record<string, unknown>): Promise<string> {
  const custom = await adminAuth.createCustomToken(uid, claims)
  const res = await fetch(`http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${API_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: custom, returnSecureToken: true }),
  })
  const body = await res.json() as { idToken?: string }
  if (!body.idToken) throw new Error(`no idToken: ${JSON.stringify(body)}`)
  return body.idToken
}

beforeAll(async () => {
  if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
  ;({ adminAuth, adminDb } = await import('@/lib/firebase/admin'))
}, T)

afterAll(async () => {
  for (const uid of createdUids) await adminAuth.deleteUser(uid).catch(() => null)
}, T)

// ═══ Firestore rules ═════════════════════════════════════════════════════════════════════════════════
describeEmu('Batch A · firestore.rules — attendee principals refused on every organizer-owned path', () => {
  const DOCS = `http://${FS_HOST}/v1/projects/${RULES_PROJECT}/databases/(default)/documents`
  let rulesDb: import('firebase-admin/firestore').Firestore
  const call = async (method: string, path: string, token: string, fields?: Record<string, unknown>) =>
    (await fetch(`${DOCS}/${path}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      ...(fields ? { body: JSON.stringify({ fields }) } : {}),
    })).status
  const S = (v: string) => ({ stringValue: v })
  const NUL = { nullValue: null }
  const pendingProfile = (uid: string) => ({
    uid: S(uid), name: S('Batch A'), email: S('ba@rd.test'), organizationName: S('BA Co'),
    role: S('organizer'), emailVerified: { booleanValue: false }, accountStatus: S('pending'),
    verification: { mapValue: { fields: { email: { mapValue: { fields: { verified: { booleanValue: false }, verifiedAt: NUL, verifiedMethod: NUL } } } } } },
    trust: { mapValue: { fields: { level: S('unverified'), score: { integerValue: '0' }, badges: { arrayValue: { values: [] } } } } },
  })

  /** Every organizer-owned client operation for `uid`, using `token`; returns { op: status }. */
  async function organizerOps(uid: string, token: string, n: number): Promise<Record<string, number>> {
    // fixtures (Admin SDK, rules bypassed) for the read/update cases
    await rulesDb.doc(`users/${uid}`).set({ uid, name: 'Batch A', role: 'organizer', accountStatus: 'active' })
    await rulesDb.doc(`users/${uid}/eventDrafts/seed`).set({ status: 'draft', currentStep: 1 })
    await rulesDb.doc(`users/${uid}/campaignDrafts/seed`).set({ status: 'draft', publishedCampaignId: null, publishedSlug: null })
    await rulesDb.doc(`users/${uid}/notifications/n1`).set({ title: 'hello', read: false })
    const out: Record<string, number> = {}
    out['users read']             = await call('GET',   `users/${uid}`, token)
    out['users update']           = await call('PATCH', `users/${uid}?updateMask.fieldPaths=name`, token, { name: S(`renamed-${n}`) })
    out['eventDrafts read']       = await call('GET',   `users/${uid}/eventDrafts/seed`, token)
    out['eventDrafts create']     = await call('POST',  `users/${uid}/eventDrafts?documentId=new${n}`, token, { status: S('draft'), currentStep: { integerValue: '1' } })
    out['eventDrafts update']     = await call('PATCH', `users/${uid}/eventDrafts/seed?updateMask.fieldPaths=currentStep`, token, { currentStep: { integerValue: String(2 + n) } })
    out['campaignDrafts read']    = await call('GET',   `users/${uid}/campaignDrafts/seed`, token)
    out['campaignDrafts create']  = await call('POST',  `users/${uid}/campaignDrafts?documentId=new${n}`, token, { status: S('draft'), publishedCampaignId: NUL, publishedSlug: NUL })
    out['campaignDrafts update']  = await call('PATCH', `users/${uid}/campaignDrafts/seed?updateMask.fieldPaths=title`, token, { title: S(`t${n}`) })
    out['notifications read']     = await call('GET',   `users/${uid}/notifications/n1`, token)
    // profile CREATE needs a missing users doc
    await rulesDb.doc(`users/${uid}`).delete()
    out['users create']           = await call('POST',  `users?documentId=${uid}`, token, pendingProfile(uid))
    return out
  }

  beforeAll(async () => {
    const { initializeApp, getApps } = await import('firebase-admin/app')
    const { getFirestore } = await import('firebase-admin/firestore')
    const app = getApps().find(a => a.name === RULES_PROJECT) ?? initializeApp({ projectId: RULES_PROJECT }, RULES_PROJECT)
    rulesDb = getFirestore(app)
    const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8')
    const res = await fetch(`http://${FS_HOST}/emulator/v1/projects/${RULES_PROJECT}:securityRules`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content: rules }] } }),
    })
    if (!res.ok) throw new Error(`rules load failed: ${res.status} ${await res.text()}`)
  }, T)

  it('3 · the SAME uid: allowed everywhere without the claim; refused everywhere with ANY claim value', async () => {
    const uid = await newUser('rules-org')
    const plain = await organizerOps(uid, await idToken(uid), 0)
    for (const [op, status] of Object.entries(plain)) expect(status, `organizer ${op}`).toBe(200)

    let n = 1
    for (const v of CLAIM_VALUES) {
      const claimed = await organizerOps(uid, await idToken(uid, { rd_principal: v }), n++)
      for (const [op, status] of Object.entries(claimed)) expect(status, `rd_principal=${JSON.stringify(v)} ${op}`).toBe(403)
    }
    // nothing the attendee attempted landed
    expect((await rulesDb.doc(`users/${uid}`).get()).exists).toBe(false)
    expect((await rulesDb.doc(`users/${uid}/eventDrafts/new1`).get()).exists).toBe(false)
    expect((await rulesDb.doc(`users/${uid}/campaignDrafts/new1`).get()).exists).toBe(false)
  }, T)

  it('3 · an attendee cannot reach ANOTHER organizer\'s documents either (unchanged owner scoping)', async () => {
    const victim = await newUser('rules-victim')
    const attacker = await newUser('rules-attacker')
    await rulesDb.doc(`users/${victim}`).set({ uid: victim, role: 'organizer' })
    const tok = await idToken(attacker, { rd_principal: 'attendee' })
    expect(await call('GET', `users/${victim}`, tok)).toBe(403)
    expect(await call('GET', `users/${victim}/notifications/x`, tok)).toBe(403)
  }, T)

  it('server-only attendee identity collections: denied to attendee AND organizer tokens, read and write', async () => {
    const uid = await newUser('rules-sv')
    await rulesDb.doc(`attendees/${uid}`).set({ email: 'x@rd.test' })
    await rulesDb.doc(`attendees/${uid}/sessions/s1`).set({ x: 1 })
    await rulesDb.doc('attendeeSessionEpochs/e1').set({ epoch: 1 })
    await rulesDb.doc('attendeeAuthCodes/signup:e1').set({ codeHash: 'h' })
    for (const tok of [await idToken(uid), await idToken(uid, { rd_principal: 'attendee' })]) {
      for (const path of [`attendees/${uid}`, `attendees/${uid}/sessions/s1`, 'attendeeSessionEpochs/e1', 'attendeeAuthCodes/signup:e1']) {
        expect(await call('GET', path, tok), `GET ${path}`).toBe(403)
        expect(await call('PATCH', path, tok, { x: { integerValue: '2' } }), `PATCH ${path}`).toBe(403)
      }
      expect(await call('POST', `attendees?documentId=${uid}x`, tok, { email: S('y@rd.test') })).toBe(403)
    }
  }, T)

  it('8 · staff keep exactly their previous treatment (profile read allowed, drafts refused as before)', async () => {
    const uid = await newUser('rules-staff', { email: `${TAG}-gate@staff.registerdesk.invalid` })
    await rulesDb.doc(`users/${uid}`).set({ uid, role: 'organizer' })
    await rulesDb.doc(`users/${uid}/eventDrafts/seed`).set({ status: 'draft' })
    const tok = await idToken(uid)
    expect(await call('GET', `users/${uid}`, tok)).toBe(200)                       // unchanged: own profile readable
    expect(await call('GET', `users/${uid}/eventDrafts/seed`, tok)).toBe(403)      // unchanged: H1 staff draft denial
  }, T)
})

// ═══ Storage rules ═══════════════════════════════════════════════════════════════════════════════════
describeStorage('Batch A · storage.rules — attendee principals refused on the three organizer {uid} paths', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
  const objUrl = (p: string) => `http://${ST_HOST}/v0/b/${BUCKET}/o/${encodeURIComponent(p)}`
  const upload = async (p: string, tok: string) => (await fetch(`http://${ST_HOST}/v0/b/${BUCKET}/o?name=${encodeURIComponent(p)}`, {
    method: 'POST', headers: { 'content-type': 'image/png', authorization: `Firebase ${tok}` }, body: PNG,
  })).status
  const read = async (p: string, tok: string | null) => (await fetch(objUrl(p), { headers: tok ? { authorization: `Firebase ${tok}` } : {} })).status
  const del  = async (p: string, tok: string) => (await fetch(objUrl(p), { method: 'DELETE', headers: { authorization: `Firebase ${tok}` } })).status
  const ok = (s: number) => s >= 200 && s < 300
  const denied = (s: number) => s === 401 || s === 403

  it('4 · the SAME uid: the claimed token is refused write + delete on all three paths (+ template read); unclaimed works', async () => {
    const uid = await newUser('st')
    const plain = await idToken(uid)
    const paths = [`event-assets/${uid}/evt1/banner/b.png`, `organizer-assets/${uid}/logo.png`, `certificates/templates/${uid}/evt1/t.png`]
    for (const v of CLAIM_VALUES) {
      const claimed = await idToken(uid, { rd_principal: v })
      for (const p of paths) {
        expect(denied(await upload(p, claimed)), `upload ${p} rd_principal=${JSON.stringify(v)}`).toBe(true)
        expect(ok(await upload(p, plain)), `organizer upload ${p}`).toBe(true)              // control: same uid, no claim
        expect(denied(await del(p, claimed)), `delete ${p} rd_principal=${JSON.stringify(v)}`).toBe(true)
      }
      expect(denied(await read(paths[2], claimed)), 'certificate template read').toBe(true)
      expect(ok(await read(paths[2], plain))).toBe(true)
    }
    // unchanged public reads of branding assets (they never depended on the reader)
    expect(ok(await read(paths[0], null))).toBe(true)
    expect(ok(await read(paths[1], null))).toBe(true)
    for (const p of paths) expect(ok(await del(p, plain)), `cleanup ${p}`).toBe(true)
  }, T)
})

// ═══ Routes and server seams ═════════════════════════════════════════════════════════════════════════
describeEmu('Batch A · organizer auth routes and server seams refuse attendee principals and write nothing', () => {
  type Handler = (req: Request) => Promise<Response>
  let sendOtp: Handler, verifyOtp: Handler, socialProfile: Handler
  let verifyCaller: typeof import('@/lib/team/access').verifyCaller
  let resolveAdminUid: typeof import('@/lib/admin/auth').resolveAdminUid
  let ensureOrganizerProfile: typeof import('@/lib/organizer/ensureProfile').ensureOrganizerProfile
  let hashCode: (c: string, s: string) => string, generateSalt: () => string

  const post = (path: string, tok: string, body: unknown = {}) => new Request(`http://localhost${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const bearerReq = (tok: string) => new Request('http://localhost/api/organizer/events', { headers: { authorization: `Bearer ${tok}` } })
  const usersDoc = async (uid: string) => (await adminDb.doc(`users/${uid}`).get()).exists
  async function seedOtp(uid: string): Promise<string> {
    const salt = generateSalt()
    const ref = adminDb.collection('otpRequests').doc()
    await ref.set({ uid, channel: 'email', recipient: 'x@rd.test', codeHash: hashCode('123456', salt), salt,
      expiresAt: new Date(Date.now() + 600_000), attempts: 0, verified: false, verifiedAt: null, createdAt: new Date() })
    return ref.id
  }
  const otpRequestsFor = async (uid: string) => (await adminDb.collection('otpRequests').where('uid', '==', uid).get()).size

  /** The attendee-principal assertions shared by the claim and the record variants. */
  async function expectRefusedEverywhere(uid: string, tok: string) {
    const r1 = await sendOtp(post('/api/auth/send-otp', tok))
    expect(r1.status).toBe(403)
    expect(await r1.json()).toEqual({ error: 'ATTENDEE_ACCOUNT' })
    expect(await otpRequestsFor(uid)).toBe(0)
    expect((await adminDb.doc(`otpRateLimits/${uid}_email`).get()).exists).toBe(false)

    const otpId = await seedOtp(uid)
    const r2 = await verifyOtp(post('/api/auth/verify-otp', tok, { otpId, code: '123456' }))
    expect(r2.status).toBe(403)
    expect(await r2.json()).toEqual({ error: 'ATTENDEE_ACCOUNT' })
    expect((await adminDb.doc(`otpRequests/${otpId}`).get()).data()).toMatchObject({ verified: false, attempts: 0 })

    const r3 = await socialProfile(post('/api/auth/social-profile', tok))
    expect(r3.status).toBe(403)
    expect(await r3.json()).toEqual({ created: false, reason: 'attendee' })

    expect(await verifyCaller(bearerReq(tok))).toBeNull()
    expect(await verifyCaller(bearerReq(tok), { skipModeration: true })).toBeNull()
    expect(await ensureOrganizerProfile(uid)).toBeNull()
    expect(await usersDoc(uid)).toBe(false)                         // no organizer profile was ever created
  }

  beforeAll(async () => {
    ;({ POST: sendOtp } = await import('@/app/api/auth/send-otp/route') as never)
    ;({ POST: verifyOtp } = await import('@/app/api/auth/verify-otp/route') as never)
    ;({ POST: socialProfile } = await import('@/app/api/auth/social-profile/route') as never)
    ;({ verifyCaller } = await import('@/lib/team/access'))
    ;({ resolveAdminUid } = await import('@/lib/admin/auth'))
    ;({ ensureOrganizerProfile } = await import('@/lib/organizer/ensureProfile'))
    ;({ hashCode, generateSalt } = await import('@/lib/otp'))
  }, T)

  afterAll(async () => {
    for (const uid of createdUids) {
      for (const d of (await adminDb.collection('otpRequests').where('uid', '==', uid).get()).docs) await d.ref.delete()
      await adminDb.doc(`otpRateLimits/${uid}_email`).delete().catch(() => null)
      await adminDb.doc(`users/${uid}`).delete().catch(() => null)
      await adminDb.doc(`attendees/${uid}`).delete().catch(() => null)
    }
  }, T)

  it('1, 2, 5, 6 · a server-set claim on the account (any value) is refused by all three routes and every seam', async () => {
    for (const v of CLAIM_VALUES) {
      const uid = await newUser(`claim-${String(v) || 'empty'}`, { emailVerified: false })
      await adminAuth.setCustomUserClaims(uid, { rd_principal: v })
      await expectRefusedEverywhere(uid, await idToken(uid))
    }
  }, T)

  it('5, 6 · the authoritative attendees/{uid} record alone (no claim) is refused the same way', async () => {
    const uid = await newUser('record', { emailVerified: false })
    await adminDb.doc(`attendees/${uid}`).set({ email: 'r@rd.test', createdAt: new Date() })
    await expectRefusedEverywhere(uid, await idToken(uid))
  }, T)

  it('7 · admin: a claimed token is refused even when its uid is in ADMIN_UIDS; the unclaimed token is admin', async () => {
    const uid = await newUser('admin')
    const prev = process.env.ADMIN_UIDS
    process.env.ADMIN_UIDS = `nobody,${uid}`
    try {
      expect(await resolveAdminUid(`Bearer ${await idToken(uid, { rd_principal: 'attendee' })}`)).toBeNull()
      expect(await resolveAdminUid(`Bearer ${await idToken(uid)}`)).toBe(uid)
    } finally {
      if (prev === undefined) delete process.env.ADMIN_UIDS; else process.env.ADMIN_UIDS = prev
    }
  }, T)

  it('8 · an unverified ORGANIZER (no claim, no record) still gets a code and is activated by verify-otp', async () => {
    const uid = await newUser('org', { emailVerified: false })
    const tok = await idToken(uid)
    const s = await sendOtp(post('/api/auth/send-otp', tok))
    expect(s.status).not.toBe(403)
    expect(await otpRequestsFor(uid)).toBe(1)
    const otpId = await seedOtp(uid)
    const v = await verifyOtp(post('/api/auth/verify-otp', tok, { otpId, code: '123456' }))
    expect(v.status).toBe(200)
    expect((await adminDb.doc(`users/${uid}`).get()).data()).toMatchObject({ role: 'organizer', accountStatus: 'active', emailVerified: true })
    // social-profile for a password account is unchanged
    expect(await (await socialProfile(post('/api/auth/social-profile', tok))).json()).toEqual({ created: false, reason: 'not_social' })
  }, T)

  it('8 · an organizer and a staff credential pass verifyCaller exactly as before', async () => {
    const org = await newUser('org2')
    await adminDb.doc(`users/${org}`).set({ uid: org, role: 'organizer', accountStatus: 'active' })
    expect((await verifyCaller(bearerReq(await idToken(org))))?.principal?.kind).toBe('organizer')
    const staff = await newUser('staff', { email: `${TAG}-gate2@staff.registerdesk.invalid` })
    expect((await verifyCaller(bearerReq(await idToken(staff))))?.principal?.kind).toBe('staff')
  }, T)

  it('9 · D4 — an UNCLASSIFIED legacy user (verified, no profile, no staff, no record) is NOT newly blocked', async () => {
    const uid = await newUser('legacy')
    const caller = await verifyCaller(bearerReq(await idToken(uid)))
    expect(caller).toMatchObject({ uid, principal: { kind: 'unknown', basis: 'no_positive_evidence' } })
    // and its missing profile is still healed exactly as before
    expect(await ensureOrganizerProfile(uid)).toMatchObject({ role: 'organizer' })
    expect(await usersDoc(uid)).toBe(true)
  }, T)
})
