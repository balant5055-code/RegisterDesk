// Critical operational alert PUSH delivery (GA-5 S2). Server-only.
//
// Closes the "alerts are dashboard-only" gap by emailing the platform ops inbox when
// a CRITICAL operational alert fires. It REUSES existing infrastructure end-to-end —
// getOperationsHealth + evaluateAlerts (the same rules the admin dashboard shows),
// the notification engine (CUSTOM_EMAIL), and the branding support email — and adds
// NO new alerting subsystem. De-duplicated via a single state doc so it emails on a
// NEW critical condition or a periodic re-reminder, not every tick.

import { randomUUID, createHash } from 'node:crypto'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb }    from '@/lib/firebase/admin'
import { getOperationsHealth, evaluateAlerts, type OperationalAlert } from './healthMetrics'
import { getBrandingConfig } from '@/lib/config/resolveBrandingConfig'
import { notificationEngine, NotificationType, NotificationChannel } from '@/lib/notifications'
import { emailShell, escHtml } from '@/lib/email/templates/base'
import { adminAlertRecipient, ADMIN_ALERT_RECIPIENT_KEY } from '@/lib/notifications/adminAlertRecipient'
import { recordPlatformEmailAttempt } from '@/lib/notifications/platformEmailDelivery'
import { ADMIN_NOTIFICATIONS, writeAdminNotification } from '@/lib/notifications/adminInbox'
import { OPS_ALERT_WEBHOOK_URL } from '@/lib/env'
import type { DeadlineResultFlags } from '@/lib/notifications/engine'

/** RD-SRCH-NTF WP2 · CP3 — the ops webhook can no longer hang a cron run: it is aborted after this long. */
export const ALERT_WEBHOOK_TIMEOUT_MS = 5_000
/** Time a run must still have to START the channels: the webhook (5 s) + one email's worst case (25 s). */
export const ALERT_CHANNELS_RESERVE_MS = 30_000

const STATE_DOC = 'operationsMetrics/_alertState'
const REMIND_MS = 6 * 60 * 60 * 1000   // re-email an unresolved critical set every 6h
/**
 * RD-NOTIFY-DEDUP-02 — how long a claim protects a delivery in progress. Longer than the route's
 * maxDuration (60 s) plus the cron's curl retry (--retry 2, --retry-delay 5, --max-time 65), so a retry
 * of a run that was cut off finds the claim still live and does not send again.
 */
export const ALERT_CLAIM_TTL_MS = 5 * 60 * 1000
/**
 * RD-NOTIFY-ADMIN-01 — how long the critical set must stay EMPTY before it counts as resolved. A cron that is late
 * under GitHub's schedule throttling, or a health query that failed for one run, makes an alert vanish for a tick and
 * come straight back; clearing on the first empty run re-sent the identical email each time. Within this window a
 * returning alert is the same incident, not a new one.
 */
export const ALERT_CLEAR_GRACE_MS = 60 * 60 * 1000

interface AlertClaim {
  id:        string
  signature: string
  at:        number
  /** 'claimed' = nothing sent yet · 'sending' = a channel may have been called. */
  phase:     'claimed' | 'sending'
}
/** `emptySince` — when the critical set was first seen empty since the last send (null/absent: not empty). */
interface AlertState { signature?: string; lastSentAt?: number; claim?: AlertClaim; emptySince?: number | null }

export interface AlertDeliveryResult {
  critical:  number
  delivered: boolean
  email:     boolean
  webhook:   boolean
  reason:    'sent' | 'deduped' | 'in_flight' | 'no_critical' | 'email_unavailable' | 'no_recipient' | 'email_failed' | 'deferred'
}

/**
 * RD-NOTIFY-DEDUP-02 — PURE. What a run should do, given the stored state. A claim older than the TTL
 * belongs to a run that died: in phase 'claimed' nothing was sent, so it is simply dropped; in phase
 * 'sending' an email may already have gone out, so it is settled AS SENT for its alert set (the next
 * send for that set waits for the reminder window) — the duplicate-avoiding side of the trade-off.
 */
