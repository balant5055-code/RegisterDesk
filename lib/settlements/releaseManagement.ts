// P2.1E · Release Management — the READ-ONLY reads. Server-only. Writes nothing (pinned by a source-text test). Every
// figure reuses an existing calculation; nothing here computes an alternative release amount.
//
//   overview  — eligible (the release preview itself, computeReleasePreview) · held (P2.1B: held rows + dispute-only
//               pending rows, per-row release-job amounts) · pending release (P2.1B ledger part) · released and debt
//               recovered (P2.1B, settlementReleases) · open release failures (P2.1B) · the latest scheduled run
//               (operationsMetrics/release-funds) · the latest run that released something (run audit rows) · the
//               latest release records.
//   preview   — the preview's own classified rows (readPreviewRows: the job's query, order and rules), paged; with the
//               organizer's pending balance and open clawback debt for the page (what the job checks / recovers first).
//   runs      — the run audit rows (manual 'finance.release_funds', automatic 'finance.auto_release'), newest first.
//   releases  — settlementReleases (per-row evidence: written in the SAME transaction as the wallet move), newest
//               first, each checked against its ledger row.
//   attempts  — settlementReleaseAttempts (rows the job could not release), with their recovery.

import type { DocumentSnapshot, Query } from 'firebase-admin/firestore'

import { adminDb } from '@/lib/firebase/admin'
import { addMetrics, failedMetric, type Metric } from '@/lib/finance/metric'
import { releasableAmountPaise } from '@/lib/settlements/releaseAmount'
import {
  ledgerPart, readDisputeOnlyHeld, readReleasedMetric, readRecoveredDebtMetric, readReleaseFailuresMetric,
} from '@/lib/finance/operationsOverview'
import type { ResolvedRange } from '@/lib/finance/dateRange'
import { computeReleasePreview, readPreviewRows, releaseCutoff, PREVIEW_SCAN_CAP, type PreviewRowClass } from '@/lib/settlements/releasePreview'
import { RELEASE_ATTEMPTS_COLLECTION } from '@/lib/settlements/releaseAttempts'
import { getSettlementConfig } from '@/lib/settlements/resolveSettlementConfig'
import {
  RUN_ACTIONS, LATEST_SUCCESS_SCAN, RUN_NOT_RECORDED, classifyAttempt, classifyRun, encodePreviewCursor, isAfterPreviewCursor,
  previewRowFlags, runReportOf, simulateReleaseOrder, SIMULATED_LABEL,
  type AttemptClass, type PreviewCursor, type PreviewFilter, type RunKind, type RunReport, type RunStatus, type SimulatedOutcome, type SimulatedRow, type WalletSnapshot,
} from '@/lib/settlements/releaseManagementRules'

const LEDGER = 'platformTransactions'
const RELEASES = 'settlementReleases'
const AUDIT = 'adminAuditLogs'
type Row = Record<string, unknown>
const now = () => new Date().toISOString()
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null)
const iso = (v: unknown): string | null => {
  const t = v as { toMillis?: () => number } | null
  return t && typeof t.toMillis === 'function' ? new Date(t.toMillis()).toISOString() : typeof v === 'number' && Number.isFinite(v) ? new Date(v).toISOString() : null
}
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 240)
const isolated = async (basis: string, f: () => Promise<Metric>): Promise<Metric> => { try { return await f() } catch (err) { console.error('[releaseManagement]', basis, err); return failedMetric(basis, `read failed: ${errText(err)}`) } }

// ─── overview ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface RunRow {
  id: string
  kind: RunKind
  /** when the run's audit row was written — AFTER the run (the start is not recorded) */
  completedAt: string | null
  operator: { uid: string | null; role: string | null; system: boolean }
  reason: string | null
  report: RunReport
  status: RunStatus
  issues: string[]
  notRecorded: readonly string[]
}

