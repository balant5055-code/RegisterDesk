// P2.3 Phase A · A3 — HMAC-SHA-256 integrity for inventory artefacts: canonicalization, signing and
// verification, tampering, wrong keys, missing tags, key separation, and enforcement at every trust boundary
// (scan resume, merge, dataset import, the CLIs). Offline: fakes, a loopback Firestore stand-in, child
// processes that receive the key in memory over IPC. The test keys are not secrets.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createHmac } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CANONICALIZATION, INTEGRITY_ALGORITHM, INTEGRITY_ARTIFACTS, INTEGRITY_VERSION, IntegrityKeyError, MIN_INTEGRITY_KEY_BYTES,
  assertIntegrityKey, assertKeysSeparate, canonicalJson, formatSignedArtifact, integrityKeyId, readSignedArtifactText,
  serializeSignedArtifact, signArtifact, verifyArtifact, type IntegrityArtifact,
} from '@/features/media-studio/inventory/integrity'
import { CHECKPOINT_SCHEMA_VERSION, checkpointFileFor, loadCheckpointForResume, runInventory, serializeCheckpoint, type InventoryCheckpoint } from '@/features/media-studio/inventory/inventoryScan'
import { mergeVerifiedReports, type StoredReportInput } from '@/features/media-studio/inventory/reportMerge'
import { ImportRefusal, importDataset } from '@/features/media-studio/inventory/extraction/datasetImporter'
import { createEmulatorSeeder } from '@/features/media-studio/inventory/extraction/emulatorSeeder'
import { extractFirestoreMetadata } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { extractR2Metadata } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { createFakeFirestoreCounter, createFakeFirestoreSource, createFakeR2MetadataSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY, pseudonymKeyId } from '@/features/media-studio/inventory/extraction/pseudonym'
import type { SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { OUT, harness } from './helpers/inventoryHarness'
import { simpleEvents } from './helpers/inventoryWorld'
import { mainWorld } from './helpers/extractionWorld'
import { OTHER_INTEGRITY_KEY, TEST_INTEGRITY_KEY, runInventoryCli, sealDataset } from './helpers/integrityTestKey'

/* eslint-disable @typescript-eslint/no-explicit-any */
const KEY = TEST_INTEGRITY_KEY
const PROJECT = 'demo-rdinv-test'
const servers: FakeFirestoreRest[] = []
afterEach(async () => { while (servers.length) await servers.pop()!.close() })
const register = (s: FakeFirestoreRest) => { servers.push(s) }
const keyForms = (k: Uint8Array) => [Buffer.from(k).toString('hex'), Buffer.from(k).toString('base64'), Buffer.from(k).toString('utf8')]
const expectNoKey = (text: string) => { for (const f of keyForms(KEY)) expect(text).not.toContain(f) }

// ═══ canonicalization ═════════════════════════════════════════════════════════
describe('canonical serialization (rd-canonical-json-v1)', () => {
  it('is independent of key order and whitespace, and pinned to an exact byte string', () => {
    const a = { b: 1, a: [true, null, 'x'], c: { z: 0.5, y: -0, x: 'é "' } }
    const b = JSON.parse(JSON.stringify({ c: { x: 'é "', y: 0, z: 0.5 }, a: [true, null, 'x'], b: 1 }, null, 4))
    expect(canonicalJson(a)).toBe(canonicalJson(b))
    expect(canonicalJson(a)).toBe('{"a":[true,null,"x"],"b":1,"c":{"x":"é \\"","y":0,"z":0.5}}')
    expect(canonicalJson({ n: [1e21, 1e-7, 123456789012345680000, 0.1 + 0.2] })).toBe('{"n":[1e+21,1e-7,123456789012345680000,0.30000000000000004]}')
  })
  it('omits undefined object members (as stored JSON does) and refuses everything JSON cannot round-trip', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}')
    for (const bad of [NaN, Infinity, -Infinity, BigInt(10), () => 1, Symbol('s'), new Date(0), new Map(), [undefined], undefined, Buffer.from('x')]) {
      expect(() => canonicalJson(bad as any), String(typeof bad)).toThrow()
      expect(() => canonicalJson({ v: [bad] } as any)).toThrow()
    }
    let deep: any = 0; for (let i = 0; i < 150; i++) deep = [deep]
    expect(() => canonicalJson(deep)).toThrow(/nested too deeply/)
  })
  it('the tag is pinned: HMAC-SHA-256 over a domain-separated canonical payload', () => {
    const payload = { kind: 'x', n: 1 }
    const expected = createHmac('sha256', KEY).update(`registerdesk.inventory-integrity\u0000v1\u0000rd-canonical-json-v1\u0000checkpoint\u0000`).update('{"kind":"x","n":1}').digest('hex')
    expect(signArtifact('checkpoint', payload, KEY).integrity.tag).toBe(expected)
    expect(signArtifact('checkpoint', { n: 1, kind: 'x' }, KEY).integrity.tag).toBe(expected)          // same logical content, same tag
  })
})

