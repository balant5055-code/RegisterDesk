// RD-STORAGE-08 Phase 2C.5 — adapter conformance: the shared suite against the FAKE adapters, and
// the PRODUCTION adapter design modules (non-executable placeholders + pure verifiers/request builders).

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createFakeFirestoreSource, createFakeR2MetadataSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import {
  AdapterNotApprovedError, buildGetDocumentRequest, buildRunQueryRequest, createProductionFirestoreSource, validateProductionFirestoreConfig,
  verifyGrantedPermissions, verifyTokenPrincipal, type ProductionFirestoreConfig,
} from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import * as productionAdapter from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import {
  buildWorkerRequest, checkTemporaryCredentialPolicy, createProductionR2Source, proposedTemporaryCredentialPolicy, validateWorkerResponse,
} from '@/features/media-studio/inventory/extraction/production/r2ProductionAdapter'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import { defineFirestoreSourceConformance, defineR2SourceConformance } from './helpers/adapterConformance'
import { simulateContractVerifiedSource, type KeylessAuthEvidence } from '@/features/media-studio/inventory/extraction/production/firestoreAuthContract'

// ═══ the fakes must pass the shared suite ═════════════════════════════════════
defineFirestoreSourceConformance('fake (in-memory)', (collections, hooks) => createFakeFirestoreSource(collections, hooks))
defineR2SourceConformance('fake (in-memory)', (model, hooks) => createFakeR2MetadataSource(model, hooks))

// ═══ Phase 2C.6 — the same suite against the security-contract simulations ════
// Firestore: a fake source presented through the KEYLESS contract (pinned principal, project, database).
const SIM_CFG = { projectId: 'registerdesk-sim1', databaseId: '(default)', approvedPrincipal: 'rd-inventory-extractor@registerdesk-sim1.iam.gserviceaccount.com' }
const SIM_EVIDENCE: KeylessAuthEvidence = {
  // P2.3 WP-2 — Cloud Shell impersonation (impersonated-adc is retired)
  credentialSource: 'cloud-shell-impersonation', impersonationTarget: SIM_CFG.approvedPrincipal, delegates: [],
  tokenInfo: { email: SIM_CFG.approvedPrincipal }, tokenExpiresInSeconds: 3000, effectiveProjectId: SIM_CFG.projectId, effectiveDatabaseId: '(default)',
  grantedPermissions: ['datastore.entities.get', 'datastore.entities.list'],
}
defineFirestoreSourceConformance('keyless-contract simulation (fake inner source)', (collections, hooks) =>
  simulateContractVerifiedSource(SIM_CFG, SIM_EVIDENCE, { METADATA_SERVER_DETECTION: 'none' }, createFakeFirestoreSource(collections, hooks)))
// R2: the metadata Worker prototype (design A) is REJECTED (D4 = B) and not part of RD-STORAGE Commit 1, so its
// in-process conformance run is not here. Its contract (buildWorkerRequest / validateWorkerResponse) is still checked below.

// ═══ production adapters: non-executable designs ══════════════════════════════
const CFG: ProductionFirestoreConfig = { projectId: 'registerdesk-c91a3', databaseId: '(default)', approvedPrincipal: 'rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com' }

