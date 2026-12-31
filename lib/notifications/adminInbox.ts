// lib/notifications/adminInbox.ts
// Wallet-02 — the Super Admin in-dashboard notification feed (decided 2026-10-02). Server-only.
//
//   adminNotifications/{dedupeId}   { kind, title, body, href, metadata, createdAt, readBy: { [uid]: true } }
//
// One platform-wide feed (not per admin): every Super Admin sees the same items and marks them read
// for themselves. Writes use `create` with a deterministic id, so a retried / duplicated trigger can
// never add the same notification twice. Read and written only through requireSuperAdmin routes
// (app/api/admin/notifications) — there are no client rules for this collection.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { captureError } from '@/lib/monitoring/sentry'
import { canonicalJson } from './replay'

export const ADMIN_NOTIFICATIONS = 'adminNotifications'
const col = () => adminDb.collection(ADMIN_NOTIFICATIONS)
const ID = /^[A-Za-z0-9_:.-]{1,200}$/

// RD-NOTIFY-01 — organizer actions that need a Super Admin (written through lib/notifications/outbox).
export type AdminNotificationKind =
  | 'service_purchase'
  | 'event_review'          // an event submitted / resubmitted / republished for review
  | 'payout_profile'        // a payout profile created or changed (verification reset)
  | 'service_request'       // a wallet refund / carry-forward request submitted
  | 'settlement_request'    // a payout (settlement) request submitted
  | 'refund_attention'      // a registration refund needs review / failed / escalated
  | 'feature_request'       // RD-FEATURE-REQ-01 — an organizer submitted a feature request
  | 'support_ticket'        // RD-SUPPORT-01 — a support ticket opened, replied to or reopened by an organizer
  | 'whatsapp_template'     // RD-WA-TEMPLATES-01 — a WhatsApp template awaits review, failed submission, or Meta rejected / paused it
  | 'certificate_replacement' // an organizer asked for a 3rd design replacement of a certificate (lib/certificates/replacementRequests)
  | 'ops_critical_alert'      // RD-NOTIFY-ADMIN-02 — a NEW critical operations alert set (lib/operations/alertDelivery), once per incident

export interface AdminNotificationInput {
  dedupeId: string
  kind:     AdminNotificationKind
  title:    string
  body:     string
  href:     string | null
  metadata: Record<string, string | number | null>
}

// RD-SRCH-NTF WP1 (SEC-5) — the view sent to the browser carries NO `metadata`. The stored item keeps
// it (ids, organizer uid, payment id, amount) for server-side use; the bell never read it, so it is
// no longer shipped to every Super Admin browser.
export interface AdminNotificationView {
  id: string; kind: AdminNotificationKind; title: string; body: string; href: string | null
  createdAt: string | null; read: boolean
}

/**
 * RD-SRCH-NTF WP2 · CP5 — the same item writeAdminNotification creates, staged into the CALLER'S transaction (the
 * purchase repair creates it only after reading it as absent in that transaction). Throws on an invalid id.
 */
export function stageAdminNotification(tx: FirebaseFirestore.Transaction, n: AdminNotificationInput): void {
  if (!ID.test(n.dedupeId)) throw new Error('invalid dedupeId')
  const content = { kind: n.kind, title: n.title.slice(0, 200), body: n.body.slice(0, 1000), href: n.href, metadata: n.metadata }
  tx.create(col().doc(n.dedupeId), { ...content, createdAt: FieldValue.serverTimestamp(), readBy: {} })
}

/** Writes once per dedupeId. Returns false when it already existed. */
export async function writeAdminNotification(n: AdminNotificationInput): Promise<boolean> {
  if (!ID.test(n.dedupeId)) throw new Error('invalid dedupeId')
  const content = { kind: n.kind, title: n.title.slice(0, 200), body: n.body.slice(0, 1000), href: n.href, metadata: n.metadata }
  try {
    await col().doc(n.dedupeId).create({ ...content, createdAt: FieldValue.serverTimestamp(), readBy: {} })
    return true
  } catch (err) {
    if ((err as { code?: number }).code === 6) {                      // ALREADY_EXISTS
      await reportFeedConflict(n.dedupeId, content)
      return false
    }
    throw err
  }
}

/**
 * RD-SRCH-NTF WP2 — the id was already taken. Equal IMMUTABLE content (kind/title/body/href/metadata) is the expected
 * repeat; anything else is reported (ids only). The existing item — and its per-admin readBy — is never modified.
 */
async function reportFeedConflict(id: string, content: Record<string, unknown>): Promise<void> {
  try {
    const s = await col().doc(id).get()
    const pick = (d: Record<string, unknown> | undefined) => ({ kind: d?.kind, title: d?.title, body: d?.body, href: d?.href ?? null, metadata: d?.metadata ?? {} })
    if (s.exists && canonicalJson(pick(s.data())) === canonicalJson(pick(content))) return
    captureError(new Error('admin feed id already used by different content'), {
      scope: 'notifications.durability.id_conflict', kind: 'admin_feed', notificationId: id,
    })
  } catch { /* reporting must never fail the caller */ }
}

const iso = (v: unknown) => (v && typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null)

export async function listAdminNotifications(adminUid: string, limit = 30): Promise<{ items: AdminNotificationView[]; unread: number }> {
  const snap = await col().orderBy('createdAt', 'desc').limit(Math.max(1, Math.min(50, limit))).get()
  const items = snap.docs.map(d => {
    const x = d.data() as Record<string, unknown>
    return {
      id: d.id, kind: x.kind as AdminNotificationKind, title: String(x.title ?? ''), body: String(x.body ?? ''),
      href: typeof x.href === 'string' ? x.href : null,
      createdAt: iso(x.createdAt), read: !!(x.readBy as Record<string, boolean> | undefined)?.[adminUid],
    }
  })
  return { items, unread: items.filter(i => !i.read).length }
}

/** Marks the given items (or every listed one) read for this admin only. */
export async function markAdminNotificationsRead(adminUid: string, ids: string[]): Promise<number> {
  const valid = ids.filter(i => ID.test(i)).slice(0, 50)
  if (valid.length === 0) return 0
  // Only EXISTING items are updated — an unknown id is ignored, never created.
  const snaps = await adminDb.getAll(...valid.map(id => col().doc(id)))
  const existing = snaps.filter(s => s.exists)
  if (existing.length === 0) return 0
  const batch = adminDb.batch()
  for (const s of existing) batch.update(s.ref, { [`readBy.${adminUid}`]: true })
  await batch.commit()
  return existing.length
}
