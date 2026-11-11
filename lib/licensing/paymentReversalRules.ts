// OP-A3 · LIC-1 — what a FINANCIALLY REVERSED licence-family payment does to the entitlement it bought. PURE (no I/O).
//
// A licence / capacity / add-on payment can be reversed OUTSIDE RegisterDesk: refunded from the Razorpay dashboard,
// or charged back by the payer's bank (a dispute). The reversal is recorded per ORDER (licencePaymentReversal.ts) on
// the order itself, on the event's service ledger and — for a seat-bearing order — on the event's licence. While an
// entry is ACTIVE:
//   • a seat-bearing order (the activation, a capacity change, an add-on that carries capacity) blocks NEW
//     registrations through licenceRegistrationBlock, like a suspended licence. Seats already sold are never touched
//     and capacity is never lowered (so it can never fall below the seats sold);
//   • the order's OWN prepaid service units are held (unavailable to new consumption: WhatsApp, certificates,
//     photos); units already consumed stay consumed; nothing is retired, refunded or re-credited automatically;
// and while an entry is active OR awaiting review, wallet service refunds / carry-forwards for the event are refused
// (the money already left once — refunding units again would return it twice).
//
// ═══ EVIDENCE → STATE (recomputed from ALL evidence each time, so arrival order never matters) ═══════════
//   dispute LOST, or PROCESSED refunds ≥ the amount charged ........... reversed   — active
//   dispute OPEN (created / under review / action required / closed
//     without a known outcome) ........................................ disputed   — active
//   PROCESSED refunds > 0 but < the amount charged .................... partial    — NOT active; Super Admin REVIEW
//                                                                         (which entitlement the partial refund
//                                                                         covers cannot be determined reliably)
//   dispute WON (or no evidence) and nothing refunded ................. cleared    — nothing held
// Only PROCESSED refunds count — a created / pending refund is a request, never a confirmed refund. Dispute evidence
// and refund evidence are independent: a WON dispute never clears refunded money (a fully refunded order stays
// reversed), and a LOST dispute is never undone by a later event.
//
// ═══ SUPER ADMIN REVIEW (audited, licencePaymentReversal.reviewLicencePaymentReversal) ═══════════════════
//   restore_entitlement — the entitlement stays usable despite the evidence SEEN at decision time (e.g. the organizer
//                         paid the refunded amount again off-platform). Newer, WORSE evidence (more refunded, a dispute
//                         opened / lost) re-activates automatically: a decision never covers what it did not see.
//   keep_reversal       — the reversal is confirmed; a PARTIAL refund is escalated to a full hold (reversed).
// A dispute resolution or a decision on ONE order never touches another order's entry.

import type { ServiceKind } from './serviceAllowances'

export type PaymentReversalState = 'reversed' | 'disputed' | 'partial' | 'cleared'
export type ReversalProtection = 'protected' | 'partial' | 'unprotected' | 'pending_publish' | 'not_applicable'
export interface ReversalSafeguard { by: string; reason: string; requestId: string; atMs: number; refundedPaise: number; dispute: DisputeEvidence; problemCount?: number }

/** The protection a mapping gives a seat-bearing order (pure). */
export function protectionFor(seatBearing: boolean, state: ReversalMapping['state']): ReversalProtection {
  if (!seatBearing || state === 'none') return 'not_applicable'
  if (state === 'unresolved') return 'unprotected'
  if (state === 'unpublished') return 'pending_publish'
  if (state === 'incomplete') return 'partial'
  return 'protected'
}
export type DisputeEvidence = 'open' | 'won' | 'lost' | null
export type ReversalReviewDecision = 'restore_entitlement' | 'keep_reversal'

export interface ReversalReview {
  decision: ReversalReviewDecision
  by: string
  reason: string
  requestId: string
  atMs: number
  /** The evidence the decision saw (a restore covers exactly this much). */
  refundedPaise: number
  dispute: DisputeEvidence
  /** How many evidence problems the decision saw (a NEW problem re-opens the review). */
  problemCount?: number
}

