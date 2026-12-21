// WhatsApp event ticket QR for a TEAM — server-only. One message per attendee, each with that person's OWN entry QR.
//
// A booking on the member model (lib/registrations/teamMembers) holds one ticket code per person. The team lead is
// member 1 and carries the booking's own code, so the registration WhatsApp already delivers the lead's QR; this module
// delivers members 2…N. A team booking WITHOUT member records has a single QR for the whole team: there is nothing
// per person to send, and only the lead is messaged.
//
// Reuses, never parallels (the shape of ./eventCancellation):
//   • outbox      — one create-once message per member (`member_wa_ticket_{memberId}`): lease, backoff, attempt cap
//   • funding     — one prepaid unit per member, held under that member's own key before the send
//   • acceptance  — recordMessageAcceptance (one charge / usage / log row per wamid) + the status-webhook recovery
//   • STOP        — read fresh before the hold and again immediately before the send
//
// Both locks of the QR ticket feature apply (whatsappTicketQr.isWhatsAppTicketQrEnabled), at staging and at delivery.
// There is no text fallback here: no member has ever been sent a text confirmation, so a failure is retried instead.
//
// RECIPIENT (owner decision 2026-12-17: every attendee must receive their own QR). A member's number is the one typed
// in at registration; nothing proves who owns it, which is why the general rule (memberContact) is never to message
// members. This ticket is the one exception. Without a usable number of their own, the member's QR goes to the
// booking's contact, who already holds every ticket of the team. STOP is never worked around that way.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { getCommunicationConfig } from '@/lib/communications/resolveCommunicationConfig'
import { WHATSAPP_CAPACITY_REQUIRED } from '@/lib/communications/capacity'
import { validatePhoneNumber } from '@/lib/communication/phone'
import { draftIdForEventSlug } from '@/lib/licensing/serviceAllowanceLedger'
import { writeEmailLog } from '@/lib/email-logs/write'
import { getMetaProvider } from '@/lib/whatsapp'
import { MEMBER_MODEL_V2, REGISTRATION_MEMBERS_COLLECTION, type RegistrationMemberDoc } from '@/lib/registrations/teamMembers'
import { loadMemberTicket } from '@/lib/tickets/memberTickets'
import { whatsappConfirmationSkipReason, type NoticeRegistration } from '@/lib/registrations/confirmationEligibility'
import { isWhatsAppTicketQrEnabled, prepareTicketImageMessage } from '@/lib/registrations/whatsappTicketQr'
import { createAttendeeNotification, deliverAttendeeNow, memberWhatsAppTicketOutboxId } from '@/lib/notifications/attendeeOutbox'
import type { AttendeeEmailOutcome } from '@/lib/registrations/sendConfirmationEmail'
import type { RegistrationDocument } from '@/lib/registrations/types'
import type { WhatsAppTemplateMessage } from './types'
import { reserveWhatsAppFunding, releaseWhatsAppFunding } from './funding'
import { callbackDataFor, recordMessageAcceptance, unknownLogId, withPersistRetry, type MessageAcceptanceResult } from './acceptance'
import { describeUncertainWhatsAppOutcome, isWhatsAppDeliveryUncertain } from './failureReason'
import { isWhatsAppNumberOptedOut, WHATSAPP_OPTED_OUT_REASON } from './broadcastConsent'
import { isWhatsAppCategoryOff, preferenceSkipLogId, WHATSAPP_PREFERENCE_SKIP_REASON } from './notificationPreferences'
import { isServiceRestricted } from '@/lib/events/serviceRestrictionGate'
import { SERVICE_RESTRICTED_MESSAGE, restrictedSkipReason } from '@/lib/events/serviceRestrictions'
import { freshEventForPreferences } from './notificationPreferenceGate'

const TEMPLATE_KEY = 'event_ticket_qr' as const

/** Messages to one team sent at the same time. */
const CONCURRENCY = 4
/** Members not started within this long of the confirmation stay queued for the outbox cron. */
export const MEMBER_QR_INLINE_BUDGET_MS = 20_000

/** One unit per member, ever: a member has one ticket. */
export const memberTicketUnitKey      = (memberId: string) => `wa_mem_${memberId}`
export const memberTicketHoldLedgerId = (memberId: string) => `whatsapp_member_${memberId}`

type Via = 'member' | 'lead'

