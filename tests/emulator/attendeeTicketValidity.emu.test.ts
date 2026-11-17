// M0 — refund-aware ticket validity, against the REAL Firestore emulator.
//
//   1. The attendee Tickets list and the dashboard ticket count follow ONE rule
//      (confirmed AND not voided by ticketValidity), across pages and the 600-record scan cap.
//   2. Gate parity: for all seven states, ticketValidity's verdict === what the real entry gate
//      (POST /api/checkin/scan) does — and the attendee list agrees with both.
//
// Real: the attendee list + summary routes, lib/attendee/data, ticketValidity, the check-in scan
// route and its Firestore transaction. Stubbed: the attendee session (covered by
// attendeeOtpAuth.emu), the organizer identity for the scan (verifyCaller), and the scan's
// side channels (webhooks, CRM). PRIVATE namespace; every written document is deleted.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
/** Cleanup gets its own, longer budget: on a busy shared emulator it must finish, not time out. */
const CLEANUP_T = 600_000
const P = `atv${process.pid}`

const h = vi.hoisted(() => ({
  session: null as null | { sessionId: string; email: string; normalizedEmail: string },
  who: '' as string,
}))

vi.mock('@/lib/attendee/auth', async orig => ({
  ...(await orig<typeof import('@/lib/attendee/auth')>()),
  requireAttendee:       async () => h.session,
  verifyAttendeeSession: async () => h.session,
}))
vi.mock('@/lib/team/access', async orig => ({
  ...(await orig<typeof import('@/lib/team/access')>()),
  verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null),
}))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))

type Json = Record<string, unknown>
type Item = Record<string, unknown>

const F = `${P}-f@rd.test`   // every refund state, page size 2 puts voided rows on page boundaries
const G = `${P}-g@rd.test`   // 600 fully refunded confirmed registrations, then 2 valid (scan cap)
const Z = `${P}-z@rd.test`   // only voided registrations ⇒ zero tickets

// [state name, extra fields, is it a ticket?]
const F_ROWS: Array<[string, Json, boolean]> = [
  ['paid',                      { status: 'confirmed', paymentStatus: 'paid' },                                         true],
  ['fully refunded',            { status: 'confirmed', paymentStatus: 'refunded', refundAmount: 50_000 },               false],
  ['no paymentStatus field',    { status: 'confirmed' },                                                                true],
  ['refund in progress',        { status: 'confirmed', paymentStatus: 'refund_pending' },                               true],
  ['fully refunded (manual)',   { status: 'confirmed', paymentStatus: 'refunded', refundAmount: 50_000, refundMethod: 'manual' }, false],
  ['partial gateway refund',    { status: 'confirmed', paymentStatus: 'paid', gatewayRefundedPaise: 20_000 },           true],
  ['partial manual refund',     { status: 'confirmed', paymentStatus: 'paid', manualRefunds: { refundedPaise: 10_000 } }, true],
  ['cancelled',                 { status: 'cancelled', paymentStatus: 'paid' },                                         false],
  ['cancelled + refunded',      { status: 'cancelled', paymentStatus: 'refunded', refundAmount: 50_000 },               false],
  ['pending',                   { status: 'pending',   paymentStatus: 'pending' },                                      false],
  ['rejected',                  { status: 'rejected',  paymentStatus: 'paid' },                                         false],
  ['free (not_required)',       { status: 'confirmed', paymentStatus: 'not_required', amount: 0 },                      true],
]

