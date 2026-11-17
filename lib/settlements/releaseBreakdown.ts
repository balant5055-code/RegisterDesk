// Release Engine — EVENT-WISE breakdown of the eligible funds. READ-ONLY, server-only: no write of any kind (no wallet,
// ledger, release record, attempt or payout state is touched) and no release action — the release stays the existing
// global POST /api/admin/finance/release-funds.
//
// Exactly the preview's rows: readPreviewRows(cutoff) — the release job's own query, order (paidAt ascending), bound
// (PREVIEW_SCAN_CAP) and rules (dispute holds, then decideApprovalForRows) — and the job's own amount per row
// (releasableAmountPaise, already on each PreviewRow). The totals are summarizePreviewRows over the SAME rows, the
// function the Release Engine tiles (computeReleasePreview) use, so Σ groups = the totals by construction; the
// reconciliation is still computed and returned, never assumed. Nothing here re-derives eligibility or an amount.
//
// Grouping: by the row's own entity (entityType + entityId) — an event or a donation campaign — never by organizer
// alone, so two events of one organizer are two groups. A row whose references cannot be trusted is never dropped: it
// goes to ONE "Unmapped / Data issue" group with its reason —
//   missing_entity_reference · missing_organizer_reference   the reference is absent or not a usable document id
//   event_not_found · campaign_not_found · organizer_not_found the referenced record does not exist
//   organizer_differs_from_owner                             the event / campaign belongs to another organizer
//   multiple_organizers_for_entity                           rows of one event credit more than one organizer
// When the names / records cannot be READ, rows stay grouped by their references and the response says so (`issues`)
// — an unreadable record is not evidence that it is missing.
//
// Privacy: the payer's name and email (denormalized on the ledger row) are NOT returned — only the registration /
// donation reference.

import { adminDb } from '@/lib/firebase/admin'
import {
  readPreviewRows, releaseCutoff, summarizePreviewRows, PREVIEW_SCAN_CAP, type PreviewRow,
} from '@/lib/settlements/releasePreview'

export type BreakdownIssue =
  | 'missing_entity_reference' | 'missing_organizer_reference'
  | 'event_not_found' | 'campaign_not_found' | 'organizer_not_found'
  | 'organizer_differs_from_owner' | 'multiple_organizers_for_entity'

export interface BreakdownRow {
  /** the ledger row id (platformTransactions) */
  id: string
  /** the registration / donation id — the transaction reference */
  reference: string | null
  sourceType: 'registration' | 'donation' | null
  entityType: 'event' | 'campaign' | null
  entityId: string | null
  organizerUid: string | null
  grossPaise: number | null
  platformFeePaise: number | null
  /** what the gateway charged (actual when recorded, else the estimate — the ledger's own fallback) */
  gatewayFeePaise: number | null
  gatewayFeeSource: 'actual' | 'estimate' | null
  /** the row's recorded net settlement */
  netSettlementPaise: number | null
  /** refund reversals already taken off this row (net − releasable, when positive) */
  refundReversalsPaise: number
  /** what the release job releases for this row (releasableAmountPaise — the preview's own amount) */
  releasablePaise: number
  /** the ledger-credit (capture) time the hold runs from */
  paidAt: string | null
  /** paidAt + the hold period in force for this snapshot */
  eligibleAt: string | null
  releaseStatus: string | null
  issue: BreakdownIssue | null
}

export interface BreakdownGroup {
  /** stable key: `event:<id>:<organizer>` · `campaign:<id>:<organizer>` · `unmapped` */
  key: string
  kind: 'event' | 'campaign' | 'unmapped'
  entityId: string | null
  entityName: string | null
  organizerUid: string | null
  organizerName: string | null
  transactions: number
  amountPaise: number
  oldestPaidAt: string | null
  latestPaidAt: string | null
  /** the group's rows in the release job's order (paidAt ascending) */
  rows: BreakdownRow[]
}