/** PURE — where this member's ticket goes: their own number, else the booking's contact. */
export function memberTicketRecipient(member: Pick<RegistrationMemberDoc, 'phoneNormalized'>, bookingPhone: string | undefined): { to: string; via: Via } | null {
  const own = validatePhoneNumber(member.phoneNormalized ?? '')
  if (own.valid && own.normalizedPhone) return { to: own.normalizedPhone, via: 'member' }
  const lead = validatePhoneNumber(bookingPhone ?? '')
  return lead.valid && lead.normalizedPhone ? { to: lead.normalizedPhone, via: 'lead' } : null
}

// ─── Staging ─────────────────────────────────────────────────────────────────────

/**
 * Queue one message per member 2…N, on the booking's FIRST confirmation only: a booking whose WhatsApp was already
 * attempted is never swept up later (a payment-webhook replay after the feature is turned on must not message old
 * teams). Create-once ids make a repeat harmless. Returns the ids to deliver; never throws.
 */
export async function stageTeamMemberTicketQrs(registrationId: string): Promise<string[]> {
  try {
    if (!await isWhatsAppTicketQrEnabled()) return []
    const reg = (await adminDb.collection('registrations').doc(registrationId).get()).data() as
      (RegistrationDocument & { memberModel?: string; memberIds?: unknown }) | undefined
    if (!reg || reg.memberModel !== MEMBER_MODEL_V2 || !Array.isArray(reg.memberIds) || reg.whatsappStatus) return []
    if (whatsappConfirmationSkipReason(reg as unknown as NoticeRegistration)) return []
    if (await memberTicketEventBlock(reg.eventSlug)) return []
    // memberIds[0] is the lead: the registration message carries that QR.
    const members = (reg.memberIds as unknown[]).slice(1).filter((id): id is string => typeof id === 'string' && id !== '')
    return await Promise.all(members.map(id => stageOne(registrationId, id)))
  } catch (err) {
    console.error(`[whatsapp-qr] team tickets not queued for ${registrationId}:`, err)
    return []
  }
}

/** The person who takes a cancelled member's place gets their own QR too. Never throws. */
export async function sendReplacementMemberTicketQr(memberId: string): Promise<void> {
  try {
    if (!await isWhatsAppTicketQrEnabled()) return
    const m = (await adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(memberId).get()).data() as RegistrationMemberDoc | undefined
    if (!m || await memberTicketEventBlock(m.eventSlug)) return
    await deliverAttendeeNow(await stageOne(m.registrationId, memberId))
  } catch (err) {
    console.error(`[whatsapp-qr] replacement ticket not queued for ${memberId}:`, err)
  }
}

async function stageOne(registrationId: string, memberId: string): Promise<string> {
  const id = memberWhatsAppTicketOutboxId(memberId)
  await createAttendeeNotification(id, { kind: 'attendee', notification: 'member_ticket_whatsapp', registrationId, memberId })
  return id
}

/** The event's main WhatsApp switch, then the organizer's "team member QR tickets" preference; null when both allow it. */
async function memberTicketEventBlock(eventSlug: string): Promise<'admin_restricted' | 'event_whatsapp_disabled' | 'organizer_disabled' | null> {
  const [ev, restricted] = await Promise.all([freshEventForPreferences(eventSlug), isServiceRestricted(eventSlug, 'whatsapp')])
  if (restricted) return 'admin_restricted'   // RD-E360-P5 — a Super Admin restricted WhatsApp for this event
  if ((ev?.pricing as { whatsappEnabled?: unknown } | undefined)?.whatsappEnabled !== true) return 'event_whatsapp_disabled'
  return isWhatsAppCategoryOff(ev, 'teamMemberQr') ? 'organizer_disabled' : null
}

/** Deliver what was queued, a few at a time, starting none after the deadline (the outbox cron sends the rest). */
export async function deliverTeamMemberTicketQrs(outboxIds: string[], deadlineMs: number): Promise<void> {
  const queue = [...outboxIds]
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length && Date.now() < deadlineMs) await deliverAttendeeNow(queue.shift() as string)
  }))
}

// ─── Delivery (called by the attendee outbox, under its lease) ─────────────────────

