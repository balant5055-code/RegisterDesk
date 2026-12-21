// POST /api/organizer/whatsapp-logs/[logId]/retry
//
// RD-WA-LOGS-01 — MANUAL re-send of one failed attendee registration confirmation.
// There is no automatic retry, no queue, no cron: an organizer presses a button.
//
// ═══ THE CLAIM IS THE CONCURRENCY CONTROL ════════════════════════════════════
// Two organizers (or two tabs) can press Retry at the same moment. Every eligibility rule
// is therefore asserted INSIDE a transaction that also flips `failed → queued`, so the
// second caller reads a non-failed row and is refused. Without the flip, both would pass a
// plain read and both would send — a duplicate WhatsApp to a real attendee.
//
// ═══ MONEY ══════════════════════════════════════════════════════════════════
// The wallet is never touched here. `retryWhatsAppConfirmation` debits only after Meta
// confirms the send, through the same deterministic ledger id the live path uses, so a
// failed retry costs nothing and a registration can be charged at most once.
//
// A failed attempt RELEASES the claim (queued → failed) so the row stays retryable rather
// than being stranded in `queued` forever.

import { NextRequest, NextResponse } from 'next/server'
import { FieldValue, Timestamp }     from 'firebase-admin/firestore'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { retryWhatsAppConfirmation, RETRYABLE_WHATSAPP_TEMPLATE_KEY } from '@/lib/email-logs/whatsappRetry'
import { whatsappPhoneKey, WHATSAPP_OPT_OUTS, WHATSAPP_OPTED_OUT_REASON } from '@/lib/whatsapp/broadcastConsent'
import { isWalletSkippedWhatsAppLog, isStopSuppressedWhatsAppLog } from '@/lib/email-logs/types'
import { sanitizeProviderResponse }  from '@/lib/email-logs/whatsappDiagnostics'
import type { EmailLog }             from '@/lib/email-logs/types'
import { whatsappConfirmationSkipReason, confirmationRefusalMessage, type NoticeRegistration } from '@/lib/registrations/confirmationEligibility'

/**
 * 5F.2 follow-up — the event-cancellation WhatsApp (= lib/whatsapp/eventCancellation EVENT_CANCELLED_WHATSAPP_TEMPLATE_KEY;
 * that module is loaded lazily, only for these rows). ONLY a row skipped for missing prepaid capacity is retryable: the
 * retry reopens the SAME outbox message, which re-checks every gate and reserves once (retryEventCancelledWhatsApp).
 */
const CANCELLATION_TEMPLATE_KEY = 'event_cancelled'

export interface RetryWhatsAppLogResponse {
  success:   boolean
  error?:    string
  /** Meta Graph error code when the provider rejected the send. */
  code?:     number
  httpStatus?: number
  messageId?: string
  /** Paise actually debited for this attempt — 0 when free or already billed. */
  costPaise?: number
}

/** Maps a retry outcome to the HTTP status that describes it honestly. */
/**
 * RD-WA-RETRY-01 — the machine-readable code the client branches on to open the duplicate
 * -risk confirmation. A prose message would work until someone improved the wording.
 */
export const DELIVERY_UNKNOWN_CONFIRMATION_REQUIRED = 'delivery_unknown_confirmation_required'

const REASON_STATUS: Record<string, number> = {
  not_configured:       503,
  channel_disabled:     503,
  event_disabled:       422,
  registration_missing: 404,
  already_sent:         409,
  // Same 409: the state conflicts with resending, we just cannot prove which way.
  delivery_unknown:     409,
  no_phone:             422,
  insufficient_balance: 402,
  template_unresolved:  422,
  send_failed:          502,
  // RD-COMMS-P2-A — Meta never answered this attempt: not a failure, an unknown outcome.
  send_unknown:         504,
  // RD-INTEG — the event's prepaid allowance is used up under the 'block' policy: a payment
  // problem the organizer resolves, not a server error.
  allowance_exhausted:  402,
  // RD-COMMS-P1 — the event has no WhatsApp capacity (and no legacy balance covers it).
  allowance_required:   402,
  // Phase 5B — the attendee replied STOP: the state conflicts with sending; nothing was sent or charged.
  opted_out:            409,
  // Batch 7.2 (H-1) — cancelled / refunded / not confirmed now: the state conflicts with a confirmation; nothing sent or charged.
  registration_ineligible: 409,
  // The organizer turned this message type off for the event; or wants only a QR that could not be prepared.
  preference_off: 409,
  // RD-E360-P5 — a Super Admin restricted WhatsApp for this event.
  admin_restricted: 409,
  qr_unavailable: 502,
}

