// POST /api/organizer/events/[eventId]/certificates/issue
//
// Manually issues a single certificate for one registration using the event's
// ACTIVE template, writing to the new `certificates` collection. Idempotent:
// re-issuing the same (event, registration, type) returns the existing record.
//
// Body: { registrationId: string, certificateType?: CertificateType }
// Generating never sends anything. Delivery is its own confirmed step (…/certificates/delivery).
//
// Security: auth required; organizer must own the event; the registration must
// belong to this event.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { getFeatureFlags }           from '@/lib/config/resolveFeatureFlags'
import { checkRateLimit }            from '@/lib/rateLimit'
import { getActiveTemplate, getSettings, CertificateIneligibleError } from '@/lib/certificates/firestore'
import { activeGenerationJob, generationInProgressBody } from '@/lib/certificates/generationLock'
import {
  generateCertificate, CertificateInProgressError, CertificateTemplateNotDesignedError, CertificateAllowanceExhaustedError,
} from '@/lib/certificates/generate'
import { ServiceRestrictedError } from '@/lib/events/serviceRestrictionGate'
import { SERVICE_RESTRICTED_CODE } from '@/lib/events/serviceRestrictions'
import { programFor, usableProgramTemplates } from '@/lib/certificates/programs'
import { certificateExclusion, DESIGN_NOT_APPROVED_CODE, DESIGN_NOT_APPROVED_MESSAGE, CERTIFICATE_EXCLUSION_REASONS, EVENT_CANCELLED_CODE, type CertificateExclusion } from '@/lib/certificates/eligibility'
import { EventCancelledError } from '@/lib/certificates/eventGate'
import { isCertificateType }         from '@/lib/certificates/validation'
import { ensureTemplateVersion }     from '@/lib/certificates/templateVersions'
import { templateDesignIssues, TEMPLATE_INVALID_CODE } from '@/lib/certificates/templateValidation'
import { findTypeConflict, typeConflictBody } from '@/lib/certificates/typeConflict'
import { CertificateImageError }     from '@/lib/certificates/render'
import { CertificateTextError }      from '@/lib/certificates/certificateText'
import { serializeCertificate, certificatesSwitchedOff, CERTIFICATES_SWITCHED_OFF_MESSAGE } from '@/lib/certificates/types'
import type { RegistrationDocument } from '@/lib/registrations/types'
import type { CertificateType }      from '@/lib/certificates/types'
// RD-RACEOPS-01 (D3): supplies the race values for {{distance}}/{{finishTime}}/{{position}}.
import { resolveCertificateRaceResult } from '@/features/race-operations/services/certificateResults'
import { memberCertificateTargets, memberCertificateInput } from '@/lib/certificates/memberCertificates'
import type { GenerateContextInput } from '@/lib/certificates/generate'