/**
 * Outcomes map onto the outbox's semantics:
 *   skip    — not eligible, or nobody to send to (terminal)
 *   failed  — nothing was sent: tried again later with every check repeated. Includes "no WhatsApp messages left", so
 *             messages the organizer buys within the retry window are used
 *   unknown — Meta gave no definite answer: the unit stays held and the message is never re-sent
 *   sent    — accepted (one acceptance record against the hold)
 */
export async function deliverMemberTicketQr(a: { registrationId: string; memberId: string }): Promise<AttendeeEmailOutcome> {
  const eligible = await loadEligible(a)
  if (!eligible.ok) return { kind: 'skip', reason: eligible.reason }
  const { member, reg } = eligible
  const { organizerUid, eventSlug, eventName } = reg

  const comm = await getCommunicationConfig()
  if (!comm.whatsapp.enabled) return { kind: 'skip', reason: 'whatsapp_disabled' }
  const eventBlock = await memberTicketEventBlock(eventSlug)
  if (eventBlock === 'event_whatsapp_disabled') return { kind: 'skip', reason: eventBlock }
  const provider = await getMetaProvider()
  if (!provider) return { kind: 'skip', reason: 'whatsapp_not_configured' }

  const unitKey   = memberTicketUnitKey(a.memberId)
  const recipient = memberTicketRecipient(member, reg.attendee.phone)
  // One log row per member and outcome: a retried delivery rewrites its row instead of adding another.
  const record = async (
    status: 'failed' | 'unknown' | 'skipped', error: string, logId: string, providerResponse?: string,
  ) => {
    await writeEmailLog({
      ...logBase(a, { organizerUid, eventSlug, eventName, member, phone: recipient?.to ?? '' }),
      status: status === 'skipped' ? 'skipped' : 'failed', costPaise: 0, error, providerResponse,
      ...(status === 'unknown' ? { deliveryUnknown: true } : {}),
    }, { id: logId })
    await recordOnMember(a.memberId, { status, reason: error, ...(recipient ? { via: recipient.via } : {}) })
  }

  // Terminal, like STOP: turning the preference back on later does not send this one.
  const turnedOff = async (): Promise<AttendeeEmailOutcome> => {
    await record('skipped', WHATSAPP_PREFERENCE_SKIP_REASON, preferenceSkipLogId(unitKey))
    return { kind: 'skip', reason: 'organizer_disabled' }
  }
  const restricted = async (): Promise<AttendeeEmailOutcome> => {
    await record('skipped', SERVICE_RESTRICTED_MESSAGE.whatsapp, preferenceSkipLogId(unitKey))
    return { kind: 'skip', reason: restrictedSkipReason('whatsapp') }
  }
  if (eventBlock === 'admin_restricted') return restricted()
  if (eventBlock) return turnedOff()
  if (!recipient) {
    await record('skipped', 'No usable phone number for this team member or the booking', `waskip_${unitKey}`)
    return { kind: 'skip', reason: 'no_phone' }
  }
  const stopped = async (): Promise<AttendeeEmailOutcome> => {
    await record('skipped', WHATSAPP_OPTED_OUT_REASON, `waoptout_${unitKey}`)
    return { kind: 'skip', reason: 'opted_out' }
  }
  if (await isWhatsAppNumberOptedOut(recipient.to)) return stopped()   // unreadable ⇒ throws ⇒ the outbox retries

  const draftId = await draftIdForEventSlug(eventSlug)
  const fundingKey = { organizerUid, draftId, unitKey, holdLedgerId: memberTicketHoldLedgerId(a.memberId) }
  const funding = await reserveWhatsAppFunding({
    ...fundingKey, legacyPricePaise: comm.whatsapp.pricePaise, source: TEMPLATE_KEY,
    ledger: {
      referenceId: a.registrationId, description: `WhatsApp event ticket — ${eventName}`, eventSlug,
      metadata: { eventId: eventSlug, registrationId: a.registrationId, memberId: a.memberId },
    },
  })
  if (!funding.ok) {
    // This member's unit is already taken by an attempt whose outcome is not known here: never send again.
    if (funding.reason === 'already_held') return { kind: 'unknown' }
    await record('skipped', WHATSAPP_CAPACITY_REQUIRED, `wacap_${unitKey}`)
    return { kind: 'failed', error: WHATSAPP_CAPACITY_REQUIRED }
  }
  const giveBack = () => releaseWhatsAppFunding(fundingKey).catch(err => { console.error('[whatsapp-qr] hold release failed', err); return false })

  let message: WhatsAppTemplateMessage
  try {
    const prepared = await prepareTicketImageMessage({
      provider, to: recipient.to, attendeeName: member.name, eventName, ref: a.memberId,
      ticket: {
        ticketCode: member.ticketCode, qrValue: member.qrValue,
        holder: { name: member.name, position: `Member ${member.memberIndex} of ${member.teamSize}` },
      },
      booking: { eventSlug, passName: reg.passName ?? '' },
    })
    if (prepared.format !== 'qr') {
      await giveBack()
      await record('failed', prepared.reason, `wafail_${unitKey}`)
      return { kind: 'failed', error: prepared.reason }
    }
    message = prepared.message
    // Preparing the image takes seconds: read the ticket and STOP again immediately before the send.
    const now = await loadEligible(a)
    if (!now.ok || now.member.ticketCode !== member.ticketCode) {
      await giveBack()
      return { kind: 'skip', reason: now.ok ? 'ticket_changed' : now.reason }
    }
    if (isWhatsAppCategoryOff(await freshEventForPreferences(eventSlug), 'teamMemberQr')) { await giveBack(); return turnedOff() }
    if (await isServiceRestricted(eventSlug, 'whatsapp')) { await giveBack(); return restricted() }
    if (await isWhatsAppNumberOptedOut(recipient.to)) { await giveBack(); return stopped() }
  } catch (err) {
    await giveBack()
    throw err
  }

  // From here the message may exist: only a DEFINITE refusal hands the unit back.
  const result = await provider.sendTemplate({ ...message, callbackData: callbackDataFor({ kind: 'member_ticket', registrationId: a.registrationId, memberId: a.memberId }) })
    .catch((err: unknown) => ({ success: false as const, error: err instanceof Error ? err.message : 'transport failure', httpStatus: undefined, code: undefined, providerMessage: undefined, messageId: undefined }))
  console.info(
    `[wa-obs][EVENT_TICKET_QR] memberId=${a.memberId}` +
    ` · result=${result.success ? 'sent' : isWhatsAppDeliveryUncertain(result) ? 'unknown' : 'failed'} · httpStatus=${result.httpStatus ?? 'none'}`,
  )

  if (!result.success || !result.messageId) {
    if (result.success || isWhatsAppDeliveryUncertain(result)) {
      await record('unknown',
        result.success ? 'Delivery status unknown — Meta accepted the message but returned no message id' : describeUncertainWhatsAppOutcome(result),
        unknownLogId(unitKey), diagnostics(result))
      return { kind: 'unknown' }
    }
    await giveBack()
    await record('failed', result.error ?? 'WhatsApp send failed', `wafail_${unitKey}`, diagnostics(result))
    return { kind: 'failed', error: `WhatsApp refused the message (HTTP ${result.httpStatus ?? '-'})` }
  }

  try {
    await accept(a, { organizerUid, eventSlug, eventName, member, phone: recipient.to, via: recipient.via, wamid: result.messageId, draftId, source: 'send' })
  } catch (err) {
    console.error(`[whatsapp-qr] acceptance not persisted for ${a.memberId} — the status webhook will recover it:`, err)
  }
  return { kind: 'sent' }
}

