// RD-CHECKIN-AUDIT Gaps A and B — against REAL Firestore (emulator).
//
//   A  a complimentary walk-in commits WITH its reason, operator, payment mode, audit entry and history entry —
//      or not at all; a retried submission never creates a second registration.
//   B  a REMOVED operator's queued offline scans can be synced only under an owner / manager approved handover,
//      recorded on the server, matched on workspace / event / operator / ticket / approver / expiry; the admission
//      stays attributed to the original operator with the approver recorded beside it.
//
// Only `verifyCaller` is mocked (who is calling); roles, scope, the transactions and the counters are real.
// Runs in a private demo- namespace.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip

const PID      = process.pid
const OWNER    = `gab-org-${PID}`
const OWNER2   = `gab-org2-${PID}`     // a different workspace
const MANAGER  = `gab-mgr-${PID}`      // registrations → may grant complimentary / approve a handover
const LEAD     = `gab-lead-${PID}`     // checkin_lead → gate role, may do neither
const GONE     = `gab-gone-${PID}`     // removed staff — tombstone (status 'removed')
const GONE_HD  = `gab-gonehd-${PID}`   // removed staff — profile hard-deleted, staff.removed audit entry
const GONE2    = `gab-gone2-${PID}`    // removed staff of OWNER2
const EV       = `gab-live-${PID}`
const EVB      = `gab-liveb-${PID}`    // a second event of the same workspace
const EV2      = `gab-other-${PID}`    // OWNER2's event

const authState = vi.hoisted(() => ({ uid: null as string | null }))
vi.mock('@/lib/team/access', async (orig) => {
  const actual = await orig<typeof import('@/lib/team/access')>()
  return { ...actual, verifyCaller: async () => (authState.uid ? { uid: authState.uid, email: null } : null) }
})
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))

