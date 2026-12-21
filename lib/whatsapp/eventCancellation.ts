// Phase 5F.2 — EVENT CANCELLATION WHATSAPP (server-only). The rules are in ./eventCancellationPolicy (pure).
//
// Reuses, never parallels:
//   • configuration   — businessConfig (fresh stored layer to READ; updateSection + staged admin audit to WRITE)
//   • Meta lookup     — lib/whatsappTemplates/metaApi (list by name + read back by id; the token never leaves the client)
//   • outbox          — the attendee outbox (create-once id, lease, backoff, attempt cap, 'unconfirmed' never resent)
//   • STOP            — isWhatsAppNumberOptedOut (read fresh, before the hold AND immediately before the send)
//   • funding         — reserveWhatsAppFunding / releaseWhatsAppFunding (the event's PREPAID units only: the legacy price
//                       passed is 0, so the legacy balance can never fund it; broadcast pricing is never involved)
//   • acceptance      — recordMessageAcceptance (one charge / usage / log row per wamid) + the status-webhook recovery
//   • uncertainty     — isWhatsAppDeliveryUncertain: a 5xx / timeout / missing wamid KEEPS the hold and is never resent
//
// Financial isolation: nothing here reads or writes a registration's status, a cancellation liability, a refund, a
// wallet, a settlement or the event's lifecycle. The only money touched is the one prepaid WhatsApp unit of the message.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { businessConfig } from '@/lib/config/businessConfigService'
import type { CommunicationConfig } from '@/lib/config/businessConfig'
import { stageAdminAudit } from '@/lib/admin/audit'
import { listMetaTemplatesByName, getMetaTemplate, type MetaTemplateNode } from '@/lib/whatsappTemplates/metaApi'
import { getCommunicationConfig } from '@/lib/communications/resolveCommunicationConfig'
import { WHATSAPP_CAPACITY_REQUIRED } from '@/lib/communications/capacity'
import { draftIdForEventSlug } from '@/lib/licensing/serviceAllowanceLedger'
import { validatePhoneNumber } from '@/lib/communication/phone'
import { writeEmailLog } from '@/lib/email-logs/write'
import { NotificationType } from '@/lib/notifications'
import { getMetaProvider, resolveWhatsAppTemplate } from '@/lib/whatsapp'
import { callbackDataFor, recordMessageAcceptance, withPersistRetry, unknownLogId } from './acceptance'
import { reserveWhatsAppFunding, releaseWhatsAppFunding } from './funding'
import { isWhatsAppDeliveryUncertain, describeUncertainWhatsAppOutcome } from './failureReason'
import { isWhatsAppNumberOptedOut, WHATSAPP_OPTED_OUT_REASON } from './broadcastConsent'
import { isServiceRestricted } from '@/lib/events/serviceRestrictionGate'
import { restrictedSkipReason } from '@/lib/events/serviceRestrictions'
import { freshEventForPreferences } from './notificationPreferenceGate'
import { createAttendeeNotification, ATTENDEE_RECIPIENT_KEY, type AttendeeAudience } from '@/lib/notifications/attendeeOutbox'
import type { AttendeeEmailOutcome } from '@/lib/registrations/sendConfirmationEmail'
import {
  cancellationTemplateIdentity, parseEventCancellationWhatsApp, platformGateProblem, approvalProblem, decideVerification,
  cancellationWhatsAppSkip, eventGateProblem, eventCancelledWhatsAppOutboxId, eventCancelledWhatsAppUnitKey,
  eventCancelledWhatsAppHoldLedgerId, DEFAULT_EVENT_CANCELLATION_WHATSAPP, type EventCancellationWhatsAppConfig,
  type VerificationDecision,
} from './eventCancellationPolicy'

type Rec = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const ms = (v: unknown): number | null => {
  const t = v as { toMillis?: () => number } | null
  return t && typeof t.toMillis === 'function' ? t.toMillis() : null
}
export const EVENT_CANCELLED_WHATSAPP_TEMPLATE_KEY = 'event_cancelled'
const TEMPLATE_KEY = EVENT_CANCELLED_WHATSAPP_TEMPLATE_KEY
/** The outbox skip reason of a message that found no prepaid capacity — the ONE skip a manual retry may reopen. */
export const CAPACITY_SKIP_REASON = 'whatsapp_capacity_required'
/** The deterministic log row of that skip (one per message). */
export const capacityLogId = (unitKey: string) => `wacap_${unitKey}`

