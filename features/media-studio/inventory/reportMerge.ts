// RD-STORAGE-05 Phase 2C.2 — OFFLINE merge of reconciliation reports (segments of one resumable scan).
//
// Pure: no I/O, no network, no Firebase, no R2. Output keeps reconciliation schema version 1, so the
// Phase 2B.2 planner accepts it unchanged (the extra `merge` / `coverage` fields are ignored by it).
//
// Rules (all fail closed):
//   • inputs must be valid schema-1 reports with the SAME environment identity (project, deployment
//     env, emulator host, buckets, inspection states) and the SAME limits — otherwise refused;
//   • all-events inputs must carry `coverage`; they are ordered by their start cursor and each link
//     must continue EXACTLY where the previous one stopped;
//   • any event (or inventory entry) present in more than one input is an OVERLAP and the merge is
//     refused — identical or not — because counts and findings would otherwise be double-counted;
//     a different version of the same asset/rendition is reported as a CONFLICT;
//   • completeness: the ONLY incompleteness a merge can resolve is a window boundary ("more galleries
//     remain after cursor X", recorded with `resumeGalleryCursor`), and only when another input starts
//     at exactly X. Every other incompleteness (asset caps, listing truncation, inventory cap,
//     unreadable records, a mid-event budget stop) and every finding and error is carried over
//     unchanged. A coverage gap, a missing first window or an unfinished listing keeps the merged
//     report incomplete. Nothing is invented: sizes and metadata come only from the inputs.

//
// P2.3 A3 — AUTHENTICATION. `mergeVerifiedReports` is the entry point for stored reports: it verifies
// every input's HMAC-SHA-256 integrity block (and, from a checkpoint, that it is exactly the recorded
// report) BEFORE merging, and signs the merged report ('merged-report'). It is the ONLY merge entry point for
// commands and production-capable code.
// P2.3 A3.1 — the pure merge logic (`mergeCore`) is module-private. It is exposed to tests only as
// `mergeUnverifiedReportsForTests` (to exercise merge rules on deliberately crafted reports); a static
// boundary test (inventoryIntegrityBoundary.test.ts) fails if any script or non-test module imports it.

import { createHash } from 'node:crypto'
import type { InventoryEntry, ReconcileReport } from '@/features/media-studio/reconciliation/publicMediaReconciliation'
import { validateReconcileReport } from '@/features/media-studio/reconciliation/backfillPlanner'
import { assertIntegrityKey, readSignedArtifactText, signArtifact, type IntegrityBlock } from './integrity'
import { MAX_DATASET_AGE_FOR_SCAN_MS, datasetFreshnessError, isDatasetProvenance } from './provenanceRules'

export const MERGE_KIND = 'registerdesk.reconcileMerge' as const

/** `sha256` is a provenance fingerprint of the input text (recorded in `merge.inputs`), not an integrity check. */
export interface MergeInput { label: string; sha256: string; raw: unknown }

export interface MergeProvenance {
  kind: typeof MERGE_KIND
  inputs: Array<{
    label: string; scanId: string; sha256: string; scannedAt: string
    startGalleryCursor: string | null; nextGalleryCursor: string | null; listingExhausted: boolean
    completed: boolean; events: number; inventoryEntries: number
  }>
  /** Window boundaries proven covered by the next input (kept for audit; not in `incomplete`). */
  resolvedBoundaries: Array<{ scanId: string; reason: string; resumeGalleryCursor: string | null; continuedBy: string }>
  totals: {
    inventoryEntries: number; medium: number; thumbnail: number
    /** Sum of observed private-source sizes where known; entries without a known size are counted, not estimated. */
    knownPrivateSourceBytes: number; unknownPrivateSourceSize: number
  }
}
export type MergedReport = ReconcileReport & { merge: MergeProvenance }
export type MergeResult = { ok: true; report: MergedReport } | { ok: false; errors: string[] }

const ENV_KEYS = ['deploymentEnv', 'projectId', 'firestoreEmulatorHost', 'privateBucket', 'publicBucket', 'publicState', 'publicInspectable', 'privateInspectable', 'privateSkipReason', 'storageIdentity'] as const

