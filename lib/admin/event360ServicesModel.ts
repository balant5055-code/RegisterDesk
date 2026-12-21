// RD-E360-P2 · Event 360 Operations + Business — the PURE half (no Firestore, no I/O).
//
// Everything a Super Admin sees in the Operations and Business service sections is computed here from
// figures the existing services already produce, so the arithmetic is unit-testable and cannot drift:
//
//   • allowances    — the event Wallet's own figures (getAdminServiceFigures, via getEventWalletDetail),
//                      else the raw ledger counters. Never invented: no ledger ⇒ 'none', unreadable ⇒ null.
//   • WhatsApp       — allowance consumption (ledger) set beside message delivery (emailLogs aggregates).
//                      They measure different things and are shown apart, with the difference explained.
//   • refunds        — attendee refund requests by status, and failed / held refunds, for THIS event only.
//   • media          — photo COUNTS and stored BYTES are separate fields and stay separate.
//   • history        — allowance usage rows WITHOUT their unit keys (which embed registration ids).
//
// Nothing here grants, deducts, refunds or writes anything.

// ─── Allowances ───────────────────────────────────────────────────────────────────────────────

export type AllowanceService = 'whatsapp' | 'certificates' | 'media' | 'print_badges'

/** The ledger counters of one service line (eventServiceAllowances/{draftId}.<service>). */
export interface LedgerLineCounts {
  purchased: number; consumed: number | null; carriedIn: number; carriedOut: number; refunded: number
}

/** The organizer Wallet's figures for one service (getAdminServiceFigures). */
export interface WalletFigures {
  purchased: number; used: number | null; remaining: number | null
  carriedIn: number; carriedOut: number; refunded: number
  refundableUnits: number; paidPaise: number; problem: string | null
}

export interface AllowanceBreakdown {
  /** 'figures' = the organizer Wallet's own numbers; 'ledger' = raw ledger counters; 'none' = no ledger line. */
  source:     'figures' | 'ledger' | 'none'
  purchased:  number
  carriedIn:  number
  carriedOut: number
  /** null = this service's use is not a ledger counter (photos) or could not be measured. */
  consumed:   number | null
  refunded:   number
  /** purchased + carriedIn − consumed − carriedOut − refunded (never below 0). null when consumed is unknown. */
  available:  number | null
  /** Unused units of this event's OWN purchase — the only refundable / carryable units. null without figures. */
  refundable: number | null
  /** What this event paid for the service's units. null without figures. */
  paidPaise:  number | null
  /** The event Wallet's data-problem text, when it reported one. */
  problem:    string | null
  /** True when every unit is accounted for: purchased + carriedIn = consumed + available + carriedOut + refunded. */
  balanced:   boolean | null
}

const nn = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0)

/** purchased + carriedIn − consumed − carriedOut − refunded, floored at 0 — the ledger's availableUnits. */
export function availableOf(l: LedgerLineCounts): number | null {
  if (l.consumed === null) return null
  return Math.max(0, l.purchased + l.carriedIn - l.consumed - l.carriedOut - l.refunded)
}

/**
 * One service's allowance breakdown. Prefers the event Wallet's figures (the same numbers the organizer and
 * Wallet Management see); falls back to the raw ledger line; reports 'none' when the event has no line.
 */
export function allowanceBreakdown(figures: WalletFigures | null | undefined, ledger: LedgerLineCounts | null | undefined): AllowanceBreakdown {
  if (figures) {
    const consumed = figures.used === null ? null : nn(figures.used)
    const available = figures.remaining === null ? null : nn(figures.remaining)
    return {
      source: 'figures', purchased: nn(figures.purchased), carriedIn: nn(figures.carriedIn), carriedOut: nn(figures.carriedOut),
      consumed, refunded: nn(figures.refunded), available,
      refundable: nn(figures.refundableUnits), paidPaise: nn(figures.paidPaise), problem: figures.problem ?? null,
      balanced: balance(nn(figures.purchased), nn(figures.carriedIn), consumed, available, nn(figures.carriedOut), nn(figures.refunded)),
    }
  }
  if (!ledger) {
    return { source: 'none', purchased: 0, carriedIn: 0, carriedOut: 0, consumed: 0, refunded: 0, available: 0, refundable: null, paidPaise: null, problem: null, balanced: true }
  }
  const l: LedgerLineCounts = {
    purchased: nn(ledger.purchased), consumed: ledger.consumed === null ? null : nn(ledger.consumed),
    carriedIn: nn(ledger.carriedIn), carriedOut: nn(ledger.carriedOut), refunded: nn(ledger.refunded),
  }
  const available = availableOf(l)
  return {
    source: 'ledger', ...l, available, refundable: null, paidPaise: null, problem: null,
    balanced: balance(l.purchased, l.carriedIn, l.consumed, available, l.carriedOut, l.refunded),
  }
}