// ═══ Platform configuration ═════════════════════════════════════════════════════════════════════════════════════════

/** The stored block, read FRESH (never the 60 s cache: switching it off must stop the very next delivery). */
export async function readCancellationWhatsAppPlatform(): Promise<{ loadFailed: boolean; parsed: ReturnType<typeof parseEventCancellationWhatsApp> }> {
  const { stored, loadFailed } = await businessConfig.getStoredLayer({ fresh: true })
  const comm = stored.communication as { whatsapp?: { eventCancellation?: unknown } } | undefined
  return { loadFailed, parsed: parseEventCancellationWhatsApp(loadFailed ? undefined : comm?.whatsapp?.eventCancellation) }
}

/** The platform gate, failing closed: unreadable ⇒ a problem, never a pass. */
export async function cancellationWhatsAppPlatformProblem(): Promise<string | null> {
  const p = await readCancellationWhatsAppPlatform()
  if (p.loadFailed) return 'platform_config_unreadable'
  return platformGateProblem(p.parsed)
}

type WriteFailure = { ok: false; status: number; code: string; error: string }

function patchFor(rec: EventCancellationWhatsAppConfig): Partial<CommunicationConfig> {
  // updateSection deep-merges; only this block is written (Firestore merge), every other WhatsApp field is untouched
  return { whatsapp: { eventCancellation: { ...rec } } } as unknown as Partial<CommunicationConfig>
}
const recordOf = (section: unknown) => parseEventCancellationWhatsApp((section as { whatsapp?: { eventCancellation?: unknown } } | null)?.whatsapp?.eventCancellation)

/**
 * Super Admin — verify the cancellation template AGAINST META. The registry identity is the question; Meta's answer is
 * the evidence (two reads: the list for the name, then the id read back). A definite answer is recorded — an approval
 * never enables (it keeps an ON switch only while the approval it replaces is still valid), anything else also switches
 * it OFF. If Meta cannot
 * be asked or does not answer, NOTHING is written: the previous state stands.
 */
export async function verifyCancellationWhatsAppTemplate(adminUid: string, reason: string):
  Promise<{ ok: true; decision: VerificationDecision; record: EventCancellationWhatsAppConfig; version: number } | WriteFailure> {
  const identity = cancellationTemplateIdentity()
  const current = await readCancellationWhatsAppPlatform()
  if (current.loadFailed) return { ok: false, status: 503, code: 'CONFIG_UNAVAILABLE', error: 'The current setting could not be read, so nothing was changed. Try again.' }
  let listed: Awaited<ReturnType<typeof listMetaTemplatesByName>>
  try { listed = await listMetaTemplatesByName(identity.templateName) } catch (err) {
    return { ok: false, status: 502, code: 'META_UNAVAILABLE', error: `Meta could not be checked, so nothing was changed: ${err instanceof Error ? err.message : 'unknown error'}` }
  }
  const matches = listed.filter(t => t.name === identity.templateName && t.language === identity.language)
  let byId: MetaTemplateNode | null = null
  if (matches.length === 1 && matches[0].id) {
    const r = await getMetaTemplate(matches[0].id)
    if (r.ok) byId = r.node
    else if (!r.notFound) return { ok: false, status: 502, code: 'META_UNAVAILABLE', error: `Meta could not confirm the template, so nothing was changed: ${r.error}` }
  }
  const decision = decideVerification(identity, listed, byId)
  // 5F.2 follow-up — re-verification NEVER turns sending on. The switch stays on only when it is on AND the approval it
  // replaces was still valid (fresh) right now — an unbroken approval is merely extended. If the evidence had lapsed
  // (stale, invalid, never verified), sending was already blocked, and a fresh verification switches it OFF: resuming
  // takes the separate, explicit Super Admin "enable" action.
  const keepEnabled = current.parsed.state === 'ok' && current.parsed.config.enabled && approvalProblem(current.parsed.config) === null
  const record: EventCancellationWhatsAppConfig = {
    enabled: decision.kind === 'approved' ? keepEnabled : false,
    templateName: identity.templateName, language: identity.language, version: identity.version,
    metaTemplateId: decision.metaTemplateId,
    approvalStatus: decision.kind === 'approved' ? 'approved' : decision.approvalStatus,
    metaStatusRaw: decision.metaStatusRaw.slice(0, 60),
    verifiedAt: new Date().toISOString(), verifiedBy: adminUid,
  }
  try {
    const result = await businessConfig.updateSection('communication', patchFor(record), {
      updatedBy: adminUid, reason, canEditPricing: true,
      stageInTransaction: (txn, info) => {
        const before = recordOf(info.before)
        stageAdminAudit(txn, {
          adminUid, actorRole: 'super_admin', action: 'platform.whatsapp_event_cancellation_verified', entityType: 'platform_settings',
          entityId: 'communication.whatsapp.eventCancellation', reason, changedFields: ['eventCancellation'],
          before: { eventCancellation: before.state === 'absent' ? null : before.config }, after: { eventCancellation: record },
          metadata: { configVersion: info.version, outcome: decision.kind, approvalStatus: record.approvalStatus, metaTemplateId: record.metaTemplateId, ...(decision.kind === 'not_approved' ? { detail: decision.detail } : {}) },
        })
      },
    })
    return { ok: true, decision, record, version: result.version }
  } catch (err) {
    console.error('[whatsapp/event-cancellation] verification not saved', err instanceof Error ? err.message : err)
    return { ok: false, status: 500, code: 'SAVE_FAILED', error: 'Could not save the verification. Nothing was changed.' }
  }
}

