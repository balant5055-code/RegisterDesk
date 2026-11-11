// P2.1E — Release Management: the PURE rules (run / attempt classification, preview flags and cursor, parameters), the
// STATIC composite-index coverage, and SOURCE-TEXT pins (read-only, the existing release job reused — never a second
// release path). Behaviour on real Firestore, including real release runs: tests/emulator/p21eReleaseManagement.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  classifyRun, runReportOf, classifyAttempt, previewRowFlags, encodePreviewCursor, decodePreviewCursor, isAfterPreviewCursor,
  parseParams, RUN_ACTIONS, RUN_NOT_RECORDED, PAGE_MAX,
} from '@/lib/settlements/releaseManagementRules'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const q = (o: Record<string, string>) => (k: string) => (k in o ? o[k] : null)
const report = (o: Record<string, unknown>) => runReportOf({ releasedTransactions: 0, releasedAmountPaise: 0, skippedTransactions: 0, ...o })

describe('run classification — from the run’s own audit report', () => {
  it('manual and automatic runs record the same keys', () => {
    expect(runReportOf({ releasedTransactions: 2, releasedAmountPaise: 7_000, skippedTransactions: 1, stoppedByBudget: true, notStartedForBudget: 4, stoppedByRowCap: true, rowCap: 500 }))
      .toEqual({ released: 2, amountPaise: 7_000, skipped: 1, stoppedByBudget: true, notStartedForBudget: 4, stoppedByRowCap: true, rowCap: 500 })
    expect(RUN_ACTIONS).toEqual({ manual: 'finance.release_funds', automatic: 'finance.auto_release' })
  })
  it('every status', () => {
    expect(classifyRun(report({ releasedTransactions: 3, releasedAmountPaise: 9_000 })).status).toBe('released')
    expect(classifyRun(report({ releasedTransactions: 3, releasedAmountPaise: 9_000, skippedTransactions: 1 })).status).toBe('partial')
    expect(classifyRun(report({ releasedTransactions: 3, releasedAmountPaise: 9_000, stoppedByBudget: true, notStartedForBudget: 2 })).status).toBe('partial')
    expect(classifyRun(report({ releasedTransactions: 3, releasedAmountPaise: 9_000, stoppedByRowCap: true, rowCap: 3 })).status).toBe('partial')
    expect(classifyRun(report({ skippedTransactions: 2 })).status).toBe('refused')
    expect(classifyRun(report({ stoppedByBudget: true, notStartedForBudget: 5 })).status).toBe('stopped_early')
    expect(classifyRun(report({})).status).toBe('nothing_released')
    expect(classifyRun(runReportOf({ releasedTransactions: 'x' })).status).toBe('unknown')
    expect(classifyRun(runReportOf(null)).status).toBe('unknown')
    expect(classifyRun(report({ releasedTransactions: -1 })).status).toBe('unknown')
  })
  it('partial completion is explained; what a run does not record is named', () => {
    const c = classifyRun(report({ releasedTransactions: 1, releasedAmountPaise: 100, skippedTransactions: 2, stoppedByBudget: true, notStartedForBudget: 4, stoppedByRowCap: true, rowCap: 500 }))
    expect(c.issues.join(' ')).toMatch(/4 eligible row\(s\) not started/)
    expect(c.issues.join(' ')).toMatch(/row limit of 500/)
    expect(c.issues.join(' ')).toMatch(/2 row\(s\) tried and not released .*released first by another run/)
    expect(RUN_NOT_RECORDED).toEqual(['when the run started', 'how many rows it selected', 'how many rows it held', 'which rows it released'])
  })
})

describe('release attempts — an attempt is not a release', () => {
  it('every class, checked against the ledger row now', () => {
    expect(classifyAttempt({ status: 'open', lastOutcome: 'refused' }, 'pending')).toBe('open_refused')
    expect(classifyAttempt({ status: 'open', lastOutcome: 'error' }, 'pending')).toBe('open_error')
    expect(classifyAttempt({ status: 'open', lastOutcome: 'error' }, null)).toBe('open_error')                // ledger unknown: never assumed released
    expect(classifyAttempt({ status: 'open', lastOutcome: 'refused' }, 'released')).toBe('open_but_released')
    expect(classifyAttempt({ status: 'resolved', resolvedByReleaseId: 'rel1' }, 'released')).toBe('resolved_released')
    expect(classifyAttempt({ status: 'resolved' }, 'released')).toBe('resolved_other')
  })
})

