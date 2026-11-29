// RD-STORAGE-05 Phase 2C.2 — bounded, resumable inventory scans (EMULATOR-ONLY wrapper).
//
// A scan is a chain of SEGMENTS. Each segment is one bounded reconciliation run over a contiguous
// slice of the gallery listing (document-id order), starting strictly after the previous segment's
// `coverage.nextGalleryCursor`. Each segment writes its own report; the CHECKPOINT records the chain.
//
//   • stable scan id      — `inv_…`, fixed at start; segment reports are `<scanId>.sNNN`.
//   • no silent omission  — the engine stops on limits only at recorded boundaries; the budget stops
//                           only BETWEEN events here (`budgetCheck: 'between-events'`), so no event is
//                           ever half-inspected by a budget stop.
//   • no duplicates       — events inspected by earlier segments are skipped (their other galleries
//                           are filtered out of the listing); a repeat is an integrity error.
//   • honest status       — 'covered' means the gallery listing was walked to its end; it does NOT
//                           mean complete: per-event limits (asset caps, listing truncation, errors)
//                           stay recorded in the segment reports and therefore in any merge.
//   • safe resume         — a checkpoint is refused if it belongs to another project, emulator host,
//                           bucket, storage fixture, report schema, limit set, or if any segment
//                           report is missing or altered.
//   • authenticated       — P2.3 A3: the checkpoint and every segment report carry an HMAC-SHA-256
//                           `integrity` block (integrity.ts) made with the in-memory integrity key; the
//                           checkpoint records each report's tag. Resume verifies the checkpoint, then
//                           every report and its tag, BEFORE trusting anything in them. Unsigned
//                           (pre-A3, schema 1) checkpoints and reports are refused.
// Checkpoints hold ids, cursors, limits and tags only: no credentials, keys, tokens, URLs or personal data.

import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import {
  RECONCILE_REPORT_KIND, RECONCILE_REPORT_SCHEMA_VERSION, reconcilePublicMedia, type ReconcileReport,
} from '@/features/media-studio/reconciliation/publicMediaReconciliation'
import type { EmulatorFirestore } from './emulatorFirestore'
import type { DatasetProvenance } from './datasetProvenance'
import type { MemoryObjectStore } from './memoryObjectStore'
import { createIsolatedInventoryReader } from './isolatedInventoryReader'
import { assertIntegrityKey, canonicalJson, readSignedArtifactText, serializeSignedArtifact, signArtifact, formatSignedArtifact } from './integrity'

export const CHECKPOINT_KIND = 'registerdesk.inventoryCheckpoint' as const
/** 2 = P2.3 A3: signed checkpoint; segments record `reportTag` (HMAC) instead of `reportSha256`. */
export const CHECKPOINT_SCHEMA_VERSION = 2 as const

export interface InventoryLimits {
  maxEvents: number; pageSize: number; maxAssetsPerEvent: number; maxPublicListPages: number
  perCallTimeoutMs: number; timeBudgetMs: number; maxFindings: number; maxInventory: number
}
export const DEFAULT_INVENTORY_LIMITS: InventoryLimits = {
  maxEvents: 25, pageSize: 100, maxAssetsPerEvent: 3000, maxPublicListPages: 20,
  perCallTimeoutMs: 10_000, timeBudgetMs: 50_000, maxFindings: 2000, maxInventory: 20_000,
}
export const LIMIT_KEYS = Object.keys(DEFAULT_INVENTORY_LIMITS) as Array<keyof InventoryLimits>

export interface CheckpointIdentity {
  mode: 'emulator'; deploymentEnv: 'emulator'; storage: 'fake'
  projectId: string; firestoreEmulatorHost: string
  privateBucket: string; publicBucket: string; fixtureSha256: string
  /** RD-STORAGE Commit 1 — the verified source dataset (from the signed import marker). The CLI always sets it. */
  provenance?: DatasetProvenance
}
export interface CheckpointSegment {
  index: number; segmentScanId: string
  startGalleryCursor: string | null; nextGalleryCursor: string | null; listingExhausted: boolean
  eventsInspected: number; completed: boolean; incompleteReasons: string[]
  /** The segment report's HMAC-SHA-256 integrity tag (binds the checkpoint to that exact report). */
  reportFile: string; reportTag: string
}
export type CheckpointState = 'in_progress' | 'covered' | 'stalled' | 'unresumable'
export interface InventoryCheckpoint {
  kind: typeof CHECKPOINT_KIND; schemaVersion: typeof CHECKPOINT_SCHEMA_VERSION
  scanId: string; createdAt: string; updatedAt: string
  identity: CheckpointIdentity
  reportKind: typeof RECONCILE_REPORT_KIND; reportSchemaVersion: number
  scope: { kind: 'all' }
  limits: InventoryLimits
  segments: CheckpointSegment[]
  /** Event ids inspected so far (opaque ids; recomputed from the segment reports on resume). */
  inspectedEventIds: string[]
  nextGalleryCursor: string | null
  state: CheckpointState
}

