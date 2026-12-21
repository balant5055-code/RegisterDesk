// Server-only: Firebase Admin SDK.

import { FieldValue }         from 'firebase-admin/firestore'
import { readInviteUse, stageInviteUse, inviteEmailClaimRef } from '@/lib/registrations/inviteCodeUse'
import { adminDb }            from '@/lib/firebase/admin'
import {
  generateTicketCode,
  TicketCodeCollisionError,
}                             from '@/lib/registrations/ticketCode'
import { buildCounterIncrement, writeCheckinDelta, buildReservationDelta, buildReservationDeltaForUpdate } from '@/lib/firebase/firestore/registrationCounters'
import { seatsTaken, type CapacityCounter } from '@/lib/registrations/capacityReservation'
// RD-DASHBOARD-02 — organizer daily rollups, written in the SAME transactions as the
// counters above so the dashboard trend can never drift from the counting SSOT.
import { stageDailyStatsIncrement } from '@/lib/dashboard/dailyStatsAdmin'
import { registrationRevenueBasisPaise } from '@/lib/registrations/revenueBasis'
import { deriveStoredEventCapacity } from '@/lib/registrations/capacity'
import { effectiveCapacityUnit, capacityUnitsFor, bookingHeadcount, teamExtraOf, exceedsCapacity } from '@/lib/registrations/capacityUnit'
import { teamExtraDeltaForUpdate, teamExtraDelta } from '@/lib/firebase/firestore/registrationCounters'
import { EVENT_LICENSES_COLLECTION } from '@/lib/licensing/schema'
import { licenceRegistrationBlock, LICENCE_INACTIVE } from '@/lib/licensing/licenceRegistrationBlock'
import { eventControlsRef, isRestrictedIn } from '@/lib/events/serviceRestrictionGate'
import { REGISTRATIONS_RESTRICTED } from '@/lib/events/serviceRestrictions'
import { deletionGateRef, settlementRefusedByDeletionGate, EventDeletionInProgressError } from '@/lib/events/eventDeletionGate'
import { buildQrValue }          from '@/lib/tickets/generate'
import { enqueueWebhook }        from '@/lib/integrations/webhooks'
import { whatsappConsentFields } from '@/lib/whatsapp/broadcastConsent'
import { resolveEventWaiver, waiverRegistrationFields } from '@/lib/registrations/waiver'
import { crmRecordRegistration } from '@/lib/crm/service'
import { readSessionSnaps, applyReleaseWrites, applyRestoreWrites } from '@/lib/sessions/allocation'
import { checkInBlockReason } from '@/lib/registrations/checkinEligibility'
import {
  isTeamMembersV2Enabled, planTeamMembers, assertMemberCodesUnclaimed, stageTeamMembers,
  memberModelBookingFields, leaderClaimFields, MEMBER_MODEL_V2, memberAttendanceRecorded, type TeamMemberPlan,
} from '@/lib/registrations/teamMembers'
import { COMP_REASON_MIN } from '@/lib/checkin/walkinPayment'
import {
  appendCheckinHistorySafe, stageCheckinHistory, toCheckinMethod,
  type CheckinMethod, type AppendCheckinHistoryInput,
} from '@/lib/checkin/history'
import type { RegistrationDocument, AuditEntry, AuditAction, AuditActorType } from '@/lib/registrations/types'
import type { CouponDocument } from '@/lib/coupons/types'
import type { TeamRecord } from '@/lib/registrations/teamRegistration'
import type { DuplicateWarning } from '@/lib/registrations/duplicateCheck'
import { paidRejectionBlock, paidApprovalBlock, type PaidRejectionBlock, type PaidApprovalBlock } from '@/lib/registrations/paidRejection'
import { releaseStateOnApproval } from '@/lib/settlements/approvalHold'
import { isPaidForLiability, readLiabilityContext, stageCancellationLiability, type CancellationSource } from '@/lib/registrations/cancellationLiability'
import { readForAttach, assertAttachable, stageAttach } from '@/lib/registrations/participantUploadsServer'
import type { RegistrationDocumentRecord } from '@/lib/registrations/participantUploads'
import { attendeeOutboxRef, confirmationOutboxId, rejectionOutboxId, cancellationOutboxId, stageAttendeeNotification } from '@/lib/notifications/attendeeOutbox'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CreateRegistrationInput {
  eventSlug:    string
  passId:       string
  passName:     string
  passCapacity: number | null   // null = unlimited
  eventName:    string
  organizerUid: string
  attendee: {
    name:           string
    email:          string
    phone?:         string
    formResponses?: Record<string, unknown>
  }
  uid?: string
  // H2: when true, a claim document is written atomically inside the transaction
  //     to prevent duplicate registrations under concurrent load.
  limitPerEmail?:  boolean
  limitPerMobile?: boolean
  // Idempotency: client-generated UUID written atomically with the registration.
  // On retry (same key), the existing registrationId/ticketCode is returned.
  idempotencyKey?: string
  // When 'manual', registration is created as 'pending' and the counter is NOT
  // incremented until the organizer explicitly approves.
  approvalMode?: 'auto' | 'manual'
  // Coupon applied at registration time — increment is atomic inside the transaction.
  couponInfo?: {
    couponDocId:    string   // Firestore doc ID in events/{slug}/coupons/{id}
    code:           string   // normalized uppercase
    discountAmount: number   // paise
    originalAmount: number   // paise before discount
  }
  // Event-type-specific top-level fields (e.g. exhibition companyName, passType).
  // Spread directly into the registration doc at root level.
  extraFields?: Record<string, string | null>
  // RD-REG-DOCS-01 — participant documents already checked by the calling route
  // (resolveSubmittedDocuments). Re-checked against this transaction's own reads (all three upload
  // controls + each upload record) and attached in the same commit as the registration.
  documents?: RegistrationDocumentRecord[]
  // ── Walk-in / on-site staff registration (Phase C) ──────────────────────────
  // Source of the registration. Defaults to 'online'. Reuses the same capacity,
  // duplicate, ticket-code and counter logic — no separate collection.
  // Terms & Conditions consent, validated server-side by the calling route. Optional on
  // the type so walk-in/import/bulk callers are unaffected; when present it is stamped
  // onto the registration for auditability.
  termsAccepted?: boolean
  termsVersion?:  string
  // RD-PRIVREG-01 — set by the attendee's own /submit only: the event-wide invite code as entered
  // ('' = none). The code, its expiry, maximum uses and one use per email are then decided in this
  // transaction. Walk-in and import are the organizer's own act: they leave it out and use no code.
  inviteAccess?: { code: string }
  // RD-WAIVER-01 — the attendee's waiver acceptance, validated by the calling route against the
  // wording in force (lib/registrations/waiver.ts checkWaiverAcceptance). `enforceWaiver` marks a
  // SELF-registration: the requirement is then re-checked inside the transaction against the
  // transaction-read event, so wording changed between the route's check and this write is
  // refused, never recorded as accepted. Walk-in / import set neither: they are stamped
  // "required, not accepted" on a waiver event, never accepted on the attendee's behalf.
  enforceWaiver?:     boolean
  waiverAcceptance?:  { textHash: string; acceptedAt: string } | null
  // RD-COMMS-WA-CONSENT — the attendee's EXPLICIT opt-in to organizer WhatsApp broadcasts (the
  // unchecked-by-default box), validated server-side by the calling route. Only `true` records
  // consent; absent/false records nothing (= not eligible). Never inferred from anything else.
  whatsappBroadcastOptIn?: boolean
  registrationSource?:   'online' | 'walkin'
  paymentMethod?:        'cash' | 'upi' | 'complimentary'
  referenceNumber?:      string
  amountPaise?:          number                          // override (walk-in cash/upi)
  paymentStatusOverride?: 'paid' | 'not_required'        // override (walk-in)
  // When set, the registration is created already checked-in at the gate. The
  // counter's checkedInCount is incremented in the same transaction.
  checkInOnCreate?:      { byUid: string; workspaceUid: string }
  /**
   * Team Registration 2.0 · Phase 8 — an ON-SITE TEAM: the members present at the desk are admitted, PER MEMBER, in
   * this same transaction (each member's own check-in + one history entry each). The booking is checked in — and the
   * attendance counter moves, once — only when EVERY member is present (the Phase 5 rule: a booking is checked in when
   * its whole team is). Requires `team` and teamMembersV2; never together with booking-level `checkInOnCreate`.
   */
  memberCheckInOnCreate?: { byUid: string; workspaceUid: string; presentMemberIndexes: number[]; method: CheckinMethod }
  /**
   * RD-CHECKIN-AUDIT Gap A — the registration's audit entry, written IN the registration transaction
   * (`registrations/{id}/auditLog/{auto}`): the record and the registration commit together or not at all.
   * REQUIRED when `paymentMethod` is 'complimentary' (see ComplimentaryAuditRequiredError).
   */
  auditOnCreate?: {
    action:        AuditAction
    actor:         string
    actorType:     AuditActorType
    workspaceUid?: string
    details?:      Record<string, string | number | boolean | null>
  }
  /**
   * Gap A — a complimentary admission's grant, stamped onto the registration itself in the same commit:
   * who waived the price and why. REQUIRED (reason ≥ 3 characters) with `paymentMethod: 'complimentary'`.
   */
  complimentary?: { reason: string; grantedBy: string }
  /**
   * Gap A — the CHECK_IN history entry of a registration created already checked in (`checkInOnCreate`),
   * staged in the same transaction rather than appended after it.
   */
  checkInHistoryOnCreate?: Omit<AppendCheckinHistoryInput, 'registrationId' | 'action'>
  // RD-B3 Task 5 — a TEAM entry (validated by the calling route: lib/registrations/teamRegistration).
  // Still one registration, one seat, one ticket; absent for an individual entry.
  team?:                 TeamRecord
  // Team Registration 2.0 · Phase 9 — the booking's price breakdown (lib/registrations/teamPricing): present only for a
  // team priced per participant (teamMembersV2 on). Additive record; `amount` stays the charge.
  teamPricing?:      { unitPaise: number; quantity: number; subtotalPaise: number }
  // RD-B3 Task 5 — Warn Only matched an existing registration; recorded, never refused.
  duplicateWarning?:     DuplicateWarning
  /**
   * PL-A8C — stage the attendee confirmation (reg_confirm_{registrationId}, lib/notifications/attendeeOutbox) IN this
   * transaction when the registration is created CONFIRMED. Opt-in: only the public free-registration submit sends a
   * confirmation today — walk-in and import never did, and still do not.
   */
  stageConfirmationEmail?: boolean
}

