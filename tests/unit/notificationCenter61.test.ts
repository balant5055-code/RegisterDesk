// Batch 6.1 — Organizer Notification Center corrections (NC-1 … NC-11): permission matrix, id validation, atomic
// dedupe, and the UI's failure / filter / accessibility / stale-request contracts. No Firestore, no network.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const h = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  creates: 0, sets: 0,
}))
vi.mock('@/lib/firebase/admin', () => ({
  adminDb: {
    collection: (p: string) => ({
      doc: (id?: string) => {
        const key = `${p}/${id ?? `auto${Math.random().toString(36).slice(2)}`}`
        return {
          id: key.split('/').pop(),
          create: async (data: Record<string, unknown>) => {
            await new Promise(r => setTimeout(r, Math.random() * 5))           // interleave concurrent callers
            if (h.docs.has(key)) { const e = new Error('6 ALREADY_EXISTS: Document already exists'); (e as { code?: number }).code = 6; throw e }
            h.creates++; h.docs.set(key, { ...data })
          },
          set: async (data: Record<string, unknown>) => { h.sets++; h.docs.set(key, { ...data }) },
          get: async () => ({ exists: h.docs.has(key) }),
        }
      },
    }),
  },
}))

import { CATEGORY_META, visibleCategories, canSeeCategory, isSafeNotificationId, notificationLinkFor, PAYMENT_FINANCE_HREF } from '@/lib/notifications/inbox/catalog'
import { ROLE_PERMISSIONS } from '@/lib/team/types'

describe('6.1.1 · payment deep link per recipient', () => {
  const stored = '/dashboard/events/ev_1?tab=registrations'
  it('owner (holds registrations) keeps the stored link', () => {
    expect(notificationLinkFor('payment', stored, 'ev_1', ROLE_PERMISSIONS.owner)).toBe(stored)
    expect(notificationLinkFor('payment', '/dashboard/registrations', null, ROLE_PERMISSIONS.owner)).toBe('/dashboard/registrations')
  })
  it('finance (transactions, no registrations) goes to the Finance overview, event-scoped when the notice names one', () => {
    expect(PAYMENT_FINANCE_HREF).toBe('/dashboard/finance')
    expect(notificationLinkFor('payment', stored, 'ev_1', ROLE_PERMISSIONS.finance)).toBe('/dashboard/finance?eventId=ev_1')
    expect(notificationLinkFor('payment', '/dashboard/registrations', null, ROLE_PERMISSIONS.finance)).toBe('/dashboard/finance')
  })
  it('an unsafe event id is never put into the link', () => {
    for (const bad of ['../x', 'a/b', 'x y', '?q=1', 'x'.repeat(129)]) expect(notificationLinkFor('payment', stored, bad, ROLE_PERMISSIONS.finance)).toBe('/dashboard/finance')
  })
  it('every other category keeps its stored link for every role', () => {
    for (const role of ['owner', 'finance', 'manager', 'admin'] as const) {
      expect(notificationLinkFor('settlement', '/dashboard/finance/settlements', null, ROLE_PERMISSIONS[role])).toBe('/dashboard/finance/settlements')
      expect(notificationLinkFor('approval', '/dashboard/events/e1', 'e1', ROLE_PERMISSIONS[role])).toBe('/dashboard/events/e1')
    }
  })
  it('the finance overview is a `transactions`-gated destination, and Registrations is not open to finance', () => {
    expect(ROLE_PERMISSIONS.finance).toContain('transactions')
    expect(ROLE_PERMISSIONS.finance).not.toContain('registrations')
    expect(ROLE_PERMISSIONS.finance).not.toContain('events')
    const api = readFileSync(resolve(process.cwd(), 'app/api/organizer/finance/route.ts'), 'utf8')
    expect(api).toContain("await authorizeWorkspace(req, 'transactions')")
    const txns = readFileSync(resolve(process.cwd(), 'app/api/organizer/finance/transactions/route.ts'), 'utf8')
    expect(txns).toContain("resolveFinanceEventScope(uid, searchParams.get('eventId'))")   // event ownership re-checked
  })
  it('the feed applies it per caller (the stored document is not rewritten)', () => {
    const feed = readFileSync(resolve(process.cwd(), 'app/api/organizer/notifications/route.ts'), 'utf8')
    expect(feed).toContain('link:           notificationLinkFor(d.category, d.link ?? null, d.eventId ?? null, permissions)')
    expect(feed).toContain('toView(doc.id, d, authz.permissions)')
  })
})
import { writeNotification } from '@/lib/notifications/inbox/write'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

