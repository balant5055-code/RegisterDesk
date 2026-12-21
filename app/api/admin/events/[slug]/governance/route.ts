// GET /api/admin/events/[slug]/governance — Event 360 Governance workspace data.
//
// Super Admin only. RD-E360-P5 also returns the review and moderation state (with the last decisions), the event's
// service restrictions and the recorded compliance facts, so the tab needs one request. At most 25 document reads.
// Resolves the event → its immutable Event ID (draftId) →
// REUSES getBaseline (publish governance baseline + overrides) and getLicenseDetail
// (license row + overlay + order + immutable history). Read-only: every governance
// / license MUTATION is performed by the console through the EXISTING admin routes
// (POST /api/admin/licenses/[slug]), so no mutation logic is duplicated here.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { requireSuperAdmin }         from '@/lib/admin/financialGuard'
import { getLicenseDetail }          from '@/lib/admin/licenseAdminService'
import { getBaseline }               from '@/lib/events/governance/baseline'
import { resolveAccountStatus, resolveEmailVerification } from '@/lib/admin/organizerTypes'
import { effectiveModerationStatus, type ModerationStatus } from '@/lib/admin/moderation'
import { adminNames, safeHistoryText } from '@/lib/admin/event360History'
import { eventControlsRef }          from '@/lib/events/serviceRestrictionGate'
import { serviceRestrictionsFrom }   from '@/lib/events/serviceRestrictions'
import { readReviewHistory }         from '@/lib/events/reviewHistory'
import { feePolicyApplies, hasRecordedAcceptance } from '@/lib/legal/organizerAgreement'
import type { Event360Governance, GovernanceBaselineView } from '@/lib/admin/event360Types'

const DECISIONS_SHOWN = 5
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/

interface RouteContext { params: Promise<{ slug: string }> }

function tsToISO(ts: unknown): string | null {
  if (ts && typeof (ts as { toDate?: () => Date }).toDate === 'function') {
    try { return (ts as { toDate: () => Date }).toDate().toISOString() } catch { return null }
  }
  return null
}
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)

export async function GET(req: NextRequest, ctx: RouteContext): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response

  const { slug } = await ctx.params
  if (!SLUG_RE.test(slug)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400 })

  const eventSnap = await adminDb.collection('events').doc(slug).get()
  if (!eventSnap.exists) return NextResponse.json({ error: 'Event not found' }, { status: 404 })
  const ev      = eventSnap.data() as Record<string, unknown>
  const draftId = str(ev.draftId) ?? slug

  const uid     = str(ev.uid)
  const ownerDoc = (path: string) => uid ? adminDb.doc(`${path}/${uid}`).get().catch(() => null) : Promise.resolve(null)

  const [baseline, licenseRead, decisions, controls, userSnap, payoutSnap] = await Promise.all([
    getBaseline(draftId).catch(() => null),
    getLicenseDetail(slug).catch(() => 'unreadable' as const),
    readReviewHistory(slug, DECISIONS_SHOWN),
    eventControlsRef(slug).get().then(s => ({ data: s.exists ? s.data() : undefined }), () => null),
    ownerDoc('users'), ownerDoc('organizerPayoutProfiles'),
  ])
  const licenseUnavailable = licenseRead === 'unreadable'
  const license = licenseRead === 'unreadable' ? null : licenseRead
  // null = could not be read: never shown as "not restricted".
  const restrictions = controls ? serviceRestrictionsFrom(controls.data) : null
  const names = await adminNames([
    str(ev.moderationBy), ...decisions.map(d => d.actorUid), ...(restrictions ?? []).map(r => r.updatedBy),
  ])
  const nameOf = (u: string | null) => (u ? names.get(u) ?? null : null)
  const agreement = ev.publishAgreement && typeof ev.publishAgreement === 'object' ? ev.publishAgreement as Record<string, unknown> : null
  const user = userSnap?.exists ? userSnap.data() as Record<string, unknown> : null

  const review: Event360Governance['review'] = {
    lifecycleStatus:   str(ev.lifecycleStatus),
    reviewStatus:      str(ev.reviewStatus),
    reviewCycleId:     str(ev.reviewCycleId),
    submittedAt:       tsToISO(ev.publishedAt),
    resubmissionCount: typeof ev.resubmissionCount === 'number' ? ev.resubmissionCount : 0,
    decisions: decisions.map(d => ({
      id: d.id, action: d.action, actorRole: d.actorRole, actor: d.actorUid, actorName: nameOf(d.actorUid),
      text: safeHistoryText(d.comment ?? d.reason), category: d.category, notes: safeHistoryText(d.notes), at: d.at,
    })),
  }
  const moderation: Event360Governance['moderation'] = {
    status: effectiveModerationStatus(ev.moderationStatus as ModerationStatus | undefined),
    reason: safeHistoryText(ev.moderationReason), by: str(ev.moderationBy), byName: nameOf(str(ev.moderationBy)), at: tsToISO(ev.moderationAt),
  }
  const compliance: Event360Governance['compliance'] = {
    agreementAccepted: hasRecordedAcceptance(ev.publishAgreement, { paidEvent: feePolicyApplies(ev) }),
    agreementVersion:  str(agreement?.version),
    agreementAt:       tsToISO(agreement?.acceptedAt),
    organizerAccount:  user ? resolveAccountStatus(user.accountStatus) : null,
    organizerEmail:    user ? resolveEmailVerification(user) : null,
    payoutProfile:     payoutSnap ? (payoutSnap.exists ? (payoutSnap.get('isVerified') === true ? 'verified' : 'unverified') : 'missing') : null,
  }

  const baselineView: GovernanceBaselineView | null = baseline ? {
    eventId:          baseline.eventId,
    firstPublishedAt: tsToISO(baseline.firstPublishedAt),
    publishCount:     baseline.publishCount ?? 0,
    identity: baseline.identity ? {
      name:      str(baseline.identity.name),
      city:      str(baseline.identity.city),
      startDate: str(baseline.identity.startDate),
      eventType: str(baseline.identity.eventType),
    } : null,
    overrides: {
      publish:            baseline.overrides?.publish === true,
      identity:           baseline.overrides?.identity === true,
      registrationSafety: baseline.overrides?.registrationSafety === true,
    },
  } : null

  return NextResponse.json({
    baseline: baselineView, license, licenseUnavailable, review, moderation, compliance,
    restrictions: restrictions?.map(r => ({ ...r, reason: safeHistoryText(r.reason), updatedByName: nameOf(r.updatedBy) })) ?? null,
  } satisfies Event360Governance, {
    headers: { 'Cache-Control': 'no-store' },
  })
}
