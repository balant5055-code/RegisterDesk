// P2.3 Phase A · A2 — production source and storage kinds in the sanitized dataset.
//   source.kind  ∈ {fake, firestore-rest}              (who read Firestore)
//   storage.kind ∈ {fake, r2-temp-credentials, metadata-worker}   (who read R2)
// Identity metadata is names and scopes only; the one email ever accepted is the pinned inventory service
// account. Fake and production kinds never mix. Offline: fakes and the keyless-contract simulation. (The in-process
// Worker prototype — design A, rejected D4 = B — is not part of RD-STORAGE Commit 1.)

import { describe, it, expect, vi } from 'vitest'
import {
  DATASET_KIND, DEFAULT_EXTRACTION_LIMITS, INVENTORY_SERVICE_ACCOUNT_ID, METADATA_WORKER_OPERATIONS, R2_TEMP_CREDENTIAL_ACTIONS, R2_TEMP_CREDENTIAL_TTL_SECONDS,
  SOURCE_KINDS, STORAGE_KINDS, computeTotals, identityPairingError, inventoryPrincipalFor, isPrincipalLabel, sourceIdentityErrors, storageIdentityErrors, validateDataset,
} from '@/features/media-studio/inventory/extraction/datasetSchema'
import { extractFirestoreMetadata, type FirestoreMetadataSource } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { extractR2Metadata, type R2MetadataSource } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { createFakeFirestoreSource, createFakeR2MetadataSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY, pseudonymKeyId } from '@/features/media-studio/inventory/extraction/pseudonym'
import { simulateContractVerifiedSource } from '@/features/media-studio/inventory/extraction/production/firestoreAuthContract'
import { mainWorld } from './helpers/extractionWorld'
import { TEST_INTEGRITY_KEY, sealDataset } from './helpers/integrityTestKey'

/* eslint-disable @typescript-eslint/no-explicit-any */
const PROJECT = 'registerdesk-sim1'
const PRINCIPAL = `rd-inventory-extractor@${PROJECT}.iam.gserviceaccount.com`
const KEY = new Uint8Array(Buffer.from('a2-identity-test-pseudonym-key-0123456789abcdef'))
const KEY_ID = pseudonymKeyId(KEY)
const FAKE_KEY_ID = pseudonymKeyId(FAKE_SOURCE_TEST_PSEUDONYM_KEY)

const FAKE_SOURCE = { kind: 'fake', projectId: 'demo-rdinv-test', environment: 'emulator' }
const REST_SOURCE = { kind: 'firestore-rest', projectId: PROJECT, environment: 'rehearsal', databaseId: '(default)', principal: PRINCIPAL }
const FAKE_STORAGE = { kind: 'fake', privateBucket: 'emu-private-assets', publicBucket: 'emu-public-assets' }
const TEMP_STORAGE = { kind: 'r2-temp-credentials', privateBucket: 'registerdesk-assets', publicBucket: 'registerdesk-public', principal: 'rd-inventory-r2-reader', allowedActions: ['HeadObject', 'ListObjectsV2'], ttlSeconds: 900 }
const WORKER_STORAGE = { kind: 'metadata-worker', privateBucket: 'registerdesk-assets', publicBucket: 'registerdesk-public', principal: 'inventory-extractor-client', operations: ['head', 'identity', 'list'] }

/** An empty, otherwise valid dataset with the given identity blocks. */
function dataset(source: any, storage: any = null, keyId = source?.kind === 'fake' ? FAKE_KEY_ID : KEY_ID): any {
  const d: any = {
    kind: DATASET_KIND, schemaVersion: 2, datasetId: 'ds_abcdef_0123abcd', source,
    pseudonymization: { organizerUid: 'hmac-sha256-96', keyId }, storage,
    extractedAt: '2026-11-19T00:00:00.000Z', updatedAt: '2026-11-19T00:00:00.000Z', scope: { kind: 'all' }, limits: { ...DEFAULT_EXTRACTION_LIMITS },
    extraction: { firestore: { state: 'exhausted', nextGalleryCursor: null, runs: 1, pagesRead: 1 }, r2: { state: storage ? 'complete' : 'not_started', prefixesListed: 0, objectsHeaded: 0 } },
    records: { galleries: [], events: [], businessConfiguration: null, mediaSettings: [], mediaAssets: [] },
    objects: { private: [], public: [] }, findings: [], errors: [], incomplete: [],
  }
  d.totals = computeTotals(d)
  return d
}
const errorsOf = (d: unknown) => { const r = validateDataset(d); return r.ok ? [] : r.errors }
const refusedAt = (d: unknown, path: string) => {
  const errs = errorsOf(d)
  expect(errs.some(e => e.startsWith(`${path}:`)), `${path} in ${JSON.stringify(errs)}`).toBe(true)
  return errs
}
const without = (o: any, k: string) => { const c = { ...o }; delete c[k]; return c }