/**
 * Super Admin — the platform switch. ON requires a VALID approval bound to the current registry identity (checked
 * again inside the save transaction on the fresh stored state). OFF is always allowed. Never touches any event.
 */
export async function setCancellationWhatsAppEnabled(adminUid: string, enabled: boolean, reason: string):
  Promise<{ ok: true; record: EventCancellationWhatsAppConfig; version: number } | WriteFailure> {
  const current = await readCancellationWhatsAppPlatform()
  if (current.loadFailed) return { ok: false, status: 503, code: 'CONFIG_UNAVAILABLE', error: 'The current setting could not be read, so nothing was changed. Try again.' }
  const base = current.parsed.state === 'ok' ? current.parsed.config : { ...DEFAULT_EVENT_CANCELLATION_WHATSAPP }
  if (enabled) {
    if (current.parsed.state !== 'ok') return { ok: false, status: 409, code: 'APPROVAL_REQUIRED', error: 'Verify the cancellation template with Meta before switching this on.' }
    const problem = approvalProblem(current.parsed.config)
    if (problem) return { ok: false, status: 409, code: 'APPROVAL_REQUIRED', error: `The cancellation template has no valid Meta approval (${problem}). Verify it with Meta first.` }
  }
  if (current.parsed.state !== 'malformed' && base.enabled === enabled) return { ok: false, status: 400, code: 'NO_CHANGE', error: `Cancellation WhatsApp is already ${enabled ? 'on' : 'off'}.` }
  const record: EventCancellationWhatsAppConfig = { ...base, enabled }
  try {
    const result = await businessConfig.updateSection('communication', patchFor(record), {
      updatedBy: adminUid, reason, canEditPricing: true,
      stageInTransaction: (txn, info) => {
        // decided again on the FRESH stored state this save writes over (a concurrent re-verification may have revoked it)
        if (enabled && platformGateProblem(recordOf(info.after)) !== null) throw new Error('APPROVAL_REQUIRED: the approval is no longer valid')
        const before = recordOf(info.before)
        stageAdminAudit(txn, {
          adminUid, actorRole: 'super_admin', action: enabled ? 'platform.whatsapp_event_cancellation_enabled' : 'platform.whatsapp_event_cancellation_disabled',
          entityType: 'platform_settings', entityId: 'communication.whatsapp.eventCancellation', reason, changedFields: ['enabled'],
          before: { enabled: before.state === 'ok' ? before.config.enabled : false }, after: { enabled },
          metadata: { configVersion: info.version, metaTemplateId: record.metaTemplateId, approvalStatus: record.approvalStatus },
        })
      },
    })
    return { ok: true, record, version: result.version }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.startsWith('APPROVAL_REQUIRED')) return { ok: false, status: 409, code: 'APPROVAL_REQUIRED', error: 'The approval changed while saving. Verify the template again.' }
    console.error('[whatsapp/event-cancellation] switch not saved', msg)
    return { ok: false, status: 500, code: 'SAVE_FAILED', error: 'Could not save the change. Nothing was changed.' }
  }
}

