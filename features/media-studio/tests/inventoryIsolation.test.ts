// RD-STORAGE-05 Phase 2C.2 — process-level isolation of the emulator-only inventory wrapper.
// Every test here runs the real code in a SEPARATE node process (jiti), so global patches never leak
// into the test runner. Proves: deliberate real Firebase / Google-auth / AWS / Sentry initialisation
// and every non-emulator connection are blocked; the CLI refuses production, preview, .env.local,
// credentials and real R2 configuration; and start → interrupt → resume → merge → plan works
// end-to-end against a loopback emulator stand-in with no write request ever sent.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TEST_INTEGRITY_KEY, runInventoryCli, seedImportMarker } from './helpers/integrityTestKey'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { simpleEvents, buildWorld } from './helpers/inventoryWorld'
import { inventoryNodeSupported as nodeSupportedForGuards } from '@/features/media-studio/inventory/inventoryGuards'
// RD-STORAGE Commit 1 — the guard refuses to install on Node < 22.15 (module.registerHooks); skip, do not fail.
const NODE_OK = nodeSupportedForGuards()

const repo = process.cwd()
const jiti = path.join(repo, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
const PROJECT = 'demo-rdinv-test'
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-inv-iso-'))
// RD-STORAGE Commit 1 — a harmless STAND-IN named .env.local (one dummy variable). Passing the repository's real
// .env.local made Node load the developer's live configuration into the child process, and on a fresh clone / CI (no
// .env.local) Node exited before the script could refuse. The refusal under test is the same.
const ENV_LOCAL_STANDIN = path.join(tmp, '.env.local')
fs.writeFileSync(ENV_LOCAL_STANDIN, 'RD_TEST_STANDIN_ONLY=1\n')

/** A deliberately MINIMAL child environment: nothing from the runner's (or the user's) shell leaks in. */
const baseEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const keep = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'ComSpec']
  const env = {} as NodeJS.ProcessEnv
  for (const k of keep) if (process.env[k]) env[k] = process.env[k]
  return { ...env, JITI_TSCONFIG_PATHS: path.join(repo, 'tsconfig.json'), ...extra }
}

// P2.3 A3 — with `key`, the CLI gets an IPC channel and the integrity key is handed over in memory.
const run = (script: string, args: string[], env: NodeJS.ProcessEnv, key?: Uint8Array) => runInventoryCli(jiti, repo, script, args, env, key)

// An OUTER tripwire, independent of the wrapper's own guards (loaded with --require before anything).
const outerGuard = path.join(tmp, 'outer-guard.cjs')
fs.writeFileSync(outerGuard, `
  const Module = require('module'); const net = require('net'); const tls = require('tls')
  const origLoad = Module._load
  Module._load = function (req, ...rest) {
    if (/^(firebase-admin|firebase|@firebase|@google-cloud|google-auth-library|gcp-metadata|@aws-sdk|@smithy|@sentry)(\\/|$)/.test(req)) throw new Error('OUTER_TRIPWIRE: loaded ' + req)
    return origLoad.call(this, req, ...rest)
  }
  const oc = net.connect
  net.connect = net.createConnection = function (...a) {
    const o = typeof a[0] === 'object' ? a[0] : { port: a[0], host: a[1] }
    if (!['127.0.0.1', 'localhost', '::1'].includes(o.host || 'localhost')) throw new Error('OUTER_TRIPWIRE: network ' + o.host)
    return oc.apply(this, a)
  }
  tls.connect = () => { throw new Error('OUTER_TRIPWIRE: tls') }
  process.stderr.write('OUTER_GUARD_ACTIVE\\n')
`)
const guardedEnv = (extra: Record<string, string> = {}) => baseEnv({ NODE_OPTIONS: `--require "${outerGuard.split(path.sep).join('/')}"`, ...extra })

let server: FakeFirestoreRest
let fixtureFile: string
beforeAll(async () => {
  const w = buildWorld(simpleEvents(5).map((e, i) => (i % 2 ? { ...e, assets: [{ publish: [], confirm: [] }] } : e)))
  server = await startFakeFirestoreRest(PROJECT, w.collections)
  fixtureFile = path.join(tmp, 'storage-fixture.json')
  fs.writeFileSync(fixtureFile, JSON.stringify(w.fixture))
  await seedImportMarker(server, PROJECT, JSON.stringify(w.fixture))          // RD-STORAGE Commit 1 — as the importer writes it
  server.requests.length = 0                                                   // the refusal tests assert NO request reaches the emulator
})
afterAll(async () => { await server?.close() })

const identityArgs = () => ['--emulator', '--firestore-emulator-host', server.hostPort, '--project', PROJECT, '--storage', 'fake', '--storage-fixture', fixtureFile]

