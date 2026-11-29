// RD-STORAGE-07 Phase 2C.4 — the SANITIZED inventory dataset: schema, field allow-list, validator.
//
// The dataset is the ONLY artefact that crosses from the (future) production extraction boundary to
// the local emulator. It holds the minimum fields the reconciliation engine reads — nothing else.
// The validator is strict: unknown keys, sensitive-looking values, URLs, duplicate identities and
// undeclared ownership inconsistencies are refused. Error messages name PATHS, never values.
// Pure: no I/O.

import { assertSafeKey } from '@/features/platform-storage/utils/paths'
import { classifyPublicObjectKey, publicListPrefixesForEvent } from '@/features/platform-storage/utils/publicObjects'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY, pseudonymKeyId } from './pseudonym'

export const DATASET_KIND = 'registerdesk.sanitizedInventoryDataset' as const
/** v2 (Phase 2C.5): organizer uids are keyed pseudonyms; object lastModified is not collected; per-call timeout. */
export const DATASET_SCHEMA_VERSION = 2 as const
/** `o_` + 24 hex: HMAC-SHA-256 of the organizer uid under a per-extraction secret key (never stored). */
export const ORGANIZER_PSEUDONYM = /^o_[a-f0-9]{24}$/
export const RENDITIONS = ['medium', 'thumbnail'] as const
export type Rendition = typeof RENDITIONS[number]
/** P2.3 A1 — the only extraction stages an error or a stop may name. */
export const DATASET_STAGES = ['firestore', 'r2'] as const

/**
 * P2.3 A1 — hard upper bounds. Each list is checked BEFORE its entries are examined, so an oversized
 * input is refused without per-entry work; `maxDatasetBytes` is checked before JSON parsing
 * (`parseDatasetJson`, `checkDatasetByteLength`).
 */
export const DATASET_BOUNDS = Object.freeze({
  maxDatasetBytes:    256 * 1024 * 1024,
  maxFindings:        250_000,
  maxErrors:          10_000,
  maxIncomplete:      10_000,
  /** per mediaSettings record */
  maxOverrideEntries: 5_000,
})

/** Why a stored photo key is refused (codes only — never the key itself). */
export type PhotoKeyProblem = 'unsafe-key' | 'not-an-approved-photo-key' | 'rendition-mismatch' | 'event-slug-mismatch'

/**
 * P2.3 A1 — a rendition or public-copy path must be a safe key AND the exact approved photo-key shape
 * `events/{slug}/photos/{rendition}/{uuid}.{ext}` (features/platform-storage/utils/publicObjects.ts),
 * stored under the SAME rendition, with `{slug}` equal to the asset's `eventSlug`. Pure; never throws.
 */
export function checkPhotoKey(path: string, rendition: Rendition, eventSlug: string | null): PhotoKeyProblem | null {
  try { assertSafeKey(path) } catch { return 'unsafe-key' }
  const k = classifyPublicObjectKey(path)
  if (!k.ok) return 'not-an-approved-photo-key'
  if (k.rule.rendition !== rendition) return 'rendition-mismatch'
  if (eventSlug === null || k.eventSlug !== eventSlug) return 'event-slug-mismatch'
  return null
}
const PHOTO_KEY_MESSAGE: Record<PhotoKeyProblem, string> = {
  'unsafe-key':                'is not a safe object key',
  'not-an-approved-photo-key': 'is not an approved photo key (events/{slug}/photos/{medium|thumbnail}/{uuid}.{ext})',
  'rendition-mismatch':        'is stored under a different rendition',
  'event-slug-mismatch':       "does not belong to the asset's eventSlug",
}

// ─── allow-list (documentation + the projection the extractor applies) ─────────

/** Exactly what is exported per source document. Anything else is never copied. */
export const FIELD_ALLOW_LIST = {
  mediaGalleries:                ['galleryId', 'organizerUid', 'eventId', 'eventSlug'],
  events:                        ['uid', 'draftId', 'lifecycleStatus', 'status', 'moderationStatus'],
  'system/businessConfiguration': ['mediaStudio.publicGalleryEnabled'],
  mediaSettings:                 ['eventLimitOverrides.<eventId>.publicGalleryEnabled'],
  mediaAssets: [
    'assetId', 'organizerUid', 'eventId', 'eventSlug', 'status', 'visibility',
    'renditions.medium.{path,size,mimeType,etag}', 'renditions.thumbnail.{path,size,mimeType,etag}',
    'publicCopies.medium.{path,sourceEtag,confirmedAt}', 'publicCopies.thumbnail.{path,sourceEtag,confirmedAt}',
  ],
} as const

/**
 * Firestore field masks the FUTURE production adapter must send (documents.get `mask` / query
 * `select`). A mask is a projection, NOT access control — the extractor projects again regardless.
 * Map-valued fields with dynamic keys (eventLimitOverrides) cannot be masked per key; the extractor
 * keeps only `publicGalleryEnabled` from each entry.
 */
export const SOURCE_FIELD_MASKS = {
  mediaGalleries:                ['galleryId', 'organizerUid', 'eventId', 'eventSlug'],
  events:                        ['uid', 'draftId', 'lifecycleStatus', 'status', 'moderationStatus'],
  'system/businessConfiguration': ['mediaStudio.publicGalleryEnabled'],
  mediaSettings:                 ['eventLimitOverrides'],
  mediaAssets:                   ['assetId', 'organizerUid', 'eventId', 'eventSlug', 'status', 'visibility', 'renditions.medium', 'renditions.thumbnail', 'publicCopies.medium', 'publicCopies.thumbnail'],
} as const

