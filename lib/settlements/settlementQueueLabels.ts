// P2.1C · Settlement Queue — status / hold vocabulary and labels. Dependency-free so the browser can import it
// (the rules module uses node:crypto for the cursor hash and is server-only).

export type QueueStatus =
  | 'pending'            // waiting out the hold period
  | 'past_hold_period'   // pending and past the hold period — the next release run decides (approval / integrity checks)
  | 'held'               // releaseStatus 'held' (refund review, reversal pending, manual refund, approval, integrity, cancellation)
  | 'dispute_hold'       // pending, blocked by an open payment dispute (F-09: the row stays 'pending')
  | 'released'
  | 'refunded'           // the ledger row was reversed by a full refund — nothing is payable
  | 'dispute_lost'       // the ledger row was reversed by a lost dispute
  | 'unknown'            // a ledger / release state this queue does not recognise (named, never guessed)

export type HoldKind = 'refund_review' | 'refund_reversal_pending' | 'manual_refund' | 'approval' | 'integrity' | 'cancellation' | 'dispute' | 'unclassified'

// ─── the "Release state" filter ───────────────────────────────────────────────────────────────────────────────────
// It filters the ledger row's STORED platformTransactions.releaseStatus — nothing else. The table's Status column shows
// the DERIVED status (Past hold period, Dispute hold, Refunded, Reversed — dispute lost …), which this filter does not
// select: e.g. a refunded row still has the release state it had (pending / held / released). One definition, so the
// label, the selected value and the API parameter cannot drift apart.

/** The filter's name, as shown on the page. */
export const RELEASE_STATE_FILTER_LABEL = 'Release state'
/** The query parameter the page sends and the API reads (comma-separated values below). */
export const RELEASE_STATE_PARAM = 'releaseState'
/** Every stored release state, in canonical order; `value` is exactly the stored releaseStatus. */
export const RELEASE_STATE_OPTIONS = [
  { value: 'pending', label: 'Pending release' },
  { value: 'held', label: 'Release held' },
  { value: 'released', label: 'Released' },
] as const
export type ReleaseStateValue = (typeof RELEASE_STATE_OPTIONS)[number]['value']
/** What the filter does and does not cover — shown under the filter. */
export const RELEASE_STATE_FILTER_HINT =
  'Filters the stored release state. Past hold period and Dispute hold rows are Pending release; Refunded and dispute-lost rows keep the release state they had — the Status column shows them.'

/**
 * PURE — the `releaseState` parameter for a selection: null when every state is selected (no filter is sent), else the
 * selected values in canonical order. An EMPTY selection matches nothing — the page refuses to apply it (returns null
 * here only so a caller cannot send an empty value, which the server would read as "every state").
 */
export function releaseStateParamValue(selected: readonly string[]): string | null {
  const vals = RELEASE_STATE_OPTIONS.map(o => o.value).filter(v => selected.includes(v))
  return vals.length === 0 || vals.length === RELEASE_STATE_OPTIONS.length ? null : vals.join(',')
}

export const STATUS_LABEL: Record<QueueStatus, string> = {
  pending: 'Pending', past_hold_period: 'Past hold period', held: 'Held', dispute_hold: 'Dispute hold', released: 'Released',
  refunded: 'Refunded', dispute_lost: 'Reversed — dispute lost', unknown: 'Unrecognised state',
}

export const HOLD_LABEL: Record<HoldKind, string> = {
  refund_review: 'Refund under review', refund_reversal_pending: 'Refund reversal pending', manual_refund: 'Manual refund',
  approval: 'Awaiting organizer approval', integrity: 'Integrity review', cancellation: 'Cancellation liability',
  dispute: 'Payment dispute', unclassified: 'Held — reason not recorded',
}
