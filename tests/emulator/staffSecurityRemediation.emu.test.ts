// RD-STAFF-SEC-02 — Team & Create Staff security remediation, proved against REAL Auth-emulator tokens,
// REAL Firestore and the real route handlers. No identity mocks.
//
//   H1  a gate staff credential (which has NO organizer profile) is refused by every campaign route, campaign
//       publish, the donation-refund read, and organizer settings — and by organizerStatusGuard itself.
//       The organizer still passes authorization on every one of them.
//   M1  changing your own password needs the CURRENT password, verified server-side; other sessions are
//       revoked; a revoked (stale) session cannot change it; the change is audited without the password.
//   M2  removal leaves a tombstone: history still names the operator; the tombstone grants nothing.
//   L2  the 200-account cap holds under concurrent creation; duplicate usernames still lose.
//   L4  an edit never re-creates a missing grant row.
//   L5  suspending an invited member denies THIS workspace at once, without revoking the shared identity.
//
// Runs on the default demo project (REST sign-in resolves there). Every document and user it creates carries
// the `stfsec-<pid>` prefix and is removed in afterAll.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `stfsec-${process.pid}`
const ORG = `${P}-org`, ORG_EMAIL = `${P}-org@registerdesk.test`, ORG_PASSWORD = 'StfSecOrgPassw0rd!'
const CAP_ORG = `${P}-cap`        // L2 — a workspace with no Auth user of its own; only the service is exercised
const DUP_ORG = `${P}-dup`
const DRAFT = `${P}-ev`
const REG = `${P}-reg`
// L5 — one person (an email identity) who owns a workspace AND is invited into two others.
const MEMBER = `${P}-m`, MEMBER_EMAIL = `${P}-m@registerdesk.test`, MEMBER_PASSWORD = 'StfSecMemberPassw0rd!'
const WS_X = `${P}-wsx`, WS_Y = `${P}-wsy`

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function signIn(email: string, password: string): Promise<string> {
  const r = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  })
  const body = await r.json() as { idToken?: string; error?: { message?: string } }
  if (!r.ok || !body.idToken) throw new Error(`sign-in failed: ${body.error?.message}`)
  return body.idToken
}
async function canSignIn(email: string, password: string): Promise<boolean> {
  return signIn(email, password).then(() => true, () => false)
}
const req = (url: string, token: string, method = 'GET', body?: unknown) => new NextRequest(`http://localhost${url}`, {
  method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const params = <K extends Record<string, string>>(p: K) => ({ params: Promise.resolve(p) })

describeEmu('RD-STAFF-SEC-02 · Team & Create Staff remediation (real Auth + Firestore)', () => {
  let adminAuth: typeof import('@/lib/firebase/admin').adminAuth
  let adminDb: typeof import('@/lib/firebase/admin').adminDb
  let svc: typeof import('@/lib/staff/service')
  let types: typeof import('@/lib/staff/types')

  async function makeStaff(organizerUid: string, suffix: string, displayName = 'Gate Operator') {
    const created = await svc.createStaffAccount({
      organizerUid, actorUid: organizerUid, username: `${P}-${suffix}`.slice(0, 32),
      displayName, role: 'checkin_lead', eventIds: [DRAFT],
    })
    if (!created.ok) throw new Error(created.error)
    const staffId = created.data.staff.staffId
    return { staffId, email: (await adminAuth.getUser(staffId)).email!, temp: created.data.temporaryPassword, username: created.data.staff.username }
  }
  /** Through the real route, so the staff member is fully active (no pending forced change). */
  async function activate(s: { email: string; temp: string }, password: string): Promise<string> {
    const route = await import('@/app/api/staff/password/route')
    const t = await signIn(s.email, s.temp)
    const res = await route.POST(req('/api/staff/password', t, 'POST', { currentPassword: s.temp, password }))
    if (res.status !== 200) throw new Error(`activate: ${res.status} ${JSON.stringify(await res.json())}`)
    return signIn(s.email, password)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminAuth, adminDb } = await import('@/lib/firebase/admin'))
    svc = await import('@/lib/staff/service')
    types = await import('@/lib/staff/types')
    for (const [uid, email, password] of [[ORG, ORG_EMAIL, ORG_PASSWORD], [MEMBER, MEMBER_EMAIL, MEMBER_PASSWORD]]) {
      await adminAuth.deleteUser(uid).catch(() => null)
      await adminAuth.createUser({ uid, email, password, emailVerified: true })
      await adminDb.doc(`users/${uid}`).set({ uid, email, name: uid, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
    }
    const ev = { eventType: 'conference', eventDetails: { seo: { urlSlug: DRAFT }, info: { name: 'Staff Sec' } }, registrationForm: { fields: [], registrationRules: {} },
      pricing: { passes: [{ id: 'p1', name: 'General', price: 0, unlimited: true, quantity: null }] } }
    await adminDb.doc(`users/${ORG}/eventDrafts/${DRAFT}`).set({ status: 'published', ...ev })
    await adminDb.doc(`events/${DRAFT}`).set({ uid: ORG, draftId: DRAFT, slug: DRAFT, lifecycleStatus: 'published', ...ev })
  }, T)

  afterAll(async () => {
    const orgs = [ORG, CAP_ORG, DUP_ORG, WS_X, WS_Y, MEMBER]
    for (const org of orgs) {
      for (const d of (await adminDb.collection('staffAccounts').where('organizerUid', '==', org).get()).docs) {
        await adminAuth.deleteUser(d.id).catch(() => null)
        await d.ref.delete()
      }
      for (const c of ['staffUsernames', 'teamMembers', 'teamAuditLogs']) {
        for (const d of (await adminDb.collection(c).where('organizerUid', '==', org).get()).docs) await d.ref.delete()
      }
      await adminDb.doc(`staffQuotas/${org}`).delete().catch(() => null)
    }
    await adminDb.recursiveDelete(adminDb.doc(`registrations/${REG}`)).catch(() => null)
    await adminDb.doc(`events/${DRAFT}`).delete().catch(() => null)
    for (const uid of [ORG, MEMBER]) {
      await adminDb.recursiveDelete(adminDb.doc(`users/${uid}`)).catch(() => null)
      await adminAuth.deleteUser(uid).catch(() => null)
    }
  }, T)

  // ── H1 ─────────────────────────────────────────────────────────────────────────────────────────────────
  describe('H1 · a staff credential is never an organizer', () => {
    let staffToken = '', tempToken = '', orgToken = '', staffId = ''

    beforeAll(async () => {
      const s = await makeStaff(ORG, 'h1')
      staffId = s.staffId
      tempToken = await signIn(s.email, s.temp)              // still under the forced change
      staffToken = await activate(s, 'H1GatePassw0rd!xyz')   // fully active
      orgToken = await signIn(ORG_EMAIL, ORG_PASSWORD)
      // The precondition the finding is about: a staff credential has NO organizer profile.
      expect((await adminDb.doc(`users/${staffId}`).get()).exists).toBe(false)
    }, T)

    const calls = async (token: string) => {
      const list    = await import('@/app/api/organizer/campaigns/route')
      const item    = await import('@/app/api/organizer/campaigns/[slug]/route')
      const exp     = await import('@/app/api/organizer/campaigns/[slug]/export/route')
      const refund  = await import('@/app/api/organizer/donations/[donationId]/refund/route')
      const publish = await import('@/app/api/campaigns/publish/route')
      const setts   = await import('@/app/api/organizer/settings/route')
      const slug = `${P}-nocampaign`
      return {
        'campaigns list':   await list.GET(req('/api/organizer/campaigns', token)),
        'campaign read':    await item.GET(req(`/api/organizer/campaigns/${slug}`, token), params({ slug })),
        'campaign export':  await exp.GET(req(`/api/organizer/campaigns/${slug}/export`, token), params({ slug })),
        'donation refund':  await refund.GET(req(`/api/organizer/donations/${P}-don/refund`, token), params({ donationId: `${P}-don` })),
        'campaign publish': await publish.POST(req('/api/campaigns/publish', token, 'POST', { draftId: `${P}-nodraft` })),
        'settings read':    await setts.GET(req('/api/organizer/settings', token)),
        'settings write':   await setts.PATCH(req('/api/organizer/settings', token, 'PATCH', { notifications: {} })),
      }
    }

    it('every route refuses an ACTIVE staff credential with 403, before touching any data', async () => {
      for (const [name, res] of Object.entries(await calls(staffToken))) expect(res.status, name).toBe(403)
      // Nothing was created on the staff uid's behalf (settings PATCH used to upsert a profile).
      expect((await adminDb.doc(`users/${staffId}`).get()).exists).toBe(false)
    }, T)

    it('every route refuses a staff credential still under the forced password change', async () => {
      for (const [name, res] of Object.entries(await calls(tempToken))) expect(res.status, name).toBe(403)
    }, T)

    it('the organizer still passes authorization on every route', async () => {
      for (const [name, res] of Object.entries(await calls(orgToken))) {
        expect([401, 403], `${name} → ${res.status}`).not.toContain(res.status)
      }
    }, T)

    it('organizerStatusGuard names the staff credential; organizers stay unaffected', async () => {
      const { organizerStatusGuard, STAFF_ORGANIZER_REFUSAL } = await import('@/lib/admin/organizerStatus')
      expect(await organizerStatusGuard(staffId)).toEqual({ code: 'STAFF_CREDENTIAL', message: STAFF_ORGANIZER_REFUSAL })
      expect(await organizerStatusGuard(ORG)).toBeNull()
    }, T)
  })

  // ── M1 ─────────────────────────────────────────────────────────────────────────────────────────────────
  describe('M1 · own-password change needs the current password and revokes sessions', () => {
    let s: Awaited<ReturnType<typeof makeStaff>>
    let current = ''
    beforeAll(async () => {
      s = await makeStaff(ORG, 'm1')
      current = 'M1FirstPassw0rd!xyz'
      await activate(s, current)
    }, T)

    it('missing current password → 400; wrong current password → 403 and nothing changes', async () => {
      const route = await import('@/app/api/staff/password/route')
      const t = await signIn(s.email, current)
      const missing = await route.POST(req('/api/staff/password', t, 'POST', { password: 'M1NewPassw0rd!xyz' }))
      expect(missing.status).toBe(400)
      expect((await missing.json() as { reason?: string }).reason).toBe('CURRENT_PASSWORD_REQUIRED')
      const wrong = await route.POST(req('/api/staff/password', t, 'POST', { currentPassword: 'NotMyPassw0rd!', password: 'M1NewPassw0rd!xyz' }))
      expect(wrong.status).toBe(403)
      expect((await wrong.json() as { reason?: string }).reason).toBe('CURRENT_PASSWORD_INVALID')
      expect(await canSignIn(s.email, current)).toBe(true)
      expect(await canSignIn(s.email, 'M1NewPassw0rd!xyz')).toBe(false)
      // The session that sent the wrong password is NOT revoked by a failed attempt.
      const me = await (await import('@/app/api/staff/me/route')).GET(req('/api/staff/me', t))
      expect(me.status).toBe(200)
    }, T)

    it('valid re-auth → 200; old password stops working; EVERY prior session is revoked; audited without secrets', async () => {
      const route = await import('@/app/api/staff/password/route')
      const me = await import('@/app/api/staff/me/route')
      const thisDevice  = await signIn(s.email, current)
      const otherDevice = await signIn(s.email, current)
      await sleep(1_100)          // revocation is second-granular: tokens must predate it
      const ok = await route.POST(req('/api/staff/password', thisDevice, 'POST', { currentPassword: current, password: 'M1NewPassw0rd!xyz' }))
      expect(ok.status).toBe(200)
      expect(await ok.json()).toEqual({ ok: true, signInAgain: true })

      expect(await canSignIn(s.email, current)).toBe(false)
      expect(await canSignIn(s.email, 'M1NewPassw0rd!xyz')).toBe(true)
      expect((await me.GET(req('/api/staff/me', otherDevice))).status).toBe(401)
      expect((await me.GET(req('/api/staff/me', thisDevice))).status).toBe(401)

      // Stale auth: the revoked session cannot change the password again, even knowing it.
      const stale = await route.POST(req('/api/staff/password', otherDevice, 'POST', { currentPassword: 'M1NewPassw0rd!xyz', password: 'M1ThirdPassw0rd!xyz' }))
      expect(stale.status).toBe(401)
      expect(await canSignIn(s.email, 'M1NewPassw0rd!xyz')).toBe(true)
      current = 'M1NewPassw0rd!xyz'

      await sleep(500)            // the audit write is fire-and-forget
      const audit = (await adminDb.collection('teamAuditLogs').where('organizerUid', '==', ORG)
        .where('action', '==', 'staff.password_changed').get()).docs.map(d => d.data())
        .filter(a => (a.metadata as { staffId?: string }).staffId === s.staffId)
      expect(audit.length).toBeGreaterThanOrEqual(1)
      const last = audit[audit.length - 1]
      expect(last.actorUid).toBe(s.staffId)
      const blob = JSON.stringify(audit)
      for (const secret of ['M1NewPassw0rd!xyz', 'M1FirstPassw0rd!xyz', s.temp]) expect(blob).not.toContain(secret)
      expect(blob).not.toMatch(/"(password|currentPassword|idToken|token)"/i)
    }, T)

    it('re-using the current password as the new one is refused', async () => {
      const route = await import('@/app/api/staff/password/route')
      const t = await signIn(s.email, current)
      const res = await route.POST(req('/api/staff/password', t, 'POST', { currentPassword: current, password: current }))
      expect(res.status).toBe(400)
      expect((await res.json() as { reason?: string }).reason).toBe('PASSWORD_UNCHANGED')
    }, T)

    it('the forced temporary-password change still works (temp password IS the current password)', async () => {
      // Its own account: the route's existing 5-per-10-minutes limit (deliberately unchanged, L6) is per uid.
      const s = await makeStaff(ORG, 'm1r')
      await activate(s, 'M1rFirstPassw0rd!xyz')
      const reset = await svc.resetStaffPassword({ organizerUid: ORG, staffId: s.staffId })
      expect(reset.ok).toBe(true)
      if (!reset.ok) return
      expect((await svc.getStaffAccount(s.staffId))?.mustChangePassword).toBe(true)
      const t = await signIn(s.email, reset.data.temporaryPassword)
      const route = await import('@/app/api/staff/password/route')
      const res = await route.POST(req('/api/staff/password', t, 'POST', { currentPassword: reset.data.temporaryPassword, password: 'M1AfterResetPassw0rd!' }))
      expect(res.status).toBe(200)
      expect((await svc.getStaffAccount(s.staffId))?.mustChangePassword).toBe(false)
    }, T)
  })

  // ── M2 ─────────────────────────────────────────────────────────────────────────────────────────────────
  describe('M2 · removing an operator keeps their name in history, and nothing else', () => {
    it('history names the removed operator; the tombstone cannot sign in, be listed, edited, reset or re-granted', async () => {
      const s = await makeStaff(ORG, 'm2', 'Priya Gate')
      const pw = 'M2GatePassw0rd!xyz'
      await activate(s, pw)
      await adminDb.doc(`registrations/${REG}`).set({ organizerUid: ORG, eventSlug: DRAFT, ticketCode: 'RD-STFSEC', passName: 'General', attendee: { name: 'Ada Attendee' } })
      const { appendCheckinHistory } = await import('@/lib/checkin/history')
      await appendCheckinHistory({ registrationId: REG, action: 'CHECK_IN', eventSlug: DRAFT, organizerUid: ORG, operatorUid: s.staffId, workspaceUid: ORG, method: 'qr' })

      const del = await svc.deleteStaffAccount({ organizerUid: ORG, staffId: s.staffId })
      expect(del.ok).toBe(true)

      // History (the real route, as the organizer) and the shared resolver both still name the operator.
      const history = await import('@/app/api/organizer/events/[eventId]/checkin/history/route')
      const orgToken = await signIn(ORG_EMAIL, ORG_PASSWORD)
      const res = await history.GET(req(`/api/organizer/events/${DRAFT}/checkin/history?registrationId=${REG}`, orgToken), params({ eventId: DRAFT }))
      expect(res.status).toBe(200)
      const rows = (await res.json() as { rows: Array<{ operatorName: string | null }> }).rows
      expect(rows.map(r => r.operatorName)).toEqual(['Priya Gate'])
      const { resolveOperatorNames } = await import('@/lib/checkin/operators')
      expect(await resolveOperatorNames([s.staffId])).toEqual({ [s.staffId]: 'Priya Gate' })

      // The tombstone: minimal, and grants nothing.
      const tomb = (await adminDb.doc(`staffAccounts/${s.staffId}`).get()).data()!
      expect(tomb.status).toBe('removed')
      expect(tomb.eventIds).toEqual([])
      expect(tomb.removedBy).toBe(ORG)
      expect(await canSignIn(s.email, pw)).toBe(false)
      expect(await adminAuth.getUser(s.staffId).then(() => true, () => false)).toBe(false)
      expect((await adminDb.collection('teamMembers').where('memberUid', '==', s.staffId).get()).empty).toBe(true)
      expect((await svc.listStaffAccounts(ORG)).map(v => v.staffId)).not.toContain(s.staffId)
      expect((await svc.updateStaffAccount({ organizerUid: ORG, actorUid: ORG, staffId: s.staffId, status: 'active' })).ok).toBe(false)
      expect((await svc.resetStaffPassword({ organizerUid: ORG, staffId: s.staffId })).ok).toBe(false)
      expect((await svc.deleteStaffAccount({ organizerUid: ORG, staffId: s.staffId })).ok).toBe(true)   // idempotent
      expect((await adminDb.collection('teamMembers').where('memberUid', '==', s.staffId).get()).empty).toBe(true)
      const { organizerStatusGuard } = await import('@/lib/admin/organizerStatus')
      expect((await organizerStatusGuard(s.staffId))?.code).toBe('STAFF_CREDENTIAL')   // still never an organizer

      // The username is free again — for a NEW uid; the old history keeps the old name.
      const again = await svc.createStaffAccount({ organizerUid: ORG, actorUid: ORG, username: s.username, displayName: 'Someone Else', role: 'checkin_staff', eventIds: [DRAFT] })
      expect(again.ok).toBe(true)
      if (again.ok) expect(again.data.staff.staffId).not.toBe(s.staffId)
      expect(await resolveOperatorNames([s.staffId])).toEqual({ [s.staffId]: 'Priya Gate' })
    }, T)
  })

  // ── L2 ─────────────────────────────────────────────────────────────────────────────────────────────────
  describe('L2 · the account cap is transactional', () => {
    it('8 concurrent creations with 2 slots left: exactly 2 succeed, the rest leave nothing behind', async () => {
      await adminDb.doc(`staffQuotas/${CAP_ORG}`).set({ organizerUid: CAP_ORG, count: types.MAX_STAFF_ACCOUNTS - 2 })
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => svc.createStaffAccount({
        organizerUid: CAP_ORG, actorUid: CAP_ORG, username: `${P}-cap${i}`, displayName: `Cap ${i}`, role: 'checkin_staff', eventIds: [DRAFT],
      })))
      const ok = results.filter(r => r.ok)
      expect(ok.length).toBe(2)
      for (const r of results.filter(r => !r.ok)) {
        expect(r.ok ? 0 : r.status).toBe(409)
        expect(r.ok ? '' : r.error).toMatch(/at most 200/)
      }
      expect((await adminDb.doc(`staffQuotas/${CAP_ORG}`).get()).data()?.count).toBe(types.MAX_STAFF_ACCOUNTS)
      // Only the winners hold a name, a profile and a grant.
      expect((await adminDb.collection('staffUsernames').where('organizerUid', '==', CAP_ORG).get()).size).toBe(2)
      expect((await adminDb.collection('staffAccounts').where('organizerUid', '==', CAP_ORG).get()).size).toBe(2)
      expect((await adminDb.collection('teamMembers').where('organizerUid', '==', CAP_ORG).get()).size).toBe(2)

      // A removal gives the slot back exactly once.
      const first = ok[0]
      if (!first.ok) return
      expect((await svc.deleteStaffAccount({ organizerUid: CAP_ORG, staffId: first.data.staff.staffId })).ok).toBe(true)
      expect((await adminDb.doc(`staffQuotas/${CAP_ORG}`).get()).data()?.count).toBe(types.MAX_STAFF_ACCOUNTS - 1)
      expect((await svc.deleteStaffAccount({ organizerUid: CAP_ORG, staffId: first.data.staff.staffId })).ok).toBe(true)
      expect((await adminDb.doc(`staffQuotas/${CAP_ORG}`).get()).data()?.count).toBe(types.MAX_STAFF_ACCOUNTS - 1)
    }, T)

    it('concurrent creations of the SAME username: exactly one wins; the quota counts one', async () => {
      const results = await Promise.all(Array.from({ length: 4 }, (_, i) => svc.createStaffAccount({
        organizerUid: DUP_ORG, actorUid: DUP_ORG, username: `${P}-same`, displayName: `Dup ${i}`, role: 'checkin_staff', eventIds: [DRAFT],
      })))
      expect(results.filter(r => r.ok).length).toBe(1)
      for (const r of results.filter(r => !r.ok)) expect(r.ok ? '' : r.error).toMatch(/already taken/)
      expect((await adminDb.doc(`staffQuotas/${DUP_ORG}`).get()).data()?.count).toBe(1)
      expect((await adminDb.collection('staffAccounts').where('organizerUid', '==', DUP_ORG).get()).size).toBe(1)
    }, T)

    it('a workspace with accounts but no quota document is seeded from its live accounts', async () => {
      await adminDb.doc(`staffQuotas/${DUP_ORG}`).delete()
      const r = await svc.createStaffAccount({ organizerUid: DUP_ORG, actorUid: DUP_ORG, username: `${P}-seed`, displayName: 'Seed', role: 'checkin_staff', eventIds: [DRAFT] })
      expect(r.ok).toBe(true)
      expect((await adminDb.doc(`staffQuotas/${DUP_ORG}`).get()).data()?.count).toBe(2)
    }, T)
  })

  // ── L4 ─────────────────────────────────────────────────────────────────────────────────────────────────
  describe('L4 · editing never re-creates a missing grant', () => {
    it('existing grant: the edit lands on both records', async () => {
      const s = await makeStaff(ORG, 'l4a')
      const r = await svc.updateStaffAccount({ organizerUid: ORG, actorUid: ORG, staffId: s.staffId, role: 'checkin_staff' })
      expect(r.ok).toBe(true)
      const row = (await adminDb.collection('teamMembers').where('memberUid', '==', s.staffId).get()).docs[0].data()
      expect(row.role).toBe('checkin_staff')
      expect((await svc.getStaffAccount(s.staffId))?.role).toBe('checkin_staff')
    }, T)

    it('missing grant: 409 with a safe message; no partial row appears; the profile is unchanged', async () => {
      const s = await makeStaff(ORG, 'l4b')
      for (const d of (await adminDb.collection('teamMembers').where('memberUid', '==', s.staffId).get()).docs) await d.ref.delete()
      const r = await svc.updateStaffAccount({ organizerUid: ORG, actorUid: ORG, staffId: s.staffId, role: 'checkin_staff', status: 'active' })
      expect(r.ok).toBe(false)
      if (!r.ok) {
        expect(r.status).toBe(409)
        expect(r.error).toMatch(/access record is missing/)
        expect(r.error).not.toMatch(new RegExp(s.staffId))
      }
      expect((await adminDb.collection('teamMembers').where('memberUid', '==', s.staffId).get()).empty).toBe(true)
      expect((await svc.getStaffAccount(s.staffId))?.role).toBe('checkin_lead')
    }, T)
  })

  // ── L5 ─────────────────────────────────────────────────────────────────────────────────────────────────
  describe('L5 · suspending an invited member is workspace-level and immediate', () => {
    it('denied in X at once; still a member of Y; still owns their own workspace; no session revoked', async () => {
      const { setMemberStatus } = await import('@/lib/team/service')
      const { resolveTeamAccess, verifyCaller } = await import('@/lib/team/access')
      const ws = await import('@/lib/team/workspace')
      const { permissionsForRole } = await import('@/lib/team/types')
      const row = (org: string) => ({
        organizerUid: org, memberUid: MEMBER, email: MEMBER_EMAIL, role: 'manager', permissions: permissionsForRole('manager'),
        status: 'active', invitedBy: org, invitedAt: null, acceptedAt: null, createdAt: null, updatedAt: null, inviteToken: null,
      })
      await adminDb.doc(`teamMembers/${P}-mx`).set(row(WS_X))
      await adminDb.doc(`teamMembers/${P}-my`).set(row(WS_Y))

      const token = await signIn(MEMBER_EMAIL, MEMBER_PASSWORD)
      expect(await resolveTeamAccess(MEMBER, WS_X)).not.toBeNull()
      await sleep(1_100)      // so a revocation, had one happened, would cover this token

      const r = await setMemberStatus({ organizerUid: WS_X, ownerUid: WS_X, memberId: `${P}-mx`, status: 'suspended' })
      expect(r.ok).toBe(true)

      // Immediate denial in X — the very next authorization read.
      expect(await resolveTeamAccess(MEMBER, WS_X)).toBeNull()
      expect((await ws.requireResourcePermission(MEMBER, WS_X, 'registrations')).ok).toBe(false)
      // …while Y's legitimate access and the person's own workspace are untouched.
      expect((await resolveTeamAccess(MEMBER, WS_Y))?.role).toBe('manager')
      const own = await ws.authorizeWorkspace(req('/x', token), 'events')
      expect(own.ok).toBe(true)
      expect(own.workspaceUid).toBe(MEMBER)
      // The shared identity was NOT revoked: the same pre-suspension token is still valid.
      expect(await verifyCaller(req('/x', token))).not.toBeNull()
      await adminAuth.verifyIdToken(token, true)

      // Reactivation restores X.
      expect((await setMemberStatus({ organizerUid: WS_X, ownerUid: WS_X, memberId: `${P}-mx`, status: 'active' })).ok).toBe(true)
      expect((await resolveTeamAccess(MEMBER, WS_X))?.role).toBe('manager')
    }, T)
  })
})