/** Known top-level source fields that are DELIBERATELY excluded (anything else → UNKNOWN_SOURCE_FIELD notice). */
export const KNOWN_EXCLUDED_FIELDS = {
  mediaGalleries: ['schemaVersion', 'name', 'preset', 'slug', 'description', 'assetCount', 'albumCount', 'bytesStored', 'bytesOriginalSource', 'coverAssetId', 'createdBy', 'createdAt', 'updatedAt'],
  events: [
    'slug', 'eventType', 'eventSubtype', 'customEventSubtype', 'campaignType', 'visibility', 'pricing', 'eventDetails', 'planType', 'capacityPlan',
    'totalCapacity', 'registrationForm', 'accessControl', 'linkedCampaignSlug', 'linkedCampaign', 'emailProvider', 'refundWindow', 'refundRequestWindow',
    'waitlist', 'waitlistEnabled', 'publishAgreement', 'publishedAt', 'updatedAt', 'reviewCycle', 'cancelledAt', 'cancelledBy', 'cancelReason',
    'moderationReason', 'moderationBy', 'moderationAt', 'rejectionReason', 'changesComment', 'reviewDeadline', 'reviewClosure', 'archivedAt', 'createdAt',
  ],
  'system/businessConfiguration': ['_meta', 'licensing', 'communication', 'wallet', 'fees', 'payments', 'settlements', 'branding', 'featureFlags', 'integrations', 'security'],
  mediaSettings: ['organizerUid', 'schemaVersion', 'defaultProfileId', 'generateThumbnail', 'generateMedium', 'keepOriginal', 'defaultVisibility', 'branding', 'updatedAt'],
  mediaAssets: [
    'schemaVersion', 'galleryId', 'albumId', 'checksum', 'originalFilename', 'bytesStored', 'bytesOriginalSource', 'mimeType', 'width', 'height',
    'profileId', 'publicCleanupPending', 'publicCleanupPaths', 'uploadedBy', 'uploadedAt', 'updatedAt', 'downloadCount',
  ],
} as const

// ─── types ─────────────────────────────────────────────────────────────────────

export interface SGallery { id: string; galleryId: string | null; organizerUid: string | null; eventId: string | null; eventSlug: string | null }
export interface SEvent { id: string; uid: string | null; draftId: string | null; lifecycleStatus: string | null; status: string | null; moderationStatus: string | null }
export interface SBusinessConfig { present: boolean; mediaStudio: { publicGalleryEnabled: boolean | null } }
export interface SSettings { id: string; eventLimitOverrides: Record<string, { publicGalleryEnabled: boolean }> }
export interface SRendition { path: string | null; size: number | null; mimeType: string | null; etag: string | null }
export interface SCopy { path: string | null; sourceEtag: string | null; confirmedAt: number | null }
export interface SAsset {
  id: string; assetId: string | null; organizerUid: string | null; eventId: string | null; eventSlug: string | null
  status: string | null; visibility: string | null
  renditions: { medium: SRendition | null; thumbnail: SRendition | null }
  publicCopies: { medium: SCopy | null; thumbnail: SCopy | null }
}
export interface SObject { key: string; size: number; contentType: string | null; etag: string | null; lastModified: string | null }

export type DatasetFindingCode =
  | 'MISSING_REQUIRED_FIELD' | 'INVALID_FIELD_VALUE' | 'OWNERSHIP_MISMATCH' | 'EVENT_RECORD_MISSING'
  | 'ASSET_EVENT_MISMATCH' | 'DOCUMENT_TOO_LARGE' | 'UNKNOWN_SOURCE_FIELD' | 'UNSAFE_IDENTIFIER'
  /** P2.3 WP-10 — a collection-wide count() is HIGHER than what was extracted (documents outside the extraction scope,
   *  e.g. assets of an event with no gallery). A NOTICE: recorded, never blocking. A LOWER total is an incomplete entry. */
  | 'COUNT_EXCEEDS_EXTRACTED'
  /** P2.3 O-2 (WP-7) — a key LISTED under an approved public photo prefix that is not itself an approved photo key
   *  (e.g. an original, a document, a nested path). Never HEADed; recorded as a stray public object (key + listing
   *  size/ETag, contentType null). BLOCKING for review: the offline engine reports it critical and the plan is NOT_READY. */
  | 'OUTSIDE_ALLOW_LIST'
export const NOTICE_CODES: ReadonlySet<DatasetFindingCode> = new Set(['UNKNOWN_SOURCE_FIELD', 'COUNT_EXCEEDS_EXTRACTED'])
export interface DatasetFinding { code: DatasetFindingCode; collection: string; id: string; field?: string }

/** P2.3 O-2 — an OUTSIDE_ALLOW_LIST finding names `collection: 'storage/public'`, the event slug (id) and the rendition (field). */
export const STRAY_FINDING_COLLECTION = 'storage/public'

/**
 * P2.3 O-2 — where a public key that is NOT an approved photo key was listed: the event slug and rendition of
 * the approved listing prefix (`events/{slug}/photos/{medium|thumbnail}/`) it sits under, or null if it sits
 * under none (then it can never have come from an approved listing).
 */
export function strayLocation(key: string): { slug: string; rendition: Rendition } | null {
  const parts = key.split('/')
  if (parts.length < 5 || parts[0] !== 'events' || !(RENDITIONS as readonly string[]).includes(parts[3])) return null
  const rendition = parts[3] as Rendition
  let prefixes: string[]
  try { prefixes = publicListPrefixesForEvent(parts[1]) } catch { return null }
  const prefix = prefixes.find(p => p.endsWith(`/${rendition}/`))
  return prefix && key.startsWith(prefix) && key.length > prefix.length ? { slug: parts[1], rendition } : null
}

/** P2.3 O-2 — a public object whose key is not an approved photo key (the only objects that may lack a type/version). */
export const isStrayPublicKey = (key: string) => !classifyPublicObjectKey(key).ok
export interface DatasetError { stage: 'firestore' | 'r2'; where: string; cause: string }
export interface DatasetIncomplete { stage: 'firestore' | 'r2'; reason: string; resumable: boolean }

export interface ExtractionLimits {
  galleryPageSize: number; maxGalleriesPerRun: number; maxAssetsPerEvent: number
  maxRecords: number; maxDocumentBytes: number; maxObjectsPerPrefix: number; perCallTimeoutMs: number
}
export const DEFAULT_EXTRACTION_LIMITS: ExtractionLimits = {
  galleryPageSize: 100, maxGalleriesPerRun: 500, maxAssetsPerEvent: 3000, maxRecords: 200_000, maxDocumentBytes: 1_048_576, maxObjectsPerPrefix: 10_000, perCallTimeoutMs: 10_000,
}

// ─── P2.3 A2 · source and storage identities ─────────────────────────────────────
//
// `source` describes WHO read Firestore; `storage` describes WHO read R2. Fake and production kinds never
// mix in one dataset. Identity metadata is NAMES and SCOPES only: never a token, key, secret, account id
// or access-key id. The one email allowed anywhere in a dataset is the pinned inventory service account.