export function planAlertDelivery(prev: AlertState | undefined, signature: string, now: number):
  | { action: 'in_flight' }
  | { action: 'deduped'; settle: Partial<AlertState> | null }
  | { action: 'claim'; settle: Partial<AlertState> | null } {
  let settle: Partial<AlertState> | null = null
  let effSignature = prev?.signature
  let effLastSentAt = prev?.lastSentAt
  const c = prev?.claim
  if (c) {
    if (now - c.at < ALERT_CLAIM_TTL_MS) return { action: 'in_flight' }
    if (c.phase === 'sending') {
      effSignature = c.signature
      effLastSentAt = Math.max(effLastSentAt ?? 0, c.at)
      settle = { signature: c.signature, lastSentAt: effLastSentAt }
    } else settle = {}
  }
  // RD-NOTIFY-ADMIN-01 — only a NEW alert is news. A set that merely lost an alert (one resolved, or its query failed
  // this run) used to count as "changed" and re-send the remaining, unchanged alerts. The 6-hour reminder still
  // re-sends whatever is open.
  const sent = new Set((effSignature ?? '').split('|').filter(Boolean))
  const changed = signature.split('|').filter(Boolean).some(id => !sent.has(id))
  const stale   = typeof effLastSentAt !== 'number' || (now - effLastSentAt) >= REMIND_MS
  return changed || stale ? { action: 'claim', settle } : { action: 'deduped', settle }
}

/**
 * RD-NOTIFY-ADMIN-02 — PURE. Whether `signature` holds an alert id the last delivered set did not (the same "new alert"
 * rule planAlertDelivery applies, without the reminder clock). Decides the ONE Super Admin bell item per incident: a
 * reminder or a retry of the same set is not news.
 */
export function alertSetIsNew(prev: AlertState | undefined, signature: string): boolean {
  const c = prev?.claim
  const eff = c && c.phase === 'sending' ? c.signature : prev?.signature
  const sent = new Set((eff ?? '').split('|').filter(Boolean))
  return signature.split('|').filter(Boolean).some(id => !sent.has(id))
}

/**
 * RD-NOTIFY-ADMIN-02 — PURE. The bell item id for an alert set within one incident: the same set before the next clear
 * gets the same id (no duplicate on retries or reminders); after the set has cleared (lastClearedAt moves) a recurrence
 * gets a new one.
 */
export function opsAlertFeedId(signature: string, lastClearedAtMs: number | null): string {
  const h = createHash('sha256').update(signature).digest('hex').slice(0, 20)
  return `ops-alert_${h}_${lastClearedAtMs ?? 0}`
}

/** Best-effort: the critical set in the Super Admin bell, independent of email. Never throws. */
async function postAlertFeedItem(critical: OperationalAlert[], feedId: string): Promise<boolean> {
  try {
    if ((await adminDb.collection(ADMIN_NOTIFICATIONS).doc(feedId).get()).exists) return false
    return await writeAdminNotification({
      dedupeId: feedId, kind: 'ops_critical_alert',
      title: `Critical operations alert (${critical.length})`,
      body: critical.map(a => a.message).join(' · ').slice(0, 1000),
      href: '/admin/platform-monitor',
      metadata: { alerts: critical.length },
    })
  } catch (err) {
    console.error('[ops-alerts] bell item failed:', err instanceof Error ? err.message : 'unknown error')
    return false
  }
}

/**
 * RD-NOTIFY-ADMIN-01 — PURE. What a run with NO critical alert writes. The alerted set is forgotten (so a later
 * recurrence alerts again) only after it has stayed empty for ALERT_CLEAR_GRACE_MS; the first empty run just records
 * when the emptiness began. null ⇒ nothing to write.
 */
export function planAlertClear(prev: AlertState | undefined, now: number): Partial<AlertState> | null {
  if (!prev?.signature) return null                                       // nothing alerted, nothing to forget
  if (typeof prev.emptySince !== 'number') return { emptySince: now }
  return now - prev.emptySince >= ALERT_CLEAR_GRACE_MS ? { signature: '', emptySince: null } : null
}

// GA-7E S1 — out-of-band notifier. POSTs the critical alerts to OPS_ALERT_WEBHOOK_URL
// (Slack Incoming Webhook / generic JSON / PagerDuty proxy). Independent of SES so a mail
// outage never suppresses the page. Best-effort; never throws. Returns whether it delivered.
async function postAlertWebhook(alerts: OperationalAlert[], platformName: string, generatedAt: string): Promise<boolean> {
  const url = OPS_ALERT_WEBHOOK_URL
  if (!url) return false
  const text = `[${platformName}] Critical operations alert(s):\n` + alerts.map(a => `• ${a.message}`).join('\n')
  try {
    const res = await fetch(url, {
      signal:  AbortSignal.timeout(ALERT_WEBHOOK_TIMEOUT_MS),   // RD-SRCH-NTF WP2 · CP3 — bounded
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ text, platformName, generatedAt, alerts }),   // `text` = Slack-native
    })
    return res.ok
  } catch { return false }
}

/**
 * Evaluates operational health and emails the ops inbox on critical alerts.
 * Idempotent per condition: the same critical set is re-sent only after REMIND_MS.
 * Never throws.
 */