// ═══ Staging (from the event cancellation pass) ═════════════════════════════════════════════════════════════════════

/**
 * Called once per pass run: decides — failing closed — whether this cancellation's WhatsApp may be staged at all, and
 * returns the per-registration stager. Platform OFF / unreadable, approval invalid, or the event's switch off ⇒ a stager
 * that stages nothing. The stager NEVER throws: a WhatsApp problem must not stop the pass (it protects money and stages
 * the mandatory email). Delivery re-checks every gate, so a message staged here still sends only if all still hold.
 */
export async function prepareCancellationWhatsAppStaging(slug: string, cancelledAtMs: number | null):
  Promise<(registrationId: string, reg: Rec | null) => Promise<string | null>> {
  const none = async () => null
  if (typeof cancelledAtMs !== 'number' || !Number.isFinite(cancelledAtMs)) return none
  try {
    if (await cancellationWhatsAppPlatformProblem()) return none
    const ev = await adminDb.collection('events').doc(slug).get()
    if (!ev.exists || eventGateProblem(ev.get('pricing'))) return none
  } catch (err) {
    console.error('[whatsapp/event-cancellation] staging gate unreadable — nothing staged:', err instanceof Error ? err.message : err)
    return none
  }
  return async (registrationId, reg) => {
    try {
      if (cancellationWhatsAppSkip(reg, slug)) return null
      const id = eventCancelledWhatsAppOutboxId(slug, cancelledAtMs, registrationId)
      const audience: AttendeeAudience = { kind: 'attendee', notification: 'event_cancelled_whatsapp', registrationId, eventSlug: slug, cancelledAtMs }
      return (await createAttendeeNotification(id, audience)) === 'created' ? id : null
    } catch (err) {
      console.error('[whatsapp/event-cancellation] not staged for one registration:', err instanceof Error ? err.message : err)
      return null
    }
  }
}

// ═══ Acceptance (the send and the status-webhook recovery share it) ═════════════════════════════════════════════════

export async function acceptEventCancellationMessage(a: {
  registrationId: string; organizerUid: string; eventSlug: string; eventName: string; cancelledAtMs: number
  attendeeName: string; email: string; phone: string; wamid: string; source: 'send' | 'webhook'; draftId: string | null
}) {
  const unitKey = eventCancelledWhatsAppUnitKey(a.eventSlug, a.cancelledAtMs, a.registrationId)
  return withPersistRetry(() => recordMessageAcceptance({
    organizerUid: a.organizerUid, eventSlug: a.eventSlug, eventName: a.eventName, wamid: a.wamid, templateKey: TEMPLATE_KEY,
    // legacy price 0 ⇒ only a prepaid unit can ever fund it (an acceptance with no usable hold is recorded unbilled)
    funding: { draftId: a.draftId, unitKey, holdLedgerId: eventCancelledWhatsAppHoldLedgerId(a.eventSlug, a.cancelledAtMs, a.registrationId), legacyPricePaise: 0 },
    ledgerReferenceId: a.registrationId,
    ledgerDescription: `Event cancellation WhatsApp — ${a.eventName}`,
    ledgerMetadata: { registrationId: a.registrationId, cancelledAtMs: a.cancelledAtMs },
    log: {
      organizerUid: a.organizerUid, eventId: a.eventSlug, eventSlug: a.eventSlug, eventName: a.eventName, templateKey: TEMPLATE_KEY,
      recipientEmail: a.email, recipientName: a.attendeeName, subject: `WhatsApp: Cancelled — ${a.eventName}`,
      status: 'sent', provider: 'meta', channel: 'whatsapp', recipientPhone: a.phone, registrationId: a.registrationId,
    },
    pendingLogId: unknownLogId(unitKey),
    source: a.source,
  }))
}

