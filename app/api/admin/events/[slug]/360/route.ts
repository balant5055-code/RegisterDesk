// GET /api/admin/events/[slug]/360 — Event 360 overview + permanent Health Panel.
//
// The backbone read for the Event 360 Console. Admin-gated. Resolves the event →
// its owning organizer → REUSES existing services (getLicenseDetail, getEventStats)
// and O(1) counters. NO organizer API is called, NO business logic is duplicated,
// and NO registration document is read.
//
// RD-E360-P1 — the Overview also carries the event's service allowances, the effective state of eight
// features and eight health indicators, all decided in lib/admin/event360Overview.ts from the facts read
// below (point reads + count() aggregates; no collection scan, no polling). Certificates and
// Communications are further informed client-side by the (lazy) analytics endpoint when it is opened.

import { NextRequest, NextResponse } from 'next/server'
import { financialViewFor } from '@/lib/admin/financialGuard'
import { adminDb }                   from '@/lib/firebase/admin'
import { resolveAdminUid }           from '@/lib/admin/auth'
import { parseEmailProviderName }    from '@/lib/email/providerName'
import { getLicenseDetail }          from '@/lib/admin/licenseAdminService'
import type { LicenseDetail }        from '@/lib/admin/licenseAdminTypes'
import { getEventStats }             from '@/lib/firebase/firestore/registrationCounters'
import { EVENT_SERVICE_ALLOWANCES, type ServiceLedgerDoc } from '@/lib/licensing/serviceAllowanceLedger'
import { readEventPhotoCapacity }    from '@/features/media-studio/services/photoCapacityGate'
import { EVENT_ADMIN_CONTROLS }      from '@/lib/coupons/eventCouponSwitch'
import { serviceRestrictionsFrom }   from '@/lib/events/serviceRestrictions'
import { getFeatureFlags }           from '@/lib/config/resolveFeatureFlags'
import { getCommunicationConfig }    from '@/lib/communications/resolveCommunicationConfig'
import { isMetaConfigured }          from '@/lib/whatsapp/config'
import { isWhatsAppTicketQrEnabled } from '@/lib/registrations/whatsappTicketQr'
import { readGlobalParticipantUploads } from '@/lib/registrations/participantUploadsServer'
import { buildServices, buildFeatures, buildHealth, usagePercent, type LedgerRead, type OverviewFacts } from '@/lib/admin/event360Overview'
import type {
  Event360Overview, Event360Response, HealthIndicator,
} from '@/lib/admin/event360Types'

interface RouteContext { params: Promise<{ slug: string }> }

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