export async function deliverCriticalAlerts(now: number, deadlineAt?: number): Promise<AlertDeliveryResult> {
  const health = await getOperationsHealth()
  const critical = evaluateAlerts(health).filter(a => a.severity === 'critical')
  const stateRef = adminDb.doc(STATE_DOC)

  if (critical.length === 0) {
    // Forget the alerted set — so a future recurrence re-alerts — only once it has stayed empty for the grace window
    // (RD-NOTIFY-ADMIN-01). Clearing on the first empty run re-sent the same email whenever an alert flickered.
    await adminDb.runTransaction(async txn => {
      const write = planAlertClear((await txn.get(stateRef)).data() as AlertState | undefined, now)
      if (!write) return
      txn.set(stateRef, write.signature === '' ? { ...write, lastClearedAt: FieldValue.serverTimestamp() } : write, { merge: true })
    }).catch(() => {})
    return { critical: 0, delivered: false, email: false, webhook: false, reason: 'no_critical' }
  }

  const signature = critical.map(a => a.id).sort().join('|')

  // RD-NOTIFY-DEDUP-02 — CLAIM before sending, in a transaction. It used to read the state, send, and
  // only then record the send: two overlapping runs — or the cron's curl retry of a run that was cut off
  // after sending — both saw "not sent yet" and both emailed the ops inbox. Now exactly one run per
  // (alert set, reminder window) holds the claim; the others answer 'in_flight' or 'deduped'.
  //
  // TRADE-OFF (documented, not exactly-once): a run that dies AFTER calling a channel cannot know whether
  // the email went out. Its claim is then settled as sent (no duplicate) and the next email for that set
  // waits for the 6-hour reminder — or goes out at once if the set changes. A run that dies BEFORE any
  // channel is called leaves a 'claimed' claim, which expires and is retried normally (no loss).
  const claimId = randomUUID()
  let plan: ReturnType<typeof planAlertDelivery>
  // RD-NOTIFY-ADMIN-02 — read with the claim: is this set news (a bell item), and which incident is it?
  let isNewSet = false
  let lastClearedAtMs: number | null = null
  try {
    plan = await adminDb.runTransaction(async txn => {
      const prev = (await txn.get(stateRef)).data() as AlertState | undefined
      const p = planAlertDelivery(prev, signature, now)
      isNewSet = alertSetIsNew(prev, signature)
      const cleared = (prev as { lastClearedAt?: { toMillis?: () => number } } | undefined)?.lastClearedAt
      lastClearedAtMs = cleared && typeof cleared.toMillis === 'function' ? cleared.toMillis() : null
      if (p.action === 'in_flight') return p
      // RD-NOTIFY-ADMIN-01 — an alert is open again: any emptiness that had begun is over.
      const reopened = typeof prev?.emptySince === 'number' ? { emptySince: null } : {}
      const settled = { ...(p.settle ? { ...p.settle, claim: FieldValue.delete() } : {}), ...reopened }
      if (p.action === 'deduped') { if (p.settle || 'emptySince' in reopened) txn.set(stateRef, settled, { merge: true }); return p }
      txn.set(stateRef, { ...settled, claim: { id: claimId, signature, at: now, phase: 'claimed' } satisfies AlertClaim, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      return p
    })
  } catch (err) {
    console.error('[ops-alerts] claim failed', err)
    return { critical: critical.length, delivered: false, email: false, webhook: false, reason: 'in_flight' }
  }
  if (plan.action === 'in_flight') return { critical: critical.length, delivered: false, email: false, webhook: false, reason: 'in_flight' }
  if (plan.action === 'deduped')   return { critical: critical.length, delivered: false, email: false, webhook: false, reason: 'deduped' }

  // RD-SRCH-NTF WP2 · CP3 — not enough time left to run the channels: release the claim BEFORE any channel is called
  // (phase is still 'claimed', nothing was sent) so the next run delivers both. No duplicate, no loss.
  if (deadlineAt !== undefined && Date.now() + ALERT_CHANNELS_RESERVE_MS > deadlineAt) {
    await adminDb.runTransaction(async txn => {
      const cur = (await txn.get(stateRef)).data() as AlertState | undefined
      if (cur?.claim?.id !== claimId) return
      txn.set(stateRef, { claim: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    }).catch(err => console.error('[ops-alerts] claim release failed', err))
    return { critical: critical.length, delivered: false, email: false, webhook: false, reason: 'deferred' }
  }

  // Still ours? Mark the claim 'sending' immediately before the first channel is called.
  const stillOurs = await adminDb.runTransaction(async txn => {
    const cur = (await txn.get(stateRef)).data() as AlertState | undefined
    if (cur?.claim?.id !== claimId) return false
    txn.update(stateRef, { 'claim.phase': 'sending' })
    return true
  }).catch(() => false)
  if (!stillOurs) return { critical: critical.length, delivered: false, email: false, webhook: false, reason: 'in_flight' }

  const branding = await getBrandingConfig()

  // RD-NOTIFY-ADMIN-02 — the Super Admin bell, once per incident, before any channel (a mail failure cannot hide it).
  // Not a delivery channel: it does not change when the email / webhook is retried or reminded.
  if (isNewSet) await postAlertFeedItem(critical, opsAlertFeedId(signature, lastClearedAtMs))

  // Out-of-band channel FIRST — independent of SES so a mail outage can't suppress the page.
  const webhookSent = await postAlertWebhook(critical, branding.platformName, health.generatedAt)

  // Email channel (best-effort).
  let emailSent = false
  let emailMessageId: string | null = null
  // RD-NOTIFY-ADMIN-01 — the ONE admin alert inbox (was branding.supportEmail). RD-NOTIFY-ADMIN-02 — null when the
  // configured address is not on a platform mail domain: never sent anywhere else.
  const to = adminAlertRecipient()
  if (notificationEngine.isAvailable(NotificationChannel.EMAIL) && to) {
    const subject = `[${branding.platformName}] Critical operations alert (${critical.length})`
    const body =
      `<p>The following <strong>critical</strong> operational alert(s) require attention:</p>` +
      `<ul>${critical.map(a => `<li>${escHtml(a.message)}</li>`).join('')}</ul>` +
      `<p>Open the Operations dashboard for detail. Generated ${escHtml(health.generatedAt)}.</p>`
    try {
      const res = await notificationEngine.send(NotificationType.CUSTOM_EMAIL, { to, subject, html: emailShell(subject, body) },
        undefined, deadlineAt !== undefined ? { deadlineAt } : undefined)
      // A deadline deferral means the provider was never called: not sent.
      // RD-SRCH-NTF WP2 — a DEFINITE rejection (incl. a suppressed recipient) is not a delivery either: the alert stays
      // un-sent so the next tick retries it (when no webhook delivered it). An UNCERTAIN outcome (deliveryUnknown — the
      // email may have gone out) still counts as delivered: never re-sent, so an alert is never duplicated.
      const r = res as ({ success?: boolean; deliveryUnknown?: boolean; messageId?: string } & DeadlineResultFlags) | undefined
      emailSent = !r || (!r.deferred && (r.success !== false || r.deliveryUnknown === true))
      // RD-NOTIFY-ADMIN-02 — `emailSent` means "handed to the provider" (the dedupe/reminder clock), not "delivered":
      // the platform delivery record keeps the MessageId and learns the real outcome from the SES webhook.
      emailMessageId = r?.messageId ?? null
      await recordPlatformEmailAttempt(
        { source: 'ops_alert', sourceId: claimId, recipientKey: ADMIN_ALERT_RECIPIENT_KEY, recipientEmail: to, kind: 'ops_critical_alert', subject },
        res as never)
    } catch (e) {
      emailSent = false
      await recordPlatformEmailAttempt(
        { source: 'ops_alert', sourceId: claimId, recipientKey: ADMIN_ALERT_RECIPIENT_KEY, recipientEmail: to, kind: 'ops_critical_alert', subject },
        null, e)
    }
  }

  // Delivery succeeds if AT LEAST ONE channel worked. Either way the claim is released — but only
  // while it is still ours (a run that outlived its claim never overwrites a newer one).
  const delivered = emailSent || webhookSent
  await adminDb.runTransaction(async txn => {
    const cur = (await txn.get(stateRef)).data() as AlertState | undefined
    if (cur?.claim?.id !== claimId) return
    txn.set(stateRef, {
      ...(delivered ? { signature, lastSentAt: now } : {}),
      ...(emailMessageId ? { lastEmailMessageId: emailMessageId, lastEmailClaimId: claimId } : {}),
      claim: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
  }).catch(err => console.error('[ops-alerts] settle failed', err))

  if (!delivered) {
    // RD-SRCH-NTF WP2 — 'email_failed': the email was attempted and definitely not delivered (retried next tick).
    const reason = !to ? 'no_recipient' : !notificationEngine.isAvailable(NotificationChannel.EMAIL) ? 'email_unavailable' : 'email_failed'
    return { critical: critical.length, delivered: false, email: false, webhook: false, reason }
  }
  return { critical: critical.length, delivered: true, email: emailSent, webhook: webhookSent, reason: 'sent' }
}