export interface CreateRegistrationResult {
  registrationId: string
  ticketCode:     string
  /** Team Registration 2.0 — the member document ids, when this TEAM booking was written with members. */
  memberIds?:     string[]
}

export class CapacityExceededError extends Error {
  constructor(public readonly reason: 'EVENT_CAPACITY_FULL' | 'PASS_CAPACITY_FULL' | 'PASS_NOT_AVAILABLE' | typeof LICENCE_INACTIVE | typeof REGISTRATIONS_RESTRICTED) {
    super(reason)
    this.name = 'CapacityExceededError'
  }
}

// H2: thrown inside the transaction when a claim doc already exists.
export class DuplicateRegistrationError extends Error {
  constructor(public readonly reason: 'DUPLICATE_EMAIL' | 'DUPLICATE_MOBILE') {
    super(reason)
    this.name = 'DuplicateRegistrationError'
  }
}

// RD-WAIVER-01: thrown inside the transaction when a self-registration's waiver acceptance does
// not match the waiver the event requires at write time.
export class WaiverNotAcceptedError extends Error {
  constructor(public readonly reason: 'WAIVER_NOT_ACCEPTED' | 'WAIVER_CHANGED') {
    super(reason)
    this.name = 'WaiverNotAcceptedError'
  }
}

// F3/F4: thrown by cancelRegistration
export class RegistrationNotFoundError extends Error {
  constructor() {
    super('Registration not found')
    this.name = 'RegistrationNotFoundError'
  }
}

export class AlreadyCancelledError extends Error {
  constructor() {
    super('Registration is already cancelled')
    this.name = 'AlreadyCancelledError'
  }
}

export class UnauthorizedCancellationError extends Error {
  constructor() {
    super('Not authorized to cancel this registration')
    this.name = 'UnauthorizedCancellationError'
  }
}

/**
 * RD-CHECKIN-AUDIT Gap A — a complimentary registration was asked for without the record that must travel
 * with it (a reason of at least 3 characters, the granting operator, and an audit entry). Thrown BEFORE the
 * transaction: nothing is written. Defence in depth — the walk-in route already refuses this case.
 */
/** Phase 8 — an on-site team could not be created on the member model (flag off, no team, or a conflicting request). */
export class TeamMembersUnavailableError extends Error {
  constructor(message = 'Team members are not available for this registration') {
    super(message)
    this.name = 'TeamMembersUnavailableError'
  }
}

export class ComplimentaryAuditRequiredError extends Error {
  constructor() {
    super('A complimentary registration requires a reason, the granting operator and an audit record')
    this.name = 'ComplimentaryAuditRequiredError'
  }
}

// Idempotency: thrown when an idempotency key matches a previous successful registration.
// Signals that the caller should return the existing result rather than retrying.
export class IdempotencyHitError extends Error {
  constructor(
    public readonly registrationId: string,
    public readonly ticketCode:     string,
  ) {
    super('Idempotent registration — returning existing result')
    this.name = 'IdempotencyHitError'
  }
}

/**
 * RD-DASHBOARD-02 — the millisecond a registration was created, for daily-rollup
 * attribution.
 *
 * Returns null when the field is missing or unreadable rather than falling back to
 * "now": attributing a cancellation reversal to today would credit the wrong day and
 * leave the original day permanently overstated. A skipped reversal is a small,
 * bounded inaccuracy; a misattributed one is a wrong number that never self-corrects.
 */
function registeredAtMillis(value: unknown): number | null {
  if (!value) return null
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const ts = value as { toMillis?: () => number }
  if (typeof ts.toMillis === 'function') {
    try { const ms = ts.toMillis(); return Number.isFinite(ms) ? ms : null } catch { return null }
  }
  return null
}

// ─── Writes ───────────────────────────────────────────────────────────────────

/**
 * Atomically writes a registration document, increments the counter, and
 * (when duplicate rules are enabled) writes claim documents that prevent
 * concurrent registrations with the same email or phone.
 *
 * F1: also claims a ticketCodeClaims/{code} document inside the same transaction
 * to guarantee code uniqueness.  On the rare collision, retries up to 5 times
 * with a freshly generated code before re-throwing.
 *
 * All reads happen before any writes so the transaction sees a consistent
 * snapshot and retries if any read document changes concurrently.
 */
/** Thrown when a coupon's usage cap is reached (re-checked inside the transaction). */
export class CouponExhaustedError extends Error {
  constructor() {
    super('This coupon has reached its usage limit.')
    this.name = 'CouponExhaustedError'
  }
}

/**
 * The attendee exactly as stored, with an ABSENT optional field omitted rather than written as
 * `undefined`, which the Admin SDK rejects for the whole document ("Cannot use undefined as a
 * Firestore value"). /submit passes `phone: undefined` for a form with no phone field, and walk-in
 * does the same for a blank phone — so a free registration without a phone failed with a 500.
 * Present values (including an empty string) are written unchanged.
 */
export function persistedAttendee(a: CreateRegistrationInput['attendee']): CreateRegistrationInput['attendee'] {
  return {
    name:  a.name,
    email: a.email,
    ...(a.phone !== undefined ? { phone: a.phone } : {}),
    ...(a.formResponses !== undefined ? { formResponses: a.formResponses } : {}),
  }
}

/**
 * RD-B4 Task 6 — the registration an idempotency key ALREADY produced for this event, or null.
 * The same `freeRegIdempotencyKeys/{slug}_{key}` record createRegistration writes atomically with the
 * registration. Read-only; any failure is "not found" (the transaction remains the backstop).
 */
export async function findIdempotentRegistration(
  eventSlug: string,
  idempotencyKey: unknown,
): Promise<{ registrationId: string; ticketCode: string } | null> {
  if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) return null
  try {
    const snap = await adminDb.collection('freeRegIdempotencyKeys').doc(`${eventSlug}_${idempotencyKey.trim()}`).get()
    const d = snap.exists ? snap.data() as { registrationId?: unknown; ticketCode?: unknown } : null
    return d && typeof d.registrationId === 'string' && typeof d.ticketCode === 'string'
      ? { registrationId: d.registrationId, ticketCode: d.ticketCode }
      : null
  } catch {
    return null
  }
}

