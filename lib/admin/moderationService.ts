// Shared admin moderation service for events + campaigns. Server-only.
// Centralises list, status mutation + audit, and organizer notification so the
// /api/admin/events and /api/admin/campaigns routes hold no duplicated logic.

import { FieldValue }            from 'firebase-admin/firestore'
import { adminDb }               from '@/lib/firebase/admin'
import { stageAdminAudit }       from '@/lib/admin/audit'
import { enqueueOutboxMessage, scheduleOutboxDelivery, type OutboxMessageInput } from '@/lib/notifications/outbox'
import { effectiveModerationStatus } from '@/lib/admin/moderation'
import type { ModerationStatus }     from '@/lib/admin/moderation'
import type { AdminAuditAction, AdminAuditEntityType } from '@/lib/admin/audit'
import type {
  AdminModerationAction,
  AdminModerationItem,
  AdminModerationListResponse,
} from '@/lib/admin/moderationTypes'

export type ModerationCollection = 'events' | 'donationCampaigns'
export type ModerationKind       = 'event' | 'campaign'

const ACTION_TO_STATUS: Record<AdminModerationAction, ModerationStatus> = {
  take_down:    'taken_down',
  restore:      'active',
  under_review: 'under_review',
}

function tsToISO(ts: unknown): string | null {
  if (ts && typeof (ts as { toDate?: () => Date }).toDate === 'function') {
    return (ts as { toDate: () => Date }).toDate().toISOString()
  }
  return null
}

// ─── List ──────────────────────────────────────────────────────────────────────

export interface ModerationListParams {
  pageSize:     number
  cursor:       string
  search:       string
  status:       ModerationStatus | null
  organizerUid: string
}

/**
 * Cursor-paginated moderation list. The base query stays lightweight
 * (publishedAt-desc, pageSize+1) and search/status/organizerUid are applied in
 * memory per page (status 'active' is the absence of a field and can't be
 * queried; substring search isn't a Firestore primitive). The cursor advances
 * over the raw scan so the client pages until nextCursor is null.
 */
export async function listModerationItems(
  collection: ModerationCollection,
  titleOf:    (data: Record<string, unknown>) => string,
  params:     ModerationListParams,
): Promise<AdminModerationListResponse> {
  let query = adminDb.collection(collection)
    .orderBy('publishedAt', 'desc')
    .limit(params.pageSize + 1)

  if (params.cursor) {
    const curSnap = await adminDb.collection(collection).doc(params.cursor).get()
    if (curSnap.exists) query = query.startAfter(curSnap) as typeof query
  }

  const snap     = await query.get()
  const hasMore  = snap.docs.length > params.pageSize
  const pageDocs = hasMore ? snap.docs.slice(0, params.pageSize) : snap.docs

  let items: AdminModerationItem[] = await Promise.all(pageDocs.map(async doc => {
    const d            = doc.data() as Record<string, unknown>
    const organizerUid = typeof d.uid === 'string' ? d.uid : ''
    let organizerName  = organizerUid
    if (organizerUid) {
      try {
        const us = await adminDb.doc(`users/${organizerUid}`).get()
        if (us.exists) organizerName = (us.data() as { name?: string }).name ?? organizerUid
      } catch { /* non-fatal — fall back to uid */ }
    }
    return {
      slug:             doc.id,
      title:            titleOf(d),
      organizerUid,
      organizerName,
      moderationStatus: effectiveModerationStatus(d.moderationStatus as ModerationStatus | undefined),
      moderationReason: typeof d.moderationReason === 'string' ? d.moderationReason : null,
      publishedAt:      tsToISO(d.publishedAt),
    } satisfies AdminModerationItem
  }))

  if (params.status)       items = items.filter(i => i.moderationStatus === params.status)
  if (params.organizerUid) items = items.filter(i => i.organizerUid === params.organizerUid)
  if (params.search) {
    const s = params.search.toLowerCase()
    items = items.filter(i =>
      i.title.toLowerCase().includes(s) ||
      i.slug.toLowerCase().includes(s) ||
      i.organizerName.toLowerCase().includes(s),
    )
  }

  const nextCursor = hasMore ? pageDocs[pageDocs.length - 1].id : null
  return { items, nextCursor }
}

// ─── Mutate (status + audit) ─────────────────────────────────────────────────

export interface ApplyModerationResult {
  ok:           boolean
  notFound?:    boolean
  oldStatus:    ModerationStatus
  newStatus:    ModerationStatus
  organizerUid: string
  title:        string
  /** RD-E360-P7 — it already had this status: no write, no audit record. The caller must not notify anyone either. */
  unchanged?:   boolean
}