export const SOURCE_KINDS = ['fake', 'firestore-rest'] as const
export const STORAGE_KINDS = ['fake', 'r2-temp-credentials', 'metadata-worker'] as const
export type SourceKind = typeof SOURCE_KINDS[number]
export type StorageKind = typeof STORAGE_KINDS[number]
/** The dedicated inventory service account (RD-STORAGE-06/-08); the only accepted Firestore principal. */
export const INVENTORY_SERVICE_ACCOUNT_ID = 'rd-inventory-extractor'
export const inventoryPrincipalFor = (projectId: string) => `${INVENTORY_SERVICE_ACCOUNT_ID}@${projectId}.iam.gserviceaccount.com`
/** A temporary R2 credential may carry exactly these actions (never GetObject, Put, Copy or Delete). */
export const R2_TEMP_CREDENTIAL_ACTIONS = ['HeadObject', 'ListObjectsV2'] as const
export const R2_TEMP_CREDENTIAL_TTL_SECONDS = Object.freeze({ min: 60, max: 3600 })
/** The metadata Worker caller may hold exactly these operations. */
export const METADATA_WORKER_OPERATIONS = ['head', 'identity', 'list'] as const

/**
 * P2.3 A2 — `source.environment` is an explicit allow-list, compared exactly (case-sensitive). Anything
 * else ('prod', 'Production', 'staging', 'preview', 'dev', …) is refused as unknown or ambiguous.
 *
 *   fake source            'emulator'   — the Firestore emulator / fake world
 *                          'test'       — unit-test fixtures
 *   firestore-rest source  'production' — the real production inventory
 *                          'rehearsal'  — a real, explicitly NON-production project (e.g. a throwaway project)
 *                          'simulation' — the offline keyless-contract simulation over fake data
 *
 * Project and environment must agree, and neither is inferred from the other: a fake source names a demo-
 * project; 'production' is valid ONLY with PRODUCTION_PROJECT_ID, and the production project is valid ONLY
 * when the dataset explicitly says 'production'. A project name never makes a dataset production on its own.
 */
export const FAKE_SOURCE_ENVIRONMENTS = ['emulator', 'test'] as const
export const FIRESTORE_REST_ENVIRONMENTS = ['production', 'rehearsal', 'simulation'] as const
/** The production Firebase project — the repository's `.firebaserc` "production" alias (not a secret). */
export const PRODUCTION_PROJECT_ID = 'registerdesk-c91a3'

export type DatasetSource =
  | { kind: 'fake'; projectId: string; environment: string }
  | { kind: 'firestore-rest'; projectId: string; environment: string; databaseId: string; principal: string }
export type DatasetStorage =
  | { kind: 'fake'; privateBucket: string; publicBucket: string }
  | { kind: 'r2-temp-credentials'; privateBucket: string; publicBucket: string; principal: string; allowedActions: string[]; ttlSeconds: number }
  | { kind: 'metadata-worker'; privateBucket: string; publicBucket: string; principal: string; operations: string[] }

export interface SanitizedDataset {
  kind: typeof DATASET_KIND; schemaVersion: typeof DATASET_SCHEMA_VERSION
  datasetId: string
  /** Who read Firestore (P2.3 A2). */
  source: DatasetSource
  /** Phase 2C.5 — how organizer uids were replaced. `keyId` identifies the key (sha-256 prefix); the key itself is never stored. */
  pseudonymization: { organizerUid: 'hmac-sha256-96'; keyId: string }
  /** Who read R2 (P2.3 A2); null until the storage extraction runs. */
  storage: DatasetStorage | null
  extractedAt: string; updatedAt: string
  scope: { kind: 'all' }
  limits: ExtractionLimits
  extraction: {
    firestore: { state: 'in_progress' | 'exhausted' | 'stopped'; nextGalleryCursor: string | null; runs: number; pagesRead: number }
    r2: { state: 'not_started' | 'complete' | 'stopped'; prefixesListed: number; objectsHeaded: number }
  }
  records: {
    galleries: SGallery[]; events: SEvent[]; businessConfiguration: SBusinessConfig | null
    mediaSettings: SSettings[]; mediaAssets: SAsset[]
  }
  objects: { private: SObject[]; public: SObject[] }
  findings: DatasetFinding[]
  errors: DatasetError[]
  incomplete: DatasetIncomplete[]
  totals: {
    galleries: number; events: number; mediaSettings: number; mediaAssets: number; renditions: number
    privateObjects: number; publicObjects: number; privateBytes: number; publicBytes: number
  }
}

// ─── helpers ───────────────────────────────────────────────────────────────────

export const DOC_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}$/
export const ENUM_LIKE = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/
const MIME = /^[a-z]+\/[a-z0-9.+-]{1,60}$/
const ETAG = /^"?[A-Za-z0-9_.:/+=-]{1,200}"?$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
/** No value in the dataset may look like contact data, a URL or a signed request. */
const SENSITIVE_VALUE = /@|:\/\/|x-amz-|signature=|bearer\s|-----begin|\bpasscode\b/i
const PROJECT_ID = /^[a-z][a-z0-9-]{3,40}$/
/** Same rule as the production Firestore design (firestoreProductionAdapter.ts). */
const DATABASE_ID = /^(\(default\)|[a-z][a-z0-9-]{2,61}[a-z0-9])$/
/** A non-secret, human-chosen principal label: lowercase words joined by hyphens. */
const PRINCIPAL_LABEL = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){1,7}$/

/**
 * P2.3 A2 — a storage principal label. It names a caller (e.g. an Access service-token name); it must
 * never BE a credential: no word may be a long hex/alphanumeric run (access-key ids, token ids, secrets).
 */
export function isPrincipalLabel(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 63 || !PRINCIPAL_LABEL.test(v) || SENSITIVE_VALUE.test(v)) return false
  return v.split('-').every(w => w.length <= 24 && !/^[a-f0-9]{12,}$/.test(w) && !/\d{6,}/.test(w))
}
const sameSet = (v: unknown, expected: readonly string[]) =>
  Array.isArray(v) && v.length === expected.length && v.every(x => typeof x === 'string') && [...v].sort().join('\n') === [...expected].sort().join('\n')
let fakeKeyId: string | null = null
const fakeSourceKeyId = () => (fakeKeyId ??= pseudonymKeyId(FAKE_SOURCE_TEST_PSEUDONYM_KEY))