export interface ReleaseBreakdownResponse {
  generatedAt: string
  /** rows paid at or before this instant have served the hold */
  cutoff: string
  /** 'incomplete': more rows match than one preview evaluates — every figure is a LOWER BOUND (as the tiles say) */
  state: 'exact' | 'incomplete'
  scannedTransactions: number
  scanCap: number
  totals: { eligibleTransactions: number; eligibleAmountPaise: number; eligibleEvents: number; eligibleCampaigns: number; unmappedTransactions: number }
  /** Σ of the groups against the totals — computed, never assumed */
  reconciliation: { groupTransactions: number; groupAmountPaise: number; reconciled: boolean }
  withheld: ReturnType<typeof summarizePreviewRows>['withheld']
  /** the "Unmapped / Data issue" group first (when present), then by eligible amount, largest first */
  groups: BreakdownGroup[]
  issues: string[]
}

/** A referenced record as read: absent → { exists: false }. The whole map is null when the reads FAILED. */
export interface RecordFact { exists: boolean; name: string | null; ownerUid: string | null }
export interface BreakdownLookups {
  entities: ReadonlyMap<string, RecordFact> | null   // key `event:<id>` · `campaign:<id>`
  organizers: ReadonlyMap<string, RecordFact> | null // key uid
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})
/** A string that can name a Firestore document (no slash, not '.' / '..', within the id length limit). */
export const usableDocId = (v: unknown): string | null => {
  const s = str(v)
  return s && s.length <= 1500 && !s.includes('/') && s !== '.' && s !== '..' ? s : null
}
const millisOf = (v: unknown): number | null => {
  const t = v as { toMillis?: () => number; seconds?: unknown; nanoseconds?: unknown } | null
  if (t && typeof t.toMillis === 'function') return t.toMillis()
  if (t && typeof t.seconds === 'number') return t.seconds * 1000 + Math.floor((typeof t.nanoseconds === 'number' ? t.nanoseconds : 0) / 1e6)
  return null
}
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())
export const entityKeyOf = (type: 'event' | 'campaign', id: string) => `${type}:${id}`

/** The references of one row, as the breakdown can use them. */
export function rowRefs(data: Record<string, unknown>): { entityType: 'event' | 'campaign' | null; entityId: string | null; organizerUid: string | null } {
  const t = data.entityType
  return { entityType: t === 'event' || t === 'campaign' ? t : null, entityId: usableDocId(data.entityId), organizerUid: usableDocId(data.organizerUid) }
}

/**
 * PURE — the breakdown of the classified preview rows. `rows` are readPreviewRows' rows (every classification; only the
 * ELIGIBLE ones are grouped — the withheld ones are what the tiles exclude too). `holdMs` = now − cutoff.
 */
