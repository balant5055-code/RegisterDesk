// Walk-in / on-site staff-assisted registration (Phase C).
//
//   POST /api/checkin/walkin  — register an attendee at the gate and check them in
//   GET  /api/checkin/walkin?slug=<eventSlug>  — passes + remaining capacity
//
// This is NOT attendee self-registration. A staff member (owner/admin/manager/
// checkin_staff — anyone with the `checkin` permission) registers the attendee.
//
// Reuses the existing createRegistration() transaction, so capacity, duplicate
// (limitPerEmail/limitPerMobile), ticket-code uniqueness and counter increments
// are enforced atomically exactly like online registration. NO Razorpay, no
// payment intents, no refunds, no settlements — gate registration only.

import { SERVICE_RESTRICTED_MESSAGE } from '@/lib/events/serviceRestrictions'
import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { getEventBySlug }            from '@/lib/firebase/firestore/events'
import { isEventOpenForCheckin }     from '@/lib/checkin/readiness'
import { isEventSlugInScope }        from '@/lib/team/eventScope'
import { adminDb }                   from '@/lib/firebase/admin'
import {
  createRegistration,
  CapacityExceededError, DuplicateRegistrationError, IdempotencyHitError, ComplimentaryAuditRequiredError,
  TeamMembersUnavailableError,
} from '@/lib/firebase/firestore/registrations'
import { validateTeamSubmission, resolveRegistrationMode, teamSizeBounds, type TeamSettingsInput, type TeamRecord } from '@/lib/registrations/teamRegistration'
import { isTeamMembersV2Enabled, REGISTRATION_MEMBERS_COLLECTION } from '@/lib/registrations/teamMembers'
import { parseTeamWalkin, sameTeamRoster } from '@/lib/checkin/teamWalkin'
import { EventDeletionInProgressError } from '@/lib/events/eventDeletionGate'
import { autoAssignIfEnabled, consumeIdentifier } from '@/lib/identifiers/engine'
import { decideWalkinPayment } from '@/lib/checkin/walkinPayment'
import { bookingPrice } from '@/lib/registrations/teamPricing'
import { effectiveCapacityUnit } from '@/lib/registrations/capacityUnit'
import type { WorkspaceContext } from '@/lib/team/workspace'
import { confirmationOutboxId, scheduleAttendeeDelivery } from '@/lib/notifications/attendeeOutbox'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * RD-CHECKIN-AUDIT M3 — may this caller admit someone on a PAID pass without payment? Only a holder of
 * `registrations` (owner / admin / manager). The gate roles — checkin_staff (checkin) and checkin_lead
 * (checkin + walkin) — never hold it. Derived from the server's own team record, never from the request.
 */
function canGrantComplimentary(authz: WorkspaceContext): boolean {
  return authz.isOwner || authz.permissions.includes('registrations')
}

interface LivePass { id: string; name: string; price: number; unlimited: boolean; quantity: number | null; status?: string }

type LoadedEvent = { ok: true; passes: LivePass[]; eventName: string; capacityUnit?: unknown; rules?: { limitPerEmail?: boolean; limitPerMobile?: boolean; registrationMode?: unknown; teamSettings?: TeamSettingsInput | null } }
type LoadResult  = { ok: false; error: NextResponse } | LoadedEvent

