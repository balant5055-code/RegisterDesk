// lib/notifications/outbox.ts
// RD-NOTIFY-01 — the durable notification outbox. Server-only.
//
//   notificationOutbox/{id}  { audience, kind, subject, heading, intro, facts[], path, ctaLabel,
//                              status: pending|sending|sent|unconfirmed|failed, attempts, nextAttemptAt,
//                              delivered: { [recipientKey]: true },
//                              skipped: { [recipientKey]: 'suppressed' | 'unconfirmed' }, lastError, … }
//
// WHY: important organizer actions (an event sent for review, a payout profile change, a refund /
// carry-forward request, a payout request) and the Super Admin decisions on them must reach the
// right people, and a failed email must not silently disappear. The existing admin alert
// (servicePurchase) sends once and never retries; this generalises it:
//
//   • STAGED IN THE SAME TRANSACTION / BATCH as the action it announces (stageOutboxMessage) — so
//     an alert exists if and only if the action persisted. Never an email about a failed write.
//   • The in-app item (the Super Admin feed `adminNotifications`, or the organizer's inbox) is
//     staged in that same commit, under the same deterministic id.
//   • Email is delivered right after the response (scheduleOutboxDelivery → after()) and, if that
//     fails or the process dies, re-attempted by the ops-alerts cron (drainOutbox, every 10 min)
//     with backoff, up to OUTBOX_MAX_ATTEMPTS. Then status 'failed' + lastError: observable,
//     never dropped silently.
//   • Per-recipient delivery is recorded, so a retry never re-sends to someone already reached.
//     (At-least-once per recipient: a crash between a provider accept and that record can repeat
//     ONE email — never a whole batch.)
//   • The lease carries a token (leaseId). Each recipient is claimed in its own transaction that
//     re-checks the token and marks the recipient `inflight` before the provider is called; the
//     outcome clears the mark. A driver that lost its lease (ran past LEASE_MS while a cron took
//     over) stops at its next claim instead of re-sending everything, and a takeover settles any
//     recipient left in flight as 'unconfirmed' rather than sending it again (the provider may
//     already have accepted it). Recipients are de-duplicated by mailbox, not spelling.
//   • 'sent' means EVERY recipient's provider accepted the email. A recipient the provider
//     suppressed (a deliberate non-send), or whose send had no definite answer (deliveryUnknown —
//     it may already have gone out), is recorded in `skipped` and never re-sent (re-sending an
//     unknown outcome is how one person gets the same email twice — see the engine). If any
//     recipient ends that way the message ends 'unconfirmed' with lastError naming them: terminal,
//     visible, and never reported as delivered.
//
// Ids MUST be unique per occurrence (e.g. the request id, the history record id, the submit time):
// `create` inside a transaction would otherwise fail the caller's own write. For triggers that can
// legitimately re-run (webhooks), use enqueueOutboxMessage after the commit — it ignores a repeat.
//
// Content rule: identities, statuses and links only. Never bank/account numbers, PAN, IFSC,
// credentials or attendee personal data.
//
// PL-A8B — ATTENDEE messages (audience 'attendee', lib/notifications/attendeeOutbox.ts) keep that rule by storing
// REFERENCES ONLY (registration / refund id, the refund amount): no content, no address, no in-app item. They share the
// lease, retry, backoff, drain and 'unconfirmed' semantics below, delivered through deliverAttendeeMessage under the one
// pseudo-recipient key 'attendee'; personal data is read at delivery from the registration, never stored here.
// A message with nothing to send (registration no longer confirmed, email not configured) settles 'skipped' (terminal).

import { randomUUID } from 'crypto'
import { FieldValue, Timestamp, type Transaction, type WriteBatch } from 'firebase-admin/firestore'
import { after } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { emailShell, escHtml } from '@/lib/email/templates/base'
import { emailUrl } from '@/lib/email/appUrl'
import { resolveOrganizerEmailIdentity } from '@/lib/organizer/emailIdentity'
import { superAdminRecipients, superAdminRecipientSources } from './superAdminRecipients'
import { SERVICE_PURCHASE_ADMIN_TEMPLATE, resolveServicePurchaseAdmin, type ServicePurchaseAdminTemplate, type ServicePurchaseAdminPlan } from './servicePurchaseAdminNotice'
import { uniqueMailboxes, canonicalMailbox } from './mailbox'
import { ADMIN_NOTIFICATIONS, type AdminNotificationKind } from './adminInbox'
import { prepareNotification } from './inbox/write'
import type { NotificationCategory, NotificationSeverity } from './inbox/types'
import { ATTENDEE_RECIPIENT_KEY, readAttendeeAudience, scrubPersonalData, type AttendeeAudience } from './attendeeOutbox'
import type { AttendeeEmailOutcome } from '@/lib/registrations/sendConfirmationEmail'
import { isOrganizerNoticeTemplate, type OrganizerNoticeTemplate, type NoticeRef } from './organizerNotice'
import { canonicalJson, deferOutboxReplay } from './replay'
import { recordPlatformEmailAttempt } from './platformEmailDelivery'
import type { DeadlineResultFlags } from './engine'
import { captureError } from '@/lib/monitoring/sentry'

export const NOTIFICATION_OUTBOX = 'notificationOutbox'
export const OUTBOX_MAX_ATTEMPTS = 8
const LEASE_MS = 2 * 60_000
/** Minutes until the next attempt after the n-th failure (n ≥ 1). */
const BACKOFF_MIN = [1, 5, 15, 60, 180, 360, 720]
const ID = /^[A-Za-z0-9_:.-]{1,200}$/

