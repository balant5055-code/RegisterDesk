// RD-STORAGE-04 Phase 2B.2 — public photo BACKFILL PLANNER. DRY-RUN ONLY. PURE and OFFLINE.
//
// Consumes a COMPLETED reconciliation report (its per-rendition `inventory`) and classifies the work a
// future, separately approved backfill would need. It never inspects storage again, never reads env,
// never loads Firebase or an S3 client, and has no execution mode: every "action" is a description.
//
// Runtime imports are only the PURE storage policy helpers (the allow-list and MIME/size limits), so
// the planner applies exactly the rules `copyToPublic` enforces — never a second copy of them.
// The reconciliation engine is imported as TYPES ONLY (erased at runtime).

import type { InventoryEntry, ReconcileReport } from '@/features/media-studio/reconciliation/publicMediaReconciliation'
import { classifyPublicObjectKey } from '@/features/platform-storage/utils/publicObjects'
import { allowedMimeTypes, maxBytesFor, normalizeMimeType } from '@/features/platform-storage/utils/validation'
import { extensionForMime } from '@/features/platform-storage/utils/objectKey'
import { MAX_DATASET_AGE_FOR_PLAN_MS, datasetFreshnessError, isDatasetProvenance, type DatasetProvenance } from '@/features/media-studio/inventory/provenanceRules'

/** Mirrors RECONCILE_REPORT_KIND / _SCHEMA_VERSION (a test pins them equal; no runtime import of the engine). */
export const SUPPORTED_REPORT_KIND = 'registerdesk.publicMediaReconciliation'
export const SUPPORTED_SCHEMA_VERSIONS: readonly number[] = [1]
export const PLAN_KIND = 'registerdesk.publicBackfillPlan'
export const PLAN_SCHEMA_VERSION = 1

export type PlanClass =
  | 'ALREADY_CONFIRMED' | 'COPY_REQUIRED' | 'CONFIRMATION_REQUIRED'
  | 'INVESTIGATION_REQUIRED' | 'NOT_ELIGIBLE' | 'PUBLIC_STORAGE_UNAVAILABLE'

/** Descriptive only. None of these executes anything. */
export type PlanAction = 'NONE' | 'COPY_PUBLIC_RENDITION' | 'REBUILD_CONFIRMATION' | 'INVESTIGATE_SOURCE_METADATA' | 'RETRY_INSPECTION' | 'EXCLUDE_FROM_MIGRATION'

export const PLAN_LABEL_READY      = 'DRY-RUN PLAN ONLY — NO WRITES AUTHORIZED'
export const PLAN_LABEL_INCOMPLETE = 'INCOMPLETE — NOT READY FOR MIGRATION'

export interface PlannedRendition {
  eventSlug: string; eventId: string; assetId: string; rendition: 'medium' | 'thumbnail'; key: string
  class:  PlanClass
  action: PlanAction
  reason: string
  /** Known source size in bytes for a COPY_REQUIRED rendition; null when unknown or not a copy. */
  bytes:  number | null
}

export interface EventPlanSummary {
  eventSlug: string; eventId: string; eligibility: string
  assets: number
  byClass: Record<PlanClass, number>
  knownBytesToCopy: number
}

export interface BackfillPlan {
  kind:          typeof PLAN_KIND
  schemaVersion: number
  planId:        string
  plannedAt:     string
  label:         typeof PLAN_LABEL_READY | typeof PLAN_LABEL_INCOMPLETE
  readiness:     'READY_FOR_REVIEW' | 'NOT_READY'
  /** Always false. A dry-run plan never authorizes a write. */
  writesAuthorized: false
  source: {
    scanId: string; scannedAt: string; completed: boolean
    environment: { deploymentEnv: string; projectId: string | null; firestoreEmulatorHost: string | null }
    /** RD-STORAGE Commit 1 — the source dataset (from the scan's signed import marker), or null when not identified. */
    dataset: DatasetProvenance | null
    scope: unknown; limits: unknown
    privateInspection: string; publicInspection: string
  }
  blockers: string[]
  warnings: string[]
  counts: {
    eventsInspected: number
    mediaAssetsInspected: number
    eligiblePhotos: number
    ineligiblePhotos: number
    undeterminedPhotos: number
    mediumRenditions: number
    thumbnailRenditions: number
    duplicateEntriesSkipped: number
    byClass: Record<PlanClass, number>
    byRendition: { medium: Record<PlanClass, number>; thumbnail: Record<PlanClass, number> }
    renditionsExcluded: number
    missingOrStaleSourceEtags: number
    inaccessibleOrIndeterminate: number
  }
  bytes: { knownToCopy: number; medium: number; thumbnail: number; unknownSizeCount: number }
  events: EventPlanSummary[]
  items: PlannedRendition[]
}

