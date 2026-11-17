// RD-CHECKIN-AUDIT remediation (2026-11-11) — the server half, against REAL Firestore (emulator).
//
//   M1  a refund / cancellation committing DURING a scan is refused inside the transaction
//   M2  an offline replay keeps the device scan time in history; checkedInAt stays the server's time
//   H2  a replayed scan can never be admitted twice
//   M3  walk-in payment is validated against the pass and the caller — and complimentary is audited
//   L1  the id-based undo refuses a cancelled or archived event
//   L2  a lower-case ticket code finds its ticket at session check-in
//   L3  undo clears checkedInWorkspaceUid
//   L4  the registrations export names the operator
//
// Only `verifyCaller` is mocked (who is calling); team roles, event scope, eligibility, the transactions and
// the counters are the real code. Runs in a private demo- namespace.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip

const PID     = process.pid
const OWNER   = `car-org-${PID}`
const LEAD    = `car-lead-${PID}`       // checkin_lead → checkin + walkin, NOT registrations
const MANAGER = `car-mgr-${PID}`        // manager → registrations (may grant complimentary)
const EV      = `car-live-${PID}`
const EVC     = `car-cancelled-${PID}`
const EVA     = `car-archived-${PID}`

const authState = vi.hoisted(() => ({ uid: null as string | null }))
vi.mock('@/lib/team/access', async (orig) => {
  const actual = await orig<typeof import('@/lib/team/access')>()
  return { ...actual, verifyCaller: async () => (authState.uid ? { uid: authState.uid, email: null } : null) }
})

/**
 * M1 — the race, made deterministic. The scan route reads the registration, runs its pre-checks, then asks
 * readiness whether the event is open, and only THEN opens the check-in transaction. When armed, this hook
 * commits a refund (or cancellation) to the registration at exactly that moment — what a refund landing
 * mid-scan looks like — and then answers truthfully.
 */
const race = vi.hoisted(() => ({ regId: null as string | null, patch: null as Record<string, unknown> | null }))
vi.mock('@/lib/checkin/readiness', async (orig) => {
  const actual = await orig<typeof import('@/lib/checkin/readiness')>()
  return {
    ...actual,
    isEventOpenForCheckin: async (slug: string) => {
      if (race.regId && race.patch) {
        const { adminDb } = await import('@/lib/firebase/admin')
        await adminDb.collection('registrations').doc(race.regId).update(race.patch)
        race.regId = null; race.patch = null
      }
      return actual.isEventOpenForCheckin(slug)
    },
  }
})
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))