export type OutboxAudience =
  | { kind: 'super_admins' }
  | { kind: 'organizer'; organizerUid: string }
  /** PL-A8B — staged only through lib/notifications/attendeeOutbox.ts (references only), never stageOutboxMessage */
  | AttendeeAudience
  /**
   * Phase 5D — the SUPPORT mailbox, about one contact enquiry. REFERENCES ONLY: the message names the enquiry; its
   * contents and the recipient are read at delivery (lib/notifications/supportEnquiry.ts), never stored here.
   */
  | SupportAudience

export interface SupportAudience { kind: 'support'; enquiryId: string }
/** Phase 5D — the pseudo-recipient key of a support message (one mailbox, resolved at delivery). */
export const SUPPORT_RECIPIENT_KEY = 'support'

export interface OutboxFact { label: string; value: string }

export interface OutboxMessageInput {
  /** Deterministic, unique per occurrence. Also the in-app item's id. */
  id:        string
  audience:  OutboxAudience
  subject:   string
  heading:   string
  intro:     string
  facts:     OutboxFact[]
  /** Dashboard path (made absolute for email; used as-is in-app). */
  path:      string
  ctaLabel:  string
  /** Super Admin feed kind (audience super_admins). */
  adminKind?: AdminNotificationKind
  /** Organizer inbox placement (audience organizer). */
  inbox?: { category: NotificationCategory; type: string; severity?: NotificationSeverity; actionRequired?: boolean; eventId?: string | null; eventName?: string | null }
  /** Stored on the admin feed item for filtering (ids only — never sensitive values). */
  metadata?: Record<string, string | number | null>
  /**
   * EMAIL-REL-1 — deliver the EXISTING template instead of the generic outbox layout (organizer audience only). The
   * template's personal fields are read from the authoritative record AT DELIVERY (never stored here):
   *   account_welcome — the organizer welcome (ACCOUNT_WELCOME), name / organization from users/{organizerUid}.
   * subject / heading / intro stay on the message (the in-app item, and the record of what was staged).
   */
  template?: OutboxTemplate
  /** EMAIL-REL-3 — references the template's record is read by at delivery (ids / versions only). */
  templateRef?: NoticeRef
  /**
   * RD-SRCH-NTF WP2 · CP4 — PRIVATE recipient mode (super_admins only): delivery records are keyed by the recipient's
   * SOURCE (`support`, `uid_<adminUid>` — superAdminRecipientSources) instead of the address-derived mailbox key, and
   * lastError / logs carry those keys and scrubbed reason codes only. Default (absent): the mailbox keys, unchanged.
   */
  recipientKeying?: 'source'
  /** RD-SRCH-NTF WP2 · CP4 — `false` (super_admins only): no admin feed item is staged with the message (its own exists). */
  feedMirror?: false
}

/** EMAIL-REL-1 — the existing templates an organizer outbox message may be delivered with (EMAIL-REL-3: the organizer
 *  notice templates, lib/notifications/organizerNotice; resolved at delivery by organizerNoticeDelivery).
 *  RD-SRCH-NTF WP2 · CP4 — plus the service-purchase admin email (super_admins; servicePurchaseAdminNotice). */
export type OutboxTemplate = OrganizerNoticeTemplate | ServicePurchaseAdminTemplate

/** RD-SRCH-NTF WP2 · CP4 — the one Super Admin template: the service-purchase admin email. */
const isAdminPurchaseTemplate = (a: OutboxAudience, t: unknown) => a.kind === 'super_admins' && t === SERVICE_PURCHASE_ADMIN_TEMPLATE

const ref = (id: string) => adminDb.collection(NOTIFICATION_OUTBOX).doc(id)
/** EMAIL-REL-1 — the message document, for a caller's read-then-stage (a repeat of a one-time message stages nothing). */
export const outboxRef = ref

function outboxDoc(m: OutboxMessageInput): Record<string, unknown> {
  return {
    audience: m.audience, subject: m.subject.slice(0, 200), heading: m.heading.slice(0, 200), intro: m.intro.slice(0, 1000),
    facts: m.facts.slice(0, 12).map(f => ({ label: f.label.slice(0, 80), value: f.value.slice(0, 300) })),
    path: m.path, ctaLabel: m.ctaLabel.slice(0, 60),
    ...(m.template && m.audience.kind === 'organizer' ? { template: m.template, templateRef: m.templateRef ?? {} } : {}),
    ...(isAdminPurchaseTemplate(m.audience, m.template) ? { template: m.template, templateRef: m.templateRef ?? {} } : {}),
    ...(m.recipientKeying === 'source' ? { recipientKeying: 'source' } : {}),
    ...(m.feedMirror === false ? { feedMirror: false } : {}),
    // RD-NOTIFY-ADMIN-02 — the notice type, for its platform delivery record (not an immutable/conflict field)
    ...(m.audience.kind === 'super_admins' && m.adminKind ? { adminKind: m.adminKind } : {}),
    status: 'pending', attempts: 0, delivered: {}, skipped: {}, lastError: null,
    nextAttemptAt: Timestamp.now(), createdAt: FieldValue.serverTimestamp(),
  }
}

/**
 * RD-SRCH-NTF WP2 — the IMMUTABLE fields of a message (what it says and to whom). Delivery state (status, attempts,
 * delivered / skipped / inflight, lease, timestamps) is deliberately excluded: conflict checks compare only these.
 */
const IMMUTABLE_OUTBOX_FIELDS = ['audience', 'subject', 'heading', 'intro', 'facts', 'path', 'ctaLabel', 'template', 'templateRef', 'recipientKeying', 'feedMirror'] as const
export function storedOutboxImmutable(d: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of IMMUTABLE_OUTBOX_FIELDS) if (d && d[k] !== undefined) out[k] = d[k]
  return out
}
/** The immutable fields the message `m` would be stored with (same truncation as the stored document). */
export function outboxImmutable(m: OutboxMessageInput): Record<string, unknown> {
  return storedOutboxImmutable(outboxDoc(m))
}

