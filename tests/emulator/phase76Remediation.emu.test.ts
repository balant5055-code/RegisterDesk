// Phase 7.6 — closing the policy decisions and M-8, on REAL Firestore (private emulator):
//   L-2  the organizer refund-window PUT requires `wallet` (owner + finance); admin / manager / gate roles are refused
//        and change nothing; reading stays on `events` and says whether the caller may edit
//   M-8  canonical phone identity end to end (spaced storage found, countries never merged, families, invalid input,
//        a 30-value `in` query), the adaptive event cap from config + registration count, and the off-Vercel IP rule
// Workspace roles are injected at authorizeEvent (the real ROLE_PERMISSIONS decide); the in-process limiter is off
// (many serverless instances), so every limit seen here is the SHARED one.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `p76${process.pid}`

const h = vi.hoisted(() => ({ role: 'owner' as string, workspaceUid: '' }))
vi.mock('@/lib/team/workspace', async orig => {
  const real = await orig<typeof import('@/lib/team/workspace')>()
  const { ROLE_PERMISSIONS } = await import('@/lib/team/types')
  return {
    ...real,
    // the REAL permission matrix decides; only the caller's identity is injected
    authorizeEvent: async (_req: Request, permission: string) => {
      const perms = ROLE_PERMISSIONS[h.role as keyof typeof ROLE_PERMISSIONS] ?? []
      if (!(perms as string[]).includes(permission)) return { ok: false, status: 403, error: 'You do not have permission to do this.' }
      return { ok: true, status: 200, error: '', callerUid: `${h.workspaceUid}-${h.role}`, workspaceUid: h.workspaceUid, role: h.role, permissions: perms, isOwner: h.role === 'owner', eventIds: [], isStaffCredential: false }
    },
  }
})
vi.mock('@/lib/rateLimit/policies', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit/policies')>()),
  checkPolicy: () => ({ limited: false, retryAfter: 1 }),
}))

type Json = Record<string, unknown>

