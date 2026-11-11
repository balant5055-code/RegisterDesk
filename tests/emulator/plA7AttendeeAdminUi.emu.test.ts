// PL-A7 — attendee + Super Admin UI accuracy, proved on REAL Firestore through the real routes the screens read:
//   • P2-13  the ticket's own verdict (ticketValidity) === the entry gate's verdict (POST /api/checkin/scan)
//            for paid / refunded / refund-pending / partially refunded / cancelled registrations
//   • P2-17  GET /api/admin/transactions carries the reversal fields the console labels rows by
//   • PL-A6  Organizer 360's balance === the organizer's own finance balance (same server helpers)
//   • P2-16  the manual-refund + cancellation-liability endpoints the new panels call are Super-Admin-only
// Stubbed: Razorpay SDK (no money moves), auth identity, Sentry, notifications, CRM/webhooks. PRIVATE namespace.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const DAY = 86_400_000
const SUPER = `pla7-super-${P}`
const OTHER_ADMINISH = `pla7-org-not-admin-${P}`

const h = vi.hoisted(() => ({ who: '' as string, admin: '' as string }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_pla7', RAZORPAY_KEY_SECRET: 'pla7',
  razorpay: { payments: {
    refund: async () => { throw new Error('no refund may be created in this suite') },
    fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
  } },
}))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.admin === SUPER ? SUPER : null), legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.admin === SUPER ? SUPER : null),
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))

const req = (url: string, method = 'GET', body?: unknown) => new NextRequest(url, {
  method, headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => null) as Record<string, unknown> | null })