describe('NC-2 · payment notifications only for `transactions` holders (permission model unchanged)', () => {
  it('the payment category is gated on transactions', () => {
    expect(CATEGORY_META.payment.visibility).toBe('transactions')
  })
  it.each([
    ['owner', true], ['finance', true], ['manager', false], ['admin', false], ['checkin_staff', false], ['checkin_lead', false],
  ] as const)('%s → sees payment: %s', (role, sees) => {
    expect(canSeeCategory('payment', ROLE_PERMISSIONS[role])).toBe(sees)
    expect(visibleCategories(ROLE_PERMISSIONS[role]).includes('payment')).toBe(sees)
  })
  it('roles themselves are unchanged (no transactions granted to manager / admin)', () => {
    expect(ROLE_PERMISSIONS.manager).not.toContain('transactions')
    expect(ROLE_PERMISSIONS.admin).not.toContain('transactions')
    expect(ROLE_PERMISSIONS.finance).toContain('transactions')
  })
  it('the other categories keep their previous gates', () => {
    expect(Object.fromEntries(Object.entries(CATEGORY_META).map(([k, v]) => [k, v.visibility]))).toEqual({
      approval: 'events', payment: 'transactions', wallet: 'wallet', registration: 'registrations', certificate: 'certificates',
      broadcast: 'broadcasts', settlement: 'settlements', system: null, alert: null, message: 'broadcasts',
    })
  })
})

describe('NC-9 · notification ids', () => {
  it.each(['qa6-a-01', 'payment-reg_123', 'Ab09_-', 'x'.repeat(512)])('%s is usable', id => expect(isSafeNotificationId(id)).toBe(true))
  it.each(['', '.', '..', 'a/b', '__x__', 'with space', 'tab\t', 'x'.repeat(513), 'é', null, 7])('%j is rejected', id => expect(isSafeNotificationId(id)).toBe(false))
})

describe('NC-5 · atomic dedupe (create, never overwrite)', () => {
  beforeEach(() => { h.docs.clear(); h.creates = 0; h.sets = 0 })
  const input = { workspaceUid: 'w1', category: 'system' as const, type: 'T', title: 't', body: 'b', dedupeId: 'export-job1' }
  it('a duplicate never rewrites the stored document (read state preserved)', async () => {
    expect(await writeNotification(input)).toBe('export-job1')
    const key = 'users/w1/notifications/export-job1'
    h.docs.set(key, { ...h.docs.get(key)!, read: true })                      // the organizer read it
    expect(await writeNotification(input)).toBe('export-job1')                // replay → "already recorded"
    expect(h.docs.get(key)!.read).toBe(true)
    expect(h.sets).toBe(0)
  })
  it('10 concurrent duplicates create exactly one document, and none is overwritten', async () => {
    const ids = await Promise.all(Array.from({ length: 10 }, () => writeNotification(input)))
    expect(new Set(ids)).toEqual(new Set(['export-job1']))
    expect(h.creates).toBe(1)
    expect(h.sets).toBe(0)
  })
  it('auto-id notifications (no dedupeId) use create(), never a plain set()', async () => {
    await writeNotification({ ...input, dedupeId: undefined })
    expect(h.creates).toBe(1)
    expect(h.sets).toBe(0)
  })
  it('the writer no longer reads-then-writes', () => {
    const w = code(read('lib/notifications/inbox/write.ts'))
    const fn = w.slice(w.indexOf('export async function writeNotification'))
    expect(fn).toContain('await prepared.ref.create(prepared.data)')
    expect(fn).not.toContain('prepared.ref.get()')
  })
})

