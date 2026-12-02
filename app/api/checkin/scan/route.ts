// POST /api/checkin/scan
//
// Validates a ticket code and marks the registration as checked-in.
// Requires organizer authentication — only the event owner can check people in.
//
// Security:
//   1. Token verified server-side via Firebase Admin Auth.
//   2. Registration loaded from Firestore by ticketCode query — never trusts client.
//   3. Ownership verified: reg.organizerUid must equal authenticated uid.
//   4. Double-entry prevention: checkedIn flag checked before write.
//   5. Event lifecycle checked: only published/registration_closed/completed events
//      accept check-ins.  draft, unpublished, cancelled, archived all rejected.

import { NextRequest, NextResponse }   from 'next/server'
import { FieldValue }                   from 'firebase-admin/firestore'
import { adminDb }                      from '@/lib/firebase/admin'
import { writeCheckinDelta }            from '@/lib/firebase/firestore/registrationCounters'
import { stageDailyStatsIncrement }     from '@/lib/dashboard/dailyStatsAdmin'
import { authorizeWorkspace }           from '@/lib/team/workspace'
import { isEventSlugInScope }           from '@/lib/team/eventScope'
import { isEventOpenForCheckin }        from '@/lib/checkin/readiness'
import { appendCheckinHistorySafe, toCheckinMethod, normalizeDeviceScannedAt } from '@/lib/checkin/history'
import { verifyHandoverForScan }        from '@/lib/checkin/handover'
import { checkRateLimit }               from '@/lib/rateLimit'
import { enqueueWebhook }                from '@/lib/integrations/webhooks'
import { crmRecordCheckIn }              from '@/lib/crm/service'
import { consumeIdentifier, allocateIdentifier } from '@/lib/identifiers/engine'
import { resolveIdentifierConfig }      from '@/lib/identifiers/config'
import { IdentifierError }              from '@/lib/identifiers/types'
import { checkInBlockReason, type CheckInBlockReason } from '@/lib/registrations/checkinEligibility'
import type { RegistrationDocument }    from '@/lib/registrations/types'
import { memberClaimFor, admitMember, type MemberTicketInfo } from '@/lib/checkin/memberCheckin'
import { memberAttendanceRecorded } from '@/lib/registrations/teamMembers'

// ─── Response types ───────────────────────────────────────────────────────────

