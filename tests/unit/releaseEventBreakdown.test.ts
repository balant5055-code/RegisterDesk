// Release Engine — event-wise eligible funds breakdown: the PURE grouping (lib/settlements/releaseBreakdown.ts
// buildReleaseBreakdown) and SOURCE-TEXT pins (read-only; the existing global release unchanged; Super Admin only).
// Behaviour on real Firestore with the real release job: tests/emulator/releaseEventBreakdown.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

const { buildReleaseBreakdown, usableDocId } = await import('@/lib/settlements/releaseBreakdown')
const { summarizePreviewRows } = await import('@/lib/settlements/releasePreview')
type Lookups = Parameters<typeof buildReleaseBreakdown>[0]['lookups']
type Row = Parameters<typeof buildReleaseBreakdown>[0]['rows'][number]

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const code = (p: string) => src(p).replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter(l => !l.trim().startsWith('//')).join('\n')

const NOW = Date.UTC(2026, 10, 12, 12, 0, 0)
const HOLD = 48 * 3_600_000
const ts = (ms: number) => ({ toMillis: () => ms })
let seq = 0
function row(o: { entityId?: unknown; entityType?: unknown; organizerUid?: unknown; amount?: number; net?: number; ageH?: number; cls?: Row['classification']; extra?: Record<string, unknown> } = {}): Row {
  const id = `ptx_${String(++seq).padStart(5, '0')}`
  const net = o.net ?? o.amount ?? 1_000
  return {
    id, amountPaise: o.amount ?? net, classification: o.cls ?? 'eligible',
    data: {
      entityType: 'entityType' in o ? o.entityType : 'event', entityId: 'entityId' in o ? o.entityId : 'ev-a',
      organizerUid: 'organizerUid' in o ? o.organizerUid : 'org-1',
      sourceId: `reg-${seq}`, sourceType: 'registration', payerName: 'Asha Rao', payerEmail: 'asha@example.com',
      grossAmountPaise: net + 100, platformFeeTotalPaise: 60, gatewayFeeEstimatePaise: 40, netSettlementPaise: net,
      status: 'completed', releaseStatus: 'pending', paidAt: ts(NOW - (o.ageH ?? 72) * 3_600_000), ...o.extra,
    },
  }
}
const fact = (name: string | null, ownerUid: string | null = null) => ({ exists: true, name, ownerUid })
const missing = { exists: false, name: null, ownerUid: null }
const lookups = (entities: Record<string, ReturnType<typeof fact>>, organizers: Record<string, ReturnType<typeof fact>>): Lookups =>
  ({ entities: new Map(Object.entries(entities)), organizers: new Map(Object.entries(organizers)) })
const build = (rows: Row[], l: Lookups, complete = true) => buildReleaseBreakdown({ rows, complete, lookups: l, nowMs: NOW, cutoffMs: NOW - HOLD })

const L = lookups(
  { 'event:ev-a': fact('City Marathon', 'org-1'), 'event:ev-b': fact('Night Run', 'org-1'), 'event:ev-c': fact('Tech Summit', 'org-2'), 'campaign:cmp-1': fact('Clean River', 'org-2') },
  { 'org-1': fact('Runners Club'), 'org-2': fact('Summit Co') },
)

describe('grouping', () => {
  it('groups by the actual event — two events of one organizer are two groups; several organizers; campaigns separate', () => {
    const rows = [
      row({ entityId: 'ev-a', amount: 5_000 }), row({ entityId: 'ev-a', amount: 3_000 }),
      row({ entityId: 'ev-b', amount: 2_000 }),
      row({ entityId: 'ev-c', organizerUid: 'org-2', amount: 9_000 }),
      row({ entityId: 'cmp-1', entityType: 'campaign', organizerUid: 'org-2', amount: 700, extra: { sourceType: 'donation' } }),
    ]
    const b = build(rows, L)
    expect(b.groups.map(g => [g.kind, g.entityId, g.organizerUid, g.transactions, g.amountPaise])).toEqual([
      ['event', 'ev-c', 'org-2', 1, 9_000], ['event', 'ev-a', 'org-1', 2, 8_000], ['event', 'ev-b', 'org-1', 1, 2_000], ['campaign', 'cmp-1', 'org-2', 1, 700],
    ])
    const a = b.groups.find(g => g.entityId === 'ev-a')!
    expect(a).toMatchObject({ entityName: 'City Marathon', organizerName: 'Runners Club' })
    expect(a.rows.map(r => r.id)).toEqual([rows[0].id, rows[1].id])                       // the job's order kept
    expect(b.totals).toMatchObject({ eligibleEvents: 3, eligibleCampaigns: 1, eligibleTransactions: 5, eligibleAmountPaise: 19_700, unmappedTransactions: 0 })
  })

  it('oldest / latest eligible dates per event; eligible-since = paid + the hold in force', () => {
    const rows = [row({ ageH: 100 }), row({ ageH: 60 }), row({ ageH: 49 })]
    const g = build(rows, L).groups[0]
    expect(g.oldestPaidAt).toBe(new Date(NOW - 100 * 3_600_000).toISOString())
    expect(g.latestPaidAt).toBe(new Date(NOW - 49 * 3_600_000).toISOString())
    expect(g.rows[0].eligibleAt).toBe(new Date(NOW - 100 * 3_600_000 + HOLD).toISOString())
  })

  it('row detail: gross, fees (actual over estimate), refund reversals, the job’s releasable amount; no payer data', () => {
    const r1 = row({ net: 1_000, amount: 750, extra: { gatewayFeeActualPaise: 38 } })
    const b = build([r1, row()], L)
    const out = b.groups[0].rows.find(x => x.id === r1.id)!
    expect(out).toMatchObject({ reference: r1.data.sourceId, grossPaise: 1_100, platformFeePaise: 60, gatewayFeePaise: 38, gatewayFeeSource: 'actual', netSettlementPaise: 1_000, refundReversalsPaise: 250, releasablePaise: 750, releaseStatus: 'pending' })
    expect(b.groups[0].rows[1]).toMatchObject({ gatewayFeePaise: 40, gatewayFeeSource: 'estimate', refundReversalsPaise: 0 })
    const json = JSON.stringify(b)
    expect(json).not.toContain('asha@example.com')
    expect(json).not.toContain('Asha Rao')
  })
})

