// GET  /api/organizer/events/[eventId]/certificates/jobs — list bulk jobs
// POST /api/organizer/events/[eventId]/certificates/jobs — enqueue a bulk job
//
// Creating a job only enqueues it (status `pending`). Processing is driven by
// repeated calls to the /process endpoint (resumable). Security: auth + event
// ownership.
//
// One generation at a time per event: while a job is pending or processing, another POST creates nothing and answers
// 409 GENERATION_IN_PROGRESS with that job (lib/certificates/generationLock — the check and the create are one
// transaction). `dryRun: true` counts what the run would do for the confirmation (GenerationQuote) and creates nothing.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { organizerStatusGuard }      from '@/lib/admin/organizerStatus'
import { getActiveTemplate, getTemplateById, getSettings, listJobs } from '@/lib/certificates/firestore'
import { activeGenerationJob, createGenerationJob, generationInProgressBody } from '@/lib/certificates/generationLock'
import { reviewIds, reviewSummary, type ReviewArgs } from '@/lib/certificates/review'
import type { GenerationQuote } from '@/lib/certificates/generationConfirm'
import { checkRateLimit }            from '@/lib/rateLimit'
import { captureError }              from '@/lib/monitoring/sentry'
import { loadEventContext, countScopeTotal } from '@/lib/certificates/jobs'
import { validateJobCreate }         from '@/lib/certificates/validation'
import { ensureTemplateVersion }     from '@/lib/certificates/templateVersions'
import { checkTemplateForGeneration, TEMPLATE_INVALID_CODE } from '@/lib/certificates/templateValidation'
import { findTypeConflict, typeConflictBody } from '@/lib/certificates/typeConflict'
import { readCertificateCapacity, newCertificatesAtLeast, certificateJobCapacityDecision } from '@/lib/certificates/capacity'
import { isServiceRestricted } from '@/lib/events/serviceRestrictionGate'
import { isEventCancelled }  from '@/lib/certificates/eventGate'
import { DESIGN_NOT_APPROVED_CODE, DESIGN_NOT_APPROVED_MESSAGE, EVENT_CANCELLED_CODE, EVENT_CANCELLED_MESSAGE } from '@/lib/certificates/eligibility'
import { pinPrograms, programFor } from '@/lib/certificates/programs'
import { SERVICE_RESTRICTED_CODE, SERVICE_RESTRICTED_MESSAGE } from '@/lib/events/serviceRestrictions'
import { serializeCertificateJob, certificatesSwitchedOff, CERTIFICATES_SWITCHED_OFF_MESSAGE } from '@/lib/certificates/types'
import type { SerializedCertificateJob, CertificateType, CertificateTemplateDoc } from '@/lib/certificates/types'
import type { AssignmentRule }       from '@/lib/certificates/assignment'

type Params = { params: Promise<{ eventId: string }> }

async function authUid(req: NextRequest): Promise<{ uid: string; callerUid: string } | { error: NextResponse }> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return { error: NextResponse.json({ error: authz.error }, { status: authz.status }) }
  return { uid: authz.workspaceUid, callerUid: authz.callerUid }
}