describe('preview rows — flags, cursor (the job’s order: paidAt ascending, then id)', () => {
  it('names an amount the job will refuse (the balance is judged by the ordered simulation below, not per row)', () => {
    expect(previewRowFlags({ netSettlementPaise: 5_000 })).toEqual([])
    expect(previewRowFlags({})[0]).toMatch(/Organizer net is missing — the release job refuses this row \(INVALID_AMOUNT\)/)
    expect(previewRowFlags({ netSettlementPaise: 10.5 })[0]).toMatch(/not whole paise/)
  })
  it('cursor round trip; strictly-after with ties broken by id; malformed refused', () => {
    const c = { s: 100, n: 5, id: 'ptx_b' }
    expect(decodePreviewCursor(encodePreviewCursor(c))).toEqual(c)
    expect(decodePreviewCursor('not-a-cursor')).toBeNull()
    expect(isAfterPreviewCursor({ seconds: 100, nanoseconds: 5 }, 'ptx_c', c)).toBe(true)
    expect(isAfterPreviewCursor({ seconds: 100, nanoseconds: 5 }, 'ptx_a', c)).toBe(false)
    expect(isAfterPreviewCursor({ seconds: 100, nanoseconds: 6 }, 'ptx_a', c)).toBe(true)
    expect(isAfterPreviewCursor({ seconds: 99, nanoseconds: 999 }, 'ptx_z', c)).toBe(false)
    expect(isAfterPreviewCursor(null, 'ptx_z', c)).toBe(false)
  })
})

describe('parameters (server-side validation)', () => {
  it('valid views and defaults', () => {
    expect(parseParams(q({ view: 'overview' }))).toEqual({ ok: true, params: { view: 'overview' } })
    expect(parseParams(q({ view: 'preview' }))).toMatchObject({ ok: true, params: { view: 'preview', filter: 'all', cursor: null, limit: 25 } })
    expect(parseParams(q({ view: 'runs', kind: 'automatic', limit: String(PAGE_MAX) }))).toMatchObject({ ok: true, params: { kind: 'automatic', limit: PAGE_MAX } })
    expect(parseParams(q({ view: 'releases', cursor: 'abc_1' }))).toMatchObject({ ok: true, params: { cursor: 'abc_1' } })
    expect(parseParams(q({ view: 'attempts' }))).toMatchObject({ ok: true, params: { status: 'open' } })
  })
  it('invalid values are refused with the field named', () => {
    for (const [o, field] of [[{}, 'view'], [{ view: 'run' }, 'view'], [{ view: 'runs', limit: '0' }, 'limit'], [{ view: 'runs', limit: '101' }, 'limit'],
      [{ view: 'runs', kind: 'cron' }, 'kind'], [{ view: 'releases', cursor: '../x' }, 'cursor'], [{ view: 'attempts', status: 'failed' }, 'status'],
      [{ view: 'preview', filter: 'held' }, 'filter'], [{ view: 'preview', cursor: 'garbage' }, 'cursor']] as Array<[Record<string, string>, string]>) {
      expect(parseParams(q(o)), JSON.stringify(o)).toMatchObject({ ok: false, field })
    }
  })
})

describe('composite index coverage (STATIC — the emulator does not enforce composite indexes)', () => {
  const declared = (JSON.parse(src('firestore.indexes.json')) as { indexes: Array<{ collectionGroup: string; queryScope: string; fields: Array<{ fieldPath: string; order?: string }> }> }).indexes
  const has = (g: string, f: Array<[string, string]>) => declared.some(i => i.collectionGroup === g && i.queryScope === 'COLLECTION' && JSON.stringify(i.fields.map(x => [x.fieldPath, x.order])) === JSON.stringify(f))
  const s = src('lib/settlements/releaseManagement.ts')
  it('every multi-field query shape maps to a declared index', () => {
    // runs / latest successful run: action in […] newest first
    expect(s).toContain(".where('action', 'in', ")
    expect(has('adminAuditLogs', [['action', 'ASCENDING'], ['createdAt', 'DESCENDING']])).toBe(true)
    // attempts by status, newest attempt first — the ONE new index of this phase
    expect(s).toContain("col.where('status', '==', status)).orderBy('lastAttemptAt', 'desc')")
    expect(has('settlementReleaseAttempts', [['status', 'ASCENDING'], ['lastAttemptAt', 'DESCENDING']])).toBe(true)
    // the organizer's open clawback debt (the release job's own query shape)
    expect(s).toContain(".where('organizerUid', '==', o).where('status', 'in', ['open', 'partially_recovered']).orderBy('createdAt', 'desc')")
    expect(has('walletClawbacks', [['organizerUid', 'ASCENDING'], ['status', 'ASCENDING'], ['createdAt', 'DESCENDING']])).toBe(true)
    // the preview: the release job's own query (status, releaseStatus, paidAt)
    expect(has('platformTransactions', [['status', 'ASCENDING'], ['releaseStatus', 'ASCENDING'], ['paidAt', 'ASCENDING']])).toBe(true)
    // single-field orders (automatic indexes): releases by releasedAt, all attempts by lastAttemptAt
    expect(s).toContain("adminDb.collection(RELEASES).orderBy('releasedAt', 'desc')")
  })
})