export async function createRegistration(
  input: CreateRegistrationInput,
): Promise<CreateRegistrationResult> {
  // RD-CHECKIN-AUDIT Gap A — a complimentary registration never exists without its record. Refused before
  // anything is read or written; the record itself is written in the transaction below.
  if (input.paymentMethod === 'complimentary') {
    const reason = input.complimentary?.reason?.trim() ?? ''
    if (reason.length < COMP_REASON_MIN || !input.complimentary?.grantedBy || !input.auditOnCreate?.actor) {
      throw new ComplimentaryAuditRequiredError()
    }
  }

  // Phase 8 — member check-in on create is only ever for a team, and never mixed with a booking-level admission.
  if (input.memberCheckInOnCreate && (input.checkInOnCreate || !input.team)) throw new TeamMembersUnavailableError('Conflicting check-in on create')

  const registrationId = crypto.randomUUID()

  const normEmail = input.attendee.email  // already normalised by callers
  const normPhone = input.attendee.phone

  const eventRef   = adminDb.collection('events').doc(input.eventSlug)
  const licenceRef = adminDb.collection(EVENT_LICENSES_COLLECTION).doc(input.eventSlug)
  const counterRef = adminDb.collection('registrationCounters').doc(input.eventSlug)
  const regRef     = adminDb.collection('registrations').doc(registrationId)
  // Gap A — the in-transaction audit entry's ref (an auto id under this registration).
  const auditRef   = input.auditOnCreate ? regRef.collection('auditLog').doc() : null
  // F-01 follow-up — the event-deletion gate (lib/events/eventDeletionGate.ts), read in the transaction below.
  const deletionGate = deletionGateRef(input.eventSlug)

  // H2: claim doc refs computed before the transaction (paths are deterministic)
  const emailClaimRef = input.limitPerEmail
    ? adminDb.collection('registrationClaims')
        .doc(`${input.eventSlug}_email_${normEmail}`)
    : null
  const phoneClaimRef = (input.limitPerMobile && normPhone)
    ? adminDb.collection('registrationClaims')
        .doc(`${input.eventSlug}_phone_${normPhone}`)
    : null

  // Idempotency: ref for the client-generated key doc
  const idempotencyRef = input.idempotencyKey
    ? adminDb.collection('freeRegIdempotencyKeys')
        .doc(`${input.eventSlug}_${input.idempotencyKey}`)
    : null

  // Coupon doc ref — read inside the transaction so the usage cap is enforced
  // atomically and concurrent redemptions serialize on it.
  const couponRef = input.couponInfo
    ? adminDb.collection('events').doc(input.eventSlug)
        .collection('coupons').doc(input.couponInfo.couponDocId)
    : null

  // Team Registration 2.0 · Phase 1 — a TEAM booking also gets one member document per person, behind the
  // teamMembersV2 flag (read once, before the transaction; fail-closed). Individual bookings never do.
  // Phase 9 — the flag also decides whether the event's capacity method is in effect (read once, cached).
  const teamsOn = await isTeamMembersV2Enabled()
  const withMembers = !!input.team && teamsOn
  // Phase 9 — this booking's people (1 for an individual; the team's size for a team) and its extras.
  const bookingPeople = bookingHeadcount({ registrationType: input.team ? 'team' : undefined, team: input.team ?? null })
  const bookingTeamExtra = bookingPeople - 1
  // Phase 8 — an on-site team admits PEOPLE; without the member model there is nobody to admit individually. Refused
  // before anything is written, never created as a team without members.
  if (input.memberCheckInOnCreate && !withMembers) throw new TeamMembersUnavailableError()
  let memberPlan: TeamMemberPlan | null = null

  // F1: retry loop — on the extremely rare ticket code collision, generate a new
  //     code and retry.  All other errors propagate immediately to the caller.
  let ticketCode = ''
  for (let attempt = 0; attempt < 5; attempt++) {
    ticketCode = generateTicketCode()
    const ticketCodeClaimRef = adminDb.collection('ticketCodeClaims').doc(ticketCode)
    // Fresh member codes on every attempt; the SAME deterministic member ids (registrationId is fixed above).
    memberPlan = withMembers && input.team ? planTeamMembers({
      registrationId, eventSlug: input.eventSlug, organizerUid: input.organizerUid,
      passId: input.passId, passName: input.passName, leaderTicketCode: ticketCode,
      attendee: input.attendee, team: input.team, generateCode: generateTicketCode,
    }) : null
    // Phase 8 — the members present at the desk are created already admitted (each one's own check-in).
    const present = input.memberCheckInOnCreate && memberPlan
      ? new Set(input.memberCheckInOnCreate.presentMemberIndexes.filter(i => memberPlan!.members.some(m => m.memberIndex === i)))
      : null
    if (present && memberPlan && input.memberCheckInOnCreate) {
      const mc = input.memberCheckInOnCreate
      for (const m of memberPlan.members) {
        if (!present.has(m.memberIndex)) continue
        ;(m as { checkin: unknown }).checkin = {
          state: 'checked_in', at: FieldValue.serverTimestamp(), by: mc.byUid, workspaceUid: mc.workspaceUid,
          eventSlug: input.eventSlug, source: mc.method,
        }
      }
    }
    const membersAdmitted = present?.size ?? 0
    const teamCompleteOnCreate = !!memberPlan && !!present && membersAdmitted === memberPlan.members.length
    const admittedOnCreate = !!input.checkInOnCreate || teamCompleteOnCreate

    try {
      await adminDb.runTransaction(async txn => {
        // Read all docs before any writes. GA-7C P1-4: the base counter is NOT read
        // here — it is read conditionally below, only when capacity actually gates this
        // registration (see the capacity block). Keeping it out of the always-read set
        // is what lets uncapped registration bursts avoid counter read-conflict aborts.
        const claimReads = [
          emailClaimRef    ? txn.get(emailClaimRef)    : Promise.resolve(null),
          phoneClaimRef    ? txn.get(phoneClaimRef)    : Promise.resolve(null),
          txn.get(ticketCodeClaimRef),  // F1
          idempotencyRef   ? txn.get(idempotencyRef)   : Promise.resolve(null),
          couponRef        ? txn.get(couponRef)        : Promise.resolve(null),
        ] as const

        const [eventSnap, licenceSnap, controlsSnap, emailClaimSnap, phoneClaimSnap, ticketClaimSnap, idempotencySnap, couponSnap, deletionGateSnap] =
          await Promise.all([txn.get(eventRef), txn.get(licenceRef), txn.get(eventControlsRef(input.eventSlug)), ...claimReads, deletionGate ? txn.get(deletionGate) : Promise.resolve(null)])
        // PL-A8C — the confirmation's outbox message, read before any write; only when this call will stage one
        const confirmOutboxSnap = input.stageConfirmationEmail && input.approvalMode !== 'manual'
          ? await txn.get(attendeeOutboxRef(confirmationOutboxId(registrationId))) : null
        // F-01 follow-up — no new registration (free, walk-in, imported, manual) while the event is being permanently
        // deleted. The gate is committed before the deletion lists or deletes anything, and this read conflicts with
        // that write: this registration either commits before the gate (the deletion then lists and verifies it) or
        // sees the gate here — so none can appear after its page was processed and before the anchors complete.
        if (settlementRefusedByDeletionGate(deletionGateSnap?.data())) throw new EventDeletionInProgressError()
        // RD-REG-DOCS-01 — only when documents are attached; every other registration reads nothing more.
        const attachReads = input.documents?.length ? await readForAttach(txn, input.eventSlug, input.documents) : null

        const eventData = eventSnap.data() as {
          totalCapacity?: number | null
          pricing?:       Record<string, unknown>
        } | undefined

        // Idempotency: if this key was already used, return the existing registration
        if (idempotencySnap?.exists) {
          const existing = idempotencySnap.data() as { registrationId: string; ticketCode: string }
          throw new IdempotencyHitError(existing.registrationId, existing.ticketCode)
        }

        // RD-SA-COMMERCE-P1 — a suspended / cancelled / refunded licence takes no NEW seats. Read in
        // THIS transaction, so a concurrent licence action and this registration serialize.
        if (licenceRegistrationBlock(licenceSnap.data())) throw new CapacityExceededError(LICENCE_INACTIVE)
        // RD-E360-P5 — new registrations paused for this event by a Super Admin: online, walk-in and imported alike.
        // After the idempotent replay above, so an existing registration is still returned.
        if (isRestrictedIn(controlsSnap?.data(), 'registrations')) throw new CapacityExceededError(REGISTRATIONS_RESTRICTED)

        // F1: ticket code collision — throws so outer loop retries with new code
        if (ticketClaimSnap.exists) throw new TicketCodeCollisionError()
        // Team Registration 2.0 — every member code is checked the same way, in this read phase.
        if (memberPlan) await assertMemberCodesUnclaimed(txn, memberPlan)

        // H2: duplicate check — throws if claim already held by another registration
        if (emailClaimSnap?.exists) {
          throw new DuplicateRegistrationError('DUPLICATE_EMAIL')
        }
        if (phoneClaimSnap?.exists) {
          throw new DuplicateRegistrationError('DUPLICATE_MOBILE')
        }

        const inviteUse = input.inviteAccess
          ? await readInviteUse(txn, input.eventSlug, eventSnap.data(), normEmail, input.inviteAccess.code)
          : null

        const eventCapacity = deriveStoredEventCapacity(eventData)

        if (attachReads) assertAttachable(attachReads, input.eventSlug, eventSnap.data(), input.documents!)

        // RD-WAIVER-01 · the requirement as the transaction sees the event.
        const waiver = resolveEventWaiver(eventSnap.data())
        if (input.enforceWaiver && waiver.required && input.waiverAcceptance?.textHash !== waiver.textHash) {
          throw new WaiverNotAcceptedError(input.waiverAcceptance ? 'WAIVER_CHANGED' : 'WAIVER_NOT_ACCEPTED')
        }

        // P1-E: Re-read pass capacity from the live, transaction-locked event doc.
        // input.passCapacity was captured before the transaction in submit/route.ts
        // and may be stale if the organizer edits the pass concurrently.
        const rawPricing      = eventData?.pricing
        const livePasses      = Array.isArray(rawPricing?.passes)
          ? (rawPricing!.passes as Record<string, unknown>[])
          : []
        const livePass        = livePasses.find(p => p.id === input.passId)
        if (!livePass) throw new CapacityExceededError('PASS_NOT_AVAILABLE')
        const livePassCapacity = livePass.unlimited === true
          ? null
          : typeof livePass.quantity === 'number' ? livePass.quantity : null

        // GA-7C P1-4: read the base counter ONLY when a capacity limit actually gates
        // this registration. A fully-uncapped registration (no event cap AND unlimited
        // pass) never uses totalCount/passCount, so we skip the read — the base counter
        // stays out of the transaction READ set and concurrent uncapped registrations
        // no longer abort each other on it (the increment WRITE below is a blind,
        // commutative FieldValue.increment that needs no prior read, so counts stay
        // exact). Capped events are unchanged: they read + gate here, so capacity is
        // enforced and overselling is impossible.
        // Team Registration 2.0 · Phase 9 — the event's capacity method (people / bookings) and what THIS booking
        // consumes under it, decided on the transaction's own event read.
        const capUnit = effectiveCapacityUnit(eventData as { capacityUnit?: unknown } | null, teamsOn)
        const units   = capacityUnitsFor(capUnit, bookingPeople)
        let totalCount = 0, passCount = 0
        if (eventCapacity !== null || livePassCapacity !== null) {
          const counterSnap = await txn.get(counterRef)
          // RD-B11 R1 — seats held by paid registrations awaiting approval are taken too.
          const taken = seatsTaken(counterSnap.exists ? counterSnap.data() as CapacityCounter : null, input.passId, capUnit)
          totalCount = taken.event
          passCount  = taken.pass
        }

        if (exceedsCapacity(totalCount, units, eventCapacity)) {
          throw new CapacityExceededError('EVENT_CAPACITY_FULL')
        }
        if (exceedsCapacity(passCount, units, livePassCapacity)) {
          throw new CapacityExceededError('PASS_CAPACITY_FULL')
        }

        // Coupon usage cap — re-checked inside the transaction. couponRef is in
        // the read set, so concurrent redemptions conflict and retry; the loser
        // re-reads the incremented count and is rejected, never exceeding maxUses.
        if (couponRef && couponSnap?.exists) {
          const couponData = couponSnap.data() as CouponDocument
          if (typeof couponData.maxUses === 'number' && couponData.currentUses >= couponData.maxUses) {
            throw new CouponExhaustedError()
          }
        }

        const qrValue      = buildQrValue(input.eventSlug, registrationId, ticketCode)
        const isPending    = input.approvalMode === 'manual'
        const regStatus    = isPending ? 'pending' : 'confirmed'

        const regDoc: Record<string, unknown> = {
          id:           registrationId,
          eventSlug:    input.eventSlug,
          passId:       input.passId,
          passName:     input.passName,
          eventName:    input.eventName,
          organizerUid: input.organizerUid,
          attendee:     persistedAttendee(input.attendee),
          status:        regStatus,
          paymentStatus: input.paymentStatusOverride ?? 'not_required',
          amount:        input.amountPaise ?? 0,
          registrationSource: input.registrationSource ?? 'online',
          // Consent audit trail. Written only when the caller supplied it, so historical
          // registrations and non-attendee paths (walk-in, import, bulk) are unchanged.
          ...(input.termsAccepted === true ? {
            termsAccepted:   true,
            termsAcceptedAt: FieldValue.serverTimestamp(),
            ...(input.termsVersion ? { termsVersion: input.termsVersion } : {}),
          } : {}),
          ...whatsappConsentFields(input.whatsappBroadcastOptIn, input.attendee.phone),
          // RD-WAIVER-01 · nothing for a non-waiver event; on a waiver event, accepted only with
          // the attendee's validated acceptance — every other path is "required, not accepted".
          ...waiverRegistrationFields(waiver, input.waiverAcceptance ?? null),
          // RD-B3 Task 5 — nothing at all for an individual entry, so existing readers see no change.
          ...(input.team ? { registrationType: 'team', team: input.team } : {}),
          // Team Registration 2.0 — additive marker fields; the frozen `team` snapshot above is unchanged.
          ...(memberPlan ? memberModelBookingFields(memberPlan) : {}),
          ...(input.duplicateWarning ? { duplicateWarning: input.duplicateWarning } : {}),
          ticketCode,
          ticket: {
            ticketId:      registrationId,
            qrValue,
            qrGeneratedAt: FieldValue.serverTimestamp(),
          },
          // RD-BIB-UX-02 · the field that makes "how many still need a number?"
          // COUNTABLE. Firestore cannot count "documents missing a field", so a
          // registration written without it matches neither `hasIdentifier == true`
          // nor `== false` and is invisible to the identifier plan's third aggregate.
          // Every pass therefore reconciled as 290 + 0 ≠ 600 and the plan card said
          // "Need a BIB Number —", which is the defect this phase exists to fix.
          // The identifier engine already maintains this field on assign and release;
          // it simply was never initialised at birth. Written for EVERY creation path
          // — online, walk-in, import and bulk — because they all come through here.
          hasIdentifier: false,
          checkedIn:    admittedOnCreate,
          ...(input.checkInOnCreate ? {
            checkedInAt:           FieldValue.serverTimestamp(),
            checkedInBy:           input.checkInOnCreate.byUid,         // operator (attribution)
            checkedInWorkspaceUid: input.checkInOnCreate.workspaceUid,
            checkedInSource:       'walkin',
          } : {}),
          // Phase 8 — an on-site team: the per-member summary (as the Phase 5 scan keeps it), and the booking's own
          // admission only when the whole team was present.
          ...(present && memberPlan && input.memberCheckInOnCreate ? {
            memberCheckin: { admitted: membersAdmitted, total: memberPlan.members.length, complete: teamCompleteOnCreate, lastAt: FieldValue.serverTimestamp() },
            ...(teamCompleteOnCreate ? {
              checkedInAt:           FieldValue.serverTimestamp(),
              checkedInBy:           input.memberCheckInOnCreate.byUid,
              checkedInWorkspaceUid: input.memberCheckInOnCreate.workspaceUid,
              checkedInSource:       'members',
            } : {}),
          } : {}),
          ...(input.paymentMethod   ? { paymentMethod:   input.paymentMethod }   : {}),
          ...(input.referenceNumber ? { referenceNumber: input.referenceNumber } : {}),
          // Gap A — who waived the price and why, on the registration itself (same commit as everything else).
          ...(input.complimentary ? {
            complimentary: {
              reason:    input.complimentary.reason.trim(),
              grantedBy: input.complimentary.grantedBy,
              grantedAt: FieldValue.serverTimestamp(),
            },
          } : {}),
          emailStatus:  'pending',
          registeredAt: FieldValue.serverTimestamp(),
          updatedAt:    FieldValue.serverTimestamp(),
          ...(input.uid ? { uid: input.uid } : {}),
          ...(input.teamPricing ? { teamPricing: input.teamPricing } : {}),   // Phase 9
          ...(input.couponInfo ? {
            couponCode:     input.couponInfo.code,
            discountAmount: input.couponInfo.discountAmount,
            originalAmount: input.couponInfo.originalAmount,
          } : {}),
          ...(input.extraFields ?? {}),
          ...(input.documents?.length ? { documents: input.documents } : {}),
        }

        txn.set(regRef, regDoc)
        if (input.documents?.length) stageAttach(txn, registrationId, input.documents)
        // PL-A8C — the attendee confirmation is OWED from the instant the CONFIRMED registration commits (never for a
        // pending one: it is confirmed by the approval). Same transaction, read-then-create: an idempotent replay never
        // reaches here (IdempotencyHitError above), a failed transaction stages nothing.
        if (!isPending && confirmOutboxSnap) {
          stageAttendeeNotification(txn, confirmationOutboxId(registrationId), confirmOutboxSnap,
            { kind: 'attendee', notification: 'registration_confirmation', registrationId })
        }
        // RD-CHECKIN-AUDIT Gap A — the audit entry and the admission's history entry, in THIS commit. If either
        // write fails the whole registration fails with it: there is no registration without its record.
        if (auditRef && input.auditOnCreate) {
          const a = input.auditOnCreate
          txn.create(auditRef, {
            action:    a.action,
            actor:     a.actor,
            actorType: a.actorType,
            ...(a.workspaceUid ? { workspaceUid: a.workspaceUid } : {}),
            ...(a.details && Object.keys(a.details).length > 0 ? { details: a.details } : {}),
            timestamp: FieldValue.serverTimestamp(),
          })
        }
        if (input.checkInOnCreate && input.checkInHistoryOnCreate) {
          stageCheckinHistory(txn, { ...input.checkInHistoryOnCreate, registrationId, action: 'CHECK_IN' })
        }
        // Phase 8 — one CHECK_IN entry PER admitted member, in this commit (the same shape the Phase 5 scan writes).
        if (present && memberPlan && input.memberCheckInOnCreate && input.checkInHistoryOnCreate) {
          for (const m of memberPlan.members) {
            if (!present.has(m.memberIndex)) continue
            stageCheckinHistory(txn, {
              ...input.checkInHistoryOnCreate, registrationId, action: 'CHECK_IN',
              scope: 'member', memberId: m.memberId, memberName: m.name, memberIndex: m.memberIndex, memberTicketCode: m.ticketCode,
              ...(teamCompleteOnCreate && m.memberIndex === memberPlan.members[memberPlan.members.length - 1].memberIndex ? { bookingCompleted: true } : {}),
            })
          }
        }
        // Only count confirmed registrations into totalCount/revenue. Pending
        // registrations are counted when the organizer approves them (see
        // approveRegistration) but are tracked in pendingCount so the list
        // view's status breakdown stays O(1).
        if (!isPending) {
          txn.set(counterRef, buildCounterIncrement(input.eventSlug, input.passId, {
            amountPaise: input.amountPaise ?? 0,   // confirmed revenue (0 for free events)
            checkedIn:   admittedOnCreate,         // walk-ins are checked in at creation (a team: only when complete)
            teamExtra:   bookingTeamExtra,         // Phase 9 — the team's people beyond this one booking
          }), { merge: true })

          // RD-DASHBOARD-02 — the organizer daily rollup, in the SAME transaction as
          // the counter above. That is the consistency guarantee: the dashboard trend
          // and registrationCounters either both move or neither does, so they cannot
          // drift. Attributed to NOW because this registration starts today.
          stageDailyStatsIncrement(txn, input.organizerUid, input.eventSlug, Date.now(), {
            action: 'confirm', amountPaise: input.amountPaise ?? 0,
          })
          if (admittedOnCreate) {
            stageDailyStatsIncrement(txn, input.organizerUid, input.eventSlug, Date.now(), { action: 'checkin' })
          }
        } else {
          txn.set(counterRef, {
            eventSlug:    input.eventSlug,
            pendingCount: FieldValue.increment(1),
            updatedAt:    FieldValue.serverTimestamp(),
          }, { merge: true })
        }

        // Coupon: increment currentUses atomically with the registration
        // (cap was re-checked above; couponRef is in the transaction read set).
        if (couponRef) {
          txn.update(couponRef, {
            currentUses: FieldValue.increment(1),
            updatedAt:   FieldValue.serverTimestamp(),
          })
        }

        // F1: claim ticket code atomically with registration
        txn.set(ticketCodeClaimRef, {
          registrationId,
          eventSlug: input.eventSlug,
          ...(memberPlan ? leaderClaimFields(memberPlan) : {}),
          createdAt: FieldValue.serverTimestamp(),
        })
        // Team Registration 2.0 — m1..mN and the claims of m2..mN, in THIS transaction (exactly-once with the booking).
        if (memberPlan) stageTeamMembers(txn, memberPlan)

        // Idempotency: write key doc atomically so concurrent retries can't double-register
        if (idempotencyRef) {
          txn.set(idempotencyRef, {
            registrationId,
            eventSlug:  input.eventSlug,
            ticketCode,
            createdAt:  FieldValue.serverTimestamp(),
          })
        }

        stageInviteUse(txn, inviteUse, registrationId)

        // H2: write email/phone claim docs atomically with the registration
        if (emailClaimRef) {
          txn.set(emailClaimRef, {
            registrationId,
            eventSlug: input.eventSlug,
            email:     normEmail,
            createdAt: FieldValue.serverTimestamp(),
          })
        }
        if (phoneClaimRef && normPhone) {
          txn.set(phoneClaimRef, {
            registrationId,
            eventSlug: input.eventSlug,
            phone:     normPhone,
            createdAt: FieldValue.serverTimestamp(),
          })
        }
      })

      break  // transaction succeeded — exit retry loop
    } catch (err) {
      if (err instanceof IdempotencyHitError) throw err  // never retry — existing registration found
      if (err instanceof TicketCodeCollisionError && attempt < 4) continue
      throw err  // propagate: DuplicateRegistrationError, CapacityExceededError, or collision on last attempt
    }
  }

  // Organizer webhook (fire-and-forget; no-op when no webhook configured).
  void enqueueWebhook(input.organizerUid, 'registration.created', {
    registrationId, ticketCode, eventSlug: input.eventSlug, passName: input.passName,
    attendeeName: input.attendee.name, attendeeEmail: input.attendee.email,
    registrationSource: input.registrationSource ?? 'online',
  }).catch(() => {})

  // CRM contact upsert (fire-and-forget, idempotent).
  crmRecordRegistration({
    organizerUid: input.organizerUid, email: input.attendee.email, name: input.attendee.name,
    phone: input.attendee.phone ?? null, registrationId, eventSlug: input.eventSlug, eventName: input.eventName,
  })

  return { registrationId, ticketCode, ...(memberPlan ? { memberIds: memberPlan.members.map(m => m.memberId) } : {}) }

}