function balance(purchased: number, carriedIn: number, consumed: number | null, available: number | null, carriedOut: number, refunded: number): boolean | null {
  if (consumed === null || available === null) return null
  return purchased + carriedIn === consumed + available + carriedOut + refunded
}

/** Share of the units this event had that are used, 0–100. null when it had none or use is unknown. */
export function usedPercent(b: AllowanceBreakdown): number | null {
  const had = b.purchased + b.carriedIn - b.carriedOut - b.refunded
  if (b.consumed === null || had <= 0) return null
  return Math.min(100, Math.round((b.consumed / had) * 100))
}

// ─── WhatsApp: allowance consumption vs message delivery ─────────────────────────────────────

/** One channel's delivery counts (lib/analytics/communicationsSources ChannelCounts). */
export interface DeliveryCounts {
  sent: number | null; delivered: number | null; failed: number | null
  unknown: number | null; queued: number | null; skipped: number | null
}

export interface WhatsAppReconciliation {
  /** Allowance units this event's ledger records as used. */
  unitsConsumed:  number | null
  /** WhatsApp messages the platform attempted for this event (delivered + rejected + timed out + dispatched). */
  attempted:      number | null
  delivered:      number | null
  failed:         number | null
  unknown:        number | null
  queued:         number | null
  skipped:        number | null
  /** attempted − unitsConsumed. Positive: more messages than allowance units; negative: units used beyond attempts. */
  difference:     number | null
  /** Delivered share of attempted, 0–100. */
  deliveryRate:   number | null
  explanation:    string
}

export function whatsappReconciliation(unitsConsumed: number | null, wa: DeliveryCounts | null | undefined): WhatsAppReconciliation {
  const c = wa ?? { sent: null, delivered: null, failed: null, unknown: null, queued: null, skipped: null }
  const difference = unitsConsumed === null || c.sent === null ? null : c.sent - unitsConsumed
  const deliveryRate = c.sent && c.delivered !== null ? Math.round((c.delivered / c.sent) * 100) : null
  let explanation: string
  if (!wa) explanation = 'Message delivery counts could not be read, so they cannot be compared with allowance use.'
  else if (unitsConsumed === null) explanation = 'This event has no WhatsApp allowance line, so every message it sent was funded another way (communication balance) or not at all.'
  else if (difference === 0) explanation = 'Every attempted message used exactly one allowance unit.'
  else if (difference !== null && difference > 0) explanation = `${difference.toLocaleString('en-IN')} more message(s) were attempted than allowance units used — those were not funded from this event\u2019s allowance; messages billed to the communication balance are listed separately.`
  else if (difference !== null) explanation = `${Math.abs(difference).toLocaleString('en-IN')} more allowance unit(s) were used than messages appear in this event\u2019s message log — the two are recorded separately, so this gap needs checking against the message log.`
  else explanation = 'Allowance use and message delivery are measured separately.'
  return {
    unitsConsumed, attempted: c.sent, delivered: c.delivered, failed: c.failed, unknown: c.unknown,
    queued: c.queued, skipped: c.skipped, difference, deliveryRate, explanation,
  }
}

// ─── Refunds ──────────────────────────────────────────────────────────────────────────────────

export const REFUND_REQUEST_STATES = ['pending_review', 'approved', 'processing', 'processed', 'rejected', 'failed'] as const
export type RefundRequestState = typeof REFUND_REQUEST_STATES[number]

export interface RefundSummary {
  /** Every refund request raised for this event. */
  requests:  number | null
  /** Awaiting a decision, approved, or with the gateway: pending_review + approved + processing. */
  pending:   number | null
  completed: number | null
  failed:    number | null
  rejected:  number | null
  /** Failed / held refund records (failedRefunds) still open or awaiting review for this event. */
  openFailures:   number | null
  closedFailures: number | null
}

const sumOrNull = (...v: (number | null | undefined)[]): number | null =>
  v.some(x => x === null || x === undefined) ? null : (v as number[]).reduce((a, b) => a + b, 0)