// ═══ Delivery (the attendee outbox calls this, under its lease) ═════════════════════════════════════════════════════

/**
 * One cancellation WhatsApp. Outcomes map onto the outbox's existing semantics:
 *   skip     — a gate is off / the recipient is not eligible / no capacity → 'skipped' (terminal, visible)
 *   failed   — STOP or configuration could not be READ, or Meta definitively refused (hold released) → backoff, retry
 *              (every retry re-runs EVERY gate), then 'failed'
 *   unknown  — Meta gave no definite answer (hold KEPT; the webhook settles it) → 'unconfirmed', never resent
 *   sent     — accepted (one acceptance record against the hold)
 */
export async function deliverEventCancelledWhatsApp(a: Extract<AttendeeAudience, { notification: 'event_cancelled_whatsapp' }>): Promise<AttendeeEmailOutcome> {
  const [regSnap, evSnap] = await Promise.all([
    adminDb.collection('registrations').doc(a.registrationId).get(),
    adminDb.collection('events').doc(a.eventSlug).get(),
  ])
  const reg = regSnap.exists ? regSnap.data() as Rec : null
  const skip = cancellationWhatsAppSkip(reg, a.eventSlug)
  if (skip || !reg) return { kind: 'skip', reason: skip ?? 'registration_missing' }
  // still THIS cancellation
  if (!evSnap.exists || evSnap.get('lifecycleStatus') !== 'cancelled' || ms(evSnap.get('cancelledAt')) !== a.cancelledAtMs) return { kind: 'skip', reason: 'event_not_cancelled' }
  // every gate, NOW (RD-E360-P5 — a Super Admin's restriction first)
  try { if (await isServiceRestricted(a.eventSlug, 'whatsapp')) return { kind: 'skip', reason: restrictedSkipReason('whatsapp') } }
  catch { return { kind: 'failed', error: 'event controls could not be read' } }
  const eventProblem = eventGateProblem(evSnap.get('pricing'))
  if (eventProblem) return { kind: 'skip', reason: eventProblem }
  const platform = await readCancellationWhatsAppPlatform()
  if (platform.loadFailed) return { kind: 'failed', error: 'platform configuration unreadable' }
  const platformProblem = platformGateProblem(platform.parsed)
  if (platformProblem) return { kind: 'skip', reason: platformProblem }
  const comm = await getCommunicationConfig()
  if (!comm.whatsapp.enabled) return { kind: 'skip', reason: 'whatsapp_disabled' }
  const provider = await getMetaProvider()
  if (!provider) return { kind: 'skip', reason: 'whatsapp_not_configured' }

  const attendee = (reg.attendee ?? {}) as Rec
  const phoneCheck = validatePhoneNumber(str(attendee.phone).trim())
  if (!phoneCheck.valid || !phoneCheck.normalizedPhone) return { kind: 'skip', reason: 'invalid_phone' }
  const phone = phoneCheck.normalizedPhone as string
  const organizerUid = str(reg.organizerUid) || str(evSnap.get('uid'))
  const info = ((evSnap.get('eventDetails') as Rec | undefined)?.info ?? {}) as Rec
  const eventName = str(reg.eventName) || str(info.name) || 'your event'
  const attendeeName = str(attendee.name) || 'there'
  const email = str(attendee.email)
  const unitKey = eventCancelledWhatsAppUnitKey(a.eventSlug, a.cancelledAtMs, a.registrationId)
  const subject = `WhatsApp: Cancelled — ${eventName}`
  const logRow = (status: 'skipped' | 'failed', error: string, id?: string) => writeEmailLog({
    organizerUid, eventId: a.eventSlug, eventSlug: a.eventSlug, eventName, templateKey: TEMPLATE_KEY, recipientEmail: email,
    recipientName: attendeeName, subject, status, provider: 'meta', channel: 'whatsapp', recipientPhone: phone, costPaise: 0,
    error, registrationId: a.registrationId,
  }, id ? { id } : undefined)

  // STOP — read fresh BEFORE any funding. A read failure is NOT "not opted out": fail closed and retry later.
  let optedOut: boolean
  try { optedOut = await isWhatsAppNumberOptedOut(phone) } catch { return { kind: 'failed', error: 'STOP status could not be read' } }
  if (optedOut) { await logRow('skipped', WHATSAPP_OPTED_OUT_REASON, `waoptout_${unitKey}`); return { kind: 'skip', reason: 'opted_out' } }

  const resolved = resolveWhatsAppTemplate(NotificationType.EVENT_CANCELLED, phone, { attendeeName, eventName })
  if (!resolved.ok) return { kind: 'skip', reason: 'template_unresolvable' }
  // the template that would go out must be EXACTLY the one Meta approved
  const identity = cancellationTemplateIdentity()
  if (resolved.message.templateName !== identity.templateName || resolved.message.languageCode !== identity.language) return { kind: 'skip', reason: 'template_identity_changed' }

  // Funding — the event's prepaid units only (legacy price 0). Owner-checked ledger key.
  const draftId = await draftIdForEventSlug(a.eventSlug)
  const fundingKey = { organizerUid, draftId, unitKey, holdLedgerId: eventCancelledWhatsAppHoldLedgerId(a.eventSlug, a.cancelledAtMs, a.registrationId) }
  const funding = await reserveWhatsAppFunding({
    ...fundingKey, legacyPricePaise: 0, source: 'event_cancelled',
    ledger: { referenceId: a.registrationId, description: `Event cancellation WhatsApp — ${eventName}`, eventSlug: a.eventSlug, metadata: { registrationId: a.registrationId, cancelledAtMs: a.cancelledAtMs } },
  })
  if (!funding.ok) {
    // an existing hold for this exact message: an earlier attempt's outcome is not known here — never send again
    if (funding.reason === 'already_held') return { kind: 'unknown' }
    // 5F.2 follow-up — ONE deterministic row per message (`wacap_<unitKey>`): it is what the organizer's manual retry
    // claims once capacity has been added (retryEventCancelledWhatsApp). Nothing was reserved; nothing retries it alone.
    await logRow('skipped', WHATSAPP_CAPACITY_REQUIRED, capacityLogId(unitKey))
    return { kind: 'skip', reason: CAPACITY_SKIP_REASON }
  }
  const giveBack = () => releaseWhatsAppFunding(fundingKey).catch(err => { console.error('[whatsapp/event-cancellation] hold release failed', err instanceof Error ? err.message : err); return false })

  // The event's switches as they are NOW: turned off since the check above ⇒ the hold goes back, nothing is sent.
  let eventProblemNow: string | null
  try { eventProblemNow = eventGateProblem((await freshEventForPreferences(a.eventSlug))?.pricing) } catch { await giveBack(); return { kind: 'failed', error: 'event settings could not be read' } }
  if (eventProblemNow) { await giveBack(); return { kind: 'skip', reason: eventProblemNow } }

  let restrictedNow: boolean
  try { restrictedNow = await isServiceRestricted(a.eventSlug, 'whatsapp') } catch { await giveBack(); return { kind: 'failed', error: 'event controls could not be read' } }
  if (restrictedNow) { await giveBack(); return { kind: 'skip', reason: restrictedSkipReason('whatsapp') } }

  // STOP — again, IMMEDIATELY before the provider call. Opted out or unreadable ⇒ the hold goes back, nothing is sent.
  let optedOutNow: boolean
  try { optedOutNow = await isWhatsAppNumberOptedOut(phone) } catch { await giveBack(); return { kind: 'failed', error: 'STOP status could not be read' } }
  if (optedOutNow) { await giveBack(); await logRow('skipped', WHATSAPP_OPTED_OUT_REASON, `waoptout_${unitKey}`); return { kind: 'skip', reason: 'opted_out' } }

  const result = await provider.sendTemplate({ ...resolved.message, callbackData: callbackDataFor({ kind: 'event_cancel', registrationId: a.registrationId, cancelledAtMs: a.cancelledAtMs }) })
    .catch((err: unknown) => ({ success: false as const, error: err instanceof Error ? err.message : 'transport failure', httpStatus: undefined, code: undefined, providerMessage: undefined, messageId: undefined }))

  if (!result.success || !result.messageId) {
    const uncertain = result.success === true || isWhatsAppDeliveryUncertain(result)
    if (uncertain) {
      // no definite answer: KEEP the hold (Meta's status webhook settles against it) and record it once — never resent
      await adminDb.collection('emailLogs').doc(unknownLogId(unitKey)).set({
        organizerUid, eventId: a.eventSlug, eventSlug: a.eventSlug, eventName, templateKey: TEMPLATE_KEY, recipientEmail: email,
        recipientName: attendeeName, subject, status: 'failed', provider: 'meta', channel: 'whatsapp', recipientPhone: phone, costPaise: 0,
        error: result.success ? 'Delivery status unknown — Meta accepted the message but returned no message id' : describeUncertainWhatsAppOutcome(result),
        deliveryUnknown: true, registrationId: a.registrationId, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true }).catch(err => console.error('[whatsapp/event-cancellation] unknown-outcome log write failed', err instanceof Error ? err.message : err))
      return { kind: 'unknown' }
    }
    // a DEFINITE refusal (4xx): nothing was sent — the hold goes back; the outbox retries (all gates again) with backoff
    await giveBack()
    await logRow('failed', (result.error ?? 'WhatsApp send failed').slice(0, 300))
    return { kind: 'failed', error: `WhatsApp refused the message (HTTP ${result.httpStatus ?? '-'})` }
  }

  try {
    await acceptEventCancellationMessage({
      registrationId: a.registrationId, organizerUid, eventSlug: a.eventSlug, eventName, cancelledAtMs: a.cancelledAtMs,
      attendeeName, email, phone, wamid: result.messageId, source: 'send', draftId,
    })
  } catch (err) {
    console.error('[whatsapp/event-cancellation] acceptance not persisted — the status webhook will recover it:', err instanceof Error ? err.message : err)
  }
  return { kind: 'sent' }
}