// ─── Ownership resolution ───────────────────────────────────────────────────

export type OwnedRegistrationResult =
  | { ok: true;  reg: RegistrationDocument }
  | { ok: false; status: number; error: string }

/**
 * RD-REGISTRATIONS-01 Phase 4 (M7) — the ONE registration-ownership resolver. Loads a single
 * registration and verifies it belongs to the caller's workspace (`organizerUid === uid`),
 * returning the registration or a typed 404/403. This is the canonical reg-load + ownership
 * guard for routes that act on a single registration OUTSIDE the transactional lifecycle
 * helpers (cancel/restore/checkIn/approve/reject already enforce the SAME check inside their
 * transactions). Reused by the refund, undo-checkin and resend-email routes so the guard is
 * defined in exactly one place.
 */
export async function loadOwnedRegistration(
  registrationId: string,
  organizerUid:   string,
): Promise<OwnedRegistrationResult> {
  const snap = await adminDb.collection('registrations').doc(registrationId).get()
  if (!snap.exists) return { ok: false, status: 404, error: 'Registration not found' }
  const reg = snap.data() as RegistrationDocument
  if (reg.organizerUid !== organizerUid) return { ok: false, status: 403, error: 'Forbidden' }
  return { ok: true, reg }
}

// ─── Cancellation ─────────────────────────────────────────────────────────────