/**
 * RD-SRCH-NTF WP2 — a create that found the id taken: equal immutable content is the expected repeat; anything else is
 * reported (ids only) and the existing message is left exactly as it is. Never throws.
 */
async function reportEnqueueConflict(m: OutboxMessageInput): Promise<void> {
  try {
    const s = await ref(m.id).get()
    if (s.exists && canonicalJson(storedOutboxImmutable(s.data())) === canonicalJson(outboxImmutable(m))) return
    captureError(new Error('outbox id already used by different content'), {
      scope: 'notifications.durability.id_conflict', kind: 'outbox', outboxId: m.id,
      reason: s.exists ? 'content_mismatch' : 'feed_item_without_message',
    })
  } catch { /* reporting must never fail the caller */ }
}

function inAppBody(m: OutboxMessageInput): string {
  return [m.intro, ...m.facts.map(f => `${f.label}: ${f.value}`)].join(' · ').slice(0, 1000)
}

/**
 * Stages the outbox message AND its in-app item into the caller's transaction or batch. The id
 * must be unique per occurrence (see header). Throws on an invalid id (a programming error).
 */
export function stageOutboxMessage(w: Transaction | WriteBatch, m: OutboxMessageInput): void {
  if (!ID.test(m.id)) throw new Error('invalid outbox id')
  // PL-A8B — an attendee message carries no content: it is staged by attendeeOutbox.stageAttendeeNotification only
  if (m.audience.kind === 'attendee') throw new Error('attendee messages are staged through attendeeOutbox')
  // Phase 5D — a support message must name its enquiry (a reference, validated like an id).
  if (m.audience.kind === 'support' && !ID.test(m.audience.enquiryId)) throw new Error('support message without a valid enquiry id')
  // RD-SRCH-NTF WP2 · CP4 — the private recipient mode and the feed-mirror opt-out exist for Super Admin messages only.
  if ((m.recipientKeying === 'source' || m.feedMirror === false) && m.audience.kind !== 'super_admins') throw new Error('private recipient mode is for super_admins messages only')
  ;(w as WriteBatch).create(ref(m.id), outboxDoc(m))
  if (m.audience.kind === 'super_admins' && m.feedMirror !== false) {
    ;(w as WriteBatch).create(adminDb.collection(ADMIN_NOTIFICATIONS).doc(m.id), {
      kind: m.adminKind ?? 'service_purchase', title: m.subject.slice(0, 200), body: inAppBody(m), href: m.path,
      metadata: m.metadata ?? {}, createdAt: FieldValue.serverTimestamp(), readBy: {},
    })
  } else if (m.inbox && m.audience.kind === 'organizer') {   // Phase 5D — a support message has no in-app item
    const p = prepareNotification({
      workspaceUid: m.audience.organizerUid, dedupeId: m.id, category: m.inbox.category, type: m.inbox.type,
      title: m.subject, body: inAppBody(m), severity: m.inbox.severity, actionRequired: m.inbox.actionRequired,
      link: m.path, eventId: m.inbox.eventId ?? null, eventName: m.inbox.eventName ?? null,
    })
    if (p) (w as WriteBatch).set(p.ref, p.data)
  }
}

/**
 * Outside a transaction (after a commit whose trigger may re-run, e.g. a webhook): creates the
 * message + in-app item once; a repeat of the same id is a no-op. Never throws.
 */
export async function enqueueOutboxMessage(m: OutboxMessageInput): Promise<'queued' | 'duplicate' | 'failed'> {
  try {
    const batch = adminDb.batch()
    stageOutboxMessage(batch, m)
    await batch.commit()
    return 'queued'
  } catch (err) {
    if ((err as { code?: number }).code === 6) {                      // ALREADY_EXISTS
      await reportEnqueueConflict(m)
      return 'duplicate'
    }
    console.error('[notification-outbox] enqueue failed', { id: m.id, err })
    return 'failed'
  }
}

/**
 * RD-SRCH-NTF WP2 · CP3 — enqueueOutboxMessage with bounded retry and a durable fallback: up to 3 attempts
 * (0 / 150 / 450 ms; a create is idempotent, so a retry after an ambiguous commit returns 'duplicate'), then the
 * message is handed to the replay queue. Only when even that fails is the loss logged and reported (ids only).
 * Never throws.
 */
export async function enqueueOutboxDurably(m: OutboxMessageInput): Promise<'queued' | 'duplicate' | 'deferred' | 'lost'> {
  try {
    for (const delay of [0, 150, 450]) {
      if (delay > 0) await new Promise<void>(res => setTimeout(res, delay))
      const r = await enqueueOutboxMessage(m)
      if (r !== 'failed') return r
    }
    if (await deferOutboxReplay(m, 'enqueue_failed')) return 'deferred'
    console.error('[notify-durability] LOST', { kind: 'admin_outbox', outboxId: m.id })
    captureError(new Error('outbox enqueue and its replay record both failed'), {
      scope: 'notifications.durability.lost', kind: 'admin_outbox', outboxId: m.id,
    })
    return 'lost'
  } catch {
    return 'lost'
  }
}

/** A recipient address as a Firestore-safe map key. (The LEGACY delivery key — see mailboxKey.) */
export function recipientKey(email: string): string {
  return email.trim().toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 150)
}

/**
 * RD-NOTIFY-DEDUP-02 — the delivery key: the recipient's canonical MAILBOX (lib/notifications/mailbox),
 * the same identity the recipient list is de-duplicated by. Keying delivery by the raw address let a
 * retry that picked a different spelling of one mailbox (two Super Admin accounts sharing an inbox,
 * resolved in a different order) miss "already delivered" and send that inbox a second copy.
 */
