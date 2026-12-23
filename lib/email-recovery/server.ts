// EMAIL-DELIV-1 — Super Admin recovery of FAILED emails, ONE EVENT AT A TIME. Server-only; reached only through
// /api/admin/email-recovery/* (requireSuperAdmin).
//
//   listEventsWithFailures  — the events that have failed EMAIL logs (search by name / slug), with their failed count.
//   listEventFailedEmails   — every failed email of ONE event, each with its full diagnosis (lib/email-recovery/classify),
//                             the attendee's name, the address MASKED, and whether a retry is possible (and why not).
//   resendFailedEmails      — individual or bulk (≤ BULK_MAX) retry, dry-run first, for ONE event: every selected log must
//                             belong to that event (bulk across events is refused per log). For each log, in order, and
//                             fail closed:
//       1. still 'failed', an email, of THIS event, under the recovery retry limit, and its diagnosis is retryable (never a
//          hard bounce, invalid address, complaint, suppression, provider rejection or "may already have been delivered");
//       2. the template is one this workflow can resend (the registration confirmation / approval);
//       3. the EVENT is live and has not ended (eventGate — unchanged, every dry run and resend);
//       4. the address is on NEITHER suppression list — RegisterDesk's NOR the Amazon SES account list (read-only lookup;
//          SES unable to answer ⇒ refused, never assumed clean);
//       5. the registration is still eligible and the event's email is not restricted;
//       6. the log is CLAIMED atomically (failed → queued): a duplicate or concurrent request is refused;
//       7. the registration's ONE outbox message is re-armed and delivered: already delivered ⇒ never sent again.
//     Every real attempt appends to the log's `retries` and writes one `emailRecoveryAudit` row (who, when, why, outcome;
//     the address only as a sha256 hash).
//   revealRecipient         — the full address of ONE log, for a Super Admin who needs to verify it; audited.
//
// Nothing here removes an address from any suppression list, changes an SES setting, or touches organizer recovery.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { updateEmailLog } from '@/lib/email-logs/write'
import { platformSuppressedEmails, suppressionEmailHash } from '@/lib/firebase/firestore/emailSuppressionList'
import { getSesClient } from '@/lib/email'
import { lookupSesAccountSuppression, type SesSuppressionLookup } from '@/lib/email/sesSuppression'
import { resolveEventEmailProvider } from '@/lib/email/resolveEventProvider'
import { allowedSesTopics } from '@/lib/email/snsSecurity'
import { confirmationSkipReason, confirmationRefusalMessage } from '@/lib/registrations/confirmationEligibility'
import { isServiceRestricted } from '@/lib/events/serviceRestrictionGate'
import { rearmConfirmationForRetry, deliverAttendeeNow } from '@/lib/notifications/attendeeOutbox'
import {
  diagnoseEmailFailure, maskEmail, emailTypeLabel, providerLabel, RESENDABLE_TEMPLATE_KEYS,
  type FailureDiagnosis,
} from './classify'
import { eventResendRefusal } from './eventGate'

const LOGS = 'emailLogs'
export const RECOVERY_AUDIT = 'emailRecoveryAudit'
/** The most failed logs the event search reads (single-field query: no composite index needed). */
export const SCAN_MAX = 2_000
/** The most failed logs one event's listing reads. */
export const EVENT_LOGS_MAX = 1_000
export const BULK_MAX = 25
/** Recovery attempts per email (each records `admin_recovery:*` in the log's retries). */
export const MAX_RECOVERY_ATTEMPTS = 3
export const REASON_MIN = 10
export const REASON_MAX = 500
export const SLUG_RE = /^[A-Za-z0-9_-]{1,200}$/

const iso = (v: unknown): string | null =>
  v && typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const isEmail = (d: Record<string, unknown>) => (str(d.channel) || 'email') === 'email'
const recoveryAttempts = (d: Record<string, unknown>): number =>
  Array.isArray(d.retries) ? d.retries.filter(r => str((r as { outcome?: unknown })?.outcome).startsWith('admin_recovery:')).length : 0
const eventNameOf = (ev: Record<string, unknown> | null | undefined, fallback: string): string =>
  str(((ev?.eventDetails as { info?: { name?: unknown } } | undefined)?.info)?.name) || str(ev?.name) || fallback

