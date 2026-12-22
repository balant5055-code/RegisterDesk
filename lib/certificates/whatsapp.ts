// Certificate WhatsApp delivery (GA-4 S2). Server-only.
//
// Sends the "certificate ready" WhatsApp message of ONE certificate, for a delivery the organizer confirmed (CERT-P4:
// generating a certificate never calls this). It REUSES the existing delivery stack end-to-end — Template Registry
// (certificate_ready) → Meta Provider → wallet ledger — exactly like the attendee
// registration-confirmation path (lib/registrations/sendWhatsAppConfirmation.ts).
// No new provider, template engine, or billing engine is introduced.
//
// Rules (never throws — the certificate is already issued; the result says what happened):
//   • One attempt at a time, claimed on the certificate before anything is reserved (./whatsappClaim); a message that
//     was sent, or may have been, is never repeated without the organizer's explicit decision.
//   • WhatsApp disabled platform-wide / for the event, or no attendee phone ⇒ nothing is sent.
//   • Charged only when policy says attendee WhatsApp is wallet-billed; the wallet is
//     debited ONLY after a confirmed send, via a deterministic (idempotent) ledger id.

import { adminDb }     from '@/lib/firebase/admin'
import { FieldValue } from 'firebase-admin/firestore'
import { ALLOWANCE_USAGE_SUBCOLLECTION, draftIdForEventSlug, ledgerRef } from '@/lib/licensing/serviceAllowanceLedger'
import { BULK_LEASE_MS } from './constants'
import type { DeliveryIntent } from './delivery'
import { isHolderCertificate } from './deliveryRecipients'
import { claimCertificateWhatsApp, recordCertificateWhatsApp, undoWhatsAppClaim, type WhatsAppClaim, type WhatsAppRefusal } from './whatsappClaim'
import type { Certificate } from './types'
import { callbackDataFor, recordMessageAcceptance, withPersistRetry, unknownLogId } from '@/lib/whatsapp/acceptance'
import { reserveWhatsAppFunding, releaseWhatsAppFunding, certificateHoldLedgerId } from '@/lib/whatsapp/funding'
import { getCommunicationConfig } from '@/lib/communications/resolveCommunicationConfig'
import { WHATSAPP_CAPACITY_REQUIRED } from '@/lib/communications/capacity'
import { getMetaProvider, resolveWhatsAppTemplate } from '@/lib/whatsapp'
import { NotificationType } from '@/lib/notifications'
import { certificateWhatsAppV4, workspaceOrganizationName, isCertificateWhatsAppV4Enabled } from './whatsappTemplate'
import { writeEmailLog } from '@/lib/email-logs/write'
import { validatePhoneNumber } from '@/lib/communication/phone'
import { getEmailAppUrl } from '@/lib/email/appUrl'
import { captureError } from '@/lib/monitoring/sentry'
import { isWhatsAppDeliveryUncertain, describeUncertainWhatsAppOutcome } from '@/lib/whatsapp/failureReason'
import { isWhatsAppNumberOptedOut, WHATSAPP_OPTED_OUT_REASON } from '@/lib/whatsapp/broadcastConsent'
import { isWhatsAppCategoryOff, preferenceSkipLogId, WHATSAPP_PREFERENCE_SKIP_REASON } from '@/lib/whatsapp/notificationPreferences'
import { isServiceRestricted } from '@/lib/events/serviceRestrictionGate'
import { SERVICE_RESTRICTED_MESSAGE } from '@/lib/events/serviceRestrictions'
import { freshEventForPreferences } from '@/lib/whatsapp/notificationPreferenceGate'
import type { RegistrationDocument } from '@/lib/registrations/types'

export interface CertificateWhatsAppOptions {
  intent:    DeliveryIntent
  /** Who asked for it, and the confirmed delivery it belongs to. Recorded with the attempt. */
  actorUid?: string
  jobId?:    string
  minGapMs?: number
}

export type CertificateWhatsAppReason = WhatsAppRefusal | 'unavailable' | 'no_phone' | 'opted_out' | 'restricted' | 'channel_off' | 'no_capacity'

export interface CertificateWhatsAppResult {
  /** `skipped` — nothing was attempted. `failed` — a definite refusal: it can be retried. `unknown` — it may have arrived. */
  outcome: 'sent' | 'failed' | 'unknown' | 'skipped'
  reason?: CertificateWhatsAppReason
  error?:  string
}