// ─── kinds ──────────────────────────────────────────────────────────────────
describe('the supported kinds', () => {
  it('source and storage kinds are exactly the approved sets; the pinned principal is derived from the project', () => {
    expect([...SOURCE_KINDS]).toEqual(['fake', 'firestore-rest'])
    expect([...STORAGE_KINDS]).toEqual(['fake', 'r2-temp-credentials', 'metadata-worker'])
    expect(INVENTORY_SERVICE_ACCOUNT_ID).toBe('rd-inventory-extractor')
    expect(inventoryPrincipalFor('registerdesk-c91a3')).toBe('rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com')
    expect([...R2_TEMP_CREDENTIAL_ACTIONS]).toEqual(['HeadObject', 'ListObjectsV2'])
    expect([...METADATA_WORKER_OPERATIONS].sort()).toEqual(['head', 'identity', 'list'])
    expect(R2_TEMP_CREDENTIAL_TTL_SECONDS).toEqual({ min: 60, max: 3600 })
  })
  it.each([
    ['fake + no storage', FAKE_SOURCE, null], ['fake + fake storage', FAKE_SOURCE, FAKE_STORAGE],
    ['firestore-rest + no storage', REST_SOURCE, null], ['firestore-rest + r2-temp-credentials', REST_SOURCE, TEMP_STORAGE],
    ['firestore-rest + metadata-worker', REST_SOURCE, WORKER_STORAGE],
  ])('valid: %s', (_l, source, storage) => {
    expect(errorsOf(dataset(source, storage))).toEqual([])
  })
  it('valid: a named (non-default) database and a production project', () => {
    const src = { ...REST_SOURCE, projectId: 'registerdesk-c91a3', principal: inventoryPrincipalFor('registerdesk-c91a3'), databaseId: 'inventory-db', environment: 'production' }
    expect(errorsOf(dataset(src, TEMP_STORAGE))).toEqual([])
  })
  it.each([['an old identity name', 'impersonated-service-account'], ['unknown', 'firestore'], ['wrong case', 'Firestore-REST'], ['null', null], ['a number', 1]])(
    'source.kind as %s is refused', (_l, kind) => { refusedAt(dataset({ ...REST_SOURCE, kind }), 'source.kind') })
  it.each([['an old identity name', 'temporary-credentials'], ['unknown', 's3'], ['wrong case', 'METADATA-WORKER'], ['null', null]])(
    'storage.kind as %s is refused', (_l, kind) => { refusedAt(dataset(REST_SOURCE, { ...TEMP_STORAGE, kind }), 'storage.kind') })
  it('a source or storage that is not an object is refused', () => {
    refusedAt(dataset('fake'), 'source')
    refusedAt(dataset(REST_SOURCE, 'r2-temp-credentials'), 'storage')
  })
})

