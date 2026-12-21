// POST /api/registrations/submit
//
// Security model:
//   1. Auth token is optional — guest registration is supported.
//   2. Gate check is re-run server-side (never trust client state).
//   3. Pass details and event data are loaded from Firestore, not from the body.
//   4. Registration + counter increment happen inside a Firestore transaction.
//   5. Capacity double-checked inside the transaction (closes TOCTOU race).

import { SERVICE_RESTRICTED_MESSAGE } from '@/lib/events/serviceRestrictions'
import { NextRequest, NextResponse } from 'next/server'
import { adminAuth }                from '@/lib/firebase/admin'
import { checkDuplicateRegistration, findDuplicateWarning, resolveDuplicatePolicy } from '@/lib/registrations/duplicateCheck'
import { checkRegistrationGate }    from '@/lib/registrations/gate'
import { getEventBySlug }           from '@/lib/firebase/firestore/events'
import { EventDeletionInProgressError } from '@/lib/events/eventDeletionGate'
import {
  createRegistration,
  CapacityExceededError,
  DuplicateRegistrationError,
  CouponExhaustedError,
  IdempotencyHitError,
  findIdempotentRegistration,
  WaiverNotAcceptedError,
} from '@/lib/firebase/firestore/registrations'
import { setRegistrationSessions } from '@/lib/sessions/service'
import { SessionError }            from '@/lib/sessions/types'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'
import { validateInviteCode }       from '@/lib/registrations/inviteCode'
import { InviteCodeRefusedError }   from '@/lib/registrations/inviteCodeUse'
import { checkPassInvite }          from '@/lib/passes/passAccess'
import { validateTermsConsent }     from '@/lib/legal/platformTerms'
import { resolveEventWaiver, checkWaiverAcceptance } from '@/lib/registrations/waiver'
import { confirmationOutboxId, deliverAttendeeNow } from '@/lib/notifications/attendeeOutbox'
import { captureError }             from '@/lib/monitoring/sentry'
import { validateCoupon }           from '@/lib/coupons/validate'
import { resolveEffectivePassPricePaise, eventTimezone } from '@/lib/pricing/earlyBird'
import { validateFormResponses, sanitizeFormResponses } from '@/lib/registrations/validateFormResponses'
import { resolveSubmittedDocuments, DocumentAttachError } from '@/lib/registrations/participantUploadsServer'
import { resolveServerEligibility }  from '@/lib/registrations/ageEligibility'
import { resolveAttendeeIdentity }   from '@/lib/registrations/attendeeIdentity'
import { validateTeamSubmission } from '@/lib/registrations/teamRegistration'
import { bookingPrice } from '@/lib/registrations/teamPricing'
import { bookingTokenForRegistration } from '@/lib/tickets/bookingAccess'
import { isTeamMembersV2Enabled } from '@/lib/registrations/teamMembers'
import type { IdentityField }        from '@/lib/registrations/attendeeIdentity'
import type { RegistrationRules } from '@/components/wizard/registrationFormConfig'

// ─── Request / response shapes ────────────────────────────────────────────────

interface SubmitBody {
  slug:    string
  passId:  string
  attendee: {
    name:   string
    email:  string
    phone?: string
  }
  formResponses:   Record<string, string>
  idempotencyKey?: string
  inviteCode?:     string
  /** RD-PASS-ACCESS S-2 — the Invite Only pass's own code (separate from the event-wide inviteCode). */
  passInviteCode?: string
  couponCode?:     string
  selectedSessions?: string[]   // optional conference session picks (G.3)
  // Mandatory Terms & Conditions consent — validated server-side below.
  termsAccepted?: boolean
  termsVersion?:  string
  // RD-COMMS-WA-CONSENT — OPTIONAL, explicit opt-in to organizer WhatsApp broadcasts. Only a
  // real boolean `true` records consent (lib/whatsapp/broadcastConsent); anything else, nothing.
  whatsappBroadcastOptIn?: unknown
  // RD-WAIVER-01 — required on a waiver event: a literal `true` plus the hash of the wording shown.
  waiverAccepted?: unknown
  waiverTextHash?: unknown
  // RD-B3 Task 5 — 'individual' | 'team' and the team's details. Untrusted: validated against the
  // event's registration mode below (lib/registrations/teamRegistration).
  registrationType?: unknown
  team?:             unknown
}