function tsToISO(ts: unknown): string | null {
  if (ts && typeof (ts as { toDate?: () => Date }).toDate === 'function') {
    try { return (ts as { toDate: () => Date }).toDate().toISOString() } catch { return null }
  }
  return null
}
function tsMs(ts: unknown): number | null {
  if (ts && typeof (ts as { toMillis?: () => number }).toMillis === 'function') {
    try { return (ts as { toMillis: () => number }).toMillis() } catch { return null }
  }
  return null
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const num = (v: unknown): number => (typeof v === 'number' ? v : 0)

/** Event slugs and draft ids keep their case (e.g. `kochi-marathon-YYw3OU`, `d_2bf9…`): document ids only. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/

/**
 * RD-E360-P1 — the event's prepaid allowance ledger, ONE point read. The ledger is keyed by a GLOBAL draft
 * id, so it counts only when it belongs to the event's owner (the isolation rule of photoCapacityGate's
 * ownedMediaLine and serviceAllowanceLedger's LEDGER_OWNER_MISMATCH): another organizer's ledger is never shown.
 */
async function readOwnedLedger(draftId: string | null, ownerUid: string): Promise<LedgerRead> {
  if (!draftId) return { status: 'no_draft' }
  try {
    const snap = await adminDb.doc(`${EVENT_SERVICE_ALLOWANCES}/${draftId}`).get()
    if (!snap.exists) return { status: 'missing' }
    const ledger = snap.data() as ServiceLedgerDoc
    return ownerUid && ledger.organizerUid === ownerUid ? { status: 'ok', ledger } : { status: 'not_owned' }
  } catch {
    return { status: 'unreadable' }
  }
}

export async function GET(req: NextRequest, ctx: RouteContext): Promise<NextResponse> {
  const adminUid = await resolveAdminUid(req.headers.get('authorization'))
  if (!adminUid) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const { slug } = await ctx.params
  // RD-E360-P1 — the event's identity is a document id: anything else is refused before any read.
  if (!ID_RE.test(slug)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400 })

  const eventSnap = await adminDb.collection('events').doc(slug).get()
  if (!eventSnap.exists) return NextResponse.json({ error: 'Event not found' }, { status: 404 })
  const ev  = eventSnap.data() as Record<string, unknown>
  const uid = str(ev.uid) ?? ''
  const draftId = typeof ev.draftId === 'string' && ID_RE.test(ev.draftId) ? ev.draftId : null

  // Resolve owning organizer + license + O(1) counters in parallel (no scans). RD-E360-P1 adds point reads
  // (the allowance ledger, the event's admin controls, the platform upload switch), three count()
  // aggregates (coupons; the two photo counts inside readEventPhotoCapacity) and the cached
  // Business Configuration sections. Each is independently non-fatal: a failure shows as unavailable.
  const [licSnap, userSnap, licenseRead, stats, ledger, photos, controls, couponCount, flags, comm, qrEnabled, uploadsSwitch] = await Promise.all([
    adminDb.doc(`eventLicenses/${slug}`).get().catch(() => null),
    uid ? adminDb.doc(`users/${uid}`).get() : Promise.resolve(null),
    getLicenseDetail(slug).catch(() => 'unreadable' as const),
    getEventStats(slug),
    readOwnedLedger(draftId, uid),
    uid && draftId ? readEventPhotoCapacity(uid, draftId).catch(() => null) : Promise.resolve(null),
    adminDb.doc(`${EVENT_ADMIN_CONTROLS}/${slug}`).get().then(s => (s.exists ? s.data() as Record<string, unknown> : undefined), () => null),
    adminDb.collection('events').doc(slug).collection('coupons').count().get().then(a => a.data().count, () => null),
    getFeatureFlags().catch(() => null),
    getCommunicationConfig().catch(() => null),
    isWhatsAppTicketQrEnabled(),
    readGlobalParticipantUploads(),
  ])
  // RD-E360-P7 — "no licence" only when both reads succeeded and found none; a failed read is reported as unavailable.
  const licenseUnavailable = licSnap === null || licenseRead === 'unreadable' || (licenseRead === null && licSnap.exists)
  const licenseDetail = licenseUnavailable ? null : licenseRead as LicenseDetail | null   // 'unreadable' is excluded above
  const licDoc = licSnap?.exists ? (licSnap.data() as Record<string, unknown>) : null
  const user   = userSnap && userSnap.exists ? (userSnap.data() as Record<string, unknown>) : null

  // Coupon (denormalized on the license order) — best-effort, never fatal.
  let coupon: Event360Overview['coupon'] = null
  const orderId = str(licDoc?.orderId)
  if (orderId) {
    const orderSnap = await adminDb.doc(`licenseOrders/${orderId}`).get().catch(() => null)
    const order = orderSnap && orderSnap.exists ? (orderSnap.data() as Record<string, unknown>) : null
    if (order && str(order.couponCode)) {
      coupon = {
        code:            str(order.couponCode),
        campaign:        str(order.campaign),
        discountPaise:   num(order.discountPaise),
        finalPricePaise: typeof order.finalPricePaise === 'number' ? order.finalPricePaise : null,
      }
    }
  }

  const ed        = rec(ev.eventDetails)
  const info      = rec(ed.info)
  const schedule  = rec(ed.schedule)
  const venue     = rec(ed.venue)
  const organizer = rec(ed.organizer)
  const physical  = rec(venue.physical)
  const online    = rec(venue.online)

  const row = licenseDetail?.row ?? null
  const expiresMs = tsMs(licDoc?.expiresAt)
  const consumed  = licDoc?.consumed === true
  const expired   = expiresMs != null && expiresMs < Date.now() && !consumed

  const license: Event360Overview['license'] = row ? {
    tier:              row.tier,
    displayStatus:     row.displayStatus,
    paymentStatus:     row.paymentStatus,
    registrationLimit: row.registrationLimit,
    used:              row.used,
    amountPaidPaise:   row.amountPaidPaise,
    hasOverrides:      row.hasOverrides,
    complimentary:     row.complimentary,
    expiresAt:         tsToISO(licDoc?.expiresAt),
    consumed,
    refundState:       licenseDetail?.refundState ?? null,
  } : null

  const counter = stats.counter
  const counters = {
    totalRegistrations: num(counter?.totalCount),
    checkedIn:          num(counter?.checkedInCount),
    revenuePaise:       num(counter?.revenuePaise),
    pending:            num(counter?.pendingCount),
    cancelled:          num(counter?.cancelledCount),
    rejected:           num(counter?.rejectedCount),
    reserved:           num(counter?.reservedCount),
    attendancePercent:  usagePercent(num(counter?.checkedInCount), num(counter?.totalCount)),
    statsComplete:      stats.complete,
  }

  // ── RD-E360-P1 · services, effective features and the eight health indicators ──
  const facts: OverviewFacts = {
    event: ev, ownerUid: uid, draftId,
    accountLogo: str(rec(user?.branding).logoUrl),
    licenseUnavailable,
    license: license ? { registrationLimit: license.registrationLimit, used: license.used } : null,
    counters: {
      confirmed: counters.totalRegistrations, pending: counters.pending, cancelled: counters.cancelled,
      rejected: counters.rejected, reserved: counters.reserved, checkedIn: counters.checkedIn, complete: counters.statsComplete,
    },
    ledger, photos, controls, couponCount,
    platform: {
      whatsappProviderConfigured: isMetaConfigured(),
      whatsappEnabled: comm ? comm.whatsapp.enabled === true : null,
      whatsappQrEnabled: qrEnabled,
      flags: flags ? { brandedTickets: flags.brandedTickets === true, coupons: !!flags.coupons, certificates: !!flags.certificates } : null,
      participantUploads: uploadsSwitch,
    },
  }
  const services = buildServices(facts)
  const features = buildFeatures(facts, services)
  const health: HealthIndicator[] = buildHealth(slug, license ? {
    displayStatus: license.displayStatus, paymentStatus: license.paymentStatus, tier: license.tier,
    hasOverrides: license.hasOverrides, expired, refundState: license.refundState,
  } : null, facts.counters, services, features, facts.platform.flags?.brandedTickets === true, controls)

  const overview: Event360Overview = {
    slug,
    eventName:        str(info.name) ?? 'Untitled Event',
    tagline:          str(info.tagline) ?? '',
    eventType:        str(ev.eventType),
    lifecycleStatus:  str(ev.lifecycleStatus),
    reviewStatus:     str(ev.reviewStatus),
    moderationStatus: str(ev.moderationStatus),
    // Read from the PERSISTED event doc via the shared parser — never from the client.
    emailProvider:    parseEmailProviderName(ev.emailProvider),
    organizer: {
      uid,
      name:      str(user?.name) ?? str(organizer.name),
      email:     str(user?.email) ?? str(organizer.email),
      workspace: str(user?.organizationName),
      phone:     str(organizer.phone),
    },
    schedule: {
      startDate: str(schedule.startDate),
      startTime: str(schedule.startTime),
      endDate:   str(schedule.endDate),
      timezone:  str(schedule.timezone),
    },
    venue: {
      type:  str(venue.type),
      name:  str(physical.name) ?? str(online.platform),
      city:  str(physical.city),
      state: str(physical.state),
    },
    license,
    licenseUnavailable,
    coupon,
    counters,
    lifecycle: {
      createdAt:   tsToISO(ev.createdAt),
      publishedAt: tsToISO(ev.publishedAt),
      approvedAt:  tsToISO(ev.approvedAt),
    },
    health,
    services,
    features,
    restricted: controls === null ? null : serviceRestrictionsFrom(controls).filter(r => r.restricted).map(r => r.service),
  }

  // RD-CLOSE — mixed moderation + money view: money fields are withheld unless Super Admin (ADMIN_UIDS).
  return NextResponse.json(await financialViewFor(req, { overview } satisfies Event360Response), {
    headers: { 'Cache-Control': 'no-store' },
  })
}