export interface ReleaseRecordRow {
  id: string
  transactionId: string | null
  organizerUid: string | null
  amountPaise: number | null
  recoveredClawbackPaise: number | null
  creditedAvailablePaise: number | null
  daysHeld: number | null
  releasedAt: string | null
  clawbackRecoveries: Array<{ clawbackId: string | null; amountPaise: number | null }>
  /** the ledger row's current state agrees with the release (released) — or why not */
  ledgerCheck: 'consistent' | 'ledger_not_released' | 'ledger_missing' | 'no_transaction' | 'unverified'
  issues: string[]
}

export interface Overview {
  calculatedAt: string
  eligible: Metric & { withheld: { awaitingApproval: number; integrity: number; disputeHeld: number } | null; scanned: number | null; matched: number | null; scanCap: number }
  held: Metric
  pendingRelease: Metric
  released: Metric
  recoveredDebt: Metric
  failures: Metric
  scheduledRun: { state: 'ok'; lastState: string | null; lastRunAt: string | null; lastReleasedAt: string | null; lastProcessed: number | null; lastReleasedAmountPaise: number | null; oldestOverdueMs: number | null } | { state: 'none' } | { state: 'failed'; error: string }
  latestSuccessfulRun: { state: 'ok'; run: RunRow } | { state: 'none_in_window'; window: number } | { state: 'failed'; error: string }
  latestReleases: { state: 'ok'; rows: ReleaseRecordRow[] } | { state: 'failed'; error: string }
  settlements: { state: 'ok'; enabled: boolean; frozen: boolean; autoRelease: boolean; holdHours: number; maximumSettlementsPerRun: number } | { state: 'failed'; error: string }
}

const runRowOf = (d: DocumentSnapshot): RunRow => {
  const kind: RunKind = d.get('action') === RUN_ACTIONS.automatic ? 'automatic' : 'manual'
  const report = runReportOf(d.get('metadata'))
  const c = classifyRun(report)
  const uid = str(d.get('adminUid'))
  return {
    id: d.id, kind, completedAt: iso(d.get('createdAt')),
    operator: { uid, role: str(d.get('actorRole')), system: kind === 'automatic' || (uid?.startsWith('system:') ?? false) },
    reason: str(d.get('reason')), report, status: c.status, issues: c.issues, notRecorded: RUN_NOT_RECORDED,
  }
}

async function releaseRows(docs: DocumentSnapshot[]): Promise<ReleaseRecordRow[]> {
  const rows: ReleaseRecordRow[] = docs.map(d => {
    const amt = int(d.get('amountPaise')), rec = d.get('recoveredClawbackPaise'), cred = d.get('creditedAvailablePaise')
    const recovered = rec === undefined ? 0 : int(rec), credited = cred === undefined ? null : int(cred)
    const issues: string[] = []
    if (amt === null) issues.push('The release record carries no usable amount')
    if (rec !== undefined && recovered === null) issues.push('Clawback recovery amount is not valid')
    if (amt !== null && recovered !== null && credited !== null && recovered + credited !== amt) issues.push('Credited + recovered does not equal the released amount')
    if (cred === undefined) issues.push('An older release record: the credited / recovered split is not recorded')
    return {
      id: d.id, transactionId: str(d.get('transactionId')), organizerUid: str(d.get('organizerUid')),
      amountPaise: amt, recoveredClawbackPaise: recovered, creditedAvailablePaise: credited,
      daysHeld: typeof d.get('daysHeld') === 'number' ? d.get('daysHeld') : null, releasedAt: iso(d.get('releasedAt')),
      clawbackRecoveries: Array.isArray(d.get('clawbackRecoveries')) ? (d.get('clawbackRecoveries') as Row[]).map(x => ({ clawbackId: str(x?.clawbackId), amountPaise: int(x?.amountPaise) })) : [],
      ledgerCheck: 'unverified', issues,
    }
  })
  const ids = [...new Set(rows.map(r => r.transactionId).filter((x): x is string => !!x && /^[A-Za-z0-9_-]{1,200}$/.test(x)))]
  try {
    const states = new Map<string, string | null>()
    for (let i = 0; i < ids.length; i += 100) for (const s of await adminDb.getAll(...ids.slice(i, i + 100).map(id => adminDb.collection(LEDGER).doc(id)))) states.set(s.id, s.exists ? str(s.get('releaseStatus')) ?? '' : null)
    for (const r of rows) {
      if (!r.transactionId) { r.ledgerCheck = 'no_transaction'; r.issues.push('The release record names no ledger row'); continue }
      const st = states.get(r.transactionId)
      r.ledgerCheck = st === undefined ? 'unverified' : st === null ? 'ledger_missing' : st === 'released' ? 'consistent' : 'ledger_not_released'
      if (r.ledgerCheck === 'ledger_missing') r.issues.push('The ledger row no longer exists')
      if (r.ledgerCheck === 'ledger_not_released') r.issues.push(`The ledger row is now "${st}" — not released`)
    }
  } catch (err) {
    console.error('[releaseManagement] ledger check failed:', err)
    for (const r of rows) r.issues.push('The ledger row could not be checked')
  }
  return rows
}

