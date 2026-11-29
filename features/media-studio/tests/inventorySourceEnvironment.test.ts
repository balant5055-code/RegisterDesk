// P2.3 Phase A · A2 correction — `source.environment` is an explicit allow-list that must agree with the
// source project. fake: emulator | test (demo- project only). firestore-rest: production (ONLY the production
// project, and the production project ONLY as production) | rehearsal | simulation. Labels are compared
// exactly; a project name never makes a dataset production on its own. Offline: fakes only.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  DATASET_KIND, DEFAULT_EXTRACTION_LIMITS, FAKE_SOURCE_ENVIRONMENTS, FIRESTORE_REST_ENVIRONMENTS, PRODUCTION_PROJECT_ID,
  computeTotals, inventoryPrincipalFor, sourceIdentityErrors, validateDataset,
} from '@/features/media-studio/inventory/extraction/datasetSchema'
import { extractFirestoreMetadata, type FirestoreMetadataSource } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { createFakeFirestoreSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY, pseudonymKeyId } from '@/features/media-studio/inventory/extraction/pseudonym'
import { mainWorld } from './helpers/extractionWorld'
import { TEST_INTEGRITY_KEY, sealDataset } from './helpers/integrityTestKey'

/* eslint-disable @typescript-eslint/no-explicit-any */
const REHEARSAL_PROJECT = 'registerdesk-sim1'
const PROD = PRODUCTION_PROJECT_ID
const KEY = new Uint8Array(Buffer.from('a2-environment-test-pseudonym-key-0123456789ab'))
const KEY_ID = pseudonymKeyId(KEY)
const FAKE_KEY_ID = pseudonymKeyId(FAKE_SOURCE_TEST_PSEUDONYM_KEY)

const fakeSource = (environment: unknown, projectId = 'demo-rdinv-test') => ({ kind: 'fake', projectId, environment })
const restSource = (environment: unknown, projectId = REHEARSAL_PROJECT) =>
  ({ kind: 'firestore-rest', projectId, environment, databaseId: '(default)', principal: inventoryPrincipalFor(projectId) })
const TEMP_STORAGE = { kind: 'r2-temp-credentials', privateBucket: 'registerdesk-assets', publicBucket: 'registerdesk-public', principal: 'rd-inventory-r2-reader', allowedActions: ['HeadObject', 'ListObjectsV2'], ttlSeconds: 900 }
const WORKER_STORAGE = { kind: 'metadata-worker', privateBucket: 'registerdesk-assets', publicBucket: 'registerdesk-public', principal: 'inventory-extractor-client', operations: ['head', 'identity', 'list'] }