// ─── SES webhook health (shown on the page) ──────────────────────────────────────────────────────────────────────────

export interface WebhookHealth { configured: boolean; lastNotificationAt: string | null }

export async function sesWebhookHealth(): Promise<WebhookHealth> {
  const last = await adminDb.collection('sesWebhookMessages').orderBy('claimedAt', 'desc').limit(1).get().catch(() => null)
  return { configured: allowedSesTopics().size > 0, lastNotificationAt: last && !last.empty ? iso(last.docs[0].get('claimedAt')) : null }
}

// ─── Event search ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface EventWithFailures { eventSlug: string; eventName: string; lifecycleStatus: string | null; failedEmails: number; lastFailureAt: string | null }

export async function listEventsWithFailures(query = ''): Promise<{ events: EventWithFailures[]; truncated: boolean }> {
  const snap = await adminDb.collection(LOGS).where('status', '==', 'failed').limit(SCAN_MAX).get()
  const by = new Map<string, { name: string; count: number; lastMs: number }>()
  for (const doc of snap.docs) {
    const d = doc.data()
    const slug = str(d.eventSlug)
    if (!slug || !isEmail(d)) continue                     // WhatsApp, and platform mail with no event, are not here
    const ms = typeof (d.createdAt as { toMillis?: () => number } | undefined)?.toMillis === 'function' ? (d.createdAt as { toMillis: () => number }).toMillis() : 0
    const e = by.get(slug) ?? { name: str(d.eventName), count: 0, lastMs: 0 }
    e.count++; if (ms > e.lastMs) e.lastMs = ms; if (!e.name) e.name = str(d.eventName)
    by.set(slug, e)
  }
  const slugs = [...by.keys()]
  const evs = new Map<string, Record<string, unknown> | null>()
  for (let i = 0; i < slugs.length; i += 300) {
    const part = slugs.slice(i, i + 300)
    const snaps = await adminDb.getAll(...part.map(s => adminDb.collection('events').doc(s)))
    snaps.forEach((s, k) => evs.set(part[k], s.exists ? s.data() as Record<string, unknown> : null))
  }
  const q = query.trim().toLowerCase()
  const events = slugs.map(slug => {
    const e = by.get(slug)!
    const ev = evs.get(slug) ?? null
    return { eventSlug: slug, eventName: eventNameOf(ev, e.name || slug), lifecycleStatus: str(ev?.lifecycleStatus) || null, failedEmails: e.count, lastFailureAt: e.lastMs ? new Date(e.lastMs).toISOString() : null }
  }).filter(e => !q || e.eventName.toLowerCase().includes(q) || e.eventSlug.toLowerCase().includes(q))
    .sort((a, b) => b.failedEmails - a.failedEmails || String(b.lastFailureAt).localeCompare(String(a.lastFailureAt)))
  return { events: events.slice(0, 50), truncated: snap.size >= SCAN_MAX }
}

// ─── One event's failed emails ───────────────────────────────────────────────────────────────────────────────────────

export interface FailedEmailRow {
  logId:          string
  attendeeName:   string
  recipient:      string            // MASKED
  templateKey:    string
  emailType:      string
  eventName:      string
  failedAt:       string | null     // the provider's event time for a bounce / complaint, else when the attempt was logged
  sentAt:         string | null     // when the attempt was logged
  provider:       string            // 'Amazon SES' | 'Resend' | …
  diagnosis:      FailureDiagnosis
  platformSuppressed: boolean
  recoveryAttempts:   number
  /** Retry can be attempted (the live checks — SES suppression included — still run at retry time). */
  eligible:       boolean
  /** Why not, in plain words (null when eligible). */
  blockedReason:  string | null
}

export interface EventFailureSummary { total: number; eligible: number; uniqueRecipients: number; byCategory: Record<string, number>; byType: Record<string, number>; truncated: boolean }

export interface EventFailedEmails {
  event: { eventSlug: string; eventName: string; lifecycleStatus: string | null; exists: boolean; closedReason: string | null }
  rows: FailedEmailRow[]
  summary: EventFailureSummary
  webhook: WebhookHealth
}

