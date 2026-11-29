// P2.3 WP-1 — the Firestore REST metadata source and its WP-10 counter (executable REST engine).
//
// STATUS: the PRODUCTION target is REFUSED (AdapterNotApprovedError) before any request is formed or sent; the
// production factories in firestoreProductionAdapter.ts still throw. In WP-1 the only executable target is a
// loopback Firestore EMULATOR with a `demo-` project, read as a synthetic (fake-kind) identity, with the emulator's
// local `Bearer owner` bypass — no credential is ever sent. Enabling production is a separate, later approval
// (identity acquisition WP-2, network guard profile WP-3, rehearsal WP-11).
//
// Guarantees:
//   • exactly four request shapes (firestoreProductionAdapter builders), re-validated here before sending: GET a
//     document WITH the approved mask, :runQuery WITH select = the approved mask, :runAggregationQuery (one count),
//     and the database metadata GET. A source call whose mask is not exactly the approved mask is a tripwire.
//   • the response must honour the request: the returned document name, collection, id order and page size, and
//     every returned field lying inside the mask (assertFieldsWithinMask) — otherwise a tripwire.
//   • safe decoding (firestoreRestValues.ts); bodies ≤ 8 MiB, read as a stream with a byte cap.
//   • redirects are never followed (`redirect: 'manual'` + every 3xx refused, as a non-transient numeric error).
//   • a per-call timeout that really cancels the request (AbortSignal.timeout), body read included.
//   • errors are generic and carry only a code — never a URL, a document id, a header or a response body:
//       429/500/502/503/504 → numeric (transient for WP-8); 409 with status ABORTED → 'ABORTED' (transient);
//       any other HTTP status (incl. 401/403, NOT retried) → numeric; network failure → 'UNAVAILABLE';
//       timeout → 'TIMEOUT'; malformed/oversized → 'INVALID_RESPONSE'; contract violation → tripwire.
//   • 401/403: on the EMULATOR they stay numeric (a per-event, non-resumable failure; the dataset stays incomplete
//     and the importer refuses it). With a PRODUCTION token (WP-2, W2-c) they raise IdentityRevokedError — the run
//     STOPS, nothing is published, and the identity is re-verified by the next CLI process (authFailureFor).
//   • the source and the counter are built TOGETHER (createFirestoreRestReaders) from one target, one identity and
//     one authentication, so the WP-10 counter always reads as its source.

import { DEDICATED_PROJECT_REFUSAL, InventoryTripwireError, isDedicatedInventoryProject, parseLoopbackHost, readOnlySurface } from '../../inventoryGuards'
import { assertAllowedPath, type FirestoreMetadataSource, type FirestoreSourceIdentity, type RawDoc } from '../firestoreMetadataExtractor'
import { checkCount, type FirestoreCountSource } from '../countCrossCheck'
import {
  AdapterNotApprovedError, MAX_QUERY_PAGE_SIZE, PRODUCTION_FIRESTORE_ORIGIN, QUERY_FILTER_FIELDS, approvedMaskFor,
  buildDatabaseMetadataRequestFor, buildGetDocumentRequestFor, buildRunAggregationQueryRequestFor, buildRunQueryRequestFor,
  databaseRoot, documentName, type GetCollection, type QueryCollection, type RestRequest, type RestTarget,
} from './firestoreProductionAdapter'
import { INVENTORY_FIRESTORE_HOSTS } from './productionAccessPolicy'
import { FirestoreDecodeError, assertFieldsWithinMask, decodeRestFields } from './firestoreRestValues'
import { IdentityRevokedError } from './identitySession'
import { assertProductionActivated } from '../../productionActivation'

// The production origin must be the canonical O-4 Firestore host (checked at load; it is never contacted here).
if (!(INVENTORY_FIRESTORE_HOSTS as readonly string[]).includes(new URL(PRODUCTION_FIRESTORE_ORIGIN).host)) {
  throw new Error('the production Firestore origin is not on the canonical inventory host list')
}

export const REST_CLIENT_LIMITS = Object.freeze({ maxResponseBytes: 8 * 1024 * 1024, maxTimeoutMs: 120_000, maxErrorBodyBytes: 64 * 1024 })