describeEmu('RD-CHECKIN-AUDIT remediation · server', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let scanPOST:    (req: NextRequest) => Promise<Response>
  let walkinGET:   (req: NextRequest) => Promise<Response>
  let walkinPOST:  (req: NextRequest) => Promise<Response>
  let undoById:    (req: NextRequest, ctx: { params: Promise<{ registrationId: string }> }) => Promise<Response>
  let sessionPOST: (req: NextRequest) => Promise<Response>
  let exportGET:   (req: NextRequest, ctx: { params: Promise<{ eventId: string }> }) => Promise<Response>

  const regIds: string[] = []
  const docs: string[] = []           // other docs to delete (paths)
  let seq = 0

  const call = async (handler: (req: NextRequest) => Promise<Response>, url: string, method: 'GET' | 'POST', body?: unknown) => {
    const res = await handler(new NextRequest(`http://localhost${url}`, {
      method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }))
    return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null }
  }
  const as = (uid: string) => { authState.uid = uid }

  /** A fresh, eligible, not-checked-in registration on `ev`. */
  async function reg(ev: string, over: Record<string, unknown> = {}): Promise<{ id: string; ticket: string }> {
    const n = ++seq
    const id = `${ev}-r${n}`
    const ticket = `RD-CAR${PID}${String(n).padStart(3, '0')}`
    regIds.push(id)
    await adminDb.collection('registrations').doc(id).set({
      organizerUid: OWNER, eventSlug: ev, eventName: 'Remediation Event', status: 'confirmed', paymentStatus: 'paid',
      passId: 'p-free', passName: 'General', amount: 0,
      attendee: { name: `Person ${n}`, email: `car${n}.${PID}@test.local` },
      ticketCode: ticket, checkedIn: false, registeredAt: new Date(), ...over,
    })
    return { id, ticket }
  }
  const history = async (id: string) => (await adminDb.collection('registrations').doc(id)
    .collection('checkinHistory').get()).docs.map(d => d.data() as Record<string, unknown>)
  const audit = async (id: string) => (await adminDb.collection('registrations').doc(id)
    .collection('auditLog').get()).docs.map(d => d.data() as Record<string, unknown>)
  const attendance = async () => {
    const { getEventStats } = await import('@/lib/firebase/firestore/registrationCounters')
    return (await getEventStats(EV)).counter?.checkedInCount ?? 0
  }
  const regByEmail = async (email: string) => {
    const s = await adminDb.collection('registrations').where('organizerUid', '==', OWNER).where('attendee.email', '==', email).get()
    s.docs.forEach(d => { if (!regIds.includes(d.id)) regIds.push(d.id) })
    return s.docs
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('Refusing to run outside a demo- project.')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ POST: scanPOST } = await import('@/app/api/checkin/scan/route'))
    ;({ GET: walkinGET, POST: walkinPOST } = await import('@/app/api/checkin/walkin/route'))
    ;({ POST: undoById } = await import('@/app/api/organizer/registrations/[registrationId]/undo-checkin/route'))
    ;({ POST: sessionPOST } = await import('@/app/api/checkin/session/route'))
    ;({ GET: exportGET } = await import('@/app/api/organizer/events/[eventId]/registrations/export/route'))

    const passes = [
      { id: 'p-free', name: 'General', price: 0,   unlimited: true, quantity: null },
      { id: 'p-paid', name: 'VIP',     price: 500, unlimited: true, quantity: null },
    ]
    const event = (ev: string, lifecycle: Record<string, unknown>) => Promise.all([
      adminDb.doc(`users/${OWNER}/eventDrafts/${ev}`).set({
        status: 'published', eventDetails: { seo: { urlSlug: ev }, info: { name: `Event ${ev}` } },
        registrationForm: { fields: [], registrationRules: {} }, pricing: { passes },
      }),
      adminDb.doc(`events/${ev}`).set({
        uid: OWNER, ...lifecycle, eventDetails: { seo: { urlSlug: ev }, info: { name: `Event ${ev}` } },
        registrationForm: { fields: [], registrationRules: {} }, pricing: { passes },
      }),
      adminDb.doc(`identifierConfigs/${ev}`).set({ eventSlug: ev, enabled: false }),
    ])
    await Promise.all([
      event(EV,  { lifecycleStatus: 'published' }),
      event(EVC, { lifecycleStatus: 'cancelled' }),
      event(EVA, { lifecycleStatus: 'archived', archivedAt: new Date() }),
    ])
    for (const ev of [EV, EVC, EVA]) docs.push(`users/${OWNER}/eventDrafts/${ev}`, `events/${ev}`, `identifierConfigs/${ev}`)

    const member = (uid: string, role: string, perms: string[], eventIds: string[]) => {
      const id = `car-m-${uid}`
      docs.push(`teamMembers/${id}`)
      return adminDb.doc(`teamMembers/${id}`).set({
        organizerUid: OWNER, memberUid: uid, email: `${uid}@example.test`, role, permissions: perms, eventIds,
        status: 'active', invitedBy: OWNER, invitedAt: new Date(), acceptedAt: new Date(),
        createdAt: new Date(), updatedAt: new Date(), inviteToken: null,
      })
    }
    await Promise.all([
      member(LEAD, 'checkin_lead', ['checkin', 'walkin'], [EV]),
      member(MANAGER, 'manager', ['events', 'registrations', 'checkin', 'walkin', 'participants'], []),
      adminDb.doc(`staffAccounts/${LEAD}`).set({ displayName: 'Gate Lead Asha', organizerUid: OWNER }),
    ])
    docs.push(`staffAccounts/${LEAD}`)
  }, 120_000)

  afterAll(async () => {
    if (!adminDb) return
    for (const id of regIds) {
      for (const sub of ['checkinHistory', 'auditLog']) {
        const s = await adminDb.collection('registrations').doc(id).collection(sub).get().catch(() => null)
        if (s && !s.empty) { const b = adminDb.batch(); s.docs.forEach(d => b.delete(d.ref)); await b.commit() }
      }
      await adminDb.collection('registrations').doc(id).delete().catch(() => {})
    }
    for (const p of docs) await adminDb.doc(p).delete().catch(() => {})
    for (const ev of [EV, EVC, EVA]) {
      const shards = await adminDb.collection(`registrationCounters/${ev}/attendanceShards`).get().catch(() => null)
      if (shards && !shards.empty) { const b = adminDb.batch(); shards.docs.forEach(d => b.delete(d.ref)); await b.commit() }
      await adminDb.doc(`registrationCounters/${ev}`).delete().catch(() => {})
    }
    authState.uid = null
  })

  // ── M1 ─────────────────────────────────────────────────────────────────────────
  describe('M1 · eligibility is re-decided inside the transaction', () => {
    it('a REFUND committing during the scan is refused — nothing written, nothing counted', async () => {
      as(OWNER)
      const r = await reg(EV)
      const before = await attendance()
      race.regId = r.id; race.patch = { paymentStatus: 'refunded' }
      const res = await call(scanPOST, '/api/checkin/scan', 'POST', { ticketCode: r.ticket, source: 'qr', eventSlug: EV })
      expect(res.status).toBe(422)
      expect(res.body?.error).toBe('REGISTRATION_REFUNDED')
      expect((await adminDb.collection('registrations').doc(r.id).get()).data()?.checkedIn).toBe(false)
      expect(await history(r.id)).toEqual([])
      expect(await attendance()).toBe(before)
    })

    it('a CANCELLATION committing during the scan is refused the same way', async () => {
      as(OWNER)
      const r = await reg(EV)
      race.regId = r.id; race.patch = { status: 'cancelled' }
      const res = await call(scanPOST, '/api/checkin/scan', 'POST', { ticketCode: r.ticket, source: 'qr', eventSlug: EV })
      expect(res.status).toBe(422)
      expect(res.body?.error).toBe('REGISTRATION_CANCELLED')
      expect((await adminDb.collection('registrations').doc(r.id).get()).data()?.checkedIn).toBe(false)
    })

    it('unchanged: an eligible attendee is still admitted (the race hook disarmed)', async () => {
      as(OWNER)
      const r = await reg(EV)
      const res = await call(scanPOST, '/api/checkin/scan', 'POST', { ticketCode: r.ticket, source: 'qr', eventSlug: EV })
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    })
  })

  // ── M2 + H2 ────────────────────────────────────────────────────────────────────
  describe('M2 · offline scan time is evidence in history; checkedInAt is the server’s', () => {
    it('the replay records method "offline" and the device time; checkedInAt is the commit time', async () => {
      as(LEAD)
      const r = await reg(EV)
      const scannedAt = new Date(Date.now() - 20 * 60_000).toISOString()
      const t0 = Date.now()
      const res = await call(scanPOST, '/api/checkin/scan', 'POST',
        { ticketCode: r.ticket, source: 'offline-sync', eventSlug: EV, skipIdentifier: true, scannedAt })
      expect(res.status).toBe(200)
      const [h] = await history(r.id)
      expect(h).toMatchObject({ action: 'CHECK_IN', method: 'offline', deviceScannedAt: scannedAt, operatorUid: LEAD })
      const checkedInAt = ((await adminDb.collection('registrations').doc(r.id).get()).data()?.checkedInAt as { toMillis(): number }).toMillis()
      expect(checkedInAt).toBeGreaterThanOrEqual(t0 - 5_000)          // the server's time …
      expect(Math.abs(checkedInAt - Date.parse(scannedAt))).toBeGreaterThan(10 * 60_000)   // … not the device's
    })

    it('a device time the server cannot believe (the future) is dropped, the admission still recorded', async () => {
      as(LEAD)
      const r = await reg(EV)
      const res = await call(scanPOST, '/api/checkin/scan', 'POST', {
        ticketCode: r.ticket, source: 'offline-sync', eventSlug: EV, skipIdentifier: true,
        scannedAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
      })
      expect(res.status).toBe(200)
      const [h] = await history(r.id)
      expect(h.method).toBe('offline')
      expect(h.deviceScannedAt).toBeUndefined()
    })

    it('an online scan never carries a device time, even if the client sends one', async () => {
      as(OWNER)
      const r = await reg(EV)
      await call(scanPOST, '/api/checkin/scan', 'POST',
        { ticketCode: r.ticket, source: 'qr', eventSlug: EV, scannedAt: new Date().toISOString() })
      const [h] = await history(r.id)
      expect(h.deviceScannedAt).toBeUndefined()
    })
  })

  describe('H2 · a retried replay can never admit twice', () => {
    it('the same offline item replayed twice → one admission, one history entry, one counter step', async () => {
      as(LEAD)
      const r = await reg(EV)
      const before = await attendance()
      const body = { ticketCode: r.ticket, source: 'offline-sync', eventSlug: EV, skipIdentifier: true, scannedAt: new Date().toISOString() }
      const first  = await call(scanPOST, '/api/checkin/scan', 'POST', body)
      const second = await call(scanPOST, '/api/checkin/scan', 'POST', body)
      expect(first.body).toMatchObject({ success: true, alreadyCheckedIn: false })
      expect(second.body).toMatchObject({ success: true, alreadyCheckedIn: true })
      expect(await history(r.id)).toHaveLength(1)
      expect(await attendance()).toBe(before + 1)
    })
  })

  // ── M3 ─────────────────────────────────────────────────────────────────────────
  describe('M3 · walk-in payment against the pass and the caller', () => {
    const walkin = (body: Record<string, unknown>) => call(walkinPOST, '/api/checkin/walkin', 'POST', { slug: EV, ...body })
    const person = (tag: string) => ({ name: `Walk ${tag}`, email: `walk-${tag}.${PID}@test.local` })

    it('GET tells the panel who may offer Complimentary: not the gate lead; the manager and owner yes', async () => {
      as(LEAD);    expect((await call(walkinGET, `/api/checkin/walkin?slug=${EV}`, 'GET')).body?.canComplimentary).toBe(false)
      as(MANAGER); expect((await call(walkinGET, `/api/checkin/walkin?slug=${EV}`, 'GET')).body?.canComplimentary).toBe(true)
      as(OWNER);   expect((await call(walkinGET, `/api/checkin/walkin?slug=${EV}`, 'GET')).body?.canComplimentary).toBe(true)
    })

    it('free pass + Free → created, not_required', async () => {
      as(LEAD)
      const p = person('free-ok')
      const res = await walkin({ passId: 'p-free', paymentMode: 'free', ...p })
      expect(res.status).toBe(201)
      const [doc] = await regByEmail(p.email)
      expect(doc.data()).toMatchObject({ paymentStatus: 'not_required', amount: 0, checkedIn: true })
    })

    it('paid pass + Cash → paid at the pass price, with the payment details in the audit log', async () => {
      as(LEAD)
      const p = person('cash-ok')
      const res = await walkin({ passId: 'p-paid', paymentMode: 'cash', referenceNumber: 'RCPT-77', ...p })
      expect(res.status).toBe(201)
      const [doc] = await regByEmail(p.email)
      expect(doc.data()).toMatchObject({ paymentStatus: 'paid', amount: 50_000, paymentMethod: 'cash' })
      const [entry] = (await audit(doc.id)).filter(e => e.action === 'walkin_created')
      expect(entry).toMatchObject({
        actor: LEAD,
        details: { paymentMode: 'cash', amountPaise: 50_000, passPricePaise: 50_000, referenceNumber: 'RCPT-77', complimentary: false, reason: null },
      })
    })

    it('paid pass + Free → 400, nothing created', async () => {
      as(LEAD)
      const p = person('free-on-paid')
      const res = await walkin({ passId: 'p-paid', paymentMode: 'free', ...p })
      expect(res.status).toBe(400)
      expect(res.body?.reason).toBe('PAYMENT_MODE_NOT_ALLOWED')
      expect(await regByEmail(p.email)).toHaveLength(0)
    })

    it('a GATE LEAD sending Complimentary (manipulated client) → 403, nothing created', async () => {
      as(LEAD)
      const p = person('lead-comp')
      const res = await walkin({ passId: 'p-paid', paymentMode: 'complimentary', reason: 'my friend', ...p })
      expect(res.status).toBe(403)
      expect(res.body?.reason).toBe('COMPLIMENTARY_NOT_PERMITTED')
      expect(await regByEmail(p.email)).toHaveLength(0)
    })

    it('a manager without a reason → 400, nothing created', async () => {
      as(MANAGER)
      const p = person('mgr-noreason')
      const res = await walkin({ passId: 'p-paid', paymentMode: 'complimentary', ...p })
      expect(res.status).toBe(400)
      expect(res.body?.reason).toBe('REASON_REQUIRED')
      expect(await regByEmail(p.email)).toHaveLength(0)
    })

    it('a manager WITH a reason → created at ₹0, and the operator, reason and payment are on record', async () => {
      as(MANAGER)
      const p = person('mgr-comp')
      const res = await walkin({ passId: 'p-paid', paymentMode: 'complimentary', reason: 'Sponsor guest', ...p })
      expect(res.status).toBe(201)
      const [doc] = await regByEmail(p.email)
      expect(doc.data()).toMatchObject({ paymentStatus: 'not_required', amount: 0, paymentMethod: 'complimentary', checkedIn: true })
      const [entry] = (await audit(doc.id)).filter(e => e.action === 'walkin_created')
      expect(entry).toMatchObject({
        actor: MANAGER, workspaceUid: OWNER,
        details: { paymentMode: 'complimentary', amountPaise: 0, passPricePaise: 50_000, complimentary: true, reason: 'Sponsor guest' },
      })
      const [h] = await history(doc.id)
      expect(h).toMatchObject({ method: 'walkin', operatorUid: MANAGER, reason: 'Complimentary: Sponsor guest' })
    })

    it('Complimentary on a FREE pass is refused even for the owner (Free is the only mode there)', async () => {
      as(OWNER)
      const p = person('owner-comp-free')
      const res = await walkin({ passId: 'p-free', paymentMode: 'complimentary', reason: 'x y z', ...p })
      expect(res.status).toBe(400)
      expect(await regByEmail(p.email)).toHaveLength(0)
    })
  })

  // ── L1 + L3 ────────────────────────────────────────────────────────────────────
  describe('L1 / L3 · the id-based undo', () => {
    const undo = (id: string) => undoById(
      new NextRequest(`http://localhost/api/organizer/registrations/${id}/undo-checkin`, { method: 'POST' }),
      { params: Promise.resolve({ registrationId: id }) },
    )
    const checkedIn = { checkedIn: true, checkedInAt: new Date(), checkedInBy: OWNER, checkedInWorkspaceUid: OWNER, checkedInSource: 'qr' }

    it.each([['cancelled', EVC], ['archived', EVA]])('refuses on a %s event — the attendance stands', async (_l, ev) => {
      as(OWNER)
      const r = await reg(ev, checkedIn)
      const res = await undo(r.id)
      expect(res.status).toBe(422)
      expect((await res.json()).error).toBe('EVENT_NOT_ACCEPTING_CHECKINS')
      expect((await adminDb.collection('registrations').doc(r.id).get()).data()?.checkedIn).toBe(true)
    })

    it('on a live event it undoes — and clears checkedInWorkspaceUid with the other check-in fields', async () => {
      as(OWNER)
      const r = await reg(EV)
      await call(scanPOST, '/api/checkin/scan', 'POST', { ticketCode: r.ticket, source: 'qr', eventSlug: EV })
      expect((await adminDb.collection('registrations').doc(r.id).get()).data()?.checkedInWorkspaceUid).toBe(OWNER)
      const res = await undo(r.id)
      expect(res.status).toBe(200)
      const after = (await adminDb.collection('registrations').doc(r.id).get()).data()!
      expect(after.checkedIn).toBe(false)
      for (const f of ['checkedInAt', 'checkedInBy', 'checkedInSource', 'checkedInWorkspaceUid']) expect(after[f], f).toBeUndefined()
    })
  })

  // ── L2 ─────────────────────────────────────────────────────────────────────────
  describe('L2 · a lower-case ticket code', () => {
    it('finds its ticket at session check-in', async () => {
      as(OWNER)
      const r = await reg(EV, { checkedIn: true, checkedInAt: new Date(), checkedInBy: OWNER })
      const sessionId = `car-sess-${PID}`
      docs.push(`eventSessions/${sessionId}`, `sessionCheckIns/${sessionId}__${r.id}`)
      await adminDb.doc(`eventSessions/${sessionId}`).set({
        sessionId, organizerUid: OWNER, eventSlug: EV, title: 'Keynote', status: 'scheduled', checkedInCount: 0,
      })
      const res = await call(sessionPOST, '/api/checkin/session', 'POST', { sessionId, ticketCode: `  ${r.ticket.toLowerCase()} ` })
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    })

    it('the scan route already normalised it (unchanged)', async () => {
      as(OWNER)
      const r = await reg(EV)
      const res = await call(scanPOST, '/api/checkin/scan', 'POST', { ticketCode: r.ticket.toLowerCase(), source: 'manual', eventSlug: EV })
      expect(res.body).toMatchObject({ success: true, alreadyCheckedIn: false })
    })
  })

  // ── L4 ─────────────────────────────────────────────────────────────────────────
  describe('L4 · the registrations export names the operator', () => {
    it('"Checked-in By" carries the operator’s name, never the raw uid', async () => {
      as(LEAD)
      const r = await reg(EV)
      await call(scanPOST, '/api/checkin/scan', 'POST', { ticketCode: r.ticket, source: 'qr', eventSlug: EV })
      as(OWNER)
      const res = await exportGET(
        new NextRequest(`http://localhost/api/organizer/events/${EV}/registrations/export?format=csv&checkin=yes`, { method: 'GET' }),
        { params: Promise.resolve({ eventId: EV }) },
      )
      expect(res.status).toBe(200)
      const csv = await res.text()
      const line = csv.split(/\r?\n/).find(l => l.includes(r.ticket))!
      expect(line).toContain('Gate Lead Asha')
      expect(line).not.toContain(LEAD)
    })
  })
})