/** Loads an event the caller's workspace owns, or returns an error response. */
async function loadOwnedEvent(slug: string, workspaceUid: string): Promise<LoadResult> {
  const event = await getEventBySlug(slug)
  if (!event) return { ok: false, error: NextResponse.json({ error: 'Event not found' }, { status: 404 }) }
  // Authorization: the event must belong to the caller's workspace.
  if ((event as { uid?: string }).uid !== workspaceUid) {
    return { ok: false, error: NextResponse.json({ error: 'Event not found' }, { status: 404 }) }
  }
  const rawPricing = event.pricing as Record<string, unknown> | null
  const rawPasses  = Array.isArray(rawPricing?.passes) ? (rawPricing!.passes as Record<string, unknown>[]) : []
  const passes: LivePass[] = rawPasses.map(p => ({
    id:        String(p.id ?? ''),
    name:      typeof p.name === 'string' ? p.name : 'Pass',
    price:     typeof p.price === 'number' ? p.price : 0,
    unlimited: p.unlimited === true,
    quantity:  typeof p.quantity === 'number' ? p.quantity : null,
    status:    typeof p.status === 'string' ? p.status : undefined,
  }))
  const details   = event.eventDetails as Record<string, unknown> | undefined
  const info      = details?.info as Record<string, unknown> | undefined
  const eventName = typeof info?.name === 'string' ? info.name : 'Event'
  const rules     = (event.registrationForm as { registrationRules?: LoadedEvent['rules'] } | null)?.registrationRules
  return { ok: true, passes, eventName, rules, capacityUnit: (event as { capacityUnit?: unknown }).capacityUnit }
}

// ─── GET — passes + remaining capacity for the walk-in form ───────────────────