export function refundSummary(
  byStatus: Partial<Record<RefundRequestState, number | null>>,
  failures: { open: number | null; review: number | null; closed: number | null },
): RefundSummary {
  const s = (k: RefundRequestState) => byStatus[k] ?? null
  return {
    requests:  sumOrNull(...REFUND_REQUEST_STATES.map(s)),
    pending:   sumOrNull(s('pending_review'), s('approved'), s('processing')),
    completed: s('processed'),
    failed:    s('failed'),
    rejected:  s('rejected'),
    openFailures:   sumOrNull(failures.open, failures.review),
    closedFailures: failures.closed,
  }
}

/** A refund request as Event 360 shows it — no attendee name, email, payment or order id. */
export interface RefundRequestRow {
  requestId: string; registrationId: string; status: string; refundType: 'full' | 'partial'
  requestedPaise: number; approvedPaise: number | null
  createdAt: string | null; completedAt: string | null; failedAt: string | null; failureReason: string | null
}

export function refundRequestRow(v: {
  requestId: string; registrationId: string; status: string; refundType: 'full' | 'partial'
  requestedPaise: number; approvedPaise: number | null
  createdAt: string | null; completedAt: string | null; failedAt: string | null; failureReason: string | null
}): RefundRequestRow {
  // Explicit projection: anything not named here (attendeeName, attendeeEmail, paymentId, orderId,
  // reason text, reviewer ids, history) never leaves the server.
  return {
    requestId: v.requestId, registrationId: v.registrationId, status: v.status, refundType: v.refundType,
    requestedPaise: v.requestedPaise, approvedPaise: v.approvedPaise,
    createdAt: v.createdAt, completedAt: v.completedAt, failedAt: v.failedAt, failureReason: v.failureReason,
  }
}

// ─── Media ────────────────────────────────────────────────────────────────────────────────────

export interface GalleryRow {
  galleryId: string; name: string
  /** Photos in the gallery (denormalised assetCount). A COUNT — never a size. */
  photos:    number
  albums:    number
  /** Bytes stored for the gallery's photos (denormalised bytesStored). A SIZE — never a count. */
  bytesStored: number
}

export interface MediaSummary {
  galleries: GalleryRow[]
  totals:    { galleries: number; albums: number; photos: number; bytesStored: number }
  truncated: boolean
}

export function mediaSummary(docs: Array<Record<string, unknown>>, cap: number): MediaSummary {
  const galleries = docs.map(g => ({
    galleryId: String(g.galleryId ?? ''), name: typeof g.name === 'string' && g.name ? g.name : 'Untitled gallery',
    photos: nn(g.assetCount), albums: nn(g.albumCount), bytesStored: nn(g.bytesStored),
  }))
  return {
    galleries,
    totals: {
      galleries: galleries.length,
      albums: galleries.reduce((a, g) => a + g.albums, 0),
      photos: galleries.reduce((a, g) => a + g.photos, 0),
      bytesStored: galleries.reduce((a, g) => a + g.bytesStored, 0),
    },
    truncated: docs.length >= cap,
  }
}

/** Bytes → a short human size (1024-based). */
export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes, i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${i === 0 ? v : v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`
}

// ─── Allowance usage history ──────────────────────────────────────────────────────────────────

export interface UsageRow {
  /** A stable row id that does NOT reveal the unit key (which embeds registration ids). */
  rowId:     string
  service:   AllowanceService | 'other'
  quantity:  number
  source:    string | null
  createdAt: string | null
}

const KNOWN: readonly string[] = ['whatsapp', 'certificates', 'media', 'print_badges']

export function usageRow(index: number, page: string, d: Record<string, unknown>, createdAt: string | null): UsageRow {
  const service = typeof d.service === 'string' && KNOWN.includes(d.service) ? d.service as AllowanceService : 'other'
  return {
    rowId: `${page}-${index}`, service, quantity: nn(d.quantity) || 1,
    source: typeof d.source === 'string' && d.source ? d.source.slice(0, 80) : null, createdAt,
  }
}

// ─── Paging (client-side, over an already-bounded list) ───────────────────────────────────────

export function pageOf<T>(rows: readonly T[], page: number, size: number): { rows: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(rows.length / size))
  const p = Math.min(Math.max(1, Math.trunc(page) || 1), pages)
  return { rows: rows.slice((p - 1) * size, p * size), page: p, pages }
}

