// Batch 6.1 — Organizer Notification Center on REAL Firestore (private emulator): the three routes as shipped, the
// writer's atomic dedupe, tenant isolation and the payment permission matrix. Workspace authorization is the real
// function unless a test names a caller (role → the real ROLE_PERMISSIONS); nothing is sent anywhere.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `nc61${process.pid}`

const h = vi.hoisted(() => ({ caller: null as null | { workspaceUid: string; role: string } }))
vi.mock('@/lib/team/workspace', async orig => {
  const real = await orig<typeof import('@/lib/team/workspace')>()
  const { ROLE_PERMISSIONS } = await import('@/lib/team/types')
  return {
    ...real,
    authorizeAnyWorkspace: async (req: Request) => {
      if (!h.caller) return real.authorizeAnyWorkspace(req)                   // no caller ⇒ the real check (401 without a token)
      const role = h.caller.role as keyof typeof ROLE_PERMISSIONS
      return { ok: true, status: 200, error: '', callerUid: `${h.caller.workspaceUid}-${role}`, workspaceUid: h.caller.workspaceUid, role, permissions: ROLE_PERMISSIONS[role], isOwner: role === 'owner', eventIds: [], isStaffCredential: false }
    },
  }
})

describeEmu('Batch 6.1 · Notification Center routes (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  const A = `${P}-orgA`, B = `${P}-orgB`
  type Feed = { notifications: Array<{ id: string; category: string; title: string; body: string; read: boolean }>; nextCursor: string | null; unreadCount: number; visibleCategories?: string[]; scanLimited?: boolean }

  const as = (workspaceUid: string | null, role = 'owner') => { h.caller = workspaceUid ? { workspaceUid, role } : null }
  async function feed(qs = ''): Promise<{ status: number; body: Feed }> {
    const { GET } = await import('@/app/api/organizer/notifications/route')
    const res = await GET(new NextRequest(`http://x/api/organizer/notifications${qs}`))
    return { status: res.status, body: await res.json() as Feed }
  }
  async function markOne(id: string) {
    const { POST } = await import('@/app/api/organizer/notifications/[id]/read/route')
    return (await POST(new NextRequest(`http://x/api/organizer/notifications/x/read`, { method: 'POST' }), { params: Promise.resolve({ id }) })).status
  }
  async function markAll() {
    const { POST } = await import('@/app/api/organizer/notifications/read-all/route')
    const res = await POST(new NextRequest('http://x/api/organizer/notifications/read-all', { method: 'POST' }))
    return { status: res.status, body: await res.json() as { updated?: number } }
  }
  const col = (uid: string) => db.collection(`users/${uid}/notifications`)
  const isRead = async (uid: string, id: string) => (await col(uid).doc(id).get()).get('read')
  async function seed(uid: string, rows: Array<{ id: string; category: string; read?: boolean; title?: string; body?: string; ageMin: number; link?: string | null; eventId?: string | null }>) {
    const now = Date.now()
    for (let i = 0; i < rows.length; i += 400) {
      const w = db.batch()
      for (const r of rows.slice(i, i + 400)) {
        w.set(col(uid).doc(r.id), {
          category: r.category, type: 'T', title: r.title ?? `${r.category} ${r.id}`, body: r.body ?? `body ${r.id}`, severity: 'info',
          actionRequired: false, link: r.link ?? null, eventId: r.eventId ?? null, eventName: null, read: r.read ?? false,
          createdAt: FS.Timestamp.fromMillis(now - r.ageMin * 60_000), updatedAt: FS.Timestamp.fromMillis(now - r.ageMin * 60_000),
        })
      }
      await w.commit()
    }
  }
  async function reseedA() {
    const snap = await col(A).get(); for (const d of snap.docs) await d.ref.delete()
    await seed(A, [
      // 6.1.1 — pay-1 has the shape the production producer writes (no eventId → the workspace Registrations page);
      // pay-2 names an event (→ that event's Registrations tab)
      { id: 'pay-1', category: 'payment', body: '₹1,250.00 from Demo Runner 1 for “QA Run”.', title: 'Payment received', ageMin: 1, link: '/dashboard/registrations' },
      { id: 'pay-2', category: 'payment', body: '₹990.00 from Demo Runner 2 for “QA Run”.', title: 'Payment received', ageMin: 2, read: true, link: '/dashboard/events/evd-qa-1?tab=registrations', eventId: 'evd-qa-1' },
      { id: 'wal-1', category: 'wallet', body: '₹500.00 added.', ageMin: 3 },
      { id: 'set-1', category: 'settlement', body: 'Your payout of ₹2,000.00 was approved.', ageMin: 4 },
      { id: 'reg-1', category: 'registration', ageMin: 5 },
      { id: 'apr-1', category: 'approval', ageMin: 6 },
      { id: 'sys-1', category: 'system', ageMin: 7 },
    ])
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
  }, T)
  beforeEach(async () => { h.caller = null; await reseedA() }, T)
  afterAll(async () => { for (const u of [A, B]) { const s = await col(u).get(); for (const d of s.docs) await d.ref.delete() } }, T)

  it('authentication: every route answers 401 without a token', async () => {
    as(null)
    expect((await feed()).status).toBe(401)
    expect(await markOne('pay-1')).toBe(401)
    expect((await markAll()).status).toBe(401)
  }, T)

  it('tenant isolation: B never reads, marks or clears A’s notifications; spoofed ids are ignored', async () => {
    await seed(B, [{ id: 'b-1', category: 'registration', ageMin: 1 }])
    as(B)
    const f = await feed('?limit=100&uid=' + A + '&organizerUid=' + A + '&workspaceUid=' + A)
    expect(f.body.notifications.map(n => n.id)).toEqual(['b-1'])
    expect(await markOne('pay-1')).toBe(404)
    expect(await isRead(A, 'pay-1')).toBe(false)
    const before = (await col(A).where('read', '==', false).get()).size
    expect((await markAll()).body.updated).toBe(1)
    expect((await col(A).where('read', '==', false).get()).size).toBe(before)
  }, T)

  describe('NC-2 · payment permission matrix', () => {
    const expectations = [
      ['owner', true, ['approval', 'payment', 'wallet', 'registration', 'certificate', 'broadcast', 'settlement', 'system', 'alert', 'message']],
      ['finance', true, ['payment', 'wallet', 'settlement', 'system', 'alert']],
      ['manager', false, ['approval', 'registration', 'system', 'alert']],
      ['admin', false, ['approval', 'registration', 'certificate', 'broadcast', 'system', 'alert', 'message']],
    ] as const
    it.each(expectations)('%s: sees payments=%s; visible categories exact', async (role, sees, cats) => {
      as(A, role)
      const f = await feed('?limit=100')
      expect(f.body.visibleCategories).toEqual(cats)
      expect(f.body.notifications.some(n => n.category === 'payment')).toBe(sees)
      if (!sees) {
        // no amount anywhere: the page, a search for the amount / attendee, unread-only, and an explicit category filter
        for (const qs of ['?limit=100', '?limit=100&q=1%2C250', '?limit=100&q=Demo%20Runner', '?limit=100&unread=true', '?limit=100&category=payment']) {
          const r = await feed(qs)
          expect(JSON.stringify(r.body), `${role} ${qs}`).not.toMatch(/1,250|990\.00|Demo Runner/)
          expect(r.body.notifications.every(n => n.category !== 'payment')).toBe(true)
        }
        // the unread count does not include payment items either
        expect(f.body.unreadCount).toBe(f.body.notifications.filter(n => !n.read).length)
      } else {
        expect(f.body.notifications.find(n => n.id === 'pay-1')!.body).toContain('₹1,250.00')
      }
    }, T)
  })

  it('6.1.1 · the payment link follows the RECIPIENT: owner → Registrations (unchanged), finance → Finance; stored doc untouched', async () => {
    const before = JSON.stringify((await col(A).doc('pay-2').get()).data())
    as(A, 'owner')
    const o = (await feed('?limit=100')).body.notifications
    expect(o.find(n => n.id === 'pay-1')).toMatchObject({ link: '/dashboard/registrations' })
    expect(o.find(n => n.id === 'pay-2')).toMatchObject({ link: '/dashboard/events/evd-qa-1?tab=registrations' })
    as(A, 'finance')
    const f = (await feed('?limit=100')).body.notifications
    expect(f.find(n => n.id === 'pay-1')).toMatchObject({ link: '/dashboard/finance' })
    expect(f.find(n => n.id === 'pay-2')).toMatchObject({ link: '/dashboard/finance?eventId=evd-qa-1' })
    // amounts unchanged for both
    expect(f.find(n => n.id === 'pay-1')!.body).toBe('₹1,250.00 from Demo Runner 1 for “QA Run”.')
    expect(o.find(n => n.id === 'pay-1')!.body).toBe('₹1,250.00 from Demo Runner 1 for “QA Run”.')
    // other categories keep their stored link for finance
    for (const role of ['manager', 'admin'] as const) {
      as(A, role)
      expect((await feed('?limit=100')).body.notifications.some(n => n.category === 'payment'), role).toBe(false)
    }
    expect(JSON.stringify((await col(A).doc('pay-2').get()).data())).toBe(before)   // read-time only: nothing stored changes
  }, T)

  it('NC-3 · mark-one is refused (404) for a category outside the caller’s permissions; shared state untouched', async () => {
    as(A, 'manager')
    expect(await markOne('pay-1')).toBe(404)
    expect(await markOne('wal-1')).toBe(404)
    expect(await markOne('set-1')).toBe(404)
    for (const id of ['pay-1', 'wal-1', 'set-1']) expect(await isRead(A, id)).toBe(false)
    expect(await markOne('reg-1')).toBe(200)                                   // a visible one still works
    expect(await isRead(A, 'reg-1')).toBe(true)
    as(A, 'finance')
    expect(await markOne('pay-1')).toBe(200)
  }, T)

  it('mark-all affects only the caller’s visible categories', async () => {
    as(A, 'manager')
    await markAll()
    for (const id of ['pay-1', 'wal-1', 'set-1']) expect(await isRead(A, id), id).toBe(false)
    for (const id of ['reg-1', 'apr-1', 'sys-1']) expect(await isRead(A, id), id).toBe(true)
  }, T)

  it('NC-4 · an inaccessible or unknown category filter returns nothing (never "all visible")', async () => {
    as(A, 'manager')
    expect((await feed('?category=wallet')).body.notifications).toEqual([])
    expect((await feed('?category=nonsense')).body.notifications).toEqual([])
    expect((await feed('?category=registration')).body.notifications.map(n => n.id)).toEqual(['reg-1'])
  }, T)

  it('NC-5 · concurrent duplicate writes keep ONE document and preserve its read state', async () => {
    const { writeNotification } = await import('@/lib/notifications/inbox/write')
    const input = { workspaceUid: A, category: 'system' as const, type: 'EXPORT_READY', title: 'Export ready', body: '3 rows', dedupeId: 'export-nc61' }
    expect(await writeNotification(input)).toBe('export-nc61')
    await col(A).doc('export-nc61').update({ read: true })
    const created = (await col(A).doc('export-nc61').get()).get('createdAt').toMillis()
    const ids = await Promise.all(Array.from({ length: 8 }, () => writeNotification(input)))
    expect(new Set(ids)).toEqual(new Set(['export-nc61']))
    const doc = await col(A).doc('export-nc61').get()
    expect(doc.get('read')).toBe(true)
    expect(doc.get('createdAt').toMillis()).toBe(created)
    expect((await col(A).where('type', '==', 'EXPORT_READY').get()).size).toBe(1)
  }, T)

  it('NC-6 · filtered pagination: matches behind a page of non-matches are found; the scan is bounded; nothing skipped', async () => {
    const snap = await col(A).get(); for (const d of snap.docs) await d.ref.delete()
    // 50 newest READ, then 10 older UNREAD
    await seed(A, [
      ...Array.from({ length: 50 }, (_, i) => ({ id: `r${String(i).padStart(3, '0')}`, category: 'system', read: true, ageMin: i + 1 })),
      ...Array.from({ length: 10 }, (_, i) => ({ id: `u${String(i).padStart(3, '0')}`, category: 'system', read: false, ageMin: 100 + i })),
    ])
    as(A)
    const f = await feed('?limit=20&unread=true')
    expect(f.body.notifications.map(n => n.id)).toEqual(Array.from({ length: 10 }, (_, i) => `u${String(i).padStart(3, '0')}`))
    expect(f.body.nextCursor).toBeNull()
    // unfiltered pagination is unchanged: 20, cursor = the 20th
    const p1 = await feed('?limit=20')
    expect(p1.body.notifications).toHaveLength(20)
    expect(p1.body.nextCursor).toBe('r019')
    // beyond the scan cap: 250 read then 3 unread → page 1 stops at the cap (scanLimited), the cursor continues
    const s2 = await col(A).get(); for (const d of s2.docs) await d.ref.delete()
    await seed(A, [
      ...Array.from({ length: 250 }, (_, i) => ({ id: `R${String(i).padStart(3, '0')}`, category: 'system', read: true, ageMin: i + 1 })),
      ...Array.from({ length: 3 }, (_, i) => ({ id: `U${i}`, category: 'system', read: false, ageMin: 1000 + i })),
    ])
    const a = await feed('?limit=20&unread=true')
    expect(a.body.notifications).toHaveLength(0)
    expect(a.body.scanLimited).toBe(true)
    expect(a.body.nextCursor).toBe('R199')
    const b = await feed(`?limit=20&unread=true&cursor=${a.body.nextCursor}`)
    expect(b.body.notifications.map(n => n.id)).toEqual(['U0', 'U1', 'U2'])
    expect(b.body.nextCursor).toBeNull()
  }, T)

  it('NC-9 · malformed / unknown ids and cursors never 500', async () => {
    as(A)
    for (const id of ['..', '.', 'a/b', '__x__', 'x'.repeat(600), 'bad id']) expect(await markOne(id), id).toBe(404)
    for (const c of ['a/b', '..', 'does-not-exist']) {
      const r = await feed(`?cursor=${encodeURIComponent(c)}`)
      expect(r.status, c).toBe(200)
      expect(r.body).toMatchObject({ notifications: [], nextCursor: null })
    }
  }, T)
})