export interface ScanIo {
  readText(file: string): string | null
  /** Must write atomically (temp file + rename). */
  writeTextAtomic(file: string, text: string): void
}

const SCAN_ID = /^inv_[a-z0-9]{6,14}_[a-f0-9]{8}$/
/** A content fingerprint for provenance only (merge input labels) — NOT an integrity check; see integrity.ts. */
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
export const newScanId = (nowMs: number) => `inv_${nowMs.toString(36)}_${randomBytes(4).toString('hex')}`
export const checkpointFileFor = (dir: string, scanId: string) => path.join(dir, `${scanId}.checkpoint.json`)
const segmentId = (scanId: string, index: number) => `${scanId}.s${String(index).padStart(3, '0')}`

// RD-STORAGE Commit 1 — compared as canonical JSON: the identity now holds a nested provenance object.
const sameIdentity = (a: CheckpointIdentity, b: CheckpointIdentity) => canonicalJson(a) === canonicalJson(b)

/** P2.3 A3 — the stored (signed) text of a checkpoint. */
export const serializeCheckpoint = (cp: InventoryCheckpoint, integrityKey: Uint8Array) => serializeSignedArtifact('checkpoint', cp, integrityKey)

/**
 * Parses + verifies a checkpoint for resume. Every check fails closed. The checkpoint's integrity is
 * verified FIRST (nothing in it is trusted before), then every segment report's, against `integrityKey`.
 */
