// Phase 5F.2 — EVENT CANCELLATION WHATSAPP: the pure rules (no I/O; safe to import anywhere).
//
// The cancellation WhatsApp is an OPTIONAL companion to the mandatory cancellation email (Phase 5F.1). It is OFF by
// default at BOTH levels and is sent only when EVERY gate holds, each re-checked at delivery:
//
//   platform   communication.whatsapp.eventCancellation.enabled === true          (Super Admin, explicit action)
//   approval   that block's Meta approval record, bound to the registry identity (name + language + version) and to a
//              Meta template id, verified against Meta by a Super Admin — never typed in, never inferred
//   general    communication.whatsapp.enabled (the existing platform WhatsApp switch) and a configured Meta provider
//   event      events/{slug}.pricing.whatsappCancellationEnabled === true and pricing.whatsappEnabled === true
//   recipient  confirmed / pending registration of THIS event, not refunded, a valid phone, no STOP (read fresh)
//   funding    one prepaid WhatsApp unit of the event (never the legacy balance, never broadcast pricing)
//
// Anything missing, malformed, unreadable or mismatched reads as OFF. Nothing here can turn a gate on.
//
// ═══ POLICY DECISION (Phase 7.6 · INFO-4, confirmed by the product owner) ═══════════════════════════════════════════
// The cancellation WhatsApp is a TRANSACTIONAL notification, like the registration confirmation: it is NOT gated by the
// organizer-BROADCAST opt-in (lib/whatsapp/broadcastConsent — that consent governs organizer broadcasts only). Every
// gate above still applies, and STOP (the number's opt-out) always suppresses it, checked fresh before funding and
// again immediately before the send. The platform switch stays OFF by default until a Super Admin enables it; the
// cancellation EMAIL is mandatory and independent of every WhatsApp gate. Pricing / billing are unchanged.
// tests/unit/phase76Remediation.test.ts pins this decision.

import { createHash } from 'crypto'
import { WHATSAPP_TEMPLATE_REGISTRY } from './registry'
import { normalizeMetaStatus, normalizeMetaCategory } from '@/lib/whatsappTemplates/metaStatus'

type Rec = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' ? v : '')

// ─── The template this feature sends — always resolved from the registry, never configured free-hand ─────────────────

export interface CancellationTemplateIdentity { templateName: string; language: string; version: number; category: string }

/** The registry's EVENT_CANCELLED entry: the ONE identity an approval may be bound to. */
export function cancellationTemplateIdentity(): CancellationTemplateIdentity {
  const t = WHATSAPP_TEMPLATE_REGISTRY.EVENT_CANCELLED
  return { templateName: t.templateName, language: t.language, version: t.version, category: t.category }
}

// ─── Platform configuration block: communication.whatsapp.eventCancellation ─────────────────────────────────────────

/**
 * The verified Meta approval states. Only 'approved' lets anything through; every other value records WHY not (the
 * last verification's definite answer), so a revoked or never-verified template stays visibly blocked.
 */
export const CANCELLATION_APPROVAL_STATES = ['unverified', 'approved', 'pending', 'rejected', 'paused', 'disabled', 'not_found', 'ambiguous', 'mismatch', 'other'] as const
export type CancellationApprovalStatus = typeof CANCELLATION_APPROVAL_STATES[number]

export interface EventCancellationWhatsAppConfig {
  /** Platform switch. Default false. Only an explicit Super Admin action sets it; an approval never does. */
  enabled:        boolean
  /** The registry identity the approval was verified for (empty / 0 until a verification). */
  templateName:   string
  language:       string
  version:        number
  /** Meta's template id from the verification ('' when none). */
  metaTemplateId: string
  approvalStatus: CancellationApprovalStatus
  /** Meta's raw status string from the verification (diagnostics only — never decides anything). */
  metaStatusRaw:  string
  /** ISO time of the verification, and the verifying Super Admin's uid. */
  verifiedAt:     string
  verifiedBy:     string
}