/**
 * LIC-1 hardening — which event(s) a seat-bearing order's seats belong to, from AUTHORITATIVE links only (the licence
 * that names the order, the event slug publish wrote onto the order, a capacity order's event, the live events published
 * from the order's draft — each owned by the order's organizer). Never chosen arbitrarily:
 *   single     — exactly one event; its licence carries the entry
 *   ambiguous  — several events; EVERY candidate's licence carries the entry (fail-closed: all blocked) until a
 *                Super Admin resolves the mapping to one of them
 *   unresolved — a seat-bearing order whose event cannot be identified at all: nothing can be protected — stated
 *                explicitly, reviewed, alerted (never treated as protected)
 *   resolved   — a Super Admin chose `resolvedTo` among the candidates; only it carries the entry from then on
 *   none       — not seat-bearing (no seats to protect)
 */
export interface ReversalMapping {
  /** + LIC-1 final review: 'incomplete' — discovery hit its bound (more candidates may exist): every DISCOVERED candidate
   *  is protected, the list is never presented as complete, and resolve_mapping is refused; 'unpublished' — the order's
   *  draft has no live event yet (publish carries the entry onto the licence it creates). */
  state: 'none' | 'single' | 'ambiguous' | 'unresolved' | 'resolved' | 'incomplete' | 'unpublished'
  candidates: string[]
  /** Candidates whose licence document did not exist: blocked through a marked stub licence (reversalBlockStub). */
  stubbed: string[]
  resolvedTo: string | null
  resolvedBy: string | null
  resolvedAtMs: number | null
}

export interface PaymentReversalEntry {
  orderId: string
  paymentId: string
  purpose: string
  organizerUid: string
  /** Seat-bearing ⇒ an active reversal blocks new registrations. */
  seatBearing: boolean
  chargedPaise: number | null
  /** PROCESSED refunds of THIS payment recorded at the gateway (monotonic). */
  refundedPaise: number
  /** The aggregate of `disputes` (aggregateDisputes). */
  dispute: DisputeEvidence
  /** Per-dispute evidence (each dispute's own lifecycle; one dispute never decides another). */
  disputes: Record<string, DisputeEvidence>
  refundIds: string[]
  disputeIds: string[]
  /** Units of the order's OWN service lines (held while active). */
  units: Partial<Record<ServiceKind, number>>
  /** Where the entry is mirrored (resolved once, server-side, from records the order owns): the licence (seat
   *  block) and the service ledger (unit hold). Null = not mirrored there (e.g. not yet published / no ledger). */
  licenceEventId: string | null
  ledgerDraftId: string | null
  /** LIC-1 hardening — the event mapping of a seat-bearing order (see ReversalMapping). */
  mapping: ReversalMapping
  /** LIC-1 hardening — contradictions / gaps found in the evidence (any NEW one re-opens the review). */
  problems: string[]
  /**
   * LIC-1 final review — what the seat block actually covers, stated explicitly (never inferred as "protected"):
   *   protected       — every candidate event's licence carries the entry (single / ambiguous / resolved)
   *   partial         — discovery was INCOMPLETE: every discovered candidate is blocked, more may exist
   *   unprotected     — a published / live seat-bearing order whose event cannot be identified: NOTHING blocks its seats
   *   pending_publish — the order's draft is not published yet: no seat exists; publish carries the entry
   *   not_applicable  — not seat-bearing (units only)
   */
  protection: ReversalProtection
  /** LIC-1 final review — a Super Admin's record of the OPERATIONAL safeguard for an unprotected reversal. Never makes
   *  it protected; it only records who took responsibility, how, and for which evidence. */
  safeguard: ReversalSafeguard | null
  state: PaymentReversalState
  /** The latest Super Admin decision (history keeps every one). */
  review: ReversalReview | null
  /** Open for a Super Admin while the state needs a decision (partial / active and not yet confirmed). */
  reviewOpen: boolean
  /** Evidence keys already applied (idempotency). Bounded. */
  seen: string[]
  /** Append-only (bounded) evidence and decision history. */
  history: Array<{ atMs: number; kind: string; detail: string }>
  firstSeenAtMs: number
  updatedAtMs: number
}

