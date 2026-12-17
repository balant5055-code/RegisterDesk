// Organizer WhatsApp notification preferences: THE rule. PURE and client-safe (no Firebase import).
//
// An organizer chooses, per event, which kinds of WhatsApp message RegisterDesk may send for that event, and, for
// their account, which free RegisterDesk → organizer alerts they want. A preference can only RESTRICT:
//
//   • absent, malformed or anything but an explicit `false` ⇒ the category behaves as it did before preferences
//     existed, so nothing is migrated;
//   • `true` never turns a message on. The platform switches, the event's main WhatsApp switch, STOP, consent and the
//     message allowance are separate gates, each still checked by the sender.
//
// Every sender asks this module BEFORE a message credit is reserved and again immediately before Meta is called
// (lib/whatsapp/notificationPreferenceGate.ts does the fresh read). Email never consults it.
//
// Stored on events/{slug} and mirrored on the draft users/{uid}/eventDrafts/{id} (both written together by
// PUT /api/organizer/events/[eventId]/whatsapp-preferences; a browser cannot write either field: firestore.rules
// draftWizardKeys). Kept outside `pricing`, which the event wizard rewrites from the browser.

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {})

// ─── Event categories ────────────────────────────────────────────────────────────────────────────────────────────────

/** The field on the live event and on its draft: { version, categories: { [key]: boolean }, updatedAt, updatedBy }. */
export const WHATSAPP_PREFERENCES_FIELD = 'whatsappNotifications'
export const WHATSAPP_PREFERENCES_VERSION = 1

/** Categories stored in WHATSAPP_PREFERENCES_FIELD. Never set ⇒ on (today's behaviour). */
export const STORED_WHATSAPP_CATEGORIES = [
  'freeConfirmation', 'paidConfirmation', 'approvalConfirmation', 'qrTicket', 'teamMemberQr', 'certificateReady',
  'broadcastEventUpdate', 'broadcastKitCollection', 'broadcastEventLocation', 'broadcastCertificate', 'broadcastCustom',
] as const
export type StoredWhatsAppCategory = (typeof STORED_WHATSAPP_CATEGORIES)[number]

/**
 * Event cancellation keeps its ONE existing switch, `pricing.whatsappCancellationEnabled` (off unless explicitly on;
 * lib/whatsapp/eventCancellationPolicy eventGateProblem). It is shown with the others but never stored twice.
 */
export type WhatsAppCategory = StoredWhatsAppCategory | 'eventCancellation'
export const WHATSAPP_CATEGORIES: readonly WhatsAppCategory[] = [
  'freeConfirmation', 'paidConfirmation', 'approvalConfirmation', 'qrTicket', 'teamMemberQr', 'certificateReady',
  'eventCancellation',
  'broadcastEventUpdate', 'broadcastKitCollection', 'broadcastEventLocation', 'broadcastCertificate', 'broadcastCustom',
]
export const isWhatsAppCategory = (v: unknown): v is WhatsAppCategory => (WHATSAPP_CATEGORIES as readonly unknown[]).includes(v)

const storedCategories = (event: unknown): Rec => rec(rec(rec(event)[WHATSAPP_PREFERENCES_FIELD]).categories)

/** Did the organizer turn this category off for this event? `event` is the events/{slug} (or draft) document data. */
export function isWhatsAppCategoryOff(event: unknown, category: StoredWhatsAppCategory): boolean {
  return storedCategories(event)[category] === false
}

/** What each switch shows: every category resolved, with its default where nothing was chosen. */
export function resolvedWhatsAppPreferences(event: unknown): Record<WhatsAppCategory, boolean> {
  const out = {} as Record<WhatsAppCategory, boolean>
  for (const c of STORED_WHATSAPP_CATEGORIES) out[c] = !isWhatsAppCategoryOff(event, c)
  out.eventCancellation = rec(rec(event).pricing).whatsappCancellationEnabled === true
  return out
}

/** The organizer's explicit choices only (known keys, real booleans), or null when there are none. For copying. */
export function explicitWhatsAppPreferences(event: unknown): Partial<Record<StoredWhatsAppCategory, boolean>> | null {
  const raw = storedCategories(event)
  const out: Partial<Record<StoredWhatsAppCategory, boolean>> = {}
  for (const c of STORED_WHATSAPP_CATEGORIES) if (typeof raw[c] === 'boolean') out[c] = raw[c] as boolean
  return Object.keys(out).length ? out : null
}

// ─── Booking confirmation ────────────────────────────────────────────────────────────────────────────────────────────

export type ConfirmationCategory = 'freeConfirmation' | 'paidConfirmation' | 'approvalConfirmation'

/** Which confirmation this is. All three use the same message; they differ in what made the booking confirmed. */
export function confirmationCategory(reg: { approvalWhatsAppState?: unknown; amount?: unknown }): ConfirmationCategory {
  if (reg.approvalWhatsAppState) return 'approvalConfirmation'           // written by approveRegistration, never removed
  return typeof reg.amount === 'number' && reg.amount > 0 ? 'paidConfirmation' : 'freeConfirmation'
}

