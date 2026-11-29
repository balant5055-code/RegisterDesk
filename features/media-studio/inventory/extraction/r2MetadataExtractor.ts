// RD-STORAGE-07 Phase 2C.4 — R2 OBJECT-METADATA extractor (contract + extraction over an injected source).
//
// Output per object: key, size, contentType, ETag, lastModified — and the bucket identity. Never
// contents, URLs, credentials, image bytes or EXIF. The source interface has NO read-body, copy,
// write, delete or URL-signing member; the fake source is wrapped in a tripwire proxy. A future
// production adapter (action-scoped temporary credentials, or a metadata-only Worker) is PROPOSED in
// RD-STORAGE-07 §10 and NOT implemented. In this phase only the fake source exists.

import { InventoryTripwireError } from '../inventoryGuards'
import { verifyArtifact } from '../integrity'
import { assertPublicListPrefix, classifyPublicObjectKey, publicListPrefixesForEvent } from '@/features/platform-storage/utils/publicObjects'
import { withTimeout } from './firestoreMetadataExtractor'
import { resolveRetryPolicy, retryTransientRead, type TransientRetryPolicy } from './transientRetry'
import { assertSafeKey } from '@/features/platform-storage/utils/paths'
import { STRAY_FINDING_COLLECTION, computeTotals, identityPairingError, storageIdentityErrors, strayLocation, validateDataset, type DatasetStorage, type SObject, type SanitizedDataset } from './datasetSchema'
import { normalizeEtag } from '@/features/media-studio/reconciliation/etagNormalization'

export type R2Side = 'private' | 'public'
/** LIST item: what an S3 ListObjectsV2 returns (no content type). */
export interface R2ListItem { key: string; size: number; etag: string | null; lastModified: string | null }
/** HEAD result: metadata only. */
export interface R2HeadResult { key: string; size: number; contentType: string | null; etag: string | null; lastModified: string | null }

/** The ENTIRE R2 surface the extractor may use. Deliberately no get/put/copy/delete/sign. */
export interface R2MetadataSource {
  /** Who/what the source reads as; extraction refuses an unverified identity before any call. */
  bucketIdentity(): R2SourceIdentity
  list(side: R2Side, prefix: string, cursor: string | null, limit: number): Promise<{ items: R2ListItem[]; nextCursor: string | null }>
  /** Throws an error with code 'NOT_FOUND' when the object does not exist. */
  head(side: R2Side, key: string): Promise<R2HeadResult>
}
export const R2_SOURCE_SURFACE = ['bucketIdentity', 'list', 'head'] as const
export type R2SourceIdentity =
  | { kind: 'fake'; verified: true; privateBucket: string; publicBucket: string }
  /** P2.3 A2 — the operations the Worker reported for this caller (/v1/identity). */
  | { kind: 'metadata-worker'; verified: boolean; privateBucket: string; publicBucket: string; principal: string | null; operations: readonly string[] }
  /** P2.3 A2 — the actions and lifetime the temporary credential was minted with. */
  | { kind: 'temporary-credentials'; verified: boolean; privateBucket: string; publicBucket: string; principal: string | null; allowedActions: readonly string[]; ttlSeconds: number }

/** P2.3 A2 — the dataset `storage` block for a verified identity (names and scopes only, never a credential). */
export function storageBlockFor(id: R2SourceIdentity): DatasetStorage {
  const buckets = { privateBucket: id.privateBucket, publicBucket: id.publicBucket }
  if (id.kind === 'fake') return { kind: 'fake', ...buckets }
  if (id.kind === 'metadata-worker') return { kind: 'metadata-worker', ...buckets, principal: id.principal ?? '', operations: [...id.operations].sort() }
  return { kind: 'r2-temp-credentials', ...buckets, principal: id.principal ?? '', allowedActions: [...id.allowedActions].sort(), ttlSeconds: id.ttlSeconds }
}

/**
 * Phase 2C.5 — the approved-key boundary, applied to EVERY source (fake or future production):
 *   • HEAD only keys on the photo medium/thumbnail allow-list (never originals, certificates,
 *     registration documents or any other object class);
 *   • LIST only on the PUBLIC side, only approved per-event photo prefixes (never the private bucket).
 * This is application-enforced; it does not replace the Cloudflare-side restriction (RD-STORAGE-08 §5).
 */
