// M2-1 — getAttendeeRegistrationDetail: ownership, uniform not-found, allow-list, M0 validity,
// event content through the public boundary. Firestore is a double (registration + event docs
// by path); the REAL helpers run: ticketValidity, attendeeTicketUrl, isPubliclyViewable,
// eventImageUrls, ONLINE_PLATFORM_LABELS, classifyEventTiming, normalizeEmail, isValidDocId.

import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  docs:  {} as Record<string, Record<string, unknown> | undefined>,
  reads: [] as string[],
  fail:  false,
}))
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: {
    collection: (c: string) => ({
      doc: (id: string) => ({
        get: async () => {
          const path = `${c}/${id}`
          h.reads.push(path)
          if (h.fail) throw new Error('firestore unavailable')
          const d = h.docs[path]
          return { exists: d !== undefined, id, data: () => d }
        },
      }),
      // M2-4 — the refund-history queries: equality on one field, served from the same in-memory docs
      where: (field: string, _op: string, value: unknown) => ({ limit: () => ({ get: async () => {
        h.reads.push(`${c}?${field}==${String(value)}`)
        if (h.fail) throw new Error('firestore unavailable')
        const docs = Object.entries(h.docs).filter(([p, d]) => p.startsWith(`${c}/`) && (d as Record<string, unknown> | undefined)?.[field] === value)
        return { size: docs.length, docs: docs.map(([p, d]) => ({ id: p.slice(c.length + 1), data: () => d })) }
      } }) }),
    }),
  },
}))

import { getAttendeeRegistrationDetail, type AttendeeRegistrationDetail } from '@/lib/attendee/registrationDetail'

const ID = 'c1b6f3a2-4d5e-4f60-9a7b-8c9d0e1f2a3b'
const SLUG = 'city-marathon-2099'
const NOW = new Date('2099-01-01T00:00:00.000Z')
const ts = (iso: string) => ({ toMillis: () => Date.parse(iso) })

/** A registration carrying EVERY kind of internal field that must never leave the service. */
const reg = (over: Record<string, unknown> = {}) => ({
  id: ID, eventSlug: SLUG, eventName: 'City Marathon (copied)', passId: 'p-10k', passName: '10K',
  organizerUid: 'ORG_UID_SECRET', uid: 'FIREBASE_UID_SECRET',
  attendee: { name: 'Asha R', email: 'asha@example.test', phone: '+91 99999 00000', formResponses: { tshirt: 'M', medical: 'MEDICAL_SECRET' } },
  status: 'confirmed', paymentStatus: 'paid', amount: 50_000, attendeeFeePaise: 1_234,
  paymentId: 'pay_SECRET', razorpayOrderId: 'order_SECRET', paymentOrderId: 'order_SECRET2', paymentProvider: 'razorpay',
  refundClaim: { by: 'ADMIN_SECRET' }, manualRefunds: { recipient: 'RECIPIENT_SECRET' },
  ticketCode: 'RD-ABCD2345', ticket: { qrValue: `RD:${SLUG}:${ID}:RD-ABCD2345` },
  checkedIn: false, checkedInBy: 'OPERATOR_SECRET', emailStatus: 'sent', couponCode: 'COUPON_SECRET',
  registeredAt: ts('2026-10-01T10:00:00.000Z'), updatedAt: ts('2026-10-02T11:00:00.000Z'),
  ...over,
})
const event = (over: Record<string, unknown> = {}, ed: Record<string, unknown> = {}) => ({
  slug: SLUG, lifecycleStatus: 'published', organizerUid: 'ORG_UID_SECRET',
  eventDetails: {
    info: { name: 'City Marathon' },
    schedule: { timezone: 'Asia/Kolkata', startDate: '2099-03-01', startTime: '05:30', endDate: '2099-03-01', endTime: '11:00' },
    venue: {
      type: 'physical',
      physical: { name: 'Stadium', addressLine1: '1 Main Rd', addressLine2: 'Gate 3', city: 'Tirupur', state: 'TN', country: 'India', pincode: '641001' },
      online: { platform: 'zoom', platformCustomName: '', meetingUrl: 'https://zoom.example/MEETING_SECRET', meetingId: 'MEETINGID_SECRET', passcode: 'PASSCODE_SECRET', revealAfterRegistration: true, joinInstructions: 'JOIN_SECRET' },
    },
    media: { coverBanner: { source: 'url', value: 'https://cdn.example/banner.jpg' }, logo: { source: 'url', value: '' } },
    ...ed,
  },
  ...over,
})