export interface CheckInResult {
  success:         boolean
  alreadyCheckedIn?: boolean
  attendee?: {
    name:     string
    passName: string
  }
  eventName?:   string
  checkedInAt?: string          // ISO string
  error?:       string
  /**
   * Team Registration 2.0 · Phase 6 — on an "already checked in" answer to an OFFLINE replay: the stored admission
   * carries this request's idempotency key, i.e. it IS this scan (its first answer was lost in transit), not a
   * second scan by someone else. The gate shows it as synced rather than as a duplicate.
   */
  sameScan?:    boolean
  /**
   * RD-CHECKIN-BIB-01 — set when this event issues identifiers and THIS attendee
   * has none. The caller may collect one and retry with `identifierValue`, or retry
   * with `skipIdentifier: true` to check the attendee in without one
   * (RD-CHECKIN-ID-OPT-02: identifiers are optional at check-in). Nothing is written
   * until one of those retries.
   */
  requiresIdentifier?: boolean
  /** RD-CHECKIN-ID-OPT-02 — always true with `requiresIdentifier`: the prompt may be skipped. */
  identifierOptional?: boolean
  /** The organizer's configured label ("Bib Number", "Member ID", …). Never hardcoded. */
  identifierLabel?:    string
  /** The value that was assigned as part of this check-in, when one was. */
  identifierValue?:    string
  /** Team Registration 2.0 · Phase 5 — set when the code was a team member's: who, which team, which booking. */
  member?:             MemberTicketInfo
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function POST(req: NextRequest): Promise<NextResponse<CheckInResult>> {
  // ── Auth ──────────────────────────────────────────────────────────────────
  const authz = await authorizeWorkspace(req, 'checkin')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const uid       = authz.workspaceUid    // authorization / ownership scope
  const callerUid = authz.callerUid       // attribution: the actual operator

  // ── Rate limit: 120 scans per minute per operator within a workspace ───────
  // Keyed by workspace+operator so one staff member can't exhaust the whole
  // workspace's quota; each operator gets their own 120/min budget.
  const rl = checkRateLimit(`${uid}:${callerUid}`, 'checkin', 120, 60 * 1000)
  if (rl.limited) {
    return NextResponse.json(
      { success: false, error: 'Too many scan requests. Please slow down.' },
      {
        status: 429,
        headers: {
          'Retry-After':       String(Math.ceil((rl.resetAt - Date.now()) / 1000)),
          'X-RateLimit-Limit': '120',
          'X-RateLimit-Reset': String(rl.resetAt),
        },
      },
    )
  }

  // ── Parse body ────────────────────────────────────────────────────────────
  let ticketCode: string
  let source: string | undefined
  let expectedEventSlug: string | undefined
  let identifierValue: string | undefined
  let skipIdentifier = false
  let rawScannedAt: unknown
  let rawHandoverId: unknown
  let rawOriginalOperatorUid: unknown
  // Team Registration 2.0 · Phase 6 — an offline replay's own identity. Evidence (and a consistency check for
  // memberId); never used to find a ticket, a member or an operator.
  let replayMemberId: string | null = null
  let idempotencyKey: string | null = null
  let deviceId: string | null = null
  let gateSessionId: string | null = null
  try {
    const body = await req.json() as {
      ticketCode?: unknown; source?: unknown; eventSlug?: unknown; identifierValue?: unknown; skipIdentifier?: unknown
      scannedAt?: unknown; handoverId?: unknown; originalOperatorUid?: unknown
      memberId?: unknown; idempotencyKey?: unknown; deviceId?: unknown; gateSessionId?: unknown
    }
    const token = (v: unknown, re: RegExp) => (typeof v === 'string' && re.test(v) ? v : null)
    replayMemberId = token(body.memberId, /^[A-Za-z0-9_-]{1,160}$/)
    idempotencyKey = token(body.idempotencyKey, /^[A-Za-z0-9-]{8,64}$/)
    deviceId       = token(body.deviceId, /^[A-Za-z0-9-]{8,64}$/)
    gateSessionId  = token(body.gateSessionId, /^[A-Za-z0-9-]{8,64}$/)
    // RD-CHECKIN-AUDIT Gap B — a removed operator's queued scan, replayed under an approved handover. Both are
    // CLAIMS until verifyHandoverForScan matches them against the stored approval below.
    rawHandoverId          = body.handoverId
    rawOriginalOperatorUid = body.originalOperatorUid
    // RD-CHECKIN-AUDIT M2 — an offline replay's device scan time. Evidence for the history record ONLY:
    // it decides nothing here, and `checkedInAt` stays the server's own commit time.
    rawScannedAt = body.scannedAt
    if (typeof body.ticketCode !== 'string' || !body.ticketCode.trim()) {
      return NextResponse.json({ success: false, error: 'MISSING_TICKET_CODE' }, { status: 400 })
    }
    ticketCode = body.ticketCode.trim().toUpperCase()
    source     = typeof body.source === 'string' ? body.source.trim() : undefined
    // RD-CHECKIN-BIB-01 — the identifier the operator typed, when the previous
    // attempt reported one was required. Length-capped here only to keep an absurd
    // payload out of the engine; the ENGINE owns format, range and uniqueness.
    identifierValue = typeof body.identifierValue === 'string' && body.identifierValue.trim()
      ? body.identifierValue.trim().slice(0, 64)
      : undefined
    // RD-CHECKIN-ID-OPT-02 — the operator chose "check in without one". Strictly `true`;
    // a typed value still wins (it is validated by the engine exactly as before).
    skipIdentifier = body.skipIdentifier === true
    // Optional (backward-compatible): the gate the operator is running. When
    // present, the scanned ticket must belong to THIS event — otherwise a ticket
    // for another of the same organizer's events would open this gate.
    expectedEventSlug = typeof body.eventSlug === 'string' && body.eventSlug.trim()
      ? body.eventSlug.trim()
      : undefined
  } catch {
    return NextResponse.json({ success: false, error: 'INVALID_BODY' }, { status: 400 })
  }

  // ── Team Registration 2.0 · Phase 5 — a MEMBER's code ─────────────────────
  // With teamMembersV2 on, a code whose claim names a member admits THAT member only (lib/checkin/memberCheckin),
  // verified end to end from server records. It never reaches the booking query below — a member code can admit
  // one person or nobody, never a whole team. Every other code continues exactly as before.
  const memberClaim = await memberClaimFor(ticketCode)
  const isOfflineReplay = toCheckinMethod(source) === 'offline'
  // Final-audit · old offline queue — a scan queued BEFORE member-level check-in carries only the code (no memberId).
  // For a member-model booking that code is the LEADER's: admitting member 1 alone would silently drop the rest of the
  // team; admitting the whole team would bypass member-level check-in. Neither is guessed — the replay is refused
  // (409), so the device keeps it as a CONFLICT with its original operator, device and scan time, for review / rescan.
  if (memberClaim && isOfflineReplay && !replayMemberId) {
    return NextResponse.json({ success: false, error: 'MEMBER_SCAN_REQUIRED' }, { status: 409 })
  }
  if (memberClaim) {
    const out = await admitMember({
      claim: memberClaim, ticketCode, ctx: authz, expectedEventSlug, source,
      // Phase 6 — an offline member scan: the device's evidence, verified or recorded beside the admission.
      ...(isOfflineReplay ? { offline: {
        memberId: replayMemberId, idempotencyKey, deviceId, gateSessionId,
        deviceScannedAt: normalizeDeviceScannedAt(rawScannedAt, Date.now()),
        handover: rawHandoverId !== undefined && rawHandoverId !== null ? { id: rawHandoverId, originalOperatorUid: rawOriginalOperatorUid } : null,
      } } : {}),
    })
    if (out.kind === 'refused') return NextResponse.json({ success: false, error: out.error }, { status: out.status })
    return NextResponse.json({
      success: true, alreadyCheckedIn: out.kind === 'already',
      attendee: { name: out.name, passName: out.passName }, eventName: out.eventName,
      checkedInAt: out.at ?? undefined, member: out.info,
      ...(out.kind === 'already' && out.sameScan ? { sameScan: true } : {}),
    })
  }
  // Phase 6 — a scan the device recorded as ONE MEMBER's (it names the member) is never replayed as a booking-level
  // admission. If the server no longer resolves the code to a member (the feature was switched off, or the member
  // record is gone) the scan is refused and stays on the device as a conflict — it never admits a whole team.
  if (replayMemberId) {
    return NextResponse.json({ success: false, error: 'MEMBER_CHECKIN_UNAVAILABLE' }, { status: 409 })
  }

  // ── Lookup registration by ticketCode ─────────────────────────────────────
  // ticketCode is indexed via ticketCodeClaims — query registrations directly
  const regSnap = await adminDb
    .collection('registrations')
    .where('ticketCode', '==', ticketCode)
    .limit(1)
    .get()

  if (regSnap.empty) {
    return NextResponse.json({ success: false, error: 'TICKET_NOT_FOUND' }, { status: 404 })
  }

  const regDoc  = regSnap.docs[0]
  const reg     = regDoc.data() as RegistrationDocument
  const regRef  = regDoc.ref

  // ── Ownership check (never trust client for this) ─────────────────────────
  if (reg.organizerUid !== uid) {
    return NextResponse.json({ success: false, error: 'UNAUTHORIZED' }, { status: 403 })
  }

  // ── Event-scope check ─────────────────────────────────────────────────────
  // A ticket only admits at its OWN event's gate. Cross-organizer is already
  // blocked above; this closes the same-organizer cross-event case (an Event B
  // ticket must not open the Event A gate). Mirrors the event-scoped offline
  // cache and the session check-in EVENT_MISMATCH guard.
  if (expectedEventSlug && reg.eventSlug !== expectedEventSlug) {
    return NextResponse.json({ success: false, error: 'WRONG_EVENT' }, { status: 422 })
  }

  // ── Staff event assignment (RD-CHECKIN-STAFF-01) ──────────────────────────
  // The check above is a CLIENT-DECLARED gate and is optional, so on its own it
  // cannot contain an operator: omitting `eventSlug` skips it entirely. This one
  // is derived from the caller's own team record and the registration's real
  // event, so it cannot be sidestepped from the request. A gate operator assigned
  // to Event A is refused an Event B ticket even if the client sends nothing.
  if (!await isEventSlugInScope(authz, reg.eventSlug)) {
    return NextResponse.json({ success: false, error: 'EVENT_NOT_ASSIGNED' }, { status: 403 })
  }

  // ── Offline handover (RD-CHECKIN-AUDIT Gap B) ─────────────────────────────
  // A replay that names a handover is admitted ONLY as that approval allows: same workspace, the
  // registration's own event, the approved original operator, a ticket the approval lists, the approver as
  // the caller (still holding `registrations`), not expired. Then the admission is attributed to the ORIGINAL
  // operator and the caller is recorded as the one who synchronised it. Refusals are 422 so the gate lists
  // them as conflicts rather than retrying them as a credential problem.
  let handover: { id: string; originalOperatorUid: string | null; approvedBy: string; reason: string } | null = null
  if (rawHandoverId !== undefined && rawHandoverId !== null) {
    if (toCheckinMethod(source) !== 'offline') {
      return NextResponse.json({ success: false, error: 'HANDOVER_INVALID' }, { status: 422 })
    }
    const check = await verifyHandoverForScan({
      handoverId: rawHandoverId, ctx: authz, eventSlug: reg.eventSlug,
      originalOperatorUid: rawOriginalOperatorUid, ticketCode, nowMs: Date.now(),
    })
    if (!check.ok) return NextResponse.json({ success: false, error: check.error }, { status: 422 })
    handover = {
      id: rawHandoverId as string, originalOperatorUid: check.record.originalOperatorUid,
      approvedBy: check.record.approvedBy, reason: check.record.reason,
    }
  }
  /**
   * Who admitted this person at the gate: the caller — or, under a handover, the removed original operator.
   * NULL only under a legacy (unattributed) handover: an older build never recorded the operator, and the
   * admission says so (`checkedInOperatorUnknown`) instead of naming anyone — least of all the approver.
   */
  const admittedBy: string | null = handover ? handover.originalOperatorUid : callerUid

  // ── Registration status and payment eligibility ──────────────────────────
  // RD-ORGANIZER-01 P0-1: use the ONE canonical eligibility rule shared with the
  // bulk / canonical checkInRegistration path (lib/registrations/checkinEligibility).
  // This closes the prior gap where a `rejected` registration was admitted at the QR
  // gate while the bulk path blocked it. Cancelled/pending/refunded keep their exact
  // error codes; rejected now returns REGISTRATION_REJECTED.
  const errorByReason: Record<CheckInBlockReason, string> = {
    CANCELLED: 'REGISTRATION_CANCELLED',
    PENDING:   'REGISTRATION_PENDING',
    REJECTED:  'REGISTRATION_REJECTED',
    REFUNDED:  'REGISTRATION_REFUNDED',
  }
  const blockReason = checkInBlockReason(reg)
  if (blockReason) {
    return NextResponse.json({ success: false, error: errorByReason[blockReason] }, { status: 422 })
  }

  // ── Already checked in ────────────────────────────────────────────────────
  if (reg.checkedIn) {
    const checkedInAt = reg.checkedInAt
      ? (() => {
          const ts = reg.checkedInAt as { toDate?: () => Date }
          return ts.toDate ? ts.toDate().toISOString() : null
        })()
      : null

    return NextResponse.json({
      success:         true,
      alreadyCheckedIn: true,
      attendee:        { name: reg.attendee.name, passName: reg.passName },
      eventName:       reg.eventName,
      checkedInAt:     checkedInAt ?? undefined,
      // Phase 6 — this very scan, replayed after its first answer was lost.
      ...(idempotencyKey && (reg as { checkedInIdempotencyKey?: string }).checkedInIdempotencyKey === idempotencyKey ? { sameScan: true } : {}),
    })
  }

  // ── Event lifecycle check ─────────────────────────────────────────────────
  // Must be published, registration_closed, or completed. All other states
  // (draft, unpublished, cancelled, archived, or doc missing) reject here.
  // RD-CHECKIN-2.0 — the ONE event-readiness rule, shared with every other
  // check-in surface (lib/checkin/readiness.ts). The scan path knows only the slug,
  // so it uses the slug variant; both call the same lifecycle + moderation check.
  if (!await isEventOpenForCheckin(reg.eventSlug)) {
    return NextResponse.json({ success: false, error: 'EVENT_NOT_ACCEPTING_CHECKINS' }, { status: 422 })
  }

  // ── Identifier gate (RD-CHECKIN-BIB-01) ───────────────────────────────────
  //
  // Runs AFTER every eligibility check and BEFORE the check-in transaction, which
  // is what makes the ordering requirement true: a typed identifier is assigned (or
  // refused) before the attendee is marked present, and an ineligible attendee is
  // rejected before we would have offered an identifier at all. Skipping the prompt
  // (`skipIdentifier`) admits without one — RD-CHECKIN-ID-OPT-02.
  //
  // ORDER IS THE ATOMICITY STORY. `allocateIdentifier` runs its own Firestore
  // transaction (lock read + write + registration mirror). Assigning FIRST means:
  //   • assignment fails  → we return here; the attendee is NOT checked in.
  //   • check-in fails    → the identifier stays assigned. That is deliberate and
  //     safe: it belongs to this attendee, a retry finds it present, skips the
  //     prompt, and completes. The alternative — folding both into one
  //     transaction — would mean reimplementing the identifier engine, which owns
  //     locks, pools, reuse policy and history.
  //
  // The identifier value is the ONLY thing taken from the request here. The
  // registration was resolved from the ticket code and the event from the stored
  // document, so an operator can name a value, never a victim.
  let assignedIdentifier: string | undefined

  // RD-CHECKIN-ID-OPT-01 — the gate applies only to an event whose organizer SET UP
  // identifiers (a stored, enabled config). An event that never configured them used to
  // resolve to the behaviour-compatible default (`enabled: true`) and so blocked EVERY
  // check-in behind "Enter Identifier" — conferences included. Same guard as
  // autoAssignIfEnabled (lib/identifiers/engine.ts): `isStored && enabled`.
  const { config: idConfig, isStored: idConfigured } = await resolveIdentifierConfig(reg.eventSlug)
  if (idConfigured && idConfig.enabled) {
    const existing = (reg as { identifier?: { value?: string } }).identifier
    const hasIdentifier = typeof existing?.value === 'string' && existing.value.length > 0

    // RD-CHECKIN-ID-OPT-02 — identifiers are OPTIONAL at check-in (approved product
    // decision): the operator is offered the prompt, and may skip it. Skipping assigns
    // nothing and leaves the attendee's identifier empty; existing identifiers, the
    // engine's duplicate/range/blocked validation of a TYPED value, and every
    // authorization and eligibility check above are unchanged.
    if (!hasIdentifier && !(skipIdentifier && !identifierValue)) {
      // Nothing typed yet → offer the prompt, and stop. This is the "show the popup"
      // signal; no write of any kind has happened. The error code is kept for every
      // existing client; `identifierOptional` tells it the prompt may be skipped.
      if (!identifierValue) {
        return NextResponse.json({
          success: false,
          error:   'IDENTIFIER_REQUIRED',
          requiresIdentifier: true,
          identifierOptional: true,
          identifierLabel:    idConfig.label,
          attendee:  { name: reg.attendee.name, passName: reg.passName },
          eventName: reg.eventName,
        }, { status: 422 })
      }

      try {
        const allocated = await allocateIdentifier({
          eventSlug:      reg.eventSlug,
          registrationId: regDoc.id,
          actor:          callerUid,      // attribution: the operator at the gate
          source:         'manual',       // an operator typed it
          explicitValue:  identifierValue,
          // RD-EVENT-19A · from the registration already resolved from the ticket
          // code — no extra read, and never from the request. It only decides
          // which pool records the value the operator typed.
          passId:         reg.passId ?? null,
        })
        assignedIdentifier = allocated.value
      } catch (err) {
        // The engine is the authority on duplicate / blocked / retired / range /
        // manual-override-disabled. Its codes are surfaced verbatim so the operator
        // is told which one it was, and the attendee stays NOT checked in.
        const code = err instanceof IdentifierError ? err.code : 'IDENTIFIER_ASSIGN_FAILED'
        if (!(err instanceof IdentifierError)) {
          console.error('[scan] identifier allocation failed:', err)
        }
        return NextResponse.json({
          success: false,
          error:   code,
          requiresIdentifier: true,
          identifierOptional: true,
          identifierLabel:    idConfig.label,
        }, { status: 422 })
      }
    }
  }

  // ── Perform check-in atomically ───────────────────────────────────────────
  const now = FieldValue.serverTimestamp()

  // ═══ THE TRANSACTION'S VERDICT IS THE ANSWER (RD-CHECKIN-2.0) ═════════════
  //
  // This used to be a bare `await runTransaction(...)` whose result was discarded,
  // and the response below always said `alreadyCheckedIn: false`. The DATA was
  // never at risk — the re-read inside the transaction has always meant exactly one
  // admission and exactly one counter increment — but under a genuine race the
  // ROUTE lied: three devices scanning the same person at the same instant all
  // received "Check-in successful", and every one of them would have appended a
  // CHECK_IN to the history.
  //
  // Found by the concurrency test rather than by reading, because the losing
  // branches are invisible until two callers actually collide. The transaction now
  // reports whether it admitted anyone, and everything after it follows that.
  //
  // RD-CHECKIN-AUDIT M1 — ELIGIBILITY IS RE-DECIDED ON THE FRESH DOCUMENT, inside the transaction.
  // The check above ran on the read that FOUND the ticket; a refund or cancellation committing between that
  // read and this transaction used to be admitted anyway, because only `checkedIn` was re-checked here.
  // The same canonical rule now runs on the transaction's own read (the pattern session check-in already
  // used — lib/sessions/service.sessionCheckIn), so the admission and the eligibility are one decision.
  type Verdict = { kind: 'admitted' } | { kind: 'already' } | { kind: 'blocked'; reason: CheckInBlockReason } | { kind: 'member_level' }
  const verdict = await adminDb.runTransaction<Verdict>(async txn => {
    // Re-read inside transaction to prevent double check-in under concurrent load
    const freshSnap = await txn.get(regRef)
    const fresh     = freshSnap.data() as RegistrationDocument
    if (fresh.checkedIn) return { kind: 'already' }  // already done — idempotent
    // Final-audit H5 — a booking whose attendance is kept per member is never admitted at booking level (flag off).
    if (memberAttendanceRecorded(fresh as unknown as Record<string, unknown>)) return { kind: 'member_level' }
    const freshBlock = checkInBlockReason(fresh)
    if (freshBlock) return { kind: 'blocked', reason: freshBlock }

    txn.update(regRef, {
      checkedIn:             true,
      checkedInAt:           now,
      // the operator who scanned (attribution) — never the handover approver; never invented
      ...(admittedBy ? { checkedInBy: admittedBy } : { checkedInOperatorUnknown: true }),
      checkedInWorkspaceUid: uid,         // the workspace the action belongs to
      updatedAt:             now,
      ...(source ? { checkedInSource: source } : {}),
      // Gap B — beside, never instead of, the original operator.
      ...(handover ? { checkedInSyncedBy: callerUid, checkedInHandoverId: handover.id } : {}),
      // Phase 6 — which offline scan this was, so a lost-answer retry is recognised as the same scan.
      ...(isOfflineReplay && idempotencyKey ? { checkedInIdempotencyKey: idempotencyKey } : {}),
    })

    // Increment attendance counters (event-level + per-pass) atomically — GA-5 S3:
    // routed to the registration's shard so mass gate scanning spreads the writes.
    writeCheckinDelta(txn, reg.eventSlug, regRef.id, reg.passId, 1)
    // RD-DASHBOARD-02 — same transaction as the attendance shard, so the dashboard's
    // "checked in today" can never disagree with the counter it is drawn from.
    // `uid` is the workspace, which is what the dashboard aggregates by.
    stageDailyStatsIncrement(txn, uid, reg.eventSlug, Date.now(), { action: 'checkin' })
    return { kind: 'admitted' }
  })

  // ── Became ineligible mid-scan (M1) ───────────────────────────────────────
  // Refunded / cancelled / rejected / pending by the time the transaction read it. Nothing was written —
  // the same answer, with the same code, the pre-check gives.
  if (verdict.kind === 'blocked') {
    return NextResponse.json({ success: false, error: errorByReason[verdict.reason] }, { status: 422 })
  }
  if (verdict.kind === 'member_level') {
    return NextResponse.json({ success: false, error: 'MEMBER_LEVEL_CHECKIN' }, { status: 409 })
  }

  // ── Lost the race ─────────────────────────────────────────────────────────
  // Somebody else admitted this attendee between the pre-check above and the
  // transaction. That is the ALREADY CHECKED IN state, and it must be reported as
  // one — with the ORIGINAL timestamp, re-read from the document the winner wrote.
  // No history entry is appended here: there was one admission, so there is one
  // record of it.
  if (verdict.kind === 'already') {
    const after = await regRef.get()
    const afterData = after.data() as (RegistrationDocument & { checkedInIdempotencyKey?: string }) | undefined
    const ts = afterData?.checkedInAt as
      { toDate?: () => Date } | undefined
    return NextResponse.json({
      success:          true,
      alreadyCheckedIn: true,
      attendee:         { name: reg.attendee.name, passName: reg.passName },
      eventName:        reg.eventName,
      checkedInAt:      ts?.toDate ? ts.toDate().toISOString() : undefined,
      ...(idempotencyKey && afterData?.checkedInIdempotencyKey === idempotencyKey ? { sameScan: true } : {}),
    })
  }

  const checkedInAt = new Date().toISOString()

  // ── Immutable history (RD-CHECKIN-2.0) ────────────────────────────────────
  //
  // ═══ THE GAP THIS CLOSES ══════════════════════════════════════════════════
  // This route — the one that admits almost everybody — wrote NO audit record at
  // all. Walk-in wrote one and undo wrote one, so the two rarest operations were
  // recorded and the common one was not. "Who admitted this person" was answerable
  // only from three fields on the registration, which the undo path then deleted.
  //
  // Awaited rather than fired and forgotten: this IS the evidence. It cannot fail
  // the check-in, which has already committed and must not be rolled back for a
  // logging error, so a failure is logged loudly instead of dropped silently.
  await appendCheckinHistorySafe({
    registrationId: regDoc.id,
    action:         'CHECK_IN',
    eventSlug:      reg.eventSlug,
    organizerUid:   uid,
    operatorUid:    admittedBy,    // the human at the gate (the original operator under a handover; null = unknown)
    ...(admittedBy ? {} : { operatorUnknown: true }),
    workspaceUid:   uid,           // the workspace the action belongs to
    method:         toCheckinMethod(source),
    // Gap B — an offline replay records who DELIVERED it, separately from who scanned it.
    ...(toCheckinMethod(source) === 'offline' ? { syncedByUid: callerUid } : {}),
    ...(handover ? {
      handoverId:         handover.id,
      handoverApprovedBy: handover.approvedBy,
      reason:             `Offline handover: ${handover.reason}`,
    } : {}),
    identifierValue: assignedIdentifier
      ?? (reg as { identifier?: { value?: string } }).identifier?.value
      ?? null,
    // M2 — only an offline replay carries a device scan time; normalised (or dropped) — evidence only.
    deviceScannedAt: toCheckinMethod(source) === 'offline' ? normalizeDeviceScannedAt(rawScannedAt, Date.now()) : null,
    // Phase 6 — the offline scan's own identity: which scan, from which device and gate session.
    ...(isOfflineReplay ? {
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(deviceId ? { deviceId } : {}),
      ...(gateSessionId ? { gateSessionId } : {}),
    } : {}),
  })

  void enqueueWebhook(uid, 'registration.checked_in', {
    registrationId: regDoc.id, ticketCode: reg.ticketCode, eventSlug: reg.eventSlug,
    attendeeName: reg.attendee.name, checkedInBy: admittedBy ?? null, checkedInAt,
  }).catch(() => {})

  // CRM check-in activity (fire-and-forget, idempotent per registration).
  crmRecordCheckIn({
    organizerUid: uid, email: reg.attendee.email, name: reg.attendee.name,
    registrationId: regDoc.id, eventSlug: reg.eventSlug, eventName: reg.eventName,
  })

  // Identity engine: consume the identifier on check-in (assigned → consumed,
  // everCheckedIn=true — permanent). Fire-and-forget + idempotent + a no-op when
  // the registration holds no identifier, so it never affects the check-in path.
  void consumeIdentifier(regDoc.id, callerUid).catch(err =>
    console.error('[scan] consumeIdentifier failed:', err),
  )

  return NextResponse.json({
    success:         true,
    alreadyCheckedIn: false,
    attendee:        { name: reg.attendee.name, passName: reg.passName },
    eventName:       reg.eventName,
    checkedInAt,
    // Echoed so the gate can confirm on screen what was written — an operator who
    // just typed a bib needs to see the one that actually stuck.
    ...(assignedIdentifier ? { identifierValue: assignedIdentifier } : {}),
  })
}
