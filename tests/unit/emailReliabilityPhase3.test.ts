// EMAIL-REL-3 — organizer notifications: pure delivery gates, the notice builders (stable ids, content rules), the
// templates' copy, and source contracts pinning WHERE each notice is staged (inside the committing transaction) and
// that no direct, non-durable send remains.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: (id: string) => ({ id }) }), batch: () => ({}) }, adminAuth: {} }))

import {
  organizerNoticeDoc, walletTopupNotice, settlementNotice, payoutDecisionNotice, walletTopupNoticeId, servicePurchaseNoticeId,
  settlementNoticeId, payoutReviewNoticeId, isOrganizerNoticeTemplate, rupees,
} from '@/lib/notifications/organizerNotice'
import { accountNoticeSkip, settlementNoticeSkip, payoutNoticeSkip, topupNoticeSkip } from '@/lib/notifications/organizerNoticeDelivery'
import { renderWalletRechargedEmail, renderServicePurchasedEmail } from '@/lib/notifications/templates/organizer'
import { settlementApprovedTemplate, settlementPaidTemplate } from '@/lib/email/templates/settlement'
import { welcomeTemplate } from '@/lib/email/templates/welcome'
import { purchaseLines } from '@/lib/notifications/servicePurchase'
import { accountStatusNotice } from '@/lib/admin/organizerService'
import { moderationNotice } from '@/lib/admin/moderationService'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const between = (s: string, a: string, b: string) => { const i = s.indexOf(a); return s.slice(i, s.indexOf(b, i + a.length)) }

describe('delivery gates (pure)', () => {
  it('welcome: never to a suspended, banned or never-activated account; a legacy record (no status) is active', () => {
    expect(accountNoticeSkip('suspended', 'account_welcome', {})).toBe('account_suspended')
    expect(accountNoticeSkip('banned', 'account_welcome', {})).toBe('account_banned')
    expect(accountNoticeSkip('pending', 'account_welcome', {})).toBe('account_not_activated')
    expect(accountNoticeSkip('active', 'account_welcome', {})).toBeNull()
    expect(accountNoticeSkip(undefined, 'account_welcome', {})).toBeNull()
  })
  it('account-status notice: only while the account is STILL in the announced state', () => {
    expect(accountNoticeSkip('suspended', 'account_status', { status: 'suspended' })).toBeNull()
    expect(accountNoticeSkip('active', 'account_status', { status: 'suspended' })).toBe('account_status_changed')
    expect(accountNoticeSkip('banned', 'account_status', { status: 'active' })).toBe('account_status_changed')
    expect(accountNoticeSkip(undefined, 'account_status', { status: 'active' })).toBeNull()
  })
  it('a suspended / banned organizer still receives MONEY notices (they record their own money)', () => {
    for (const t of ['wallet_recharged', 'settlement_paid', 'payout_profile_rejected'] as const) expect(accountNoticeSkip('suspended', t, {})).toBeNull()
  })
  it('settlement: the announced state must still hold, for this organizer', () => {
    const s = (status: string, extra: Record<string, unknown> = {}) => ({ organizerUid: 'o1', status, amountPaise: 100, ...extra })
    expect(settlementNoticeSkip(null, 'o1', 'settlement_approved')).toBe('settlement_missing')
    expect(settlementNoticeSkip(s('approved'), 'o2', 'settlement_approved')).toBe('organizer_mismatch')
    expect(settlementNoticeSkip(s('approved'), 'o1', 'settlement_approved')).toBeNull()
    expect(settlementNoticeSkip(s('paid', { utrNumber: 'UTR1' }), 'o1', 'settlement_approved')).toBeNull()   // approved, then paid
    expect(settlementNoticeSkip(s('rejected'), 'o1', 'settlement_approved')).toBe('settlement_rejected')
    expect(settlementNoticeSkip(s('rejected'), 'o1', 'settlement_rejected')).toBeNull()
    expect(settlementNoticeSkip(s('approved'), 'o1', 'settlement_rejected')).toBe('settlement_approved')
    expect(settlementNoticeSkip(s('paid'), 'o1', 'settlement_paid')).toBe('settlement_paid')               // no UTR: not announced
    expect(settlementNoticeSkip(s('paid', { utrNumber: 'UTR1' }), 'o1', 'settlement_paid')).toBeNull()
    expect(settlementNoticeSkip(s('rejected'), 'o1', 'settlement_requested')).toBeNull()                  // the request happened
  })
  it('payout profile: a verification is announced only for the version still verified', () => {
    expect(payoutNoticeSkip(null, 'payout_profile_verified', { version: 5 })).toBe('payout_profile_missing')
    expect(payoutNoticeSkip({ isVerified: true, verifiedVersion: 5 }, 'payout_profile_verified', { version: 5 })).toBeNull()
    expect(payoutNoticeSkip({ isVerified: true, verifiedVersion: 9 }, 'payout_profile_verified', { version: 5 })).toBe('profile_changed_since_verified')
    expect(payoutNoticeSkip({ isVerified: false }, 'payout_profile_verified', { version: 5 })).toBe('no_longer_verified')
    expect(payoutNoticeSkip({ isVerified: false, rejectionNote: 'x' }, 'payout_profile_rejected', {})).toBeNull()
    expect(payoutNoticeSkip({ isVerified: true }, 'payout_profile_rejected', {})).toBe('verified_since')
  })
  it('wallet top-up: credited, this organizer, ledger row present', () => {
    expect(topupNoticeSkip(null, null, 'o1')).toBe('topup_missing')
    expect(topupNoticeSkip({ uid: 'o2', status: 'credited' }, {}, 'o1')).toBe('organizer_mismatch')
    expect(topupNoticeSkip({ uid: 'o1', status: 'pending' }, {}, 'o1')).toBe('topup_not_credited')
    expect(topupNoticeSkip({ uid: 'o1', status: 'credited' }, null, 'o1')).toBe('ledger_missing')
    expect(topupNoticeSkip({ uid: 'o1', status: 'credited' }, { amountPaise: 1 }, 'o1')).toBeNull()
  })
})

