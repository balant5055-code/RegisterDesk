// Attendee portal pagination + summary counts (P-1) — against the REAL Firestore emulator.
//
// Real: the four list routes, the summary route, lib/attendee/data (keyset paging, scan cap,
// count aggregation, timing), lib/attendee/listCursor, Firestore ordering and cursors.
// Stubbed: the attendee session (its reader needs a request cookie context; session
// behaviour itself is covered by attendeeOtpAuth.emu) and, for one test, a summary failure.
//
// The seed is shaped to break naive implementations:
//   • a block of 40 registrations with an IDENTICAL timestamp straddling a page boundary;
//   • three registrations in the SAME millisecond, differing only in microseconds, straddling
//     another boundary — a millisecond cursor would skip them;
//   • 700 registrations of which only the two OLDEST are tickets — the 600-record scan cap.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = `alp${process.pid}`

const h = vi.hoisted(() => ({
  session:     null as null | { sessionId: string; email: string; normalizedEmail: string },
  failSummary: false,
}))

vi.mock('@/lib/attendee/auth', async orig => ({
  ...(await orig<typeof import('@/lib/attendee/auth')>()),
  requireAttendee:       async () => h.session,
  verifyAttendeeSession: async () => h.session,
}))
vi.mock('@/lib/attendee/data', async orig => {
  const real = await orig<typeof import('@/lib/attendee/data')>()
  return {
    ...real,
    getAttendeeSummary: async (email: string) => {
      if (h.failSummary) throw new Error('aggregation unavailable')
      return real.getAttendeeSummary(email)
    },
  }
})

type Json = Record<string, unknown>
type Item = Record<string, unknown>
interface Seed { id: string; s: number; n: number }

const A = `${P}-a@rd.test`   // 237 registrations, 120 donations, 15 certificates
const B = `${P}-b@rd.test`   // 5 registrations (cross-attendee isolation)
const C = `${P}-c@rd.test`   // 700 registrations, 2 tickets at the very end (scan cap)
const D = `${P}-d@rd.test`   // nothing at all
const E = `${P}-e@rd.test`   // C1(a): confirmed registrations with valid / missing / empty codes