export function restrictToApprovedKeys(src: R2MetadataSource): R2MetadataSource {
  return {
    bucketIdentity: () => src.bucketIdentity(),
    async list(side, prefix, cursor, limit) {
      if (side !== 'public') throw new InventoryTripwireError('listing the private bucket is not permitted')
      // P2.3 WP-7 (W7-g) — '' is the KEY-ONLY listing of the whole PUBLIC bucket; its keys are never HEADed unless approved.
      if (prefix !== '') { try { assertPublicListPrefix(prefix) } catch { throw new InventoryTripwireError('list prefix is not an approved photo prefix') } }
      return src.list(side, prefix, cursor, limit)
    },
    async head(side, key) {
      if (!classifyPublicObjectKey(key).ok) throw new InventoryTripwireError('HEAD of a key outside the photo medium/thumbnail allow-list (e.g. an original) is not permitted')
      return src.head(side, key)
    },
  }
}

/** P2.3 WP-7 (F-2) — the R2 stage was cancelled (Ctrl-C): nothing is returned; the orchestrator publishes nothing final. */
export class R2ExtractionCancelled extends Error {
  constructor() { super('the extraction was interrupted; nothing was published'); this.name = 'ExtractionInterrupted' }
}

const HEAD_FIELDS = ['key', 'size', 'contentType', 'etag', 'lastModified']
const LIST_FIELDS = ['key', 'size', 'etag', 'lastModified']
const ETAG_SHAPE = /^"?[A-Za-z0-9_.:/+=-]{1,200}"?$/
/** P2.3 O-2 — a well-formed ETag in the canonical unquoted form ("abc" → abc); anything else → null (no version). */
const recordEtag = (e: unknown): string | null => (typeof e === 'string' && ETAG_SHAPE.test(e) ? normalizeEtag(e) : null)

/** Accepts exactly the contract fields; any extra field (a URL, a body, EXIF) is a tripwire. */
function sanitizeHead(h: unknown, expectKey: string): SObject {
  if (!h || typeof h !== 'object') throw new InventoryTripwireError('HEAD returned a non-object')
  for (const k of Object.keys(h)) if (!HEAD_FIELDS.includes(k)) throw new InventoryTripwireError(`HEAD returned a field outside the metadata contract ("${k.replace(/[^A-Za-z0-9_]/g, '?').slice(0, 30)}")`)
  const o = h as R2HeadResult
  if (o.key !== expectKey) throw new InventoryTripwireError('HEAD returned metadata for a different key')
  if (!Number.isSafeInteger(o.size) || o.size < 0) throw new InventoryTripwireError('HEAD returned an invalid size')
  return {
    key: o.key, size: o.size,
    contentType: typeof o.contentType === 'string' && /^[a-z]+\/[a-z0-9.+-]{1,60}$/.test(o.contentType) ? o.contentType : null,
    etag: recordEtag(o.etag),                                       // P2.3 O-2 — canonical unquoted form
    // Phase 2C.5 — not collected: the engine never uses it, and it reveals upload activity.
    lastModified: null,
  }
}
/**
 * A LIST item must honour the request: contract fields only, a string key UNDER THE REQUESTED PREFIX (a source
 * answering with keys it was not asked for is broken or hostile — a tripwire, never an ordinary finding) and a
 * valid size. Messages never echo the key.
 */
function checkListItem(i: unknown, prefix: string): R2ListItem {
  if (!i || typeof i !== 'object') throw new InventoryTripwireError('LIST returned a non-object')
  for (const k of Object.keys(i)) if (!LIST_FIELDS.includes(k)) throw new InventoryTripwireError('LIST returned a field outside the metadata contract')
  const o = i as R2ListItem
  if (typeof o.key !== 'string' || !o.key.startsWith(prefix)) throw new InventoryTripwireError('LIST returned a key outside the requested prefix')
  if (!Number.isSafeInteger(o.size) || o.size < 0) throw new InventoryTripwireError('LIST returned an invalid size')
  return o
}
const cause = (err: unknown) => {
  const c = (err as { code?: unknown })?.code
  if (typeof c === 'number' && Number.isInteger(c) && c >= 100 && c <= 599) return `HTTP_${c}`   // P2.3 WP-7 — S3 status
  return typeof c === 'string' && /^[A-Z_]{1,30}$/.test(c) ? c : 'SOURCE_ERROR'
}

/**
 * P2.3 A3.1 — `dataset` is a SIGNED dataset artefact (integrity.ts) and is HMAC-verified with
 * `integrityKey` — the key of THIS operation — before anything in it is used and before any storage call.
 * An in-memory object is never trusted because a caller passed it along. Returns the extended dataset
 * unsigned (the caller signs it when storing it).
 */