/** P2.3 A2 — the environment label against the allow-list for its kind, and against the project. */
function environmentErrors(v: V, kind: 'fake' | 'firestore-rest', projectId: unknown, environment: unknown): void {
  const allowed: readonly string[] = kind === 'fake' ? FAKE_SOURCE_ENVIRONMENTS : FIRESTORE_REST_ENVIRONMENTS
  if (typeof environment !== 'string' || !allowed.includes(environment)) {
    v.fail('source.environment', `must be one of: ${allowed.join(', ')} (for a ${kind} source)`); return
  }
  if (typeof projectId !== 'string') return
  if (kind === 'fake') {
    if (!projectId.startsWith('demo-')) v.fail('source.projectId', 'a fake source must name a demo- (emulator) project')
  } else if (environment === 'production' && projectId !== PRODUCTION_PROJECT_ID) {
    v.fail('source.environment', 'production is valid only for the production project')
  } else if (environment !== 'production' && projectId === PRODUCTION_PROJECT_ID) {
    v.fail('source.environment', 'the production project must be explicitly labelled production')
  }
}

/**
 * P2.3 A2 — problems with a `source` block (paths + reasons; never values). Empty = valid.
 * `environment: false` skips only the environment checks — for an extractor RESUME, whose label comes from
 * the dataset itself and is validated there (validateDataset) before any read.
 */
export function sourceIdentityErrors(s: unknown, opts: { environment?: boolean } = {}): string[] {
  const v = new V()
  const checkEnvironment = opts.environment !== false
  const kind = isObj(s) ? s.kind : undefined
  if (kind === 'fake') {
    if (v.keys(s, 'source', ['kind', 'projectId', 'environment'])) {
      v.str((s as Obj).projectId, 'source.projectId', PROJECT_ID, false)
      if (checkEnvironment) environmentErrors(v, 'fake', (s as Obj).projectId, (s as Obj).environment)
    }
  } else if (kind === 'firestore-rest') {
    if (v.keys(s, 'source', ['kind', 'projectId', 'environment', 'databaseId', 'principal'])) {
      const x = s as Obj
      v.str(x.projectId, 'source.projectId', PROJECT_ID, false)
      if (typeof x.projectId === 'string' && x.projectId.startsWith('demo-')) v.fail('source.projectId', 'a production source cannot name a demo- (emulator) project')
      if (checkEnvironment) environmentErrors(v, 'firestore-rest', x.projectId, x.environment)
      v.str(x.databaseId, 'source.databaseId', DATABASE_ID, false)
      // The one pinned email: compared EXACTLY, never pattern-matched (so no other address can pass).
      if (typeof x.projectId !== 'string' || x.principal !== inventoryPrincipalFor(x.projectId)) v.fail('source.principal', `must be exactly the dedicated inventory service account (${INVENTORY_SERVICE_ACCOUNT_ID}@<source.projectId>.iam.gserviceaccount.com)`)
    }
  } else if (!isObj(s)) v.fail('source', 'must be an object')
  else v.fail('source.kind', `must be one of: ${SOURCE_KINDS.join(', ')}`)
  return v.errors
}

/** P2.3 A2 — problems with a non-null `storage` block (paths + reasons; never values). Empty = valid. */
export function storageIdentityErrors(s: unknown): string[] {
  const v = new V()
  const kind = isObj(s) ? s.kind : undefined
  const fields: Record<StorageKind, string[]> = {
    'fake':                ['kind', 'privateBucket', 'publicBucket'],
    'r2-temp-credentials': ['kind', 'privateBucket', 'publicBucket', 'principal', 'allowedActions', 'ttlSeconds'],
    'metadata-worker':     ['kind', 'privateBucket', 'publicBucket', 'principal', 'operations'],
  }
  if (!isObj(s)) { v.fail('storage', 'must be an object or null'); return v.errors }
  if (!(STORAGE_KINDS as readonly unknown[]).includes(kind)) { v.fail('storage.kind', `must be one of: ${STORAGE_KINDS.join(', ')}`); return v.errors }
  if (!v.keys(s, 'storage', fields[kind as StorageKind])) return v.errors
  v.str(s.privateBucket, 'storage.privateBucket', BUCKET, false); v.str(s.publicBucket, 'storage.publicBucket', BUCKET, false)
  if (s.privateBucket === s.publicBucket) v.fail('storage', 'private and public buckets must differ')
  if (kind !== 'fake' && !isPrincipalLabel(s.principal)) v.fail('storage.principal', 'must be a non-secret principal label (lowercase words joined by hyphens; never a key, token or id)')
  if (kind === 'r2-temp-credentials') {
    if (!sameSet(s.allowedActions, R2_TEMP_CREDENTIAL_ACTIONS)) v.fail('storage.allowedActions', `must be exactly: ${R2_TEMP_CREDENTIAL_ACTIONS.join(', ')}`)
    const t = s.ttlSeconds
    if (typeof t !== 'number' || !Number.isSafeInteger(t) || t < R2_TEMP_CREDENTIAL_TTL_SECONDS.min || t > R2_TEMP_CREDENTIAL_TTL_SECONDS.max) v.fail('storage.ttlSeconds', `must be an integer from ${R2_TEMP_CREDENTIAL_TTL_SECONDS.min} to ${R2_TEMP_CREDENTIAL_TTL_SECONDS.max}`)
  }
  if (kind === 'metadata-worker' && !sameSet(s.operations, METADATA_WORKER_OPERATIONS)) v.fail('storage.operations', `must be exactly: ${METADATA_WORKER_OPERATIONS.join(', ')}`)
  return v.errors
}

/** P2.3 A2 — fake and production kinds never mix in one dataset (null storage = not yet extracted). */
export function identityPairingError(sourceKind: unknown, storageKind: unknown): string | null {
  if (storageKind === null || storageKind === undefined) return null
  if (!(SOURCE_KINDS as readonly unknown[]).includes(sourceKind) || !(STORAGE_KINDS as readonly unknown[]).includes(storageKind)) return null
  return (sourceKind === 'fake') === (storageKind === 'fake') ? null
    : 'storage.kind: must match the source (fake storage only with a fake source; production storage only with a production source)'
}

export function computeTotals(d: Pick<SanitizedDataset, 'records' | 'objects'>): SanitizedDataset['totals'] {
  const r = d.records
  return {
    galleries: r.galleries.length, events: r.events.length, mediaSettings: r.mediaSettings.length, mediaAssets: r.mediaAssets.length,
    renditions: r.mediaAssets.reduce((n, a) => n + (a.renditions.medium ? 1 : 0) + (a.renditions.thumbnail ? 1 : 0), 0),
    privateObjects: d.objects.private.length, publicObjects: d.objects.public.length,
    privateBytes: d.objects.private.reduce((n, o) => n + o.size, 0), publicBytes: d.objects.public.reduce((n, o) => n + o.size, 0),
  }
}