export const REVERSAL_SEEN_MAX = 60
export const REVERSAL_HISTORY_MAX = 60

const disputeRank = (d: DisputeEvidence) => (d === 'lost' ? 3 : d === 'open' ? 2 : d === 'won' ? 1 : 0)

/** The state the evidence alone implies (before any Super Admin decision). */
export function evidenceState(e: { refundedPaise: number; chargedPaise: number | null; dispute: DisputeEvidence }): PaymentReversalState {
  if (e.dispute === 'lost') return 'reversed'
  if (e.chargedPaise !== null && e.chargedPaise > 0 && e.refundedPaise >= e.chargedPaise) return 'reversed'
  if (e.dispute === 'open') return 'disputed'
  if (e.refundedPaise > 0) return 'partial'
  return 'cleared'
}

/** A restore covers the evidence it saw; MORE refunded money or a WORSE dispute re-activates. */
export function reviewCovers(r: ReversalReview | null | undefined, e: { refundedPaise: number; dispute: DisputeEvidence }): boolean {
  if (!r) return false
  return e.refundedPaise <= r.refundedPaise && disputeRank(e.dispute) <= disputeRank(r.dispute)
}

/** The effective state: the evidence, adjusted by a Super Admin decision that still covers it. */
export function effectiveState(e: Pick<PaymentReversalEntry, 'refundedPaise' | 'chargedPaise' | 'dispute' | 'review'>): PaymentReversalState {
  const s = evidenceState(e)
  if (s === 'cleared') return 'cleared'
  const r = e.review
  if (r?.decision === 'restore_entitlement' && reviewCovers(r, e)) return 'cleared'
  if (r?.decision === 'keep_reversal' && s === 'partial') return 'reversed'
  return s
}

export const isActiveReversal = (s: PaymentReversalState): boolean => s === 'reversed' || s === 'disputed'

/** Whether the entry needs (another) Super Admin decision. */
export function reviewOpenFor(e: Pick<PaymentReversalEntry, 'refundedPaise' | 'chargedPaise' | 'dispute' | 'review'> & Partial<Pick<PaymentReversalEntry, 'mapping' | 'problems'>>): boolean {
  const s = evidenceState(e)
  if (s === 'cleared') return false
  const r = e.review
  // an ambiguous / incomplete event mapping always needs a decision while the evidence stands; an UNRESOLVED one until a
  // Super Admin records the operational safeguard for exactly this evidence (it stays explicitly unprotected)
  if (e.mapping && (e.mapping.state === 'ambiguous' || e.mapping.state === 'incomplete')) return true
  if (e.mapping?.state === 'unresolved') {
    // decided ONLY by a recorded operational safeguard that saw this evidence and every problem (or by resolve_mapping)
    const sg = (e as { safeguard?: ReversalSafeguard | null }).safeguard
    if (!sg || e.refundedPaise > sg.refundedPaise || disputeRank(e.dispute) > disputeRank(sg.dispute)) return true
    return (e.problems?.length ?? 0) > (sg.problemCount ?? 0)
  }
  // a problem the last decision did not see
  if ((e.problems?.length ?? 0) > (r?.problemCount ?? 0)) return true
  if (!r) return true                                    // never decided
  if (r.decision === 'restore_entitlement') return !reviewCovers(r, e)   // newer evidence than the restore saw
  return false                                          // keep_reversal: the hold is confirmed
}

/**
 * Maps a Razorpay dispute action onto the evidence kept here. 'closed' with no known outcome stays OPEN (never cleared).
 * A 'won' whose payload carries ANY evidence problem (e.g. its entity status disagrees with the event) is not trusted to
 * RELEASE a hold: it stays open (a loss, the conservative outcome, is always taken).
 */
export function disputeEvidenceFor(action: string, entityStatus: string | null, problems: readonly string[] = []): DisputeEvidence {
  if (action === 'open') return 'open'
  if (action === 'won') return problems.length ? 'open' : 'won'
  if (action === 'lost') return 'lost'
  if (action === 'closed') return entityStatus === 'lost' ? 'lost' : entityStatus === 'won' && !problems.length ? 'won' : 'open'
  return null
}

