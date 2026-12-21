// RD-E360-P5 · Event 360 governance history — one page at a time, newest first. SERVER ONLY, READ-ONLY.
//
// Merges the EXISTING records of one event; nothing is written, inferred or back-filled:
//
//   review      events/{slug}/reviewHistory          every review decision and resubmission          paged
//   audit       adminAuditLogs (entityId == slug)    moderation, restrictions, coupons, uploads…    paged (existing index)
//   license     licenseHistory (eventId == slug)     licence purchases and actions                  bounded, 200
//   lifecycle   events/{slug} timestamps             created / submitted / decided
//   governance  publishBaselines/{draftId}           first publish
//
// PAGING. All sources share ONE total order — time (full precision), then source, then document id, all descending —
// and the cursor is a position in it, so a page can neither repeat nor lose an entry, also for entries committed at the
// same instant (a decision and its audit row are). Each page asks each paged source for at most limit + 1 documents.
// Once the bounded sources have been shown completely, later pages do not read them again.
//
// SCOPE. Every query names the event. Entries recorded for another owner (a slug used again after a deletion) and rows
// of another kind of record that happens to share the id (a donation campaign) are left out.
//
// PRIVACY. Addresses and long numbers are removed from free text; an audit row's raw metadata is never returned.

import { FieldPath, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { LICENSE_HISTORY_COLLECTION } from '@/lib/licensing/schema'
import { getBaseline } from '@/lib/events/governance/baseline'
import { REVIEW_HISTORY, toReviewHistoryItem, type ReviewHistoryItem } from '@/lib/events/reviewHistory'
import { isRestrictableService, SERVICE_RESTRICTION_LABEL } from '@/lib/events/serviceRestrictions'
import { scrubPersonalData } from '@/lib/notifications/attendeeOutbox'
import type { Event360TimelineEntry, TimelineSource } from './event360Types'

export const HISTORY_PAGE_DEFAULT = 25
export const HISTORY_PAGE_MAX     = 50
export const LICENCE_HISTORY_MAX  = 200

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {})
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

// ─── Cursor ───────────────────────────────────────────────────────────────────

/** A position in the total order. `done` — the bounded sources (licence, lifecycle, baseline) are fully shown. */
export interface HistoryPosition { s: number; n: number; src: TimelineSource; id: string; done: boolean }
const SOURCES: readonly TimelineSource[] = ['review', 'moderation', 'lifecycle', 'license', 'governance', 'audit']

export const encodeHistoryCursor = (slug: string, p: HistoryPosition): string =>
  Buffer.from(JSON.stringify([slug, p.s, p.n, p.src, p.id, p.done ? 1 : 0]), 'utf8').toString('base64url')

/** null = not a cursor of THIS event's history. */
export function decodeHistoryCursor(slug: string, raw: string): HistoryPosition | null {
  if (raw.length > 1_000) return null
  try {
    const a = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown[]
    if (!Array.isArray(a) || a.length !== 6 || a[0] !== slug) return null
    const [, s, n, src, id, done] = a
    if (!Number.isInteger(s) || !Number.isInteger(n) || (n as number) < 0 || (n as number) > 999_999_999) return null
    if ((s as number) < 0 || (s as number) > 253_402_300_799) return null   // the latest instant a Timestamp can hold
    if (!SOURCES.includes(src as TimelineSource) || src === 'moderation') return null
    if (typeof id !== 'string' || !id || id.length > 500 || id.includes('/')) return null
    return { s: s as number, n: n as number, src: src as TimelineSource, id, done: done === 1 }
  } catch { return null }
}

/** An entry with its exact place in the order. `src` is the STORE it came from (a moderation entry is an audit row). */
interface Raw { s: number; n: number; src: TimelineSource; id: string; entry: Event360TimelineEntry | null }

