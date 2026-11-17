// Combined release (2026-11) — the three remediations TOGETHER, with REAL credentials.
//
// Nothing about the CALLER is mocked: every request carries a real ID token minted by the Auth emulator, so it
// passes through the Attendee branch's verifyCaller (principal classification), the Staff branch's credential
// rules (forced password change, removal tombstone, staff-is-not-an-organizer) and the Check-in remediation's
// handover — exactly as in production. Only outbound side effects (webhooks, CRM) are stubbed.
//
//   1  a STAFF operator scans, is REMOVED through the real Staff service, and an owner/manager hands over
//      their offline scan: attributed to the removed operator, name still resolvable from the tombstone
//   2  a gate LEAD (staff credential) can walk-in, cannot grant complimentary, cannot approve a handover,
//      and is refused as an organizer
//
// Runs only against the emulators with a demo- project.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const FS_HOST   = process.env.FIRESTORE_EMULATOR_HOST
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST
const describeEmu = FS_HOST && AUTH_HOST ? describe : describe.skip

vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))

const PID   = process.pid
const OWNER = `rel-org-${PID}`
const MGR   = `rel-mgr-${PID}`
const EV    = `rel-ev-${PID}`
const PW    = 'Rel-Passw0rd-2026'

describeEmu('Combined release · Staff × Check-in × Attendee (real credentials)', () => {
  let adminDb:   import('firebase-admin/firestore').Firestore
  let adminAuth: import('firebase-admin/auth').Auth
  let staff:     typeof import('@/lib/staff/service')
  let scanPOST:     (req: NextRequest) => Promise<Response>
  let walkinGET:    (req: NextRequest) => Promise<Response>
  let walkinPOST:   (req: NextRequest) => Promise<Response>
  let handoverGET:  (req: NextRequest) => Promise<Response>
  let handoverPOST: (req: NextRequest) => Promise<Response>
  const cleanup: string[] = []
  const authUsers: string[] = []
  let seq = 0

  async function signIn(email: string, password: string): Promise<string> {
    const r = await fetch(`http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    })
    const j = await r.json() as { idToken?: string; error?: unknown }
    if (!j.idToken) throw new Error(`sign-in failed for ${email}: ${JSON.stringify(j.error)}`)
    return j.idToken
  }
  const call = async (h: (r: NextRequest) => Promise<Response>, url: string, method: 'GET' | 'POST', token: string, body?: unknown) => {
    const res = await h(new NextRequest(`http://localhost${url}`, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }))
    return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null }
  }
  async function reg(): Promise<{ id: string; ticket: string }> {
    const n = ++seq, id = `${EV}-r${n}`, ticket = `RD-REL${PID}${String(n).padStart(3, '0')}`
    cleanup.push(`registrations/${id}`)
    await adminDb.doc(`registrations/${id}`).set({
      organizerUid: OWNER, eventSlug: EV, eventName: 'Release Event', status: 'confirmed', paymentStatus: 'not_required',
      passId: 'p-free', passName: 'General', amount: 0, attendee: { name: `Rel ${n}`, email: `rel${n}.${PID}@test.local` },
      ticketCode: ticket, checkedIn: false, registeredAt: new Date(),
    })
    return { id, ticket }
  }
  /** A staff credential through the REAL Staff service, password changed (so the gate admits it), signed in. */
  async function makeStaff(role: 'checkin_staff' | 'checkin_lead', name: string) {
    const created = await staff.createStaffAccount({
      organizerUid: OWNER, actorUid: OWNER, username: `rel-${role.replace('_', '')}-${PID}`.slice(0, 32),
      displayName: name, role, eventIds: [EV], password: 'Temp-Passw0rd-1',
    })
    if (!created.ok) throw new Error(`createStaffAccount: ${created.status} ${created.error}`)
    const uid = created.data.staff.staffId
    authUsers.push(uid)
    const changed = await staff.setOwnStaffPassword(uid, PW)
    if (!changed.ok) throw new Error(`setOwnStaffPassword: ${changed.error}`)
    const email = (await adminAuth.getUser(uid)).email!
    return { uid, token: await signIn(email, PW) }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('Refusing to run outside a demo- project.')
    ;({ adminDb, adminAuth } = await import('@/lib/firebase/admin'))
    staff = await import('@/lib/staff/service')
    ;({ POST: scanPOST } = await import('@/app/api/checkin/scan/route'))
    ;({ GET: walkinGET, POST: walkinPOST } = await import('@/app/api/checkin/walkin/route'))
    ;({ GET: handoverGET, POST: handoverPOST } = await import('@/app/api/checkin/offline-handover/route'))

    for (const [uid, email] of [[OWNER, `owner.${PID}@rel.test`], [MGR, `mgr.${PID}@rel.test`]] as const) {
      await adminAuth.createUser({ uid, email, password: PW, emailVerified: true })
      authUsers.push(uid)
      await adminDb.doc(`users/${uid}`).set({ name: uid, email, role: 'organizer', createdAt: new Date() })
      cleanup.push(`users/${uid}`)
    }
    const passes = [
      { id: 'p-free', name: 'General', price: 0,   unlimited: true, quantity: null },
      { id: 'p-paid', name: 'VIP',     price: 500, unlimited: true, quantity: null },
    ]
    const shape = { eventDetails: { seo: { urlSlug: EV }, info: { name: 'Release Event' } }, registrationForm: { fields: [], registrationRules: {} }, pricing: { passes } }
    await adminDb.doc(`users/${OWNER}/eventDrafts/${EV}`).set({ status: 'published', ...shape })
    await adminDb.doc(`events/${EV}`).set({ uid: OWNER, lifecycleStatus: 'published', ...shape })
    await adminDb.doc(`identifierConfigs/${EV}`).set({ eventSlug: EV, enabled: false })
    await adminDb.doc(`teamMembers/rel-m-${MGR}`).set({
      organizerUid: OWNER, memberUid: MGR, email: `mgr.${PID}@rel.test`, role: 'manager',
      permissions: ['events', 'registrations', 'checkin', 'walkin', 'participants'], eventIds: [],
      status: 'active', invitedBy: OWNER, invitedAt: new Date(), acceptedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), inviteToken: null,
    })
    cleanup.push(`users/${OWNER}/eventDrafts/${EV}`, `events/${EV}`, `identifierConfigs/${EV}`, `teamMembers/rel-m-${MGR}`)
  }, 120_000)

  afterAll(async () => {
    if (!adminDb) return
    for (const uid of authUsers) await adminAuth.deleteUser(uid).catch(() => {})
    for (const p of cleanup) {
      for (const sub of ['checkinHistory', 'auditLog']) {
        const s = await adminDb.collection(`${p}/${sub}`).get().catch(() => null)
        if (s) for (const d of s.docs) await d.ref.delete()
      }
      await adminDb.doc(p).delete().catch(() => {})
    }
    for (const coll of ['checkinHandovers']) {
      const s = await adminDb.collection(coll).where('workspaceUid', '==', OWNER).get().catch(() => null)
      if (s) for (const d of s.docs) await d.ref.delete()
    }
    for (const coll of ['staffAccounts', 'teamMembers', 'teamAuditLogs', 'staffUsernames']) {
      const s = await adminDb.collection(coll).where('organizerUid', '==', OWNER).get().catch(() => null)
      if (s) for (const d of s.docs) await d.ref.delete()
    }
    const regs = await adminDb.collection('registrations').where('organizerUid', '==', OWNER).get().catch(() => null)
    if (regs) for (const d of regs.docs) await d.ref.delete()
  })

  it('1 · staff scans → is REMOVED by the real Staff service → manager hands over their offline scan', async () => {
    const gate = await makeStaff('checkin_staff', 'Gate Ravi')
    // The staff credential works at the gate through the real token path (Attendee verifyCaller + Staff rules).
    const online = await reg()
    const ok = await call(scanPOST, '/api/checkin/scan', 'POST', gate.token, { ticketCode: online.ticket, source: 'qr', eventSlug: EV })
    expect(ok.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    expect((await adminDb.doc(`registrations/${online.id}`).get()).data()).toMatchObject({ checkedInBy: gate.uid })

    // Removal through the REAL Staff service → tombstone, grant revoked, sign-in deleted.
    const offline = await reg()
    const removed = await staff.deleteStaffAccount({ organizerUid: OWNER, staffId: gate.uid })
    expect(removed.ok).toBe(true)
    const tomb = (await adminDb.doc(`staffAccounts/${gate.uid}`).get()).data()
    expect(tomb).toMatchObject({ status: 'removed', displayName: 'Gate Ravi', organizerUid: OWNER })
    await expect(adminAuth.getUser(gate.uid)).rejects.toBeTruthy()
    // The removed operator's old token can no longer admit anyone.
    const stale = await call(scanPOST, '/api/checkin/scan', 'POST', gate.token, { ticketCode: offline.ticket, source: 'offline-sync', eventSlug: EV })
    expect(stale.status).not.toBe(200)
    expect((await adminDb.doc(`registrations/${offline.id}`).get()).data()?.checkedIn).toBe(false)

    // The manager (real token) sees the removed operator BY NAME, approves, and syncs the device's scan.
    const mgr = await signIn(`mgr.${PID}@rel.test`, PW)
    const standing = await call(handoverGET, `/api/checkin/offline-handover?slug=${EV}&operatorUid=${gate.uid}`, 'GET', mgr)
    expect(standing.body).toEqual({ standing: 'removed', name: 'Gate Ravi', canApprove: true })
    const approval = await call(handoverPOST, '/api/checkin/offline-handover', 'POST', mgr, {
      eventSlug: EV, originalOperatorUid: gate.uid, reason: 'Removed before the uplink returned', ticketCodes: [offline.ticket],
    })
    expect(approval.status).toBe(201)
    expect((await adminDb.doc(`checkinHandovers/${approval.body!.handoverId}`).get()).data())
      .toMatchObject({ evidence: 'staff_tombstone', originalOperatorName: 'Gate Ravi', approvedBy: MGR })
    const synced = await call(scanPOST, '/api/checkin/scan', 'POST', mgr, {
      ticketCode: offline.ticket, source: 'offline-sync', eventSlug: EV, skipIdentifier: true,
      scannedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
      handoverId: approval.body!.handoverId, originalOperatorUid: gate.uid,
    })
    expect(synced.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    expect((await adminDb.doc(`registrations/${offline.id}`).get()).data())
      .toMatchObject({ checkedInBy: gate.uid, checkedInSyncedBy: MGR })
    // …and the history still names the removed operator, from the tombstone.
    const { resolveOperatorNames } = await import('@/lib/checkin/operators')
    expect((await resolveOperatorNames([gate.uid]))[gate.uid]).toBe('Gate Ravi')
  })

  it('2 · a gate LEAD (staff credential): walk-in yes; complimentary, handover approval and organizer actions no', async () => {
    const lead = await makeStaff('checkin_lead', 'Lead Asha')

    const passes = await call(walkinGET, `/api/checkin/walkin?slug=${EV}`, 'GET', lead.token)
    expect(passes.status).toBe(200)
    expect(passes.body).toMatchObject({ canComplimentary: false })

    const email = `walk.${PID}@test.local`
    const created = await call(walkinPOST, '/api/checkin/walkin', 'POST', lead.token, {
      slug: EV, passId: 'p-free', name: 'Walk In', email, paymentMode: 'free', idempotencyKey: `relwalk${PID}`,
    })
    expect(created.status).toBe(201)
    const id = created.body!.registrationId as string
    cleanup.push(`registrations/${id}`)
    expect((await adminDb.doc(`registrations/${id}`).get()).data()).toMatchObject({ checkedInBy: lead.uid, registrationSource: 'walkin' })
    const audit = (await adminDb.collection(`registrations/${id}/auditLog`).get()).docs.map(d => d.data())
    expect(audit).toEqual([expect.objectContaining({ action: 'walkin_created', actor: lead.uid, workspaceUid: OWNER })])

    const comp = await call(walkinPOST, '/api/checkin/walkin', 'POST', lead.token, {
      slug: EV, passId: 'p-paid', name: 'Comp Try', email: `comp.${PID}@test.local`, paymentMode: 'complimentary', reason: 'friend',
    })
    expect(comp).toMatchObject({ status: 403, body: { reason: 'COMPLIMENTARY_NOT_PERMITTED' } })

    const r = await reg()
    const ho = await call(handoverPOST, '/api/checkin/offline-handover', 'POST', lead.token, {
      eventSlug: EV, legacy: true, originalOperatorUid: null, reason: 'trying', ticketCodes: [r.ticket],
    })
    expect(ho).toMatchObject({ status: 403, body: { error: 'HANDOVER_NOT_PERMITTED' } })

    // Staff branch: a staff credential is never an organizer.
    const { assertOrganizerActive, OrganizerStatusError } = await import('@/lib/admin/organizerStatus')
    await expect(assertOrganizerActive(lead.uid)).rejects.toBeInstanceOf(OrganizerStatusError)
  })
})