const diagnostics = (r: { success: boolean; httpStatus?: number; code?: number; providerMessage?: string; error?: string }) =>
  r.success ? 'HTTP 200 · no message id' : `HTTP ${r.httpStatus ?? '-'} · code ${r.code ?? '-'} · ${r.providerMessage ?? r.error ?? 'unknown'}`

/** The ticket must exist, still admit someone, and belong to a person who is still expected. */
async function loadEligible(a: { registrationId: string; memberId: string }) {
  if (!await isWhatsAppTicketQrEnabled()) return { ok: false as const, reason: 'qr_ticket_disabled' }
  const t = await loadMemberTicket(a.registrationId, a.memberId)
  if (!t.ok) return { ok: false as const, reason: t.reason === 'disabled' ? 'team_members_disabled' : 'member_missing' }
  const notConfirmed = whatsappConfirmationSkipReason(t.reg as unknown as NoticeRegistration)
  if (notConfirmed) return { ok: false as const, reason: notConfirmed }
  if (!t.view.validity.valid) return { ok: false as const, reason: `ticket_${t.view.validity.pdfStatus}` }
  if ((t.member.checkin as { state?: string } | undefined)?.state === 'checked_in') return { ok: false as const, reason: 'already_checked_in' }
  return { ok: true as const, member: t.member, reg: t.reg }
}

