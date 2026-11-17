// M2-2 — GET /api/attendee/registrations/[id]: the transport around the M2-1 service.
// Real route + real service (ownership, allow-list, M0 validity); doubles only for the attendee
// session and Firestore reads. Proves: 401 without a session, the uniform 404, no-store on every
// response, a generic 500, and that nothing in the request can name an owner.

import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  session: null as null | { sessionId: string; email: string; normalizedEmail: string },
  docs:    {} as Record<string, Record<string, unknown> | undefined>,
  fail:    false,
  errors:  [] as unknown[][],
}))
vi.mock('@/lib/attendee/auth', () => ({ requireAttendee: async () => h.session }))
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: {
    collection: (c: string) => ({
      doc: (id: string) => ({
        get: async () => {
          if (h.fail) throw new Error(`firestore exploded reading ${c}/${id} for asha@example.test`)
          const d = h.docs[`${c}/${id}`]
          return { exists: d !== undefined, id, data: () => d }
        },
      }),
      // M2-4 — the refund-history queries: equality on one field, served from the same in-memory docs
      where: (field: string, _op: string, value: unknown) => ({ limit: () => ({ get: async () => {
        const docs = Object.entries(h.docs).filter(([p, d]) => p.startsWith(`${c}/`) && (d as Record<string, unknown> | undefined)?.[field] === value)
        return { size: docs.length, docs: docs.map(([p, d]) => ({ id: p.slice(c.length + 1), data: () => d })) }
      } }) }),
    }),
  },
}))

import { GET } from '@/app/api/attendee/registrations/[id]/route'

const ID = '0c7d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f'
const OTHER = '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a'
const SLUG = 'qa-marathon-2099'
const A = 'asha@example.test'
const B = 'bala@example.test'

const reg = (email: string, over: Record<string, unknown> = {}) => ({
  id: ID, eventSlug: SLUG, eventName: 'QA Marathon', passId: 'p1', passName: '10K',
  organizerUid: 'ORG_SECRET', uid: undefined,                                     // a GUEST registration: no account uid
  attendee: { name: 'Asha', email, phone: '+910000000000', formResponses: { q: 'FORM_SECRET' } },
  status: 'confirmed', paymentStatus: 'paid', amount: 99_900, paymentId: 'pay_SECRET', razorpayOrderId: 'order_SECRET',
  refundId: 'rfnd_SECRET', refundClaim: { by: 'ADMIN_SECRET' }, checkedIn: false, checkedInBy: 'OPERATOR_SECRET',
  ticketCode: 'RD-QAQA2345', registeredAt: { toMillis: () => Date.parse('2026-10-01T00:00:00Z') },
  ...over,
})
const event = {
  slug: SLUG, lifecycleStatus: 'published', organizerUid: 'ORG_SECRET',
  eventDetails: {
    info: { name: 'QA Marathon' },
    venue: { type: 'online', physical: {}, online: { platform: 'zoom', meetingUrl: 'https://zoom.example/MEETING_SECRET', meetingId: 'MID_SECRET', passcode: 'PASS_SECRET', joinInstructions: 'JOIN_SECRET' } },
  },
}

async function call(id: string, url = `https://app.test/api/attendee/registrations/${encodeURIComponent(id)}`) {
  const res = await GET(new Request(url), { params: Promise.resolve({ id }) })
  return { status: res.status, body: await res.json() as Record<string, unknown>, cache: res.headers.get('cache-control'), text: '' }
}
const as = (email: string | null) => { h.session = email ? { sessionId: 's'.repeat(64), email, normalizedEmail: email } : null }

beforeEach(() => {
  h.docs = { [`registrations/${ID}`]: reg(A), [`events/${SLUG}`]: event }
  h.fail = false; h.errors = []; as(null)
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { h.errors.push(args) })
})