export async function GET(req: NextRequest): Promise<NextResponse> {
  // RD-CHECKIN-2.0 — walk-in is gated on its OWN permission, `walkin`.
  //
  // ═══ THE MISMATCH THIS RESOLVES ═══════════════════════════════════════════
  // This route required `registrations` while its own header comment said
  // `checkin`, and every surface that offers walk-in calls itself check-in. The
  // consequence was not cosmetic: the only way to let a gate operator register a
  // walk-up was to grant them the ENTIRE registration module — edit, cancel,
  // refund-adjacent state, bulk export. So the product hid the button instead, and
  // gate staff could reach neither it nor the route.
  //
  // `walkin` is strictly narrower than `registrations`: one operation, on an event
  // this caller is assigned to. Owner/admin/manager hold it in the matrix, so
  // nobody who could perform a walk-in before has lost it. The gate role that needs
  // it — `checkin_lead` — now holds it; plain `checkin_staff` still does not. The
  // server check and the UI finally say the same thing.
  //
  // Gated on the GET as well: the pass list and remaining-capacity numbers are
  // exactly the data an operator without this permission should not be reading.
  const authz = await authorizeWorkspace(req, 'walkin')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  const slug = req.nextUrl.searchParams.get('slug')?.trim()
  if (!slug) return NextResponse.json({ error: 'MISSING_SLUG' }, { status: 400 })

  // RD-CHECKIN-2.0 — event assignment, which this route never enforced. Without it
  // an operator assigned to Event A could read Event B's pass list and remaining
  // capacity by changing one query parameter — the same hole the offline cache had
  // and closed. Derived from the caller's own team record, so it cannot be
  // sidestepped from the request.
  if (!await isEventSlugInScope(authz, slug)) {
    return NextResponse.json({ error: 'EVENT_NOT_ASSIGNED' }, { status: 403 })
  }

  const loaded = await loadOwnedEvent(slug, uid)
  if (!loaded.ok) return loaded.error

  const counterSnap = await adminDb.collection('registrationCounters').doc(slug).get()
  const passCounts  = (counterSnap.data()?.passCounts ?? {}) as Record<string, number>
  // Team Registration 2.0 · Phase 9 — on a people-based event a pass's places are taken by PEOPLE: the extra members of
  // its team bookings count too. Booking-based (and flag off) is unchanged.
  const peopleBased = effectiveCapacityUnit({ capacityUnit: loaded.capacityUnit }, await isTeamMembersV2Enabled()) === 'person'
  const passExtras  = peopleBased ? (counterSnap.data()?.passTeamExtraCounts ?? {}) as Record<string, number> : {}

  const passes = loaded.passes
    .filter(p => p.id && p.status !== 'inactive')
    .map(p => {
      const sold = (passCounts[p.id] ?? 0) + (passExtras[p.id] ?? 0)
      return {
        id:        p.id,
        name:      p.name,
        price:     p.price,
        unlimited: p.unlimited,
        quantity:  p.quantity,
        sold,
        available: p.unlimited || p.quantity === null ? null : Math.max(0, p.quantity - sold),
      }
    })

  // Team Registration 2.0 · Phase 8 — whether this event takes ON-SITE TEAMS here (flag on AND the event takes teams),
  // and the event's own team rules for the panel's form. The POST re-decides everything.
  const mode = resolveRegistrationMode(loaded.rules)
  const teamWalkin = (await isTeamMembersV2Enabled()) && mode !== 'individual'
    ? { enabled: true, mode, ...teamSizeBounds(loaded.rules?.teamSettings), teamNameRequired: loaded.rules?.teamSettings?.teamNameRequired !== false, captainRequired: loaded.rules?.teamSettings?.captainRequired === true }
    : { enabled: false }

  // M3 — tells the panel whether to OFFER Complimentary on a paid pass. The POST re-decides it regardless.
  return NextResponse.json(
    { eventName: loaded.eventName, passes, canComplimentary: canGrantComplimentary(authz), teamWalkin },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}

// ─── POST — register + check in at the gate ───────────────────────────────────

export async function POST(req: NextRequest): Promise<NextResponse> {
  // See the GET above — walk-in is registration creation and requires `walkin`.
  const authz = await authorizeWorkspace(req, 'walkin')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid       = authz.workspaceUid    // authorization / ownership scope
  const callerUid = authz.callerUid       // attribution: the registering operator

  let body: {
    slug?: unknown; passId?: unknown; name?: unknown; email?: unknown; phone?: unknown; paymentMode?: unknown
    referenceNumber?: unknown; reason?: unknown; idempotencyKey?: unknown
    /** Team Registration 2.0 · Phase 8 — an on-site TEAM (the leader is `name` / `email` / `phone`). */
    team?: unknown; presentMembers?: unknown
  }
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }

  const slug  = typeof body.slug === 'string' ? body.slug.trim() : ''
  const passId = typeof body.passId === 'string' ? body.passId.trim() : ''
  const name  = typeof body.name === 'string' ? body.name.trim() : ''
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  const phone = typeof body.phone === 'string' ? body.phone.trim() : ''
  const referenceNumber = typeof body.referenceNumber === 'string' ? body.referenceNumber.trim().slice(0, 64) : ''
  // Gap A — client-generated per submission; a malformed key is ignored (the submission is then simply not
  // retry-safe, exactly as before), never trusted as a path segment.
  const idempotencyKey = typeof body.idempotencyKey === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.idempotencyKey)
    ? body.idempotencyKey : ''

  if (!slug || !passId)            return NextResponse.json({ error: 'slug and passId are required' }, { status: 400 })
  if (!name)                        return NextResponse.json({ error: 'Attendee name is required' }, { status: 400 })
  if (!EMAIL_RE.test(email))        return NextResponse.json({ error: 'A valid email address is required' }, { status: 400 })

  // ── Load + authorize event ─────────────────────────────────────────────────
  // Event assignment first, before the event is loaded at all — the same rule the
  // GET applies, so neither verb can be used to reach an unassigned event.
  if (!await isEventSlugInScope(authz, slug)) {
    return NextResponse.json({ error: 'EVENT_NOT_ASSIGNED' }, { status: 403 })
  }

  const loaded = await loadOwnedEvent(slug, uid)
  if (!loaded.ok) return loaded.error

  // Event must currently accept check-ins — the ONE readiness rule (RD-CHECKIN-2.0),
  // identical to the QR gate's.
  if (!await isEventOpenForCheckin(slug)) {
    return NextResponse.json({ error: 'This event is not currently accepting check-ins.' }, { status: 422 })
  }

  const pass = loaded.passes.find(p => p.id === passId)
  if (!pass || pass.status === 'inactive') {
    return NextResponse.json({ error: 'Selected pass is not available' }, { status: 404 })
  }

  // Duplicate rule: when phone-uniqueness is on, a phone number is mandatory.
  if (loaded.rules?.limitPerMobile && !phone) {
    return NextResponse.json({ error: 'A phone number is required for this event.' }, { status: 400 })
  }

  // ── Payment, decided against THIS pass's price and THIS caller's authority (M3) ─────────────────────
  // No Razorpay. A free pass takes Free; a paid pass takes Cash / UPI at its price, or — for a holder of
  // `registrations` only, with a reason — Complimentary. Everything else is refused before anything is
  // written, whatever the request says.
  const pricePaise = Math.round((pass.price || 0) * 100)

  // ── Team Registration 2.0 · Phase 8 — an ON-SITE TEAM ─────────────────────────────────────────────────
  // Only with the feature on (checked HERE, not just hidden in the panel) and on an event that takes teams. The roster
  // is validated by the SAME rules as online registration (validateTeamSubmission); the leader is member 1. One
  // booking. Phase 9: priced per participant (the pass price × the team's size) and counted as its people on a
  // people-based event — the same rules as an online team. Parsed BEFORE the payment is decided, so the amount
  // collected at the desk is the team's total.
  // Members present at the desk are admitted individually in the creation transaction; the rest check in later with
  // their own codes. Leader-entered member contacts are recorded as typed — never treated as verified.
  let team: TeamRecord | null = null
  let presentMemberIndexes: number[] = []
  if (body.team !== undefined && body.team !== null) {
    if (!await isTeamMembersV2Enabled()) {
      return NextResponse.json({ error: 'On-site team registration is not available.', reason: 'TEAM_WALKIN_DISABLED' }, { status: 400 })
    }
    const parsed = parseTeamWalkin(loaded.rules ?? null, body.team, body.presentMembers, validateTeamSubmission)
    if (!parsed.ok) return NextResponse.json({ error: parsed.error, reason: parsed.code }, { status: 400 })
    team = parsed.team
    presentMemberIndexes = parsed.presentMemberIndexes
  }

  // ── Payment, decided against the booking's total (Phase 9: pass price × participants for a team) ─────────
  // `team` is set only with teamMembersV2 on (refused above otherwise), so an individual walk-in is priced as before.
  const price = bookingPrice(pricePaise, team, team !== null)
  const payment = decideWalkinPayment({
    pricePaise: price.subtotalPaise, mode: body.paymentMode, canComp: canGrantComplimentary(authz), reason: body.reason,
  })
  if (!payment.ok) {
    return NextResponse.json({ error: payment.message, reason: payment.error }, { status: payment.status })
  }
  const { amountPaise, paymentMethod } = payment
  const paymentStatusOverride = payment.paymentStatus

  // ── Create (atomic: capacity + duplicate + ticket + check-in counter) ──────
  try {
    const result = await createRegistration({
      eventSlug:    slug,
      passId,
      passName:     pass.name,
      passCapacity: pass.unlimited ? null : pass.quantity,
      eventName:    loaded.eventName,
      organizerUid: uid,
      attendee: { name, email, phone: phone || undefined },
      limitPerEmail:  loaded.rules?.limitPerEmail  ?? false,
      limitPerMobile: loaded.rules?.limitPerMobile ?? false,
      approvalMode:   'auto',                       // walk-in is staff-confirmed immediately
      registrationSource:    'walkin',
      paymentMethod,
      referenceNumber:       referenceNumber || undefined,
      amountPaise,
      paymentStatusOverride,
      ...(price.quantity > 1 ? { teamPricing: price } : {}),   // Phase 9
      // An individual walk-in is admitted as before; an on-site team admits its PRESENT MEMBERS individually (Phase 8).
      ...(team
        ? { team, memberCheckInOnCreate: { byUid: callerUid, workspaceUid: uid, presentMemberIndexes, method: 'walkin' as const } }
        : { checkInOnCreate: { byUid: callerUid, workspaceUid: uid } }),
      // Gap A — one commit: registration + admission + audit + history (+ the complimentary grant).
      auditOnCreate: {
        action: 'walkin_created', actor: callerUid, actorType: 'organizer', workspaceUid: uid,
        details: {
          paymentMode:     paymentMethod ?? 'free',
          passId,
          passPricePaise:  pricePaise,
          amountPaise,
          referenceNumber: referenceNumber || null,
          complimentary:   payment.complimentary,
          reason:          payment.reason,
          // Phase 8 — an on-site team: its shape, never its members' contact details.
          ...(team ? { teamName: team.name || null, teamSize: team.size, membersPresent: presentMemberIndexes.length } : {}),
        },
      },
      ...(payment.complimentary && payment.reason
        ? { complimentary: { reason: payment.reason, grantedBy: callerUid } }
        : {}),
      checkInHistoryOnCreate: {
        eventSlug:    slug,
        organizerUid: uid,
        operatorUid:  callerUid,
        workspaceUid: uid,
        method:       'walkin',
        ...(payment.complimentary ? { reason: `Complimentary: ${payment.reason}` } : {}),
      },
      // Gap A — a retried submission (a lost response, a double tap) returns the registration the first
      // attempt created instead of creating a second one. Namespaced so it can never match a key minted by
      // public registration on the same event.
      ...(idempotencyKey ? { idempotencyKey: `walkin_${idempotencyKey}` } : {}),
        // EMAIL-REL-2 — a walk-in is a confirmed registration with a validated address: its confirmation (ticket) is staged
        // on the durable outbox in the registration transaction; delivery re-checks the Phase 1 eligibility rule.
        stageConfirmationEmail: true,
    })
    scheduleAttendeeDelivery(confirmationOutboxId(result.registrationId))

    // RD-CHECKIN-AUDIT Gap A — the audit entry (operator, workspace, payment mode, amount, gate reference
    // and, for a complimentary admission, the reason) and the CHECK_IN history entry are written INSIDE the
    // registration transaction above (`auditOnCreate` / `checkInHistoryOnCreate`). Reaching this line means
    // all of them committed together; a failure of any one of them failed the registration.

    // Identity engine: walk-ins flow through the SAME allocateIdentifier path —
    // no duplicate assignment logic. No-op unless the event opted into auto
    // assignment, so events without identifier setup are unaffected. The walk-in
    // is already checked in, so consume the identifier immediately too.
    let identifier: string | null = null
    // Phase 8 — identifiers are per BOOKING and not member-aware: an on-site team is not auto-assigned one.
    if (!team) try {
      const assigned = await autoAssignIfEnabled({
        eventSlug: slug, registrationId: result.registrationId,
        actor: callerUid, source: 'walkin', passId,
      })
      if (assigned) {
        identifier = assigned.value
        void consumeIdentifier(result.registrationId, callerUid)
          .catch(err => console.error('[walkin] consumeIdentifier failed:', err))
      }
    } catch (err) {
      console.error('[walkin] identifier allocation failed (non-fatal):', err)
    }

    return NextResponse.json({
      success:        true,
      registrationId: result.registrationId,
      ticketCode:     result.ticketCode,
      ...(identifier ? { identifier } : {}),
      ...(team ? { members: await teamMembersOf(result.registrationId) } : {}),
    }, { status: 201 })
  } catch (err) {
    if (err instanceof IdempotencyHitError) {
      // Gap A — the same submission already committed. Answer with THAT registration, after confirming it is
      // a walk-in of this workspace at this event (the key namespace already makes anything else unreachable).
      const prior = (await adminDb.collection('registrations').doc(err.registrationId).get()).data() as
        { organizerUid?: string; eventSlug?: string; registrationSource?: string } | undefined
      if (!prior || prior.organizerUid !== uid || prior.eventSlug !== slug || prior.registrationSource !== 'walkin') {
        return NextResponse.json({ error: 'This submission key was already used.', reason: 'IDEMPOTENCY_KEY_CONFLICT' }, { status: 409 })
      }
      // Phase 8 — a retry must be the SAME submission: a changed roster (or team ↔ individual) is refused, never
      // answered with the booking the first attempt created for a different set of people.
      const priorTeam = (prior as { team?: TeamRecord }).team ?? null
      if (!sameTeamRoster(priorTeam, team)) {
        return NextResponse.json({ error: 'This submission was already registered with a different team. Start a new registration.', reason: 'ROSTER_CHANGED' }, { status: 409 })
      }
      return NextResponse.json({
        success: true, registrationId: err.registrationId, ticketCode: err.ticketCode, idempotentReplay: true,
        ...(priorTeam ? { members: await teamMembersOf(err.registrationId) } : {}),
      }, { status: 200 })
    }
    if (err instanceof TeamMembersUnavailableError) {
      return NextResponse.json({ error: 'On-site team registration is not available.', reason: 'TEAM_WALKIN_DISABLED' }, { status: 409 })
    }
    if (err instanceof ComplimentaryAuditRequiredError) {
      return NextResponse.json({ error: 'A reason is required for a complimentary admission.', reason: 'REASON_REQUIRED' }, { status: 400 })
    }
    if (err instanceof DuplicateRegistrationError) {
      const msg = err.reason === 'DUPLICATE_EMAIL'
        ? 'A registration with this email already exists for this event.'
        : 'A registration with this phone number already exists for this event.'
      return NextResponse.json({ error: msg, reason: err.reason }, { status: 409 })
    }
    if (err instanceof EventDeletionInProgressError) {
      // F-01 follow-up — the event is being permanently deleted (lib/events/eventDeletionGate.ts).
      return NextResponse.json({ error: 'This event is being permanently deleted, so it can no longer take registrations.', reason: err.reason }, { status: 409 })
    }
    if (err instanceof CapacityExceededError) {
      const msg = err.reason === 'REGISTRATIONS_RESTRICTED' ? `${SERVICE_RESTRICTED_MESSAGE.registrations} Contact RegisterDesk support.`
        : err.reason === 'LICENCE_INACTIVE'      ? "This event's licence is not active (suspended, cancelled or refunded), so new registrations are paused. Contact RegisterDesk support."
        : err.reason === 'EVENT_CAPACITY_FULL'           ? 'This event is sold out.'
        : err.reason === 'PASS_CAPACITY_FULL'           ? 'This pass is sold out.'
        : 'This pass is no longer available.'
      return NextResponse.json({ error: msg, reason: err.reason }, { status: 409 })
    }
    console.error('[walkin] registration failed:', err)
    return NextResponse.json({ error: 'Registration failed. Please try again.' }, { status: 500 })
  }
}