export async function readOverview(range: ResolvedRange): Promise<Overview> {
  const calculatedAt = now()
  const ELIG = 'The release preview: ledger rows completed, releaseStatus pending, paidAt ≤ now − hold time, in the release job\'s order, less the rows the job withholds (approval, integrity, dispute) — Σ the job\'s own amount (net − manual − partial refund reversals). Up to 2,000 rows are evaluated.'
  const eligibleP = (async (): Promise<Overview['eligible']> => {
    try {
      const pv = await computeReleasePreview()
      const capped = pv.eligibleState === 'incomplete'
      return {
        valuePaise: pv.eligibleAmountPaise, count: pv.eligibleTransactions, currency: 'INR', state: capped ? 'lower_bound' : 'exact', calculatedAt: now(), basis: ELIG,
        issues: capped ? [`${pv.matchedTransactions ?? 'more than ' + PREVIEW_SCAN_CAP} rows match; the oldest ${pv.scannedTransactions} were evaluated — the value is a lower bound`] : [],
        withheld: pv.withheld ? { awaitingApproval: pv.withheld.awaitingApproval.transactions, integrity: pv.withheld.integrity.transactions, disputeHeld: (pv.withheld as { disputeHeld?: { transactions: number } }).disputeHeld?.transactions ?? 0 } : null,
        scanned: pv.scannedTransactions ?? null, matched: pv.matchedTransactions ?? null, scanCap: PREVIEW_SCAN_CAP,
      }
    } catch (err) {
      console.error('[releaseManagement] preview failed:', err)
      return { ...failedMetric(ELIG, `read failed: ${errText(err)}`), withheld: null, scanned: null, matched: null, scanCap: PREVIEW_SCAN_CAP }
    }
  })()
  const heldP = (async () => {
    const [part, disp] = await Promise.all([
      isolated('held rows', () => ledgerPart('held', 'Held settlements (releaseStatus held, status completed): Σ the release job amount per row')),
      readDisputeOnlyHeld().catch((err: unknown) => failedMetric('Rows still pending but dispute-held', `read failed: ${errText(err)}`)),
    ])
    return addMetrics('Held: settlements the release job will not release — held rows (refund review, reversal pending, manual refund, approval, integrity, cancellation) + rows still pending but blocked by an active dispute hold; each row once, Σ the release job amount', [part, disp])
  })()
  const pendingP = isolated('pending release', () => ledgerPart('pending', 'Pending release: ledger rows releaseStatus pending (status completed) — not yet past the hold period, eligible now, or dispute-held — Σ the release job amount per row'))

  // each section is an async function with its own try: a failure thrown SYNCHRONOUSLY (building a query) is caught
  // exactly like a rejected read — it fails that section only, never the whole overview
  const scheduledP = (async (): Promise<Overview['scheduledRun']> => {
    try {
      const s = await adminDb.collection('operationsMetrics').doc('release-funds').get()
      const rh = s.exists ? s.get('releaseHealth') as Row | undefined : undefined
      if (!rh) return { state: 'none' }
      return { state: 'ok', lastState: str(rh.lastState), lastRunAt: iso(rh.lastRunAtMs), lastReleasedAt: iso(rh.lastReleasedAtMs),
        lastProcessed: int(rh.lastProcessed), lastReleasedAmountPaise: int(rh.lastReleasedAmountPaise), oldestOverdueMs: typeof rh.oldestOverdueMs === 'number' ? rh.oldestOverdueMs : null }
    } catch (err) { return { state: 'failed', error: errText(err) } }
  })()

  const latestSuccessP = (async (): Promise<Overview['latestSuccessfulRun']> => {
    try {
      const snap = await adminDb.collection(AUDIT).where('action', 'in', [RUN_ACTIONS.manual, RUN_ACTIONS.automatic]).orderBy('createdAt', 'desc').limit(LATEST_SUCCESS_SCAN).get()
      const hit = snap.docs.map(runRowOf).find(r => (r.report.released ?? 0) > 0)
      return hit ? { state: 'ok', run: hit } : { state: 'none_in_window', window: LATEST_SUCCESS_SCAN }
    } catch (err) { return { state: 'failed', error: errText(err) } }
  })()

  const latestReleasesP = (async (): Promise<Overview['latestReleases']> => {
    try { return { state: 'ok', rows: await releaseRows((await adminDb.collection(RELEASES).orderBy('releasedAt', 'desc').limit(5).get()).docs) } }
    catch (err) { return { state: 'failed', error: errText(err) } }
  })()

  const settingsP = (async (): Promise<Overview['settlements']> => {
    try { const c = await getSettlementConfig(); return { state: 'ok', enabled: c.enabled, frozen: !!c.frozen, autoRelease: c.autoRelease, holdHours: c.holdHours, maximumSettlementsPerRun: c.maximumSettlementsPerRun } }
    catch (err) { return { state: 'failed', error: errText(err) } }
  })()

  const [eligible, held, pendingRelease, released, recoveredDebt, failures, scheduledRun, latestSuccessfulRun, latestReleases, settlements] = await Promise.all([
    eligibleP, heldP, pendingP, readReleasedMetric(range), readRecoveredDebtMetric(range), readReleaseFailuresMetric(), scheduledP, latestSuccessP, latestReleasesP, settingsP,
  ])
  return { calculatedAt, eligible, held, pendingRelease, released, recoveredDebt, failures, scheduledRun, latestSuccessfulRun, latestReleases, settlements }
}