describe('GET /api/attendee/registrations/[id]', () => {
  it('no attendee session → 401 Unauthorized, no-store', async () => {
    const r = await call(ID)
    expect(r).toMatchObject({ status: 401, body: { error: 'Unauthorized' }, cache: 'no-store, private' })
  })

  it('the owner gets 200 { registration } built by the M2-1 service, no-store', async () => {
    as(A)
    const r = await call(ID)
    expect(r.status).toBe(200)
    expect(r.cache).toBe('no-store, private')
    expect(Object.keys(r.body)).toEqual(['registration'])
    expect(r.body.registration).toMatchObject({
      registrationId: ID, paymentStatusLabel: 'Paid',
      ticket: { label: 'Confirmed', note: 'This ticket is valid for entry.', pageUrl: `/tickets/${ID}` },
      attendee: { email: A }, event: { name: 'QA Marathon', publiclyVisible: true },
    })
  })

  it('data minimization: the 200 has EXACTLY the approved keys — no status, paymentStatus, updatedAt or pass.id', async () => {
    as(A)
    h.docs[`registrations/${ID}`] = reg(A, { updatedAt: { toMillis: () => Date.parse('2026-10-02T00:00:00Z') } })
    const r = await call(ID)
    const reg2 = r.body.registration as Record<string, unknown>
    for (const k of ['status', 'paymentStatus', 'updatedAt']) expect(k in reg2, k).toBe(false)
    expect(Object.keys(reg2).sort()).toEqual(['attendee', 'event', 'paidAt', 'paidAtSource', 'pass', 'payment', 'paymentStatusLabel', 'paymentTone', 'refunds', 'registeredAt', 'registrationId', 'ticket', 'ticketCode'])
    expect(Object.keys(reg2.payment as object).sort()).toEqual(['amountPaise', 'currency', 'history', 'kind', 'methodLabel', 'netPaise', 'refundLabel', 'refundedPaise'])   // M2-3
    expect(Object.keys(reg2.ticket as object).sort()).toEqual(['label', 'note', 'pageUrl'])
    for (const k of ['valid', 'voided']) expect(k in (reg2.ticket as object), `ticket.${k}`).toBe(false)   // M-4
    expect(Object.keys(reg2.event as object).sort()).toEqual(['imageUrl', 'location', 'name', 'publicUrl', 'publiclyVisible', 'schedule', 'slug', 'timing'])
    expect(Object.keys(reg2.attendee as object).sort()).toEqual(['email', 'name', 'phone'])
    expect(Object.keys(reg2.pass as object)).toEqual(['name'])
    const json = JSON.stringify(r.body)
    expect(json).not.toContain('2026-10-02')                // the stored updatedAt
    expect(json).not.toContain('"p1"')                      // the stored passId
  })

  // M-3 — the raw payment status never reaches the browser; only the label (text) and a tone
  // from the allow-list (styling).
  const TONES = ['ok', 'pending', 'refund', 'muted', 'unknown']
  it.each([
    // [stored paymentStatus, expected label, expected tone]
    ['paid',           'Paid',                       'ok'],
    ['not_required',   'No payment needed',          'muted'],
    ['pending',        'Payment pending',            'pending'],
    ['refund_pending', 'Refund in progress',         'pending'],
    ['refunded',       'Refunded',                   'refund'],
    ['captured',       'Payment status unavailable', 'unknown'],
    ['authorized',     'Payment status unavailable', 'unknown'],
    ['failed',         'Payment status unavailable', 'unknown'],
    ['PAID',           'Payment status unavailable', 'unknown'],
    ['bg-red-500',     'Payment status unavailable', 'unknown'],
    [7,                'Payment status unavailable', 'unknown'],
    [null,             'Payment status unavailable', 'unknown'],
    [undefined,        'Payment status unavailable', 'unknown'],
    [{ s: 'paid' },    'Payment status unavailable', 'unknown'],
  ] as const)('paymentStatus %j → label %s, tone %s; the raw value never reaches the browser', async (stored, label, tone) => {
    as(A)
    h.docs[`registrations/${ID}`] = reg(A, { paymentStatus: stored })
    const r = await call(ID)
    expect(r.status).toBe(200)
    const reg2 = r.body.registration as Record<string, unknown>
    expect('paymentStatus' in reg2).toBe(false)
    expect(reg2.paymentStatusLabel).toBe(label)
    expect(reg2.paymentTone).toBe(tone)
    expect(TONES).toContain(reg2.paymentTone)
    const json = JSON.stringify(r.body)
    for (const raw of ['captured', 'authorized', 'failed', '"PAID"', 'bg-red-500', '"paid"', 'not_required', 'refund_pending', '"refunded"']) expect(json).not.toContain(raw)
  })

  it.each([
    ['pending_payment',   'pending_payment',   'Payment pending',    'This ticket is not currently valid for entry.'],   // M2-7 · #2
    ['checked_in',        'checked_in',        'Status unavailable', 'This ticket is not currently valid for entry.'],
    ['waitlisted',        'waitlisted',        'Waitlisted',         'This ticket is not currently valid for entry.'],
    ['an unknown status', 'zz_internal_state', 'Status unavailable', 'This ticket is not currently valid for entry.'],
    ['a non-string status', 7,                 'Status unavailable', 'This ticket is not currently valid for entry.'],
    ['confirmed',         'confirmed',         'Confirmed',          'This ticket is valid for entry.'],
    ['cancelled (voided)', 'cancelled',        'Cancelled',          'This ticket is no longer valid for entry.'],
  ] as const)('status %s: never in the serialized response; ticket label + note correct', async (_c, status, label, note) => {
    as(A)
    h.docs[`registrations/${ID}`] = reg(A, { status })
    const r = await call(ID)
    expect(r.status).toBe(200)
    const json = JSON.stringify(r.body)
    const reg2 = r.body.registration as { ticket: { label: string; note: string } } & Record<string, unknown>
    expect('status' in reg2).toBe(false)
    if (typeof status === 'string') expect(json).not.toContain(`"${status}"`)              // the raw value, as a JSON string
    for (const raw of ['pending_payment', 'checked_in', 'zz_internal_state', '"waitlisted"', '"unknown"']) expect(json).not.toContain(raw)
    expect(reg2.ticket.label).toBe(label)
    expect(reg2.ticket.note).toBe(note)
  })

  it('a GUEST registration (no account uid) is reachable through its verified-email session', async () => {
    as(A)
    expect(h.docs[`registrations/${ID}`]?.uid).toBeUndefined()
    expect((await call(ID)).status).toBe(200)
  })

  it('another attendee\'s registration → EXACTLY the same 404 as a nonexistent one (status, body, headers)', async () => {
    as(B)
    const unauthorized = await call(ID)
    const nonexistent  = await call(OTHER)
    expect(unauthorized).toEqual({ status: 404, body: { error: 'Not found' }, cache: 'no-store, private', text: '' })
    expect(unauthorized).toStrictEqual(nonexistent)
  })

  it.each([['slash', 'a/b'], ['dot-dot', '..'], ['reserved', '__x__'], ['empty', ''], ['oversized', 'x'.repeat(1_600)]])(
    'malformed id (%s) → the same uniform 404', async (_l, id) => {
      as(A)
      expect(await call(id)).toEqual({ status: 404, body: { error: 'Not found' }, cache: 'no-store, private', text: '' })
    })

  it('a registration with no owner email → the same 404 (never a match on empty)', async () => {
    as(A)
    h.docs[`registrations/${ID}`] = reg('')
    expect(await call(ID)).toEqual({ status: 404, body: { error: 'Not found' }, cache: 'no-store, private', text: '' })
  })

  it('nothing in the request can name an owner: an email / uid / order id in the query is ignored', async () => {
    as(B)
    const r = await call(ID, `https://app.test/api/attendee/registrations/${ID}?email=${encodeURIComponent(A)}&uid=x&orderId=order_SECRET&paymentId=pay_SECRET`)
    expect(r.status).toBe(404)                          // still B's session → still not B's registration
    as(A)
    expect((await call(ID, `https://app.test/api/attendee/registrations/${ID}?email=${encodeURIComponent(B)}`)).status).toBe(200)
  })

  it('a Firestore / service failure → generic 500, no-store, with no id, email or internal detail', async () => {
    as(A)
    h.fail = true
    const r = await call(ID)
    expect(r).toEqual({ status: 500, body: { error: 'Failed to load' }, cache: 'no-store, private', text: '' })
    const logged = JSON.stringify(h.errors)
    expect(logged).toContain('"error":"Error"')                 // logged by error NAME only
    for (const s of [ID, A, 'exploded', 'registrations/']) expect(logged, s).not.toContain(s)
  })

  it.each([
    ['FULL refund',    { paymentStatus: 'refunded', refundAmount: 50_000 },  { label: 'Refunded',  pageUrl: null },          'This ticket is no longer valid for entry.', /refunded \(₹500\)/],
    ['PARTIAL refund', { gatewayRefundedPaise: 20_000 },                     { label: 'Confirmed', pageUrl: `/tickets/${ID}` }, 'This ticket is valid for entry.',           /Partially refunded: ₹200/],
  ] as const)('H-1 %s: the M0 amount-bearing note is NOT forwarded; label + link kept; no ₹ anywhere', async (_l, over, ticket, note, m0Note) => {
    as(A)
    h.docs[`registrations/${ID}`] = reg(A, over)
    // the M0 note for this state really does carry an amount (else this test proves nothing)
    const { ticketValidity } = await import('@/lib/registrations/ticketValidity')
    expect(ticketValidity(h.docs[`registrations/${ID}`] as never).note).toMatch(m0Note)
    const r = await call(ID)
    expect(r.status).toBe(200)
    expect(r.cache).toBe('no-store, private')
    expect((r.body.registration as { ticket: unknown }).ticket).toEqual({ ...ticket, note })
    const text = JSON.stringify(r.body)
    // M2-5 — ₹ appears ONLY in refunds.line: the registrations-list wording, by design; nowhere else in the body
    const { refunds, ...rest } = r.body.registration as { refunds: { line: unknown } } & Record<string, unknown>
    expect(JSON.stringify(rest)).not.toContain('₹')
    expect(typeof refunds.line === 'string' && refunds.line).toBeTruthy()
    expect(text).not.toMatch(m0Note)                                          // M0's amount-bearing note: nowhere
    // M2-3 — the refund WORDING now legitimately lives in the payment summary (payment.refundLabel); the ticket never carries it
    expect(JSON.stringify((r.body.registration as { ticket: unknown }).ticket)).not.toMatch(/Partially refunded|refunded \(/)
  })

  // H-2 / M-2 — REAL M0 output through the real service and the route. M0 says `valid` for
  // waitlisted and unexpected statuses (the gate blocks only cancelled/pending/rejected/refunded)
  // and uses the RAW status as the label for unexpected ones; the response must do neither.
  const VALID = 'This ticket is valid for entry.', VOIDED = 'This ticket is no longer valid for entry.', INVALID = 'This ticket is not currently valid for entry.'
  it.each([
    // [case, registration fields, label, note, pageUrl?]
    ['confirmed',                     {},                                                  'Confirmed',          VALID,   true],
    ['waitlisted (M0 valid)',         { status: 'waitlisted' },                            'Waitlisted',         INVALID, false],
    ['pending_payment (M0 valid)',    { status: 'pending_payment' },                       'Payment pending',    INVALID, false],   // M2-7 · #2
    ['checked_in (M0 valid)',         { status: 'checked_in' },                            'Status unavailable', INVALID, false],
    ['missing status (M0 valid)',     { status: undefined },                               'Status unavailable', INVALID, false],
    ['non-string status (M0 valid)',  { status: 7 },                                       'Status unavailable', INVALID, false],
    ['pending',                       { status: 'pending' },                               'Pending',            INVALID, false],
    ['rejected',                      { status: 'rejected' },                              'Not approved',       INVALID, false],
    ['cancelled (voided)',            { status: 'cancelled' },                             'Cancelled',          VOIDED,  false],
    ['FULL refund (voided)',          { paymentStatus: 'refunded', refundAmount: 50_000 }, 'Refunded',           VOIDED,  false],
    ['refund in progress',            { paymentStatus: 'refund_pending' },                 'Confirmed · refund in progress',  VALID,   true],
    ['waitlisted, refund in progress',{ status: 'waitlisted', paymentStatus: 'refund_pending' }, 'Waitlisted · refund in progress', INVALID, false],
  ] as const)('H-2/M-2/M-4 %s: safe label + note; M0 pageUrl unchanged; NO valid / voided booleans', async (_c, over, label, note, hasPage) => {
    as(A)
    h.docs[`registrations/${ID}`] = reg(A, over)
    const { attendeeTicketUrl } = await import('@/lib/attendee/data')
    const raw = h.docs[`registrations/${ID}`] as never
    const r = await call(ID)
    expect(r.status).toBe(200)
    expect(r.cache).toBe('no-store, private')
    const t = (r.body.registration as { ticket: Record<string, unknown> }).ticket
    expect(t).toEqual({ pageUrl: attendeeTicketUrl(ID, raw), label, note })   // exactly these keys — no validity booleans (M-4)
    expect(t.pageUrl).toBe(hasPage ? `/tickets/${ID}` : null)
    const text = JSON.stringify(r.body.registration && { ticket: t })
    for (const s of ['pending_payment', 'checked_in', '₹']) expect(text).not.toContain(s)
  })

  // M-4 — M0's gate verdict is NOT the attendee's statement of entry validity: for these states M0
  // says valid (or voided), and the response must carry no boolean that could contradict the note.
  it.each([
    // [case, registration fields, M0 valid, M0 voided, note]
    ['waitlisted',      { status: 'waitlisted' },                            true,  false, INVALID],
    ['pending_payment', { status: 'pending_payment' },                       true,  false, INVALID],
    ['checked_in',      { status: 'checked_in' },                            true,  false, INVALID],
    ['missing status',  { status: undefined },                               true,  false, INVALID],
    ['cancelled',       { status: 'cancelled' },                             false, true,  VOIDED],
    ['FULL refund',     { paymentStatus: 'refunded', refundAmount: 50_000 }, false, true,  VOIDED],
    ['confirmed',       {},                                                  true,  false, VALID],
  ] as const)('M-4 %s: M0 says valid=%s voided=%s internally, but the response has NO valid/voided — only the approved note', async (_c, over, m0Valid, m0Voided, note) => {
    as(A)
    h.docs[`registrations/${ID}`] = reg(A, over)
    const { ticketValidity } = await import('@/lib/registrations/ticketValidity')
    const m0 = ticketValidity(h.docs[`registrations/${ID}`] as never)
    expect({ valid: m0.valid, voided: m0.voided }).toEqual({ valid: m0Valid, voided: m0Voided })   // M0 itself is unchanged
    const r = await call(ID)
    expect(r.status).toBe(200)
    const reg2 = r.body.registration as Record<string, unknown> & { ticket: Record<string, unknown> }
    expect('valid' in reg2.ticket).toBe(false)
    expect('voided' in reg2.ticket).toBe(false)
    expect(reg2.ticket.note).toBe(note)
    const json = JSON.stringify(r.body)
    expect(json).not.toMatch(/"valid"\s*:|"voided"\s*:/)                          // no validity boolean anywhere
    for (const k of ['status', 'paymentStatus']) expect(k in reg2, k).toBe(false)  // no raw status either
    expect(['ok', 'pending', 'refund', 'muted', 'unknown']).toContain(reg2.paymentTone)
  })

  it('every recognised M0 label passes through unchanged; anything else reads "Status unavailable"', async () => {
    const { attendeeTicketLabel, KNOWN_TICKET_LABELS } = await import('@/lib/attendee/ticketNote')
    for (const l of ['Confirmed', 'Waitlisted', 'Pending', 'Not approved', 'Refunded', 'Cancelled', 'Refund in progress', 'Confirmed · refund in progress', 'Waitlisted · refund in progress']) {
      expect(KNOWN_TICKET_LABELS.has(l)).toBe(true)
      expect(attendeeTicketLabel(l)).toBe(l)
    }
    expect(KNOWN_TICKET_LABELS.size).toBe(9)
    for (const bad of ['confirmed', 'Confirmed ', '', 'Refunded (₹5)', 'Confirmed · refund in progress!', undefined, null, 0, true, {}, ['Confirmed'],
      'Pending_payment', 'pending payment', 'payment pending', 'Payment pending ', ' pending_payment', 'pending_payment ']) {
      expect(attendeeTicketLabel(bad), JSON.stringify(bad)).toBe('Status unavailable')
    }
    // M2-7 · #2 — the ONE alias: M0's raw "pending_payment" label is worded "Payment pending"; idempotent for the browser
    expect(attendeeTicketLabel('pending_payment')).toBe('Payment pending')
    expect(attendeeTicketLabel('Payment pending')).toBe('Payment pending')
  })

  it('every label M0 produces for every STORED status is recognised (no drift between M0 and the allow-list)', async () => {
    const { ticketValidity } = await import('@/lib/registrations/ticketValidity')
    const { KNOWN_TICKET_LABELS } = await import('@/lib/attendee/ticketNote')
    for (const status of ['confirmed', 'waitlisted', 'pending', 'rejected', 'cancelled']) {
      for (const paymentStatus of ['paid', 'not_required', 'pending', 'refund_pending', 'refunded', undefined]) {
        const { label } = ticketValidity({ status, paymentStatus } as never)
        expect(KNOWN_TICKET_LABELS.has(label), `${status}/${paymentStatus} → ${label}`).toBe(true)
      }
    }
  })

  it('the helper fails safe: only valid === true AND status === "confirmed" is "valid"', async () => {
    const { attendeeTicketNote } = await import('@/lib/attendee/ticketNote')
    expect(attendeeTicketNote({ valid: true, voided: false }, 'confirmed')).toBe(VALID)
    for (const [t, s] of [[{ valid: true, voided: false }, 'waitlisted'], [{ valid: true, voided: false }, 'Confirmed'], [{ valid: true, voided: false }, undefined],
      [{ valid: 'true', voided: false }, 'confirmed'], [{ valid: 1, voided: false }, 'confirmed'], [{}, 'confirmed'], [null, 'confirmed'], [undefined, 'confirmed']] as const) {
      expect(attendeeTicketNote(t as never, s), JSON.stringify([t, s])).toBe(INVALID)
    }
    expect(attendeeTicketNote({ valid: true, voided: true }, 'confirmed')).toBe(VOIDED)   // voided always wins
  })

  it('the 200 body carries no internal payment, refund, organizer, check-in, form or meeting field', async () => {
    as(A)
    const text = JSON.stringify((await call(ID)).body)
    for (const s of ['ORG_SECRET', 'organizerUid', 'FORM_SECRET', 'formResponses', 'pay_SECRET', 'paymentId', 'order_SECRET', 'rfnd_SECRET', 'refundId',
      'ADMIN_SECRET', 'refundClaim', 'OPERATOR_SECRET', 'checkedInBy', 'MEETING_SECRET', 'MID_SECRET', 'PASS_SECRET', 'JOIN_SECRET']) {
      expect(text, s).not.toContain(s)
    }
    // M2-3 — the charged amount (99900) now appears ONLY as the payment summary's amounts; never a raw `amount` field
    expect(text).not.toContain('"amount"')
    const { payment, ...rest } = ((await call(ID)).body.registration) as { payment: unknown } & Record<string, unknown>
    expect(JSON.stringify(rest)).not.toContain('99900')
    expect(payment).toMatchObject({ amountPaise: 99900 })
  })
})