/**
 * Atomically cancels a registration:
 *   - Sets status = 'cancelled'
 *   - Decrements registrationCounters (confirmed registrations only)
 *   - Deletes email/phone claim docs (F4) to allow re-registration when rules permit
 *
 * Ticket code claim docs are intentionally NOT deleted — issued codes are never
 * reused, even after cancellation, to prevent historical confusion.
 */
/** F-07 — who cancelled, through which entry point, and why (stored on the registration and on the liability). */
export interface CancelRegistrationContext {
  source?:   Extract<CancellationSource, 'organizer' | 'organizer_bulk' | 'organizer_legacy'>
  actorUid?: string | null
  reason?:   string | null
  /**
   * EMAIL-REL-1 — stage the attendee's cancellation notice on the durable outbox IN this transaction (the notice exists
   * iff the cancellation committed). Opt-in, so only the entry points that sent it before do (the single-registration
   * organizer cancel); bulk / legacy cancellation behaviour is unchanged.
   */
  notifyAttendee?: boolean
}

export async function cancelRegistration(
  registrationId: string,
  organizerUid:   string,
  ctx:            CancelRegistrationContext = {},
): Promise<{ notificationOutboxId: string | null }> {
  const regRef = adminDb.collection('registrations').doc(registrationId)
  // EMAIL-REL-1 — one notice per CANCELLATION: fixed before the transaction, so a retried attempt stages the same id
  // and a later cancel (after a restore) gets its own.
  const noticeRef = ctx.notifyAttendee ? attendeeOutboxRef(cancellationOutboxId(registrationId, String(Date.now()))) : null
  let staged: string | null = null

  await adminDb.runTransaction(async txn => {
    staged = null
    // Phase 1: read registration (needed to derive counter + claim doc paths)
    const regSnap = await txn.get(regRef)
    if (!regSnap.exists) throw new RegistrationNotFoundError()

    const reg = regSnap.data() as RegistrationDocument
    if (reg.organizerUid !== organizerUid) throw new UnauthorizedCancellationError()
    if (reg.status === 'cancelled')        throw new AlreadyCancelledError()
    // RD-B11 D4 — the refund-before-rejection rule applies to cancelling a PENDING paid registration
    // too (otherwise Cancel dropped it while the organizer kept the captured payment). Cancelling a
    // confirmed registration is unchanged.
    if (reg.status === 'pending') {
      const paidBlock = paidRejectionBlock(reg)
      if (paidBlock) throw new PaymentNotRefundedError(paidBlock)
    }

    // Phase 2: read counter and claim docs in parallel (paths derived from reg)
    const counterRef    = adminDb.collection('registrationCounters').doc(reg.eventSlug)
    const emailClaimRef = adminDb.collection('registrationClaims')
      .doc(`${reg.eventSlug}_email_${reg.attendee.email}`)
    const phoneClaimRef = reg.attendee.phone
      ? adminDb.collection('registrationClaims')
          .doc(`${reg.eventSlug}_phone_${reg.attendee.phone}`)
      : null

    const inviteClaimRef = inviteEmailClaimRef(reg.eventSlug, reg.attendee.email)

    const [counterSnap, emailClaimSnap, phoneClaimSnap, inviteClaimSnap] = await Promise.all([
      txn.get(counterRef),
      txn.get(emailClaimRef),
      phoneClaimRef ? txn.get(phoneClaimRef) : Promise.resolve(null),
      txn.get(inviteClaimRef),
    ])

    // P1-1: release any held conference sessions in the SAME transaction.
    const held     = Array.isArray(reg.selectedSessions) ? reg.selectedSessions : []
    const sessSnaps = await readSessionSnaps(txn, held)

    // F-07 — a CONFIRMED registration that took money (paid / captured / refund in flight): its cancellation records
    // the financial liability and holds the unreleased settlement IN THIS transaction (the release job reads and
    // writes the same settlement row, so the two serialize). Free, refunded and zero-amount registrations owe none.
    const regData = reg as unknown as Record<string, unknown>
    const reason = typeof ctx.reason === 'string' && ctx.reason.trim() ? ctx.reason.trim().slice(0, 500) : null
    const actor = { source: ctx.source ?? 'organizer', actorUid: ctx.actorUid ?? organizerUid, actorRole: 'organizer' as const, workspaceUid: organizerUid, reason }
    const owesLiability = reg.status === 'confirmed' && isPaidForLiability(regData)
    const liabilityReads = owesLiability ? await readLiabilityContext(txn, registrationId, regData) : null

    // RD-B11 R1 — a reserved seat is released exactly once: the flag is cleared in THIS write.
    const releaseReservation = reg.status === 'pending' && reg.capacityReserved === true
    // EMAIL-REL-1 — the notice's outbox document, read in the read phase (read-then-create: never fails this transaction)
    const noticeSnap = noticeRef ? await txn.get(noticeRef) : null

    // Writes
    if (noticeRef && noticeSnap && stageAttendeeNotification(txn, noticeRef.id, noticeSnap, {
      kind: 'attendee', notification: 'registration_cancelled', registrationId, cancellationId: noticeRef.id,
    })) staged = noticeRef.id
    txn.update(regRef, {
      status:    'cancelled',
      updatedAt: FieldValue.serverTimestamp(),
      // F-07 — the cancellation's reason and actor, durably (the email no longer carries the only copy)
      // EMAIL-REL-2 — `noticeId` names THIS cancellation's attendee notice: a notice of an earlier cancellation (cancel → restore
      // → cancel) is then recognised as superseded at delivery and never sent in place of the current one.
      cancellation: { reason, source: actor.source, actorUid: actor.actorUid, at: FieldValue.serverTimestamp(), ...(noticeRef ? { noticeId: noticeRef.id } : {}) },
      ...(owesLiability ? { cancellationLiabilityId: registrationId } : {}),
      ...(releaseReservation ? { capacityReserved: false } : {}),
      ...(held.length > 0
        ? { selectedSessions: [], releasedSessions: held, sessionsReleasedAt: FieldValue.serverTimestamp() }
        : {}),
    })
    applyReleaseWrites(txn, held, sessSnaps)
    if (liabilityReads) stageCancellationLiability(txn, liabilityReads, { registrationId, reg: regData, actor })

    // Move the registration into the 'cancelled' bucket and release the counts it
    // held. A confirmed registration frees a seat + its revenue; a pending one
    // only frees its pending slot (it was never counted into totalCount/revenue).
    // Each field is guarded independently to avoid going negative on data
    // inconsistency (reconciliation heals any residual drift).
    if (counterSnap.exists) {
      const counterData = counterSnap.data() as {
        totalCount?: number; passCounts?: Record<string, number>; revenuePaise?: number; pendingCount?: number
      }
      const updates: Record<string, unknown> = {
        updatedAt:      FieldValue.serverTimestamp(),
        cancelledCount: FieldValue.increment(1),
      }
      if (reg.status === 'confirmed') {
        const currentTotal = counterData.totalCount ?? 0
        const currentPass  = (counterData.passCounts ?? {})[reg.passId] ?? 0
        const currentRev   = counterData.revenuePaise ?? 0
        // RD-FIN-02 B5 · reverse the TICKET BASIS settlement added — never the gross charge.
        const amt          = registrationRevenueBasisPaise(reg)
        if (currentTotal > 0)               updates.totalCount                   = FieldValue.increment(-1)
        if (currentPass  > 0)               updates[`passCounts.${reg.passId}`] = FieldValue.increment(-1)
        // Phase 9 — release the team's extra people with its seat (guarded like the booking's own decrement).
        {
          const extra = teamExtraOf(reg as never)
          const cd = counterData as { teamExtraCount?: number; passTeamExtraCounts?: Record<string, number> }
          if (extra > 0 && (cd.teamExtraCount ?? 0) >= extra && ((cd.passTeamExtraCounts ?? {})[reg.passId] ?? 0) >= extra) {
            Object.assign(updates, teamExtraDeltaForUpdate(reg.passId, extra, -1))
          }
        }
        if (amt > 0 && currentRev >= amt)   updates.revenuePaise                = FieldValue.increment(-amt)
        txn.update(counterRef, updates)

        // RD-DASHBOARD-02 — reverse the ORIGINAL day's confirmed count and revenue,
        // not today's. A January registration cancelled in March must stop January
        // claiming money it no longer has, or the trend chart would permanently
        // disagree with registrationCounters. The cancellation event itself is
        // recorded on today's bucket by the second call, so both "what did January
        // earn?" and "what happened in March?" stay answerable.
        const originalDay = registeredAtMillis(reg.registeredAt)
        if (originalDay !== null) {
          stageDailyStatsIncrement(txn, reg.organizerUid, reg.eventSlug, originalDay, { action: 'reverse_confirm', amountPaise: amt })
        }
        stageDailyStatsIncrement(txn, reg.organizerUid, reg.eventSlug, Date.now(), { action: 'record_cancel' })
      } else if (reg.status === 'pending') {
        if ((counterData.pendingCount ?? 0) > 0) updates.pendingCount = FieldValue.increment(-1)
        if (releaseReservation) Object.assign(updates, buildReservationDeltaForUpdate(reg.passId, -1, teamExtraOf(reg as never)))
        txn.update(counterRef, updates)
      }
    }

    // F4: delete email/phone claim docs only if they belong to this registration;
    //     a re-registration after a prior cancellation would own a newer claim doc.
    if (emailClaimSnap.exists && emailClaimSnap.data()?.registrationId === registrationId) {
      txn.delete(emailClaimRef)
    }
    if (phoneClaimRef && phoneClaimSnap?.exists &&
        phoneClaimSnap.data()?.registrationId === registrationId) {
      txn.delete(phoneClaimRef)
    }
    // RD-PRIVREG-01 — likewise the "one use per email" record (the use itself stays counted).
    if (inviteClaimSnap.exists && inviteClaimSnap.data()?.registrationId === registrationId) {
      txn.delete(inviteClaimRef)
    }
  })
  return { notificationOutboxId: staged }
}

