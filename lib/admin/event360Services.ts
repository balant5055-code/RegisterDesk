// RD-E360-P2 · Event 360 Operations + Business — server-side READS. Server-only. Writes nothing.
//
// Composes EXISTING services for one event; it adds no wallet, billing or allowance logic of its own:
//
//   getEventWalletDetail (Wallet Management)  ledger + event Wallet figures, orders, service requests,
//                                              communication-balance entries, message counts, refund window
//   listGalleries (Media Studio)               the event's galleries (≤200) with their denormalised
//                                              photo / album / byte counters — no asset scan
//   eventServiceAllowances/{draftId}/usage     allowance consumption history, one bounded page at a time
//   organizerRefundRequests / failedRefunds    count() aggregates + one bounded page for THIS event
//
// ═══ ISOLATION ═══════════════════════════════════════════════════════════════════════════════
// The event document (events/{slug}) names the owner (uid) and the draft id. A ledger, usage page or gallery
// list is read only for THAT owner: a ledger whose organizerUid differs is another organizer's (draft ids are
// unique per organizer only) and is treated as absent. Refund records are keyed by the event slug, which is
// the event document's id and therefore globally unique.

import { Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { getEventWalletDetail, type EventWalletDetail } from '@/lib/admin/walletManagementService'
import { EVENT_SERVICE_ALLOWANCES, ALLOWANCE_USAGE_SUBCOLLECTION, type ServiceLedgerDoc } from '@/lib/licensing/serviceAllowanceLedger'
import { listGalleries } from '@/features/media-studio/repositories/galleryRepo'
import { REFUND_REQUESTS, toRefundRequestView } from '@/lib/refunds/refundRequests'
import {
  allowanceBreakdown, mediaSummary, usageRow, refundSummary, refundRequestRow, REFUND_REQUEST_STATES,
  type AllowanceBreakdown, type MediaSummary, type UsageRow, type RefundSummary, type RefundRequestRow, type RefundRequestState,
} from '@/lib/admin/event360ServicesModel'

export const E360_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/
export const USAGE_PAGE = 20
/** Rows sharing ONE instant (a batch written in one transaction) that a cursor may step over. Bounds every read. */
export const USAGE_MAX_SKIP = 500
export const REFUND_PAGE = 10
const GALLERY_CAP = 200

type Rec = Record<string, unknown>
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const isoOf = (v: unknown): string | null =>
  v instanceof Timestamp ? v.toDate().toISOString() : typeof (v as { toDate?: unknown })?.toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null

/** The live event's owner and draft id — the only identity every other read is scoped by. */
export async function eventIdentity(slug: string): Promise<{ slug: string; owner: string; draftId: string | null } | null> {
  if (!E360_ID_RE.test(slug)) return null
  const snap = await adminDb.collection('events').doc(slug).get()
  if (!snap.exists) return null
  const ev = snap.data() as Rec
  const owner = str(ev.uid)
  if (!owner) return null
  const draftId = str(ev.draftId)
  return { slug, owner, draftId: draftId && E360_ID_RE.test(draftId) ? draftId : null }
}

/** The event's ledger, or null when absent or owned by another organizer. One point read. */
async function ownedLedger(draftId: string, owner: string): Promise<ServiceLedgerDoc | null> {
  const s = await adminDb.collection(EVENT_SERVICE_ALLOWANCES).doc(draftId).get()
  if (!s.exists) return null
  const l = s.data() as ServiceLedgerDoc
  return l.organizerUid === owner ? l : null
}

// ─── Allowance usage history ──────────────────────────────────────────────────────────────────

export interface UsagePage { rows: UsageRow[]; nextCursor: string | null; note: string }

/**
 * Cursor = `<seconds>.<nanoseconds>:<skip>` — the createdAt of the last row shown and how many rows at that exact
 * instant were already shown. It never carries a unit key (unit keys embed registration ids).
 */
export function parseUsageCursor(c: string | null | undefined): { ts: Timestamp; skip: number } | null {
  const m = typeof c === 'string' ? /^(\d{1,12})\.(\d{1,9}):(\d{1,3})$/.exec(c) : null
  if (!m) return null
  const skip = Number(m[3])
  if (skip < 1 || skip > USAGE_MAX_SKIP) return null
  return { ts: new Timestamp(Number(m[1]), Number(m[2])), skip }
}

export async function readUsagePage(draftId: string, cursor: string | null): Promise<UsagePage> {
  const at = parseUsageCursor(cursor)
  let q = adminDb.collection(EVENT_SERVICE_ALLOWANCES).doc(draftId).collection(ALLOWANCE_USAGE_SUBCOLLECTION).orderBy('createdAt', 'desc')
  if (at) q = q.startAt(at.ts)
  const skip = at?.skip ?? 0
  const snap = await q.limit(USAGE_PAGE + skip + 1).get()
  const docs = snap.docs.slice(skip, skip + USAGE_PAGE)
  const page = at ? `${at.ts.seconds}.${at.ts.nanoseconds}` : 'p0'
  const rows = docs.map((d, i) => usageRow(i, page, d.data() as Rec, isoOf((d.data() as Rec).createdAt)))
  let nextCursor: string | null = null
  if (snap.docs.length > skip + USAGE_PAGE && docs.length) {
    const last = (docs[docs.length - 1].data() as Rec).createdAt
    if (last instanceof Timestamp) {
      // How many shown rows share the last row's instant: the next page starts AT that instant and skips them.
      const same = docs.filter(d => { const t = (d.data() as Rec).createdAt; return t instanceof Timestamp && t.isEqual(last) }).length
      const carried = at && at.ts.isEqual(last) ? skip : 0
      const shownAtInstant = same + carried
      // More rows at one instant than a cursor may skip: stop rather than loop (the note says the list ends here).
      if (shownAtInstant <= USAGE_MAX_SKIP) nextCursor = `${last.seconds}.${last.nanoseconds}:${shownAtInstant}`
    }
  }
  return { rows, nextCursor, note: 'Newest first. Each row is one use of a prepaid unit; rows recorded without a time are not listed.' }
}

// ─── One event's services ─────────────────────────────────────────────────────────────────────

export interface Event360Services {
  detail:     EventWalletDetail
  allowances: Record<'whatsapp' | 'certificates' | 'media' | 'print_badges', AllowanceBreakdown>
  media:      { ok: true; summary: MediaSummary } | { ok: false; reason: string }
  usage:      { ok: true; page: UsagePage } | { ok: false; reason: string }
}

export async function readEvent360Services(slug: string): Promise<Event360Services | null> {
  const id = await eventIdentity(slug)
  if (!id) return null
  const detail = await getEventWalletDetail({ slug })
  if (!detail || detail.slug !== slug || detail.organizerUid !== id.owner) return null
  const draftId = detail.draftId
  const [ledger, galleries, usage] = await Promise.all([
    ownedLedger(draftId, id.owner).catch(() => undefined),
    listGalleries(id.owner, draftId).then(g => ({ ok: true as const, docs: g })).catch(() => ({ ok: false as const })),
    readUsagePage(draftId, null).then(page => ({ ok: true as const, page })).catch(() => ({ ok: false as const, reason: 'The usage history could not be read.' })),
  ])
  const figures = detail.event.figures
  const lineOf = (k: 'whatsapp' | 'certificates' | 'media' | 'print_badges') => {
    const l = ledger?.[k]
    if (!l) return null
    return { purchased: l.purchased ?? 0, consumed: k === 'media' ? null : l.consumed ?? 0, carriedIn: l.carriedIn ?? 0, carriedOut: l.carriedOut ?? 0, refunded: l.refunded ?? 0 }
  }
  return {
    detail,
    allowances: {
      whatsapp:     allowanceBreakdown(figures?.whatsapp, lineOf('whatsapp')),
      certificates: allowanceBreakdown(figures?.certificates, lineOf('certificates')),
      media:        allowanceBreakdown(figures?.media, lineOf('media')),
      // Badges are not a requestable service, so the event Wallet has no figures for them: raw ledger only.
      print_badges: allowanceBreakdown(null, lineOf('print_badges')),
    },
    media: galleries.ok ? { ok: true, summary: mediaSummary(galleries.docs as unknown as Rec[], GALLERY_CAP) } : { ok: false, reason: 'The event’s galleries could not be read.' },
    usage: ledger === null ? { ok: true, page: { rows: [], nextCursor: null, note: 'This event has no prepaid service ledger, so no unit has been used.' } } : usage,
  }
}

// ─── Refunds (attendee refund requests + failed / held refunds) for one event ─────────────────

export interface Event360Refunds {
  summary:   RefundSummary
  byStatus:  Partial<Record<RefundRequestState, number | null>>
  requests:  RefundRequestRow[]
  nextCursor: string | null
}

const countOf = (q: FirebaseFirestore.Query) => q.count().get().then(s => s.data().count, () => null)

export async function readEvent360Refunds(slug: string, cursor: string | null): Promise<Event360Refunds> {
  const base = adminDb.collection(REFUND_REQUESTS).where('eventSlug', '==', slug)
  const failures = adminDb.collection('failedRefunds').where('eventSlug', '==', slug)
  let page = base.orderBy('createdAtMs', 'desc')
  if (cursor && E360_ID_RE.test(cursor)) {
    const c = await adminDb.collection(REFUND_REQUESTS).doc(cursor).get()
    // A cursor from another event is ignored (the first page is served), never followed.
    if (c.exists && (c.data() as Rec).eventSlug === slug) page = page.startAfter(c)
  }
  const [counts, open, review, closed, snap] = await Promise.all([
    Promise.all(REFUND_REQUEST_STATES.map(s => countOf(base.where('status', '==', s)))),
    countOf(failures.where('status', 'in', ['open', 'pending'])),
    countOf(failures.where('status', '==', 'review')),
    countOf(failures.where('status', 'in', ['retried', 'resolved', 'ignored'])),
    page.limit(REFUND_PAGE + 1).get(),
  ])
  const byStatus = Object.fromEntries(REFUND_REQUEST_STATES.map((s, i) => [s, counts[i]])) as Event360Refunds['byStatus']
  const docs = snap.docs.slice(0, REFUND_PAGE)
  return {
    summary: refundSummary(byStatus, { open, review, closed }),
    byStatus,
    requests: docs.map(d => refundRequestRow(toRefundRequestView(d.id, d.data()))),
    nextCursor: snap.size > REFUND_PAGE && docs.length ? docs[docs.length - 1].id : null,
  }
}
