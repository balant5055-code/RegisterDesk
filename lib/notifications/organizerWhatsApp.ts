// Organizer WhatsApp notifications (Phase G3.5) — the FREE, platform → organizer
// WhatsApp channel that runs ALONGSIDE the existing organizer emails.
//
// Communication policy: platform → organizer is ALWAYS FREE — this never touches
// the wallet. It reuses the Template Registry (never a hardcoded template name)
// and the Meta provider, and logs the result through the existing communication
// log (emailLogs, channel='whatsapp'). Never throws: a WhatsApp failure must never
// affect the business action or the email.

import {
  getMetaProvider,
  hasWhatsAppTemplate,
  resolveWhatsAppTemplateByType,
} from '@/lib/whatsapp'
import { randomUUID } from 'node:crypto'
import { writeEmailLog } from '@/lib/email-logs/write'
import type { WriteEmailLogInput } from '@/lib/email-logs/types'
import { recordOrganizerSendOutcome, createOrganizerPendingRow } from './organizerWhatsAppReconcile'
import { callbackDataFor, ORGANIZER_WA_LOG_PREFIX } from '@/lib/whatsapp/acceptance'
import { isWhatsAppDeliveryUncertain, describeUncertainWhatsAppOutcome } from '@/lib/whatsapp/failureReason'
import { validatePhoneNumber } from '@/lib/communication/phone'
import { getCommunicationConfig } from '@/lib/communications/resolveCommunicationConfig'
import { resolveOrganizerRecipients } from '@/lib/organizer/recipients'
import { isWhatsAppNumberOptedOut, WHATSAPP_OPTED_OUT_REASON } from '@/lib/whatsapp/broadcastConsent'

/** Batch 7.2 (M-4) — the STOP record could not be read: fail CLOSED (not sent), with this reason on the skip row. */
export const ORGANIZER_WA_CONSENT_UNVERIFIED = 'Not sent — WhatsApp consent (STOP) could not be verified'

/**
 * Batch 7.2 (M-4) — the number's STOP state, read fresh (the one shared record, keyed by the shared normalisation
 * whatsappPhoneKey — the same check every attendee path applies). 'error' = the read failed (the caller fails closed).
 */
async function organizerStopState(normalizedPhone: string): Promise<'ok' | 'opted_out' | 'error'> {
  try { return (await isWhatsAppNumberOptedOut(normalizedPhone)) ? 'opted_out' : 'ok' } catch { return 'error' }
}
import type { NotificationType } from './catalog'
import { organizerAlertFor, ORGANIZER_ALERT_SKIP_REASON } from '@/lib/whatsapp/notificationPreferences'
import { isOrganizerAlertOffNow } from '@/lib/whatsapp/notificationPreferenceGate'

/** The alert preference could not be read: not sent (the email and the in-app notice still go), like an unreadable STOP. */
export const ORGANIZER_ALERT_PREFERENCE_UNVERIFIED = 'Not sent — your WhatsApp alert settings could not be checked'

/** Why the organizer's account preference stops this alert, or null. Read fresh on every call. */
async function alertPreferenceBlock(type: string, organizerUid: string): Promise<string | null> {
  const alert = organizerAlertFor(type)
  if (!alert) return null
  try { return (await isOrganizerAlertOffNow(organizerUid, alert)) ? ORGANIZER_ALERT_SKIP_REASON : null }
  catch { return ORGANIZER_ALERT_PREFERENCE_UNVERIFIED }
}

export interface OrganizerWhatsAppArgs {
  type:         NotificationType          // maps to a template via the registry
  organizerUid: string
  variables:    Record<string, string>    // registry-required template variables
  // Logging context (organizer notifications are often event-less).
  eventSlug?:   string
  eventName?:   string
}

// Resolve the organizer's WhatsApp number via the ONE canonical recipient resolver
// (RD-AUTH-02 Phase 4). The destination is the PRIVATE account mobile
// (users/{uid}.mobile.e164) — NEVER organizationProfile.supportPhone (public, shown
// to attendees). When no account mobile is on file the send skips gracefully
// (Phase 10 backward-compat): existing organizers who never set an account mobile
// simply receive no WhatsApp until they add one — the email still sends.
async function resolveOrganizerPhone(organizerUid: string): Promise<{ phone: string; email: string; name: string } | null> {
  const r = await resolveOrganizerRecipients(organizerUid)
  if (!r.mobileE164) return null
  return { phone: r.mobileE164, email: r.email, name: r.name }
}