describeEmu('M0 · attendee ticket validity — list, count and gate parity', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let ticketValidity: typeof import('@/lib/registrations/ticketValidity').ticketValidity
  let ticketsRoute: (r: NextRequest) => Promise<Response>
  let summaryRoute: () => Promise<Response>
  const written: string[] = []
  const ORG = `${P}-org`
  const EV  = `${P}-ev`
  const S0 = 1_800_000_000
  const fIds: string[] = []
  const gValid: string[] = []

  async function writeAll(docs: Array<{ path: string; data: Json }>) {
    for (let i = 0; i < docs.length; i += 400) {
      const b = db.batch()
      for (const d of docs.slice(i, i + 400)) { b.set(db.doc(d.path), d.data); written.push(d.path) }
      await b.commit()
    }
  }
  const as = (email: string | null) => { h.session = email ? { sessionId: 'x'.repeat(64), email, normalizedEmail: email } : null }
  async function tickets(params: Record<string, string> = {}) {
    const url = new URL('http://x/api/attendee/tickets')
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    const res = await ticketsRoute(new NextRequest(url))
    return { status: res.status, body: await res.json() as Json }
  }
  async function allTickets(limit: number): Promise<Item[]> {
    const out: Item[] = []
    let cursor: string | null = null
    for (let i = 0; i < 50; i++) {
      const r = await tickets({ limit: String(limit), ...(cursor ? { cursor } : {}) })
      expect(r.status).toBe(200)
      out.push(...(r.body.items as Item[]))
      cursor = r.body.nextCursor as string | null
      if (!cursor) break
    }
    expect(cursor).toBeNull()
    return out
  }
  const summary = async () => { const r = await summaryRoute(); expect(r.status).toBe(200); return await r.json() as Json }
  const base = (email: string, i: number, extra: Json): Json => ({
    attendee: { email, name: `Att ${i}` }, organizerUid: ORG, eventSlug: EV, eventName: EV, passId: 'p1', passName: 'General',
    amount: 50_000, checkedIn: false, registeredAt: new Timestamp(S0 - i * 10, 0), ...extra,
  })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ ticketValidity } = await import('@/lib/registrations/ticketValidity'))
    ticketsRoute = (await import('@/app/api/attendee/tickets/route')).GET
    ;({ GET: summaryRoute } = await import('@/app/api/attendee/summary/route') as never)

    const ev = {
      eventType: 'conference', eventDetails: { seo: { urlSlug: EV }, info: { name: EV } },
      registrationForm: { fields: [], registrationRules: {} },
      pricing: { passes: [{ id: 'p1', name: 'General', price: 500, unlimited: true, quantity: null }] },
    }
    const docs: Array<{ path: string; data: Json }> = [
      { path: `users/${ORG}`, data: { uid: ORG, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true } },
      { path: `users/${ORG}/eventDrafts/${EV}`, data: { status: 'published', ...ev } },
      { path: `events/${EV}`, data: { uid: ORG, draftId: EV, slug: EV, lifecycleStatus: 'published', ...ev } },
    ]
    F_ROWS.forEach(([, extra], i) => {
      const id = `${P}-f-${String(i).padStart(2, '0')}`
      fIds.push(id)
      docs.push({ path: `registrations/${id}`, data: base(F, i, { ticketCode: `RD-F${P}${i}`.toUpperCase(), ...extra }) })
    })
    for (let i = 0; i < 602; i++) {
      const id = `${P}-g-${String(i).padStart(4, '0')}`
      const valid = i >= 600                                   // only the two OLDEST are tickets
      if (valid) gValid.push(id)
      docs.push({ path: `registrations/${id}`, data: base(G, i, {
        ticketCode: `RD-G${i}`, status: 'confirmed', paymentStatus: valid ? 'paid' : 'refunded', ...(valid ? {} : { refundAmount: 50_000 }),
      }) })
    }
    for (let i = 0; i < 3; i++) {
      const extra: Json = i === 2 ? { status: 'cancelled', paymentStatus: 'paid' } : { status: 'confirmed', paymentStatus: 'refunded' }
      docs.push({ path: `registrations/${P}-z-${i}`, data: base(Z, i, { ticketCode: `RD-Z${i}`, ...extra }) })
    }
    await writeAll(docs)
  }, T)

  beforeEach(() => { h.session = null; h.who = '' })

  // C2 — cleanup of EVERYTHING this suite creates, scoped to its own identifiers only.
  //
  // What the suite writes (traced from the real code it runs):
  //   • registrations/{P-*}                       seeded here; the real check-in scan adds a
  //       └─ checkinHistory/*                     subcollection under each ADMITTED registration
  //                                               (lib/checkin/history.ts)
  //   • registrationCounters/{EV}                 the scan's attendance delta — doc id is the
  //       └─ attendanceShards/*                   event slug (lib/firebase/firestore/registrationCounters.ts)
  //   • organizerDailyStats/{ORG}__{scope}__{day} the scan's daily-stats increment; every doc
  //                                               carries organizerUid: ORG (lib/dashboard/dailyStatsAdmin.ts)
  //   • users/{ORG} (+ eventDrafts/{EV}), events/{EV}   seeded here
  // Identifier locks are NOT written: no seeded registration has a bib or identifier, so
  // consumeIdentifier returns before any write. Webhooks and CRM are stubbed.
  //
  // Every target is an exact path derived from P / ORG / EV (all `atv<pid>`-prefixed) or a query
  // on organizerUid == ORG — never a collection-wide wipe. afterAll runs even when assertions
  // fail; each step is isolated so one failure cannot skip the rest, and a failure is reported.
  //
  // Performance (M0 cleanup fix): ~617 registrations are seeded but only the handful the real
  // scan admitted have a checkinHistory subcollection. recursiveDelete on every one of them (a
  // subcollection listing per document) overran the hook timeout on a busy shared emulator and
  // left residue. Now ONE collection-group query finds the registrations that have check-in
  // history; only those are deleted recursively, the rest go in ordinary 400-document batches.
  afterAll(async () => {
    if (!db) return
    const started = Date.now()
    const failures: string[] = []
    const step = async (label: string, fn: () => Promise<unknown>) => {
      try { await fn() } catch (err) { failures.push(`${label}: ${(err as Error).message}`) }
    }
    const own = (path: string) => path.split('/')[1]?.startsWith(`${P}-`) === true
    const regPaths = written.filter(x => x.startsWith('registrations/') && own(x))

    // Which of THIS run's registrations carry check-in history (the only subcollection this suite
    // creates under a registration). If the query itself fails, fall back to treating the F rows —
    // the only ones the suite scans — as nested, so nothing is left behind.
    let nested = new Set<string>()
    await step('checkinHistory lookup', async () => {
      const hist = await db.collectionGroup('checkinHistory')
        .where('registrationId', '>=', `${P}-`).where('registrationId', '<', `${P}-`).get()
      nested = new Set(hist.docs.map(d => d.ref.parent.parent?.path).filter((p): p is string => !!p && own(p)))
    })
    if (failures.length) nested = new Set(regPaths.filter(p => p.startsWith(`registrations/${P}-f-`)))

    await step('registrations (batched)', async () => {
      const plain = regPaths.filter(p => !nested.has(p))
      for (let i = 0; i < plain.length; i += 400) {
        const b = db.batch()
        for (const p of plain.slice(i, i + 400)) b.delete(db.doc(p))
        await b.commit()
      }
    })
    await step('registrations with check-in history (recursive)', async () => {
      for (const p of nested) await db.recursiveDelete(db.doc(p))
    })
    await step('registrationCounters', () => db.recursiveDelete(db.doc(`registrationCounters/${EV}`)))
    await step('organizerDailyStats', async () => {
      const snap = await db.collection('organizerDailyStats').where('organizerUid', '==', ORG).get()
      await Promise.all(snap.docs.filter(d => d.id.startsWith(`${ORG}__`)).map(d => d.ref.delete()))
    })
    for (const p of [`events/${EV}`, `users/${ORG}`]) await step(p, () => db.recursiveDelete(db.doc(p)))

    process.stderr.write(`[attendeeTicketValidity.emu] cleanup ${failures.length ? 'INCOMPLETE' : 'complete'}: ${regPaths.length} registrations (${nested.size} recursive) in ${Date.now() - started} ms\n`)
    if (failures.length) throw new Error(`cleanup incomplete — ${failures.join('; ')}`)
  }, CLEANUP_T)

  // ── 1. List ≡ count ≡ rule ─────────────────────────────────────────────────

  it('the Tickets list holds exactly the valid states, in order, paged by 2 with voided rows on boundaries', async () => {
    as(F)
    const items = await allTickets(2)
    const expected = fIds.filter((_, i) => F_ROWS[i][2])
    expect(items.map(t => t.registrationId)).toEqual(expected)
    expect(new Set(items.map(t => t.registrationId)).size).toBe(expected.length)
    for (const t of items) {
      expect(t.voided).toBe(false)
      expect(String(t.downloadUrl)).toMatch(/\/api\/tickets\/[^/]+\/pdf\?token=[0-9a-f]{64}$/)
    }
    // Spelled out: refunded, cancelled, pending, rejected are absent; in-progress + partial present.
    const listed = new Set(items.map(t => t.registrationId))
    F_ROWS.forEach(([name, , isTicket], i) => expect(listed.has(fIds[i]), name).toBe(isTicket))
  }, T)

  it('the dashboard ticket count equals the list (missing paymentStatus counted, refunded excluded)', async () => {
    as(F)
    const s = await summary()
    expect(s.tickets).toBe(F_ROWS.filter(r => r[2]).length)       // 6
    expect(s.tickets).toBe((await allTickets(5)).length)
    expect(s.registrations).toBe(F_ROWS.length)                    // registrations are never filtered
  }, T)

  it('600 voided records fill the scan cap: an empty page with a continuation, then the 2 valid tickets; count 2', async () => {
    as(G)
    const first = await tickets({ limit: '10' })
    expect(first.status).toBe(200)
    expect(first.body.items).toEqual([])
    expect(typeof first.body.nextCursor).toBe('string')           // never "complete" early
    const second = await tickets({ limit: '10', cursor: String(first.body.nextCursor) })
    expect((second.body.items as Item[]).map(t => t.registrationId)).toEqual(gValid)
    expect(second.body.nextCursor).toBeNull()
    expect((await summary()).tickets).toBe(2)
  }, T)

  it('an attendee whose registrations are all voided gets no tickets and a ZERO count', async () => {
    as(Z)
    expect(await tickets()).toEqual({ status: 200, body: { items: [], nextCursor: null } })
    const s = await summary()
    expect(s.tickets).toBe(0)
    expect(s.registrations).toBe(3)
  }, T)

  // ── 2. Gate parity ─────────────────────────────────────────────────────────

  it('for every state: ticketValidity.valid === the real gate admits === the attendee list shows it', async () => {
    const { POST: scan } = await import('@/app/api/checkin/scan/route')
    as(F)
    const listed = new Set((await allTickets(50)).map(t => t.registrationId))

    for (const [i, [name]] of F_ROWS.entries()) {
      const snap = await db.doc(`registrations/${fIds[i]}`).get()
      const reg = snap.data() as Json & { status: string; ticketCode: string }
      const v = ticketValidity(reg as never)

      h.who = ORG
      let status = 0, body: Json | null = null
      try {
        const res = await scan(new NextRequest('http://localhost/api/checkin/scan', {
          method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' },
          body: JSON.stringify({ ticketCode: reg.ticketCode, source: 'manual' }),
        }))
        status = res.status
        body = await res.json().catch(() => null) as Json | null
      } finally { h.who = '' }

      const admitted = status === 200 && body?.success === true
      expect({ name, admitted }).toEqual({ name, admitted: v.valid })
      const after = (await db.doc(`registrations/${fIds[i]}`).get()).data() as Json
      expect(after.checkedIn === true, name).toBe(v.valid)
      // The attendee list: a voided ticket is never listed; a valid confirmed one always is.
      if (v.voided) expect(listed.has(fIds[i]), name).toBe(false)
      if (v.valid)  expect(listed.has(fIds[i]), name).toBe(true)
      if (v.voided) expect(v.label, name).not.toMatch(/confirm/i)
    }
  }, T)
})
