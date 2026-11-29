// P2.3 Phase A · A1 — dataset validator hardening and no silent nulling.
//   • errors[].stage / incomplete[].stage are an explicit enum; incomplete[].resumable is a boolean;
//   • every rendition and public-copy path is a safe, approved photo key for ITS rendition, under the
//     asset's OWN eventSlug;
//   • findings / errors / incomplete / per-settings override entries are bounded BEFORE examination;
//     the dataset byte size is checked BEFORE JSON parsing;
//   • the extractor never silently drops a public-copy value: each one yields a finding.
// Offline: in-memory fakes only.

import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  DATASET_BOUNDS, DATASET_KIND, DATASET_STAGES, DEFAULT_EXTRACTION_LIMITS, checkDatasetByteLength, checkPhotoKey, computeTotals,
  parseDatasetJson, validateDataset,
} from '@/features/media-studio/inventory/extraction/datasetSchema'
import { extractFirestoreMetadata } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { extractR2Metadata } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { createFakeFirestoreSource, createFakeR2MetadataSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { mainWorld } from './helpers/extractionWorld'
import { TEST_INTEGRITY_KEY, sealDataset } from './helpers/integrityTestKey'

/* eslint-disable @typescript-eslint/no-explicit-any */
const SLUG = 'race-a-Ab12'
const OTHER_SLUG = 'race-b-Ab12'
const PSEUDO = `o_${'a'.repeat(24)}`
const UUID = (n: number) => `${String(n).padStart(8, '0')}-c4c4-4c4c-8c4c-4c4c4c4c4c4c`
const key = (rn: string, n: number, slug = SLUG, ext = 'jpg') => `events/${slug}/photos/${rn}/${UUID(n)}.${ext}`

/** A minimal, fully valid v2 dataset (one gallery, one event, one ready asset with one confirmed copy). */
function base(): any {
  const d: any = {
    kind: DATASET_KIND, schemaVersion: 2, datasetId: 'ds_abcdef_0123abcd',
    source: { kind: 'fake', projectId: 'demo-rdinv-test', environment: 'test' },
    pseudonymization: { organizerUid: 'hmac-sha256-96', keyId: '0123456789abcdef' },
    storage: null, extractedAt: '2026-11-19T00:00:00.000Z', updatedAt: '2026-11-19T00:00:00.000Z',
    scope: { kind: 'all' }, limits: { ...DEFAULT_EXTRACTION_LIMITS },
    extraction: { firestore: { state: 'exhausted', nextGalleryCursor: null, runs: 1, pagesRead: 1 }, r2: { state: 'not_started', prefixesListed: 0, objectsHeaded: 0 } },
    records: {
      galleries: [{ id: 'g01', galleryId: 'g01', organizerUid: PSEUDO, eventId: 'evA', eventSlug: SLUG }],
      events: [{ id: SLUG, uid: PSEUDO, draftId: 'evA', lifecycleStatus: 'published', status: null, moderationStatus: null }],
      businessConfiguration: { present: true, mediaStudio: { publicGalleryEnabled: true } },
      mediaSettings: [{ id: PSEUDO, eventLimitOverrides: { evA: { publicGalleryEnabled: true } } }],
      mediaAssets: [{
        id: 'evA-a1', assetId: 'evA-a1', organizerUid: PSEUDO, eventId: 'evA', eventSlug: SLUG, status: 'ready', visibility: 'PUBLIC',
        renditions: {
          medium: { path: key('medium', 1), size: 400_000, mimeType: 'image/jpeg', etag: 'e-1-m' },
          thumbnail: { path: key('thumbnail', 2), size: 30_000, mimeType: 'image/jpeg', etag: 'e-1-t' },
        },
        publicCopies: { medium: { path: key('medium', 1), sourceEtag: 'e-1-m', confirmedAt: 1_700_000_000_000 }, thumbnail: null },
      }],
    },
    objects: { private: [], public: [] }, findings: [], errors: [], incomplete: [],
  }
  d.totals = computeTotals(d)
  return d
}
const errorsOf = (d: unknown) => { const r = validateDataset(d); return r.ok ? [] : r.errors }
const expectRefused = (d: unknown, path: string, what?: RegExp) => {
  const errs = errorsOf(d)
  expect(errs.some(e => e.startsWith(`${path}:`) && (!what || what.test(e))), `${path} in ${JSON.stringify(errs)}`).toBe(true)
}

describe('the baseline fixture', () => {
  it('is a valid dataset (sanity: every refusal below is caused by the one mutation)', () => {
    expect(errorsOf(base())).toEqual([])
  })
})

// ─── 1–2 · stages and resumable ─────────────────────────────────────────────
describe('errors[].stage and incomplete[].stage are an explicit enum', () => {
  it('the allowed stages are exactly firestore and r2', () => {
    expect([...DATASET_STAGES]).toEqual(['firestore', 'r2'])
  })
  it.each(DATASET_STAGES)('errors[].stage = %s is accepted', stage => {
    const d = base(); d.errors = [{ stage, where: 'events/race-a-Ab12', cause: 'HTTP_500' }]
    expect(errorsOf(d)).toEqual([])
  })
  it.each([['an unknown stage', 'gcs'], ['wrong case', 'Firestore'], ['a number', 42], ['null', null], ['an object', { x: 1 }], ['an array', ['r2']], ['empty', '']])(
    'errors[].stage as %s is refused', (_l, stage) => {
      const d = base(); d.errors = [{ stage, where: 'events/race-a-Ab12', cause: 'HTTP_500' }]
      expectRefused(d, 'errors[0].stage', /must be one of: firestore, r2/)
    })
  it.each([['an unknown stage', 'storage'], ['a number', 1], ['null', null], ['an object', {}]])('incomplete[].stage as %s is refused', (_l, stage) => {
    const d = base(); d.incomplete = [{ stage, reason: 'stopped by the operator', resumable: false }]
    expectRefused(d, 'incomplete[0].stage', /must be one of/)
  })
  it('an errors[].stage value that looks sensitive is refused by the enum, not echoed', () => {
    const d = base(); d.errors = [{ stage: 'canary.secret@example.com', where: 'x', cause: 'X' }]
    const errs = errorsOf(d)
    expect(errs.some(e => e.startsWith('errors[0].stage:'))).toBe(true)
    expect(errs.join('\n')).not.toContain('canary.secret')
  })
})

describe('incomplete[].resumable must be a boolean', () => {
  it.each([true, false])('resumable = %s is accepted (with a matching state)', resumable => {
    const d = base()
    d.incomplete = [{ stage: 'firestore', reason: 'stopped', resumable }]
    if (resumable) { d.extraction.firestore.state = 'in_progress'; d.extraction.firestore.nextGalleryCursor = 'g01' } else d.extraction.firestore.state = 'stopped'
    expect(errorsOf(d)).toEqual([])
  })
  it.each([['a string', 'false'], ['a number', 0], ['one', 1], ['null', null], ['an object', {}]])('resumable as %s is refused', (_l, resumable) => {
    const d = base(); d.incomplete = [{ stage: 'firestore', reason: 'stopped', resumable }]; d.extraction.firestore.state = 'stopped'
    expectRefused(d, 'incomplete[0].resumable', /must be a boolean/)
  })
})

// ─── 3–4 · photo-key boundaries ─────────────────────────────────────────────
const MALICIOUS: Array<[string, string]> = [
  ['traversal', `events/${SLUG}/photos/medium/../../../registrations/doc.pdf`],
  ['a dot segment', `events/${SLUG}/photos/medium/./${UUID(1)}.jpg`],
  ['an absolute key', `/events/${SLUG}/photos/medium/${UUID(1)}.jpg`],
  ['a backslash', `events\\${SLUG}\\photos\\medium\\${UUID(1)}.jpg`],
  ['a double slash', `events/${SLUG}//photos/medium/${UUID(1)}.jpg`],
  ['a control character', `events/${SLUG}/photos/medium/${UUID(1)}\u0000.jpg`],
  ['an encoded traversal', `events/${SLUG}/photos/medium/%2e%2e/${UUID(1)}.jpg`],
  ['an original rendition', key('original', 1)],
  ['a non-uuid object id', `events/${SLUG}/photos/medium/IMG_1234.jpg`],
  ['a disallowed extension', key('medium', 1, SLUG, 'exe')],
  ['another storage area', `events/${SLUG}/certificates/${UUID(1)}.pdf`],
  ['branding', `events/${SLUG}/branding/logo.png`],
  ['a registration document', `registrations/${SLUG}/doc.pdf`],
  ['an extra nesting level', `events/${SLUG}/photos/medium/x/${UUID(1)}.jpg`],
  ['a URL', `https://evil.example.com/${key('medium', 1)}`],
  ['an empty key', ''],
  ['an over-long key', `events/${SLUG}/photos/medium/${'a'.repeat(1100)}.jpg`],
]

describe('checkPhotoKey (shared by the validator and the extractor)', () => {
  it('accepts the exact approved key for the rendition and the asset slug', () => {
    expect(checkPhotoKey(key('medium', 1), 'medium', SLUG)).toBeNull()
    expect(checkPhotoKey(key('thumbnail', 1, SLUG, 'webp'), 'thumbnail', SLUG)).toBeNull()
  })
  it.each(MALICIOUS)('refuses %s', (_l, path) => {
    expect(checkPhotoKey(path, 'medium', SLUG)).not.toBeNull()
  })
  it('names the problem with a code only', () => {
    expect(checkPhotoKey(`events/${SLUG}/photos/medium/../x.jpg`, 'medium', SLUG)).toBe('unsafe-key')
    expect(checkPhotoKey(key('original', 1), 'medium', SLUG)).toBe('not-an-approved-photo-key')
    expect(checkPhotoKey(key('thumbnail', 1), 'medium', SLUG)).toBe('rendition-mismatch')
    expect(checkPhotoKey(key('medium', 1, OTHER_SLUG), 'medium', SLUG)).toBe('event-slug-mismatch')
    expect(checkPhotoKey(key('medium', 1), 'medium', null)).toBe('event-slug-mismatch')
  })
})

describe('every rendition path must be events/{eventSlug}/photos/{rendition}/… of ITS asset', () => {
  const P = 'records.mediaAssets[0].renditions.medium.path'
  it.each(MALICIOUS)('refuses %s', (_l, path) => {
    const d = base(); d.records.mediaAssets[0].renditions.medium.path = path
    expectRefused(d, P)
  })
  it('refuses a path under another event slug', () => {
    const d = base(); d.records.mediaAssets[0].renditions.medium.path = key('medium', 1, OTHER_SLUG)
    expectRefused(d, P, /eventSlug/)
  })
  it('refuses a slug that differs only by case', () => {
    const d = base(); d.records.mediaAssets[0].renditions.medium.path = key('medium', 1, SLUG.toLowerCase())
    expectRefused(d, P, /eventSlug/)
  })
  it('refuses a path when the asset has no eventSlug to match', () => {
    const d = base(); d.records.mediaAssets[0].eventSlug = null
    expectRefused(d, P, /eventSlug/)
  })
  it('refuses a thumbnail key stored as the medium rendition', () => {
    const d = base(); d.records.mediaAssets[0].renditions.medium.path = key('thumbnail', 1)
    expectRefused(d, P, /different rendition/)
  })
  it.each([['a number', 7], ['an object', { p: 1 }], ['an array', [key('medium', 1)]]])('refuses a path of type %s', (_l, path) => {
    const d = base(); d.records.mediaAssets[0].renditions.medium.path = path
    expectRefused(d, P, /must be a string/)
  })
  it('still accepts a null path (a declared missing value)', () => {
    const d = base(); d.records.mediaAssets[0].renditions.medium.path = null
    expect(errorsOf(d)).toEqual([])
  })
})

describe('every publicCopies.*.path must be a safe, approved photo key (same boundary)', () => {
  const P = 'records.mediaAssets[0].publicCopies.medium.path'
  it.each(MALICIOUS)('refuses %s', (_l, path) => {
    const d = base(); d.records.mediaAssets[0].publicCopies.medium.path = path
    expectRefused(d, P)
  })
  it('refuses a copy of a different rendition or event', () => {
    for (const path of [key('thumbnail', 1), key('medium', 1, OTHER_SLUG)]) {
      const d = base(); d.records.mediaAssets[0].publicCopies.medium.path = path
      expectRefused(d, P)
    }
  })
  it.each([['a number', 7], ['a boolean', true], ['an object', {}]])('refuses a path of type %s', (_l, path) => {
    const d = base(); d.records.mediaAssets[0].publicCopies.medium.path = path
    expectRefused(d, P, /must be a string/)
  })
})

// ─── 5 · bounds ─────────────────────────────────────────────────────────────
describe('upper bounds are enforced before entries are examined', () => {
  const finding = { code: 'UNKNOWN_SOURCE_FIELD', collection: 'mediaGalleries', id: 'g01', field: 'x' }
  it('the bounds are explicit constants', () => {
    expect(DATASET_BOUNDS).toEqual({ maxDatasetBytes: 268_435_456, maxFindings: 250_000, maxErrors: 10_000, maxIncomplete: 10_000, maxOverrideEntries: 5_000 })
    expect(Object.isFrozen(DATASET_BOUNDS)).toBe(true)
  })
  it.each([
    ['findings', DATASET_BOUNDS.maxFindings, finding],
    ['errors', DATASET_BOUNDS.maxErrors, { stage: 'firestore', where: 'events/x', cause: 'X' }],
    ['incomplete', DATASET_BOUNDS.maxIncomplete, { stage: 'firestore', reason: 'stopped', resumable: false }],
  ] as Array<[string, number, unknown]>)('%s: one entry over the bound is refused without examining entries', (name, max, entry) => {
    const d = base(); d[name] = new Array(max + 1).fill(entry)
    const errs = errorsOf(d)
    expect(errs).toContain(`${name}: exceeds the maximum of ${max} entries`)
    expect(errs.some(e => e.startsWith(`${name}[`))).toBe(false)                      // no per-entry work happened
  })
  it('errors and incomplete at exactly the bound pass the bound check', () => {
    const d = base(); d.errors = new Array(DATASET_BOUNDS.maxErrors).fill({ stage: 'r2', where: 'events/x', cause: 'X' })
    expect(errorsOf(d).some(e => e.includes('exceeds the maximum'))).toBe(false)
  })
  it.each([['findings', 'not a list'], ['errors', { 0: 'x' }], ['incomplete', null]])('%s that is not an array is refused', (name, value) => {
    const d = base(); d[name] = value
    expectRefused(d, name, /must be an array/)
  })
  it('per-settings override entries over the bound are refused; at the bound they pass', () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`ev${i}`, { publicGalleryEnabled: true }]))
    const over = base(); over.records.mediaSettings[0].eventLimitOverrides = many(DATASET_BOUNDS.maxOverrideEntries + 1)
    expect(errorsOf(over)).toContain(`records.mediaSettings[0].eventLimitOverrides: exceeds the maximum of ${DATASET_BOUNDS.maxOverrideEntries} entries`)
    const at = base(); at.records.mediaSettings[0].eventLimitOverrides = many(DATASET_BOUNDS.maxOverrideEntries)
    expect(errorsOf(at)).toEqual([])
  })
})