// ─── Acceptance (the send, and Meta's status webhook) ──────────────────────────────

interface AcceptArgs {
  organizerUid: string; eventSlug: string; eventName: string; member: RegistrationMemberDoc
  phone: string; via: Via; wamid: string; draftId: string | null; source: 'send' | 'webhook'
}

const logBase = (a: { registrationId: string }, x: Pick<AcceptArgs, 'organizerUid' | 'eventSlug' | 'eventName' | 'member' | 'phone'>) => ({
  organizerUid: x.organizerUid, eventId: x.eventSlug, eventSlug: x.eventSlug, eventName: x.eventName, templateKey: TEMPLATE_KEY,
  recipientEmail: '', recipientName: x.member.name, subject: `WhatsApp: Event ticket — ${x.eventName}`,
  provider: 'meta', channel: 'whatsapp' as const, recipientPhone: x.phone, registrationId: a.registrationId,
})

async function accept(a: { registrationId: string; memberId: string }, x: AcceptArgs): Promise<MessageAcceptanceResult> {
  const comm = await getCommunicationConfig()
  const unitKey = memberTicketUnitKey(a.memberId)
  const r = await withPersistRetry(() => recordMessageAcceptance({
    organizerUid: x.organizerUid, eventSlug: x.eventSlug, eventName: x.eventName, wamid: x.wamid, templateKey: TEMPLATE_KEY,
    funding: { draftId: x.draftId, unitKey, holdLedgerId: memberTicketHoldLedgerId(a.memberId), legacyPricePaise: comm.whatsapp.pricePaise },
    ledgerReferenceId: a.registrationId, ledgerDescription: `WhatsApp event ticket — ${x.eventName}`,
    ledgerMetadata: { eventId: x.eventSlug, registrationId: a.registrationId, memberId: a.memberId },
    log: { ...logBase(a, x), status: 'sent' },
    pendingLogId: unknownLogId(unitKey),
    source: x.source,
  }))
  await recordOnMember(a.memberId, { status: 'sent', via: x.via, messageId: x.wamid })
  return r
}

/** Status-webhook recovery for an `rd1:mem:` callback: every fact is re-read here, none taken from the payload. */
export async function recoverMemberTicketAcceptance(ref: { registrationId: string; memberId: string }, wamid: string): Promise<'missing' | 'already' | 'recovered'> {
  const [mSnap, rSnap] = await Promise.all([
    adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(ref.memberId).get(),
    adminDb.collection('registrations').doc(ref.registrationId).get(),
  ])
  if (!mSnap.exists || !rSnap.exists) return 'missing'
  const member = mSnap.data() as RegistrationMemberDoc, reg = rSnap.data() as RegistrationDocument
  if (member.registrationId !== ref.registrationId || member.organizerUid !== reg.organizerUid) return 'missing'
  const recipient = memberTicketRecipient(member, reg.attendee?.phone)
  const r = await accept(ref, {
    organizerUid: reg.organizerUid, eventSlug: reg.eventSlug, eventName: reg.eventName, member,
    phone: recipient?.to ?? '', via: recipient?.via ?? 'lead', wamid, source: 'webhook', draftId: await draftIdForEventSlug(reg.eventSlug),
  })
  return r.already ? 'already' : 'recovered'
}

/** The member's own delivery record. A recorded send is never overwritten by a later failure. Never throws. */
async function recordOnMember(memberId: string, v: NonNullable<Omit<NonNullable<RegistrationMemberDoc['whatsappTicket']>, 'at'>>): Promise<void> {
  const ref = adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(memberId)
  await adminDb.runTransaction(async txn => {
    const cur = await txn.get(ref)
    if (!cur.exists) return
    if (v.status !== 'sent' && (cur.get('whatsappTicket') as { status?: unknown } | undefined)?.status === 'sent') return
    txn.update(ref, { whatsappTicket: { ...v, at: FieldValue.serverTimestamp() } })
  }).catch(err => console.error(`[whatsapp-qr] member status not recorded for ${memberId}:`, err))
}