const get = (id: unknown = ID, email = 'asha@example.test') => getAttendeeRegistrationDetail(id, email, NOW)

beforeEach(() => {
  h.docs = { [`registrations/${ID}`]: reg(), [`events/${SLUG}`]: event() }
  h.reads = []; h.fail = false
})

// ─── Valid registration ──────────────────────────────────────────────────────

describe('a valid registration for its owner', () => {
  it('returns the full allow-listed detail', async () => {
    expect(await get()).toEqual<AttendeeRegistrationDetail>({
      registrationId: ID,
      ticketCode: 'RD-ABCD2345',
      status: 'confirmed',
      paymentStatus: 'paid',
      paymentStatusLabel: 'Paid',
      registeredAt: '2026-10-01T10:00:00.000Z',
      updatedAt: '2026-10-02T11:00:00.000Z',
      paidAt: null, paidAtSource: null,                       // PAID_AT-2 — a legacy registration: neither field
      payment: {                                              // M2-3 — paid ₹500 online, nothing refunded; never the fee / ids
        kind: 'online', amountPaise: 50_000, currency: 'INR', refundedPaise: 0, netPaise: null, refundLabel: null,
        methodLabel: 'Online payment', history: [{ type: 'payment', state: 'completed', amountPaise: 50_000 }],
      },
      refunds: { available: true, history: [], totals: 'consistent', line: null },   // M2-4/M2-5 — no refund records, nothing refunded
      pass: { id: 'p-10k', name: '10K' },
      attendee: { name: 'Asha R', email: 'asha@example.test', phone: '+91 99999 00000' },
      ticket: { valid: true, voided: false, label: 'Confirmed', note: null, pageUrl: `/tickets/${ID}` },
      event: {
        slug: SLUG, name: 'City Marathon', publiclyVisible: true,
        schedule: { startDate: '2099-03-01', startTime: '05:30', endDate: '2099-03-01', endTime: '11:00', timezone: 'Asia/Kolkata' },
        timing: 'upcoming',
        location: { type: 'physical', venueName: 'Stadium', address: '1 Main Rd, Gate 3', city: 'Tirupur', state: 'TN', country: 'India', onlinePlatform: null },
        imageUrl: 'https://cdn.example/banner.jpg',
        publicUrl: `/events/${SLUG}`,
      },
    })
  })

  it('reads ONLY the registration by id, its event, and (M2-4) its OWN refunds — no other query or collection', async () => {
    await get()
    expect(h.reads).toEqual([`registrations/${ID}`, `events/${SLUG}`, `registrationRefunds?registrationId==${ID}`, `manualRegistrationRefunds?registrationId==${ID}`])
  })
})

// ─── Ownership and the uniform not-found ─────────────────────────────────────

describe('ownership: one null for missing, malformed and other-attendee ids', () => {
  it.each([
    ['empty', ''], ['slash (path escape)', 'a/b'], ['number', 42], ['undefined', undefined], ['null', null], ['oversized', 'x'.repeat(1_600)],
  ])('invalid id (%s) → null, and nothing is read', async (_l, id) => {
    expect(await getAttendeeRegistrationDetail(id, 'asha@example.test', NOW)).toBeNull()   // direct: no default id
    expect(h.reads).toEqual([])
  })

  it('a nonexistent registration → null', async () => {
    expect(await get('00000000-0000-4000-8000-000000000000')).toBeNull()
  })

  it('another attendee\'s registration → the SAME null (nothing about it is disclosed)', async () => {
    const other = await get(ID, 'bob@example.test')
    const missing = await get('00000000-0000-4000-8000-000000000000', 'bob@example.test')
    expect(other).toBeNull()
    expect(other).toStrictEqual(missing)
    expect(h.reads.filter(r => r.includes('?')), 'M2-4: refunds are read only AFTER ownership').toEqual([])
  })

  it('the session email is normalized (case, surrounding whitespace) before comparing', async () => {
    expect((await get(ID, '  Asha@Example.TEST  '))?.registrationId).toBe(ID)
    h.docs[`registrations/${ID}`] = reg({ attendee: { name: 'Asha R', email: ' ASHA@example.test ' } })
    expect((await get(ID, 'asha@example.test'))?.attendee.email).toBe('asha@example.test')
  })

  it('no session email, or a registration with no owner email → null (never a match on empty)', async () => {
    expect(await get(ID, '')).toBeNull()
    expect(await get(ID, '   ')).toBeNull()
    expect(h.reads).toEqual([])
    h.docs[`registrations/${ID}`] = reg({ attendee: { name: 'X', email: '' } })
    expect(await get(ID, '')).toBeNull()
    h.docs[`registrations/${ID}`] = reg({ attendee: undefined })
    expect(await get(ID, 'asha@example.test')).toBeNull()
  })

  it('a Firestore failure THROWS — it is never reported as "not found"', async () => {
    h.fail = true
    await expect(get()).rejects.toThrow('firestore unavailable')
  })
})