function dataset(source: any, storage: any = null): any {
  const d: any = {
    kind: DATASET_KIND, schemaVersion: 2, datasetId: 'ds_abcdef_0123abcd', source,
    pseudonymization: { organizerUid: 'hmac-sha256-96', keyId: source.kind === 'fake' ? FAKE_KEY_ID : KEY_ID }, storage,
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

// ─── the allow-list ─────────────────────────────────────────────────────────
describe('the environment allow-list', () => {
  it('is explicit and exact per source kind', () => {
    expect([...FAKE_SOURCE_ENVIRONMENTS]).toEqual(['emulator', 'test'])
    expect([...FIRESTORE_REST_ENVIRONMENTS]).toEqual(['production', 'rehearsal', 'simulation'])
  })
  it('the pinned production project is the repository .firebaserc "production" alias', () => {
    const rc = JSON.parse(readFileSync(fileURLToPath(new URL('../../../.firebaserc', import.meta.url)), 'utf8'))
    expect(PROD).toBe(rc.projects.production)
  })
})

// ─── production ─────────────────────────────────────────────────────────────
describe('production: requires the explicit label AND the production project', () => {
  it.each([['no storage yet', null], ['r2-temp-credentials', TEMP_STORAGE], ['metadata-worker', WORKER_STORAGE]])(
    'valid: production project labelled production (%s)', (_l, storage) => {
      expect(errorsOf(dataset(restSource('production', PROD), storage))).toEqual([])
    })
  it.each(['registerdesk-sim1', 'registerdesk-staging', 'registerdesk-c91a4', 'acme-prod'])(
    'production label on a non-production project (%s) is refused — a label alone does not make a dataset production', projectId => {
      refusedAt(dataset(restSource('production', projectId)), 'source.environment')
    })
  it.each(['rehearsal', 'simulation'])('the production project labelled %s is refused — it must SAY production', environment => {
    refusedAt(dataset(restSource(environment, PROD)), 'source.environment')
  })
  it('the production project with a fake source is refused (any label)', () => {
    for (const env of [...FAKE_SOURCE_ENVIRONMENTS, 'production']) refusedAt(dataset(fakeSource(env, PROD)), env === 'production' ? 'source.environment' : 'source.projectId')
  })
})

// ─── non-production rehearsal ───────────────────────────────────────────────
describe('non-production rehearsal and simulation keep their own label', () => {
  it.each([['rehearsal', TEMP_STORAGE], ['rehearsal', WORKER_STORAGE], ['simulation', null], ['simulation', TEMP_STORAGE]])(
    'valid: a non-production project labelled %s', (environment, storage) => {
      expect(errorsOf(dataset(restSource(environment), storage))).toEqual([])
    })
  it.each(['emulator', 'test'])('a firestore-rest source cannot use the fake-only label %s', environment => {
    refusedAt(dataset(restSource(environment)), 'source.environment')
  })
})

// ─── unknown and ambiguous labels ───────────────────────────────────────────
describe('unknown or ambiguous labels are refused', () => {
  const AMBIGUOUS: [string, unknown][] = [
    ['prod', 'prod'], ['Production', 'Production'], ['PRODUCTION', 'PRODUCTION'], ['staging', 'staging'], ['preview', 'preview'],
    ['dev', 'dev'], ['development', 'development'], ['live', 'live'], ['prod-rehearsal', 'prod-rehearsal'], ['production_like', 'production_like'],
    ['leading space', ' production'], ['trailing space', 'production '], ['empty', ''], ['null', null], ['a number', 1], ['an array', ['production']],
  ]
  it.each(AMBIGUOUS)('firestore-rest: %s', (_l, environment) => {
    refusedAt(dataset(restSource(environment)), 'source.environment')
    refusedAt(dataset(restSource(environment, PROD)), 'source.environment')
  })
  it.each([...AMBIGUOUS, ['production', 'production'], ['rehearsal', 'rehearsal'], ['simulation', 'simulation'], ['Emulator', 'Emulator']] as [string, unknown][])(
    'fake: %s', (_l, environment) => { refusedAt(dataset(fakeSource(environment)), 'source.environment') })
  it('a refused label is never echoed in the errors', () => {
    const errs = refusedAt(dataset(restSource('staging-zq7kx-marker')), 'source.environment')
    expect(errs.join('\n')).not.toContain('zq7kx')
  })
})

// ─── fake compatibility and consistency ─────────────────────────────────────
describe('fake sources: unchanged labels, demo- project only', () => {
  it.each([['emulator', 'demo-rdinv-test'], ['test', 'demo-rdinv-test'], ['emulator', 'demo-other']])('valid: %s on %s', (environment, projectId) => {
    expect(errorsOf(dataset(fakeSource(environment, projectId)))).toEqual([])
  })
  it.each(['registerdesk-sim1', 'registerdesk-staging'])('a fake source naming a non-demo project (%s) is refused', projectId => {
    refusedAt(dataset(fakeSource('emulator', projectId)), 'source.projectId')
  })
  it('the environment option skips only the environment checks (identity fields are still checked)', () => {
    expect(sourceIdentityErrors(restSource('anything'), { environment: false })).toEqual([])
    expect(sourceIdentityErrors({ ...restSource('anything'), principal: 'x@y.z' }, { environment: false }).some(e => e.startsWith('source.principal:'))).toBe(true)
    expect(sourceIdentityErrors(restSource('anything')).some(e => e.startsWith('source.environment:'))).toBe(true)
  })
})

// ─── extractor ──────────────────────────────────────────────────────────────
function counted(identity: any): { src: FirestoreMetadataSource; reads: () => number } {
  const inner = createFakeFirestoreSource(mainWorld().collections)
  let n = 0
  return {
    src: { identity: () => identity, getDocument: (...a: any[]) => { n++; return (inner.getDocument as any)(...a) }, queryPage: (...a: any[]) => { n++; return (inner.queryPage as any)(...a) } },
    reads: () => n,
  }
}
const restIdentity = (projectId: string) => ({ kind: 'impersonated-service-account', verified: true, principal: inventoryPrincipalFor(projectId), projectId, databaseId: '(default)' })
const fakeIdentity = () => ({ kind: 'fake', verified: true, principal: null, projectId: null, testPseudonymKey: FAKE_SOURCE_TEST_PSEUDONYM_KEY })

describe('the extractor checks the environment BEFORE any read', () => {
  it.each([
    ['production on a non-production project', REHEARSAL_PROJECT, 'production'],
    ['the production project as rehearsal', PROD, 'rehearsal'],
    ['the production project as simulation', PROD, 'simulation'],
    ['an ambiguous label', REHEARSAL_PROJECT, 'staging'],
    ['a fake-only label', REHEARSAL_PROJECT, 'emulator'],
  ])('firestore-rest refuses %s', async (_l, projectId, environment) => {
    const { src, reads } = counted(restIdentity(projectId))
    await expect(extractFirestoreMetadata({ source: src, start: { projectId, environment }, pseudonymKey: KEY })).rejects.toThrow(/not a valid production identity — source\.environment/)
    expect(reads()).toBe(0)
  })
  it.each([['production', PROD], ['rehearsal', REHEARSAL_PROJECT], ['simulation', REHEARSAL_PROJECT]])('firestore-rest records %s', async (environment, projectId) => {
    const d = await extractFirestoreMetadata({ source: counted(restIdentity(projectId)).src, start: { projectId, environment }, pseudonymKey: KEY })
    expect(d.source).toMatchObject({ kind: 'firestore-rest', projectId, environment })
    expect(validateDataset(JSON.parse(JSON.stringify(d))).ok).toBe(true)
  })
  it.each([
    ['a production label', 'demo-rdinv-test', 'production', /source\.environment/],
    ['a rehearsal label', 'demo-rdinv-test', 'rehearsal', /source\.environment/],
    ['a non-demo project', 'registerdesk-sim1', 'emulator', /source\.projectId/],
    ['the production project', PROD, 'test', /source\.projectId/],
  ])('fake refuses %s', async (_l, projectId, environment, why) => {
    const { src, reads } = counted(fakeIdentity())
    await expect(extractFirestoreMetadata({ source: src, start: { projectId, environment } })).rejects.toThrow(why)
    expect(reads()).toBe(0)
  })
  it.each(['emulator', 'test'])('fake still records %s (fixtures unchanged)', async environment => {
    const d = await extractFirestoreMetadata({ source: createFakeFirestoreSource(mainWorld().collections), start: { projectId: 'demo-rdinv-test', environment } })
    expect(d.source).toEqual({ kind: 'fake', projectId: 'demo-rdinv-test', environment })
  })
  it('a resume keeps the recorded label; a relabelled dataset is refused BEFORE any read', async () => {
    const p1 = await extractFirestoreMetadata({ source: counted(restIdentity(REHEARSAL_PROJECT)).src, start: { projectId: REHEARSAL_PROJECT, environment: 'rehearsal', limits: { maxGalleriesPerRun: 2 } }, pseudonymKey: KEY })
    expect(p1.extraction.firestore.state).toBe('in_progress')
    const ok = await extractFirestoreMetadata({ source: counted(restIdentity(REHEARSAL_PROJECT)).src, resume: sealDataset(JSON.parse(JSON.stringify(p1))), integrityKey: TEST_INTEGRITY_KEY, pseudonymKey: KEY })
    expect(ok.source.environment).toBe('rehearsal')
    for (const environment of ['production', 'staging']) {
      const tampered = JSON.parse(JSON.stringify(p1)); tampered.source.environment = environment
      const { src, reads } = counted(restIdentity(REHEARSAL_PROJECT))
      await expect(extractFirestoreMetadata({ source: src, resume: sealDataset(tampered), integrityKey: TEST_INTEGRITY_KEY, pseudonymKey: KEY })).rejects.toThrow(/cannot resume: the dataset is invalid — source\.environment/)
      expect(reads()).toBe(0)
    }
  })
})