/** Why the listing says "not retryable", in the order the server would refuse (SES is checked at retry time). */
function listBlockedReason(d: Record<string, unknown>, dx: FailureDiagnosis, closed: string | null, platformSuppressed: boolean): string | null {
  if (!dx.retryable) {
    return `${dx.categoryLabel}: not retried — ${dx.permanent ? 'a permanent failure' : dx.category === 'bounce_unknown' ? 'the provider diagnostic was not received, so its delivery status cannot be safely established' : 'it may already have been delivered or the reason is unknown'}.`
  }
  if (!RESENDABLE_TEMPLATE_KEYS.has(str(d.templateKey))) return `Retry is not supported for ${emailTypeLabel(str(d.templateKey))} emails yet.`
  if (recoveryAttempts(d) >= MAX_RECOVERY_ATTEMPTS) return `The recovery retry limit (${MAX_RECOVERY_ATTEMPTS}) for this email is reached.`
  if (closed) return closed
  if (platformSuppressed) return 'The address is on the RegisterDesk suppression list.'
  if (!str(d.registrationId) || !str(d.recipientEmail)) return 'This log names no registration or recipient.'
  return null
}

export async function listEventFailedEmails(eventSlug: string, now = Date.now()): Promise<EventFailedEmails> {
  if (!SLUG_RE.test(eventSlug)) throw new Error('invalid_event')
  const [evSnap, snap] = await Promise.all([
    adminDb.collection('events').doc(eventSlug).get(),
    adminDb.collection(LOGS).where('eventSlug', '==', eventSlug).where('status', '==', 'failed').limit(EVENT_LOGS_MAX).get(),
  ])
  const ev = evSnap.exists ? evSnap.data() as Record<string, unknown> : null
  const closed = eventResendRefusal(ev, now)?.message ?? null
  const docs = snap.docs.map(d => ({ id: d.id, d: d.data() as Record<string, unknown> })).filter(x => isEmail(x.d))
  const suppressed = await platformSuppressedEmails(docs.map(x => str(x.d.recipientEmail)).filter(Boolean))
  const fallbackName = str(docs[0]?.d.eventName) || eventSlug

  const recipients = new Set<string>()
  const rows = docs.map(({ id, d }): { row: FailedEmailRow; ms: number } => {
    const email = str(d.recipientEmail).trim()
    const diagnosis = diagnoseEmailFailure(d as Parameters<typeof diagnoseEmailFailure>[0])
    const platformSuppressed = !!email && suppressed.has(email.toLowerCase())
    const blockedReason = listBlockedReason(d, diagnosis, closed, platformSuppressed)
    const created = d.createdAt as { toMillis?: () => number } | undefined
    if (email) recipients.add(email.toLowerCase())
    return { ms: typeof created?.toMillis === 'function' ? created.toMillis() : 0, row: {
      logId: id, attendeeName: str(d.recipientName) || '—', recipient: email ? maskEmail(email) : '—',
      templateKey: str(d.templateKey), emailType: emailTypeLabel(str(d.templateKey)), eventName: str(d.eventName) || eventNameOf(ev, fallbackName),
      failedAt: diagnosis.providerEventAt ?? iso(d.createdAt), sentAt: iso(d.createdAt), provider: providerLabel(str(d.provider)),
      diagnosis, platformSuppressed, recoveryAttempts: recoveryAttempts(d), eligible: blockedReason === null, blockedReason,
    } }
  }).sort((a, b) => b.ms - a.ms).map(x => x.row)

  const count = (key: (r: FailedEmailRow) => string) => rows.reduce<Record<string, number>>((m, r) => { const k = key(r); m[k] = (m[k] ?? 0) + 1; return m }, {})
  return {
    event: { eventSlug, eventName: eventNameOf(ev, fallbackName), lifecycleStatus: str(ev?.lifecycleStatus) || null, exists: !!ev, closedReason: closed },
    rows,
    summary: {
      total: rows.length, eligible: rows.filter(r => r.eligible).length, uniqueRecipients: recipients.size,
      byCategory: count(r => r.diagnosis.category), byType: count(r => r.templateKey || '—'), truncated: snap.size >= EVENT_LOGS_MAX,
    },
    webhook: await sesWebhookHealth(),
  }
}