// ─── preview ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface PreviewRowOut {
  id: string
  organizerUid: string | null
  entityId: string | null
  paidAt: string | null
  netPaise: number | null
  /** what the release job would release for this row (releasableAmountPaise) */
  amountPaise: number
  classification: PreviewRowClass
  decisionReason: string | null
  /** INDICATIVE — the job's oldest-first use of the organizer's pending balance, simulated read-only (P2.1E review) */
  simulation: SimulatedRow
  organizer: { pendingPaise: number | null; openClawbackPaise: number | null; openClawbacks: number | null; capped: boolean } | null
  flags: string[]
}

export interface PreviewPage {
  calculatedAt: string
  cutoff: string
  holdHours: number | null
  complete: boolean
  scanCap: number
  counts: Record<PreviewRowClass, { rows: number; amountPaise: number }>
  /**
   * INDICATIVE — every scanned row walked in the job's order against a READ-ONLY snapshot of each organizer's pending
   * balance (nothing reserved or written). 'incomplete' when a balance could not be read (those rows are "not
   * assessed", never "covered") or when more rows match than were scanned.
   */
  simulation: {
    state: 'exact' | 'incomplete'
    counts: Record<SimulatedOutcome, { rows: number; amountPaise: number }>
    issues: string[]
    /** the job's per-run row limit and time budget still apply: later rows are taken by later runs */
    perRunLimit: number | null
  }
  rows: PreviewRowOut[]
  nextCursor: string | null
  /** the organizer context could not be read for this page (named; rows still shown) */
  contextIssue: string | null
}

const MATCHES: Record<PreviewFilter, (c: PreviewRowClass) => boolean> = { all: () => true, eligible: c => c === 'eligible', withheld: c => c !== 'eligible' }
const ORG_RE = /^[A-Za-z0-9_-]{1,128}$/
/** the release job's own amount expression for a row, with its RAW net (a missing net is NaN — the job refuses it) */
const jobAmountOf = (row: Row): number => (typeof row.netSettlementPaise === 'number' && Number.isFinite(row.netSettlementPaise) ? releasableAmountPaise(row) : Number.NaN)

