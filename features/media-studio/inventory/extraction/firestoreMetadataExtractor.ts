// RD-STORAGE-07/08 Phases 2C.4–2C.5 — Firestore METADATA extractor (sanitizing projection).
//
// Reads ONLY the five allow-listed paths through an injected, read-only `FirestoreMetadataSource`
// and projects every document to the FIELD ALLOW-LIST (datasetSchema.ts). Raw documents never leave
// this module; source error messages are never copied (only a cause class).
//
// Phase 2C.5 additions:
//   • organizer uids are replaced by KEYED PSEUDONYMS at the first point they are read (the raw uid
//     is used only to address the source, never recorded);
//   • the source must present a VERIFIED identity before any read (the fake is verified by
//     construction; a production adapter must pin its principal — RD-STORAGE-08 §3–4);
//   • every source call has a per-call timeout.
// The only source in this repository is the in-memory fake. Production adapters are non-executable
// placeholders (production/), PROPOSED in RD-STORAGE-08.

import { randomBytes } from 'node:crypto'
import { InventoryTripwireError } from '../inventoryGuards'
import { assertIntegrityKey, assertKeysSeparate, verifyArtifact } from '../integrity'
import {
  DATASET_KIND, DATASET_SCHEMA_VERSION, DEFAULT_EXTRACTION_LIMITS, DOC_ID, ENUM_LIKE, KNOWN_EXCLUDED_FIELDS, FIELD_ALLOW_LIST, RENDITIONS,
  SOURCE_FIELD_MASKS, checkPhotoKey, computeTotals, sourceIdentityErrors, validateDataset,
  type DatasetFinding, type DatasetFindingCode, type DatasetSource, type ExtractionLimits, type Rendition, type SAsset, type SCopy, type SRendition, type SanitizedDataset,
} from './datasetSchema'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY, assertPseudonymKey, pseudonymKeyId, pseudonymizeOrganizer } from './pseudonym'
import { resolveRetryPolicy, retryTransientRead, type TransientRetryPolicy } from './transientRetry'
import { runCountCrossCheck, type FirestoreCountSource } from './countCrossCheck'

// ─── the injected source (read-only) ───────────────────────────────────────────

export const EXTRACTION_COLLECTIONS = ['mediaGalleries', 'events', 'system', 'mediaSettings', 'mediaAssets'] as const
export type ExtractionCollection = typeof EXTRACTION_COLLECTIONS[number]
export type MaskKey = keyof typeof SOURCE_FIELD_MASKS
export interface RawDoc { id: string; data: Record<string, unknown> }

/** Who the source reads AS. Extraction refuses an unverified identity before any read. */
export type FirestoreSourceIdentity =
  | { kind: 'fake'; verified: true; principal: null; projectId: string | null; testPseudonymKey: Uint8Array }
  | { kind: 'impersonated-service-account'; verified: boolean; principal: string | null; projectId: string; databaseId: string }

export interface FirestoreMetadataSource {
  identity(): FirestoreSourceIdentity
  /** One document. `mask` = the field paths the adapter must request (a projection, not access control). */
  getDocument(collection: 'events' | 'system' | 'mediaSettings', id: string, mask: readonly string[]): Promise<Record<string, unknown> | null>
  /** One page in document-id order, strictly after `startAfterId`. */
  queryPage(q: { collection: 'mediaGalleries' | 'mediaAssets'; equals: ReadonlyArray<readonly [string, string]>; startAfterId: string | null; limit: number; mask: readonly string[] }): Promise<RawDoc[]>
}
export const FIRESTORE_SOURCE_SURFACE = ['identity', 'getDocument', 'queryPage'] as const

/** The path allow-list. Anything else is a tripwire — before the source is ever called. */
export function assertAllowedPath(collection: string, id?: string): void {
  if (!(EXTRACTION_COLLECTIONS as readonly string[]).includes(collection)) throw new InventoryTripwireError(`collection "${collection.replace(/[^A-Za-z0-9_]/g, '?').slice(0, 40)}" is not on the extraction allow-list`)
  if (collection === 'system' && id !== 'businessConfiguration') throw new InventoryTripwireError('only system/businessConfiguration may be read')
  if (id !== undefined && !DOC_ID.test(id)) throw new InventoryTripwireError('document id is not a safe identifier')
}