export function mailboxKey(email: string): string {
  return recipientKey(canonicalMailbox(email))
}

/**
 * Has this recipient's mailbox already been settled on this message? Checks the mailbox key AND the
 * legacy raw-address key, so records written before RD-NOTIFY-DEDUP-02 still count — no migration.
 */
function settledFor(s: { delivered?: Record<string, boolean>; skipped?: Record<string, unknown> }, email: string): { delivered: boolean; skipped: unknown } {
  const keys = [mailboxKey(email), recipientKey(email)]
  return {
    delivered: keys.some(k => s.delivered?.[k] === true),
    skipped:   keys.map(k => s.skipped?.[k]).find(v => v !== undefined),
  }
}

/** Pure: the email body for a message. Every value is escaped. */
export function renderOutboxEmail(d: { subject: string; heading: string; intro: string; facts: OutboxFact[]; url: string; ctaLabel: string }): string {
  const rows = d.facts.map(f =>
    `<tr><td style="padding:4px 12px 4px 0;color:#6b7280;white-space:nowrap;vertical-align:top">${escHtml(f.label)}</td>` +
    `<td style="padding:4px 0;color:#111827">${escHtml(f.value)}</td></tr>`).join('')
  const body =
    `<h2 style="margin:0 0 8px;font-size:18px">${escHtml(d.heading)}</h2>` +
    `<p style="margin:0 0 16px">${escHtml(d.intro)}</p>` +
    (rows ? `<table style="border-collapse:collapse;font-size:14px;margin:0 0 20px">${rows}</table>` : '') +
    `<p style="margin:0"><a href="${escHtml(d.url)}" style="display:inline-block;padding:10px 18px;background:#4f46e5;color:#fff;border-radius:8px;text-decoration:none;font-weight:600">${escHtml(d.ctaLabel)}</a></p>`
  return emailShell(d.subject, body)
}

/** Recipients, one per MAILBOX (two spellings of one Gmail inbox are one recipient). */
async function recipientsFor(a: OutboxAudience): Promise<string[]> {
  if (a.kind === 'attendee') return []   // delivered by deliverAttendeeMessage, never through this list
  if (a.kind === 'support') return []    // Phase 5D — delivered by deliverSupportMessage, never through this list
  if (a.kind === 'super_admins') return uniqueMailboxes(await superAdminRecipients())
  const id = await resolveOrganizerEmailIdentity(a.organizerUid)
  return id.email ? [id.email] : []
}

function absolute(path: string): string {
  try { return emailUrl(path) } catch { return path }
}

export type DeliveryOutcome = 'sent' | 'unconfirmed' | 'retry' | 'failed' | 'busy' | 'done' | 'missing' | 'skipped' | 'deferred'

/**
 * RD-SRCH-NTF WP2 · CP3 — with a deadline, a recipient (and a message) is only STARTED when this much time remains:
 * the engine's setup reads (≤ 3 s) + the slowest provider attempt (SES, 20 s) + 2 s margin. A message stopped by the
 * deadline is released UNCHANGED for the next run ('deferred'): no attempt counted, its original due time restored.
 * Attendee / support messages (their own delivery modules) are only gated at the message level — documented exception.
 */
export const OUTBOX_SEND_RESERVE_MS = 25_000
type SkipReason = 'suppressed' | 'unconfirmed'

