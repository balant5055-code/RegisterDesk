// RD-STORAGE-04 Phase 2B.1 — READ-ONLY public media reconciliation engine.
//
// Compares, per event: media records ↔ expected private sources ↔ actual private objects ↔
// public-copy confirmations ↔ actual public objects ↔ event / gallery eligibility — and reports what
// is inconsistent, with a RECOMMENDED action per finding. It never acts on a recommendation.
//
// ═══ READ-ONLY BY CONSTRUCTION ═══════════════════════════════════════════════
// The engine talks to the world ONLY through `ReconcileReader`, whose methods are all reads (list,
// get, HEAD, resolve). This file imports no repository, no storage service, no Firestore and no
// write function — it cannot mutate anything even by mistake. (reconciliationReader.ts binds the port
// to existing read functions; tests/…/publicMediaReconciliation.test.ts asserts no write is called.)
//
// ═══ SAFE INSPECTION ═════════════════════════════════════════════════════════
//   • Only medium/thumbnail renditions are public-copy candidates (the storage allow-list).
//   • Bounded everywhere: events, assets per event, list pages, root-scan pages, findings, time.
//   • Every external call has a timeout. An error is CLASSIFIED (missing / access denied / missing
//     bucket / timeout / Firestore / unknown) and an inspection error is an INDETERMINATE finding —
//     never "healthy". A HEAD 404 counts as "missing" only after a listing probe of that bucket
//     succeeded for the event (an SDK HEAD cannot tell a missing bucket from a missing key).
//   • Eligibility uses the SAME predicates as the public gate (canExposePublicEvent,
//     isContentTakenDown, the resolved publicGalleryEnabled + its layer) and is CROSS-CHECKED against
//     the authoritative `resolvePublicEvent`; a disagreement is indeterminate.
//   • A public object whose record is missing is REVIEWED, never "safe to delete".

import type { MediaAssetDoc, MediaAssetStatus, PublicCopyRendition } from '@/features/media-studio/types'
import type { ObjectMetadata } from '@/features/platform-storage/types'
import {
  classifyPublicObjectKey, isPublicObjectKey, publicListPrefixesForEvent, verifyPublicCopySource,
} from '@/features/platform-storage/utils/publicObjects'
import { normalizeMimeType } from '@/features/platform-storage/utils/validation'
import { isPublicCopyConfirmed, PUBLIC_COPY_RENDITIONS } from '@/features/media-studio/utils/publicCopyConfirmation'
import { normalizeEtag, sameEtag } from '@/features/media-studio/reconciliation/etagNormalization'
import { canExposePublicEvent } from '@/lib/events/publicVisibility'
import { isContentTakenDown, type ModerationStatus } from '@/lib/admin/moderation'

// ─── vocabulary ────────────────────────────────────────────────────────────────

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info' | 'indeterminate'

export type RecommendedAction =
  | 'COPY_PUBLIC_RENDITION' | 'REMOVE_STALE_PUBLIC_COPY' | 'REBUILD_CONFIRMATION' | 'INVALIDATE_CONFIRMATION'
  | 'REPLACE_PUBLIC_COPY' | 'INVESTIGATE_MISSING_PRIVATE_SOURCE' | 'INVESTIGATE_SOURCE_METADATA'
  | 'INVESTIGATE_INVALID_KEY' | 'RECORD_SOURCE_VERSION' | 'REVIEW_ORPHANED_PUBLIC_OBJECT'
  | 'REVIEW_EVENT_RECORD' | 'REVIEW_GLOBAL_GALLERY_SETTING' | 'RETRY_INSPECTION' | 'CONFIGURE_PUBLIC_STORAGE_TO_INSPECT'
  | 'CONFIGURE_PRIVATE_STORAGE_TO_INSPECT'

export type FindingCode =
  // private storage
  | 'PRIVATE_SOURCE_MISSING' | 'PRIVATE_SOURCE_METADATA_MISMATCH' | 'INVALID_RENDITION_KEY' | 'PRIVATE_SOURCE_VERSION_UNRECORDED'
  // public storage
  | 'PUBLIC_COPY_MISSING' | 'PUBLIC_COPY_UNCONFIRMED' | 'CONFIRMED_PUBLIC_COPY_MISSING' | 'CONFIRMATION_SOURCE_STALE'
  | 'PUBLIC_COPY_MISMATCH' | 'PUBLIC_COPY_FOR_INELIGIBLE_PHOTO' | 'ORPHANED_PUBLIC_OBJECT' | 'PUBLIC_COPY_FOR_INELIGIBLE_EVENT'
  | 'PUBLIC_OBJECT_OUTSIDE_ALLOWLIST' | 'CONFIRMATION_ON_INELIGIBLE_PHOTO' | 'PUBLIC_OBJECTS_UNVERIFIED'
  // event eligibility
  | 'EVENT_ELIGIBLE_PHOTOS_UNPUBLISHED' | 'GALLERY_DISABLED_GLOBALLY' | 'EVENT_RECORD_UNREADABLE'
  | 'EVENT_RECORD_MISSING' | 'EVENT_OWNER_MISMATCH' | 'EVENT_ELIGIBILITY_MISMATCH'
  // inspection
  | 'INSPECTION_INDETERMINATE' | 'PUBLIC_INSPECTION_SKIPPED' | 'PRIVATE_INSPECTION_SKIPPED' | 'ORPHAN_CHECK_INCOMPLETE'