const skipped = (reason: CertificateWhatsAppReason, error: string): CertificateWhatsAppResult => ({ outcome: 'skipped', reason, error })

const REFUSED: Record<WhatsAppRefusal, string> = {
  not_found:    'The certificate no longer exists.',
  not_valid:    'This certificate was revoked or replaced, so it was not sent.',
  busy:         'Another delivery is in progress.',
  needs_review: 'It is not known whether the previous message arrived. Review it before sending again.',
  already_sent: 'Already sent.',
  not_failed:   'There is no failed message to retry.',
  too_soon:     'This message was sent a moment ago, so it was not sent again.',
  too_many:     'This certificate has been messaged too many times. Nothing was sent.',
}

/**
 * RD-CLOSE — the ONE acceptance record for a certificate WhatsApp: charge + usage + log, one
 * idempotent transaction per wamid (lib/whatsapp/acceptance.ts). Shared by the send and by the
 * status-webhook recovery (lib/whatsapp/acceptanceRecovery.ts).
 */
export async function acceptCertificateMessage(a: {
  certificateId: string; registrationId: string; organizerUid: string; eventSlug: string; eventName: string
  attendeeName: string; email: string; phone: string; wamid: string; source: 'send' | 'webhook'
  /** The event's prepaid ledger (owner-checked), or null when it has none. */
  draftId: string | null
  /** The attempt's hold. Left out ⇒ the certificate's first. */
  unitKey?: string
}) {
  const unitKey = a.unitKey ?? `wa_cert_${a.certificateId}`
  const comm = await getCommunicationConfig()
  // RD-COMMS-P2-A — settled against the send's FUNDING HOLD (lib/whatsapp/funding.ts); the legacy
  // price applies only to a message that reaches acceptance with no usable hold.
  return withPersistRetry(() => recordMessageAcceptance({
    organizerUid: a.organizerUid, eventSlug: a.eventSlug, eventName: a.eventName, wamid: a.wamid,
    templateKey: 'certificate_ready',
    funding: { draftId: a.draftId, unitKey, holdLedgerId: certificateHoldLedgerId(a.certificateId, unitKey), legacyPricePaise: comm.whatsapp.pricePaise },
    ledgerReferenceId: a.certificateId,
    ledgerDescription: `Certificate WhatsApp — ${a.eventName}`,
    ledgerMetadata: { certificateId: a.certificateId, registrationId: a.registrationId },
    log: {
      organizerUid: a.organizerUid, eventId: a.eventSlug, eventSlug: a.eventSlug, eventName: a.eventName,
      templateKey: 'certificate_ready', recipientEmail: a.email, recipientName: a.attendeeName,
      subject: `WhatsApp: Certificate ready — ${a.eventName}`, status: 'sent', provider: 'meta', channel: 'whatsapp',
      recipientPhone: a.phone, registrationId: a.registrationId,
    },
    pendingLogId: unknownLogId(unitKey),
    source: a.source,
  }))
}

/**
 * Sends one certificate's WhatsApp message and records the attempt on the certificate. Never throws.
 */