// ═══ sign / verify ════════════════════════════════════════════════════════════
const SAMPLE = () => ({ kind: 'sample', schemaVersion: 1, items: [{ id: 'a', size: 3 }, { id: 'b', size: null }], note: 'ünïcødé' })

describe('signing and verification', () => {
  it.each(INTEGRITY_ARTIFACTS)('a signed %s verifies, returns the payload without the block, and its stored form round-trips', artifact => {
    const signed = signArtifact(artifact, SAMPLE(), KEY)
    expect(signed.integrity).toEqual({ version: INTEGRITY_VERSION, algorithm: INTEGRITY_ALGORITHM, canonicalization: CANONICALIZATION, artifact, keyId: integrityKeyId(KEY), tag: expect.stringMatching(/^[a-f0-9]{64}$/) })
    const v = verifyArtifact(artifact, JSON.parse(JSON.stringify(signed)), KEY)
    expect(v).toMatchObject({ ok: true, payload: SAMPLE() })
    const text = serializeSignedArtifact(artifact, SAMPLE(), KEY)
    expect(readSignedArtifactText(artifact, text, KEY)).toMatchObject({ ok: true, payload: SAMPLE() })
    expect(text).toBe(artifact === 'dataset' ? JSON.stringify(signed) : JSON.stringify(signed, null, 2))
    expectNoKey(text)
  })
  it('re-signing replaces the block; signing is deterministic', () => {
    const once = signArtifact('segment-report', SAMPLE(), KEY)
    expect(signArtifact('segment-report', once, KEY)).toEqual(once)
    expect(signArtifact('segment-report', SAMPLE(), OTHER_INTEGRITY_KEY).integrity.tag).not.toBe(once.integrity.tag)
  })
})