export interface SubmitResponse {
  success:         boolean
  registrationId?: string
  ticketCode?:     string
  eventName?:      string
  passName?:       string
  error?:          string
  reason?:         string
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function POST(
  req: NextRequest,
): Promise<NextResponse<SubmitResponse>> {
  // ── 0. Rate limit: 20 registrations per 10 minutes per IP ─────────────────
  const ip = getClientIp(req)
  const rl = checkRateLimit(ip, 'submit', 20, 10 * 60 * 1000)
  if (rl.limited) {
    return NextResponse.json(
      { success: false, error: 'Too many requests. Please try again later.' },
      {
        status: 429,
        headers: {
          'Retry-After':       String(Math.ceil((rl.resetAt - Date.now()) / 1000)),
          'X-RateLimit-Limit': '20',
          'X-RateLimit-Reset': String(rl.resetAt),
        },
      },
    )
  }

  // ── 1. Optional auth — guest registration is allowed ──────────────────────
  let uid: string | undefined
  const authHeader = req.headers.get('authorization') ?? ''
  const token      = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
  if (token) {
    try {
      const decoded = await adminAuth.verifyIdToken(token)
      uid = decoded.uid
    } catch {
      // Invalid token — fall through as guest; don't block
    }
  }

  // ── 2. Parse body ──────────────────────────────────────────────────────────
  let body: SubmitBody
  try {
    body = (await req.json()) as SubmitBody
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid request body' },
      { status: 400 },
    )
  }

  const { slug, passId, formResponses, idempotencyKey, inviteCode, couponCode, passInviteCode } = body

  if (!slug || !passId || !body.attendee?.name?.trim() || !body.attendee?.email?.trim()) {
    return NextResponse.json(
      { success: false, error: 'slug, passId, attendee.name and attendee.email are required' },
      { status: 400 },
    )
  }

  if (!isValidEmail(body.attendee.email)) {
    return NextResponse.json(
      { success: false, error: 'Invalid email address' },
      { status: 400 },
    )
  }

  // RD-B4 Task 6 — a RETRY of an attempt that already registered (a lost response, a double submit)
  // returns that registration BEFORE anything is re-validated. Otherwise the retry was judged afresh
  // against a world the first attempt changed — the coupon's last use consumed, the email now
  // "already registered", the last seat taken — and told the attendee their registration failed
  // although it exists. Nothing is written here; a new attempt (a new key) is validated in full.
  const priorAttempt = await findIdempotentRegistration(slug, idempotencyKey)
  if (priorAttempt) {
    // Team Registration 2.0 · B2 — the same attempt (its idempotency key) gets its booking token back, so a member-model
    // holder can open their success page and ticket. Absent for every other booking (response unchanged).
    const bookingToken = await bookingTokenForRegistration(priorAttempt.registrationId)
    return NextResponse.json({ success: true, registrationId: priorAttempt.registrationId, ticketCode: priorAttempt.ticketCode, ...(bookingToken ? { bookingToken } : {}) })
  }

  // Mandatory Terms & Conditions consent — enforced HERE, before createRegistration().
  // Same reasoning as create-order: the checkbox is a UI affordance, this is the control.
  // A rejected request creates no registration, no ticket, and therefore no confirmation
  // email, SMS or WhatsApp — all of which hang off a committed registration.
  const termsCheck = validateTermsConsent(body)
  if (!termsCheck.ok) {
    return NextResponse.json(
      { success: false, error: termsCheck.error, reason: 'TERMS_NOT_ACCEPTED' },
      { status: 422 },
    )
  }

  // ── 3. Re-run gate check (server-side — never trust client) ───────────────
  const gate = await checkRegistrationGate(slug, passId)
  if (!gate.allowed) {
    return NextResponse.json(
      { success: false, reason: gate.reason, error: 'Registration is not available' },
      { status: 403 },
    )
  }

  // ── 4. Load event (server is source of truth for all event data) ──────────
  const event = await getEventBySlug(slug)
  if (!event) {
    return NextResponse.json({ success: false, error: 'Event not found' }, { status: 404 })
  }

