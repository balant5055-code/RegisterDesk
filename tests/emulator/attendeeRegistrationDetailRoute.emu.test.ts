// M2-2 — GET /api/attendee/registrations/[id] against the REAL Firestore emulator: the real
// route + the real M2-1 service. Only the attendee session is stubbed (its cookie reader needs a
// request context; the session itself is covered by attendeeOtpAuth.emu). PRIVATE namespace
// (adr<pid>); every document written is deleted in afterAll, which runs even on failure.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `adr${process.pid}`

const h = vi.hoisted(() => ({ session: null as null | { sessionId: string; email: string; normalizedEmail: string } }))
vi.mock('@/lib/attendee/auth', async orig => ({
  ...(await orig<typeof import('@/lib/attendee/auth')>()),
  requireAttendee:       async () => h.session,
  verifyAttendeeSession: async () => h.session,
}))

const A = `${P}-a@rd.test`
const B = `${P}-b@rd.test`
const EV = `${P}-ev`

describeEmu('M2-2 · registration detail route (real emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let GET: typeof import('@/app/api/attendee/registrations/[id]/route').GET
  const written: string[] = []
  const id = (s: string) => `${P}-${s}`
  const as = (email: string | null) => { h.session = email ? { sessionId: 'x'.repeat(64), email, normalizedEmail: email } : null }
  async function call(regId: string) {
    const res = await GET(new Request(`http://x/api/attendee/registrations/${encodeURIComponent(regId)}`), { params: Promise.resolve({ id: regId }) })
    return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() as Record<string, unknown> }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ GET } = await import('@/app/api/attendee/registrations/[id]/route'))
    const put = async (path: string, data: Record<string, unknown>) => { await db.doc(path).set(data); written.push(path) }
    await put(`events/${EV}`, {
      slug: EV, lifecycleStatus: 'published', organizerUid: `${P}-ORG`,
      eventDetails: { info: { name: 'Route QA Event' }, venue: { type: 'online', physical: {}, online: { platform: 'zoom', meetingUrl: `https://z.example/${P}-MEETING`, passcode: `${P}-PASS` } } },
    })
    const base = (email: string, extra: Record<string, unknown> = {}) => ({
      attendee: { name: 'QA', email, formResponses: { secret: `${P}-FORM` } }, eventSlug: EV, eventName: 'Route QA Event', passId: 'p1', passName: 'General',
      organizerUid: `${P}-ORG`, status: 'confirmed', paymentStatus: 'paid', amount: 12_300, paymentId: `pay_${P}`, razorpayOrderId: `order_${P}`,
      refundClaim: { by: `${P}-ADMIN` }, checkedIn: false, checkedInBy: `${P}-OPERATOR`, ticketCode: 'RD-ROUTEQA1', registeredAt: new Date('2026-10-01T00:00:00Z'), ...extra,
    })
    await put(`registrations/${id('a')}`, base(A))                                  // guest: no uid at all
    await put(`registrations/${id('a-refunded')}`, base(A, { paymentStatus: 'refunded', refundAmount: 12_300, refundId: `rfnd_${P}` }))
    await put(`registrations/${id('a-partial')}`,  base(A, { gatewayRefundedPaise: 4_500 }))
    await put(`registrations/${id('a-waitlisted')}`, base(A, { status: 'waitlisted' }))
    await put(`registrations/${id('a-pendpay')}`,  base(A, { status: 'pending_payment' }))
    await put(`registrations/${id('a-checkedin')}`, base(A, { status: 'checked_in' }))
    await put(`registrations/${id('a-capt')}`, base(A, { paymentStatus: 'captured', updatedAt: new Date('2026-10-02T00:00:00Z') }))
    const noStatus = base(A) as Record<string, unknown>; delete noStatus.status
    await put(`registrations/${id('a-nostatus')}`, noStatus)
    await put(`registrations/${id('b')}`, base(B))
  }, T)

  afterAll(async () => {
    if (!db) return
    for (const p of written) await db.recursiveDelete(db.doc(p)).catch(() => null)
  }, T)

  it('no attendee session → 401, no-store', async () => {
    as(null)
    expect(await call(id('a'))).toEqual({ status: 401, cache: 'no-store, private', body: { error: 'Unauthorized' } })
  }, T)

  it('attendee A retrieves their own (guest) registration', async () => {
    as(A)
    const r = await call(id('a'))
    expect(r.status).toBe(200)
    expect(r.cache).toBe('no-store, private')
    expect(r.body.registration).toMatchObject({
      registrationId: id('a'), paymentStatusLabel: 'Paid',
      ticket: { label: 'Confirmed', pageUrl: `/tickets/${id('a')}` },
      attendee: { email: A }, event: { name: 'Route QA Event', publiclyVisible: true, location: { type: 'online', onlinePlatform: 'Zoom' } },
    })
  }, T)

  it('attendee B gets the SAME 404 (status, body, headers) for A\'s registration as for a nonexistent or malformed id', async () => {
    as(B)
    const unauthorized = await call(id('a'))
    const nonexistent  = await call(id('nope'))
    const malformed    = await call('a/b')
    expect(unauthorized).toEqual({ status: 404, cache: 'no-store, private', body: { error: 'Not found' } })
    expect(unauthorized).toStrictEqual(nonexistent)
    expect(unauthorized).toStrictEqual(malformed)
    expect((await call(id('b'))).status).toBe(200)                 // B's own still works
  }, T)

  it('a voided (refunded) registration: M0 label, no ticket link, payment wording from the label; no validity booleans (M-4)', async () => {
    as(A)
    const reg = (await call(id('a-refunded'))).body.registration as { ticket: Record<string, unknown> }
    expect(reg).toMatchObject({
      paymentStatusLabel: 'Refunded', ticket: { label: 'Refunded', note: 'This ticket is no longer valid for entry.', pageUrl: null },
    })
    expect(Object.keys(reg.ticket).sort()).toEqual(['label', 'note', 'pageUrl'])
  }, T)

  it('H-1: full and partial refunds — the HTTP body has no ₹ and no M0 note; M0 validity is unchanged', async () => {
    as(A)
    const { ticketValidity } = await import('@/lib/registrations/ticketValidity')
    for (const [k, m0Note, note] of [
      ['a-refunded', /refunded \(₹123\)/,       'This ticket is no longer valid for entry.'],
      ['a-partial',  /Partially refunded: ₹45/, 'This ticket is valid for entry.'],
    ] as const) {
      const raw = (await db.doc(`registrations/${id(k)}`).get()).data()!
      const m0 = ticketValidity(raw as never)
      expect(m0.note, k).toMatch(m0Note)                            // M0 itself still carries the amount
      const res = await GET(new Request(`http://x/api/attendee/registrations/${id(k)}`), { params: Promise.resolve({ id: id(k) }) })
      const text = await res.text()                                  // the actual HTTP bytes
      expect(res.status, k).toBe(200)
      // M2-5 — ₹ appears ONLY in refunds.line (the registrations-list wording, by design); nowhere else in the body
      const { refunds, ...rest } = (JSON.parse(text) as { registration: { refunds: { line: unknown } } & Record<string, unknown> }).registration
      expect(JSON.stringify(rest), k).not.toContain('₹')
      expect(typeof refunds.line, k).toBe('string')
      expect(text, k).not.toMatch(m0Note)                           // M0's amount-bearing note: nowhere
      const t = (JSON.parse(text) as { registration: { ticket: Record<string, unknown> } }).registration.ticket
      // M2-3 — the refund WORDING now lives in the payment summary (payment.refundLabel); the ticket never carries it
      expect(JSON.stringify(t), k).not.toMatch(/Partially refunded|refunded \(/)
      expect({ k, label: t.label }).toEqual({ k, label: m0.label })                       // M0 label, allow-listed
      expect(Object.keys(t).sort(), k).toEqual(['label', 'note', 'pageUrl'])            // M-4: no valid / voided
      expect(t.note, k).toBe(note)
    }
  }, T)

  it('H-2/M-2: waitlisted / unexpected / missing status — M0 says valid, but the HTTP body says "not currently valid", no raw label, no ticket link', async () => {
    as(A)
    const { ticketValidity } = await import('@/lib/registrations/ticketValidity')
    const { attendeeTicketUrl } = await import('@/lib/attendee/data')
    for (const [k, label] of [
      ['a',           'Confirmed'],
      ['a-waitlisted','Waitlisted'],
      ['a-pendpay',   'Payment pending'],      // M2-7 · #2 — M0's raw label worded; still NOT valid, no link (asserted below)
      ['a-checkedin', 'Status unavailable'],
      ['a-nostatus',  'Status unavailable'],
    ] as const) {
      const raw = (await db.doc(`registrations/${id(k)}`).get()).data()!
      const m0 = ticketValidity(raw as never)
      const res = await GET(new Request(`http://x/api/attendee/registrations/${id(k)}`), { params: Promise.resolve({ id: id(k) }) })
      const text = await res.text()
      expect(res.status, k).toBe(200)
      expect(text, k).not.toContain('₹')
      const body = JSON.parse(text) as { registration: { ticket: Record<string, unknown> } & Record<string, unknown> }
      const t = body.registration.ticket
      // data minimization: the registration status is NOT in the HTTP body at all
      expect('status' in body.registration, k).toBe(false)
      for (const s of ['pending_payment', 'checked_in', '"waitlisted"', '"confirmed"', '"unknown"']) expect(text, `${k}: ${s}`).not.toContain(s)
      expect({ k, pageUrl: t.pageUrl }).toEqual({ k, pageUrl: attendeeTicketUrl(id(k), raw) })
      // M-4: M0 says valid=true for every one of these internally; the body carries no validity boolean
      expect(Object.keys(t).sort(), k).toEqual(['label', 'note', 'pageUrl'])
      expect(text, k).not.toMatch(/"valid"\s*:|"voided"\s*:/)
      expect(m0.voided, k).toBe(false)
      expect({ k, label: t.label, note: t.note }).toEqual({ k, label,
        note: k === 'a' ? 'This ticket is valid for entry.' : 'This ticket is not currently valid for entry.' })
      if (k !== 'a') expect({ k, m0Valid: m0.valid, pageUrl: t.pageUrl }).toEqual({ k, m0Valid: true, pageUrl: null })
    }
  }, T)

  it('M-3: the HTTP body has no raw paymentStatus, updatedAt or pass.id — only paymentStatusLabel + an allow-listed paymentTone', async () => {
    as(A)
    for (const [k, label, tone] of [
      ['a',          'Paid',                       'ok'],
      ['a-refunded', 'Refunded',                   'refund'],
      ['a-capt', 'Payment status unavailable', 'unknown'],
    ] as const) {
      const res = await GET(new Request(`http://x/api/attendee/registrations/${id(k)}`), { params: Promise.resolve({ id: id(k) }) })
      const text = await res.text()
      expect(res.status, k).toBe(200)
      const r = (JSON.parse(text) as { registration: Record<string, unknown> & { pass: object } }).registration
      expect(Object.keys(r).sort(), k).toEqual(['attendee', 'event', 'paidAt', 'paidAtSource', 'pass', 'payment', 'paymentStatusLabel', 'paymentTone', 'refunds', 'registeredAt', 'registrationId', 'ticket', 'ticketCode'])   // PAID_AT-2 pair + M2-3 payment
      expect(Object.keys((r as { payment: object }).payment).sort(), k).toEqual(['amountPaise', 'currency', 'history', 'kind', 'methodLabel', 'netPaise', 'refundLabel', 'refundedPaise'])
      expect(Object.keys(r.pass), k).toEqual(['name'])
      expect(Object.keys(r.ticket as object).sort(), k).toEqual(['label', 'note', 'pageUrl'])   // M-4
      expect({ k, label: r.paymentStatusLabel, tone: r.paymentTone }).toEqual({ k, label, tone })
      for (const raw of ['captured', '"paid"', '"refunded"', '2026-10-02', '"p1"']) expect(text, `${k}: ${raw}`).not.toContain(raw)
    }
  }, T)

  it('the HTTP body carries no internal payment, refund, organizer, check-in, form or meeting value', async () => {
    as(A)
    for (const k of ['a', 'a-refunded']) {
      const text = JSON.stringify((await call(id(k))).body)
      for (const s of [`${P}-ORG`, `${P}-FORM`, `pay_${P}`, `order_${P}`, `rfnd_${P}`, `${P}-ADMIN`, `${P}-OPERATOR`, `${P}-MEETING`, `${P}-PASS`,
        'organizerUid', 'formResponses', 'paymentId', 'refundClaim', 'checkedInBy', '"amount"']) {
        expect(text, `${k}: ${s}`).not.toContain(s)
      }
      // M2-3 — the charged amount (12300) appears ONLY as the payment summary amounts
      const { payment, ...rest } = ((await call(id(k))).body.registration) as { payment: unknown } & Record<string, unknown>
      expect(JSON.stringify(rest), k).not.toContain('12300')
      expect(payment, k).toMatchObject({ amountPaise: 12300 })
    }
  }, T)
})
