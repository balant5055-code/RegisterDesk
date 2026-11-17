// Phase 1B-1 — principal classification against the REAL Auth + Firestore emulators.
//
// Real ID tokens (email/password sign-in on the Auth emulator, claims carried in the token),
// real Firestore reads, the real verifyCaller and authorizeWorkspace. Proves classification
// is correct AND that log-only integration leaves every authorization decision unchanged —
// including the owner fallback for an unknown identity (audit finding H1), which Phase 1B-2
// will change deliberately.
//
// Fixture users, claims and documents are created in the EMULATOR by this test only; the code
// under test is asserted never to change a claim or create a profile.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `prin${process.pid}`
const PW = 'PrincipalTestPassw0rd!'

const ORG      = `${P}-org`        // organizer profile, owner
const ATT_ORG  = `${P}-attorg`     // attendee claim AND an organizer profile
const UNKNOWN  = `${P}-unk`        // verified, nothing else
const STAFFEM  = `${P}-staffem`    // staff credential address + membership
const STAFFDOC = `${P}-staffdoc`   // staffAccounts record, ordinary address

describeEmu('principal classification — real tokens, log-only verifyCaller', () => {
  let adminAuth: import('firebase-admin/auth').Auth
  let adminDb:   import('firebase-admin/firestore').Firestore
  let verifyCaller:       typeof import('@/lib/team/access').verifyCaller
  let authorizeWorkspace: typeof import('@/lib/team/workspace').authorizeWorkspace
  const emails: Record<string, string> = {}
  const docs: string[] = []

  async function signIn(email: string): Promise<string> {
    const r = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: PW, returnSecureToken: true }),
    })
    const body = await r.json() as { idToken?: string }
    if (!body.idToken) throw new Error('emulator sign-in failed')
    return body.idToken
  }
  const req = (token: string) => new NextRequest('http://localhost/api/organizer/events', { headers: { authorization: `Bearer ${token}` } })
  async function seed(path: string, data: Record<string, unknown>) { await adminDb.doc(path).set(data); docs.push(path) }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminAuth, adminDb } = await import('@/lib/firebase/admin'))
    ;({ verifyCaller } = await import('@/lib/team/access'))
    ;({ authorizeWorkspace } = await import('@/lib/team/workspace'))

    emails[ORG]      = `${ORG}@rd.test`
    emails[ATT_ORG]  = `${ATT_ORG}@rd.test`
    emails[UNKNOWN]  = `${UNKNOWN}@rd.test`
    emails[STAFFEM]  = `${STAFFEM}@staff.registerdesk.invalid`
    emails[STAFFDOC] = `${STAFFDOC}@rd.test`
    for (const uid of Object.keys(emails)) {
      await adminAuth.deleteUser(uid).catch(() => null)
      await adminAuth.createUser({ uid, email: emails[uid], password: PW, emailVerified: true })
    }
    // Fixture claim (the code under test never sets claims).
    await adminAuth.setCustomUserClaims(ATT_ORG, { rd_principal: 'attendee' })

    await seed(`users/${ORG}`,     { uid: ORG,     role: 'organizer', workspaceOwner: true, accountStatus: 'active' })
    await seed(`users/${ATT_ORG}`, { uid: ATT_ORG, role: 'organizer', workspaceOwner: true, accountStatus: 'active' })
    await seed(`staffAccounts/${STAFFDOC}`, { status: 'active', organizerUid: ORG })
    await seed(`teamMembers/${P}-tm-staffem`, { organizerUid: ORG, memberUid: STAFFEM, email: emails[STAFFEM], role: 'checkin_staff', status: 'active', eventIds: ['e1'] })
  }, T)

  afterAll(async () => {
    for (const p of docs) await adminDb.doc(p).delete().catch(() => null)
    for (const uid of Object.keys(emails)) {
      await adminDb.doc(`users/${uid}`).delete().catch(() => null)   // defensive: none should exist for non-fixtures
      await adminAuth.deleteUser(uid).catch(() => null)
    }
  }, T)

  it('classifies organizer, attendee-over-organizer, unknown, and both staff forms', async () => {
    expect((await verifyCaller(req(await signIn(emails[ORG]))))?.principal).toEqual({ kind: 'organizer', basis: 'organizer_profile' })
    // Attendee Auth Batch A — the claim still wins over the organizer profile, and verifyCaller now REFUSES it
    // (the 1B-1 log-only expectation `principal: attendee` is superseded).
    expect(await verifyCaller(req(await signIn(emails[ATT_ORG])))).toBeNull()
    expect((await verifyCaller(req(await signIn(emails[UNKNOWN]))))?.principal).toEqual({ kind: 'unknown', basis: 'no_positive_evidence' })
    expect((await verifyCaller(req(await signIn(emails[STAFFEM]))))?.principal).toEqual({ kind: 'staff', basis: 'staff_email' })
    expect((await verifyCaller(req(await signIn(emails[STAFFDOC]))))?.principal).toEqual({ kind: 'staff', basis: 'staff_account' })
  }, T)

  it('log-only: authorizeWorkspace decisions are UNCHANGED for every principal', async () => {
    const owner = await authorizeWorkspace(req(await signIn(emails[ORG])), 'events')
    expect(owner).toMatchObject({ ok: true, isOwner: true, workspaceUid: ORG })

    // Audit H1, preserved on purpose until Phase 1B-2: an unknown identity still resolves to
    // the owner of its own (empty) workspace. Log-only must not change this yet.
    const unknown = await authorizeWorkspace(req(await signIn(emails[UNKNOWN])), 'events')
    expect(unknown).toMatchObject({ ok: true, isOwner: true, workspaceUid: UNKNOWN })

    // Attendee Auth Batch A — an attendee principal is REFUSED by the workspace authorizer, even though this
    // account also holds an organizer profile (superseding the 1B-1 log-only `ok: true` expectation).
    const attendee = await authorizeWorkspace(req(await signIn(emails[ATT_ORG])), 'events')
    expect(attendee).toMatchObject({ ok: false, status: 401 })

    // A staff credential keeps resolving into the workspace it was issued for, never as owner.
    const staff = await authorizeWorkspace(req(await signIn(emails[STAFFEM])), 'checkin')
    expect(staff).toMatchObject({ isOwner: false, workspaceUid: ORG, isStaffCredential: true })
  }, T)

  it('classification creates no profile and changes no custom claim', async () => {
    const before = await Promise.all(Object.keys(emails).map(uid => adminAuth.getUser(uid)))
    for (const uid of Object.keys(emails)) await verifyCaller(req(await signIn(emails[uid])))
    const after = await Promise.all(Object.keys(emails).map(uid => adminAuth.getUser(uid)))
    expect(after.map(u => u.customClaims ?? null)).toEqual(before.map(u => u.customClaims ?? null))

    expect((await adminDb.doc(`users/${UNKNOWN}`).get()).exists).toBe(false)
    expect((await adminDb.doc(`users/${STAFFEM}`).get()).exists).toBe(false)
    expect((await adminDb.doc(`users/${STAFFDOC}`).get()).exists).toBe(false)
  }, T)

  it('the log-only record for an unknown identity carries no uid or email', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      await verifyCaller(req(await signIn(emails[UNKNOWN])))
      const blob = JSON.stringify(spy.mock.calls)
      expect(blob).toContain('"kind":"unknown"')
      expect(blob).not.toContain(UNKNOWN)
      expect(blob).not.toContain(emails[UNKNOWN])
    } finally {
      spy.mockRestore()
    }
  }, T)
})
