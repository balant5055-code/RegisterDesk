// EMAIL-REL-3 — organizer notifications, end to end on REAL Firestore (private emulator project): the REAL wallet credit
// transactions (atomicTopupCredit / creditTopupUnderReview), the REAL Super Admin settlement route (approve / reject /
// paid / record_transfer), the REAL service-purchase notifier, the REAL account-status and moderation services, and
// the REAL outbox worker / cron drain. Stubbed: the email ENGINE (every send recorded, results scripted), WhatsApp, the
// organizer webhook, Sentry and the Super Admin token check. No provider is reachable; nothing moves money.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `er3${process.pid}`

type SendResult = { success: boolean; error?: string; deliveryUnknown?: boolean; suppressed?: boolean }
const h = vi.hoisted(() => ({
  sends: [] as Array<{ type: string; to: string; p: Record<string, unknown> }>,
  failTo: new Map<string, number>(),
  delayMs: 0,
  afters: [] as Array<() => unknown>,
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (type: string, p: Record<string, unknown>): Promise<SendResult> => {
        if (h.delayMs) await new Promise(r => setTimeout(r, h.delayMs))
        h.sends.push({ type, to: String(p.to), p })
        const n = h.failTo.get(String(p.to)) ?? 0
        if (n > 0) { h.failTo.set(String(p.to), n - 1); return { success: false, error: 'throttled' } }
        return { success: true }
      },
    },
  }
})
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/integrations/webhooks', async orig => ({ ...(await orig<typeof import('@/lib/integrations/webhooks')>()), enqueueWebhook: async () => undefined }))
vi.mock('@/lib/admin/financialGuard', async orig => ({ ...(await orig<typeof import('@/lib/admin/financialGuard')>()), requireSuperAdmin: async () => ({ uid: 'er3-super' }) }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => { h.afters.push(fn) } }))