export function isDatasetComplete(d: SanitizedDataset): boolean {
  return d.extraction.firestore.state === 'exhausted' && d.extraction.r2.state === 'complete' && d.incomplete.length === 0 && d.errors.length === 0
}

// ─── strict validator ──────────────────────────────────────────────────────────

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

class V {
  errors: string[] = []
  fail(path: string, what: string) { if (this.errors.length < 50) this.errors.push(`${path}: ${what}`) }
  keys(o: unknown, path: string, allowed: readonly string[]): o is Obj {
    if (!isObj(o)) { this.fail(path, 'must be an object'); return false }
    for (const k of Object.keys(o)) if (!allowed.includes(k)) this.fail(path, `unknown field "${k.replace(/[^A-Za-z0-9_]/g, '?').slice(0, 40)}"`)
    for (const k of allowed) if (!(k in o)) this.fail(path, `missing field "${k}"`)
    return true
  }
  str(v: unknown, path: string, re: RegExp | null, nullable = true, max = 1024): void {
    if (v === null && nullable) return
    if (typeof v !== 'string' || v.length > max) return this.fail(path, 'must be a string')
    if (SENSITIVE_VALUE.test(v)) return this.fail(path, 'value looks like contact data, a URL or a credential')
    if (re && !re.test(v)) this.fail(path, 'has an invalid format')
  }
  int(v: unknown, path: string, nullable = true): void {
    if (v === null && nullable) return
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) this.fail(path, 'must be a non-negative integer')
  }
}

export type DatasetValidation = { ok: true; dataset: SanitizedDataset } | { ok: false; errors: string[] }

