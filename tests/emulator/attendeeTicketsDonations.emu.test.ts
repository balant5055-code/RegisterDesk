// M1-6 — the attendee tickets and donations APIs' link fields, against the REAL Firestore
// emulator and the real routes. Additive fields only: ownership, ordering and keyset pagination
// must be exactly as before.
//
// Real: GET /api/attendee/tickets and /api/attendee/donations, lib/attendee/data, M0's
// ticketValidity, lib/donations/receiptToken. Stubbed: the attendee session. PRIVATE namespace;
// every document written is deleted in afterAll (which runs even when assertions fail).

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `atd${process.pid}`

const h = vi.hoisted(() => ({ session: null as null | { sessionId: string; email: string; normalizedEmail: string } }))
vi.mock('@/lib/attendee/auth', async orig => ({
  ...(await orig<typeof import('@/lib/attendee/auth')>()),
  requireAttendee:       async () => h.session,
  verifyAttendeeSession: async () => h.session,
}))

type Json = Record<string, unknown>
const A = `${P}-a@rd.test`
const B = `${P}-b@rd.test`

// Registrations for A, newest first. [name, fields, listed as a ticket?, ticketPageUrl?]
const REGS: Array<[string, Json, boolean, boolean]> = [
  ['paid',            { status: 'confirmed', paymentStatus: 'paid', ticketCode: 'RD-T0' },            true,  true ],
  ['refund pending',  { status: 'confirmed', paymentStatus: 'refund_pending', ticketCode: 'RD-T1' },  true,  true ],
  ['fully refunded',  { status: 'confirmed', paymentStatus: 'refunded', ticketCode: 'RD-T2' },        false, false],
  ['missing code',    { status: 'confirmed', paymentStatus: 'paid' },                                  true,  false],
  ['partial refund',  { status: 'confirmed', paymentStatus: 'paid', gatewayRefundedPaise: 1_000, ticketCode: 'RD-T4' }, true, true],
  ['cancelled',       { status: 'cancelled', paymentStatus: 'paid', ticketCode: 'RD-T5' },            false, false],
]
// Donations for A, newest first. [name, fields, has receiptUrl?]
const DONS: Array<[string, Json, boolean]> = [
  ['issued receipt',  { status: 'successful', amountPaise: 50_000, receiptId: `${P}-rc-0`, receiptNumber: 'RD-DON-1' }, true ],
  ['no receipt yet',  { status: 'pending',    amountPaise: 20_000 },                                                   false],
  ['refunded',        { status: 'refunded',   amountPaise: 30_000, receiptId: `${P}-rc-2`, receiptNumber: 'RD-DON-3' }, true ],
  ['bad receipt id',  { status: 'successful', amountPaise: 10_000, receiptId: 'a/b' },                                false],
  ['issued receipt 2', { status: 'successful', amountPaise: 70_000, receiptId: `${P}-rc-4`, receiptNumber: 'RD-DON-5' }, true ],
]

