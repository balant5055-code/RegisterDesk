// RD-E360-P1 · Event 360 Overview — services, effective features and health. Server-side, PURE.
//
// The /360 route reads the facts (bounded point reads + count() aggregates, listed there) and hands them
// here. Nothing in this module reads, writes or estimates: every number it shows is one of those facts,
// and every on / off decision is made by the SAME function the live path uses —
//
//   WhatsApp confirmations / QR  lib/whatsapp/notificationPreferences (resolvedWhatsAppPreferences) +
//                                lib/registrations/sendWhatsAppConfirmation's gates (provider configured,
//                                communication.whatsapp.enabled, pricing.whatsappEnabled, capacity)
//   capacity                     lib/licensing/serviceAllowanceLedger (ledgerLine, spendableUnits, unavailableUnits)
//   certificates                 lib/certificates/capacity (certificateCapacityFrom) + featureFlags.certificates
//   photos                       lib/licensing/photoCapacity figures read by readEventPhotoCapacity
//   PDF branding                 lib/tickets/ticketBranding (isTicketBrandingOff, ticketOrganizer) +
//                                lib/tickets/organizerLogo (organizerLogoSource) + featureFlags.brandedTickets
//   coupons                      lib/coupons/eventCouponSwitch (eventCouponSwitchFrom) + featureFlags.coupons
//   participant documents        lib/registrations/participantUploads (resolveParticipantUploadPermission)
//   waitlist                     lib/waitlist/waitlistSettings (resolveWaitlistSettings)
//
// One deliberate difference from the live path, stated where it shows: the PDF branding check does NOT
// download the organizer's logo (that costs a storage fetch and up to 8 s). It applies every rule that
// can be decided without the file; whether the file itself is a usable PNG / JPEG is decided when each
// ticket is made, and a ticket whose logo cannot be read uses the standard design.

import {
  ledgerLine, spendableUnits, unavailableUnits, type ServiceLedgerDoc,
} from '@/lib/licensing/serviceAllowanceLedger'
import { certificateCapacityFrom } from '@/lib/certificates/capacity'
import { resolvedWhatsAppPreferences } from '@/lib/whatsapp/notificationPreferences'
import { isTicketBrandingOff, ticketOrganizer } from '@/lib/tickets/ticketBranding'
import { organizerLogoSource } from '@/lib/tickets/organizerLogo'
import { eventCouponSwitchFrom } from '@/lib/coupons/eventCouponSwitch'
import { resolveParticipantUploadPermission, organizerAllowsUploads, resolveEventSwitch, type GlobalSwitchStatus } from '@/lib/registrations/participantUploads'
import { isRestrictedIn } from '@/lib/events/serviceRestrictions'
import { resolveWaitlistSettings } from '@/lib/waitlist/waitlistSettings'
import type { PhotoCapacityFigures } from '@/lib/licensing/photoCapacity'
import type {
  FeatureStatus, FeatureState, HealthIndicator, HealthLevel, HealthTarget, ServiceUsage, ServiceState,
} from './event360Types'

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {})
const fmt = (n: number): string => n.toLocaleString('en-IN')

/** The share used, rounded; null when there is no finite, positive allocation. */
export function usagePercent(consumed: number | null, allocated: number | null): number | null {
  if (consumed === null || allocated === null || allocated <= 0) return null
  return Math.round((consumed / allocated) * 100)
}

/** available / low / exhausted from what is left — the 90 % line the registration health already used. */
function levelState(remaining: number, allocated: number, consumed: number): ServiceState {
  if (remaining <= 0) return 'exhausted'
  return consumed >= Math.floor(allocated * 0.9) ? 'low' : 'available'
}

// ─── Facts ────────────────────────────────────────────────────────────────────

/**
 * How the event's allowance ledger was read. `not_owned` — the ledger exists but belongs to another
 * organizer (a draft-id collision): none of it is this event's, so it is shown as unavailable, never used.
 */
export type LedgerRead =
  | { status: 'ok'; ledger: ServiceLedgerDoc }
  | { status: 'missing' }          // no ledger document: nothing was ever bought
  | { status: 'no_draft' }         // the event carries no draft id, so it has no ledger key
  | { status: 'not_owned' }
  | { status: 'unreadable' }

export interface LicenseFacts {
  registrationLimit: number | null   // null = unlimited
  used:              number
}

export interface CounterFacts {
  confirmed: number
  pending:   number
  cancelled: number
  rejected:  number
  reserved:  number
  checkedIn: number
  complete:  boolean
}