export function loadCheckpointForResume(
  checkpointPath: string, expected: CheckpointIdentity, io: ScanIo, integrityKey: Uint8Array,
): { ok: true; checkpoint: InventoryCheckpoint; inspectedEventIds: Set<string> } | { ok: false; error: string } {
  assertIntegrityKey(integrityKey)
  const text = io.readText(checkpointPath)
  if (text === null) return { ok: false, error: 'the checkpoint file does not exist or cannot be read' }
  const signed = readSignedArtifactText('checkpoint', text, integrityKey)
  if (!signed.ok) {
    if (signed.error === 'not valid JSON') return { ok: false, error: 'the checkpoint is not valid JSON' }
    return { ok: false, error: `the checkpoint failed its integrity check — ${signed.error}` }
  }
  const cp = signed.payload as unknown as InventoryCheckpoint
  if (!cp || typeof cp !== 'object' || cp.kind !== CHECKPOINT_KIND) return { ok: false, error: 'the file is not an inventory checkpoint' }
  if (cp.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) return { ok: false, error: `unsupported checkpoint schema version ${JSON.stringify(cp.schemaVersion)}` }
  if (cp.reportKind !== RECONCILE_REPORT_KIND || cp.reportSchemaVersion !== RECONCILE_REPORT_SCHEMA_VERSION) return { ok: false, error: 'the checkpoint was written for a different reconciliation report schema' }
  if (typeof cp.scanId !== 'string' || !SCAN_ID.test(cp.scanId)) return { ok: false, error: 'the checkpoint scan id is invalid' }
  if (!cp.identity || typeof cp.identity !== 'object') return { ok: false, error: 'the checkpoint has no identity' }
  for (const k of ['projectId', 'firestoreEmulatorHost', 'privateBucket', 'publicBucket', 'fixtureSha256', 'deploymentEnv', 'mode', 'storage'] as const) {
    if (cp.identity[k] !== expected[k]) return { ok: false, error: `the checkpoint belongs to a different ${k} — refusing to resume` }
  }
  if (!sameIdentity(cp.identity, expected)) return { ok: false, error: 'the checkpoint identity has unexpected fields' }
  if (!cp.scope || cp.scope.kind !== 'all') return { ok: false, error: 'only all-events scans are resumable' }
  if (!cp.limits || LIMIT_KEYS.some(k => !Number.isSafeInteger(cp.limits[k]) || cp.limits[k] < 1) || Object.keys(cp.limits).length !== LIMIT_KEYS.length) return { ok: false, error: 'the checkpoint limits are invalid' }
  if (!Array.isArray(cp.segments) || cp.segments.length === 0) return { ok: false, error: 'the checkpoint has no segments' }
  if (cp.state !== 'in_progress') return { ok: false, error: `the scan is ${cp.state} — there is nothing to resume${cp.state === 'stalled' ? ' (no progress was possible with these limits)' : ''}` }

  // Re-derive everything from the segment reports themselves; never trust the summary alone.
  const dir = path.dirname(checkpointPath)
  const inspected = new Set<string>()
  let expectStart: string | null = null
  for (const [i, s] of cp.segments.entries()) {
    if (s.index !== i + 1 || s.segmentScanId !== segmentId(cp.scanId, i + 1)) return { ok: false, error: `segment ${i + 1} is out of order` }
    if (s.startGalleryCursor !== expectStart) return { ok: false, error: `segment ${s.index} does not continue from the previous segment (coverage gap or overlap)` }
    if (path.basename(s.reportFile) !== s.reportFile || !s.reportFile.endsWith('.report.json')) return { ok: false, error: `segment ${s.index} report file name is invalid` }
    const rt = io.readText(path.join(dir, s.reportFile))
    if (rt === null) return { ok: false, error: `segment ${s.index} report ${s.reportFile} is missing` }
    const vr = readSignedArtifactText('segment-report', rt, integrityKey)
    if (!vr.ok) return { ok: false, error: vr.error === 'not valid JSON' ? `segment ${s.index} report is not valid JSON` : `segment ${s.index} report ${s.reportFile} has been altered (integrity check failed: ${vr.error})` }
    if (typeof s.reportTag !== 'string' || vr.tag !== s.reportTag) return { ok: false, error: `segment ${s.index} report ${s.reportFile} has been altered (it is not the report the checkpoint recorded)` }
    const r = vr.payload as unknown as ReconcileReport
    if (r.scanId !== s.segmentScanId || r.environment?.projectId !== expected.projectId || r.environment?.privateBucket !== expected.privateBucket || r.environment?.publicBucket !== expected.publicBucket) {
      return { ok: false, error: `segment ${s.index} report does not belong to this scan` }
    }
    if (!r.coverage || r.coverage.startGalleryCursor !== s.startGalleryCursor || r.coverage.nextGalleryCursor !== s.nextGalleryCursor) return { ok: false, error: `segment ${s.index} report coverage disagrees with the checkpoint` }
    for (const k of LIMIT_KEYS) if ((r.limits as unknown as Record<string, number>)[k] !== cp.limits[k]) return { ok: false, error: `segment ${s.index} ran with different limits` }
    for (const e of r.events) {
      if (inspected.has(e.eventId)) return { ok: false, error: `event ${e.eventSlug} was inspected by more than one segment` }
      inspected.add(e.eventId)
    }
    expectStart = s.nextGalleryCursor
  }
  if (cp.nextGalleryCursor !== expectStart || expectStart === null) return { ok: false, error: 'the checkpoint resume cursor disagrees with its last segment' }
  const stored = new Set(cp.inspectedEventIds ?? [])
  if (stored.size !== inspected.size || [...inspected].some(id => !stored.has(id))) return { ok: false, error: 'the checkpoint event list disagrees with its segment reports' }
  return { ok: true, checkpoint: cp, inspectedEventIds: inspected }
}

export interface RunInventoryParams {
  firestore: EmulatorFirestore
  store:     MemoryObjectStore
  identity:  CheckpointIdentity
  io:        ScanIo
  maxSegments: number
  /** P2.3 A3 — signs every segment report and the checkpoint. Supplied in memory; never stored. */
  integrityKey: Uint8Array
  now?:      () => number
  /** Start a new scan in `outDir`… */
  start?:    { outDir: string; limits: InventoryLimits }
  /** …or continue a verified checkpoint. */
  resume?:   { checkpointPath: string; checkpoint: InventoryCheckpoint; inspectedEventIds: Set<string> }
}