export function validateDataset(raw: unknown): DatasetValidation {
  const v = new V()
  if (!isObj(raw)) return { ok: false, errors: ['dataset: must be a JSON object'] }
  if (raw.kind !== DATASET_KIND) return { ok: false, errors: ['dataset: not a sanitized inventory dataset (kind)'] }
  if (raw.schemaVersion !== DATASET_SCHEMA_VERSION) return { ok: false, errors: [`dataset: unsupported schema version (supported: ${DATASET_SCHEMA_VERSION})`] }
  if (!v.keys(raw, 'dataset', ['kind', 'schemaVersion', 'datasetId', 'source', 'pseudonymization', 'storage', 'extractedAt', 'updatedAt', 'scope', 'limits', 'extraction', 'records', 'objects', 'findings', 'errors', 'incomplete', 'totals'])) return { ok: false, errors: v.errors }
  v.str(raw.datasetId, 'datasetId', /^ds_[a-z0-9]{6,14}_[a-f0-9]{8}$/, false)
  v.str(raw.extractedAt, 'extractedAt', ISO, false); v.str(raw.updatedAt, 'updatedAt', ISO, false)
  // P2.3 A2 — source and storage identities (kinds, identity metadata, no mixing)
  const identityErrors = [...sourceIdentityErrors(raw.source), ...(raw.storage === null ? [] : storageIdentityErrors(raw.storage))]
  for (const e of identityErrors) if (v.errors.length < 50) v.errors.push(e)
  const pairing = identityPairingError(isObj(raw.source) ? raw.source.kind : undefined, raw.storage === null ? null : isObj(raw.storage) ? raw.storage.kind : undefined)
  if (pairing) v.errors.push(pairing)
  if (v.keys(raw.pseudonymization, 'pseudonymization', ['organizerUid', 'keyId'])) {
    const ps = raw.pseudonymization as Obj
    if (ps.organizerUid !== 'hmac-sha256-96') v.fail('pseudonymization.organizerUid', 'unsupported method')
    v.str(ps.keyId, 'pseudonymization.keyId', /^[a-f0-9]{16}$/, false)
    // A production dataset must never be pseudonymized with the PUBLIC fake-source test key.
    if (isObj(raw.source) && raw.source.kind !== 'fake' && ps.keyId === fakeSourceKeyId()) v.fail('pseudonymization.keyId', 'a production source must not use the public fake-source test key')
  }
  if (v.keys(raw.scope, 'scope', ['kind']) && (raw.scope as Obj).kind !== 'all') v.fail('scope.kind', 'must be "all"')
  const limitKeys = Object.keys(DEFAULT_EXTRACTION_LIMITS)
  if (v.keys(raw.limits, 'limits', limitKeys)) for (const k of limitKeys) { v.int((raw.limits as Obj)[k], `limits.${k}`, false); if (((raw.limits as Obj)[k] as number) < 1) v.fail(`limits.${k}`, 'must be ≥ 1') }

  // extraction state
  if (v.keys(raw.extraction, 'extraction', ['firestore', 'r2'])) {
    const e = raw.extraction as Obj
    if (v.keys(e.firestore, 'extraction.firestore', ['state', 'nextGalleryCursor', 'runs', 'pagesRead'])) {
      const f = e.firestore as Obj
      if (!['in_progress', 'exhausted', 'stopped'].includes(String(f.state))) v.fail('extraction.firestore.state', 'invalid')
      v.str(f.nextGalleryCursor, 'extraction.firestore.nextGalleryCursor', DOC_ID); v.int(f.runs, 'extraction.firestore.runs', false); v.int(f.pagesRead, 'extraction.firestore.pagesRead', false)
    }
    if (v.keys(e.r2, 'extraction.r2', ['state', 'prefixesListed', 'objectsHeaded'])) {
      const r = e.r2 as Obj
      if (!['not_started', 'complete', 'stopped'].includes(String(r.state))) v.fail('extraction.r2.state', 'invalid')
      v.int(r.prefixesListed, 'extraction.r2.prefixesListed', false); v.int(r.objectsHeaded, 'extraction.r2.objectsHeaded', false)
    }
  }

  // records
  const seen = (coll: string) => { const s = new Set<string>(); return (id: string, path: string) => { if (s.has(id)) v.fail(path, `duplicate ${coll} identity`); s.add(id) } }
  if (v.keys(raw.records, 'records', ['galleries', 'events', 'businessConfiguration', 'mediaSettings', 'mediaAssets'])) {
    const r = raw.records as Obj
    const arr = (x: unknown, p: string): unknown[] => (Array.isArray(x) ? x : (v.fail(p, 'must be an array'), []))
    const gSeen = seen('gallery')
    arr(r.galleries, 'records.galleries').forEach((g, i) => {
      const p = `records.galleries[${i}]`
      if (!v.keys(g, p, ['id', 'galleryId', 'organizerUid', 'eventId', 'eventSlug'])) return
      v.str(g.id, `${p}.id`, DOC_ID, false); gSeen(String(g.id), p)
      for (const k of ['galleryId', 'eventId', 'eventSlug']) v.str(g[k], `${p}.${k}`, DOC_ID)
      v.str(g.organizerUid, `${p}.organizerUid`, ORGANIZER_PSEUDONYM)
    })
    const eSeen = seen('event')
    arr(r.events, 'records.events').forEach((e, i) => {
      const p = `records.events[${i}]`
      if (!v.keys(e, p, ['id', 'uid', 'draftId', 'lifecycleStatus', 'status', 'moderationStatus'])) return
      v.str(e.id, `${p}.id`, DOC_ID, false); eSeen(String(e.id), p)
      v.str(e.uid, `${p}.uid`, ORGANIZER_PSEUDONYM); v.str(e.draftId, `${p}.draftId`, DOC_ID)
      for (const k of ['lifecycleStatus', 'status', 'moderationStatus']) v.str(e[k], `${p}.${k}`, ENUM_LIKE)
    })
    if (r.businessConfiguration !== null && v.keys(r.businessConfiguration, 'records.businessConfiguration', ['present', 'mediaStudio'])) {
      const b = r.businessConfiguration as Obj
      if (typeof b.present !== 'boolean') v.fail('records.businessConfiguration.present', 'must be boolean')
      if (v.keys(b.mediaStudio, 'records.businessConfiguration.mediaStudio', ['publicGalleryEnabled'])) {
        const x = (b.mediaStudio as Obj).publicGalleryEnabled
        if (x !== null && typeof x !== 'boolean') v.fail('records.businessConfiguration.mediaStudio.publicGalleryEnabled', 'must be boolean or null')
      }
    }
    const sSeen = seen('mediaSettings')
    arr(r.mediaSettings, 'records.mediaSettings').forEach((s, i) => {
      const p = `records.mediaSettings[${i}]`
      if (!v.keys(s, p, ['id', 'eventLimitOverrides'])) return
      v.str(s.id, `${p}.id`, ORGANIZER_PSEUDONYM, false); sSeen(String(s.id), p)
      if (!isObj(s.eventLimitOverrides)) return v.fail(`${p}.eventLimitOverrides`, 'must be an object')
      if (Object.keys(s.eventLimitOverrides).length > DATASET_BOUNDS.maxOverrideEntries) return v.fail(`${p}.eventLimitOverrides`, `exceeds the maximum of ${DATASET_BOUNDS.maxOverrideEntries} entries`)
      for (const [eventId, o] of Object.entries(s.eventLimitOverrides)) {
        if (!DOC_ID.test(eventId)) v.fail(`${p}.eventLimitOverrides`, 'invalid event id key')
        if (v.keys(o, `${p}.eventLimitOverrides.<eventId>`, ['publicGalleryEnabled']) && typeof (o as Obj).publicGalleryEnabled !== 'boolean') v.fail(`${p}.eventLimitOverrides.<eventId>.publicGalleryEnabled`, 'must be boolean')
      }
    })
    const aSeen = seen('mediaAsset')
    arr(r.mediaAssets, 'records.mediaAssets').forEach((a, i) => {
      const p = `records.mediaAssets[${i}]`
      if (!v.keys(a, p, ['id', 'assetId', 'organizerUid', 'eventId', 'eventSlug', 'status', 'visibility', 'renditions', 'publicCopies'])) return
      v.str(a.id, `${p}.id`, DOC_ID, false); aSeen(String(a.id), p)
      for (const k of ['assetId', 'eventId', 'eventSlug']) v.str(a[k], `${p}.${k}`, DOC_ID)
      v.str(a.organizerUid, `${p}.organizerUid`, ORGANIZER_PSEUDONYM)
      v.str(a.status, `${p}.status`, ENUM_LIKE); v.str(a.visibility, `${p}.visibility`, ENUM_LIKE)
      // P2.3 A1 — every stored path is the approved photo-key shape for ITS rendition and ITS asset's event
      const slug = typeof a.eventSlug === 'string' ? a.eventSlug : null
      const photoKey = (path: unknown, rn: Rendition, at: string) => {
        if (typeof path !== 'string') return
        const problem = checkPhotoKey(path, rn, slug)
        if (problem) v.fail(at, PHOTO_KEY_MESSAGE[problem])
      }
      if (v.keys(a.renditions, `${p}.renditions`, RENDITIONS)) for (const rn of RENDITIONS) {
        const x = (a.renditions as Obj)[rn]
        if (x === null) continue
        if (!v.keys(x, `${p}.renditions.${rn}`, ['path', 'size', 'mimeType', 'etag'])) continue
        v.str(x.path, `${p}.renditions.${rn}.path`, null, true, 1024)
        photoKey(x.path, rn, `${p}.renditions.${rn}.path`)
        v.int(x.size, `${p}.renditions.${rn}.size`); v.str(x.mimeType, `${p}.renditions.${rn}.mimeType`, MIME); v.str(x.etag, `${p}.renditions.${rn}.etag`, ETAG)
      }
      if (v.keys(a.publicCopies, `${p}.publicCopies`, RENDITIONS)) for (const rn of RENDITIONS) {
        const x = (a.publicCopies as Obj)[rn]
        if (x === null) continue
        if (!v.keys(x, `${p}.publicCopies.${rn}`, ['path', 'sourceEtag', 'confirmedAt'])) continue
        v.str(x.path, `${p}.publicCopies.${rn}.path`, null, true, 1024)
        photoKey(x.path, rn, `${p}.publicCopies.${rn}.path`)
        v.str(x.sourceEtag, `${p}.publicCopies.${rn}.sourceEtag`, ETAG); v.int(x.confirmedAt, `${p}.publicCopies.${rn}.confirmedAt`)
      }
    })
  }

  // objects
  if (v.keys(raw.objects, 'objects', ['private', 'public'])) {
    for (const side of ['private', 'public'] as const) {
      const list = (raw.objects as Obj)[side]
      if (!Array.isArray(list)) { v.fail(`objects.${side}`, 'must be an array'); continue }
      const keys = new Set<string>()
      list.forEach((o, i) => {
        const p = `objects.${side}[${i}]`
        if (!v.keys(o, p, ['key', 'size', 'contentType', 'etag', 'lastModified'])) return
        v.str(o.key, `${p}.key`, /^events\//, false)
        if (typeof o.key === 'string') { try { assertSafeKey(o.key) } catch { v.fail(`${p}.key`, 'is not a safe object key') } if (keys.has(o.key)) v.fail(p, 'duplicate object key'); keys.add(o.key) }
        v.int(o.size, `${p}.size`, false); v.str(o.contentType, `${p}.contentType`, MIME); v.str(o.etag, `${p}.etag`, ETAG); if (o.lastModified !== null) v.fail(`${p}.lastModified`, 'is not collected (must be null)')
        // P2.3 O-2 — only a STRAY public object (listed, never HEADed) may lack a type or version, and it must sit
        // under an approved listing prefix; a private object is only ever a HEADed approved photo key.
        if (typeof o.key === 'string') {
          if (side === 'public' && isStrayPublicKey(o.key)) {
            if (!strayLocation(o.key)) v.fail(`${p}.key`, 'is outside every approved public listing prefix')
            if (o.contentType !== null) v.fail(`${p}.contentType`, 'must be null for a stray public object (it is never inspected)')
          } else {
            if (side === 'private' && isStrayPublicKey(o.key)) v.fail(`${p}.key`, 'is not an approved photo key (private objects are only HEADed photo keys)')
            if (o.contentType === null || o.etag === null) v.fail(p, 'an approved object must have a content type and a version')
          }
        }
      })
    }
  }

  // findings / errors / incomplete
  const codes: DatasetFindingCode[] = ['MISSING_REQUIRED_FIELD', 'INVALID_FIELD_VALUE', 'OWNERSHIP_MISMATCH', 'EVENT_RECORD_MISSING', 'ASSET_EVENT_MISMATCH', 'DOCUMENT_TOO_LARGE', 'UNKNOWN_SOURCE_FIELD', 'UNSAFE_IDENTIFIER', 'COUNT_EXCEEDS_EXTRACTED', 'OUTSIDE_ALLOW_LIST']
  // P2.3 A1 — each list is bounded BEFORE any entry is examined
  const bounded = (list: unknown, name: string, max: number): list is unknown[] => {
    if (!Array.isArray(list)) { v.fail(name, 'must be an array'); return false }
    if (list.length > max) { v.fail(name, `exceeds the maximum of ${max} entries`); return false }
    return true
  }
  const stage = (s: unknown, at: string) => { if (!(DATASET_STAGES as readonly unknown[]).includes(s)) v.fail(at, `must be one of: ${DATASET_STAGES.join(', ')}`) }
  if (bounded(raw.findings, 'findings', DATASET_BOUNDS.maxFindings)) raw.findings.forEach((f, i) => {
    const p = `findings[${i}]`
    if (!isObj(f)) return v.fail(p, 'must be an object')
    for (const k of Object.keys(f)) if (!['code', 'collection', 'id', 'field'].includes(k)) v.fail(p, `unknown field "${k.slice(0, 20)}"`)
    if (!codes.includes(f.code as DatasetFindingCode)) v.fail(`${p}.code`, 'unknown code')
    v.str(f.collection, `${p}.collection`, /^[A-Za-z/]{1,40}$/, false); v.str(f.id, `${p}.id`, /^[A-Za-z0-9_.?-]{1,200}$/, false)
    if ('field' in f) v.str(f.field, `${p}.field`, /^[A-Za-z0-9_.<>?]{1,80}$/, false)
  })
  if (bounded(raw.errors, 'errors', DATASET_BOUNDS.maxErrors)) raw.errors.forEach((e, i) => {
    if (!v.keys(e, `errors[${i}]`, ['stage', 'where', 'cause'])) return
    stage(e.stage, `errors[${i}].stage`)
    v.str(e.where, `errors[${i}].where`, /^[A-Za-z0-9_.:/<>?-]{1,200}$/, false); v.str(e.cause, `errors[${i}].cause`, /^[A-Z0-9_]{1,40}$/, false)
  })
  if (bounded(raw.incomplete, 'incomplete', DATASET_BOUNDS.maxIncomplete)) raw.incomplete.forEach((e, i) => {
    if (!v.keys(e, `incomplete[${i}]`, ['stage', 'reason', 'resumable'])) return
    stage(e.stage, `incomplete[${i}].stage`)
    v.str(e.reason, `incomplete[${i}].reason`, /^[A-Za-z0-9 _.,:()/<>?-]{1,200}$/, false)
    if (typeof e.resumable !== 'boolean') v.fail(`incomplete[${i}].resumable`, 'must be a boolean')
  })
  if (v.errors.length) return { ok: false, errors: v.errors }

  const d = raw as unknown as SanitizedDataset
  // totals must match the records (never trusted)
  if (JSON.stringify(computeTotals(d)) !== JSON.stringify(d.totals)) v.fail('totals', 'do not match the records')
  // record-count and per-record size limits
  const count = d.records.galleries.length + d.records.events.length + d.records.mediaSettings.length + d.records.mediaAssets.length + d.objects.private.length + d.objects.public.length
  if (count > d.limits.maxRecords) v.fail('records', 'exceed limits.maxRecords')
  for (const a of d.records.mediaAssets) if (JSON.stringify(a).length > 4096) v.fail(`records.mediaAssets(${a.id})`, 'record too large for its schema')
  // extraction-state consistency
  const f = d.extraction.firestore
  const maxGallery = d.records.galleries.map(g => g.id).sort().at(-1) ?? null
  if (f.state === 'exhausted' && (f.nextGalleryCursor !== null || d.incomplete.some(i => i.stage === 'firestore' && i.resumable))) v.fail('extraction.firestore', 'exhausted but a resume cursor or resumable stop is recorded')
  if (f.state === 'in_progress' && f.nextGalleryCursor !== maxGallery) v.fail('extraction.firestore.nextGalleryCursor', 'does not match the last extracted gallery (invalid resume cursor)')
  if (f.state === 'in_progress' && !d.incomplete.some(i => i.stage === 'firestore' && i.resumable)) v.fail('extraction.firestore', 'in progress without a recorded resumable stop')
  if (f.state === 'stopped' && !d.incomplete.some(i => i.stage === 'firestore' && !i.resumable)) v.fail('extraction.firestore', 'stopped without a recorded reason')
  if (f.state === 'in_progress' && d.extraction.r2.state !== 'not_started') v.fail('extraction.r2', 'storage extraction ran before Firestore extraction finished')
  if (d.extraction.r2.state !== 'not_started' && !d.storage) v.fail('storage', 'missing bucket identity')
  if (d.extraction.r2.state === 'not_started' && (d.objects.private.length || d.objects.public.length)) v.fail('objects', 'present before storage extraction')
  // ownership consistency — every inconsistency must be DECLARED by a finding
  checkOwnership(d, v)
  // P2.3 O-2 — every stray public object is DECLARED by exactly one OUTSIDE_ALLOW_LIST finding, and vice versa
  checkStrayDeclarations(d, v)
  return v.errors.length ? { ok: false, errors: v.errors } : { ok: true, dataset: d }
}

/** P2.3 A1 — the size refusal a reader applies BEFORE reading or parsing a dataset file (null = within bounds). */
export function checkDatasetByteLength(bytes: number, maxBytes: number = DATASET_BOUNDS.maxDatasetBytes): string | null {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return 'dataset: size is not a valid byte count'
  return bytes > maxBytes ? `dataset: larger than the maximum of ${maxBytes} bytes` : null
}

/**
 * P2.3 A1 — size-bounded parse + strict validation. The byte length is checked FIRST, so oversized
 * input is refused without ever being handed to JSON.parse. Errors never echo content.
 */
export function parseDatasetJson(input: string | Uint8Array, maxBytes: number = DATASET_BOUNDS.maxDatasetBytes): DatasetValidation {
  const tooLarge = checkDatasetByteLength(typeof input === 'string' ? Buffer.byteLength(input, 'utf8') : input.byteLength, maxBytes)
  if (tooLarge) return { ok: false, errors: [tooLarge] }
  let raw: unknown
  try {
    raw = JSON.parse(typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: true }).decode(input))
  } catch {
    return { ok: false, errors: ['dataset: not valid UTF-8 JSON'] }
  }
  return validateDataset(raw)
}