/** `<root>.sNNN` — the wrapper's segment id; a lone non-segment report counts as segment 1 of itself. */
function segmentOf(scanId: string): { root: string; n: number } | null {
  const m = /^(.+)\.s(\d{3,})$/.exec(scanId)
  return m ? { root: m[1], n: Number(m[2]) } : null
}

/**
 * Phase 2C.2.1 — a report's coverage record must be internally consistent; otherwise it cannot be
 * used as evidence of anything (it was edited, or produced by something else). Returns a reason.
 */
function coverageInconsistency(r: ReconcileReport): string | null {
  const c = r.coverage!
  const boundaries = r.incomplete.filter(i => i.resumeGalleryCursor !== undefined)
  const scopeStart = r.scope.kind === 'all' ? (r.scope.galleryCursor ?? null) : undefined
  if (scopeStart !== c.startGalleryCursor) return 'scope start cursor differs from coverage start'
  if (r.completed !== (r.incomplete.length === 0)) return 'completed flag disagrees with incompleteness entries'
  if (c.listingExhausted && c.nextGalleryCursor !== null) return 'listing exhausted but a next cursor is recorded'
  if (c.listingExhausted && boundaries.length > 0) return 'listing exhausted but a window boundary is recorded'
  if (!c.listingExhausted && r.incomplete.length === 0) return 'listing not exhausted yet reported complete (no end-of-scan evidence)'
  if (c.nextGalleryCursor !== null && boundaries.length === 0) return 'a next cursor without a recorded window boundary'
  if (boundaries.some(b => b.resumeGalleryCursor !== c.nextGalleryCursor)) return 'a window boundary disagrees with the coverage next cursor'
  return null
}

/** Stable JSON for equality checks (key order independent). */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map(k => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
  return JSON.stringify(v)
}
const cmpCursor = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1)