export async function readPreview(filter: PreviewFilter, cursor: PreviewCursor | null, limit: number): Promise<PreviewPage> {
  const calculatedAt = now()
  const [cutoff, cfg] = await Promise.all([releaseCutoff(), getSettlementConfig().catch(() => null)])
  const { rows, complete } = await readPreviewRows(cutoff)   // throws on a failed scan — never an empty preview; rows are in the job's order
  const counts = { eligible: { rows: 0, amountPaise: 0 }, awaiting_approval: { rows: 0, amountPaise: 0 }, integrity: { rows: 0, amountPaise: 0 }, dispute_held: { rows: 0, amountPaise: 0 } }
  for (const r of rows) { counts[r.classification].rows++; counts[r.classification].amountPaise += r.amountPaise }
  const ts = (v: unknown) => { const t = v as { seconds?: unknown; nanoseconds?: unknown } | null; return t && typeof t.seconds === 'number' && typeof t.nanoseconds === 'number' ? { seconds: t.seconds, nanoseconds: t.nanoseconds } : null }
  const matching = rows.filter(r => MATCHES[filter](r.classification) && (!cursor || isAfterPreviewCursor(ts(r.data.paidAt), r.id, cursor)))
  const page = matching.slice(0, limit)
  const last = page[page.length - 1]
  const lastTs = last ? ts(last.data.paidAt) : null
  const nextCursor = matching.length > limit && last && lastTs ? encodePreviewCursor({ s: lastTs.seconds, n: lastTs.nanoseconds, id: last.id }) : null

  // ── the job's balance use, simulated over EVERY scanned row (a row's outcome depends on the earlier rows of its
  //    organizer, which can sit on earlier pages): one READ-ONLY snapshot of each organizer's wallet
  const simIssues: string[] = []
  const eligibleOrgs = [...new Set(rows.filter(r => r.classification === 'eligible').map(r => str(r.data.organizerUid)).filter((x): x is string => !!x && ORG_RE.test(x)))]
  const wallets = new Map<string, WalletSnapshot>()
  try {
    for (let i = 0; i < eligibleOrgs.length; i += 100) {
      for (const w of await adminDb.getAll(...eligibleOrgs.slice(i, i + 100).map(o => adminDb.collection('organizerRevenueWallets').doc(o)))) {
        wallets.set(w.id, w.exists ? { state: 'ok', pendingPaise: w.get('pendingPaise') } : { state: 'missing' })
      }
    }
  } catch (err) {
    console.error('[releaseManagement] wallet snapshot failed:', err)
    for (const o of eligibleOrgs) wallets.set(o, { state: 'unreadable' })
    simIssues.push('The organizers’ pending balances could not be read — no row is assessed')
  }

  // the organizer context for THIS page (current pending balance, open clawback debt — what the job recovers first) and
  // the clawback limit the job refuses on (> 200 open records)
  const pageOrgs = [...new Set(page.map(r => str(r.data.organizerUid)).filter((x): x is string => !!x && ORG_RE.test(x)))]
  const ctx = new Map<string, NonNullable<PreviewRowOut['organizer']>>()
  const clawbackLimited = new Set<string>()
  let contextIssue: string | null = null
  try {
    const debts = await Promise.all(pageOrgs.map(o => adminDb.collection('walletClawbacks').where('organizerUid', '==', o).where('status', 'in', ['open', 'partially_recovered']).orderBy('createdAt', 'desc').limit(201).get()))
    pageOrgs.forEach((o, i) => {
      const d = debts[i]
      const w = wallets.get(o)
      const owed = d.docs.slice(0, 200).map(x => int(x.get('outstandingAmountPaise')))
      if (d.size > 200) clawbackLimited.add(o)
      ctx.set(o, { pendingPaise: w?.state === 'ok' ? int(w.pendingPaise) : null, openClawbackPaise: owed.some(x => x === null) ? null : (owed as number[]).reduce((t, x) => t + x, 0), openClawbacks: d.size > 200 ? null : d.size, capped: d.size > 200 })
    })
  } catch (err) {
    console.error('[releaseManagement] organizer context failed:', err)
    contextIssue = 'The organizers’ clawback debt could not be read for this page'
  }

  const sim = simulateReleaseOrder(
    rows.map(r => ({ id: r.id, organizerUid: str(r.data.organizerUid), eligible: r.classification === 'eligible', jobAmount: jobAmountOf(r.data) })),
    wallets, clawbackLimited,
  )
  const simCounts = Object.fromEntries((Object.keys(SIMULATED_LABEL) as SimulatedOutcome[]).map(k => [k, { rows: 0, amountPaise: 0 }])) as Record<SimulatedOutcome, { rows: number; amountPaise: number }>
  for (const r of rows) { const o = sim.get(r.id)!; simCounts[o.outcome].rows++; simCounts[o.outcome].amountPaise += r.amountPaise }
  if (simCounts.balance_unknown.rows && !simIssues.length) simIssues.push(`${simCounts.balance_unknown.rows} row(s) not assessed — the organizer’s pending balance is not a readable number`)
  if (!complete) simIssues.push(`only the oldest ${PREVIEW_SCAN_CAP.toLocaleString('en-IN')} matching rows were simulated — later rows are not assessed`)
  if (contextIssue) simIssues.push('the clawback limit could not be checked for this page’s organizers')
  simIssues.push('the clawback limit (more than 200 open clawbacks) is checked for the organizers on this page; a row of another organizer can be counted as covered although the job refuses it for that reason')

  return {
    calculatedAt, cutoff: new Date(cutoff.toMillis()).toISOString(), holdHours: cfg?.holdHours ?? null, complete, scanCap: PREVIEW_SCAN_CAP, counts,
    simulation: {
      state: simCounts.balance_unknown.rows || !complete || contextIssue ? 'incomplete' : 'exact',
      counts: simCounts, issues: simIssues, perRunLimit: cfg?.maximumSettlementsPerRun ?? null,
    },
    rows: page.map(r => {
      const org = str(r.data.organizerUid)
      return {
        id: r.id, organizerUid: org, entityId: str(r.data.entityId), paidAt: iso(r.data.paidAt), netPaise: int(r.data.netSettlementPaise),
        amountPaise: r.amountPaise, classification: r.classification, decisionReason: r.decisionReason,
        simulation: sim.get(r.id)!, organizer: org ? ctx.get(org) ?? null : null, flags: previewRowFlags(r.data),
      }
    }),
    nextCursor, contextIssue,
  }
}