describe('read-only; the existing release job and calculations reused (SOURCE TEXT — not a runtime test)', () => {
  const files = ['lib/settlements/releaseManagement.ts', 'lib/settlements/releaseManagementRules.ts', 'app/api/admin/finance/release-management/route.ts']
  const firestoreWrite = /\.doc\([^)]*\)\s*\.(set|update|delete|create)\(|\.collection\([^)]*\)\s*\.add\(|\b(tx|t|txn|batch|ref|docRef)\.(set|update|delete|create)\(|runTransaction|\.batch\(\)|bulkWriter|FieldValue/
  it('no Firestore write; no release / payout / refund / hold-resolution module', () => {
    for (const f of files) {
      expect(src(f), f).not.toMatch(firestoreWrite)
      expect(src(f), f).not.toMatch(/releaseEligibleFunds|lib\/settlements\/releaseFunds|recordReleaseFailure|resolveReleaseAttempt|sweepConfirmedReleaseEvidence|markPaid|confirmedTransfer'|refundHoldReview|clawbackService|lib\/payments\/razorpay/)
    }
  })
  it('the route is GET-only, Super Admin gated, no-store', () => {
    const r = src('app/api/admin/finance/release-management/route.ts')
    expect(r).toContain('requireSuperAdmin(req)'); expect(r).toMatch(/export async function GET\(/)
    expect(r).not.toMatch(/export (async )?function (POST|PUT|PATCH|DELETE)/); expect(r).toContain("'Cache-Control': 'no-store'")
  })
  it('reuses the preview, the release-job amount and the P2.1B metrics — no alternative release amount', () => {
    const s = src('lib/settlements/releaseManagement.ts')
    for (const name of ['computeReleasePreview()', 'readPreviewRows(cutoff)', "ledgerPart('held'", "ledgerPart('pending'", 'readDisputeOnlyHeld()', 'readReleasedMetric(range)', 'readRecoveredDebtMetric(range)', 'readReleaseFailuresMetric()', 'releasableAmountPaise(l)']) expect(s, name).toContain(name)
    const pv = src('lib/settlements/releasePreview.ts')
    expect(pv).toContain('readPreviewRows(cutoff),')                                    // computeReleasePreview aggregates the same rows
    expect(pv).toContain('decideApprovalForRows(eligibleSnap.docs.map(')
    expect(src('lib/settlements/releaseFunds.ts')).not.toMatch(/releaseManagement|readPreviewRows/)   // the job is unchanged
  })
  it('the page offers no release action — it points to the existing audited workflow', () => {
    const ui = src('app/(admin)/admin/finance/release-management/PageClient.tsx')
    expect(ui).not.toMatch(/method:\s*'(POST|PUT|PATCH|DELETE)'|release-funds|\/api\/admin\/settlements\//)
    expect(ui).toContain('Run release — disabled here')
    expect(ui).toMatch(/<button type="button" disabled aria-disabled="true"/)
    expect(ui).toContain('A run is never retried automatically from here.')
  })
  it('navigation has the Release Management entry under Finance', () => {
    const nav = src('config/navigation.ts')
    expect(nav).toContain("ADMIN_RELEASE_MANAGEMENT:    '/admin/finance/release-management'")
    expect(nav).toContain("{ label: 'Release Management', href: ROUTES.ADMIN_RELEASE_MANAGEMENT")
  })
})

describe('overview sections fail on their own (P2.1E — found by the emulator test)', () => {
  it('every overview section read is an async function with its own try (a synchronous throw fails that section only)', () => {
    const s = src('lib/settlements/releaseManagement.ts')
    expect(s).toContain('each section is an async function with its own try')
    for (const name of ['scheduledP', 'latestSuccessP', 'latestReleasesP', 'settingsP']) expect(s, name).toContain(`const ${name} = (async (): Promise<`)
    expect(s).not.toMatch(/\.get\(\)\.then\(/)
  })
})

describe('indicative balance check — the job’s oldest-first use of each organizer’s pending balance (P2.1E review)', () => {
  type W = import('@/lib/settlements/releaseManagementRules').WalletSnapshot
  const ok = (p: unknown): W => ({ state: 'ok', pendingPaise: p })
  const row = (id: string, org: string | null, jobAmount: number, eligible = true) => ({ id, organizerUid: org, eligible, jobAmount })
  it('each row fits the initial balance alone, together they do not: the OLDEST is covered, the later one is refused', async () => {
    const { simulateReleaseOrder } = await import('@/lib/settlements/releaseManagementRules')
    const wallets = new Map([['o', ok(6_000)]])
    const sim = simulateReleaseOrder([row('older', 'o', 4_000), row('later', 'o', 3_000)], wallets)
    expect(4_000).toBeLessThanOrEqual(6_000); expect(3_000).toBeLessThanOrEqual(6_000); expect(4_000 + 3_000).toBeGreaterThan(6_000)
    expect(sim.get('older')).toEqual({ outcome: 'covered', remainingBeforePaise: 6_000, remainingAfterPaise: 2_000 })
    expect(sim.get('later')).toEqual({ outcome: 'insufficient', remainingBeforePaise: 2_000, remainingAfterPaise: 2_000 })
    expect(wallets.get('o')).toEqual(ok(6_000))                                                         // the snapshot is never changed
  })
  it('a refused row consumes nothing — a later, smaller row can still be covered (the job continues past a refusal)', async () => {
    const { simulateReleaseOrder } = await import('@/lib/settlements/releaseManagementRules')
    const sim = simulateReleaseOrder([row('a', 'o', 4_000), row('b', 'o', 5_000), row('c', 'o', 1_500)], new Map([['o', ok(6_000)]]))
    expect([sim.get('a')!.outcome, sim.get('b')!.outcome, sim.get('c')!.outcome]).toEqual(['covered', 'insufficient', 'covered'])
    expect(sim.get('c')).toMatchObject({ remainingBeforePaise: 2_000, remainingAfterPaise: 500 })
  })
  it('withheld rows and other organizers do not touch a balance; each organizer has its own', async () => {
    const { simulateReleaseOrder } = await import('@/lib/settlements/releaseManagementRules')
    const sim = simulateReleaseOrder([row('h', 'o', 9_000, false), row('x', 'p', 5_000), row('a', 'o', 5_000)], new Map([['o', ok(5_000)], ['p', ok(5_000)]]))
    expect(sim.get('h')!.outcome).toBe('withheld')
    expect(sim.get('x')).toMatchObject({ outcome: 'covered', remainingAfterPaise: 0 })
    expect(sim.get('a')).toMatchObject({ outcome: 'covered', remainingBeforePaise: 5_000 })
  })
  it('the job’s other refusals, in its order: no wallet, invalid amount (consumes nothing), insufficient before the clawback limit', async () => {
    const { simulateReleaseOrder } = await import('@/lib/settlements/releaseManagementRules')
    const sim = simulateReleaseOrder(
      [row('nw', 'none', 100), row('bad', 'o', Number.NaN), row('frac', 'o', 10.5), row('big', 'c', 9_999), row('fits', 'c', 100), row('ok', 'o', 1_000)],
      new Map([['none', { state: 'missing' }], ['o', ok(1_000)], ['c', ok(500)]]), new Set(['c']))
    expect(sim.get('nw')!.outcome).toBe('no_wallet')
    expect(sim.get('bad')!.outcome).toBe('invalid_amount'); expect(sim.get('frac')!.outcome).toBe('invalid_amount')
    expect(sim.get('big')!.outcome).toBe('insufficient')                                               // INSUFFICIENT is checked first
    expect(sim.get('fits')!.outcome).toBe('clawback_limit')
    expect(sim.get('ok')).toMatchObject({ outcome: 'covered', remainingBeforePaise: 1_000 })            // invalid rows consumed nothing
  })
  it('a balance that cannot be read reliably is NOT ASSESSED — never claimed as covered', async () => {
    const { simulateReleaseOrder } = await import('@/lib/settlements/releaseManagementRules')
    const sim = simulateReleaseOrder([row('u', 'u', 1), row('s', 's', 1), row('n', 'n', 1), row('z', null, 1)],
      new Map<string, W>([['u', { state: 'unreadable' }], ['s', ok('5000')], ['n', ok(null)]]))
    for (const id of ['u', 's', 'n', 'z']) expect(sim.get(id)!.outcome, id).toBe('balance_unknown')
  })
  it('the preview simulates EVERY scanned row in the job’s order, from a read-only wallet snapshot; never imports the job', () => {
    const s = src('lib/settlements/releaseManagement.ts')
    expect(s).toContain('const sim = simulateReleaseOrder(\n    rows.map(r => ({ id: r.id, organizerUid: str(r.data.organizerUid), eligible: r.classification === \'eligible\', jobAmount: jobAmountOf(r.data) })),')
    expect(s).toContain("adminDb.collection('organizerRevenueWallets').doc(o)")
    expect(s).toContain("state: simCounts.balance_unknown.rows || !complete || contextIssue ? 'incomplete' : 'exact'")
    expect(s).not.toMatch(/lib\/settlements\/releaseFunds|RELEASE_RUN_BUDGET_MS/)
    const ui = src('app/(admin)/admin/finance/release-management/PageClient.tsx')
    expect(ui).toContain('Indicative balance check — not a guarantee')
    expect(ui).toContain('Nothing is reserved or changed')
  })
})