function mergeCore(inputs: MergeInput[], opts: { scanId?: string; now?: () => number } = {}): MergeResult {
  const errors: string[] = []
  if (inputs.length < 1) return { ok: false, errors: ['at least one report is required'] }

  // 1. schema + shape
  const reports: Array<{ label: string; sha256: string; r: ReconcileReport }> = []
  for (const i of inputs) {
    const v = validateReconcileReport(i.raw)
    if (!v.ok) { errors.push(`${i.label}: ${v.error}`); continue }
    reports.push({ label: i.label, sha256: i.sha256, r: v.report })
  }
  if (errors.length) return { ok: false, errors }

  // 2. identity, limits, scope
  const first = reports[0].r
  for (const { label, r } of reports.slice(1)) {
    for (const k of ENV_KEYS) {
      if ((r.environment as Record<string, unknown>)[k] !== (first.environment as Record<string, unknown>)[k]) errors.push(`${label}: environment ${k} differs from ${reports[0].label}`)
    }
    // RD-STORAGE Commit 1 — every input must describe the SAME source dataset.
    if (stable((r.environment as Record<string, unknown>).datasetProvenance ?? null) !== stable((first.environment as Record<string, unknown>).datasetProvenance ?? null)) errors.push(`${label}: source dataset (provenance) differs from ${reports[0].label}`)
    if (r.publicInspection !== first.publicInspection || r.privateInspection !== first.privateInspection) errors.push(`${label}: inspection states differ`)
    if (stable(r.limits) !== stable(first.limits)) errors.push(`${label}: scan limits differ`)
  }
  // Phase 2C.2.1 — an inventory is an all-events scan; a single-event report is never an inventory.
  const allScope = true
  for (const { label, r } of reports) if (r.scope?.kind !== 'all') errors.push(`${label}: only all-events (scope "all") reports can be merged into an inventory`)
  if (errors.length) return { ok: false, errors }
  for (const { label, r } of reports) {
    if (!r.coverage) { errors.push(`${label}: no coverage record (produced before Phase 2C.2) — cannot prove continuity`); continue }
    const why = coverageInconsistency(r)
    if (why) errors.push(`${label}: inconsistent coverage record — ${why}`)
  }
  // Phase 2C.2.1 — every input must be a segment of ONE scan.
  const segs = reports.map(x => segmentOf(x.r.scanId) ?? (reports.length === 1 ? { root: x.r.scanId, n: 1 } : null))
  if (segs.some(s => s === null)) errors.push('an input is not a segment of a resumable scan (scan id without .sNNN) — cannot be merged with others')
  else if (new Set(segs.map(s => s!.root)).size > 1) errors.push(`inputs come from different scans (${[...new Set(segs.map(s => s!.root))].join(', ')})`)
  else if (new Set(segs.map(s => s!.n)).size !== segs.length) errors.push('the same segment number appears more than once (duplicate segment)')
  if (errors.length) return { ok: false, errors }
  const segNo = new Map(reports.map((x, i) => [x, segs[i]!.n]))

  // 3. order by window start; duplicate starts are overlapping windows
  const ordered = [...reports].sort((a, b) => cmpCursor(a.r.coverage!.startGalleryCursor, b.r.coverage!.startGalleryCursor))
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i].r.coverage!.startGalleryCursor === ordered[i - 1].r.coverage!.startGalleryCursor) {
      errors.push(`${ordered[i - 1].label} and ${ordered[i].label} cover the same window (overlap)`)
    } else if (segNo.get(ordered[i])! <= segNo.get(ordered[i - 1])!) {
      errors.push(`segment order disagrees with the cursor chain (${ordered[i - 1].label} → ${ordered[i].label})`)
    }
  }

  // 4. events + inventory: overlap and conflict detection
  const eventOwner = new Map<string, { label: string; json: string }>()
  const entryOwner = new Map<string, { label: string; json: string }>()
  const keyOwner = new Map<string, { label: string; id: string }>()
  for (const { label, r } of ordered) {
    for (const e of r.events) {
      const json = stable(e)
      const prev = eventOwner.get(e.eventId)
      if (prev) errors.push(prev.json === json ? `duplicate event ${e.eventSlug} in ${prev.label} and ${label} (overlapping inputs)` : `conflicting versions of event ${e.eventSlug} in ${prev.label} and ${label}`)
      else eventOwner.set(e.eventId, { label, json })
    }
    for (const e of r.inventory) {
      const id = `${e.assetId}/${e.rendition}`
      const json = stable(e)
      const prev = entryOwner.get(id)
      if (prev) errors.push(prev.json === json ? `duplicate inventory entry ${id} in ${prev.label} and ${label}` : `conflicting versions of ${id} in ${prev.label} and ${label}`)
      else entryOwner.set(id, { label, json })
      if (!e.key) continue                       // a recorded missing rendition (keyValid false) has no key
      const k = keyOwner.get(e.key)
      if (k && k.id !== id) errors.push(`storage key ${e.key} is claimed by both ${k.id} (${k.label}) and ${id} (${label})`)
      else if (!k) keyOwner.set(e.key, { label, id })
    }
  }
  if (errors.length) return { ok: false, errors }

  // 5. coverage chain + incompleteness
  const incomplete: ReconcileReport['incomplete'] = []
  const resolved: MergeProvenance['resolvedBoundaries'] = []
  let coverage: ReconcileReport['coverage'] | undefined
  if (allScope) {
    const head = ordered[0].r.coverage!
    if (head.startGalleryCursor !== null) incomplete.push({ reason: `coverage starts after gallery ${head.startGalleryCursor} — earlier galleries are not included` })
    // Phase 2C.2.1 — segment numbers must run 1, 2, 3 … with no gap, independently of the cursors
    // (a dropped segment cannot be hidden by re-pointing cursors).
    for (let i = 0, expectN = 1; i < ordered.length; i++, expectN++) {
      const n = segNo.get(ordered[i])!
      for (; expectN < n; expectN++) incomplete.push({ reason: `segment ${expectN} is missing` })
    }
    for (let i = 0; i < ordered.length; i++) {
      const { r } = ordered[i]
      const next = ordered[i + 1]
      const continued = !!next && r.coverage!.nextGalleryCursor !== null && next.r.coverage!.startGalleryCursor === r.coverage!.nextGalleryCursor
      if (next && !continued) {
        incomplete.push({ reason: `coverage gap: ${ordered[i].label} stops at ${r.coverage!.nextGalleryCursor ?? (r.coverage!.listingExhausted ? 'the end of the listing' : 'an unresumable point')} but ${next.label} starts after ${next.r.coverage!.startGalleryCursor ?? 'the beginning'}` })
      }
      for (const inc of r.incomplete) {
        if (inc.resumeGalleryCursor !== undefined && continued) {
          resolved.push({ scanId: r.scanId, reason: inc.reason, resumeGalleryCursor: inc.resumeGalleryCursor, continuedBy: next!.r.scanId })
        } else {
          incomplete.push(inc)
        }
      }
      if (!next && !r.coverage!.listingExhausted) {
        incomplete.push({ reason: `the gallery listing was not walked to its end (last input stops at ${r.coverage!.nextGalleryCursor ?? 'an unresumable point'})`, ...(r.coverage!.nextGalleryCursor !== null ? { resumeGalleryCursor: r.coverage!.nextGalleryCursor } : {}) })
      }
    }
    const tail = ordered[ordered.length - 1].r.coverage!
    coverage = { startGalleryCursor: head.startGalleryCursor, nextGalleryCursor: tail.nextGalleryCursor, listingExhausted: tail.listingExhausted && incomplete.every(i => !i.reason.startsWith('coverage gap')) }
  } else {
    incomplete.push(...first.incomplete)
  }

  // 6. assemble — findings, errors and counts carried over; totals recomputed from the merged records
  const sum = (f: (r: ReconcileReport) => number) => ordered.reduce((n, x) => n + f(x.r), 0)
  const byCode: ReconcileReport['byCode'] = {}
  const bySeverity: ReconcileReport['bySeverity'] = {}
  for (const { r } of ordered) {
    for (const [k, v] of Object.entries(r.byCode)) byCode[k as keyof typeof byCode] = (byCode[k as keyof typeof byCode] ?? 0) + (v ?? 0)
    for (const [k, v] of Object.entries(r.bySeverity)) bySeverity[k as keyof typeof bySeverity] = (bySeverity[k as keyof typeof bySeverity] ?? 0) + (v ?? 0)
  }
  const inventory: InventoryEntry[] = ordered.flatMap(x => x.r.inventory)
  const events = ordered.flatMap(x => x.r.events)
  const inventoryTruncated = ordered.some(x => x.r.inventoryTruncated)
  const knownSizes = inventory.filter(e => e.privateSource.state === 'present' && typeof e.privateSource.size === 'number')
  const base = /^(.*)\.s\d{3}$/.exec(first.scanId)?.[1]
  const merged: MergedReport = {
    kind: first.kind, schemaVersion: first.schemaVersion,
    scanId: opts.scanId ?? `${base ?? first.scanId}.merged`,
    scannedAt: ordered.map(x => x.r.scannedAt).sort()[0],
    mode: 'read-only',
    environment: first.environment,
    scope: allScope ? { kind: 'all', galleryCursor: coverage!.startGalleryCursor } : first.scope,
    limits: first.limits,
    ...(coverage ? { coverage } : {}),
    publicInspection: first.publicInspection, privateInspection: first.privateInspection,
    inspectionNotes: first.inspectionNotes,
    counts: {
      events: events.length,
      mediaRecords: events.reduce((n, e) => n + e.mediaRecords, 0),
      duplicateRecordsSkipped: sum(r => r.counts.duplicateRecordsSkipped),
      privateObjectsChecked:   sum(r => r.counts.privateObjectsChecked),
      publicObjectsListed:     sum(r => r.counts.publicObjectsListed),
      publicObjectsChecked:    sum(r => r.counts.publicObjectsChecked),
      healthy:                 sum(r => r.counts.healthy),
    },
    findings: ordered.flatMap(x => x.r.findings),
    findingsTruncated: ordered.some(x => x.r.findingsTruncated),
    byCode, bySeverity,
    errors: ordered.flatMap(x => x.r.errors),
    incomplete,
    events,
    inventory,
    inventoryTruncated,
    completed: incomplete.length === 0 && !inventoryTruncated,
    merge: {
      kind: MERGE_KIND,
      inputs: ordered.map(({ label, sha256, r }) => ({
        label, scanId: r.scanId, sha256, scannedAt: r.scannedAt,
        startGalleryCursor: r.coverage?.startGalleryCursor ?? null, nextGalleryCursor: r.coverage?.nextGalleryCursor ?? null,
        listingExhausted: r.coverage?.listingExhausted ?? false, completed: r.completed, events: r.events.length, inventoryEntries: r.inventory.length,
      })),
      resolvedBoundaries: resolved,
      totals: {
        inventoryEntries: inventory.length,
        medium: inventory.filter(e => e.rendition === 'medium').length,
        thumbnail: inventory.filter(e => e.rendition === 'thumbnail').length,
        knownPrivateSourceBytes: knownSizes.reduce((n, e) => n + (e.privateSource.size as number), 0),
        unknownPrivateSourceSize: inventory.length - knownSizes.length,
      },
    },
  }
  // Invariant: a merge never reports complete when any input was incomplete for a non-boundary reason.
  if (merged.completed && ordered.some(x => x.r.incomplete.some(i => i.resumeGalleryCursor === undefined))) {
    return { ok: false, errors: ['internal invariant violated: non-boundary incompleteness would be dropped'] }
  }
  return { ok: true, report: merged }
}