export type FirestoreRestTarget =
  | { kind: 'emulator'; hostPort: string; projectId: string }
  | { kind: 'production'; projectId: string; databaseId: string }

/** A supplier of a short-lived access token (WP-2). Never stored, logged or echoed. Refused in WP-1. */
export interface FirestoreRestAuth { bearerToken(): string }

export interface FirestoreRestOptions {
  target:    FirestoreRestTarget
  /** Who the readers read AS; the source and the counter share it. Emulator: a verified fake-kind identity. */
  identity:  FirestoreSourceIdentity
  auth?:     FirestoreRestAuth
  /** Per-call timeout (ms) that cancels the request; 1 … 120 000. Keep it ≤ the extraction's perCallTimeoutMs. */
  timeoutMs: number
  fetchImpl?: typeof fetch
}

/** A failed request. `code` is numeric (HTTP status) or a WP-8-classified string. The message never echoes data. */
export class FirestoreRestError extends Error {
  readonly code: number | string
  constructor(code: number | string) {
    super(`Firestore request failed (${typeof code === 'number' ? `HTTP ${code}` : code})`)
    this.name = 'FirestoreRestError'
    this.code = code
  }
}

const TRANSIENT_HTTP = new Set([429, 500, 502, 503, 504])
type Obj = Record<string, unknown>
const isPlainObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const keysWithin = (o: Obj, allowed: readonly string[]) => Object.keys(o).every(k => allowed.includes(k))
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && new Set(a).size === a.length && a.every(x => b.includes(x))

/**
 * How a request authenticates: the emulator's local bypass, or (once approved) a production access token.
 * P2.3 WP-2 (W2-c) — with a production token, 401/403 mean the verified identity was lost (expired, revoked,
 * de-permissioned): IdentityRevokedError — a tripwire, so the run STOPS and nothing is published. The emulator keeps
 * WP-1's numeric, non-transient mapping (recorded per event; the dataset stays incomplete and un-importable).
 */
export type RestAuthMode = 'emulator-bypass' | 'production-token'
export function authFailureFor(status: number, mode: RestAuthMode): IdentityRevokedError | null {
  return mode === 'production-token' && (status === 401 || status === 403)
    ? new IdentityRevokedError(`the production identity was rejected (HTTP ${status}); stop, re-verify the identity and resume`)
    : null
}

interface Resolved { rest: RestTarget; host: string; protocol: 'http:'; authorization: string; authMode: RestAuthMode; identity: FirestoreSourceIdentity; timeoutMs: number; doFetch: typeof fetch }

function resolve(opts: FirestoreRestOptions): Resolved {
  if (!opts || !isPlainObj(opts.target)) throw new InventoryTripwireError('a Firestore REST target is required')
  // PRODUCTION: refused before anything is formed or sent (WP-1 — not approved). WP-3 lock 2: the activation
  // constant must ALSO be approved; both locks must be lifted, in one reviewed change (WP-12).
  if (opts.target.kind === 'production') assertProductionActivated('The production Firestore REST client')
  if (opts.target.kind === 'production') throw new AdapterNotApprovedError('The production Firestore REST client')
  if (opts.target.kind !== 'emulator') throw new InventoryTripwireError('unknown Firestore REST target')
  const host = parseLoopbackHost(opts.target.hostPort)
  if (!host) throw new InventoryTripwireError('the emulator target must be a loopback host:port')
  if (!isDedicatedInventoryProject(opts.target.projectId)) throw new InventoryTripwireError(DEDICATED_PROJECT_REFUSAL)
  const id = opts.identity
  if (!id || id.kind !== 'fake' || id.verified !== true) throw new InventoryTripwireError('an emulator target reads only synthetic data, as a verified fake identity')
  if (opts.auth !== undefined) throw new InventoryTripwireError('no credential is ever sent to an emulator')
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1 || opts.timeoutMs > REST_CLIENT_LIMITS.maxTimeoutMs) throw new InventoryTripwireError(`the per-call timeout must be 1–${REST_CLIENT_LIMITS.maxTimeoutMs} ms`)
  return {
    rest: { origin: `http://${host.hostPort}`, projectId: opts.target.projectId, databaseId: '(default)' },
    host: host.hostPort, protocol: 'http:',
    // The emulator's documented local admin bypass — not a credential; accepted only by a loopback emulator.
    authorization: 'Bearer owner', authMode: 'emulator-bypass',
    identity: id, timeoutMs: opts.timeoutMs, doFetch: opts.fetchImpl ?? globalThis.fetch,
  }
}

