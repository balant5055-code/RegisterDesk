// P2.1E · Release Management — the PURE rules: parameter validation, run classification (from the run's own audit
// record), release-attempt classification, preview-row flags and the preview cursor. No Admin SDK.
//
// What a "run" is in the records that exist: the release job writes NO run document. A MANUAL run is the awaited audit
// row 'finance.release_funds' (operator, reason, the run's own report); an AUTOMATIC (hourly) run writes the audit row
// 'finance.auto_release' under a SYSTEM actor ONLY when it released or refused something; its latest health (any
// run, idle included) is operationsMetrics/release-funds.releaseHealth. Neither records when the run started, how many
// rows it selected or held, or WHICH rows it released (settlementReleases carry no run id) — those are shown as
// "not recorded", never reconstructed by time window. A run's own report is a CLAIM about what it did; the release
// records (settlementReleases, written in the same transaction as the wallet move) are the per-row evidence.

export const RUN_ACTIONS = { manual: 'finance.release_funds', automatic: 'finance.auto_release' } as const
export type RunKind = keyof typeof RUN_ACTIONS

export const VIEWS = ['overview', 'preview', 'runs', 'releases', 'attempts'] as const
export type View = (typeof VIEWS)[number]

export const PAGE_DEFAULT = 25
export const PAGE_MAX = 100
/** Recent runs read to find the latest one that released something (beyond: "none in the latest N"). */
export const LATEST_SUCCESS_SCAN = 50

export const RUN_NOT_RECORDED = ['when the run started', 'how many rows it selected', 'how many rows it held', 'which rows it released'] as const

export type RunStatus = 'released' | 'partial' | 'refused' | 'stopped_early' | 'nothing_released' | 'unknown'

export interface RunReport {
  released: number | null
  amountPaise: number | null
  skipped: number | null
  stoppedByBudget: boolean
  notStartedForBudget: number | null
  stoppedByRowCap: boolean
  rowCap: number | null
}

const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)

/** PURE — the run's own report, from its audit metadata (manual and automatic runs record the same keys). */
export function runReportOf(meta: unknown): RunReport {
  const m = (meta && typeof meta === 'object' ? meta : {}) as Record<string, unknown>
  return {
    released: int(m.releasedTransactions), amountPaise: int(m.releasedAmountPaise), skipped: int(m.skippedTransactions),
    stoppedByBudget: m.stoppedByBudget === true, notStartedForBudget: int(m.notStartedForBudget),
    stoppedByRowCap: m.stoppedByRowCap === true, rowCap: int(m.rowCap),
  }
}

/**
 * PURE — what a run did, from its own report. "skipped" is the job's `failures`: rows it tried and did not release —
 * refusals (under-funded pending, missing wallet, invalid amount, clawback limits), transient errors, AND benign races
 * (another run released the row first). Holds are not failures (the job counts them apart; they are not recorded).
 */
export function classifyRun(r: RunReport): { status: RunStatus; issues: string[] } {
  if (r.released === null || r.skipped === null || r.amountPaise === null) return { status: 'unknown', issues: ['the run record carries no usable report'] }
  const stopped = r.stoppedByBudget || r.stoppedByRowCap
  const issues: string[] = []
  if (r.stoppedByBudget) issues.push(`stopped by its time limit — ${r.notStartedForBudget ?? 'some'} eligible row(s) not started (still pending)`)
  if (r.stoppedByRowCap) issues.push(`reached its row limit${r.rowCap !== null ? ` of ${r.rowCap}` : ''} — more eligible rows remained (still pending)`)
  if (r.skipped > 0) issues.push(`${r.skipped} row(s) tried and not released (refused, a transient error, or released first by another run)`)
  if (r.released > 0) return { status: r.skipped > 0 || stopped ? 'partial' : 'released', issues }
  if (r.skipped > 0) return { status: 'refused', issues }
  if (stopped) return { status: 'stopped_early', issues }
  return { status: 'nothing_released', issues }
}