/** What a missing block means: OFF, never verified. */
export const DEFAULT_EVENT_CANCELLATION_WHATSAPP: Readonly<EventCancellationWhatsAppConfig> = Object.freeze({
  enabled: false, templateName: '', language: '', version: 0, metaTemplateId: '',
  approvalStatus: 'unverified', metaStatusRaw: '', verifiedAt: '', verifiedBy: '',
})

/** 5F.2 follow-up — the longest a Meta verification counts as approval evidence. */
export const APPROVAL_MAX_AGE_MS = 24 * 60 * 60_000

const META_ID = /^[0-9]{1,32}$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/

/**
 * STRICT parse of the stored block. `absent` (nothing stored) and `malformed` (anything that is not exactly this shape)
 * both resolve to the OFF default — the second is reported so it can be seen, never repaired here.
 */
export function parseEventCancellationWhatsApp(raw: unknown):
  { state: 'absent' | 'malformed'; config: EventCancellationWhatsAppConfig; errors: string[] }
  | { state: 'ok'; config: EventCancellationWhatsAppConfig; errors: [] } {
  if (raw === undefined || raw === null) return { state: 'absent', config: { ...DEFAULT_EVENT_CANCELLATION_WHATSAPP }, errors: [] }
  const x = raw as Rec
  const errors: string[] = []
  if (typeof raw !== 'object' || Array.isArray(raw)) errors.push('must be an object')
  else {
    if (typeof x.enabled !== 'boolean') errors.push('enabled must be a boolean')
    if (typeof x.templateName !== 'string') errors.push('templateName must be a string')
    if (typeof x.language !== 'string') errors.push('language must be a string')
    if (!(typeof x.version === 'number' && Number.isSafeInteger(x.version) && x.version >= 0)) errors.push('version must be a non-negative integer')
    if (typeof x.metaTemplateId !== 'string' || (x.metaTemplateId !== '' && !META_ID.test(x.metaTemplateId))) errors.push('metaTemplateId must be empty or a Meta numeric id')
    if (!(CANCELLATION_APPROVAL_STATES as readonly string[]).includes(str(x.approvalStatus))) errors.push('approvalStatus is not a known state')
    if (typeof x.metaStatusRaw !== 'string') errors.push('metaStatusRaw must be a string')
    if (typeof x.verifiedAt !== 'string' || (x.verifiedAt !== '' && !(ISO.test(x.verifiedAt) && Number.isFinite(Date.parse(x.verifiedAt))))) errors.push('verifiedAt must be empty or an ISO time')
    if (typeof x.verifiedBy !== 'string') errors.push('verifiedBy must be a string')
  }
  if (errors.length > 0) return { state: 'malformed', config: { ...DEFAULT_EVENT_CANCELLATION_WHATSAPP }, errors }
  return {
    state: 'ok', errors: [],
    config: {
      enabled: x.enabled as boolean, templateName: x.templateName as string, language: x.language as string, version: x.version as number,
      metaTemplateId: x.metaTemplateId as string, approvalStatus: x.approvalStatus as CancellationApprovalStatus,
      metaStatusRaw: x.metaStatusRaw as string, verifiedAt: x.verifiedAt as string, verifiedBy: x.verifiedBy as string,
    },
  }
}

/**
 * Is the stored approval VALID for the template that would be sent? It must be 'approved', carry a Meta id, a verifier
 * and a verification time that is not in the future and at most 24 hours old, and be bound to EXACTLY the registry's current name, language and
 * version — a record verified for an older version / name / locale is stale and blocks. Returns the reason when not.
 */
