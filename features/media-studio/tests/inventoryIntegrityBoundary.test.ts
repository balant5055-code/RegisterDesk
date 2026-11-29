// P2.3 Phase A · A3.1 — integrity verification at EVERY trust boundary:
//   • the planner (library entry point and CLI) verifies the signed merged report before using any of it;
//   • unverified reports cannot enter a production-capable merge or plan path (verified APIs only; the pure
//     helpers are test-only and a static import boundary enforces it);
//   • Firestore extraction resume and R2 extraction verify the dataset with THIS operation's key before
//     any source read or storage call — an in-memory object is never trusted because a caller passed it.
// Offline: fakes, a loopback Firestore stand-in, child processes that receive the key in memory over IPC.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  IntegrityKeyError, formatSignedArtifact, readSignedArtifactText, serializeSignedArtifact, signArtifact,
} from '@/features/media-studio/inventory/integrity'
import { planBackfillFromSignedMergedReport } from '@/features/media-studio/inventory/verifiedPlanner'
import * as reportMerge from '@/features/media-studio/inventory/reportMerge'
import * as backfillPlanner from '@/features/media-studio/reconciliation/backfillPlanner'
import { extractFirestoreMetadata, type FirestoreMetadataSource } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { extractR2Metadata } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { createFakeFirestoreSource, createFakeR2MetadataSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import type { SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import type { FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { OUT, harness } from './helpers/inventoryHarness'
import { simpleEvents } from './helpers/inventoryWorld'
import { mainWorld } from './helpers/extractionWorld'
import { OTHER_INTEGRITY_KEY, TEST_INTEGRITY_KEY, runInventoryCli } from './helpers/integrityTestKey'

/* eslint-disable @typescript-eslint/no-explicit-any */
const KEY = TEST_INTEGRITY_KEY
const PROJECT = 'demo-rdinv-test'
const servers: FakeFirestoreRest[] = []
afterEach(async () => { while (servers.length) await servers.pop()!.close() })
const register = (s: FakeFirestoreRest) => { servers.push(s) }
const keyForms = (k: Uint8Array) => [Buffer.from(k).toString('hex'), Buffer.from(k).toString('base64'), Buffer.from(k).toString('utf8')]
const expectNoKey = (t: string) => { for (const f of [...keyForms(KEY), ...keyForms(OTHER_INTEGRITY_KEY)]) expect(t).not.toContain(f) }

/** A real scan → verified merge → the stored (signed) merged report text and its unsigned payload. */
async function storedMergedReport() {
  const h = await harness(simpleEvents(4), { register })
  const cp = await h.run({ maxEvents: 2 })
  const segments = cp.segments.map(s => ({ label: s.reportFile, text: h.io.files.get(path.join(OUT, s.reportFile))!, expectedTag: s.reportTag }))
  const m = reportMerge.mergeVerifiedReports(segments, KEY)
  if (!m.ok) throw new Error(m.errors.join('; '))
  const text = formatSignedArtifact('merged-report', m.report)
  const payload = JSON.parse(text); delete payload.integrity
  return { text, payload, segments }
}

// ═══ TASK 1 — planner ═════════════════════════════════════════════════════════
describe('planner: the merged report is HMAC-verified before any of its data is used', () => {
  it('a signed merged report plans', async () => {
    const { text } = await storedMergedReport()
    const r = planBackfillFromSignedMergedReport(text, KEY)
    if (!r.ok) throw new Error(r.error)
    expect(r.plan.writesAuthorized).toBe(false)
    expect(r.plan.counts.eventsInspected).toBe(4)
  })
  it('refuses: missing tag · an unsigned Phase 2B report · wrong key · modified content · edited bytes · wrong artefact type · unsupported versions', async () => {
    const { text, payload, segments } = await storedMergedReport()
    const err = (t: string, key = KEY) => { const r = planBackfillFromSignedMergedReport(t, key); return r.ok ? 'ACCEPTED' : r.error }
    expect(err(JSON.stringify(payload, null, 2))).toMatch(/failed its integrity check — no integrity tag/)
    const single = JSON.parse(segments[0].text); delete single.integrity                                   // a plain 2B-style report
    expect(err(JSON.stringify(single, null, 2))).toMatch(/no integrity tag/)
    expect(err(text, OTHER_INTEGRITY_KEY)).toMatch(/signed with a different integrity key/)
    const edited = JSON.parse(text); edited.inventory[0].publicCopy.state = 'present'; edited.counts.healthy += 1
    expect(err(JSON.stringify(edited, null, 2))).toMatch(/the content was modified/)
    expect(err(`${text} `)).toMatch(/not exactly its signed form/)
    expect(err(segments[0].text)).toMatch(/the artefact is not a merged-report/)                         // a valid SEGMENT report
    expect(err(serializeSignedArtifact('checkpoint', payload, KEY))).toMatch(/is not a merged-report/)
    for (const [field, value, msg] of [['version', 2, /unsupported integrity version/], ['canonicalization', 'rd-canonical-json-v2', /unsupported canonicalization/], ['algorithm', 'hmac-sha512', /unsupported integrity algorithm/]] as const) {
      const v = JSON.parse(text); v.integrity[field] = value
      expect(err(JSON.stringify(v, null, 2))).toMatch(msg)
    }
    expect(err('{ nope')).toBe('the input could not be read as JSON')
  })
  it('verification comes FIRST: an unsigned report with an invalid schema fails on integrity, not on its schema', async () => {
    const { payload } = await storedMergedReport()
    expect(planBackfillFromSignedMergedReport(JSON.stringify({ ...payload, schemaVersion: 99 }, null, 2), KEY)).toMatchObject({ ok: false, error: expect.stringMatching(/no integrity tag/) })
    // …while a SIGNED report with that schema reaches the schema check
    expect(planBackfillFromSignedMergedReport(serializeSignedArtifact('merged-report', { ...payload, schemaVersion: 99 }, KEY), KEY)).toMatchObject({ ok: false, error: expect.stringMatching(/Unsupported reconciliation report schema version/) })
  })
  it('an unusable key is refused (never a silent unverified plan)', async () => {
    const { text } = await storedMergedReport()
    for (const k of [undefined, new Uint8Array(4), new Uint8Array(64)]) expect(() => planBackfillFromSignedMergedReport(text, k as any)).toThrow(IntegrityKeyError)
  })
})

// ═══ CLIs: planner and merge refuse unverified inputs ═════════════════════════
describe('CLIs: the planner and the merge refuse unverified, modified or wrongly keyed inputs', () => {
  const repo = process.cwd()
  const jiti = path.join(repo, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-a31-cli-'))
  afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }) })
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const e = {} as NodeJS.ProcessEnv
    for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'ComSpec']) if (process.env[k]) e[k] = process.env[k]
    return { ...e, JITI_TSCONFIG_PATHS: path.join(repo, 'tsconfig.json'), ...extra }
  }
  const files: Record<string, string> = {}
  beforeAll(async () => {
    const { text, payload, segments } = await storedMergedReport()
    const put = (name: string, t: string) => { files[name] = path.join(tmp, name); fs.writeFileSync(files[name], t) }
    put('merged.json', text)
    put('merged-unsigned.json', JSON.stringify(payload, null, 2))
    const ed = JSON.parse(text); ed.counts.healthy += 1; put('merged-edited.json', JSON.stringify(ed, null, 2))
    put('segment.json', segments[0].text)
    const seg = JSON.parse(segments[0].text); delete seg.integrity; put('segment-unsigned.json', JSON.stringify(seg, null, 2))
    const sed = JSON.parse(segments[0].text); sed.counts.healthy += 1; put('segment-edited.json', JSON.stringify(sed, null, 2))
  })
  const plan = (input: string, out: string, key?: Uint8Array, e = env()) =>
    runInventoryCli(jiti, repo, 'scripts/plan-public-backfill.ts', ['--dry-run', '--input', files[input], '--output', path.join(tmp, out)], e, key)
  const merge = (inputs: string[], out: string, key?: Uint8Array) =>
    runInventoryCli(jiti, repo, 'scripts/merge-reconcile-reports.ts', ['--offline', ...inputs.flatMap(i => ['--input', files[i]]), '--output', path.join(tmp, out)], env(), key)

  it('the planner CLI plans a signed merged report with the key handed over in memory', async () => {
    const r = await plan('merged.json', 'p-ok.json', KEY)
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(fs.existsSync(path.join(tmp, 'p-ok.json'))).toBe(true)
    expectNoKey(r.stdout + r.stderr + fs.readFileSync(path.join(tmp, 'p-ok.json'), 'utf8'))
  }, 120_000)
  it('the planner CLI refuses: missing tag · modified · wrong key · a segment report · no key channel · key-like env — and writes nothing', async () => {
    const cases = await Promise.all([
      plan('merged-unsigned.json', 'p1.json', KEY), plan('merged-edited.json', 'p2.json', KEY), plan('merged.json', 'p3.json', OTHER_INTEGRITY_KEY),
      plan('segment.json', 'p4.json', KEY), plan('merged.json', 'p5.json'), plan('merged.json', 'p6.json', KEY, env({ PLANNER_HMAC_KEY: 'x' })),
    ])
    const expected = [/no integrity tag/, /the content was modified/, /signed with a different integrity key/, /is not a merged-report/, /no in-memory key channel/, /PLANNER_HMAC_KEY is set/]
    cases.forEach((r, i) => {
      expect(r.status, `case ${i + 1}: ${r.stdout}${r.stderr}`).toBe(2)
      expect(r.stderr, `case ${i + 1}`).toMatch(expected[i])
      expect(fs.existsSync(path.join(tmp, `p${i + 1}.json`)), `case ${i + 1}`).toBe(false)
      expectNoKey(r.stdout + r.stderr)
    })
  }, 180_000)
  it('the merge CLI refuses unverified --input reports: unsigned · modified · wrong key — and writes nothing', async () => {
    const [unsigned, edited, wrongKey, ok] = await Promise.all([
      merge(['segment-unsigned.json'], 'm1.json', KEY), merge(['segment-edited.json'], 'm2.json', KEY), merge(['segment.json'], 'm3.json', OTHER_INTEGRITY_KEY), merge(['segment.json'], 'm4.json', KEY),
    ])
    expect(unsigned.status).toBe(2); expect(unsigned.stderr).toMatch(/integrity check failed — no integrity tag/)
    expect(edited.status).toBe(2); expect(edited.stderr).toMatch(/integrity check failed — the integrity tag does not match/)
    expect(wrongKey.status).toBe(2); expect(wrongKey.stderr).toMatch(/signed with a different integrity key/)
    for (const f of ['m1.json', 'm2.json', 'm3.json']) expect(fs.existsSync(path.join(tmp, f)), f).toBe(false)
    expect([0, 1]).toContain(ok.status)                                                       // a verified single segment merges (complete or not)
    expect(readSignedArtifactText('merged-report', fs.readFileSync(path.join(tmp, 'm4.json'), 'utf8'), KEY).ok).toBe(true)
  }, 180_000)
})