/** Delivers one message (claim → send to each not-yet-reached recipient → record). Never throws. */
export async function deliverOutboxMessage(id: string, now = Date.now(), deadlineAt?: number): Promise<DeliveryOutcome> {
  try {
    const r = ref(id)
    const leaseId = randomUUID()
    // RD-SRCH-NTF WP2 · CP3 — the message's due time BEFORE this claim, restored if the run defers it.
    let dueBefore: Timestamp | null = null
    // 1. Claim with a lease, so two drivers (after() + cron) never send concurrently. The lease
    //    carries a token: every later step checks it, so a driver that lost the lease (it ran past
    //    LEASE_MS and someone else took over) stops instead of sending the same emails again.
    const claimed = await adminDb.runTransaction(async txn => {
      const s = await txn.get(r)
      if (!s.exists) return 'missing' as const
      const d = s.data() as { status?: string; leaseUntil?: Timestamp; leaseId?: string; inflight?: Record<string, string>; nextAttemptAt?: Timestamp }
      if (d.status === 'sent' || d.status === 'unconfirmed' || d.status === 'failed' || d.status === 'skipped') return 'done' as const
      dueBefore = d.nextAttemptAt instanceof Timestamp ? d.nextAttemptAt : null
      if (d.status === 'sending' && d.leaseUntil && d.leaseUntil.toMillis() > now) return 'busy' as const
      const lease = Timestamp.fromMillis(now + LEASE_MS)
      // A recipient still marked in flight belongs to a driver that died or lost its lease mid-send:
      // the provider may have accepted that email, so it is settled as 'unconfirmed', never re-sent.
      const orphaned = Object.keys(d.inflight ?? {})
      // nextAttemptAt = lease end: a driver that dies mid-send is picked up again by the cron.
      txn.update(r, {
        status: 'sending', leaseUntil: lease, leaseId, nextAttemptAt: lease,
        ...Object.fromEntries(orphaned.flatMap(k => [[`skipped.${k}`, 'unconfirmed'], [`inflight.${k}`, FieldValue.delete()]])),
      })
      return 'claimed' as const
    })
    if (claimed !== 'claimed') return claimed

    type Doc = {
      audience: OutboxAudience; subject: string; heading: string; intro: string; facts: OutboxFact[]
      path: string; ctaLabel: string; attempts?: number; delivered?: Record<string, boolean>
      skipped?: Record<string, SkipReason>; leaseId?: string; template?: OutboxTemplate; templateRef?: NoticeRef
      recipientKeying?: string; adminKind?: string
    }
    const d = (await r.get()).data() as Doc
    // PL-A8B — an attendee message: one pseudo-recipient, personal data read at delivery (never stored here)
    if (d.audience?.kind === 'attendee') return await deliverAttendeeMessage(r, d.audience, leaseId, now)
    // Phase 5D — a support message: the one support mailbox, the enquiry read at delivery (never stored here)
    if (d.audience?.kind === 'support') return await deliverSupportMessage(r, d.audience, leaseId, now)
    const errors: string[] = []
    let to: string[] = []
    // RD-SRCH-NTF WP2 · CP4 — PRIVATE recipient mode (super_admins only): each recipient is keyed by its SOURCE
    // (`support` / `uid_<adminUid>`), never by its address; lastError and logs carry those keys and scrubbed reasons only.
    let sourceKeys: Map<string, string> | null = null
    if (!notificationEngine.isAvailable(NotificationChannel.EMAIL)) errors.push('email channel disabled')
    else if (d.recipientKeying === 'source' && d.audience.kind === 'super_admins') {
      // one recipient per MAILBOX, first source wins — the same rule recipientsFor applies to the mailbox mode
      const seen = new Set<string>()
      const sources = (await superAdminRecipientSources().catch(() => []))
        .filter(s => { const m = canonicalMailbox(s.email); if (seen.has(m)) return false; seen.add(m); return true })
      to = sources.map(s => s.email)
      sourceKeys = new Map(sources.map(s => [s.email, s.key]))
      if (to.length === 0) errors.push('no recipient email address')
    } else {
      to = await recipientsFor(d.audience).catch(() => [])
      if (to.length === 0) errors.push('no recipient email address')
    }
    const keyFor = (email: string): string => (sourceKeys ? sourceKeys.get(email) ?? 'unknown' : mailboxKey(email))
    const settledOf = (s: Doc, email: string) => (sourceKeys
      ? { delivered: s.delivered?.[keyFor(email)] === true, skipped: s.skipped?.[keyFor(email)] as unknown }
      : settledFor(s, email))
    const who = (email: string) => (sourceKeys ? keyFor(email) : email)
    const scrubbed = (msg: string) => (sourceKeys ? scrubPersonalData(msg) : msg)
    const html = renderOutboxEmail({ ...d, url: absolute(d.path) })
    // EMAIL-REL-1/3 — a template message renders the EXISTING template from the authoritative record as it is NOW
    // (lib/notifications/organizerNoticeDelivery); a notice whose premise no longer holds settles 'skipped'.
    let plan: { type: NotificationType; payload: Record<string, unknown> } | null = null
    if (d.audience.kind === 'organizer' && isOrganizerNoticeTemplate(d.template)) {
      const { resolveOrganizerNotice } = await import('./organizerNoticeDelivery')
      let p: Awaited<ReturnType<typeof resolveOrganizerNotice>>
      try {
        p = await resolveOrganizerNotice(d.template, d.audience.organizerUid, d.templateRef ?? {})
      } catch (e) {
        errors.push(`template: ${e instanceof Error ? e.message : 'record read failed'}`); to = []
        p = { kind: 'generic' }
      }
      if (p.kind === 'skip') {
        return await adminDb.runTransaction(async txn => {
          const s = (await txn.get(r)).data() as Doc
          if (s.leaseId !== leaseId) return 'busy' as const
          txn.update(r, {
            status: 'skipped', skipReason: p.kind === 'skip' ? p.reason : 'not_applicable', lastError: null, settledAt: FieldValue.serverTimestamp(),
            leaseUntil: FieldValue.delete(), leaseId: FieldValue.delete(), nextAttemptAt: FieldValue.delete(),
          })
          return 'skipped' as const
        })
      }
      if (p.kind === 'send') {
        plan = { type: p.type, payload: p.payload }
        // EMAIL-REL-5 — a notice may name its own recipient (the verification reminder goes to the address that is
        // actually unverified — the Firebase Auth email the OTP is sent to), resolved at delivery like any other
        if (p.recipients && notificationEngine.isAvailable(NotificationChannel.EMAIL)) {
          to = uniqueMailboxes(p.recipients)
          const i = errors.indexOf('no recipient email address')
          if (i >= 0 && to.length > 0) errors.splice(i, 1)
          if (to.length === 0 && i < 0) errors.push('no recipient email address')
        }
      }
    } else if (isAdminPurchaseTemplate(d.audience, d.template)) {
      // RD-SRCH-NTF WP2 · CP4 — the service-purchase admin email, rendered from the order as it is NOW; an order that
      // is no longer paid (or has nothing to announce) settles the message 'skipped'. A read failure is retried.
      let a: ServicePurchaseAdminPlan | null
      try {
        a = await resolveServicePurchaseAdmin(d.templateRef)
      } catch {
        errors.push('template: record read failed'); to = []
        a = null
      }
      if (a && a.kind === 'skip') {
        const skipReason = a.reason
        return await adminDb.runTransaction(async txn => {
          const s = (await txn.get(r)).data() as Doc
          if (s.leaseId !== leaseId) return 'busy' as const
          txn.update(r, {
            status: 'skipped', skipReason, lastError: null, settledAt: FieldValue.serverTimestamp(),
            leaseUntil: FieldValue.delete(), leaseId: FieldValue.delete(), nextAttemptAt: FieldValue.delete(),
          })
          return 'skipped' as const
        })
      }
      if (a && a.kind === 'send') plan = { type: NotificationType.SERVICE_PURCHASE_ADMIN, payload: a.payload }
    }
    let deferredStop = false
    for (const email of to) {
      const key = keyFor(email)
      // RD-SRCH-NTF WP2 · CP4 — a recipient already settled when this run read the message needs no time and no claim
      // (the per-recipient transaction below re-checks anyway), so a later run reaches the unsent ones first.
      const already = settledOf(d, email)
      if (already.delivered || already.skipped !== undefined) continue
      // RD-SRCH-NTF WP2 · CP3 — not enough time left for this recipient's worst case: stop BEFORE marking it in flight.
      if (deadlineAt !== undefined && Date.now() + OUTBOX_SEND_RESERVE_MS > deadlineAt) { deferredStop = true; break }
      // 2. Per-recipient claim: still our lease, not already settled → mark in flight, extend lease.
      const go = await adminDb.runTransaction(async txn => {
        const s = (await txn.get(r)).data() as Doc
        if (s.leaseId !== leaseId) return 'lost' as const
        const done = settledOf(s, email)
        if (done.delivered || done.skipped !== undefined) return 'settled' as const
        txn.update(r, { [`inflight.${key}`]: leaseId, leaseUntil: Timestamp.fromMillis(Math.max(now, Date.now()) + LEASE_MS) })
        return 'send' as const
      })
      if (go === 'lost') return 'busy'
      if (go === 'settled') continue
      // 3. Send OUTSIDE any transaction; record the outcome and clear the in-flight mark together.
      let outcome: Record<string, unknown>
      // RD-NOTIFY-ADMIN-02 — a Super Admin email gets a platform delivery record (MessageId kept; "accepted" is never
      // "delivered"). Best-effort: it never changes the outcome below, which alone drives this message's idempotency.
      const track = d.audience.kind === 'super_admins'
        ? { source: 'outbox' as const, sourceId: id, recipientKey: key, recipientEmail: email, kind: d.adminKind ?? 'super_admin_notice', subject: d.subject ?? '' }
        : null
      try {
        const sendOpts = deadlineAt !== undefined ? { deadlineAt } : undefined
        const res = plan
          ? await notificationEngine.send(plan.type, { ...plan.payload, to: email } as never, undefined, sendOpts)
          : await notificationEngine.send(NotificationType.CUSTOM_EMAIL, { to: email, subject: d.subject, html }, undefined, sendOpts)
        if (track) await recordPlatformEmailAttempt(track, res as never)
        if (res && (res as DeadlineResultFlags).deferred) {
          // The engine did NOT call the provider (the deadline left too little time): not attempted — clear the
          // in-flight mark and stop; the recipient stays due for the next run.
          outcome = {}
          deferredStop = true
        } else if (res && res.success === false) {
          const reason: SkipReason | null = res.suppressed ? 'suppressed' : res.deliveryUnknown ? 'unconfirmed' : null
          if (reason) outcome = { [`skipped.${key}`]: reason }
          else { errors.push(`${who(email)}: ${scrubbed(res.error ?? 'not sent')}`); outcome = {} }          // definite rejection: retry later
        } else outcome = { [`delivered.${key}`]: true }
      } catch (e) {
        errors.push(`${who(email)}: ${scrubbed(e instanceof Error ? e.message : 'send failed')}`); outcome = {}
        if (track) await recordPlatformEmailAttempt(track, null, e)
      }
      await r.update({ ...outcome, [`inflight.${key}`]: FieldValue.delete() })
      if (deferredStop) break
    }

    // 4. Settle — only while we still hold the lease (a takeover driver settles otherwise).
    return await adminDb.runTransaction(async txn => {
      const s = (await txn.get(r)).data() as Doc
      if (s.leaseId !== leaseId) return 'busy' as const
      // RD-SRCH-NTF WP2 · CP3 — stopped by the deadline with no definite failure: release the message unchanged for
      // the next run — status back to pending, attempts NOT incremented, its original due time restored.
      if (deferredStop && errors.length === 0) {
        txn.update(r, {
          status: 'pending', leaseUntil: FieldValue.delete(), leaseId: FieldValue.delete(),
          nextAttemptAt: dueBefore ?? Timestamp.fromMillis(now),
        })
        return 'deferred' as const
      }
      if (errors.length === 0) {
        // Only an all-accepted message is 'sent'; a suppressed / no-definite-answer recipient makes it
        // 'unconfirmed' (terminal — never re-sent, never reported as delivered).
        const unsettled = to.filter(e => { const st = settledOf(s, e); return !st.delivered && st.skipped !== undefined })
        if (unsettled.length > 0) {
          txn.update(r, {
            status: 'unconfirmed', settledAt: FieldValue.serverTimestamp(), leaseUntil: FieldValue.delete(), leaseId: FieldValue.delete(), nextAttemptAt: FieldValue.delete(),
            lastError: unsettled.map(e => `${who(e)}: ${settledOf(s, e).skipped === 'suppressed' ? 'suppressed by the email provider (not sent)' : 'no definite answer from the email provider (not re-sent)'}`).join(' | ').slice(0, 1000),
          })
          console.warn('[notification-outbox] not confirmed', { id, recipients: unsettled.length })
          return 'unconfirmed' as const
        }
        txn.update(r, { status: 'sent', sentAt: FieldValue.serverTimestamp(), lastError: null, leaseUntil: FieldValue.delete(), leaseId: FieldValue.delete(), nextAttemptAt: FieldValue.delete() })
        return 'sent' as const
      }
      const attempts = (s.attempts ?? 0) + 1
      const final = attempts >= OUTBOX_MAX_ATTEMPTS
      txn.update(r, {
        attempts, lastError: errors.join(' | ').slice(0, 1000), leaseUntil: FieldValue.delete(), leaseId: FieldValue.delete(),
        status: final ? 'failed' : 'pending',
        nextAttemptAt: final ? FieldValue.delete() : Timestamp.fromMillis(now + BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length) - 1] * 60_000),
        ...(final ? { failedAt: FieldValue.serverTimestamp() } : {}),
      })
      if (final) console.error('[notification-outbox] gave up', { id, errors })
      return final ? 'failed' as const : 'retry' as const
    })
  } catch (err) {
    console.error('[notification-outbox] delivery error', { id, err })
    return 'retry'
  }
}

