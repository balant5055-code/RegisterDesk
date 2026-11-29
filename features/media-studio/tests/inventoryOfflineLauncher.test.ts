// P2.3 WP-5 (K-3) — the restricted offline launcher. The REAL four tools run in child processes, started ONLY through
// the launcher core (runOfflineTool), against the in-process fake Firestore REST server — no emulator, no network,
// no production. Proven: key hand-over to each tool; wrong / invalid keys refused (and a mismatched resume); IPC failure,
// spawn failure and interruption handled with the child cleaned up; nothing but `node <jiti> <fixed script>` can be
// started; and no rendering of the key reaches arguments, the environment, any log line or any output file.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import {
  OFFLINE_TOOLS, OfflineLauncherRefusal, checkLauncherEnvironment, checkToolArgs, keyForms, resolveOfflineTool, runOfflineTool, type OfflineTool,
} from '@/features/media-studio/inventory/offlineLauncher'
import { extractFirestoreMetadata } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { extractR2Metadata } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { createFakeFirestoreCounter, createFakeFirestoreSource, createFakeR2MetadataSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY } from '@/features/media-studio/inventory/extraction/pseudonym'
import { serializeSignedArtifact } from '@/features/media-studio/inventory/integrity'
import { OTHER_INTEGRITY_KEY, TEST_INTEGRITY_KEY, runInventoryCli, sealDataset } from './helpers/integrityTestKey'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { mainWorld } from './helpers/extractionWorld'

/* eslint-disable @typescript-eslint/no-explicit-any */
const repo = process.cwd()
const PROJECT = 'demo-rdinv-test'
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-wp5-launcher-'))
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }) })
const baseEnv = (extra: Record<string, string> = {}): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'ComSpec']) if (process.env[k]) env[k] = process.env[k] as string
  return { ...env, ...extra }
}
/** Every rendering of the test key — including its raw text (the test key is printable). */
const leakForms = (k: Uint8Array) => [...keyForms(k), Buffer.from(k).toString('latin1')]
type Spawned = { cmd: string; args: readonly string[]; env: Record<string, unknown>; stdio: unknown; shell: unknown; child: ChildProcess }
function recordingSpawn(into: Spawned[]) {
  return (cmd: string, args: readonly string[], opts: SpawnOptions) => { const child = spawn(cmd, args, opts); into.push({ cmd, args, env: { ...(opts.env as object) }, stdio: opts.stdio, shell: opts.shell, child }); return child }
}
const launch = (tool: OfflineTool, args: string[], spawned: Spawned[], key = TEST_INTEGRITY_KEY, extra: Partial<Parameters<typeof runOfflineTool>[0]> = {}) =>
  runOfflineTool({ tool, args, key, repoRoot: repo, env: baseEnv(), stdio: 'pipe', spawnImpl: recordingSpawn(spawned), ...extra })

let datasetFile: string
let server: FakeFirestoreRest
beforeAll(async () => {
  const w = mainWorld()
  const src = createFakeFirestoreSource(w.collections)
  const counter = createFakeFirestoreCounter(w.collections)
  let d = await extractFirestoreMetadata({ source: src, start: { projectId: PROJECT, environment: 'emulator' }, counter })
  d = await extractR2Metadata({ source: createFakeR2MetadataSource(w.r2), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY })
  datasetFile = path.join(tmp, 'dataset.json'); fs.writeFileSync(datasetFile, serializeSignedArtifact('dataset', d, TEST_INTEGRITY_KEY))
  server = await startFakeFirestoreRest(PROJECT, {}, { writable: true })
})
afterAll(async () => { await server?.close() })