/**
 * Team Registration 2.0 · Phase 8 — what the desk shows after an on-site team registers: each member's place, name,
 * OWN ticket code and whether they were admitted. Never anyone's email or phone (the operator typed them; they are
 * not echoed back). Read from the members the booking itself lists.
 */
async function teamMembersOf(registrationId: string): Promise<Array<{ memberId: string; memberIndex: number; name: string; role: string; ticketCode: string; checkedIn: boolean }>> {
  const reg = (await adminDb.collection('registrations').doc(registrationId).get()).data() as { memberIds?: unknown } | undefined
  const ids = Array.isArray(reg?.memberIds) ? (reg!.memberIds as unknown[]).filter((x): x is string => typeof x === 'string') : []
  if (ids.length === 0) return []
  const snaps = await adminDb.getAll(...ids.map(id => adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(id)))
  return snaps.filter(s => s.exists).map(s => s.data() as { memberId: string; memberIndex: number; name: string; role: string; ticketCode: string; checkin?: { state?: string } })
    .sort((a, b) => a.memberIndex - b.memberIndex)
    .map(m => ({ memberId: m.memberId, memberIndex: m.memberIndex, name: m.name, role: m.role, ticketCode: m.ticketCode, checkedIn: m.checkin?.state === 'checked_in' }))
}