/** Newest first; then source and id, descending — plain code-unit order, the order Firestore gives ASCII ids. */
export function compareHistory(a: Omit<Raw, 'entry'>, b: Omit<Raw, 'entry'>): number {
  return b.s - a.s || b.n - a.n || (a.src === b.src ? 0 : a.src < b.src ? 1 : -1) || (a.id === b.id ? 0 : a.id < b.id ? 1 : -1)
}

const isTs = (v: unknown): v is Timestamp => !!v && typeof (v as { toDate?: unknown }).toDate === 'function' && typeof (v as { seconds?: unknown }).seconds === 'number'
const at = (v: unknown): { s: number; n: number; iso: string | null } =>
  isTs(v) ? { s: v.seconds, n: v.nanoseconds, iso: v.toDate().toISOString() } : { s: 0, n: 0, iso: null }

/** One paged store: the next `limit` documents after the position, in the total order. */
function pagedQuery(base: FirebaseFirestore.Query, timeField: string, src: TimelineSource, after: HistoryPosition | null, limit: number) {
  const q = base.orderBy(timeField, 'desc').orderBy(FieldPath.documentId(), 'desc').limit(limit)
  if (!after) return q
  const t = new Timestamp(after.s, after.n)
  if (src === after.src) return q.startAfter(t, after.id)
  // Another store at the same instant: all of it comes after the position when its name sorts lower, none otherwise.
  return src < after.src ? q.startAt(t) : q.startAfter(t)
}

// ─── Wording ──────────────────────────────────────────────────────────────────

/** No email address, bearer token or long number (a phone) in text an admin typed or a service recorded. */
export function safeHistoryText(v: unknown): string | null {
  const s = str(v)
  if (!s) return null
  return scrubPersonalData(s).replace(/\+?\d(?:[\s()-]?\d){9,14}/g, '[number]')
}

const MODERATION_ACTIONS = new Set(['event.taken_down', 'event.restored', 'event.under_review'])
const REVIEW_AUDIT_ACTIONS = new Set(['event.approved', 'event.rejected', 'event.changes_requested'])
const REVIEW_LIFECYCLE_KEYS = new Set(['approved', 'rejected', 'changes_requested', 'resubmitted'])
/** Records of these kinds are never an event's, even when their id equals its slug. */
const OTHER_ENTITY = new Set(['campaign', 'donation', 'organizer', 'platform_settings'])

const REVIEW_LABEL: Record<ReviewHistoryItem['action'], string> = {
  approve:         'Approved',
  reject:          'Rejected',
  request_changes: 'Changes requested',
  resubmit:        'Resubmitted by organizer',
  republish:       'Republished by organizer',
  // RD-REVIEW-02 — the first submission, the deadline steps and the review closures.
  submit:          'Submitted for review',
  review_reminder: 'Deadline reminder sent',
  action_required: 'Moved to Action Required (first deadline passed)',
  close_review:    'Closed by organizer',
  expire_review:   'Closed — second deadline passed',
}

export function reviewEntryDetail(r: ReviewHistoryItem): string {
  const text = safeHistoryText(r.comment ?? r.reason)
  const revised = r.revisedSections.map(s => s.replace(/^eventDetails\./, ''))
  return `${REVIEW_LABEL[r.action] ?? r.action}${text ? ` — ${text}` : ''}${revised.length ? ` · revised: ${revised.join(', ')}` : ''}`
}