export async function applyModeration(opts: {
  collection:  ModerationCollection
  slug:        string
  action:      AdminModerationAction
  adminUid:    string
  reason:      string
  auditAction: AdminAuditAction
  entityType:  AdminAuditEntityType
  titleOf:     (d: Record<string, unknown>) => string
}): Promise<ApplyModerationResult> {
  const ref       = adminDb.collection(opts.collection).doc(opts.slug)
  const newStatus = ACTION_TO_STATUS[opts.action]

  // RD-E360-P5 — the decision and its audit record commit together: no unaudited moderation. A failed audit write
  // throws, and nothing was changed (it used to be a detached write whose failure was only logged).
  const decided = await adminDb.runTransaction(async txn => {
    const snap = await txn.get(ref)
    if (!snap.exists) return null
    const data = snap.data() as Record<string, unknown>
    const from = effectiveModerationStatus(data.moderationStatus as ModerationStatus | undefined)
    // RD-E360-P7 — a repeated decision (a double click, two open tabs, a retry) decides nothing new. Read in this
    // transaction, so of two simultaneous requests exactly one is recorded.
    if (from === newStatus) return { data, unchanged: true }
    txn.update(ref, {
      moderationStatus: newStatus,
      moderationReason: opts.reason || null,
      moderationBy:     opts.adminUid,
      moderationAt:     FieldValue.serverTimestamp(),
      updatedAt:        FieldValue.serverTimestamp(),
    })
    stageAdminAudit(txn, {
      adminUid:   opts.adminUid,
      actorRole:  'super_admin',
      action:     opts.auditAction,
      entityType: opts.entityType,
      entityId:   opts.slug,
      reason:     opts.reason || undefined,
      changedFields: ['moderationStatus'],
      before:     { moderationStatus: from },
      after:      { moderationStatus: newStatus },
      metadata:   { reason: opts.reason || null, oldStatus: from, newStatus },
    })
    return { data, unchanged: false }
  })
  if (!decided) {
    return { ok: false, notFound: true, oldStatus: 'active', newStatus: 'active', organizerUid: '', title: '' }
  }
  const { data: d, unchanged } = decided
  const oldStatus = effectiveModerationStatus(d.moderationStatus as ModerationStatus | undefined)

  // RD-STORAGE-04 Phase 2A — a TAKEN-DOWN event's photos are no longer publicly eligible. Delivery
  // already stops at the public gate (isContentTakenDown); this enqueues the event-wide revocation of
  // confirmations and public objects. Lazy, only when a public bucket is configured; never fails the
  // moderation action.
  if (opts.collection === 'events' && newStatus === 'taken_down' && (process.env.R2_PUBLIC_BUCKET ?? '').trim()
      && typeof d.uid === 'string' && typeof d.draftId === 'string') {
    try {
      const { enqueueEventPublicCopyRevocation } = await import('@/features/media-studio/jobs/publicCopyRevokeJob')
      await enqueueEventPublicCopyRevocation({ organizerUid: d.uid, eventId: d.draftId, eventSlug: opts.slug, reason: 'takedown', createdBy: opts.adminUid })
    } catch (err) {
      console.error('[moderation] public-copy revocation could not be enqueued:', { slug: opts.slug, err: err instanceof Error ? err.message : String(err) })
    }
  }

  return {
    ok:           true,
    oldStatus,
    newStatus,
    organizerUid: typeof d.uid === 'string' ? d.uid : '',
    title:        opts.titleOf(d),
    ...(unchanged ? { unchanged } : {}),
  }
}

// ─── Organizer email (durable) ───────────────────────────────────────────────
//
// EMAIL-REL-3 — the take-down / restore / under-review notice is a durable outbox message (lib/notifications/outbox:
// one per moderation action, delivered right after the response and retried by the ops-alerts cron, per-recipient
// record, the recipient resolved canonically at delivery — Firestore profile, then the Auth email). It used to be a
// detached `void` send: a recycled instance dropped it with no retry. AWAITED by the callers; never throws.

export async function notifyOrganizerModeration(
  organizerUid: string,
  kind:         ModerationKind,
  action:       AdminModerationAction,
  title:        string,
  reason:       string,
  atMs:         number = Date.now(),
): Promise<'queued' | 'duplicate' | 'failed' | 'skipped'> {
  if (!organizerUid) {
    console.warn('[moderation] no organizer uid on the moderated item: no notice', { kind, action })
    return 'skipped'
  }
  const m = moderationNotice(organizerUid, kind, action, title, reason, atMs)
  const queued = await enqueueOutboxMessage(m)
  if (queued === 'queued') scheduleOutboxDelivery(m.id)
  else if (queued === 'failed') console.error('[moderation] notice could not be queued', { organizerUid, kind, action })
  return queued
}

/** Pure: the moderation notice (plain text; the outbox renders it in the standard RegisterDesk email). */
export function moderationNotice(
  organizerUid: string,
  kind:         ModerationKind,
  action:       AdminModerationAction,
  title:        string,
  reason:       string,
  atMs:         number,
): OutboxMessageInput {
  const noun  = kind === 'event' ? 'event' : 'campaign'
  const name  = (title || `your ${noun}`).slice(0, 150)
  const facts = reason ? [{ label: 'Reason', value: reason.slice(0, 300) }] : []
  const id    = `moderation_${kind}_${action}_${organizerUid.replace(/[^A-Za-z0-9_-]/g, '_')}_${atMs}`.slice(0, 200)
  const base  = { id, audience: { kind: 'organizer' as const, organizerUid }, facts }
  if (action === 'restore') {
    return {
      ...base, subject: `Your ${noun} has been restored`, heading: `Your ${noun} has been restored`,
      intro: `Your ${noun} “${name}” has been restored and is publicly available again.`,
      path: '/dashboard', ctaLabel: 'Open your dashboard',
    }
  }
  if (action === 'under_review') {
    return {
      ...base, subject: `Your ${noun} is under review`, heading: `Your ${noun} is under review`,
      intro: `Your ${noun} “${name}” is currently under review by our team. It remains live while we complete the review. If you have questions, please contact support.`,
      path: '/support', ctaLabel: 'Contact support',
    }
  }
  return {
    ...base, subject: `Your ${noun} has been taken down`, heading: `Your ${noun} has been taken down`,
    intro: `Your ${noun} “${name}” has been taken down and is no longer publicly available. ${kind === 'event' ? 'New registrations are blocked.' : 'New donations are blocked.'} If you believe this is a mistake, please contact support.`,
    path: '/support', ctaLabel: 'Contact support',
  }
}