/** Batch 7.2 (L-6) — one entry of a confirmation row's retry history: who pressed Retry, and what came of it. */
const retryEntry = (by: string, outcome: string) =>
  ({ retries: FieldValue.arrayUnion({ by: by || 'unknown', via: 'whatsapp_retry', outcome, at: new Date() }) })

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ logId: string }> },
): Promise<NextResponse<RetryWhatsAppLogResponse>> {
  const authz = await authorizeWorkspace(req, 'broadcasts')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  const { logId } = await params
  const logRef = adminDb.collection('emailLogs').doc(logId)

  // ── Atomic claim: ownership + channel + template + failed-status, then failed → queued.
  const claim = await adminDb.runTransaction(async tx => {
    const snap = await tx.get(logRef)
    if (!snap.exists) return { ok: false as const, status: 404, error: 'Log entry not found' }
    const l = { id: snap.id, ...snap.data() } as EmailLog

    if (l.organizerUid !== uid) return { ok: false as const, status: 403, error: 'Forbidden' }
    if (l.channel !== 'whatsapp') {
      return { ok: false as const, status: 422, error: 'This log entry is not a WhatsApp message.' }
    }
    // 5F.2 follow-up — a cancellation WhatsApp: claimable ONLY when it was skipped for capacity (never a failed, unknown
    // or STOP-suppressed one — those keep their own semantics), and only with its registration and event recorded. It
    // then takes the SAME single claim write below (skipped → queued); nothing else differs inside this transaction.
    const cancellation = l.templateKey === CANCELLATION_TEMPLATE_KEY
    if (cancellation && (!isWalletSkippedWhatsAppLog(l) || !l.registrationId || !l.eventSlug)) {
      return { ok: false as const, status: 409, error: 'Only a cancellation WhatsApp that was skipped for missing WhatsApp capacity can be retried.' }
    }
    if (!cancellation && l.templateKey !== RETRYABLE_WHATSAPP_TEMPLATE_KEY) {
      return { ok: false as const, status: 422, error: `Retry not supported for template "${l.templateKey}"` }
    }
    // The claim accepts exactly the two histories the logs route offers a button for:
    // a `failed` attempt, or a `skipped` one whose stored reason was the wallet. Anything
    // else — sent, delivered, queued (a claim already held), or a skip for a DIFFERENT
    // reason such as a missing phone — is refused here regardless of what the UI showed.
    // The UI is not the security boundary; this transaction is.
    // Phase 5B.1 — a STOP-suppressed row is a third claimable history (checked further below).
    const stopSuppressed = isStopSuppressedWhatsAppLog(l)
    if (l.status !== 'failed' && !isWalletSkippedWhatsAppLog(l) && !stopSuppressed) {
      return { ok: false as const, status: 409, error: 'This message is not in a retryable state (already retried or in progress).' }
    }
    if (!l.registrationId) {
      return { ok: false as const, status: 422, error: 'This log entry has no registration to re-send for.' }
    }
    // RD-INTEG — WhatsApp ACCEPTED this message (it has a wamid) and a later webhook reported it
    // undeliverable. Under charge-on-accept it is billed, and the confirmation is billed once
    // per registration, so a resend from here would be refused as already sent. Say so plainly
    // instead of claiming the row and failing with a misleading reason.
    if (l.waStatus === 'failed' && l.providerMessageId) {
      return { ok: false as const, status: 409, error: 'WhatsApp accepted this message and later reported it undeliverable (usually the recipient’s number or WhatsApp account). It cannot be re-sent from here.' }
    }

    // Phase 5B.1 — a STOP-suppressed row is claimable only once the number is NO LONGER opted out
    // (a later START / UNSTOP), and never when the confirmation was meanwhile genuinely delivered. Both
    // are read here, inside the claim, from the registration's CURRENT number and the one STOP record;
    // a refusal changes nothing. The send boundary re-reads STOP again before Meta is called.
    if (stopSuppressed) {
      const reg = await tx.get(adminDb.collection('registrations').doc(l.registrationId))
      const regData = (reg.data() ?? {}) as { whatsappStatus?: unknown; attendee?: { phone?: unknown } }
      if (regData.whatsappStatus === 'sent') {
        return { ok: false as const, status: 409, error: 'This WhatsApp confirmation was already delivered.' }
      }
      const key = whatsappPhoneKey(typeof regData.attendee?.phone === 'string' ? regData.attendee.phone : '')
      const stop = key ? await tx.get(adminDb.collection(WHATSAPP_OPT_OUTS).doc(key)) : null
      if (stop?.exists && (stop.data() as { state?: unknown }).state === 'opted_out') {
        return { ok: false as const, status: 409, error: WHATSAPP_OPTED_OUT_REASON }
      }
    }

    // Batch 7.2 (H-1) — a CONFIRMATION is claimable only while its registration is still confirmable, read HERE, inside
    // the claim, from the registration itself (never the log row). Refused ⇒ no claim is taken; the suppression is
    // recorded on the row just after (below), and nothing is sent or charged.
    if (!cancellation) {
      const regSnap = await tx.get(adminDb.collection('registrations').doc(l.registrationId))
      const ineligible = whatsappConfirmationSkipReason((regSnap.exists ? regSnap.data() : null) as NoticeRegistration | null)
      if (ineligible) return { ok: false as const, status: 409, error: confirmationRefusalMessage(ineligible), ineligible }
    }

    tx.update(logRef, {
      status: 'queued', updatedAt: FieldValue.serverTimestamp(),
      // Phase 5B.1 — the suppression this retry supersedes is kept on the row (audit), not erased.
      ...(stopSuppressed ? { suppressions: FieldValue.arrayUnion({ reason: l.error ?? WHATSAPP_OPTED_OUT_REASON, supersededAt: Timestamp.now(), by: 'manual_retry' }) } : {}),
    })
    return { ok: true as const, log: l, cancellation }
  })

  if (!claim.ok) {
    // Batch 7.2 (H-1) — an ineligible registration: the row records the suppression ('skipped', the reason, the retry
    // history) — the same convention as a STOP suppression — and is not offered for retry again.
    if ('ineligible' in claim && claim.ineligible) {
      await logRef.update({ status: 'skipped', error: claim.error, suppressedReason: claim.ineligible, updatedAt: FieldValue.serverTimestamp(), ...retryEntry(authz.callerUid, claim.ineligible) })
        .catch(err => console.error('[whatsapp-retry] suppression record failed:', err))
    }
    return NextResponse.json({ success: false, error: claim.error }, { status: claim.status })
  }
  const log = claim.log

  if (claim.cancellation) return retryCancellation(logRef, log, uid, authz.callerUid)

  // The confirmation is read as a STRICT boolean from a JSON body. Anything else — a
  // truthy string, 1, a query parameter — is not a confirmation, because the risk being
  // accepted here (a duplicate WhatsApp to a real attendee) must be a deliberate act and
  // not something a stray value can perform. A malformed or absent body simply means "no".
  const body = await req.json().catch(() => null) as { confirmUnknownDelivery?: unknown } | null
  const confirmUnknownDelivery = body?.confirmUnknownDelivery === true

  // RD-INTEG — an unexpected throw must not strand the row in 'queued' (never retryable again).
  const result = await retryWhatsAppConfirmation({
    registrationId: log.registrationId,
    organizerUid:   uid,
    eventSlug:      log.eventSlug,
    eventName:      log.eventName,
  }, { confirmUnknownDelivery, attemptNonce: crypto.randomUUID().replace(/-/g, '') }).catch((err: unknown) => ({
    ok: false as const, reason: 'send_failed' as const,
    error: err instanceof Error ? err.message : 'WhatsApp retry failed',
    code: undefined, httpStatus: undefined, providerResponse: undefined,
  }))

  // Phase 5B — SUPPRESSED by STOP: the row records the suppression (status 'skipped', the STOP reason),
  // the existing convention for a message deliberately not sent. A skipped row is not offered for
  // retry, so nothing re-attempts it. A deliveryUnknown flag from the ORIGINAL attempt is kept: that
  // attempt may still have been delivered.
  if (!result.ok && result.reason === 'opted_out') {
    await logRef.update({ status: 'skipped', error: result.error, updatedAt: FieldValue.serverTimestamp(), ...retryEntry(authz.callerUid, 'opted_out') })
      .catch(err => console.error('[whatsapp-retry] suppression record failed:', err))
    return NextResponse.json({ success: false, error: result.error }, { status: REASON_STATUS.opted_out })
  }

  // The organizer's own preference stopped it: nothing was attempted, so the row goes back exactly as it was and can
  // be retried once the preference is on again.
  if (!result.ok && (result.reason === 'preference_off' || result.reason === 'admin_restricted')) {
    await logRef.update({ status: log.status, updatedAt: FieldValue.serverTimestamp(), ...retryEntry(authz.callerUid, result.reason) })
      .catch(err => console.error('[whatsapp-retry] claim release failed:', err))
    return NextResponse.json({ success: false, error: result.error }, { status: REASON_STATUS[result.reason] })
  }

  // Batch 7.2 (H-1) — the registration became ineligible after the claim (re-read before funding and again before Meta):
  // suppressed exactly like the claim-time refusal — 'skipped' with the reason; the hold (if any) was handed back.
  if (!result.ok && result.reason === 'registration_ineligible') {
    await logRef.update({ status: 'skipped', error: result.error, suppressedReason: result.skipReason ?? 'registration_ineligible', updatedAt: FieldValue.serverTimestamp(), ...retryEntry(authz.callerUid, result.skipReason ?? 'registration_ineligible') })
      .catch(err => console.error('[whatsapp-retry] suppression record failed:', err))
    return NextResponse.json({ success: false, error: result.error }, { status: REASON_STATUS.registration_ineligible })
  }

  if (!result.ok) {
    // Release the claim so the row stays retryable, and persist the fresh diagnostics so
    // the table shows why THIS attempt failed rather than the original reason.
    const providerResponse = sanitizeProviderResponse(result.providerResponse)
    await logRef.update({
      status:    'failed',
      error:     result.error,
      ...(providerResponse ? { providerResponse } : {}),
      // RD-COMMS-P2-A — an unanswered attempt reads as Unknown (and the next retry needs the explicit
      // confirmUnknownDelivery, gated on the registration's 'unknown' status).
      ...(result.reason === 'send_unknown' ? { deliveryUnknown: true } : {}),
      updatedAt: FieldValue.serverTimestamp(),
      ...retryEntry(authz.callerUid, result.reason),
    }).catch(err => console.error('[whatsapp-retry] claim release failed:', err))

    return NextResponse.json(
      {
        success: false, error: result.error, code: result.code, httpStatus: result.httpStatus,
        // Only the indeterminate case is actionable by the client — it is the one the
        // organizer can resolve, by accepting the duplicate risk.
        ...(result.reason === 'delivery_unknown'
          ? { reason: DELIVERY_UNKNOWN_CONFIRMATION_REQUIRED, confirmationRequired: true }
          : {}),
      },
      { status: REASON_STATUS[result.reason] ?? 500 },
    )
  }

  await logRef.update({
    status:    'sent',
    // RD-WA-RETRY-02 · CLEAR THE INDETERMINACY FLAG.
    //
    // deliveryUnknown records that a PREVIOUS attempt got no verdict from Meta. This attempt
    // did: the provider returned a wamid. Leaving the flag behind made the row contradict
    // itself — status 'sent' with an orphaned flag — and effectiveStatus reads the flag
    // FIRST, so the dashboard kept showing "Unknown" after a retry the organizer had just
    // been told succeeded. Deleted rather than set false so a row that was never
    // indeterminate keeps no field at all, exactly as before.
    //
    // This says a confirmed message reached the attendee. It does NOT claim the ORIGINAL
    // attempt was delivered, and it must not: that is still unknowable, which is precisely
    // why resending it required an explicit confirmation.
    deliveryUnknown: FieldValue.delete(),
    // RD-INTEG — the new wamid starts a fresh delivery history: a stale webhook status from
    // the previous attempt would outrank 'sent' (rank rule) and keep the row showing Failed.
    waStatus:  FieldValue.delete(),
    failedAt:  FieldValue.delete(),
    costPaise: result.costPaise,
    ...(result.messageId ? { providerMessageId: result.messageId } : {}),
    error:     FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp(),
    ...retryEntry(authz.callerUid, 'sent'),
  }).catch(err => console.error('[whatsapp-retry] log update failed:', err))

  return NextResponse.json({
    success: true, messageId: result.messageId, costPaise: result.costPaise,
  })
}