export interface PlatformFacts {
  /** Meta credentials present in the deployment (isMetaConfigured — a boolean, never a value). */
  whatsappProviderConfigured: boolean
  /** Business Configuration communication.whatsapp.enabled; null when unreadable. */
  whatsappEnabled:            boolean | null
  /** isWhatsAppTicketQrEnabled: the template is sendable AND featureFlags.whatsappTicketQr. */
  whatsappQrEnabled:          boolean
  /** featureFlags; null when the section could not be read. */
  flags: { brandedTickets: boolean; coupons: boolean; certificates: boolean } | null
  participantUploads: { enabled: boolean; status: GlobalSwitchStatus }
}

export interface OverviewFacts {
  event:        Rec
  ownerUid:     string
  draftId:      string | null
  /** users/{owner}.branding.logoUrl — already read by /360 for the organizer card. */
  accountLogo:  string | null
  license:      LicenseFacts | null
  /** The licence read failed (license is null then too): its limit is unknown, not absent. */
  licenseUnavailable?: boolean
  counters:     CounterFacts
  ledger:       LedgerRead
  /** readEventPhotoCapacity; null when it could not be read (or there is no draft / owner). */
  photos:       (PhotoCapacityFigures & { stored: number; inFlight: number }) | null
  /** eventAdminControls/{slug} data (undefined when the document does not exist); null when unreadable. */
  controls:     Rec | undefined | null
  /** count() of events/{slug}/coupons; null when the aggregate failed. */
  couponCount:  number | null
  platform:     PlatformFacts
}

const LEDGER_SOURCE = (draftId: string | null, line: string) => `eventServiceAllowances/${draftId ?? '—'}.${line}`

// ─── Services ─────────────────────────────────────────────────────────────────

export function registrationService(license: LicenseFacts | null, counters: CounterFacts, licenseUnavailable = false): ServiceUsage {
  const base = {
    key: 'registrations' as const, label: 'Registrations',
    heldUnits: 0, movedOutUnits: 0, carriedInUnits: 0,
    note: counters.reserved > 0 ? `${fmt(counters.reserved)} seat(s) held for paid registrations awaiting approval` : null,
    source: 'eventLicenses/{slug} (limit) · registrationCounters/{slug}.totalCount (confirmed)',
  }
  if (licenseUnavailable) {
    return { ...base, state: 'unavailable', allocated: null, consumed: counters.confirmed, remaining: null, usagePercent: null, note: 'The licence could not be read, so the registration limit is unknown.' }
  }
  if (!license) {
    return { ...base, state: 'no_license', allocated: null, consumed: counters.confirmed, remaining: null, usagePercent: null }
  }
  if (license.registrationLimit === null) {
    return { ...base, state: 'unlimited', allocated: null, consumed: license.used, remaining: null, usagePercent: null }
  }
  const limit = license.registrationLimit
  const remaining = Math.max(0, limit - license.used)
  return {
    ...base,
    state: limit <= 0 ? 'exhausted' : levelState(remaining, limit, license.used),
    allocated: limit, consumed: license.used, remaining, usagePercent: usagePercent(license.used, limit),
  }
}

function unavailableService(key: 'whatsapp' | 'certificates' | 'media', label: string, source: string, note: string): ServiceUsage {
  return {
    key, label, state: 'unavailable', allocated: null, consumed: null, remaining: null, usagePercent: null,
    heldUnits: 0, movedOutUnits: 0, carriedInUnits: 0, note, source,
  }
}

const LEDGER_NOTE: Record<'no_draft' | 'not_owned' | 'unreadable', string> = {
  no_draft:   'This event has no draft id, so it has no allowance ledger.',
  not_owned:  'The allowance ledger for this draft id belongs to another organizer — none of it is counted here.',
  unreadable: 'The allowance ledger could not be read.',
}