type Params = { params: Promise<{ eventId: string }> }

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function fmtDate(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
}

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })

  // Feature flag (Business Configuration) — global certificates master switch.
  if (!(await getFeatureFlags()).certificates) {
    return NextResponse.json({ error: 'Certificates are currently disabled.' }, { status: 403 })
  }
  const uid       = authz.workspaceUid    // authorization / ownership scope
  const callerUid = authz.callerUid       // attribution: the issuing operator

  // Per-operator rate limit (workspace+operator): 60 manual issues / min each, so
  // one staff member can't exhaust the workspace's issuance budget.
  const rl = checkRateLimit(`${uid}:${callerUid}`, 'certificate-issue', 60, 60 * 1000)
  if (rl.limited) {
    return NextResponse.json({ error: 'Too many certificate requests. Please slow down.' }, { status: 429 })
  }

  const { eventId } = await params

  // ── Ownership + event data ─────────────────────────────────────────────────
  const draftSnap = await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()
  if (!draftSnap.exists) return NextResponse.json({ error: 'Event not found' }, { status: 404 })

  const draft   = draftSnap.data() as Record<string, unknown>
  const details = (draft.eventDetails as Record<string, unknown>) ?? {}
  const seo     = (details.seo      as Record<string, unknown>) ?? {}
  const info    = (details.info     as Record<string, unknown>) ?? {}
  const sched   = (details.schedule as Record<string, unknown>) ?? {}

  const slug = str(seo.urlSlug)
  if (!slug) return NextResponse.json({ error: 'Event not published' }, { status: 422 })

  const eventName     = str(info.name) || 'Event'
  const eventDate     = fmtDate(str(sched.startDate) || null)
  const eventLocation = str(info.location) || str(info.venue) || str(info.city)
  const organizerName = str(info.organizerName) || str(draft.organizerName) || ''

  // ── Body ───────────────────────────────────────────────────────────────────
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const registrationId = str((body as Record<string, unknown>)?.registrationId)
  if (!registrationId) return NextResponse.json({ error: 'registrationId is required' }, { status: 400 })

  const settings = await getSettings(eventId)
  if (certificatesSwitchedOff(settings)) {
    return NextResponse.json({ error: CERTIFICATES_SWITCHED_OFF_MESSAGE, code: 'CERTIFICATES_SWITCHED_OFF' }, { status: 409 })
  }

  // One generation at a time per event: a single issue waits for a running bulk job too (generationLock).
  const running = await activeGenerationJob(eventId, uid)
  if (running) return NextResponse.json(generationInProgressBody(running), { status: 409 })

  // ── Active template ──────────────────────────────────────────────────────────
  const template = await getActiveTemplate(eventId, uid)
  if (!template) {
    return NextResponse.json({ error: 'No active certificate template for this event' }, { status: 422 })
  }

  // ── Certificate type (body → settings default → participation) ────────────────
  const bodyType = (body as Record<string, unknown>)?.certificateType
  const certificateType: CertificateType = isCertificateType(bodyType)
    ? bodyType
    : (settings?.defaultType ?? 'participation')

  // ── Registration ─────────────────────────────────────────────────────────────
  const regSnap = await adminDb.collection('registrations').doc(registrationId).get()
  if (!regSnap.exists) return NextResponse.json({ error: 'Registration not found' }, { status: 404 })
  const reg = regSnap.data() as RegistrationDocument

  if (reg.organizerUid !== uid || reg.eventSlug !== slug) {
    return NextResponse.json({ error: 'Registration does not belong to this event' }, { status: 403 })
  }
  const excluded = certificateExclusion(reg)
  if (excluded) {
    return NextResponse.json({ error: `No certificate can be issued. ${CERTIFICATE_EXCLUSION_REASONS[excluded]}`, code: 'NOT_ELIGIBLE' }, { status: 422 })
  }

  // ── Program assignment (GA-6 S3) — which program (template + type) this participant gets: the same
  //    rule a bulk job applies (lib/certificates/programs). No rules, or the organizer explicitly chose one
  //    type for everyone → the active template + type.
  const rules  = (body as Record<string, unknown>)?.applyPrograms === false ? null : settings?.assignmentRules
  const usable = await usableProgramTemplates(rules, eventId, uid)
  const res = programFor(rules, reg, { templateId: template.templateId, certificateType }, id => usable.has(id))
  const assignedType = res.certificateType

  // ── One design, checked, for everything this request issues ───────────────────
  const versioned = await ensureTemplateVersion(res.templateId)
  if (!versioned) return NextResponse.json({ error: 'No active certificate template for this event' }, { status: 422 })
  const issues = templateDesignIssues(versioned)
  if (issues.length) return NextResponse.json({ error: issues.join(' '), code: TEMPLATE_INVALID_CODE, issues }, { status: 422 })

  // The organizer approved exact design versions in the preview: never issue one they have not seen.
  const approvedIds = (body as Record<string, unknown>)?.approvedVersionIds
  if (Array.isArray(approvedIds) && !approvedIds.includes(versioned.versionId)) {
    return NextResponse.json({ error: DESIGN_NOT_APPROVED_MESSAGE, code: DESIGN_NOT_APPROVED_CODE }, { status: 409 })
  }

  // ── A second certificate of another type needs the organizer's confirmation ───
  if ((body as Record<string, unknown>)?.confirmDifferentType !== true) {
    const conflict = await findTypeConflict({
      organizerUid: uid, eventId, eventSlug: slug, certificateType: assignedType, scope: 'single', registrationIds: [registrationId], programFilter: null,
    })
    if (conflict?.participants) return NextResponse.json(typeConflictBody(conflict, assignedType), { status: 409 })
  }

  // ── Race result (RD-RACEOPS-01 · approved decision D3) ─────────────────────
  // {{distance}}, {{finishTime}} and {{position}} have always existed in the placeholder
  // registry but were hardcoded to '' here, so they rendered blank on every certificate.
  // The resolver reads the PUBLISHED Official Snapshot only, and returns empty strings when
  // the event has no published results — so behaviour for a non-race event is unchanged.
  // It never throws: certificate issuance is never blocked by a results lookup.
  const raceResult = await resolveCertificateRaceResult({
    eventSlug: slug,
    passId:    reg.passId,
    bibNumber: reg.bibNumber,
  })

  // ── Generate ───────────────────────────────────────────────────────────────
  try {
    const baseInput: GenerateContextInput = {
        eventId,
        eventSlug:      slug,
        organizerUid:   uid,
        eventName,
        eventDate,
        eventLocation,
        organizerName,
        registrationId,
        attendeeName:   reg.attendee.name,
        attendeeEmail:  reg.attendee.email,
        ticketCode:     reg.ticketCode ?? '',
        passName:       reg.passName ?? '',
        bibNumber:      reg.bibNumber ?? '',
        distance:       raceResult.distance,
        finishTime:     raceResult.finishTime,
        position:       raceResult.position,
        category:       reg.bibCategory ?? '',
        // RD-CERT-PHOTO-01 — the registration is ALREADY loaded above, so passing the key
        // costs no extra read. This keeps MANUAL issuance identical to bulk: without it, a
        // bulk-issued certificate would carry the attendee's photo and a manually-issued one
        // silently would not. The bytes are fetched inside generateCertificate, and only when
        // the template actually places an attendeePhoto element.
        attendeePhotoKey: reg.attendeePhotoKey,
    }
    const issue = (input: GenerateContextInput) => generateCertificate({
      input,
      certificateType: assignedType,
      source:   'manual',
      template: versioned,
      issuedBy: callerUid,
    })

    // ── Team Registration 2.0 · Phase 7 — a member-model booking: per MEMBER ───
    // `memberId` issues that one member's certificate; without it, every active member gets their own (each
    // idempotent per member). Flag off / not a member-model booking: targets is null and the request is exactly as
    // before. A memberId on a booking that is not on the member model, or of another booking, is refused.
    const rawMemberId = str((body as Record<string, unknown>)?.memberId)
    const targets = await memberCertificateTargets(registrationId, reg, { requireAttendance: false })
    if (targets === null && rawMemberId) {
      return NextResponse.json({ error: 'Team member not found' }, { status: 404 })
    }
    if (targets !== null) {
      const chosen = rawMemberId ? targets.filter(t => t.memberId === rawMemberId) : targets
      if (chosen.length === 0) return NextResponse.json({ error: 'Team member not found' }, { status: 404 })
      const issued: Array<{ memberId: string; created: boolean; certificate: ReturnType<typeof serializeCertificate> }> = []
      for (const t of chosen) {
        const r = await issue(memberCertificateInput(baseInput, t))
        issued.push({ memberId: t.memberId, created: r.created, certificate: serializeCertificate(r.certificate) })
      }
      const anyCreated = issued.some(i => i.created)
      return NextResponse.json(
        { success: true, created: anyCreated, certificate: issued[0].certificate, memberCertificates: issued },
        { status: anyCreated ? 201 : 200 },
      )
    }

    const { certificate, created } = await issue(baseInput)

    return NextResponse.json(
      { success: true, created, certificate: serializeCertificate(certificate) },
      { status: created ? 201 : 200 },
    )
  } catch (err) {
    if (err instanceof CertificateInProgressError) {
      return NextResponse.json({ error: err.message }, { status: 409 })
    }
    // RD-CERT-2E — an undesigned template is an organizer action, not a server fault: it must
    // arrive as a message they can act on rather than an opaque 500.
    if (err instanceof CertificateTemplateNotDesignedError) {
      return NextResponse.json({ error: err.message }, { status: 422 })
    }
    // The participant's name or a placed image cannot be printed. The reserved credit was already given back.
    if (err instanceof CertificateTextError || err instanceof CertificateImageError) {
      return NextResponse.json({ error: err.message }, { status: 422 })
    }
    if (err instanceof ServiceRestrictedError) {
      // RD-E360-P5 — an administrative restriction, never reported as missing capacity (402).
      return NextResponse.json({ error: err.message, code: SERVICE_RESTRICTED_CODE }, { status: 403 })
    }
    if (err instanceof EventCancelledError) {
      return NextResponse.json({ error: err.message, code: EVENT_CANCELLED_CODE }, { status: 409 })
    }
    if (err instanceof CertificateAllowanceExhaustedError) {
      // RD-CERT-CAPACITY-UX-01 — `code` lets the workspace offer the purchase path (additive).
      return NextResponse.json({ error: err.message, code: 'CERTIFICATE_CAPACITY_REQUIRED' }, { status: 402 })
    }
    if (err instanceof CertificateIneligibleError) {
      return NextResponse.json({ error: `No certificate can be issued. ${CERTIFICATE_EXCLUSION_REASONS[err.reason as CertificateExclusion] ?? 'The registration no longer exists.'}`, code: 'NOT_ELIGIBLE' }, { status: 422 })
    }
    console.error('[certificates/issue]', err)
    return NextResponse.json({ error: 'Certificate generation failed' }, { status: 500 })
  }
}