export type ValidationResult = { ok: true; report: ReconcileReport } | { ok: false; error: string }

const CLASSES: readonly PlanClass[] = ['ALREADY_CONFIRMED', 'COPY_REQUIRED', 'CONFIRMATION_REQUIRED', 'INVESTIGATION_REQUIRED', 'NOT_ELIGIBLE', 'PUBLIC_STORAGE_UNAVAILABLE']
const zero = (): Record<PlanClass, number> => Object.fromEntries(CLASSES.map(c => [c, 0])) as Record<PlanClass, number>
const OBJ_STATES = ['present', 'missing', 'indeterminate', 'skipped', 'not_checked']
const INELIGIBLE_EVENT = new Set(['unpublished', 'taken_down', 'gallery_disabled_event', 'gallery_disabled_global', 'not_found'])
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
// Same rule as reconciliation/etagNormalization.ts (kept local: this module's runtime imports are pinned).
const clean = (e: string | null | undefined) => (e ?? '').trim().replace(/^"|"$/g, '')

// ─── input validation ──────────────────────────────────────────────────────────

/** Validates an untrusted, parsed JSON value as a supported reconciliation report. Never throws. */
export function validateReconcileReport(raw: unknown): ValidationResult {
  if (!isObj(raw)) return { ok: false, error: 'Input is not a JSON object.' }
  if (raw.kind !== SUPPORTED_REPORT_KIND) return { ok: false, error: `Input is not a reconciliation report (kind "${String(raw.kind)}").` }
  if (typeof raw.schemaVersion !== 'number' || !SUPPORTED_SCHEMA_VERSIONS.includes(raw.schemaVersion)) {
    return { ok: false, error: `Unsupported reconciliation report schema version: ${JSON.stringify(raw.schemaVersion)} (supported: ${SUPPORTED_SCHEMA_VERSIONS.join(', ')}).` }
  }
  if (raw.mode !== 'read-only') return { ok: false, error: 'Input report mode is not "read-only".' }
  for (const k of ['scanId', 'scannedAt']) if (typeof raw[k] !== 'string' || !raw[k]) return { ok: false, error: `Input report field "${k}" is missing.` }
  if (!isObj(raw.environment)) return { ok: false, error: 'Input report has no environment.' }
  for (const k of ['publicInspection', 'privateInspection']) {
    if (raw[k] !== 'performed' && raw[k] !== 'skipped') return { ok: false, error: `Input report field "${k}" is invalid.` }
  }
  if (typeof raw.completed !== 'boolean' || typeof raw.inventoryTruncated !== 'boolean') return { ok: false, error: 'Input report completion fields are invalid.' }
  if (!isObj(raw.counts) || !Array.isArray(raw.errors) || !Array.isArray(raw.incomplete) || !Array.isArray(raw.inventory) || !isObj(raw.byCode)) {
    return { ok: false, error: 'Input report is missing counts, errors, incomplete, byCode or inventory.' }
  }
  for (let i = 0; i < raw.inventory.length; i++) {
    const e = raw.inventory[i] as Record<string, unknown>
    const bad = !isObj(e)
      || typeof e.assetId !== 'string' || typeof e.key !== 'string' || typeof e.eventSlug !== 'string'
      || (e.rendition !== 'medium' && e.rendition !== 'thumbnail')
      || typeof e.keyValid !== 'boolean' || typeof e.eventEligibility !== 'string'
      || !isObj(e.photo) || !isObj(e.recorded)
      || !isObj(e.privateSource) || !OBJ_STATES.includes(String((e.privateSource as Record<string, unknown>).state))
      || !isObj(e.publicCopy)    || !OBJ_STATES.includes(String((e.publicCopy as Record<string, unknown>).state))
      || !['valid', 'invalid', 'absent'].includes(String(e.confirmation))
    if (bad) return { ok: false, error: `Input report inventory entry #${i} is malformed.` }
  }
  return { ok: true, report: raw as unknown as ReconcileReport }
}