// ─── runs, releases, attempts (paged by document snapshot — ties resolved by Firestore's own order) ──────────────

async function afterDoc(q: Query, col: string, cursor: string | null, check?: (d: DocumentSnapshot) => boolean): Promise<Query | 'bad_cursor'> {
  if (!cursor) return q
  const c = await adminDb.collection(col).doc(cursor).get()
  if (!c.exists || (check && !check(c))) return 'bad_cursor'
  return q.startAfter(c)
}

export type PageResult<T> = { ok: true; rows: T[]; nextCursor: string | null } | { ok: false; status: 400 | 500; error: string }

export async function readRuns(kind: 'all' | RunKind, cursor: string | null, limit: number): Promise<PageResult<RunRow>> {
  try {
    const actions = kind === 'all' ? [RUN_ACTIONS.manual, RUN_ACTIONS.automatic] : [RUN_ACTIONS[kind]]
    const base = adminDb.collection(AUDIT).where('action', 'in', actions).orderBy('createdAt', 'desc')
    const q = await afterDoc(base, AUDIT, cursor, d => actions.includes(d.get('action')))
    if (q === 'bad_cursor') return { ok: false, status: 400, error: 'Unknown cursor — reload the list.' }
    const snap = await q.limit(limit + 1).get()
    const docs = snap.docs.slice(0, limit)
    return { ok: true, rows: docs.map(runRowOf), nextCursor: snap.size > limit ? docs[docs.length - 1].id : null }
  } catch (err) { console.error('[releaseManagement] runs failed:', err); return { ok: false, status: 500, error: errText(err) } }
}