describeEmu('EMAIL-REL-3 · organizer notifications', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let outbox: typeof import('@/lib/notifications/outbox')
  let on: typeof import('@/lib/notifications/organizerNotice')
  let wallet: typeof import('@/lib/firebase/firestore/wallet')
  const ORG = `${P}-org`, ORG_EMAIL = `${P}-org@example.test`
  let n = 0

  const sendsOf = (type: string, to = ORG_EMAIL) => h.sends.filter(s => s.type === type && s.to === to)
  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  const tick = () => new Promise(r => setTimeout(r, 60))
  const flush = async () => { for (let i = 0; i < 5; i++) { await tick(); if (!h.afters.length) break; while (h.afters.length) await h.afters.shift()!() } }
  const drainAll = async () => { await flush(); for (let i = 0; i < 4; i++) await outbox.drainOutbox(50) }

  async function seedTopup(status = 'pending', amountPaise = 50_000) {
    const orderId = `order_${P}_${++n}`
    await db.collection('walletTopups').doc(orderId).set({ uid: ORG, amountPaise, status, createdAt: FS.Timestamp.now() })
    return orderId
  }
  async function patchSettlement(id: string, body: Record<string, unknown>) {
    const { PATCH } = await import('@/app/api/admin/settlements/[id]/route')
    const { NextRequest } = await import('next/server')
    const req = new NextRequest(`http://localhost/api/admin/settlements/${id}`, { method: 'PATCH', body: JSON.stringify(body), headers: { authorization: 'Bearer x', 'content-type': 'application/json' } })
    const res = await PATCH(req, { params: Promise.resolve({ id }) })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  async function seedSettlement(o: Record<string, unknown> = {}) {
    const id = `${P}-s${++n}`
    await db.collection('settlementRequests').doc(id).set({ organizerUid: ORG, amountPaise: 100_000, status: 'pending', requestedAt: FS.Timestamp.now(), paidAt: null, adminNote: '', reserved: false, ...o })
    return id
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    outbox = await import('@/lib/notifications/outbox')
    on = await import('@/lib/notifications/organizerNotice')
    wallet = await import('@/lib/firebase/firestore/wallet')
    await db.doc(`users/${ORG}`).set({ uid: ORG, role: 'organizer', accountStatus: 'active', workspaceOwner: true, email: ORG_EMAIL, name: 'Asha Rao' })
    await db.doc(`organizerPayoutProfiles/${ORG}`).set({ isVerified: true, verifiedVersion: 111, accountHolderName: 'Asha Rao', payoutMethod: 'upi', rejectionNote: null, updatedAt: FS.Timestamp.fromMillis(111) })
    await db.doc(`organizerRevenueWallets/${ORG}`).set({ availablePaise: 10_000_000, settledPaise: 0, inTransitPaise: 0, pendingPaise: 0 })
  }, T)
  beforeEach(async () => { await flush(); h.afters.length = 0; h.sends.length = 0; h.failTo.clear(); h.delayMs = 0 })
  afterAll(async () => {
    for (const c of ['notificationOutbox', 'walletTopups', 'walletTransactions', 'organizerWallets', 'settlementRequests', 'transferReferences', 'licenseOrders', 'purchaseNotifications', 'adminNotifications', 'adminAuditLogs', 'users', 'organizerPayoutProfiles', 'organizerRevenueWallets']) {
      const snap = await db.collection(c).get()
      for (const d of snap.docs) if (d.id.includes(P) || JSON.stringify(d.data()).includes(P)) await d.ref.delete().catch(() => null)
    }
  }, T)

  // ═══ Wallet top-ups ═══════════════════════════════════════════════════════════════════════════════
  describe('wallet top-up', () => {
    it('browser verify + webhook racing on one order: ONE credit, ONE notice, ONE email with amount and reference', async () => {
      const orderId = await seedTopup()
      const ref = db.collection('walletTopups').doc(orderId)
      const [a, b] = await Promise.all([
        wallet.atomicTopupCredit(ORG, 50_000, ref, 'pay_A'),
        wallet.atomicTopupCredit(ORG, 50_000, ref, 'pay_A'),
      ])
      expect([a.credited, b.credited].filter(Boolean)).toHaveLength(1)
      expect(await box(on.walletTopupNoticeId(orderId))).toMatchObject({ template: 'wallet_recharged', templateRef: { orderId }, status: 'pending' })
      await drainAll()
      const sent = sendsOf('WALLET_RECHARGED')
      expect(sent).toHaveLength(1)
      expect(sent[0].p).toMatchObject({ amountPaise: 50_000, reference: 'pay_A', organizerName: 'Asha Rao' })
      expect(typeof sent[0].p.newBalancePaise).toBe('number')
      // a later replay (cron / redelivered webhook) credits nothing and sends nothing
      expect((await wallet.atomicTopupCredit(ORG, 50_000, ref, 'pay_A')).credited).toBe(false)
      await drainAll()
      expect(sendsOf('WALLET_RECHARGED')).toHaveLength(1)
    }, T)

    it('a duplicate payment on a credited order, and a refused credit, notify nothing (no email before a commit)', async () => {
      const orderId = await seedTopup()
      const ref = db.collection('walletTopups').doc(orderId)
      await wallet.atomicTopupCredit(ORG, 50_000, ref, 'pay_1')
      await drainAll()
      h.sends.length = 0
      const dup = await wallet.atomicTopupCredit(ORG, 50_000, ref, 'pay_2')
      expect(dup).toMatchObject({ credited: false, creditedPaymentId: 'pay_1' })
      const bad = await seedTopup()
      await expect(wallet.atomicTopupCredit(ORG, 99, db.collection('walletTopups').doc(bad), 'pay_3')).rejects.toThrow()
      expect(await box(on.walletTopupNoticeId(bad))).toBeUndefined()
      await drainAll()
      expect(h.sends).toEqual([])
    }, T)

    it('a Super Admin reviewed credit of a held top-up gets the same notice', async () => {
      const orderId = await seedTopup('needs_review', 70_000)
      await wallet.creditTopupUnderReview(ORG, 70_000, db.collection('walletTopups').doc(orderId), 'pay_R', { adminUid: 'er3-super', recordId: `rec_${P}` }, {
        read: async () => null, stage: () => undefined,
      })
      await drainAll()
      expect(sendsOf('WALLET_RECHARGED').map(s => s.p.reference)).toEqual(['pay_R'])
    }, T)

    it('a failed send is retried and delivered once; concurrent workers send once', async () => {
      const orderId = await seedTopup()
      await wallet.atomicTopupCredit(ORG, 50_000, db.collection('walletTopups').doc(orderId), 'pay_F')
      const id = on.walletTopupNoticeId(orderId)
      h.failTo.set(ORG_EMAIL, 1)
      expect(await outbox.deliverOutboxMessage(id)).toBe('retry')
      expect(await box(id)).toMatchObject({ status: 'pending', attempts: 1 })
      h.delayMs = 150
      const both = await Promise.all([outbox.deliverOutboxMessage(id), outbox.deliverOutboxMessage(id)])
      expect(both.filter(x => x === 'sent')).toHaveLength(1)
      expect(sendsOf('WALLET_RECHARGED')).toHaveLength(2)                  // one failed attempt + one delivery
      expect(await box(id)).toMatchObject({ status: 'sent' })
    }, T)
  })

  // ═══ Settlements (the REAL Super Admin route) ═════════════════════════════════════════════════════
  describe('settlement', () => {
    it('approve → paid: approved email (not "sent"), then the paid email with the UTR; a repeated action sends nothing', async () => {
      const id = await seedSettlement()
      expect((await patchSettlement(id, { action: 'approve', reason: 'checked the request' })).status).toBe(200)
      expect((await patchSettlement(id, { action: 'approve', reason: 'checked the request' })).status).toBe(409)   // repeated: refused
      await drainAll()
      expect(sendsOf('SETTLEMENT_APPROVED').map(s => s.p)).toEqual([expect.objectContaining({ amountPaise: 100_000, reference: id })])
      const utr = `UTR${n}${process.pid}`.slice(0, 20)
      const paid = await patchSettlement(id, { action: 'paid', reason: 'bank transfer done', utrNumber: utr, confirmTransferCompleted: true })
      expect(paid.status).toBe(200)
      expect((await patchSettlement(id, { action: 'paid', reason: 'bank transfer done', utrNumber: utr, confirmTransferCompleted: true })).status).toBe(409)
      await drainAll()
      expect(sendsOf('SETTLEMENT_PAID').map(s => s.p)).toEqual([expect.objectContaining({ amountPaise: 100_000, utrNumber: utr })])
      expect(sendsOf('SETTLEMENT_APPROVED')).toHaveLength(1)
    }, T)

    it('reject: one rejection email with the note; an approval queued before a rejection is not sent', async () => {
      const id = await seedSettlement()
      expect((await patchSettlement(id, { action: 'reject', reason: 'bank details mismatch', adminNote: 'Bank details do not match' })).status).toBe(200)
      await drainAll()
      expect(sendsOf('SETTLEMENT_REJECTED').map(s => s.p)).toEqual([expect.objectContaining({ adminNote: 'Bank details do not match' })])
      // a stale approval notice (approved, then rejected before delivery) settles skipped
      const id2 = await seedSettlement()
      expect((await patchSettlement(id2, { action: 'approve', reason: 'checked the request' })).status).toBe(200)
      h.afters.length = 0                                                   // the approval's immediate delivery never ran
      expect((await patchSettlement(id2, { action: 'reject', reason: 'no transfer made', confirmNoTransfer: true })).status).toBe(200)
      await drainAll()
      expect(await box(on.settlementNoticeId(id2, 'approved'))).toMatchObject({ status: 'skipped', skipReason: 'settlement_rejected' })
      expect(sendsOf('SETTLEMENT_REJECTED')).toHaveLength(2)
      expect(sendsOf('SETTLEMENT_APPROVED')).toHaveLength(0)
    }, T)

    it('record_transfer (the transfer made while under review) sends the paid email too', async () => {
      const id = await seedSettlement({ status: 'approved', approvedBy: 'er3-super', payoutReview: { status: 'open', trigger: 'refund' } })
      const utr = `RTX${n}${process.pid}`.slice(0, 20)
      const r = await patchSettlement(id, { action: 'record_transfer', reason: 'transfer had completed', utrNumber: utr, confirmTransferCompleted: true })
      expect(r.status).toBe(200)
      await drainAll()
      expect(sendsOf('SETTLEMENT_PAID').map(s => s.p.utrNumber)).toEqual([utr])
    }, T)

    it('the request acknowledgement says nothing was transferred', async () => {
      const id = await seedSettlement()
      await on.enqueueOrganizerNotice(on.settlementNotice(id, ORG, 'requested', 100_000))
      // staged once per request: a second create of the same id is a duplicate
      expect(await on.enqueueOrganizerNotice(on.settlementNotice(id, ORG, 'requested', 100_000))).toBe('duplicate')
      await drainAll()
      const ack = sendsOf('CUSTOM_EMAIL').filter(s => String(s.p.subject).startsWith('Payout request received'))
      expect(ack).toHaveLength(1)
      expect(String(ack[0].p.html)).toContain('Nothing has been transferred yet')
    }, T)
  })

  // ═══ Payout profile ═══════════════════════════════════════════════════════════════════════════════
  describe('payout profile', () => {
    it('verified: sent for the verified version; a stale version is not announced; rejected while unverified', async () => {
      await on.enqueueOrganizerNotice(on.payoutDecisionNotice(ORG, 'verify', 111))
      await on.enqueueOrganizerNotice(on.payoutDecisionNotice(ORG, 'verify', 99))
      await drainAll()
      expect(sendsOf('PAYOUT_PROFILE_VERIFIED').map(s => s.p)).toEqual([expect.objectContaining({ accountHolderName: 'Asha Rao', payoutMethod: 'upi' })])
      expect(await box(on.payoutReviewNoticeId(ORG, 'verify', 99))).toMatchObject({ status: 'skipped', skipReason: 'profile_changed_since_verified' })
      // a rejection notice is not sent while the profile is (again) verified
      await on.enqueueOrganizerNotice(on.payoutDecisionNotice(ORG, 'reject', 222))
      await drainAll()
      expect(await box(on.payoutReviewNoticeId(ORG, 'reject', 222))).toMatchObject({ status: 'skipped', skipReason: 'verified_since' })
      expect(sendsOf('PAYOUT_PROFILE_REJECTED')).toHaveLength(0)
    }, T)
  })

  // ═══ Account status + welcome ═════════════════════════════════════════════════════════════════════
  describe('account status', () => {
    it('suspend → reactivate before delivery: the stale suspension is not sent, the reactivation is; no reason is emailed', async () => {
      const uid = `${P}-acct${++n}`, email = `${uid}@example.test`
      await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', email, name: 'Ravi' })
      const { setOrganizerAccountStatus } = await import('@/lib/admin/organizerService')
      expect((await setOrganizerAccountStatus(uid, 'suspend', 'er3-super', 'INTERNAL report note 42')).ok).toBe(true)
      h.afters.length = 0
      expect((await setOrganizerAccountStatus(uid, 'reactivate', 'er3-super', 'cleared')).ok).toBe(true)
      await drainAll()
      const mine = h.sends.filter(s => s.to === email)
      expect(mine.map(s => s.p.subject)).toEqual(['Your RegisterDesk account has been reactivated'])
      expect(JSON.stringify(mine)).not.toContain('INTERNAL')
      // a live suspension is delivered
      expect((await setOrganizerAccountStatus(uid, 'suspend', 'er3-super', 'INTERNAL again')).ok).toBe(true)
      await drainAll()
      expect(h.sends.filter(s => s.to === email).map(s => s.p.subject)).toContain('Your RegisterDesk account has been suspended')
      expect(JSON.stringify(h.sends)).not.toContain('INTERNAL')
    }, T)

    it('the welcome is not sent to an account suspended before it went out', async () => {
      const uid = `${P}-wel${++n}`
      await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'suspended', email: `${uid}@example.test`, name: '' })
      const id = `welcome_${uid}`
      expect(await outbox.enqueueOutboxMessage({ id, audience: { kind: 'organizer', organizerUid: uid }, template: 'account_welcome', subject: 'Welcome to RegisterDesk', heading: 'Welcome', intro: 'x', facts: [], path: '/dashboard', ctaLabel: 'Open' })).toBe('queued')
      await drainAll()
      expect(await box(id)).toMatchObject({ status: 'skipped', skipReason: 'account_suspended' })
      expect(h.sends.filter(s => s.type === 'ACCOUNT_WELCOME')).toHaveLength(0)
    }, T)
  })

  // ═══ Service / licence purchases ══════════════════════════════════════════════════════════════════
  describe('service and licence purchases', () => {
    async function seedOrder(o: Record<string, unknown>) {
      const id = `lic_${P}_${++n}`
      await db.collection('licenseOrders').doc(id).set({ orderId: id, organizerUid: ORG, eventId: `${P}-draft`, status: 'paid', amountPaise: 11_800, razorpayPaymentId: `pay_${n}`, paidAt: FS.Timestamp.now(), ...o })
      return id
    }
    const activation = { purpose: 'activation', capacityChange: { operation: 'activation', capacity: 100, previousCapacity: 0, basePaise: 10_000, gstPaise: 1_800, totalPaise: 11_800 } }

    it('licence activation: confirm + webhook + sweep converge → ONE organizer email announcing the licence', async () => {
      const { notifyServicePurchase } = await import('@/lib/notifications/servicePurchase')
      const id = await seedOrder(activation)
      const r = await Promise.all([notifyServicePurchase(id), notifyServicePurchase(id), notifyServicePurchase(id)])
      expect(r.filter(x => x === 'sent')).toHaveLength(1)
      await drainAll()
      const mine = sendsOf('SERVICE_PURCHASED')
      expect(mine).toHaveLength(1)
      expect(mine[0].p).toMatchObject({ orderId: id, amountPaise: 11_800, licenceActivation: true })
      expect(await notifyServicePurchase(id)).toBe('duplicate')            // a later recovery re-run
      await drainAll()
      expect(sendsOf('SERVICE_PURCHASED')).toHaveLength(1)
    }, T)

    it('an unpaid order, and an order already notified before this change, send nothing; a badge order is announced', async () => {
      const { notifyServicePurchase } = await import('@/lib/notifications/servicePurchase')
      const unpaid = await seedOrder({ ...activation, status: 'created' })
      expect(await notifyServicePurchase(unpaid)).toBe('not_paid')
      const legacy = await seedOrder(activation)
      await db.collection('purchaseNotifications').doc(legacy).set({ orderId: legacy, status: 'sent' })
      expect(await notifyServicePurchase(legacy)).toBe('duplicate')
      expect(await box(on.servicePurchaseNoticeId(legacy))).toBeUndefined()
      const badge = await seedOrder({ purpose: 'print_badges', badgePurchase: { quantity: 200, netBasePaise: 10_000, netGstPaise: 1_800, netPaise: 11_800 } })
      expect(await notifyServicePurchase(badge)).toBe('sent')
      await drainAll()
      const mine = sendsOf('SERVICE_PURCHASED')
      expect(mine.map(s => s.p.orderId)).toEqual([badge])
      expect(mine[0].p.lines).toEqual([expect.objectContaining({ label: 'Printed ID badges', quantity: 200 })])
    }, T)
  })

  // ═══ Moderation ═══════════════════════════════════════════════════════════════════════════════════
  it('an event take-down notice is queued durably and delivered once', async () => {
    const { notifyOrganizerModeration } = await import('@/lib/admin/moderationService')
    expect(await notifyOrganizerModeration(ORG, 'event', 'take_down', `Run ${P}`, 'misleading listing')).toBe('queued')
    await drainAll()
    const mine = sendsOf('CUSTOM_EMAIL').filter(s => s.p.subject === 'Your event has been taken down')
    expect(mine).toHaveLength(1)
  }, T)
})
