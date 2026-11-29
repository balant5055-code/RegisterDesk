// RD-STORAGE-05 Phase 2C.2 — a minimal, READ-ONLY client for the Firestore EMULATOR's REST API.
//
// Why not firebase-admin: initialising the Admin SDK without a credential falls back to Google
// Application Default Credentials (it probes the metadata server, 169.254.169.254) and the SDK can
// reach production whenever its environment says so. This client has no credential at all, accepts
// only a loopback host and a `demo-` project, and can issue exactly two request shapes:
//   GET  …/documents/{collection}/{id}          (read one document)
//   POST …/documents:runQuery                    (read one bounded, ordered page)
// There is no commit, batchWrite, patch, delete, beginTransaction or listen path. Every request is
// checked against that allow-list before it is sent (assertAllowedFirestoreRequest).

import { DEDICATED_PROJECT_REFUSAL, InventoryTripwireError, isDedicatedInventoryProject, parseLoopbackHost } from './inventoryGuards'

/** The only collections the reconciliation engine needs (see RD-STORAGE-04-PRODUCTION-INVENTORY §2). */
export const INVENTORY_COLLECTIONS = ['events', 'mediaGalleries', 'mediaAssets', 'mediaSettings', 'system'] as const
export type InventoryCollection = typeof INVENTORY_COLLECTIONS[number]

/** A Firestore failure; `code` is the HTTP status (numeric, so the engine classifies it FIRESTORE_ERROR). */
export class EmulatorFirestoreError extends Error {
  readonly code: number
  constructor(code: number, message: string) { super(message); this.name = 'EmulatorFirestoreError'; this.code = code }
}

export interface FirestoreDoc { id: string; data: Record<string, unknown> }
export interface QueryPageInput {
  collection: InventoryCollection
  equals:     ReadonlyArray<readonly [field: string, value: string]>
  /** Resume strictly after this document id (document-id order). */
  startAfterId: string | null
  limit:      number
}

export interface EmulatorFirestore {
  getDocument(collection: InventoryCollection, id: string): Promise<Record<string, unknown> | null>
  queryPage(q: QueryPageInput): Promise<FirestoreDoc[]>
}

const DOC_ID = /^[^/\s]{1,700}$/
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export function documentsBase(hostPort: string, projectId: string): string {
  return `http://${hostPort}/v1/projects/${projectId}/databases/(default)/documents`
}

/** The request allow-list. Anything else is a tripwire — even before the network guard sees it. */
export function assertAllowedFirestoreRequest(base: string, method: string, url: string): void {
  if (method === 'POST' && url === `${base}:runQuery`) return
  if (method === 'GET' && url.startsWith(`${base}/`)) {
    const rest = url.slice(base.length + 1).split('/')
    if (rest.length === 2 && (INVENTORY_COLLECTIONS as readonly string[]).includes(rest[0]) && rest[1] !== '' && !rest[1].includes(':')) return
  }
  throw new InventoryTripwireError(`Firestore ${method} ${url.replace(base, '<documents>')} is not a permitted read`)
}

// ─── REST value decoding (read side only) ──────────────────────────────────────

type RestValue = Record<string, unknown>
export function decodeValue(v: RestValue): unknown {
  if ('nullValue' in v) return null
  if ('booleanValue' in v) return v.booleanValue === true
  if ('stringValue' in v) return String(v.stringValue)
  if ('integerValue' in v) {
    const n = Number(v.integerValue)
    return Number.isSafeInteger(n) ? n : String(v.integerValue)
  }
  if ('doubleValue' in v) return Number(v.doubleValue)
  if ('timestampValue' in v) { const ms = Date.parse(String(v.timestampValue)); return Number.isFinite(ms) ? ms : String(v.timestampValue) }
  if ('referenceValue' in v) return String(v.referenceValue).split('/documents/').pop()
  if ('bytesValue' in v) return String(v.bytesValue)
  if ('geoPointValue' in v) return v.geoPointValue
  if ('arrayValue' in v) return (((v.arrayValue as { values?: RestValue[] })?.values) ?? []).map(decodeValue)
  if ('mapValue' in v) return decodeFields(((v.mapValue as { fields?: Record<string, RestValue> })?.fields) ?? {})
  return undefined
}
export function decodeFields(fields: Record<string, RestValue>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(fields)) out[k] = decodeValue(v)
  return out
}

// ─── the client ────────────────────────────────────────────────────────────────

export function createEmulatorFirestore(opts: {
  hostPort:  string
  projectId: string
  fetchImpl?: typeof fetch
}): EmulatorFirestore {
  const host = parseLoopbackHost(opts.hostPort)
  if (!host) throw new InventoryTripwireError('the Firestore target must be a loopback emulator host:port')
  if (!isDedicatedInventoryProject(opts.projectId)) throw new InventoryTripwireError(DEDICATED_PROJECT_REFUSAL)
  const base = documentsBase(host.hostPort, opts.projectId)
  const doFetch = opts.fetchImpl ?? globalThis.fetch

  async function send(method: 'GET' | 'POST', url: string, body?: unknown): Promise<Response> {
    assertAllowedFirestoreRequest(base, method, url)
    return doFetch(url, {
      method,
      // The emulator's documented admin bypass for local tooling. Not a credential: it is accepted
      // ONLY by the emulator, and this client can address nothing but a loopback emulator.
      headers: { Authorization: 'Bearer owner', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  }

  const checkId = (id: string) => { if (!DOC_ID.test(id) || id === '.' || id === '..') throw new EmulatorFirestoreError(400, 'invalid document id') }

  return {
    async getDocument(collection, id) {
      checkId(id)
      const res = await send('GET', `${base}/${collection}/${encodeURIComponent(id)}`)
      if (res.status === 404) return null
      if (!res.ok) throw new EmulatorFirestoreError(res.status, `emulator read failed (${res.status})`)
      const json = await res.json() as { fields?: Record<string, RestValue> }
      return decodeFields(json.fields ?? {})
    },

    async queryPage(q) {
      if (!(INVENTORY_COLLECTIONS as readonly string[]).includes(q.collection)) throw new InventoryTripwireError(`collection ${q.collection} is not readable by the inventory`)
      for (const [f] of q.equals) if (!FIELD.test(f)) throw new EmulatorFirestoreError(400, 'invalid field name')
      if (q.startAfterId !== null) checkId(q.startAfterId)
      const limit = Math.max(1, Math.min(Math.floor(q.limit), 500))
      const filters = q.equals.map(([field, value]) => ({ fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: { stringValue: value } } }))
      const structuredQuery: Record<string, unknown> = {
        from:    [{ collectionId: q.collection }],
        orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
        limit,
      }
      if (filters.length === 1) structuredQuery.where = filters[0]
      else if (filters.length > 1) structuredQuery.where = { compositeFilter: { op: 'AND', filters } }
      if (q.startAfterId !== null) {
        structuredQuery.startAt = {
          values: [{ referenceValue: `projects/${opts.projectId}/databases/(default)/documents/${q.collection}/${q.startAfterId}` }],
          before: false,
        }
      }
      const res = await send('POST', `${base}:runQuery`, { structuredQuery })
      if (!res.ok) throw new EmulatorFirestoreError(res.status, `emulator query failed (${res.status})`)
      const rows = await res.json() as Array<{ document?: { name: string; fields?: Record<string, RestValue> } }>
      return rows.filter(r => r.document).map(r => ({
        id:   r.document!.name.split('/').pop() as string,
        data: decodeFields(r.document!.fields ?? {}),
      }))
    },
  }
}