/** Rejects with a TIMEOUT-coded error when a source call does not settle in time. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    p,
    new Promise<never>((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error('timed out'), { code: 'TIMEOUT' })), ms) }),
  ]).finally(() => { if (timer) clearTimeout(timer) })
}

// ─── projection ────────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const SAFE_VALUE = /@|:\/\//

class Collector {
  findings: DatasetFinding[] = []
  add(code: DatasetFindingCode, collection: string, id: string, field?: string) {
    const safeId = DOC_ID.test(id) ? id : id.replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 200) || '?'
    if (!this.findings.some(f => f.code === code && f.collection === collection && f.id === safeId && f.field === field)) {
      this.findings.push({ code, collection, id: safeId, ...(field ? { field } : {}) })
    }
  }
}

/** A string field that must be a safe identifier; anything else is recorded, never copied. */
function idField(c: Collector, coll: string, id: string, data: Obj, field: string, required: boolean): string | null {
  const v = data[field]
  if (v === undefined || v === null || v === '') { if (required) c.add('MISSING_REQUIRED_FIELD', coll, id, field); return null }
  if (typeof v !== 'string' || !DOC_ID.test(v)) { c.add('INVALID_FIELD_VALUE', coll, id, field); return null }
  return v
}
function enumField(c: Collector, coll: string, id: string, data: Obj, field: string, required: boolean): string | null {
  const v = data[field]
  if (v === undefined || v === null || v === '') { if (required) c.add('MISSING_REQUIRED_FIELD', coll, id, field); return null }
  if (typeof v !== 'string' || !ENUM_LIKE.test(v)) { c.add('INVALID_FIELD_VALUE', coll, id, field); return null }
  return v
}
function noteUnknown(c: Collector, coll: keyof typeof KNOWN_EXCLUDED_FIELDS, allowed: readonly string[], id: string, data: Obj): void {
  const known = new Set<string>([...allowed.map(f => f.split('.')[0]), ...KNOWN_EXCLUDED_FIELDS[coll]])
  for (const k of Object.keys(data)) if (!known.has(k)) c.add('UNKNOWN_SOURCE_FIELD', coll, id, /^[A-Za-z0-9_]{1,60}$/.test(k) ? k : '<unsafe-name>')
}
const docBytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data) ?? '', 'utf8')
const timeMs = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v)
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.getTime()
  if (v && typeof (v as { toMillis?: unknown }).toMillis === 'function') { const n = (v as { toMillis: () => number }).toMillis(); return Number.isFinite(n) ? Math.floor(n) : null }
  return null
}

/** P2.3 A1 — a stored photo path: a safe, approved photo key for THIS rendition and THIS asset's event. */
const validPhotoPath = (p: unknown, rn: Rendition, eventSlug: string | null): p is string =>
  typeof p === 'string' && p.length > 0 && p.length <= 1024 && !SAFE_VALUE.test(p) && checkPhotoKey(p, rn, eventSlug) === null

function projectRendition(c: Collector, id: string, rn: Rendition, v: unknown, required: boolean, eventSlug: string | null): SRendition | null {
  if (v === undefined || v === null) { if (required) c.add('MISSING_REQUIRED_FIELD', 'mediaAssets', id, `renditions.${rn}`); return null }
  if (!isObj(v)) { c.add('INVALID_FIELD_VALUE', 'mediaAssets', id, `renditions.${rn}`); return null }
  const out: SRendition = { path: null, size: null, mimeType: null, etag: null }
  if (validPhotoPath(v.path, rn, eventSlug)) out.path = v.path
  else c.add(v.path === undefined ? 'MISSING_REQUIRED_FIELD' : 'INVALID_FIELD_VALUE', 'mediaAssets', id, `renditions.${rn}.path`)
  if (v.size !== undefined) { if (typeof v.size === 'number' && Number.isSafeInteger(v.size) && v.size >= 0) out.size = v.size; else c.add('INVALID_FIELD_VALUE', 'mediaAssets', id, `renditions.${rn}.size`) }
  if (v.mimeType !== undefined) { if (typeof v.mimeType === 'string' && /^[a-z]+\/[a-z0-9.+-]{1,60}$/.test(v.mimeType)) out.mimeType = v.mimeType; else c.add('INVALID_FIELD_VALUE', 'mediaAssets', id, `renditions.${rn}.mimeType`) }
  if (v.etag !== undefined && v.etag !== null) { if (typeof v.etag === 'string' && /^"?[A-Za-z0-9_.:/+=-]{1,200}"?$/.test(v.etag)) out.etag = v.etag; else c.add('INVALID_FIELD_VALUE', 'mediaAssets', id, `renditions.${rn}.etag`) }
  return out
}
/**
 * A recorded public-copy confirmation. P2.3 A1 — NO value is ever dropped silently: each sub-field that
 * is present but invalid yields INVALID_FIELD_VALUE (and is not copied); each that is missing yields
 * MISSING_REQUIRED_FIELD. The confirmation is kept so the engine still sees that one was recorded.
 */