/** Status-webhook recovery for a `rd1:evc:` callback (lib/whatsapp/acceptanceRecovery). Billing facts re-read server-side. */
export async function recoverEventCancellationAcceptance(ref: { registrationId: string; cancelledAtMs: number }, wamid: string): Promise<'missing' | 'already' | 'recovered'> {
  const regSnap = await adminDb.collection('registrations').doc(ref.registrationId).get()
  if (!regSnap.exists) return 'missing'
  const reg = regSnap.data() as Rec
  const organizerUid = str(reg.organizerUid), eventSlug = str(reg.eventSlug)
  if (!organizerUid || !eventSlug) return 'missing'
  const ev = await adminDb.collection('events').doc(eventSlug).get().catch(() => null)
  const info = ((ev?.exists ? (ev.get('eventDetails') as Rec | undefined) : undefined)?.info ?? {}) as Rec
  const attendee = (reg.attendee ?? {}) as Rec
  const phone = str(attendee.phone)
  const r = await acceptEventCancellationMessage({
    registrationId: ref.registrationId, organizerUid, eventSlug, eventName: str(reg.eventName) || str(info.name) || eventSlug,
    cancelledAtMs: ref.cancelledAtMs, attendeeName: str(attendee.name), email: str(attendee.email),
    phone: (validatePhoneNumber(phone).normalizedPhone as string | undefined) ?? phone, wamid, source: 'webhook',
    draftId: await draftIdForEventSlug(eventSlug),
  })
  return r.already ? 'already' : 'recovered'
}