/**
 * The confirmation and the QR ticket are ONE message and one credit, so the two switches are read together:
 *   confirmation on,  QR on   → QR message, the text one if the QR cannot be prepared
 *   confirmation on,  QR off  → text
 *   confirmation off, QR on   → QR message only, never the text one
 *   confirmation off, QR off  → nothing
 * `qrAvailable` is the platform's QR switch: without it there is no QR message to send.
 */
export type ConfirmationPlan = 'qr_or_text' | 'text' | 'qr_only' | 'none'
export function confirmationPlan(
  event: unknown, reg: { approvalWhatsAppState?: unknown; amount?: unknown }, qrAvailable: boolean,
): ConfirmationPlan {
  const text = !isWhatsAppCategoryOff(event, confirmationCategory(reg))
  const qr   = qrAvailable && !isWhatsAppCategoryOff(event, 'qrTicket')
  return text ? (qr ? 'qr_or_text' : 'text') : (qr ? 'qr_only' : 'none')
}

// ─── Broadcasts ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Keyed by the organizer-broadcastable registry templates (lib/whatsapp/registry ORGANIZER_BROADCAST_TEMPLATES). */
const BROADCAST_CATEGORY: Record<string, StoredWhatsAppCategory> = {
  EVENT_UPDATED:     'broadcastEventUpdate',
  KIT_COLLECTION:    'broadcastKitCollection',
  EVENT_LOCATION:    'broadcastEventLocation',
  CERTIFICATE_READY: 'broadcastCertificate',
}

/** A campaign's or job's category; null for a template no broadcast may use (refused by its own gate). */
export function broadcastCategory(b: { templateType?: unknown; customTemplate?: unknown }): StoredWhatsAppCategory | null {
  if (b.customTemplate) return 'broadcastCustom'
  return typeof b.templateType === 'string' ? BROADCAST_CATEGORY[b.templateType] ?? null : null
}

export function isBroadcastOff(event: unknown, b: { templateType?: unknown; customTemplate?: unknown }): boolean {
  const c = broadcastCategory(b)
  return c !== null && isWhatsAppCategoryOff(event, c)
}

// ─── Organizer account alerts (free, RegisterDesk → organizer) ───────────────────────────────────────────────────────

/** The field on users/{uid}: { [alert]: boolean }. Separate from every event preference. */
export const ORGANIZER_ALERTS_FIELD = 'whatsappAlerts'
export const ORGANIZER_ALERTS = ['eventReview', 'settlements', 'licencePurchases', 'walletRecharges', 'capacityAlerts'] as const
export type OrganizerAlert = (typeof ORGANIZER_ALERTS)[number]
export const isOrganizerAlert = (v: unknown): v is OrganizerAlert => (ORGANIZER_ALERTS as readonly unknown[]).includes(v)

const ALERT_OF_TYPE: Record<string, OrganizerAlert> = {
  EVENT_SUBMITTED: 'eventReview', EVENT_APPROVED: 'eventReview', EVENT_REJECTED: 'eventReview',
  EVENT_CHANGES_REQUESTED: 'eventReview', EVENT_RESUBMITTED: 'eventReview',
  SETTLEMENT_APPROVED: 'settlements',
  LICENSE_PURCHASED:   'licencePurchases',
  WALLET_RECHARGED:    'walletRecharges',
  CAPACITY_THRESHOLD:  'capacityAlerts',
}
/** The account preference a platform → organizer message belongs to; null for a type that has none. */
export const organizerAlertFor = (notificationType: string): OrganizerAlert | null => ALERT_OF_TYPE[notificationType] ?? null

export const isOrganizerAlertOff = (user: unknown, alert: OrganizerAlert): boolean => rec(rec(user)[ORGANIZER_ALERTS_FIELD])[alert] === false

export function resolvedOrganizerAlerts(user: unknown): Record<OrganizerAlert, boolean> {
  return Object.fromEntries(ORGANIZER_ALERTS.map(a => [a, !isOrganizerAlertOff(user, a)])) as Record<OrganizerAlert, boolean>
}

// ─── What a skipped message records ──────────────────────────────────────────────────────────────────────────────────

/**
 * The reason on the communication-log row of a message the organizer's own preference stopped. The row is final: no
 * automatic path and no Retry button sends it later, so turning the category back on never sends old messages.
 */
export const WHATSAPP_PREFERENCE_SKIP_REASON = 'Not sent — this type of WhatsApp message is turned off for this event'
export const ORGANIZER_ALERT_SKIP_REASON     = 'Not sent — you turned off this WhatsApp alert in Settings'
/** One row per message, whoever tries it and however often. */
export const preferenceSkipLogId = (unitKey: string) => `wapref_${unitKey}`.slice(0, 400)
