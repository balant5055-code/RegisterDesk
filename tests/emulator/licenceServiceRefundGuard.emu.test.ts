// Financial remediation · Phase 1 (P2-8) — a licence refund and an event-service refund can never both
// be in flight for (or both pay out) the same event's entitlement — on REAL Firestore.
//
//   • INTERLEAVING 1 (service refund first): a submitted / approved / processed refund request — or one
//     only the guard lists — refuses the licence-refund claim INSIDE its transaction (the pre-check
//     outside it is bypassed by seeding the guard alone);
//   • INTERLEAVING 2 (licence claim first): while the claim holds the event, a refund submission and an
//     approval are both refused (409 LICENCE_REFUND_IN_PROGRESS);
//   • CONCURRENT rounds: submission vs licence refund started together — never both succeed;
//   • a rejection removes the request from the guard (a licence refund is allowed again); an approval
//     keeps it; repeated submission / rejection is idempotent;
//   • regression: the licence refund and the service refund each still work on their own.
// Isolated ids (pid-suffixed); only this suite's documents are touched. Razorpay is an in-memory stub.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const SUPER = `lsg-super-${P}`

const h = vi.hoisted(() => ({
  refunds: [] as Array<{ paymentId: string; amount: number }>,
  gate: null as null | Promise<void>,
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_lsg', RAZORPAY_KEY_SECRET: 'lsg',
  razorpay: {
    orders: { fetchPayments: async () => ({ items: [] }) },
    payments: {
      refund: async (paymentId: string, o: { amount: number }) => {
        if (h.gate) await h.gate
        h.refunds.push({ paymentId, amount: o.amount })
        return { id: `rfnd_lsg_${h.refunds.length}`, amount: o.amount, status: 'processed' }
      },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/monitoring/sentry', () => ({
  captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {},
}))

describeEmu('P2-8 · licence refund ⟂ event-service refund (shared transactional guard)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let svc: typeof import('@/lib/admin/licenseAdminService')
  let sr: typeof import('@/lib/wallet/serviceRequests')
  let G: typeof import('@/lib/wallet/serviceRefundGuard')
  const paths = new Set<string>()
  const slugs = new Set<string>()
  const drafts = new Set<string>()
  let n = 0

  const put = async (path: string, data: Record<string, unknown>) => { paths.add(path); await adminDb.doc(path).set(data) }
  const get = async (path: string) => (await adminDb.doc(path).get()).data()
  const refund = (slug: string) => svc.applyLicenseAction(slug, { action: 'refund', reason: 'test reason' } as never, SUPER, { actorRole: 'super_admin' })
  const submit = (e: { uid: string; d: string }) => sr.submitServiceRequest({ uid: e.uid, callerUid: e.uid, kind: 'refund', draftId: e.d, service: 'whatsapp', note: 'unused' })
  const decide = (id: string, action: 'approve' | 'reject') => sr.decideServiceRequest({ adminUid: SUPER, id, action, reason: `${action} it`, ...(action === 'approve' ? { approvedAmountPaise: 100 } : {}) } as never)
  const guardIds = async (d: string) => G.guardedRefundRequestIds(await get(`${G.SERVICE_REFUND_GUARDS}/${d}`))
  const requestsOf = async (d: string) => (await adminDb.collection('walletServiceRequests').where('sourceDraftId', '==', d).get()).docs
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  const waitFor = async (pred: () => Promise<boolean>, ms = 15_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) { if (await pred()) return; await sleep(50) }
    throw new Error('timed out waiting')
  }
  const SERVICE_REFUND_OPEN = /event-service refund for this event is open or already approved\/paid/

  /**
   * A COMPLETED (closed an hour ago) capacity-licence event whose activation order bought `whatsapp`
   * units. `open`: still published (a carry-forward destination). `noDraftSlug`: the draft records no
   * URL slug. `legacyOrder`: the licence's order id is not `lic_<draftId>`.
   */
  async function event(whatsapp = 10, o: { uid?: string; open?: boolean; noDraftSlug?: boolean; legacyOrder?: boolean } = {}) {
    const k = ++n
    const uid = o.uid ?? `lsg-org-${k}-${P}`, d = `lsg-d${k}-${P}`, slug = `lsg-ev${k}-${P}`, orderId = o.legacyOrder ? `ord_lsg_${k}_${P}` : `lic_${d}`
    slugs.add(slug); drafts.add(d)
    const closed = FS.Timestamp.fromMillis(Date.now() - 3_600_000)
    const life = o.open ? { lifecycleStatus: 'published' } : { lifecycleStatus: 'completed', completedAt: closed }
    await put(`users/${uid}`, { uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await put(`users/${uid}/eventDrafts/${d}`, {
      eventDetails: { info: { name: 'LSG Event' }, ...(o.noDraftSlug ? {} : { seo: { urlSlug: slug } }) }, status: 'published', ...life,
      updatedAt: FS.Timestamp.now(),
    })
    await put(`events/${slug}`, {
      slug, uid, draftId: d, ...life, totalCapacity: 250, capacityPlan: 'custom',
      eventDetails: { info: { name: 'LSG Event' }, schedule: { startDate: '2026-01-01', endDate: '2026-01-02', startTime: '09:00', endTime: '18:00', timezone: 'Asia/Kolkata' } },
      pricing: { eventType: 'paid', passes: [] }, registrationForm: { sections: [], conditionalRules: [], registrationRules: {} },
      accessControl: { type: 'public', confirmationMode: 'auto' },
    })
    await put(`registrationCounters/${slug}`, { eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 3 })
    await put(`eventLicenses/${slug}`, { eventId: slug, organizerUid: uid, orderId, commercialModel: 'capacity', capacity: 250, tier: 'free', version: 2, status: 'active' })
    await put(`licenseOrders/${orderId}`, {
      orderId, eventId: d, organizerUid: uid, status: 'paid', amountPaise: 17_700, razorpayPaymentId: `pay_lsg_${k}_${P}`,
      purpose: 'purchase', commercialModel: 'capacity',
      serviceItems: [{ service: 'whatsapp', quantity: whatsapp, unitPricePaise: 100, basePaise: whatsapp * 100, gstRatePercent: 18, gstPaise: whatsapp * 18, totalPaise: whatsapp * 118, onExhausted: 'block' }],
      capacityChange: { operation: 'activation', capacity: 250, previousCapacity: null, freeCapacity: 100, chargeableCapacity: 150, totalPaise: 17_700 },
    })
    await put(`eventServiceAllowances/${d}`, { draftId: d, organizerUid: uid, appliedOrders: { [orderId]: true }, whatsapp: { purchased: whatsapp, consumed: 0, onExhausted: 'block' } })
    paths.add(`${G.SERVICE_REFUND_GUARDS}/${d}`)
    paths.add(`walletServiceRequestsLocks/${d}__whatsapp`)
    return { uid, d, slug, orderId }
  }

  async function wipe() {
    for (const p of paths) await adminDb.doc(p).delete().catch(() => null)
    for (const slug of slugs) {
      for (const [col, field] of [['licenseHistory', 'eventId'], ['adminAuditLogs', 'entityId']] as const) {
        for (const x of (await adminDb.collection(col).where(field, '==', slug).get()).docs) await x.ref.delete()
      }
      await adminDb.doc(`walletTransactions/license_refund_${slug}`).delete().catch(() => null)
    }
    for (const d of drafts) {
      for (const x of (await adminDb.collection(`eventServiceAllowances/${d}/usage`).get()).docs) await x.ref.delete()
      for (const x of await requestsOf(d)) await x.ref.delete()
    }
    paths.clear(); slugs.clear(); drafts.clear()
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    svc = await import('@/lib/admin/licenseAdminService')
    sr = await import('@/lib/wallet/serviceRequests')
    G = await import('@/lib/wallet/serviceRefundGuard')
  }, T)
  beforeEach(async () => { h.refunds.length = 0; h.gate = null; await wipe() }, T)
  afterAll(wipe, T)

  // ═══ regression · each workflow on its own ═══════════════════════════════════════════════════════
  it('regression · a licence refund with no service request still refunds and retires the units', async () => {
    const e = await event()
    const res = await refund(e.slug)
    expect(res.refund).toMatchObject({ gatewayRefunded: true, servicesRetired: { whatsapp: 10 } })
    expect(h.refunds).toEqual([{ paymentId: expect.stringContaining('pay_lsg_'), amount: 17_700 }])
    expect(await guardIds(e.d)).toEqual([])
  }, T)

  it('regression · a service refund submits → approves as before, and is recorded on the guard', async () => {
    const e = await event()
    const req = await submit(e)
    expect(req).toMatchObject({ kind: 'refund', status: 'submitted', quantity: 10 })
    expect(await guardIds(e.d)).toEqual([req.id])
    await decide(req.id, 'approve')
    expect((await get(`walletServiceRequests/${req.id}`))!.status).toBe('approved')
    expect(await guardIds(e.d)).toEqual([req.id])                      // approved keeps blocking
    await expect(refund(e.slug)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(SERVICE_REFUND_OPEN) })
    expect(h.refunds).toEqual([])
  }, T)

  // ═══ interleaving 1 · the service refund came first ══════════════════════════════════════════════
  it('INTERLEAVING 1 · a submitted refund refuses the licence refund; nothing is claimed or held', async () => {
    const e = await event()
    await submit(e)
    await expect(refund(e.slug)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(SERVICE_REFUND_OPEN) })
    expect((await get(`licenseOrders/${e.orderId}`))!.status).toBe('paid')
    expect((await get(`eventLicenses/${e.slug}`))!.refundHold).toBeUndefined()
    expect((await get(`eventServiceAllowances/${e.d}`))!.refundHold).toBeUndefined()
    expect(h.refunds).toEqual([])
  }, T)

  it('INTERLEAVING 1 · the claim TRANSACTION refuses on the guard alone (the pre-check query cannot see it)', async () => {
    // The guard names a request whose document the pre-check query does not return — exactly what a
    // submission committing between the pre-check and the claim looks like to the claim.
    const e = await event()
    await adminDb.doc(`${G.SERVICE_REFUND_GUARDS}/${e.d}`).set({ draftId: e.d, refundRequestIds: [`lsg-phantom-${P}`] })
    await expect(refund(e.slug)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(SERVICE_REFUND_OPEN) })
    expect((await get(`licenseOrders/${e.orderId}`))!.status).toBe('paid')
    expect((await get(`eventLicenses/${e.slug}`))!.refundHold).toBeUndefined()
    expect(h.refunds).toEqual([])
  }, T)

  it('INTERLEAVING 1 · a historical processed refund the guard never listed still refuses the licence refund', async () => {
    const e = await event()
    await put(`walletServiceRequests/lsg-hist-${P}`, { kind: 'refund', status: 'processed', sourceDraftId: e.d, organizerUid: e.uid, service: 'whatsapp', quantity: 3 })
    expect(await guardIds(e.d)).toEqual([])
    await expect(refund(e.slug)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(SERVICE_REFUND_OPEN) })
    expect(h.refunds).toEqual([])
  }, T)

  // ═══ interleaving 2 · the licence-refund claim came first ════════════════════════════════════════
  it('INTERLEAVING 2 · while the licence claim holds the event, submission and approval are both refused', async () => {
    const e = await event()
    // A request submitted BEFORE (then the guard is cleared to let the claim through, simulating a
    // claim that won the race): approval must still refuse while the claim holds the event.
    const early = await submit(e)
    await adminDb.doc(`walletServiceRequests/${early.id}`).set({ status: 'rejected' }, { merge: true })
    await adminDb.doc(`${G.SERVICE_REFUND_GUARDS}/${e.d}`).set({ refundRequestIds: [] }, { merge: true })
    await adminDb.doc(`walletServiceRequestsLocks/${e.d}__whatsapp`).delete()

    let open!: () => void
    h.gate = new Promise<void>(r => { open = r })
    const running = refund(e.slug)
    await waitFor(async () => !!(await get(`eventLicenses/${e.slug}`))?.refundHold)

    await expect(submit(e)).rejects.toMatchObject({ status: 409 })
    expect((await requestsOf(e.d)).filter(x => x.get('status') === 'submitted')).toHaveLength(0)
    expect(await guardIds(e.d)).toEqual([])

    await adminDb.doc(`walletServiceRequests/${early.id}`).set({ status: 'submitted' }, { merge: true })
    await expect(decide(early.id, 'approve')).rejects.toMatchObject({ status: 409, code: 'LICENCE_REFUND_IN_PROGRESS' })
    expect((await get(`walletServiceRequests/${early.id}`))!.status).toBe('submitted')

    open()
    const res = await running
    expect(res.refund).toMatchObject({ gatewayRefunded: true })
    expect(h.refunds).toHaveLength(1)
  }, T)

  it('INTERLEAVING 2 · the SUBMISSION transaction itself refuses on the licence hold (pre-check bypassed)', async () => {
    // The licence carries the claim's hold, the ledger does not: eligibility outside the transaction
    // still passes, so only the in-transaction licence check stands between the two refunds.
    const e = await event()
    await adminDb.doc(`eventLicenses/${e.slug}`).set({ refundHold: { orderId: e.orderId, attemptId: 'x' } }, { merge: true })
    await expect(submit(e)).rejects.toMatchObject({ status: 409, code: 'LICENCE_REFUND_IN_PROGRESS' })
    expect(await requestsOf(e.d)).toHaveLength(0)
    expect(await guardIds(e.d)).toEqual([])
  }, T)

  // ═══ concurrency ═════════════════════════════════════════════════════════════════════════════════
  it('RACE · submission vs licence refund started together, 6 rounds: never both succeed', async () => {
    for (let round = 0; round < 6; round++) {
      const e = await event()
      const [s, l] = await Promise.allSettled([submit(e), refund(e.slug)])
      const subOk = s.status === 'fulfilled', licOk = l.status === 'fulfilled'
      expect(subOk && licOk, `round ${round}: both succeeded`).toBe(false)
      expect(subOk || licOk, `round ${round}: neither succeeded`).toBe(true)
      if (licOk) {
        expect(await requestsOf(e.d)).toHaveLength(0)
        expect(h.refunds.length).toBeGreaterThan(0)
      } else {
        expect((l as PromiseRejectedResult).reason).toMatchObject({ status: 409 })
        expect((await get(`licenseOrders/${e.orderId}`))!.status).toBe('paid')
      }
      h.refunds.length = 0
    }
  }, T)

  // ═══ rejection / idempotency ═════════════════════════════════════════════════════════════════════
  it('a rejected refund leaves the guard; the licence refund is then allowed', async () => {
    const e = await event()
    const req = await submit(e)
    await decide(req.id, 'reject')
    expect(await guardIds(e.d)).toEqual([])
    const res = await refund(e.slug)
    expect(res.refund).toMatchObject({ gatewayRefunded: true })
  }, T)

  it('repeated submission and rejection are idempotent on the guard', async () => {
    const e = await event()
    const a = await submit(e)
    await expect(submit(e)).rejects.toMatchObject({ status: 409, code: 'REQUEST_OPEN' })
    expect(await guardIds(e.d)).toEqual([a.id])
    await decide(a.id, 'reject')
    expect(await decide(a.id, 'reject')).toMatchObject({ already: true })   // existing idempotent repeat
    expect(await guardIds(e.d)).toEqual([])
    const b = await submit(e)
    expect(await guardIds(e.d)).toEqual([b.id])
    await decide(b.id, 'reject')
    expect(await guardIds(e.d)).toEqual([])
  }, T)

  // ═══ hardening 1 · more than 10 other requests never hide an older refund ═══════════════════════
  it('12 carry-forward requests + one older processed refund (not on the guard): the licence refund is still refused', async () => {
    const e = await event()
    // Ids that sort BEFORE the refund, so a 10-document query over all kinds would never reach it.
    for (let i = 0; i < 12; i++) {
      await put(`walletServiceRequests/aa-lsg-cf${String(i).padStart(2, '0')}-${P}`, {
        kind: 'carry_forward', status: i % 2 ? 'approved' : 'submitted', sourceDraftId: e.d, sourceSlug: e.slug, organizerUid: e.uid, service: 'whatsapp', quantity: 1,
      })
    }
    await put(`walletServiceRequests/zz-lsg-refund-${P}`, { kind: 'refund', status: 'processed', sourceDraftId: e.d, sourceSlug: e.slug, organizerUid: e.uid, service: 'whatsapp', quantity: 2 })
    expect(await guardIds(e.d)).toEqual([])
    await expect(refund(e.slug)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(SERVICE_REFUND_OPEN) })
    expect((await get(`licenseOrders/${e.orderId}`))!.status).toBe('paid')
    expect(h.refunds).toEqual([])
    // …and the 12 non-refund requests alone do not block it.
    await adminDb.doc(`walletServiceRequests/zz-lsg-refund-${P}`).delete()
    expect((await refund(e.slug)).refund).toMatchObject({ gatewayRefunded: true })
  }, T)

  // ═══ hardening 2 · events with no URL slug on the draft ════════════════════════════════════════
  it('NO DRAFT SLUG · submission fails closed, and an existing refund (found by draft id, not slug) still blocks the licence refund', async () => {
    const e = await event(10, { noDraftSlug: true })
    // Without a verified live event the source never reads as closed: no request can be submitted.
    await expect(submit(e)).rejects.toMatchObject({ status: 409, code: 'EVENT_NOT_CLOSED' })
    expect(await requestsOf(e.d)).toHaveLength(0)
    // A refund recorded with NO slug (sourceSlug null) — found by the canonical draft id.
    await put(`walletServiceRequests/lsg-noslug-${P}`, { kind: 'refund', status: 'approved', sourceDraftId: e.d, sourceSlug: null, organizerUid: e.uid, service: 'whatsapp', quantity: 2 })
    await expect(refund(e.slug)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(SERVICE_REFUND_OPEN) })
    expect(h.refunds).toEqual([])
  }, T)

  it('NO DRAFT SLUG (+ legacy order: no ledger hold) · the draft-keyed guard names the licence; approval is refused LICENCE_REFUND_IN_PROGRESS', async () => {
    // No slug ⇒ the approval cannot read the licence; a non-lic_ order ⇒ the claim puts no hold on the
    // ledger. Only the guard (keyed by the live event's draftId) can stop the approval.
    const e = await event(10, { noDraftSlug: true, legacyOrder: true })
    // A carry-forward recorded before the slug was lost (it does not block a licence refund).
    const dest = await event(0, { uid: e.uid, open: true })
    await put(`walletServiceRequests/lsg-ns-cf-${P}`, {
      kind: 'carry_forward', status: 'submitted', sourceDraftId: e.d, sourceSlug: null, organizerUid: e.uid, service: 'whatsapp', quantity: 10,
      destinationDraftId: dest.d, history: [],
    })
    let open!: () => void
    h.gate = new Promise<void>(r => { open = r })
    const running = refund(e.slug)
    await waitFor(async () => G.guardedLicenceEventId(await get(`${G.SERVICE_REFUND_GUARDS}/${e.d}`)) === e.slug)
    await expect(decide(`lsg-ns-cf-${P}`, 'approve')).rejects.toMatchObject({ status: 409, code: 'LICENCE_REFUND_IN_PROGRESS' })
    open()
    expect((await running).refund).toMatchObject({ gatewayRefunded: true })
    expect((await get(`eventServiceAllowances/${dest.d}`))?.whatsapp?.carriedIn ?? 0).toBe(0)
  }, T)

  it('LEGACY ORDER ID (not lic_) · the guard key comes from the live event: a guarded refund request blocks; the claim marks that draft', async () => {
    const e = await event(10, { legacyOrder: true })
    await adminDb.doc(`${G.SERVICE_REFUND_GUARDS}/${e.d}`).set({ draftId: e.d, refundRequestIds: [`lsg-legacy-${P}`] })
    await expect(refund(e.slug)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(SERVICE_REFUND_OPEN) })
    await adminDb.doc(`${G.SERVICE_REFUND_GUARDS}/${e.d}`).set({ refundRequestIds: [] }, { merge: true })
    let open!: () => void
    h.gate = new Promise<void>(r => { open = r })
    const running = refund(e.slug)
    await waitFor(async () => !!(await get(`eventLicenses/${e.slug}`))?.refundHold)
    expect(G.guardedLicenceEventId(await get(`${G.SERVICE_REFUND_GUARDS}/${e.d}`))).toBe(e.slug)
    await expect(submit(e)).rejects.toMatchObject({ status: 409 })
    open()
    await running
  }, T)

  // ═══ hardening 3 · carry-forward ════════════════════════════════════════════════════════════════
  const carry = (e: { uid: string; d: string }, destD: string) => sr.submitServiceRequest({ uid: e.uid, callerUid: e.uid, kind: 'carry_forward', draftId: e.d, service: 'whatsapp', destinationDraftId: destD, note: 'carry' })

  it('CARRY · source on licence refund: carry-forward submission and approval are refused; nothing moves', async () => {
    const e = await event()
    const dest = await event(0, { uid: e.uid, open: true })
    const req = await carry(e, dest.d)
    expect(await guardIds(e.d)).toEqual([])                                            // a carry-forward does not block a licence refund
    let open!: () => void
    h.gate = new Promise<void>(r => { open = r })
    const running = refund(e.slug)
    await waitFor(async () => !!(await get(`eventLicenses/${e.slug}`))?.refundHold)
    await expect(decide(req.id, 'approve')).rejects.toMatchObject({ status: 409, code: 'LICENCE_REFUND_IN_PROGRESS' })
    await decide(req.id, 'reject')
    // (the order is `refunding`, so the pre-transaction eligibility already refuses — any 409)
    await expect(carry(e, dest.d)).rejects.toMatchObject({ status: 409 })
    open()
    await running
    expect((await get(`eventServiceAllowances/${e.d}`))!.whatsapp.carriedOut ?? 0).toBe(0)
    expect((await get(`eventServiceAllowances/${dest.d}`))?.whatsapp?.carriedIn ?? 0).toBe(0)
  }, T)

  it('CARRY · the SUBMISSION transaction itself refuses on the source guard alone (pre-check and licence read bypassed)', async () => {
    // Only the draft-keyed guard + licence hold say a refund is in flight; the order is still paid and the
    // ledger carries no hold, so everything before the transaction passes.
    const e = await event(10, { legacyOrder: false })
    const dest = await event(0, { uid: e.uid, open: true })
    await adminDb.doc(`${G.SERVICE_REFUND_GUARDS}/${e.d}`).set({ draftId: e.d, licenceRefund: { eventId: e.slug, attemptId: 'x' } })
    await adminDb.doc(`eventLicenses/${e.slug}`).set({ refundHold: { orderId: e.orderId, attemptId: 'x' } }, { merge: true })
    await expect(carry(e, dest.d)).rejects.toMatchObject({ status: 409, code: 'LICENCE_REFUND_IN_PROGRESS' })
    expect(await requestsOf(e.d)).toHaveLength(0)
    // The marker alone (the licence's hold released) does not block.
    await adminDb.doc(`eventLicenses/${e.slug}`).set({ refundHold: FS.FieldValue.delete() }, { merge: true })
    expect(await carry(e, dest.d)).toMatchObject({ kind: 'carry_forward', status: 'submitted' })
  }, T)

  it('CARRY · destination on licence refund: submission and approval INTO it are refused; nothing moves', async () => {
    const e = await event()
    const dest = await event(5, { uid: e.uid, open: true })
    const req = await carry(e, dest.d)
    let open!: () => void
    h.gate = new Promise<void>(r => { open = r })
    const running = refund(dest.slug)
    await waitFor(async () => !!(await get(`eventLicenses/${dest.slug}`))?.refundHold)
    await expect(decide(req.id, 'approve')).rejects.toMatchObject({ status: 409, code: 'LICENCE_REFUND_IN_PROGRESS' })
    await decide(req.id, 'reject')
    await expect(carry(e, dest.d)).rejects.toMatchObject({ status: 409, code: 'LICENCE_REFUND_IN_PROGRESS' })
    open()
    await running
    expect((await get(`eventServiceAllowances/${e.d}`))!.whatsapp.carriedOut ?? 0).toBe(0)
    expect((await get(`eventServiceAllowances/${dest.d}`))!.whatsapp.carriedIn ?? 0).toBe(0)
  }, T)

  it('CARRY · after the licence refund finishes, the guard stops blocking by itself (no clean-up needed)', async () => {
    const e = await event()
    const dest = await event(5, { uid: e.uid, open: true })
    let open!: () => void
    h.gate = new Promise<void>(r => { open = r })
    const running = refund(dest.slug)
    await waitFor(async () => !!(await get(`eventLicenses/${dest.slug}`))?.refundHold)
    open()
    await running
    expect(G.guardedLicenceEventId(await get(`${G.SERVICE_REFUND_GUARDS}/${dest.d}`))).toBe(dest.slug)  // stale marker stays…
    const req = await carry(e, dest.d)                                                                // …and does not block
    expect(req).toMatchObject({ kind: 'carry_forward', status: 'submitted' })
  }, T)

  it('RACE · carry-forward approval vs the SOURCE licence refund, 5 rounds: units never move AND money return', async () => {
    for (let round = 0; round < 5; round++) {
      const e = await event()
      const dest = await event(0, { uid: e.uid, open: true })
      const req = await carry(e, dest.d)
      const [a, l] = await Promise.allSettled([decide(req.id, 'approve'), refund(e.slug)])
      const moved = Number((await get(`eventServiceAllowances/${e.d}`))!.whatsapp.carriedOut ?? 0)
      const carriedIn = Number((await get(`eventServiceAllowances/${dest.d}`))?.whatsapp?.carriedIn ?? 0)
      expect(moved, `round ${round}`).toBe(carriedIn)
      expect(a.status === 'fulfilled' && l.status === 'fulfilled', `round ${round}: both succeeded`).toBe(false)
      expect(moved > 0 && h.refunds.length > 0, `round ${round}: moved AND refunded`).toBe(false)
      if (a.status === 'rejected') expect(a.reason).toMatchObject({ status: 409 })
      if (l.status === 'rejected') expect(l.reason).toMatchObject({ status: 409 })
      h.refunds.length = 0
    }
  }, T)

  it('RACE · carry-forward approval INTO an event vs that event’s licence refund, 5 rounds: never moved into a claimed refund', async () => {
    for (let round = 0; round < 5; round++) {
      const e = await event()
      const dest = await event(5, { uid: e.uid, open: true })
      const req = await carry(e, dest.d)
      const [a, l] = await Promise.allSettled([decide(req.id, 'approve'), refund(dest.slug)])
      const out = Number((await get(`eventServiceAllowances/${e.d}`))!.whatsapp.carriedOut ?? 0)
      const dl = (await get(`eventServiceAllowances/${dest.d}`))!
      expect(Number(dl.whatsapp.carriedIn ?? 0), `round ${round}`).toBe(out)
      // Either order is serial: an approval that landed first moved units the refund then neither
      // refunded nor retired (only the order's own purchase is); a claim that landed first refused it.
      if (a.status === 'rejected') expect(a.reason).toMatchObject({ status: 409 })
      if (l.status === 'fulfilled') expect(h.refunds).toEqual([{ paymentId: expect.any(String), amount: 17_700 }])
      expect(dl.refundHold).toBeUndefined()
      h.refunds.length = 0
    }
  }, T)

  // ═══ final review 1 · ONE canonical identity, fail closed on any mismatch ═══════════════════════
  it('IDENTITY · licence order names another draft than the live event: the claim refuses (nothing claimed) and so does a submission', async () => {
    const e = await event()
    await adminDb.doc(`eventLicenses/${e.slug}`).set({ orderId: `lic_lsg-other-${P}` }, { merge: true })
    await expect(refund(e.slug)).rejects.toMatchObject({ status: 409, details: { code: 'EVENT_IDENTITY_MISMATCH' } })
    expect((await get(`eventLicenses/${e.slug}`))!.refundHold).toBeUndefined()
    expect(G.guardedLicenceEventId(await get(`${G.SERVICE_REFUND_GUARDS}/${e.d}`))).toBeNull()
    expect(h.refunds).toEqual([])
    await expect(submit(e)).rejects.toMatchObject({ status: 409, code: 'EVENT_IDENTITY_MISMATCH' })
    expect(await requestsOf(e.d)).toHaveLength(0)
  }, T)

  it('IDENTITY · a SECOND draft claiming the slug of a live event without draftId: its request is refused at approval; the canonical draft still works', async () => {
    const e = await event()
    await adminDb.doc(`events/${e.slug}`).update({ draftId: FS.FieldValue.delete() })
    const d2 = `lsg-d2nd-${P}`; drafts.add(d2)
    await put(`users/${e.uid}/eventDrafts/${d2}`, {
      eventDetails: { info: { name: 'Impostor' }, seo: { urlSlug: e.slug } }, status: 'published', lifecycleStatus: 'completed',
      completedAt: FS.Timestamp.fromMillis(Date.now() - 3_600_000), updatedAt: FS.Timestamp.now(),
    })
    await put(`walletServiceRequests/lsg-2nd-${P}`, {
      kind: 'carry_forward', status: 'submitted', sourceDraftId: d2, sourceSlug: e.slug, organizerUid: e.uid, service: 'whatsapp', quantity: 1, history: [],
    })
    await expect(decide(`lsg-2nd-${P}`, 'approve')).rejects.toMatchObject({ status: 409, code: 'EVENT_IDENTITY_MISMATCH' })
    expect((await get(`walletServiceRequests/lsg-2nd-${P}`))!.status).toBe('submitted')
    // The canonical draft (the activation order's) is unaffected.
    expect(await submit(e)).toMatchObject({ kind: 'refund', status: 'submitted' })
  }, T)

  it('IDENTITY · a carry-forward destination whose licence names another draft: approval and submission are refused; nothing moves', async () => {
    const e = await event()
    const dest = await event(0, { uid: e.uid, open: true })
    const req = await carry(e, dest.d)
    await adminDb.doc(`eventLicenses/${dest.slug}`).set({ orderId: `lic_lsg-other2-${P}` }, { merge: true })
    await expect(decide(req.id, 'approve')).rejects.toMatchObject({ status: 409, code: 'EVENT_IDENTITY_MISMATCH' })
    await decide(req.id, 'reject')
    await expect(carry(e, dest.d)).rejects.toMatchObject({ status: 409, code: 'EVENT_IDENTITY_MISMATCH' })
    expect((await get(`eventServiceAllowances/${e.d}`))!.whatsapp.carriedOut ?? 0).toBe(0)
    expect((await get(`eventServiceAllowances/${dest.d}`))?.whatsapp?.carriedIn ?? 0).toBe(0)
  }, T)

  // ═══ final review 2 · carried-in credits are never silently stranded ═════════════════════════════
  it('CARRIED-IN · outstanding carried-in units: the licence refund needs Super Admin review; nothing refunded, destroyed or moved', async () => {
    const e = await event()
    const dest = await event(0, { uid: e.uid, open: true })
    const req = await carry(e, dest.d)
    await decide(req.id, 'approve')
    expect((await get(`eventServiceAllowances/${dest.d}`))!.whatsapp.carriedIn).toBe(10)

    const err = await refund(dest.slug).catch(x => x)
    expect(err).toMatchObject({ status: 409, details: { code: 'REFUND_REVIEW_REQUIRED' } })
    expect(err.details.refundAssessment.conflicts.map((c: { code: string }) => c.code)).toContain('CARRIED_IN_UNITS_OUTSTANDING')
    expect(h.refunds).toEqual([])
    expect((await get(`licenseOrders/${dest.orderId}`))!.status).toBe('paid')
    const lic = (await get(`eventLicenses/${dest.slug}`))!
    expect(lic.refundHold).toBeUndefined()
    expect(lic.refundReview.conflicts).toContain('CARRIED_IN_UNITS_OUTSTANDING')
    expect((await get(`eventServiceAllowances/${dest.d}`))!.whatsapp).toMatchObject({ carriedIn: 10, purchased: 0 })
    expect((await get(`eventServiceAllowances/${e.d}`))!.whatsapp.carriedOut).toBe(10)   // the source is untouched too
  }, T)

  it('CARRIED-IN · once the carried-in units are used, the licence refund proceeds — and still leaves them as recorded', async () => {
    const e = await event()
    const dest = await event(0, { uid: e.uid, open: true })
    await decide((await carry(e, dest.d)).id, 'approve')
    await adminDb.doc(`eventServiceAllowances/${dest.d}`).set({ whatsapp: { consumed: 10 } }, { merge: true })
    expect((await refund(dest.slug)).refund).toMatchObject({ gatewayRefunded: true })
    expect((await get(`eventServiceAllowances/${dest.d}`))!.whatsapp).toMatchObject({ carriedIn: 10, consumed: 10 })
  }, T)

  it('a repeated licence refund after success is refused and never refunds twice', async () => {
    const e = await event()
    await refund(e.slug)
    await expect(refund(e.slug)).rejects.toMatchObject({ status: expect.any(Number) })
    expect(h.refunds).toHaveLength(1)
    await expect(submit(e)).rejects.toMatchObject({ status: 409 })
  }, T)
})