function projectCopy(c: Collector, id: string, rn: Rendition, v: unknown, eventSlug: string | null): SCopy | null {
  if (v === undefined || v === null) return null
  if (!isObj(v)) { c.add('INVALID_FIELD_VALUE', 'mediaAssets', id, `publicCopies.${rn}`); return null }
  const field = <T>(name: 'path' | 'sourceEtag' | 'confirmedAt', valid: (x: unknown) => T | null): T | null => {
    const raw = v[name]
    if (raw === undefined || raw === null) { c.add('MISSING_REQUIRED_FIELD', 'mediaAssets', id, `publicCopies.${rn}.${name}`); return null }
    const ok = valid(raw)
    if (ok === null) c.add('INVALID_FIELD_VALUE', 'mediaAssets', id, `publicCopies.${rn}.${name}`)
    return ok
  }
  return {
    path: field('path', x => (validPhotoPath(x, rn, eventSlug) ? x : null)),
    sourceEtag: field('sourceEtag', x => (typeof x === 'string' && /^"?[A-Za-z0-9_.:/+=-]{1,200}"?$/.test(x) ? x : null)),
    confirmedAt: field('confirmedAt', timeMs),
  }
}

export function projectAsset(c: Collector, doc: RawDoc, pseudo: (uid: string) => string): SAsset {
  const d = doc.data
  noteUnknown(c, 'mediaAssets', FIELD_ALLOW_LIST.mediaAssets, doc.id, d)
  const status = enumField(c, 'mediaAssets', doc.id, d, 'status', true)
  const renditions = isObj(d.renditions) ? d.renditions : {}
  if (d.renditions !== undefined && !isObj(d.renditions)) c.add('INVALID_FIELD_VALUE', 'mediaAssets', doc.id, 'renditions')
  const copies = isObj(d.publicCopies) ? d.publicCopies : {}
  const owner = idField(c, 'mediaAssets', doc.id, d, 'organizerUid', true)
  const out: SAsset = {
    id: doc.id,
    assetId: idField(c, 'mediaAssets', doc.id, d, 'assetId', true),
    organizerUid: owner === null ? null : pseudo(owner),
    eventId: idField(c, 'mediaAssets', doc.id, d, 'eventId', true),
    eventSlug: idField(c, 'mediaAssets', doc.id, d, 'eventSlug', true),
    status,
    visibility: enumField(c, 'mediaAssets', doc.id, d, 'visibility', true),
    renditions: { medium: null, thumbnail: null },
    publicCopies: { medium: null, thumbnail: null },
  }
  for (const rn of RENDITIONS) {
    out.renditions[rn] = projectRendition(c, doc.id, rn, renditions[rn], status === 'ready', out.eventSlug)
    out.publicCopies[rn] = projectCopy(c, doc.id, rn, copies[rn], out.eventSlug)
  }
  return out
}

// ─── extraction ────────────────────────────────────────────────────────────────