// ─── firestore-rest identity ────────────────────────────────────────────────
describe('firestore-rest identity: pinned principal, real project, explicit database', () => {
  it.each(['projectId', 'environment', 'databaseId', 'principal'])('a missing %s is refused', k => {
    refusedAt(dataset(without(REST_SOURCE, k)), 'source')
  })
  it.each([['an access token', 'accessToken', 'ya29.secret'], ['a key file', 'credentials', '{}'], ['a key id', 'privateKeyId', 'abc'], ['a delegate', 'delegates', []]])(
    'an extra field (%s) is refused', (_l, k, v) => { refusedAt(dataset({ ...REST_SOURCE, [k]: v }), 'source') })
  it('a demo- (emulator) project is refused for a production source', () => {
    refusedAt(dataset({ ...REST_SOURCE, projectId: 'demo-rdinv-test', principal: inventoryPrincipalFor('demo-rdinv-test') }), 'source.projectId')
  })
  it.each([['empty', ''], ['upper case', 'RegisterDesk'], ['a URL', 'https://evil'], ['too short', 'abc']])('projectId %s is refused', (_l, projectId) => {
    refusedAt(dataset({ ...REST_SOURCE, projectId }), 'source.projectId')
  })
  it.each([['empty', ''], ['too short', 'ab'], ['a bracketed other name', '(other)'], ['upper case', 'Inventory'], ['a path', 'projects/x/databases/y']])(
    'databaseId %s is refused', (_l, databaseId) => { refusedAt(dataset({ ...REST_SOURCE, databaseId }), 'source.databaseId') })
  it.each([
    ['the Firebase admin service account', `firebase-adminsdk-x@${PROJECT}.iam.gserviceaccount.com`],
    ['the inventory account of another project', 'rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com'],
    ['a person', 'organizer@example.com'],
    ['a case variant', PRINCIPAL.toUpperCase()],
    ['trailing whitespace', `${PRINCIPAL} `],
    ['a lookalike domain', `rd-inventory-extractor@${PROJECT}.iam.gserviceaccount.com.evil.test`],
    ['the bare account id', 'rd-inventory-extractor'],
    ['null', null],
  ])('principal as %s is refused', (_l, principal) => {
    refusedAt(dataset({ ...REST_SOURCE, principal }), 'source.principal')
  })
  it('a fake source may not carry production identity fields', () => {
    refusedAt(dataset({ ...FAKE_SOURCE, principal: PRINCIPAL }), 'source')
  })
  it('a production dataset pseudonymized with the PUBLIC fake-source test key is refused', () => {
    refusedAt(dataset(REST_SOURCE, null, FAKE_KEY_ID), 'pseudonymization.keyId')
  })
})