  // ── 4b. RD-WAIVER-01 · the sports waiver — enforced HERE, against the LIVE event's wording.
  //    The checkbox is a UI affordance; this is the control. A refused request writes nothing.
  //    The acceptance time is taken now, on the server, when the attendee's submission arrives.
  const waiverCheck = checkWaiverAcceptance(resolveEventWaiver(event), body)
  if (!waiverCheck.ok) {
    return NextResponse.json(
      { success: false, error: waiverCheck.error, reason: waiverCheck.code },
      { status: waiverCheck.status },
    )
  }
  const waiverAcceptance = waiverCheck.acceptance
    ? { textHash: waiverCheck.acceptance.textHash, acceptedAt: new Date().toISOString() }
    : null

  // ── 5. Resolve pass from server-side pricing (never trust client price) ───
  const rawPricing = event.pricing as Record<string, unknown> | null
  const passes     = Array.isArray(rawPricing?.passes)
    ? (rawPricing!.passes as Record<string, unknown>[])
    : []
  const pass = passes.find(p => p.id === passId)
  if (!pass) {
    return NextResponse.json({ success: false, error: 'Pass not found' }, { status: 404 })
  }

  const passName     = typeof pass.name     === 'string'  ? pass.name     : 'Pass'
  const passUnlimited = pass.unlimited === true
  const passCapacity = passUnlimited
    ? null
    : typeof pass.quantity === 'number' ? pass.quantity : null

  // ── 5b. Server-side invite code enforcement ───────────────────────────────
  // This check runs on every submission regardless of client-side pre-validation. The registration
  // transaction repeats it and enforces the use limits (inviteAccess below).
  const acCheck = validateInviteCode(event, inviteCode?.trim() ?? '')
  if (!acCheck.valid) {
    return NextResponse.json(
      { success: false, reason: 'INVITE_CODE_INVALID', error: acCheck.error ?? 'Invalid invite code.' },
      { status: 403 },
    )
  }

  // ── 5c. RD-PASS-ACCESS S-2 · the Invite Only pass's own invite code ───────
  // The pass id alone never grants access; an Invite Only pass with no code configured fails closed.
  const passInvite = checkPassInvite(pass, passInviteCode)
  if (!passInvite.ok) {
    return NextResponse.json({ success: false, reason: passInvite.reason, error: passInvite.error }, { status: 403 })
  }

  // ── 6. Server-side form validation ────────────────────────────────────────
  // Full validation: conditional visibility/requirement, required fields, and
  // per-type formats (email/phone/url/number), option membership, and any
  // configured rules — the same rules the builder/client enforce.
  const registrationForm = event.registrationForm

  // RD-RT4.0 — strip anything that is not a configured field BEFORE validating or
  // storing. Unknown keys previously flowed straight through to the registration
  // document because the validator only ever iterates configured fields.
  const safeResponses = sanitizeFormResponses(registrationForm?.sections ?? [], formResponses)

  // RD-REG-DOCS-01 — participant documents: all three upload controls read fresh; each File Upload
  // value must reference a verified upload of THIS event and field, with its token. Uploads off ⇒
  // File Upload fields are left out of validation and storage, so the rest of the form still works.
  const docs = await resolveSubmittedDocuments({
    slug, eventData: event as unknown as Record<string, unknown>, sections: registrationForm?.sections ?? [],
    conditionalRules: registrationForm?.conditionalRules, passId, responses: safeResponses, uid,
  })
  if (!docs.ok) return NextResponse.json({ success: false, reason: docs.code, error: docs.error }, { status: docs.status })

  if (registrationForm?.sections?.length) {
    // RD-RT4.0 — age eligibility is now enforced HERE, not just in the browser. The
    // limits come from the server-loaded pass and the event's own start date, through
    // the same `ageEligibilityError` the client calls — one implementation, two callers.
    const eligibility = resolveServerEligibility(event.eventDetails as Record<string, unknown>, pass)
    const validationError = validateFormResponses({ ...registrationForm, sections: docs.sections }, passId, docs.validationResponses, eligibility)
    if (validationError) {
      return NextResponse.json(
        { success: false, error: validationError.message },
        { status: 400 },
      )
    }
  }