const STATUSES = ['ready', 'pending', 'deleted'] as const
export const sourceCause = (err: unknown): string => {
  const e = err as { name?: unknown; code?: unknown }
  if (err instanceof InventoryTripwireError) return 'TRIPWIRE'
  if (typeof e?.code === 'number') return `HTTP_${e.code}`.replace(/[^A-Z0-9_]/g, '_').slice(0, 40)
  if (typeof e?.code === 'string' && /^[A-Z_]{1,30}$/.test(e.code)) return e.code
  return 'SOURCE_ERROR'
}

export interface FirestoreExtractionParams {
  source: FirestoreMetadataSource
  /**
   * A previous, partially extracted dataset to resume — a SIGNED dataset artefact (integrity.ts). P2.3
   * A3.1: it is HMAC-verified with `integrityKey` (the key of THIS operation) before anything in it is
   * used and before any source read, then validated in full. An in-memory object is never trusted merely
   * because a caller passed it along.
   */
  resume?: unknown
  /** P2.3 A3.1 — required with `resume`; supplied in memory, never stored, distinct from `pseudonymKey`. */
  integrityKey?: Uint8Array
  /** For a new extraction. */
  start?: { projectId: string; environment: string; limits?: Partial<ExtractionLimits> }
  /** Required for any non-fake source; must be the SAME key on resume. Never stored. */
  pseudonymKey?: Uint8Array
  now?: () => number
  /**
   * P2.3 WP-8 — bounded retry of TRANSIENT per-event read failures (transientRetry.ts). Defaults: 3 attempts,
   * 500 ms → 1 s backoff (cap 4 s). Validated before any read; `sleep` is injectable for tests only.
   */
  retry?: Partial<TransientRetryPolicy> & { sleep?: (ms: number) => Promise<void> }
  /**
   * P2.3 WP-10 — the independent read-only COUNTING port (countCrossCheck.ts), used only when the walk reaches
   * `exhausted`. Missing, failing, mis-identified or mismatching ⇒ a non-resumable incomplete entry (never complete).
   */
  counter?: FirestoreCountSource
}

/**
 * P2.3 A2 — the dataset `source` block for a VERIFIED identity: a fake source stays `fake`; an
 * impersonated service account becomes `firestore-rest` with its pinned principal, project and database.
 */
function sourceBlockFor(id: FirestoreSourceIdentity, projectId: string, environment: string): DatasetSource {
  return id.kind === 'fake'
    ? { kind: 'fake', projectId, environment }
    : { kind: 'firestore-rest', projectId: id.projectId, environment, databaseId: id.databaseId, principal: id.principal ?? '' }
}

/** Refuses an unverified identity or a missing/mismatched pseudonym key — before any read. */
function resolveIdentity(p: FirestoreExtractionParams): { key: Uint8Array; id: FirestoreSourceIdentity } {
  const id = p.source.identity()
  if (!id || id.verified !== true) throw new Error('extraction refused: the source identity is not verified')
  if (id.kind !== 'fake') {
    if (!id.principal) throw new Error('extraction refused: the source did not pin a principal')
    if (p.start && id.projectId !== p.start.projectId) throw new Error('extraction refused: the source project differs from the requested project')
  }
  const key = p.pseudonymKey ?? (id.kind === 'fake' ? id.testPseudonymKey : undefined)
  if (!key) throw new Error('extraction refused: a pseudonymization key is required')
  assertPseudonymKey(key)
  // P2.3 A2 — on a fresh start the environment label is checked against the allow-list and the project
  // BEFORE any read; on a resume the label is the dataset's own, validated by validateDataset (also before
  // any read), so only the identity fields are checked here.
  const fresh = p.resume === undefined && p.start !== undefined
  if (id.kind === 'fake' && fresh && p.start) {
    const problems = sourceIdentityErrors(sourceBlockFor(id, p.start.projectId, p.start.environment))
    if (problems.length) throw new Error(`extraction refused: the source identity is not valid — ${problems.slice(0, 3).join('; ')}`)
  }
  if (id.kind !== 'fake') {
    // P2.3 A2 — the identity must be recordable as a valid production source (pinned principal, real
    // project, explicit database) and must not use the public fake-source test key — all BEFORE any read.
    const problems = sourceIdentityErrors(sourceBlockFor(id, id.projectId, p.start?.environment ?? ''), { environment: fresh })
    if (problems.length) throw new Error(`extraction refused: the source identity is not a valid production identity — ${problems.slice(0, 3).join('; ')}`)
    if (pseudonymKeyId(key) === pseudonymKeyId(FAKE_SOURCE_TEST_PSEUDONYM_KEY)) throw new Error('extraction refused: a production source must not use the public fake-source test key')
  }
  return { key, id }
}