// ─── the request allow-list ────────────────────────────────────────────────────

type Shape = 'get' | 'query' | 'count' | 'metadata'
const GET_COLLECTIONS: readonly GetCollection[] = ['events', 'system', 'mediaSettings']
const QUERY_COLLECTIONS: readonly QueryCollection[] = ['mediaGalleries', 'mediaAssets']
const refuse = (): never => { throw new InventoryTripwireError('the Firestore request is not one of the permitted read shapes') }

/** Re-validates a built request against the four permitted shapes (defence in depth — never echoes the URL). */
export function assertAllowedRestRequest(t: RestTarget, req: RestRequest): Shape {
  const root = databaseRoot(t)
  const docs = `${root}/documents`
  if (req.method === 'GET' && req.url === root && req.body === undefined) return 'metadata'
  if (req.method === 'POST' && req.url === `${docs}:runQuery`) {
    const sq = isPlainObj(req.body) && isPlainObj(req.body.structuredQuery) ? req.body.structuredQuery : refuse()
    if (!keysWithin(sq, ['select', 'from', 'orderBy', 'limit', 'where', 'startAt'])) refuse()
    const from = Array.isArray(sq.from) && sq.from.length === 1 && isPlainObj(sq.from[0]) ? sq.from[0].collectionId : null
    if (!QUERY_COLLECTIONS.includes(from as QueryCollection)) refuse()
    const select = isPlainObj(sq.select) && Array.isArray(sq.select.fields) ? (sq.select.fields as Obj[]).map(f => f?.fieldPath) : null
    if (!select || !select.every(f => typeof f === 'string') || !sameSet(select as string[], approvedMaskFor(from as QueryCollection))) refuse()
    if (JSON.stringify(sq.orderBy) !== JSON.stringify([{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }])) refuse()
    if (!Number.isInteger(sq.limit) || (sq.limit as number) < 1 || (sq.limit as number) > MAX_QUERY_PAGE_SIZE) refuse()
    const where = JSON.stringify(sq.where ?? {})
    for (const m of where.matchAll(/"fieldPath":"([^"]*)"/g)) if (!QUERY_FILTER_FIELDS[from as QueryCollection].includes(m[1])) refuse()
    return 'query'
  }
  if (req.method === 'POST' && req.url === `${docs}:runAggregationQuery`) {
    const saq = isPlainObj(req.body) && isPlainObj(req.body.structuredAggregationQuery) ? req.body.structuredAggregationQuery : refuse()
    if (!keysWithin(saq, ['structuredQuery', 'aggregations'])) refuse()
    if (JSON.stringify(saq.aggregations) !== JSON.stringify([{ alias: 'n', count: {} }])) refuse()
    const sq = isPlainObj(saq.structuredQuery) ? saq.structuredQuery : refuse()
    if (!keysWithin(sq, ['from', 'where'])) refuse()
    const from = Array.isArray(sq.from) && sq.from.length === 1 && isPlainObj(sq.from[0]) ? sq.from[0].collectionId : null
    if (!QUERY_COLLECTIONS.includes(from as QueryCollection)) refuse()
    return 'count'
  }
  if (req.method === 'GET' && req.url.startsWith(`${docs}/`) && req.body === undefined) {
    const [path, query, extra] = req.url.slice(docs.length + 1).split('?')
    if (extra !== undefined || !query) refuse()                                               // a mask is mandatory
    const segs = path.split('/')
    if (segs.length !== 2 || !GET_COLLECTIONS.includes(segs[0] as GetCollection) || segs[1] === '') refuse()
    const params = query.split('&')
    if (!params.every(p => p.startsWith('mask.fieldPaths='))) refuse()
    let paths: string[]
    try { paths = params.map(p => decodeURIComponent(p.slice('mask.fieldPaths='.length))) } catch { return refuse() }
    if (!sameSet(paths, approvedMaskFor(segs[0] as GetCollection))) refuse()
    return 'get'
  }
  return refuse()
}