// ═══ TASK 2 — merge / plan API boundary ═══════════════════════════════════════
describe('API boundary: unverified merge and plan helpers are test-only', () => {
  it('the modules export only the verified entry points plus the explicitly test-only helpers', () => {
    expect(typeof reportMerge.mergeVerifiedReports).toBe('function')
    expect(typeof reportMerge.mergeUnverifiedReportsForTests).toBe('function')
    expect(Object.keys(reportMerge)).not.toContain('mergeReconcileReports')
    expect(Object.keys(reportMerge)).not.toContain('mergeCore')
    expect(typeof backfillPlanner.planBackfillFromUnverifiedReport).toBe('function')
    expect(Object.keys(backfillPlanner)).not.toContain('planBackfill')
  })
  it('static boundary: no script and no non-test module reaches an unverified merge or plan helper', () => {
    const root = process.cwd()
    const UNVERIFIED = /\b(mergeUnverifiedReportsForTests|planBackfillFromUnverifiedReport|mergeReconcileReports|planBackfill)\b/
    // the definitions, and the one verified planner wrapper
    const allowed = new Set(['features/media-studio/inventory/reportMerge.ts', 'features/media-studio/reconciliation/backfillPlanner.ts', 'features/media-studio/inventory/verifiedPlanner.ts'])
    const offenders: string[] = []
    let scanned = 0
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) { if (!['node_modules', 'tests', '__tests__', 'fixtures'].includes(e.name) && !e.name.startsWith('.')) walk(p); continue }
        if (!/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(e.name) || /\.test\./.test(e.name)) continue
        scanned++
        const rel = path.relative(root, p).split(path.sep).join('/')
        if (allowed.has(rel)) continue
        if (UNVERIFIED.test(fs.readFileSync(p, 'utf8').replace(/^\s*(\/\/|\*).*$/gm, ''))) offenders.push(rel)
      }
    }
    for (const d of ['scripts', 'features', 'lib', 'app', 'components']) if (fs.existsSync(path.join(root, d))) walk(path.join(root, d))
    expect(scanned).toBeGreaterThan(50)
    expect(offenders).toEqual([])
    // the commands use the verified entry points
    expect(fs.readFileSync(path.join(root, 'scripts/merge-reconcile-reports.ts'), 'utf8')).toMatch(/mergeVerifiedReports/)
    expect(fs.readFileSync(path.join(root, 'scripts/plan-public-backfill.ts'), 'utf8')).toMatch(/planBackfillFromSignedMergedReport/)
    // and inside the planner wrapper, the pure planner runs only after readSignedArtifactText
    const vp = fs.readFileSync(path.join(root, 'features/media-studio/inventory/verifiedPlanner.ts'), 'utf8')
    expect(vp.indexOf('readSignedArtifactText(')).toBeLessThan(vp.lastIndexOf('planBackfillFromUnverifiedReport('))
  })
})