describeEmu('PL-A7 · attendee + Super Admin UI accuracy', () => {
  let db: import('firebase-admin/firestore').Firestore
  let ticketValidity: typeof import('@/lib/registrations/ticketValidity').ticketValidity
  const docs: string[] = []
  const saved = process.env.ADMIN_UIDS
  const ORG = `pla7-org-${P}`
  const EV = `pla7-ev-${P}`
  let n = 0

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    process.env.ADMIN_UIDS = SUPER
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ ticketValidity } = await import('@/lib/registrations/ticketValidity'))
    const base = {
      eventType: 'conference', eventDetails: { seo: { urlSlug: EV }, info: { name: EV } },
      registrationForm: { fields: [], registrationRules: {} },
      pricing: { passes: [{ id: 'p1', name: 'General', price: 500, unlimited: true, quantity: null }] },
    }
    docs.push(`users/${ORG}`, `users/${ORG}/eventDrafts/${EV}`, `events/${EV}`, `users/${OTHER_ADMINISH}`)
    await db.doc(`users/${ORG}`).set({ uid: ORG, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`users/${OTHER_ADMINISH}`).set({ uid: OTHER_ADMINISH, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
    await db.doc(`users/${ORG}/eventDrafts/${EV}`).set({ status: 'published', ...base })
    await db.doc(`events/${EV}`).set({ uid: ORG, draftId: EV, slug: EV, lifecycleStatus: 'published', ...base })
  }, T)

  afterAll(async () => {
    process.env.ADMIN_UIDS = saved
    for (const p of docs) await db.recursiveDelete(db.doc(p)).catch(() => null)
    for (const c of ['eventStats', 'registrationCounters', 'checkins', 'attendanceLog']) {
      for (const d of (await db.collection(c).where('eventSlug', '==', EV).get().catch(() => ({ docs: [] }))).docs) await d.ref.delete()
    }
  }, T)

  // ── P2-13 ──────────────────────────────────────────────────────────────────────────────────────────
  describe('P2-13 · the ticket says what the door does', () => {
    const reg = async (data: Record<string, unknown>) => {
      const id = `pla7-r-${P}-${++n}`, code = `RD-PLA7${P}${n}`
      docs.push(`registrations/${id}`)
      const doc = {
        organizerUid: ORG, eventSlug: EV, eventName: EV, status: 'confirmed', paymentStatus: 'paid', passId: 'p1', passName: 'General',
        amount: 50_000, attendee: { name: `P ${n}`, email: `p${n}.${P}@test.local` }, ticketCode: code, checkedIn: false, registeredAt: new Date(), ...data,
      }
      await db.doc(`registrations/${id}`).set(doc)
      return { id, code, doc }
    }
    const scan = async (code: string) => {
      const { POST } = await import('@/app/api/checkin/scan/route')
      h.who = ORG
      try { return await json(await POST(req('http://localhost/api/checkin/scan', 'POST', { ticketCode: code, source: 'manual' }))) }
      finally { h.who = '' }
    }

    it.each([
      ['paid',                  { paymentStatus: 'paid' }],
      ['fully refunded',        { paymentStatus: 'refunded', refundAmount: 50_000 }],
      ['refund in progress',    { paymentStatus: 'refund_pending' }],
      ['partially refunded',    { paymentStatus: 'paid', gatewayRefundedPaise: 20_000 }],
      ['partial manual refund', { paymentStatus: 'paid', manualRefunds: { refundedPaise: 10_000 } }],
      ['cancelled',             { status: 'cancelled', paymentStatus: 'paid' }],
      ['cancelled + refunded',  { status: 'cancelled', paymentStatus: 'refunded', refundAmount: 50_000 }],
    ])('%s — ticket.valid === door admits', async (_name, data) => {
      const r = await reg(data)
      const v = ticketValidity(r.doc as never)
      const s = await scan(r.code)
      const admitted = s.status === 200 && s.body?.success === true
      expect({ status: s.status, admitted, err: s.body?.error ?? null, code: s.body?.code ?? null }).toMatchObject({ admitted: v.valid })
      const after = (await db.doc(`registrations/${r.id}`).get()).data() as Record<string, unknown>
      expect(after.checkedIn === true).toBe(v.valid)
      if (v.voided) expect(v.label).not.toMatch(/confirm/i)
    }, T)
  })

  // ── P2-17 ──────────────────────────────────────────────────────────────────────────────────────────
  describe('P2-17 · the admin ledger carries the reversal fields', () => {
    it('sale + manual / partial / dispute-partial reversals come back with parent + method + amounts', async () => {
      const future = new Date(Date.now() + 400 * DAY)   // newest rows → first page of the paidAt-desc list
      const sale = `ptx_pla7sale_${P}`
      const rows: Record<string, Record<string, unknown>> = {
        [sale]: { status: 'refunded', grossAmountPaise: 50_000, netSettlementPaise: 45_000 },
        [`ptx_mrefund_pla7_${P}`]: { parentTransactionId: sale, refundMethod: 'manual', grossAmountPaise: -10_000, netSettlementPaise: -9_000 },
        [`${sale}_partial_rfnd${P}`]: { parentTransactionId: sale, refundMethod: 'gateway_partial', grossAmountPaise: 0, refundGrossPaise: 15_000, netSettlementPaise: -13_500 },
        [`${sale}_dsppartial_d${P}`]: { parentTransactionId: sale, reversalMethod: 'dispute_partial_loss', grossAmountPaise: 0, lossGrossPaise: 5_000, netSettlementPaise: -4_500 },
      }
      let i = 0
      for (const [id, extra] of Object.entries(rows)) {
        docs.push(`platformTransactions/${id}`)
        await db.doc(`platformTransactions/${id}`).set({
          type: 'event_registration', organizerUid: ORG, entityId: EV, sourceId: `pla7-src-${P}`, payerName: 'x', payerEmail: 'x@x.test',
          platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, currency: 'INR', gateway: 'razorpay', status: 'success',
          paidAt: new Date(future.getTime() - (i++) * 1000), ...extra,
        })
      }
      const { GET } = await import('@/app/api/admin/transactions/route')
      h.admin = SUPER
      const r = await json(await GET(req('http://localhost/api/admin/transactions?limit=10')))
      h.admin = ''
      expect(r.status).toBe(200)
      const list = (r.body?.transactions ?? r.body?.items ?? []) as Array<Record<string, unknown>>
      const by = new Map(list.map(t => [t.id as string, t]))
      const { ledgerRowMeaning } = await import('@/lib/finance/ledgerRowKind')
      const m = (id: string) => ledgerRowMeaning(by.get(id) as never)
      expect(m(sale)).toMatchObject({ kind: 'sale' })
      expect(m(sale).label).toMatch(/fully refunded/)
      expect(m(`ptx_mrefund_pla7_${P}`)).toMatchObject({ kind: 'manual_refund', returnedPaise: 10_000, parentId: sale })
      expect(m(`${sale}_partial_rfnd${P}`)).toMatchObject({ kind: 'gateway_partial_refund', returnedPaise: 15_000, parentId: sale })
      expect(m(`${sale}_dsppartial_d${P}`)).toMatchObject({ kind: 'dispute_partial_loss', returnedPaise: 5_000, parentId: sale })
    }, T)

    it('a non-Super-Admin is refused (no ledger rows leak)', async () => {
      const { GET } = await import('@/app/api/admin/transactions/route')
      h.admin = OTHER_ADMINISH
      const r = await json(await GET(req('http://localhost/api/admin/transactions?limit=5')))
      h.admin = ''
      expect(r.status).toBe(403)
      expect(r.body?.transactions).toBeUndefined()
    }, T)
  })

  // ── PL-A6 follow-up ────────────────────────────────────────────────────────────────────────────────
  describe('Organizer 360 balance === the organizer\'s own balance', () => {
    it('same withdrawable / held-back / available, and payout state from the shared readiness', async () => {
      const uid = `pla7-o360-${P}`
      docs.push(`users/${uid}`, `organizerRevenueWallets/${uid}`, `organizerPayoutProfiles/${uid}`)
      await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
      await db.doc(`organizerRevenueWallets/${uid}`).set({
        organizerUid: uid, pendingPaise: 30_000, availablePaise: 120_000, inTransitPaise: 20_000, settledPaise: 50_000,
        lifetimeGrossPaise: 300_000, lifetimeFeesPaise: 30_000, lifetimeNetPaise: 270_000, updatedAt: new Date(),
      })
      const { GET } = await import('@/app/api/organizer/finance/route')
      h.who = uid
      const own = await json(await GET(req('http://localhost/api/organizer/finance')))
      h.who = ''
      expect(own.status).toBe(200)
      const { getOrganizer360Business } = await import('@/lib/admin/organizer360Service')
      const biz = await getOrganizer360Business(uid)
      expect(biz).not.toBeNull()
      const b360 = biz!.balance as unknown as Record<string, unknown>
      const bOwn = own.body!.balance as Record<string, unknown>
      expect(b360).toEqual(bOwn)
      expect(bOwn).toMatchObject({ availablePaise: 120_000, inTransitPaise: 20_000, pendingPaise: 30_000, paidOutPaise: 50_000, heldBackPaise: 0, exposureVerifiable: true })
      expect(bOwn.withdrawablePaise).toBeGreaterThan(0)
      expect(biz!.payout.state).toBe('missing')
    }, T)
  })

  // ── P2-16 ──────────────────────────────────────────────────────────────────────────────────────────
  describe('P2-16 · the panels\' endpoints are Super-Admin-only', () => {
    const regId = () => `pla7-mr-${P}`
    it('manual refunds: GET allowed for the Super Admin, refused for anyone else; POST refused for non-admin', async () => {
      docs.push(`registrations/${regId()}`)
      await db.doc(`registrations/${regId()}`).set({ organizerUid: ORG, eventSlug: EV, status: 'confirmed', paymentStatus: 'paid', amount: 50_000, attendee: { name: 'M', email: 'm@test.local' } })
      const list = await import('@/app/api/admin/registrations/[registrationId]/manual-refunds/route')
      const ctx = { params: Promise.resolve({ registrationId: regId() }) }
      h.admin = SUPER
      const ok = await json(await list.GET(req(`http://localhost/api/admin/registrations/${regId()}/manual-refunds`), ctx))
      h.admin = OTHER_ADMINISH
      const no = await json(await list.GET(req(`http://localhost/api/admin/registrations/${regId()}/manual-refunds`), { params: Promise.resolve({ registrationId: regId() }) }))
      const noPost = await json(await list.POST(req(`http://localhost/api/admin/registrations/${regId()}/manual-refunds`, 'POST', { amountPaise: 100, reason: 'test reason' }), { params: Promise.resolve({ registrationId: regId() }) }))
      const act = await import('@/app/api/admin/manual-refunds/[id]/route')
      const noAct = await json(await act.POST(req('http://localhost/api/admin/manual-refunds/x', 'POST', { action: 'cancel', reason: 'test reason' }), { params: Promise.resolve({ id: 'x' }) } as never))
      h.admin = ''
      expect(ok.status).toBe(200)
      expect([no.status, noPost.status, noAct.status]).toEqual([403, 403, 403])
      const after = (await db.doc(`registrations/${regId()}`).get()).data() as Record<string, unknown>
      expect(after.manualRefunds).toBeUndefined()
    }, T)

    it('cancellation liabilities: GET allowed for the Super Admin, GET + POST refused for anyone else', async () => {
      const { GET, POST } = await import('@/app/api/admin/finance/cancellation-liabilities/route')
      h.admin = SUPER
      const ok = await json(await GET(req('http://localhost/api/admin/finance/cancellation-liabilities?status=open&limit=5')))
      h.admin = OTHER_ADMINISH
      const no = await json(await GET(req('http://localhost/api/admin/finance/cancellation-liabilities?status=open&limit=5')))
      const noPost = await json(await POST(req('http://localhost/api/admin/finance/cancellation-liabilities', 'POST', { registrationId: regId(), decision: 'no_refund', reason: 'test reason', confirm: true, requestId: 'r1' })))
      h.admin = ''
      expect(ok.status).toBe(200)
      expect(Array.isArray(ok.body?.items)).toBe(true)
      expect([no.status, noPost.status]).toEqual([403, 403])
    }, T)
  })
})
