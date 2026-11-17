// EMAIL-REL-3 — DELIVERY side of an organizer notice (lib/notifications/organizerNotice.ts). Server-only; loaded
// lazily by deliverOutboxMessage so the outbox core does not import the wallet / settlement / licensing stack.
//
// resolveOrganizerNotice re-reads the authoritative record NOW and returns one of:
//   send    — the existing template + its payload (the outbox adds `to` per recipient);
//   generic — the premise holds; send the message's own stored layout (subject / heading / intro / facts);
//   skip    — the premise no longer holds: the message settles 'skipped' (terminal, never sent).
// It never writes anything. A read error throws — the outbox treats that as a definite failure and retries.

import { adminDb } from '@/lib/firebase/admin'
import { NotificationType } from '@/lib/notifications'
import { resolveAccountStatus } from '@/lib/admin/organizerTypes'
import { emailUrl } from '@/lib/email/appUrl'
import type { NoticeRef, OrganizerNoticeTemplate } from './organizerNotice'

export type NoticePlan =
  | { kind: 'send'; type: NotificationType; payload: Record<string, unknown>; recipients?: string[] }
  | { kind: 'generic' }
  | { kind: 'skip'; reason: string }

type Rec = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const iso = (v: unknown): string => {
  const d = (v as { toDate?: () => Date } | null)?.toDate?.()
  return d instanceof Date && !isNaN(d.getTime()) ? d.toISOString() : ''
}

/** Pure: may this account receive the notice? A suspended / banned organizer gets no welcome and no money notice. */
export function accountNoticeSkip(storedStatus: unknown, template: OrganizerNoticeTemplate, ref: NoticeRef): string | null {
  const status = resolveAccountStatus(storedStatus)
  if (template === 'account_status') return status === ref.status ? null : 'account_status_changed'
  if (template === 'account_welcome') {
    if (status === 'suspended' || status === 'banned') return `account_${status}`
    if (status === 'pending') return 'account_not_activated'
    return null
  }
  return null
}

/** Pure: settlement gate — is the request still in the state the notice announces? */
export function settlementNoticeSkip(s: Rec | null, organizerUid: string, template: OrganizerNoticeTemplate): string | null {
  if (!s) return 'settlement_missing'
  if (s.organizerUid !== organizerUid) return 'organizer_mismatch'
  const st = s.status
  if (template === 'settlement_requested') return null                           // the request was made: always true
  if (template === 'settlement_approved') return st === 'approved' || st === 'paid' ? null : `settlement_${String(st)}`
  if (template === 'settlement_rejected') return st === 'rejected' ? null : `settlement_${String(st)}`
  if (template === 'settlement_paid') return st === 'paid' && str(s.utrNumber) ? null : `settlement_${String(st)}`
  return 'unknown_template'
}

/** Pure: payout-profile gate — a verification is announced only for the version still verified. */
export function payoutNoticeSkip(p: Rec | null, template: OrganizerNoticeTemplate, ref: NoticeRef): string | null {
  if (!p) return 'payout_profile_missing'
  if (template === 'payout_profile_verified') {
    if (p.isVerified !== true) return 'no_longer_verified'
    return num(ref.version) !== null && num(p.verifiedVersion) !== num(ref.version) ? 'profile_changed_since_verified' : null
  }
  return p.isVerified === true ? 'verified_since' : null
}

/** Pure: top-up gate — the order is credited, to this organizer, and the ledger row exists. */
export function topupNoticeSkip(topup: Rec | null, ledger: Rec | null, organizerUid: string): string | null {
  if (!topup) return 'topup_missing'
  if (topup.uid !== organizerUid) return 'organizer_mismatch'
  if (topup.status !== 'credited') return 'topup_not_credited'
  if (!ledger) return 'ledger_missing'
  return null
}

/** EMAIL-REL-5 — the canonical app origin for a template that builds its own links ({} when not configured). */
function appOrigin(): { appUrl?: string } {
  try { return { appUrl: emailUrl('') } } catch { return {} }
}

async function organizerName(uid: string): Promise<{ name: string; orgName: string; accountStatus: unknown }> {
  const u = await adminDb.collection('users').doc(uid).get()
  return { name: str(u.get('name')), orgName: str(u.get('organizationName')), accountStatus: u.get('accountStatus') }
}