describeEmu('Phase 7.6 · L-2 / M-8 (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  const U = `${P}-org`, EV = `${P}-draft`, SLUG = `${P}-event`
  const regIds: string[] = []

  const window = async (method: 'GET' | 'PUT', role: string, body?: Json) => {
    h.role = role; h.workspaceUid = U
    const m = await import('@/app/api/organizer/events/[eventId]/refund-window/route')
    const res = await m[method](new NextRequest(`http://localhost/api/organizer/events/${EV}/refund-window`, {
      method, headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    }), { params: Promise.resolve({ eventId: EV }) })
    return { status: res.status, body: await res.json() as Json }
  }
  const draftHours = async () => (await db.doc(`users/${U}/eventDrafts/${EV}`).get()).get('refundRequestWindow.hours')
  const audits = async () => (await db.collection('teamAuditLogs').where('organizerUid', '==', U).get()).docs.map(d => d.data())

  async function lookup(body: Json, headers: Record<string, string> = {}, slug = SLUG) {
    const { POST } = await import('@/app/api/events/[slug]/tickets/lookup/route')
    const res = await POST(new NextRequest(`http://x/api/events/${slug}/tickets/lookup`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    }), { params: Promise.resolve({ slug }) })
    return { status: res.status, body: await res.json() as Json }
  }
  async function seedReg(id: string, phone: string, code: string, slug = SLUG) {
    await db.doc(`registrations/${id}`).set({ eventSlug: slug, eventName: 'P76 Run', passName: '5K', status: 'confirmed', paymentStatus: 'not_required',
      ticketCode: code, attendee: { name: `Runner ${id}`, phone, email: `${id}@rd.test` }, registeredAt: new Date() })
    regIds.push(id)
  }
  async function clearLookupCounters() {
    const s = await db.collection('rateLimits').where('scope', 'in', ['ticket-lookup-ip-minute', 'ticket-lookup-ip-hour', 'ticket-lookup-phone-hour', 'ticket-lookup-ticket-hour', 'ticket-lookup-event-phone-hour']).get()
    for (const d of s.docs) await d.ref.delete()
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    // a never-published draft (its window is the organizer's choice until the first closure)
    await db.doc(`users/${U}/eventDrafts/${EV}`).set({ eventDetails: { info: { name: 'P76 draft' } }, status: 'draft', updatedAt: new Date() })
  }, T)
  afterAll(async () => {
    await db.recursiveDelete(db.doc(`users/${U}/eventDrafts/${EV}`)).catch(() => null)
    for (const d of (await db.collection('teamAuditLogs').where('organizerUid', '==', U).get()).docs) await d.ref.delete()
    for (const id of regIds) await db.doc(`registrations/${id}`).delete().catch(() => null)
    for (const s of [SLUG, `${P}-big`, `${P}-huge`]) await db.doc(`registrationCounters/${s}`).delete().catch(() => null)
    await clearLookupCounters()
    vi.unstubAllEnvs()
  }, T)

  // ═══ L-2 ═══════════════════════════════════════════════════════════════════════════════════════════════════

  it('L-2 · owner and finance (`wallet`) change the window; each change is audited with the actor', async () => {
    expect((await window('PUT', 'owner', { hours: 72 })).status).toBe(200)
    expect(await draftHours()).toBe(72)
    const fin = await window('PUT', 'finance', { hours: 48 })
    expect(fin.status).toBe(200)
    expect(fin.body).toMatchObject({ hours: 48, canEdit: true })
    expect(await draftHours()).toBe(48)
    const rows = await audits()
    expect(rows.map(r => [r.action, r.actorUid, (r.metadata as Json).hours])).toEqual(expect.arrayContaining([
      ['event.refund_window_set', `${U}-owner`, 72], ['event.refund_window_set', `${U}-finance`, 48],
    ]))
  }, T)

  it('L-2 · admin, manager and gate roles are REFUSED (403) and nothing changes; validation still applies to editors', async () => {
    const before = (await audits()).length
    for (const role of ['admin', 'manager', 'checkin_staff', 'checkin_lead']) {
      const r = await window('PUT', role, { hours: 1 })
      expect(r.status, role).toBe(403)
    }
    expect(await draftHours()).toBe(48)
    expect((await audits()).length).toBe(before)
    expect((await window('PUT', 'finance', { hours: 0 })).status).toBe(400)              // limits unchanged
    expect((await window('PUT', 'finance', { hours: 721 })).status).toBe(400)
  }, T)

  it('L-2 · reading stays on `events`: admin / manager read it with canEdit=false; owner true; finance (no `events`) cannot read', async () => {
    for (const role of ['admin', 'manager']) {
      const r = await window('GET', role)
      expect(r.status, role).toBe(200)
      expect(r.body, role).toMatchObject({ hours: 48, canEdit: false })
    }
    expect((await window('GET', 'owner')).body).toMatchObject({ canEdit: true })
    expect((await window('GET', 'finance')).status).toBe(403)
  }, T)

  // ═══ M-8 · phone identity ══════════════════════════════════════════════════════════════════════════════════

  it('M-8 · a number stored WITH spaces is found by every spelling (a 30-value `in` query runs on Firestore)', async () => {
    await clearLookupCounters()
    await seedReg(`${P}-spaced`, '+91 90000 00012', 'RD-P76SPC01')
    for (const typed of ['9000000012', '+919000000012', '09000000012', '+91 90000 00012']) {
      const r = await lookup({ mobile: typed })
      expect(r.status, typed).toBe(200)
      expect((r.body.tickets as Json[]).map(t => t.ticketCode), typed).toEqual(['RD-P76SPC01'])
    }
  }, T)

  it('M-8 · countries are never merged; a family number returns every registration; invalid input is a uniform miss', async () => {
    await clearLookupCounters()
    await seedReg(`${P}-us`, '+1 650 555 1234', 'RD-P76USA01')
    expect((await lookup({ mobile: '6505551234' })).status).toBe(404)                     // → +91 6505551234: another person
    expect((await lookup({ mobile: '+16505551234' })).status).toBe(200)
    await seedReg(`${P}-fam1`, '9000000013', 'RD-P76FAM01')
    await seedReg(`${P}-fam2`, '+91 90000 00013', 'RD-P76FAM02')                          // same person's number, other format
    const fam = await lookup({ mobile: '+919000000013' })
    expect((fam.body.tickets as Json[]).map(t => t.ticketCode).sort()).toEqual(['RD-P76FAM01', 'RD-P76FAM02'])
    for (const bad of ['12345', 'not-a-phone', '+91 123']) {
      const r = await lookup({ mobile: bad })
      expect([r.status, r.body.found], bad).toEqual([404, false])
    }
  }, T)

  it('M-8 · the per-number counter is shared by every spelling (5 / hour), and a US number has its own', async () => {
    await clearLookupCounters()
    await seedReg(`${P}-ctr`, '9000000014', 'RD-P76CTR01')
    const st: number[] = []
    for (const s of ['9000000014', '+91 90000 00014', '+919000000014', '09000000014', '919000000014', '9000000014']) st.push((await lookup({ mobile: s })).status)
    expect(st).toEqual([200, 200, 200, 200, 200, 429])
    expect((await lookup({ mobile: '+1 900 000 0014' })).status).toBe(404)                // different identity, not limited
  }, T)

  // ═══ M-8 · adaptive event cap ══════════════════════════════════════════════════════════════════════════════

  it('M-8 · the event cap adapts to the event size from config + registrations, within the 5,000 ceiling', async () => {
    const { resolveEventPhoneCap } = await import('@/lib/tickets/lookupRateLimit')
    expect(await resolveEventPhoneCap(`${P}-none`)).toBe(300)                              // no counter: the base
    await db.doc(`registrationCounters/${P}-big`).set({ eventSlug: `${P}-big`, totalCount: 20_000 })
    expect(await resolveEventPhoneCap(`${P}-big`)).toBe(2_000)                             // 0.1 × 20,000
    await db.doc(`registrationCounters/${P}-huge`).set({ eventSlug: `${P}-huge`, totalCount: 900_000 })
    expect(await resolveEventPhoneCap(`${P}-huge`)).toBe(5_000)                            // hard ceiling
  }, T)

  // ═══ M-8 · IP trust ════════════════════════════════════════════════════════════════════════════════════════

  it('M-8 · off Vercel, forged forwarding headers are ignored: no per-client counters are written; per-number limits still hold', async () => {
    await clearLookupCounters()
    vi.stubEnv('VERCEL', '')
    vi.stubEnv('TRUSTED_CLIENT_IP_HEADER', '')
    await seedReg(`${P}-off`, '9000000015', 'RD-P76OFF01')
    const st: number[] = []
    for (let i = 0; i < 6; i++) st.push((await lookup({ mobile: '9000000015' }, { 'x-forwarded-for': `203.0.113.${i}`, 'x-vercel-forwarded-for': `198.51.100.${i}`, 'x-real-ip': `192.0.2.${i}` })).status)
    expect(st).toEqual([200, 200, 200, 200, 200, 429])                                    // the per-number layer, IP-free
    const ipDocs = await db.collection('rateLimits').where('scope', 'in', ['ticket-lookup-ip-minute', 'ticket-lookup-ip-hour']).get()
    expect(ipDocs.size).toBe(0)
    vi.unstubAllEnvs()
  }, T)

  it('M-8 · on Vercel, the platform header keys the per-client layer (a forged x-forwarded-for cannot reset it)', async () => {
    await clearLookupCounters()
    vi.stubEnv('VERCEL', '1')
    const st: number[] = []
    for (let i = 0; i < 11; i++) st.push((await lookup({ ticketId: `RD-NOPE${String(i).padStart(4, '0')}` }, { 'x-vercel-forwarded-for': '10.9.9.9', 'x-forwarded-for': `203.0.113.${i}` })).status)
    expect(st.slice(0, 10).every(s => s === 404)).toBe(true)
    expect(st[10]).toBe(429)
    vi.unstubAllEnvs()
  }, T)
})