// ─── Retry ───────────────────────────────────────────────────────────────────────────────────────────────────────────

export type ResendOutcome =
  | 'eligible'            // dry run: every check passed — a real run would deliver it
  | 'sent'
  | 'not_found' | 'wrong_event' | 'not_failed' | 'not_email' | 'not_retryable' | 'template_unsupported' | 'retry_limit'
  | 'event_closed' | 'platform_suppressed' | 'ses_suppressed' | 'ses_unverified'
  | 'ineligible' | 'restricted' | 'already_delivered' | 'outbox_not_resendable' | 'in_progress'
  | 'claim_lost' | 'unconfirmed' | 'failed' | 'error'

export interface ResendResult { logId: string; outcome: ResendOutcome; message: string; ses?: SesSuppressionLookup['state'] }
export interface ResendSummary { succeeded: number; failed: number; skipped: number; eligible: number }

/** A real run: sent = succeeded; a delivery attempt that did not succeed = failed; every refusal = skipped. */
const ATTEMPT_FAILED = new Set<ResendOutcome>(['failed', 'unconfirmed', 'error'])
export function summarizeResults(results: ResendResult[]): ResendSummary {
  const s: ResendSummary = { succeeded: 0, failed: 0, skipped: 0, eligible: 0 }
  for (const r of results) {
    if (r.outcome === 'sent') s.succeeded++
    else if (r.outcome === 'eligible') s.eligible++
    else if (ATTEMPT_FAILED.has(r.outcome)) s.failed++
    else s.skipped++
  }
  return s
}

/** Injected in tests; production uses the real SES client (read-only lookup) and the real clock. */
export interface ResendDeps { sesLookup?: (email: string) => Promise<SesSuppressionLookup>; now?: () => number }

const sesLookupDefault = (email: string) => lookupSesAccountSuppression(getSesClient(), email)

export async function resendFailedEmails(
  eventSlug: string, logIds: string[], actorUid: string, reason: string, opts: { dryRun: boolean }, deps: ResendDeps = {},
): Promise<ResendResult[]> {
  if (!SLUG_RE.test(eventSlug)) throw new Error('invalid_event')
  const ids = [...new Set(logIds.filter(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)))].slice(0, BULK_MAX)
  const out: ResendResult[] = []
  // Sequential on purpose: a bulk run is bounded, each send goes through its own claim, and SES is never burst.
  for (const id of ids) out.push(await resendOne(eventSlug, id, actorUid, reason, opts.dryRun, deps.sesLookup ?? sesLookupDefault, deps.now ?? Date.now))
  return out
}

