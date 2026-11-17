// EMAIL-REL-3 — DURABLE ORGANIZER NOTICES rendered with the EXISTING templates. Server-only, deliberately light
// (firebase-admin + the inbox writer only) so financial modules can stage a notice inside their own transaction
// without importing the notification engine.
//
// A notice is an ordinary notificationOutbox message (lib/notifications/outbox.ts: lease, per-recipient record,
// backoff, drain by the ops-alerts cron, 'unconfirmed' never re-sent) addressed to ONE organizer, that names:
//   template     — which existing template renders it (OrganizerNoticeTemplate);
//   templateRef  — REFERENCES to the authoritative record (a top-up order id, a settlement id, a profile version…).
// At delivery (lib/notifications/organizerNoticeDelivery.ts) the record is re-read: the email is built from it as it
// is NOW, and a notice whose premise no longer holds (an account suspended before its welcome went out, a settlement
// no longer in the announced state, a profile changed since it was verified) settles 'skipped' — never sent.
//
// subject / heading / intro / facts are still stored: they are the in-app item (staged in the same commit under the
// same id) and the record of what was announced. Content rule as the outbox: identities, statuses, amounts and links
// only — never bank/account numbers, IFSC, PAN or credentials.
//
// Ids are deterministic and unique per occurrence (the order, the settlement + transition, the reviewed version), so
// a repeated trigger can never stage a second message: inside a transaction the create fails (the callers guard on
// the authoritative state first, so it never does), after a commit enqueueOrganizerNotice treats it as a duplicate.

import { FieldValue, Timestamp, type Transaction, type WriteBatch } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { prepareNotification } from './inbox/write'
import type { NotificationCategory, NotificationSeverity } from './inbox/types'

export const ORGANIZER_NOTICE_TEMPLATES = [
  'account_welcome', 'account_status',
  'wallet_recharged', 'service_purchased',
  'settlement_requested', 'settlement_approved', 'settlement_rejected', 'settlement_paid',
  'payout_profile_verified', 'payout_profile_rejected',
  // EMAIL-REL-4 — the two one-time onboarding reminders (lib/organizers/onboardingReminders)
  'onboarding_verify', 'onboarding_publish',
] as const
export type OrganizerNoticeTemplate = typeof ORGANIZER_NOTICE_TEMPLATES[number]
export const isOrganizerNoticeTemplate = (v: unknown): v is OrganizerNoticeTemplate =>
  typeof v === 'string' && (ORGANIZER_NOTICE_TEMPLATES as readonly string[]).includes(v)

export type NoticeRef = Record<string, string | number>

export interface OrganizerNoticeInput {
  id:           string
  organizerUid: string
  template:     OrganizerNoticeTemplate
  templateRef:  NoticeRef
  subject:      string
  heading:      string
  intro:        string
  facts?:       { label: string; value: string }[]
  path:         string
  ctaLabel:     string
  inbox?: { category: NotificationCategory; type: string; severity?: NotificationSeverity; actionRequired?: boolean; dedupeId?: string }
}

const ID = /^[A-Za-z0-9_:.-]{1,200}$/
const NOTICE_COLLECTION = 'notificationOutbox'
export const organizerNoticeRef = (id: string) => adminDb.collection(NOTICE_COLLECTION).doc(id)

/** Pure: a Firestore-safe id fragment. */
export const idPart = (s: string) => String(s).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)

// ─── Stable ids (one per occurrence) ───────────────────────────────────────────────────────────────────────────
export const walletTopupNoticeId        = (orderId: string) => `wallet-topup-${idPart(orderId)}`
export const servicePurchaseNoticeId    = (orderId: string) => `svc_purchase_${idPart(orderId)}`
export const settlementNoticeId         = (settlementId: string, kind: 'requested' | 'approved' | 'rejected' | 'paid') => `settlement_${kind}_${idPart(settlementId)}`
export const payoutReviewNoticeId       = (uid: string, action: 'verify' | 'reject', versionKey: string | number) => `payout_review_${action}_${idPart(uid)}_${idPart(String(versionKey))}`

/** Pure: the outbox document of a notice (the shape lib/notifications/outbox.ts delivers). */
export function organizerNoticeDoc(m: OrganizerNoticeInput): Record<string, unknown> {
  const ref: NoticeRef = {}
  for (const [k, v] of Object.entries(m.templateRef)) if (typeof v === 'number' || (typeof v === 'string' && v.length <= 300)) ref[k] = v
  return {
    audience: { kind: 'organizer', organizerUid: m.organizerUid },
    subject: m.subject.slice(0, 200), heading: m.heading.slice(0, 200), intro: m.intro.slice(0, 1000),
    facts: (m.facts ?? []).slice(0, 12).map(f => ({ label: f.label.slice(0, 80), value: f.value.slice(0, 300) })),
    path: m.path, ctaLabel: m.ctaLabel.slice(0, 60),
    template: m.template, templateRef: ref,
    status: 'pending', attempts: 0, delivered: {}, skipped: {}, lastError: null,
    nextAttemptAt: Timestamp.now(), createdAt: FieldValue.serverTimestamp(),
  }
}

/** Stages the notice (and its in-app item, when asked) in the caller's transaction / batch. Write-only: no reads. */
export function stageOrganizerNotice(w: Transaction | WriteBatch, m: OrganizerNoticeInput): void {
  if (!ID.test(m.id)) throw new Error('invalid organizer notice id')
  if (!m.organizerUid) throw new Error('organizer notice without an organizer')
  ;(w as WriteBatch).create(organizerNoticeRef(m.id), organizerNoticeDoc(m))
  if (m.inbox) {
    const body = [m.intro, ...(m.facts ?? []).map(f => `${f.label}: ${f.value}`)].join(' · ').slice(0, 1000)
    const p = prepareNotification({
      workspaceUid: m.organizerUid, dedupeId: m.inbox.dedupeId ?? m.id, category: m.inbox.category, type: m.inbox.type,
      title: m.subject, body, severity: m.inbox.severity, actionRequired: m.inbox.actionRequired, link: m.path,
    })
    if (p) (w as WriteBatch).set(p.ref, p.data)
  }
}