describe('reconciliation — Σ groups = the Release Engine totals (summarizePreviewRows, the tiles’ own function)', () => {
  it('withheld rows are excluded exactly as the tiles exclude them', () => {
    const rows = [row({ amount: 4_000 }), row({ amount: 1_000, cls: 'dispute_held' }), row({ amount: 2_000, cls: 'awaiting_approval' }), row({ amount: 500, cls: 'integrity' }), row({ entityId: 'ev-c', organizerUid: 'org-2', amount: 3_000 })]
    const b = build(rows, L)
    const s = summarizePreviewRows(rows)
    expect(b.totals.eligibleTransactions).toBe(s.eligibleCount)
    expect(b.totals.eligibleAmountPaise).toBe(s.eligiblePaise)
    expect(b.reconciliation).toEqual({ groupTransactions: 2, groupAmountPaise: 7_000, reconciled: true })
    expect(b.withheld).toEqual(s.withheld)
  })

  it('zero eligible transactions: no groups, exact zeros, reconciled', () => {
    const b = build([row({ cls: 'awaiting_approval' })], L)
    expect(b.groups).toEqual([])
    expect(b.totals).toMatchObject({ eligibleTransactions: 0, eligibleAmountPaise: 0, eligibleEvents: 0 })
    expect(b.reconciliation.reconciled).toBe(true)
    expect(build([], L)).toMatchObject({ groups: [], state: 'exact', reconciliation: { reconciled: true } })
  })

  it('a large dataset (2,000 rows over 150 events, 40 organizers) reconciles to the paisa', () => {
    const ents: Record<string, ReturnType<typeof fact>> = {}, orgs: Record<string, ReturnType<typeof fact>> = {}
    const rows: Row[] = []
    for (let i = 0; i < 2_000; i++) {
      const e = i % 150, o = e % 40
      ents[`event:ev-${e}`] = fact(`Event ${e}`, `org-${o}`); orgs[`org-${o}`] = fact(`Org ${o}`)
      rows.push(row({ entityId: `ev-${e}`, organizerUid: `org-${o}`, amount: 1 + ((i * 7919) % 100_000), cls: i % 13 === 0 ? 'integrity' : 'eligible' }))
    }
    const b = build(rows, lookups(ents, orgs), false)
    const s = summarizePreviewRows(rows)
    expect(b.groups).toHaveLength(150)
    expect(b.reconciliation).toEqual({ groupTransactions: s.eligibleCount, groupAmountPaise: s.eligiblePaise, reconciled: true })
    expect(b.groups.reduce((t, g) => t + g.rows.length, 0)).toBe(s.eligibleCount)
    expect(new Set(b.groups.flatMap(g => g.rows.map(r => r.id))).size).toBe(s.eligibleCount)   // no row twice
    expect(b.state).toBe('incomplete')                                                            // capped scan → lower bounds
    for (let i = 1; i < b.groups.length; i++) expect(b.groups[i - 1].amountPaise).toBeGreaterThanOrEqual(b.groups[i].amountPaise)
  })
})

