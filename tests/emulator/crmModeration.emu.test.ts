// RD-SRCH-NTF WP1 · SEC-1 — a suspended or banned workspace OWNER freezes CRM for every member,
// against REAL Firestore (emulator): real resolveWorkspaceUid (teamMembers), real isModerated
// (users/{uid}.accountStatus), real CRM routes and queries.
//
// Only the token check is replaced: verifyCaller here mirrors the real one's moderation of the
// CALLER (a moderated caller gets null → 401) without needing an Auth token.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip

const h = vi.hoisted(() => ({ who: null as string | null }))
vi.mock('@/lib/team/access', async orig => {
  const real = await orig<typeof import('@/lib/team/access')>()
  const { isModerated } = await import('@/lib/admin/organizerStatus')
  return { ...real, verifyCaller: async () => (h.who && !(await isModerated(h.who)) ? { uid: h.who, email: null } : null) }
})
vi.mock('@/lib/config/resolveFeatureFlags', () => ({ getFeatureFlags: async () => ({ crm: true }) }))
// The backfill rebuild is never the subject here (and must not write CRM data in this test).
vi.mock('@/lib/crm/backfill', () => ({ rebuildCrmForOrganizer: async () => ({ contacts: 0 }) }))

const RESTRICTED = 'This organizer account is restricted. Contact support if you believe this is an error.'
const P = `crmmod${Date.now().toString(36)}`
const OWNER_ACTIVE = `${P}-own-a`, OWNER_SUSP = `${P}-own-s`, OWNER_BAN = `${P}-own-b`
const MEMBER_ROLES = [['admin', ['events', 'registrations', 'participants']], ['manager', ['events', 'registrations', 'participants']], ['finance', ['transactions']]] as const
const memberUid = (owner: string, role: string) => `${owner}-${role}`
const CONTACT_S = `${P}-contact-s`, CONTACT_A = `${P}-contact-a`