// ─── storage identities ─────────────────────────────────────────────────────
const SECRET_LIKE: Array<[string, unknown]> = [
  ['an R2 access-key id (32 hex)', 'f2a1b3c4d5e6f708192a3b4c5d6e7f80'],
  ['an R2 secret (64 hex)', 'a'.repeat(64)],
  ['a hex run inside a label', 'reader-0123456789abcdef'],
  ['a long digit run', 'client-1234567'],
  ['a bearer token', 'bearer abc'],
  ['a JWT', 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln'],
  ['a PEM header', '-----BEGIN PRIVATE KEY-----'],
  ['an email', 'reader@example.com'],
  ['a URL', 'https://worker.example.com'],
  ['upper case', 'RD-Inventory-Reader'],
  ['one word (no hyphen)', 'reader'],
  ['spaces', 'rd inventory reader'],
  ['over 63 characters', `rd-${'reader-'.repeat(10)}x`],
  ['a word over 24 characters', 'rd-averyveryveryverylongwordhere'],
  ['empty', ''], ['null', null], ['a number', 42],
]

describe('r2-temp-credentials identity: buckets, non-secret label, exact actions, bounded lifetime', () => {
  it.each(['privateBucket', 'publicBucket', 'principal', 'allowedActions', 'ttlSeconds'])('a missing %s is refused', k => {
    refusedAt(dataset(REST_SOURCE, without(TEMP_STORAGE, k)), 'storage')
  })
  it.each(['accessKeyId', 'secretAccessKey', 'sessionToken', 'accountId', 'parentTokenId'])('a credential field (%s) is refused', k => {
    refusedAt(dataset(REST_SOURCE, { ...TEMP_STORAGE, [k]: 'x' }), 'storage')
  })
  it.each(SECRET_LIKE)('principal as %s is refused (and never echoed)', (_l, principal) => {
    const errs = refusedAt(dataset(REST_SOURCE, { ...TEMP_STORAGE, principal }), 'storage.principal')
    if (typeof principal === 'string' && principal.length > 3) expect(errs.join('\n')).not.toContain(principal)
  })
  it('principal labels accept plain names', () => {
    for (const ok of ['rd-inventory-r2-reader', 'inventory-extractor-client', 'inventory-extractor-test-client', 'r2-reader-2026']) expect(isPrincipalLabel(ok), ok).toBe(true)
  })
  it.each([
    ['GetObject added', ['HeadObject', 'ListObjectsV2', 'GetObject']], ['PutObject instead of HEAD', ['PutObject', 'ListObjectsV2']],
    ['DeleteObject', ['HeadObject', 'DeleteObject']], ['HEAD only', ['HeadObject']], ['a duplicate', ['HeadObject', 'HeadObject']],
    ['a wildcard', ['*']], ['wrong case', ['headobject', 'listobjectsv2']], ['not an array', 'HeadObject,ListObjectsV2'], ['empty', []],
  ])('allowedActions with %s is refused', (_l, allowedActions) => {
    refusedAt(dataset(REST_SOURCE, { ...TEMP_STORAGE, allowedActions }), 'storage.allowedActions')
  })
  it('allowedActions order does not matter', () => {
    expect(errorsOf(dataset(REST_SOURCE, { ...TEMP_STORAGE, allowedActions: ['ListObjectsV2', 'HeadObject'] }))).toEqual([])
  })
  it.each([[59], [3601], [0], [-60], [900.5], ['900'], [null]])('ttlSeconds %s is refused', ttlSeconds => {
    refusedAt(dataset(REST_SOURCE, { ...TEMP_STORAGE, ttlSeconds }), 'storage.ttlSeconds')
  })
  it('ttlSeconds at both bounds is accepted', () => {
    for (const ttlSeconds of [60, 3600]) expect(errorsOf(dataset(REST_SOURCE, { ...TEMP_STORAGE, ttlSeconds }))).toEqual([])
  })
  it('identical private and public buckets are refused', () => {
    refusedAt(dataset(REST_SOURCE, { ...TEMP_STORAGE, publicBucket: TEMP_STORAGE.privateBucket }), 'storage')
  })
})

describe('metadata-worker identity: buckets, non-secret label, exact operations', () => {
  it.each(['privateBucket', 'publicBucket', 'principal', 'operations'])('a missing %s is refused', k => {
    refusedAt(dataset(REST_SOURCE, without(WORKER_STORAGE, k)), 'storage')
  })
  it.each(['serviceTokenSecret', 'clientSecret', 'jwks', 'accessJwt', 'accountId'])('a credential field (%s) is refused', k => {
    refusedAt(dataset(REST_SOURCE, { ...WORKER_STORAGE, [k]: 'x' }), 'storage')
  })
  it.each(SECRET_LIKE)('principal as %s is refused', (_l, principal) => {
    refusedAt(dataset(REST_SOURCE, { ...WORKER_STORAGE, principal }), 'storage.principal')
  })
  it.each([['get added', ['head', 'identity', 'list', 'get']], ['no identity', ['head', 'list']], ['a duplicate', ['head', 'head', 'list']], ['a wildcard', ['*']], ['not an array', 'head,list']])(
    'operations with %s is refused', (_l, operations) => { refusedAt(dataset(REST_SOURCE, { ...WORKER_STORAGE, operations }), 'storage.operations') })
  it('a fake storage block may not carry production identity fields', () => {
    refusedAt(dataset(FAKE_SOURCE, { ...FAKE_STORAGE, principal: 'rd-inventory-r2-reader' }), 'storage')
  })
})

// ─── no mixing ──────────────────────────────────────────────────────────────
describe('fake and production kinds never mix', () => {
  it.each([
    ['fake source + r2-temp-credentials', FAKE_SOURCE, TEMP_STORAGE], ['fake source + metadata-worker', FAKE_SOURCE, WORKER_STORAGE],
    ['firestore-rest + fake storage', REST_SOURCE, FAKE_STORAGE],
  ])('%s is refused', (_l, source, storage) => {
    refusedAt(dataset(source, storage), 'storage.kind')
  })
  it('identityPairingError: null storage pairs with either family', () => {
    for (const s of SOURCE_KINDS) expect(identityPairingError(s, null)).toBeNull()
    expect(identityPairingError('fake', 'fake')).toBeNull()
    expect(identityPairingError('firestore-rest', 'metadata-worker')).toBeNull()
    expect(identityPairingError('fake', 'metadata-worker')).toMatch(/must match the source/)
  })
  it('the standalone identity checks agree with the validator', () => {
    expect(sourceIdentityErrors(REST_SOURCE)).toEqual([])
    expect(storageIdentityErrors(WORKER_STORAGE)).toEqual([])
    expect(sourceIdentityErrors({ ...REST_SOURCE, principal: 'x@y.z' })).not.toEqual([])
  })
})

// ─── extractors ─────────────────────────────────────────────────────────────
const SIM_CFG = { projectId: PROJECT, databaseId: '(default)', approvedPrincipal: PRINCIPAL }
const SIM_EVIDENCE = {
  // P2.3 WP-2 — Cloud Shell impersonation (impersonated-adc is retired)
  credentialSource: 'cloud-shell-impersonation' as const, impersonationTarget: PRINCIPAL, delegates: [],
  tokenInfo: { email: PRINCIPAL }, tokenExpiresInSeconds: 3000, effectiveProjectId: PROJECT, effectiveDatabaseId: '(default)',
  grantedPermissions: ['datastore.entities.get', 'datastore.entities.list'],
}
const simSource = (collections = mainWorld().collections) => simulateContractVerifiedSource(SIM_CFG, SIM_EVIDENCE, { METADATA_SERVER_DETECTION: 'none' }, createFakeFirestoreSource(collections))
/** A production-kind identity in front of a fake inner source; records whether any read happened. */
function identitySource(identity: any): { src: FirestoreMetadataSource; reads: () => number } {
  const inner = createFakeFirestoreSource(mainWorld().collections)
  let n = 0
  return {
    src: { identity: () => identity, getDocument: (...a: any[]) => { n++; return (inner.getDocument as any)(...a) }, queryPage: (...a: any[]) => { n++; return (inner.queryPage as any)(...a) } },
    reads: () => n,
  }
}
const restDataset = async (limits: Record<string, number> = {}) =>
  extractFirestoreMetadata({ source: simSource(), start: { projectId: PROJECT, environment: 'rehearsal', limits }, pseudonymKey: KEY })

describe('Firestore extractor records the source identity', () => {
  it('a fake source still produces a fake source block (fixtures unchanged)', async () => {
    const d = await extractFirestoreMetadata({ source: createFakeFirestoreSource(mainWorld().collections), start: { projectId: 'demo-rdinv-test', environment: 'emulator' } })
    expect(d.source).toEqual({ kind: 'fake', projectId: 'demo-rdinv-test', environment: 'emulator' })
    expect(validateDataset(JSON.parse(JSON.stringify(d))).ok).toBe(true)
  })
  it('a verified impersonated service account produces a firestore-rest block with its pinned identity', async () => {
    const d = await restDataset()
    expect(d.source).toEqual({ kind: 'firestore-rest', projectId: PROJECT, environment: 'rehearsal', databaseId: '(default)', principal: PRINCIPAL })
    expect(validateDataset(JSON.parse(JSON.stringify(d))).ok).toBe(true)
  })
  it.each([
    ['another service account', { principal: `firebase-adminsdk-x@${PROJECT}.iam.gserviceaccount.com` }],
    ['a person', { principal: 'someone@example.com' }],
    ['a malformed database', { databaseId: 'Default DB' }],
  ])('an identity with %s is refused BEFORE any read', async (_l, over) => {
    const { src, reads } = identitySource({ kind: 'impersonated-service-account', verified: true, principal: PRINCIPAL, projectId: PROJECT, databaseId: '(default)', ...over })
    await expect(extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'rehearsal' }, pseudonymKey: KEY })).rejects.toThrow(/not a valid production identity/)
    expect(reads()).toBe(0)
  })
  it('a production identity with the PUBLIC fake-source test key is refused BEFORE any read', async () => {
    const { src, reads } = identitySource({ kind: 'impersonated-service-account', verified: true, principal: PRINCIPAL, projectId: PROJECT, databaseId: '(default)' })
    await expect(extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'rehearsal' }, pseudonymKey: FAKE_SOURCE_TEST_PSEUDONYM_KEY })).rejects.toThrow(/public fake-source test key/)
    expect(reads()).toBe(0)
  })
  it('a resume must read as the SAME identity the dataset records', async () => {
    const p1 = await restDataset({ maxGalleriesPerRun: 2 })
    expect(p1.extraction.firestore.state).toBe('in_progress')
    const resumeWith = (identity: any) => extractFirestoreMetadata({ source: identitySource(identity).src, resume: sealDataset(JSON.parse(JSON.stringify(p1))), integrityKey: TEST_INTEGRITY_KEY, pseudonymKey: KEY })
    await expect(resumeWith({ kind: 'impersonated-service-account', verified: true, principal: PRINCIPAL, projectId: PROJECT, databaseId: 'other-db' })).rejects.toThrow(/source identity differs/)
    await expect(resumeWith({ kind: 'fake', verified: true, principal: null, projectId: null, testPseudonymKey: KEY })).rejects.toThrow(/source identity differs/)
    const ok = await resumeWith({ kind: 'impersonated-service-account', verified: true, principal: PRINCIPAL, projectId: PROJECT, databaseId: '(default)' })
    expect(ok.extraction.firestore.runs).toBe(2)
  })
})

