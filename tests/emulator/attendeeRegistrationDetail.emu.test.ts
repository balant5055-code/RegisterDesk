// M2-1 — getAttendeeRegistrationDetail against the REAL Firestore emulator: ownership between two
// attendees, the uniform not-found, the allow-list (no internal field leaves), M0 consistency,
// and event content gated by the public boundary. PRIVATE namespace (ard2<pid>); every document
// written is deleted in afterAll, which runs even when assertions fail.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `ardt${process.pid}`
const A = `${P}-a@rd.test`
const B = `${P}-b@rd.test`
const EV_PUBLIC = `${P}-ev-public`
const EV_DRAFT = `${P}-ev-draft`

describeEmu('M2-1 · attendee registration detail (real emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let getDetail: typeof import('@/lib/attendee/registrationDetail').getAttendeeRegistrationDetail
  let ticketValidity: typeof import('@/lib/registrations/ticketValidity').ticketValidity
  let attendeeTicketUrl: typeof import('@/lib/attendee/data').attendeeTicketUrl
  const written: string[] = []
  const id = (s: string) => `${P}-${s}`

  const RAW: Record<string, Record<string, unknown>> = {}
  const regData = (email: string, extra: Record<string, unknown>) => ({
    attendee: { name: 'QA', email, phone: '+919800000000', formResponses: { secretAnswer: 'FORM_SECRET' } },
    eventSlug: EV_PUBLIC, eventName: 'Copied Name', passId: 'p1', passName: 'General',
    organizerUid: `${P}-ORGUID`, uid: `${P}-FBUID`, status: 'confirmed', paymentStatus: 'paid', amount: 50_000,
    paymentId: `pay_${P}`, razorpayOrderId: `order_${P}`, refundId: `rfnd_${P}`, refundClaim: { by: `${P}-ADMIN` },
    ticketCode: `RD-${P.toUpperCase().slice(0, 8)}`, checkedIn: false, checkedInBy: `${P}-OPERATOR`,
    registeredAt: new Date('2026-10-01T10:00:00Z'), updatedAt: new Date('2026-10-02T10:00:00Z'), ...extra,
  })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ getAttendeeRegistrationDetail: getDetail } = await import('@/lib/attendee/registrationDetail'))
    ;({ ticketValidity } = await import('@/lib/registrations/ticketValidity'))
    ;({ attendeeTicketUrl } = await import('@/lib/attendee/data'))
    const put = async (path: string, data: Record<string, unknown>) => { await db.doc(path).set(data); written.push(path) }

    await put(`events/${EV_PUBLIC}`, {
      slug: EV_PUBLIC, lifecycleStatus: 'published', organizerUid: `${P}-ORGUID`,
      eventDetails: {
        info: { name: 'Public Marathon' },
        schedule: { timezone: 'Asia/Kolkata', startDate: '2099-05-01', startTime: '06:00', endDate: '2099-05-01', endTime: '10:00' },
        venue: { type: 'online', physical: {}, online: { platform: 'google_meet', platformCustomName: '', meetingUrl: `https://meet.example/${P}-MEETING`, meetingId: `${P}-MID`, passcode: `${P}-PASS`, revealAfterRegistration: true, joinInstructions: '' } },
        media: { coverBanner: { source: 'url', value: 'https://cdn.example/b.jpg' }, logo: { source: 'url', value: '' } },
      },
    })
    await put(`events/${EV_DRAFT}`, { slug: EV_DRAFT, lifecycleStatus: 'draft', eventDetails: { info: { name: 'Secret Draft Name' } } })

    const regs: Record<string, Record<string, unknown>> = {
      'a-paid':     regData(A, {}),
      'a-refunded': regData(A, { paymentStatus: 'refunded', refundAmount: 50_000 }),
      'a-partial':  regData(A, { gatewayRefundedPaise: 10_000 }),
      'a-pending':  regData(A, { status: 'pending', paymentStatus: 'pending' }),
      'a-cancel':   regData(A, { status: 'cancelled' }),
      'a-draft':    regData(A, { eventSlug: EV_DRAFT }),
      'b-paid':     regData(B, {}),
    }
    for (const [k, v] of Object.entries(regs)) { RAW[k] = v; await put(`registrations/${id(k)}`, v) }
  }, T)

  afterAll(async () => {
    if (!db) return
    for (const p of written) await db.recursiveDelete(db.doc(p)).catch(() => null)
  }, T)

  it('attendee A retrieves their own registration (case-insensitive session email)', async () => {
    const d = await getDetail(id('a-paid'), A.toUpperCase())
    expect(d).toMatchObject({
      registrationId: id('a-paid'), status: 'confirmed', paymentStatus: 'paid', paymentStatusLabel: 'Paid',
      attendee: { email: A, name: 'QA', phone: '+919800000000' },
      pass: { id: 'p1', name: 'General' },
      ticket: { valid: true, voided: false, pageUrl: `/tickets/${id('a-paid')}` },
      event: { slug: EV_PUBLIC, name: 'Public Marathon', publiclyVisible: true, timing: 'upcoming', imageUrl: 'https://cdn.example/b.jpg', publicUrl: `/events/${EV_PUBLIC}` },
    })
    expect(d!.event.location).toEqual({ type: 'online', venueName: null, address: null, city: null, state: null, country: null, onlinePlatform: 'Google Meet' })
    expect(d!.registeredAt).toBe('2026-10-01T10:00:00.000Z')
  }, T)

  it('attendee B cannot retrieve A\'s registration — and it looks exactly like a nonexistent id', async () => {
    const unauthorized = await getDetail(id('a-paid'), B)
    const nonexistent  = await getDetail(id('does-not-exist'), B)
    const malformed    = await getDetail('a/b', B)
    expect(unauthorized).toBeNull()
    expect(unauthorized).toStrictEqual(nonexistent)
    expect(unauthorized).toStrictEqual(malformed)
    expect((await getDetail(id('b-paid'), B))?.attendee.email).toBe(B)        // B still sees their own
    expect(await getDetail(id('b-paid'), A)).toBeNull()                          // and A not B's
  }, T)

  it('no internal field or value leaves the service', async () => {
    const blob = JSON.stringify(await getDetail(id('a-paid'), A))
    for (const s of [`${P}-ORGUID`, `${P}-FBUID`, 'FORM_SECRET', 'secretAnswer', `pay_${P}`, `order_${P}`, `rfnd_${P}`, `${P}-ADMIN`, `${P}-OPERATOR`,
      `${P}-MEETING`, `${P}-MID`, `${P}-PASS`, 'organizerUid', 'formResponses', 'refundClaim', 'paymentId', '"amount"']) {
      expect(blob, s).not.toContain(s)
    }
    // M2-3 — the charged amount (50000) is now deliberately shown, ONLY as the payment summary amounts
    const { payment, ...rest } = (await getDetail(id('a-paid'), A))! as unknown as { payment: unknown } & Record<string, unknown>
    expect(JSON.stringify(rest)).not.toContain('50000')
    expect(payment).toMatchObject({ amountPaise: 50000 })
  }, T)

  it('ticket validity and the ticket page link match M0 exactly, state by state', async () => {
    for (const k of ['a-paid', 'a-refunded', 'a-partial', 'a-pending', 'a-cancel']) {
      const d = (await getDetail(id(k), A))!
      const m0 = ticketValidity(RAW[k] as never)
      expect({ k, valid: d.ticket.valid, voided: d.ticket.voided, label: d.ticket.label, note: d.ticket.note })
        .toEqual({ k, valid: m0.valid, voided: m0.voided, label: m0.label, note: m0.note })
      expect({ k, pageUrl: d.ticket.pageUrl }).toEqual({ k, pageUrl: attendeeTicketUrl(id(k), RAW[k]) })
    }
    expect((await getDetail(id('a-refunded'), A))!.ticket).toMatchObject({ valid: false, voided: true, pageUrl: null })
    expect((await getDetail(id('a-partial'), A))!.ticket).toMatchObject({ valid: true, voided: false, pageUrl: `/tickets/${id('a-partial')}` })
  }, T)

  it('a non-public (draft) event exposes nothing beyond the name copied onto the registration', async () => {
    const d = (await getDetail(id('a-draft'), A))!
    expect(d.event).toEqual({ slug: EV_DRAFT, name: 'Copied Name', publiclyVisible: false, schedule: null, timing: 'unscheduled', location: null, imageUrl: null, publicUrl: null })
    expect(JSON.stringify(d)).not.toContain('Secret Draft Name')
  }, T)

  it('reads only — the registration and event documents are unchanged afterwards', async () => {
    const before = (await db.doc(`registrations/${id('a-paid')}`).get()).updateTime?.toMillis()
    await getDetail(id('a-paid'), A)
    expect((await db.doc(`registrations/${id('a-paid')}`).get()).updateTime?.toMillis()).toBe(before)
  }, T)
})
