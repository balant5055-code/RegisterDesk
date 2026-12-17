// POST /api/organizer/events/[eventId]/certificates/issue
//
// Manually issues a single certificate for one registration using the event's
// ACTIVE template, writing to the new `certificates` collection. Idempotent:
// re-issuing the same (event, registration, type) returns the existing record.
//
// Body: { registrationId: string, certificateType?: CertificateType, sendWhatsApp?: boolean }
// `sendWhatsApp` applies to this request only and is never stored; anything but `true` sends no message.
//
// Security: auth required; organizer must own the event; the registration must
// belong to this event.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { getFeatureFlags }           from '@/lib/config/resolveFeatureFlags'
import { checkRateLimit }            from '@/lib/rateLimit'
import { getActiveTemplate, getTemplateById, getSettings, CertificateIneligibleError } from '@/lib/certificates/firestore'
import {
  generateCertificate, CertificateInProgressError, CertificateTemplateNotDesignedError, CertificateAllowanceExhaustedError,
} from '@/lib/certificates/generate'
import { buildAssignmentContext, resolveAssignment } from '@/lib/certificates/assignment'
import { isCertificateType }         from '@/lib/certificates/validation'
import { serializeCertificate }      from '@/lib/certificates/types'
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

  // ── Active template ──────────────────────────────────────────────────────────
  const template = await getActiveTemplate(eventId, uid)
  if (!template) {
    return NextResponse.json({ error: 'No active certificate template for this event' }, { status: 422 })
  }

  // ── Certificate type (body → settings default → participation) ────────────────
  const settings = await getSettings(eventId)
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
  if (reg.status !== 'confirmed') {
    return NextResponse.json({ error: 'Registration is not confirmed' }, { status: 422 })
  }

  // ── Program assignment (GA-6 S3) — resolve which program (template + type) this
  //    participant gets. No rules → the active template + type (unchanged behaviour).
  let assignedTemplate = template
  let assignedType     = certificateType
  const res = resolveAssignment(
    settings?.assignmentRules,
    buildAssignmentContext(reg),
    { templateId: template.templateId, certificateType },
  )
  if (res.matchedRuleId && res.templateId !== template.templateId) {
    const t = await getTemplateById(res.templateId)
    if (t && t.eventId === eventId && t.organizerUid === uid) {
      assignedTemplate = t
      assignedType     = res.certificateType
    }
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
      template: assignedTemplate,
      issuedBy: callerUid,
      sendWhatsApp: (body as Record<string, unknown>)?.sendWhatsApp === true,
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
    if (err instanceof CertificateAllowanceExhaustedError) {
      // RD-CERT-CAPACITY-UX-01 — `code` lets the workspace offer the purchase path (additive).
      return NextResponse.json({ error: err.message, code: 'CERTIFICATE_CAPACITY_REQUIRED' }, { status: 402 })
    }
    if (err instanceof CertificateIneligibleError) {
      return NextResponse.json({ error: `Registration is not eligible for a certificate (${err.reason}).` }, { status: 422 })
    }
    console.error('[certificates/issue]', err)
    return NextResponse.json({ error: 'Certificate generation failed' }, { status: 500 })
  }
}