describe('R2 extractor records the storage identity and refuses mixing', () => {
  const tempIdentity = (over: Record<string, unknown> = {}) => ({ kind: 'temporary-credentials', verified: true, privateBucket: 'emu-private-assets', publicBucket: 'emu-public-assets', principal: 'rd-inventory-r2-reader', allowedActions: ['ListObjectsV2', 'HeadObject'], ttlSeconds: 900, ...over })
  const withIdentity = (identity: any, onCall?: (...a: any[]) => void): R2MetadataSource => {
    const inner = createFakeR2MetadataSource(mainWorld().r2, onCall ? { onCall } : {})
    return { bucketIdentity: () => identity, list: inner.list, head: inner.head }
  }
  it('a temporary-credential identity over a firestore-rest dataset is recorded exactly (sorted scope, no credential)', async () => {
    const out = await extractR2Metadata({ source: withIdentity(tempIdentity()), dataset: sealDataset(await restDataset()), integrityKey: TEST_INTEGRITY_KEY })
    expect(out.storage).toEqual({ kind: 'r2-temp-credentials', privateBucket: 'emu-private-assets', publicBucket: 'emu-public-assets', principal: 'rd-inventory-r2-reader', allowedActions: ['HeadObject', 'ListObjectsV2'], ttlSeconds: 900 })
    expect(validateDataset(JSON.parse(JSON.stringify(out))).ok).toBe(true)
  })
  it.each([
    ['GetObject in the actions', { allowedActions: ['HeadObject', 'ListObjectsV2', 'GetObject'] }, /allowedActions/],
    ['a lifetime over an hour', { ttlSeconds: 7200 }, /ttlSeconds/],
    ['an access-key id as the principal', { principal: 'f2a1b3c4d5e6f708192a3b4c5d6e7f80' }, /principal/],
    ['no principal', { principal: null }, /principal/],
  ])('an identity with %s is refused BEFORE any LIST or HEAD', async (_l, over, re) => {
    const onCall = vi.fn()
    await expect(extractR2Metadata({ source: withIdentity(tempIdentity(over), onCall), dataset: sealDataset(await restDataset()), integrityKey: TEST_INTEGRITY_KEY })).rejects.toThrow(re)
    expect(onCall).not.toHaveBeenCalled()
  })
  it('a production R2 identity over a FAKE-source dataset is refused BEFORE any call', async () => {
    const onCall = vi.fn()
    const fakeDataset = await extractFirestoreMetadata({ source: createFakeFirestoreSource(mainWorld().collections), start: { projectId: 'demo-rdinv-test', environment: 'emulator' } })
    await expect(extractR2Metadata({ source: withIdentity(tempIdentity(), onCall), dataset: sealDataset(fakeDataset), integrityKey: TEST_INTEGRITY_KEY })).rejects.toThrow(/must match the source/)
    expect(onCall).not.toHaveBeenCalled()
  })
  it('a FAKE R2 source over a firestore-rest dataset is refused BEFORE any call', async () => {
    const onCall = vi.fn()
    await expect(extractR2Metadata({ source: createFakeR2MetadataSource(mainWorld().r2, { onCall }), dataset: sealDataset(await restDataset()), integrityKey: TEST_INTEGRITY_KEY })).rejects.toThrow(/must match the source/)
    expect(onCall).not.toHaveBeenCalled()
  })
})