// ═══ refusals ═════════════════════════════════════════════════════════════════
describe('missing, invalid and unsupported tags are refused', () => {
  const signed = () => JSON.parse(JSON.stringify(signArtifact('checkpoint', SAMPLE(), KEY)))
  const why = (v: unknown, artifact: IntegrityArtifact = 'checkpoint') => { const r = verifyArtifact(artifact, v, KEY); return r.ok ? 'ACCEPTED' : r.error }
  it('missing tag (an unsigned, pre-A3 artefact)', () => {
    expect(why(SAMPLE())).toMatch(/no integrity tag — unauthenticated artefacts are refused/)
  })
  it.each([
    ['a non-object block', (s: any) => { s.integrity = 'abc' }, /malformed/],
    ['an extra block field (e.g. a smuggled key)', (s: any) => { s.integrity.integrityKey = 'x' }, /missing or unexpected fields/],
    ['a missing block field', (s: any) => { delete s.integrity.keyId }, /missing or unexpected fields/],
    ['unsupported version', (s: any) => { s.integrity.version = 2 }, /unsupported integrity version/],
    ['unsupported algorithm', (s: any) => { s.integrity.algorithm = 'sha256' }, /unsupported integrity algorithm/],
    ['unsupported canonicalization', (s: any) => { s.integrity.canonicalization = 'rd-canonical-json-v2' }, /unsupported canonicalization/],
    ['a malformed tag', (s: any) => { s.integrity.tag = 'zz' }, /malformed/],
    ['a truncated tag', (s: any) => { s.integrity.tag = s.integrity.tag.slice(0, 63) }, /malformed/],
    ['a flipped tag', (s: any) => { s.integrity.tag = (s.integrity.tag[0] === 'a' ? 'b' : 'a') + s.integrity.tag.slice(1) }, /does not match/],
    ['an unkeyed SHA-256 where the tag should be', (s: any) => { s.integrity.tag = createHmac('sha256', '').update('x').digest('hex') }, /does not match/],
  ])('%s', (_l, mutate, msg) => { const s = signed(); mutate(s); expect(why(s)).toMatch(msg) })
  it.each([
    ['a changed value', (s: any) => { s.items[0].size = 4 }],
    ['an added field', (s: any) => { s.extra = true }],
    ['a removed field', (s: any) => { delete s.note }],
    ['a reordered array', (s: any) => { s.items.reverse() }],
    ['a null where a value was', (s: any) => { s.items[0].size = null }],
  ])('modified content: %s', (_l, mutate) => { const s = signed(); mutate(s); expect(why(s)).toMatch(/does not match — the content was modified/) })
  it('object key order is NOT a modification (canonical), but any edit to the stored bytes is', () => {
    const s = signed()
    const reordered = Object.fromEntries(Object.entries(s).reverse())
    expect(why(reordered)).toBe('ACCEPTED')
    const text = formatSignedArtifact('checkpoint', s)
    expect(readSignedArtifactText('checkpoint', text, KEY).ok).toBe(true)
    expect(readSignedArtifactText('checkpoint', formatSignedArtifact('checkpoint', reordered), KEY).ok).toBe(true)   // same content, written in its signed form
    for (const edited of [`${text} `, text.replace('\n', '\r\n'), JSON.stringify(s), text.replace('"kind": "sample"', '"kind": "sample", "kind": "sample"')]) {
      expect(readSignedArtifactText('checkpoint', edited, KEY)).toMatchObject({ ok: false, error: expect.stringMatching(/not exactly its signed form/) })
    }
    expect(readSignedArtifactText('checkpoint', '{nope', KEY)).toEqual({ ok: false, error: 'not valid JSON' })
  })
  it('a tag for one artefact type never authenticates another (no cross-type replay)', () => {
    const asCheckpoint = signArtifact('checkpoint', SAMPLE(), KEY)
    for (const other of INTEGRITY_ARTIFACTS.filter(a => a !== 'checkpoint')) {
      expect(why(asCheckpoint, other)).toMatch(/is not a/)
      expect(why({ ...asCheckpoint, integrity: { ...asCheckpoint.integrity, artifact: other } }, other)).toMatch(/does not match/)
    }
  })
})

// ═══ keys ═════════════════════════════════════════════════════════════════════
describe('keys: required, strong, separate, never exposed', () => {
  it('a wrong key is refused as such; a forged key id does not help', () => {
    const s = signArtifact('segment-report', SAMPLE(), KEY)
    expect(verifyArtifact('segment-report', s, OTHER_INTEGRITY_KEY)).toEqual({ ok: false, error: 'signed with a different integrity key' })
    const forged = { ...s, integrity: { ...s.integrity, keyId: integrityKeyId(OTHER_INTEGRITY_KEY) } }
    expect(verifyArtifact('segment-report', forged, OTHER_INTEGRITY_KEY)).toMatchObject({ ok: false, error: expect.stringMatching(/does not match/) })
  })
  it.each([
    ['missing', undefined, /required/], ['a string', 'k'.repeat(64), /required/], ['a number array', Array(40).fill(1), /required/],
    ['too short', new Uint8Array(MIN_INTEGRITY_KEY_BYTES - 1).fill(7), /at least 32 bytes/], ['too long', new Uint8Array(1025).fill(7).map((_, i) => i % 251), /at most 1024/],
    ['degenerate', new Uint8Array(64), /degenerate/], ['the public fake-source test key', FAKE_SOURCE_TEST_PSEUDONYM_KEY, /fake-source test key/],
  ])('an unusable key (%s) is refused for signing AND verification', (_l, key, msg) => {
    expect(() => assertIntegrityKey(key)).toThrow(msg)
    expect(() => signArtifact('checkpoint', SAMPLE(), key as any)).toThrow(IntegrityKeyError)
    expect(() => verifyArtifact('checkpoint', SAMPLE(), key as any)).toThrow(IntegrityKeyError)
    expect(() => readSignedArtifactText('checkpoint', '{}', key as any)).toThrow(IntegrityKeyError)
  })
  it('key separation: the integrity key may never be the pseudonymization key', () => {
    expect(() => assertKeysSeparate(KEY, new Uint8Array(KEY))).toThrow(/different from the pseudonymization key/)
    expect(() => assertKeysSeparate(KEY, OTHER_INTEGRITY_KEY)).not.toThrow()
    // A dataset records its pseudonymization key id: a dataset pseudonymized with KEY can never be signed or accepted with KEY.
    const ds = { kind: 'registerdesk.inventoryDataset', pseudonymization: { organizerUid: 'hmac-sha256-96', keyId: pseudonymKeyId(KEY) } }
    expect(() => signArtifact('dataset', ds, KEY)).toThrow(/different from the pseudonymization key/)
    const sneaked = { ...ds, integrity: signArtifact('checkpoint', ds, KEY).integrity }
    expect(verifyArtifact('dataset', { ...sneaked, integrity: { ...sneaked.integrity, artifact: 'dataset' } }, KEY)).toEqual({ ok: false, error: 'the integrity key must be different from the pseudonymization key' })
    expect(signArtifact('dataset', { ...ds, pseudonymization: { ...ds.pseudonymization, keyId: pseudonymKeyId(OTHER_INTEGRITY_KEY) } }, KEY).integrity.artifact).toBe('dataset')
    expect(integrityKeyId(KEY)).not.toBe(pseudonymKeyId(KEY))                                  // different derivations: ids never collide by construction
  })
  it('the key never appears in a signed artefact or an error message', () => {
    const msgs: string[] = []
    for (const k of [undefined, new Uint8Array(3), KEY.slice(0, 31)]) { try { signArtifact('checkpoint', SAMPLE(), k as any) } catch (e) { msgs.push((e as Error).message) } }
    const s = signArtifact('dataset', SAMPLE(), KEY)
    msgs.push(...INTEGRITY_ARTIFACTS.map(a => { const r = verifyArtifact(a, { ...s, note: 'x' }, KEY); return r.ok ? '' : r.error }))
    msgs.push((verifyArtifact('dataset', s, OTHER_INTEGRITY_KEY) as { error: string }).error)
    expect(msgs.length).toBe(3 + INTEGRITY_ARTIFACTS.length + 1)
    for (const m of [...msgs, JSON.stringify(s), formatSignedArtifact('dataset', s)]) expectNoKey(m)
    for (const m of msgs) expect(m).not.toContain(s.integrity.tag)                              // errors never echo tags either
  })
})