// ─── transport ─────────────────────────────────────────────────────────────────

async function readCapped(res: Response, max: number): Promise<string> {
  const declared = res.headers.get('content-length')
  if (declared !== null && Number(declared) > max) { await res.body?.cancel().catch(() => undefined); throw new FirestoreDecodeError('Firestore response: the body is too large') }
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) { await reader.cancel().catch(() => undefined); throw new FirestoreDecodeError('Firestore response: the body is too large') }
    chunks.push(value)
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) } catch { throw new FirestoreDecodeError('Firestore response: the body is not UTF-8') }
}

const isOwnError = (e: unknown) => e instanceof FirestoreRestError || e instanceof FirestoreDecodeError || e instanceof InventoryTripwireError

/** Sends ONE validated request. Returns the parsed JSON body, or null for a document GET that is 404. */
async function send(r: Resolved, req: RestRequest): Promise<unknown> {
  const shape = assertAllowedRestRequest(r.rest, req)
  const u = new URL(req.url)
  if (u.protocol !== r.protocol || u.host !== r.host) refuse()
  const init: RequestInit = {
    method: req.method,
    headers: { Authorization: r.authorization, ...(req.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
    redirect: 'manual',                                                           // never followed: every 3xx is refused below
    signal: AbortSignal.timeout(r.timeoutMs),                                     // really cancels, body read included
  }
  try {
    const res = await r.doFetch(req.url, init)
    if (res.redirected) throw new FirestoreRestError(res.status || 'UNAVAILABLE')
    if (res.status === 404 && shape === 'get') { await res.body?.cancel().catch(() => undefined); return null }
    if (res.status < 200 || res.status >= 300) {
      const revoked = authFailureFor(res.status, r.authMode)
      if (revoked) { await res.body?.cancel().catch(() => undefined); throw revoked }
      let code: number | string = res.status
      if (res.status === 409) {
        try { const j = JSON.parse(await readCapped(res, REST_CLIENT_LIMITS.maxErrorBodyBytes)) as { error?: { status?: unknown } }; if (j?.error?.status === 'ABORTED') code = 'ABORTED' } catch { /* stays 409 */ }
      } else await res.body?.cancel().catch(() => undefined)
      throw new FirestoreRestError(code)
    }
    const text = await readCapped(res, REST_CLIENT_LIMITS.maxResponseBytes)
    try { return JSON.parse(text) } catch { throw new FirestoreDecodeError('Firestore response: the body is not JSON') }
  } catch (e) {
    if (isOwnError(e)) throw e
    const name = (e as { name?: unknown })?.name
    throw new FirestoreRestError(name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'UNAVAILABLE')
  }
}

/** True for the codes WP-8 retries; exported for tests and documentation. */
export const isTransientRestCode = (code: number | string) => (typeof code === 'number' ? TRANSIENT_HTTP.has(code) : ['TIMEOUT', 'UNAVAILABLE', 'ABORTED'].includes(code))

// ─── response validation ───────────────────────────────────────────────────────

const DOC_KEYS = ['name', 'fields', 'createTime', 'updateTime'] as const
const QUERY_ROW_KEYS = ['document', 'readTime', 'skippedResults', 'done', 'transaction', 'explainMetrics'] as const
const COUNT_ROW_KEYS = ['result', 'readTime', 'done', 'transaction', 'explainMetrics'] as const
const bad = (m: string): never => { throw new FirestoreDecodeError(`Firestore response: ${m}`) }
const mismatch = (): never => { throw new InventoryTripwireError('the server returned data for a different request') }

function documentData(r: Resolved, json: unknown, collection: GetCollection | QueryCollection, expectedId: string | null, mask: readonly string[]): RawDoc {
  if (!isPlainObj(json) || !keysWithin(json, DOC_KEYS) || typeof json.name !== 'string') return bad('malformed document')
  const prefix = documentName(r.rest, collection, '')
  if (!json.name.startsWith(prefix)) mismatch()
  const id = json.name.slice(prefix.length)
  if (id === '' || id.includes('/') || (expectedId !== null && id !== expectedId)) mismatch()
  assertFieldsWithinMask(json.fields, mask)                                       // the server honoured the mask
  return { id, data: decodeRestFields(json.fields ?? {}, r.rest) }
}

// ─── the readers ───────────────────────────────────────────────────────────────

export interface FirestoreRestReaders {
  source:  FirestoreMetadataSource
  counter: FirestoreCountSource
  /** projects.databases.get (plan §4.1 check 3) — for WP-2; deliberately NOT part of the source surface. */
  readDatabaseMetadata(): Promise<{ name: string; type: string }>
}

function assertApprovedMask(collection: GetCollection | QueryCollection, mask: readonly string[]): void {
  if (!Array.isArray(mask) || !sameSet(mask as string[], approvedMaskFor(collection))) throw new InventoryTripwireError('a source call must carry exactly the approved field mask')
}

/** The source, the counter and the metadata read — built TOGETHER from one target, identity and authentication. */
export function createFirestoreRestReaders(opts: FirestoreRestOptions): FirestoreRestReaders {
  const r = resolve(opts)

  const source: FirestoreMetadataSource = {
    identity: () => r.identity,
    async getDocument(collection, id, mask) {
      assertAllowedPath(collection, id)                                             // the path allow-list first, always
      assertApprovedMask(collection, mask)
      const json = await send(r, buildGetDocumentRequestFor(r.rest, collection, id))
      return json === null ? null : documentData(r, json, collection, id, mask).data
    },
    async queryPage(q) {
      assertAllowedPath(q.collection)
      assertApprovedMask(q.collection, q.mask)
      const json = await send(r, buildRunQueryRequestFor(r.rest, q))
      if (!Array.isArray(json)) return bad('a query response is not an array')
      const out: RawDoc[] = []
      let last = q.startAfterId
      for (const row of json) {
        if (!isPlainObj(row) || !keysWithin(row, QUERY_ROW_KEYS)) bad('malformed query row')
        if (row.skippedResults !== undefined && row.skippedResults !== 0) mismatch()
        if (row.document === undefined) continue
        const doc = documentData(r, row.document, q.collection, null, q.mask)
        if (last !== null && !(doc.id > last)) mismatch()                       // strictly ascending, after the cursor
        last = doc.id
        out.push(doc)
        if (out.length > q.limit) mismatch()
      }
      return out
    },
  }

  const counter: FirestoreCountSource = {
    identity: () => r.identity,                                                   // the SAME identity as the source
    async count(q) {
      const json = await send(r, buildRunAggregationQueryRequestFor(r.rest, q))
      if (!Array.isArray(json)) return bad('a count response is not an array')
      const results = json.filter(row => isPlainObj(row) && row.result !== undefined)
      if (results.length !== 1 || !json.every(row => isPlainObj(row) && keysWithin(row, COUNT_ROW_KEYS))) bad('malformed count response')
      const res = results[0].result
      if (!isPlainObj(res) || !keysWithin(res, ['aggregateFields']) || !isPlainObj(res.aggregateFields) || !keysWithin(res.aggregateFields, ['n'])) bad('malformed count result')
      const n = (res as { aggregateFields: { n?: unknown } }).aggregateFields.n
      const raw = isPlainObj(n) && keysWithin(n, ['integerValue']) ? n.integerValue : undefined
      if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw)) bad('malformed count value')
      return checkCount(Number(raw))
    },
  }

  return {
    source:  readOnlySurface(source, 'firestoreRestSource'),
    counter: readOnlySurface(counter, 'firestoreRestCounter'),
    async readDatabaseMetadata() {
      const json = await send(r, buildDatabaseMetadataRequestFor(r.rest))
      if (!isPlainObj(json) || typeof json.name !== 'string' || typeof json.type !== 'string') return bad('malformed database metadata')
      if (json.name !== `projects/${r.rest.projectId}/databases/${r.rest.databaseId}`) mismatch()
      if (json.type !== 'FIRESTORE_NATIVE') throw new InventoryTripwireError('the database is not a Firestore Native database')
      return { name: json.name, type: json.type }
    },
  }
}