/**
 * PL-A8B — the attendee branch of deliverOutboxMessage, called while holding the lease. The SAME per-recipient claim
 * (token re-check + in-flight mark before the provider is called), outcome record and settle as the main path, under
 * the pseudo-recipient ATTENDEE_RECIPIENT_KEY: delivered → 'sent'; no definite answer / suppressed → 'unconfirmed'
 * (never re-sent); nothing to send → 'skipped'; a definite failure → backoff, then 'failed'. Errors are scrubbed of
 * addresses before they are stored or logged. Never changes anything outside this outbox document.
 */
async function deliverAttendeeMessage(r: FirebaseFirestore.DocumentReference, rawAudience: unknown, leaseId: string, now: number): Promise<DeliveryOutcome> {
  type ADoc = { attempts?: number; delivered?: Record<string, boolean>; skipped?: Record<string, string>; leaseId?: string }
  const key = ATTENDEE_RECIPIENT_KEY
  const audience = readAttendeeAudience(rawAudience)
  const settle = (patch: Record<string, unknown>, result: DeliveryOutcome) => adminDb.runTransaction(async txn => {
    const s = (await txn.get(r)).data() as ADoc
    if (s.leaseId !== leaseId) return 'busy' as const
    txn.update(r, { ...patch, leaseUntil: FieldValue.delete(), leaseId: FieldValue.delete() })
    return result
  })
  const terminal = (status: 'sent' | 'unconfirmed' | 'skipped', extra: Record<string, unknown>) =>
    ({ status, settledAt: FieldValue.serverTimestamp(), nextAttemptAt: FieldValue.delete(), ...extra })
  if (!audience) return settle(terminal('skipped', { skipReason: 'invalid_audience', lastError: 'attendee: the message names no deliverable notification' }), 'skipped')

  // per-recipient claim: still our lease, not already settled → in flight
  const go = await adminDb.runTransaction(async txn => {
    const s = (await txn.get(r)).data() as ADoc
    if (s.leaseId !== leaseId) return 'lost' as const
    if (s.delivered?.[key] === true || s.skipped?.[key] !== undefined) return 'settled' as const
    txn.update(r, { ['inflight.' + key]: leaseId, leaseUntil: Timestamp.fromMillis(Math.max(now, Date.now()) + LEASE_MS) })
    return 'send' as const
  })
  if (go === 'lost') return 'busy'
  let outcome: AttendeeEmailOutcome | null = null
  if (go === 'send') {
    try {
      const { deliverAttendeeNotification } = await import('./attendeeDelivery')
      outcome = await deliverAttendeeNotification(audience)
    } catch (e) {
      outcome = { kind: 'failed', error: e instanceof Error ? e.message : 'send failed' }
    }
    const rec = outcome.kind === 'sent' ? { ['delivered.' + key]: true }
      : outcome.kind === 'unknown' ? { ['skipped.' + key]: 'unconfirmed' }
      : outcome.kind === 'suppressed' ? { ['skipped.' + key]: 'suppressed' }
      : outcome.kind === 'skip' ? { ['skipped.' + key]: 'not_applicable' }
      : {}
    await r.update({ ...rec, ['inflight.' + key]: FieldValue.delete() })
  }
  const s = (await r.get()).data() as ADoc
  if (s.delivered?.[key] === true) return settle(terminal('sent', { sentAt: FieldValue.serverTimestamp(), lastError: null }), 'sent')
  const skipped = s.skipped?.[key]
  if (skipped === 'not_applicable') {
    return settle(terminal('skipped', { skipReason: outcome?.kind === 'skip' ? outcome.reason : 'not_applicable', lastError: null }), 'skipped')
  }
  if (skipped !== undefined) {
    const why = skipped === 'suppressed' ? 'suppressed by the email provider (not sent)' : 'no definite answer from the email provider (not re-sent)'
    console.warn('[notification-outbox] attendee message not confirmed', { id: r.id, why })
    return settle(terminal('unconfirmed', { lastError: 'attendee: ' + why }), 'unconfirmed')
  }
  // a definite failure: retry with backoff, then 'failed' (observable, never dropped)
  const err = scrubPersonalData(outcome && outcome.kind === 'failed' ? outcome.error : 'not sent')
  const attempts = (s.attempts ?? 0) + 1
  const final = attempts >= OUTBOX_MAX_ATTEMPTS
  if (final) console.error('[notification-outbox] gave up (attendee)', { id: r.id, error: err })
  return settle({
    attempts, lastError: 'attendee: ' + err, status: final ? 'failed' : 'pending',
    nextAttemptAt: final ? FieldValue.delete() : Timestamp.fromMillis(now + BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length) - 1] * 60_000),
    ...(final ? { failedAt: FieldValue.serverTimestamp() } : {}),
  }, final ? 'failed' : 'retry')
}