export const RUN_STATUS_LABEL: Record<RunStatus, string> = {
  released: 'Released', partial: 'Partially completed', refused: 'Nothing released — rows refused', stopped_early: 'Stopped early',
  nothing_released: 'Nothing due', unknown: 'Report unreadable',
}

// ─── release attempts (settlementReleaseAttempts — evidence of rows the job could not release) ───────────────────

export type AttemptClass = 'open_refused' | 'open_error' | 'open_but_released' | 'resolved_released' | 'resolved_other'

/** PURE — an attempt record's state, checked against the ledger row's CURRENT release status (null = not read). */
export function classifyAttempt(a: { status?: unknown; lastOutcome?: unknown; resolvedByReleaseId?: unknown }, ledgerReleaseStatus: string | null): AttemptClass {
  if (a.status === 'resolved') return typeof a.resolvedByReleaseId === 'string' && a.resolvedByReleaseId ? 'resolved_released' : 'resolved_other'
  // open: the evidence sweep resolves records whose row is released; until it runs, say so — never "still failing"
  if (ledgerReleaseStatus === 'released') return 'open_but_released'
  return a.lastOutcome === 'refused' ? 'open_refused' : 'open_error'
}

export const ATTEMPT_LABEL: Record<AttemptClass, string> = {
  open_refused: 'Refused — not released', open_error: 'Error — not released',
  open_but_released: 'Released since (record awaiting the evidence sweep)', resolved_released: 'Recovered — released later', resolved_other: 'Resolved',
}

export const CODE_LABEL: Record<string, string> = {
  INSUFFICIENT: 'Pending balance below the amount', NO_WALLET: 'Organizer wallet missing', INVALID_AMOUNT: 'Amount not valid',
  CLAWBACK_SET_TOO_LARGE: 'Too many open clawbacks to recover in order', CLAWBACK_INVALID: 'Clawback data not valid',
  TRANSIENT_OR_UNKNOWN: 'Transient or unknown error',
}

// ─── preview rows ─────────────────────────────────────────────────────────────────────────────────────────────────

export type PreviewFilter = 'all' | 'eligible' | 'withheld'

/** PURE — what the job will do with a row that is not obvious from its classification (named, never hidden). */
export function previewRowFlags(row: Record<string, unknown>): string[] {
  const f: string[] = []
  if (typeof row.netSettlementPaise !== 'number' || !Number.isFinite(row.netSettlementPaise)) f.push('Organizer net is missing — the release job refuses this row (INVALID_AMOUNT); its amount shows as 0')
  else if (!Number.isInteger(row.netSettlementPaise)) f.push('Organizer net is not whole paise — the release job refuses this row (INVALID_AMOUNT)')
  return f
}

// ─── the release job's balance use, simulated (P2.1E review) ─────────────────────────────────────────────────────
// The job walks its rows oldest first, ONE AT A TIME, re-reading the organizer's wallet in each row's transaction:
// a row it releases moves its whole amount out of pendingPaise, so the NEXT row of that organizer sees less. Per row
// (releaseFunds.ts): a hold (refund review / held / cancellation / dispute) or an approval / integrity hold → not
// released, nothing consumed · no wallet → NO_WALLET · an amount that is not whole paise → INVALID_AMOUNT · pending
// below the amount → INSUFFICIENT · more than 200 open clawbacks → CLAWBACK_SET_TOO_LARGE · otherwise released, and
// pending −= amount. This simulation repeats exactly that walk on a READ-ONLY snapshot of each organizer's pending
// balance — nothing is reserved or written. It is INDICATIVE: any credit, refund, payout or other run between now and
// a real run changes the balance; the job re-checks everything in its own transaction.

