// Phase 7.5 — remaining audit findings on REAL Firestore (private emulator):
//   L-4  legacy / unknown notification categories never 500 the feed, the unread count or mark-all-read
//   L-5  mark-all-read: tenant + permission scoped, mixed categories, past the first page, continuation
//   M-8  public ticket lookup: the SHARED limiter (one counter across "instances"), IP-independent per-phone and
//        per-event layers, concurrency, privacy of the stored counters, legitimate access unaffected
// The workspace caller is injected (role → the real ROLE_PERMISSIONS) as in notificationCenter61.emu. For M-8 the
// in-process limiter is turned OFF — exactly the situation of many serverless instances, each with an empty Map.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `p75${process.pid}`

const h = vi.hoisted(() => ({ caller: null as null | { workspaceUid: string; role: string } }))
vi.mock('@/lib/team/workspace', async orig => {
  const real = await orig<typeof import('@/lib/team/workspace')>()
  const { ROLE_PERMISSIONS } = await import('@/lib/team/types')
  return {
    ...real,
    authorizeAnyWorkspace: async (req: Request) => {
      if (!h.caller) return real.authorizeAnyWorkspace(req)
      const role = h.caller.role as keyof typeof ROLE_PERMISSIONS
      return { ok: true, status: 200, error: '', callerUid: `${h.caller.workspaceUid}-${role}`, workspaceUid: h.caller.workspaceUid, role, permissions: ROLE_PERMISSIONS[role], isOwner: role === 'owner', eventIds: [], isStaffCredential: false }
    },
  }
})
// M-8 — every request lands on a "fresh instance": the in-process limiter never refuses
vi.mock('@/lib/rateLimit/policies', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit/policies')>()),
  checkPolicy: () => ({ limited: false, retryAfter: 1 }),
}))

type Feed = { notifications: Array<{ id: string; category: string }>; unreadCount: number; nextCursor: string | null }