/** THE catalogue: every code's severity, recommended action and meaning. */
export const FINDING_CATALOG: Readonly<Record<FindingCode, { severity: Severity; action: RecommendedAction | 'NONE'; meaning: string }>> = {
  PRIVATE_SOURCE_MISSING:            { severity: 'high',     action: 'INVESTIGATE_MISSING_PRIVATE_SOURCE', meaning: 'A ready photo\'s recorded private rendition is not in the private bucket.' },
  PRIVATE_SOURCE_METADATA_MISMATCH:  { severity: 'medium',   action: 'INVESTIGATE_SOURCE_METADATA',       meaning: 'The private object exists but its size, type or version differs from the record.' },
  INVALID_RENDITION_KEY:             { severity: 'high',     action: 'INVESTIGATE_INVALID_KEY',           meaning: 'A medium/thumbnail record points at a key outside the approved shape or another event.' },
  PRIVATE_SOURCE_VERSION_UNRECORDED: { severity: 'low',      action: 'RECORD_SOURCE_VERSION',             meaning: 'The record has no source ETag (written before RD-STORAGE-04); it can never be confirmed.' },
  PUBLIC_COPY_MISSING:               { severity: 'medium',   action: 'COPY_PUBLIC_RENDITION',             meaning: 'An eligible photo has no public copy and no confirmation.' },
  PUBLIC_COPY_UNCONFIRMED:           { severity: 'low',      action: 'REBUILD_CONFIRMATION',              meaning: 'An eligible photo has a public copy but no confirmation (it is served signed).' },
  CONFIRMED_PUBLIC_COPY_MISSING:     { severity: 'high',     action: 'COPY_PUBLIC_RENDITION',             meaning: 'A confirmation exists but the public object is missing (a broken public image once served).' },
  CONFIRMATION_SOURCE_STALE:         { severity: 'medium',   action: 'REBUILD_CONFIRMATION',              meaning: 'The confirmation does not match the current recorded source (version or path) or is malformed.' },
  PUBLIC_COPY_MISMATCH:              { severity: 'high',     action: 'REPLACE_PUBLIC_COPY',               meaning: 'The public object\'s version, type or size does not match the verified source.' },
  PUBLIC_COPY_FOR_INELIGIBLE_PHOTO:  { severity: 'critical', action: 'REMOVE_STALE_PUBLIC_COPY',          meaning: 'A public object exists for a photo that is not ready and PUBLIC.' },
  ORPHANED_PUBLIC_OBJECT:            { severity: 'high',     action: 'REVIEW_ORPHANED_PUBLIC_OBJECT',     meaning: 'An approved-shape public object has no media record in this event (review — never auto-delete).' },
  PUBLIC_COPY_FOR_INELIGIBLE_EVENT:  { severity: 'critical', action: 'REMOVE_STALE_PUBLIC_COPY',          meaning: 'A public object exists for an event that is unpublished, taken down, missing, or has its gallery disabled.' },
  PUBLIC_OBJECT_OUTSIDE_ALLOWLIST:   { severity: 'critical', action: 'REVIEW_ORPHANED_PUBLIC_OBJECT',     meaning: 'An object in the public bucket is not an approved public object at all.' },
  CONFIRMATION_ON_INELIGIBLE_PHOTO:  { severity: 'medium',   action: 'INVALIDATE_CONFIRMATION',           meaning: 'A confirmation remains on a photo or event that is no longer eligible.' },
  PUBLIC_OBJECTS_UNVERIFIED:         { severity: 'info',     action: 'RETRY_INSPECTION',                  meaning: 'Approved-shape public objects of events outside this scan\'s scope were seen but not verified.' },
  EVENT_ELIGIBLE_PHOTOS_UNPUBLISHED: { severity: 'medium',   action: 'COPY_PUBLIC_RENDITION',             meaning: 'An eligible event has eligible photos without confirmed public copies (e.g. eligible again).' },
  GALLERY_DISABLED_GLOBALLY:         { severity: 'info',     action: 'REVIEW_GLOBAL_GALLERY_SETTING',     meaning: 'The public gallery is disabled by the global/plan layer; any public objects are stale.' },
  EVENT_RECORD_UNREADABLE:           { severity: 'indeterminate', action: 'RETRY_INSPECTION',             meaning: 'The event record or its gallery setting could not be read.' },
  EVENT_RECORD_MISSING:              { severity: 'high',     action: 'REVIEW_EVENT_RECORD',               meaning: 'Media references an event whose public record does not exist.' },
  EVENT_OWNER_MISMATCH:              { severity: 'high',     action: 'REVIEW_EVENT_RECORD',               meaning: 'The event record\'s owner / draft id differs from the media\'s.' },
  EVENT_ELIGIBILITY_MISMATCH:        { severity: 'indeterminate', action: 'RETRY_INSPECTION',             meaning: 'The eligibility classification disagrees with the authoritative public gate.' },
  INSPECTION_INDETERMINATE:          { severity: 'indeterminate', action: 'RETRY_INSPECTION',             meaning: 'An inspection failed (access denied, missing bucket, timeout, Firestore or unknown error).' },
  PUBLIC_INSPECTION_SKIPPED:         { severity: 'info',     action: 'CONFIGURE_PUBLIC_STORAGE_TO_INSPECT', meaning: 'Public storage is not configured for this deployment; public objects were NOT inspected.' },
  PRIVATE_INSPECTION_SKIPPED:        { severity: 'info',     action: 'CONFIGURE_PRIVATE_STORAGE_TO_INSPECT', meaning: 'Private storage (R2) is not configured or not usable here; private sources were NOT inspected.' },
  ORPHAN_CHECK_INCOMPLETE:           { severity: 'indeterminate', action: 'RETRY_INSPECTION',             meaning: 'The orphan check could not complete (listing or record paging was incomplete).' },
}

export type InspectionErrorClass = 'NOT_FOUND' | 'ACCESS_DENIED' | 'BUCKET_NOT_FOUND' | 'TIMEOUT' | 'NOT_CONFIGURED' | 'FIRESTORE_ERROR' | 'UNKNOWN'

export type EventEligibility =
  | 'eligible' | 'unpublished' | 'taken_down' | 'gallery_disabled_event' | 'gallery_disabled_global' | 'not_found' | 'unknown'

export interface Finding {
  code:       FindingCode
  severity:   Severity
  action:     RecommendedAction | 'NONE'
  eventSlug?: string
  eventId?:   string
  assetId?:   string
  rendition?: PublicCopyRendition
  /** An object key — never a URL. */
  key?:       string
  cause?:     InspectionErrorClass
  detail?:    string
}

// ─── the read-only port ────────────────────────────────────────────────────────

export interface EventRef {
  organizerUid: string; eventId: string; eventSlug: string
  /** The gallery document this event was found through (all-events scans) — the resume cursor. */
  galleryId?: string
}
export interface EventRecordView { exists: boolean; uid?: string; draftId?: string; lifecycleStatus?: string | null; moderationStatus?: ModerationStatus | null }
export interface Page<T> { items: T[]; nextCursor: string | null }