// Mask a phone for logs — keep country code + last 4, hide the rest (no PII in logs).
function maskPhone(phone: string): string {
  const digits = phone.replace(/[^\d]/g, '')
  if (digits.length <= 4) return '••••'
  return `${phone.trim().startsWith('+') ? '+' : ''}${digits.slice(0, 2)}••••••${digits.slice(-4)}`
}

/**
 * Send a FREE organizer WhatsApp notification for a NotificationType. Resolves the
 * template through the registry, sends via Meta, and logs the outcome. Never
 * throws, never deducts the wallet.
 *
 * LS2: fully instrumented with a `[wa-trace]` step log at every hop. Each early
 * return prints exactly WHY and WHERE it stopped; no step is hidden, and the
 * catch re-logs (does not swallow) for tracing.
 */
export async function sendOrganizerWhatsApp(args: OrganizerWhatsAppArgs): Promise<void> {
  const T = `[wa-trace][${args.type}]`
  try {
    console.info(`${T} STEP 3  sendOrganizerWhatsApp start · organizerUid=${args.organizerUid}`)

    // ── STEP 5: Meta provider configured? ──────────────────────────────────────
    const provider = await getMetaProvider()
    if (!provider) {
      console.warn(`${T} STOP @ organizerWhatsApp.ts getMetaProvider(): Meta provider NOT configured (META_* env missing) → skipped`)
      logResult(args, '', '', 'skipped', { error: 'WhatsApp provider not configured (Meta)' })
      return
    }
    console.info(`${T} STEP 5  Meta provider configured ✓ · phoneNumberId=${provider.phoneNumberId} apiVersion=${provider.apiVersion}`)

    // Communication policy (Business Configuration): WhatsApp disabled → skip. This
    // channel stays FREE for organizers; disabling it just stops the send.
    const comm = await getCommunicationConfig()
    if (!comm.whatsapp.enabled) {
      logResult(args, '', '', 'skipped', { error: 'WhatsApp disabled (Business Configuration)' })
      return
    }

    // ── STEP 4: template registered for this type? ─────────────────────────────
    if (!hasWhatsAppTemplate(args.type)) {
      console.warn(`${T} STOP @ organizerWhatsApp.ts hasWhatsAppTemplate(): no WhatsApp template registered for this type → skipped`)
      logResult(args, '', '', 'skipped', { error: `No WhatsApp template registered for ${args.type}` })
      return
    }
    console.info(`${T} STEP 4  Template registered for type ✓`)

    // ── The organizer's account preference for this alert (Settings › WhatsApp alerts) ──
    const alertOff = await alertPreferenceBlock(args.type, args.organizerUid)
    if (alertOff) {
      logResult(args, '', '', 'skipped', { error: alertOff })
      return
    }

    // ── STEP 3 (phone): organizer support phone on file? ───────────────────────
    const contact = await resolveOrganizerPhone(args.organizerUid)
    if (!contact) {
      console.warn(`${T} STOP @ organizerWhatsApp.ts resolveOrganizerPhone(): organizer has NO private account mobile → skipped`)
      logResult(args, '', '', 'skipped', { error: 'Organizer has no account mobile on file (Settings → Account → Account Mobile Number)' })
      return
    }
    console.info(`${T} STEP 3  Organizer phone resolved ✓ · ${maskPhone(contact.phone)}`)

    // ── STEP 3b: normalize + validate the phone (STEP 4/7). If invalid → NO Meta call.
    const check = validatePhoneNumber(contact.phone)
    if (!check.valid) {
      console.warn(`${T} STOP @ validatePhoneNumber(): ${check.reason} · original="${maskPhone(contact.phone)}" normalized="${check.normalizedPhone ? maskPhone(check.normalizedPhone) : '-'}" → skipped (Meta NOT called)`)
      logResult(args, contact.email, contact.phone, 'skipped', { error: `Invalid phone number: ${check.reason}` })
      return
    }
    const normalizedPhone = check.normalizedPhone as string

    // ── Batch 7.2 (M-4): STOP — the number replied STOP (or the record cannot be read) ⇒ not sent, a skip row records
    // why. This channel is free (nothing is reserved or charged on it), so the check is before anything else
    // happens; it is read AGAIN immediately before the Meta call below. A later START / UNSTOP lifts it (same record).
    const stop1 = await organizerStopState(normalizedPhone)
    if (stop1 !== 'ok') {
      console.warn(`${T} STOP @ organizerWhatsApp.ts STOP check: ${stop1 === 'opted_out' ? 'number opted out (STOP)' : 'consent lookup failed — fail closed'} · ${maskPhone(normalizedPhone)} → skipped (Meta NOT called)`)
      logResult(args, contact.email, normalizedPhone, 'skipped', { error: stop1 === 'opted_out' ? WHATSAPP_OPTED_OUT_REASON : ORGANIZER_WA_CONSENT_UNVERIFIED })
      return
    }

    // ── STEP 4b: build the template message from the registry (normalized recipient)
    const resolved = resolveWhatsAppTemplateByType(args.type, normalizedPhone, args.variables)
    if (!resolved.ok) {
      console.warn(`${T} STOP @ organizerWhatsApp.ts resolveWhatsAppTemplateByType(): ${resolved.error} → failed`)
      logResult(args, contact.email, normalizedPhone, 'failed', { error: resolved.error })
      return
    }
    console.info(`${T} STEP 4b Template message built ✓ · template=${resolved.message.templateName} lang=${resolved.message.languageCode}`)

    // ── STEP 6 + 7: POST /{phoneNumberId}/messages → Meta Graph API ────────────
    console.info(
      `${T} STEP 6  POST /${provider.phoneNumberId}/messages → Meta` +
      ` · Template=${resolved.message.templateName}` +
      ` · apiVersion=${provider.apiVersion}` +
      // Batch 7.2 (L-16) — masked: the full number is personal data and never reaches the console
      ` · Recipient=${maskPhone(normalizedPhone)}`,
    )
    // The organizer's own choice, as it is now. Before the STOP read, which stays the last check.
    const alertOffNow = await alertPreferenceBlock(args.type, args.organizerUid)
    if (alertOffNow) {
      logResult(args, contact.email, normalizedPhone, 'skipped', { error: alertOffNow })
      return
    }
    // ── Batch 7.2 (M-4): STOP re-read IMMEDIATELY before the provider submission (a STOP that arrived while the message
    // was being prepared is honoured). Opted out, or the read failed ⇒ nothing is sent; the skip row records why.
    const stop2 = await organizerStopState(normalizedPhone)
    if (stop2 !== 'ok') {
      console.warn(`${T} STOP @ organizerWhatsApp.ts STOP re-check before send: ${stop2 === 'opted_out' ? 'number opted out (STOP)' : 'consent lookup failed — fail closed'} → skipped (Meta NOT called)`)
      logResult(args, contact.email, normalizedPhone, 'skipped', { error: stop2 === 'opted_out' ? WHATSAPP_OPTED_OUT_REASON : ORGANIZER_WA_CONSENT_UNVERIFIED })
      return
    }
    // Phase 5A — a THROWN send (connection interrupted mid-request) is an uncertain outcome like any other
    // transport failure: logged as delivery UNKNOWN instead of leaving no log row at all (same mapping as
    // the attendee senders).
    // Phase 5A.1 — the id of the ONE log row this message gets, chosen BEFORE the send and handed to
    // Meta as callback data. Meta echoes it on every status webhook, which is how an UNKNOWN outcome
    // (5xx, timeout) is later settled on this exact row (organizerWhatsAppReconcile). No billing.
    const logId = `${ORGANIZER_WA_LOG_PREFIX}${randomUUID().replace(/-/g, '')}`
    // Phase 5A.2 — the row exists BEFORE Meta is called: a PENDING ('queued') row under that id, so a
    // status webhook that beats the provider response always finds it (organizerWhatsAppReconcile).
    // A failed pending write does not block the notification: the outcome step below creates the row.
    // Phase 5A.3 — written with the stale-pending marker, so a row whose process ends before step 8
    // is later marked UNKNOWN by sweepStaleOrganizerWhatsAppPending instead of staying pending forever.
    const pendingRow = buildLogRow(args, contact.email, contact.phone, 'queued')
    const pendingWritten = await createOrganizerPendingRow(logId, pendingRow)
    if (!pendingWritten) console.warn(`${T} pending log row not written — the outcome step will create it`)
    const result = await provider.sendTemplate({ ...resolved.message, callbackData: callbackDataFor({ kind: 'organizer', logId }) })
      .catch((err: unknown) => ({ success: false as const, error: err instanceof Error ? err.message : 'transport failure', httpStatus: undefined, code: undefined, providerMessage: undefined, messageId: undefined, status: undefined }))

    if (result.success) {
      console.info(`${T} STEP 7  Meta response OK ✓ · httpStatus=200 status=${result.status ?? 'accepted'} providerMessageId=${result.messageId}`)
    } else {
      // LS2.1: log the FULL Meta failure — never only "status=failed".
      console.warn(
        `${T} STEP 7  Meta response ERROR ✗` +
        ` · httpStatus=${result.httpStatus ?? '-'}` +
        ` · metaErrorCode=${result.code ?? '-'}` +
        ` · metaErrorMessage="${result.error ?? '-'}"` +
        ` · metaRawMessage="${result.providerMessage ?? '-'}"` +
        ` · template=${resolved.message.templateName}` +
        ` · recipient=${maskPhone(contact.phone)}` +
        ` · providerMessageId=${result.messageId ?? '-'}`,
      )
    }

    // Compact provider diagnostics stored on the log row (never undefined-in-Firestore).
    const providerResponse = result.success
      ? undefined
      : `HTTP ${result.httpStatus ?? '-'} · code ${result.code ?? '-'} · ${result.providerMessage ?? result.error ?? 'unknown'}`

    // ── STEP 8: communication log written ──────────────────────────────────────
    // Phase 5A — an uncertain outcome (no verdict, unreadable answer, or Meta 5xx) is recorded as
    // delivery UNKNOWN, not as a definite failure (shared rule: isWhatsAppDeliveryUncertain). This
    // platform → organizer channel is free and never auto-resent, so there is no hold to keep.
    // Phase 5A.2 — the provider response UPDATES the pending row in a transaction. If Meta's webhook
    // already recorded the acceptance (or delivery) on it, that is authoritative and the sender's
    // response is not applied over it.
    const written = await recordOrganizerSendOutcome(logId, pendingRow, result.success
      ? { status: 'sent', providerMessageId: result.messageId }
      : {
          status:          'failed',
          error:           isWhatsAppDeliveryUncertain(result) ? describeUncertainWhatsAppOutcome(result) : result.error,
          providerResponse,
          deliveryUnknown: isWhatsAppDeliveryUncertain(result),
        },
    ).catch((err: unknown) => { console.error(`${T} outcome not recorded — the pending row stays for the webhook:`, err); return 'error' as const })
    console.info(`${T} STEP 8  Communication log written ✓ · status=${result.success ? 'sent' : 'failed'} · ${written}`)
  } catch (err) {
    console.error(`${T} STOP @ organizerWhatsApp.ts EXCEPTION (not swallowed — logged for tracing):`, err)
  }
}