  // ── 6b. Canonical attendee identity (RD-ATTENDEE-03A C1) ──────────────────
  // Derive the stored identity from the submitted responses via the ONE shared
  // resolver (the same one the client used to build the request), so the server is
  // authoritative and registration/ticket/confirmation share one identity model.
  // Falls back to the client-sent values, so this never yields a worse result.
  const identityFields = ((registrationForm?.sections ?? []) as { fields: IdentityField[] }[]).flatMap(s => s.fields)
  const identity = resolveAttendeeIdentity(identityFields, safeResponses)
  const attendee = {
    name:  (identity.name  || body.attendee.name).trim(),
    email: (identity.email || body.attendee.email).trim().toLowerCase(),
    phone: (identity.phone || body.attendee.phone || '').trim() || undefined,
  }

  // ── 7. Resolve event name for denormalization ──────────────────────────────
  const rawDetails = event.eventDetails as Record<string, unknown>
  const rawInfo    = rawDetails?.info as Record<string, unknown> | null
  const eventName  = typeof rawInfo?.name === 'string' ? rawInfo.name : 'Event'

  // ── 7z. Extract exhibition-specific fields ────────────────────────────────
  const eventType = (event as unknown as { eventType?: string | null }).eventType ?? null

  let extraFields: Record<string, string | null> | undefined
  if (eventType === 'exhibition') {
    // Build field-id → label map from the stored registration form
    const regFormSections = (event.registrationForm as {
      sections?: Array<{ fields: Array<{ id: string; label: string }> }>
    } | null)?.sections ?? []
    const fieldLabelMap: Record<string, string> = {}
    for (const sec of regFormSections) {
      for (const fld of sec.fields ?? []) {
        if (fld.id && fld.label) fieldLabelMap[fld.id] = fld.label
      }
    }
    const fr = safeResponses
    function pickByLabel(pattern: RegExp): string | null {
      for (const [id, lbl] of Object.entries(fieldLabelMap)) {
        if (pattern.test(lbl)) return fr[id]?.trim() || null
      }
      return null
    }
    const companyName = pickByLabel(/company name/i)
    const passNameLower = passName.toLowerCase()
    if (
      (passNameLower.includes('exhibitor') || passNameLower.includes('sponsor'))
      && !companyName
    ) {
      return NextResponse.json(
        { success: false, error: 'Company Name is required for Exhibitor and Sponsor passes.' },
        { status: 400 },
      )
    }
    extraFields = {
      companyName,
      designation: pickByLabel(/^designation$/i),
      website:     pickByLabel(/company website|^website$/i),
      industry:    pickByLabel(/^industry$/i),
      passType:    passName,
    }
  }

  // ── 7a. GUEST REGISTRATION IS ALWAYS ALLOWED (product rule, 2026-11-16) ────
  // No event setting can make sign-in, an attendee account, an email code or a Firebase login a
  // condition of registering: the former "require sign-in" (registrationRules.requireLogin) and the
  // approved-contact-list gate are NOT enforced here (nor in create-order). The stored settings are
  // ignored. Every other check in this route — gate, waiver, terms, pricing, invite code, form
  // validation, team mode, per-email / per-mobile limits, duplicates, capacity — is unchanged.
  const regRules = registrationForm?.registrationRules as RegistrationRules | undefined

  // ── 7b. Enforce limitPerMobile requires a phone ────────────────────────────
  // When the organizer enables phone-uniqueness, phone becomes required.
  // Allowing a blank phone would let attendees bypass the constraint entirely.
  if (regRules?.limitPerMobile && !attendee.phone?.trim()) {
    return NextResponse.json(
      { success: false, reason: 'PHONE_REQUIRED', error: 'A phone number is required to register for this event.' },
      { status: 400 },
    )
  }