// ─── Event content through the public boundary ───────────────────────────────

describe('event information', () => {
  it.each([
    ['missing event doc', undefined],
    ['draft event', event({ lifecycleStatus: 'draft' })],
    ['archived event', event({ lifecycleStatus: 'archived' })],
    ['taken-down event', event({ moderationStatus: 'taken_down' })],
  ])('%s → only the copied event name; no schedule, venue, image or public URL', async (_l, ev) => {
    h.docs[`events/${SLUG}`] = ev
    const d = await get()
    expect(d?.event).toEqual({
      slug: SLUG, name: 'City Marathon (copied)', publiclyVisible: false,
      schedule: null, timing: 'unscheduled', location: null, imageUrl: null, publicUrl: null,
    })
  })

  it('a completed / cancelled event is still public — details shown', async () => {
    for (const lifecycleStatus of ['completed', 'cancelled', 'registration_closed']) {
      h.docs[`events/${SLUG}`] = event({ lifecycleStatus })
      expect((await get())?.event.publiclyVisible).toBe(true)
    }
  })

  it('missing optional event fields → nulls, never undefined or empty strings', async () => {
    h.docs[`events/${SLUG}`] = event({}, { schedule: undefined, venue: undefined, media: undefined })
    const e = (await get())!.event
    expect(e).toMatchObject({ schedule: null, location: null, imageUrl: null, timing: 'unscheduled', publiclyVisible: true })
    h.docs[`events/${SLUG}`] = event({}, { schedule: { timezone: '', startDate: '', startTime: '', endDate: '', endTime: '' } })
    expect((await get())!.event.schedule).toEqual({ startDate: null, startTime: null, endDate: null, endTime: null, timezone: null })
  })

  it('only http(s) image URLs are passed on (a data: or javascript: URL is dropped)', async () => {
    for (const value of ['data:image/png;base64,AAAA', 'javascript:alert(1)', '   ']) {
      h.docs[`events/${SLUG}`] = event({}, { media: { coverBanner: { source: 'url', value }, logo: { source: 'url', value: '' } } })
      expect((await get())!.event.imageUrl).toBeNull()
    }
  })

  it('online venue: the platform LABEL only — never the meeting link, id, passcode or instructions', async () => {
    h.docs[`events/${SLUG}`] = event({}, { venue: { ...(event().eventDetails as { venue: Record<string, unknown> }).venue, type: 'online' } })
    const d = await get()
    expect(d!.event.location).toEqual({ type: 'online', venueName: null, address: null, city: null, state: null, country: null, onlinePlatform: 'Zoom' })
    const blob = JSON.stringify(d)
    for (const s of ['MEETING_SECRET', 'MEETINGID_SECRET', 'PASSCODE_SECRET', 'JOIN_SECRET']) expect(blob).not.toContain(s)
  })

  it('a custom online platform shows its own name; hybrid shows both parts', async () => {
    const base = (event().eventDetails as { venue: { physical: unknown; online: Record<string, unknown> } }).venue
    h.docs[`events/${SLUG}`] = event({}, { venue: { type: 'hybrid', physical: base.physical, online: { ...base.online, platform: 'custom', platformCustomName: 'Hopin' } } })
    expect((await get())!.event.location).toMatchObject({ type: 'hybrid', venueName: 'Stadium', onlinePlatform: 'Hopin' })
  })
})

// ─── Ticket validity = M0 ────────────────────────────────────────────────────

