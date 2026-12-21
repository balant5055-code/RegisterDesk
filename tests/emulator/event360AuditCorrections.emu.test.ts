// RD-E360-P7 · the approved audit corrections on REAL Firestore (emulator).
//
//   1  a held payment that was returned in full is never shown as held: list, "held" filter, summary, issues, export file
//   2  the attendee export: ordinary text answers masked like the drawer; references shortened in masked AND full files
//   4  Failed Refunds filtered to one event: the owner comes from the event document; another owner's record is excluded
//   6  a repeated takedown / restore writes no audit record and queues no notice — also when two arrive together
//   7  takedown and restore still accept an empty reason; "under review" and the email provider need one
//   8  a licence that cannot be read is unavailable, never "no licence"

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 120_000, P = `e360p7-${process.pid}`
const SUPER = `${P}-super`, OA = `${P}-ownerA`, OB = `${P}-ownerB`
const EA = `${P}-evA`, EB = `${P}-evB`

const h = vi.hoisted(() => ({ admin: '' as string, licenceFails: false }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.admin.endsWith('-super') ? h.admin : null),
  resolveSuperAdminUid: async () => (h.admin.endsWith('-super') ? h.admin : null),
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/admin/licenseAdminService', async orig => {
  const real = await orig<typeof import('@/lib/admin/licenseAdminService')>()
  return { ...real, getLicenseDetail: async (id: string) => { if (h.licenceFails) throw new Error('read failed'); return real.getLicenseDetail(id) } }
})

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
type Handler = (req: NextRequest, ctx: never) => Promise<Response>