export function buildReleaseBreakdown(input: {
  rows: ReadonlyArray<Pick<PreviewRow, 'id' | 'data' | 'amountPaise' | 'classification'>>
  complete: boolean
  lookups: BreakdownLookups
  nowMs: number
  cutoffMs: number
}): ReleaseBreakdownResponse {
  const { rows, lookups } = input
  const holdMs = input.nowMs - input.cutoffMs
  const summary = summarizePreviewRows(rows)
  const issues: string[] = []
  if (!lookups.entities) issues.push('Event and campaign records could not be read — names are not shown and missing records cannot be detected.')
  if (!lookups.organizers) issues.push('Organizer records could not be read — names are not shown and missing organizers cannot be detected.')

  const out = (r: Pick<PreviewRow, 'id' | 'data' | 'amountPaise'>, issue: BreakdownIssue | null): BreakdownRow => {
    const d = r.data
    const refs = rowRefs(d)
    const paidMs = millisOf(d.paidAt)
    const net = num(d.netSettlementPaise)
    const actual = num(d.gatewayFeeActualPaise), estimate = num(d.gatewayFeeEstimatePaise)
    const st = d.sourceType
    return {
      id: r.id, reference: str(d.sourceId), sourceType: st === 'registration' || st === 'donation' ? st : null,
      entityType: refs.entityType, entityId: refs.entityId ?? str(d.entityId), organizerUid: refs.organizerUid ?? str(d.organizerUid),
      grossPaise: num(d.grossAmountPaise), platformFeePaise: num(d.platformFeeTotalPaise),
      gatewayFeePaise: actual ?? estimate, gatewayFeeSource: actual !== null ? 'actual' : estimate !== null ? 'estimate' : null,
      netSettlementPaise: net, refundReversalsPaise: net !== null && net > r.amountPaise ? net - r.amountPaise : 0,
      releasablePaise: r.amountPaise,
      paidAt: iso(paidMs), eligibleAt: iso(paidMs === null ? null : paidMs + holdMs),
      releaseStatus: str(d.releaseStatus), issue,
    }
  }

  // 1 · each eligible row: a data issue, or its entity + organizer
  const eligible = rows.filter(r => r.classification === 'eligible')
  const unmapped: BreakdownRow[] = []
  const mapped: Array<{ row: typeof eligible[number]; type: 'event' | 'campaign'; entityId: string; organizerUid: string }> = []
  for (const r of eligible) {
    const { entityType, entityId, organizerUid } = rowRefs(r.data)
    if (!entityType || !entityId) { unmapped.push(out(r, 'missing_entity_reference')); continue }
    if (!organizerUid) { unmapped.push(out(r, 'missing_organizer_reference')); continue }
    const ent = lookups.entities?.get(entityKeyOf(entityType, entityId))
    if (lookups.entities && ent && !ent.exists) { unmapped.push(out(r, entityType === 'event' ? 'event_not_found' : 'campaign_not_found')); continue }
    const org = lookups.organizers?.get(organizerUid)
    if (lookups.organizers && org && !org.exists) { unmapped.push(out(r, 'organizer_not_found')); continue }
    if (ent?.exists && ent.ownerUid && ent.ownerUid !== organizerUid) { unmapped.push(out(r, 'organizer_differs_from_owner')); continue }
    mapped.push({ row: r, type: entityType, entityId, organizerUid })
  }

  // 2 · one entity's money must credit one organizer — otherwise every row of that entity is a data issue
  const orgsByEntity = new Map<string, Set<string>>()
  for (const m of mapped) {
    const k = entityKeyOf(m.type, m.entityId)
    if (!orgsByEntity.has(k)) orgsByEntity.set(k, new Set())
    orgsByEntity.get(k)!.add(m.organizerUid)
  }

  // 3 · the groups (rows stay in the job's order: readPreviewRows returns paidAt ascending)
  const groups = new Map<string, BreakdownGroup>()
  for (const m of mapped) {
    const ek = entityKeyOf(m.type, m.entityId)
    if ((orgsByEntity.get(ek)?.size ?? 0) > 1) { unmapped.push(out(m.row, 'multiple_organizers_for_entity')); continue }
    const key = `${ek}:${m.organizerUid}`
    let g = groups.get(key)
    if (!g) {
      g = {
        key, kind: m.type, entityId: m.entityId, entityName: lookups.entities?.get(ek)?.name ?? null,
        organizerUid: m.organizerUid, organizerName: lookups.organizers?.get(m.organizerUid)?.name ?? null,
        transactions: 0, amountPaise: 0, oldestPaidAt: null, latestPaidAt: null, rows: [],
      }
      groups.set(key, g)
    }
    g.rows.push(out(m.row, null))
  }
  if (unmapped.length) {
    groups.set('unmapped', {
      key: 'unmapped', kind: 'unmapped', entityId: null, entityName: null, organizerUid: null, organizerName: null,
      transactions: 0, amountPaise: 0, oldestPaidAt: null, latestPaidAt: null,
      rows: unmapped.sort((a, b) => (a.paidAt ?? '').localeCompare(b.paidAt ?? '') || a.id.localeCompare(b.id)),
    })
  }
  for (const g of groups.values()) {
    g.transactions = g.rows.length
    g.amountPaise = g.rows.reduce((t, x) => t + x.releasablePaise, 0)
    const times = g.rows.map(x => x.paidAt).filter((x): x is string => !!x).sort()
    g.oldestPaidAt = times[0] ?? null
    g.latestPaidAt = times[times.length - 1] ?? null
  }

  const list = [...groups.values()].sort((a, b) =>
    (a.kind === 'unmapped' ? -1 : 0) - (b.kind === 'unmapped' ? -1 : 0) || b.amountPaise - a.amountPaise || a.key.localeCompare(b.key))
  const groupTransactions = list.reduce((t, g) => t + g.transactions, 0)
  const groupAmountPaise = list.reduce((t, g) => t + g.amountPaise, 0)
  const reconciled = groupTransactions === summary.eligibleCount && groupAmountPaise === summary.eligiblePaise
  if (!reconciled) issues.push('The breakdown does not add up to the eligible totals — do not rely on it; report this.')

  return {
    generatedAt: iso(input.nowMs)!, cutoff: iso(input.cutoffMs)!,
    state: input.complete ? 'exact' : 'incomplete', scannedTransactions: rows.length, scanCap: PREVIEW_SCAN_CAP,
    totals: {
      eligibleTransactions: summary.eligibleCount, eligibleAmountPaise: summary.eligiblePaise,
      eligibleEvents: list.filter(g => g.kind === 'event').length, eligibleCampaigns: list.filter(g => g.kind === 'campaign').length,
      unmappedTransactions: unmapped.length,
    },
    reconciliation: { groupTransactions, groupAmountPaise, reconciled },
    withheld: summary.withheld,
    groups: list,
    issues,
  }
}