/** EVERY method is a read. There is deliberately no write in this interface. */
export interface ReconcileReader {
  environment(): {
    deploymentEnv: string; privateBucket: string; publicBucket: string; publicState: string; publicInspectable: boolean
    /** Phase 2B.1.1 — whether private R2 sources can be inspected, and why not when they cannot. */
    privateInspectable: boolean; privateSkipReason?: string
    /** Phase 2B.2 — which Firestore was read (project id; emulator host when an emulator). */
    projectId?: string; firestoreEmulatorHost?: string | null
    /** Phase 2C.2.1 — identity of the storage CONTENTS when it is a fixture (bucket names alone are not enough). */
    storageIdentity?: string
    /** RD-STORAGE Commit 1 — the verified source dataset of an offline inventory scan (absent for other readers). */
    datasetProvenance?: { datasetId: string; extractedAt: string; datasetTag: string; fixtureSha256: string }
  }
  listGalleriesPage(cursor: string | null, limit: number): Promise<Page<EventRef>>
  readEvent(eventSlug: string): Promise<EventRecordView>
  galleryEnabled(ref: EventRef): Promise<{ enabled: boolean; source: 'event' | 'plan' | 'global' }>
  authoritativeEligible(eventSlug: string): Promise<boolean>
  listAssetsPage(ref: EventRef, status: MediaAssetStatus, cursor: string | null, limit: number): Promise<Page<MediaAssetDoc>>
  privateProbe(eventSlug: string): Promise<void>
  privateHead(key: string): Promise<ObjectMetadata>
  publicList(prefix: string, cursor: string | null, limit: number): Promise<Page<ObjectMetadata>>
  publicHead(key: string): Promise<ObjectMetadata>
  publicScan(cursor: string | null, limit: number): Promise<Page<ObjectMetadata>>
}

// ─── options + report ──────────────────────────────────────────────────────────

export interface ReconcileOptions {
  scope:              { kind: 'event'; eventSlug: string } | { kind: 'all'; galleryCursor?: string | null }
  maxEvents?:         number
  pageSize?:          number
  maxAssetsPerEvent?: number
  maxPublicListPages?: number
  perCallTimeoutMs?:  number
  timeBudgetMs?:      number
  maxFindings?:       number
  scanPublicRoot?:    boolean
  maxRootPages?:      number
  /** Phase 2B.2 — cap on per-rendition inventory entries kept in the report (default 20000). */
  maxInventory?:      number
  /**
   * Phase 2C.2 — where the time budget may stop a scan. 'anywhere' (default, unchanged behaviour)
   * may stop inside an event, leaving it partially inspected. 'between-events' stops only between
   * events, so every started event is inspected to its own limits and a resumed scan never has to
   * re-inspect a half-scanned event (each event stays bounded by maxAssetsPerEvent and per-call
   * timeouts).
   */
  budgetCheck?:       'anywhere' | 'between-events'
  now?:               () => number
  scanId?:            string
}

/**
 * Phase 2C.2 — which slice of the gallery listing an all-events scan covered (absent for a
 * single-event scan). Galleries are consumed in document-id order, strictly after
 * `startGalleryCursor`. `nextGalleryCursor` is where the NEXT scan must start to continue without a
 * gap; it is null when nothing is left (`listingExhausted`) and also null — with listingExhausted
 * false — when the scan stopped somewhere it cannot be resumed from (never treated as covered).
 */
export interface ReconcileCoverage {
  startGalleryCursor: string | null
  nextGalleryCursor:  string | null
  listingExhausted:   boolean
}

/** Phase 2B.2 — the report's identity: what a consumer (the backfill planner) validates first. */
export const RECONCILE_REPORT_KIND = 'registerdesk.publicMediaReconciliation' as const
export const RECONCILE_REPORT_SCHEMA_VERSION = 1 as const

/** What was observed about ONE object (private source or public copy). Keys and metadata only. */
export interface ObservedObject {
  state:    'present' | 'missing' | 'indeterminate' | 'skipped' | 'not_checked'
  etag:     string | null
  size:     number | null
  mimeType: string | null
  cause?:   InspectionErrorClass
}

/**
 * Phase 2B.2 — ONE medium/thumbnail rendition as the scan saw it. The backfill planner classifies
 * these; it never re-inspects anything. Asset ids and storage keys only — no personal data, no URLs.
 */
export interface InventoryEntry {
  eventSlug:        string
  eventId:          string
  assetId:          string
  rendition:        PublicCopyRendition
  key:              string
  keyValid:         boolean
  photo:            { status: MediaAssetStatus; visibility: string }
  eventEligibility: EventEligibility
  /** What the media record says about the source. */
  recorded:         { etag: string | null; size: number | null; mimeType: string | null }
  privateSource:    ObservedObject
  publicCopy:       ObservedObject
  /** valid = isPublicCopyConfirmed; invalid = present but not valid for the current source; absent. */
  confirmation:     'valid' | 'invalid' | 'absent'
  /** Finding codes raised for THIS rendition. */
  findings:         FindingCode[]
}

export interface EventSummary { eventSlug: string; eventId: string; eligibility: EventEligibility; mediaRecords: number; findings: number }

export interface ReconcileReport {
  kind:          typeof RECONCILE_REPORT_KIND
  schemaVersion: typeof RECONCILE_REPORT_SCHEMA_VERSION
  scanId:      string
  scannedAt:   string
  mode:        'read-only'
  environment: ReturnType<ReconcileReader['environment']>
  scope:       ReconcileOptions['scope']
  limits:      Required<Omit<ReconcileOptions, 'scope' | 'now' | 'scanId' | 'scanPublicRoot' | 'budgetCheck'>> & { scanPublicRoot: boolean; budgetCheck?: 'anywhere' | 'between-events' }
  /** Phase 2C.2 — all-events scans only. */
  coverage?:   ReconcileCoverage
  publicInspection: 'performed' | 'skipped'
  privateInspection: 'performed' | 'skipped'
  /** Why each inspection was skipped (absent when performed). */
  inspectionNotes: { private?: string; public?: string }
  counts: {
    events: number; mediaRecords: number; duplicateRecordsSkipped: number
    privateObjectsChecked: number; publicObjectsListed: number; publicObjectsChecked: number; healthy: number
  }
  findings:          Finding[]
  findingsTruncated: boolean
  byCode:            Partial<Record<FindingCode, number>>
  bySeverity:        Partial<Record<Severity, number>>
  errors:            Array<{ where: string; cause: InspectionErrorClass; detail: string }>
  incomplete:        Array<{ reason: string; eventSlug?: string; resumeGalleryCursor?: string | null }>
  events:            EventSummary[]
  /** Phase 2B.2 — one entry per inspected medium/thumbnail rendition (capped). */
  inventory:          InventoryEntry[]
  inventoryTruncated: boolean
  completed:         boolean
}

// ─── helpers ───────────────────────────────────────────────────────────────────

class ReconcileTimeout extends Error { constructor(ms: number) { super(`timed out after ${ms} ms`); this.name = 'ReconcileTimeout' } }