export async function sendCertificateWhatsApp(args: Certificate, opts: CertificateWhatsAppOptions = { intent: 'send' }): Promise<CertificateWhatsAppResult> {
  // A team member's phone was typed by the leader and never verified: only the booking holder is messaged.
  if (!isHolderCertificate(args)) return skipped('no_phone', 'The phone number of a team member is not verified, so WhatsApp is not used.')
  let claim: WhatsAppClaim | null = null
  let contacted = false
  let recipient = ''
  const by = { ...(opts.actorUid ? { actorUid: opts.actorUid } : {}), ...(opts.jobId ? { jobId: opts.jobId } : {}) }
  /** Ends the claim with what happened. A lost write leaves it to lapse into "unknown": never into a second message. */
  const record = (status: 'sent' | 'failed' | 'unknown', extra: { error?: string; messageId?: string } = {}) => claim
    ? recordCertificateWhatsApp(args.certificateId, claim.unitKey, { recipient, status, timestamp: new Date().toISOString(), ...extra, ...by })
        .catch(err => captureError(err, { scope: 'certificate_whatsapp_record', area: 'certificate', certificateId: args.certificateId }))
    : Promise.resolve()
  /** Nothing was attempted after all: the certificate goes back to what it was. */
  const stop = async (reason: CertificateWhatsAppReason, error: string) => {
    if (claim) await undoWhatsAppClaim(args.certificateId, claim)
    return skipped(reason, error)
  }
  // Set once a prepaid unit is reserved, so an unexpected error can hand it back.
  let releaseOnError: () => Promise<unknown> = async () => undefined
  // RD-EVENT-COMMERCE-02 — a skipped delivery is always LOGGED (Communication Center), never silent.
  const logSkip = (email: string, phone: string, reason: string) => void writeEmailLog({
    organizerUid: args.organizerUid, eventId: args.eventSlug, eventSlug: args.eventSlug,
    eventName: args.eventName, templateKey: 'certificate_ready', recipientEmail: email,
    recipientName: args.attendeeName, subject: `WhatsApp: Certificate ready — ${args.eventName}`,
    status: 'skipped', provider: 'meta', channel: 'whatsapp', recipientPhone: phone,
    costPaise: 0, error: reason, registrationId: args.registrationId,
  })
  // Phase 5B — the STOP suppression row: same shape as a skip, one deterministic row per certificate.
  const logOptedOut = (email: string, phone: string) => void writeEmailLog({
    organizerUid: args.organizerUid, eventId: args.eventSlug, eventSlug: args.eventSlug,
    eventName: args.eventName, templateKey: 'certificate_ready', recipientEmail: email,
    recipientName: args.attendeeName, subject: `WhatsApp: Certificate ready — ${args.eventName}`,
    status: 'skipped', provider: 'meta', channel: 'whatsapp', recipientPhone: phone,
    costPaise: 0, error: WHATSAPP_OPTED_OUT_REASON, registrationId: args.registrationId,
  }, { id: `waoptout_wa_cert_${args.certificateId}`.slice(0, 400) })
  // The organizer turned "certificate ready" off for this event: one row per certificate, no hold, no charge.
  // RD-E360-P5 — the same row, with its own reason, when a Super Admin restricted WhatsApp for this event.
  const logPreferenceOff = (email: string, phone: string, reason: string = WHATSAPP_PREFERENCE_SKIP_REASON) => void writeEmailLog({
    organizerUid: args.organizerUid, eventId: args.eventSlug, eventSlug: args.eventSlug,
    eventName: args.eventName, templateKey: 'certificate_ready', recipientEmail: email,
    recipientName: args.attendeeName, subject: `WhatsApp: Certificate ready — ${args.eventName}`,
    status: 'skipped', provider: 'meta', channel: 'whatsapp', recipientPhone: phone,
    costPaise: 0, error: reason, registrationId: args.registrationId,
  }, { id: preferenceSkipLogId(`wa_cert_${args.certificateId}`) })
  try {
    const provider = await getMetaProvider()
    if (!provider) return skipped('unavailable', 'WhatsApp is not set up on RegisterDesk right now.')

    const comm = await getCommunicationConfig()
    if (!comm.whatsapp.enabled) return skipped('unavailable', 'WhatsApp is switched off on RegisterDesk right now.')

    // Event must have WhatsApp enabled; attendee phone comes from the registration.
    const [eventSnap, regSnap] = await Promise.all([
      adminDb.collection('events').doc(args.eventSlug).get(),
      adminDb.collection('registrations').doc(args.registrationId).get(),
    ])
    const eventData = eventSnap.exists ? eventSnap.data() as { pricing?: { whatsappEnabled?: boolean }; draftId?: unknown; eventDetails?: unknown } : undefined
    const pricing = eventData?.pricing
    // RD-INTEG — owner-checked ledger key (draftIdForEventSlug), never the raw events.draftId.
    const allowanceDraftId = typeof eventData?.draftId === 'string' && eventData.draftId ? await draftIdForEventSlug(args.eventSlug) : null
    if (!pricing?.whatsappEnabled) return skipped('unavailable', 'WhatsApp is not enabled for this event.')
    if (!regSnap.exists) return skipped('no_phone', 'The registration no longer exists.')

    const reg   = regSnap.data() as RegistrationDocument
    const email = reg.attendee.email ?? ''
    const phone = reg.attendee.phone?.trim()
    if (!phone) return skipped('no_phone', 'No phone number.')
    const phoneCheck = validatePhoneNumber(phone)
    if (!phoneCheck.valid) return skipped('no_phone', 'The phone number is not valid.')
    const normalizedPhone = phoneCheck.normalizedPhone as string
    recipient = `…${normalizedPhone.slice(-4)}`

    // RD-E360-P5 — WhatsApp restricted for this event by a Super Admin: nothing is reserved, sent or charged.
    if (await isServiceRestricted(args.eventSlug, 'whatsapp')) {
      logPreferenceOff(email, normalizedPhone, SERVICE_RESTRICTED_MESSAGE.whatsapp)
      return skipped('restricted', SERVICE_RESTRICTED_MESSAGE.whatsapp)
    }

    // The organizer's own preference, before anything is reserved. The certificate itself is unaffected.
    if (isWhatsAppCategoryOff(eventData, 'certificateReady')) {
      logPreferenceOff(email, normalizedPhone)
      return skipped('channel_off', WHATSAPP_PREFERENCE_SKIP_REASON)
    }

    // Phase 5B — STOP, read fresh BEFORE any funding is reserved: an opted-out number gets no
    // certificate WhatsApp, no hold, no charge — one 'skipped' row (deterministic id, so a regenerated
    // certificate rewrites it rather than adding another). The certificate itself is unaffected.
    if (await isWhatsAppNumberOptedOut(normalizedPhone)) {
      logOptedOut(email, normalizedPhone)
      return skipped('opted_out', WHATSAPP_OPTED_OUT_REASON)
    }

    const taken = await claimCertificateWhatsApp(args.certificateId, { intent: opts.intent, leaseMs: BULK_LEASE_MS, jobId: opts.jobId, minGapMs: opts.minGapMs })
    if (!taken.ok) return skipped(taken.reason, REFUSED[taken.reason])
    claim = taken.claim

    // RD-EVENT-COMMERCE-02 — the event's prepaid WhatsApp allowance first (see
    // lib/registrations/sendWhatsAppConfirmation.ts for the rule): reserve before the send,
    // release if the provider does not accept it.
    // RD-COMMS-P2-A — funded BEFORE the send, atomically (lib/whatsapp/funding.ts): the event's
    // capacity, else the legacy balance while it covers the whole legacy price. Otherwise the
    // delivery is skipped and LOGGED (the certificate itself is already issued).
    const unitKey = claim.unitKey
    const fundingKey = { organizerUid: args.organizerUid, draftId: allowanceDraftId, unitKey, holdLedgerId: certificateHoldLedgerId(args.certificateId, unitKey) }
    const funding = await reserveWhatsAppFunding({
      ...fundingKey, legacyPricePaise: comm.whatsapp.pricePaise, source: 'certificate_ready',
      ledger: { referenceId: args.certificateId, description: `Certificate WhatsApp — ${args.eventName}`, eventSlug: args.eventSlug, metadata: { certificateId: args.certificateId, registrationId: args.registrationId } },
    })
    if (!funding.ok) {
      // This attempt's message was already reserved: the certificate was messaged before its state was kept here (when it
      // was generated). What that record says is what happened; nothing is sent again.
      if (funding.reason === 'already_held') {
        const wamid = await acceptedWamidOf(allowanceDraftId, unitKey)
        if (wamid) { await record('sent', { messageId: wamid }); return skipped('already_sent', REFUSED.already_sent) }
        await record('unknown', { error: 'WhatsApp never confirmed the message sent when this certificate was generated.' })
        return skipped('needs_review', REFUSED.needs_review)
      }
      logSkip(email, normalizedPhone, WHATSAPP_CAPACITY_REQUIRED)
      return stop('no_capacity', WHATSAPP_CAPACITY_REQUIRED)
    }
    // Only THIS call took the hold; an accepted hold is never released.
    const giveBack = () => releaseWhatsAppFunding(fundingKey).catch(err => console.error('[certificate] funding release failed', err))
    releaseOnError = giveBack

    // RD-WA-BROADCAST-02 — the template now carries the attendee's route to their
    // certificate. Built from the SAME helper and shape the broadcast job uses, so a
    // transactional 'certificate ready' and a bulk one link to the identical place.
    const certificateUrl = `${getEmailAppUrl()}/events/${args.eventSlug}/certificates`

    // RD-CERT-WA-V4 — while its flag is on: certificate_ready_v4, signed with the WORKSPACE's organisation name
    // (users/{organizerUid}.organizationName), or certificate_ready_v4_no_org when it has none — never a person's name.
    // Otherwise v2, exactly as before (./whatsappTemplate). {{4}} "Registration ID" is the attendee's TICKET ID — the
    // ticketCode ("RD-XXXXXXXX") of this certificate's own registration, the one the phone number was just read from —
    // never args.registrationId (the Firestore document id, a uuid).
    const v4 = await isCertificateWhatsAppV4Enabled()
      ? certificateWhatsAppV4({
          attendeeName: args.attendeeName, eventName: args.eventName, certificateUrl, ticketId: reg.ticketCode,
          organizationName: workspaceOrganizationName((await adminDb.doc(`users/${args.organizerUid}`).get()).data()),
        })
      : null
    const resolved = v4
      ? (v4.type === NotificationType.CERTIFICATE_READY_V4
          ? resolveWhatsAppTemplate(v4.type, normalizedPhone, v4.variables)
          : resolveWhatsAppTemplate(v4.type, normalizedPhone, v4.variables))
      : resolveWhatsAppTemplate(
          NotificationType.CERTIFICATE_READY,
          normalizedPhone,
          { attendeeName: args.attendeeName, eventName: args.eventName, certificateUrl },
        )
    if (!resolved.ok) {
      await giveBack()
      await record('failed', { error: 'The WhatsApp message could not be prepared.' })
      return { outcome: 'failed', error: 'The WhatsApp message could not be prepared.' }
    }

    // The preference as it is NOW: turned off meanwhile ⇒ the hold goes back and nothing is sent.
    if (isWhatsAppCategoryOff(await freshEventForPreferences(args.eventSlug), 'certificateReady')) {
      await giveBack()
      logPreferenceOff(email, normalizedPhone)
      return stop('channel_off', WHATSAPP_PREFERENCE_SKIP_REASON)
    }

    if (await isServiceRestricted(args.eventSlug, 'whatsapp')) {
      await giveBack()
      logPreferenceOff(email, normalizedPhone, SERVICE_RESTRICTED_MESSAGE.whatsapp)
      return stop('restricted', SERVICE_RESTRICTED_MESSAGE.whatsapp)
    }

    // Phase 5B — STOP re-read IMMEDIATELY before the Meta call; opted out ⇒ the hold just taken is
    // handed back and nothing is sent. (A read failure throws → the catch hands the hold back.)
    if (await isWhatsAppNumberOptedOut(normalizedPhone)) {
      await giveBack()
      logOptedOut(email, normalizedPhone)
      return stop('opted_out', WHATSAPP_OPTED_OUT_REASON)
    }

    // From the provider call on, only a DEFINITE refusal hands the hold back.
    releaseOnError = async () => undefined
    contacted = true
    const result = await provider.sendTemplate({ ...resolved.message, callbackData: callbackDataFor({ kind: 'certificate', certificateId: args.certificateId, registrationId: args.registrationId, ...(unitKey === `wa_cert_${args.certificateId}` ? {} : { unitKey }) }) })
      .catch((err: unknown) => ({ success: false as const, error: err instanceof Error ? err.message : 'transport failure', httpStatus: undefined, code: undefined, providerMessage: undefined, messageId: undefined }))
    if (!result.success) {
      // RD-CLOSE — an UNKNOWN outcome (no HTTP status) gets the deterministic row the acceptance
      // record upgrades if Meta's webhook proves the message accepted; a definite refusal keeps its own.
      // RD-COMMS-P2-A — and an unknown outcome KEEPS its hold (the webhook settles against it).
      // Phase 5A — "unknown" includes a Meta 5xx (shared rule: isWhatsAppDeliveryUncertain); only a 4xx
      // is a definite refusal that hands the hold back.
      const uncertain = isWhatsAppDeliveryUncertain(result)
      if (!uncertain) await giveBack()
      if (uncertain) {
        void adminDb.collection('emailLogs').doc(unknownLogId(unitKey)).set({
          organizerUid: args.organizerUid, eventId: args.eventSlug, eventSlug: args.eventSlug, eventName: args.eventName,
          templateKey: 'certificate_ready', recipientEmail: email, recipientName: args.attendeeName,
          subject: `WhatsApp: Certificate ready — ${args.eventName}`, status: 'failed', provider: 'meta', channel: 'whatsapp',
          recipientPhone: normalizedPhone, costPaise: 0, error: describeUncertainWhatsAppOutcome(result), deliveryUnknown: true,
          // Phase 5A.1 — the reason is now a plain sentence; Meta's HTTP status and text are kept here.
          providerResponse: `HTTP ${result.httpStatus ?? '-'} · code ${result.code ?? '-'} · ${result.providerMessage ?? result.error ?? 'unknown'}`,
          registrationId: args.registrationId, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true }).catch(err => console.error('[certificate] unknown-outcome log write failed', err))
        const error = describeUncertainWhatsAppOutcome(result)
        await record('unknown', { error })
        return { outcome: 'unknown', error }
      }
      void writeEmailLog({
        organizerUid: args.organizerUid, eventId: args.eventSlug, eventSlug: args.eventSlug,
        eventName: args.eventName, templateKey: 'certificate_ready', recipientEmail: email,
        recipientName: args.attendeeName, subject: `WhatsApp: Certificate ready — ${args.eventName}`,
        status: 'failed', provider: 'meta', channel: 'whatsapp', recipientPhone: normalizedPhone,
        costPaise: 0, error: result.error ?? 'WhatsApp send failed', registrationId: args.registrationId,
        // RD-INTEG — uncertain outcomes returned above; this row is a DEFINITE refusal (a 4xx), so it
        // carries no deliveryUnknown flag (Phase 5A: same shared rule as the registration confirmation).
      })
      const error = result.error ?? 'WhatsApp refused the message.'
      await record('failed', { error })
      return { outcome: 'failed', error }
    }

    // Sent: from here a persistence problem must not hand back the consumed unit. ONE acceptance
    // record (charge + usage + log), retried; the status webhook recovers it if every retry fails.
    releaseOnError = async () => undefined
    if (!result.messageId) {
      // RD-B6 Task 8 — "accepted" without a wamid: UNKNOWN, exactly like a timeout — the hold is kept
      // for Meta's status webhook to settle, and the deterministic row records it (no automatic resend).
      await adminDb.collection('emailLogs').doc(unknownLogId(unitKey)).set({
        organizerUid: args.organizerUid, eventId: args.eventSlug, eventSlug: args.eventSlug, eventName: args.eventName,
        templateKey: 'certificate_ready', recipientEmail: email, recipientName: args.attendeeName,
        subject: `WhatsApp: Certificate ready — ${args.eventName}`, status: 'failed', provider: 'meta', channel: 'whatsapp',
        recipientPhone: normalizedPhone, costPaise: 0, error: 'Delivery status unknown — Meta accepted the message but returned no message id', deliveryUnknown: true,
        registrationId: args.registrationId, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true }).catch(err => console.error('[certificate] unknown-outcome log write failed', err))
      const error = 'WhatsApp did not confirm whether this message was accepted. It may have arrived.'
      await record('unknown', { error })
      return { outcome: 'unknown', error }
    } else {
      await record('sent', { messageId: result.messageId })
      try {
        await acceptCertificateMessage({
          certificateId: args.certificateId, registrationId: args.registrationId, organizerUid: args.organizerUid,
          eventSlug: args.eventSlug, eventName: args.eventName, attendeeName: args.attendeeName, email,
          phone: normalizedPhone, wamid: result.messageId, source: 'send', draftId: allowanceDraftId, unitKey,
        })
      } catch (err) {
        console.error(`[certificate] acceptance not persisted for ${args.certificateId} — the status webhook will recover it:`, err)
      }
      return { outcome: 'sent' }
    }
  } catch (err) {
    console.error(`[certificate] WhatsApp delivery error for ${args.certificateId}:`, err)
    await releaseOnError()
    captureError(err, { scope: 'certificate_whatsapp', area: 'certificate', certificateId: args.certificateId, registrationId: args.registrationId })
    const status = contacted ? 'unknown' as const : 'failed' as const
    const error = contacted ? 'WhatsApp did not confirm whether this message was accepted. It may have arrived.' : 'The message could not be sent because of an unexpected error. It can be retried.'
    await record(status, { error })
    return { outcome: status, error }
  }
}

/** The message a held attempt was accepted as, or null when that was never confirmed. */
async function acceptedWamidOf(draftId: string | null, unitKey: string): Promise<string | null> {
  if (!draftId) return null
  const unit = await ledgerRef(draftId).collection(ALLOWANCE_USAGE_SUBCOLLECTION).doc(unitKey).get()
  const wamid = unit.exists ? unit.get('acceptedWamid') : null
  return typeof wamid === 'string' && wamid ? wamid : null
}
