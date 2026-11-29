// RD-STORAGE-08 Phase 2C.5 — PRODUCTION Firestore adapter: DESIGN ONLY. NOT EXECUTABLE. NOT APPROVED.
//
// This module contains no network code, no credential handling and no SDK import. It defines the
// configuration contract, the identity/permission verifiers and the exact REST request shapes a
// future approved adapter must use, so they can be reviewed and unit-tested now. The factory always
// throws `AdapterNotApprovedError`. See docs/RD-STORAGE-08-PRODUCTION-ADAPTER-DESIGN.md §3–4.

import { InventoryTripwireError } from '../../inventoryGuards'
import { assertAllowedPath } from '../firestoreMetadataExtractor'
import { DOC_ID, SOURCE_FIELD_MASKS } from '../datasetSchema'
import { assertAllowedCount, type CountQuery } from '../countCrossCheck'
import { FORBIDDEN_PERMISSION, INVENTORY_FIRESTORE_HOSTS, REQUIRED_READ_PERMISSIONS, evaluateGrantedPermissions } from './productionAccessPolicy'

import { AdapterNotApprovedError } from '../../adapterErrors'
export { AdapterNotApprovedError }

export interface ProductionFirestoreConfig {
  /** e.g. registerdesk-c91a3 — explicitly configured, never inferred from the environment. */
  projectId: string
  /** explicitly configured; "(default)" today. */
  databaseId: string
  /** the ONE approved inventory identity, e.g. rd-inventory-extractor@<project>.iam.gserviceaccount.com */
  approvedPrincipal: string
}

// P2.3 O-4 — permissions and hosts come from the ONE shared policy (productionAccessPolicy.ts), also used by the
// keyless contract, so the two can never disagree. The names below are kept for existing importers.
/** Permissions the identity needs (roles/datastore.viewer provides them). */
export const REQUIRED_PERMISSIONS = REQUIRED_READ_PERMISSIONS
/** Secondary cross-check of the exact allow-list (write/admin/IAM/token-minting capabilities). */
export { FORBIDDEN_PERMISSION }
/** The only hosts a future adapter's network guard may allow (iamcredentials is excluded — see the policy). */
export const PRODUCTION_FIRESTORE_HOSTS = INVENTORY_FIRESTORE_HOSTS

const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/
const DATABASE = /^(\(default\)|[a-z][a-z0-9-]{2,61}[a-z0-9])$/