// ═══ TASK 3 — extraction resume and R2 extraction ═════════════════════════════
describe('extraction: a resumed or extended dataset is verified with this operation\'s key before any read', () => {
  const PSEUDO = new Uint8Array(Buffer.from('a31-pseudonym-key-for-resume-tests-0123456789abcdef'))
  /** A fake Firestore source that counts reads. */
  function counted(): { src: FirestoreMetadataSource; reads: () => number } {
    const inner = createFakeFirestoreSource(mainWorld().collections)
    let n = 0
    return { src: { identity: () => inner.identity(), getDocument: (...a: any[]) => { n++; return (inner.getDocument as any)(...a) }, queryPage: (...a: any[]) => { n++; return (inner.queryPage as any)(...a) } }, reads: () => n }
  }
  let partial: SanitizedDataset, finished: SanitizedDataset
  beforeAll(async () => {
    partial = await extractFirestoreMetadata({ source: createFakeFirestoreSource(mainWorld().collections), start: { projectId: PROJECT, environment: 'emulator', limits: { maxGalleriesPerRun: 2 } }, pseudonymKey: PSEUDO })
    expect(partial.extraction.firestore.state).toBe('in_progress')
    let d = partial
    while (d.extraction.firestore.state === 'in_progress') d = await extractFirestoreMetadata({ source: createFakeFirestoreSource(mainWorld().collections), resume: signArtifact('dataset', d, KEY), integrityKey: KEY, pseudonymKey: PSEUDO })
    finished = d
  })
  // `integrityKey` has NO default on purpose: an explicit undefined must reach the extractor as undefined.
  const resume = (src: FirestoreMetadataSource, resumeWith: unknown, integrityKey: any) => extractFirestoreMetadata({ source: src, resume: resumeWith, integrityKey, pseudonymKey: PSEUDO })

  it('a signed dataset resumes', async () => {
    const { src, reads } = counted()
    const out = await resume(src, JSON.parse(serializeSignedArtifact('dataset', partial, KEY)), KEY)
    expect(out.extraction.firestore.runs).toBe(2)
    expect(reads()).toBeGreaterThan(0)
  })
  it.each([
    ['an unsigned in-memory dataset (straight from a caller)', () => JSON.parse(JSON.stringify(partial)), KEY, /failed its integrity check — no integrity tag/],
    ['a dataset modified after signing', () => { const x = JSON.parse(JSON.stringify(signArtifact('dataset', partial, KEY))); x.records.galleries = []; return x }, KEY, /the content was modified/],
    ['a dataset signed with another key', () => signArtifact('dataset', partial, OTHER_INTEGRITY_KEY), KEY, /signed with a different integrity key/],
    ['a checkpoint tag on a dataset', () => signArtifact('checkpoint', partial, KEY), KEY, /is not a dataset/],
    ['a dataset whose tag was moved onto other content', () => ({ ...JSON.parse(JSON.stringify(partial)), datasetId: 'ds_forged_00000000', integrity: signArtifact('dataset', partial, KEY).integrity }), KEY, /the content was modified/],
    ['no integrity key at all', () => signArtifact('dataset', partial, KEY), undefined, /an integrity key is required/],
    ['an unusable integrity key', () => signArtifact('dataset', partial, KEY), new Uint8Array(8), /at least 32 bytes/],
    ['the pseudonymization key reused as the integrity key', () => signArtifact('dataset', partial, KEY), PSEUDO, /different from the pseudonymization key/],
  ])('Firestore resume refuses %s — BEFORE any source read', async (_l, input, key, msg) => {
    const { src, reads } = counted()
    await expect(resume(src, input(), key)).rejects.toThrow(msg)
    expect(reads()).toBe(0)
  })
  it('the error never contains the key', async () => {
    const { src } = counted()
    const e = await resume(src, signArtifact('dataset', partial, OTHER_INTEGRITY_KEY), KEY).catch((x: Error) => x.message)
    expect(String(e)).toMatch(/different integrity key/); expectNoKey(String(e))
  })

  const r2 = () => { const calls: string[] = []; return { calls, src: createFakeR2MetadataSource(mainWorld().r2, { onCall: (s, op, k) => calls.push(`${s}:${op}:${k}`) }) } }
  it('R2 extraction accepts a signed dataset', async () => {
    const { calls, src } = r2()
    const out = await extractR2Metadata({ source: src, dataset: JSON.parse(serializeSignedArtifact('dataset', finished, KEY)), integrityKey: KEY })
    expect(out.extraction.r2.state).toBe('complete')
    expect(calls.length).toBeGreaterThan(0)
  })
  it.each([
    ['an unsigned in-memory dataset', () => JSON.parse(JSON.stringify(finished)), KEY, /failed its integrity check — no integrity tag/],
    ['a dataset modified after signing', () => { const x = JSON.parse(JSON.stringify(signArtifact('dataset', finished, KEY))); x.limits.maxObjectsPerPrefix = 1; return x }, KEY, /the content was modified/],
    ['a dataset signed with another key', () => signArtifact('dataset', finished, OTHER_INTEGRITY_KEY), KEY, /signed with a different integrity key/],
    ['no integrity key', () => signArtifact('dataset', finished, KEY), undefined, /integrity key/],
  ])('R2 extraction refuses %s — BEFORE any storage call', async (_l, input, key, msg) => {
    const { calls, src } = r2()
    await expect(extractR2Metadata({ source: src, dataset: input(), integrityKey: key as any })).rejects.toThrow(msg)
    expect(calls).toEqual([])
  })
})