function checkStrayDeclarations(d: SanitizedDataset, v: V): void {
  const strays = new Map<string, number>()
  for (const o of d.objects.public) {
    if (!isStrayPublicKey(o.key)) continue
    const at = strayLocation(o.key)
    if (at) strays.set(`${at.slug}|${at.rendition}`, (strays.get(`${at.slug}|${at.rendition}`) ?? 0) + 1)
  }
  const declared = new Map<string, number>()
  d.findings.forEach((f, i) => {
    if (f.code !== 'OUTSIDE_ALLOW_LIST') return
    if (f.collection !== STRAY_FINDING_COLLECTION || !(RENDITIONS as readonly unknown[]).includes(f.field)) { v.fail(`findings[${i}]`, `an OUTSIDE_ALLOW_LIST finding must name ${STRAY_FINDING_COLLECTION} and a rendition`); return }
    declared.set(`${f.id}|${f.field}`, (declared.get(`${f.id}|${f.field}`) ?? 0) + 1)
  })
  const all = new Set([...strays.keys(), ...declared.keys()])
  for (const k of all) if ((strays.get(k) ?? 0) !== (declared.get(k) ?? 0)) { v.fail('objects.public', 'stray public objects and their OUTSIDE_ALLOW_LIST findings do not match (an undeclared stray object, or a finding without one)'); return }
}