export interface JobsListResponse { jobs: SerializedCertificateJob[] }

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { eventId } = await params
  const auth = await authUid(req)
  if ('error' in auth) return auth.error

  const ctx = await loadEventContext(auth.uid, eventId)
  if (!ctx.ok && ctx.code === 'not_found') {
    return NextResponse.json({ error: 'Event not found' }, { status: 404 })
  }

  const jobs = (await listJobs(eventId, auth.uid)).map(serializeCertificateJob)
  return NextResponse.json({ jobs } satisfies JobsListResponse)
}

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { eventId } = await params
  const auth = await authUid(req)
  if ('error' in auth) return auth.error

  const blocked = await organizerStatusGuard(auth.uid)
  if (blocked) return NextResponse.json({ error: blocked.message }, { status: 403 })

  const ctx = await loadEventContext(auth.uid, eventId)
  if (!ctx.ok) {
    return ctx.code === 'not_found'
      ? NextResponse.json({ error: 'Event not found' }, { status: 404 })
      : NextResponse.json({ error: 'Event not published' }, { status: 422 })
  }

  // RD-E360-P5 — refused up front while certificates are restricted for this event (generateCertificate refuses too).
  if (await isServiceRestricted(ctx.ctx.eventSlug, 'certificates')) {
    return NextResponse.json({ error: SERVICE_RESTRICTED_MESSAGE.certificates, code: SERVICE_RESTRICTED_CODE }, { status: 403 })
  }

  if (await isEventCancelled(ctx.ctx.eventSlug)) {
    return NextResponse.json({ error: EVENT_CANCELLED_MESSAGE, code: EVENT_CANCELLED_CODE }, { status: 409 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const parsed = validateJobCreate(body)
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const { scope, registrationIds, autoEmail, confirmDifferentType, limitToCredits } = parsed.value

  const settings = await getSettings(eventId)
  if (certificatesSwitchedOff(settings)) {
    return NextResponse.json({ error: CERTIFICATES_SWITCHED_OFF_MESSAGE, code: 'CERTIFICATES_SWITCHED_OFF' }, { status: 409 })
  }
  // One run at a time: the running job is answered instead of starting another (and again, atomically, at create).
  const running = await activeGenerationJob(eventId, auth.uid)
  if (running) return NextResponse.json(generationInProgressBody(running), { status: 409 })

  let certificateType: CertificateType = parsed.value.certificateType ?? settings?.defaultType ?? 'participation'

  // "Generate by program" (GA-6 S3): when the body names a program rule, the job uses
  // THAT program's template + type and only issues to matching participants. Otherwise each
  // participant gets the program that matches them — the rule a single issue applies — and the
  // active template when none does, or when the organizer explicitly chose one type for everyone.
  let template: CertificateTemplateDoc | null = await getActiveTemplate(eventId, auth.uid)
  let assignmentFilter: AssignmentRule | null = null
  const programRuleId = typeof (body as Record<string, unknown>)?.programRuleId === 'string'
    ? (body as Record<string, unknown>).programRuleId as string : ''
  if (programRuleId) {
    const rule = (settings?.assignmentRules ?? []).find(r => r.id === programRuleId)
    if (!rule) return NextResponse.json({ error: 'Unknown certificate program' }, { status: 422 })
    const t = await getTemplateById(rule.templateId)
    if (!t || t.eventId !== eventId || t.organizerUid !== auth.uid) {
      return NextResponse.json({ error: 'Program template not found' }, { status: 422 })
    }
    template = t
    certificateType = rule.certificateType ?? certificateType
    // Persist a clean rule (no undefined keys — Firestore rejects undefined).
    assignmentFilter = {
      id: rule.id, field: rule.field, op: rule.op, templateId: rule.templateId,
      ...(rule.value !== undefined ? { value: rule.value } : {}),
      ...(rule.certificateType ? { certificateType: rule.certificateType } : {}),
      ...(rule.label ? { label: rule.label } : {}),
    }
  }

  if (!template) {
    return NextResponse.json({ error: 'No active certificate template for this event' }, { status: 422 })
  }

  const pinned = parsed.value.applyPrograms || programRuleId ? await pinPrograms(settings?.assignmentRules, eventId, auth.uid) : null

  // The confirmation's numbers, counted here with the eligibility review's rules. Creates, reserves and sends nothing.
  if ((body as Record<string, unknown>)?.dryRun === true) {
    const rl = checkRateLimit(`${auth.uid}:${auth.callerUid}`, 'certificate-quote', 60, 60 * 1000)
    if (rl.limited) return NextResponse.json({ error: 'Too many requests. Please try again in a minute.' }, { status: 429 })
    // A run for one program only is filtered per page: it cannot be counted ahead.
    if (programRuleId) return NextResponse.json({ quote: null }, { headers: { 'Cache-Control': 'no-store' } })
    const args: ReviewArgs = {
      eventId, eventSlug: ctx.ctx.eventSlug, organizerUid: auth.uid, certificateType, activeTemplateId: template.templateId,
      scope: scope === 'checked_in' ? 'checked_in' : 'all',
      rules: parsed.value.applyPrograms && settings?.assignmentRules?.length ? settings.assignmentRules : null,
    }
    try {
      const [counted, capacity] = await Promise.all([
        registrationIds ? reviewIds(args, registrationIds).then(groups => ({ groups, exact: true })) : reviewSummary(args),
        readCertificateCapacity(eventId).catch(() => null),
      ])
      const toGenerate = counted.groups.eligible ?? 0
      const alreadyIssued = (counted.groups.already_issued ?? 0) + (counted.groups.revoked ?? 0)
      const quote: GenerationQuote = { available: capacity?.available ?? null, selected: toGenerate + alreadyIssued, alreadyIssued, toGenerate, exact: counted.exact }
      return NextResponse.json({ quote }, { headers: { 'Cache-Control': 'no-store' } })
    } catch (err) {
      captureError(err, { scope: 'certificate_generation_quote', area: 'certificate', eventId })
      return NextResponse.json({ error: 'The certificates could not be counted right now. Please try again.' }, { status: 503 })
    }
  }

  // The job keeps ONE design: the template as it is now, captured as a version and checked before anything starts.
  const versioned = await ensureTemplateVersion(template.templateId)
  if (!versioned) return NextResponse.json({ error: 'No active certificate template for this event' }, { status: 422 })
  const designs = [versioned, ...(programRuleId ? [] : pinned?.templates ?? []).filter(t => t.versionId !== versioned.versionId)]
  for (const t of designs) {
    const check = await checkTemplateForGeneration(t, {
      eventName: ctx.ctx.eventName, eventDate: ctx.ctx.eventDate, eventLocation: ctx.ctx.eventLocation, organizerName: ctx.ctx.organizerName,
    })
    if (!check.ok) {
      return NextResponse.json({ error: designs.length > 1 ? `${t.name}: ${check.error}` : check.error, code: TEMPLATE_INVALID_CODE, issues: check.issues }, { status: 422 })
    }
  }

  // The organizer approved a preview of exact design versions: never generate with one they have not seen.
  const approved = parsed.value.approvedVersionIds
  if (approved && designs.some(t => !approved.includes(t.versionId))) {
    return NextResponse.json({ error: DESIGN_NOT_APPROVED_MESSAGE, code: DESIGN_NOT_APPROVED_CODE }, { status: 409 })
  }

  // Another certificate TYPE for people who already have one is a second set: the organizer confirms it.
  if (!confirmDifferentType) {
    const conflict = await findTypeConflict({
      organizerUid: auth.uid, eventId, eventSlug: ctx.ctx.eventSlug, certificateType, scope, registrationIds, programFilter: assignmentFilter,
      ...(pinned && !programRuleId ? {
        typeFor: reg => programFor(pinned.programs.rules, reg, { templateId: '', certificateType }, id => !!pinned.programs.versions[id]).certificateType,
      } : {}),
    })
    if (conflict) return NextResponse.json(typeConflictBody(conflict, certificateType, !!pinned && !programRuleId), { status: 409 })
  }

  // RD-CERT-JOB-CAPACITY-01 — refuse UP FRONT a job that certainly needs more new certificates than
  // the event can fund (402, same code as the issue route), instead of accepting it and failing
  // every new certificate one by one. Only a CERTAIN shortfall is refused: the bound is a lower
  // bound, and an unreadable ledger or an unboundable job (program filter, many explicit ids) is
  // accepted — generateCertificate's transactional reservation stays the authority, including
  // between concurrent jobs that each passed this check.
  const capacity = await readCertificateCapacity(eventId).catch(() => null)
  if (capacity) {
    const needAtLeast = await newCertificatesAtLeast({
      organizerUid: auth.uid, eventId, eventSlug: ctx.ctx.eventSlug, certificateType: pinned && !programRuleId ? null : certificateType,
      scope, registrationIds, programFilter: assignmentFilter !== null,
    }).catch(() => null)
    const decision = certificateJobCapacityDecision(capacity, needAtLeast, limitToCredits)
    if (!decision.ok) return NextResponse.json(decision.body, { status: 402 })
  }

  // Progress denominator (a program filter is applied per-page, so this may over-count).
  const total = registrationIds
    ? registrationIds.length
    : await countScopeTotal(auth.uid, ctx.ctx.eventSlug, scope)

  const made = await createGenerationJob(
    {
      eventId,
      organizerUid: auth.uid,
      createdBy:    auth.callerUid,
      templateId:   versioned.templateId,
      templateVersionId: versioned.versionId,
      templateVersion:   versioned.version ?? null,
      templateName:      versioned.name ?? null,
      limitToCredits,
      certificateType,
      scope,
      registrationIds,
      autoEmail,
      assignmentFilter,
      ...(pinned ? { programs: pinned.programs } : {}),
    },
    total,
  )
  // Another tab or device started one between the check above and here: that job is the answer.
  if (!made.created) return NextResponse.json(generationInProgressBody(made.job), { status: 409 })

  return NextResponse.json(
    { success: true, job: serializeCertificateJob(made.job) },
    { status: 201 },
  )
}