/** Classifies a failure WITHOUT ever treating it as healthy. */
export function classifyInspectionError(err: unknown): InspectionErrorClass {
  if (err instanceof ReconcileTimeout || (err as { name?: unknown })?.name === 'ReconcileTimeout') return 'TIMEOUT'
  const e = err as { name?: unknown; code?: unknown }
  if (e?.name === 'StorageError') {
    switch (e.code) {
      case 'NOT_FOUND':           return 'NOT_FOUND'
      case 'INVALID_CREDENTIALS': return 'ACCESS_DENIED'
      case 'FORBIDDEN':           return 'ACCESS_DENIED'
      case 'BUCKET_NOT_FOUND':    return 'BUCKET_NOT_FOUND'
      case 'NOT_CONFIGURED':      return 'NOT_CONFIGURED'
      default:                    return 'UNKNOWN'
    }
  }
  if (typeof e?.code === 'number') return 'FIRESTORE_ERROR'   // gRPC status from the Firestore SDK
  return 'UNKNOWN'
}

const errDetail = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 200)

const DEFAULTS = {
  maxEvents: 25, pageSize: 100, maxAssetsPerEvent: 3000, maxPublicListPages: 20,
  perCallTimeoutMs: 10_000, timeBudgetMs: 50_000, maxFindings: 2000, maxRootPages: 5, maxInventory: 20_000,
}

const STATUSES: readonly MediaAssetStatus[] = ['ready', 'pending', 'deleted']

// ─── the engine ────────────────────────────────────────────────────────────────

/** Per-event inspection state, passed explicitly to the per-asset inspector. */
interface EventScanState {
  ref:                EventRef
  summary:            EventSummary
  publicKeys:         Map<string, ObjectMetadata>
  publicListOk:       boolean
  publicListComplete: boolean
  privateOk:          boolean
  knownPaths:         Set<string>
}