/**
 * Phase 5D — the SUPPORT branch of deliverOutboxMessage, called while holding the lease. Line for line the attendee
 * branch above, under the pseudo-recipient SUPPORT_RECIPIENT_KEY: the same per-recipient claim (token re-check + in-flight
 * mark before the provider is called), outcome record and settle — delivered → 'sent'; no definite answer / suppressed →
 * 'unconfirmed' (never re-sent); the enquiry gone → 'skipped'; a definite failure (incl. a misconfigured recipient) →
 * backoff, then 'failed'. Errors are scrubbed of addresses. Never changes anything outside this outbox document.
 */
async function deliverSupportMessage(r: FirebaseFirestore.DocumentReference, audience: SupportAudience, leaseId: string, now: number): Promise<DeliveryOutcome> {
  type SDoc = { attempts?: number; delivered?: Record<string, boolean>; skipped?: Record<string, string>; leaseId?: string }
  const key = SUPPORT_RECIPIENT_KEY
  const settle = (patch: Record<string, unknown>, result: DeliveryOutcome) => adminDb.runTransaction(async txn => {
    const s = (await txn.get(r)).data() as SDoc
    if (s.leaseId !== leaseId) return 'busy' as const
    txn.update(r, { ...patch, leaseUntil: FieldValue.delete(), leaseId: FieldValue.delete() })
    return result
  })
  const terminal = (status: 'sent' | 'unconfirmed' | 'skipped', extra: Record<string, unknown>) =>
    ({ status, settledAt: FieldValue.serverTimestamp(), nextAttemptAt: FieldValue.delete(), ...extra })
  if (typeof audience.enquiryId !== 'string' || !ID.test(audience.enquiryId)) {
    return settle(terminal('skipped', { skipReason: 'invalid_audience', lastError: 'support: the message names no enquiry' }), 'skipped')
  }

  const go = await adminDb.runTransaction(async txn => {
    const s = (await txn.get(r)).data() as SDoc
    if (s.leaseId !== leaseId) return 'lost' as const
    if (s.delivered?.[key] === true || s.skipped?.[key] !== undefined) return 'settled' as const
    txn.update(r, { ['inflight.' + key]: leaseId, leaseUntil: Timestamp.fromMillis(Math.max(now, Date.now()) + LEASE_MS) })
    return 'send' as const
  })
  if (go === 'lost') return 'busy'
  type SupportOutcome = Awaited<ReturnType<typeof import('./supportEnquiry')['deliverSupportEnquiry']>>
  let outcome: SupportOutcome | null = null
  if (go === 'send') {
    try {
      const { deliverSupportEnquiry } = await import('./supportEnquiry')
      outcome = await deliverSupportEnquiry(audience.enquiryId)
    } catch (e) {
      outcome = { kind: 'failed', error: e instanceof Error ? e.message : 'send failed' }
    }
    const rec = outcome.kind === 'sent' ? { ['delivered.' + key]: true }
      : outcome.kind === 'unknown' ? { ['skipped.' + key]: 'unconfirmed' }
      : outcome.kind === 'suppressed' ? { ['skipped.' + key]: 'suppressed' }
      : outcome.kind === 'skip' ? { ['skipped.' + key]: 'not_applicable' }
      : {}
    await r.update({ ...rec, ['inflight.' + key]: FieldValue.delete() })
  }
  const s = (await r.get()).data() as SDoc
  if (s.delivered?.[key] === true) return settle(terminal('sent', { sentAt: FieldValue.serverTimestamp(), lastError: null }), 'sent')
  const skipped = s.skipped?.[key]
  if (skipped === 'not_applicable') {
    return settle(terminal('skipped', { skipReason: outcome?.kind === 'skip' ? outcome.reason : 'not_applicable', lastError: null }), 'skipped')
  }
  if (skipped !== undefined) {
    const why = skipped === 'suppressed' ? 'suppressed by the email provider (not sent)' : 'no definite answer from the email provider (not re-sent)'
    console.warn('[notification-outbox] support message not confirmed', { id: r.id, why })
    return settle(terminal('unconfirmed', { lastError: 'support: ' + why }), 'unconfirmed')
  }
  const err = scrubPersonalData(outcome && outcome.kind === 'failed' ? outcome.error : 'not sent')
  const attempts = (s.attempts ?? 0) + 1
  const final = attempts >= OUTBOX_MAX_ATTEMPTS
  if (final) console.error('[notification-outbox] gave up (support)', { id: r.id, error: err })
  return settle({
    attempts, lastError: 'support: ' + err, status: final ? 'failed' : 'pending',
    nextAttemptAt: final ? FieldValue.delete() : Timestamp.fromMillis(now + BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length) - 1] * 60_000),
    ...(final ? { failedAt: FieldValue.serverTimestamp() } : {}),
  }, final ? 'failed' : 'retry')
}