describeEmu('RD-CHECKIN-AUDIT Gaps A + B · server', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let Transaction: typeof import('firebase-admin/firestore').Transaction
  let scanPOST:     (req: NextRequest) => Promise<Response>
  let walkinPOST:   (req: NextRequest) => Promise<Response>
  let handoverGET:  (req: NextRequest) => Promise<Response>
  let handoverPOST: (req: NextRequest) => Promise<Response>

  const regIds: string[] = []
  const docs: string[] = []
  const handoverIds: string[] = []
  let seq = 0

  const call = async (handler: (req: NextRequest) => Promise<Response>, url: string, method: 'GET' | 'POST', body?: unknown) => {
    const res = await handler(new NextRequest(`http://localhost${url}`, {
      method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }))
    return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null }
  }
  const as = (uid: string) => { authState.uid = uid }

  async function reg(ev: string, owner = OWNER): Promise<{ id: string; ticket: string }> {
    const n = ++seq
    const id = `${ev}-r${n}`
    const ticket = `RD-GAB${PID}${String(n).padStart(3, '0')}`
    regIds.push(id)
    await adminDb.collection('registrations').doc(id).set({
      organizerUid: owner, eventSlug: ev, eventName: 'Gaps Event', status: 'confirmed', paymentStatus: 'paid',
      passId: 'p-free', passName: 'General', amount: 0,
      attendee: { name: `Person ${n}`, email: `gab${n}.${PID}@test.local` },
      ticketCode: ticket, checkedIn: false, registeredAt: new Date(),
    })
    return { id, ticket }
  }
  const sub = async (id: string, name: 'checkinHistory' | 'auditLog') =>
    (await adminDb.collection('registrations').doc(id).collection(name).get()).docs.map(d => d.data() as Record<string, unknown>)
  const regData = async (id: string) => (await adminDb.collection('registrations').doc(id).get()).data() as Record<string, unknown>
  const counter = async (ev: string) => {
    const { getEventStats } = await import('@/lib/firebase/firestore/registrationCounters')
    const c = (await getEventStats(ev)).counter as Record<string, unknown> | null
    return { total: Number(c?.totalCount ?? 0), checkedIn: Number(c?.checkedInCount ?? 0) }
  }
  const byEmail = async (email: string) => {
    const s = await adminDb.collection('registrations').where('organizerUid', '==', OWNER).where('attendee.email', '==', email).get()
    s.docs.forEach(d => { if (!regIds.includes(d.id)) regIds.push(d.id) })
    return s.docs
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('Refusing to run outside a demo- project.')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ Transaction } = await import('firebase-admin/firestore'))
    ;({ POST: scanPOST } = await import('@/app/api/checkin/scan/route'))
    ;({ POST: walkinPOST } = await import('@/app/api/checkin/walkin/route'))
    ;({ GET: handoverGET, POST: handoverPOST } = await import('@/app/api/checkin/offline-handover/route'))

    const passes = [
      { id: 'p-free', name: 'General', price: 0,   unlimited: true, quantity: null },
      { id: 'p-paid', name: 'VIP',     price: 500, unlimited: true, quantity: null },
    ]
    const event = (owner: string, ev: string) => {
      docs.push(`users/${owner}/eventDrafts/${ev}`, `events/${ev}`, `identifierConfigs/${ev}`)
      return Promise.all([
        adminDb.doc(`users/${owner}/eventDrafts/${ev}`).set({
          status: 'published', eventDetails: { seo: { urlSlug: ev }, info: { name: `Event ${ev}` } },
          registrationForm: { fields: [], registrationRules: {} }, pricing: { passes },
        }),
        adminDb.doc(`events/${ev}`).set({
          uid: owner, lifecycleStatus: 'published', eventDetails: { seo: { urlSlug: ev }, info: { name: `Event ${ev}` } },
          registrationForm: { fields: [], registrationRules: {} }, pricing: { passes },
        }),
        adminDb.doc(`identifierConfigs/${ev}`).set({ eventSlug: ev, enabled: false }),
      ])
    }
    await Promise.all([event(OWNER, EV), event(OWNER, EVB), event(OWNER2, EV2)])

    const member = (owner: string, uid: string, role: string, perms: string[], eventIds: string[]) => {
      const id = `gab-m-${uid}`
      docs.push(`teamMembers/${id}`)
      return adminDb.doc(`teamMembers/${id}`).set({
        organizerUid: owner, memberUid: uid, email: `${uid}@example.test`, role, permissions: perms, eventIds,
        status: 'active', invitedBy: owner, invitedAt: new Date(), acceptedAt: new Date(),
        createdAt: new Date(), updatedAt: new Date(), inviteToken: null,
      })
    }
    const auditId = `gab-audit-${PID}`
    docs.push(`staffAccounts/${LEAD}`, `staffAccounts/${GONE}`, `staffAccounts/${GONE2}`, `teamAuditLogs/${auditId}`)
    await Promise.all([
      member(OWNER, LEAD, 'checkin_lead', ['checkin', 'walkin'], [EV]),
      member(OWNER, MANAGER, 'manager', ['events', 'registrations', 'checkin', 'walkin', 'participants'], []),
      adminDb.doc(`staffAccounts/${LEAD}`).set({ displayName: 'Gate Lead Asha', organizerUid: OWNER, status: 'active' }),
      // The Staff remediation's tombstone: the profile survives removal, so the name does too.
      adminDb.doc(`staffAccounts/${GONE}`).set({ displayName: 'Removed Ravi', organizerUid: OWNER, status: 'removed', eventIds: [] }),
      adminDb.doc(`staffAccounts/${GONE2}`).set({ displayName: 'Other Org Staff', organizerUid: OWNER2, status: 'removed' }),
      // The model before it: the profile is hard-deleted and the workspace's audit log is the evidence.
      adminDb.doc(`teamAuditLogs/${auditId}`).set({
        organizerUid: OWNER, actorUid: OWNER, action: 'staff.removed', entityType: 'team_member',
        entityId: `m-${GONE_HD}`, metadata: { staffId: GONE_HD, username: 'hd.operator' }, createdAt: new Date(),
      }),
    ])
  }, 120_000)

  afterEach(() => { vi.restoreAllMocks() })

  afterAll(async () => {
    if (!adminDb) return
    for (const id of regIds) {
      for (const s of ['checkinHistory', 'auditLog']) {
        const snap = await adminDb.collection('registrations').doc(id).collection(s).get().catch(() => null)
        if (snap && !snap.empty) { const b = adminDb.batch(); snap.docs.forEach(d => b.delete(d.ref)); await b.commit() }
      }
      await adminDb.collection('registrations').doc(id).delete().catch(() => {})
    }
    const ho = await adminDb.collection('checkinHandovers').where('workspaceUid', 'in', [OWNER, OWNER2]).get().catch(() => null)
    ho?.docs.forEach(d => handoverIds.push(d.id))
    for (const id of handoverIds) await adminDb.doc(`checkinHandovers/${id}`).delete().catch(() => {})
    for (const p of docs) await adminDb.doc(p).delete().catch(() => {})
    for (const coll of ['freeRegIdempotencyKeys', 'ticketCodeClaims']) {
      const s = await adminDb.collection(coll).where('eventSlug', 'in', [EV, EVB, EV2]).get().catch(() => null)
      if (s && !s.empty) { const b = adminDb.batch(); s.docs.forEach(d => b.delete(d.ref)); await b.commit() }
    }
    for (const ev of [EV, EVB, EV2]) {
      const shards = await adminDb.collection(`registrationCounters/${ev}/attendanceShards`).get().catch(() => null)
      if (shards && !shards.empty) { const b = adminDb.batch(); shards.docs.forEach(d => b.delete(d.ref)); await b.commit() }
      await adminDb.doc(`registrationCounters/${ev}`).delete().catch(() => {})
    }
    authState.uid = null
  })

  // ── Gap A ────────────────────────────────────────────────────────────────────
  describe('Gap A · a complimentary walk-in commits with its record, or not at all', () => {
    let n = 0
    const comp = (over: Record<string, unknown> = {}) => ({
      slug: EV, passId: 'p-paid', name: 'Comp Guest', email: `comp${++n}.${PID}@test.local`,
      paymentMode: 'complimentary', reason: 'Sponsor guest', ...over,
    })

    it('success: reason, operator and mode are on the registration, the audit entry and the history — all at once', async () => {
      as(MANAGER)
      const body = comp()
      const res = await call(walkinPOST, '/api/checkin/walkin', 'POST', body)
      expect(res.status).toBe(201)
      const id = res.body!.registrationId as string
      regIds.push(id)
      const r = await regData(id)
      expect(r).toMatchObject({ paymentMethod: 'complimentary', amount: 0, checkedIn: true, checkedInBy: MANAGER })
      expect(r.complimentary).toMatchObject({ reason: 'Sponsor guest', grantedBy: MANAGER })
      expect((r.complimentary as Record<string, unknown>).grantedAt).toBeTruthy()
      const audit = (await sub(id, 'auditLog')).filter(e => e.action === 'walkin_created')
      expect(audit).toHaveLength(1)
      expect(audit[0]).toMatchObject({ actor: MANAGER, actorType: 'organizer', workspaceUid: OWNER })
      expect(audit[0].details).toMatchObject({
        paymentMode: 'complimentary', complimentary: true, reason: 'Sponsor guest', passPricePaise: 50000, amountPaise: 0,
      })
      const hist = await sub(id, 'checkinHistory')
      expect(hist).toHaveLength(1)
      expect(hist[0]).toMatchObject({ action: 'CHECK_IN', method: 'walkin', operatorUid: MANAGER, reason: 'Complimentary: Sponsor guest' })
    })

    it('the AUDIT write fails inside the transaction → 500, and NOTHING exists: no registration, no count, no claim', async () => {
      as(MANAGER)
      const before = await counter(EV)
      const orig = Transaction.prototype.create
      vi.spyOn(Transaction.prototype, 'create').mockImplementation(function (this: InstanceType<typeof Transaction>, ref, data) {
        if ((ref as { path: string }).path.includes('/auditLog/')) throw new Error('simulated audit write failure')
        return orig.call(this, ref, data)
      } as typeof orig)
      const body = comp({ idempotencyKey: `gabkeyA${PID}` })
      const res = await call(walkinPOST, '/api/checkin/walkin', 'POST', body)
      expect(res.status).toBe(500)
      expect(await byEmail(body.email as string)).toHaveLength(0)
      expect(await counter(EV)).toEqual(before)
      const key = await adminDb.doc(`freeRegIdempotencyKeys/${EV}_walkin_gabkeyA${PID}`).get()
      expect(key.exists).toBe(false)

      // The SAME submission retried once the fault is gone → exactly one registration, with its full record.
      vi.restoreAllMocks()
      const again = await call(walkinPOST, '/api/checkin/walkin', 'POST', body)
      expect(again.status).toBe(201)
      const docsNow = await byEmail(body.email as string)
      expect(docsNow).toHaveLength(1)
      expect((await sub(docsNow[0].id, 'auditLog')).filter(e => e.action === 'walkin_created')).toHaveLength(1)
      expect(await counter(EV)).toEqual({ total: before.total + 1, checkedIn: before.checkedIn + 1 })
    })

    it('the HISTORY write fails inside the transaction → rolled back the same way', async () => {
      as(MANAGER)
      const before = await counter(EV)
      const orig = Transaction.prototype.create
      vi.spyOn(Transaction.prototype, 'create').mockImplementation(function (this: InstanceType<typeof Transaction>, ref, data) {
        if ((ref as { path: string }).path.includes('/checkinHistory/')) throw new Error('simulated history write failure')
        return orig.call(this, ref, data)
      } as typeof orig)
      const body = comp()
      const res = await call(walkinPOST, '/api/checkin/walkin', 'POST', body)
      expect(res.status).toBe(500)
      expect(await byEmail(body.email as string)).toHaveLength(0)
      expect(await counter(EV)).toEqual(before)
    })

    it('a retried submission (same key) returns the FIRST registration — never a second', async () => {
      as(MANAGER)
      const before = await counter(EV)
      const body = comp({ idempotencyKey: `gabkeyB${PID}` })
      const first  = await call(walkinPOST, '/api/checkin/walkin', 'POST', body)
      const second = await call(walkinPOST, '/api/checkin/walkin', 'POST', body)
      expect(first.status).toBe(201)
      expect(second.status).toBe(200)
      expect(second.body).toMatchObject({ registrationId: first.body!.registrationId, ticketCode: first.body!.ticketCode, idempotentReplay: true })
      expect(await byEmail(body.email as string)).toHaveLength(1)
      expect(await counter(EV)).toEqual({ total: before.total + 1, checkedIn: before.checkedIn + 1 })
    })

    it('unchanged: no reason → 400, and a gate lead sending Complimentary → 403; nothing created either way', async () => {
      as(MANAGER)
      const noReason = comp({ reason: ' ' })
      expect((await call(walkinPOST, '/api/checkin/walkin', 'POST', noReason)).status).toBe(400)
      as(LEAD)
      const lead = comp()
      expect((await call(walkinPOST, '/api/checkin/walkin', 'POST', lead)).status).toBe(403)
      expect(await byEmail(noReason.email as string)).toHaveLength(0)
      expect(await byEmail(lead.email as string)).toHaveLength(0)
    })

    it('createRegistration itself refuses a complimentary registration without its record (defence in depth)', async () => {
      const { createRegistration, ComplimentaryAuditRequiredError } = await import('@/lib/firebase/firestore/registrations')
      const email = `direct.${PID}@test.local`
      await expect(createRegistration({
        eventSlug: EV, passId: 'p-paid', passName: 'VIP', passCapacity: null, eventName: 'x', organizerUid: OWNER,
        attendee: { name: 'Direct', email }, paymentMethod: 'complimentary', amountPaise: 0,
        paymentStatusOverride: 'not_required', registrationSource: 'walkin',
      })).rejects.toBeInstanceOf(ComplimentaryAuditRequiredError)
      expect(await byEmail(email)).toHaveLength(0)
    })
  })

  // ── Gap B ────────────────────────────────────────────────────────────────────
  describe('Gap B · handover of a removed operator’s offline scans', () => {
    const approve = (tickets: string[], over: Record<string, unknown> = {}) => call(handoverPOST, '/api/checkin/offline-handover', 'POST', {
      eventSlug: EV, originalOperatorUid: GONE, reason: 'Operator left before syncing', ticketCodes: tickets, ...over,
    })
    const replay = (ticket: string, handoverId: string | null, over: Record<string, unknown> = {}) => call(scanPOST, '/api/checkin/scan', 'POST', {
      ticketCode: ticket, source: 'offline-sync', eventSlug: EV, skipIdentifier: true, scannedAt: '2026-11-11T05:30:00.000Z',
      ...(handoverId ? { handoverId, originalOperatorUid: GONE } : {}), ...over,
    })

    it('the server reports a removed operator: the manager may approve; the gate lead sees "recovery required"', async () => {
      as(MANAGER)
      const m = await call(handoverGET, `/api/checkin/offline-handover?slug=${EV}&operatorUid=${GONE}`, 'GET')
      expect(m.body).toEqual({ standing: 'removed', name: 'Removed Ravi', canApprove: true })
      as(LEAD)
      const l = await call(handoverGET, `/api/checkin/offline-handover?slug=${EV}&operatorUid=${GONE}`, 'GET')
      expect(l.body).toEqual({ standing: 'removed', name: 'Removed Ravi', canApprove: false })
      // An active operator is not "removed" — they can still sign in and sync their own scans.
      as(MANAGER)
      const a = await call(handoverGET, `/api/checkin/offline-handover?slug=${EV}&operatorUid=${LEAD}`, 'GET')
      expect(a.body).toMatchObject({ standing: 'active' })
      // Another workspace's removed staff: unknown here, and no name leaks.
      const x = await call(handoverGET, `/api/checkin/offline-handover?slug=${EV}&operatorUid=${GONE2}`, 'GET')
      expect(x.body).toEqual({ standing: 'not_in_workspace', name: null, canApprove: true })
    })

    it('unauthorized approvals are refused and record nothing', async () => {
      const r = await reg(EV)
      as(LEAD)
      expect(await approve([r.ticket])).toMatchObject({ status: 403, body: { error: 'HANDOVER_NOT_PERMITTED' } })
      as(MANAGER)
      expect(await approve([r.ticket], { reason: '' })).toMatchObject({ status: 400, body: { error: 'REASON_REQUIRED' } })
      expect(await approve([r.ticket], { originalOperatorUid: LEAD })).toMatchObject({ status: 409, body: { error: 'OPERATOR_NOT_REMOVED' } })
      expect(await approve([r.ticket], { originalOperatorUid: GONE2 })).toMatchObject({ status: 404, body: { error: 'OPERATOR_NOT_FOUND' } })
      // Cross-workspace: OWNER2 can neither name OWNER's event nor OWNER's removed operator.
      as(OWNER2)
      expect((await approve([r.ticket])).status).toBe(404)
      expect(await approve([r.ticket], { eventSlug: EV2 })).toMatchObject({ status: 404, body: { error: 'OPERATOR_NOT_FOUND' } })
      const stored = await adminDb.collection('checkinHandovers').where('workspaceUid', 'in', [OWNER, OWNER2]).get()
      expect(stored.docs.filter(d => (d.data().ticketCodes as string[]).includes(r.ticket))).toHaveLength(0)
      // And with no handover the scan is not attributed to anyone but the caller — the queue never bypasses this.
      expect(await regData(r.id)).toMatchObject({ checkedIn: false })
    })

    it('authorized: recorded on the server, then synced — attributed to the ORIGINAL operator, the approver beside it', async () => {
      const r1 = await reg(EV), r2 = await reg(EV)
      as(MANAGER)
      const before = await counter(EV)
      const ok = await approve([r1.ticket, r2.ticket.toLowerCase()])
      expect(ok.status).toBe(201)
      const hid = ok.body!.handoverId as string
      handoverIds.push(hid)
      const rec = (await adminDb.doc(`checkinHandovers/${hid}`).get()).data()!
      expect(rec).toMatchObject({
        workspaceUid: OWNER, eventSlug: EV, originalOperatorUid: GONE, originalOperatorName: 'Removed Ravi',
        evidence: 'staff_tombstone', approvedBy: MANAGER, reason: 'Operator left before syncing',
        ticketCodes: [r1.ticket, r2.ticket],
      })
      expect(rec.approvedAt).toBeTruthy()

      const res = await replay(r1.ticket, hid)
      expect(res.body).toMatchObject({ success: true, alreadyCheckedIn: false })
      const d = await regData(r1.id)
      expect(d).toMatchObject({ checkedIn: true, checkedInBy: GONE, checkedInSyncedBy: MANAGER, checkedInHandoverId: hid })
      const checkedInAtMs = (d.checkedInAt as { toMillis(): number }).toMillis()
      expect(checkedInAtMs).toBeGreaterThan(Date.parse('2026-11-11T05:30:00.000Z'))     // server time, not device time
      const [h] = await sub(r1.id, 'checkinHistory')
      expect(h).toMatchObject({
        action: 'CHECK_IN', method: 'offline', operatorUid: GONE, syncedByUid: MANAGER, workspaceUid: OWNER,
        handoverId: hid, handoverApprovedBy: MANAGER, reason: 'Offline handover: Operator left before syncing',
        deviceScannedAt: '2026-11-11T05:30:00.000Z',
      })

      // Duplicate replay (the first answer lost) → "already", no second history entry, one counter step.
      const dup = await replay(r1.ticket, hid)
      expect(dup.body).toMatchObject({ success: true, alreadyCheckedIn: true })
      expect(await sub(r1.id, 'checkinHistory')).toHaveLength(1)
      expect((await counter(EV)).checkedIn).toBe(before.checkedIn + 1)
    })

    it('every field of the approval must match: ticket, original operator, approver, event, source', async () => {
      const r1 = await reg(EV), rOut = await reg(EV), rB = await reg(EVB)
      as(MANAGER)
      const hid = (await approve([r1.ticket, rB.ticket])).body!.handoverId as string
      handoverIds.push(hid)
      // A ticket the approval does not list.
      expect(await replay(rOut.ticket, hid)).toMatchObject({ status: 422, body: { error: 'HANDOVER_INVALID' } })
      // A different "original operator" claimed.
      expect(await replay(r1.ticket, hid, { originalOperatorUid: GONE_HD })).toMatchObject({ status: 422, body: { error: 'HANDOVER_INVALID' } })
      // Cross-event: listed, but the registration is at another event than the approval's.
      expect(await replay(rB.ticket, hid, { eventSlug: EVB })).toMatchObject({ status: 422, body: { error: 'HANDOVER_INVALID' } })
      // Not an offline replay.
      expect(await replay(r1.ticket, hid, { source: 'qr' })).toMatchObject({ status: 422, body: { error: 'HANDOVER_INVALID' } })
      // Someone other than the approver — even the owner — cannot use it.
      as(OWNER)
      expect(await replay(r1.ticket, hid)).toMatchObject({ status: 422, body: { error: 'HANDOVER_INVALID' } })
      // A gate role cannot use one at all.
      as(LEAD)
      expect(await replay(r1.ticket, hid)).toMatchObject({ status: 422, body: { error: 'HANDOVER_NOT_PERMITTED' } })
      // Cross-workspace: another workspace's owner is refused before the approval is even looked at.
      as(OWNER2)
      expect(await replay(r1.ticket, hid)).toMatchObject({ status: 403, body: { error: 'UNAUTHORIZED' } })
      for (const r of [r1, rOut, rB]) expect(await regData(r.id)).toMatchObject({ checkedIn: false })
    })

    it('an expired approval is refused; nothing is admitted', async () => {
      const r = await reg(EV)
      const ref = adminDb.collection('checkinHandovers').doc()
      handoverIds.push(ref.id)
      await ref.create({
        workspaceUid: OWNER, eventSlug: EV, originalOperatorUid: GONE, originalOperatorName: 'Removed Ravi',
        evidence: 'staff_tombstone', approvedBy: MANAGER, reason: 'old', approvedAt: new Date(Date.now() - 13 * 3600_000),
        expiresAtMs: Date.now() - 3600_000, ticketCodes: [r.ticket],
      })
      as(MANAGER)
      expect(await replay(r.ticket, ref.id)).toMatchObject({ status: 422, body: { error: 'HANDOVER_EXPIRED' } })
      expect(await regData(r.id)).toMatchObject({ checkedIn: false })
    })

    it('a hard-deleted profile still qualifies on the workspace’s own removal record', async () => {
      const r = await reg(EV)
      as(MANAGER)
      const ok = await approve([r.ticket], { originalOperatorUid: GONE_HD })
      expect(ok.status).toBe(201)
      handoverIds.push(ok.body!.handoverId as string)
      expect((await adminDb.doc(`checkinHandovers/${ok.body!.handoverId}`).get()).data())
        .toMatchObject({ evidence: 'team_audit', originalOperatorName: 'hd.operator' })
    })

    it('an operator syncing their OWN offline scan is recorded as both scanner and syncer (no handover)', async () => {
      const r = await reg(EV)
      as(LEAD)
      const res = await replay(r.ticket, null)
      expect(res.body).toMatchObject({ success: true, alreadyCheckedIn: false })
      const d = await regData(r.id)
      expect(d.checkedInBy).toBe(LEAD)
      expect(d).not.toHaveProperty('checkedInSyncedBy')
      const [h] = await sub(r.id, 'checkinHistory')
      expect(h).toMatchObject({ operatorUid: LEAD, syncedByUid: LEAD, method: 'offline' })
      expect(h).not.toHaveProperty('handoverId')
    })
  })

  // ── RD-CHECKIN-RELEASE A · legacy (unattributed) scans ──────────────────────────
  describe('Release A · scans an older build queued without an operator', () => {
    const approveLegacy = (tickets: string[], over: Record<string, unknown> = {}) => call(handoverPOST, '/api/checkin/offline-handover', 'POST', {
      eventSlug: EV, legacy: true, originalOperatorUid: null, reason: 'Old app version left these on the tablet', ticketCodes: tickets, ...over,
    })
    const replayLegacy = (ticket: string, handoverId: string, over: Record<string, unknown> = {}) => call(scanPOST, '/api/checkin/scan', 'POST', {
      ticketCode: ticket, source: 'offline-sync', eventSlug: EV, skipIdentifier: true, scannedAt: '2026-11-11T04:45:00.000Z',
      handoverId, ...over,
    })

    it('GET reports the legacy state and who may approve it', async () => {
      as(MANAGER)
      expect((await call(handoverGET, `/api/checkin/offline-handover?slug=${EV}&legacy=1`, 'GET')).body)
        .toEqual({ standing: 'legacy', name: null, canApprove: true })
      as(LEAD)
      expect((await call(handoverGET, `/api/checkin/offline-handover?slug=${EV}&legacy=1`, 'GET')).body)
        .toEqual({ standing: 'legacy', name: null, canApprove: false })
    })

    it('a gate role cannot approve; a legacy approval cannot name an operator', async () => {
      const r = await reg(EV)
      as(LEAD)
      expect(await approveLegacy([r.ticket])).toMatchObject({ status: 403, body: { error: 'HANDOVER_NOT_PERMITTED' } })
      as(MANAGER)
      expect((await approveLegacy([r.ticket], { originalOperatorUid: LEAD })).status).toBe(400)
      expect((await approveLegacy([r.ticket], { reason: '' })).status).toBe(400)
    })

    it('approved: admitted with the operator recorded as UNKNOWN — never the approver — and the approver as syncer', async () => {
      const r = await reg(EV)
      as(MANAGER)
      const ok = await approveLegacy([r.ticket])
      expect(ok.status).toBe(201)
      const hid = ok.body!.handoverId as string
      handoverIds.push(hid)
      expect((await adminDb.doc(`checkinHandovers/${hid}`).get()).data()).toMatchObject({
        kind: 'legacy_unattributed', originalOperatorUid: null, originalOperatorName: null, evidence: 'legacy_unattributed',
        approvedBy: MANAGER, reason: 'Old app version left these on the tablet', ticketCodes: [r.ticket],
      })
      expect((await replayLegacy(r.ticket, hid)).body).toMatchObject({ success: true, alreadyCheckedIn: false })
      const d = await regData(r.id)
      expect(d).toMatchObject({ checkedIn: true, checkedInOperatorUnknown: true, checkedInSyncedBy: MANAGER, checkedInHandoverId: hid })
      expect(d).not.toHaveProperty('checkedInBy')
      const hist = await sub(r.id, 'checkinHistory')
      expect(hist).toHaveLength(1)
      expect(hist[0]).toMatchObject({
        operatorUid: null, operatorUnknown: true, syncedByUid: MANAGER, handoverId: hid, handoverApprovedBy: MANAGER,
        deviceScannedAt: '2026-11-11T04:45:00.000Z', method: 'offline',
      })
      // Duplicate replay → "already", no second entry.
      expect((await replayLegacy(r.ticket, hid)).body).toMatchObject({ alreadyCheckedIn: true })
      expect(await sub(r.id, 'checkinHistory')).toHaveLength(1)
    })

    it('the two kinds can never be swapped: a legacy approval naming an operator, a named one naming none', async () => {
      const r1 = await reg(EV), r2 = await reg(EV)
      as(MANAGER)
      const lid = (await approveLegacy([r1.ticket])).body!.handoverId as string
      const nid = (await call(handoverPOST, '/api/checkin/offline-handover', 'POST', {
        eventSlug: EV, originalOperatorUid: GONE, reason: 'left early', ticketCodes: [r2.ticket],
      })).body!.handoverId as string
      handoverIds.push(lid, nid)
      // Claiming an operator under a legacy approval — i.e. trying to attribute it to someone.
      expect(await replayLegacy(r1.ticket, lid, { originalOperatorUid: GONE })).toMatchObject({ status: 422, body: { error: 'HANDOVER_INVALID' } })
      // Dropping the operator under a named approval — i.e. trying to make it "unknown".
      expect(await replayLegacy(r2.ticket, nid)).toMatchObject({ status: 422, body: { error: 'HANDOVER_INVALID' } })
      for (const r of [r1, r2]) expect(await regData(r.id)).toMatchObject({ checkedIn: false })
    })
  })

  // ── RD-CHECKIN-RELEASE B · removed invited (email) team members ─────────────────
  describe('Release B · a removed invited member', () => {
    const INV_NEW   = `gab-inv-new-${PID}`     // removed through the REAL removeMember → uid is logged
    const INV_OLD   = `gab-inv-old-${PID}`     // older removal: email logged; sign-in email verified and equal
    const INV_UNVER = `gab-inv-unv-${PID}`     // older removal: email logged; sign-in email NOT verified
    const INV_DIFF  = `gab-inv-dif-${PID}`     // older removal of some address; this uid signs in with ANOTHER
    let adminAuth: import('firebase-admin/auth').Auth
    const authUsers = [INV_NEW, INV_OLD, INV_UNVER, INV_DIFF]

    beforeAll(async () => {
      ;({ adminAuth } = await import('@/lib/firebase/admin'))
      await Promise.all([
        adminAuth.createUser({ uid: INV_NEW,   email: `new.${PID}@example.test`,   emailVerified: true }),
        adminAuth.createUser({ uid: INV_OLD,   email: `Old.${PID}@Example.test`,   emailVerified: true }),
        adminAuth.createUser({ uid: INV_UNVER, email: `unv.${PID}@example.test`,   emailVerified: false }),
        adminAuth.createUser({ uid: INV_DIFF,  email: `other.${PID}@example.test`, emailVerified: true }),
      ])
      const log = (id: string, email: string) => {
        docs.push(`teamAuditLogs/${id}`)
        return adminDb.doc(`teamAuditLogs/${id}`).set({
          organizerUid: OWNER, actorUid: OWNER, action: 'team.removed', entityType: 'team_member', entityId: `m-${id}`,
          metadata: { email, role: 'manager' }, createdAt: new Date(),
        })
      }
      await Promise.all([
        log(`gab-tr-old-${PID}`,  `old.${PID}@example.test`),     // stored lower-case, sign-in mixed case
        log(`gab-tr-unv-${PID}`,  `unv.${PID}@example.test`),
        log(`gab-tr-dif-${PID}`,  `someone.${PID}@example.test`),
      ])
      // INV_NEW: an ACTIVE member first, then removed by the real service.
      const memberId = `gab-m-${INV_NEW}`
      docs.push(`teamMembers/${memberId}`)
      await adminDb.doc(`teamMembers/${memberId}`).set({
        organizerUid: OWNER, memberUid: INV_NEW, email: `new.${PID}@example.test`, role: 'manager',
        permissions: ['events', 'registrations', 'checkin', 'walkin', 'participants'], eventIds: [],
        status: 'active', invitedBy: OWNER, invitedAt: new Date(), acceptedAt: new Date(),
        createdAt: new Date(), updatedAt: new Date(), inviteToken: null,
      })
    })

    afterAll(async () => {
      if (!adminAuth) return
      for (const uid of authUsers) await adminAuth.deleteUser(uid).catch(() => {})
      const s = await adminDb.collection('teamAuditLogs').where('organizerUid', '==', OWNER).get().catch(() => null)
      if (s && !s.empty) { const b = adminDb.batch(); s.docs.forEach(d => b.delete(d.ref)); await b.commit() }
    })

    const approveFor = (op: string, tickets: string[]) => call(handoverPOST, '/api/checkin/offline-handover', 'POST', {
      eventSlug: EV, originalOperatorUid: op, reason: 'Member removed before syncing', ticketCodes: tickets,
    })

    it('while ACTIVE: no handover (they can sync their own scans)', async () => {
      const r = await reg(EV)
      as(MANAGER)
      expect(await approveFor(INV_NEW, [r.ticket])).toMatchObject({ status: 409, body: { error: 'OPERATOR_NOT_REMOVED' } })
    })

    it('removed by the real removeMember → the audit entry names the uid → handover works, attributed to the member', async () => {
      const { removeMember } = await import('@/lib/team/service')
      const res = await removeMember({ organizerUid: OWNER, ownerUid: OWNER, callerUid: OWNER, memberId: `gab-m-${INV_NEW}` })
      expect(res.ok).toBe(true)
      // logTeamAction is fire-and-forget: wait for the entry.
      let entry: Record<string, unknown> | undefined
      for (let i = 0; i < 50 && !entry; i++) {
        const s = await adminDb.collection('teamAuditLogs').where('organizerUid', '==', OWNER)
          .where('action', '==', 'team.removed').where('metadata.memberUid', '==', INV_NEW).get()
        entry = s.docs[0]?.data()
        if (!entry) await new Promise(r => setTimeout(r, 50))
      }
      expect(entry?.metadata).toMatchObject({ memberUid: INV_NEW, email: `new.${PID}@example.test` })

      const r = await reg(EV)
      as(MANAGER)
      const ok = await approveFor(INV_NEW, [r.ticket])
      expect(ok.status).toBe(201)
      const hid = ok.body!.handoverId as string
      handoverIds.push(hid)
      expect((await adminDb.doc(`checkinHandovers/${hid}`).get()).data()).toMatchObject({ evidence: 'member_audit', originalOperatorUid: INV_NEW })
      const res2 = await call(scanPOST, '/api/checkin/scan', 'POST', {
        ticketCode: r.ticket, source: 'offline-sync', eventSlug: EV, skipIdentifier: true,
        scannedAt: '2026-11-11T05:10:00.000Z', handoverId: hid, originalOperatorUid: INV_NEW,
      })
      expect(res2.body).toMatchObject({ success: true, alreadyCheckedIn: false })
      expect(await regData(r.id)).toMatchObject({ checkedInBy: INV_NEW, checkedInSyncedBy: MANAGER })
    })

    it('an OLDER removal (email only) qualifies when the uid’s sign-in email is the same address and VERIFIED', async () => {
      const r = await reg(EV)
      as(MANAGER)
      const ok = await approveFor(INV_OLD, [r.ticket])
      expect(ok.status).toBe(201)
      handoverIds.push(ok.body!.handoverId as string)
      expect((await adminDb.doc(`checkinHandovers/${ok.body!.handoverId}`).get()).data())
        .toMatchObject({ evidence: 'member_audit_email', originalOperatorUid: INV_OLD })
    })

    it('an unverified sign-in email, or a different one, proves nothing → refused; the scans stay recovery-required', async () => {
      const r = await reg(EV)
      as(MANAGER)
      expect(await approveFor(INV_UNVER, [r.ticket])).toMatchObject({ status: 404, body: { error: 'OPERATOR_NOT_FOUND' } })
      expect(await approveFor(INV_DIFF,  [r.ticket])).toMatchObject({ status: 404, body: { error: 'OPERATOR_NOT_FOUND' } })
      const g = await call(handoverGET, `/api/checkin/offline-handover?slug=${EV}&operatorUid=${INV_UNVER}`, 'GET')
      expect(g.body).toEqual({ standing: 'not_in_workspace', name: null, canApprove: true })
      // Their scans are not admitted by anyone.
      expect(await regData(r.id)).toMatchObject({ checkedIn: false })
    })

    it('another workspace cannot use this workspace’s removal record', async () => {
      const r = await reg(EV2, OWNER2)
      as(OWNER2)
      const res = await call(handoverPOST, '/api/checkin/offline-handover', 'POST', {
        eventSlug: EV2, originalOperatorUid: INV_OLD, reason: 'not ours', ticketCodes: [r.ticket],
      })
      expect(res).toMatchObject({ status: 404, body: { error: 'OPERATOR_NOT_FOUND' } })
    })
  })
})