async function resendOne(
  selectedEvent: string, logId: string, actorUid: string, reason: string, dryRun: boolean,
  sesLookup: (email: string) => Promise<SesSuppressionLookup>, now: () => number,
): Promise<ResendResult> {
  const ref = adminDb.collection(LOGS).doc(logId)
  const res = (outcome: ResendOutcome, message: string, extra: Partial<ResendResult> = {}): ResendResult => ({ logId, outcome, message, ...extra })
  let claimed = false
  let log: Record<string, unknown> = {}
  let diagnosis: FailureDiagnosis | null = null
  let sesState: SesSuppressionLookup['state'] | undefined

  const finish = async (r: ResendResult, logStatus: 'failed' | 'sent' | 'skipped' | null, outboxId?: string): Promise<ResendResult> => {
    if (claimed && logStatus) {
      await updateEmailLog(logId, logStatus, {
        ...(logStatus !== 'sent' ? { error: str(log.error) || r.message } : {}),
        ...(r.outcome === 'unconfirmed' ? { deliveryUnknown: true } : {}),
        retry: { by: actorUid, via: 'outbox', outcome: `admin_recovery:${r.outcome}`, ...(outboxId ? { outboxId } : {}) },
      })
    }
    if (!dryRun) await audit('resend', logId, actorUid, reason, log, { outcome: r.outcome, category: diagnosis?.category ?? null, ses: sesState ?? null, selectedEvent })
    return r
  }

  try {
    const snap = await ref.get()
    if (!snap.exists) return finish(res('not_found', 'Log entry not found.'), null)
    log = snap.data() as Record<string, unknown>
    // ── ONE event: a log of any other event is refused, whatever the request says ──
    if (str(log.eventSlug) !== selectedEvent) return finish(res('wrong_event', 'This email does not belong to the selected event, so it is not retried here.'), null)
    diagnosis = diagnoseEmailFailure(log as Parameters<typeof diagnoseEmailFailure>[0])
    if (log.status !== 'failed') return finish(res('not_failed', 'This email is not in a failed state (already resent, delivered or in progress).'), null)
    if (!isEmail(log)) return finish(res('not_email', 'Not an email log.'), null)
    if (!diagnosis.retryable) return finish(res('not_retryable', `${diagnosis.categoryLabel}: ${diagnosis.explanation}`), null)
    const templateKey = str(log.templateKey)
    if (!RESENDABLE_TEMPLATE_KEYS.has(templateKey)) return finish(res('template_unsupported', `Retry is not supported for ${emailTypeLabel(templateKey)} emails yet.`), null)
    if (recoveryAttempts(log) >= MAX_RECOVERY_ATTEMPTS) return finish(res('retry_limit', `The recovery retry limit (${MAX_RECOVERY_ATTEMPTS}) for this email is reached.`), null)
    const email = str(log.recipientEmail).trim()
    const registrationId = str(log.registrationId)
    if (!email || !registrationId) return finish(res('ineligible', 'This log names no recipient or registration.'), null)

    // ── the event, now: live and not ended (never a ticket for a past, completed, cancelled or archived event) ──
    const regPre = await adminDb.collection('registrations').doc(registrationId).get()
    const evSlug = str(regPre.get('eventSlug')) || str(log.eventSlug)
    const evSnap = evSlug ? await adminDb.collection('events').doc(evSlug).get() : null
    const closed = eventResendRefusal(evSnap?.exists ? evSnap.data() as Record<string, unknown> : null, now())
    if (closed) return finish(res('event_closed', closed.message), null)

    // ── suppression: RegisterDesk's platform list, then the SES account list (read-only; unknown ⇒ refused) ──
    if ((await platformSuppressedEmails([email])).size > 0) {
      return finish(res('platform_suppressed', 'The address is on the RegisterDesk suppression list (an SES bounce or complaint). Verify the address and the reason first.'), null)
    }
    const eventSlug = str(log.eventSlug)
    const provider = await resolveEventEmailProvider(eventSlug).catch(() => 'ses' as const)
    if (provider === 'ses') {
      const ses = await sesLookup(email)
      sesState = ses.state
      if (ses.state === 'suppressed') {
        return finish(res('ses_suppressed', `The address is on the Amazon SES account suppression list (reason: ${ses.reason}). It is not resent: verify the address and the suppression reason, and get approval, first.`, { ses: ses.state }), null)
      }
      if (ses.state === 'unknown') return finish(res('ses_unverified', `The SES suppression status could not be verified (${ses.error}), so it is not resent.`, { ses: ses.state }), null)
    }

    // ── the registration, now ──
    const regSnap = await adminDb.collection('registrations').doc(registrationId).get()
    const reg = regSnap.exists ? regSnap.data() as Record<string, unknown> : null
    if (!reg || str(reg.organizerUid) !== str(log.organizerUid)) return finish(res('ineligible', 'The registration no longer exists.', { ses: sesState }), null)
    const ineligible = confirmationSkipReason(reg)
    if (ineligible) return finish(res('ineligible', confirmationRefusalMessage(ineligible), { ses: sesState }), null)
    if (await isServiceRestricted(str(reg.eventSlug) || eventSlug, 'email')) return finish(res('restricted', 'Email is restricted for this event.', { ses: sesState }), null)

    if (dryRun) return res('eligible', 'Every check passed — a retry would deliver this email once.', { ses: sesState })

    // ── claim (failed → queued): a duplicate or concurrent request finds it no longer 'failed' ──
    claimed = await adminDb.runTransaction(async tx => {
      const s = await tx.get(ref)
      if (!s.exists || s.get('status') !== 'failed' || s.get('deliveryUnknown') === true) return false
      tx.update(ref, { status: 'queued', updatedAt: FieldValue.serverTimestamp() })
      return true
    })
    if (!claimed) return finish(res('claim_lost', 'Another retry of this email is already in progress or done.', { ses: sesState }), null)

    const notification = templateKey === 'registration_approved' ? 'registration_approved' : 'registration_confirmation'
    const rearm = await rearmConfirmationForRetry(registrationId, notification, actorUid)
    if (rearm.kind === 'already_delivered') return finish(res('already_delivered', 'This confirmation was already delivered by a later attempt, so it is not sent again.', { ses: sesState }), 'skipped', rearm.id)
    if (rearm.kind === 'not_resendable') {
      return finish(res('outbox_not_resendable', rearm.reason === 'suppressed'
        ? 'The provider suppressed this address earlier, so it is not resent.'
        : 'An earlier attempt got no definite answer — it may have been delivered, so it is not resent.', { ses: sesState }), 'failed', rearm.id)
    }
    if (rearm.kind === 'in_progress') return finish(res('in_progress', 'This confirmation is being delivered right now.', { ses: sesState }), 'failed', rearm.id)

    const delivered = await deliverAttendeeNow(rearm.id)
    if (delivered === 'sent') return finish(res('sent', 'Sent.', { ses: sesState }), 'sent', rearm.id)
    if (delivered === 'skipped') return finish(res('ineligible', 'The registration was no longer eligible at delivery, so nothing was sent.', { ses: sesState }), 'skipped', rearm.id)
    if (delivered === 'unconfirmed') return finish(res('unconfirmed', 'The provider gave no definite answer — it is not resent automatically.', { ses: sesState }), 'failed', rearm.id)
    if (delivered === 'busy') return finish(res('in_progress', 'This confirmation is being delivered right now.', { ses: sesState }), 'failed', rearm.id)
    return finish(res('failed', delivered === 'retry' ? 'Delivery failed again; the outbox will retry it automatically.' : 'Delivery failed again.', { ses: sesState }), 'failed', rearm.id)
  } catch (err) {
    console.error('[email-recovery] retry failed unexpectedly:', err instanceof Error ? err.message : err)
    return finish(res('error', 'The retry could not be completed.', { ses: sesState }), claimed ? 'failed' : null)
  }
}