// ═══ scan checkpoints and segment reports ═════════════════════════════════════
describe('scan: checkpoints and segment reports are signed and verified before resume', () => {
  async function scanned() {
    const h = await harness(simpleEvents(5), { register })
    const cp = await h.run({ maxEvents: 2 }, 1)
    const cpPath = checkpointFileFor(OUT, cp.scanId)
    return { h, cp, cpPath, cpText: h.io.files.get(path.resolve(cpPath))! }
  }
  it('every stored file is signed; the checkpoint records each report tag; nothing stored contains the key', async () => {
    const { h, cp, cpText } = await scanned()
    expect(cp.schemaVersion).toBe(CHECKPOINT_SCHEMA_VERSION)
    expect(CHECKPOINT_SCHEMA_VERSION).toBe(2)
    expect(readSignedArtifactText('checkpoint', cpText, KEY).ok).toBe(true)
    for (const s of cp.segments) {
      const r = readSignedArtifactText('segment-report', h.io.files.get(path.join(OUT, s.reportFile))!, KEY)
      expect(r).toMatchObject({ ok: true, tag: s.reportTag })
      expect((s as any).reportSha256).toBeUndefined()
    }
    for (const text of h.io.files.values()) expectNoKey(text)
  })
  it('a valid scan resumes and completes', async () => {
    const { h, cpPath } = await scanned()
    const loaded = loadCheckpointForResume(cpPath, h.identity, h.io, KEY)
    if (!loaded.ok) throw new Error(loaded.error)
    const done = await runInventory({ firestore: h.firestore, store: h.store, identity: h.identity, io: h.io, integrityKey: KEY, maxSegments: 10, resume: { checkpointPath: cpPath, checkpoint: loaded.checkpoint, inspectedEventIds: loaded.inspectedEventIds } })
    expect(done.checkpoint.state).toBe('covered')
    expect(loadCheckpointForResume(cpPath, h.identity, h.io, KEY)).toMatchObject({ ok: false, error: expect.stringMatching(/nothing to resume/) })
  })
  it('refuses: a wrong key, an unsigned (pre-A3) checkpoint, an edited checkpoint, an edited / replaced / unsigned report', async () => {
    const { h, cp, cpPath, cpText } = await scanned()
    const refuse = (setup: () => void, key = KEY) => {
      const before = new Map(h.io.files); setup()
      const r = loadCheckpointForResume(cpPath, h.identity, h.io, key)
      h.io.files.clear(); for (const [k, v] of before) h.io.files.set(k, v)
      return r.ok ? 'ACCEPTED' : r.error
    }
    const setCp = (t: string) => h.io.files.set(path.resolve(cpPath), t)
    const payload = () => { const p = JSON.parse(cpText); delete p.integrity; return p as InventoryCheckpoint }
    expect(refuse(() => undefined)).toBe('ACCEPTED')
    expect(refuse(() => undefined, OTHER_INTEGRITY_KEY)).toMatch(/checkpoint failed its integrity check — signed with a different integrity key/)
    // pre-A3: schema 1, unsigned, sha256 of the report
    const legacy = { ...payload(), schemaVersion: 1, segments: payload().segments.map(s => ({ ...s, reportTag: undefined, reportSha256: 'f'.repeat(64) })) }
    expect(refuse(() => setCp(JSON.stringify(legacy, null, 2)))).toMatch(/no integrity tag — unauthenticated artefacts are refused/)
    // an attacker edits the checkpoint (e.g. drops already-inspected events, moves the cursor) without the key
    const edited = JSON.parse(cpText); edited.inspectedEventIds = []; edited.nextGalleryCursor = null
    expect(refuse(() => setCp(JSON.stringify(edited, null, 2)))).toMatch(/does not match — the content was modified/)
    expect(refuse(() => setCp(`${cpText}\n`))).toMatch(/not exactly its signed form/)
    // a signed checkpoint with an unsupported schema version is still refused on its schema
    expect(refuse(() => setCp(serializeCheckpoint({ ...payload(), schemaVersion: 3 as any }, KEY)))).toMatch(/unsupported checkpoint schema version/)
    const rep = path.join(OUT, cp.segments[0].reportFile)
    const repText = h.io.files.get(rep)!
    expect(refuse(() => h.io.files.set(rep, repText.replace('"completed": false', '"completed": true')))).toMatch(/has been altered \(integrity check failed: the integrity tag does not match/)
    const unsigned = JSON.parse(repText); delete unsigned.integrity
    expect(refuse(() => h.io.files.set(rep, JSON.stringify(unsigned, null, 2)))).toMatch(/has been altered \(integrity check failed: no integrity tag/)
    expect(refuse(() => h.io.files.set(rep, serializeSignedArtifact('segment-report', unsigned, OTHER_INTEGRITY_KEY)))).toMatch(/signed with a different integrity key/)
    // a VALIDLY signed but different report (re-signed edit) is caught by the tag the checkpoint recorded
    expect(refuse(() => h.io.files.set(rep, serializeSignedArtifact('segment-report', { ...unsigned, scannedAt: '2020-01-01T00:00:00.000Z' }, KEY)))).toMatch(/not the report the checkpoint recorded/)
    // a checkpoint tag cannot pass for a report
    expect(refuse(() => h.io.files.set(rep, serializeSignedArtifact('checkpoint', unsigned, KEY)))).toMatch(/is not a segment-report/)
  })
  it('runInventory refuses to run (and write anything) without a usable key', async () => {
    const h = await harness(simpleEvents(2), { register })
    for (const k of [undefined, new Uint8Array(8), FAKE_SOURCE_TEST_PSEUDONYM_KEY]) {
      await expect(runInventory({ firestore: h.firestore, store: h.store, identity: h.identity, io: h.io, integrityKey: k as any, maxSegments: 1, start: { outDir: OUT, limits: { maxEvents: 1 } as any } })).rejects.toThrow(IntegrityKeyError)
    }
    expect(h.io.files.size).toBe(0)
    expect(() => loadCheckpointForResume('x.checkpoint.json', h.identity, h.io, undefined as any)).toThrow(IntegrityKeyError)
  })
})

// ═══ merge ════════════════════════════════════════════════════════════════════
describe('merge: every input is verified before merging; the merged report is signed', () => {
  async function stored() {
    const h = await harness(simpleEvents(5), { register })
    const cp = await h.run({ maxEvents: 2 })
    return { cp, inputs: cp.segments.map(s => ({ label: s.reportFile, text: h.io.files.get(path.join(OUT, s.reportFile))!, expectedTag: s.reportTag })) }
  }
  it('verified inputs merge; the result is a signed merged-report (and nothing else)', async () => {
    const { inputs } = await stored()
    const m = mergeVerifiedReports(inputs, KEY)
    if (!m.ok) throw new Error(m.errors.join('; '))
    expect(m.report.completed).toBe(true)
    expect(verifyArtifact('merged-report', JSON.parse(formatSignedArtifact('merged-report', m.report)), KEY).ok).toBe(true)
    expect(verifyArtifact('segment-report', m.report, KEY)).toMatchObject({ ok: false, error: expect.stringMatching(/is not a segment-report/) })
    expectNoKey(formatSignedArtifact('merged-report', m.report))
  })
  it('refuses the whole merge on: wrong key, an unsigned input, a modified input, a re-signed input the checkpoint did not record', async () => {
    const { inputs } = await stored()
    const errs = (ins: StoredReportInput[], key = KEY) => { const m = mergeVerifiedReports(ins, key); return m.ok ? ['ACCEPTED'] : m.errors }
    expect(errs(inputs, OTHER_INTEGRITY_KEY).every(e => /integrity check failed — signed with a different integrity key/.test(e))).toBe(true)
    const p = JSON.parse(inputs[1].text); delete p.integrity
    const swap = (text: string, expectedTag = inputs[1].expectedTag) => inputs.map((x, i) => (i === 1 ? { ...x, text, expectedTag } : x))
    expect(errs(swap(JSON.stringify(p, null, 2)))).toEqual([`${inputs[1].label}: integrity check failed — no integrity tag — unauthenticated artefacts are refused`])
    expect(errs(swap(inputs[1].text.replace(/"events": \[/, '"events": [ ')))[0]).toMatch(/not exactly its signed form/)
    const edited = JSON.parse(inputs[1].text); edited.counts.healthy += 1
    expect(errs(swap(JSON.stringify(edited, null, 2)))[0]).toMatch(/does not match — the content was modified/)
    const resigned = serializeSignedArtifact('segment-report', { ...p, scannedAt: '2020-01-01T00:00:00.000Z' }, KEY)
    expect(errs(swap(resigned))[0]).toMatch(/not the report the checkpoint recorded/)
    expect(errs(inputs.map(({ label, text }) => ({ label, text })))).toEqual(['ACCEPTED'])             // --input mode: integrity only (no recorded tag)
  })
})

// ═══ dataset import ═══════════════════════════════════════════════════════════
describe('dataset import: authenticated before anything is validated, trusted or written', () => {
  let dataset: SanitizedDataset
  beforeAll(async () => {
    const w = mainWorld()
    const src = createFakeFirestoreSource(w.collections)
    const counter = createFakeFirestoreCounter(w.collections)                              // P2.3 WP-10
    let d = await extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'emulator' }, counter })
    while (d.extraction.firestore.state === 'in_progress') d = await extractFirestoreMetadata({ source: src, resume: sealDataset(JSON.parse(JSON.stringify(d))), integrityKey: TEST_INTEGRITY_KEY, counter })
    dataset = await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY })
  })
  const seeder = async () => { const s = await startFakeFirestoreRest(PROJECT, {}, { writable: true }); register(s); return { s, seeder: createEmulatorSeeder({ hostPort: s.hostPort, projectId: PROJECT }) } }
  it('a signed dataset imports', async () => {
    const { s, seeder: sd } = await seeder()
    const r = await importDataset({ raw: JSON.parse(serializeSignedArtifact('dataset', dataset, KEY)), integrityKey: KEY, seeder: sd })
    expect(r.written.mediaAssets).toBe(10)
    expect(s.writes.length).toBeGreaterThan(0)
  })
  it.each([
    ['unsigned', () => JSON.parse(JSON.stringify(dataset)), KEY, /no integrity tag/],
    ['wrong key', () => signArtifact('dataset', dataset, OTHER_INTEGRITY_KEY), KEY, /signed with a different integrity key/],
    ['modified after signing', () => { const x = JSON.parse(JSON.stringify(signArtifact('dataset', dataset, KEY))); x.records.mediaAssets[0].status = 'deleted'; return x }, KEY, /content was modified/],
    ['a checkpoint tag', () => signArtifact('checkpoint', dataset, KEY), KEY, /is not a dataset/],
  ])('refused (%s) — nothing written', async (_l, raw, key, msg) => {
    const { s, seeder: sd } = await seeder()
    const p = importDataset({ raw: raw(), integrityKey: key, seeder: sd })
    await expect(p).rejects.toThrow(ImportRefusal)
    await expect(p).rejects.toThrow(msg)
    expect(s.writes).toEqual([])
    expect(s.requests).toEqual([])                                                               // not even the emptiness check ran
  })
  it('an import without a usable key is refused before any request', async () => {
    const { s, seeder: sd } = await seeder()
    await expect(importDataset({ raw: signArtifact('dataset', dataset, KEY), integrityKey: undefined as any, seeder: sd })).rejects.toThrow(IntegrityKeyError)
    expect(s.requests).toEqual([])
  })
})