describe('dataset byte size is checked before JSON parsing', () => {
  afterEach(() => vi.restoreAllMocks())
  it('checkDatasetByteLength: within / over / invalid counts', () => {
    expect(checkDatasetByteLength(DATASET_BOUNDS.maxDatasetBytes)).toBeNull()
    expect(checkDatasetByteLength(DATASET_BOUNDS.maxDatasetBytes + 1)).toMatch(/larger than the maximum/)
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(checkDatasetByteLength(bad)).toMatch(/not a valid byte count/)
  })
  it('an oversized string is refused WITHOUT calling JSON.parse', () => {
    const spy = vi.spyOn(JSON, 'parse')
    const text = JSON.stringify(base())
    const r = parseDatasetJson(text, text.length - 1)
    expect(r).toEqual({ ok: false, errors: [`dataset: larger than the maximum of ${text.length - 1} bytes`] })
    expect(spy).not.toHaveBeenCalled()
  })
  it('an oversized byte buffer is refused WITHOUT decoding or parsing', () => {
    const spy = vi.spyOn(JSON, 'parse')
    const bytes = new TextEncoder().encode(JSON.stringify(base()))
    expect(parseDatasetJson(bytes, bytes.byteLength - 1).ok).toBe(false)
    expect(spy).not.toHaveBeenCalled()
  })
  it('size is measured in UTF-8 bytes, not characters', () => {
    const text = `"${'é'.repeat(10)}"`                                                  // 12 characters, 22 bytes
    expect(parseDatasetJson(text, 21)).toMatchObject({ ok: false, errors: ['dataset: larger than the maximum of 21 bytes'] })
    expect(parseDatasetJson(text, 22)).toMatchObject({ ok: false, errors: ['dataset: must be a JSON object'] })   // parsed, then validated
  })
  it('a valid dataset within the bound parses and validates (string and bytes)', () => {
    const text = JSON.stringify(base())
    expect(parseDatasetJson(text).ok).toBe(true)
    expect(parseDatasetJson(new TextEncoder().encode(text)).ok).toBe(true)
  })
  it('malformed JSON and invalid UTF-8 are refused without echoing content', () => {
    expect(parseDatasetJson('{"kind": canary-secret')).toEqual({ ok: false, errors: ['dataset: not valid UTF-8 JSON'] })
    expect(parseDatasetJson(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]))).toEqual({ ok: false, errors: ['dataset: not valid UTF-8 JSON'] })
  })
})