describeEmu('SEC-1 · CRM refuses members of a moderated owner (emulator)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  const docs: string[] = []

  type Route = { name: string; call: () => Promise<Response> }
  let routes: (contactId: string) => Route[]

  beforeAll(async () => {
    adminDb = (await import('@/lib/firebase/admin')).adminDb
    const set = (p: string, d: Record<string, unknown>) => { docs.push(p); return adminDb.doc(p).set(d) }
    const now = new Date()
    await Promise.all([
      set(`users/${OWNER_ACTIVE}`, { role: 'organizer', name: 'Active Org', accountStatus: 'active' }),
      set(`users/${OWNER_SUSP}`,   { role: 'organizer', name: 'Suspended Org', accountStatus: 'suspended' }),
      set(`users/${OWNER_BAN}`,    { role: 'organizer', name: 'Banned Org', accountStatus: 'banned' }),
      set(`crmContacts/${CONTACT_S}`, { contactId: CONTACT_S, organizerUid: OWNER_SUSP, email: 'c-s@example.test', name: 'Hidden Contact', tags: [], lastSeenAt: now, isDonor: true }),
      set(`crmContacts/${CONTACT_A}`, { contactId: CONTACT_A, organizerUid: OWNER_ACTIVE, email: 'c-a@example.test', name: 'Visible Contact', tags: [], lastSeenAt: now, isDonor: true }),
      ...[OWNER_ACTIVE, OWNER_SUSP, OWNER_BAN].flatMap(owner => MEMBER_ROLES.map(([role, perms]) =>
        set(`teamMembers/${P}-${owner}-${role}`, {
          organizerUid: owner, memberUid: memberUid(owner, role), email: `${memberUid(owner, role)}@example.test`, role,
          permissions: [...perms], eventIds: [], status: 'active', invitedBy: owner, invitedAt: now, acceptedAt: now,
          createdAt: now, updatedAt: now, inviteToken: null,
        }))),
    ])

    const contacts = (await import('@/app/api/organizer/crm/contacts/route')).GET
    const analytics = (await import('@/app/api/organizer/crm/analytics/route')).GET
    const exporter = (await import('@/app/api/organizer/crm/contacts/export/route')).GET
    const backfill = (await import('@/app/api/organizer/crm/backfill/route')).POST
    const one = await import('@/app/api/organizer/crm/contacts/[contactId]/route')
    const r = (path: string, method = 'GET', body?: unknown) => new NextRequest(`http://localhost${path}`, {
      method, headers: { authorization: 'Bearer t', ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    })
    routes = (contactId: string) => [
      { name: 'GET contacts',         call: () => contacts(r('/api/organizer/crm/contacts')) },
      { name: 'GET contacts?search',  call: () => contacts(r('/api/organizer/crm/contacts?search=contact')) },
      { name: 'GET analytics',        call: () => analytics(r('/api/organizer/crm/analytics')) },
      { name: 'GET export',           call: () => exporter(r('/api/organizer/crm/contacts/export')) },
      { name: 'POST backfill',        call: () => backfill(r('/api/organizer/crm/backfill', 'POST', {})) },
      { name: 'GET contact',          call: () => one.GET(r(`/api/organizer/crm/contacts/${contactId}`), { params: Promise.resolve({ contactId }) }) },
      { name: 'PATCH contact',        call: () => one.PATCH(r(`/api/organizer/crm/contacts/${contactId}`, 'PATCH', { notes: 'x' }), { params: Promise.resolve({ contactId }) }) },
    ]
  }, 60_000)

  afterAll(async () => {
    h.who = null
    await Promise.all(docs.map(p => adminDb.doc(p).delete().catch(() => {})))
  })

  it.each([['suspended', OWNER_SUSP], ['banned', OWNER_BAN]])('owner %s → every member role gets 403 on all 5 routes (7 handlers), with no data', async (_s, owner) => {
    for (const [role] of MEMBER_ROLES) {
      h.who = memberUid(owner, role)
      for (const rt of routes(CONTACT_S)) {
        const res = await rt.call()
        const text = await res.text()
        expect(res.status, `${role} ${rt.name}`).toBe(403)
        expect(JSON.parse(text), `${role} ${rt.name}`).toEqual({ error: RESTRICTED })
        expect(text).not.toContain('Hidden Contact')
        expect(text).not.toContain('c-s@example.test')
      }
    }
    // the stored contact is untouched (the PATCH never ran)
    expect((await adminDb.doc(`crmContacts/${CONTACT_S}`).get()).get('notes')).toBeUndefined()
  }, 60_000)

  it('the moderated OWNER themself is refused by the caller check (401, unchanged)', async () => {
    h.who = OWNER_SUSP
    for (const rt of routes(CONTACT_S)) expect((await rt.call()).status, rt.name).toBe(401)
  }, 30_000)

  it('members of an ACTIVE owner keep full access, scoped to their own workspace', async () => {
    h.who = memberUid(OWNER_ACTIVE, 'manager')
    const list = await routes(CONTACT_A)[0].call()
    expect(list.status).toBe(200)
    const body = await list.json() as { contacts: Array<{ contactId: string }> }
    const ids = body.contacts.map(c => c.contactId)
    expect(ids).toContain(CONTACT_A)
    expect(ids).not.toContain(CONTACT_S)                    // never another workspace's contact
    expect((await routes(CONTACT_A)[5].call()).status).toBe(200)
    // a moderated workspace's contact id is not readable from another workspace either
    expect((await routes(CONTACT_S)[5].call()).status).toBe(404)
  }, 30_000)

  it('lifting the sanction restores access immediately (no cached denial)', async () => {
    h.who = memberUid(OWNER_SUSP, 'admin')
    expect((await routes(CONTACT_S)[0].call()).status).toBe(403)
    await adminDb.doc(`users/${OWNER_SUSP}`).update({ accountStatus: 'active' })
    try {
      const res = await routes(CONTACT_S)[0].call()
      expect(res.status).toBe(200)
      expect(((await res.json()) as { contacts: Array<{ contactId: string }> }).contacts.map(c => c.contactId)).toContain(CONTACT_S)
    } finally {
      await adminDb.doc(`users/${OWNER_SUSP}`).update({ accountStatus: 'suspended' })
    }
  }, 30_000)
})