// ─── classification ────────────────────────────────────────────────────────────

/** Is this object an allowed image for the rendition, with a type matching the key's extension? */
function typeProblem(e: InventoryEntry, mime: string | null): string | null {
  const v = classifyPublicObjectKey(e.key)
  if (!v.ok) return 'storage key is not an approved public rendition'
  const m = normalizeMimeType(mime ?? '')
  if (!m) return 'source MIME type is unknown'
  if (!allowedMimeTypes(v.rule.type).includes(m)) return `source MIME type ${m} is not allowed`
  if (extensionForMime(m) !== v.extension) return `source MIME type ${m} does not match the .${v.extension} key`
  return null
}

const maxFor = (r: 'medium' | 'thumbnail') => maxBytesFor(r === 'medium' ? 'event-photo-medium' : 'event-photo-thumbnail')

/** Classifies ONE rendition. Exact, ordered rules — an unknown or indeterminate state is NEVER "copy". */
export function classifyRendition(e: InventoryEntry, report: Pick<ReconcileReport, 'publicInspection' | 'privateInspection'>): Omit<PlannedRendition, 'eventSlug' | 'eventId' | 'assetId' | 'rendition' | 'key'> {
  const out = (cls: PlanClass, action: PlanAction, reason: string, bytes: number | null = null) => ({ class: cls, action, reason, bytes })

  if (!e.keyValid) return out('INVESTIGATION_REQUIRED', 'INVESTIGATE_SOURCE_METADATA', 'invalid storage key')
  if (e.eventEligibility === 'unknown') return out('INVESTIGATION_REQUIRED', 'RETRY_INSPECTION', 'event eligibility could not be established')
  if (INELIGIBLE_EVENT.has(e.eventEligibility)) return out('NOT_ELIGIBLE', 'EXCLUDE_FROM_MIGRATION', `event ${e.eventEligibility}`)
  if (e.eventEligibility !== 'eligible') return out('INVESTIGATION_REQUIRED', 'RETRY_INSPECTION', `unrecognised event eligibility "${e.eventEligibility}"`)
  if (e.photo.status !== 'ready' || e.photo.visibility !== 'PUBLIC') return out('NOT_ELIGIBLE', 'EXCLUDE_FROM_MIGRATION', `photo ${e.photo.status}/${e.photo.visibility}`)

  // eligible photo on an eligible event
  if (report.publicInspection === 'skipped' || e.publicCopy.state === 'skipped') {
    return out('PUBLIC_STORAGE_UNAVAILABLE', 'RETRY_INSPECTION', 'public storage was not configured or not inspected')
  }

  const p = e.privateSource
  if (p.state === 'skipped' || report.privateInspection === 'skipped') return out('INVESTIGATION_REQUIRED', 'RETRY_INSPECTION', 'private storage was not inspected')
  if (p.state === 'indeterminate') return out('INVESTIGATION_REQUIRED', 'RETRY_INSPECTION', `private source inspection indeterminate${p.cause ? ` (${p.cause})` : ''}`)
  if (p.state === 'not_checked') return out('INVESTIGATION_REQUIRED', 'RETRY_INSPECTION', 'private source was not checked')
  if (p.state === 'missing') return out('INVESTIGATION_REQUIRED', 'INVESTIGATE_SOURCE_METADATA', 'private source object is missing')

  // private source present — is it the recorded, valid version?
  const recordedEtag = clean(e.recorded.etag)
  if (!recordedEtag) return out('INVESTIGATION_REQUIRED', 'INVESTIGATE_SOURCE_METADATA', 'no recorded source version (ETag)')
  if (!clean(p.etag) || clean(p.etag) !== recordedEtag) return out('INVESTIGATION_REQUIRED', 'INVESTIGATE_SOURCE_METADATA', 'private source version differs from the record (stale ETag)')
  const tp = typeProblem(e, p.mimeType)
  if (tp) return out('INVESTIGATION_REQUIRED', 'INVESTIGATE_SOURCE_METADATA', tp)
  if (typeof p.size === 'number') {
    if (p.size <= 0 || p.size > maxFor(e.rendition)) return out('INVESTIGATION_REQUIRED', 'INVESTIGATE_SOURCE_METADATA', `source size ${p.size} is outside the ${e.rendition} limit`)
    if (typeof e.recorded.size === 'number' && e.recorded.size !== p.size) return out('INVESTIGATION_REQUIRED', 'INVESTIGATE_SOURCE_METADATA', 'source size differs from the record')
  }

  const pub = e.publicCopy
  if (pub.state === 'indeterminate') return out('INVESTIGATION_REQUIRED', 'RETRY_INSPECTION', `public copy inspection indeterminate${pub.cause ? ` (${pub.cause})` : ''}`)
  if (pub.state === 'not_checked') return out('INVESTIGATION_REQUIRED', 'RETRY_INSPECTION', 'public copy was not checked')
  if (pub.state === 'missing') {
    const note = e.confirmation === 'absent' ? 'public copy missing' : 'public copy missing; the existing confirmation must be rebuilt after copying'
    return out('COPY_REQUIRED', 'COPY_PUBLIC_RENDITION', note, typeof p.size === 'number' ? p.size : null)
  }
  // public copy present — does it match the verified source?
  const pubTypeProblem = typeProblem(e, pub.mimeType)
  const versionMatches = !!clean(pub.etag) && clean(pub.etag) === recordedEtag
  const typeMatches = !pubTypeProblem && normalizeMimeType(pub.mimeType ?? '') === normalizeMimeType(p.mimeType ?? '')
  const sizeMatches = typeof pub.size !== 'number' || typeof p.size !== 'number' || pub.size === p.size
  if (!versionMatches || !typeMatches || !sizeMatches) {
    return out('INVESTIGATION_REQUIRED', 'INVESTIGATE_SOURCE_METADATA', `public copy does not match the source (${[!versionMatches && 'version', !typeMatches && 'type', !sizeMatches && 'size'].filter(Boolean).join(', ')})`)
  }
  if (e.confirmation === 'valid') return out('ALREADY_CONFIRMED', 'NONE', 'public copy present and confirmed for the current source')
  return out('CONFIRMATION_REQUIRED', 'REBUILD_CONFIRMATION', e.confirmation === 'invalid' ? 'public copy matches; confirmation is stale' : 'public copy matches; confirmation is missing')
}