/** P2.3 A3 — a stored segment report, optionally with the tag a verified checkpoint recorded for it. */
export interface StoredReportInput { label: string; text: string; expectedTag?: string }
export type VerifiedMergeResult = { ok: true; report: MergedReport & { integrity: IntegrityBlock } } | { ok: false; errors: string[] }

/**
 * Verifies every stored report (integrity block, exact signed form, checkpoint tag) BEFORE merging, then
 * merges and signs the result. Any unauthenticated or altered input refuses the whole merge.
 */
export function mergeVerifiedReports(inputs: StoredReportInput[], integrityKey: Uint8Array, opts: { scanId?: string; now?: () => number } = {}): VerifiedMergeResult {
  assertIntegrityKey(integrityKey)
  const errors: string[] = []
  const verified: MergeInput[] = []
  for (const i of inputs) {
    const v = readSignedArtifactText('segment-report', i.text, integrityKey)
    if (!v.ok) { errors.push(`${i.label}: integrity check failed — ${v.error}`); continue }
    if (i.expectedTag !== undefined && v.tag !== i.expectedTag) { errors.push(`${i.label}: integrity check failed — it is not the report the checkpoint recorded`); continue }
    verified.push({ label: i.label, sha256: createHash('sha256').update(i.text).digest('hex'), raw: v.payload })
  }
  if (errors.length) return { ok: false, errors }
  // RD-STORAGE Commit 1 — a verified merge needs an identified, fresh source dataset (≤ 30 days at merge time).
  const nowMs = (opts.now ?? Date.now)()
  for (const v of verified) {
    const prov = ((v.raw as { environment?: Record<string, unknown> }).environment ?? {}).datasetProvenance
    if (!isDatasetProvenance(prov)) { errors.push(`${v.label}: the report has no dataset provenance — scan with the current inventory-emulator (it verifies the signed import marker)`); continue }
    const stale = datasetFreshnessError(prov.extractedAt, nowMs, MAX_DATASET_AGE_FOR_SCAN_MS)
    if (stale) errors.push(`${v.label}: ${stale}`)
  }
  if (errors.length) return { ok: false, errors }
  const res = mergeCore(verified, opts)
  if (!res.ok) return res
  return { ok: true, report: signArtifact('merged-report', res.report, integrityKey) }
}

/**
 * TEST-ONLY — the pure merge rules over reports that have NOT been authenticated. Never call this from a
 * command, a script or production-capable code: use `mergeVerifiedReports`. Enforced by the static import
 * boundary test in inventoryIntegrityBoundary.test.ts.
 */
export const mergeUnverifiedReportsForTests: (inputs: MergeInput[], opts?: { scanId?: string; now?: () => number }) => MergeResult = mergeCore
