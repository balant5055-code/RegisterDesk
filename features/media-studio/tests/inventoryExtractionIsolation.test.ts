// RD-STORAGE-07 Phase 2C.4 — process-level proofs for the extraction pipeline (child processes):
// tripwires (Firebase Admin, Google credential lookup, AWS/R2, Sentry, network, DNS, signed URLs,
// object content), importer refusals, and the full CLI chain
//   import → inventory (interrupted + resumed) → merge (authenticated by checkpoint hashes) → plan
// with every file AND every line of stdout/stderr checked for sensitive values.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractFirestoreMetadata } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { extractR2Metadata } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { createFakeFirestoreCounter, createFakeFirestoreSource, createFakeR2MetadataSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { serializeSignedArtifact } from '@/features/media-studio/inventory/integrity'
import { TEST_INTEGRITY_KEY, runInventoryCli, sealDataset } from './helpers/integrityTestKey'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { CANARY, SIZE, mainWorld } from './helpers/extractionWorld'
import { inventoryNodeSupported as nodeSupportedForGuards } from '@/features/media-studio/inventory/inventoryGuards'
// RD-STORAGE Commit 1 — the guard refuses to install on Node < 22.15 (module.registerHooks); skip, do not fail.
const NODE_OK = nodeSupportedForGuards()

const repo = process.cwd()
const jiti = path.join(repo, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
const PROJECT = 'demo-rdinv-test'
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-2c4-iso-'))
// RD-STORAGE Commit 1 — a harmless STAND-IN named .env.local (one dummy variable). Passing the repository's real
// .env.local made Node load the developer's live configuration into the child process, and on a fresh clone / CI (no
// .env.local) Node exited before the script could refuse. The refusal under test is the same.
const ENV_LOCAL_STANDIN = path.join(tmp, '.env.local')
fs.writeFileSync(ENV_LOCAL_STANDIN, 'RD_TEST_STANDIN_ONLY=1\n')
const baseEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env = {} as NodeJS.ProcessEnv
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'ComSpec']) if (process.env[k]) env[k] = process.env[k]
  return { ...env, JITI_TSCONFIG_PATHS: path.join(repo, 'tsconfig.json'), ...extra }
}
const outerGuard = path.join(tmp, 'outer-guard.cjs')
fs.writeFileSync(outerGuard, `
  const Module = require('module'); const net = require('net'); const tls = require('tls')
  const ol = Module._load
  Module._load = function (r, ...a) { if (/^(firebase-admin|firebase|@firebase|@google-cloud|google-auth-library|gcp-metadata|@aws-sdk|@smithy|@sentry)(\\/|$)/.test(r)) throw new Error('OUTER_TRIPWIRE ' + r); return ol.call(this, r, ...a) }
  const oc = net.connect
  net.connect = net.createConnection = function (...a) { const o = typeof a[0] === 'object' ? a[0] : { port: a[0], host: a[1] }; if (!['127.0.0.1', 'localhost', '::1'].includes(o.host || 'localhost')) throw new Error('OUTER_TRIPWIRE net ' + o.host); return oc.apply(this, a) }
  tls.connect = () => { throw new Error('OUTER_TRIPWIRE tls') }
  process.stderr.write('OUTER_GUARD_ACTIVE\\n')
`)
const guarded = (extra: Record<string, string> = {}) => baseEnv({ NODE_OPTIONS: `--require "${outerGuard.split(path.sep).join('/')}"`, ...extra })
// P2.3 A3 — with `key`, the CLI gets an IPC channel and the integrity key is handed over in memory.
const run = (script: string, args: string[], env: NodeJS.ProcessEnv, key?: Uint8Array) => runInventoryCli(jiti, repo, script, args, env, key)