/** Cron: delivers every message that is due (pending, or a lapsed lease). Bounded per run. */
export async function drainOutbox(limit = 50, now = Date.now(), deadlineAt?: number): Promise<{ due: number; sent: number; unconfirmed: number; retry: number; failed: number; deferred: number; stoppedAtDeadline: boolean }> {
  const snap = await adminDb.collection(NOTIFICATION_OUTBOX)
    .where('nextAttemptAt', '<=', Timestamp.fromMillis(now)).limit(limit).get()
  const out = { due: snap.size, sent: 0, unconfirmed: 0, retry: 0, failed: 0, deferred: 0, stoppedAtDeadline: false }
  for (const doc of snap.docs) {
    // RD-SRCH-NTF WP2 · CP3 — no message is started without time for at least one recipient's worst case.
    if (deadlineAt !== undefined && Date.now() + OUTBOX_SEND_RESERVE_MS > deadlineAt) { out.stoppedAtDeadline = true; break }
    const o = await deliverOutboxMessage(doc.id, now, deadlineAt)
    if (o === 'deferred') out.deferred++
    if (o === 'sent') out.sent++
    else if (o === 'unconfirmed') out.unconfirmed++
    else if (o === 'failed') out.failed++
    else if (o === 'retry') out.retry++
  }
  return out
}

/** Right after the response (Next's after()); outside a request scope, fire-and-forget. */
export function scheduleOutboxDelivery(...ids: string[]): void {
  const run = async () => { for (const id of ids) await deliverOutboxMessage(id) }
  try { after(run) } catch { void run() }
}

/** Shared: a timestamp for email facts, in the platform's zone. */
export function istNow(d = new Date()): string {
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST'
}