/** Returns refusal reasons (empty = acceptable). Never echoes values of credential variables. */
export function validateProductionFirestoreConfig(cfg: ProductionFirestoreConfig, env: Record<string, string | undefined>): string[] {
  const out: string[] = []
  if (!PROJECT.test(cfg.projectId) || cfg.projectId.startsWith('demo-')) out.push('projectId must be an explicit, real project id')
  if (!DATABASE.test(cfg.databaseId)) out.push('databaseId must be explicit ("(default)" or a named database)')
  if (cfg.approvedPrincipal !== `rd-inventory-extractor@${cfg.projectId}.iam.gserviceaccount.com`) out.push('approvedPrincipal must be the dedicated inventory service account of this project')
  const set = (k: string) => typeof env[k] === 'string' && env[k]!.trim() !== ''
  if (set('FIREBASE_SERVICE_ACCOUNT_KEY')) out.push('FIREBASE_SERVICE_ACCOUNT_KEY is set — application credentials are refused')
  if (set('GOOGLE_APPLICATION_CREDENTIALS')) out.push('GOOGLE_APPLICATION_CREDENTIALS is set — key files are refused; use Cloud Shell impersonation (token on fd 3)')
  if (env.METADATA_SERVER_DETECTION !== 'none') out.push('METADATA_SERVER_DETECTION must be "none" (no metadata-server credential fallback)')
  for (const k of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST']) if (set(k)) out.push(`${k} is set — production and emulator configuration must never mix`)
  for (const k of Object.keys(env)) if (/^(R2_|AWS_|SENTRY_|VERCEL)/.test(k) && set(k)) out.push(`${k} is set — unrelated application/provider configuration is refused`)
  return out
}

// P2.3 WP-2 (W2-b) — `verifyImpersonatedAdc` was REMOVED: the impersonated-ADC path required reading the ADC file,
// which holds the operator's refresh token (plan §4.1 forbids credential files). The token is minted outside the
// extractor and supplied on fd 3 (tokenChannel.ts); identity is proven by tokeninfo (identitySession.ts).

/** The principal a token actually represents (e.g. from tokeninfo) must equal the approved one. */
export function verifyTokenPrincipal(tokenInfo: { email?: unknown; email_verified?: unknown }, cfg: ProductionFirestoreConfig): string | null {
  if (tokenInfo.email !== cfg.approvedPrincipal) return 'the effective principal is not the approved inventory identity'
  return null
}

/**
 * `projects.testIamPermissions` result: the SHARED verdict (evaluateGrantedPermissions) — every required read and
 * nothing outside the exact allow-list. Returns the reasons joined, or null when acceptable.
 */
export function verifyGrantedPermissions(granted: readonly string[]): string | null {
  const reasons = evaluateGrantedPermissions(granted)
  return reasons.length ? reasons.join('; ') : null
}

export interface RestRequest { method: 'GET' | 'POST'; url: string; body?: unknown }

// ─── request shapes (pure; shared by the design builders below and the WP-1 REST client) ──────────────────────
//
// P2.3 WP-1 — the ONLY four request shapes, built against a target { origin, projectId, databaseId }:
//   GET  {root}/documents/{events|system|mediaSettings}/{id}?mask.fieldPaths=…   (mask ALWAYS = the approved mask)
//   POST {root}/documents:runQuery            (select ALWAYS = the approved mask; equality filters; __name__ order)
//   POST {root}/documents:runAggregationQuery (one count() — counts only, no document data)
//   GET  {root}                               (database metadata: projects.databases.get)
// where root = {origin}/v1/projects/{projectId}/databases/{databaseId}. A violation is a tripwire — never clamped.

/** The production origin. Builders may FORM these URLs; nothing in WP-1 may SEND them (the REST client refuses it). */
export const PRODUCTION_FIRESTORE_ORIGIN = 'https://firestore.googleapis.com'
export interface RestTarget { origin: string; projectId: string; databaseId: string }
export const MAX_QUERY_PAGE_SIZE = 500

export type GetCollection = 'events' | 'system' | 'mediaSettings'
export type QueryCollection = 'mediaGalleries' | 'mediaAssets'
/** The approved mask for each readable collection — the only mask a request may carry. */
export function approvedMaskFor(collection: GetCollection | QueryCollection): readonly string[] {
  return collection === 'system' ? SOURCE_FIELD_MASKS['system/businessConfiguration'] : SOURCE_FIELD_MASKS[collection]
}
/** Equality-filter fields a query may use (galleries: none; assets: the extraction's own scope). */
export const QUERY_FILTER_FIELDS: Readonly<Record<QueryCollection, readonly string[]>> = Object.freeze({ mediaGalleries: [], mediaAssets: ['organizerUid', 'eventId', 'status'] })

const productionTarget = (cfg: ProductionFirestoreConfig): RestTarget => ({ origin: PRODUCTION_FIRESTORE_ORIGIN, projectId: cfg.projectId, databaseId: cfg.databaseId })
export const databaseRoot = (t: RestTarget) => `${t.origin}/v1/projects/${t.projectId}/databases/${t.databaseId}`
const documentsRoot = (t: RestTarget) => `${databaseRoot(t)}/documents`
/** `projects/{p}/databases/{d}/documents/{collection}/{id}` — the name a returned document must carry. */
export const documentName = (t: Pick<RestTarget, 'projectId' | 'databaseId'>, collection: string, id: string) => `projects/${t.projectId}/databases/${t.databaseId}/documents/${collection}/${id}`

const equalityWhere = (equals: ReadonlyArray<readonly [string, string]>) => {
  const filters = equals.map(([f, v]) => ({ fieldFilter: { field: { fieldPath: f }, op: 'EQUAL', value: { stringValue: v } } }))
  return filters.length === 1 ? { where: filters[0] } : filters.length > 1 ? { where: { compositeFilter: { op: 'AND', filters } } } : {}
}

export function buildGetDocumentRequestFor(t: RestTarget, collection: GetCollection, id: string): RestRequest {
  assertAllowedPath(collection, id)
  const q = approvedMaskFor(collection).map(f => `mask.fieldPaths=${encodeURIComponent(f)}`).join('&')
  return { method: 'GET', url: `${documentsRoot(t)}/${collection}/${encodeURIComponent(id)}?${q}` }
}

export function buildRunQueryRequestFor(t: RestTarget, q: { collection: QueryCollection; equals: ReadonlyArray<readonly [string, string]>; startAfterId: string | null; limit: number }): RestRequest {
  assertAllowedPath(q.collection)
  if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > MAX_QUERY_PAGE_SIZE) throw new InventoryTripwireError(`a query page must be 1–${MAX_QUERY_PAGE_SIZE} documents`)
  const allowed = QUERY_FILTER_FIELDS[q.collection]
  const seen = new Set<string>()
  for (const [f, v] of q.equals) {
    if (!allowed.includes(f) || seen.has(f)) throw new InventoryTripwireError('a query filter field is not on the allow-list')
    seen.add(f)
    if (typeof v !== 'string' || !DOC_ID.test(v)) throw new InventoryTripwireError('a query filter value is not a safe identifier')
  }
  if (q.startAfterId !== null) assertAllowedPath(q.collection, q.startAfterId)
  const structuredQuery: Record<string, unknown> = {
    select: { fields: approvedMaskFor(q.collection).map(f => ({ fieldPath: f })) },
    from: [{ collectionId: q.collection }],
    orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
    limit: q.limit,
    ...equalityWhere(q.equals),
    ...(q.startAfterId ? { startAt: { values: [{ referenceValue: documentName(t, q.collection, q.startAfterId) }], before: false } } : {}),
  }
  return { method: 'POST', url: `${documentsRoot(t)}:runQuery`, body: { structuredQuery } }
}