/** Runs one bounded, read-only reconciliation scan. Never throws for an inspection failure. */
export async function reconcilePublicMedia(reader: ReconcileReader, options: ReconcileOptions): Promise<ReconcileReport> {
  const now = options.now ?? Date.now
  const started = now()
  const L = {
    maxEvents:          Math.max(1, options.maxEvents ?? DEFAULTS.maxEvents),
    pageSize:           Math.max(1, Math.min(options.pageSize ?? DEFAULTS.pageSize, 500)),
    maxAssetsPerEvent:  Math.max(1, options.maxAssetsPerEvent ?? DEFAULTS.maxAssetsPerEvent),
    maxPublicListPages: Math.max(1, options.maxPublicListPages ?? DEFAULTS.maxPublicListPages),
    perCallTimeoutMs:   Math.max(1, options.perCallTimeoutMs ?? DEFAULTS.perCallTimeoutMs),
    timeBudgetMs:       Math.max(1, options.timeBudgetMs ?? DEFAULTS.timeBudgetMs),
    maxFindings:        Math.max(1, options.maxFindings ?? DEFAULTS.maxFindings),
    maxRootPages:       Math.max(1, options.maxRootPages ?? DEFAULTS.maxRootPages),
    maxInventory:       Math.max(1, options.maxInventory ?? DEFAULTS.maxInventory),
    scanPublicRoot:     options.scanPublicRoot === true,
    budgetCheck:        options.budgetCheck === 'between-events' ? 'between-events' as const : 'anywhere' as const,
  }
  const env = reader.environment()
  const report: ReconcileReport = {
    kind: RECONCILE_REPORT_KIND,
    schemaVersion: RECONCILE_REPORT_SCHEMA_VERSION,
    scanId: options.scanId ?? `recon_${started.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    scannedAt: new Date(started).toISOString(),
    mode: 'read-only',
    environment: env,
    scope: options.scope,
    limits: L,
    publicInspection: env.publicInspectable ? 'performed' : 'skipped',
    privateInspection: env.privateInspectable ? 'performed' : 'skipped',
    inspectionNotes: {
      ...(env.privateInspectable ? {} : { private: env.privateSkipReason || 'private storage not configured' }),
      ...(env.publicInspectable ? {} : { public: `public storage ${env.publicState}` }),
    },
    counts: { events: 0, mediaRecords: 0, duplicateRecordsSkipped: 0, privateObjectsChecked: 0, publicObjectsListed: 0, publicObjectsChecked: 0, healthy: 0 },
    findings: [], findingsTruncated: false, byCode: {}, bySeverity: {}, errors: [], incomplete: [], events: [],
    inventory: [], inventoryTruncated: false, completed: false,
  }

  /** Collector for the rendition currently being inspected (scan is sequential — no interleaving). */
  let slotCodes: FindingCode[] | null = null
  const add = (code: FindingCode, f: Omit<Finding, 'code' | 'severity' | 'action'> = {}): void => {
    if (slotCodes) slotCodes.push(code)
    const c = FINDING_CATALOG[code]
    report.byCode[code] = (report.byCode[code] ?? 0) + 1
    report.bySeverity[c.severity] = (report.bySeverity[c.severity] ?? 0) + 1
    if (report.findings.length < L.maxFindings) report.findings.push({ code, severity: c.severity, action: c.action, ...f })
    else report.findingsTruncated = true
  }
  const t = async <T,>(p: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new ReconcileTimeout(L.perCallTimeoutMs)), L.perCallTimeoutMs) })])
    } finally { if (timer) clearTimeout(timer) }
  }
  const overBudget = () => now() - started > L.timeBudgetMs
  const indeterminate = (where: string, err: unknown, f: Omit<Finding, 'code' | 'severity' | 'action'> = {}): void => {
    const cause = classifyInspectionError(err)
    report.errors.push({ where, cause, detail: errDetail(err) })
    add('INSPECTION_INDETERMINATE', { ...f, cause, detail: where })
  }

  if (!env.publicInspectable) add('PUBLIC_INSPECTION_SKIPPED', { detail: `public storage state: ${env.publicState}` })
  // Phase 2B.1.1 — a deliberate, explicit skip (never an ambiguous per-event "indeterminate").
  if (!env.privateInspectable) add('PRIVATE_INSPECTION_SKIPPED', { detail: env.privateSkipReason || 'private storage not configured' })

  // ── 1. which events ─────────────────────────────────────────────────────────
  /** Phase 2C.2 — set when the gallery listing stopped early (event limit / listing failure). */
  let listingBoundary: { cursor: string | null } | null = null
  const targets = await resolveTargets()

  // ── 2. each event ───────────────────────────────────────────────────────────
  const scannedSlugs = new Set<string>()
  // Phase 2C.2 — a budget stop BEFORE an event is a clean boundary: the next scan resumes right after
  // the last event this one started (its gallery id), or at this scan's own start cursor.
  let budgetBoundary: { cursor: string | null } | 'unresumable' | null = null
  for (let i = 0; i < targets.length; i++) {
    const ref = targets[i]
    if (overBudget()) {
      const resume = options.scope.kind !== 'all' ? undefined
        : i === 0 ? (options.scope.galleryCursor ?? null)
        : targets[i - 1].galleryId
      if (options.scope.kind === 'all') budgetBoundary = resume === undefined ? 'unresumable' : { cursor: resume }
      report.incomplete.push({ reason: 'time budget reached', eventSlug: ref.eventSlug, ...(resume !== undefined ? { resumeGalleryCursor: resume } : {}) })
      break
    }
    scannedSlugs.add(ref.eventSlug)
    await scanEvent(ref)
  }

  // ── 3. optional bounded scan of the whole public bucket ───────────────────
  if (L.scanPublicRoot && env.publicInspectable && !overBudget()) await scanPublicRoot()

  if (options.scope.kind === 'all') {
    const start = options.scope.galleryCursor ?? null
    // The EARLIEST boundary wins: a budget stop always precedes the listing boundary.
    // `listingBoundary` is assigned inside the scan's nested functions, which TypeScript's flow analysis does not
    // see (it would narrow the variable to `null` here); read it through its declared type.
    const listed = listingBoundary as { cursor: string | null } | null
    report.coverage = budgetBoundary === 'unresumable'
      ? { startGalleryCursor: start, nextGalleryCursor: null, listingExhausted: false }
      : budgetBoundary
        ? { startGalleryCursor: start, nextGalleryCursor: budgetBoundary.cursor, listingExhausted: false }
        : listed
          ? { startGalleryCursor: start, nextGalleryCursor: listed.cursor, listingExhausted: false }
          : { startGalleryCursor: start, nextGalleryCursor: null, listingExhausted: true }
    // Phase 2C.2.1 — every window-boundary entry names the EFFECTIVE resume point (the earliest
    // boundary). A later event-limit cursor superseded by a budget stop is not a second resume point,
    // and a merge can then verify boundary entries against `coverage` by exact equality.
    for (const i of report.incomplete) if (i.resumeGalleryCursor !== undefined) i.resumeGalleryCursor = report.coverage.nextGalleryCursor
  }

  report.completed = report.incomplete.length === 0
  return report

  // ═══ steps (function declarations in the engine body; hoisted) ═════════════

  async function resolveTargets(): Promise<EventRef[]> {
    const out: EventRef[] = []
    if (options.scope.kind === 'event') {
      const slug = options.scope.eventSlug
      try {
        const rec = await t(reader.readEvent(slug))
        out.push({ eventSlug: slug, organizerUid: rec.uid ?? '', eventId: rec.draftId ?? '' })
      } catch (err) {
        const cause = classifyInspectionError(err)
        report.errors.push({ where: `event:${slug}`, cause, detail: errDetail(err) })
        add('EVENT_RECORD_UNREADABLE', { eventSlug: slug, cause })
        report.incomplete.push({ reason: 'event record unreadable', eventSlug: slug })
      }
      return out
    }
    const seen = new Set<string>()
    let cursor = options.scope.galleryCursor ?? null
    let more = true
    let lastConsumedGallery: string | null = cursor
    while (more) {
      let page: Page<EventRef>
      try { page = await t(reader.listGalleriesPage(cursor, L.pageSize)) } catch (err) {
        indeterminate('galleries', err)
        report.incomplete.push({ reason: 'gallery listing failed', resumeGalleryCursor: cursor })
        listingBoundary = { cursor }
        return out
      }
      for (const g of page.items) {
        if (!g.eventId) {
          // Phase 2C.2.1 — never silent: media under a gallery with no event id cannot be listed.
          report.incomplete.push({ reason: `gallery ${g.galleryId ?? '(no id)'} has no event id — its media cannot be listed` })
          lastConsumedGallery = g.galleryId ?? lastConsumedGallery
          continue
        }
        if (seen.has(g.eventId)) { lastConsumedGallery = g.galleryId ?? lastConsumedGallery; continue }
        if (out.length >= L.maxEvents) {
          // An event on THIS page is left over: the scan is incomplete, resumable after the last
          // gallery actually consumed (never silently dropped).
          report.incomplete.push({ reason: `event limit reached (${L.maxEvents})`, resumeGalleryCursor: lastConsumedGallery })
          listingBoundary = { cursor: lastConsumedGallery }
          return out
        }
        seen.add(g.eventId)
        out.push(g)
        lastConsumedGallery = g.galleryId ?? lastConsumedGallery
      }
      cursor = page.nextCursor
      more = cursor !== null
    }
    return out
  }

  async function scanEvent(ref: EventRef): Promise<void> {
    report.counts.events += 1
    const findingsBefore = totalFindings(report)
    const state: EventScanState = {
      ref,
      summary: { eventSlug: ref.eventSlug, eventId: ref.eventId, eligibility: 'unknown', mediaRecords: 0, findings: 0 },
      publicKeys: new Map(), publicListOk: env.publicInspectable, publicListComplete: env.publicInspectable,
      privateOk: true, knownPaths: new Set(),
    }

    // 2a. eligibility — the gate's own predicates, cross-checked with the gate.
    state.summary.eligibility = await classifyEligibility(reader, ref, t, add, report)
    if (state.summary.eligibility === 'gallery_disabled_global') add('GALLERY_DISABLED_GLOBALLY', { eventSlug: ref.eventSlug, eventId: ref.eventId })

    // 2b. public listing of the event's approved prefixes (bounded).
    if (env.publicInspectable) {
      for (const prefix of publicListPrefixesForEvent(ref.eventSlug)) {
        let cursor: string | null = null
        let pages = 0
        do {
          let page: Page<ObjectMetadata>
          try { page = await t(reader.publicList(prefix, cursor, L.pageSize)) } catch (err) {
            indeterminate(`public list ${prefix}`, err, { eventSlug: ref.eventSlug })
            state.publicListOk = false; state.publicListComplete = false
            // Phase 2C.2.1 — a FAILED listing is at least as incomplete as a truncated one.
            report.incomplete.push({ reason: 'public listing failed', eventSlug: ref.eventSlug })
            cursor = null
            break
          }
          for (const o of page.items) { state.publicKeys.set(o.path, o); report.counts.publicObjectsListed += 1 }
          cursor = page.nextCursor
          pages += 1
        } while (cursor && pages < L.maxPublicListPages)
        if (cursor) {
          state.publicListComplete = false
          report.incomplete.push({ reason: `public listing truncated at ${L.maxPublicListPages} pages`, eventSlug: ref.eventSlug })
        }
        if (!state.publicListOk) break
      }
    }

    // 2c. private bucket probe — so a HEAD 404 can mean "missing", not "no bucket". Not attempted at
    // all when private inspection is skipped (reported once, explicitly, above).
    if (!env.privateInspectable) {
      state.privateOk = false
    } else {
      try { await t(reader.privateProbe(ref.eventSlug)) } catch (err) {
        state.privateOk = false
        indeterminate('private probe', err, { eventSlug: ref.eventSlug })
      }
    }

    // 2d. media records, per status, bounded.
    const seenAssets = new Set<string>()
    let assetsComplete = !!ref.organizerUid && !!ref.eventId
    let unpublishedEligible = 0
    if (!ref.organizerUid || !ref.eventId) {
      // Phase 2C.2.1 — records are listed by (organizerUid, eventId); without both none can be read.
      report.incomplete.push({ reason: 'event has no owner or event id — media records not listed', eventSlug: ref.eventSlug })
    }
    if (ref.organizerUid && ref.eventId) {
      let inspected = 0
      outer: for (const status of STATUSES) {
        let cursor: string | null = null
        do {
          if (L.budgetCheck === 'anywhere' && overBudget()) { assetsComplete = false; report.incomplete.push({ reason: 'time budget reached', eventSlug: ref.eventSlug }); break outer }
          if (inspected >= L.maxAssetsPerEvent) { assetsComplete = false; report.incomplete.push({ reason: `asset limit reached (${L.maxAssetsPerEvent})`, eventSlug: ref.eventSlug }); break outer }
          let page: Page<MediaAssetDoc>
          // Never fetch past the per-event cap: the page shrinks to what is left of it.
          try { page = await t(reader.listAssetsPage(ref, status, cursor, Math.min(L.pageSize, L.maxAssetsPerEvent - inspected))) } catch (err) {
            indeterminate(`assets:${status}`, err, { eventSlug: ref.eventSlug })
            assetsComplete = false
            // Phase 2C.2.1 — the rest of this status's records were never read: never silent.
            report.incomplete.push({ reason: `asset listing failed (${status})`, eventSlug: ref.eventSlug })
            break
          }
          for (const asset of page.items) {
            if (seenAssets.has(asset.assetId)) { report.counts.duplicateRecordsSkipped += 1; continue }
            seenAssets.add(asset.assetId)
            inspected += 1
            report.counts.mediaRecords += 1
            state.summary.mediaRecords += 1
            unpublishedEligible += await inspectAsset(state, asset)
          }
          cursor = page.nextCursor
        } while (cursor)
      }
    }

    // 2e. public objects nobody claims.
    if (env.publicInspectable && state.publicListOk) {
      const elig = state.summary.eligibility
      for (const key of state.publicKeys.keys()) {
        if (state.knownPaths.has(key)) continue
        if (!isPublicObjectKey(key)) { add('PUBLIC_OBJECT_OUTSIDE_ALLOWLIST', { eventSlug: ref.eventSlug, key }); continue }
        if (elig !== 'eligible' && elig !== 'unknown') {
          add('PUBLIC_COPY_FOR_INELIGIBLE_EVENT', { eventSlug: ref.eventSlug, eventId: ref.eventId, key, detail: `event ${elig}; no media record` })
        } else if (assetsComplete) {
          add('ORPHANED_PUBLIC_OBJECT', { eventSlug: ref.eventSlug, eventId: ref.eventId, key })
        }
      }
      if (!assetsComplete || !state.publicListComplete) add('ORPHAN_CHECK_INCOMPLETE', { eventSlug: ref.eventSlug })
    }
    if (state.summary.eligibility === 'eligible' && unpublishedEligible > 0) {
      add('EVENT_ELIGIBLE_PHOTOS_UNPUBLISHED', { eventSlug: ref.eventSlug, eventId: ref.eventId, detail: `${unpublishedEligible} rendition(s) without a confirmed public copy` })
    }
    state.summary.findings = totalFindings(report) - findingsBefore
    report.events.push(state.summary)
  }

  /** One asset's medium/thumbnail slots. Returns how many eligible slots lack a confirmed copy. */
  async function inspectAsset(state: EventScanState, asset: MediaAssetDoc): Promise<number> {
    const { ref, summary } = state
    let missingForEligible = 0
    const photoPublic = asset.status === 'ready' && asset.visibility === 'PUBLIC'
    for (const r of PUBLIC_COPY_RENDITIONS) {
      const rec = asset.renditions?.[r]
      // Phase 2C.2.1 — a READY photo must have both renditions; a missing one is recorded (invalid
      // key → investigation), never skipped. Pending/deleted records may legitimately lack them.
      if (!rec?.path && asset.status !== 'ready') continue
      const key = rec?.path ?? ''
      const base = { eventSlug: ref.eventSlug, eventId: ref.eventId, assetId: asset.assetId, rendition: r, key }
      // Phase 2B.2 — the inventory entry for this rendition, filled in as it is inspected and pushed
      // on EVERY exit path (finally). Nothing here is re-read: it is exactly what the scan observed.
      const confirmationPresent = !!(asset.publicCopies && (asset.publicCopies as Record<string, unknown>)[r])
      const entry: InventoryEntry = {
        ...base, keyValid: true,
        photo: { status: asset.status, visibility: asset.visibility },
        eventEligibility: summary.eligibility,
        recorded: { etag: rec?.etag ?? null, size: typeof rec?.size === 'number' ? rec.size : null, mimeType: rec?.mimeType ?? null },
        privateSource: { state: 'not_checked', etag: null, size: null, mimeType: null },
        publicCopy:    { state: 'not_checked', etag: null, size: null, mimeType: null },
        confirmation:  isPublicCopyConfirmed(asset, r) ? 'valid' : confirmationPresent ? 'invalid' : 'absent',
        findings: [],
      }
      slotCodes = entry.findings
      try {
        if (!rec?.path) {
          entry.keyValid = false
          add('INVALID_RENDITION_KEY', { ...base, detail: `ready photo has no ${r} rendition` })
          continue
        }
        const v = classifyPublicObjectKey(key)
        if (!v.ok || v.eventSlug !== ref.eventSlug) {
          entry.keyValid = false
          add('INVALID_RENDITION_KEY', { ...base, detail: v.ok ? 'key belongs to another event' : v.reason })
          continue
        }
        state.knownPaths.add(key)
        const slotStart = totalFindings(report)

        // private source (ready photos only — a pending upload may not have bytes yet)
        if (asset.status === 'ready') {
          if (!state.privateOk) {
            // event-level skip / INDETERMINATE already recorded; this slot cannot be called healthy
            entry.privateSource.state = env.privateInspectable ? 'indeterminate' : 'skipped'
          } else {
            // P2.3 O-2 — versions compare in the canonical unquoted form ("abc" ≡ abc; W/"abc" ≠ abc);
            // an empty or quote-only recorded ETag is no version at all. Observed values are kept as they are.
            if (!normalizeEtag(rec.etag)) add('PRIVATE_SOURCE_VERSION_UNRECORDED', base)
            try {
              const meta = await t(reader.privateHead(key))
              report.counts.privateObjectsChecked += 1
              entry.privateSource = { state: 'present', etag: meta.checksum ?? null, size: typeof meta.size === 'number' ? meta.size : null, mimeType: meta.mimeType ?? null }
              const diffs: string[] = []
              if (normalizeEtag(rec.etag) && normalizeEtag(meta.checksum) && !sameEtag(rec.etag, meta.checksum)) diffs.push('version')
              if (typeof rec.size === 'number' && rec.size !== meta.size) diffs.push('size')
              if (rec.mimeType && normalizeMimeType(rec.mimeType) !== normalizeMimeType(meta.mimeType)) diffs.push('type')
              if (diffs.length) add('PRIVATE_SOURCE_METADATA_MISMATCH', { ...base, detail: diffs.join(',') })
            } catch (err) {
              const cause = classifyInspectionError(err)
              if (cause === 'NOT_FOUND') { entry.privateSource.state = 'missing'; add('PRIVATE_SOURCE_MISSING', base) }
              else { entry.privateSource = { state: 'indeterminate', etag: null, size: null, mimeType: null, cause }; indeterminate(`private head ${key}`, err, base) }
            }
          }
        }

        // Never "healthy" without the public side, and never on an indeterminate private side.
        if (!env.publicInspectable) { entry.publicCopy.state = 'skipped'; continue }
        if (!state.publicListOk) { entry.publicCopy.state = 'indeterminate'; continue }

        // does the public object exist? (listing when complete, HEAD to confirm/describe)
        let exists = state.publicKeys.has(key)
        let pm: ObjectMetadata | null = null
        if (exists || !state.publicListComplete) {
          try { pm = await t(reader.publicHead(key)); exists = true; report.counts.publicObjectsChecked += 1 } catch (err) {
            const cause = classifyInspectionError(err)
            if (cause === 'NOT_FOUND') exists = false
            else { entry.publicCopy = { state: 'indeterminate', etag: null, size: null, mimeType: null, cause }; indeterminate(`public head ${key}`, err, base); continue }
          }
        }
        entry.publicCopy = exists && pm
          ? { state: 'present', etag: pm.checksum ?? null, size: typeof pm.size === 'number' ? pm.size : null, mimeType: pm.mimeType ?? null }
          : { state: 'missing', etag: null, size: null, mimeType: null }

        const confirmed = entry.confirmation === 'valid'
        const eligibility = summary.eligibility

        if (eligibility === 'unknown') {
          if (exists || confirmationPresent) add('INSPECTION_INDETERMINATE', { ...base, detail: 'event eligibility could not be determined' })
          continue
        }
        const shouldBePublic = photoPublic && eligibility === 'eligible'

        if (shouldBePublic) {
          if (!exists) {
            add(confirmationPresent ? 'CONFIRMED_PUBLIC_COPY_MISSING' : 'PUBLIC_COPY_MISSING', base)
            missingForEligible += 1
          } else {
            const check = verifyPublicCopySource(key, { contentType: pm?.mimeType, contentLength: pm?.size, etag: pm?.checksum })
            const versionDiffers = !!(normalizeEtag(pm?.checksum) && normalizeEtag(rec.etag) && !sameEtag(pm?.checksum, rec.etag))
            if (!check.ok || versionDiffers) add('PUBLIC_COPY_MISMATCH', { ...base, detail: versionDiffers ? 'version differs from source' : (check.ok ? '' : check.reason) })
            if (!confirmationPresent) { add('PUBLIC_COPY_UNCONFIRMED', base); missingForEligible += 1 }
            else if (!confirmed) { add('CONFIRMATION_SOURCE_STALE', base); missingForEligible += 1 }
          }
        } else {
          if (exists) {
            if (eligibility !== 'eligible') add('PUBLIC_COPY_FOR_INELIGIBLE_EVENT', { ...base, detail: `event ${eligibility}` })
            else add('PUBLIC_COPY_FOR_INELIGIBLE_PHOTO', { ...base, detail: `photo ${asset.status}/${asset.visibility}` })
          }
          if (confirmationPresent) {
            add('CONFIRMATION_ON_INELIGIBLE_PHOTO', { ...base, detail: eligibility !== 'eligible' ? `event ${eligibility}` : `photo ${asset.status}/${asset.visibility}` })
          }
        }
        if (asset.status === 'ready' && !state.privateOk) continue
        if (totalFindings(report) === slotStart) report.counts.healthy += 1
      } finally {
        slotCodes = null
        entry.eventEligibility = summary.eligibility
        if (report.inventory.length < L.maxInventory) report.inventory.push(entry)
        else if (!report.inventoryTruncated) {
          report.inventoryTruncated = true
          report.incomplete.push({ reason: `inventory limit reached (${L.maxInventory})` })
        }
      }
    }
    return missingForEligible
  }

  async function scanPublicRoot(): Promise<void> {
    let cursor: string | null = null
    let pages = 0
    let unverified = 0
    do {
      let page: Page<ObjectMetadata>
      try { page = await t(reader.publicScan(cursor, L.pageSize)) } catch (err) { indeterminate('public root scan', err); cursor = null; break }
      for (const o of page.items) {
        report.counts.publicObjectsListed += 1
        const v = classifyPublicObjectKey(o.path)
        if (!v.ok) add('PUBLIC_OBJECT_OUTSIDE_ALLOWLIST', { key: o.path })
        else if (!scannedSlugs.has(v.eventSlug)) unverified += 1
      }
      cursor = page.nextCursor
      pages += 1
    } while (cursor && pages < L.maxRootPages)
    if (cursor) report.incomplete.push({ reason: `public root scan truncated at ${L.maxRootPages} pages` })
    if (unverified > 0) add('PUBLIC_OBJECTS_UNVERIFIED', { detail: `${unverified} approved-shape object(s) of events outside this scan` })
  }
}


function totalFindings(r: ReconcileReport): number {
  let n = 0
  for (const v of Object.values(r.byCode)) n += v ?? 0
  return n
}

async function classifyEligibility(
  reader: ReconcileReader, ref: EventRef,
  t: <T>(p: Promise<T>) => Promise<T>,
  add: (code: FindingCode, f?: Omit<Finding, 'code' | 'severity' | 'action'>) => void,
  report: ReconcileReport,
): Promise<EventEligibility> {
  let rec: EventRecordView
  try { rec = await t(reader.readEvent(ref.eventSlug)) } catch (err) {
    const cause = classifyInspectionError(err)
    report.errors.push({ where: `event:${ref.eventSlug}`, cause, detail: errDetail(err) })
    add('EVENT_RECORD_UNREADABLE', { eventSlug: ref.eventSlug, eventId: ref.eventId, cause })
    // Phase 2C.2.1 — as a single-event scan already does: an unread record is incompleteness.
    report.incomplete.push({ reason: 'event record unreadable', eventSlug: ref.eventSlug })
    return 'unknown'
  }
  if (!rec.exists) { add('EVENT_RECORD_MISSING', { eventSlug: ref.eventSlug, eventId: ref.eventId }); return 'not_found' }
  if ((rec.uid && rec.uid !== ref.organizerUid) || (rec.draftId && rec.draftId !== ref.eventId)) {
    add('EVENT_OWNER_MISMATCH', { eventSlug: ref.eventSlug, eventId: ref.eventId })
    return 'unknown'
  }

  let verdict: EventEligibility
  if (!canExposePublicEvent(rec.lifecycleStatus ?? null)) verdict = 'unpublished'
  else if (isContentTakenDown(rec.moderationStatus ?? null)) verdict = 'taken_down'
  else {
    try {
      const g = await t(reader.galleryEnabled(ref))
      verdict = g.enabled ? 'eligible' : (g.source === 'event' ? 'gallery_disabled_event' : 'gallery_disabled_global')
    } catch (err) {
      const cause = classifyInspectionError(err)
      report.errors.push({ where: `gallery setting:${ref.eventSlug}`, cause, detail: errDetail(err) })
      add('EVENT_RECORD_UNREADABLE', { eventSlug: ref.eventSlug, eventId: ref.eventId, cause, detail: 'gallery setting unreadable' })
      report.incomplete.push({ reason: 'event eligibility unreadable', eventSlug: ref.eventSlug })
      return 'unknown'
    }
  }

  // Cross-check with the authoritative gate — never invent a rule.
  try {
    const authoritative = await t(reader.authoritativeEligible(ref.eventSlug))
    if (authoritative !== (verdict === 'eligible')) {
      add('EVENT_ELIGIBILITY_MISMATCH', { eventSlug: ref.eventSlug, eventId: ref.eventId, detail: `classified ${verdict}, gate says ${authoritative ? 'eligible' : 'ineligible'}` })
      return 'unknown'
    }
  } catch (err) {
    const cause = classifyInspectionError(err)
    report.errors.push({ where: `gate:${ref.eventSlug}`, cause, detail: errDetail(err) })
    add('EVENT_RECORD_UNREADABLE', { eventSlug: ref.eventSlug, eventId: ref.eventId, cause, detail: 'public gate could not be evaluated' })
    report.incomplete.push({ reason: 'event eligibility unreadable', eventSlug: ref.eventSlug })
    return 'unknown'
  }
  return verdict
}

// ─── human summary ─────────────────────────────────────────────────────────────

/** A human-readable summary. Contains codes, counts and keys only — no URLs, no secrets. */
export function formatReconcileSummary(r: ReconcileReport): string {
  const lines: string[] = []
  lines.push(`RegisterDesk public media reconciliation — ${r.mode.toUpperCase()}`)
  lines.push(`scan ${r.scanId} at ${r.scannedAt}`)
  lines.push(`environment: ${r.environment.deploymentEnv} · private bucket ${r.environment.privateBucket || '(unset)'} · public ${r.environment.publicState}${r.environment.publicBucket ? ` (${r.environment.publicBucket})` : ''}`)
  lines.push(`scope: ${r.scope.kind === 'event' ? `event ${r.scope.eventSlug}` : 'all events (bounded)'}`)
  lines.push(`private inspection: ${r.privateInspection}${r.inspectionNotes.private ? ` (${r.inspectionNotes.private})` : ''}`)
  lines.push(`public inspection: ${r.publicInspection}${r.inspectionNotes.public ? ` (${r.inspectionNotes.public})` : ''}`)
  const c = r.counts
  lines.push(`events ${c.events} · media records ${c.mediaRecords} (dup skipped ${c.duplicateRecordsSkipped}) · private checked ${c.privateObjectsChecked} · public listed ${c.publicObjectsListed} / checked ${c.publicObjectsChecked} · healthy ${c.healthy}`)
  const sev = (['critical', 'high', 'medium', 'low', 'info', 'indeterminate'] as Severity[]).map(s => `${s} ${r.bySeverity[s] ?? 0}`).join(' · ')
  lines.push(`findings by severity: ${sev}${r.findingsTruncated ? ' (finding list truncated; counts are complete)' : ''}`)
  for (const [code, n] of Object.entries(r.byCode).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))) {
    const cat = FINDING_CATALOG[code as FindingCode]
    lines.push(`  ${String(n).padStart(5)}  ${code}  [${cat.severity}] → ${cat.action}`)
  }
  if (r.errors.length) lines.push(`errors: ${r.errors.length} (${[...new Set(r.errors.map(e => e.cause))].join(', ')})`)
  for (const i of r.incomplete) lines.push(`INCOMPLETE: ${i.reason}${i.eventSlug ? ` (event ${i.eventSlug})` : ''}${i.resumeGalleryCursor ? ` · resume from gallery ${i.resumeGalleryCursor}` : ''}`)
  lines.push(r.completed ? 'scan completed (indeterminate findings, if any, are NOT healthy)' : 'scan INCOMPLETE — results cover only what was inspected')
  lines.push('Recommendations are descriptive only; this scan changed nothing.')
  return lines.join('\n')
}