export async function resolveOrganizerNotice(template: OrganizerNoticeTemplate, organizerUid: string, ref: NoticeRef): Promise<NoticePlan> {
  const who = await organizerName(organizerUid)
  const acct = accountNoticeSkip(who.accountStatus, template, ref)
  if (acct) return { kind: 'skip', reason: acct }

  switch (template) {
    case 'account_welcome':
      return { kind: 'send', type: NotificationType.ACCOUNT_WELCOME, payload: { name: who.name, orgName: who.orgName, ...appOrigin() } }
    case 'account_status':
      return { kind: 'generic' }

    case 'wallet_recharged': {
      const orderId = str(ref.orderId)
      if (!orderId) return { kind: 'skip', reason: 'invalid_reference' }
      const [t, l] = await Promise.all([
        adminDb.collection('walletTopups').doc(orderId).get(),
        adminDb.collection('walletTransactions').doc(`topup_${orderId}`).get(),
      ])
      const topup = t.exists ? t.data() as Rec : null, ledger = l.exists ? l.data() as Rec : null
      const skip = topupNoticeSkip(topup, ledger, organizerUid)
      if (skip || !ledger) return { kind: 'skip', reason: skip ?? 'ledger_missing' }
      return { kind: 'send', type: NotificationType.WALLET_RECHARGED, payload: {
        organizerName: who.name || 'there', amountPaise: num(ledger.amountPaise) ?? 0, newBalancePaise: num(ledger.balancePaise) ?? 0,
        reference: str(ledger.paymentId) || orderId,
      } }
    }

    case 'service_purchased': {
      const { servicePurchaseContext, servicePurchasedPayload } = await import('./servicePurchase')
      const c = await servicePurchaseContext(str(ref.orderId))
      if (c.kind !== 'ok') return { kind: 'skip', reason: `order_${c.kind}` }
      if (c.ctx.uid !== organizerUid) return { kind: 'skip', reason: 'organizer_mismatch' }
      return { kind: 'send', type: NotificationType.SERVICE_PURCHASED, payload: servicePurchasedPayload(c.ctx) as unknown as Rec }
    }

    case 'settlement_requested': case 'settlement_approved': case 'settlement_rejected': case 'settlement_paid': {
      const id = str(ref.settlementId)
      if (!id) return { kind: 'skip', reason: 'invalid_reference' }
      const snap = await adminDb.collection('settlementRequests').doc(id).get()
      const s = snap.exists ? snap.data() as Rec : null
      const skip = settlementNoticeSkip(s, organizerUid, template)
      if (skip || !s) return { kind: 'skip', reason: skip ?? 'settlement_missing' }
      const amountPaise = num(s.amountPaise) ?? 0
      if (template === 'settlement_requested') return { kind: 'generic' }
      if (template === 'settlement_approved') return { kind: 'send', type: NotificationType.SETTLEMENT_APPROVED, payload: {
        organizerName: who.name || 'there', amountPaise, requestedAt: iso(s.requestedAt) || new Date().toISOString(), reference: id,
      } }
      if (template === 'settlement_rejected') return { kind: 'send', type: NotificationType.SETTLEMENT_REJECTED, payload: {
        organizerName: who.name || 'there', amountPaise, ...(str(s.adminNote) ? { adminNote: str(s.adminNote) } : {}),
      } }
      return { kind: 'send', type: NotificationType.SETTLEMENT_PAID, payload: {
        organizerName: who.name || 'there', amountPaise, utrNumber: str(s.utrNumber),
        ...(str(s.bankReference) ? { bankReference: str(s.bankReference) } : {}), paidAt: iso(s.paidAt) || new Date().toISOString(),
      } }
    }

    case 'onboarding_verify': case 'onboarding_publish': {
      // EMAIL-REL-4 — the same eligibility as at staging, on the account as it is NOW (Firebase Auth's email_verified
      // included): verified meanwhile / an event submitted / suspended, banned or deleted → skipped, never sent.
      const ob = await import('@/lib/organizers/onboardingReminders')
      const kind = template === 'onboarding_verify' ? 'verify' as const : 'publish' as const
      const u = await adminDb.collection('users').doc(organizerUid).get()
      const user = u.exists ? u.data() as Rec : null
      const authState = await ob.authEmailState(organizerUid)
      const auth = authState ? authState.verified : null
      const submitted = kind === 'publish' && user ? await ob.hasSubmittedEvent(organizerUid) : false
      const skip = kind === 'verify'
        ? ob.verifyReminderSkip(user, Date.now(), auth, true)
        : ob.publishReminderSkip(user, Date.now(), auth, submitted, true)
      if (skip) return { kind: 'skip', reason: skip }
      let url = ob.ONBOARDING_COPY[kind].path
      try { url = emailUrl(url) } catch { /* relative link when the origin is not configured */ }
      const { subject, html } = ob.renderOnboardingEmail(kind, url)
      // EMAIL-REL-5 — the VERIFY reminder goes to the address that is unverified: the Firebase Auth email (the one the
      // verification code is sent to), not a possibly different profile address. No Auth email → nothing to verify.
      if (kind === 'verify') {
        if (!authState?.email) return { kind: 'skip', reason: 'no_auth_email' }
        return { kind: 'send', type: NotificationType.CUSTOM_EMAIL, payload: { subject, html }, recipients: [authState.email] }
      }
      return { kind: 'send', type: NotificationType.CUSTOM_EMAIL, payload: { subject, html } }
    }

    case 'payout_profile_verified': case 'payout_profile_rejected': {
      const snap = await adminDb.collection('organizerPayoutProfiles').doc(organizerUid).get()
      const p = snap.exists ? snap.data() as Rec : null
      const skip = payoutNoticeSkip(p, template, ref)
      if (skip || !p) return { kind: 'skip', reason: skip ?? 'payout_profile_missing' }
      if (template === 'payout_profile_verified') return { kind: 'send', type: NotificationType.PAYOUT_PROFILE_VERIFIED, payload: {
        organizerName: who.name || 'there', accountHolderName: str(p.accountHolderName), payoutMethod: p.payoutMethod === 'upi' ? 'upi' : 'bank',
      } }
      return { kind: 'send', type: NotificationType.PAYOUT_PROFILE_REJECTED, payload: {
        organizerName: who.name || 'there', accountHolderName: str(p.accountHolderName), ...(str(p.rejectionNote) ? { rejectionNote: str(p.rejectionNote) } : {}),
      } }
    }
  }
  return { kind: 'skip', reason: 'unknown_template' }
}