/** WP-10 — one count() over the allow-listed count scope (assertAllowedCount). Carries no document data. */
export function buildRunAggregationQueryRequestFor(t: RestTarget, q: CountQuery): RestRequest {
  assertAllowedCount(q)
  const structuredQuery = { from: [{ collectionId: q.collection }], ...equalityWhere(q.equals) }
  return { method: 'POST', url: `${documentsRoot(t)}:runAggregationQuery`, body: { structuredAggregationQuery: { structuredQuery, aggregations: [{ alias: 'n', count: {} }] } } }
}

/** projects.databases.get — the database must exist and be the one addressed (plan §2, §4.1 check 3). */
export function buildDatabaseMetadataRequestFor(t: RestTarget): RestRequest {
  return { method: 'GET', url: databaseRoot(t) }
}

/** documents.get with an explicit field mask (a projection — the extractor projects again). Production URL. */
export function buildGetDocumentRequest(cfg: ProductionFirestoreConfig, collection: GetCollection, id: string): RestRequest {
  return buildGetDocumentRequestFor(productionTarget(cfg), collection, id)
}

/** runQuery with `select` (projection), equality filters, document-id order, start-after and limit. Production URL. */
export function buildRunQueryRequest(cfg: ProductionFirestoreConfig, q: { collection: QueryCollection; equals: ReadonlyArray<readonly [string, string]>; startAfterId: string | null; limit: number }): RestRequest {
  return buildRunQueryRequestFor(productionTarget(cfg), q)
}
export function buildRunAggregationQueryRequest(cfg: ProductionFirestoreConfig, q: CountQuery): RestRequest {
  return buildRunAggregationQueryRequestFor(productionTarget(cfg), q)
}
export function buildDatabaseMetadataRequest(cfg: ProductionFirestoreConfig): RestRequest {
  return buildDatabaseMetadataRequestFor(productionTarget(cfg))
}

/** NOT EXECUTABLE: always throws. A real adapter needs separate approval (RD-STORAGE-08 §10). */
export function createProductionFirestoreSource(cfg: ProductionFirestoreConfig): never {
  void cfg
  throw new AdapterNotApprovedError('The production Firestore adapter')
}

/**
 * P2.3 O-1 — the production WP-10 counting port (FirestoreCountSource: identity + count via :runAggregationQuery).
 * NOT EXECUTABLE: always throws. A real counter is WP-1/WP-2 work and needs separate approval.
 */
export function createProductionFirestoreCounter(cfg: ProductionFirestoreConfig): never {
  void cfg
  throw new AdapterNotApprovedError('The production Firestore counter')
}