export async function runInventory(p: RunInventoryParams): Promise<{ checkpoint: InventoryCheckpoint; checkpointPath: string; segmentsRun: CheckpointSegment[] }> {
  const now = p.now ?? Date.now
  assertIntegrityKey(p.integrityKey)
  let cp: InventoryCheckpoint
  let cpPath: string
  let inspected: Set<string>
  if (p.resume) {
    cp = p.resume.checkpoint; cpPath = p.resume.checkpointPath; inspected = new Set(p.resume.inspectedEventIds)
  } else if (p.start) {
    const t = now()
    cp = {
      kind: CHECKPOINT_KIND, schemaVersion: CHECKPOINT_SCHEMA_VERSION, scanId: newScanId(t),
      createdAt: new Date(t).toISOString(), updatedAt: new Date(t).toISOString(),
      identity: p.identity, reportKind: RECONCILE_REPORT_KIND, reportSchemaVersion: RECONCILE_REPORT_SCHEMA_VERSION,
      scope: { kind: 'all' }, limits: { ...p.start.limits }, segments: [], inspectedEventIds: [], nextGalleryCursor: null, state: 'in_progress',
    }
    cpPath = checkpointFileFor(p.start.outDir, cp.scanId)
    inspected = new Set()
  } else {
    throw new Error('runInventory needs start or resume')
  }
  const dir = path.dirname(cpPath)
  const ran: CheckpointSegment[] = []

  for (let n = 0; n < Math.max(1, p.maxSegments) && cp.state === 'in_progress'; n++) {
    const index = cp.segments.length + 1
    const segId = segmentId(cp.scanId, index)
    const start = cp.nextGalleryCursor
    const reader = createIsolatedInventoryReader({
      firestore: p.firestore, store: p.store,
      identity: { projectId: p.identity.projectId, firestoreEmulatorHost: p.identity.firestoreEmulatorHost, ...(p.identity.provenance ? { provenance: p.identity.provenance } : {}) },
      skipEventIds: inspected,
    })
    const report = await reconcilePublicMedia(reader, {
      scope: { kind: 'all', galleryCursor: start }, ...cp.limits,
      budgetCheck: 'between-events', scanPublicRoot: false, scanId: segId, now,
    })
    const cov = report.coverage!
    for (const e of report.events) {
      if (inspected.has(e.eventId)) throw new Error(`integrity: event ${e.eventSlug} inspected twice`)
      inspected.add(e.eventId)
    }
    const reportFile = `${segId}.report.json`
    const signedReport = signArtifact('segment-report', report, p.integrityKey)
    p.io.writeTextAtomic(path.join(dir, reportFile), formatSignedArtifact('segment-report', signedReport))   // report first…
    const seg: CheckpointSegment = {
      index, segmentScanId: segId,
      startGalleryCursor: start, nextGalleryCursor: cov.nextGalleryCursor, listingExhausted: cov.listingExhausted,
      eventsInspected: report.events.length, completed: report.completed,
      incompleteReasons: report.incomplete.map(i => `${i.reason}${i.eventSlug ? ` (${i.eventSlug})` : ''}`),
      reportFile, reportTag: signedReport.integrity.tag,
    }
    cp.segments.push(seg)
    ran.push(seg)
    cp.inspectedEventIds = [...inspected]
    cp.nextGalleryCursor = cov.nextGalleryCursor
    // No progress (nothing inspected, cursor unchanged — e.g. the budget ran out before the first
    // event of a window) is checked FIRST: there a null cursor means "from the beginning", not
    // "unresumable", and resuming would only repeat the same window.
    cp.state = cov.listingExhausted ? 'covered'
      : (cov.nextGalleryCursor === start && report.events.length === 0) ? 'stalled'
      : cov.nextGalleryCursor === null ? 'unresumable'
      : 'in_progress'
    cp.updatedAt = new Date(now()).toISOString()
    p.io.writeTextAtomic(cpPath, serializeCheckpoint(cp, p.integrityKey))   // …then the (signed) checkpoint
  }
  return { checkpoint: cp, checkpointPath: cpPath, segmentsRun: ran }
}