describe('Unmapped / Data issue — never silently omitted', () => {
  it('missing / malformed references and missing records go to one data-issue group, first, with reasons', () => {
    const rows = [
      row({ amount: 1_000 }),
      row({ entityId: undefined, amount: 11 }), row({ entityId: 'a/b', amount: 12 }), row({ entityType: 'other', amount: 13 }),
      row({ organizerUid: '', amount: 14 }), row({ organizerUid: null, amount: 15 }),
      row({ entityId: 'ev-gone', amount: 16 }), row({ entityId: 'ev-x', organizerUid: 'org-gone', amount: 17 }),
      row({ entityId: 'ev-c', organizerUid: 'org-1', amount: 18 }),       // ev-c belongs to org-2
    ]
    const l = lookups({ ...Object.fromEntries((L.entities as Map<string, ReturnType<typeof fact>>).entries()), 'event:ev-gone': missing, 'event:ev-x': fact('X', 'org-gone') },
      { ...Object.fromEntries((L.organizers as Map<string, ReturnType<typeof fact>>).entries()), 'org-gone': missing })
    const b = build(rows, l)
    expect(b.groups[0].kind).toBe('unmapped')
    const issues = Object.fromEntries(b.groups[0].rows.map(r => [r.releasablePaise, r.issue]))
    expect(issues).toEqual({
      11: 'missing_entity_reference', 12: 'missing_entity_reference', 13: 'missing_entity_reference',
      14: 'missing_organizer_reference', 15: 'missing_organizer_reference',
      16: 'event_not_found', 17: 'organizer_not_found', 18: 'organizer_differs_from_owner',
    })
    expect(b.totals.unmappedTransactions).toBe(8)
    expect(b.reconciliation).toMatchObject({ groupTransactions: 9, groupAmountPaise: 1_000 + 11 + 12 + 13 + 14 + 15 + 16 + 17 + 18, reconciled: true })
  })

  it('one event crediting two organizers (owner unknown): every row of that event is a data issue', () => {
    const l = lookups({ 'event:ev-z': fact('Z', null) }, { 'org-1': fact('A'), 'org-2': fact('B') })
    const b = build([row({ entityId: 'ev-z', organizerUid: 'org-1' }), row({ entityId: 'ev-z', organizerUid: 'org-2' })], l)
    expect(b.groups).toHaveLength(1)
    expect(b.groups[0].rows.map(r => r.issue)).toEqual(['multiple_organizers_for_entity', 'multiple_organizers_for_entity'])
  })

  it('records that could NOT be read: rows stay grouped by reference (unreadable ≠ missing) and the response says so', () => {
    const b = build([row(), row({ entityId: 'ev-b' })], { entities: null, organizers: null })
    expect(b.groups.map(g => g.kind)).toEqual(['event', 'event'])
    expect(b.groups[0]).toMatchObject({ entityName: null, organizerName: null })
    expect(b.issues.join(' ')).toMatch(/could not be read/)
    expect(b.reconciliation.reconciled).toBe(true)
  })

  it('usableDocId rejects what cannot name a document', () => {
    for (const bad of ['', '  ', 'a/b', '.', '..', 'x'.repeat(1501), 7, null, undefined]) expect(usableDocId(bad)).toBeNull()
    expect(usableDocId('city-marathon-2026')).toBe('city-marathon-2026')
  })
})

describe('source pins — read-only, the existing release unchanged, Super Admin only', () => {
  it('the breakdown reads the preview’s own rows and totals; nothing re-derives eligibility or the amount', () => {
    const b = code('lib/settlements/releaseBreakdown.ts')
    expect(b).toContain('await readPreviewRows(cutoff)')
    expect(b).toContain('summarizePreviewRows(rows)')
    expect(b).not.toMatch(/releasableAmountPaise\(|decideApprovalForRows|where\('paidAt'/)
    // no Firestore write: Firestore is touched only through getAll and doc references; every .set( is an in-memory Map
    expect(b).not.toMatch(/\.(update|delete|create)\(|collection\([^)]*\)\.add\(|runTransaction|batch\(\)|bulkWriter|FieldValue/)
    expect([...b.matchAll(/(\w+)\.set\(/g)].map(m => m[1]).filter(r => !['orgsByEntity', 'groups', 'm'].includes(r))).toEqual([])
    expect([...b.matchAll(/adminDb\.(\w+)/g)].map(m => m[1]).filter(x => x !== 'getAll' && x !== 'collection')).toEqual([])
    expect(code('lib/settlements/releasePreview.ts')).toContain('= summarizePreviewRows(preview.rows)')   // the tiles use the same function
  })
  it('the route is GET-only and Super Admin–gated; a failure is a 500, never an empty breakdown', () => {
    const r = code('app/api/admin/finance/release-breakdown/route.ts')
    expect(r).toContain('await requireSuperAdmin(req)')
    expect(r).not.toMatch(/export async function (POST|PUT|PATCH|DELETE)/)
    expect(r).toContain('status: 500')
  })
  it('the panel only reads; the global release action and the release job are untouched', () => {
    const ui = code('components/admin/ReleaseEligibleBreakdownPanel.tsx')
    expect(ui).not.toMatch(/method:\s*'(POST|PUT|PATCH|DELETE)'|release-funds/)
    const page = code('app/(admin)/admin/finance/PageClient.tsx')
    expect(page).toContain("fetch('/api/admin/finance/release-funds', {")
    expect(page).toContain('Release Eligible Funds')
    expect(page).toContain('<ReleaseEligibleBreakdownPanel preview={releasePreview}')
    expect(code('lib/settlements/releaseFunds.ts')).not.toMatch(/releaseBreakdown|summarizePreviewRows/)
  })
})