export async function readReleases(cursor: string | null, limit: number): Promise<PageResult<ReleaseRecordRow>> {
  try {
    const q = await afterDoc(adminDb.collection(RELEASES).orderBy('releasedAt', 'desc'), RELEASES, cursor)
    if (q === 'bad_cursor') return { ok: false, status: 400, error: 'Unknown cursor — reload the list.' }
    const snap = await q.limit(limit + 1).get()
    const docs = snap.docs.slice(0, limit)
    return { ok: true, rows: await releaseRows(docs), nextCursor: snap.size > limit ? docs[docs.length - 1].id : null }
  } catch (err) { console.error('[releaseManagement] releases failed:', err); return { ok: false, status: 500, error: errText(err) } }
}

export interface AttemptRow {
  id: string
  organizerUid: string | null
  status: string | null
  classification: AttemptClass
  attempts: number | null
  lastCode: string | null
  codeCounts: Record<string, number>
  lastOutcome: string | null
  firstAttemptAt: string | null
  lastAttemptAt: string | null
  lastDetail: { pendingPaise: number | null; amountPaise: number | null } | null
  resolvedAt: string | null
  resolvedByReleaseId: string | null
  ledger: { releaseStatus: string | null; amountPaise: number | null } | 'missing' | 'unverified'
}

export async function readAttempts(status: 'open' | 'resolved' | 'all', cursor: string | null, limit: number): Promise<PageResult<AttemptRow>> {
  try {
    const col = adminDb.collection(RELEASE_ATTEMPTS_COLLECTION)
    const base = (status === 'all' ? col : col.where('status', '==', status)).orderBy('lastAttemptAt', 'desc')
    const q = await afterDoc(base, RELEASE_ATTEMPTS_COLLECTION, cursor, d => status === 'all' || d.get('status') === status)
    if (q === 'bad_cursor') return { ok: false, status: 400, error: 'Unknown cursor — reload the list.' }
    const snap = await q.limit(limit + 1).get()
    const docs = snap.docs.slice(0, limit)
    const ledger = new Map<string, Row | null>()
    let ledgerOk = true
    try {
      for (let i = 0; i < docs.length; i += 100) for (const s of await adminDb.getAll(...docs.slice(i, i + 100).map(d => adminDb.collection(LEDGER).doc(d.id)))) ledger.set(s.id, s.exists ? s.data() as Row : null)
    } catch (err) { console.error('[releaseManagement] attempt ledger read failed:', err); ledgerOk = false }
    const rows = docs.map((d): AttemptRow => {
      const l = ledgerOk ? ledger.get(d.id) : undefined
      const ld = d.get('lastDetail') as Row | null | undefined
      return {
        id: d.id, organizerUid: str(d.get('organizerUid')), status: str(d.get('status')),
        classification: classifyAttempt(d.data() ?? {}, l ? str(l.releaseStatus) : null),
        attempts: int(d.get('attempts')), lastCode: str(d.get('lastCode')),
        codeCounts: Object.fromEntries(Object.entries((d.get('codeCounts') ?? {}) as Row).filter(([, v]) => typeof v === 'number')) as Record<string, number>,
        lastOutcome: str(d.get('lastOutcome')), firstAttemptAt: iso(d.get('firstAttemptAt')), lastAttemptAt: iso(d.get('lastAttemptAt')),
        lastDetail: ld ? { pendingPaise: int(ld.pendingPaise), amountPaise: int(ld.amountPaise) } : null,
        resolvedAt: iso(d.get('resolvedAt')), resolvedByReleaseId: str(d.get('resolvedByReleaseId')),
        ledger: !ledgerOk ? 'unverified' : l === null || l === undefined ? 'missing' : { releaseStatus: str(l.releaseStatus), amountPaise: int(l.netSettlementPaise) === null ? null : releasableAmountPaise(l) },
      }
    })
    return { ok: true, rows, nextCursor: snap.size > limit ? docs[docs.length - 1].id : null }
  } catch (err) { console.error('[releaseManagement] attempts failed:', err); return { ok: false, status: 500, error: errText(err) } }
}