export function approvalProblem(c: EventCancellationWhatsAppConfig, identity = cancellationTemplateIdentity(), now = Date.now()): string | null {
  if (c.approvalStatus !== 'approved') return `template_${c.approvalStatus}`
  if (!META_ID.test(c.metaTemplateId)) return 'approval_without_meta_id'
  if (!c.verifiedBy) return 'approval_without_verifier'
  const at = Date.parse(c.verifiedAt)
  if (!ISO.test(c.verifiedAt) || !Number.isFinite(at) || at > now + 5 * 60_000) return 'approval_time_invalid'
  // 5F.2 follow-up — Meta's answer is EVIDENCE with a shelf life: older than 24 hours ⇒ it no longer counts. Delivery
  // never asks Meta; a Super Admin re-verifies (a separate action) to refresh it.
  if (now - at > APPROVAL_MAX_AGE_MS) return 'approval_stale'
  if (c.templateName !== identity.templateName) return 'approval_for_another_template'
  if (c.language !== identity.language) return 'approval_for_another_language'
  if (c.version !== identity.version) return 'approval_for_another_version'
  return null
}

/** Phase 5F.3 — evidence with less than this left is shown as "expiring soon". */
export const APPROVAL_EXPIRY_WARNING_MS = 6 * 60 * 60_000

export type ApprovalFreshnessState = 'fresh' | 'expiring' | 'expired' | 'invalid' | 'not_verified' | 'not_configured' | 'malformed' | 'unreadable'

export interface ApprovalFreshness {
  state:            ApprovalFreshnessState
  /** Server time the decision was made at (clients count down from here — informational only). */
  evaluatedAt:      string
  /** When the evidence stops counting (verifiedAt + 24 h), when it has a valid verification time. */
  expiresAt:        string | null
  /** ms left (0 when expired / not valid). */
  remainingMs:      number
  /** The last recorded verification (whatever its outcome) — never personal data beyond the Super Admin uid. */
  lastVerifiedAt:   string | null
  lastVerifiedBy:   string | null
  /** Does the approval, on its own, block cancellation WhatsApp right now? */
  approvalBlocks:   boolean
  /** Is cancellation WhatsApp sending blocked right now (switch off, or approval not valid)? */
  sendingBlocked:   boolean
  /** The exact gate problem (null only when sending is allowed). */
  problem:          string | null
  /** What a Super Admin must do — never done automatically (no Meta call, no extension, no enable). */
  requiredAction:   'none' | 'verify_with_meta' | 'enable_platform' | 'repair_configuration'
}

/**
 * Phase 5F.3 — PURE. The approval evidence's freshness for display, decided with SERVER time. It only reads: it never
 * asks Meta, never extends the evidence and never enables anything. Missing / malformed / unreadable ⇒ a blocked state.
 */
export function approvalFreshness(input: { loadFailed: boolean; parsed: ReturnType<typeof parseEventCancellationWhatsApp> }, now = Date.now(), identity = cancellationTemplateIdentity()): ApprovalFreshness {
  const base = { evaluatedAt: new Date(now).toISOString(), expiresAt: null, remainingMs: 0, lastVerifiedAt: null, lastVerifiedBy: null, approvalBlocks: true, sendingBlocked: true }
  if (input.loadFailed) return { ...base, state: 'unreadable', problem: 'platform_config_unreadable', requiredAction: 'repair_configuration' }
  if (input.parsed.state === 'absent') return { ...base, state: 'not_configured', problem: 'platform_not_configured', requiredAction: 'verify_with_meta' }
  if (input.parsed.state === 'malformed') return { ...base, state: 'malformed', problem: 'platform_config_malformed', requiredAction: 'repair_configuration' }
  const c = input.parsed.config
  const at = Date.parse(c.verifiedAt)
  const validTime = ISO.test(c.verifiedAt) && Number.isFinite(at)
  const verified = { lastVerifiedAt: validTime ? c.verifiedAt : null, lastVerifiedBy: c.verifiedBy || null }
  const expiresAtMs = validTime ? at + APPROVAL_MAX_AGE_MS : null
  const problem = approvalProblem(c, identity, now)
  const gate = platformGateProblem(input.parsed, identity, now)
  let state: ApprovalFreshnessState
  if (problem === null) state = (expiresAtMs as number) - now < APPROVAL_EXPIRY_WARNING_MS ? 'expiring' : 'fresh'
  else if (problem === 'approval_stale') state = 'expired'
  else if (c.approvalStatus === 'unverified') state = 'not_verified'
  else state = 'invalid'
  return {
    state, evaluatedAt: base.evaluatedAt, ...verified,
    expiresAt: expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : null,
    remainingMs: problem === null && expiresAtMs !== null ? Math.max(0, expiresAtMs - now) : 0,
    approvalBlocks: problem !== null,
    sendingBlocked: gate !== null,
    problem: gate,
    requiredAction: problem !== null ? 'verify_with_meta' : !c.enabled ? 'enable_platform' : 'none',
  }
}