// ─── Controlled reveal ───────────────────────────────────────────────────────────────────────────────────────────────

export type RevealResult = { ok: true; email: string } | { ok: false; status: number; error: string }

/** The full address of ONE failed email of the selected event — audited (who, when, why; the address as a hash). */
export async function revealRecipient(eventSlug: string, logId: string, actorUid: string, reason: string): Promise<RevealResult> {
  if (!SLUG_RE.test(eventSlug) || !/^[A-Za-z0-9_-]{1,128}$/.test(logId)) return { ok: false, status: 400, error: 'Invalid request' }
  const snap = await adminDb.collection(LOGS).doc(logId).get()
  const log = snap.exists ? snap.data() as Record<string, unknown> : null
  if (!log || str(log.eventSlug) !== eventSlug || !isEmail(log)) return { ok: false, status: 404, error: 'Email not found for this event' }
  const email = str(log.recipientEmail).trim()
  if (!email) return { ok: false, status: 404, error: 'No address recorded' }
  await audit('reveal', logId, actorUid, reason, log, { selectedEvent: eventSlug })
  return { ok: true, email }
}

async function audit(
  action: 'resend' | 'reveal', logId: string, actorUid: string, reason: string, log: Record<string, unknown>,
  extra: { outcome?: ResendOutcome; category?: string | null; ses?: string | null; selectedEvent: string },
): Promise<void> {
  const email = str(log.recipientEmail)
  await adminDb.collection(RECOVERY_AUDIT).add({
    action, logId, by: actorUid, at: Timestamp.now(), reason: reason.slice(0, REASON_MAX),
    outcome: extra.outcome ?? null, category: extra.category ?? null, sesSuppression: extra.ses ?? null,
    templateKey: str(log.templateKey) || null, eventSlug: str(log.eventSlug) || null, selectedEvent: extra.selectedEvent,
    organizerUid: str(log.organizerUid) || null, emailHash: email ? suppressionEmailHash(email) : null,
  }).catch(err => console.error('[email-recovery] audit write failed:', err instanceof Error ? err.message : err))
}
