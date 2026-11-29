// P2.3 O-4 — the ONE access policy for the production inventory's Firestore identity: which hosts the extractor
// may reach and which permissions the identity must, may and must not hold. Both the design adapter
// (firestoreProductionAdapter.ts) and the keyless contract (firestoreAuthContract.ts) use THIS module, so they can
// never disagree. Pure: no imports, no network, no credentials, no environment, no filesystem. Nothing here is
// enforced at runtime yet — the network guard's production profile is WP-3 and evidence collection is WP-2.

// ─── hosts ─────────────────────────────────────────────────────────────────────

/**
 * The ONLY hosts the extractor process may contact (execution plan §4.1), each for one purpose. The access token
 * is minted OUTSIDE the extractor — by gcloud in Cloud Shell (`--impersonate-service-account`) — and handed to it,
 * so the extractor never calls a token-minting endpoint.
 *
 * `iamcredentials.googleapis.com` is deliberately EXCLUDED. It may be reconsidered only if an IN-PROCESS
 * token-minting flow (the extractor exchanging the operator's credential itself) is explicitly approved; that is
 * not the approved design, and it would also put the operator's refresh token inside the process.
 */
export const INVENTORY_FIRESTORE_HOST_PURPOSES = Object.freeze({
  'firestore.googleapis.com':            'documents GET, :runQuery, :runAggregationQuery and the database metadata GET',
  'oauth2.googleapis.com':               'tokeninfo only (the effective principal of the supplied token)',
  'cloudresourcemanager.googleapis.com': 'projects.testIamPermissions only (the granted permission set)',
} as const)
export type InventoryFirestoreHost = keyof typeof INVENTORY_FIRESTORE_HOST_PURPOSES
export const INVENTORY_FIRESTORE_HOSTS: readonly InventoryFirestoreHost[] = Object.freeze(Object.keys(INVENTORY_FIRESTORE_HOST_PURPOSES) as InventoryFirestoreHost[])

// ─── permissions ───────────────────────────────────────────────────────────────

/** The reads the identity MUST hold (roles/datastore.viewer provides them). */
export const REQUIRED_READ_PERMISSIONS = Object.freeze(['datastore.entities.get', 'datastore.entities.list'] as const)

/** A Set that cannot be widened at runtime (Object.freeze alone does not stop Set.add / delete / clear). */
function immutableSet(values: readonly string[]): ReadonlySet<string> {
  const s = new Set<string>(values)
  for (const m of ['add', 'delete', 'clear']) {
    Object.defineProperty(s, m, { value: () => { throw new TypeError('the inventory permission allow-list is immutable') }, writable: false, configurable: false })
  }
  return Object.freeze(s)
}

/** The EXACT allow-list: the identity may hold these and nothing else (of what it is asked about). Immutable. */
export const ALLOWED_PERMISSIONS: ReadonlySet<string> = immutableSet([
  ...REQUIRED_READ_PERMISSIONS, 'datastore.databases.get', 'datastore.databases.getMetadata',
])

/**
 * Secondary cross-check: write, admin, IAM, delegation and token-minting capabilities. The allow-list already
 * refuses all of them; this names WHY, and a test proves no allowed permission ever matches it.
 */
export const FORBIDDEN_PERMISSION = /\.(create|update|delete|import|export|setIamPolicy|getIamPolicy|actAs|getAccessToken|signBlob|signJwt|implicitDelegation)$|^datastore\.(databases\.(create|update|delete|export|import)|indexes\.(create|update|delete))/

/**
 * What `projects.testIamPermissions` is asked about: the allowed reads plus every dangerous capability. The API
 * reports only permissions it was ASKED about, so a dangerous permission missing here could never be detected.
 * None of the dangerous names is granted by roles/datastore.viewer. A name the API rejects makes the check fail
 * — closed, with zero reads (each name is confirmed against a real project in the WP-11 rehearsal).
 */
export const TESTED_PERMISSIONS = Object.freeze([
  ...REQUIRED_READ_PERMISSIONS, 'datastore.databases.get', 'datastore.databases.getMetadata',
  // data writes and database administration
  'datastore.entities.create', 'datastore.entities.update', 'datastore.entities.delete',
  'datastore.databases.create', 'datastore.databases.update', 'datastore.databases.delete',
  'datastore.databases.export', 'datastore.databases.import',
  'datastore.indexes.create', 'datastore.indexes.update', 'datastore.indexes.delete',
  // identity, keys, delegation and token minting
  'iam.serviceAccounts.actAs', 'iam.serviceAccounts.getAccessToken', 'iam.serviceAccounts.signBlob', 'iam.serviceAccounts.signJwt',
  'iam.serviceAccounts.implicitDelegation', 'iam.serviceAccountKeys.create',
  // project IAM policy
  'resourcemanager.projects.setIamPolicy', 'resourcemanager.projects.getIamPolicy',
  // other data the project holds
  'storage.objects.get', 'storage.objects.create',
] as const)

/**
 * THE permission verdict. Returns refusal reasons (empty = acceptable): the granted set must contain every
 * required read and nothing outside the exact allow-list. Anything unlisted — or not a string — fails closed;
 * a forbidden capability additionally gets its own reason. Never echoes permission names.
 */
export function evaluateGrantedPermissions(granted: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(granted)) return ['the granted permissions are unknown']
  const reasons: string[] = []
  for (const r of REQUIRED_READ_PERMISSIONS) if (!granted.includes(r)) reasons.push(`missing required permission ${r}`)
  const extra = granted.filter(p => typeof p !== 'string' || !ALLOWED_PERMISSIONS.has(p))
  if (extra.length) reasons.push(`excessive permissions: ${extra.length} permission(s) beyond read-only`)
  const forbidden = granted.filter(p => typeof p === 'string' && FORBIDDEN_PERMISSION.test(p))
  if (forbidden.length) reasons.push(`the identity holds ${forbidden.length} write/admin permission(s) — refusing to scan`)
  return reasons
}