describe.skipIf(!NODE_OK)('2C.2 · deliberate real initialisation and network access are blocked (child process)', () => {
  it('Firebase Admin, ADC fallback, AWS S3 client, presigner, Sentry, credential-bearing modules and every non-emulator connection', async () => {
    const r = await run('features/media-studio/tests/fixtures/inventoryTripwireProbe.ts', [], baseEnv())
    const line = r.stdout.split('\n').find(l => l.startsWith('PROBE_RESULT '))
    expect(line, r.stdout + r.stderr).toBeDefined()
    const { results, control } = JSON.parse(line!.slice('PROBE_RESULT '.length)) as { results: Record<string, string>; control: string }
    const notBlocked = Object.entries(results).filter(([k, v]) => !k.startsWith('CONTROL') && v !== 'BLOCKED')
    expect(notBlocked, JSON.stringify(notBlocked)).toEqual([])
    expect(Object.keys(results).length).toBeGreaterThanOrEqual(28)
    expect(results['CONTROL fetch emulator']).toBe('ALLOWED')
    expect(control).toBe('emulator-ok')
  }, 120_000)
})

describe.skipIf(!NODE_OK)('2C.2 · the wrapper CLI refuses unsafe configuration (exit 2, before any module or connection)', () => {
  const out = () => path.join(tmp, `out-${Math.random().toString(36).slice(2)}`)
  const cases: Array<[string, () => string[], Record<string, string>, RegExp]> = [
    ['missing --emulator',                     () => identityArgs().slice(1).concat('--out-dir', out()), {}, /pass --emulator/],
    ['production Firestore host',              () => [...identityArgs().map(a => (a === server.hostPort ? 'firestore.googleapis.com:443' : a)), '--out-dir', out()], {}, /loopback host:port/],
    ['production project',                     () => [...identityArgs().map(a => (a === PROJECT ? 'registerdesk-c91a3' : a)), '--out-dir', out()], {}, /dedicated inventory emulator project/],
    ['shared development project',             () => [...identityArgs().map(a => (a === PROJECT ? 'demo-registerdesk' : a)), '--out-dir', out()], {}, /dedicated inventory emulator project/],
    ['real storage requested',                 () => [...identityArgs().map(a => (a === 'fake' ? 'r2' : a)), '--out-dir', out()], {}, /--storage fake is required/],
    ['--env-file .env.local',                  () => [...identityArgs(), '--env-file', ENV_LOCAL_STANDIN, '--out-dir', out()], {}, /environment files are never loaded/],
    ['fixture pointing at .env.local',         () => [...identityArgs().map(a => (a === fixtureFile ? path.join(repo, '.env.local') : a)), '--out-dir', out()], {}, /\.env file/],
    ['VERCEL_ENV=production',                  () => [...identityArgs(), '--out-dir', out()], { VERCEL_ENV: 'production' }, /VERCEL_ENV is "production"/],
    ['VERCEL_ENV=preview',                     () => [...identityArgs(), '--out-dir', out()], { VERCEL_ENV: 'preview' }, /VERCEL_ENV is "preview"/],
    ['application env loaded (.env.local)',    () => [...identityArgs(), '--out-dir', out()], { NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'registerdesk-c91a3', TICKET_SECRET: 'x' }, /must not be loaded|refused/],
    ['service-account key',                    () => [...identityArgs(), '--out-dir', out()], { FIREBASE_SERVICE_ACCOUNT_KEY: 'eyJ4Ijoi' }, /FIREBASE_SERVICE_ACCOUNT_KEY/],
    ['credential file (ADC)',                  () => [...identityArgs(), '--out-dir', out()], { GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\sa.json' }, /GOOGLE_APPLICATION_CREDENTIALS/],
    ['real R2 credentials',                    () => [...identityArgs(), '--out-dir', out()], { R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'y' }, /R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY/],
    ['R2 public domain',                       () => [...identityArgs(), '--out-dir', out()], { R2_PUBLIC_URL: 'https://media.example.com' }, /R2_PUBLIC_URL/],
    ['Sentry DSN',                             () => [...identityArgs(), '--out-dir', out()], { SENTRY_DSN: 'https://k@o.ingest.sentry.io/1' }, /SENTRY_DSN/],
    ['output inside the repository',           () => [...identityArgs(), '--out-dir', path.join(repo, 'tmp-inventory-out')], {}, /outside the repository/],
    ['limits changed on resume',               () => [...identityArgs(), '--resume', path.join(tmp, 'x.checkpoint.json'), '--max-events', '5'], {}, /cannot be changed on resume/],
    ['unknown flag (no production switch)',    () => [...identityArgs(), '--out-dir', out(), '--production'], {}, /unknown argument/],
  ]
  it('every unsafe configuration is refused', async () => {
    const results = await Promise.all(cases.map(async ([name, args, env, msg]) => ({ name, msg, r: await run('scripts/inventory-emulator.ts', args(), baseEnv(env)) })))
    for (const { name, msg, r } of results) {
      expect(r.status, `${name}: ${r.stdout}${r.stderr}`).toBe(2)
      expect(r.stderr, name).toMatch(msg)
      expect(r.stderr + r.stdout, name).not.toMatch(/eyJ4Ijoi|ingest\.sentry|media\.example/)     // values are never echoed
    }
    expect(fs.existsSync(path.join(repo, 'tmp-inventory-out'))).toBe(false)
    expect(server.requests).toEqual([])                                                       // nothing was contacted
  }, 180_000)
})

describe.skipIf(!NODE_OK)('2C.2 · end to end in child processes: start → interrupt → resume → merge → plan', () => {
  it('runs against the loopback emulator stand-in only, never sends a write, and produces a READY dry-run plan', async () => {
    const outDir = path.join(tmp, 'scan')
    const first = await run('scripts/inventory-emulator.ts', [...identityArgs(), '--out-dir', outDir, '--max-events', '2', '--page-size', '2'], guardedEnv(), TEST_INTEGRITY_KEY)
    expect(first.stderr).toContain('OUTER_GUARD_ACTIVE')
    expect(first.stderr).not.toMatch(/TRIPWIRE/)
    expect(first.status, first.stdout + first.stderr).toBe(1)                 // interrupted after one segment: more to do
    expect(first.stdout).toContain('NOT APPROVED FOR PRODUCTION')
    const cpPath = /resume with: --resume (.+\.checkpoint\.json)/.exec(first.stdout)?.[1]
    expect(cpPath).toBeDefined()

    const resumed = await run('scripts/inventory-emulator.ts', [...identityArgs(), '--resume', cpPath!, '--max-segments', '10'], guardedEnv(), TEST_INTEGRITY_KEY)
    expect(resumed.stderr).not.toMatch(/TRIPWIRE/)
    expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0)
    expect(resumed.stdout).toMatch(/state: covered · segments 3 · events inspected 5/)
    const cp = JSON.parse(fs.readFileSync(cpPath!, 'utf8'))
    expect(cp.segments.map((s: { eventsInspected: number }) => s.eventsInspected)).toEqual([2, 2, 1])

    // a resume of a finished scan is refused
    const again = await run('scripts/inventory-emulator.ts', [...identityArgs(), '--resume', cpPath!], baseEnv(), TEST_INTEGRITY_KEY)
    expect(again.status).toBe(2)
    expect(again.stderr).toMatch(/nothing to resume/)

    const merged = path.join(tmp, 'merged.json')
    const m = await run('scripts/merge-reconcile-reports.ts', ['--offline', '--checkpoint', cpPath!, '--output', merged], guardedEnv(), TEST_INTEGRITY_KEY)
    expect(m.stderr).not.toMatch(/TRIPWIRE/)
    expect(m.status, m.stdout + m.stderr).toBe(0)
    expect(m.stdout).toMatch(/merged report COMPLETE/)
    const mr = JSON.parse(fs.readFileSync(merged, 'utf8'))
    expect(mr.counts.events).toBe(5)
    expect(mr.inventory).toHaveLength(10)

    const planOut = path.join(tmp, 'plan.json')
    const p = await run('scripts/plan-public-backfill.ts', ['--dry-run', '--input', merged, '--output', planOut], guardedEnv(), TEST_INTEGRITY_KEY)
    expect(p.status, p.stdout + p.stderr).toBe(0)
    const plan = JSON.parse(fs.readFileSync(planOut, 'utf8'))
    expect(plan.label).toBe('DRY-RUN PLAN ONLY — NO WRITES AUTHORIZED')
    expect(plan.counts.byClass.COPY_REQUIRED).toBe(4)                       // events 2 and 4 have no public copies
    expect(plan.bytes.knownToCopy).toBe(2 * (400_000 + 30_000))
    expect(plan.source.environment).toMatchObject({ deploymentEnv: 'emulator', projectId: PROJECT })

    // no write endpoint was ever requested; every request was a document GET or :runQuery with the emulator bypass
    expect(server.refused).toEqual([])
    expect(server.requests.length).toBeGreaterThan(0)
    expect(server.requests.every(q => (q.method === 'GET' || (q.method === 'POST' && q.path.endsWith(':runQuery'))) && q.auth === 'Bearer owner')).toBe(true)

    // tampering with a segment report is detected by the merge
    const seg = path.join(path.dirname(cpPath!), cp.segments[1].reportFile)
    fs.appendFileSync(seg, ' ')
    const bad = await run('scripts/merge-reconcile-reports.ts', ['--offline', '--checkpoint', cpPath!, '--output', path.join(tmp, 'merged2.json')], baseEnv(), TEST_INTEGRITY_KEY)
    expect(bad.status).toBe(2)
    expect(bad.stderr).toMatch(/altered since the checkpoint/)
    const noOffline = await run('scripts/merge-reconcile-reports.ts', ['--checkpoint', cpPath!, '--output', path.join(tmp, 'merged3.json')], baseEnv())
    expect(noOffline.status).toBe(2)
  }, 240_000)
})