/** WhatsApp or certificates, straight from the ledger line (absent ledger ⇒ nothing bought). */
export function ledgerService(service: 'whatsapp' | 'certificates', read: LedgerRead, draftId: string | null): ServiceUsage {
  const label = service === 'whatsapp' ? 'WhatsApp messages' : 'Certificates'
  const source = LEDGER_SOURCE(draftId, service)
  if (read.status === 'no_draft' || read.status === 'not_owned' || read.status === 'unreadable') {
    return unavailableService(service, label, source, LEDGER_NOTE[read.status])
  }
  const ledger = read.status === 'ok' ? read.ledger : undefined
  const l = ledgerLine(ledger, service)
  const allocated = l.purchased + l.carriedIn
  const held = unavailableUnits(ledger, service)
  const remaining = spendableUnits(ledger, service)
  const common = {
    key: service, label, allocated, consumed: l.consumed, heldUnits: held,
    movedOutUnits: l.carriedOut + l.refunded, carriedInUnits: l.carriedIn, source,
  }
  if (allocated <= 0) {
    return { ...common, state: 'not_purchased', remaining: 0, usagePercent: null, note: 'Nothing was bought for this event.' }
  }
  return {
    ...common,
    state: levelState(remaining, allocated, l.consumed),
    remaining, usagePercent: usagePercent(l.consumed, allocated),
    note: held > 0 ? `${fmt(held)} unit(s) held by a refund or payment reversal in progress` : null,
  }
}

/** Photos: the ledger's media line sets the capacity; stored photos (and uploads in flight) use it. */
export function mediaService(read: LedgerRead, draftId: string | null, photos: OverviewFacts['photos']): ServiceUsage {
  const label = 'Photos'
  const source = `${LEDGER_SOURCE(draftId, 'media')} (capacity) · mediaAssets count() (photos)`
  if (read.status === 'no_draft' || read.status === 'not_owned' || read.status === 'unreadable') {
    return unavailableService('media', label, source, LEDGER_NOTE[read.status])
  }
  if (!photos) return unavailableService('media', label, source, 'The photo counts could not be read.')
  const ledger = read.status === 'ok' ? read.ledger : undefined
  const l = ledgerLine(ledger, 'media')
  const common = {
    key: 'media' as const, label, allocated: photos.capacity, consumed: photos.used,
    heldUnits: unavailableUnits(ledger, 'media'), movedOutUnits: l.carriedOut + l.refunded, carriedInUnits: l.carriedIn, source,
    note: photos.inFlight > 0 ? `${fmt(photos.stored)} stored · ${fmt(photos.inFlight)} upload(s) in progress` : null,
  }
  if (photos.capacity <= 0) {
    // Photos stored while no capacity is usable (e.g. all of it held by a refund) are still shown as used.
    return { ...common, state: photos.used > 0 ? 'exhausted' : 'not_purchased', remaining: 0, usagePercent: null }
  }
  return {
    ...common,
    state: levelState(photos.remaining, photos.capacity, photos.used),
    remaining: photos.remaining, usagePercent: usagePercent(photos.used, photos.capacity),
  }
}

export function buildServices(f: OverviewFacts): ServiceUsage[] {
  return [
    registrationService(f.license, f.counters, f.licenseUnavailable),
    ledgerService('whatsapp', f.ledger, f.draftId),
    ledgerService('certificates', f.ledger, f.draftId),
    mediaService(f.ledger, f.draftId, f.photos),
  ]
}

// ─── Effective features ───────────────────────────────────────────────────────

const feature = (key: FeatureStatus['key'], label: string, state: FeatureState, reason: string, source: string): FeatureStatus =>
  ({ key, label, state, reason, source })

/** RD-E360-P5 — an administrative decision, worded apart from missing capacity, the provider and the organizer's settings. */
const restrictedReason = (what: string): string => `A Super Admin restricted ${what} for this event (see Governance).`

/** Can this event send a WhatsApp message at all? null = yes; otherwise why not (and how to label it). */
function whatsappBlocker(f: OverviewFacts, wa: ServiceUsage): { state: FeatureState; reason: string } | null {
  const p = f.platform
  if (isRestrictedIn(f.controls, 'whatsapp')) return { state: 'off', reason: restrictedReason('WhatsApp') }
  if (!p.whatsappProviderConfigured) return { state: 'not_available', reason: 'WhatsApp is not connected on this deployment.' }
  if (p.whatsappEnabled === null)    return { state: 'not_available', reason: 'The platform communication settings could not be read.' }
  if (!p.whatsappEnabled)            return { state: 'not_available', reason: 'WhatsApp is switched off platform-wide (Business Configuration).' }
  if (rec(f.event.pricing).whatsappEnabled !== true) return { state: 'off', reason: 'The organizer has not enabled WhatsApp for this event.' }
  if (wa.state === 'unavailable')    return { state: 'not_available', reason: 'WhatsApp capacity could not be read.' }
  if (wa.state === 'not_purchased')  return { state: 'not_available', reason: 'No WhatsApp capacity was bought for this event, so messages are skipped.' }
  if (wa.state === 'exhausted')      return { state: 'not_available', reason: 'WhatsApp capacity is used up, so messages are skipped.' }
  return null
}