// ─── 6 · the extractor never drops a public-copy value silently ─────────────
const PROJECT = 'demo-rdinv-test'
async function extractWith(mutate: (assets: Record<string, any>) => void) {
  const w = mainWorld()
  mutate(w.collections.mediaAssets as Record<string, any>)
  const d = await extractFirestoreMetadata({ source: createFakeFirestoreSource(w.collections), start: { projectId: PROJECT, environment: 'emulator' } })
  return { d, w }
}
const findingsFor = (d: any, id: string) => d.findings.filter((f: any) => f.id === id).map((f: any) => `${f.code}:${f.field}`)

describe('projectCopy records a finding for every invalid or missing value', () => {
  // evA-a1 has confirmed public copies for both renditions in the main world
  it('a valid confirmation is copied unchanged and adds no finding (control)', async () => {
    const { d } = await extractWith(() => {})
    const a: any = d.records.mediaAssets.find((x: any) => x.id === 'evA-a1')
    expect(a.publicCopies.medium).toEqual({ path: expect.stringMatching(/^events\/race-a-Ab12\/photos\/medium\//), sourceEtag: 'e-evA-a1-medium', confirmedAt: 1_700_000_000_000 })
    expect(findingsFor(d, 'evA-a1').filter((f: string) => f.includes('publicCopies'))).toEqual([])
  })
  it.each([
    ['path: an original key', 'path', (c: any, r: any) => { c.path = r.original.path }],
    ['path: traversal', 'path', (c: any) => { c.path = 'events/race-a-Ab12/photos/medium/../../x.jpg' }],
    ['path: another event', 'path', (c: any) => { c.path = c.path.replace('race-a-Ab12', 'race-b-Ab12') }],
    ['path: wrong rendition', 'path', (c: any, r: any) => { c.path = r.thumbnail.path }],
    ['path: a number', 'path', (c: any) => { c.path = 42 }],
    ['path: a URL', 'path', (c: any) => { c.path = 'https://evil.example.com/x.jpg' }],
    ['sourceEtag: invalid characters', 'sourceEtag', (c: any) => { c.sourceEtag = 'bad etag with spaces' }],
    ['sourceEtag: an object', 'sourceEtag', (c: any) => { c.sourceEtag = { x: 1 } }],
    ['confirmedAt: a string', 'confirmedAt', (c: any) => { c.confirmedAt = 'yesterday' }],
    ['confirmedAt: negative', 'confirmedAt', (c: any) => { c.confirmedAt = -5 }],
  ] as Array<[string, string, (c: any, r: any) => void]>)('%s → INVALID_FIELD_VALUE, value not copied', async (_l, field, mutate) => {
    const { d } = await extractWith(assets => mutate(assets['evA-a1'].publicCopies.medium, assets['evA-a1'].renditions))
    const a: any = d.records.mediaAssets.find((x: any) => x.id === 'evA-a1')
    expect(a.publicCopies.medium[field]).toBeNull()
    expect(findingsFor(d, 'evA-a1')).toContain(`INVALID_FIELD_VALUE:publicCopies.medium.${field}`)
    expect(validateDataset(JSON.parse(JSON.stringify(d))).ok).toBe(true)              // the declared dataset is still valid
  })
  it.each(['path', 'sourceEtag', 'confirmedAt'])('a missing %s → MISSING_REQUIRED_FIELD (never silent)', async field => {
    const { d } = await extractWith(assets => { delete assets['evA-a1'].publicCopies.medium[field] })
    expect(findingsFor(d, 'evA-a1')).toContain(`MISSING_REQUIRED_FIELD:publicCopies.medium.${field}`)
  })
  it('a confirmation that is not an object → INVALID_FIELD_VALUE on the whole copy', async () => {
    const { d } = await extractWith(assets => { assets['evA-a1'].publicCopies.medium = 'confirmed' })
    expect(findingsFor(d, 'evA-a1')).toContain('INVALID_FIELD_VALUE:publicCopies.medium')
  })
  it('invalid values never appear anywhere in the dataset', async () => {
    const { d } = await extractWith(assets => { assets['evA-a1'].publicCopies.medium.path = 'events/race-a-Ab12/photos/medium/../../canary-secret.jpg' })
    expect(JSON.stringify(d)).not.toContain('canary-secret')
  })
})

describe('the extractor applies the same rendition-path boundary (its datasets always validate)', () => {
  it.each([
    ['an original key', (r: any) => { r.medium.path = r.original.path }],
    ['another event slug', (r: any) => { r.medium.path = r.medium.path.replace('race-b-Ab12', 'race-a-Ab12') }],
    ['the thumbnail key', (r: any) => { r.medium.path = r.thumbnail.path }],
  ] as Array<[string, (r: any) => void]>)('a rendition path pointing at %s → INVALID_FIELD_VALUE, path null, never HEADed', async (_l, mutate) => {
    const w = mainWorld()
    mutate(w.collections.mediaAssets['evB-a1'].renditions as any)
    const d = await extractFirestoreMetadata({ source: createFakeFirestoreSource(w.collections), start: { projectId: PROJECT, environment: 'emulator' } })
    const a = d.records.mediaAssets.find(x => x.id === 'evB-a1')!
    expect(a.renditions.medium!.path).toBeNull()
    expect(findingsFor(d, 'evB-a1')).toContain('INVALID_FIELD_VALUE:renditions.medium.path')
    expect(validateDataset(JSON.parse(JSON.stringify(d))).ok).toBe(true)
    const calls: string[] = []
    await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2, { onCall: (s, op, k) => calls.push(`${s}:${op}:${k}`) }), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY })
    expect(calls.some(c => c.includes('/original/'))).toBe(false)
  })
})