function checkOwnership(d: SanitizedDataset, v: V): void {
  const declared = (code: DatasetFindingCode, id: string) => d.findings.some(f => f.code === code && f.id === id)
  const events = new Map(d.records.events.map(e => [e.id, e]))
  const galleryEvents = new Map<string, SGallery>()
  for (const g of d.records.galleries) {
    if (g.organizerUid && g.eventId) galleryEvents.set(`${g.organizerUid}/${g.eventId}`, g)
    if (!g.eventSlug) continue
    const e = events.get(g.eventSlug)
    if (!e) { if (!declared('EVENT_RECORD_MISSING', g.eventSlug) && !declared('DOCUMENT_TOO_LARGE', g.eventSlug) && !d.errors.some(x => x.where === `events/${g.eventSlug}`)) v.fail(`records.galleries(${g.id})`, 'references an event that is neither extracted nor declared missing'); continue }
    if ((e.uid && e.uid !== g.organizerUid) || (e.draftId && e.draftId !== g.eventId)) {
      if (!declared('OWNERSHIP_MISMATCH', g.id)) v.fail(`records.galleries(${g.id})`, 'ownership disagrees with its event and is not declared')
    }
  }
  const slugs = new Set(d.records.galleries.map(g => g.eventSlug).filter(Boolean))
  for (const e of d.records.events) if (!slugs.has(e.id)) v.fail(`records.events(${e.id})`, 'is not referenced by any gallery')
  const owners = new Set(d.records.galleries.map(g => g.organizerUid).filter(Boolean))
  for (const s of d.records.mediaSettings) if (!owners.has(s.id)) v.fail(`records.mediaSettings(${s.id})`, 'does not belong to a gallery owner')
  for (const a of d.records.mediaAssets) {
    const g = galleryEvents.get(`${a.organizerUid}/${a.eventId}`)
    if (!g) { v.fail(`records.mediaAssets(${a.id})`, 'does not belong to any extracted gallery event'); continue }
    if (a.eventSlug !== g.eventSlug && !declared('ASSET_EVENT_MISMATCH', a.id)) v.fail(`records.mediaAssets(${a.id})`, 'event slug disagrees with its gallery and is not declared')
  }
}

/** The dataset's objects as the existing fake-storage fixture (Phase 2C.2 `--storage-fixture`). */
export function datasetToStorageFixture(d: SanitizedDataset) {
  if (!d.storage) throw new Error('the dataset has no storage identity')
  // Nothing is invented and nothing is dropped: an object without a type or version cannot be
  // represented and is refused (the R2 extractor records such objects as errors instead).
  // P2.3 O-2 — the one exception: a STRAY public object (not an approved photo key, never HEADed) keeps its
  // null type (and possibly null version), so the offline scan sees it and reports it outside the allow-list.
  const map = (side: 'private' | 'public') => (o: SObject): { key: string; size: number; mimeType: string | null; etag: string | null; updatedAt: string | null } => {
    if (side === 'public' && isStrayPublicKey(o.key) && o.contentType === null && strayLocation(o.key)) {
      return { key: o.key, size: o.size, mimeType: null, etag: o.etag, updatedAt: o.lastModified }
    }
    if (!o.contentType || !o.etag) throw new Error(`object metadata incomplete for a stored object (index-safe key check failed)`)
    return { key: o.key, size: o.size, mimeType: o.contentType, etag: o.etag, updatedAt: o.lastModified }
  }
  return {
    kind: 'registerdesk.inventoryStorageFixture' as const, schemaVersion: 1 as const,
    privateBucket: d.storage.privateBucket, publicBucket: d.storage.publicBucket,
    private: d.objects.private.map(map('private')), public: d.objects.public.map(map('public')),
  }
}