describe('production adapters are non-executable placeholders', () => {
  it('both factories always throw AdapterNotApprovedError', () => {
    expect(() => createProductionFirestoreSource(CFG)).toThrow(AdapterNotApprovedError)
    expect(() => createProductionR2Source('metadata-worker')).toThrow(AdapterNotApprovedError)
    expect(() => createProductionR2Source('temporary-credentials')).toThrow(AdapterNotApprovedError)
  })

  it('the design modules contain no network, credential or SDK code', () => {
    for (const f of ['firestoreProductionAdapter.ts', 'r2ProductionAdapter.ts', 'firestoreAuthContract.ts', 'productionAccessPolicy.ts']) {
      const src = fs.readFileSync(path.join(process.cwd(), 'features/media-studio/inventory/extraction/production', f), 'utf8').replace(/^\s*\/\/.*$/gm, '')
      expect(src, f).not.toMatch(/\bfetch\(|require\(|node:(http|https|net|tls|dns|fs|child_process)|firebase-admin|google-auth-library|@aws-sdk|S3Client|readFileSync|process\.env/)
      const imports = src.match(/^import .*$/gm) ?? []
      expect(imports.every(l => /from '(\.\.\/|\.\/|@\/features\/platform-storage\/utils\/)/.test(l)), f).toBe(true)
    }
  })
})

describe('production Firestore design: configuration and identity verification', () => {
  const ok = { METADATA_SERVER_DETECTION: 'none' }
  it('accepts only an explicit project, database and the dedicated inventory identity, with no app credentials or metadata fallback', () => {
    expect(validateProductionFirestoreConfig(CFG, ok)).toEqual([])
    const reasons = (c: Partial<ProductionFirestoreConfig>, env: Record<string, string> = ok) => validateProductionFirestoreConfig({ ...CFG, ...c }, env).join(' | ')
    expect(reasons({ projectId: 'demo-rdinv-test' })).toMatch(/real project/)
    expect(reasons({ databaseId: '' })).toMatch(/databaseId/)
    expect(reasons({ approvedPrincipal: 'firebase-adminsdk-x@registerdesk-c91a3.iam.gserviceaccount.com' })).toMatch(/dedicated inventory service account/)
    expect(reasons({}, { ...ok, FIREBASE_SERVICE_ACCOUNT_KEY: 'eyJ' })).toMatch(/application credentials are refused/)
    expect(reasons({}, { ...ok, GOOGLE_APPLICATION_CREDENTIALS: 'C:\\sa.json' })).toMatch(/key files are refused/)
    expect(reasons({}, {})).toMatch(/METADATA_SERVER_DETECTION/)
    expect(reasons({}, { ...ok, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' })).toMatch(/never mix/)
    expect(reasons({}, { ...ok, R2_ACCESS_KEY_ID: 'x' })).toMatch(/R2_ACCESS_KEY_ID/)
    expect(reasons({}, { ...ok, FIREBASE_SERVICE_ACCOUNT_KEY: 'eyJsecret' })).not.toMatch(/eyJsecret/)
  })

  it('pins the effective principal (token principal); the impersonated-ADC verifier is retired (WP-2)', () => {
    // P2.3 WP-2 (W2-b) — reading an ADC document (it holds the operator's refresh token) is no longer possible
    expect('verifyImpersonatedAdc' in productionAdapter).toBe(false)
    expect(verifyTokenPrincipal({ email: CFG.approvedPrincipal }, CFG)).toBeNull()
    expect(verifyTokenPrincipal({ email: 'someone@example.com' }, CFG)).toMatch(/not the approved/)
  })

  it('requires read permissions and refuses any write/admin permission (testIamPermissions result)', () => {
    expect(verifyGrantedPermissions(['datastore.entities.get', 'datastore.entities.list', 'datastore.databases.get'])).toBeNull()
    expect(verifyGrantedPermissions(['datastore.entities.get'])).toMatch(/missing required permission datastore.entities.list/)
    for (const p of ['datastore.entities.create', 'datastore.entities.update', 'datastore.entities.delete', 'datastore.databases.export', 'datastore.databases.import', 'iam.serviceAccounts.actAs', 'resourcemanager.projects.setIamPolicy']) {
      expect(verifyGrantedPermissions(['datastore.entities.get', 'datastore.entities.list', p]), p).toMatch(/write\/admin permission/)
    }
    // P2.3 O-4 — the old deny-list ACCEPTED anything its pattern did not name; the shared exact allow-list refuses it.
    for (const p of ['storage.objects.get', 'secretmanager.versions.access', 'datastore.databases.list', 'iam.serviceAccountKeys.create']) {
      expect(verifyGrantedPermissions(['datastore.entities.get', 'datastore.entities.list', p]), p).toMatch(/excessive permissions: 1 permission\(s\) beyond read-only/)
    }
  })

  it('request shapes: only allow-listed paths, always with field masks / select, read methods only', () => {
    const g = buildGetDocumentRequest(CFG, 'events', 'race-a-Ab12')
    expect(g.method).toBe('GET')
    expect(g.url).toBe('https://firestore.googleapis.com/v1/projects/registerdesk-c91a3/databases/(default)/documents/events/race-a-Ab12?mask.fieldPaths=uid&mask.fieldPaths=draftId&mask.fieldPaths=lifecycleStatus&mask.fieldPaths=status&mask.fieldPaths=moderationStatus')
    expect(buildGetDocumentRequest(CFG, 'system', 'businessConfiguration').url).toMatch(/mask\.fieldPaths=mediaStudio\.publicGalleryEnabled$/)
    const q = buildRunQueryRequest(CFG, { collection: 'mediaAssets', equals: [['organizerUid', 'u'], ['eventId', 'e'], ['status', 'ready']], startAfterId: 'a1', limit: 100 })
    expect(q.method).toBe('POST')
    expect(q.url).toMatch(/documents:runQuery$/)
    const sq = (q.body as { structuredQuery: { select: { fields: Array<{ fieldPath: string }> } } }).structuredQuery
    expect(sq.select.fields.map(f => f.fieldPath)).not.toContain('originalFilename')
    expect(sq.select.fields.map(f => f.fieldPath)).not.toContain('uploadedBy')
    expect(() => buildGetDocumentRequest(CFG, 'registrations' as never, 'r1')).toThrow(InventoryTripwireError)
    expect(() => buildGetDocumentRequest(CFG, 'system', 'reminderSettings')).toThrow(InventoryTripwireError)
    expect(() => buildRunQueryRequest(CFG, { collection: 'payments' as never, equals: [], startAfterId: null, limit: 1 })).toThrow(InventoryTripwireError)
  })
})

describe('production R2 design: Worker contract and temporary-credential policy', () => {
  it('Worker requests: public list of approved photo prefixes, HEAD of approved photo keys — nothing else', () => {
    expect(buildWorkerRequest('https://inv.example.workers.dev', 'list', { side: 'public', prefix: 'events/race-a-Ab12/photos/medium/' }).url).toBe('https://inv.example.workers.dev/v1/list?side=public&prefix=events%2Frace-a-Ab12%2Fphotos%2Fmedium%2F&limit=1000')
    expect(buildWorkerRequest('https://inv.example.workers.dev', 'head', { side: 'private', key: 'events/race-a-Ab12/photos/thumbnail/00000001-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg' }).method).toBe('GET')
    expect(() => buildWorkerRequest('https://inv.example.workers.dev', 'list', { side: 'private', prefix: 'events/race-a-Ab12/photos/medium/' })).toThrow(/PUBLIC bucket only/)
    expect(() => buildWorkerRequest('https://inv.example.workers.dev', 'list', { side: 'public', prefix: 'events/' })).toThrow()
    expect(() => buildWorkerRequest('https://inv.example.workers.dev', 'head', { side: 'private', key: 'events/race-a-Ab12/photos/original/00000001-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg' })).toThrow(/approved photo/)
    expect(() => buildWorkerRequest('https://inv.example.workers.dev', 'head', { side: 'private', key: 'events/race-a-Ab12/certificates/x.pdf' })).toThrow(/approved photo/)
    expect(() => buildWorkerRequest('http://inv.example.workers.dev', 'head', { side: 'public', key: 'x' })).toThrow(/https/)
  })

  it('Worker responses: exactly the metadata contract (no body, URL, EXIF)', () => {
    expect(validateWorkerResponse('head', { key: 'k', size: 1, contentType: 'image/jpeg', etag: 'e', lastModified: null })).toBeNull()
    for (const extra of ['body', 'url', 'signedUrl', 'exif', 'customMetadata']) expect(validateWorkerResponse('head', { key: 'k', size: 1, [extra]: 'x' }), extra).toMatch(/outside the HEAD metadata contract/)
    expect(validateWorkerResponse('list', { items: [{ key: 'k', size: 1, etag: 'e', lastModified: null }], nextCursor: null })).toBeNull()
    expect(validateWorkerResponse('list', { items: [{ key: 'k', size: 1, httpMetadata: {} }], nextCursor: null })).toMatch(/LIST metadata contract/)
  })

  it('temporary-credential policy: List + Head only, per-event photo prefixes only, short TTL — never content reads', () => {
    const p = proposedTemporaryCredentialPolicy('registerdesk-assets', ['events/race-a-Ab12/photos/medium/', 'events/race-a-Ab12/photos/thumbnail/'])
    expect(p.actions).toEqual(['ListObjectsV2', 'HeadObject'])
    for (const a of ['GetObject', 'PutObject', 'CopyObject', 'DeleteObject', 'CreateMultipartUpload']) expect(checkTemporaryCredentialPolicy({ ...p, actions: [...p.actions, a] }), a).toMatch(/non-metadata action/)
    expect(checkTemporaryCredentialPolicy({ ...p, prefixes: ['events/'] })).toMatch(/per-event photo/)
    expect(checkTemporaryCredentialPolicy({ ...p, prefixes: ['events/race-a-Ab12/photos/original/'] })).toMatch(/per-event photo/)
    expect(checkTemporaryCredentialPolicy({ ...p, ttlSeconds: 86_400 })).toMatch(/TTL/)
  })
})