let datasetFile: string, incompleteFile: string, sensitiveFile: string
let server: FakeFirestoreRest
beforeAll(async () => {
  const w = mainWorld()
  const src = createFakeFirestoreSource(w.collections)
  const counter = createFakeFirestoreCounter(w.collections)                                // P2.3 WP-10
  let d = await extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'emulator', limits: { maxGalleriesPerRun: 3 } }, counter })
  while (d.extraction.firestore.state === 'in_progress') d = await extractFirestoreMetadata({ source: src, resume: sealDataset(JSON.parse(JSON.stringify(d))), integrityKey: TEST_INTEGRITY_KEY, counter })
  d = await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY })
  datasetFile = path.join(tmp, 'dataset.json'); fs.writeFileSync(datasetFile, serializeSignedArtifact('dataset', d, TEST_INTEGRITY_KEY))
  const inc = await extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'emulator', limits: { maxRecords: 6 } } })
  incompleteFile = path.join(tmp, 'incomplete.json'); fs.writeFileSync(incompleteFile, serializeSignedArtifact('dataset', await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2), dataset: sealDataset(inc), integrityKey: TEST_INTEGRITY_KEY }), TEST_INTEGRITY_KEY))
  const sens = JSON.parse(JSON.stringify(d)); sens.records.mediaAssets[0].renditions.medium.etag = 'canary.leak@example.com'
  sensitiveFile = path.join(tmp, 'sensitive.json'); fs.writeFileSync(sensitiveFile, serializeSignedArtifact('dataset', sens, TEST_INTEGRITY_KEY))
  server = await startFakeFirestoreRest(PROJECT, {}, { writable: true })
})
afterAll(async () => { await server?.close() })

describe.skipIf(!NODE_OK)('2C.4 · tripwires in a separate process', () => {
  it('extraction modules load under the guards; every real-client, credential, network, URL and content attempt is blocked', async () => {
    const r = await run('features/media-studio/tests/fixtures/extractionTripwireProbe.ts', [], baseEnv())
    const line = r.stdout.split('\n').find(l => l.startsWith('PROBE_RESULT '))
    expect(line, r.stdout + r.stderr).toBeDefined()
    const results = JSON.parse(line!.slice('PROBE_RESULT '.length)) as Record<string, string>
    expect(results['LOADED extraction modules']).toBe('ALLOWED')
    const notBlocked = Object.entries(results).filter(([k, v]) => !k.startsWith('LOADED') && v !== 'BLOCKED')
    expect(notBlocked, JSON.stringify(notBlocked)).toEqual([])
    expect(Object.keys(results).length).toBeGreaterThanOrEqual(21)
  }, 120_000)
})