const CONFIRMATION_LABEL = { freeConfirmation: 'free', paidConfirmation: 'paid', approvalConfirmation: 'approval' } as const

export function whatsappNotificationsFeature(f: OverviewFacts, wa: ServiceUsage): FeatureStatus {
  const source = 'pricing.whatsappEnabled · whatsappNotifications.categories · communication.whatsapp · WhatsApp capacity'
  const block = whatsappBlocker(f, wa)
  if (block) return feature('whatsappNotifications', 'WhatsApp notifications', block.state, block.reason, source)
  const prefs = resolvedWhatsAppPreferences(f.event)
  const off = (Object.keys(CONFIRMATION_LABEL) as (keyof typeof CONFIRMATION_LABEL)[]).filter(k => !prefs[k])
  if (off.length === 3) {
    return feature('whatsappNotifications', 'WhatsApp notifications', 'off', 'The organizer turned off every booking confirmation for this event.', source)
  }
  const left = `${fmt(wa.remaining ?? 0)} message(s) left`
  return feature('whatsappNotifications', 'WhatsApp notifications', 'on',
    off.length ? `On, except ${off.map(k => CONFIRMATION_LABEL[k]).join(' and ')} confirmations · ${left}` : `Booking confirmations on · ${left}`, source)
}

export function whatsappQrFeature(f: OverviewFacts, wa: ServiceUsage): FeatureStatus {
  const source = 'featureFlags.whatsappTicketQr + EVENT_TICKET_QR template · whatsappNotifications.categories.qrTicket'
  const block = whatsappBlocker(f, wa)
  if (!f.platform.whatsappQrEnabled) {
    return feature('whatsappQr', 'WhatsApp QR confirmations', 'not_available', 'The QR ticket is switched off platform-wide, or its WhatsApp template is not approved.', source)
  }
  if (block) return feature('whatsappQr', 'WhatsApp QR confirmations', block.state, block.reason, source)
  if (!resolvedWhatsAppPreferences(f.event).qrTicket) {
    return feature('whatsappQr', 'WhatsApp QR confirmations', 'off', 'The organizer turned off the QR ticket — the text confirmation is sent instead.', source)
  }
  return feature('whatsappQr', 'WhatsApp QR confirmations', 'on', 'Confirmations carry the entry QR (text confirmation if the QR cannot be prepared).', source)
}

const ADMIN_BRANDING_PROBLEM: Record<string, string> = {
  no_name:       'The organizer name on this event is missing, or uses a script tickets cannot show yet.',
  no_logo:       'The organizer has no logo (on the event or in account Settings).',
  logo_external: 'The organizer logo is a link to another website, which tickets cannot use.',
  logo_unusable: 'The organizer logo is not a usable PNG or JPEG.',
}

export function pdfBrandingFeature(f: OverviewFacts): FeatureStatus {
  const source = 'featureFlags.brandedTickets · ticketBranding.surfaces.pdf · organizer name + logo (event, then account)'
  const label = 'PDF ticket branding'
  if (!f.platform.flags) return feature('pdfBranding', label, 'not_available', 'The platform feature switches could not be read.', source)
  if (!f.platform.flags.brandedTickets) return feature('pdfBranding', label, 'not_available', 'Organizer-branded tickets are switched off platform-wide.', source)
  if (isTicketBrandingOff(f.event, 'pdf')) return feature('pdfBranding', label, 'off', 'The organizer turned off their branding on the PDF ticket.', source)
  if (!ticketOrganizer(f.event).name) return feature('pdfBranding', label, 'not_available', ADMIN_BRANDING_PROBLEM.no_name, source)
  if (!f.ownerUid) return feature('pdfBranding', label, 'not_available', ADMIN_BRANDING_PROBLEM.no_logo, source)
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const fromEvent = text(rec(rec(f.event.eventDetails).organizer).logoUrl)
  const fromAccount = text(f.accountLogo)
  let problem = 'no_logo'
  for (const [value, where] of [[fromEvent, 'event'], [fromAccount !== fromEvent ? fromAccount : '', 'account']] as const) {
    if (!value) continue
    const s = organizerLogoSource(value, f.ownerUid)
    if (s.ok) {
      return feature('pdfBranding', label, 'on',
        `Branded with the ${where} logo. The file is checked when each ticket is made; if it cannot be read then, that ticket uses the standard design.`, source)
    }
    problem = s.problem
  }
  return feature('pdfBranding', label, 'not_available', `${ADMIN_BRANDING_PROBLEM[problem] ?? ADMIN_BRANDING_PROBLEM.no_logo} Tickets use the standard design.`, source)
}