// ═══ 1. only four fixed tools; non-secret arguments; a clean environment ═══════
describe('WP-5 · the launcher starts exactly one of four fixed tools — nothing else', () => {
  it('resolves only the four exact names; everything else is refused', () => {
    expect(Object.keys(OFFLINE_TOOLS).sort()).toEqual(['import', 'merge', 'plan', 'scan'])
    for (const t of ['import', 'scan', 'merge', 'plan']) expect(resolveOfflineTool(t)).toBe(t)
    for (const bad of ['node', 'IMPORT', 'import ', ' scan', 'scripts/import-inventory-dataset.ts', '../scripts/x.ts', 'C:\\Windows\\System32\\cmd.exe', '/bin/sh', 'import;rm -rf /', 'merge && calc',
      '__proto__', 'toString', 'constructor', 'hasOwnProperty', '', null, undefined, 42, ['import']]) {
      expect(() => resolveOfflineTool(bad), String(bad)).toThrow(OfflineLauncherRefusal)
    }
  })
  it('tool arguments are non-secret: key-like options, control characters and the key itself are refused', () => {
    expect(checkToolArgs(['--offline', '--checkpoint', 'C:\\x\\a.checkpoint.json'])).toHaveLength(3)
    for (const bad of [['--integrity-key', 'aa'], ['--key=aa'], ['--pseudonym-key', 'x'], ['--token', 'x'], ['--hmac', 'x'], ['--secret'], ['--password=x'], ['a\u0000b'], ['a\nb'], ['x'.repeat(4097)], [1 as any], 'x' as any]) {
      expect(() => checkToolArgs(bad), JSON.stringify(bad).slice(0, 40)).toThrow(OfflineLauncherRefusal)
    }
    const forms = keyForms(TEST_INTEGRITY_KEY)
    for (const f of forms) {
      expect(() => checkToolArgs([`--output`, `C:\\out\\${f}.json`], forms)).toThrow(/contains the integrity key/)
      expect(() => checkToolArgs([f.toUpperCase()], forms)).toThrow(/contains the integrity key/)
    }
  })
  it('the environment: key- and token-like names refused; the key in any value refused; names only in messages', () => {
    expect(checkLauncherEnvironment(baseEnv())).toBeNull()
    for (const n of ['INVENTORY_INTEGRITY_KEY', 'RD_HMAC_SECRET', 'MY_PSEUDONYM', 'INVENTORY_KEY', 'GCLOUD_ACCESS_TOKEN', 'GITHUB_TOKEN', 'CLOUDSDK_AUTH_ACCESS_TOKEN_FILE']) {
      expect(checkLauncherEnvironment({ ...baseEnv(), [n]: 'canary-value' }), n).toMatch(new RegExp(n))
      expect(checkLauncherEnvironment({ ...baseEnv(), [n]: 'canary-value' })).not.toContain('canary-value')
    }
    const forms = keyForms(TEST_INTEGRITY_KEY)
    expect(checkLauncherEnvironment({ ...baseEnv(), SOME_VAR: `x${forms[1]}y` }, forms)).toMatch(/SOME_VAR contains the integrity key/)
  })
  it('an invalid key is refused BEFORE anything is spawned', async () => {
    const spawned: Spawned[] = []
    for (const bad of [new Uint8Array(31).fill(7), new Uint8Array(32), new Uint8Array(32).fill(9), FAKE_SOURCE_TEST_PSEUDONYM_KEY, new Uint8Array(Buffer.from('ab'.repeat(20))), 'not bytes' as any]) {
      await expect(launch('plan', ['--dry-run', '--input', 'x.json', '--output', path.join(tmp, 'never.json')], spawned, bad)).rejects.toThrow()
    }
    expect(spawned).toEqual([])
  })
  it('statically: only `node <jiti> <fixed script>`, never a shell, never exec; the key never enters spawn arguments or the environment', () => {
    const src = fs.readFileSync(path.join(repo, 'features/media-studio/inventory/offlineLauncher.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    expect(src).toMatch(/doSpawn\(process\.execPath, \[jitiCli, script, \.\.\.args\]/)
    expect(src).toMatch(/shell: false/)
    expect(src).not.toMatch(/shell: true|\bexec(Sync|File|FileSync)?\(|spawnSync|fork\(|eval\(|new Function/)
    const cli = fs.readFileSync(path.join(repo, 'scripts/inventory-offline.ts'), 'utf8').replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, '')
    expect(cli).not.toMatch(/process\.env\.[A-Z_]*(KEY|SECRET|TOKEN)|--key\b|--integrity|readFileSync/)
    expect(cli.indexOf('resolveOfflineTool(')).toBeLessThan(cli.indexOf('promptHidden('))               // refusals before the prompt
    // P2.3 WP-7 (L3) — the cancellation signal exists before the key prompt, and the prompt observes it
    expect(cli.indexOf('const controller = new AbortController()')).toBeLessThan(cli.indexOf('promptHidden('))
    expect(cli.indexOf("process.on('SIGTERM', onSignal)")).toBeLessThan(cli.indexOf('promptHidden('))
    expect(cli).toMatch(/promptHidden\('Integrity key \(hex or base64, hidden\): ', \{ input: process\.stdin, output: process\.stderr \}, \{ signal: controller\.signal \}\)/)
  })
})

// ═══ 2. the real tools, through the launcher ═══════════════════════════════════
describe('WP-5 · the four real tools receive the key through the launcher (child processes)', () => {
  const spawned: Spawned[] = []
  const logs: string[] = []
  let fixture: string, cp: string, merged: string, planFile: string
  it('import → scan (interrupted) → resume → merge → plan: each tool asks for and receives the key over IPC', async () => {
    fixture = path.join(tmp, 'fixture.json')
    const imp = await launch('import', ['--emulator', '--firestore-emulator-host', server.hostPort, '--project', PROJECT, '--dataset', datasetFile, '--fixture-out', fixture], spawned)
    logs.push(imp.stdout!, imp.stderr!)
    expect(imp.status, imp.stdout! + imp.stderr!).toBe(1); expect(imp.keyRequested).toBe(true)
    expect(imp.stdout).toMatch(/written: galleries 7 · events 6/)

    const idArgs = ['--emulator', '--firestore-emulator-host', server.hostPort, '--project', PROJECT, '--storage', 'fake', '--storage-fixture', fixture]
    const s1 = await launch('scan', [...idArgs, '--out-dir', path.join(tmp, 'scan'), '--max-events', '2'], spawned)
    logs.push(s1.stdout!, s1.stderr!)
    expect(s1.status, s1.stdout! + s1.stderr!).toBe(1); expect(s1.keyRequested).toBe(true)
    cp = /resume with: --resume (.+\.checkpoint\.json)/.exec(s1.stdout!)![1]
    const s2 = await launch('scan', [...idArgs, '--resume', cp, '--max-segments', '10'], spawned)
    logs.push(s2.stdout!, s2.stderr!)
    expect(s2.status, s2.stdout! + s2.stderr!).toBe(0); expect(s2.stdout).toMatch(/state: covered/)

    merged = path.join(tmp, 'merged.json')
    const m = await launch('merge', ['--offline', '--checkpoint', cp, '--output', merged], spawned)
    logs.push(m.stdout!, m.stderr!)
    expect(m.status, m.stdout! + m.stderr!).toBe(0); expect(m.keyRequested).toBe(true); expect(m.stdout).toMatch(/merged report COMPLETE/)

    planFile = path.join(tmp, 'plan.json')
    const p = await launch('plan', ['--dry-run', '--input', merged, '--output', planFile], spawned)
    logs.push(p.stdout!, p.stderr!)
    expect(p.status, p.stdout! + p.stderr!).toBe(1); expect(p.keyRequested).toBe(true)          // NOT_READY (expected for this world)
    expect(JSON.parse(fs.readFileSync(planFile, 'utf8')).readiness).toBe('NOT_READY')
  }, 300_000)

  it('exactly `node <jiti> <fixed script> <args>` was spawned each time — no shell, an IPC slot, the fixed tsconfig', () => {
    expect(spawned.map(s => path.relative(repo, s.args[1] as string).split(path.sep).join('/'))).toEqual([OFFLINE_TOOLS.import, OFFLINE_TOOLS.scan, OFFLINE_TOOLS.scan, OFFLINE_TOOLS.merge, OFFLINE_TOOLS.plan])
    for (const s of spawned) {
      expect(s.cmd).toBe(process.execPath)
      expect(s.args[0]).toBe(path.join(repo, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs'))
      expect(s.shell).toBe(false)
      expect(s.stdio).toEqual(['ignore', 'pipe', 'pipe', 'ipc'])
      expect(s.env.JITI_TSCONFIG_PATHS).toBe(path.join(repo, 'tsconfig.json'))
    }
  })

  it('children exited, the IPC channels are closed, and NO rendering of the key is in arguments, environment, logs or files', () => {
    for (const s of spawned) { expect(s.child.exitCode).not.toBeNull(); expect(s.child.connected).toBe(false) }
    const forms = leakForms(TEST_INTEGRITY_KEY)
    for (const s of spawned) {
      const visible = `${s.args.join(' ')} ${JSON.stringify(s.env)}`
      for (const f of forms) expect(visible).not.toContain(f)
    }
    for (const l of logs) for (const f of forms) expect(l).not.toContain(f)
    const produced = fs.readdirSync(tmp, { recursive: true }).map(f => path.join(tmp, String(f))).filter(f => fs.statSync(f).isFile())
    expect(produced.length).toBeGreaterThan(6)
    for (const f of produced) { const t = fs.readFileSync(f, 'latin1'); for (const k of forms) expect(t, path.basename(f)).not.toContain(k) }
  })

  it('a WRONG key is refused by every tool (HMAC / key-id check unchanged) — including a mismatched resume', async () => {
    const wrong: Spawned[] = []
    const idArgs = ['--emulator', '--firestore-emulator-host', server.hostPort, '--project', PROJECT, '--storage', 'fake', '--storage-fixture', fixture]
    const runs = await Promise.all([
      launch('merge', ['--offline', '--checkpoint', cp, '--output', path.join(tmp, 'wrong-merged.json')], wrong, OTHER_INTEGRITY_KEY),
      launch('plan', ['--dry-run', '--input', merged, '--output', path.join(tmp, 'wrong-plan.json')], wrong, OTHER_INTEGRITY_KEY),
      launch('scan', [...idArgs, '--resume', cp, '--max-segments', '10'], wrong, OTHER_INTEGRITY_KEY),            // resume with a mismatched key
      launch('import', ['--emulator', '--firestore-emulator-host', server.hostPort, '--project', PROJECT, '--dataset', datasetFile, '--fixture-out', path.join(tmp, 'wrong-fx.json')], wrong, OTHER_INTEGRITY_KEY),
    ])
    for (const r of runs) {
      expect(r.status, r.stdout! + r.stderr!).toBe(2)
      expect(r.keyRequested).toBe(true)
      expect(r.stderr).toMatch(/different integrity key|integrity check|integrity key/i)
      for (const f of leakForms(OTHER_INTEGRITY_KEY)) expect(r.stdout! + r.stderr!).not.toContain(f)
    }
    for (const f of ['wrong-merged.json', 'wrong-plan.json', 'wrong-fx.json']) expect(fs.existsSync(path.join(tmp, f)), f).toBe(false)
  }, 300_000)
})

// ═══ 3. failure handling and cleanup ══════════════════════════════════════════
describe('WP-5 · IPC failure, spawn failure and interruption: no hang, no orphan, key zeroed', () => {
  it('a tool that exits BEFORE asking for the key (IPC never used) — the launcher returns its code', async () => {
    const s: Spawned[] = []
    const r = await launch('merge', ['--checkpoint', path.join(tmp, 'none.json'), '--output', path.join(tmp, 'x.json')], s)   // no --offline → refused early
    expect(r.status).toBe(2); expect(r.keyRequested).toBe(false); expect(r.spawnError).toBeNull()
    expect(s[0].child.exitCode).toBe(2); expect(s[0].child.connected).toBe(false)
  }, 120_000)
  it('a spawn failure resolves with its class (never hangs, never throws the key)', async () => {
    const r = await runOfflineTool({ tool: 'plan', args: [], key: TEST_INTEGRITY_KEY, repoRoot: repo, env: baseEnv(), stdio: 'pipe',
      spawnImpl: (_c, a, o) => spawn(path.join(tmp, 'no-such-binary-xyz'), a, o) })
    expect(r.status).toBeNull(); expect(r.spawnError).toBe('ENOENT'); expect(r.keyRequested).toBe(false)
  })
  it('an interruption kills the child (escalating) and leaves no orphan', async () => {
    const s: Spawned[] = []
    const ac = new AbortController()
    const p = launch('scan', ['--emulator', '--firestore-emulator-host', server.hostPort, '--project', PROJECT, '--storage', 'fake', '--storage-fixture', path.join(tmp, 'fixture.json'), '--out-dir', path.join(tmp, 'scan-int')], s, TEST_INTEGRITY_KEY, { signal: ac.signal, killGraceMs: 2000 })
    setTimeout(() => ac.abort(), 150)
    const r = await p
    expect(r.interrupted).toBe(true)
    expect(r.status === null || r.status !== 0).toBe(true)
    const pid = s[0].child.pid!
    expect(() => process.kill(pid, 0)).toThrow()                                                        // the process is gone
    expect(s[0].child.connected).toBe(false)
  }, 60_000)
  it('an already-aborted signal starts nothing', async () => {
    const s: Spawned[] = []
    const ac = new AbortController(); ac.abort()
    expect(await launch('plan', [], s, TEST_INTEGRITY_KEY, { signal: ac.signal })).toMatchObject({ interrupted: true, status: null })
    expect(s).toEqual([])
  })
  it('the caller\'s key buffer is never modified; the launcher zeroes only its own copy', async () => {
    const mine = new Uint8Array(TEST_INTEGRITY_KEY)
    await launch('merge', ['--checkpoint', 'none', '--output', path.join(tmp, 'y.json')], [], mine)
    expect(Buffer.from(mine).equals(Buffer.from(TEST_INTEGRITY_KEY))).toBe(true)
  }, 120_000)
})

// ═══ 4. the operator command ══════════════════════════════════════════════════
describe('WP-5 · scripts/inventory-offline.ts refuses before any prompt or tool start (child process, no terminal)', () => {
  const jiti = path.join(repo, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
  const run = (args: string[], env: Record<string, string> = baseEnv({ JITI_TSCONFIG_PATHS: path.join(repo, 'tsconfig.json') })) => runInventoryCli(jiti, repo, 'scripts/inventory-offline.ts', args, env as NodeJS.ProcessEnv)
  it.each([
    ['no tool', [], {}, /usage: inventory-offline\.ts <import\|scan\|merge\|plan>/],
    ['an executable', ['node', '-e', '1'], {}, /must be one of: import, scan, merge, plan/],
    ['a script path', ['scripts/plan-public-backfill.ts'], {}, /must be one of/],
    ['a traversal', ['../x'], {}, /must be one of/],
    ['a key argument', ['merge', '--integrity-key', 'aa'], {}, /looks like a key or token option/],
    ['a key in the environment', ['merge', '--offline'], { INVENTORY_INTEGRITY_KEY: 'canary-value' }, /INVENTORY_INTEGRITY_KEY is set — keys are never read from the environment/],
    ['a token in the environment', ['merge', '--offline'], { RD_ACCESS_TOKEN: 'canary-value' }, /RD_ACCESS_TOKEN is set/],
    ['no interactive terminal', ['merge', '--offline', '--checkpoint', 'x', '--output', 'y'], {}, /terminal|TTY/i],
  ] as Array<[string, string[], Record<string, string>, RegExp]>)('%s', async (_n, args, extra, msg) => {
    const r = await run(args, baseEnv({ JITI_TSCONFIG_PATHS: path.join(repo, 'tsconfig.json'), ...extra }))
    expect(r.status, r.stdout + r.stderr).toBe(2)
    expect(r.stderr).toMatch(msg)
    expect(r.stdout + r.stderr).not.toContain('canary-value')
    expect(r.stdout + r.stderr).not.toMatch(/merged report|readiness|written:/)                       // no tool ever ran
  }, 120_000)
})