/**
 * ONE dispute's evidence, out-of-order safe: won and lost are TERMINAL (a late / redelivered "created" never re-opens
 * a decided dispute — that would re-activate a hold on stale evidence), won → lost is allowed (the worse outcome
 * stands), and lost is final.
 */
export function nextDisputeEvidence(prev: DisputeEvidence, incoming: DisputeEvidence): DisputeEvidence {
  if (incoming === null) return prev
  if (prev === 'lost' || incoming === 'lost') return 'lost'
  if (prev === 'won') return 'won'
  return incoming
}

/** The order's dispute evidence across ALL its disputes: any lost ⇒ lost; else any open ⇒ open; else won (or none). */
export function aggregateDisputes(byId: Record<string, DisputeEvidence> | undefined): DisputeEvidence {
  const v = Object.values(byId ?? {})
  if (v.includes('lost')) return 'lost'
  if (v.includes('open')) return 'open'
  if (v.includes('won')) return 'won'
  return null
}

function entries(doc: unknown): PaymentReversalEntry[] {
  const m = (doc as { paymentReversals?: unknown } | null | undefined)?.paymentReversals
  if (!m || typeof m !== 'object' || Array.isArray(m)) return []
  return Object.values(m as Record<string, unknown>).filter((x): x is PaymentReversalEntry => !!x && typeof x === 'object')
}

/** The licence block an active seat-bearing reversal imposes (null = none). Read by licenceRegistrationBlock. */
export function reversalRegistrationBlock(licence: unknown): 'payment_reversed' | 'payment_disputed' | null {
  let disputed = false
  for (const e of entries(licence)) {
    if (e.seatBearing !== true) continue
    const s = effectiveState(e)
    if (s === 'reversed') return 'payment_reversed'
    if (s === 'disputed') disputed = true
  }
  return disputed ? 'payment_disputed' : null
}

/** Units of `service` held by ACTIVE reversals on the event's service ledger (0 when none). */
export function reversalHeldUnits(ledger: unknown, service: string): number {
  let n = 0
  for (const e of entries(ledger)) {
    if (!isActiveReversal(effectiveState(e))) continue
    const v = (e.units as Record<string, unknown> | undefined)?.[service]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) n += Math.floor(v)
  }
  return n
}

/** Service refunds / carry-forwards are refused while ANY entry is active or still awaiting a decision. */
export function reversalBlocksServiceRequests(doc: unknown): boolean {
  return entries(doc).some(e => isActiveReversal(effectiveState(e)) || reviewOpenFor(e))
}

/**
 * Publish: the reversal entries of the draft's SEAT-BEARING orders (as re-read in the publish transaction), keyed by
 * order id and pointed at the licence being created — `{}` when there are none (the licence is then unchanged).
 */
export function publishedPaymentReversals(orders: ReadonlyArray<Record<string, unknown> | null | undefined>, slug: string): { paymentReversals?: Record<string, PaymentReversalEntry> } {
  const out: Record<string, PaymentReversalEntry> = {}
  for (const o of orders) {
    const e = o?.paymentReversal as PaymentReversalEntry | undefined
    if (!e || typeof e !== 'object' || e.seatBearing !== true || typeof e.orderId !== 'string') continue
    out[e.orderId] = { ...e, licenceEventId: slug }
  }
  return Object.keys(out).length ? { paymentReversals: out } : {}
}

/** The units an order's own service lines added (what a reversal of it holds). */
export function orderServiceUnits(serviceItems: unknown): Partial<Record<ServiceKind, number>> {
  const out: Record<string, number> = {}
  if (!Array.isArray(serviceItems)) return out
  for (const i of serviceItems as Array<{ service?: unknown; quantity?: unknown }>) {
    if (typeof i?.service !== 'string' || typeof i.quantity !== 'number' || !Number.isInteger(i.quantity) || i.quantity <= 0) continue
    out[i.service] = (out[i.service] ?? 0) + i.quantity
  }
  return out as Partial<Record<ServiceKind, number>>
}