export function couponsFeature(f: OverviewFacts): FeatureStatus {
  const source = 'featureFlags.coupons · eventAdminControls/{slug}.couponsDisabled · events/{slug}/coupons count()'
  if (!f.platform.flags || f.controls === null) {
    // couponsAllowedForEvent fails closed on an unreadable switch: no code is accepted.
    return feature('coupons', 'Coupons', 'not_available', 'A coupon switch could not be read, so checkout refuses coupon codes.', source)
  }
  if (!f.platform.flags.coupons) return feature('coupons', 'Coupons', 'not_available', 'Coupons are switched off platform-wide.', source)
  if (eventCouponSwitchFrom(f.controls).disabled) return feature('coupons', 'Coupons', 'off', 'A Super Admin turned coupons off for this event.', source)
  if (f.couponCount === 0) return feature('coupons', 'Coupons', 'not_configured', 'Codes would be accepted, but the organizer has created none.', source)
  return feature('coupons', 'Coupons', 'on',
    f.couponCount === null ? 'Coupon codes are accepted (the number of coupons could not be read).' : `${fmt(f.couponCount)} coupon(s) set up; codes are accepted at checkout.`, source)
}

export function participantUploadsFeature(f: OverviewFacts): FeatureStatus {
  const source = 'platformSettings/participantUploads · eventAdminControls/{slug}.participantUploadsEnabled · registrationForm.registrationRules.allowFileUpload'
  const label = 'Participant document uploads'
  const p = resolveParticipantUploadPermission({
    global:         f.platform.participantUploads,
    eventEnabled:   f.controls === null ? false : resolveEventSwitch(f.controls),   // unreadable ⇒ not granted (the live rule)
    organizerAllow: organizerAllowsUploads(f.event),
  })
  switch (p.blockedBy) {
    case 'platform_unreadable': return feature('participantUploads', label, 'not_available', 'The platform document-upload switch could not be read, so uploads are refused.', source)
    case 'platform_disabled':   return feature('participantUploads', label, 'not_available', 'Document uploads are switched off platform-wide.', source)
    case 'event_disabled':      return feature('participantUploads', label, 'off',
      f.controls === null ? 'This event’s admin controls could not be read, so uploads are refused.' : 'Not allowed for this event (a Super Admin must allow it — the default).', source)
    case 'organizer_disabled':  return feature('participantUploads', label, 'not_configured', 'Allowed for this event, but the organizer has not turned on File Uploads in the form.', source)
    default:                    return feature('participantUploads', label, 'on', 'Participants can attach documents when they register.', source)
  }
}

export function certificatesFeature(f: OverviewFacts, svc: ServiceUsage): FeatureStatus {
  const source = 'featureFlags.certificates · certificate capacity (eventServiceAllowances)'
  if (isRestrictedIn(f.controls, 'certificates')) return feature('certificates', 'Certificates', 'off', restrictedReason('new certificates'), source)
  if (!f.platform.flags) return feature('certificates', 'Certificates', 'not_available', 'The platform feature switches could not be read.', source)
  if (!f.platform.flags.certificates) return feature('certificates', 'Certificates', 'not_available', 'Certificates are switched off platform-wide.', source)
  if (f.ledger.status === 'ok' || f.ledger.status === 'missing') {
    // The decision generateCertificate makes (certificateCapacityFrom = decideReserve for one unit).
    const c = certificateCapacityFrom(f.ledger.status === 'ok' ? f.ledger.ledger : undefined, f.draftId ?? '')
    if (c.state === 'none') return feature('certificates', 'Certificates', 'not_configured', 'No certificate capacity was bought, so new certificates are refused.', source)
    if (c.state === 'exhausted') return feature('certificates', 'Certificates', 'not_available', 'Certificate capacity is used up, so new certificates are refused.', source)
    return feature('certificates', 'Certificates', 'on', `${fmt(c.available)} new certificate(s) can be issued.`, source)
  }
  return feature('certificates', 'Certificates', 'not_available', svc.note ?? 'Certificate capacity could not be read.', source)
}