describe('ticket validity and the ticket page link come from M0', () => {
  it.each([
    ['confirmed + paid',       {},                                                   { valid: true,  voided: false, label: 'Confirmed' },                    true],
    ['refund in progress',     { paymentStatus: 'refund_pending' },                  { valid: true,  voided: false, label: 'Confirmed · refund in progress' }, true],
    ['partially refunded',     { gatewayRefundedPaise: 20_000 },                     { valid: true,  voided: false, label: 'Confirmed' },                    true],
    ['fully refunded',         { paymentStatus: 'refunded', refundAmount: 50_000 },  { valid: false, voided: true,  label: 'Refunded' },                     false],
    ['cancelled',              { status: 'cancelled' },                              { valid: false, voided: true,  label: 'Cancelled' },                    false],
    ['pending (approval)',     { status: 'pending', paymentStatus: 'pending' },      { valid: false, voided: false, label: 'Pending' },                      false],
    ['rejected',               { status: 'rejected' },                               { valid: false, voided: false, label: 'Not approved' },                 false],
    ['no usable code',         { ticketCode: '  ' },                                 { valid: true,  voided: false, label: 'Confirmed' },                    false],
  ])('%s', async (_l, over, expected, hasPage) => {
    h.docs[`registrations/${ID}`] = reg(over)
    const d = (await get())!
    expect(d.ticket).toMatchObject(expected)
    expect(d.ticket.pageUrl).toBe(hasPage ? `/tickets/${ID}` : null)
  })

  it('the refund notes come straight from ticketValidity', async () => {
    h.docs[`registrations/${ID}`] = reg({ paymentStatus: 'refunded', refundAmount: 50_000 })
    expect((await get())!.ticket.note).toMatch(/refunded \(₹500\)/)
    h.docs[`registrations/${ID}`] = reg({ gatewayRefundedPaise: 20_000 })
    expect((await get())!.ticket.note).toMatch(/Partially refunded: ₹200/)
  })

  it('payment status is the stored value, worded safely; unknown is never "Paid"', async () => {
    h.docs[`registrations/${ID}`] = reg({ paymentStatus: undefined })
    expect(await get()).toMatchObject({ paymentStatus: null, paymentStatusLabel: 'Payment status unavailable' })
    h.docs[`registrations/${ID}`] = reg({ paymentStatus: 'captured' })
    expect(await get()).toMatchObject({ paymentStatus: 'captured', paymentStatusLabel: 'Payment status unavailable' })
  })
})

// ─── Allow-list and redaction ────────────────────────────────────────────────

describe('only the allow-listed fields leave the service', () => {
  it('exact key sets at every level', async () => {
    const d = (await get())!
    expect(Object.keys(d).sort()).toEqual(['attendee', 'event', 'paidAt', 'paidAtSource', 'pass', 'payment', 'paymentStatus', 'paymentStatusLabel', 'refunds', 'registeredAt', 'registrationId', 'status', 'ticket', 'ticketCode', 'updatedAt'])
    expect(Object.keys(d.payment).sort()).toEqual(['amountPaise', 'currency', 'history', 'kind', 'methodLabel', 'netPaise', 'refundLabel', 'refundedPaise'])   // M2-3
    expect(Object.keys(d.attendee).sort()).toEqual(['email', 'name', 'phone'])
    expect(Object.keys(d.ticket).sort()).toEqual(['label', 'note', 'pageUrl', 'valid', 'voided'])
    expect(Object.keys(d.event).sort()).toEqual(['imageUrl', 'location', 'name', 'publicUrl', 'publiclyVisible', 'schedule', 'slug', 'timing'])
  })

  it('no internal value appears anywhere in the result', async () => {
    const blob = JSON.stringify(await get())
    for (const secret of [
      'ORG_UID_SECRET', 'FIREBASE_UID_SECRET', 'MEDICAL_SECRET', 'tshirt', 'pay_SECRET', 'order_SECRET', 'order_SECRET2',
      'ADMIN_SECRET', 'RECIPIENT_SECRET', 'OPERATOR_SECRET', 'COUPON_SECRET', 'qrValue', 'RD:city', '1234', 'razorpay', '641001',
    ]) expect(blob, secret).not.toContain(secret)
    // M2-3 — the charged amount (50000 paise) is now deliberately shown, ONLY as the payment summary's amounts
    const { payment, ...rest } = await get() as unknown as { payment: unknown } & Record<string, unknown>
    expect(JSON.stringify(rest)).not.toContain('50000')
    expect(payment).toMatchObject({ amountPaise: 50000 })
  })

  it('it is a fresh object — never the raw Firestore document', async () => {
    const d = await get()
    expect(d).not.toBe(h.docs[`registrations/${ID}`])
    expect(d).not.toHaveProperty('organizerUid')
    expect(d).not.toHaveProperty('attendee.formResponses')
  })
})