// Reuse the existing communication log (emailLogs) with channel='whatsapp'.
// Platform → organizer WhatsApp is FREE, so costPaise is always 0.
function logResult(
  args:  OrganizerWhatsAppArgs,
  organizerEmail: string,
  organizerPhone: string,
  status: 'sent' | 'failed' | 'skipped',
  extra?: { error?: string; messageId?: string; providerResponse?: string; deliveryUnknown?: boolean },
): Promise<string> {
  // writeEmailLog (LS2.1) strips any undefined key, so undefined messageId /
  // providerResponse / error are safely omitted rather than rejected by Firestore.
  // Skip rows are still written without being awaited, as before (a send's row: see recordOrganizerSendOutcome).
  return writeEmailLog(buildLogRow(args, organizerEmail, organizerPhone, status, extra))
}

/** The organizer WhatsApp log row (one shape for skip rows, the pending row and the outcome). */
function buildLogRow(
  args:  OrganizerWhatsAppArgs,
  organizerEmail: string,
  organizerPhone: string,
  status: 'queued' | 'sent' | 'failed' | 'skipped',
  extra?: { error?: string; messageId?: string; providerResponse?: string; deliveryUnknown?: boolean },
): WriteEmailLogInput {
  return {
    organizerUid:   args.organizerUid,
    eventId:        args.eventSlug ?? '',
    eventSlug:      args.eventSlug ?? '',
    eventName:      args.eventName ?? '',
    templateKey:    args.type,
    recipientEmail: organizerEmail,
    recipientName:  args.variables.organizerName ?? '',
    subject:        `Organizer WhatsApp: ${args.type}`,
    status,
    provider:       'meta',
    channel:        'whatsapp',
    recipientPhone: organizerPhone,
    costPaise:      0,
    providerMessageId: extra?.messageId,
    providerResponse:  extra?.providerResponse,
    error:             extra?.error,
    // Additive flag only when true (status stays 'failed' for every existing consumer).
    ...(extra?.deliveryUnknown ? { deliveryUnknown: true } : {}),
  }
}