export function photoUploadsFeature(svc: ServiceUsage, controls?: unknown): FeatureStatus {
  const source = 'photo capacity (eventServiceAllowances media line) · mediaAssets count()'
  if (isRestrictedIn(controls, 'media')) return feature('photoUploads', 'Photo uploads', 'off', restrictedReason('photo uploads'), source)
  switch (svc.state) {
    case 'not_purchased': return feature('photoUploads', 'Photo uploads', 'not_configured', 'No photo capacity was bought, so uploads are refused.', source)
    case 'exhausted':     return feature('photoUploads', 'Photo uploads', 'not_available', 'Photo capacity is full, so new uploads are refused.', source)
    case 'unavailable':   return feature('photoUploads', 'Photo uploads', 'not_available', svc.note ?? 'Photo capacity could not be read.', source)
    default:              return feature('photoUploads', 'Photo uploads', 'on', `${fmt(svc.remaining ?? 0)} more photo(s) can be uploaded.`, source)
  }
}

export function waitlistFeature(f: OverviewFacts): FeatureStatus {
  const source = 'registrationForm.registrationRules.waitlistEnabled (legacy: waitlistEnabled)'
  const w = resolveWaitlistSettings(f.event)
  if (w.source === 'default') return feature('waitlist', 'Waitlist', 'not_configured', 'No waitlist was set up for this event.', source)
  if (!w.enabled) return feature('waitlist', 'Waitlist', 'off', 'The organizer turned the waitlist off.', source)
  return feature('waitlist', 'Waitlist', 'on',
    w.limitInvalid ? 'On; its stored limit is invalid and is not applied.' : w.limit === null ? 'On, without a limit.' : `On, up to ${fmt(w.limit)} people.`, source)
}

export function buildFeatures(f: OverviewFacts, services: ServiceUsage[]): FeatureStatus[] {
  const svc = (k: ServiceUsage['key']) => services.find(s => s.key === k)!
  return [
    whatsappQrFeature(f, svc('whatsapp')),
    whatsappNotificationsFeature(f, svc('whatsapp')),
    pdfBrandingFeature(f),
    couponsFeature(f),
    participantUploadsFeature(f),
    certificatesFeature(f, svc('certificates')),
    photoUploadsFeature(svc('media'), f.controls),
    waitlistFeature(f),
  ]
}

// ─── Health ───────────────────────────────────────────────────────────────────

/** Mirrors /360's licence row and refund state — the parts of it health reads. */
export interface LicenseHealthFacts {
  displayStatus: string | null
  paymentStatus: string | null
  tier:          string | null
  hasOverrides:  boolean
  expired:       boolean
  refundState: {
    hold?: { phase?: string | null } | null
    refundedAt?: string | null
    entitlementRestoredAt?: string | null
    legacyRefundingOrder?: unknown
  } | null
}

const walletLink = (slug: string): HealthTarget =>
  ({ kind: 'link', href: `/admin/wallet-management?tab=events&event=${encodeURIComponent(slug)}`, label: 'Open in Wallet Management' })
const governance: HealthTarget = { kind: 'tab', tab: 'governance', label: 'Open Governance' }

const ind = (key: HealthIndicator['key'], label: string, level: HealthLevel, detail: string, explanation: string | null = null, target: HealthTarget | null = null): HealthIndicator =>
  ({ key, label, level, detail, explanation, target })

/** Licence & capacity. The refund-state wording is unchanged (RD-SA-COMMERCE-P1 relies on it). */
export function licenseHealth(lic: LicenseHealthFacts | null, reg: ServiceUsage): HealthIndicator {
  const label = 'Licence & capacity'
  if (reg.state === 'unavailable') return ind('license', label, 'neutral', 'Unavailable', 'The licence could not be read. Reload to try again.', governance)
  if (!lic) return ind('license', label, 'neutral', 'No licence', 'This event has no licence record.', governance)
  const rs = lic.refundState
  if (rs?.hold) {
    return ind('license', label, 'red', rs.hold.phase === 'unknown' ? 'Refund outcome unconfirmed — sales blocked' : 'Refund in progress — sales blocked',
      'A licence refund holds this event: no new registration can be sold until it is settled.', governance)
  }
  if (rs?.refundedAt && !rs.entitlementRestoredAt) return ind('license', label, 'red', 'Refunded — sales blocked', 'The licence was refunded and not restored.', governance)
  if (rs?.legacyRefundingOrder) return ind('license', label, 'yellow', 'Order stuck in refunding — reconcile', 'The licence order is still marked refunding.', governance)
  if (lic.displayStatus === 'suspended' || lic.displayStatus === 'cancelled') {
    return ind('license', label, 'red', `Licence ${lic.displayStatus}`, 'Registrations are blocked while the licence is not active.', governance)
  }
  if (lic.expired) return ind('license', label, 'red', 'Licence expired', 'The licence expired before it was used.', governance)
  if (lic.displayStatus === 'pending') return ind('license', label, 'yellow', 'Licence pending', 'The licence is not active yet.', governance)
  if (reg.state === 'exhausted') {
    return ind('license', label, 'red', `At capacity (${fmt(reg.consumed ?? 0)}/${fmt(reg.allocated ?? 0)})`,
      'Every licensed seat is taken: new registrations are refused until capacity is raised.', governance)
  }
  if (reg.state === 'low') {
    return ind('license', label, 'yellow', `Near capacity (${fmt(reg.consumed ?? 0)}/${fmt(reg.allocated ?? 0)})`,
      `Only ${fmt(reg.remaining ?? 0)} licensed seat(s) are left.`, governance)
  }
  if (lic.hasOverrides) return ind('license', label, 'yellow', 'Active · has overrides', 'A Super Admin override is in force on this licence.', governance)
  return ind('license', label, 'green', `Active · ${lic.tier ?? ''}`.trim())
}