// ─── Restoration ─────────────────────────────────────────────────────────────

export class NotCancelledError extends Error {
  constructor() {
    super('Registration is not cancelled')
    this.name = 'NotCancelledError'
  }
}

export class CapacityBlocksRestoreError extends Error {
  constructor(public readonly reason: 'EVENT_CAPACITY_FULL' | 'PASS_CAPACITY_FULL' | typeof LICENCE_INACTIVE) {
    super(reason)
    this.name = 'CapacityBlocksRestoreError'
  }
}

/**
 * Atomically restores a cancelled registration:
 *   - Verifies ownership and current status === 'cancelled'
 *   - Checks event + pass capacity before restoring
 *   - Sets status = 'confirmed'
 *   - Increments registrationCounters (total + pass)
 */
export async function restoreRegistration(
  registrationId: string,
  organizerUid:   string,
): Promise<void> {
  const regRef = adminDb.collection('registrations').doc(registrationId)
  const teamsOnRestore = await isTeamMembersV2Enabled()   // Phase 9 — capacity method in effect

  await adminDb.runTransaction(async txn => {
    const regSnap = await txn.get(regRef)
    if (!regSnap.exists) throw new RegistrationNotFoundError()

    const reg = regSnap.data() as RegistrationDocument
    if (reg.organizerUid !== organizerUid) throw new UnauthorizedCancellationError()
    if (reg.status !== 'cancelled')        throw new NotCancelledError()
    // RD-B11 D1 — restoring makes the registration CONFIRMED; never for money that was returned.
    const refundBlock = paidApprovalBlock(reg)
    if (refundBlock) throw new PaymentNotApprovableError(refundBlock)

    const counterRef = adminDb.collection('registrationCounters').doc(reg.eventSlug)
    const eventRef   = adminDb.collection('events').doc(reg.eventSlug)
    const licenceRef = adminDb.collection(EVENT_LICENSES_COLLECTION).doc(reg.eventSlug)

    const [counterSnap, eventSnap, licenceSnap] = await Promise.all([
      txn.get(counterRef),
      txn.get(eventRef),
      txn.get(licenceRef),
    ])
    // RD-SA-COMMERCE-P1 — confirming this registration adds a seat: a suspended / cancelled /
    // refunded licence refuses it, read in THIS transaction (serializes with licence actions).
    const licenceBlocked = licenceRegistrationBlock(licenceSnap.data()) !== null

    const counterData = counterSnap.exists
      ? counterSnap.data() as { totalCount?: number; passCounts?: Record<string, number> }
      : null
    const eventData = eventSnap.exists
      ? eventSnap.data() as { totalCapacity?: number | null; pricing?: Record<string, unknown> }
      : null

    // RD-B11 R1 — seats held by paid registrations awaiting approval are taken too.
    // Phase 9 — the event's capacity method and this booking's units under it.
    const restoreUnit  = effectiveCapacityUnit(eventData as { capacityUnit?: unknown } | null, teamsOnRestore)
    const restoreUnits = capacityUnitsFor(restoreUnit, bookingHeadcount(reg as never))
    const { event: totalCount, pass: passCount } = seatsTaken(counterData as CapacityCounter | null, reg.passId, restoreUnit)

    if (licenceBlocked) throw new CapacityBlocksRestoreError(LICENCE_INACTIVE)

    // Event-level capacity check
    const eventCapacity = deriveStoredEventCapacity(eventData)
    if (exceedsCapacity(totalCount, restoreUnits, eventCapacity)) {
      throw new CapacityBlocksRestoreError('EVENT_CAPACITY_FULL')
    }

    // Pass-level capacity check
    const rawPasses = (eventData?.pricing?.passes as Record<string, unknown>[] | undefined) ?? []
    const pass = rawPasses.find(p => p.id === reg.passId)
    const passUnlimited = pass?.unlimited === true
    const passCapacity  = passUnlimited ? null : (typeof pass?.quantity === 'number' ? pass.quantity : null)

    if (exceedsCapacity(passCount, restoreUnits, passCapacity)) {
      throw new CapacityBlocksRestoreError('PASS_CAPACITY_FULL')
    }

    // P1-1: re-validate capacity + restore the sessions released at cancellation,
    // atomically with the status flip. Throws SessionError('SESSION_FULL') (aborts
    // the whole restore) if a still-published session no longer has room.
    const toRestore = Array.isArray(reg.releasedSessions) ? reg.releasedSessions : []
    const sessSnaps = await readSessionSnaps(txn, toRestore)   // last read before writes
    const restored  = applyRestoreWrites(txn, toRestore, sessSnaps)

    txn.update(regRef, {
      status:    'confirmed',
      updatedAt: FieldValue.serverTimestamp(),
      ...(toRestore.length > 0
        ? { selectedSessions: restored, releasedSessions: [], sessionsRestoredAt: FieldValue.serverTimestamp() }
        : {}),
    })

    // Re-confirm: restore the seat + its revenue and release the cancelled slot.
    const restoreUpdate = buildCounterIncrement(reg.eventSlug, reg.passId, { amountPaise: registrationRevenueBasisPaise(reg), teamExtra: teamExtraOf(reg as never) })   // RD-FIN-02 B5 · Phase 9

    // Mirror of cancel: give the ORIGINAL day back its registration and revenue, and
    // un-record the cancellation on today's bucket.
    {
      const originalDay = registeredAtMillis(reg.registeredAt)
      if (originalDay !== null) {
        stageDailyStatsIncrement(txn, reg.organizerUid, reg.eventSlug, originalDay, { action: 'restore', amountPaise: registrationRevenueBasisPaise(reg) })
      }
      stageDailyStatsIncrement(txn, reg.organizerUid, reg.eventSlug, Date.now(), { action: 'unrecord_cancel' })
    }
    if (((counterData as { cancelledCount?: number } | null)?.cancelledCount ?? 0) > 0) {
      restoreUpdate.cancelledCount = FieldValue.increment(-1)
    }
    txn.set(counterRef, restoreUpdate, { merge: true })
  })
}

// ─── Check-in ─────────────────────────────────────────────────────────────────

/**
 * Team Registration 2.0 · Phase 5 — a booking-level check-in or undo on a TEAM booking whose attendance is kept
 * per member. Refused (never half-applied): with teamMembersV2 on, members are checked in individually; and a
 * booking that already has individually admitted members can never have its check-in undone at booking level,
 * flag or not — that would orphan their attendance records.
 */
export class MemberLevelCheckinError extends Error {
  constructor() {
    super('MEMBER_LEVEL_CHECKIN')
    this.name = 'MemberLevelCheckinError'
  }
}

export class CheckInNotAllowedError extends Error {
  constructor(public readonly reason: 'CANCELLED' | 'PENDING' | 'REJECTED' | 'REFUNDED') {
    super(reason)
    this.name = 'CheckInNotAllowedError'
  }
}

export type CheckInOutcome = { status: 'checked_in' | 'already_checked_in' }

/**
 * Atomically checks a registration in (the canonical transactional check-in the
 * bulk job reuses — no batch-level race). Idempotent: a registration already
 * checked in returns `already_checked_in` WITHOUT re-incrementing the counter, so
 * re-processing after an interrupted chunk never double-counts. Throws
 * RegistrationNotFoundError / UnauthorizedCancellationError / CheckInNotAllowedError.
 * Never called inside another transaction.
 */
export async function checkInRegistration(
  registrationId: string,
  organizerUid:   string,
  opts:           { byUid: string; workspaceUid: string; source?: string },
): Promise<CheckInOutcome> {
  const regRef = adminDb.collection('registrations').doc(registrationId)
  const membersOn = await isTeamMembersV2Enabled()

  // RD-CHECKIN-2.0 — captured for the history entry appended after the transaction.
  // Only set on the branch that actually admits someone, so an idempotent repeat
  // writes no second CHECK_IN — a duplicate scan is not a new admission.
  let admitted: { eventSlug: string; identifierValue: string | null } | null = null

  const outcome = await adminDb.runTransaction<CheckInOutcome>(async txn => {
    const regSnap = await txn.get(regRef)
    if (!regSnap.exists) throw new RegistrationNotFoundError()

    const reg = regSnap.data() as RegistrationDocument
    if (reg.organizerUid !== organizerUid) throw new UnauthorizedCancellationError()
    if (reg.checkedIn) return { status: 'already_checked_in' }   // idempotent — no counter change
    // Team Registration 2.0 · Phase 5 — a member-model team is checked in member by member.
    // Final-audit H5 — and, whatever the flag, never once a member's own admission (or a legacy group admission) exists.
    if ((membersOn && (reg as { memberModel?: string }).memberModel === MEMBER_MODEL_V2) || memberAttendanceRecorded(reg as unknown as Record<string, unknown>)) throw new MemberLevelCheckinError()

    // RD-ORGANIZER-01 P0-1: canonical eligibility (shared with the QR scan route).
    const blockReason = checkInBlockReason(reg)
    if (blockReason) throw new CheckInNotAllowedError(blockReason)

    const now = FieldValue.serverTimestamp()
    txn.update(regRef, {
      checkedIn:             true,
      checkedInAt:           now,
      checkedInBy:           opts.byUid,
      checkedInWorkspaceUid: opts.workspaceUid,
      updatedAt:             now,
      ...(opts.source ? { checkedInSource: opts.source } : {}),
    })
    writeCheckinDelta(txn, reg.eventSlug, registrationId, reg.passId, 1)   // GA-5 S3: sharded attendance write
    stageDailyStatsIncrement(txn, reg.organizerUid, reg.eventSlug, Date.now(), { action: 'checkin' })
    admitted = {
      eventSlug: reg.eventSlug,
      identifierValue: (reg as { identifier?: { value?: string } }).identifier?.value ?? null,
    }
    return { status: 'checked_in' }
  })

  // Every admission path writes history, including this canonical helper — so a
  // bulk or programmatic check-in is as reconstructable as a gate scan.
  const record = admitted as { eventSlug: string; identifierValue: string | null } | null
  if (record) {
    // Awaited for the same reason as the undo below it: the history IS the record,
    // and a caller must not be able to observe an admission that has none.
    await appendCheckinHistorySafe({
      registrationId,
      action:       'CHECK_IN',
      eventSlug:    record.eventSlug,
      organizerUid,
      operatorUid:  opts.byUid,
      workspaceUid: opts.workspaceUid,
      method:       toCheckinMethod(opts.source),
      identifierValue: record.identifierValue,
    })
  }

  return outcome
}