export async function extractR2Metadata(p: {
  source: R2MetadataSource; dataset: unknown; integrityKey: Uint8Array; now?: () => number
  /** P2.3 WP-7 — WP-8 bounded retry of TRANSIENT R2 failures (429/5xx/timeout/unavailable); a tripwire is never retried. */
  retry?: Partial<TransientRetryPolicy> & { sleep?: (ms: number) => Promise<void> }
  /**
   * P2.3 WP-7 (W7-g) — after the per-event passes, ONE key-only listing of the WHOLE public bucket: a key outside every
   * approved per-event photo folder of this dataset is never HEADed; any such key, or a listing that cannot complete
   * within the limits, leaves the dataset INCOMPLETE (the importer refuses it). The production orchestrator always
   * enables it.
   */
  wholePublicBucketListing?: boolean
  /**
   * P2.3 WP-7 — the GATED HEAD phase (production: three credentials). Called once, after EVERY listing completed, with
   * EXACTLY the approved public keys the listing discovered; it installs the public HEAD credential for them and returns
   * the source to HEAD with (it must read as the listing source). Not called when the listing is incomplete — then
   * nothing is HEADed. Without it, `source` serves both phases (fake / conformance sources).
   */
  headPhase?: (approvedPublicKeys: string[]) => Promise<R2MetadataSource>
  /**
   * P2.3 WP-7 (F-2) — cancellation (the CLI's Ctrl-C). Observed before EVERY LIST and HEAD attempt (retries included),
   * before the HEAD phase and before returning: once aborted, no further R2 call is issued and R2ExtractionCancelled is
   * thrown (never recorded as an ordinary error).
   */
  signal?: AbortSignal
}): Promise<SanitizedDataset> {
  const retryPolicy = resolveRetryPolicy(p.retry)                                  // refused before any call
  const auth = verifyArtifact('dataset', p.dataset, p.integrityKey)
  if (!auth.ok) throw new Error(`storage extraction refused: the dataset failed its integrity check — ${auth.error}`)
  const v = validateDataset(auth.payload)
  if (!v.ok) throw new Error(`storage extraction refused: the dataset is invalid — ${v.errors.slice(0, 3).join('; ')}`)
  const d: SanitizedDataset = JSON.parse(JSON.stringify(v.dataset))
  if (d.extraction.firestore.state === 'in_progress') throw new Error('storage extraction refused: Firestore extraction has not finished (resume it first)')
  if (d.extraction.r2.state !== 'not_started') throw new Error(`storage extraction refused: it already ran (${d.extraction.r2.state})`)
  const now = p.now ?? Date.now
  const id = p.source.bucketIdentity()
  if (!id || id.verified !== true) throw new Error('storage extraction refused: the source identity is not verified')
  // P2.3 A2 — the identity must be recordable (valid storage block) and must match the dataset's source
  // kind (fake ↔ fake, production ↔ production) BEFORE any LIST or HEAD.
  const storage = storageBlockFor(id)
  const problems = storageIdentityErrors(storage)
  if (problems.length) throw new Error(`storage extraction refused: the source identity is not valid — ${problems.slice(0, 3).join('; ')}`)
  const pairing = identityPairingError(d.source.kind, storage.kind)
  if (pairing) throw new Error(`storage extraction refused: ${pairing}`)
  const src = restrictToApprovedKeys(p.source)
  const T = <X,>(x: Promise<X>) => withTimeout(x, d.limits.perCallTimeoutMs)
  /** P2.3 WP-7 (F-2) — throws once the run is cancelled: no further R2 call. */
  const checkCancelled = () => { if (p.signal?.aborted) throw new R2ExtractionCancelled() }
  checkCancelled()
  /** One R2 call: per-call timeout + WP-8 bounded retry of transient failures; the final failure is re-thrown. */
  const RT = async <X,>(read: () => Promise<X>): Promise<X> => {
    const r = await retryTransientRead(() => { checkCancelled(); return T(read()) }, retryPolicy, p.retry?.sleep)
    if (r.ok) return r.value
    checkCancelled()
    throw r.error
  }
  d.storage = storage
  const L = d.limits
  let stopped = false
  const total = () => d.records.galleries.length + d.records.events.length + d.records.mediaSettings.length + d.records.mediaAssets.length + d.objects.private.length + d.objects.public.length
  const fail = (where: string, err: unknown, reason: string) => {
    if (err instanceof R2ExtractionCancelled || p.signal?.aborted) throw new R2ExtractionCancelled()   // F-2: never an object error
    if (err instanceof InventoryTripwireError) throw err
    d.errors.push({ stage: 'r2', where, cause: cause(err) })
    d.incomplete.push({ stage: 'r2', reason, resumable: false })
  }
  const roomFor = (): boolean => {
    if (total() < L.maxRecords) return true
    if (!stopped) d.incomplete.push({ stage: 'r2', reason: `record limit reached (${L.maxRecords})`, resumable: false })
    stopped = true
    return false
  }
  const accept = (side: 'private' | 'public', o: SObject, where: string): void => {
    if (!roomFor()) return
    if (!o.contentType || !o.etag) { d.errors.push({ stage: 'r2', where, cause: 'METADATA_INCOMPLETE' }); d.incomplete.push({ stage: 'r2', reason: 'an object has no content type or version', resumable: false }); return }
    d.objects[side].push(o)
  }
  /**
   * P2.3 O-2 — a SAFE key listed under an approved prefix that is not an approved photo key (an original, a
   * document, a nested path…). It is NEVER HEADed: it is recorded from the listing alone (no content type) with
   * a declaring OUTSIDE_ALLOW_LIST finding, and the stage continues. The offline engine reports it critical.
   */
  const acceptStray = (item: R2ListItem, at: { slug: string; rendition: string }): void => {
    if (!roomFor()) return
    d.objects.public.push({ key: item.key, size: item.size, contentType: null, etag: recordEtag(item.etag), lastModified: null })
    d.findings.push({ code: 'OUTSIDE_ALLOW_LIST', collection: STRAY_FINDING_COLLECTION, id: at.slug, field: at.rendition })
  }

  // ── PHASE 1 — LISTING (public bucket only; NO HEAD). P2.3 WP-7: every listing runs before any HEAD, so the exact
  // approved public keys are known before the public HEAD credential is minted. Approved keys are collected for phase 2;
  // O-2 strays are recorded from the listing alone (never HEADed).
  const toHead: Array<{ key: string; slug: string }> = []
  const slugs = [...new Set(d.records.galleries.map(g => g.eventSlug).filter((s): s is string => !!s))].sort()
  for (const slug of slugs) {
    if (stopped) break
    let prefixes: string[]
    try { prefixes = publicListPrefixesForEvent(slug) } catch { d.incomplete.push({ stage: 'r2', reason: 'an event slug cannot form a public prefix', resumable: false }); continue }
    for (const prefix of prefixes) {
      let cursor: string | null = null
      let n = 0
      do {
        let page: { items: R2ListItem[]; nextCursor: string | null }
        try { const at = cursor; page = await RT(() => src.list('public', prefix, at, 1000)); d.extraction.r2.prefixesListed += cursor === null ? 1 : 0 } catch (err) { fail('public:<list>', err, `public listing failed for event ${slug}`); break }
        for (const raw of page.items) {
          const item = checkListItem(raw, prefix)
          if (++n > L.maxObjectsPerPrefix) { d.incomplete.push({ stage: 'r2', reason: `public listing truncated for event ${slug} (${L.maxObjectsPerPrefix})`, resumable: false }); cursor = null; break }
          // P2.3 O-2 — only an approved photo key is ever HEADed. An unsafe key is recorded as non-resumable
          // incompleteness (never echoed, never inspected); a safe stray key becomes a declared stray object.
          try { assertSafeKey(item.key) } catch { d.incomplete.push({ stage: 'r2', reason: `a listed public key of event ${slug} is unsafe and was not inspected`, resumable: false }); continue }
          if (!classifyPublicObjectKey(item.key).ok) {
            const at = strayLocation(item.key)
            if (!at) { d.incomplete.push({ stage: 'r2', reason: `a listed public key of event ${slug} cannot be recorded and was not inspected`, resumable: false }); continue }
            acceptStray(item, at)
            if (stopped) break
            continue
          }
          toHead.push({ key: item.key, slug })
        }
        cursor = n > L.maxObjectsPerPrefix || stopped ? null : page.nextCursor
      } while (cursor)
    }
  }
  // P2.3 WP-7 (W7-g) — ONE key-only listing of the WHOLE public bucket. Keys inside an approved per-event photo folder
  // of this dataset were already handled above (HEAD if approved, O-2 stray otherwise). Everything else is counted —
  // NEVER HEADed, never recorded — and leaves the dataset INCOMPLETE, as does a listing that cannot complete within the limits.
  if (p.wholePublicBucketListing === true && !stopped) {
    const covered = new Set(slugs.flatMap(sl => { try { return publicListPrefixesForEvent(sl) } catch { return [] } }))
    let outsideFolders = 0, otherEvents = 0, seen = 0, truncated = false, failed = false
    let cursor: string | null = null
    do {
      let page: { items: R2ListItem[]; nextCursor: string | null }
      const at = cursor
      try { page = await RT(() => src.list('public', '', at, 1000)); if (at === null) d.extraction.r2.prefixesListed += 1 } catch (err) { fail('public:<list-all>', err, 'the whole public bucket listing failed'); failed = true; break }
      for (const raw of page.items) {
        const item = checkListItem(raw, '')
        if (++seen > L.maxRecords) { truncated = true; break }
        const folder = /^(events\/([^/]+)\/photos\/(?:medium|thumbnail)\/)/.exec(item.key)
        if (folder && covered.has(folder[1])) continue
        if (folder && !slugs.includes(folder[2])) otherEvents++
        else outsideFolders++
      }
      cursor = truncated ? null : page.nextCursor
    } while (cursor)
    if (truncated) d.incomplete.push({ stage: 'r2', reason: `the whole public bucket listing exceeded ${L.maxRecords} keys and was not completed`, resumable: false })
    if (!failed && outsideFolders) d.incomplete.push({ stage: 'r2', reason: `the public bucket holds ${outsideFolders} object(s) outside every approved event photo folder`, resumable: false })
    if (!failed && otherEvents) d.incomplete.push({ stage: 'r2', reason: `the public bucket holds ${otherEvents} photo object(s) of events outside this extraction`, resumable: false })
  }

  // ── PHASE 2 — HEAD. P2.3 WP-7: with a gated HEAD phase (production), an incomplete listing stops here — the public
  // HEAD credential is never requested and nothing is HEADed; otherwise the HEAD phase receives EXACTLY the approved
  // public keys of the completed listing and returns the source to HEAD with (it must read as the listing source).
  const gated = typeof p.headPhase === 'function'
  if (gated && (stopped || d.incomplete.some(x => x.stage === 'r2'))) {
    d.incomplete.push({ stage: 'r2', reason: 'the R2 listing did not complete, so no object was HEADed', resumable: false })
  } else {
    let headSrc = src
    if (gated) {
      const approved = [...new Set(toHead.map(t => t.key))].sort()
      checkCancelled()                                                            // F-2: never request B after cancellation
      const hs = await p.headPhase!(approved)
      checkCancelled()
      const hid = hs?.bucketIdentity?.()
      if (!hid || hid.verified !== true || JSON.stringify(storageBlockFor(hid)) !== JSON.stringify(storage)) throw new InventoryTripwireError('the HEAD source does not read as the listing source')
      headSrc = restrictToApprovedKeys(hs)
    }
    // private: HEAD exactly the medium/thumbnail sources recorded for READY photos
    const privateKeys = new Set<string>()
    for (const a of d.records.mediaAssets) {
      if (a.status !== 'ready') continue
      for (const r of [a.renditions.medium, a.renditions.thumbnail]) if (r?.path) privateKeys.add(r.path)
    }
    for (const key of [...privateKeys].sort()) {
      if (stopped) break
      try { assertSafeKey(key) } catch { d.incomplete.push({ stage: 'r2', reason: 'a recorded rendition key is unsafe and was not inspected', resumable: false }); continue }
      // A recorded medium/thumbnail path outside the photo allow-list (e.g. pointing at an original) is
      // never HEADed: recorded as incompleteness, and the engine reports the key as invalid.
      if (!classifyPublicObjectKey(key).ok) { d.incomplete.push({ stage: 'r2', reason: 'a recorded rendition key is outside the photo allow-list and was not inspected', resumable: false }); continue }
      try {
        const h = sanitizeHead(await RT(() => headSrc.head('private', key)), key)
        d.extraction.r2.objectsHeaded += 1
        accept('private', h, 'private:<head>')
      } catch (err) {
        if ((err as { code?: unknown })?.code === 'NOT_FOUND') continue      // missing: absence IS the observation
        fail('private:<head>', err, 'a private source object could not be inspected')
      }
    }
    // public: HEAD each approved listed key for its type
    for (const t of toHead) {
      if (stopped) break
      try {
        const h = sanitizeHead(await RT(() => headSrc.head('public', t.key)), t.key)
        d.extraction.r2.objectsHeaded += 1
        accept('public', h, 'public:<head>')
      } catch (err) {
        if ((err as { code?: unknown })?.code === 'NOT_FOUND') continue      // deleted between LIST and HEAD
        fail('public:<head>', err, `a public object of event ${t.slug} could not be inspected`)
      }
    }
  }

  checkCancelled()                                                                // F-2: a cancelled stage returns nothing
  d.objects.private.sort((a, b) => (a.key < b.key ? -1 : 1)); d.objects.public.sort((a, b) => (a.key < b.key ? -1 : 1))
  d.extraction.r2.state = d.incomplete.some(x => x.stage === 'r2') ? 'stopped' : 'complete'
  d.updatedAt = new Date(now()).toISOString()
  d.totals = computeTotals(d)
  return d
}