describeEmu('attendee list pagination, filtered scans and summary counts', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let routes: Record<'registrations' | 'tickets' | 'donations' | 'certificates', (r: NextRequest) => Promise<Response>>
  let summaryRoute: () => Promise<Response>
  let keyedId: typeof import('@/lib/security/serverKeys').keyedId
  const written: string[] = []   // full document paths, for cleanup
  const regA: Array<Seed & { confirmed: boolean; slug: string }> = []
  const donA: Seed[] = []
  const certA: Array<Seed & { revoked: boolean }> = []
  const regC: Array<Seed & { confirmed: boolean }> = []
  // 'valid' | 'missing' (no field) | 'empty' ('') | 'blank' ('   '); status per row.
  const regE: Array<Seed & { status: string; code: 'valid' | 'missing' | 'empty' | 'blank' }> = []

  const order = <S extends Seed>(rows: S[]) => [...rows].sort((x, y) => (y.s - x.s) || (y.n - x.n) || (y.id < x.id ? -1 : y.id > x.id ? 1 : 0))

  async function writeAll(docs: Array<{ path: string; data: Json }>) {
    for (let i = 0; i < docs.length; i += 400) {
      const b = adminDb.batch()
      for (const d of docs.slice(i, i + 400)) { b.set(adminDb.doc(d.path), d.data); written.push(d.path) }
      await b.commit()
    }
  }

  const as = (email: string | null) => {
    h.session = email ? { sessionId: 'x'.repeat(64), email, normalizedEmail: email } : null
  }
  async function get(kind: keyof typeof routes, params: Record<string, string> = {}) {
    const url = new URL(`http://x/api/attendee/${kind}`)
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    const res = await routes[kind](new NextRequest(url))
    return { status: res.status, body: await res.json() as Json }
  }
  async function getAll(kind: keyof typeof routes, limit: number) {
    const pages: Item[][] = []
    let cursor: string | null = null
    for (let i = 0; i < 200; i++) {
      const r = await get(kind, { limit: String(limit), ...(cursor ? { cursor } : {}) })
      expect(r.status).toBe(200)
      pages.push(r.body.items as Item[])
      cursor = r.body.nextCursor as string | null
      if (!cursor) break
    }
    expect(cursor).toBeNull()
    return pages
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ keyedId } = await import('@/lib/security/serverKeys'))
    routes = {
      registrations: (await import('@/app/api/attendee/registrations/route')).GET,
      tickets:       (await import('@/app/api/attendee/tickets/route')).GET,
      donations:     (await import('@/app/api/attendee/donations/route')).GET,
      certificates:  (await import('@/app/api/attendee/certificates/route')).GET,
    }
    ;({ GET: summaryRoute } = await import('@/app/api/attendee/summary/route') as never)

    const S0 = 1_800_000_000
    const docs: Array<{ path: string; data: Json }> = []

    // Events: one long past, one far future; the third slug has NO event document.
    docs.push({ path: `events/${P}-past`,   data: { eventDetails: { schedule: { timezone: 'Asia/Kolkata', startDate: '2020-01-01', endDate: '2020-01-01' } } } })
    docs.push({ path: `events/${P}-future`, data: { eventDetails: { schedule: { timezone: 'America/New_York', startDate: '2099-01-01', endDate: '2099-01-02' } } } })
    const slugs = [`${P}-past`, `${P}-future`, `${P}-missing`]

    for (let i = 0; i < 237; i++) {
      let s = S0 - i * 10, n = 0
      if (i >= 40 && i < 80) { s = S0 - 40 * 10; n = 0 }                 // identical timestamps
      if (i >= 99 && i <= 101) { s = S0 - 99 * 10; n = [500_300_000, 500_200_000, 500_100_000][i - 99] } // same ms, different µs
      const id = `${P}-a-${String(i).padStart(4, '0')}`
      const confirmed = i % 7 === 0
      const slug = slugs[i % 3]
      regA.push({ id, s, n, confirmed, slug })
      docs.push({ path: `registrations/${id}`, data: {
        attendee: { email: A, name: 'Pager' }, eventSlug: slug, eventName: `Event ${i}`,
        status: confirmed ? 'confirmed' : 'pending', ticketCode: `TC${i}`, paymentStatus: 'not_required', amount: 0,
        registeredAt: new Timestamp(s, n),
      } })
    }
    for (let i = 0; i < 5; i++) {
      const id = `${P}-b-${i}`
      docs.push({ path: `registrations/${id}`, data: { attendee: { email: B, name: 'Other' }, eventSlug: slugs[0], eventName: 'B', status: 'confirmed', ticketCode: `TB${i}`, paymentStatus: 'not_required', amount: 0, registeredAt: new Timestamp(S0 - i, 0) } })
    }
    for (let i = 0; i < 700; i++) {
      const id = `${P}-c-${String(i).padStart(4, '0')}`
      const confirmed = i >= 698                                            // only the two OLDEST
      regC.push({ id, s: S0 - i, n: 0, confirmed })
      docs.push({ path: `registrations/${id}`, data: { attendee: { email: C, name: 'Scanner' }, eventSlug: slugs[1], eventName: 'C', status: confirmed ? 'confirmed' : 'pending', ticketCode: `TCC${i}`, paymentStatus: 'not_required', amount: 0, registeredAt: new Timestamp(S0 - i, 0) } })
    }
    for (let i = 0; i < 120; i++) {
      const id = `${P}-d-${String(i).padStart(4, '0')}`
      donA.push({ id, s: S0 - i * 5, n: 0 })
      // Attendee Auth Batch F (F4) — a completed donation's status is 'successful' (donationService); 'paid' is the
      // PAYMENT record's status and is never written to a donation, so the old fixture value was not a real state.
      docs.push({ path: `donations/${id}`, data: { donorEmail: A, campaignTitle: 'Camp', amountPaise: 1000, status: 'successful', createdAt: new Timestamp(S0 - i * 5, 0) } })
    }
    for (let i = 0; i < 15; i++) {
      const id = `RDC-${P}-${String(i).padStart(2, '0')}`
      const revoked = i % 4 === 0
      certA.push({ id, s: S0 - i * 100, n: 0, revoked })
      docs.push({ path: `certificates/${id}`, data: { certificateId: id, attendeeEmail: A, eventName: 'Cert', status: revoked ? 'revoked' : 'issued', generatedAt: new Timestamp(S0 - i * 100, 0) } })
    }
    // E: page size 3 in the test puts missing-code tickets at page boundaries.
    const eRows: Array<[string, 'valid' | 'missing' | 'empty' | 'blank']> = [
      ['confirmed', 'valid'], ['confirmed', 'valid'], ['confirmed', 'missing'],   // page 1 ends on a missing code
      ['confirmed', 'empty'], ['pending',   'valid'], ['confirmed', 'valid'],
      ['confirmed', 'blank'], ['cancelled', 'missing'], ['confirmed', 'missing'],
      ['confirmed', 'valid'], ['pending',   'missing'], ['confirmed', 'empty'],
    ]
    eRows.forEach(([status, code], i) => {
      const id = `${P}-e-${String(i).padStart(2, '0')}`
      regE.push({ id, s: S0 - i * 7, n: 0, status, code })
      const data: Json = { attendee: { email: E, name: 'Codes' }, eventSlug: slugs[1], eventName: `E${i}`, status, paymentStatus: 'not_required', amount: 0, registeredAt: new Timestamp(S0 - i * 7, 0) }
      if (code === 'valid') data.ticketCode = `RD-E${i}`
      if (code === 'empty') data.ticketCode = ''
      if (code === 'blank') data.ticketCode = '   '
      docs.push({ path: `registrations/${id}`, data })
    })
    await writeAll(docs)
  }, T)

  beforeEach(() => { h.session = null; h.failSummary = false })

  afterAll(async () => {
    for (let i = 0; i < written.length; i += 400) {
      const b = adminDb.batch()
      for (const p of written.slice(i, i + 400)) b.delete(adminDb.doc(p))
      await b.commit().catch(() => null)
    }
  }, T)

  // ── Registrations: completeness, ties, sub-millisecond precision ──────────

  it('pages 237 registrations with no duplicates or omissions, across identical and same-millisecond timestamps', async () => {
    as(A)
    const pages = await getAll('registrations', 50)
    expect(pages.map(p => p.length)).toEqual([50, 50, 50, 50, 37])
    const ids = pages.flat().map(r => r.registrationId)
    expect(new Set(ids).size).toBe(237)
    expect(ids).toEqual(order(regA).map(r => r.id))
  }, T)

  it('every registration carries its event timing (past / upcoming / unscheduled) and date', async () => {
    as(A)
    const r = await get('registrations', { limit: '6' })
    for (const item of r.body.items as Item[]) {
      const slug = String(item.eventSlug)
      if (slug.endsWith('-past'))    expect(item).toMatchObject({ eventTiming: 'past',        eventDate: '2020-01-01' })
      if (slug.endsWith('-future'))  expect(item).toMatchObject({ eventTiming: 'upcoming',    eventDate: '2099-01-01' })
      if (slug.endsWith('-missing')) expect(item).toMatchObject({ eventTiming: 'unscheduled', eventDate: null })
    }
  }, T)

  // ── Filtered lists ─────────────────────────────────────────────────────────

  it('tickets fill pages across many scanned registrations, in order, matching the count', async () => {
    as(A)
    const pages = await getAll('tickets', 10)
    for (const p of pages) expect(p.length).toBeLessThanOrEqual(10)
    expect(pages.slice(0, -1).every(p => p.length === 10)).toBe(true)
    const ids = pages.flat().map(t => t.registrationId)
    expect(ids).toEqual(order(regA).filter(r => r.confirmed).map(r => r.id))
    const summary = await (await summaryRoute()).json() as Json
    expect(summary.tickets).toBe(ids.length)
  }, T)

  it('certificates exclude every revoked certificate across pages and match the count', async () => {
    as(A)
    const pages = await getAll('certificates', 4)
    const ids = pages.flat().map(c => c.certificateId)
    expect(ids).toEqual(order(certA).filter(c => !c.revoked).map(c => c.id))
    expect(ids).toHaveLength(11)
    const summary = await (await summaryRoute()).json() as Json
    expect(summary.certificates).toBe(11)
  }, T)

  it('the 600-record scan cap returns what it found plus a continuation — never "complete" early', async () => {
    as(C)
    const first = await get('tickets', { limit: '10' })
    expect(first.status).toBe(200)
    expect(first.body.items).toEqual([])                       // 600 scanned, none eligible
    expect(typeof first.body.nextCursor).toBe('string')        // ...but the list is NOT complete

    const second = await get('tickets', { limit: '10', cursor: String(first.body.nextCursor) })
    expect((second.body.items as Item[]).map(t => t.registrationId)).toEqual(order(regC).filter(r => r.confirmed).map(r => r.id))
    expect(second.body.nextCursor).toBeNull()
  }, T)

  // ── C1(a): ticket eligibility = every confirmed registration ───────────────

  it('every CONFIRMED registration is a ticket — with or without a code — paged, and the count matches', async () => {
    as(E)
    const pages = await getAll('tickets', 3)
    const items = pages.flat()
    const expected = order(regE).filter(r => r.status === 'confirmed')
    expect(items.map(t => t.registrationId)).toEqual(expected.map(r => r.id))   // order, no gaps, no dupes
    expect(new Set(items.map(t => t.registrationId)).size).toBe(expected.length)

    const summary = await (await summaryRoute()).json() as Json
    expect(summary.tickets).toBe(items.length)                                   // SAME definition
    expect(summary.tickets).toBe(9)                                              // rows 0,1,2,3,5,6,8,9,11
  }, T)

  it('a valid code gets a signed PDF link; a missing, empty or blank code gets none', async () => {
    as(E)
    const byId = new Map((await getAll('tickets', 3)).flat().map(t => [t.registrationId as string, t]))
    for (const r of regE.filter(x => x.status === 'confirmed')) {
      const t = byId.get(r.id)!
      if (r.code === 'valid') {
        expect(t).toMatchObject({ ticketCode: `RD-E${Number(r.id.slice(-2))}`, ticketCodeAvailable: true })
        expect(String(t.downloadUrl)).toMatch(new RegExp(`/api/tickets/${r.id}/pdf\\?token=[0-9a-f]{64}$`))
      } else {
        expect(t).toMatchObject({ ticketCode: '', ticketCodeAvailable: false, downloadUrl: null })
      }
    }
  }, T)

  // ── Other lists, counts, empty ─────────────────────────────────────────────

  it('donations page completely (120 across pages)', async () => {
    as(A)
    const ids = (await getAll('donations', 50)).flat().map(d => d.donationId)
    expect(ids).toEqual(order(donA).map(d => d.id))
  }, T)

  it('summary counts are exact above 100 and match the lists', async () => {
    as(A)
    const r = await summaryRoute()
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ registrations: 237, tickets: 34, donations: 120, certificates: 11 })
    as(C)
    expect(await (await summaryRoute()).json()).toEqual({ registrations: 700, tickets: 2, donations: 0, certificates: 0 })
  }, T)

  it('an attendee with nothing gets empty pages with no cursor, and zero counts', async () => {
    as(D)
    for (const kind of ['registrations', 'tickets', 'donations', 'certificates'] as const) {
      expect(await get(kind)).toEqual({ status: 200, body: { items: [], nextCursor: null } })
    }
    expect(await (await summaryRoute()).json()).toEqual({ registrations: 0, tickets: 0, donations: 0, certificates: 0 })
  }, T)

  it('a failed count is reported as 503, never as zero', async () => {
    as(A)
    h.failSummary = true
    const r = await summaryRoute()
    expect(r.status).toBe(503)
    expect(await r.json()).toEqual({ error: 'summary_unavailable' })
  }, T)

  // ── Authorization and cursor safety ────────────────────────────────────────

  it('lists and counts are scoped to the session — B never sees A\'s records', async () => {
    as(B)
    const r = await get('registrations', { limit: '200' })
    expect((r.body.items as Item[]).map(i => i.registrationId).sort()).toEqual([0, 1, 2, 3, 4].map(i => `${P}-b-${i}`).sort())
    expect(r.body.nextCursor).toBeNull()
    expect((await (await summaryRoute()).json() as Json).registrations).toBe(5)
  }, T)

  it('no session ⇒ 401 for lists and the summary', async () => {
    as(null)
    expect((await get('registrations')).status).toBe(401)
    expect((await summaryRoute()).status).toBe(401)
  }, T)

  it('malformed, tampered, wrong-list, cross-attendee and slash-id cursors ⇒ 400 invalid_cursor', async () => {
    as(A)
    const valid = String((await get('registrations', { limit: '5' })).body.nextCursor)
    const invalid = { status: 400, body: { error: 'invalid_cursor' } }

    expect(await get('registrations', { cursor: 'abc' })).toEqual(invalid)
    expect(await get('registrations', { cursor: `${P}-a-0005` })).toEqual(invalid)            // the old raw-id format
    expect(await get('registrations', { cursor: 'a/b' })).toEqual(invalid)
    const [p, s] = valid.split('.')
    expect(await get('registrations', { cursor: `${p}.${s[0] === '0' ? '1' : '0'}${s.slice(1)}` })).toEqual(invalid) // tampered
    expect(await get('donations', { cursor: valid })).toEqual(invalid)                        // wrong list
    expect(await get('tickets',   { cursor: valid })).toEqual(invalid)

    // A correctly SIGNED cursor whose id contains '/' (it would have thrown inside Firestore).
    const payload = Buffer.from(JSON.stringify({ v: 1, k: 'registrations', s: 1_800_000_000, n: 0, id: 'a/b' })).toString('base64url')
    const slashed = `${payload}.${keyedId('attendee-list-cursor', `registrations\u0000${A}\u0000${payload}`)}`
    expect(await get('registrations', { cursor: slashed })).toEqual(invalid)

    as(B)
    expect(await get('registrations', { cursor: valid })).toEqual(invalid)                    // cross-attendee
  }, T)

  it('records deleted between requests neither restart the list nor duplicate it', async () => {
    as(A)
    const expected = order(regA).map(r => r.id)
    const page1 = await get('registrations', { limit: '50' })
    const ids1  = (page1.body.items as Item[]).map(r => r.registrationId as string)
    expect(ids1).toEqual(expected.slice(0, 50))

    // Delete the record the cursor points at AND the next one, then continue.
    const gone = [expected[49], expected[50]]
    const saved = await Promise.all(gone.map(id => adminDb.doc(`registrations/${id}`).get()))
    for (const id of gone) await adminDb.doc(`registrations/${id}`).delete()
    try {
      const page2 = await get('registrations', { limit: '50', cursor: String(page1.body.nextCursor) })
      const ids2  = (page2.body.items as Item[]).map(r => r.registrationId as string)
      expect(ids2[0]).toBe(expected[51])                       // resumed in place — not page one
      expect(ids2.some(id => ids1.includes(id))).toBe(false)   // no duplicates
      expect(ids2).not.toContain(expected[50])
    } finally {
      for (const s of saved) await s.ref.set(s.data()!)
    }
  }, T)
})