// ─── Un-check-in (canonical) ────────────────────────────────────────────────────

export type UncheckInOutcome = { status: 'unchecked' | 'not_checked_in' }

/**
 * RD-ORGANIZER-02 P1: the ONE canonical un-check-in. Both undo entry points (the
 * ticketCode-based /api/checkin/undo and the id-based organizer undo-checkin route) call
 * this so the transaction, counter reversal (same shard as the check-in), idempotency, and
 * audit behaviour are identical. Previously each route hand-rolled the transaction and only
 * one wrote an audit entry. Re-reads inside the transaction (double-undo safe); returns
 * `not_checked_in` idempotently when there is nothing to undo. Never called inside another
 * transaction. Route-level policy (rate-limit, event-lifecycle gate, permission) stays in
 * the routes — this owns only the state mutation + audit.
 */
export async function uncheckInRegistration(
  registrationId: string,
  organizerUid:   string,
  opts:           { byUid: string; workspaceUid: string },
): Promise<UncheckInOutcome> {
  const membersOn = await isTeamMembersV2Enabled()   // Team Registration 2.0 · Phase 5
  const regRef = adminDb.collection('registrations').doc(registrationId)

  // RD-CHECKIN-2.0 — captured INSIDE the transaction, from the state that is about
  // to be cleared. Read afterwards it would already be gone, which is precisely the
  // evidence-loss this history exists to prevent.
  let reverted: {
    eventSlug: string; method: CheckinMethod; identifierValue: string | null
  } | null = null

  const outcome = await adminDb.runTransaction<UncheckInOutcome>(async txn => {
    const snap = await txn.get(regRef)
    if (!snap.exists) throw new RegistrationNotFoundError()
    const reg = snap.data() as RegistrationDocument
    if (reg.organizerUid !== organizerUid) throw new UnauthorizedCancellationError()
    if (!reg.checkedIn) return { status: 'not_checked_in' }   // idempotent — nothing to undo
    // Team Registration 2.0 · Phase 5 — never undo a booking whose attendance is kept per member.
    const mc = (reg as { memberModel?: string; memberCheckin?: { admitted?: number } })
    // Final-audit H5 — whatever the flag: no booking-level undo once member attendance (individual or legacy group) exists.
    if ((membersOn && mc.memberModel === MEMBER_MODEL_V2) || memberAttendanceRecorded(reg as unknown as Record<string, unknown>)) throw new MemberLevelCheckinError()

    reverted = {
      eventSlug: reg.eventSlug,
      method:    toCheckinMethod((reg as { checkedInSource?: unknown }).checkedInSource),
      identifierValue: (reg as { identifier?: { value?: string } }).identifier?.value ?? null,
    }

    txn.update(regRef, {
      checkedIn:       false,
      checkedInAt:     FieldValue.delete(),
      checkedInBy:     FieldValue.delete(),
      checkedInSource: FieldValue.delete(),
      // RD-CHECKIN-AUDIT L3 — written by every check-in (scan / walk-in) beside the three fields above, and
      // left behind by undo: a not-checked-in registration still named the workspace that had admitted it.
      checkedInWorkspaceUid: FieldValue.delete(),
      // Gap B — the handover attribution of an offline admission goes with the admission it described.
      checkedInSyncedBy:     FieldValue.delete(),
      checkedInHandoverId:   FieldValue.delete(),
      checkedInOperatorUnknown: FieldValue.delete(),
      updatedAt:       FieldValue.serverTimestamp(),
    })
    writeCheckinDelta(txn, reg.eventSlug, registrationId, reg.passId, -1)   // same shard as the check-in
    stageDailyStatsIncrement(txn, reg.organizerUid, reg.eventSlug, Date.now(), { action: 'undo_checkin' })
    return { status: 'unchecked' }
  })

  // Identical audit behaviour for every undo entry point (fire-and-forget) — only when a
  // check-in was actually reverted.
  if (outcome.status === 'unchecked') {
    writeAuditEntry(registrationId, 'check_in_undone', opts.byUid, 'organizer', opts.workspaceUid)
      .catch(err => console.error(`[uncheckInRegistration] audit error for ${registrationId}:`, err))

    // ── RD-CHECKIN-2.0 · undo APPENDS, it does not erase ────────────────────
    //
    // The three current-state fields above are still cleared, and that is correct:
    // they describe the CURRENT admission, and leaving a `checkedInAt` on a
    // not-checked-in registration would make every reader, counter and export lie.
    //
    // What was missing is that clearing them used to destroy the ONLY record — the
    // scan path wrote no audit entry at all, so an undo made a check-in
    // unreconstructable. The evidence now lives in an append-only subcollection: a
    // compensating CHECK_IN_UNDO is written beside the original CHECK_IN, and a
    // check-in → undo → check-in sequence reads back as three entries in order.
    const snapshot = reverted as {
      eventSlug: string; method: CheckinMethod; identifierValue: string | null
    } | null
    //
    // AWAITED, unlike the audit entry above. The audit log is a convenience; this
    // is the evidence, and a caller that returns before it lands can be observed —
    // by an operator refreshing, or by a test — in a state where the check-in is
    // reversed and nothing records why. Found exactly that way: this passed alone
    // and failed under a loaded suite, which is the shape of a real race, not a
    // slow test.
    if (snapshot) {
      await appendCheckinHistorySafe({
        registrationId,
        action:       'CHECK_IN_UNDO',
        eventSlug:    snapshot.eventSlug,
        organizerUid,
        operatorUid:  opts.byUid,
        workspaceUid: opts.workspaceUid,
        method:       snapshot.method,
        identifierValue: snapshot.identifierValue,
      })
    }
  }
  return outcome
}

// ─── Audit log ────────────────────────────────────────────────────────────────

/**
 * Writes a single audit entry to registrations/{registrationId}/auditLog.
 * Always fire-and-forget — never called inside a Firestore transaction.
 */
export async function writeAuditEntry(
  registrationId: string,
  action:         AuditAction,
  actor:          string,                         // actorUid — the actual operator (callerUid)
  actorType:      AuditActorType = 'organizer',
  workspaceUid?:  string,                          // workspace the action belongs to
  /**
   * RD-CHECKIN-AUDIT M3 — optional facts about the action (e.g. a walk-in's payment mode, amount, gate
   * reference and complimentary reason). Scalars only, so an entry can never carry a nested blob or a
   * credential-shaped object by accident.
   */
  details?:       Record<string, string | number | boolean | null>,
): Promise<void> {
  await adminDb
    .collection('registrations')
    .doc(registrationId)
    .collection('auditLog')
    .add({
      action,
      actor,
      actorType,
      ...(workspaceUid ? { workspaceUid } : {}),
      ...(details && Object.keys(details).length > 0 ? { details } : {}),
      timestamp: FieldValue.serverTimestamp(),
    })
}

/**
 * Returns all audit entries for a registration, newest first.
 * Loaded in-memory (entries are few; avoids composite index requirement).
 */
export async function getAuditLog(
  registrationId: string,
): Promise<AuditEntry[]> {
  const snap = await adminDb
    .collection('registrations')
    .doc(registrationId)
    .collection('auditLog')
    .get()

  return snap.docs
    .map(doc => ({ id: doc.id, ...doc.data() }) as AuditEntry)
    .sort((a, b) => {
      const at = typeof (a.timestamp as { toMillis?: () => number })?.toMillis === 'function'
        ? (a.timestamp as { toMillis: () => number }).toMillis() : 0
      const bt = typeof (b.timestamp as { toMillis?: () => number })?.toMillis === 'function'
        ? (b.timestamp as { toMillis: () => number }).toMillis() : 0
      return bt - at
    })
}

// ─── Approval / Rejection ────────────────────────────────────────────────────

/** RD-B4 Task 6 — a paid registration cannot be rejected until its refund has completed. */
export class PaymentNotRefundedError extends Error {
  constructor(public readonly reason: PaidRejectionBlock) {
    super(reason === 'REFUND_IN_PROGRESS' ? 'Refund still in progress' : 'Payment not refunded')
    this.name = 'PaymentNotRefundedError'
  }
}

/** RD-B11 D1 — a refunded / refunding paid registration cannot be approved or restored. */
export class PaymentNotApprovableError extends Error {
  constructor(public readonly reason: PaidApprovalBlock) {
    super(reason === 'REFUND_IN_PROGRESS' ? 'Refund in progress' : 'Payment refunded')
    this.name = 'PaymentNotApprovableError'
  }
}

export class NotPendingError extends Error {
  constructor() {
    super('Registration is not in pending status')
    this.name = 'NotPendingError'
  }
}

export class AlreadyRejectedError extends Error {
  constructor() {
    super('Registration is already rejected')
    this.name = 'AlreadyRejectedError'
  }
}

export class CapacityBlocksApprovalError extends Error {
  constructor(public readonly reason: 'EVENT_CAPACITY_FULL' | 'PASS_CAPACITY_FULL' | typeof LICENCE_INACTIVE) {
    super(reason)
    this.name = 'CapacityBlocksApprovalError'
  }
}

/**
 * Atomically approves a pending registration:
 *   - Verifies ownership and current status === 'pending'
 *   - Checks event + pass capacity before confirming (manual-approval mode does
 *     NOT reserve capacity at creation, so it must be enforced here — identical
 *     guarantees to restoreRegistration())
 *   - Sets status = 'confirmed'
 *   - Increments registrationCounters (the counter was not incremented at creation)
 */