describe('notice builders — stable identities and content rules', () => {
  it('ids are deterministic per occurrence and Firestore-safe', () => {
    expect(walletTopupNoticeId('order_ABC')).toBe('wallet-topup-order_ABC')
    expect(servicePurchaseNoticeId('lic_x')).toBe('svc_purchase_lic_x')
    expect(settlementNoticeId('s1', 'paid')).toBe('settlement_paid_s1')
    expect(settlementNoticeId('s1', 'approved')).not.toBe(settlementNoticeId('s1', 'paid'))
    expect(payoutReviewNoticeId('u/1', 'verify', 123)).toBe('payout_review_verify_u_1_123')
    expect(payoutDecisionNotice('u1', 'verify', null).id).toBe('payout_review_verify_u1_v')
  })
  it('the wallet notice keeps the verify route\'s in-app id (one inbox item per credit) and names the reference', () => {
    const n = walletTopupNotice('o1', 'order_1', 50000, 120000, 'pay_9')
    expect(n.id).toBe('wallet-topup-order_1')
    expect(n.template).toBe('wallet_recharged')
    expect(n.templateRef).toEqual({ orderId: 'order_1' })
    expect(n.inbox).toMatchObject({ category: 'wallet', type: 'WALLET_RECHARGED' })
    expect(n.facts).toEqual([{ label: 'Reference', value: 'pay_9' }])
    expect(n.intro).toContain('₹500.00')
    expect(n.intro).toContain('₹1,200.00')
  })
  it('settlement notices: approved never claims money was sent; requested says nothing was transferred', () => {
    expect(settlementNotice('s1', 'o1', 'approved', 100000).intro).toMatch(/has not been sent/)
    expect(settlementNotice('s1', 'o1', 'requested', 100000).intro).toMatch(/Nothing has been transferred yet/)
    expect(settlementNotice('s1', 'o1', 'paid', 100000).template).toBe('settlement_paid')
    expect(settlementNotice('s1', 'o1', 'rejected', 100000).intro).not.toMatch(/balance/)
  })
  it('the stored document holds references only (no bank / UPI / IFSC / PAN), with the outbox delivery fields', () => {
    const d = organizerNoticeDoc(payoutDecisionNotice('u1', 'reject', 42))
    expect(d).toMatchObject({ audience: { kind: 'organizer', organizerUid: 'u1' }, template: 'payout_profile_rejected', templateRef: { version: 42 }, status: 'pending', attempts: 0 })
    expect(JSON.stringify(d)).not.toMatch(/ifsc|account ?number|upi:|pan\b/i)
  })
  it('templates are the known set only', () => {
    expect(isOrganizerNoticeTemplate('settlement_paid')).toBe(true)
    expect(isOrganizerNoticeTemplate('anything_else')).toBe(false)
    expect(rupees(12345)).toBe('₹123.45')
  })
})