export interface ReversalEvidence {
  /** Idempotency key: the gateway refund id (`refund:<id>`) or the dispute delivery (`dispute:<id>:<action>`). */
  key: string
  nowMs: number
  /** The gateway-refund PROCESSED total for the payment (monotonic; never lowered). */
  refundedPaise?: number
  refundId?: string
  dispute?: DisputeEvidence
  disputeId?: string
  /** Contradictions / gaps found in THIS evidence (recorded; re-open the review). */
  problems?: readonly string[]
}

export const NO_MAPPING: ReversalMapping = { state: 'none', candidates: [], stubbed: [], resolvedTo: null, resolvedBy: null, resolvedAtMs: null }

/**
 * Merge one piece of VERIFIED evidence into an entry. Idempotent per evidence key; never lowers refunded money; a
 * lost dispute is final. Returns the next entry and whether anything changed.
 */
export function mergeReversalEvidence(
  prev: PaymentReversalEntry | null,
  identity: Pick<PaymentReversalEntry, 'orderId' | 'paymentId' | 'purpose' | 'organizerUid' | 'seatBearing' | 'chargedPaise' | 'units' | 'licenceEventId' | 'ledgerDraftId' | 'mapping'>,
  ev: ReversalEvidence,
): { next: PaymentReversalEntry; changed: boolean } {
  const base: PaymentReversalEntry = prev ?? {
    ...identity, refundedPaise: 0, dispute: null, disputes: {}, refundIds: [], disputeIds: [], state: 'cleared', review: null, reviewOpen: false,
    problems: [], protection: protectionFor(identity.seatBearing, identity.mapping?.state ?? 'none'), safeguard: null,
    seen: [], history: [], firstSeenAtMs: ev.nowMs, updatedAtMs: ev.nowMs,
  }
  if (prev && prev.seen.includes(ev.key)) return { next: prev, changed: false }
  const problems = [...new Set([...(base.problems ?? []), ...(ev.problems ?? [])])].slice(-REVERSAL_HISTORY_MAX)
  // the CURRENT mapping (the caller resolved it in this transaction; a Super Admin resolution is kept by the caller)
  const mapping = identity.mapping ?? base.mapping ?? NO_MAPPING
  const refundedPaise = Math.max(base.refundedPaise, typeof ev.refundedPaise === 'number' && ev.refundedPaise > 0 ? Math.floor(ev.refundedPaise) : 0)
  const prevDisputes = base.disputes ?? {}
  const disputes = ev.disputeId && ev.dispute !== undefined
    ? { ...prevDisputes, [ev.disputeId]: nextDisputeEvidence(prevDisputes[ev.disputeId] ?? null, ev.dispute) }
    : prevDisputes
  const dispute = aggregateDisputes(disputes)
  const refundIds = ev.refundId && !base.refundIds.includes(ev.refundId) ? [...base.refundIds, ev.refundId] : base.refundIds
  const disputeIds = ev.disputeId && !base.disputeIds.includes(ev.disputeId) ? [...base.disputeIds, ev.disputeId] : base.disputeIds
  // the mirrors resolved NOW (e.g. the event was published since the first evidence) — never forgotten once known
  const mirrors = { licenceEventId: identity.licenceEventId ?? base.licenceEventId ?? null, ledgerDraftId: identity.ledgerDraftId ?? base.ledgerDraftId ?? null }
  const draft = {
    ...base, ...mirrors, refundedPaise, dispute, disputes, refundIds, disputeIds, problems, mapping,
    protection: protectionFor(base.seatBearing, mapping.state), safeguard: base.safeguard ?? null,
  }
  const state = effectiveState(draft)
  const history = [...base.history, { atMs: ev.nowMs, kind: ev.key.split(':')[0] ?? 'evidence', detail: `${ev.key} → ${state} (refunded ${refundedPaise}/${base.chargedPaise ?? '?'}, dispute ${dispute ?? 'none'}, mapping ${mapping.state}${ev.problems?.length ? `, problems ${ev.problems.join('|')}` : ''})` }].slice(-REVERSAL_HISTORY_MAX)
  const next: PaymentReversalEntry = {
    ...draft, state, reviewOpen: reviewOpenFor(draft), seen: [...base.seen, ev.key].slice(-REVERSAL_SEEN_MAX), history, updatedAtMs: ev.nowMs,
  }
  return { next, changed: true }
}

