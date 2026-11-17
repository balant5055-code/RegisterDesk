// Organizer Notification Center — metadata-driven catalog (Phase H.4.3).
//
// One declarative table drives BOTH classification and rendering. Nothing about
// a category's presentation is hardcoded in the UI: the client reads `iconKey`
// and `defaultSeverity` from here, and the feed API reads `visibility` to gate
// categories per the caller's team permissions (permission-aware, reusing the
// existing TeamPermission matrix). Pure and dependency-light so it also runs
// under tsx for unit tests.

import type { TeamPermission } from '@/lib/team/types'
import type { NotificationCategory, NotificationSeverity } from './types'
import { withEventParam } from '@/lib/events/eventContext'

export interface CategoryMeta {
  category:        NotificationCategory
  label:           string               // group label in the filter UI
  iconKey:         string               // client maps this to a lucide icon
  defaultSeverity: NotificationSeverity
  // Team permission required to SEE this category. `null` = every workspace
  // member (owner always sees everything). Reuses the existing permission matrix
  // so finance-sensitive items stay scoped.
  visibility:      TeamPermission | null
}

export const CATEGORY_META: Record<NotificationCategory, CategoryMeta> = {
  approval:     { category: 'approval',     label: 'Approvals',     iconKey: 'badge-check',   defaultSeverity: 'info',    visibility: 'events'        },
  // Batch 6.1 (NC-2) — a payment notification states an AMOUNT ("₹1,250 from …"), and money is shown only to callers
  // holding `transactions` (owner + finance) everywhere else in the product (dashboard, events, analytics). So the
  // whole category is gated on it: managers / admins (who hold `registrations` but never `transactions`) no longer
  // receive these items through the feed, the unread count, search, mark-read or mark-all-read. No role changes.
  payment:      { category: 'payment',      label: 'Payments',      iconKey: 'credit-card',   defaultSeverity: 'success', visibility: 'transactions'  },
  wallet:       { category: 'wallet',       label: 'Wallet',        iconKey: 'wallet',        defaultSeverity: 'info',    visibility: 'wallet'        },
  registration: { category: 'registration', label: 'Registrations', iconKey: 'ticket',        defaultSeverity: 'info',    visibility: 'registrations' },
  certificate:  { category: 'certificate',  label: 'Certificates',  iconKey: 'award',         defaultSeverity: 'success', visibility: 'certificates'  },
  broadcast:    { category: 'broadcast',    label: 'Broadcasts',    iconKey: 'megaphone',     defaultSeverity: 'info',    visibility: 'broadcasts'    },
  settlement:   { category: 'settlement',   label: 'Settlements',   iconKey: 'banknote',      defaultSeverity: 'info',    visibility: 'settlements'   },
  system:       { category: 'system',       label: 'Announcements', iconKey: 'megaphone',     defaultSeverity: 'info',    visibility: null            },
  alert:        { category: 'alert',        label: 'Alerts',        iconKey: 'alert-triangle',defaultSeverity: 'warning', visibility: null            },
  // WhatsApp Inbox — `broadcasts` is exactly the Inbox's own gate (owner + admin), so a
  // member who cannot open the Inbox never sees that a message arrived either.
  message:      { category: 'message',      label: 'Messages',      iconKey: 'message-circle',defaultSeverity: 'info',    visibility: 'broadcasts'    },
}

export const NOTIFICATION_CATEGORIES = Object.keys(CATEGORY_META) as NotificationCategory[]

export function categoryMeta(category: NotificationCategory): CategoryMeta {
  return CATEGORY_META[category]
}

export function isNotificationCategory(value: unknown): value is NotificationCategory {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CATEGORY_META, value)
}

/**
 * Whether a caller holding `permissions` may see `category`.
 * `owner` holds every permission, so it always passes.
 *
 * Phase 7.5 (L-4) — the category comes from a STORED document, which may be legacy, malformed or missing. Anything that
 * is not a known category is visible to NOBODY (not even the owner) — never a dereference of an unknown key (which threw
 * and turned one bad document into HTTP 500 for the feed, the unread count and mark-all-read).
 */
export function canSeeCategory(category: unknown, permissions: TeamPermission[]): boolean {
  if (!isNotificationCategory(category)) return false
  const need = CATEGORY_META[category].visibility
  return need === null || permissions.includes(need)
}

/**
 * Phase 7.5 (L-4) — the `?category=` filter's SHAPE. A well-formed name that is unknown or not visible to the caller
 * still answers an empty page (NC-4: never a probe of which categories exist for whom); a malformed value is a client
 * error answered with a controlled 400.
 */
export function isWellFormedCategoryParam(value: string): boolean {
  return /^[a-z_]{1,32}$/.test(value)
}

/** The categories visible to a caller — used to server-filter the feed. */
export function visibleCategories(permissions: TeamPermission[]): NotificationCategory[] {
  return NOTIFICATION_CATEGORIES.filter(c => canSeeCategory(c, permissions))
}

/**
 * Batch 6.1.1 — where a notification takes THIS caller. A notification is stored once per workspace with one link,
 * but recipients differ: a payment notice links to Registrations, which a finance member (who holds `transactions`
 * and therefore sees payments) cannot open. So the link is chosen per caller at READ time:
 *   • a caller who can open Registrations (`registrations` — the owner) keeps the stored link, unchanged;
 *   • anyone else who may see the payment (finance) goes to the Finance overview — `transactions`-gated server-side —
 *     scoped to the event when the notice names one (the finance APIs re-check that event belongs to the workspace).
 * Every other category keeps its stored link. No permission is granted and no visibility rule changes.
 */
export const PAYMENT_FINANCE_HREF = '/dashboard/finance'
const LINK_EVENT_ID = /^[A-Za-z0-9_-]{1,128}$/
export function notificationLinkFor(
  category: NotificationCategory, link: string | null, eventId: string | null, permissions: TeamPermission[],
): string | null {
  if (category !== 'payment' || permissions.includes('registrations')) return link
  return withEventParam(PAYMENT_FINANCE_HREF, eventId && LINK_EVENT_ID.test(eventId) ? eventId : null)
}

/**
 * Batch 6.1 (NC-9) — is this a usable notification document id? Firestore ids may not contain '/', be '.' or '..',
 * match __.*__ or exceed 1,500 bytes; an id that breaks those rules made the Admin SDK throw (HTTP 500). Anything that
 * fails here is simply "not found". (Real ids are auto-ids or the producers' deterministic `[A-Za-z0-9_-]` dedupe ids.)
 */
export function isSafeNotificationId(id: unknown): id is string {
  if (typeof id !== 'string' || id.length === 0 || id.length > 512) return false
  if (id === '.' || id === '..' || id.includes('/') || /^__.*__$/.test(id)) return false
  return /^[\x21-\x7E]+$/.test(id)   // printable ASCII, no whitespace / control characters
}