/** The platform gate: switched on AND a valid approval. (An approval alone never enables.) */
export function platformGateProblem(parsed: ReturnType<typeof parseEventCancellationWhatsApp>, identity = cancellationTemplateIdentity(), now = Date.now()): string | null {
  if (parsed.state === 'absent') return 'platform_not_configured'
  if (parsed.state === 'malformed') return 'platform_config_malformed'
  if (!parsed.config.enabled) return 'platform_disabled'
  return approvalProblem(parsed.config, identity, now)
}

// ─── Meta verification: the decision from what Meta answered (pure) ──────────────────────────────────────────────────

export interface MetaTemplateFacts { id?: unknown; name?: unknown; language?: unknown; status?: unknown; category?: unknown }

export type VerificationDecision =
  | { kind: 'approved'; metaTemplateId: string; metaStatusRaw: string }
  /** Meta answered definitively and the answer is NOT a usable approval: recorded, and it blocks sending. */
  | { kind: 'not_approved'; approvalStatus: Exclude<CancellationApprovalStatus, 'approved' | 'unverified'>; metaTemplateId: string; metaStatusRaw: string; detail: string }

/**
 * `listed` — EVERY template Meta returned for the registry name (a complete answer: the caller refuses a paged one);
 * `byId`   — the same template read back by its id (a second, independent read).
 * Exactly one (name, language) match; that one approved, of the registry's category; and the by-id read agreeing on
 * id, name, language and an approved status. Anything else is not an approval.
 */
export function decideVerification(identity: CancellationTemplateIdentity, listed: MetaTemplateFacts[], byId: MetaTemplateFacts | null): VerificationDecision {
  const matches = listed.filter(t => t.name === identity.templateName && t.language === identity.language)
  if (matches.length === 0) return { kind: 'not_approved', approvalStatus: 'not_found', metaTemplateId: '', metaStatusRaw: '', detail: `Meta has no template named ${identity.templateName} in ${identity.language}.` }
  if (matches.length > 1) return { kind: 'not_approved', approvalStatus: 'ambiguous', metaTemplateId: '', metaStatusRaw: '', detail: `Meta returned ${matches.length} templates named ${identity.templateName} in ${identity.language}.` }
  const m = matches[0]
  const id = str(m.id), raw = str(m.status)
  if (!META_ID.test(id)) return { kind: 'not_approved', approvalStatus: 'mismatch', metaTemplateId: '', metaStatusRaw: raw, detail: 'Meta returned the template without a valid id.' }
  const status = normalizeMetaStatus(m.status)
  if (status !== 'approved') {
    const known: Partial<Record<string, 'pending' | 'rejected' | 'paused' | 'disabled'>> = { pending: 'pending', rejected: 'rejected', paused: 'paused', disabled: 'disabled' }
    return { kind: 'not_approved', approvalStatus: known[status] ?? 'other', metaTemplateId: id, metaStatusRaw: raw, detail: `Meta reports the template as ${raw || 'unknown'}.` }
  }
  if (normalizeMetaCategory(m.category) !== identity.category) {
    return { kind: 'not_approved', approvalStatus: 'mismatch', metaTemplateId: id, metaStatusRaw: raw, detail: `Meta category ${str(m.category) || 'unknown'} is not ${identity.category}.` }
  }
  if (!byId || str(byId.id) !== id || byId.name !== identity.templateName || byId.language !== identity.language || normalizeMetaStatus(byId.status) !== 'approved') {
    return { kind: 'not_approved', approvalStatus: 'mismatch', metaTemplateId: id, metaStatusRaw: str(byId?.status) || raw, detail: 'Reading the template back by its id did not confirm the same approved template.' }
  }
  return { kind: 'approved', metaTemplateId: id, metaStatusRaw: raw }
}