  // ── 7c. Duplicate check via the ONE shared helper (H2) ─────────────────────
  const dup = await checkDuplicateRegistration({
    slug,
    email:          attendee.email,
    phone:          attendee.phone,
    limitPerEmail:  regRules?.limitPerEmail  ?? false,
    limitPerMobile: regRules?.limitPerMobile ?? false,
  })
  if (dup.duplicate) {
    return dup.field === 'mobile'
      ? NextResponse.json({ success: false, reason: 'DUPLICATE_MOBILE', error: 'A registration with this mobile number already exists.' }, { status: 409 })
      : NextResponse.json({ success: false, reason: 'DUPLICATE_EMAIL', error: 'A registration with this email address already exists.' }, { status: 409 })
  }

  // ── 7d. RD-B3 Task 5 · registration mode (Individual / Team Only / Both) ───────
  // The SAME validator as create-order and the register page; a crafted request cannot register
  // a kind of entry this event does not take.
  const teamCheck = validateTeamSubmission(regRules, { registrationType: body.registrationType, team: body.team })
  if (!teamCheck.ok) {
    return NextResponse.json({ success: false, reason: teamCheck.code, error: teamCheck.error }, { status: 400 })
  }

  // ── 7e. RD-B3 Task 5 · Warn Only — a same-email / same-phone match is RECORDED, never refused ──
  const duplicateWarning = await findDuplicateWarning({
    slug, email: attendee.email, phone: attendee.phone, policy: resolveDuplicatePolicy(regRules),
    limitPerEmail: regRules?.limitPerEmail ?? false, limitPerMobile: regRules?.limitPerMobile ?? false,
  })

  // Canonical source: accessControl.confirmationMode (set in Step 3, always written).
  // registrationRules.approvalMode can be stale when the organizer changes Step 3
  // after Step 5 was already saved — the wizard sync is UI-only and not guaranteed.
  const acConfirmationMode = (event.accessControl as { confirmationMode?: string } | null)
    ?.confirmationMode
  const approvalMode = (acConfirmationMode === 'manual' || acConfirmationMode === 'auto'
    ? acConfirmationMode
    : regRules?.approvalMode ?? 'auto') as 'auto' | 'manual'

  // ── 7.5. Validate coupon (server-side re-validation) ─────────────────────────
  // Coupon may be present when a paid pass has been discounted to zero (free-via-coupon).
  // In that case create-order returned isCouponFree:true and the client calls submit.
  // Effective price mirrors create-order: early-bird price while active, else
  // regular. A paid pass stays paid whether or not early bird is active, so the
  // "paid passes must use the payment flow" guard below is unaffected.
  // Effective base amount (integer paise) via the ONE canonical resolver — early-bird
  // while active, else regular. Mirrors create-order so a paid-pass-discounted-to-zero
  // coupon re-validates against the identical base.
  // Team Registration 2.0 · Phase 9 — the booking's total from the ONE rule (pass price × participants for a validated
  // team with the flag on; the pass price otherwise), so a coupon is re-validated against the same base create-order used.
  const price = bookingPrice(resolveEffectivePassPricePaise(pass, Date.now(), eventTimezone(event)), teamCheck.team, await isTeamMembersV2Enabled())
  const originalPaise = price.subtotalPaise
  if (price.quantity > 1) {
    const teamGate = await checkRegistrationGate(slug, passId, { headcount: price.quantity })
    if (!teamGate.allowed) {
      return NextResponse.json({ success: false, reason: teamGate.reason, error: 'Registration is not available' }, { status: 403 })
    }
  }

  let couponInfo: {
    couponDocId:    string
    code:           string
    discountAmount: number
    originalAmount: number
  } | undefined

  if (couponCode?.trim()) {
    const couponResult = await validateCoupon(slug, couponCode, passId, originalPaise)
    if (!couponResult.valid) {
      return NextResponse.json(
        { success: false, error: couponResult.error ?? 'Invalid coupon code.' },
        { status: 400 },
      )
    }
    // Ensure the coupon actually makes this pass free (otherwise use the paid flow)
    if (couponResult.finalPaise !== 0) {
      return NextResponse.json(
        { success: false, error: 'This coupon does not make the pass free. Use the payment flow.' },
        { status: 400 },
      )
    }
    couponInfo = {
      couponDocId:    couponResult.couponDocId!,
      code:           couponResult.coupon!.code,
      discountAmount: couponResult.discountPaise!,
      originalAmount: originalPaise,
    }
  } else if (originalPaise > 0) {
    // Paid pass without a coupon should not come through the submit (free) flow
    return NextResponse.json(
      { success: false, error: 'Paid passes must use the payment flow.' },
      { status: 400 },
    )
  }