describeEmu('RD-E360-P7 · audit corrections on the emulator', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  const paths = new Set<string>()
  const put = async (p: string, d: Json) => { paths.add(p); await db.doc(p).set(d) }
  const call = async (fn: unknown, slug: string, url: string, o: { method?: string; body?: unknown; as?: string } = {}) => {
    h.admin = o.as ?? SUPER
    const r = await (fn as Handler)(new NextRequest(`http://x${url}`, {
      method: o.method ?? 'GET', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, ...(o.body ? { body: JSON.stringify(o.body) } : {}),
    }), { params: Promise.resolve({ slug }) } as never)
    const text = await r.text()
    let body: Json = {}; try { body = JSON.parse(text) as Json } catch { /* a file */ }
    return { status: r.status, body, text }
  }
  const finance = async (slug: string, qs: string) => (await call((await import('@/app/api/admin/events/[slug]/finance/route')).GET, slug, `/api/admin/events/${slug}/finance?${qs}`)).body
  const failed = async (qs: string, as?: string) => call((await import('@/app/api/admin/failed-refunds/route')).GET, '', `/api/admin/failed-refunds?${qs}`, { as })
  const audits = async (slug: string) => (await db.collection('adminAuditLogs').where('entityId', '==', slug).get()).docs.map(d => d.data() as Json)
  const notices = async () => (await db.collection('notificationOutbox').get()).docs.filter(d => JSON.stringify(d.data()).includes(OA))

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    db = (await import('@/lib/firebase/admin')).adminDb
    FS = await import('firebase-admin/firestore')
    const at = (m: number) => FS.Timestamp.fromMillis(Date.UTC(2026, 11, 5) + m * 60_000)
    const form = { sections: [{ id: 's', fields: [{ id: 'guardian', label: 'Guardian', type: 'text' }, { id: 'size', label: 'Size', type: 'text' }] }] }
    await put(`events/${EA}`, { slug: EA, uid: OA, draftId: `${P}-dA`, lifecycleStatus: 'published', registrationForm: form, eventDetails: { info: { name: 'Phase Seven Run' } } })
    await put(`events/${EB}`, { slug: EB, uid: OB, draftId: `${P}-dB`, lifecycleStatus: 'published' })
    await put(`users/${OA}`, { uid: OA, role: 'organizer', email: `${P}@example.test`, accountStatus: 'active' })

    // Five payments that ended without a registration.
    const intent = (k: string, o: Json) => put(`paymentIntents/${P}-${k}`, { orderId: `${P}-${k}`, eventSlug: EA, organizerUid: OA, currency: 'INR', provider: 'razorpay', status: 'registration_failed', amount: 50_000, createdAt: at(1), ...o })
    const hold = (k: string, o: Json) => put(`failedRefunds/settlement_hold_${P}-${k}`, { orderId: `${P}-${k}`, paymentId: `pay_${k}`, kind: 'settlement_hold', eventSlug: EA, organizerUid: OA, amountPaise: 50_000, attendeeEmail: `a-${k}@example.test`, reason: 'EVENT_CAPACITY_FULL', createdAt: at(2), ...o })
    const ptr = (k: string) => ({ capturedHold: { holdId: `settlement_hold_${P}-${k}`, kind: 'settlement_hold', paymentId: `pay_${k}` } })
    await intent('wait', { ...ptr('wait') });                                  await hold('wait', { status: 'review' })
    await intent('going', { ...ptr('going') });                                await hold('going', { status: 'retried' })
    await intent('back', { ...ptr('back'), refundStatus: 'processed', refundAmount: 50_000 }); await hold('back', { status: 'retried' })
    await intent('checked', {});                                               await hold('checked', { status: 'resolved', reviewEvidence: { kind: 'refunded_at_gateway' } })   // no pointer: an older hold
    await intent('declined', { failureReason: 'declined' })
    // the same owner's and another owner's records that must never appear for event A
    await put(`failedRefunds/${P}-b`, { orderId: `${P}-bo`, paymentId: 'pay_b', kind: 'settlement_hold', status: 'review', eventSlug: EB, organizerUid: OB, amountPaise: 777, createdAt: at(3) })
    await put(`failedRefunds/${P}-spoof`, { orderId: `${P}-so`, paymentId: 'pay_s', kind: 'settlement_hold', status: 'review', eventSlug: EA, organizerUid: OB, amountPaise: 999, createdAt: at(4) })
    await put(`failedRefunds/${P}-old`, { orderId: `${P}-oo`, paymentId: 'pay_o', status: 'open', eventSlug: EA, amountPaise: 1_500, createdAt: at(5) })   // before holds named an organizer
    for (const [k, slug, org] of [['a', EA, OA], ['b', EB, OB], ['s', EA, OB]]) {
      await put(`paymentReconciliationCases/${P}-${k}`, { orderId: `${P}-case-${k}`, eventSlug: slug, organizerUid: org, strandedState: 'review', amountPaise: 1 })
      await put(`registrationFinancialReconciliation/${P}-${k}`, { status: 'needs_review', organizerUid: org, ledger: { entityId: slug, organizerUid: org } })
    }
    await put(`registrations/${P}-r1`, {
      eventSlug: EA, organizerUid: OA, status: 'confirmed', paymentStatus: 'paid', amount: 100, registeredAt: at(6), ticketCode: 'RD-PRIVATE01',
      paymentId: 'pay_FULLSECRET1234', razorpayOrderId: 'order_FULLSECRET5678', refundId: 'rfnd_FULLSECRET9012',
      emailFailureReason: 'bounced for mother@example.test',
      attendee: { name: 'Asha', email: 'asha@example.test', phone: '+919811122233', formResponses: { guardian: 'Mother: mother@example.test / 98450 11223', size: 'XL' } },
    })
  }, T)
  afterAll(async () => {
    for (const d of [...(await db.collection('adminAuditLogs').where('adminUid', '==', SUPER).get()).docs, ...(await notices())]) await db.recursiveDelete(d.ref)
    for (const p of paths) await db.doc(p).delete().catch(() => null)
  }, T)

  it('1 · payments: refunded ones are "Refunded"; the held filter returns only what is still held', async () => {
    const all = (await finance(EA, 'view=payments')).rows as Json[]
    const phases = all.map(r => `${r.cls}:${r.heldPhase}`).sort()
    expect(phases).toEqual(['payment_failed:null', 'pending_reconciliation:awaiting_review', 'pending_reconciliation:refund_in_progress', 'refunded:refunded', 'refunded:refunded'])
    expect(((await finance(EA, 'view=payments&status=held')).rows as Json[]).map(r => r.heldPhase).sort()).toEqual(['awaiting_review', 'refund_in_progress'])
    expect((await finance(EA, 'view=payments&status=failed')).rows).toHaveLength(1)
  }, T)

  it('1 · summary and issues tell held, refunding, returned and declined apart', async () => {
    const s = await finance(EA, 'view=summary')
    expect(s.payments.registration_failed).toBe(5)
    expect(s.terminal).toEqual({ held: 1, refundInProgress: 1, refunded: 2, failed: 1, recovered: 0, capped: false })
    const i = await finance(EA, 'view=issues')
    expect(i.failedSources).toEqual([])
    const by = (src: string) => (i.issues as Json[]).filter(x => x.source === src).map(x => x.cls).sort()
    expect(by('paymentIntents')).toEqual(['payment_failed', 'pending_reconciliation', 'pending_reconciliation'])
    expect(by('failedRefunds')).toEqual(['pending_reconciliation', 'pending_reconciliation', 'reconciled', 'refund_failed', 'refunded'])
  }, T)

  it('1 · a hold record that cannot be read fails the request — never a guess', async () => {
    // only the hold records fail: the SDK's own doc().get() also goes through getAll
    const real = db.getAll.bind(db) as (...a: unknown[]) => Promise<never>
    const spy = vi.spyOn(db, 'getAll').mockImplementation((...a: unknown[]) =>
      String((a[0] as { path?: string })?.path).startsWith('failedRefunds/') ? Promise.reject(new Error('unavailable')) : real(...a))
    try {
      const r = await call((await import('@/app/api/admin/events/[slug]/finance/route')).GET, EA, `/x?view=payments`)
      expect(r.status).toBe(500)
      const i = await finance(EA, 'view=issues')
      expect(i.failedSources).toEqual(['Held payments'])
      expect((i.issues as Json[]).filter(x => x.source === 'paymentIntents')).toEqual([])
      expect((await finance(EA, 'view=summary')).terminal).toBeNull()
    } finally { spy.mockRestore() }
  }, T)

  it('1 · the exported payment file says the same', async () => {
    const { buildReportExport } = await import('@/lib/admin/event360Reports')
    const list = { status: null, provider: null, fromMs: null, toMs: null }
    const out = await buildReportExport({ slug: EA, owner: OA }, { dataset: 'payments', list, from: null, to: null } as never, 'csv')
    const csv = new TextDecoder().decode(out.bytes)
    expect(csv.match(/,Refunded,/g)).toHaveLength(2)
    expect(csv.match(/,Pending reconciliation,/g)).toHaveLength(2)
    const held = await buildReportExport({ slug: EA, owner: OA }, { dataset: 'payments', list: { ...list, status: 'held' }, from: null, to: null } as never, 'csv')
    expect(new TextDecoder().decode(held.bytes)).not.toContain(',Refunded,')
  }, T)

  it('2 · attendee export: masked like the drawer; references shortened in both files', async () => {
    const { POST } = await import('@/app/api/admin/events/[slug]/attendees/export/route')
    const file = async (contact?: string) => (await call(POST, EA, `/api/admin/events/${EA}/attendees/export`, { method: 'POST', body: { format: 'csv', reason: 'Phase seven export check', ...(contact ? { contact } : {}) } })).text
    const masked = await file(), full = await file('full')
    for (const raw of ['mother@', '98450', 'asha@example.test', '9811122233', 'RD-PRIVATE01']) expect(masked, raw).not.toContain(raw)
    expect(masked).toContain('Hidden — reveal to view')
    expect(full).toContain('Mother: mother@example.test / 98450 11223')
    expect(full).toContain('asha@example.test')
    for (const f of [masked, full]) {
      expect(f).toContain('XL')
      expect(f).not.toContain('FULLSECRET')
      for (const t of ['…1234', '…5678', '…9012']) expect(f).toContain(t)
    }
  }, T)

  it('4 · Failed Refunds for one event: its records and figures only, the owner read from the event', async () => {
    const r = await failed(`event=${EA}&status=all`)
    expect(r.status).toBe(200)
    expect(r.body.event).toBe(EA)
    expect((r.body.refunds as Json[]).map(x => x.id).sort()).toEqual([`${P}-old`, ...['back', 'checked', 'going', 'wait'].map(k => `settlement_hold_${P}-${k}`)].sort())
    expect((r.body.refunds as Json[])[0].id).toBe(`${P}-old`)                         // newest first, as without the filter
    expect((r.body.settlementHoldsAwaitingReview as Json[]).map(x => x.id)).toEqual([`settlement_hold_${P}-wait`])
    expect(r.body.stats.settlementHolds.awaitingReview.count).toBe(1)
    expect((r.body.strandedCaptureReviews as Json[]).map(x => x.orderId)).toEqual([`${P}-case-a`])
    expect((r.body.refusedCreditReviews as Json[]).map(x => x.registrationId)).toEqual([`${P}-a`])
    // an owner supplied by the caller changes nothing
    const forged = await failed(`event=${EA}&status=all&organizerUid=${OB}&organizer=${OB}&owner=${OB}`)
    expect(forged.body.refunds).toEqual(r.body.refunds)
    expect(((await failed(`event=${EB}&status=all`)).body.refunds as Json[]).map(x => x.id)).toEqual([`${P}-b`])
  }, T)

  it('4 · bad and unknown events are refused; not a Super Admin ⇒ 403; without the filter nothing is narrowed', async () => {
    for (const bad of ['', 'a/b', '../x']) expect((await failed(`event=${encodeURIComponent(bad)}`)).status).toBe(400)
    expect((await failed(`event=${P}-missing`)).status).toBe(404)
    expect((await failed(`event=${EA}`, OA)).status).toBe(403)
    const r = await failed('status=all&pageSize=50')
    expect(r.body.event).toBeNull()
    expect(r.body.total).toBeGreaterThanOrEqual(7)
  }, T)

  it('6, 7 · one audit record and one notice per real change; takedown and restore accept an empty reason', async () => {
    const { PATCH } = await import('@/app/api/admin/events/[slug]/route')
    const act = (action: string, reason?: string) => call(PATCH, EA, `/api/admin/events/${EA}`, { method: 'PATCH', body: { action, ...(reason === undefined ? {} : { reason }) } })
    const count = async () => [(await audits(EA)).filter(a => String(a.action).startsWith('event.') && a.metadata?.newStatus).length, (await notices()).length]

    expect((await act('restore')).body).toMatchObject({ moderationStatus: 'active', unchanged: true })     // already active
    expect(await count()).toEqual([0, 0])
    const both = await Promise.all([act('take_down', ''), act('take_down', '')])                           // a double click
    expect(both.map(r => r.status)).toEqual([200, 200])
    expect(both.filter(r => r.body.unchanged)).toHaveLength(1)
    expect(await count()).toEqual([1, 1])
    const after = (await db.doc(`events/${EA}`).get()).data()!
    expect(after).toMatchObject({ moderationStatus: 'taken_down', moderationReason: null })
    expect((await act('take_down', 'again')).body.unchanged).toBe(true)
    expect((await db.doc(`events/${EA}`).get()).data()).toEqual(after)                                     // nothing rewritten
    expect((await act('restore')).body).toEqual({ slug: EA, moderationStatus: 'active' })
    expect((await act('restore')).body.unchanged).toBe(true)
    expect(await count()).toEqual([2, 2])

    for (const reason of [undefined, '', '  ', 'x']) {
      const r = await act('under_review', reason)
      expect(r.status).toBe(400); expect(r.body.error).toMatch(/reason/i)
    }
    expect(await count()).toEqual([2, 2])
    expect((await act('under_review', 'Reported twice')).body).toEqual({ slug: EA, moderationStatus: 'under_review' })
    expect(await count()).toEqual([3, 3])
  }, T)

  it('7 · the email provider needs a reason; a refused change writes nothing', async () => {
    const { PATCH } = await import('@/app/api/admin/events/[slug]/email-provider/route')
    const set = (reason?: string) => call(PATCH, EB, `/api/admin/events/${EB}/email-provider`, { method: 'PATCH', body: { emailProvider: 'resend', ...(reason === undefined ? {} : { reason }) } })
    for (const reason of [undefined, '', 'x']) expect((await set(reason)).status).toBe(400)
    expect((await db.doc(`events/${EB}`).get()).data()).not.toHaveProperty('emailProvider')
    expect(await audits(EB)).toEqual([])
    expect((await set('SES is throttled')).status).toBe(200)
    expect(await audits(EB)).toMatchObject([{ reason: 'SES is throttled', metadata: { to: 'resend' } }])
  }, T)

  it('8 · a failed licence read is unavailable; an event without a licence still has none', async () => {
    const { GET } = await import('@/app/api/admin/events/[slug]/360/route')
    const read = async () => {
      const o = (await call(GET, EA, `/api/admin/events/${EA}/360`)).body.overview as Json
      const pick = (k: string) => (o.health as Json[]).find(x => x.key === k)!.detail
      return [o.license, o.licenseUnavailable, (o.services as Json[]).find(x => x.key === 'registrations')!.state, pick('license'), pick('payments')]
    }
    expect(await read()).toEqual([null, false, 'no_license', 'No licence', 'No licence payment'])
    h.licenceFails = true
    try { expect(await read()).toEqual([null, true, 'unavailable', 'Unavailable', 'Unavailable']) } finally { h.licenceFails = false }
  }, T)
})