// ─── the plan ──────────────────────────────────────────────────────────────────

/**
 * Builds the dry-run plan from a VALIDATED report. Pure; never throws for report content.
 * P2.3 A3.1 — this does NOT authenticate the report. Commands and production-capable code must use
 * `planBackfillFromSignedMergedReport` (inventory/verifiedPlanner.ts), which HMAC-verifies first; that
 * module and tests are the only permitted importers (inventoryIntegrityBoundary.test.ts).
 */
export function planBackfillFromUnverifiedReport(report: ReconcileReport, opts: { planId?: string; now?: () => number } = {}): BackfillPlan {
  const now = (opts.now ?? Date.now)()
  const items: PlannedRendition[] = []
  const seen = new Set<string>()
  let duplicates = 0
  const byClass = zero()
  const byRendition = { medium: zero(), thumbnail: zero() }
  const bytes = { knownToCopy: 0, medium: 0, thumbnail: 0, unknownSizeCount: 0 }
  let missingOrStale = 0
  let indeterminate = 0
  const assetClass = new Map<string, 'eligible' | 'ineligible' | 'undetermined'>()
  const events = new Map<string, EventPlanSummary>()
  const eventAssets = new Map<string, Set<string>>()
  const stalePublic: string[] = []

  for (const e of report.inventory) {
    const id = `${e.assetId}|${e.rendition}`
    if (seen.has(id)) { duplicates += 1; continue }
    seen.add(id)
    const c = classifyRendition(e, report)
    items.push({ eventSlug: e.eventSlug, eventId: e.eventId, assetId: e.assetId, rendition: e.rendition, key: e.key, ...c })
    byClass[c.class] += 1
    byRendition[e.rendition][c.class] += 1

    if (c.class === 'COPY_REQUIRED') {
      if (typeof c.bytes === 'number') { bytes.knownToCopy += c.bytes; bytes[e.rendition] += c.bytes } else bytes.unknownSizeCount += 1
    }
    const recorded = clean(e.recorded.etag)
    if (!recorded || (e.privateSource.state === 'present' && clean(e.privateSource.etag) !== recorded)) missingOrStale += 1
    if (e.privateSource.state === 'indeterminate' || e.publicCopy.state === 'indeterminate') indeterminate += 1
    if (c.class === 'NOT_ELIGIBLE' && e.publicCopy.state === 'present') stalePublic.push(e.key)

    const prior = assetClass.get(e.assetId)
    const mine = c.class === 'NOT_ELIGIBLE' ? 'ineligible' : (e.eventEligibility === 'unknown' || !e.keyValid) ? 'undetermined' : 'eligible'
    if (!prior || (prior === 'eligible' && mine !== 'eligible')) assetClass.set(e.assetId, mine)

    const ev = events.get(e.eventSlug) ?? { eventSlug: e.eventSlug, eventId: e.eventId, eligibility: e.eventEligibility, assets: 0, byClass: zero(), knownBytesToCopy: 0 }
    ev.byClass[c.class] += 1
    if (c.class === 'COPY_REQUIRED' && typeof c.bytes === 'number') ev.knownBytesToCopy += c.bytes
    events.set(e.eventSlug, ev)
    const set = eventAssets.get(e.eventSlug) ?? new Set<string>()
    set.add(e.assetId); eventAssets.set(e.eventSlug, set)
  }
  for (const [slug, ev] of events) ev.assets = eventAssets.get(slug)!.size

  const count = (k: 'eligible' | 'ineligible' | 'undetermined') => [...assetClass.values()].filter(v => v === k).length
  const env = isObj(report.environment) ? report.environment as Record<string, unknown> : {}
  const deploymentEnv = typeof env.deploymentEnv === 'string' ? env.deploymentEnv : ''
  const projectId = typeof env.projectId === 'string' && env.projectId ? env.projectId : null

  // ── readiness: every blocker is listed; any blocker ⇒ NOT READY ─────────────
  const blockers: string[] = []
  // RD-STORAGE Commit 1 — a plan from a dataset older than 7 days is NOT_READY (timezone-safe epoch comparison).
  const dataset = isDatasetProvenance(env.datasetProvenance) ? env.datasetProvenance : null
  if (dataset) {
    const stale = datasetFreshnessError(dataset.extractedAt, now, MAX_DATASET_AGE_FOR_PLAN_MS)
    if (stale) blockers.push(`source dataset ${dataset.datasetId}: ${stale}`)
  }
  if (!report.completed || report.incomplete.length > 0) blockers.push(`reconciliation report is incomplete (${report.incomplete.map(i => i.reason).join('; ') || 'not completed'})`)
  if (report.inventoryTruncated) blockers.push('reconciliation inventory was truncated')
  if (report.publicInspection === 'skipped') blockers.push('public storage inspection was skipped')
  if (report.privateInspection === 'skipped') blockers.push('private storage inspection was skipped')
  if (!deploymentEnv || !projectId) blockers.push('the source report environment / project is not identified')
  if (report.errors.length > 0) blockers.push(`${report.errors.length} unresolved inspection error(s) in the source report`)
  const indeterminateFindings = (report.byCode.INSPECTION_INDETERMINATE ?? 0) + (report.byCode.EVENT_RECORD_UNREADABLE ?? 0) + (report.byCode.EVENT_ELIGIBILITY_MISMATCH ?? 0) + (report.byCode.ORPHAN_CHECK_INCOMPLETE ?? 0)
  if (indeterminateFindings > 0) blockers.push(`${indeterminateFindings} indeterminate finding(s) in the source report`)
  // P2.3 O-2 — an object in the public bucket that is not an approved public object at all (critical) is never
  // something a backfill plan may be reviewed around: it blocks readiness.
  const outsideAllowList = report.byCode.PUBLIC_OBJECT_OUTSIDE_ALLOWLIST ?? 0
  if (outsideAllowList > 0) blockers.push(`${outsideAllowList} public object(s) outside the photo allow-list in the source report`)
  if (byClass.INVESTIGATION_REQUIRED > 0) blockers.push(`${byClass.INVESTIGATION_REQUIRED} rendition(s) require investigation`)
  if (byClass.PUBLIC_STORAGE_UNAVAILABLE > 0) blockers.push(`${byClass.PUBLIC_STORAGE_UNAVAILABLE} eligible rendition(s) could not be checked against public storage`)

  const warnings: string[] = []
  if (duplicates > 0) warnings.push(`${duplicates} duplicate inventory entr${duplicates === 1 ? 'y was' : 'ies were'} skipped`)
  if (bytes.unknownSizeCount > 0) warnings.push(`${bytes.unknownSizeCount} rendition(s) to copy have an unknown size and are excluded from byte totals`)
  if (stalePublic.length > 0) warnings.push(`${stalePublic.length} ineligible rendition(s) still have a public copy (see the reconciliation report; not part of this plan)`)
  for (const i of report.incomplete) warnings.push(`source scan incomplete: ${i.reason}${i.eventSlug ? ` (event ${i.eventSlug})` : ''}`)

  const ready = blockers.length === 0
  return {
    kind: PLAN_KIND,
    schemaVersion: PLAN_SCHEMA_VERSION,
    planId: opts.planId ?? `plan_${now.toString(36)}`,
    plannedAt: new Date(now).toISOString(),
    label: ready ? PLAN_LABEL_READY : PLAN_LABEL_INCOMPLETE,
    readiness: ready ? 'READY_FOR_REVIEW' : 'NOT_READY',
    writesAuthorized: false,
    source: {
      scanId: report.scanId, scannedAt: report.scannedAt, completed: report.completed,
      environment: { deploymentEnv, projectId, firestoreEmulatorHost: typeof env.firestoreEmulatorHost === 'string' ? env.firestoreEmulatorHost : null },
      dataset,
      scope: report.scope, limits: report.limits,
      privateInspection: report.privateInspection, publicInspection: report.publicInspection,
    },
    blockers,
    warnings,
    counts: {
      eventsInspected: typeof report.counts.events === 'number' ? report.counts.events : events.size,
      mediaAssetsInspected: assetClass.size,
      eligiblePhotos: count('eligible'),
      ineligiblePhotos: count('ineligible'),
      undeterminedPhotos: count('undetermined'),
      mediumRenditions: items.filter(i => i.rendition === 'medium').length,
      thumbnailRenditions: items.filter(i => i.rendition === 'thumbnail').length,
      duplicateEntriesSkipped: duplicates,
      byClass, byRendition,
      renditionsExcluded: byClass.NOT_ELIGIBLE,
      missingOrStaleSourceEtags: missingOrStale,
      inaccessibleOrIndeterminate: indeterminate,
    },
    bytes,
    events: [...events.values()],
    items,
  }
}