export async function extractFirestoreMetadata(p: FirestoreExtractionParams): Promise<SanitizedDataset> {
  const now = p.now ?? Date.now
  const iso = () => new Date(now()).toISOString()
  const retryPolicy = resolveRetryPolicy(p.retry)                              // WP-8 — refused before any read
  const { key, id } = resolveIdentity(p)
  const keyId = pseudonymKeyId(key)
  const pseudo = (uid: string) => pseudonymizeOrganizer(key, uid)
  let d: SanitizedDataset
  if (p.resume !== undefined) {
    if (p.integrityKey === undefined) throw new Error('cannot resume: an integrity key is required to verify the dataset')
    assertIntegrityKey(p.integrityKey)
    assertKeysSeparate(p.integrityKey, key)
    const auth = verifyArtifact('dataset', p.resume, p.integrityKey)
    if (!auth.ok) throw new Error(`cannot resume: the dataset failed its integrity check — ${auth.error}`)
    const v = validateDataset(auth.payload)
    if (!v.ok) throw new Error(`cannot resume: the dataset is invalid — ${v.errors.slice(0, 3).join('; ')}`)
    d = JSON.parse(JSON.stringify(v.dataset))
    if (d.extraction.firestore.state !== 'in_progress') throw new Error(`cannot resume: Firestore extraction is already ${d.extraction.firestore.state}`)
    if (d.pseudonymization.keyId !== keyId) throw new Error('cannot resume: a different pseudonymization key was supplied')
    // P2.3 A2 — a resume must read as the SAME identity the dataset records (kind, project, database, principal)
    const canonical = (o: object) => JSON.stringify(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)))
    if (canonical(sourceBlockFor(id, d.source.projectId, d.source.environment)) !== canonical(d.source)) throw new Error('cannot resume: the source identity differs from the identity recorded in the dataset')
  } else if (p.start) {
    const t = now()
    d = {
      kind: DATASET_KIND, schemaVersion: DATASET_SCHEMA_VERSION,
      datasetId: `ds_${t.toString(36)}_${randomBytes(4).toString('hex')}`,
      source: sourceBlockFor(id, p.start.projectId, p.start.environment),
      pseudonymization: { organizerUid: 'hmac-sha256-96', keyId },
      storage: null, extractedAt: new Date(t).toISOString(), updatedAt: new Date(t).toISOString(),
      scope: { kind: 'all' }, limits: { ...DEFAULT_EXTRACTION_LIMITS, ...p.start.limits },
      extraction: { firestore: { state: 'in_progress', nextGalleryCursor: null, runs: 0, pagesRead: 0 }, r2: { state: 'not_started', prefixesListed: 0, objectsHeaded: 0 } },
      records: { galleries: [], events: [], businessConfiguration: null, mediaSettings: [], mediaAssets: [] },
      objects: { private: [], public: [] }, findings: [], errors: [], incomplete: [],
      totals: computeTotals({ records: { galleries: [], events: [], businessConfiguration: null, mediaSettings: [], mediaAssets: [] }, objects: { private: [], public: [] } }),
    }
  } else throw new Error('extractFirestoreMetadata needs start or resume')

  const L = d.limits
  const T = <X,>(x: Promise<X>) => withTimeout(x, L.perCallTimeoutMs)
  /**
   * WP-8 — ONE per-event read with bounded retry of transient failures. Each attempt is a fresh call under its own
   * per-call timeout; the result is used only after success (no duplicate records). The FINAL failure is re-thrown
   * for the existing handler, which records its cause and a non-resumable incomplete entry exactly as before.
   */
  const RT = async <X,>(read: () => Promise<X>): Promise<X> => {
    const r = await retryTransientRead(() => T(read()), retryPolicy, p.retry?.sleep)
    if (r.ok) return r.value
    throw r.error
  }
  const c = new Collector(); c.findings = d.findings
  const src = p.source
  const recordCount = () => d.records.galleries.length + d.records.events.length + d.records.mediaSettings.length + d.records.mediaAssets.length
  const eventsDone = new Set(d.records.events.map(e => e.id))
  const settingsDone = new Set(d.records.mediaSettings.map(s => s.id))                       // pseudonyms
  const assetEventsDone = new Set(d.records.galleries.filter(g => g.organizerUid && g.eventId).map(g => `${g.organizerUid}/${g.eventId}`))
  const fail = (where: string, err: unknown, reason: string) => {
    d.errors.push({ stage: 'firestore', where, cause: sourceCause(err) })
    d.incomplete.push({ stage: 'firestore', reason, resumable: false })
  }
  d.extraction.firestore.runs += 1
  d.incomplete = d.incomplete.filter(x => !(x.stage === 'firestore' && x.resumable))
  const stopPermanently = (reason: string) => { d.incomplete.push({ stage: 'firestore', reason, resumable: false }); d.extraction.firestore.state = 'stopped' }

  // 1. global gallery switch (first run only)
  if (d.records.businessConfiguration === null && d.extraction.firestore.runs === 1) {
    try {
      assertAllowedPath('system', 'businessConfiguration')
      const raw = await T(src.getDocument('system', 'businessConfiguration', SOURCE_FIELD_MASKS['system/businessConfiguration']))
      if (raw && docBytes(raw) > L.maxDocumentBytes) { c.add('DOCUMENT_TOO_LARGE', 'system', 'businessConfiguration'); d.incomplete.push({ stage: 'firestore', reason: 'system/businessConfiguration too large to extract', resumable: false }) }
      else {
        if (raw) noteUnknown(c, 'system/businessConfiguration', FIELD_ALLOW_LIST['system/businessConfiguration'], 'businessConfiguration', raw)
        const ms = raw && isObj(raw.mediaStudio) ? raw.mediaStudio : null
        const flag = ms ? ms.publicGalleryEnabled : undefined
        if (flag !== undefined && typeof flag !== 'boolean') c.add('INVALID_FIELD_VALUE', 'system', 'businessConfiguration', 'mediaStudio.publicGalleryEnabled')
        d.records.businessConfiguration = { present: !!raw, mediaStudio: { publicGalleryEnabled: typeof flag === 'boolean' ? flag : null } }
      }
    } catch (err) { if (err instanceof InventoryTripwireError) throw err; fail('system/businessConfiguration', err, 'global gallery setting unreadable') }
  }

  // 2. galleries → event, settings, assets (stops only BETWEEN galleries)
  let processed = 0
  let cursor = d.extraction.firestore.nextGalleryCursor
  walk: for (;;) {
    let page: RawDoc[]
    try {
      assertAllowedPath('mediaGalleries')
      page = await T(src.queryPage({ collection: 'mediaGalleries', equals: [], startAfterId: cursor, limit: L.galleryPageSize, mask: SOURCE_FIELD_MASKS.mediaGalleries }))
      d.extraction.firestore.pagesRead += 1
    } catch (err) {
      if (err instanceof InventoryTripwireError) throw err
      d.errors.push({ stage: 'firestore', where: 'mediaGalleries', cause: sourceCause(err) })
      d.incomplete.push({ stage: 'firestore', reason: 'gallery listing failed', resumable: true })
      break walk
    }
    for (const doc of page) {
      if (processed >= L.maxGalleriesPerRun) {
        d.incomplete.push({ stage: 'firestore', reason: `gallery limit per run reached (${L.maxGalleriesPerRun})`, resumable: true })
        break walk
      }
      if (recordCount() >= L.maxRecords) { stopPermanently(`record limit reached (${L.maxRecords})`); break walk }
      if (!DOC_ID.test(doc.id)) {
        c.add('UNSAFE_IDENTIFIER', 'mediaGalleries', doc.id)
        stopPermanently('a gallery has an unsafe document id — extraction cannot continue past it')
        break walk
      }
      await extractGallery(doc)
      processed += 1
      cursor = doc.id
      d.extraction.firestore.nextGalleryCursor = cursor
      if (d.extraction.firestore.state === 'stopped') break walk
    }
    if (page.length < L.galleryPageSize) { d.extraction.firestore.state = 'exhausted'; break }
  }

  const fs = d.extraction.firestore
  if (fs.state === 'exhausted') {
    fs.nextGalleryCursor = null
    d.incomplete = d.incomplete.filter(x => !(x.stage === 'firestore' && x.resumable))
    // P2.3 WP-10 — independent count() cross-check; it can only ADD (non-resumable) incompleteness or a notice.
    await runCountCrossCheck({
      d, source: src, counter: p.counter, pseudo, read: RT,
      addNotice: status => c.add('COUNT_EXCEEDS_EXTRACTED', 'mediaAssets', status),
    })
  }
  d.updatedAt = iso()
  d.totals = computeTotals(d)
  return d

  async function extractGallery(doc: RawDoc): Promise<void> {
    if (docBytes(doc.data) > L.maxDocumentBytes) {
      c.add('DOCUMENT_TOO_LARGE', 'mediaGalleries', doc.id)
      d.incomplete.push({ stage: 'firestore', reason: `gallery ${doc.id} too large to extract`, resumable: false })
      d.records.galleries.push({ id: doc.id, galleryId: null, organizerUid: null, eventId: null, eventSlug: null })
      return
    }
    noteUnknown(c, 'mediaGalleries', FIELD_ALLOW_LIST.mediaGalleries, doc.id, doc.data)
    // The RAW organizer uid addresses the source only; everything recorded uses the pseudonym.
    const rawOwner = idField(c, 'mediaGalleries', doc.id, doc.data, 'organizerUid', true)
    const owner = rawOwner === null ? null : pseudo(rawOwner)
    const g = {
      id: doc.id,
      galleryId: idField(c, 'mediaGalleries', doc.id, doc.data, 'galleryId', true),
      organizerUid: owner,
      eventId: idField(c, 'mediaGalleries', doc.id, doc.data, 'eventId', true),
      eventSlug: idField(c, 'mediaGalleries', doc.id, doc.data, 'eventSlug', true),
    }
    d.records.galleries.push(g)

    // event record (once per slug)
    if (g.eventSlug && !eventsDone.has(g.eventSlug)) {
      eventsDone.add(g.eventSlug)
      try {
        assertAllowedPath('events', g.eventSlug)
        const slug = g.eventSlug
        const raw = await RT(() => src.getDocument('events', slug, SOURCE_FIELD_MASKS.events))
        if (!raw) c.add('EVENT_RECORD_MISSING', 'events', g.eventSlug)
        else if (docBytes(raw) > L.maxDocumentBytes) { c.add('DOCUMENT_TOO_LARGE', 'events', g.eventSlug); d.incomplete.push({ stage: 'firestore', reason: `event ${g.eventSlug} too large to extract`, resumable: false }) }
        else {
          noteUnknown(c, 'events', FIELD_ALLOW_LIST.events, g.eventSlug, raw)
          const uid = idField(c, 'events', g.eventSlug, raw, 'uid', true)
          d.records.events.push({
            id: g.eventSlug,
            uid: uid === null ? null : pseudo(uid),
            draftId: idField(c, 'events', g.eventSlug, raw, 'draftId', true),
            lifecycleStatus: enumField(c, 'events', g.eventSlug, raw, 'lifecycleStatus', false),
            status: enumField(c, 'events', g.eventSlug, raw, 'status', false),
            moderationStatus: enumField(c, 'events', g.eventSlug, raw, 'moderationStatus', false),
          })
        }
      } catch (err) { if (err instanceof InventoryTripwireError) throw err; fail(`events/${g.eventSlug}`, err, `event ${g.eventSlug} unreadable`) }
    }
    const ev = d.records.events.find(e => e.id === g.eventSlug)
    if (ev && ((ev.uid && ev.uid !== g.organizerUid) || (ev.draftId && ev.draftId !== g.eventId))) c.add('OWNERSHIP_MISMATCH', 'mediaGalleries', g.id)

    // organizer media settings (once per organizer): ONLY the per-event gallery switch
    if (rawOwner && owner && !settingsDone.has(owner)) {
      settingsDone.add(owner)
      try {
        assertAllowedPath('mediaSettings', rawOwner)
        const raw = await RT(() => src.getDocument('mediaSettings', rawOwner, SOURCE_FIELD_MASKS.mediaSettings))
        if (raw && docBytes(raw) > L.maxDocumentBytes) { c.add('DOCUMENT_TOO_LARGE', 'mediaSettings', owner); d.incomplete.push({ stage: 'firestore', reason: `media settings ${owner} too large to extract`, resumable: false }) }
        else if (raw) {
          noteUnknown(c, 'mediaSettings', ['eventLimitOverrides'], owner, raw)
          const out: Record<string, { publicGalleryEnabled: boolean }> = {}
          const o = raw.eventLimitOverrides
          if (o !== undefined && !isObj(o)) c.add('INVALID_FIELD_VALUE', 'mediaSettings', owner, 'eventLimitOverrides')
          if (isObj(o)) for (const [eventId, entry] of Object.entries(o)) {
            if (!DOC_ID.test(eventId)) { c.add('UNSAFE_IDENTIFIER', 'mediaSettings', owner, 'eventLimitOverrides.<eventId>'); continue }
            const flag = isObj(entry) ? entry.publicGalleryEnabled : undefined
            if (flag === undefined) continue
            if (typeof flag !== 'boolean') { c.add('INVALID_FIELD_VALUE', 'mediaSettings', owner, 'eventLimitOverrides.<eventId>.publicGalleryEnabled'); continue }
            out[eventId] = { publicGalleryEnabled: flag }
          }
          d.records.mediaSettings.push({ id: owner, eventLimitOverrides: out })
        }
      } catch (err) { if (err instanceof InventoryTripwireError) throw err; fail(`mediaSettings/${owner}`, err, `media settings ${owner} unreadable`) }
    }

    // media assets of this event (once per organizer/event), per status — as the engine reads them
    if (!rawOwner || !owner || !g.eventId) return
    const key = `${owner}/${g.eventId}`
    if (assetEventsDone.has(key)) return
    assetEventsDone.add(key)
    let count = 0
    for (const status of STATUSES) {
      let after: string | null = null
      for (;;) {
        let rows: RawDoc[]
        try {
          assertAllowedPath('mediaAssets')
          const eventId = g.eventId, pageAfter = after
          rows = await RT(() => src.queryPage({ collection: 'mediaAssets', equals: [['organizerUid', rawOwner], ['eventId', eventId], ['status', status]], startAfterId: pageAfter, limit: Math.min(L.galleryPageSize, 500), mask: SOURCE_FIELD_MASKS.mediaAssets }))
        } catch (err) {
          if (err instanceof InventoryTripwireError) throw err
          fail(`mediaAssets/<${g.eventId}:${status}>`, err, `asset listing failed for event ${g.eventSlug ?? g.eventId} (${status})`)
          break
        }
        for (const a of rows) {
          if (recordCount() >= L.maxRecords) { stopPermanently(`record limit reached (${L.maxRecords})`); return }
          if (count >= L.maxAssetsPerEvent) { d.incomplete.push({ stage: 'firestore', reason: `asset limit reached for event ${g.eventSlug ?? g.eventId} (${L.maxAssetsPerEvent})`, resumable: false }); return }
          if (!DOC_ID.test(a.id)) { c.add('UNSAFE_IDENTIFIER', 'mediaAssets', a.id); d.incomplete.push({ stage: 'firestore', reason: 'an asset has an unsafe document id and was not extracted', resumable: false }); continue }
          if (docBytes(a.data) > L.maxDocumentBytes) { c.add('DOCUMENT_TOO_LARGE', 'mediaAssets', a.id); d.incomplete.push({ stage: 'firestore', reason: `asset ${a.id} too large to extract`, resumable: false }); continue }
          const s = projectAsset(c, a, pseudo)
          if (s.eventSlug !== g.eventSlug) c.add('ASSET_EVENT_MISMATCH', 'mediaAssets', a.id)
          d.records.mediaAssets.push(s)
          count += 1
        }
        if (rows.length < Math.min(L.galleryPageSize, 500)) break
        after = rows[rows.length - 1].id
      }
    }
  }
}