export async function approveRegistration(
  registrationId: string,
  organizerUid:   string,
): Promise<void> {
  const regRef = adminDb.collection('registrations').doc(registrationId)
  const teamsOnApprove = await isTeamMembersV2Enabled()   // Phase 9 — capacity method in effect

  await adminDb.runTransaction(async txn => {
    // ── reads ──
    // PL-A8C — the approval confirmation's outbox message, read with the registration (before any write)
    const confirmRef = attendeeOutboxRef(confirmationOutboxId(registrationId))
    const [regSnap, confirmOutboxSnap] = await Promise.all([txn.get(regRef), txn.get(confirmRef)])
    if (!regSnap.exists) throw new RegistrationNotFoundError()

    const reg = regSnap.data() as RegistrationDocument
    if (reg.organizerUid !== organizerUid) throw new UnauthorizedCancellationError()
    if (reg.status !== 'pending')          throw new NotPendingError()
    // RD-B11 D1 — a refund changes only paymentStatus, so a refunded / refunding registration is
    // still 'pending'; approving it would confirm a ticket for money that went back. Refused before
    // any write (counters unchanged).
    const refundBlock = paidApprovalBlock(reg)
    if (refundBlock) throw new PaymentNotApprovableError(refundBlock)

    const counterRef = adminDb.collection('registrationCounters').doc(reg.eventSlug)
    const eventRef   = adminDb.collection('events').doc(reg.eventSlug)
    const licenceRef = adminDb.collection(EVENT_LICENSES_COLLECTION).doc(reg.eventSlug)
    // F-01 — this registration's settlement transaction, read in THIS transaction: an approval hold on it
    // is removed atomically with the confirmation (serializes with the credit and the release job).
    const ptxRef     = adminDb.collection('platformTransactions').doc(`ptx_${registrationId}`)

    const [counterSnap, eventSnap, licenceSnap, ptxSnap] = await Promise.all([
      txn.get(counterRef),
      txn.get(eventRef),
      txn.get(licenceRef),
      txn.get(ptxRef),
    ])
    // RD-SA-COMMERCE-P1 — confirming this registration adds a seat: a suspended / cancelled /
    // refunded licence refuses it, read in THIS transaction (serializes with licence actions).
    const licenceBlocked = licenceRegistrationBlock(licenceSnap.data()) !== null

    const counterData = counterSnap.exists
      ? counterSnap.data() as { totalCount?: number; passCounts?: Record<string, number> }
      : null
    const eventData = eventSnap.exists
      ? eventSnap.data() as { totalCapacity?: number | null; pricing?: Record<string, unknown> }
      : null

    if (licenceBlocked) throw new CapacityBlocksApprovalError(LICENCE_INACTIVE)

    // RD-B11 R1 — a paid registration whose seat was RESERVED at settlement already holds it: the
    // approval converts the reservation (no second capacity check, no double count). Anything else
    // (a free pending registration, or a paid one settled before reservations existed) is checked
    // against confirmed + reserved seats.
    const reserved = reg.capacityReserved === true
    if (!reserved) {
      // Phase 9 — the event's capacity method and this booking's units under it.
      const approveUnit  = effectiveCapacityUnit(eventData as { capacityUnit?: unknown } | null, teamsOnApprove)
      const approveUnits = capacityUnitsFor(approveUnit, bookingHeadcount(reg as never))
      const { event: totalCount, pass: passCount } = seatsTaken(counterData as CapacityCounter | null, reg.passId, approveUnit)

      // Event-level capacity check
      const eventCapacity = deriveStoredEventCapacity(eventData)
      if (exceedsCapacity(totalCount, approveUnits, eventCapacity)) {
        throw new CapacityBlocksApprovalError('EVENT_CAPACITY_FULL')
      }

      // Pass-level capacity check
      const rawPasses = (eventData?.pricing?.passes as Record<string, unknown>[] | undefined) ?? []
      const pass = rawPasses.find(p => p.id === reg.passId)
      const passUnlimited = pass?.unlimited === true
      const passCapacity  = passUnlimited ? null : (typeof pass?.quantity === 'number' ? pass.quantity : null)

      if (exceedsCapacity(passCount, approveUnits, passCapacity)) {
        throw new CapacityBlocksApprovalError('PASS_CAPACITY_FULL')
      }
    }

    // ── writes ──
    txn.update(regRef, {
      status:    'confirmed',
      updatedAt: FieldValue.serverTimestamp(),
      ...(reserved ? { capacityReserved: false } : {}),
      // RD-B11 D2 — the approval WhatsApp is QUEUED durably with the approval itself; the route
      // sends it right after the response and the registration-bulk cron sends anything left
      // queued (lib/registrations/approvalWhatsApp). One attempt per registration, never two.
      approvalWhatsAppState: 'queued',
      approvalWhatsAppAt:    FieldValue.serverTimestamp(),
    })
    // PL-A8C — the attendee's approval email is OWED from the instant 'confirmed' commits: staged here (references only,
    // read-then-create). A repeated approval is refused above (NotPendingError) before any write; a concurrent one
    // serializes on the registration and finds it confirmed. A rejection never reaches this transaction.
    stageAttendeeNotification(txn, confirmRef.id, confirmOutboxSnap,
      { kind: 'attendee', notification: 'registration_approved', registrationId })

    // F-01 — the approval restriction on the money ends with the approval: the approval hold is removed and
    // the row returns to 'pending' (the normal release on its ORIGINAL paidAt + holdHours) unless a refund
    // review or manual-refund hold still holds it. No row yet ⇒ nothing to do (the credit will see 'confirmed').
    const approvalRelease = releaseStateOnApproval(ptxSnap.exists ? ptxSnap.data() : null)
    if (approvalRelease) {
      txn.update(ptxRef, {
        approvalHold: FieldValue.delete(),
        ...(approvalRelease.releaseStatus ? { releaseStatus: approvalRelease.releaseStatus } : {}),
        approvalHoldRemovedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      })
    }

    // Count this registration now that it's confirmed: seat + revenue in, and
    // release the pending slot it held.
    const approveUpdate = buildCounterIncrement(reg.eventSlug, reg.passId, { amountPaise: registrationRevenueBasisPaise(reg), teamExtra: teamExtraOf(reg as never) })   // RD-FIN-02 B5 · Phase 9
    if (reserved) {
      // The reserved seat becomes the confirmed one. Nested-map form: applied with set({ merge }).
      approveUpdate.reservedCount      = FieldValue.increment(-1)
      approveUpdate.reservedPassCounts = { [reg.passId]: FieldValue.increment(-1) }
      // Phase 9 — the team's reserved people become confirmed ones too.
      Object.assign(approveUpdate, teamExtraDelta(reg.passId, teamExtraOf(reg as never), -1, 'reserved'))
    }

    // Attributed to TODAY: a manually approved registration becomes real revenue on
    // the day it is approved, which is the day the organizer can act on it.
    stageDailyStatsIncrement(txn, reg.organizerUid, reg.eventSlug, Date.now(), { action: 'approve', amountPaise: registrationRevenueBasisPaise(reg) })
    if (((counterData as { pendingCount?: number } | null)?.pendingCount ?? 0) > 0) {
      approveUpdate.pendingCount = FieldValue.increment(-1)
    }
    txn.set(counterRef, approveUpdate, { merge: true })
  })
}

/**
 * Rejects a pending registration:
 *   - Verifies ownership and current status === 'pending'
 *   - Sets status = 'rejected'
 *   - Does NOT touch the counter (pending registrations were never counted)
 */
export async function rejectRegistration(
  registrationId: string,
  organizerUid:   string,
  /**
   * EMAIL-REL-1 — `reason` is stored on the registration (`rejection.reason`; it used to live only in the email), and
   * `notifyAttendee` stages the attendee's rejection notice on the durable outbox IN this transaction.
   */
  opts: { reason?: string | null; notifyAttendee?: boolean } = {},
): Promise<{ notificationOutboxId: string | null }> {
  const regRef = adminDb.collection('registrations').doc(registrationId)
  const noticeRef = opts.notifyAttendee ? attendeeOutboxRef(rejectionOutboxId(registrationId)) : null
  const reason = typeof opts.reason === 'string' && opts.reason.trim() ? opts.reason.trim().slice(0, 500) : null
  let staged: string | null = null

  await adminDb.runTransaction(async txn => {
    staged = null
    const regSnap = await txn.get(regRef)
    if (!regSnap.exists) throw new RegistrationNotFoundError()

    const reg = regSnap.data() as RegistrationDocument
    if (reg.organizerUid !== organizerUid) throw new UnauthorizedCancellationError()
    if (reg.status === 'rejected') throw new AlreadyRejectedError()
    if (reg.status !== 'pending')  throw new NotPendingError()
    // RD-B4 Task 6 — read in THIS transaction, so it serializes with the refund claim / finalizer.
    const paidBlock = paidRejectionBlock(reg)
    if (paidBlock) throw new PaymentNotRefundedError(paidBlock)

    // P1-1: a pending registration may already hold session seats (allocated at
    // submit) — release them atomically with the rejection.
    const held     = Array.isArray(reg.selectedSessions) ? reg.selectedSessions : []
    const sessSnaps = await readSessionSnaps(txn, held)
    // RD-B11 R1 — release a reserved seat exactly once (the flag is cleared in this same write).
    const releaseReservation = reg.capacityReserved === true
    // EMAIL-REL-1 — the notice's outbox document, read in the read phase (read-then-create)
    const noticeSnap = noticeRef ? await txn.get(noticeRef) : null

    if (noticeRef && noticeSnap && stageAttendeeNotification(txn, noticeRef.id, noticeSnap, {
      kind: 'attendee', notification: 'registration_rejected', registrationId,
    })) staged = noticeRef.id
    txn.update(regRef, {
      status:    'rejected',
      updatedAt: FieldValue.serverTimestamp(),
      rejection: { reason, at: FieldValue.serverTimestamp() },
      ...(releaseReservation ? { capacityReserved: false } : {}),
      ...(held.length > 0
        ? { selectedSessions: [], releasedSessions: held, sessionsReleasedAt: FieldValue.serverTimestamp() }
        : {}),
    })
    applyReleaseWrites(txn, held, sessSnaps)

    // Pending → rejected: release the pending slot (never counted into
    // totalCount/revenue) and record the rejection. Balanced by construction
    // (creation incremented pendingCount); reconciliation heals any drift.
    txn.set(
      adminDb.collection('registrationCounters').doc(reg.eventSlug),
      {
        pendingCount:  FieldValue.increment(-1),
        rejectedCount: FieldValue.increment(1),
        updatedAt:     FieldValue.serverTimestamp(),
        ...(releaseReservation ? buildReservationDelta(reg.passId, -1, teamExtraOf(reg as never)) : {}),
      },
      { merge: true },
    )
  })
  return { notificationOutboxId: staged }
}

// ─── Reads ────────────────────────────────────────────────────────────────────

export async function getRegistration(
  registrationId: string,
): Promise<RegistrationDocument | null> {
  const snap = await adminDb.collection('registrations').doc(registrationId).get()
  if (!snap.exists) return null
  return snap.data() as RegistrationDocument
}