/** Reads the referenced records in batches of 100 (getAll); a failed read is null — never "missing". */
async function readFacts<K extends string>(
  keys: K[], ref: (k: K) => FirebaseFirestore.DocumentReference, fact: (d: Record<string, unknown>) => Omit<RecordFact, 'exists'>,
): Promise<Map<K, RecordFact> | null> {
  const m = new Map<K, RecordFact>()
  try {
    for (let i = 0; i < keys.length; i += 100) {
      const batch = keys.slice(i, i + 100)
      const snaps = await adminDb.getAll(...batch.map(ref))
      snaps.forEach((s, j) => m.set(batch[j], s.exists ? { exists: true, ...fact(s.data() ?? {}) } : { exists: false, name: null, ownerUid: null }))
    }
    return m
  } catch (err) {
    console.error('[release-breakdown] record read failed:', err)
    return null
  }
}

/** The breakdown, now. A failure of the eligible scan or the approval evidence THROWS (never an empty breakdown). */
export async function computeReleaseBreakdown(nowMs = Date.now()): Promise<ReleaseBreakdownResponse> {
  const cutoff = await releaseCutoff(nowMs)
  const { rows, complete } = await readPreviewRows(cutoff)
  const eligible = rows.filter(r => r.classification === 'eligible')

  const entityKeys = new Set<string>(), orgKeys = new Set<string>()
  for (const r of eligible) {
    const { entityType, entityId, organizerUid } = rowRefs(r.data)
    if (entityType && entityId) entityKeys.add(entityKeyOf(entityType, entityId))
    if (organizerUid) orgKeys.add(organizerUid)
  }
  const [entities, organizers] = await Promise.all([
    readFacts([...entityKeys], k => {
      const [type, ...rest] = k.split(':')
      return adminDb.collection(type === 'event' ? 'events' : 'donationCampaigns').doc(rest.join(':'))
    }, d => ({
      // an event's name lives in eventDetails.info.name, a campaign's in title; the owner is `uid` on both
      name: str(rec(rec(d.eventDetails).info).name) ?? str(d.title),
      ownerUid: str(d.uid),
    })),
    readFacts([...orgKeys], uid => adminDb.collection('users').doc(uid), d => ({
      name: str(d.organizationName) ?? str(d.name), ownerUid: null,
    })),
  ])
  return buildReleaseBreakdown({ rows, complete, lookups: { entities, organizers }, nowMs, cutoffMs: cutoff.toMillis() })
}