// ═══ 5F.2 follow-up · manual retry after prepaid capacity was added ═════════════════════════════════════════════════
//
// A message that found no capacity settles 'skipped' (whatsapp_capacity_required): terminal, so nothing retries it on
// its own and nothing is reserved while capacity is short. Once the organizer has added capacity they may retry it from
// the WhatsApp log (POST /api/organizer/whatsapp-logs/[logId]/retry — workspace-authorized, the row claimed atomically).
// This REOPENS THE SAME outbox message — never a new one — under the same rules as EMAIL-REL-1's confirmation re-arm:
//   • only a message skipped for capacity, of the event's CURRENT cancellation, for this registration;
//   • never one that was delivered, is 'unconfirmed' (no definite answer — it may have arrived) or is being sent;
// and then delivers it through the ordinary path, which re-checks EVERY gate (platform switch, approval + its 24 h
// freshness, template identity, event switches, recipient eligibility, STOP twice) and reserves the prepaid unit under
// the message's own unit key — once (an existing hold for it ⇒ 'unknown', never a second send or charge).

export type CancellationWhatsAppRetry =
  | { kind: 'sent' }
  /** still no capacity: skipped again, nothing reserved; the same row is retryable again later */
  | { kind: 'still_no_capacity' }
  /** a gate / STOP / eligibility now blocks it: skipped (terminal) */
  | { kind: 'not_sent'; reason: string }
  /** a definite refusal or an unreadable configuration: the outbox retries it with backoff (all gates again) */
  | { kind: 'queued'; reason: string }
  /** no definite answer from Meta: kept, never resent */
  | { kind: 'unconfirmed' }
  | { kind: 'refused'; reason: 'event_not_cancelled' | 'not_found' | 'already_delivered' | 'not_resendable' | 'in_progress' | 'not_capacity_skipped' }