/** After a commit whose trigger may re-run: creates the notice once; a repeat is 'duplicate'. Never throws. */
export async function enqueueOrganizerNotice(m: OrganizerNoticeInput): Promise<'queued' | 'duplicate' | 'failed'> {
  try {
    const b = adminDb.batch()
    stageOrganizerNotice(b, m)
    await b.commit()
    return 'queued'
  } catch (err) {
    const e = err as { code?: number; message?: string }
    if (e.code === 6 || /already exists/i.test(e.message ?? '')) return 'duplicate'
    console.error('[organizer-notice] enqueue failed', { id: m.id, err })
    return 'failed'
  }
}

/** Delivers right after the response (the outbox's own scheduler); the cron drain is the backstop. Never throws. */
export function scheduleOrganizerNotice(...ids: string[]): void {
  if (ids.length === 0) return
  void import('./outbox').then(o => o.scheduleOutboxDelivery(...ids)).catch(() => { /* the cron drain delivers it */ })
}

/** Pure: ₹ with two decimals, from paise. */
export const rupees = (paise: number) => `₹${(Math.round(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/**
 * A settlement (payout request) notice — staged in the SAME transaction as the transition it announces, whose status
 * guard makes each transition happen once per request (pending → approved / rejected, approved → paid), so the id
 * `settlement_<kind>_<id>` is created once. Approved / rejected / paid render the existing SETTLEMENT_* templates at
 * delivery, re-checked against the request's status; 'requested' (no template existed) uses the stored layout.
 * The in-app item is notifySettlement's, unchanged — this is the email.
 */
export function settlementNotice(settlementId: string, organizerUid: string, kind: 'requested' | 'approved' | 'rejected' | 'paid', amountPaise: number): OrganizerNoticeInput {
  const amt = rupees(amountPaise)
  const copy = {
    requested: { subject: `Payout request received — ${amt}`, heading: 'We received your payout request',
      intro: `Your payout request for ${amt} is waiting for review. Nothing has been transferred yet: we will email you when it is approved, and again with the transfer reference once the money has been sent.` },
    approved:  { subject: `Settlement Request Approved — ${amt}`, heading: 'Payout approved',
      intro: `Your payout request for ${amt} was approved and is queued for transfer. The money has not been sent yet.` },
    rejected:  { subject: `Settlement Request Update — ${amt}`, heading: 'Payout request not approved',
      intro: `Your payout request for ${amt} was not approved, and nothing was transferred for it.` },
    paid:      { subject: `Settlement Payment Completed — ${amt}`, heading: 'Payout transferred',
      intro: `${amt} was transferred to your registered payout account.` },
  }[kind]
  return {
    id: settlementNoticeId(settlementId, kind), organizerUid, template: `settlement_${kind}`, templateRef: { settlementId },
    ...copy, facts: [{ label: 'Request ID', value: settlementId }], path: '/dashboard/finance/settlements', ctaLabel: 'Open Settlements',
  }
}

/**
 * A payout-profile decision notice (verified / not verified) — one per reviewed version and outcome. Rendered with the
 * existing PAYOUT_PROFILE_* templates at delivery from the profile as it is then; a verification whose version is no
 * longer the verified one (the organizer changed the details since) is not announced. No account number, IFSC or UPI
 * id is stored or shown — the templates name the account holder and the method only.
 */
export function payoutDecisionNotice(uid: string, action: 'verify' | 'reject', version: number | null): OrganizerNoticeInput {
  const verified = action === 'verify'
  return {
    id: payoutReviewNoticeId(uid, action, version ?? 'v'), organizerUid: uid,
    template: verified ? 'payout_profile_verified' : 'payout_profile_rejected',
    templateRef: version === null ? {} : { version },
    subject: verified ? 'Your payout profile is verified' : 'Your payout profile was not verified',
    heading: verified ? 'Payout profile verified' : 'Payout profile not verified',
    intro: verified ? 'Payout requests can now be made to this destination.' : 'Update your payout profile and save it again to be re-reviewed.',
    path: '/dashboard/finance/payout-profile', ctaLabel: verified ? 'Open payout profile' : 'Update payout profile',
  }
}

/**
 * The wallet top-up notice — staged by the ONE credit transaction of an order (atomicTopupCredit /
 * creditTopupUnderReview), so it exists iff the credit committed, once per order, whichever path credited it (browser
 * verify, payment.captured webhook, reconciliation retry, stale sweep, Super Admin review). Its in-app item keeps the
 * id the verify route's notifyWalletRecharged used (`wallet-topup-<orderId>`): one inbox item per credit.
 */
export function walletTopupNotice(uid: string, orderId: string, amountPaise: number, newBalancePaise: number, paymentId: string): OrganizerNoticeInput {
  return {
    id: walletTopupNoticeId(orderId), organizerUid: uid, template: 'wallet_recharged', templateRef: { orderId },
    subject: `Wallet recharged — ${rupees(amountPaise)} added`, heading: 'Wallet recharged',
    intro: `${rupees(amountPaise)} added. New balance: ${rupees(newBalancePaise)}.`,
    facts: [{ label: 'Reference', value: paymentId || orderId }],
    path: '/dashboard/communications?tab=usage', ctaLabel: 'View balance',   // = COMMUNICATION_BALANCE_HREF
    inbox: { category: 'wallet', type: 'WALLET_RECHARGED', severity: 'success' },
  }
}