/** What changed and why — from the fields these actions are known to record; never a dump of the metadata. */
export function auditEntryDetail(x: Rec): string {
  const meta = rec(x.metadata), before = rec(x.before), after = rec(x.after)
  const action = str(x.action) ?? 'admin.action'
  const reason = safeHistoryText(x.reason) ?? safeHistoryText(meta.reason) ?? safeHistoryText(meta.comment) ?? safeHistoryText(meta.note)
  let change: string | null = null
  if (isRestrictableService(meta.service) && typeof after.restricted === 'boolean') {
    const word = (v: unknown) => (v === true ? 'restricted' : 'allowed')
    change = `${SERVICE_RESTRICTION_LABEL[meta.service]}: ${word(before.restricted)} → ${word(after.restricted)}`
  } else if (MODERATION_ACTIONS.has(action) && str(meta.oldStatus) && str(meta.newStatus)) {
    change = `${meta.oldStatus} → ${meta.newStatus}`.replace(/_/g, ' ')
  } else if (action === 'event.email_provider_changed' && str(meta.from) && str(meta.to)) {
    change = `${meta.from} → ${meta.to}`
  }
  return [change, reason].filter(Boolean).join(' — ') || action.replace(/[._]/g, ' ')
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export interface HistoryPage { entries: Event360TimelineEntry[]; nextCursor: string | null; licenceHistoryLimited: boolean }

/** `event` — the event document the caller has already read. Any source that cannot be read fails the page. */
export async function readEventHistoryPage(a: {
  slug: string; event: Rec; after: HistoryPosition | null; limit?: number
}): Promise<HistoryPage> {
  const { slug, event: ev, after } = a
  const limit = Math.max(1, Math.min(HISTORY_PAGE_MAX, Math.floor(a.limit ?? HISTORY_PAGE_DEFAULT)))
  const owner = str(ev.uid)
  const otherOwner = (v: unknown) => !!owner && typeof v === 'string' && v !== '' && v !== owner
  const reviewCol = adminDb.collection('events').doc(slug).collection(REVIEW_HISTORY)
  const bounded = !after?.done

  const [auditSnap, reviewSnap, licenceSnap, baseline] = await Promise.all([
    pagedQuery(adminDb.collection('adminAuditLogs').where('entityId', '==', slug), 'createdAt', 'audit', after, limit + 1).get(),
    pagedQuery(reviewCol, 'at', 'review', after, limit + 1).get(),
    bounded ? adminDb.collection(LICENSE_HISTORY_COLLECTION).where('eventId', '==', slug).limit(LICENCE_HISTORY_MAX).get() : null,
    bounded ? getBaseline(str(ev.draftId) ?? slug) : null,
  ])
  const licenceHistoryLimited = (licenceSnap?.size ?? 0) >= LICENCE_HISTORY_MAX

  const raws: Raw[] = []
  for (const d of reviewSnap.docs) {
    const r = toReviewHistoryItem(d.id, d.data() as Rec), t = at(d.get('at'))
    raws.push({ ...t, src: 'review', id: d.id, entry: { id: `review:${d.id}`, source: 'review', action: r.action, detail: reviewEntryDetail(r), actor: r.actorUid, at: t.iso } })
  }
  for (const d of auditSnap.docs) {
    const x = d.data() as Rec, t = at(x.createdAt), meta = rec(x.metadata)
    const action = str(x.action) ?? 'admin.action'
    // `licenseHistoryId` — the platform copy of a licence-history entry: that entry is listed itself.
    const skip = OTHER_ENTITY.has(String(x.entityType)) || otherOwner(meta.organizerUid) || otherOwner(rec(x.correlation).organizerUid) || !!str(meta.licenseHistoryId)
    raws.push({ ...t, src: 'audit', id: d.id, entry: skip ? null : {
      id: `audit:${d.id}`, source: MODERATION_ACTIONS.has(action) ? 'moderation' : 'audit', action, detail: auditEntryDetail(x), actor: str(x.adminUid), at: t.iso,
    } })
  }

  const boundedRaws: Raw[] = []
  for (const d of licenceSnap?.docs ?? []) {
    const h = d.data() as Rec, t = at(h.createdAt)
    if (otherOwner(h.organizerUid)) continue
    const tiers = str(h.toTier) ? `${str(h.fromTier) ? `${h.fromTier} → ` : ''}${h.toTier}` : ''
    boundedRaws.push({ ...t, src: 'license', id: d.id, entry: {
      id: `license:${d.id}`, source: 'license', action: str(h.action) ?? 'unknown',
      detail: [...new Set([safeHistoryText(h.note), safeHistoryText(h.reason)].filter(Boolean))].join(' — ') || tiers, actor: str(h.actorUid), at: t.iso,
    } })
  }
  if (bounded) {
    const stamps: [string, unknown, string][] = [
      ['created',           ev.createdAt,          'Event created'],
      ['submitted',         ev.publishedAt,        'Submitted / published'],
      ['approved',          ev.approvedAt,         'Approved'],
      ['rejected',          ev.rejectedAt,         'Rejected'],
      ['changes_requested', ev.changesRequestedAt, 'Changes requested'],
      ['resubmitted',       ev.resubmittedAt,      'Resubmitted'],
    ]
    for (const [action, ts, detail] of stamps) {
      const t = at(ts)
      if (t.iso) boundedRaws.push({ ...t, src: 'lifecycle', id: action, entry: { id: `lifecycle:${action}`, source: 'lifecycle', action, detail, actor: null, at: t.iso } })
    }
    const first = at(baseline?.firstPublishedAt)
    if (baseline && first.iso) {
      boundedRaws.push({ ...first, src: 'governance', id: 'first_publish', entry: {
        id: 'governance:first_publish', source: 'governance', action: 'first_published',
        detail: `Identity baseline captured · ${baseline.publishCount ?? 1} publish(es)`, actor: null, at: first.iso,
      } })
    }
  }
  raws.push(...(after ? boundedRaws.filter(r => compareHistory(after, r) < 0) : boundedRaws))
  raws.sort(compareHistory)

  const page = raws.slice(0, limit)
  const last = page[page.length - 1]
  const more = raws.length > limit
  const boundedLeft = raws.slice(limit).some(r => r.src === 'license' || r.src === 'lifecycle' || r.src === 'governance')
  const nextCursor = more && last
    ? encodeHistoryCursor(slug, { s: last.s, n: last.n, src: last.src, id: last.id, done: after?.done === true || !boundedLeft })
    : null

  // The event's latest-decision stamps and the review's audit rows repeat what the review history lists, for the period
  // that history covers. The period's start costs one read, only when such a row is on this page.
  const repeats = (r: Raw) => r.entry && ((r.src === 'lifecycle' && REVIEW_LIFECYCLE_KEYS.has(r.id)) || (r.src === 'audit' && REVIEW_AUDIT_ACTIONS.has(r.entry.action)))
  if (page.some(repeats)) {
    const firstSnap = await reviewCol.orderBy('at', 'asc').limit(1).get()
    const start = firstSnap.empty ? null : at(firstSnap.docs[0].get('at')).iso
    if (start) for (const r of page) if (repeats(r) && r.entry!.at! >= start) r.entry = null
  }

  const entries = page.flatMap(r => (r.entry ? [r.entry] : []))
  const names = await adminNames(entries.map(e => e.actor))
  return { entries: entries.map(e => ({ ...e, actorName: e.actor ? names.get(e.actor) ?? null : null })), nextCursor, licenceHistoryLimited }
}

/** uid → recorded profile name (one read per distinct person, the name field only). Best-effort: the uid still shows. */
export async function adminNames(uids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const ids = [...new Set(uids)].filter((u): u is string => !!u && /^[^/]{1,200}$/.test(u) && !/^(\.\.?|__.*__)$/.test(u))
  const out = new Map<string, string>()
  if (!ids.length) return out
  try {
    const snaps = await adminDb.getAll(...ids.map(u => adminDb.doc(`users/${u}`)), { fieldMask: ['name'] })
    for (const s of snaps) { const n = s.exists ? str(s.get('name')) : null; if (n) out.set(s.id, n) }
  } catch (err) {
    console.error('[event360History] names unavailable:', err instanceof Error ? err.name : typeof err)
  }
  return out
}