/** The licence payment — levels unchanged; RD-E360-P6 named it so it is not read as the attendees’ payments. Attendee payments are on the Business tab. */
export function paymentsHealth(lic: LicenseHealthFacts | null, licenseUnavailable = false): HealthIndicator {
  const ps = lic?.paymentStatus
  const label = 'Licence payment'
  if (licenseUnavailable) return ind('payments', label, 'neutral', 'Unavailable', 'The licence could not be read. Reload to try again.', governance)
  const biz: HealthTarget = { kind: 'tab', tab: 'business', label: 'Open Business' }
  if (ps === 'paid' || ps === 'free' || ps === 'complimentary') return ind('payments', label, 'green', ps)
  if (ps === 'pending')   return ind('payments', label, 'yellow', 'Payment pending', 'The licence payment has not been received.', governance)
  if (ps === 'failed')    return ind('payments', label, 'red', 'Payment failed', 'The licence payment failed.', governance)
  if (ps === 'refunded')  return ind('payments', label, 'yellow', 'Refunded', 'The licence payment was refunded.', biz)
  if (ps === 'refunding') return ind('payments', label, 'yellow', 'Refund in progress', 'A licence refund is in progress.', governance)
  return ind('payments', label, 'neutral', 'No licence payment')
}

export function registrationsHealth(c: CounterFacts): HealthIndicator {
  const label = 'Registrations'
  if (!c.complete) {
    return ind('registrations', label, 'neutral', 'Statistics reconciling',
      'This event’s counters are still being reconciled, so the figures may be approximate.')
  }
  if (c.pending > 0) {
    return ind('registrations', label, 'yellow', `${fmt(c.pending)} awaiting approval`,
      'The organizer has registrations to approve or reject. Attendees are not confirmed until then.')
  }
  if (c.confirmed > 0) return ind('registrations', label, 'green', `${fmt(c.confirmed)} confirmed`)
  return ind('registrations', label, 'neutral', 'No registrations yet')
}

export function attendanceHealth(c: CounterFacts): HealthIndicator {
  const pct = usagePercent(c.checkedIn, c.confirmed)
  if (c.checkedIn > 0) return ind('attendance', 'Attendance', 'green', `${fmt(c.checkedIn)} checked in${pct !== null ? ` (${pct}%)` : ''}`)
  return ind('attendance', 'Attendance', 'neutral', 'No check-ins yet')
}

export function communicationsHealth(slug: string, wa: FeatureStatus, svc: ServiceUsage): HealthIndicator {
  const label = 'Communications'
  if (wa.state === 'on') {
    return svc.state === 'low'
      ? ind('communications', label, 'yellow', `WhatsApp low · ${fmt(svc.remaining ?? 0)} left`, 'WhatsApp capacity is almost used up; when it runs out, messages are skipped.', walletLink(slug))
      : ind('communications', label, 'green', `WhatsApp on · ${fmt(svc.remaining ?? 0)} left`)
  }
  if (wa.state === 'off') return ind('communications', label, 'neutral', 'Email only', wa.reason)
  // not_available: red only when the organizer asked for WhatsApp and capacity is what stops it.
  const capacityStops = svc.state === 'exhausted' || svc.state === 'not_purchased'
  return capacityStops
    ? ind('communications', label, 'red', 'WhatsApp blocked — no capacity', wa.reason, walletLink(slug))
    : ind('communications', label, 'neutral', 'WhatsApp unavailable', wa.reason)
}