describe.skipIf(!NODE_OK)('2C.4 · the importer refuses unsafe targets, environments and datasets', () => {
  it('every unsafe invocation exits 2 without contacting anything', async () => {
    const id = (host = '127.0.0.1:18099', project = PROJECT) => ['--emulator', '--firestore-emulator-host', host, '--project', project, '--fixture-out', path.join(tmp, `fx-${Math.random().toString(36).slice(2)}.json`)]
    const cases: Array<[string, string[], Record<string, string>, RegExp]> = [
      ['missing --emulator', [...id().slice(1), '--dataset', datasetFile], {}, /pass --emulator/],
      ['non-loopback host', [...id('firestore.googleapis.com:443'), '--dataset', datasetFile], {}, /loopback/],
      ['production project', [...id(undefined, 'registerdesk-c91a3'), '--dataset', datasetFile], {}, /dedicated inventory emulator project/],
      ['shared development project', [...id(undefined, 'demo-registerdesk'), '--dataset', datasetFile], {}, /dedicated inventory emulator project/],
      ['--env-file', [...id(), '--env-file', ENV_LOCAL_STANDIN, '--dataset', datasetFile], {}, /environment files/],
      ['VERCEL_ENV=production', [...id(), '--dataset', datasetFile], { VERCEL_ENV: 'production' }, /VERCEL_ENV is "production"/],
      ['service-account key', [...id(), '--dataset', datasetFile], { FIREBASE_SERVICE_ACCOUNT_KEY: 'eyJ4' }, /FIREBASE_SERVICE_ACCOUNT_KEY/],
      ['credential file', [...id(), '--dataset', datasetFile], { GOOGLE_APPLICATION_CREDENTIALS: 'C:\\k.json' }, /GOOGLE_APPLICATION_CREDENTIALS/],
      ['R2 credentials', [...id(), '--dataset', datasetFile], { R2_ACCESS_KEY_ID: 'x' }, /R2_ACCESS_KEY_ID/],
      ['dataset inside the repository', [...id(), '--dataset', path.join(repo, 'package.json')], {}, /outside the repository/],
      ['incomplete dataset without the test-only override', [...id(), '--dataset', incompleteFile], {}, /incomplete/],
      ['dataset with a sensitive value', [...id(), '--dataset', sensitiveFile], {}, /looks like contact data/],
    ]
    const results = await Promise.all(cases.map(async ([name, args, env, msg]) => ({ name, msg, r: await run('scripts/import-inventory-dataset.ts', args, baseEnv(env), TEST_INTEGRITY_KEY) })))
    for (const { name, msg, r } of results) {
      expect(r.status, `${name}: ${r.stdout}${r.stderr}`).toBe(2)
      expect(r.stderr, name).toMatch(msg)
      expect(r.stdout + r.stderr, name).not.toMatch(CANARY)
      expect(r.stdout + r.stderr, name).not.toMatch(/eyJ4/)
    }
    expect(server.requests).toEqual([])
  }, 240_000)
})