// ─── Recipients ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * PURE — is this registration told about the cancellation on WhatsApp? The SAME population as the cancellation email
 * (confirmed or pending-approval registrations of this event, not refunded; cancelled / rejected / waitlisted are not),
 * with a phone instead of an address. The phone's validity and STOP are checked at delivery (fresh).
 */
export function cancellationWhatsAppSkip(reg: Rec | null | undefined, eventSlug: string): string | null {
  if (!reg) return 'registration_missing'
  if (reg.eventSlug !== eventSlug) return 'other_event'
  if (reg.status !== 'confirmed' && reg.status !== 'pending') return `registration_${str(reg.status) || 'unknown'}`
  if (reg.paymentStatus === 'refunded') return 'payment_refunded'
  if (!str((reg.attendee as Rec | undefined)?.phone).trim()) return 'no_phone'
  return null
}

/** PURE — the event-level gate (absent / non-boolean ⇒ off). The general event WhatsApp switch must also be on. */
export function eventGateProblem(pricing: unknown): string | null {
  const p = (pricing && typeof pricing === 'object' ? pricing : {}) as Rec
  if (p.whatsappCancellationEnabled !== true) return 'event_disabled'
  if (p.whatsappEnabled !== true) return 'event_whatsapp_disabled'
  return null
}

// ─── Identifiers ─────────────────────────────────────────────────────────────────────────────────────────────────────

const OUTBOX_ID = /^[A-Za-z0-9_:.-]{1,200}$/
const occurrenceHash = (slug: string, cancelledAtMs: number, registrationId: string) =>
  createHash('sha256').update(`${slug}\u0000${cancelledAtMs}\u0000${registrationId}`).digest('hex').slice(0, 40)

/**
 * The outbox message: one per registration per event cancellation. Prefix `evt_cancelwa_` — NOT `evt_cancel_wa_`: the
 * email's id is `evt_cancel_<slug>_…`, so a slug beginning `wa_` would have produced the WhatsApp id of another
 * event's email. Hashed when the plain form would break the outbox id rule (same rule as attendeeOutbox.safeId).
 */
export function eventCancelledWhatsAppOutboxId(eventSlug: string, cancelledAtMs: number, registrationId: string): string {
  const plain = `evt_cancelwa_${eventSlug}_${cancelledAtMs}_${registrationId}`
  return OUTBOX_ID.test(plain) ? plain : `evt_cancelwa_h_${occurrenceHash(eventSlug, cancelledAtMs, registrationId)}`
}
/** The funding hold's unit key (prepaid usage record + hold index id) — fixed length, Firestore- and callback-safe. */
export const eventCancelledWhatsAppUnitKey = (eventSlug: string, cancelledAtMs: number, registrationId: string) =>
  `wa_evc_${occurrenceHash(eventSlug, cancelledAtMs, registrationId)}`
/** The deterministic ledger id of that hold (unused for prepaid units; required by the hold contract). */
export const eventCancelledWhatsAppHoldLedgerId = (eventSlug: string, cancelledAtMs: number, registrationId: string) =>
  `evc_whatsapp_${occurrenceHash(eventSlug, cancelledAtMs, registrationId)}`