/** `brandingOn` — featureFlags.brandedTickets: only then is a PDF that is not branded a problem worth flagging. */
export function ticketsHealth(qr: FeatureStatus, pdf: FeatureStatus, brandingOn: boolean): HealthIndicator {
  const label = 'Tickets'
  const logoProblem = brandingOn && pdf.state === 'not_available'
  const detail = `PDF ${pdf.state === 'on' ? 'branded' : 'standard'}${qr.state === 'on' ? ' · WhatsApp QR' : ''}`
  if (logoProblem) return ind('tickets', label, 'yellow', `${detail} · branding problem`, pdf.reason)
  return ind('tickets', label, 'green', detail)
}

export function certificatesHealth(slug: string, feat: FeatureStatus, svc: ServiceUsage): HealthIndicator {
  const label = 'Certificates'
  if (feat.state === 'not_configured') return ind('certificates', label, 'neutral', 'No certificate capacity', feat.reason)
  if (feat.state === 'not_available') {
    return svc.state === 'exhausted'
      ? ind('certificates', label, 'red', 'Capacity used up', feat.reason, walletLink(slug))
      : ind('certificates', label, 'yellow', 'Unavailable', feat.reason)
  }
  if (svc.state === 'low') return ind('certificates', label, 'yellow', `${fmt(svc.remaining ?? 0)} left`, 'Certificate capacity is almost used up.', walletLink(slug))
  return ind('certificates', label, 'green', `${fmt(svc.remaining ?? 0)} left`)
}

export function mediaHealth(slug: string, svc: ServiceUsage): HealthIndicator {
  const label = 'Media & storage'
  switch (svc.state) {
    case 'not_purchased': return ind('media', label, 'neutral', 'No photo capacity')
    case 'unavailable':   return ind('media', label, 'neutral', 'Unavailable', svc.note)
    case 'exhausted':     return ind('media', label, 'red', `Full (${fmt(svc.consumed ?? 0)}/${fmt(svc.allocated ?? 0)})`, 'Photo capacity is full: new uploads are refused.', walletLink(slug))
    case 'low':           return ind('media', label, 'yellow', `${fmt(svc.remaining ?? 0)} photo(s) left`, 'Photo capacity is almost full.', walletLink(slug))
    default:              return ind('media', label, 'green', `${fmt(svc.consumed ?? 0)} / ${fmt(svc.allocated ?? 0)} photos`)
  }
}

export function buildHealth(
  slug: string, lic: LicenseHealthFacts | null, counters: CounterFacts, services: ServiceUsage[], features: FeatureStatus[], brandingOn: boolean,
  controls?: unknown,
): HealthIndicator[] {
  const svc = (k: ServiceUsage['key']) => services.find(s => s.key === k)!
  const feat = (k: FeatureStatus['key']) => features.find(x => x.key === k)!
  return [
    registrationsHealth(counters),
    paymentsHealth(lic, svc('registrations').state === 'unavailable'),   // only an unreadable licence makes it so
    communicationsHealth(slug, feat('whatsappNotifications'), svc('whatsapp')),
    ticketsHealth(feat('whatsappQr'), feat('pdfBranding'), brandingOn),
    attendanceHealth(counters),
    certificatesHealth(slug, feat('certificates'), svc('certificates')),
    mediaHealth(slug, svc('media')),
    licenseHealth(lic, svc('registrations')),
  ].map(i => restrictionHealth(i, controls))
}

/** RD-E360-P5 — a restricted service shows the restriction: not as broken (red) and not as healthy (green). */
function restrictionHealth(i: HealthIndicator, controls: unknown): HealthIndicator {
  const hit = (
    i.key === 'registrations'  ? [['registrations', 'New registrations']]
    : i.key === 'communications' ? [['whatsapp', 'WhatsApp'], ['email', 'Email']]
    : i.key === 'certificates' ? [['certificates', 'New certificates']]
    : i.key === 'media'        ? [['media', 'Photo uploads']] : []
  ).filter(([s]) => isRestrictedIn(controls, s as Parameters<typeof isRestrictedIn>[1])).map(([, label]) => label)
  if (!hit.length) return i
  return ind(i.key, i.label, 'yellow', `${hit.join(' and ')} restricted`,
    `${hit.join(' and ')} restricted for this event by a Super Admin.`, governance)
}