// ─── markdown ──────────────────────────────────────────────────────────────────

/** Human-readable plan. Asset ids and storage keys only. */
export function formatBackfillPlanMarkdown(p: BackfillPlan): string {
  const L: string[] = []
  const c = p.counts
  L.push(`# Public photo backfill plan — ${p.label}`, '')
  L.push('> This is a dry-run plan. It authorizes **no** writes. Recommended actions are descriptive only.', '')
  L.push('| | |', '|---|---|')
  L.push(`| Plan | \`${p.planId}\` (${p.plannedAt}) |`)
  L.push(`| Source scan | \`${p.source.scanId}\` (${p.source.scannedAt}) · completed: ${p.source.completed} |`)
  L.push(`| Environment | ${p.source.environment.deploymentEnv || '(unknown)'} · project ${p.source.environment.projectId ?? '(unknown)'}${p.source.environment.firestoreEmulatorHost ? ` · emulator ${p.source.environment.firestoreEmulatorHost}` : ''} |`)
  L.push(`| Source dataset | ${p.source.dataset ? `${p.source.dataset.datasetId} · extracted ${p.source.dataset.extractedAt} · fixture ${p.source.dataset.fixtureSha256.slice(0, 12)}…` : '(not identified)'} |`)
  L.push(`| Inspections | private: ${p.source.privateInspection} · public: ${p.source.publicInspection} |`)
  L.push(`| Readiness | **${p.readiness}** · writes authorized: **no** |`, '')
  if (p.blockers.length) { L.push('## Blockers', ''); for (const b of p.blockers) L.push(`- ${b}`); L.push('') }
  if (p.warnings.length) { L.push('## Warnings', ''); for (const w of p.warnings) L.push(`- ${w}`); L.push('') }
  L.push('## Counts', '')
  L.push(`- Events inspected: ${c.eventsInspected} · media assets: ${c.mediaAssetsInspected} (eligible ${c.eligiblePhotos}, ineligible ${c.ineligiblePhotos}, undetermined ${c.undeterminedPhotos})`)
  L.push(`- Renditions: medium ${c.mediumRenditions} · thumbnail ${c.thumbnailRenditions} · duplicates skipped ${c.duplicateEntriesSkipped}`)
  L.push(`- Missing or stale source ETags: ${c.missingOrStaleSourceEtags} · inaccessible / indeterminate: ${c.inaccessibleOrIndeterminate}`, '')
  L.push('| Class | Medium | Thumbnail | Total |', '|---|---:|---:|---:|')
  for (const k of CLASSES) L.push(`| ${k} | ${c.byRendition.medium[k]} | ${c.byRendition.thumbnail[k]} | ${c.byClass[k]} |`)
  L.push('')
  L.push('## Bytes to copy (known source sizes only)', '')
  L.push(`- Total known: ${p.bytes.knownToCopy} bytes (medium ${p.bytes.medium}, thumbnail ${p.bytes.thumbnail})`)
  L.push(`- Renditions to copy with unknown size: ${p.bytes.unknownSizeCount} (excluded from totals)`, '')
  if (p.events.length) {
    L.push('## Events', '', '| Event | Eligibility | Assets | Copy | Confirm | Investigate | Excluded | Known bytes |', '|---|---|---:|---:|---:|---:|---:|---:|')
    for (const e of p.events) L.push(`| \`${e.eventSlug}\` | ${e.eligibility} | ${e.assets} | ${e.byClass.COPY_REQUIRED} | ${e.byClass.CONFIRMATION_REQUIRED} | ${e.byClass.INVESTIGATION_REQUIRED + e.byClass.PUBLIC_STORAGE_UNAVAILABLE} | ${e.byClass.NOT_ELIGIBLE} | ${e.knownBytesToCopy} |`)
    L.push('')
  }
  const section = (title: string, filter: (i: PlannedRendition) => boolean) => {
    const rows = p.items.filter(filter)
    if (!rows.length) return
    L.push(`## ${title}`, '', '| Asset | Rendition | Key | Action | Reason | Bytes |', '|---|---|---|---|---|---:|')
    for (const i of rows) L.push(`| \`${i.assetId}\` | ${i.rendition} | \`${i.key}\` | ${i.action} | ${i.reason} | ${i.bytes ?? ''} |`)
    L.push('')
  }
  section('Investigation required', i => i.class === 'INVESTIGATION_REQUIRED' || i.class === 'PUBLIC_STORAGE_UNAVAILABLE')
  section('Copy required', i => i.class === 'COPY_REQUIRED')
  section('Confirmation required', i => i.class === 'CONFIRMATION_REQUIRED')
  section('Excluded from migration', i => i.class === 'NOT_ELIGIBLE')
  return L.join('\n')
}