export type SimulatedOutcome =
  | 'covered'           // the remaining (simulated) pending balance covers it — it would be released, and consumes it
  | 'insufficient'      // the remaining balance is below its amount once earlier rows are released (INSUFFICIENT)
  | 'no_wallet'         // the organizer has no wallet (NO_WALLET)
  | 'invalid_amount'    // the amount is not whole paise (INVALID_AMOUNT)
  | 'clawback_limit'    // more open clawbacks than the job recovers in order (CLAWBACK_SET_TOO_LARGE)
  | 'balance_unknown'   // the balance could not be read reliably — not assessed (never claimed as covered)
  | 'withheld'          // excluded by another existing hold or check (dispute, approval, integrity) — nothing consumed

export interface SimulatedRow {
  outcome: SimulatedOutcome
  /** the organizer's simulated pending balance before / after this row (null when not known) */
  remainingBeforePaise: number | null
  remainingAfterPaise: number | null
}

export type WalletSnapshot = { state: 'ok'; pendingPaise: unknown } | { state: 'missing' } | { state: 'unreadable' }

/**
 * PURE — walk the rows in the release job's order (they MUST already be in it: paidAt ascending, then document id) and
 * each organizer's pending balance as the job would use it. `jobAmount` is the job's own expression for the row
 * (NaN when its net is missing). `clawbackLimited` names organizers known to exceed the job's clawback limit.
 */
export function simulateReleaseOrder(
  rows: ReadonlyArray<{ id: string; organizerUid: string | null; eligible: boolean; jobAmount: number }>,
  wallets: ReadonlyMap<string, WalletSnapshot>,
  clawbackLimited: ReadonlySet<string> = new Set(),
): Map<string, SimulatedRow> {
  const remaining = new Map<string, number | null>()   // null = the balance is not known for this organizer
  const out = new Map<string, SimulatedRow>()
  for (const r of rows) {
    if (!r.eligible) { out.set(r.id, { outcome: 'withheld', remainingBeforePaise: null, remainingAfterPaise: null }); continue }
    const org = r.organizerUid
    const w = org ? wallets.get(org) : undefined
    if (!org || !w || w.state === 'unreadable') { out.set(r.id, { outcome: 'balance_unknown', remainingBeforePaise: null, remainingAfterPaise: null }); continue }
    if (w.state === 'missing') { out.set(r.id, { outcome: 'no_wallet', remainingBeforePaise: null, remainingAfterPaise: null }); continue }
    if (!remaining.has(org)) {
      const p = w.pendingPaise
      // a pending balance that is not a finite number cannot be compared reliably: not assessed (never "covered")
      remaining.set(org, typeof p === 'number' && Number.isFinite(p) ? p : null)
    }
    const before = remaining.get(org) ?? null
    if (!Number.isInteger(r.jobAmount) || r.jobAmount < 0) { out.set(r.id, { outcome: 'invalid_amount', remainingBeforePaise: before, remainingAfterPaise: before }); continue }
    if (before === null) { out.set(r.id, { outcome: 'balance_unknown', remainingBeforePaise: null, remainingAfterPaise: null }); continue }
    if (before < r.jobAmount) { out.set(r.id, { outcome: 'insufficient', remainingBeforePaise: before, remainingAfterPaise: before }); continue }
    if (clawbackLimited.has(org)) { out.set(r.id, { outcome: 'clawback_limit', remainingBeforePaise: before, remainingAfterPaise: before }); continue }
    const after = before - r.jobAmount
    remaining.set(org, after)
    out.set(r.id, { outcome: 'covered', remainingBeforePaise: before, remainingAfterPaise: after })
  }
  return out
}

export const SIMULATED_LABEL: Record<SimulatedOutcome, string> = {
  covered: 'Covered by the remaining balance', insufficient: 'Would be refused — remaining balance too low', no_wallet: 'Would be refused — no wallet',
  invalid_amount: 'Would be refused — amount not valid', clawback_limit: 'Would be refused — too many open clawbacks',
  balance_unknown: 'Not assessed — balance not readable', withheld: 'Excluded — another hold or check',
}