export async function retryEventCancelledWhatsApp(a: { registrationId: string; eventSlug: string; organizerUid: string; by: string }, now = Date.now()): Promise<CancellationWhatsAppRetry> {
  const ev = await adminDb.collection('events').doc(a.eventSlug).get()
  const at = ms(ev.get('cancelledAt'))
  if (!ev.exists || ev.get('lifecycleStatus') !== 'cancelled' || str(ev.get('uid')) !== a.organizerUid || at === null) return { kind: 'refused', reason: 'event_not_cancelled' }
  const id = eventCancelledWhatsAppOutboxId(a.eventSlug, at, a.registrationId)
  const ref = adminDb.collection('notificationOutbox').doc(id)
  const armed = await adminDb.runTransaction(async tx => {
    const s = await tx.get(ref)
    if (!s.exists) return 'not_found' as const
    const d = s.data() as Rec
    const aud = (d.audience ?? {}) as Rec
    if (aud.notification !== 'event_cancelled_whatsapp' || aud.registrationId !== a.registrationId || aud.eventSlug !== a.eventSlug || aud.cancelledAtMs !== at) return 'not_found' as const
    const delivered = (d.delivered ?? {}) as Record<string, unknown>, skipped = (d.skipped ?? {}) as Record<string, unknown>
    if (d.status === 'sent' || delivered[ATTENDEE_RECIPIENT_KEY] === true) return 'already_delivered' as const
    if (d.status === 'unconfirmed' || skipped[ATTENDEE_RECIPIENT_KEY] === 'unconfirmed' || skipped[ATTENDEE_RECIPIENT_KEY] === 'suppressed') return 'not_resendable' as const
    const lease = d.leaseUntil as { toMillis?: () => number } | undefined
    if (d.status === 'sending' && typeof lease?.toMillis === 'function' && lease.toMillis() > now) return 'in_progress' as const
    if (d.status !== 'skipped' || d.skipReason !== CAPACITY_SKIP_REASON) return 'not_capacity_skipped' as const
    tx.update(ref, {
      status: 'pending', nextAttemptAt: Timestamp.fromMillis(now),
      [`skipped.${ATTENDEE_RECIPIENT_KEY}`]: FieldValue.delete(), skipReason: FieldValue.delete(),
      manualRetries: FieldValue.arrayUnion({ at: Timestamp.fromMillis(now), by: a.by || 'unknown', previousStatus: 'skipped', previousReason: CAPACITY_SKIP_REASON }),
    })
    return 'armed' as const
  })
  if (armed !== 'armed') return { kind: 'refused', reason: armed }
  const { deliverOutboxMessage } = await import('@/lib/notifications/outbox')
  const outcome = await deliverOutboxMessage(id)
  if (outcome === 'sent') return { kind: 'sent' }
  if (outcome === 'unconfirmed') return { kind: 'unconfirmed' }
  const after = ((await ref.get()).data() ?? {}) as Rec
  if (outcome === 'skipped') return after.skipReason === CAPACITY_SKIP_REASON ? { kind: 'still_no_capacity' } : { kind: 'not_sent', reason: str(after.skipReason) || 'not_applicable' }
  return { kind: 'queued', reason: str(after.lastError) || outcome }
}