/**
 * 5F.2 follow-up — the claimed cancellation row (queued). The SAME outbox message is reopened and delivered (every gate,
 * STOP and a once-only prepaid hold re-checked there); the row then records what happened, so it is claimable again
 * only if capacity is STILL missing. Nothing here reserves, charges or sends by itself.
 */
async function retryCancellation(logRef: FirebaseFirestore.DocumentReference, log: EmailLog, uid: string, callerUid: string): Promise<NextResponse<RetryWhatsAppLogResponse>> {
  const settle = (patch: Record<string, unknown>, outcome: string) => logRef.update({ ...patch, retryOutcome: outcome, lastRetryAt: Timestamp.now(), updatedAt: FieldValue.serverTimestamp() })
    .catch(err => console.error('[whatsapp-retry] cancellation row update failed:', err))
  let r: Awaited<ReturnType<typeof import('@/lib/whatsapp/eventCancellation').retryEventCancelledWhatsApp>>
  try {
    const { retryEventCancelledWhatsApp } = await import('@/lib/whatsapp/eventCancellation')
    r = await retryEventCancelledWhatsApp({ registrationId: log.registrationId as string, eventSlug: log.eventSlug, organizerUid: uid, by: callerUid })
  } catch (err) {
    // release the claim exactly as it was: still a capacity skip, still retryable
    await settle({ status: 'skipped', error: log.error ?? null }, 'error')
    console.error('[whatsapp-retry] cancellation retry error:', err instanceof Error ? err.message : err)
    return NextResponse.json({ success: false, error: 'The retry could not be started. Nothing was sent or charged.' }, { status: 500 })
  }
  switch (r.kind) {
    case 'sent':
      await settle({ status: 'skipped', error: 'Sent on a manual retry after WhatsApp capacity was added.', retriedAt: Timestamp.now() }, 'sent')
      return NextResponse.json({ success: true })
    case 'still_no_capacity':
      await settle({ status: 'skipped', error: log.error ?? null }, 'still_no_capacity')
      return NextResponse.json({ success: false, error: 'This event still has no WhatsApp capacity. Add WhatsApp messages, then retry. Nothing was sent or charged.' }, { status: 402 })
    case 'not_sent':
      await settle({ status: 'skipped', error: `Not sent on retry: ${r.reason.replace(/_/g, ' ')}.` }, 'not_sent')
      return NextResponse.json({ success: false, error: `Not sent: ${r.reason.replace(/_/g, ' ')}. Nothing was charged.` }, { status: 409 })
    case 'queued':
      await settle({ status: 'skipped', error: 'Retry accepted: WhatsApp refused or could not be reached; it will try again automatically.' }, 'queued')
      return NextResponse.json({ success: false, error: 'WhatsApp did not accept the message yet; it will be retried automatically.' }, { status: 202 })
    case 'unconfirmed':
      await settle({ status: 'skipped', error: 'Delivery unknown on retry — it may have arrived, so it will not be re-sent.' }, 'unconfirmed')
      return NextResponse.json({ success: false, error: 'WhatsApp gave no definite answer. It may have arrived, so it will not be re-sent.' }, { status: 504 })
    case 'refused':
    default: {
      const why = r.kind === 'refused' ? r.reason : 'not_found'
      const final = why === 'already_delivered' || why === 'not_resendable' || why === 'event_not_cancelled'
      await settle(final ? { status: 'skipped', error: `Not retryable: ${why.replace(/_/g, ' ')}.` } : { status: 'skipped', error: log.error ?? null }, 'refused')
      return NextResponse.json({ success: false, error: `This message cannot be retried (${why.replace(/_/g, ' ')}).` }, { status: 409 })
    }
  }
}