describe.skipIf(!NODE_OK)('P2.3 A1.1 · the importer refuses an oversized dataset before reading or parsing it', () => {
  it('256 MiB + 1 byte → exit 2 with the size message; the file is never opened or read and JSON.parse never runs on it', async () => {
    const LIMIT = 256 * 1024 * 1024
    const marker = 'A11-OVERSIZE-CONTENT-MARKER'
    const big = path.join(tmp, 'a11-oversized-dataset.json')
    const small = path.join(tmp, 'a11-small-invalid-dataset.json')
    const probe = path.join(tmp, 'a11-read-probe.cjs')
    const probeLog = path.join(tmp, 'a11-read-probe.log')
    const fixtures = () => fs.readdirSync(tmp).filter(f => f.startsWith('fx-a11-'))
    try {
      // Efficient: write a short marker at offset 0, then extend with ftruncate — nothing is allocated in memory.
      const fd = fs.openSync(big, 'w')
      try { fs.writeSync(fd, `{"kind":"${marker}`); fs.ftruncateSync(fd, LIMIT + 1) } finally { fs.closeSync(fd) }
      expect(fs.statSync(big).size).toBe(LIMIT + 1)
      fs.writeFileSync(small, `{"kind":"${marker}" not json`)

      // Child-process instrumentation (preloaded with --require, like the outer guard): records every open/read
      // of the two dataset files and every JSON.parse of large or marked input. stat() is metadata, not content.
      fs.writeFileSync(probe, `
        const fs = require('fs'); const path = require('path'); const { fileURLToPath } = require('url')
        const log = process.env.A11_PROBE_LOG, marker = process.env.A11_MARKER
        const watch = JSON.parse(process.env.A11_WATCH).map(p => path.resolve(p).toLowerCase())
        const hit = p => { try { const s = p instanceof URL ? fileURLToPath(p) : Buffer.isBuffer(p) ? p.toString() : p; return typeof s === 'string' && watch.includes(path.resolve(s).toLowerCase()) } catch { return false } }
        const rec = line => fs.appendFileSync(log, line + '\\n')
        for (const m of ['openSync', 'open', 'readFileSync', 'readFile', 'createReadStream']) { const o = fs[m]; fs[m] = function (p, ...a) { if (hit(p)) rec('READ fs.' + m); return o.call(this, p, ...a) } }
        for (const m of ['open', 'readFile']) { const o = fs.promises[m]; fs.promises[m] = function (p, ...a) { if (hit(p)) rec('READ fs.promises.' + m); return o.call(this, p, ...a) } }
        const parse = JSON.parse
        JSON.parse = function (t, ...a) { const s = typeof t === 'string' ? t : String(t); if (s.length > 1048576 || s.includes(marker)) rec('PARSE ' + s.length); return parse.call(this, t, ...a) }
        process.stderr.write('A11_PROBE_ACTIVE\\n')
      `)
      const env = baseEnv({
        NODE_OPTIONS: `--require "${probe.split(path.sep).join('/')}"`,
        A11_PROBE_LOG: probeLog, A11_MARKER: marker, A11_WATCH: JSON.stringify([big, small]),
      })
      const args = (dataset: string) => ['--emulator', '--firestore-emulator-host', '127.0.0.1:18099', '--project', PROJECT, '--dataset', dataset, '--fixture-out', path.join(tmp, `fx-a11-${Math.random().toString(36).slice(2)}.json`)]
      const probed = () => (fs.existsSync(probeLog) ? fs.readFileSync(probeLog, 'utf8').split('\n').filter(Boolean) : [])

      // Positive control: the same instrumentation DOES record the read and the parse of a small invalid dataset.
      const control = await run('scripts/import-inventory-dataset.ts', args(small), env)
      expect(control.stderr).toContain('A11_PROBE_ACTIVE')
      expect(control.status, control.stdout + control.stderr).toBe(2)
      expect(control.stderr).toContain('Refusing to import: the dataset cannot be read as JSON.')
      expect(probed().some(l => l.startsWith('READ '))).toBe(true)
      expect(probed().some(l => l.startsWith('PARSE '))).toBe(true)
      fs.rmSync(probeLog, { force: true })

      // The oversized dataset: refused from file metadata alone.
      const r = await run('scripts/import-inventory-dataset.ts', args(big), env)
      expect(r.stderr).toContain('A11_PROBE_ACTIVE')
      expect(r.status, r.stdout + r.stderr).toBe(2)
      expect(r.stderr).toContain(`Refusing to import: dataset: larger than the maximum of ${LIMIT} bytes.`)
      expect(r.stdout + r.stderr).not.toContain(marker)
      expect(probed()).toEqual([])                                                      // never opened, read or parsed
      expect(fixtures()).toEqual([])                                                    // nothing was written
    } finally {
      for (const f of [big, small, probe, probeLog, ...fixtures().map(f => path.join(tmp, f))]) fs.rmSync(f, { force: true })
    }
  }, 180_000)
})