describe('template copy', () => {
  it('wallet email shows the transaction reference (escaped)', () => {
    const r = renderWalletRechargedEmail({ to: 'a@b.c', organizerName: 'A', amountPaise: 100, newBalancePaise: 200, reference: 'pay_<x>' })
    expect(r.html).toContain('Reference:</strong> pay_&lt;x&gt;')
  })
  it('settlement approved: queued, NOT sent; paid: payout account (bank or UPI) with the UTR', () => {
    const a = settlementApprovedTemplate({ to: 'a@b.c', organizerName: 'A', amountPaise: 100, requestedAt: '2026-11-01T00:00:00Z', reference: 'req1' })
    expect(a.html).toMatch(/has not been sent to your bank account yet/)
    expect(a.html).not.toMatch(/shortly/)
    expect(a.html).toContain('req1')
    const p = settlementPaidTemplate({ to: 'a@b.c', organizerName: 'A', amountPaise: 100, utrNumber: 'UTR123', paidAt: '2026-11-01T00:00:00Z' })
    expect(p.html).toContain('UTR123')
    expect(p.html).toMatch(/payout account \(bank account or UPI\)/)
  })
  it('welcome: an organizer with no name is greeted "there", never "Welcome, !"', () => {
    const w = welcomeTemplate({ to: 'a@b.c', name: '', orgName: '' })
    expect(w.subject).toBe('Welcome to RegisterDesk, there!')
    expect(welcomeTemplate({ to: 'a@b.c', name: '  Asha  Rao', orgName: '' }).subject).toBe('Welcome to RegisterDesk, Asha!')
  })
  it('an activation order is announced as the licence purchase', () => {
    const base = { to: 'a@b.c', organizerName: 'A', eventName: 'Run', lines: [], amountPaise: 100, gstPaise: null, discountPaise: null, orderId: 'o', paymentId: null, purchasedAt: 'now', balances: [], walletUrl: '/w' }
    expect(renderServicePurchasedEmail({ ...base, licenceActivation: true }).subject).toBe('Event licence activated for “Run”')
    expect(renderServicePurchasedEmail(base).subject).toBe('Purchase confirmed for “Run”')
  })
  it('a printed-badge order has a purchase line (it used to be skipped as "nothing bought")', () => {
    expect(purchaseLines({ purpose: 'print_badges', badgePurchase: { quantity: 200, netBasePaise: 1000, netGstPaise: 180, netPaise: 1180 } }))
      .toEqual([{ label: 'Printed ID badges', quantity: 200, basePaise: 1000, gstPaise: 180, totalPaise: 1180 }])
    expect(purchaseLines({ purpose: 'activation', badgePurchase: { quantity: 5 } })).toEqual([])
  })
})

describe('account status + moderation notices', () => {
  it('the admin\'s free-text reason is not emailed; the notice is gated on the current status', () => {
    for (const a of ['suspend', 'ban', 'reactivate'] as const) {
      const n = accountStatusNotice('u1', a, 'INTERNAL: report #42 resolution text', 1)
      expect(JSON.stringify(n)).not.toContain('INTERNAL')
      expect(n.template).toBe('account_status')
      expect(n.templateRef).toEqual({ status: a === 'reactivate' ? 'active' : a === 'ban' ? 'banned' : 'suspended' })
    }
    expect(accountStatusNotice('u1', 'reactivate', '', 1).intro).not.toMatch(/publish/i)
  })
  it('moderation notice: one per action, organizer audience, plain text', () => {
    const n = moderationNotice('u1', 'event', 'take_down', 'My <Run>', 'spam', 7)
    expect(n.id).toBe('moderation_event_take_down_u1_7')
    expect(n.audience).toEqual({ kind: 'organizer', organizerUid: 'u1' })
    expect(n.intro).toContain('New registrations are blocked.')
  })
})