/** Apply a Super Admin decision to an entry (the caller has authorised and audits it). */
export function applyReversalReview(e: PaymentReversalEntry, review: ReversalReview): PaymentReversalEntry {
  const draft = { ...e, review: { ...review, problemCount: e.problems?.length ?? 0 } }
  const state = effectiveState(draft)
  return {
    ...draft, state, reviewOpen: reviewOpenFor(draft), updatedAtMs: review.atMs,
    history: [...e.history, { atMs: review.atMs, kind: 'review', detail: `${review.decision} by ${review.by} (${review.requestId}) → ${state}` }].slice(-REVERSAL_HISTORY_MAX),
  }
}

/**
 * LIC-1 hardening — a Super Admin resolves an AMBIGUOUS mapping to ONE of its candidates (the caller authorises, audits
 * and removes the entry from the other candidates' licences). Refused (null) when `slug` is not a candidate or the
 * mapping is not ambiguous / already resolved to another event.
 */
export function applyMappingResolution(e: PaymentReversalEntry, a: {
  slug: string; by: string; requestId: string; atMs: number
  /** UNRESOLVED only: the caller verified `slug` is a live event of the order's organizer (no candidate list exists). */
  ownerVerifiedEvent?: boolean
}): PaymentReversalEntry | null {
  const m = e.mapping ?? NO_MAPPING
  if (m.state === 'resolved' && m.resolvedTo === a.slug) return e
  // an INCOMPLETE discovery can never be resolved (the true event may be one not yet discovered)
  const ok = (m.state === 'ambiguous' && m.candidates.includes(a.slug)) || (m.state === 'unresolved' && a.ownerVerifiedEvent === true)
  if (!ok) return null
  const mapping: ReversalMapping = { ...m, state: 'resolved', candidates: m.candidates.includes(a.slug) ? m.candidates : [...m.candidates, a.slug], resolvedTo: a.slug, resolvedBy: a.by, resolvedAtMs: a.atMs }
  const draft = { ...e, mapping, licenceEventId: a.slug, protection: protectionFor(e.seatBearing, 'resolved') }
  return {
    ...draft, reviewOpen: reviewOpenFor(draft), updatedAtMs: a.atMs,
    history: [...e.history, { atMs: a.atMs, kind: 'mapping', detail: `resolved to ${a.slug} by ${a.by} (${a.requestId}) from ${m.state}${m.candidates.length ? ` of ${m.candidates.join(',')}` : ''}` }].slice(-REVERSAL_HISTORY_MAX),
  }
}

/**
 * LIC-1 final review — a Super Admin records the OPERATIONAL safeguard for an UNRESOLVED (unprotected) reversal. It
 * closes the review for the evidence seen, but the entry stays `unprotected`: nothing pretends seats are blocked.
 * Refused (null) for any other mapping state.
 */
export function applySafeguard(e: PaymentReversalEntry, s: Omit<ReversalSafeguard, 'refundedPaise' | 'dispute' | 'problemCount'>): PaymentReversalEntry | null {
  if ((e.mapping ?? NO_MAPPING).state !== 'unresolved') return null
  const safeguard: ReversalSafeguard = { ...s, refundedPaise: e.refundedPaise, dispute: e.dispute, problemCount: e.problems?.length ?? 0 }
  const draft = { ...e, safeguard, protection: 'unprotected' as const }
  return {
    ...draft, reviewOpen: reviewOpenFor(draft), updatedAtMs: s.atMs,
    history: [...e.history, { atMs: s.atMs, kind: 'safeguard', detail: `operational safeguard recorded by ${s.by} (${s.requestId}); still unprotected` }].slice(-REVERSAL_HISTORY_MAX),
  }
}