describe.skipIf(!NODE_OK)('2C.4 · full CLI chain in child processes, with leak checks on every artefact and log line', () => {
  it('import → inventory (interrupted + resumed) → authenticated merge → dry-run plan', async () => {
    const logs: string[] = []
    const fixture = path.join(tmp, 'fixture.json')
    const imp = await run('scripts/import-inventory-dataset.ts', ['--emulator', '--firestore-emulator-host', server.hostPort, '--project', PROJECT, '--dataset', datasetFile, '--fixture-out', fixture], guarded(), TEST_INTEGRITY_KEY)
    logs.push(imp.stdout, imp.stderr)
    expect(imp.stderr).toContain('OUTER_GUARD_ACTIVE'); expect(imp.stderr).not.toMatch(/TRIPWIRE/)
    expect(imp.status, imp.stdout + imp.stderr).toBe(1)                  // imported; INVALID_FIELD_VALUE → investigation required
    expect(imp.stdout).toMatch(/written: galleries 7 · events 6 · settings 2 · businessConfiguration 1 · assets 10/)
    expect(imp.stdout).toMatch(/dataset findings: (UNKNOWN_SOURCE_FIELD 1 · INVALID_FIELD_VALUE 1|INVALID_FIELD_VALUE 1 · UNKNOWN_SOURCE_FIELD 1)/)
    const again = await run('scripts/import-inventory-dataset.ts', ['--emulator', '--firestore-emulator-host', server.hostPort, '--project', PROJECT, '--dataset', datasetFile, '--fixture-out', path.join(tmp, 'fx2.json')], baseEnv(), TEST_INTEGRITY_KEY)
    expect(again.status).toBe(2); expect(again.stderr).toMatch(/already holds inventory data/)

    const idArgs = ['--emulator', '--firestore-emulator-host', server.hostPort, '--project', PROJECT, '--storage', 'fake', '--storage-fixture', fixture]
    const scanDir = path.join(tmp, 'scan')
    const s1 = await run('scripts/inventory-emulator.ts', [...idArgs, '--out-dir', scanDir, '--max-events', '2'], guarded(), TEST_INTEGRITY_KEY)
    logs.push(s1.stdout, s1.stderr)
    expect(s1.status, s1.stdout + s1.stderr).toBe(1)
    const cp = /resume with: --resume (.+\.checkpoint\.json)/.exec(s1.stdout)![1]
    const s2 = await run('scripts/inventory-emulator.ts', [...idArgs, '--resume', cp, '--max-segments', '10'], guarded(), TEST_INTEGRITY_KEY)
    logs.push(s2.stdout, s2.stderr)
    expect(s2.status, s2.stdout + s2.stderr).toBe(0)
    expect(s2.stdout).toMatch(/state: covered · segments 3 · events inspected 6/)

    const merged = path.join(tmp, 'merged.json')
    const m = await run('scripts/merge-reconcile-reports.ts', ['--offline', '--checkpoint', cp, '--output', merged], guarded(), TEST_INTEGRITY_KEY)
    logs.push(m.stdout, m.stderr)
    expect(m.status, m.stdout + m.stderr).toBe(0)
    expect(m.stdout).toMatch(/merged report COMPLETE/)

    const planFile = path.join(tmp, 'plan.json')
    const p = await run('scripts/plan-public-backfill.ts', ['--dry-run', '--input', merged, '--output', planFile], guarded(), TEST_INTEGRITY_KEY)
    logs.push(p.stdout, p.stderr)
    expect(p.status).toBe(1)                                             // NOT_READY: two renditions need investigation
    const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'))
    expect(plan.counts.byClass).toEqual({ ALREADY_CONFIRMED: 2, COPY_REQUIRED: 4, CONFIRMATION_REQUIRED: 0, INVESTIGATION_REQUIRED: 2, NOT_ELIGIBLE: 12, PUBLIC_STORAGE_UNAVAILABLE: 0 })
    expect(plan.bytes.knownToCopy).toBe(SIZE.medium + 3 * SIZE.thumbnail)

    // leak check: every file produced, the emulator contents, and every log line
    const produced = fs.readdirSync(tmp, { recursive: true }).map(f => path.join(tmp, String(f))).filter(f => fs.statSync(f).isFile() && !f.endsWith('.cjs') && !/(sensitive)\.json$/.test(f))
    expect(produced.length).toBeGreaterThan(8)
    for (const f of produced) expect(fs.readFileSync(f, 'utf8'), path.basename(f)).not.toMatch(CANARY)
    expect(JSON.stringify(server.data)).not.toMatch(CANARY)
    for (const l of logs) { expect(l).not.toMatch(CANARY); expect(l).not.toMatch(/TRIPWIRE/) }
    // only document GETs, :runQuery and seed PATCHes ever reached the emulator stand-in
    expect(server.refused).toEqual([])
    expect(server.requests.every(r => r.method === 'GET' || r.method === 'PATCH' || (r.method === 'POST' && r.path.endsWith(':runQuery')))).toBe(true)
  }, 300_000)
})