export interface PreviewCursor { s: number; n: number; id: string }
export const encodePreviewCursor = (c: PreviewCursor) => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url')
export function decodePreviewCursor(raw: string): PreviewCursor | null {
  try {
    const o = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<PreviewCursor>
    return Number.isSafeInteger(o.s) && Number.isSafeInteger(o.n) && typeof o.id === 'string' && o.id ? { s: o.s!, n: o.n!, id: o.id } : null
  } catch { return null }
}
/** PURE — is (paidAt, id) strictly after the cursor in the job's order (paidAt ascending, then document id)? */
export function isAfterPreviewCursor(paidAt: { seconds: number; nanoseconds: number } | null, id: string, c: PreviewCursor): boolean {
  if (!paidAt) return false
  if (paidAt.seconds !== c.s) return paidAt.seconds > c.s
  if (paidAt.nanoseconds !== c.n) return paidAt.nanoseconds > c.n
  return id > c.id
}

// ─── parameters ───────────────────────────────────────────────────────────────────────────────────────────────────

const ID_RE = /^[A-Za-z0-9_-]{1,200}$/

export type Params =
  | { view: 'overview' }
  | { view: 'preview'; filter: PreviewFilter; cursor: PreviewCursor | null; limit: number }
  | { view: 'runs'; kind: 'all' | RunKind; cursor: string | null; limit: number }
  | { view: 'releases'; cursor: string | null; limit: number }
  | { view: 'attempts'; status: 'open' | 'resolved' | 'all'; cursor: string | null; limit: number }

export type ParseResult = { ok: true; params: Params } | { ok: false; field: string; error: string }

/** PURE — validate the query string for one view. */
export function parseParams(get: (k: string) => string | null): ParseResult {
  const view = (get('view') ?? '').trim()
  if (!(VIEWS as readonly string[]).includes(view)) return { ok: false, field: 'view', error: `view must be one of: ${VIEWS.join(', ')}.` }
  if (view === 'overview') return { ok: true, params: { view } }
  const limRaw = (get('limit') ?? '').trim()
  const limit = limRaw ? Number(limRaw) : PAGE_DEFAULT
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) return { ok: false, field: 'limit', error: `Page size must be 1–${PAGE_MAX}.` }
  const cRaw = (get('cursor') ?? '').trim()
  if (view === 'preview') {
    const filter = (get('filter') ?? 'all').trim() || 'all'
    if (!['all', 'eligible', 'withheld'].includes(filter)) return { ok: false, field: 'filter', error: 'filter must be all, eligible or withheld.' }
    const cursor = cRaw ? decodePreviewCursor(cRaw) : null
    if (cRaw && !cursor) return { ok: false, field: 'cursor', error: 'The page cursor is not valid — reload the list.' }
    return { ok: true, params: { view, filter: filter as PreviewFilter, cursor, limit } }
  }
  if (cRaw && !ID_RE.test(cRaw)) return { ok: false, field: 'cursor', error: 'The page cursor is not valid — reload the list.' }
  const cursor = cRaw || null
  if (view === 'runs') {
    const kind = (get('kind') ?? 'all').trim() || 'all'
    if (!['all', 'manual', 'automatic'].includes(kind)) return { ok: false, field: 'kind', error: 'kind must be all, manual or automatic.' }
    return { ok: true, params: { view, kind: kind as 'all' | RunKind, cursor, limit } }
  }
  if (view === 'releases') return { ok: true, params: { view, cursor, limit } }
  const status = (get('status') ?? 'open').trim() || 'open'
  if (!['open', 'resolved', 'all'].includes(status)) return { ok: false, field: 'status', error: 'status must be open, resolved or all.' }
  return { ok: true, params: { view: 'attempts', status: status as 'open' | 'resolved' | 'all', cursor, limit } }
}