// ═══ CLIs: the key is handed over in memory only ══════════════════════════════
describe('CLIs: the integrity key arrives only in memory from the calling workflow', () => {
  const repo = process.cwd()
  const jiti = path.join(repo, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-a3-cli-'))
  afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }) })
  const baseEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const env = {} as NodeJS.ProcessEnv
    for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'ComSpec']) if (process.env[k]) env[k] = process.env[k]
    return { ...env, JITI_TSCONFIG_PATHS: path.join(repo, 'tsconfig.json'), ...extra }
  }
  let cpFile: string
  beforeAll(async () => {
    const h = await harness(simpleEvents(3), { register })
    const cp = await h.run({ maxEvents: 2 })
    for (const [f, t] of h.io.files) fs.writeFileSync(path.join(tmp, path.basename(f)), t)
    cpFile = path.join(tmp, path.basename(checkpointFileFor(OUT, cp.scanId)))
  })
  const merge = (out: string, env: NodeJS.ProcessEnv, key?: Uint8Array, extra: string[] = []) => runInventoryCli(jiti, repo, 'scripts/merge-reconcile-reports.ts', ['--offline', '--checkpoint', cpFile, '--output', path.join(tmp, out), ...extra], env, key)

  it('merge with the key handed over in memory: merged and signed; the key appears nowhere', async () => {
    const r = await merge('ok.json', baseEnv(), KEY)
    expect(r.status, r.stdout + r.stderr).toBe(0)
    const text = fs.readFileSync(path.join(tmp, 'ok.json'), 'utf8')
    expect(readSignedArtifactText('merged-report', text, KEY).ok).toBe(true)
    for (const t of [r.stdout, r.stderr, text]) expectNoKey(t)
  }, 120_000)
  it('refuses: no key channel · a wrong key · a key-like environment variable · a key argument — the key never echoed', async () => {
    const results = await Promise.all([
      merge('a.json', baseEnv()),
      merge('b.json', baseEnv(), OTHER_INTEGRITY_KEY),
      merge('c.json', baseEnv({ RD_INVENTORY_INTEGRITY_KEY: Buffer.from(KEY).toString('base64') }), KEY),
      merge('d.json', baseEnv(), KEY, ['--integrity-key', Buffer.from(KEY).toString('base64')]),
      runInventoryCli(jiti, repo, 'scripts/import-inventory-dataset.ts', ['--emulator', '--firestore-emulator-host', '127.0.0.1:18099', '--project', PROJECT, '--dataset', cpFile, '--fixture-out', path.join(tmp, 'fx.json')], baseEnv({ INVENTORY_HMAC_KEY: 'x' }), KEY),
    ])
    const [noChannel, wrongKey, envKey, argKey, importEnv] = results
    expect(noChannel.status).toBe(2); expect(noChannel.stderr).toMatch(/no in-memory key channel/)
    expect(wrongKey.status).toBe(2); expect(wrongKey.stderr).toMatch(/checkpoint failed its integrity check — signed with a different integrity key/)
    expect(envKey.status).toBe(2); expect(envKey.stderr).toMatch(/RD_INVENTORY_INTEGRITY_KEY is set — the integrity key is never read from the environment/)
    expect(argKey.status).toBe(2); expect(argKey.stderr).toMatch(/unknown argument/)
    expect(importEnv.status).toBe(2); expect(importEnv.stderr).toMatch(/INVENTORY_HMAC_KEY is set/)
    for (const r of results) { expectNoKey(r.stdout + r.stderr); expect(r.stdout + r.stderr).not.toContain(Buffer.from(OTHER_INTEGRITY_KEY).toString('base64')) }
    for (const f of ['a.json', 'b.json', 'c.json', 'd.json', 'fx.json']) expect(fs.existsSync(path.join(tmp, f)), f).toBe(false)
  }, 180_000)
})