describe('source contracts — staged in the committing transaction, no direct send left', () => {
  it('wallet: both credit transactions stage the notice AFTER the ledger row, before returning', () => {
    const w = src('lib/firebase/firestore/wallet.ts')
    const auto = between(w, 'export async function atomicTopupCredit(', 'export const REVIEW_CREDITABLE_TOPUP_STATUSES')
    expect(auto.indexOf('txn.create(ledgerRef')).toBeLessThan(auto.indexOf('stageOrganizerNotice(txn, walletTopupNotice('))
    expect(auto.indexOf('stageOrganizerNotice(txn')).toBeLessThan(auto.indexOf('return { newBalance: updated, credited: true }'))
    // the idempotent replay branch returns BEFORE any write — so a replay never stages
    expect(auto.indexOf("if (topup.status === 'credited')")).toBeLessThan(auto.indexOf('stageOrganizerNotice'))
    const rev = between(w, 'export async function creditTopupUnderReview<T>(', '\n}\n')
    expect(rev.indexOf('txn.create(ledgerRef')).toBeLessThan(rev.indexOf('stageOrganizerNotice(txn, walletTopupNotice('))
  })
  it('wallet: every credit path delivers the staged notice; the verify route no longer sends the email itself', () => {
    const v = src('app/api/organizer/wallet/topup/verify/route.ts')
    expect(v).toContain('scheduleOrganizerNotice(walletTopupNoticeId(topupRef.id))')
    expect(v).not.toMatch(/WALLET_RECHARGED, \{\s*to:|notifyWalletRecharged/)
    expect(src('app/api/webhooks/razorpay/route.ts')).toContain('if (result.credited) scheduleOrganizerNotice(walletTopupNoticeId(orderId))')
    const rec = src('lib/wallet/topupReconciliation.ts')
    expect(rec).toContain('if (result.credited) scheduleOrganizerNotice(walletTopupNoticeId(d.orderId))')
    expect(rec).toContain('scheduleOrganizerNotice(walletTopupNoticeId(o.id))')
    expect(src('lib/wallet/topupReview.ts')).toContain('scheduleOrganizerNotice(walletTopupNoticeId(orderId))')
  })
  it('settlement: every transition stages its notice in its own transaction; no direct settlement email remains', () => {
    const r = src('app/api/admin/settlements/[id]/route.ts')
    expect(r).not.toMatch(/sendSettlement(Approved|Rejected|Paid)Email/)
    for (const [k, n] of [['approved', 1], ['rejected', 1], ['paid', 3]] as const) {
      expect(r.split(`settlementNotice(id, `).filter(x => x.includes(`'${k}'`)).length).toBeGreaterThanOrEqual(1)
      expect((r.match(new RegExp(`settlementNoticeId\\(id, '${k}'\\)`, 'g')) ?? []).length).toBe(n)
    }
    // the alternative-transfer path stages only on a real (non-replayed) recording
    const ex = between(r, "if (action === 'transfer_exception_approve')", "if (action === 'transfer_exception_decline')")
    expect(ex.indexOf('return { duplicate: true')).toBeLessThan(ex.indexOf('stageOrganizerNotice(tx'))
    expect(ex).toMatch(/if \(!out\.duplicate\) \{[\s\S]*scheduleOrganizerNotice\(settlementNoticeId\(id, 'paid'\)\)/)
    const req = src('app/api/organizer/settlements/route.ts')
    expect(req).toContain("stageOrganizerNotice(tx, settlementNotice(newRef.id, uid, 'requested', amountPaise))")
  })
  it('payout profile: staged with the decision only when it changes something; no after() email', () => {
    const r = src('app/api/admin/payout-profiles/[uid]/route.ts')
    expect(r).toContain("? !wasVerified || (p.verifiedVersion ?? null) !== version")
    expect(r).toContain(': wasVerified || (p.rejectionNote ?? null) !== (rejectionNote ?? null)')
    expect(r).toContain('if (decisionNoticeId) scheduleOrganizerNotice(decisionNoticeId)')
    expect(r).not.toMatch(/PAYOUT_PROFILE_(VERIFIED|REJECTED), \{|sendDecisionEmail/)
  })
  it('service purchases: the organizer email is the durable notice; sweep + badge paths now notify', () => {
    const s = src('lib/notifications/servicePurchase.ts')
    expect(s).not.toMatch(/NotificationType\.SERVICE_PURCHASED,/)
    expect(s).toContain("if (prior.exists && typeof prior.get('organizerNoticeId') !== 'string') return 'duplicate'")
    expect(s.indexOf('enqueueOrganizerNotice(')).toBeLessThan(s.indexOf('const s3 = await adminDb.runTransaction('))
    expect(src('lib/licensing/serviceOrderSweep.ts')).toContain("if (s.kind === 'applied' || s.kind === 'already_applied') scheduleServicePurchaseNotification(o.orderId)")
    expect(src('lib/licensing/printBadgePurchase/settle.ts')).toContain("if (a.kind === 'ok' || a.kind === 'already') notifyBadgePurchase(input.orderId)")
    expect(src('lib/licensing/printBadgePurchase/orders.ts')).toContain('notifyBadgePurchase(o.orderId)')
  })
  it('the outbox resolves organizer templates at delivery and settles a stale one as skipped', () => {
    const o = src('lib/notifications/outbox.ts')
    expect(o).toContain("if (d.audience.kind === 'organizer' && isOrganizerNoticeTemplate(d.template))")
    expect(o).toMatch(/if \(p\.kind === 'skip'\) \{[\s\S]{0,400}status: 'skipped'/)
    expect(o).not.toContain("d.template === 'account_welcome'")
  })
  it('moderation notices are queued on the outbox and awaited by every caller', () => {
    expect(src('lib/admin/moderationService.ts')).not.toMatch(/void \(async|notificationEngine\.send/)
    for (const f of ['app/api/admin/events/[slug]/route.ts', 'app/api/admin/campaigns/[slug]/route.ts', 'lib/admin/reportService.ts']) {
      expect(src(f)).toMatch(/await notifyOrganizerModeration\(/)
    }
  })
  it('OTP verification is untouched apart from its Phase 1 welcome staging', () => {
    expect(src('app/api/auth/verify-otp/route.ts')).toContain('if (activated && !welcomeSnapT.exists) stageOutboxMessage(tx, welcomeMessage(uid))')
  })
})
