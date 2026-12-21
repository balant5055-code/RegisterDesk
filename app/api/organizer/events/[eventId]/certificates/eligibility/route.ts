// GET /api/organizer/events/[eventId]/certificates/eligibility
//
// Who would get a certificate, who would not and why — BEFORE anything is generated. Read-only: no certificate, no
// credit, no message (lib/certificates/review).
//
//   ?scope=all|checked_in &type=<certificate type> &programs=0      the summary, with the designs that would be used
//   … &list=1 &group=<review group> &cursor=<registration id>       one page of people
//
// Security: auth + event ownership; only the event's own registrations are read.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { checkRateLimit }            from '@/lib/rateLimit'
import { captureError }              from '@/lib/monitoring/sentry'
import { isServiceRestricted }       from '@/lib/events/serviceRestrictionGate'
import { SERVICE_RESTRICTED_MESSAGE } from '@/lib/events/serviceRestrictions'
import { CERTIFICATE_TYPES }         from '@/lib/certificates/constants'
import { EVENT_CANCELLED_MESSAGE, isReviewGroup } from '@/lib/certificates/eligibility'
import { isEventCancelled }          from '@/lib/certificates/eventGate'
import { certificateEmailsDisabled, getActiveTemplate, getSettings, getTemplateById } from '@/lib/certificates/firestore'
import { loadEventContext }          from '@/lib/certificates/jobs'
import { reviewRows, reviewSummary, type ReviewRow, type ReviewSummary } from '@/lib/certificates/review'
import { templateDesignIssues }      from '@/lib/certificates/templateValidation'
import { getTemplateVersion, templateVersionId } from '@/lib/certificates/templateVersions'
import { certificatesSwitchedOff, CERTIFICATES_SWITCHED_OFF_MESSAGE, type CertificateType } from '@/lib/certificates/types'

export const maxDuration = 60

type Params = { params: Promise<{ eventId: string }> }

export interface EligibilityDesign {
  templateId:      string
  name:            string
  versionId:       string
  /** The number this design has, or will get when it is first used. */
  version:         number
  certificateType: CertificateType
  /** Participants it would be used for; null when the event is too large to count one by one. */
  count:           number | null
  issues:          string[]
}
export interface EligibilitySummaryResponse {
  /** Why nothing can be generated for this event right now; null when it can. */
  blocked:     string | null
  hasPrograms: boolean
  summary:     Omit<ReviewSummary, 'designs'>
  designs:     EligibilityDesign[]
  /** The account's "Certificate emails" setting. */
  emailsOn:    boolean
}
export interface EligibilityListResponse { rows: ReviewRow[]; nextCursor: string | null }

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid
  const rl = checkRateLimit(`${uid}:${authz.callerUid ?? uid}`, 'certificate-eligibility', 60, 60 * 1000)
  if (rl.limited) return NextResponse.json({ error: 'Too many requests. Please try again in a minute.' }, { status: 429 })

  const { eventId } = await params
  const loaded = await loadEventContext(uid, eventId)
  if (!loaded.ok) {
    return loaded.code === 'not_found'
      ? NextResponse.json({ error: 'Event not found' }, { status: 404 })
      : NextResponse.json({ error: 'Publish the event first. Certificates are generated for its registrations.', code: 'NOT_PUBLISHED' }, { status: 409 })
  }
  const { eventSlug } = loaded.ctx

  const q = req.nextUrl.searchParams
  const [settings, active] = await Promise.all([getSettings(eventId), getActiveTemplate(eventId, uid)])
  const requested = q.get('type') as CertificateType | null
  const certificateType = requested && CERTIFICATE_TYPES.includes(requested) ? requested : settings?.defaultType ?? 'participation'
  const rules = settings?.assignmentRules?.length ? settings.assignmentRules : null
  const args = {
    eventId, eventSlug, organizerUid: uid, certificateType, activeTemplateId: active?.templateId ?? null,
    scope: q.get('scope') === 'checked_in' ? 'checked_in' as const : 'all' as const,
    rules: q.get('programs') === '0' ? null : rules,
  }

  try {
    if (q.get('list') === '1') {
      const group = q.get('group')
      const cursor = q.get('cursor')
      return NextResponse.json(await reviewRows(args, {
        group: isReviewGroup(group) ? group : null, cursor: cursor && !cursor.includes('/') ? cursor : null,
      }) satisfies EligibilityListResponse, { headers: { 'Cache-Control': 'no-store' } })
    }

    const [{ designs, ...summary }, restricted, cancelled, owner] = await Promise.all([
      reviewSummary(args), isServiceRestricted(eventSlug, 'certificates'), isEventCancelled(eventSlug),
      adminDb.collection('users').doc(uid).get(),
    ])
    // Every design a run would fix is listed, used right now or not: the job refuses one that was not approved. The active
    // one first — anyone no program matches gets it.
    const none = summary.exact ? 0 : null
    const wanted = [...designs]
    if (active && !wanted.some(d => d.templateId === active.templateId)) wanted.unshift({ templateId: active.templateId, certificateType, count: none })
    for (const r of args.rules ?? []) {
      if (!wanted.some(d => d.templateId === r.templateId)) wanted.push({ templateId: r.templateId, certificateType: r.certificateType ?? certificateType, count: none })
    }
    const described = await Promise.all(wanted.map(async (d): Promise<EligibilityDesign[]> => {
      const t = !d.templateId ? null : d.templateId === active?.templateId ? active : await getTemplateById(d.templateId)
      if (!t || t.eventId !== eventId || t.organizerUid !== uid) return []
      const versionId = templateVersionId(t.templateId, t)
      const v = await getTemplateVersion(versionId)
      return [{
        templateId: t.templateId, name: t.name, versionId, version: v?.version ?? (t.versionCount ?? 0) + 1,
        certificateType: d.certificateType, count: d.count, issues: templateDesignIssues(t),
      }]
    }))
    return NextResponse.json({
      blocked: restricted ? SERVICE_RESTRICTED_MESSAGE.certificates : cancelled ? EVENT_CANCELLED_MESSAGE
        : certificatesSwitchedOff(settings) ? CERTIFICATES_SWITCHED_OFF_MESSAGE : null,
      hasPrograms: !!rules, summary, designs: described.flat(),
      emailsOn: !certificateEmailsDisabled(owner.get('communications')),
    } satisfies EligibilitySummaryResponse, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    captureError(err, { scope: 'certificate_eligibility', area: 'certificate', eventId })
    return NextResponse.json({ error: 'The participants could not be checked right now. Please try again.' }, { status: 503 })
  }
}