describeEmu('M1-6 · attendee tickets (ticketPageUrl) and donations (receiptUrl)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let verifyReceiptToken: typeof import('@/lib/donations/receiptToken').verifyReceiptToken
  let routes: Record<'tickets' | 'donations', (r: NextRequest) => Promise<Response>>
  const written: string[] = []
  const regIds: string[] = []
  const donIds: string[] = []

  const as = (email: string | null) => { h.session = email ? { sessionId: 'x'.repeat(64), email, normalizedEmail: email } : null }
  async function all(kind: 'tickets' | 'donations', limit: number) {
    const items: Json[] = []; const sizes: number[] = []
    let cursor: string | null = null
    for (let i = 0; i < 20; i++) {
      const url = new URL(`http://x/api/attendee/${kind}`)
      url.searchParams.set('limit', String(limit)); if (cursor) url.searchParams.set('cursor', cursor)
      const res = await routes[kind](new NextRequest(url))
      expect(res.status).toBe(200)
      const body = await res.json() as Json
      items.push(...(body.items as Json[])); sizes.push((body.items as Json[]).length)
      cursor = body.nextCursor as string | null
      if (!cursor) break
    }
    return { items, sizes }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    const { Timestamp } = await import('firebase-admin/firestore')
    ;({ verifyReceiptToken } = await import('@/lib/donations/receiptToken'))
    routes = {
      tickets:   (await import('@/app/api/attendee/tickets/route')).GET,
      donations: (await import('@/app/api/attendee/donations/route')).GET,
    }
    const S0 = 1_800_000_000
    const batch = db.batch()
    const put = (path: string, data: Json) => { batch.set(db.doc(path), data); written.push(path) }
    REGS.forEach(([, f], i) => {
      const id = `${P}-r-${i}`; regIds.push(id)
      put(`registrations/${id}`, { attendee: { email: A, name: 'T' }, eventSlug: `${P}-ev`, eventName: `E${i}`, amount: 50_000, registeredAt: new Timestamp(S0 - i * 10, 0), ...f })
    })
    DONS.forEach(([, f], i) => {
      const id = `${P}-d-${i}`; donIds.push(id)
      put(`donations/${id}`, { donorEmail: A, campaignTitle: `C${i}`, createdAt: new Timestamp(S0 - i * 10, 0), ...f })
    })
    put(`registrations/${P}-r-b`, { attendee: { email: B, name: 'B' }, eventSlug: `${P}-ev`, eventName: 'B', status: 'confirmed', paymentStatus: 'paid', ticketCode: 'RD-B', registeredAt: new Timestamp(S0, 0) })
    put(`donations/${P}-d-b`, { donorEmail: B, campaignTitle: 'B', status: 'successful', amountPaise: 1, receiptId: `${P}-rc-b`, createdAt: new Timestamp(S0, 0) })
    await batch.commit()
  }, T)

  afterAll(async () => {
    if (!db) return
    for (let i = 0; i < written.length; i += 400) {
      const b = db.batch()
      for (const p of written.slice(i, i + 400)) b.delete(db.doc(p))    // none of these gets a subcollection
      await b.commit().catch(() => null)
    }
  }, T)

  it('tickets: same M0 eligibility as before; ticketPageUrl only for a valid ticket with a usable code', async () => {
    as(A)
    const { items } = await all('tickets', 2)
    const listed = REGS.map((r, i) => [r, regIds[i]] as const).filter(([r]) => r[2])
    expect(items.map(t => t.registrationId)).toEqual(listed.map(([, id]) => id))
    for (const [[name, , , hasPage], id] of listed) {
      const t = items.find(x => x.registrationId === id)!
      expect({ name, ticketPageUrl: t.ticketPageUrl }).toEqual({ name, ticketPageUrl: hasPage ? `/tickets/${id}` : null })
      if (hasPage) expect(String(t.downloadUrl)).toMatch(new RegExp(`/api/tickets/${id}/pdf\\?token=[0-9a-f]{64}$`))   // PDF unchanged
    }
    for (const t of items) expect(Object.keys(t)).not.toEqual(expect.arrayContaining(['qrValue', 'qrSvg', 'qr']))  // no QR data
  }, T)

  it('donations: receiptUrl only for a valid receipt id, carrying the token the receipt page accepts', async () => {
    as(A)
    const { items } = await all('donations', 2)
    // Attendee Auth Batch F (F4 · L-10) — only PAID donations (successful / refunded) are history: the 'pending'
    // attempt is no longer listed. Every paid row keeps exactly its previous fields and receipt link.
    const paid = DONS.map((d, i) => [d, donIds[i]] as const).filter(([[, f]]) => f.status === 'successful' || f.status === 'refunded')
    expect(items.map(d => d.donationId)).toEqual(paid.map(([, id]) => id))
    paid.forEach(([[name, f, has], id]) => {
      const d = items.find(x => x.donationId === id)!
      if (!has) { expect({ name, receiptUrl: d.receiptUrl }).toEqual({ name, receiptUrl: null }); return }
      const u = new URL(String(d.receiptUrl), 'https://app.test')
      expect(u.pathname).toBe(`/donations/receipt/${f.receiptId}`)
      expect(verifyReceiptToken(String(f.receiptId), u.searchParams.get('token')!)).toBe(true)
      expect(d).toMatchObject({ amount: f.amountPaise, status: f.status, receiptNumber: f.receiptNumber ?? null })   // existing fields unchanged
    })
  }, T)

  it('pagination (limit 2): tickets 2·2·0 and donations 2·2 (paid only)', async () => {
    as(A)
    // Tickets is a FILTERED list (P-1): its cursor marks the last SCANNED record, so after the
    // fourth ticket there are still scanned-but-ineligible rows and the final page is empty.
    expect((await all('tickets', 2)).sizes).toEqual([2, 2, 0])
    // Batch F (F4) — donations are now a filtered list too (unpaid attempts skipped while scanning): the four PAID
    // donations arrive in full pages; no row is lost or duplicated across the cursor.
    const dons = await all('donations', 2)
    expect(dons.sizes.reduce((a, b) => a + b, 0)).toBe(4)
    expect(dons.sizes.slice(0, 2)).toEqual([2, 2])
    expect(new Set(dons.items.map(d => d.donationId)).size).toBe(4)
  }, T)

  it('attendee-scoped: B sees only B\'s ticket and receipt link, never A\'s', async () => {
    as(B)
    const t = await all('tickets', 10)
    expect(t.items.map(x => x.registrationId)).toEqual([`${P}-r-b`])
    const d = await all('donations', 10)
    expect(d.items.map(x => x.donationId)).toEqual([`${P}-d-b`])
    expect(String(d.items[0].receiptUrl)).toContain(`/donations/receipt/${P}-rc-b?token=`)
    const blob = JSON.stringify([t.items, d.items])
    for (const id of [...regIds, ...donIds, `${P}-rc-0`, `${P}-rc-2`, `${P}-rc-4`]) expect(blob).not.toContain(id)
  }, T)
})