  // ── 8. Create registration (transaction + atomic capacity + H2 claim guard) ──
  try {
    const result = await createRegistration({
      eventSlug:    slug,
      passId,
      passName,
      passCapacity,
      eventName,
      organizerUid: event.uid,
      attendee: {
        name:          attendee.name.trim(),
        email:         attendee.email.trim().toLowerCase(),
        phone:         attendee.phone?.trim() || undefined,
        // RD-RT4.0: sanitised — unknown keys can never reach the registration document.
        // RD-REG-DOCS-01: an attached document's value is its file name; the reference is in documents[].
        formResponses: docs.responses as Record<string, unknown>,
      },
      ...(docs.documents.length ? { documents: docs.documents } : {}),
      uid,
      // H2: pass rule flags so claim docs are written inside the transaction,
      //     closing the race condition between concurrent free-registration submits.
      limitPerEmail:  regRules?.limitPerEmail  ?? false,
      limitPerMobile: regRules?.limitPerMobile ?? false,
      // Idempotency: client UUID so same-key retries return the existing registration
      idempotencyKey: typeof idempotencyKey === 'string' && idempotencyKey.trim()
        ? idempotencyKey.trim()
        : undefined,
      approvalMode,
      couponInfo,
      extraFields,
      // Server-validated consent — stamped onto the registration for auditability.
      termsAccepted: true,
      termsVersion:  termsCheck.version!,
      whatsappBroadcastOptIn: body.whatsappBroadcastOptIn === true,
      // RD-PRIVREG-01 · the code, its expiry, maximum uses and one use per email — decided in the transaction.
      inviteAccess: { code: inviteCode?.trim() ?? '' },
      // RD-WAIVER-01 · validated above; re-checked inside the transaction against the read event.
      enforceWaiver:    true,
      waiverAcceptance,
      // RD-B3 Task 5 · a team entry (one registration, one seat) and a Warn Only match.
      ...(teamCheck.team ? { team: teamCheck.team } : {}),
      ...(price.quantity > 1 ? { teamPricing: price } : {}),   // Phase 9
      ...(duplicateWarning ? { duplicateWarning } : {}),
      // PL-A8C — the confirmation is staged durably in the registration transaction (confirmed registrations only)
      stageConfirmationEmail: true,
    })

    // ── 8b. Optional conference session selection (G.3) ───────────────────────
    // Sessions are optional; reservation is transactional + independent of the
    // registration. A failure (full / time-clash) does NOT void the registration —
    // it is reported back so the UI can prompt a re-pick.
    let sessionsError: string | null = null
    let selectedSessions: string[] = []
    if (Array.isArray(body.selectedSessions) && body.selectedSessions.length > 0) {
      try {
        const r = await setRegistrationSessions(result.registrationId, body.selectedSessions, {
          expectedOrganizerUid: event.uid, expectedEventSlug: slug,
        })
        selectedSessions = r.selected
      } catch (e) {
        sessionsError = e instanceof SessionError ? e.code : 'SESSION_SELECTION_FAILED'
      }
    }

    // ── 9. Send confirmation email only for auto-confirmed registrations ──────
    // Manual approval registrations stay pending; email is sent from the
    // approve endpoint once the organizer reviews and approves the registration.
    //
    // RD-B4 Task 6 — the registration is ALREADY committed here. A notification failure must never be
    // reported as "Registration failed" (the attendee would retry, or give up, on a registration that
    // exists). Guarded exactly as settlement guards the paid path: logged, and the registration keeps
    // its emailStatus ('pending' unless the send recorded otherwise) for the organizer's Resend Email.
    //
    // PL-A8C — delivered NOW (awaited, as the inline send was) through the outbox message the registration transaction
    // staged: the same REGISTRATION_CONFIRMATION template and WhatsApp hand-off, re-read from the records. A crash or
    // a provider failure here no longer loses it — the ops-alerts cron re-delivers it. Never throws.
    if (approvalMode !== 'manual') {
      const delivery = await deliverAttendeeNow(confirmationOutboxId(result.registrationId))
      if (delivery === 'retry' || delivery === 'failed') {
        captureError(new Error(`confirmation email ${delivery}`), { scope: 'submit.email_deferred', detail: 'non-fatal — registration committed; the outbox retries it', registrationId: result.registrationId })
      }
    }

    // Team Registration 2.0 · B2 — the browser that created this booking receives its booking token (member-model only).
    const bookingToken = await bookingTokenForRegistration(result.registrationId)
    return NextResponse.json({
      success:        true,
      registrationId: result.registrationId,
      ticketCode:     result.ticketCode,
      eventName,
      passName,
      selectedSessions,
      sessionsError,
      ...(bookingToken ? { bookingToken } : {}),
    })
  } catch (err) {
    if (err instanceof IdempotencyHitError) {
      const bookingToken = await bookingTokenForRegistration(err.registrationId)
      return NextResponse.json({
        success:        true,
        registrationId: err.registrationId,
        ticketCode:     err.ticketCode,
        eventName,
        passName,
        ...(bookingToken ? { bookingToken } : {}),
      })
    }
    if (err instanceof InviteCodeRefusedError) {
      const { reason, error, status } = err.refusal
      return NextResponse.json({ success: false, reason, error }, { status })
    }
    if (err instanceof WaiverNotAcceptedError) {
      // The wording changed (or the waiver was switched on) between the check above and the write.
      return NextResponse.json(
        {
          success: false,
          reason:  err.reason,
          error:   err.reason === 'WAIVER_CHANGED'
            ? 'The event waiver has been updated. Please reload the page, read it and accept it again.'
            : 'Please read and accept the event waiver to register.',
        },
        { status: err.reason === 'WAIVER_CHANGED' ? 409 : 400 },
      )
    }
    if (err instanceof DuplicateRegistrationError) {
      return NextResponse.json(
        {
          success: false,
          reason:  err.reason,
          error:   err.reason === 'DUPLICATE_EMAIL'
            ? 'A registration with this email address already exists.'
            : 'A registration with this mobile number already exists.',
        },
        { status: 409 },
      )
    }
    if (err instanceof EventDeletionInProgressError) {
      // F-01 follow-up — the event is being permanently deleted (lib/events/eventDeletionGate.ts).
      return NextResponse.json(
        { success: false, reason: err.reason, error: 'This event is no longer accepting registrations.' },
        { status: 409 },
      )
    }
    if (err instanceof CapacityExceededError) {
      return NextResponse.json(
        {
          success: false,
          reason:  err.reason,
          error:   err.reason === 'REGISTRATIONS_RESTRICTED'
            ? SERVICE_RESTRICTED_MESSAGE.registrations
            : err.reason === 'LICENCE_INACTIVE'
            ? 'This event is not accepting registrations right now.'
            : err.reason === 'EVENT_CAPACITY_FULL'
            ? 'This event is now full.'
            : err.reason === 'PASS_NOT_AVAILABLE'
            ? 'This pass is no longer available.'
            : 'This pass is now sold out.',
        },
        { status: 409 },
      )
    }
    if (err instanceof CouponExhaustedError) {
      return NextResponse.json(
        { success: false, reason: 'COUPON_EXHAUSTED', error: 'This coupon has reached its usage limit.' },
        { status: 409 },
      )
    }
    if (err instanceof DocumentAttachError) {
      // A switch went off, or a document was used by another submission, after the checks above.
      return NextResponse.json(
        {
          success: false, reason: err.code,
          error: err.code === 'UPLOADS_UNAVAILABLE'
            ? 'Document uploads are no longer available for this event. Please reload the page and register again.'
            : err.code === 'DOCUMENT_ALREADY_USED'
              ? 'A document you attached was already used for another registration. Please upload it again.'
              : 'Please upload your documents again.',
        },
        { status: err.code === 'UPLOADS_UNAVAILABLE' ? 423 : 409 },
      )
    }
    console.error('[submit] Unexpected error:', err)
    return NextResponse.json(
      { success: false, error: 'Registration failed. Please try again.' },
      { status: 500 },
    )
  }
}