describeEmu('Phase 7.5 · L-4 / L-5 / M-8 (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  const A = `${P}-orgA`, B = `${P}-orgB`
  const SLUG = `${P}-event`, OTHER = `${P}-other`
  const regIds: string[] = []

  const as = (workspaceUid: string | null, role = 'owner') => { h.caller = workspaceUid ? { workspaceUid, role } : null }
  const col = (uid: string) => db.collection(`users/${uid}/notifications`)
  async function feed(qs = ''): Promise<{ status: number; body: Feed }> {
    const { GET } = await import('@/app/api/organizer/notifications/route')
    const res = await GET(new NextRequest(`http://x/api/organizer/notifications${qs}`))
    return { status: res.status, body: await res.json() as Feed }
  }
  async function markAll(after?: string) {
    const { POST } = await import('@/app/api/organizer/notifications/read-all/route')
    const res = await POST(new NextRequest(`http://x/api/organizer/notifications/read-all${after ? `?after=${encodeURIComponent(after)}` : ''}`, { method: 'POST' }))
    return { status: res.status, body: await res.json() as { updated?: number; complete?: boolean; next?: string } }
  }
  async function clear(uid: string) {
    for (;;) { const s = await col(uid).limit(450).get(); if (s.empty) break; const w = db.batch(); s.docs.forEach(d => w.delete(d.ref)); await w.commit() }
  }
  async function seed(uid: string, rows: Array<{ id: string; category: unknown; read?: boolean; ageMin?: number }>) {
    const now = Date.now()
    for (let i = 0; i < rows.length; i += 450) {
      const w = db.batch()
      for (const r of rows.slice(i, i + 450)) {
        const t = FS.Timestamp.fromMillis(now - (r.ageMin ?? 1) * 60_000)
        const doc: Record<string, unknown> = { type: 'T', title: `t ${r.id}`, body: `b ${r.id}`, severity: 'info', actionRequired: false, link: null, eventId: null, eventName: null, read: r.read ?? false, createdAt: t, updatedAt: t }
        if (r.category !== undefined) doc.category = r.category
        w.set(col(uid).doc(r.id), doc)
      }
      await w.commit()
    }
  }
  const unreadIds = async (uid: string) => (await col(uid).where('read', '==', false).get()).docs.map(d => d.id).sort()

  // ─── M-8 helpers ───
  async function lookup(body: unknown, ip: string, extraHeaders: Record<string, string> = {}, slug = SLUG) {
    const { POST } = await import('@/app/api/events/[slug]/tickets/lookup/route')
    const res = await POST(new NextRequest(`http://x/api/events/${slug}/tickets/lookup`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-vercel-forwarded-for': ip, ...extraHeaders }, body: JSON.stringify(body),
    }), { params: Promise.resolve({ slug }) })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  async function seedReg(id: string, phone: string, code: string, slug = SLUG) {
    await db.doc(`registrations/${id}`).set({ eventSlug: slug, eventName: 'P75 Run', passName: '5K', status: 'confirmed', paymentStatus: 'not_required',
      ticketCode: code, attendee: { name: `Runner ${id}`, phone, email: `${id}@rd.test` }, registeredAt: new Date() })
    regIds.push(id)
  }
  async function clearLookupCounters() {
    const s = await db.collection('rateLimits').where('scope', 'in', ['ticket-lookup-ip-minute', 'ticket-lookup-ip-hour', 'ticket-lookup-phone-hour', 'ticket-lookup-ticket-hour', 'ticket-lookup-event-phone-hour']).get()
    for (const d of s.docs) await d.ref.delete()
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    // Phase 7.6 — the per-client layers trust x-vercel-forwarded-for only on a Vercel deployment
    vi.stubEnv('VERCEL', '1')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
  }, T)
  beforeEach(async () => { h.caller = null }, T)
  afterAll(async () => {
    for (const u of [A, B]) await clear(u)
    for (const id of regIds) await db.doc(`registrations/${id}`).delete().catch(() => null)
    await clearLookupCounters()
  }, T)

  // ═══ L-4 ═══════════════════════════════════════════════════════════════════════════════════════════════════

  it('L-4 · legacy / unknown / missing categories: feed + unread count + mark-all answer 200, those documents are never shown or touched', async () => {
    await clear(A)
    await seed(A, [
      { id: 'legacy-1', category: 'legacy_kind' }, { id: 'legacy-2', category: 42 }, { id: 'legacy-3', category: undefined },
      { id: 'proto', category: '__proto__' }, { id: 'reg-1', category: 'registration' }, { id: 'pay-1', category: 'payment' },
    ])
    for (const role of ['owner', 'manager', 'finance']) {
      as(A, role)
      const f = await feed('?limit=100')
      expect(f.status, role).toBe(200)
      expect(f.body.notifications.map(n => n.id).filter(id => /legacy|proto/.test(id)), role).toEqual([])
    }
    as(A, 'owner')
    expect((await feed()).body.unreadCount).toBe(2)                                    // reg-1 + pay-1 only
    const m = await markAll()
    expect(m).toEqual({ status: 200, body: { success: true, updated: 2, complete: true } })
    expect(await unreadIds(A)).toEqual(['legacy-1', 'legacy-2', 'legacy-3', 'proto'])  // unknown ones untouched
  }, T)

  it('L-4 · the category filter: malformed → controlled 400; well-formed unknown / forbidden → empty 200 (NC-4)', async () => {
    as(A, 'manager')
    for (const bad of ['Payment', 'pay-ment', '%27%3B', 'x'.repeat(40)]) {
      const r = await feed(`?category=${bad}`)
      expect(r.status, bad).toBe(400)
      expect(r.body).toMatchObject({ code: 'INVALID_CATEGORY' })
    }
    for (const empty of ['nonsense', 'payment', 'wallet']) {
      const r = await feed(`?category=${empty}`)
      expect([r.status, r.body.notifications], empty).toEqual([200, []])
    }
  }, T)

  // ═══ L-5 ═══════════════════════════════════════════════════════════════════════════════════════════════════

  it('L-5 · a limited role clears ITS items even behind 450 unread items it may not see (mixed categories)', async () => {
    await clear(A)
    await seed(A, [
      ...Array.from({ length: 450 }, (_, i) => ({ id: `a-pay-${String(i).padStart(4, '0')}`, category: 'payment' })),   // sorts FIRST
      ...Array.from({ length: 12 }, (_, i) => ({ id: `z-reg-${i}`, category: 'registration' })),
      { id: 'z-wal-1', category: 'wallet' }, { id: 'z-sys-1', category: 'system' },
    ])
    as(A, 'manager')
    const m = await markAll()
    expect(m.body).toMatchObject({ updated: 13, complete: true })                     // 12 registration + 1 system
    const left = await unreadIds(A)
    expect(left.filter(id => id.startsWith('a-pay'))).toHaveLength(450)              // payments untouched (needs `transactions`)
    expect(left).toContain('z-wal-1')                                                 // wallet untouched (needs `wallet`)
    expect(left.some(id => /z-reg|z-sys/.test(id))).toBe(false)
    as(A, 'finance')                                                                  // finance now clears payments + wallet
    expect((await markAll()).body).toMatchObject({ updated: 451, complete: true })
    expect(await unreadIds(A)).toEqual([])
  }, T)

  it('L-5 · bounded per call with continuation: 4,100 invisible items, then the caller\'s own — progress every call', async () => {
    await clear(A)
    await seed(A, [
      ...Array.from({ length: 4100 }, (_, i) => ({ id: `a-${String(i).padStart(5, '0')}`, category: 'payment' })),
      ...Array.from({ length: 5 }, (_, i) => ({ id: `z-${i}`, category: 'registration' })),
    ])
    as(A, 'manager')
    const first = await markAll()
    expect(first.body).toMatchObject({ updated: 0, complete: false })
    expect(typeof first.body.next).toBe('string')
    const second = await markAll(first.body.next)
    expect(second.body).toMatchObject({ updated: 5, complete: true })
    expect((await unreadIds(A)).filter(id => id.startsWith('z-'))).toEqual([])
    // a malformed / foreign continuation is ignored (restarts from the top of THIS inbox), never an error
    expect((await markAll('../../users/x')).status).toBe(200)
    await clear(A)
  }, T)

  it('L-5 · unauthorized callers are refused before anything is read or written; another workspace is never touched', async () => {
    await clear(A); await clear(B)
    await seed(A, [{ id: 'a-reg', category: 'registration' }])
    await seed(B, [{ id: 'b-reg', category: 'registration' }])
    as(null)
    expect((await markAll()).status).toBe(401)
    expect(await unreadIds(A)).toEqual(['a-reg'])
    as(B, 'owner')
    expect((await markAll('a-reg')).body).toMatchObject({ updated: 1 })                // B's own only, whatever `after` says
    expect(await unreadIds(A)).toEqual(['a-reg'])
    expect(await unreadIds(B)).toEqual([])
  }, T)

  // ═══ M-8 ═══════════════════════════════════════════════════════════════════════════════════════════════════

  it('M-8 · legitimate lookups work; one client gets 10 per minute across ALL instances, then the uniform 429', async () => {
    await clearLookupCounters()
    await seedReg(`${P}-r1`, '9000000001', 'RD-PSEVN001')
    const ok = await lookup({ ticketId: 'RD-PSEVN001' }, '10.0.0.1')
    expect(ok.status).toBe(200)
    expect((ok.body.tickets as unknown[]).length).toBe(1)
    const statuses: number[] = []
    for (let i = 0; i < 10; i++) statuses.push((await lookup({ ticketId: `RD-NOPE${String(i).padStart(4, '0')}` }, '10.0.0.1')).status)
    expect(statuses.slice(0, 9).every(s => s === 404)).toBe(true)                     // 9 more misses (10 total)
    expect(statuses[9]).toBe(429)                                                     // the 11th, on a "fresh instance"
    // a forged x-forwarded-for does not escape the platform-keyed counter
    expect((await lookup({ ticketId: 'RD-PSEVN001' }, '10.0.0.1', { 'x-forwarded-for': '203.0.113.9' })).status).toBe(429)
    // another client is unaffected
    expect((await lookup({ ticketId: 'RD-PSEVN001' }, '10.0.0.2')).status).toBe(200)
  }, T)

  it('M-8 · DISTRIBUTED: rotating IPs cannot hammer one number — 5 per hour per (event, phone), any spelling', async () => {
    await clearLookupCounters()
    await seedReg(`${P}-r2`, '9000000002', 'RD-PSEVN002')                         // stored national: every spelling finds it
    const spellings = ['9000000002', '+919000000002', '09000000002', '+91 90000 00002', '91-9000-000-002']
    const st: number[] = []
    for (let i = 0; i < 6; i++) st.push((await lookup({ mobile: spellings[i % spellings.length] }, `10.1.0.${i + 1}`)).status)
    expect(st.slice(0, 5)).toEqual([200, 200, 200, 200, 200])
    expect(st[5]).toBe(429)
    // the same number at ANOTHER event has its own counter; the code holder is unaffected
    await seedReg(`${P}-r3`, '9000000002', 'RD-PSEVN003', OTHER)
    expect((await lookup({ mobile: '9000000002' }, '10.1.0.99', {}, OTHER)).status).toBe(200)
    expect((await lookup({ ticketId: 'RD-PSEVN002' }, '10.1.0.98')).status).toBe(200)
  }, T)

  it('M-8 · DISTRIBUTED sweep of one event: the event-wide phone-only cap stops it; ticket-code holders still get through', async () => {
    await clearLookupCounters()
    const { consumeTargetLookupLimits, TICKET_LOOKUP_LIMITS } = await import('@/lib/tickets/lookupRateLimit')
    const low = { ...TICKET_LOOKUP_LIMITS, eventPhoneHour: { ...TICKET_LOOKUP_LIMITS.eventPhoneHour, limit: 3 } }  // the 300 cap, scaled down
    const res: boolean[] = []
    for (let i = 0; i < 5; i++) res.push((await consumeTargetLookupLimits({ slug: `${P}-sweep`, ticketId: '', mobile: `90000100${String(i).padStart(2, '0')}` }, low)).allowed)
    expect(res).toEqual([true, true, true, false, false])
    expect((await consumeTargetLookupLimits({ slug: `${P}-sweep`, ticketId: 'RD-ABCD1234', mobile: '' }, low)).allowed).toBe(true)
  }, T)

  it('M-8 · concurrency: 15 simultaneous lookups from one client → exactly 10 counted through', async () => {
    await clearLookupCounters()
    const all = await Promise.all(Array.from({ length: 15 }, (_, i) => lookup({ ticketId: `RD-CONC${String(i).padStart(4, '0')}` }, '10.2.0.1')))
    expect(all.filter(r => r.status === 429)).toHaveLength(5)
    expect(all.filter(r => r.status === 404)).toHaveLength(10)
  }, T)

  it('M-8 · privacy: a refusal looks the same for a real and an unknown number; counters store no IP, phone or code', async () => {
    await clearLookupCounters()
    await seedReg(`${P}-r4`, '9000000004', 'RD-PSEVN004')
    for (let i = 0; i < 5; i++) await lookup({ mobile: '9000000004' }, `10.3.0.${i}`)
    for (let i = 0; i < 5; i++) await lookup({ mobile: '9000009999' }, `10.3.1.${i}`)
    const real = await lookup({ mobile: '9000000004' }, '10.3.0.50')
    const fake = await lookup({ mobile: '9000009999' }, '10.3.1.50')
    expect(real).toEqual(fake)
    expect(real.status).toBe(429)
    const docs = (await db.collection('rateLimits').where('scope', '>=', 'ticket-lookup').where('scope', '<', 'ticket-lookuq').get()).docs
    expect(docs.length).toBeGreaterThan(0)
    const dump = JSON.stringify(docs.map(d => ({ id: d.id, ...d.data() })))
    for (const secret of ['9000000004', '9000009999', '10.3.0', 'RD-PSEVN004', SLUG]) expect(dump).not.toContain(secret)
  }, T)
})