describe('server routes — contracts', () => {
  const feed = code(read('app/api/organizer/notifications/route.ts'))
  const one = code(read('app/api/organizer/notifications/[id]/read/route.ts'))
  const all = code(read('app/api/organizer/notifications/read-all/route.ts'))
  it('every route authenticates server-side and scopes to the token’s workspace', () => {
    for (const r of [feed, one, all]) {
      expect(r).toContain('const authz = await authorizeAnyWorkspace(req)')
      expect(r).not.toMatch(/searchParams\.get\('(uid|organizerUid|workspaceUid)'\)|req\.json\(\)/)
    }
  })
  it('NC-3 / NC-9 — mark-one validates the id, then 404s for a category the caller may not see', () => {
    expect(one).toMatch(/if \(!isSafeNotificationId\(id\)\) return notFound\(\)[\s\S]*canSeeCategory\(category, authz\.permissions\)\) return notFound\(\)[\s\S]*ref\.update\(/)
  })
  it('NC-4 — an inaccessible category filter returns nothing; visible categories are returned', () => {
    expect(feed).toContain('if (categoryQ && !(isNotificationCategory(categoryQ) && allowed.has(categoryQ))) return empty()')
    expect(feed).toContain('visibleCategories: visible')
  })
  it('NC-6 — the filtered top-up is bounded and the cursor is the last EXAMINED document', () => {
    expect(feed).toContain('const FILTER_SCAN_CAP    = 200')
    expect(feed).toContain("if (examined >= FILTER_SCAN_CAP) { more = true; break }")
    expect(feed).toContain('const nextCursor = more && lastExamined ? lastExamined.id : null')
  })
  it('mark-all keeps its permission filter', () => {
    expect(all).toContain('if (!canSeeCategory(d.category, authz.permissions)) continue')
  })
})

describe('client — NC-1, NC-4, NC-6, NC-7, NC-8, NC-10, NC-11', () => {
  const hook = code(read('lib/hooks/useNotifications.ts'))
  const center = read('components/dashboard/NotificationCenter.tsx')
  const bell = read('components/dashboard/NotificationBell.tsx')
  it('NC-1 — the fetch reports failure explicitly (no fabricated empty feed); mark calls return the server answer', () => {
    expect(hook).not.toContain('EMPTY_FEED')
    expect(hook).toContain("if (!res.ok) return { ok: false }")
    expect(hook).toMatch(/export async function markNotificationRead\(id: string\): Promise<boolean>/)
    expect(hook).toMatch(/export async function markAllNotificationsRead\(\): Promise<boolean>/)
    expect(hook).toContain('encodeURIComponent(id)')
    expect(hook).toContain('setUnreadCount(null)')                             // unknown, never 0
  })
  it('NC-1 — bell and center show a "couldn’t load" state with Try again; rollbacks on unconfirmed marks', () => {
    expect(bell).toContain('Notifications couldn&rsquo;t be loaded. This doesn&rsquo;t mean there are none.')
    expect(bell).toContain("'Notifications — unread count unavailable'")
    expect(center).toContain('Notifications couldn&rsquo;t be loaded')
    expect(center).toMatch(/void markNotificationRead\(n\.id\)\.then\(ok => \{\s*if \(ok\) return/)
    expect(center).toContain("setActionError('Couldn’t mark notifications as read. Nothing was changed — try again.')")
    expect(hook).toMatch(/if \(!ok && mounted\.current\) \{ setRecent\(prevRecent\); setUnreadCount\(prevCount\) \}/)
  })
  it('NC-4 — chips are the server’s visible categories', () => {
    expect(center).toContain('{visible.map(c => (')
    expect(center).not.toContain('NOTIFICATION_CATEGORIES.map')
  })
  it('NC-6 — an empty page with more behind it is a "keep looking" hint, not the empty-inbox message', () => {
    expect(center).toContain('No matches in the most recent notifications')
    expect(center).toContain('No notifications match these filters')
  })
  it('NC-7 — the bell panel is viewport-pinned on phones', () => {
    expect(bell).toContain('fixed inset-x-2 top-16 z-50')
    expect(bell).toContain('sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[22rem]')
  })
  it('NC-8 — long text wraps', () => {
    expect(bell).toContain('[overflow-wrap:anywhere]')
    expect((center.match(/\[overflow-wrap:anywhere\]/g) ?? []).length).toBeGreaterThanOrEqual(2)
  })
  it('NC-10 — only the newest request writes state', () => {
    expect(center).toMatch(/const ticket = \+\+seqRef\.current[\s\S]{0,300}if \(ticket !== seqRef\.current\) return/)
    expect(hook).toMatch(/const mine = \+\+seq\.current[\s\S]{0,200}if \(!mounted\.current \|\| mine !== seq\.current\) return/)
  })
  it('NC-11 — aria-pressed chips, announced unread state, labelled loading', () => {
    expect(center).toContain('aria-pressed={active}')
    expect(center).toContain('<span className="sr-only">Unread: </span>')
    expect(bell).toContain('<span className="sr-only">Unread: </span>')
    expect(center).toContain('role="status" aria-label="Loading notifications"')
    expect(center).toContain('aria-busy={loading || loadingMore}')
  })
})
