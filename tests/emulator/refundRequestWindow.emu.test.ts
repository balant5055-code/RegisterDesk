// RD-RRW — the configurable Event Wallet SERVICE-refund request window, end to end on REAL Firestore (private emulator
// project): the organizer route, the Super Admin override route, the publish route, the lifecycle writer and the wallet
// service-request engine, all production code. Identity is stubbed at the token boundary only (verifyCaller; ADMIN_UIDS
// via lib/admin/auth). No payment provider is reachable: any touch of the Razorpay client throws.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { withPublishAgreement } from '../helpers/publishAgreement'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `rrw${process.pid}`
const H = 3_600_000

const h = vi.hoisted(() => ({ who: '', superUid: '', plainUid: '' }))
vi.mock('@/lib/team/access', async orig => ({
  ...(await orig<typeof import('@/lib/team/access')>()),
  verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null),
}))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => (h.who && h.who === h.superUid ? h.who : null),
  legacyAdminClaimOnly: async () => !!h.who && h.who === h.plainUid,
  resolveSuperAdminUid: async () => (h.who && h.who === h.superUid ? h.superUid : null),
}))
vi.mock('@/lib/razorpay/client', () => new Proxy({}, {
  get(_t, key) {
    if (key === 'then' || typeof key === 'symbol') return undefined
    throw new Error(`payment provider touched: ${String(key)}`)
  },
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))

type Body = Record<string, unknown>

describeEmu('RD-RRW · configurable Event Wallet service-refund request window (real routes, real Firestore)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let svc: typeof import('@/lib/wallet/serviceRequests')
  let transition: typeof import('@/lib/events/lifecycle').applyLifecycleTransition
  const cleanup = new Set<string>()
  const U = `${P}_org`, V = `${P}_other`, SUPER = `${P}_super`, PLAIN = `${P}_plain`

  const json = async (res: Response) => ({ status: res.status, body: await res.json() as Body })
  const req = (url: string, method = 'GET', body?: unknown) => new NextRequest(`http://localhost${url}`, {
    method, headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const put = async (path: string, data: Body) => { await adminDb.doc(path).set(data); cleanup.add(path) }
  const live = async (slug: string) => (await adminDb.doc(`events/${slug}`).get()).data() as Body
  const orgWindow = async (uid: string, id: string, method: 'GET' | 'PUT' = 'GET', body?: Body) => {
    h.who = uid
    const m = await import('@/app/api/organizer/events/[eventId]/refund-window/route')
    return json(await m[method](req(`/api/organizer/events/${id}/refund-window`, method, body), { params: Promise.resolve({ eventId: id }) }))
  }
  const override = async (uid: string, slug: string, body: Body) => {
    h.who = uid
    const { POST } = await import('@/app/api/admin/events/[slug]/refund-window/route')
    return json(await POST(req(`/api/admin/events/${slug}/refund-window`, 'POST', body), { params: Promise.resolve({ slug }) }))
  }
  const decide = async (uid: string, id: string, body: Body) => {
    h.who = uid
    const { POST } = await import('@/app/api/admin/wallet-service-requests/[id]/route')
    return json(await POST(req(`/api/admin/wallet-service-requests/${id}`, 'POST', body), { params: Promise.resolve({ id }) }))
  }
  const audits = async (slug: string) => (await adminDb.collection('adminAuditLogs').where('entityId', '==', slug).get()).docs.map(d => d.data())

  const waItem = (quantity: number, totalPaise: number) => ({
    service: 'whatsapp', quantity, unitPricePaise: 1000, basePaise: quantity * 1000, gstRatePercent: 18, gstPaise: totalPaise - quantity * 1000, totalPaise, onExhausted: 'block',
  })
  /**
   * An event as publish + the lifecycle leave it: the draft (slug claimed) and its live document, plus a paid WhatsApp
   * purchase (100 units, ₹1,180) of which 30 were used — 70 unused units are refundable while the window is open.
   */
  async function seedEvent(id: string, liveExtra: Body, owner = U) {
    const slug = id
    await put(`users/${owner}/eventDrafts/${id}`, {
      eventDetails: { info: { name: `Event ${id}` }, seo: { urlSlug: slug } },
      status: 'published', lifecycleStatus: (liveExtra.lifecycleStatus as string) ?? 'published', updatedAt: FS.Timestamp.now(),
    })
    await put(`events/${slug}`, { uid: owner, draftId: id, slug, lifecycleStatus: 'published', ...liveExtra })
    await put(`eventServiceAllowances/${id}`, { draftId: id, organizerUid: owner, whatsapp: { purchased: 100, consumed: 30, onExhausted: 'block' }, appliedOrders: { [`lic_${id}`]: true } })
    await put(`eventServiceAllowances/${id}/usage/seed`, { service: 'whatsapp', quantity: 30, source: 'seed', createdAt: FS.Timestamp.now() })
    await put(`licenseOrders/lic_${id}`, { orderId: `lic_${id}`, eventId: id, organizerUid: owner, purpose: 'purchase', status: 'paid', amountPaise: 118_000, serviceItems: [waItem(100, 118_000)], createdAt: FS.Timestamp.now() })
    return slug
  }
  const ago = (hours: number) => FS.Timestamp.fromMillis(Date.now() - hours * H)
  const refundOf = async (id: string, nowMs = Date.now()) => {
    const v = await svc.getEventRequests(U, id, nowMs)
    return { view: v!, wa: v!.services.find(s => s.state.service === 'whatsapp')!.refund as Body }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    h.superUid = SUPER; h.plainUid = PLAIN
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    svc = await import('@/lib/wallet/serviceRequests')
    ;({ applyLifecycleTransition: transition } = await import('@/lib/events/lifecycle'))
    for (const uid of [U, V]) await put(`users/${uid}`, { uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
  }, T)

  afterAll(async () => {
    for (const p of cleanup) await adminDb.recursiveDelete(adminDb.doc(p)).catch(() => null)
    for (const d of (await adminDb.collection('adminAuditLogs').where('entityId', '>=', P).where('entityId', '<', `${P}~`).get()).docs) await d.ref.delete()
    for (const c of ['teamAuditLogs', 'walletServiceRequests']) {
      for (const d of (await adminDb.collection(c).where('organizerUid', '==', U).get()).docs) await d.ref.delete()
    }
    for (const d of (await adminDb.collection('walletServiceRequestsLocks').get()).docs) if (d.id.startsWith(P)) await d.ref.delete()
    await adminDb.doc('system/businessConfiguration').delete().catch(() => null)
  }, T)

  // ── existing events keep 24 hours ────────────────────────────────────────────────────────────
  it('E1 · an existing event WITHOUT a policy keeps exactly 24 hours (boundary on real data)', async () => {
    const id = `${P}_legacy`
    await seedEvent(id, { lifecycleStatus: 'completed', completedAt: ago(1) })
    const closedAt = (await live(id)).completedAt as import('firebase-admin/firestore').Timestamp
    const deadline = closedAt.toMillis() + 24 * H
    expect((await refundOf(id, deadline - 1)).wa).toMatchObject({ eligible: true })
    expect((await refundOf(id, deadline)).wa).toMatchObject({ eligible: false, code: 'REFUND_WINDOW_CLOSED' })
    const v = (await refundOf(id)).view
    expect(v.refundDeadline).toBe(new Date(deadline).toISOString())
    expect(v.refundWindow).toEqual({ hours: 24, source: 'legacy', overridden: false })
  }, T)

  // ── organizer policy while open; locked by the first manual closure ──────────────────────────────
  it('E2 · the organizer sets a window while the event is open (draft AND live, audited); invalid values refused', async () => {
    const id = `${P}_open`
    await seedEvent(id, {})
    for (const bad of [0, 721, 1.5, '48', null]) {
      expect((await orgWindow(U, id, 'PUT', { hours: bad as never })).status, String(bad)).toBe(400)
    }
    // A forged deadline / closure in the body is ignored — only `hours` is read.
    const ok = await orgWindow(U, id, 'PUT', { hours: 72, deadlineAt: '2099-01-01T00:00:00Z', closedAt: 1, override: { deadlineAt: 'x' } })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ hours: 72, source: 'event', locked: false, closed: false })
    expect((await live(id)).refundRequestWindow).toMatchObject({ mode: 'hours', hours: 72, setBy: U })
    expect((await adminDb.doc(`users/${U}/eventDrafts/${id}`).get()).get('refundRequestWindow.hours')).toBe(72)
    expect((await live(id)).refundWindowOverride).toBeUndefined()
    const team = (await adminDb.collection('teamAuditLogs').where('organizerUid', '==', U).where('action', '==', 'event.refund_window_set').get()).docs.map(d => d.data())
    expect(team.find(t => t.entityId === id)).toMatchObject({ actorUid: U, metadata: { hours: 72 } })
  }, T)

  it('E3 · another workspace cannot read or change it (404); no caller → 401', async () => {
    const id = `${P}_open`
    expect((await orgWindow(V, id, 'PUT', { hours: 168 })).status).toBe(404)
    expect((await orgWindow(V, id)).status).toBe(404)
    expect((await orgWindow('', id)).status).toBe(401)
    expect((await live(id)).refundRequestWindow).toMatchObject({ hours: 72 })
  }, T)

  it('E4 · Mark Complete (real lifecycle) records the first closure + the hours in force; the policy is then LOCKED', async () => {
    const id = `${P}_open`
    expect((await transition(U, id, 'complete')).success).toBe(true)
    const ev = await live(id)
    const rec = ev.refundWindowClosure as { closedAt: import('firebase-admin/firestore').Timestamp; hours: number; source: string; recordedBy: string }
    expect(rec).toMatchObject({ hours: 72, source: 'event', recordedBy: 'complete' })
    expect(rec.closedAt.toMillis()).toBe((ev.completedAt as import('firebase-admin/firestore').Timestamp).toMillis())   // the SAME server instant
    const put409 = await orgWindow(U, id, 'PUT', { hours: 720 })
    expect([put409.status, put409.body.code]).toEqual([409, 'REFUND_WINDOW_LOCKED'])
    const g = await orgWindow(U, id)
    expect(g.body).toMatchObject({ hours: 72, source: 'locked', locked: true, closed: true, open: true })
    const deadline = rec.closedAt.toMillis() + 72 * H
    expect(g.body.deadlineAt).toBe(new Date(deadline).toISOString())
    expect((await refundOf(id, deadline - 1)).wa).toMatchObject({ eligible: true })
    expect((await refundOf(id, deadline)).wa).toMatchObject({ code: 'REFUND_WINDOW_CLOSED' })
  }, T)

  // ── the restore / re-closure loophole ────────────────────────────────────────────────────────────
  it('E5 · archived → restore → republish → cancel during review starts NO fresh window — repeated twice', async () => {
    const id = `${P}_loop`
    await seedEvent(id, {})
    expect((await transition(U, id, 'archive')).success).toBe(true)
    const first = ((await live(id)).refundWindowClosure as { closedAt: import('firebase-admin/firestore').Timestamp }).closedAt.toMillis()
    for (let cycle = 1; cycle <= 2; cycle++) {
      expect((await transition(U, id, 'restore')).success, `restore ${cycle}`).toBe(true)
      // republish → admin review: lifecycle-only moves (they write no window field), applied where the server applies them
      for (const p of [`users/${U}/eventDrafts/${id}`, `events/${id}`]) await adminDb.doc(p).update({ lifecycleStatus: 'pending_review' })
      expect((await transition(U, id, 'cancel', 'Cancelled during review again')).success, `cancel ${cycle}`).toBe(true)
      const ev = await live(id)
      expect(((ev.refundWindowClosure as { closedAt: import('firebase-admin/firestore').Timestamp }).closedAt).toMillis(), `cycle ${cycle}`).toBe(first)
      const cancelledAt = (ev.cancelledAt as import('firebase-admin/firestore').Timestamp).toMillis()
      expect(cancelledAt).toBeGreaterThan(first)
      // the window still runs from the FIRST closure: a fresh 24 h from the new cancellation is NOT granted
      expect((await refundOf(id, first + 24 * H)).wa, `cycle ${cycle}`).toMatchObject({ code: 'REFUND_WINDOW_CLOSED' })
      // the last instant a FRESH window from this cancellation would allow — refused, because it is past the first deadline
      expect(cancelledAt + 24 * H - 1).toBeGreaterThanOrEqual(first + 24 * H)
      expect((await refundOf(id, cancelledAt + 24 * H - 1)).wa).toMatchObject({ code: 'REFUND_WINDOW_CLOSED' })
      expect((await refundOf(id, first + 24 * H - 1)).wa).toMatchObject({ eligible: true })   // the first window itself is intact
      if (cycle === 1) {
        // the organizer cannot widen it in the restored state either
        for (const p of [`users/${U}/eventDrafts/${id}`, `events/${id}`]) await adminDb.doc(p).update({ lifecycleStatus: 'archived', archivedAt: FS.Timestamp.now() })
      }
    }
    for (const p of [`users/${U}/eventDrafts/${id}`, `events/${id}`]) await adminDb.doc(p).update({ lifecycleStatus: 'unpublished', archivedAt: null })
    expect((await orgWindow(U, id, 'PUT', { hours: 720 })).body.code).toBe('REFUND_WINDOW_LOCKED')
  }, T)

  it('E6 · a draft value can never stand in for live evidence (forged closure / override / policy on the draft are ignored)', async () => {
    const id = `${P}_forge`
    await seedEvent(id, { lifecycleStatus: 'completed', completedAt: ago(30) })
    await adminDb.doc(`users/${U}/eventDrafts/${id}`).update({
      refundRequestWindow: { mode: 'hours', hours: 720 },
      refundWindowClosure: { closedAt: FS.Timestamp.now(), hours: 720 },
      refundWindowOverride: { deadlineAt: FS.Timestamp.fromMillis(Date.now() + 500 * H) },
      completedAt: FS.Timestamp.now(),
    })
    expect((await refundOf(id)).wa).toMatchObject({ code: 'REFUND_WINDOW_CLOSED' })
    expect((await refundOf(id)).view.refundWindow).toEqual({ hours: 24, source: 'legacy', overridden: false })
  }, T)

  // ── Super Admin override ─────────────────────────────────────────────────────────────────────────
  it('E7 · override authorization: organizer, ordinary admin and no caller are refused; nothing is written', async () => {
    const id = `${P}_expired`
    await seedEvent(id, { lifecycleStatus: 'completed', completedAt: ago(30), refundWindowClosure: { closedAt: ago(30), hours: 24, source: 'legacy' } })
    const body = { deadlineAt: new Date(Date.now() + 48 * H).toISOString(), reason: 'Organizer was travelling during the window' }
    expect((await override(U, id, body)).status).toBe(403)
    const plain = await override(PLAIN, id, body)
    expect([plain.status, plain.body.code]).toEqual([403, 'SUPER_ADMIN_REQUIRED'])
    expect((await override('', id, body)).status).toBe(403)
    expect((await live(id)).refundWindowOverride).toBeUndefined()
    expect(await audits(id)).toEqual([])
  }, T)

  it('E8 · override validation: reason required and meaningful; deadline must be later than now and the current one; ≤ 30 days', async () => {
    const id = `${P}_expired`
    const at = (hours: number) => new Date(Date.now() + hours * H).toISOString()
    expect((await override(SUPER, id, { deadlineAt: at(48) })).body.code).toBe('REASON_REQUIRED')
    expect((await override(SUPER, id, { deadlineAt: at(48), reason: 'short' })).body.code).toBe('REASON_TOO_SHORT')
    expect((await override(SUPER, id, { deadlineAt: 'tomorrow', reason: 'A meaningful reason' })).body.code).toBe('INVALID_DEADLINE')
    expect((await override(SUPER, id, { deadlineAt: at(-1), reason: 'A meaningful reason' })).body.code).toBe('DEADLINE_IN_PAST')
    expect((await override(SUPER, id, { deadlineAt: at(721), reason: 'A meaningful reason' })).body.code).toBe('DEADLINE_TOO_FAR')
    expect((await override(SUPER, `${P}_nope`, { deadlineAt: at(48), reason: 'A meaningful reason' })).status).toBe(404)
    // an OPEN event (never closed) has no window to extend
    const open = `${P}_openx`
    await seedEvent(open, {})
    expect((await override(SUPER, open, { deadlineAt: at(48), reason: 'A meaningful reason' })).body.code).toBe('EVENT_NOT_CLOSED')
    expect(await audits(id)).toEqual([])
  }, T)

  let reopenedDeadline = 0
  it('E9 · REOPEN an expired window: the deadline moves, the audit row records old/new/policy/actor/reason; nothing else changes', async () => {
    const id = `${P}_expired`
    expect((await refundOf(id)).wa).toMatchObject({ code: 'REFUND_WINDOW_CLOSED' })
    const before = await live(id)
    const capBefore = (await refundOf(id, ((before.refundWindowClosure as { closedAt: import('firebase-admin/firestore').Timestamp }).closedAt.toMillis()) + H)).wa
    reopenedDeadline = Date.now() + 48 * H
    const r = await override(SUPER, id, { deadlineAt: new Date(reopenedDeadline).toISOString(), reason: 'Organizer was travelling during the window' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ action: 'reopen', refundWindow: { overridden: true, source: 'override', open: true, deadlineAt: new Date(reopenedDeadline).toISOString() } })
    const after = await live(id)
    expect(after.lifecycleStatus).toBe('completed')                                    // lifecycle untouched
    expect(after.refundWindowClosure).toEqual(before.refundWindowClosure)              // first-closure evidence untouched
    expect(after.refundWindowOverride).toMatchObject({ reason: 'Organizer was travelling during the window', by: SUPER, action: 'reopen' })
    // eligible again — with EXACTLY the same units, cap and deduction as inside the original window
    const now = (await refundOf(id)).wa
    expect(now).toMatchObject({ eligible: true })
    expect({ q: now.quantity, cap: now.upperBoundPaise, d: now.deduction }).toEqual({ q: capBefore.quantity, cap: capBefore.upperBoundPaise, d: capBefore.deduction })
    const [a] = await audits(id)
    expect(a).toMatchObject({
      adminUid: SUPER, actorRole: 'super_admin', action: 'wallet_refund_window.reopened', entityType: 'event', entityId: id,
      reason: 'Organizer was travelling during the window',
      metadata: { newDeadlineAt: new Date(reopenedDeadline).toISOString(), previousPolicy: { hours: 24, source: 'locked' }, overrideAction: 'reopen' },
    })
    expect(typeof (a.metadata as Body).previousDeadlineAt).toBe('string')
    expect(a.createdAt).toBeTruthy()
  }, T)

  let requestId = ''
  it('E10 · a request submitted inside the reopened window is accepted with the override recorded on it', async () => {
    const id = `${P}_expired`
    const [r] = await svc.submitServiceRequests({ uid: U, callerUid: U, kind: 'refund', draftId: id, services: ['whatsapp'], note: 'late but approved' })
    requestId = r.id
    const doc = (await adminDb.doc(`walletServiceRequests/${r.id}`).get()).data()!
    expect(doc.window).toMatchObject({ submittedWithinWindow: true, windowSource: 'override', deadlineAt: new Date(reopenedDeadline).toISOString() })
    // repeated / duplicate request for the same service: refused while one is open
    await expect(svc.submitServiceRequests({ uid: U, callerUid: U, kind: 'refund', draftId: id, services: ['whatsapp'], note: 'again' }))
      .rejects.toMatchObject({ code: 'REQUEST_OPEN' })
  }, T)

  it('E11 · EXTEND again: a second, separate audit row; the first is untouched (append-only)', async () => {
    const id = `${P}_expired`
    const later = reopenedDeadline + 24 * H
    const r = await override(SUPER, id, { deadlineAt: new Date(later).toISOString(), reason: 'Second extension agreed with the organizer' })
    expect([r.status, r.body.action]).toEqual([200, 'extend'])
    const rows = (await audits(id)).sort((x, y) => String(x.action).localeCompare(String(y.action)))
    expect(rows.map(x => x.action)).toEqual(['wallet_refund_window.extended', 'wallet_refund_window.reopened'])
    expect(rows[0].metadata).toMatchObject({ previousDeadlineAt: new Date(reopenedDeadline).toISOString(), newDeadlineAt: new Date(later).toISOString() })
    // an override can never SHORTEN the window
    expect((await override(SUPER, id, { deadlineAt: new Date(reopenedDeadline).toISOString(), reason: 'Trying to shorten it again' })).body.code).toBe('DEADLINE_NOT_LATER')
  }, T)

  it('E12 · a pending request stays reviewable AFTER the deadline: approval at ≤ the net cap, deduction kept; units cannot be refunded twice', async () => {
    const id = `${P}_expired`
    const doc = (await adminDb.doc(`walletServiceRequests/${requestId}`).get()).data()!
    const net = (doc.deduction as { netPaise: number } | undefined)?.netPaise ?? (doc.refundUpperBoundPaise as number)
    // past every deadline (the override is withdrawn, so the window is closed): the approval is a review, not a submission
    await adminDb.doc(`events/${id}`).update({ refundWindowOverride: FS.FieldValue.delete() })
    expect((await refundOf(id)).wa).toMatchObject({ eligible: false })
    // the amount limit is unchanged by any window: one paisa above the frozen net is refused
    expect((await decide(SUPER, requestId, { action: 'approve', reason: 'Reviewed after the window', approvedAmountPaise: net + 1 })).body.code).toBe('AMOUNT_ABOVE_LIMIT')
    const approved = await decide(SUPER, requestId, { action: 'approve', reason: 'Reviewed after the window', approvedAmountPaise: net })
    expect(approved.status).toBe(200)
    const after = (await adminDb.doc(`walletServiceRequests/${requestId}`).get()).data()!
    expect(after).toMatchObject({ status: 'approved', approvedAmountPaise: net })
    expect(after.deduction).toEqual(doc.deduction)                                       // frozen deduction unchanged
    expect(after.window).toEqual(doc.window)                                             // submission evidence unchanged
    // the units are retired: a new refund of the same service finds nothing unused
    expect((await refundOf(id)).wa).toMatchObject({ eligible: false, code: 'NOTHING_UNUSED' })
  }, T)

  // ── publish: platform default for new events, the organizer's pre-publish choice ─────────────────
  it('E13 · a NEW event receives the platform default at first publish; a pre-publish choice wins; changing the default never moves it', async () => {
    const { businessConfig } = await import('@/lib/config/businessConfigService')
    await adminDb.doc('system/businessConfiguration').set({ wallet: { serviceRefundWindowHours: 72 } }, { merge: true })
    businessConfig.invalidateCache()
    const publish = withPublishAgreement((await import('@/app/api/events/publish/route')).POST)
    const draftFor = (id: string, extra: Body = {}) => ({
      id, uid: U, status: 'draft', lifecycleStatus: 'draft', currentStep: 7, completedValues: Array(9).fill(null),
      eventType: 'sports', eventSubtype: 'marathon', customEventSubtype: null, campaignType: 'event_only', linkedCampaign: null,
      visibility: 'public', accessControl: { type: 'open', approvedContacts: [], confirmationMode: 'auto' },
      pricing: { eventType: 'free', feeModel: 'organizer_pays', passes: [{
        id: 'pass_0', name: '5K', code: 'FIVEK', description: 'Five kilometres.', type: 'free', price: 0,
        earlyBirdEnabled: false, earlyBirdPrice: null, earlyBirdEndDate: '', unlimited: true, quantity: null,
        minPurchase: 1, maxPurchase: 5, hideWhenSoldOut: false, salesStartDate: '2026-01-01', salesEndDate: '2099-12-30',
        showRemainingSeats: true, visibility: 'public', featured: false, benefits: ['Medal'], customBenefits: [],
        raceDetails: null, eventType: 'sports', eventSubtype: 'running',
        advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] }, status: 'active' }] },
      registrationForm: { template: 'standard', fields: [
        { id: 'f0', label: 'T-shirt size', type: 'select', required: true, placeholder: '', helpText: '', options: ['S', 'M', 'L'], linkedPassIds: [] }] },
      eventDetails: {
        info: { name: `Window ${id}`, tagline: 'Refund window', description: 'An event used to verify the refund request window at publish. '.repeat(3),
          coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
        schedule: { startDate: '2099-12-31', startTime: '06:00', endDate: '2099-12-31', endTime: '12:00', timezone: 'Asia/Kolkata' },
        venue: { type: 'physical', physical: { name: 'Cubbon Park', address: 'MG Road', city: 'Bengaluru', state: 'Karnataka' } },
        organizer: { name: 'Window Events', email: 'window@example.test', phone: '+919999999999', website: 'https://example.test' },
      },
      communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 100,
      createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'), ...extra,
    })
    const doPublish = async (id: string) => {
      h.who = U
      const res = await publish(req('/api/events/publish', 'POST', { draftId: id }))
      const body = await res.json() as { slug?: string; error?: string; reason?: string }
      if (body.slug) { for (const c of ['events', 'eventLicenses', 'registrationCounters', 'publishBaselines']) cleanup.add(`${c}/${body.slug}`) }
      return { status: res.status, body }
    }
    // (a) untouched: the platform default (72 h) is stamped on the live event
    const a = `${P}-pub-a`
    await put(`users/${U}/eventDrafts/${a}`, draftFor(a))
    const ra = await doPublish(a)
    expect([ra.status, ra.body.reason ?? null], JSON.stringify(ra.body)).toEqual([200, null])
    expect((await live(ra.body.slug!)).refundRequestWindow).toMatchObject({ mode: 'hours', hours: 72, setBy: 'platform_default' })
    // (b) chosen before publishing (through the organizer route): the choice is published, not the default
    const b = `${P}-pub-b`
    await put(`users/${U}/eventDrafts/${b}`, draftFor(b))
    expect((await orgWindow(U, b)).body).toMatchObject({ hours: 72, source: 'platform_default', locked: false })
    expect((await orgWindow(U, b, 'PUT', { hours: 168 })).status).toBe(200)
    const rb = await doPublish(b)
    expect(rb.status).toBe(200)
    expect((await live(rb.body.slug!)).refundRequestWindow).toMatchObject({ hours: 168, setBy: U })
    // (c) changing the platform default later never moves a published event's window
    await adminDb.doc('system/businessConfiguration').set({ wallet: { serviceRefundWindowHours: 24 } }, { merge: true })
    businessConfig.invalidateCache()
    expect((await orgWindow(U, a)).body).toMatchObject({ hours: 72, source: 'event' })
  }, T)
})
