// P2.3 Phase A · A4 (restricted) — the production extraction CLI refuses (adapters not approved) before any
// key prompt or read; hidden key entry; key strength and separation; output-path protection (repository,
// real Git worktrees, protected directories); and the orchestrator — exercised ONLY in-process with fake
// sources presented behind production-kind identities — verifying identities before reads, signing,
// atomic publication and cleanup on failure or interruption. Nothing here touches a network or a cloud.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { promptHidden, HiddenPromptError } from '@/features/media-studio/inventory/hiddenPrompt'
import { checkOutputPath, repositoryRoots } from '@/features/media-studio/inventory/outputPathPolicy'
import {
  ExtractionInterrupted, MANIFEST_KIND, OrchestrationRefusal, PRODUCTION_EXTRACTION_UNAVAILABLE, assertExtractionKeys, cleanupPartialFiles,
  decodeKeyInput, nodePublishIo, pendingPartialFiles, runExtraction, type OrchestratorParams, type PublishIo,
} from '@/features/media-studio/inventory/extractionOrchestrator'
import { AdapterNotApprovedError, createProductionFirestoreCounter, createProductionFirestoreSource } from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import { createProductionR2Source } from '@/features/media-studio/inventory/extraction/production/r2ProductionAdapter'
import { simulateContractVerifiedSource } from '@/features/media-studio/inventory/extraction/production/firestoreAuthContract'
import { IdentityRevokedError } from '@/features/media-studio/inventory/extraction/production/identitySession'
import { createFakeFirestoreCounter, createFakeFirestoreSource, createFakeR2MetadataSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import type { FirestoreMetadataSource, FirestoreSourceIdentity } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import type { FirestoreCountSource } from '@/features/media-studio/inventory/extraction/countCrossCheck'
import type { R2MetadataSource } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY, pseudonymKeyId } from '@/features/media-studio/inventory/extraction/pseudonym'
import { PRODUCTION_PROJECT_ID, inventoryPrincipalFor, validateDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { readSignedArtifactText, serializeSignedArtifact } from '@/features/media-studio/inventory/integrity'
import { mainWorld } from './helpers/extractionWorld'
import { runInventoryCli } from './helpers/integrityTestKey'
import type { R2StageProvider } from '@/features/media-studio/inventory/extractionOrchestrator'
import { R2CredentialRevokedError, R2SessionRefusal } from '@/features/media-studio/inventory/extraction/production/r2Session'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import type { R2WorkEstimate } from '@/features/media-studio/inventory/extraction/production/r2AccessPolicy'
import { isDatasetComplete } from '@/features/media-studio/inventory/extraction/datasetSchema'

/* eslint-disable @typescript-eslint/no-explicit-any */
const repo = process.cwd()
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-a4-'))
afterAll(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }) })
let dirN = 0
const freshDir = () => { const d = path.join(tmpRoot, `out${++dirN}`); fs.mkdirSync(d); return d }
const key = () => new Uint8Array(randomBytes(32))
const keyForms = (k: Uint8Array) => [Buffer.from(k).toString('hex'), Buffer.from(k).toString('base64'), Buffer.from(k).toString('base64url')]

// ═══ 1. the CLI: unavailable, and refusing before any key prompt ══════════════
describe('CLI: production extraction is unavailable — refused before any key prompt or read', () => {
  const jiti = path.join(repo, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
  const env = (extra: Record<string, string> = {}, drop: string[] = []): NodeJS.ProcessEnv => {
    const e = {} as NodeJS.ProcessEnv
    for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'ComSpec']) if (process.env[k]) e[k] = process.env[k]
    const out: NodeJS.ProcessEnv = { ...e, JITI_TSCONFIG_PATHS: path.join(repo, 'tsconfig.json'), METADATA_SERVER_DETECTION: 'none', ...extra }
    for (const k of drop) delete out[k]
    return out
  }
  const run = (args: string[], e = env()) => runInventoryCli(jiti, repo, 'scripts/inventory-extract.ts', args, e)
  const outDir = path.join(tmpRoot, 'cli'); fs.mkdirSync(outDir)
  const base = (out = path.join(outDir, 'dataset.json')) => ['--environment', 'rehearsal', '--project', 'registerdesk-sim1', '--database', '(default)', '--output', out]
  const PROMPT = /key \(hex or base64, hidden\)|Pseudonymization key|Integrity key/
  // P2.3 WP-7 (W7-i) — the pinned R2 target of a full run: a TEST account id and the stand-in's non-production buckets
  const TEST_R2_ACCOUNT = '0123456789abcdef0123456789abcdef'
  const R2_REHEARSAL = ['--r2-account', TEST_R2_ACCOUNT, '--r2-private-bucket', 'emu-private-assets', '--r2-public-bucket', 'emu-public-assets']
  const full = (...extra: string[]) => [...base(), '--r2-design', 'temporary-credentials', ...extra]

  it('the production factories (source, WP-10 counter, R2) still throw AdapterNotApprovedError', () => {
    const cfg = { projectId: PRODUCTION_PROJECT_ID, databaseId: '(default)', approvedPrincipal: inventoryPrincipalFor(PRODUCTION_PROJECT_ID) }
    expect(() => createProductionFirestoreSource(cfg)).toThrow(AdapterNotApprovedError)
    expect(() => createProductionFirestoreCounter(cfg)).toThrow(AdapterNotApprovedError)
    for (const d of ['metadata-worker', 'temporary-credentials'] as const) expect(() => createProductionR2Source(d)).toThrow(AdapterNotApprovedError)
  })
  it('canary and full runs refuse with the unavailability notice; no prompt, no file', async () => {
    const [can, full, prod] = await Promise.all([
      run([...base(), '--max-galleries', '1']),
      run([...base(), '--r2-design', 'temporary-credentials', ...R2_REHEARSAL]),
      run(['--environment', 'production', '--project', PRODUCTION_PROJECT_ID, '--database', '(default)', '--output', path.join(outDir, 'p.json'), '--r2-design', 'temporary-credentials', '--r2-account', TEST_R2_ACCOUNT]),
    ])
    for (const r of [can, full, prod]) {
      expect(r.status, r.stdout + r.stderr).toBe(2)
      expect(r.stderr).toContain(PRODUCTION_EXTRACTION_UNAVAILABLE)
      for (const wp of ['WP-1', 'WP-2', 'WP-3', 'WP-7', 'non-production proofs']) expect(r.stderr).toContain(wp)
      expect(r.stderr).toMatch(/No key was requested and nothing was read/)
      expect(r.stdout + r.stderr).not.toMatch(PROMPT)
      expect(r.stdout).toBe('')
    }
    expect(fs.readdirSync(outDir)).toEqual([])
  }, 120_000)
  it('statically: the adapters are built before the first prompt, and there is no fake / override path', () => {
    const src = fs.readFileSync(path.join(repo, 'scripts/inventory-extract.ts'), 'utf8')
    const code = src.replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, '')
    expect(code.indexOf('sources = buildSources()')).toBeGreaterThan(0)
    expect(code.indexOf('sources = buildSources()')).toBeLessThan(code.indexOf('promptHidden('))
    expect(code.indexOf('AdapterNotApprovedError) return refuse(')).toBeLessThan(code.indexOf('promptHidden('))
    // the WP-10 counter is built inside buildSources (same refusal path), before any prompt, and handed to the run
    const build = code.slice(code.indexOf('const buildSources'), code.indexOf('sources = buildSources()'))
    expect(build).toContain('counter: createProductionFirestoreCounter(cfg)')
    expect(code.indexOf('createProductionFirestoreCounter(cfg)')).toBeLessThan(code.indexOf('promptHidden('))
    expect(code).toContain('counter: sources.counter')
    // P2.3 WP-2 — fd 3 is touched only AFTER the unavailability refusal; the identity is verified BEFORE any key prompt
    const refusal = code.indexOf('AdapterNotApprovedError) return refuse(')
    expect(refusal).toBeLessThan(code.indexOf('readAccessTokenFromFd('))
    expect(code.indexOf('readAccessTokenFromFd(')).toBeLessThan(code.indexOf('establishProductionIdentity('))
    expect(code.indexOf('establishProductionIdentity(')).toBeLessThan(code.indexOf('promptHidden('))
    expect(code).toContain("createIdentityEvidenceClient({ target: { kind: 'production' }")          // refused until approved
    expect(code).toContain('identity: session')
    // P2.3 WP-7 — design B only (refused before ANY prompt); the R2 credential is the THIRD hidden prompt, inside the R2
    // stage (after identity and both keys); it is established for the Firestore-complete dataset and goes to the
    // PRODUCTION target, which stays refused (both locks); never an argument, variable or file
    const designA = code.indexOf("args['--r2-design'] !== 'temporary-credentials') return refuse(")
    expect(designA).toBeGreaterThan(refusal)
    expect(designA).toBeLessThan(code.indexOf('promptHidden('))
    // P2.3 WP-7 (W7-i) — the R2 stage now lives in r2StageWiring.ts (same order, same checks); the CLI binds it after the
    // identity and both keys, to its terminal, the run's signal and the PRODUCTION target pinned from the arguments
    const wiring = fs.readFileSync(path.join(repo, 'features/media-studio/inventory/extraction/r2StageWiring.ts'), 'utf8').replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, '')
    const bind = code.indexOf('const r2Stage = canary ? undefined : createR2StageProvider({')
    expect(bind).toBeGreaterThan(code.indexOf("read('Pseudonymization key"))
    expect(bind).toBeGreaterThan(code.indexOf("read('Integrity key"))
    expect(bind).toBeGreaterThan(code.indexOf('establishProductionIdentity('))
    const stageStart = wiring.indexOf('return async (firestoreComplete): Promise<R2Stage> => {')
    expect(stageStart).toBeGreaterThan(0)
    const third = wiring.indexOf("w.prompt('R2 listing + private HEAD credentials (JSON, hidden): '")
    expect(third).toBeGreaterThan(stageStart)
    expect(wiring.indexOf('establishR2Session({ blob: raw')).toBeGreaterThan(third)
    expect(wiring).toContain('expected: network })')                                  // W7-i: the bundle must match the pinned target
    // the FOURTH prompt (B) is inside the HEAD phase, after the listing, and B is verified against the discovered keys
    const fourth = wiring.indexOf("w.prompt('R2 public HEAD credential (JSON, hidden): '")
    expect(fourth).toBeGreaterThan(wiring.indexOf('async beginHeads(approved, estimate, nowMs)'))
    expect(fourth).toBeGreaterThan(wiring.indexOf('if (approved.length) {'))                  // never with zero approved public keys
    expect(wiring.indexOf('r2Session.installPublicHead({ blob: rawB, approvedKeys: approved')).toBeGreaterThan(fourth)
    expect(wiring).toContain('rawB.fill(0)')
    expect(wiring).toContain("assertR2Budget(r2Session, 'publicHead', heads")
    expect(wiring).toContain("assertR2Budget(r2Session, 'privateHead', heads")
    expect(wiring).toContain('maxBytes: MAX_R2_CREDENTIAL_BYTES')
    expect(wiring).toContain('raw.fill(0)')
    expect(code).toContain("createR2S3MetadataSource({ target: { kind: 'production'")
    expect(code).not.toContain("kind: 'loopback-double'")
    expect(wiring).not.toContain("kind: 'loopback-double'")
    expect(code).toContain("createSource: r2Session => createR2S3MetadataSource({ target: { kind: 'production', ...r2Network! }")
    expect(code).toContain('r2: r2Stage')
    expect(wiring).toContain("assertBudget: (estimate, nowMs) => assertR2Budget(r2Session, 'list', { calls: estimate.listPages }, { nowMs })")
    // F-1 — the key list: removed at the start of every R2 run (before bundle 1); written atomically before the B prompt
    expect(wiring.indexOf('removeStalePublicHeadKeyList(outputPath, { repoRoot })')).toBeGreaterThan(stageStart)
    expect(wiring.indexOf('removeStalePublicHeadKeyList(outputPath, { repoRoot })')).toBeLessThan(third)
    expect(wiring.indexOf('writePublicHeadKeyList(outputPath, approved, { repoRoot, signal })')).toBeLessThan(fourth)
    expect(wiring.indexOf('writePublicHeadKeyList(outputPath, approved')).toBeGreaterThan(wiring.indexOf('async beginHeads(approved, estimate, nowMs)'))
    expect(code).not.toMatch(/writeFileSync|appendFileSync|createWriteStream/)
    expect(wiring).not.toMatch(/writeFileSync|appendFileSync|createWriteStream/)
    // F-2 — Ctrl-C: aborts, removes temporary files, closes the R2 session; the client observes the signal
    expect(code).toContain('const onSignal = () => { controller.abort(); cleanupPartialFiles(); cleanupPublicHeadKeyListTemps(); process.exitCode = 130 }')
    expect(code).toContain('network: r2Network!, outputPath, repoRoot, signal: controller.signal,')
    expect(wiring).toContain("signal.addEventListener('abort', () => r2Session.close(), { once: true })")
    expect(code).toContain('timeoutMs: 10_000, signal: controller.signal })')
    // L3 — every hidden prompt (both keys via read(), bundle 1, bundle 2) observes the run's signal
    const prompts = code.match(/promptHidden\([^\n]*\)/g) ?? []
    expect(prompts).toHaveLength(2)                                                   // read() (both keys) and the R2 binding (bundles 1 and 2)
    for (const p of prompts) expect(p).toContain('signal: controller.signal')
    expect(code).toContain('prompt: (label, o) => promptHidden(label, promptIo, { maxBytes: o.maxBytes, signal: controller.signal }),')
    expect(wiring.match(/w\.prompt\(/g) ?? []).toHaveLength(2)                        // bundle 1 and bundle 2, both through the binding
    expect(wiring).not.toContain('promptHidden(')
    expect(code.indexOf('const controller = new AbortController()')).toBeLessThan(code.indexOf('promptHidden('))
    // L4 — the stage closes its session; a failure before hand-over (the production lock today) also closes it
    expect(wiring).toContain('close: () => r2Session.close(),')
    expect(wiring).toMatch(/try \{ source = w\.createSource\(r2Session\) \} catch \(e\) \{ r2Session\.close\(\); throw e \}/)
    for (const src of [code, wiring]) {
      expect(src).not.toMatch(/process\.env\.[A-Z_]*(R2|AWS|CLOUDFLARE|CF_)/)
      expect(src).not.toMatch(/readFileSync\([^)]*(cred|r2)/i)
      expect(src).not.toMatch(/--r2-credential|--access-key|--secret|--session-token/)
      expect(src).not.toMatch(/process\.env\.[A-Z_]*TOKEN|--token\b|readFileSync\([^)]*token/i)
      expect(src).not.toMatch(/createFake|fakeSources|simulateContractVerifiedSource|--fake|--emulator|--allow|--dev\b|--source|--key\b|--pseudonym|--integrity/)
      expect(src).not.toMatch(/process\.env\.[A-Z_]*(KEY|SECRET|TOKEN)/)
    }
  })
  it('refuses unsafe or incomplete invocations — before any prompt, key or file', async () => {
    const worktree = repositoryRoots(repo).find(r => path.resolve(r).toLowerCase() !== path.resolve(repo).toLowerCase())
    const cases: Array<[string, string[], NodeJS.ProcessEnv, RegExp]> = [
      ['a key argument', [...base(), '--max-galleries', '1', '--pseudonym-key', 'aa'], env(), /unknown argument/],
      ['an integrity key argument', [...base(), '--max-galleries', '1', '--integrity-key', 'aa'], env(), /unknown argument/],
      ['--fake', [...base(), '--max-galleries', '1', '--fake', 'yes'], env(), /unknown argument/],
      ['--source fake', [...base(), '--max-galleries', '1', '--source', 'fake'], env(), /unknown argument/],
      ['--allow-unapproved', [...base(), '--max-galleries', '1', '--allow-unapproved', '1'], env(), /unknown argument/],
      ['--emulator', ['--emulator', ...base()], env(), /unknown argument/],
      ['a pseudonym key in the environment', [...base(), '--max-galleries', '1'], env({ RD_PSEUDONYM_KEY: 'x' }), /RD_PSEUDONYM_KEY is set — keys are never read from the environment/],
      ['an integrity key in the environment', [...base(), '--max-galleries', '1'], env({ INVENTORY_INTEGRITY_KEY: 'x' }), /INVENTORY_INTEGRITY_KEY is set/],
      ['an application secret in the environment', [...base(), '--max-galleries', '1'], env({ TICKET_SECRET: 'x' }), /TICKET_SECRET is set/],
      // P2.3 WP-2 — an access token is never taken from the environment (fd 3 only)
      ['an access token in the environment', [...base(), '--max-galleries', '1'], env({ RD_ACCESS_TOKEN: 'canary-token-value' }), /RD_ACCESS_TOKEN is set — an access token is never read from the environment/],
      ['a token file in the environment', [...base(), '--max-galleries', '1'], env({ INVENTORY_TOKEN_FILE: 'C:\\t.txt' }), /INVENTORY_TOKEN_FILE is set/],
      ['a gcloud token in the environment', [...base(), '--max-galleries', '1'], env({ GCLOUD_TOKEN: 'canary-token-value' }), /GCLOUD_TOKEN is set/],
      ['missing --database', ['--environment', 'rehearsal', '--project', 'registerdesk-sim1', '--output', path.join(outDir, 'a.json'), '--max-galleries', '1'], env(), /--database is required/],
      ['the simulation environment', ['--environment', 'simulation', ...base().slice(2), '--max-galleries', '1'], env(), /must be production or rehearsal/],
      ['--max-galleries 2', [...base(), '--max-galleries', '2'], env(), /supports only 1/],
      ['a canary with R2', [...base(), '--max-galleries', '1', '--r2-design', 'temporary-credentials'], env(), /reads Firestore only/],
      // L2 (W7-a) — design A is not an accepted argument: refused at parsing, before any prompt, read or file
      ['design A (--r2-design metadata-worker)', [...base(), '--r2-design', 'metadata-worker'], env(), /needs --r2-design temporary-credentials .design B only; design A is not available, W7-a/],
      ['an unknown R2 design', [...base(), '--r2-design', 'design-d'], env(), /design B only/],
      ['a full run without an R2 design', base(), env(), /needs --r2-design/],
      // P2.3 WP-7 (W7-i) — the R2 target is pinned from the arguments, before any prompt, credential or read
      ['a full run without --r2-account', full('--r2-private-bucket', 'emu-private-assets', '--r2-public-bucket', 'emu-public-assets'), env(), /--r2-account is required/],
      ['an R2 account id that is too short', full('--r2-account', 'abc', '--r2-private-bucket', 'emu-private-assets', '--r2-public-bucket', 'emu-public-assets'), env(), /32 lowercase hexadecimal/],
      ['an uppercase R2 account id', full('--r2-account', TEST_R2_ACCOUNT.toUpperCase(), '--r2-private-bucket', 'emu-private-assets', '--r2-public-bucket', 'emu-public-assets'), env(), /32 lowercase hexadecimal/],
      ['an R2 account given as a host', full('--r2-account', `${TEST_R2_ACCOUNT}.r2.cloudflarestorage.com`, '--r2-private-bucket', 'emu-private-assets', '--r2-public-bucket', 'emu-public-assets'), env(), /32 lowercase hexadecimal/],
      ['a rehearsal without its buckets', full('--r2-account', TEST_R2_ACCOUNT), env(), /needs --r2-private-bucket and --r2-public-bucket/],
      ['a rehearsal on a production bucket', full('--r2-account', TEST_R2_ACCOUNT, '--r2-private-bucket', 'registerdesk-assets', '--r2-public-bucket', 'emu-public-assets'), env(), /never use a production bucket/],
      ['a rehearsal with the same bucket twice', full('--r2-account', TEST_R2_ACCOUNT, '--r2-private-bucket', 'emu-public-assets', '--r2-public-bucket', 'emu-public-assets'), env(), /must differ/],
      ['production with bucket flags', ['--environment', 'production', '--project', PRODUCTION_PROJECT_ID, '--database', '(default)', '--output', path.join(outDir, 'p2.json'), '--r2-design', 'temporary-credentials', '--r2-account', TEST_R2_ACCOUNT, '--r2-public-bucket', 'emu-public-assets'], env(), /--r2-private-bucket and --r2-public-bucket are refused/],
      ['a canary with an R2 account', [...base(), '--max-galleries', '1', '--r2-account', TEST_R2_ACCOUNT], env(), /no --r2-account or R2 bucket flags/],
      // P2.3 WP-7 (W7-i hardening, L-4) — an empty or whitespace-only R2 value is refused in EVERY mode (never ignored)
      ['an empty --r2-account (rehearsal)', full('--r2-account', '', '--r2-private-bucket', 'emu-private-assets', '--r2-public-bucket', 'emu-public-assets'), env(), /--r2-account needs a non-empty value/],
      ['a whitespace --r2-account (rehearsal)', full('--r2-account', '   ', '--r2-private-bucket', 'emu-private-assets', '--r2-public-bucket', 'emu-public-assets'), env(), /--r2-account needs a non-empty value/],
      ['an empty --r2-private-bucket (rehearsal)', full('--r2-account', TEST_R2_ACCOUNT, '--r2-private-bucket', '', '--r2-public-bucket', 'emu-public-assets'), env(), /--r2-private-bucket needs a non-empty value/],
      ['a tab-only --r2-public-bucket (rehearsal)', full('--r2-account', TEST_R2_ACCOUNT, '--r2-private-bucket', 'emu-private-assets', '--r2-public-bucket', '\t'), env(), /--r2-public-bucket needs a non-empty value/],
      ['an empty --r2-account (production)', ['--environment', 'production', '--project', PRODUCTION_PROJECT_ID, '--database', '(default)', '--output', path.join(outDir, 'p3.json'), '--r2-design', 'temporary-credentials', '--r2-account', ''], env(), /--r2-account needs a non-empty value/],
      ['an empty bucket flag (production)', ['--environment', 'production', '--project', PRODUCTION_PROJECT_ID, '--database', '(default)', '--output', path.join(outDir, 'p4.json'), '--r2-design', 'temporary-credentials', '--r2-account', TEST_R2_ACCOUNT, '--r2-private-bucket', ''], env(), /--r2-private-bucket needs a non-empty value/],
      ['an empty --r2-account (canary)', [...base(), '--max-galleries', '1', '--r2-account', ''], env(), /--r2-account needs a non-empty value/],
      ['a whitespace bucket flag (canary)', [...base(), '--max-galleries', '1', '--r2-public-bucket', ' '], env(), /--r2-public-bucket needs a non-empty value/],
      ['a padded R2 account id (rehearsal)', full('--r2-account', ` ${TEST_R2_ACCOUNT} `, '--r2-private-bucket', 'emu-private-assets', '--r2-public-bucket', 'emu-public-assets'), env(), /32 lowercase hexadecimal/],
      ['a missing --r2-account value (last argument)', full('--r2-private-bucket', 'emu-private-assets', '--r2-public-bucket', 'emu-public-assets', '--r2-account'), env(), /--r2-account needs a value/],
      ['a missing --r2-account value (followed by a flag)', full('--r2-account', '--r2-private-bucket', 'emu-private-assets', '--r2-public-bucket', 'emu-public-assets'), env(), /--r2-account needs a value/],
      ['output inside the repository', [...base(path.join(repo, 'a4-out.json')), '--max-galleries', '1'], env(), /inside the repository or one of its Git worktrees/],
      ['output inside a source directory of the repository', [...base(path.join(repo, 'features', 'a4-out.json')), '--max-galleries', '1'], env(), /inside the repository/],
      ['an .env output', [...base(path.join(outDir, '.env.json')), '--max-galleries', '1'], env(), /\.env file|environment/],
      ['metadata-server fallback not disabled', [...base(), '--max-galleries', '1'], env({}, ['METADATA_SERVER_DETECTION']), /METADATA_SERVER_DETECTION must be "none"/],
      ['a credential file configured', [...base(), '--max-galleries', '1'], env({ GOOGLE_APPLICATION_CREDENTIALS: 'C:\\k.json' }), /GOOGLE_APPLICATION_CREDENTIALS is set/],
      ...(worktree ? [['output inside a linked Git worktree', [...base(path.join(worktree, 'a4-out.json')), '--max-galleries', '1'], env(), /inside the repository or one of its Git worktrees/] as [string, string[], NodeJS.ProcessEnv, RegExp]] : []),
    ]
    const results = await Promise.all(cases.map(async ([name, args, e, msg]) => ({ name, msg, r: await run(args, e) })))
    for (const { name, msg, r } of results) {
      expect(r.status, `${name}: ${r.stdout}${r.stderr}`).toBe(2)
      expect(r.stderr, name).toMatch(msg)
      expect(r.stdout + r.stderr, name).not.toMatch(PROMPT)
      expect(r.stdout + r.stderr, name).not.toContain('canary-token-value')               // a refused token is never echoed
    }
    expect(fs.existsSync(path.join(repo, 'a4-out.json'))).toBe(false)
    expect(fs.readdirSync(outDir)).toEqual([])
  }, 240_000)
})

// ═══ 2. hidden prompt ═════════════════════════════════════════════════════════
class FakeTty extends PassThrough {
  isTTY = true
  modes: boolean[] = []
  setRawMode(m: boolean) { this.modes.push(m); return this }
}
const sink = () => { let s = ''; return { write: (x: string) => { s += x; return true }, text: () => s } }

describe('hidden prompt: interactive terminal only, nothing echoed, raw mode always restored', () => {
  const ask = (chunks: Array<string | Buffer>, opts?: { maxBytes?: number }) => {
    const input = new FakeTty(); const output = sink()
    const p = promptHidden('Key: ', { input, output }, opts)
    for (const c of chunks) input.write(c)
    return { p, input, output }
  }
  it('collects typed and pasted input; echoes only the label and a newline', async () => {
    const { p, input, output } = ask(['ab', 'cd', Buffer.from('ef'), '\r'])
    expect(Buffer.from(await p).toString()).toBe('abcdef')
    expect(output.text()).toBe('Key: \n')
    expect(input.modes).toEqual([true, false])
    expect(input.isPaused()).toBe(true)
    expect(input.listenerCount('data')).toBe(0)
  })
  it('backspace, Ctrl-U and terminal escape sequences', async () => {
    expect(Buffer.from(await ask(['abX\x7fc\n']).p).toString()).toBe('abc')
    expect(Buffer.from(await ask(['wrong\x15right\r']).p).toString()).toBe('right')
    expect(Buffer.from(await ask(['a\x1b[Ab\x1b[1;5Dc\r']).p).toString()).toBe('abc')
  })
  it.each([
    ['Ctrl-C', ['sec\x03'], 'INTERRUPTED'], ['Ctrl-D', ['sec\x04'], 'EOF'], ['an empty entry', ['\r'], 'EMPTY'],
  ] as const)('%s rejects (%s) and restores raw mode', async (_l, chunks, code) => {
    const { p, input, output } = ask([...chunks])
    await expect(p).rejects.toMatchObject({ code })
    expect(input.modes).toEqual([true, false])
    expect(output.text()).toBe('Key: \n')
  })
  it('end of input and over-long input are refused', async () => {
    const e = ask(['abc']); e.input.end()
    await expect(e.p).rejects.toMatchObject({ code: 'EOF' })
    await expect(ask(['x'.repeat(10) + '\r'], { maxBytes: 8 }).p).rejects.toMatchObject({ code: 'TOO_LONG' })
  })
  it('a non-terminal input (pipe, redirected file) is refused without reading or printing anything', async () => {
    const piped = new PassThrough(); piped.write('deadbeef\n'); const output = sink()
    await expect(promptHidden('Key: ', { input: piped as any, output })).rejects.toMatchObject({ code: 'NOT_A_TTY' })
    expect(output.text()).toBe('')
    const noRaw = Object.assign(new PassThrough(), { isTTY: true })
    await expect(promptHidden('Key: ', { input: noRaw as any, output })).rejects.toBeInstanceOf(HiddenPromptError)
  })
  // ─── L3 — cancellation: a cancelled run never shows a prompt, and a waiting prompt is ended (never left hanging) ───
  it('L3: an already-cancelled signal refuses at once — no label, raw mode never entered, no listener', async () => {
    const input = new FakeTty(); const output = sink()
    const c = new AbortController(); c.abort()
    await expect(promptHidden('Key: ', { input, output }, { signal: c.signal })).rejects.toMatchObject({ code: 'INTERRUPTED', message: expect.stringMatching(/interrupted/) })
    expect(output.text()).toBe('')
    expect(input.modes).toEqual([])
    expect(input.listenerCount('data')).toBe(0)
  })
  it('L3: cancellation WHILE the prompt waits (partial input typed) ends it like Ctrl-C — raw mode restored, input paused, nothing returned', async () => {
    const input = new FakeTty(); const output = sink()
    const c = new AbortController()
    const p = promptHidden('Key: ', { input, output }, { signal: c.signal })
    input.write('secret-partial')
    await new Promise(r => setImmediate(r))
    c.abort()
    await expect(p).rejects.toMatchObject({ code: 'INTERRUPTED' })
    expect(input.modes).toEqual([true, false])
    expect(input.isPaused()).toBe(true)
    for (const ev of ['data', 'end', 'close', 'error']) expect(input.listenerCount(ev)).toBe(0)
    expect(output.text()).toBe('Key: \n')
    input.write('more\r')                                                             // a late keystroke reaches nothing
    expect(input.listenerCount('data')).toBe(0)
  })
  it('L3: a cancellation AFTER the key was entered changes nothing (the listener was removed)', async () => {
    const input = new FakeTty(); const output = sink()
    const c = new AbortController()
    const p = promptHidden('Key: ', { input, output }, { signal: c.signal })
    input.write('abc\r')
    expect(Buffer.from(await p).toString()).toBe('abc')
    c.abort()
    expect(output.text()).toBe('Key: \n')
    expect(input.modes).toEqual([true, false])
  })
  it('L3: without a signal the prompt behaves exactly as before', async () => {
    const { p, input, output } = ask(['xy\r'])
    expect(Buffer.from(await p).toString()).toBe('xy')
    expect(output.text()).toBe('Key: \n')
    expect(input.modes).toEqual([true, false])
  })
})

// ═══ 3. keys ══════════════════════════════════════════════════════════════════
describe('keys: random bytes as hex or base64; two strong, separate keys', () => {
  const enc = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'))
  it('decodes hex, base64, base64url (with or without padding, surrounding whitespace)', () => {
    const k = randomBytes(32)
    for (const t of [k.toString('hex'), k.toString('hex').toUpperCase(), k.toString('base64'), k.toString('base64url'), `  ${k.toString('base64')}\t`]) {
      expect(Buffer.from(decodeKeyInput(enc(t))).equals(k), t.slice(0, 6)).toBe(true)
    }
  })
  it.each([
    ['too short (31 bytes)', randomBytes(31).toString('hex'), /at least 32/],
    ['a passphrase', 'correct horse battery staple is a fine phrase!', /random bytes entered as hex or base64/],
    ['all zero', '00'.repeat(32), /not random enough/],
    ['a short repeating pattern', '0102030405'.repeat(13).slice(0, 64), /not random enough/],
    ['non-canonical base64', 'QUJD?', /hex or base64/],
    ['empty', '', /hex or base64/],
  ])('refuses %s, without echoing it', (_l, text, msg) => {
    let err: Error | undefined
    try { decodeKeyInput(enc(text)) } catch (e) { err = e as Error }
    expect(err).toBeInstanceOf(OrchestrationRefusal)
    expect(err!.message).toMatch(msg)
    if (text.length > 4) expect(err!.message).not.toContain(text)
  })
  it('requires both keys, refuses identical, weak or public keys', () => {
    const a = key(), b = key()
    expect(() => assertExtractionKeys({ pseudonymKey: a, integrityKey: b })).not.toThrow()
    const bad: Array<[string, unknown, unknown, RegExp]> = [
      ['no pseudonymization key', undefined, b, /pseudonymization key is required/],
      ['no integrity key', a, undefined, /integrity key is required/],
      ['identical keys', a, new Uint8Array(a), /different from the pseudonymization key/],
      ['a short pseudonymization key', a.slice(0, 16), b, /at least 32/],
      ['a short integrity key', a, b.slice(0, 16), /at least 32/],
      ['a degenerate integrity key', a, new Uint8Array(64).fill(9), /degenerate|not random enough/],
      ['the fake-source test key as pseudonymization key', FAKE_SOURCE_TEST_PSEUDONYM_KEY, b, /fake-source test key/],
      ['the fake-source test key as integrity key', a, FAKE_SOURCE_TEST_PSEUDONYM_KEY, /fake-source test key/],
    ]
    for (const [name, p, i, msg] of bad) expect(() => assertExtractionKeys({ pseudonymKey: p, integrityKey: i }), name).toThrow(msg)
  })
})

// ═══ 4. output-path policy ════════════════════════════════════════════════════
describe('output-path policy: never inside a repository, worktree, source tree or protected directory', () => {
  const ctx = { repoRoot: repo }
  const sandbox = path.join(tmpRoot, 'policy'); fs.mkdirSync(sandbox)
  const mk = (...p: string[]) => { const d = path.join(sandbox, ...p); fs.mkdirSync(d, { recursive: true }); return d }
  it('discovers this repository\'s real linked worktrees from Git metadata (no git command)', () => {
    const roots = repositoryRoots(repo).map(r => r.toLowerCase())
    expect(roots).toContain(fs.realpathSync.native(repo).toLowerCase())
    const wtDir = path.join(repo, '.git', 'worktrees')
    const expected = fs.existsSync(wtDir) ? fs.readdirSync(wtDir).map(n => path.dirname(fs.readFileSync(path.join(wtDir, n, 'gitdir'), 'utf8').trim())) : []
    for (const w of expected) expect(roots).toContain(path.resolve(w).toLowerCase())
  })
  it('refuses the repository, its subdirectories, every linked worktree, and any directory containing them', () => {
    const refusedAt: string[] = [repo, path.join(repo, 'features'), path.join(repo, 'scripts'), path.dirname(repo)]
    for (const w of repositoryRoots(repo)) if (fs.existsSync(w)) refusedAt.push(w)
    for (const d of refusedAt) expect(checkOutputPath(path.join(d, 'a4-probe.json'), ctx), d).toMatchObject({ ok: false, error: expect.stringMatching(/repository|worktree|source tree/) })
  })
  it('discovers worktrees of another repository and refuses them (synthetic layout)', () => {
    const fakeRepo = mk('fake-repo'); const wt = mk('elsewhere', 'wt')
    fs.mkdirSync(path.join(fakeRepo, '.git', 'worktrees', 'w1'), { recursive: true })
    fs.writeFileSync(path.join(fakeRepo, '.git', 'worktrees', 'w1', 'gitdir'), `${path.join(wt, '.git')}\n`)
    expect(repositoryRoots(fakeRepo).map(r => r.toLowerCase())).toContain(fs.realpathSync.native(wt).toLowerCase())
    expect(checkOutputPath(path.join(wt, 'x.json'), { repoRoot: fakeRepo })).toMatchObject({ ok: false, error: expect.stringMatching(/Git worktrees/) })
    // a linked worktree whose own .git is a FILE pointing back at the common directory
    const linked = mk('linked'); fs.mkdirSync(path.join(fakeRepo, '.git', 'worktrees', 'w2'))
    fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${path.join(fakeRepo, '.git', 'worktrees', 'w2')}\n`)
    fs.writeFileSync(path.join(fakeRepo, '.git', 'worktrees', 'w2', 'commondir'), '../..\n')
    expect(repositoryRoots(linked).map(r => r.toLowerCase())).toContain(fs.realpathSync.native(fakeRepo).toLowerCase())
  })
  it('a junction / symlink into a repository is judged by its real location', () => {
    const target = mk('fake-repo-2'); fs.mkdirSync(path.join(target, '.git'))
    const link = path.join(sandbox, 'innocent-looking')
    fs.symlinkSync(target, link, 'junction')
    try {
      expect(checkOutputPath(path.join(link, 'x.json'), { repoRoot: target })).toMatchObject({ ok: false, error: expect.stringMatching(/repository/) })
    } finally { fs.unlinkSync(link) }                                            // remove the link itself, never its target
  })
  it.each([
    ['node_modules', ['proj-x', 'node_modules']], ['.ssh', ['.ssh']], ['.config (gcloud)', ['.config', 'gcloud']], ['a backup folder', ['old-backup']],
    ['backups', ['backups']], ['a .bak folder', ['data.bak']], ['credentials', ['credentials']], ['secrets', ['secrets']], ['OneDrive', ['OneDrive - Org']],
    ['Dropbox', ['Dropbox']], ['.vercel', ['.vercel']], ['.next build output', ['.next-verify']],
  ])('refuses a %s directory', (_l, segs) => {
    expect(checkOutputPath(path.join(mk(...segs), 'x.json'), ctx)).toMatchObject({ ok: false })
  })
  it('refuses any source tree (an enclosing .git or package.json)', () => {
    const a = mk('proj-a', 'deep'); fs.writeFileSync(path.join(sandbox, 'proj-a', 'package.json'), '{}')
    const b = mk('proj-b', 'deep'); fs.mkdirSync(path.join(sandbox, 'proj-b', '.git'))
    for (const d of [a, b]) expect(checkOutputPath(path.join(d, 'x.json'), ctx)).toMatchObject({ ok: false, error: expect.stringMatching(/source tree/) })
  })
  it.each([
    ['.env.json'], ['prod.env.json'], ['package.json'], ['tsconfig.json'], ['service-account-credentials.json'], ['secrets.json'], ['api-key.json'],
    ['dataset.backup.json'], ['dataset.ts'], ['dataset.txt'], ['token.json'], ['.hidden.json'],
  ])('refuses the file name %s', name => {
    expect(checkOutputPath(path.join(mk('names'), name), ctx)).toMatchObject({ ok: false })
  })
  it('refuses an existing file, a missing parent, UNC and system paths; accepts a fresh dedicated directory', () => {
    const d = mk('ok-dir')
    fs.writeFileSync(path.join(d, 'existing.json'), '{}')
    expect(checkOutputPath(path.join(d, 'existing.json'), ctx)).toMatchObject({ ok: false, error: expect.stringMatching(/already exists/) })
    expect(checkOutputPath(path.join(d, 'missing', 'x.json'), ctx)).toMatchObject({ ok: false, error: expect.stringMatching(/parent directory/) })
    expect(checkOutputPath('\\\\server\\share\\x.json', ctx)).toMatchObject({ ok: false, error: expect.stringMatching(/UNC/) })
    if (process.env.SystemRoot) expect(checkOutputPath(path.join(process.env.SystemRoot, 'Temp', 'x.json'), ctx)).toMatchObject({ ok: false })
    expect(checkOutputPath(path.join(d, 'inventory-dataset.json'), ctx)).toMatchObject({ ok: true })
  })
})

// ═══ 5. orchestrator — fake sources, in-process only ══════════════════════════
const PROJECT = 'registerdesk-sim1'
const PRINCIPAL = inventoryPrincipalFor(PROJECT)
const SIM_CFG = { projectId: PROJECT, databaseId: '(default)', approvedPrincipal: PRINCIPAL }
const SIM_EVIDENCE = {
  // P2.3 WP-2 — Cloud Shell impersonation (impersonated-adc is retired)
  credentialSource: 'cloud-shell-impersonation' as const, impersonationTarget: PRINCIPAL, delegates: [],
  tokenInfo: { email: PRINCIPAL }, tokenExpiresInSeconds: 3000, effectiveProjectId: PROJECT, effectiveDatabaseId: '(default)',
  grantedPermissions: ['datastore.entities.get', 'datastore.entities.list'],
}
/** Fake Firestore data behind the keyless-contract simulation (a production-kind identity); counts reads. */
function prodFirestore(opts: { onRead?: () => void } = {}): { src: FirestoreMetadataSource; reads: () => number } {
  const inner = createFakeFirestoreSource(mainWorld().collections)
  let n = 0
  const counted: FirestoreMetadataSource = {
    identity: () => inner.identity(),
    getDocument: (...a: any[]) => { n++; opts.onRead?.(); return (inner.getDocument as any)(...a) },
    queryPage: (...a: any[]) => { n++; opts.onRead?.(); return (inner.queryPage as any)(...a) },
  }
  return { src: simulateContractVerifiedSource(SIM_CFG, SIM_EVIDENCE, { METADATA_SERVER_DETECTION: 'none' }, counted), reads: () => n }
}
/**
 * WP-10: a fake counter over the same world, reading AS the production-kind source by default (same verified
 * kind, principal, project, database). `identity` overrides that, to prove a mismatch fails closed.
 */
function prodCounter(opts: { identity?: () => FirestoreSourceIdentity } = {}): { src: FirestoreCountSource; calls: string[] } {
  const calls: string[] = []
  const sourceIdentity = prodFirestore().src.identity()
  return { src: createFakeFirestoreCounter(mainWorld().collections, { identity: opts.identity ?? (() => sourceIdentity), onCall: c => calls.push(c) }), calls }
}
/** WP-2 — a stand-in identity session: records assertFresh() calls; `fail` makes the Nth call (1-based) throw. */
function freshIdentity(fail?: { at: number; error: Error }): { session: { assertFresh(): Promise<void> }; calls: () => number } {
  let n = 0
  return { session: { assertFresh: async () => { n++; if (fail && n === fail.at) throw fail.error } }, calls: () => n }
}
const COUNT_UNAVAILABLE = 'count cross-check unavailable: no counter was supplied'
const COUNT_REFUSED = 'count cross-check refused: the counter does not read as the extraction source'
function publishedDataset(output: string, integrityKey: Uint8Array) {
  const v = readSignedArtifactText('dataset', fs.readFileSync(output, 'utf8'), integrityKey)
  if (!v.ok) throw new Error(v.error)
  const ds = validateDataset(v.payload)
  if (!ds.ok) throw new Error(ds.errors.join())
  return ds.dataset
}
/**
 * Fake R2 metadata behind a production-kind identity; counts calls. P2.3 WP-7 (L1): the identity is DESIGN B
 * (temporary credentials) — the orchestrator accepts no other kind. `identity` overrides fields (or the kind).
 */
function prodR2(identity: Record<string, unknown> = {}): { src: R2MetadataSource; calls: string[] } {
  const calls: string[] = []
  const fake = createFakeR2MetadataSource(mainWorld().r2, { onCall: (s, op, k) => calls.push(`${s}:${op}:${k}`) })
  const id = fake.bucketIdentity()
  return {
    calls,
    src: {
      bucketIdentity: () => ({ kind: 'temporary-credentials', verified: true, privateBucket: id.privateBucket, publicBucket: id.publicBucket, principal: 'inventory-temporary-credential', allowedActions: ['HeadObject', 'ListObjectsV2'], ttlSeconds: 3000, ...identity }) as any,
      list: (...a: any[]) => (fake.list as any)(...a),
      head: (...a: any[]) => (fake.head as any)(...a),
    },
  }
}
/**
 * P2.3 WP-7 — the R2 STAGE provider: called after the Firestore checkpoint with the Firestore-complete dataset; returns
 * the R2 source and the pre-stage budget check. `seen` records what the provider and the budget check received.
 */
function stageOf(
  source: R2MetadataSource, assertBudget: (e: R2WorkEstimate, nowMs: number) => void = () => undefined,
  seen?: { datasets: any[]; estimates: R2WorkEstimate[]; heads?: Array<readonly string[]> },
  beginHeads: (approved: readonly string[]) => Promise<R2MetadataSource> | R2MetadataSource = () => source,
): R2StageProvider {
  return async ds => {
    seen?.datasets.push(ds)
    return { source, assertBudget: (e, n) => { seen?.estimates.push(e); assertBudget(e, n) }, beginHeads: async approved => { seen?.heads?.push([...approved]); return beginHeads(approved) }, close: () => undefined }
  }
}
const CHECKPOINT_FILES = ['inventory-dataset.firestore-checkpoint.json', 'inventory-dataset.firestore-checkpoint.manifest.json']

describe('orchestrator (fake sources, in-process): verify before reads, sign, publish atomically', () => {
  let keys: { pseudonymKey: Uint8Array; integrityKey: Uint8Array }
  beforeAll(() => { keys = { pseudonymKey: key(), integrityKey: key() } })
  const target = { environment: 'rehearsal', projectId: PROJECT, databaseId: '(default)' }
  const params = (over: Partial<OrchestratorParams> & { dir?: string } = {}): OrchestratorParams => {
    const dir = over.dir ?? freshDir()
    // P2.3 WP-2 — the verified identity session is required; this stub records every assertFresh() call
    return { target, mode: 'full', firestore: prodFirestore().src, counter: prodCounter().src, r2: stageOf(prodR2().src), identity: freshIdentity().session, keys, output: path.join(dir, 'inventory-dataset.json'), repoRoot: repo, ...over }
  }

  it('full: a signed, verifiable, complete dataset and a manifest — published atomically with nothing else left', async () => {
    const dir = freshDir()
    const fsrc = prodFirestore(); const r2 = prodR2(); const counter = prodCounter(); const logs: string[] = []
    const r = await runExtraction(params({ dir, firestore: fsrc.src, counter: counter.src, r2: stageOf(r2.src), log: l => logs.push(l) }))
    expect(r.complete).toBe(true)                                                // WP-10: a matching counter ⇒ complete
    expect(counter.calls.length).toBeGreaterThan(0)
    expect(publishedDataset(r.output, keys.integrityKey).incomplete).toEqual([])
    // P2.3 WP-7 (W7-f) — the signed Firestore checkpoint is published beside the final dataset (before the R2 stage)
    expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES, 'inventory-dataset.json', 'inventory-dataset.manifest.json'].sort())
    expect(r.checkpoint).toMatchObject({ output: path.join(dir, CHECKPOINT_FILES[0]), manifest: path.join(dir, CHECKPOINT_FILES[1]) })
    const cp = publishedDataset(r.checkpoint!.output, keys.integrityKey)
    expect(cp.extraction).toMatchObject({ firestore: { state: 'exhausted' }, r2: { state: 'not_started' } })
    expect(cp.storage).toBeNull()
    expect(isDatasetComplete(cp)).toBe(false)                                    // the importer refuses it (no storage metadata)
    expect(JSON.parse(fs.readFileSync(r.checkpoint!.manifest, 'utf8'))).toMatchObject({ mode: 'firestore-checkpoint', complete: false, integrity: { tag: r.checkpoint!.tag } })
    expect(logs.indexOf('published the signed Firestore checkpoint (the R2 stage can be rerun from it)')).toBeLessThan(logs.indexOf('r2: complete'))
    const text = fs.readFileSync(r.output, 'utf8')
    const v = readSignedArtifactText('dataset', text, keys.integrityKey)
    if (!v.ok) throw new Error(v.error)
    expect(v.tag).toBe(r.integrity.tag)
    expect(readSignedArtifactText('dataset', text, key())).toMatchObject({ ok: false, error: 'signed with a different integrity key' })
    const ds = validateDataset(v.payload)
    if (!ds.ok) throw new Error(ds.errors.join())
    expect(ds.dataset.source).toMatchObject({ kind: 'firestore-rest', projectId: PROJECT, environment: 'rehearsal', principal: PRINCIPAL })
    expect(ds.dataset.storage?.kind).toBe('r2-temp-credentials')                 // L1: design B is the only accepted identity
    expect(ds.dataset.pseudonymization.keyId).toBe(pseudonymKeyId(keys.pseudonymKey))
    expect(r).toMatchObject({ mode: 'full', firestore: 'exhausted', r2: 'complete' })
    expect(r.counts.galleries).toBeGreaterThan(1)
    const manifest = JSON.parse(fs.readFileSync(r.manifest, 'utf8'))
    expect(manifest).toMatchObject({ kind: MANIFEST_KIND, artifact: 'dataset', file: 'inventory-dataset.json', mode: 'full', complete: true, integrity: { tag: r.integrity.tag, keyId: r.integrity.keyId }, retention: { decision: 'D10', maxDays: 30 } })
    if (process.platform !== 'win32') for (const f of [r.output, r.manifest]) expect(fs.statSync(f).mode & 0o077).toBe(0)
    // nothing secret or identifying in logs or the manifest
    const visible = [...logs, JSON.stringify(manifest), JSON.stringify(r)].join('\n')
    for (const k of [keys.pseudonymKey, keys.integrityKey]) for (const f of keyForms(k)) expect(visible).not.toContain(f)
    for (const g of ds.dataset.records.galleries) expect(visible).not.toContain(g.galleryId)
    expect(fsrc.reads()).toBeGreaterThan(0); expect(r2.calls.length).toBeGreaterThan(0)
    expect(pendingPartialFiles()).toEqual([])
  })

  it('canary: ONE gallery, Firestore only, signed and marked incomplete; a full run then resumes it', async () => {
    const dir = freshDir()
    const fsrc = prodFirestore()
    const c = await runExtraction(params({ dir, mode: 'canary', firestore: fsrc.src, r2: undefined }))
    expect(c).toMatchObject({ mode: 'canary', firestore: 'in_progress', r2: 'not_started', complete: false })
    expect(c.counts.galleries).toBe(1)
    const canaryText = fs.readFileSync(c.output, 'utf8')
    expect(readSignedArtifactText('dataset', canaryText, keys.integrityKey).ok).toBe(true)
    expect(JSON.parse(fs.readFileSync(c.manifest, 'utf8'))).toMatchObject({ mode: 'canary', complete: false })
    const full = await runExtraction(params({ resumeText: canaryText }))
    expect(full).toMatchObject({ firestore: 'exhausted', r2: 'complete', complete: true })   // the counter reaches the resumed runs
    const direct = await runExtraction(params())
    expect(direct.complete).toBe(true)
    expect(full.counts).toEqual(direct.counts)                                   // resuming loses and duplicates nothing
  })

  it('WP-10: WITHOUT a counter the full dataset is published INCOMPLETE with the blocking reason', async () => {
    const r = await runExtraction(params({ counter: undefined }))
    expect(r).toMatchObject({ mode: 'full', firestore: 'exhausted', r2: 'complete', complete: false })
    expect(JSON.parse(fs.readFileSync(r.manifest, 'utf8'))).toMatchObject({ complete: false })
    expect(publishedDataset(r.output, keys.integrityKey).incomplete).toContainEqual({ stage: 'firestore', reason: COUNT_UNAVAILABLE, resumable: false })
  })

  it('WP-10: a counter that does not read as the source fails closed — incomplete, and it counts nothing', async () => {
    const real = prodFirestore().src.identity()
    const mismatches: Array<() => FirestoreSourceIdentity> = [
      () => ({ kind: 'fake', verified: true, principal: null, projectId: PROJECT, testPseudonymKey: FAKE_SOURCE_TEST_PSEUDONYM_KEY }),   // a fake counter
      () => ({ ...real, projectId: 'registerdesk-sim2' }),                                          // another project
      () => ({ ...real, databaseId: 'other-db' }),                                                  // another database
      () => ({ ...real, principal: inventoryPrincipalFor('registerdesk-sim2') }),                    // another principal
      () => ({ ...real, verified: false }),                                                         // unverified
    ] as any
    for (const identity of mismatches) {
      const counter = prodCounter({ identity })
      const r = await runExtraction(params({ counter: counter.src }))
      expect(r).toMatchObject({ firestore: 'exhausted', r2: 'complete', complete: false })
      expect(counter.calls).toEqual([])
      const ds = publishedDataset(r.output, keys.integrityKey)
      expect(ds.incomplete).toContainEqual({ stage: 'firestore', reason: COUNT_REFUSED, resumable: false })
    }
  })

  it('WP-10: a count that disagrees with the extraction fails closed — incomplete', async () => {
    const sourceIdentity = prodFirestore().src.identity()
    const counter = createFakeFirestoreCounter(mainWorld().collections, { identity: () => sourceIdentity, adjust: (c, n) => (c === 'count:mediaGalleries:' ? n + 1 : n) })
    const r = await runExtraction(params({ counter }))
    expect(r.complete).toBe(false)
    expect(publishedDataset(r.output, keys.integrityKey).incomplete.some(i => /^count mismatch: mediaGalleries/.test(i.reason))).toBe(true)
  })

  it('WP-2: assertFresh() runs before the FIRST read, before every resumed run and before the R2 stage', async () => {
    const fsrc = prodFirestore(); const r2 = prodR2()
    let readsAtFirstCheck = -1
    let n = 0
    const identity = { assertFresh: async () => { n++; if (n === 1) readsAtFirstCheck = fsrc.reads() } }
    const r = await runExtraction(params({ firestore: fsrc.src, r2: stageOf(r2.src), identity }))
    expect(r.complete).toBe(true)
    expect(readsAtFirstCheck).toBe(0)                                                           // nothing read before the identity check
    expect(n).toBe(2)                                                                            // one Firestore run + the R2 stage
    const resumed = freshIdentity()
    const canary = await runExtraction(params({ mode: 'canary', r2: undefined }))
    const full = await runExtraction(params({ resumeText: fs.readFileSync(canary.output, 'utf8'), identity: resumed.session }))
    // the canary's limits persist (one gallery per run), so EVERY resumed run is checked: (runs − the canary run) + R2
    const runs = publishedDataset(full.output, keys.integrityKey).extraction.firestore.runs
    expect(runs).toBeGreaterThan(2)
    expect(resumed.calls()).toBe((runs - 1) + 1)
  })

  it('WP-2: a lost identity STOPS the run — zero reads / zero R2 calls, nothing published; a missing session is refused', async () => {
    for (const at of [1, 2]) {
      const dir = freshDir()
      const fsrc = prodFirestore(); const r2 = prodR2(); const counter = prodCounter()
      const id = freshIdentity({ at, error: new IdentityRevokedError('the access token expires too soon; obtain a fresh token and resume') })
      await expect(runExtraction(params({ dir, firestore: fsrc.src, r2: stageOf(r2.src), counter: counter.src, identity: id.session }))).rejects.toBeInstanceOf(IdentityRevokedError)
      if (at === 1) { expect(fsrc.reads()).toBe(0); expect(counter.calls).toEqual([]) }               // stopped before the first read
      expect(r2.calls).toEqual([])                                                                 // never reached R2
      // nothing final is published; a loss at the R2 stage (at = 2) leaves only the signed Firestore checkpoint
      expect(fs.readdirSync(dir).sort()).toEqual(at === 1 ? [] : [...CHECKPOINT_FILES].sort())
      expect(pendingPartialFiles()).toEqual([])
    }
    const fsrc = prodFirestore()
    await expect(runExtraction(params({ firestore: fsrc.src, identity: undefined as any }))).rejects.toThrow(/verified production identity session is required/)
    expect(fsrc.reads()).toBe(0)
  })

  it('canary refuses an R2 source or a resume', async () => {
    await expect(runExtraction(params({ mode: 'canary' }))).rejects.toThrow(/canary mode reads Firestore only/)
    await expect(runExtraction(params({ mode: 'canary', r2: undefined, resumeText: '{}' }))).rejects.toThrow(/always starts a new extraction/)
  })

  type Ctx = { fsrc: ReturnType<typeof prodFirestore>; r2: ReturnType<typeof prodR2> }
  /** The COUNTED Firestore source with only its identity replaced (explicit object; the read-only surface is never spread). */
  const withIdentity = (c: Ctx, id: Record<string, unknown>): FirestoreMetadataSource => ({ identity: () => id as any, getDocument: c.fsrc.src.getDocument, queryPage: c.fsrc.src.queryPage })
  type Case = [string, (c: Ctx) => Partial<OrchestratorParams>, RegExp]
  const refusedBeforeReads: Case[] = [
    ['identical keys', () => ({ keys: { pseudonymKey: keys.pseudonymKey, integrityKey: new Uint8Array(keys.pseudonymKey) } }), /different from the pseudonymization key/],
    ['a missing integrity key', () => ({ keys: { pseudonymKey: keys.pseudonymKey } as any }), /integrity key is required/],
    ['a weak pseudonymization key', () => ({ keys: { pseudonymKey: new Uint8Array(32).fill(1), integrityKey: keys.integrityKey } }), /not random enough/],
    ['the fake-source test key', () => ({ keys: { pseudonymKey: FAKE_SOURCE_TEST_PSEUDONYM_KEY, integrityKey: keys.integrityKey } }), /fake-source test key/],
    ['a FAKE Firestore source', () => ({ firestore: createFakeFirestoreSource(mainWorld().collections) }), /not a production identity \(fake sources are refused\)/],
    ['an unverified Firestore identity', c => ({ firestore: withIdentity(c, { kind: 'impersonated-service-account', verified: false, principal: PRINCIPAL, projectId: PROJECT, databaseId: '(default)' }) }), /not verified/],
    ['another project', () => ({ target: { ...target, projectId: 'registerdesk-sim2' } }), /different project/],
    ['another database', () => ({ target: { ...target, databaseId: 'other-db' } }), /different database/],
    ['another principal', c => ({ firestore: withIdentity(c, { kind: 'impersonated-service-account', verified: true, principal: `firebase-adminsdk@${PROJECT}.iam.gserviceaccount.com`, projectId: PROJECT, databaseId: '(default)' }) }), /dedicated inventory service account/],
    ['the simulation environment', () => ({ target: { ...target, environment: 'simulation' } }), /production or rehearsal/],
    ['an ambiguous environment', () => ({ target: { ...target, environment: 'staging' } }), /production or rehearsal/],
    ['production label on a non-production project', () => ({ target: { ...target, environment: 'production' } }), /production is valid only for the production project/],
    // P2.3 WP-7 — the R2 identity is now checked after the checkpoint (see below); a missing stage is refused up front
    ['no R2 stage in full mode', () => ({ r2: undefined }), /full mode needs the R2 stage/],
    ['an R2 source instead of an R2 stage', c => ({ r2: c.r2.src as any }), /full mode needs the R2 stage/],
    ['an existing checkpoint file', () => { const d = freshDir(); fs.writeFileSync(path.join(d, CHECKPOINT_FILES[0]), '{}'); return { output: path.join(d, 'inventory-dataset.json') } }, /checkpoint path is refused — .*already exists/],
    ['output inside the repository', () => ({ output: path.join(repo, 'a4-orch.json') }), /inside the repository/],
    ['output inside a worktree', () => ({ output: path.join(repositoryRoots(repo).find(r => r.toLowerCase() !== fs.realpathSync.native(repo).toLowerCase()) ?? repo, 'a4-orch.json') }), /inside the repository or one of its Git worktrees/],
    ['an existing output file', () => { const d = freshDir(); fs.writeFileSync(path.join(d, 'inventory-dataset.json'), '{}'); return { output: path.join(d, 'inventory-dataset.json') } }, /already exists/],
    ['an unsigned resume', () => ({ resumeText: '{"kind":"x"}' }), /failed its integrity check — no integrity tag/],
    ['a resume signed with another key', () => ({ resumeText: serializeSignedArtifact('dataset', { kind: 'x', source: { kind: 'firestore-rest', projectId: PROJECT } }, key()) }), /signed with a different integrity key/],
    ['an already-aborted run', () => { const c = new AbortController(); c.abort(); return { signal: c.signal } }, /interrupted/],
  ]
  it.each(refusedBeforeReads)('refuses %s — BEFORE any Firestore read or R2 call, writing nothing', async (_l, over, msg) => {
    const dir = freshDir()
    const fsrc = prodFirestore(); const r2 = prodR2()
    const o = over({ fsrc, r2 })
    await expect(runExtraction(params({ dir, firestore: fsrc.src, r2: stageOf(r2.src), ...o }))).rejects.toThrow(msg)
    expect(fsrc.reads()).toBe(0)
    expect(r2.calls).toEqual([])
    expect(fs.readdirSync(dir)).toEqual([])
    expect(fs.existsSync(path.join(repo, 'a4-orch.json'))).toBe(false)
  })

  // ─── P2.3 WP-7 — the R2 stage: after the signed Firestore checkpoint, verified and budgeted BEFORE any R2 call ───
  const refusedBeforeR2: Array<[string, (r2: ReturnType<typeof prodR2>) => R2StageProvider, RegExp | (new (...a: any[]) => Error)]> = [
    ['a FAKE R2 source', () => stageOf(createFakeR2MetadataSource(mainWorld().r2)), /R2 source is not a production identity/],
    ['an unverified R2 identity', () => stageOf(prodR2({ verified: false }).src), /R2 source identity is not verified/],
    ['an R2 identity with write scope', () => stageOf(prodR2({ allowedActions: ['HeadObject', 'ListObjectsV2', 'PutObject'] }).src), /R2 source identity is invalid/],
    // L1 (W7-a) — design A is refused by the orchestrator itself, for the listing source and for the HEAD-phase source
    ['a metadata-Worker (design A) identity', () => stageOf(prodR2({ kind: 'metadata-worker', principal: 'inventory-extractor-client', operations: ['head', 'identity', 'list'], allowedActions: undefined, ttlSeconds: undefined }).src), /only design B \(temporary credentials\) is accepted/],    ['a stage without an R2 source', () => async () => ({ assertBudget: () => undefined, beginHeads: async () => undefined, close: () => undefined }) as any, /did not provide an R2 metadata source/],
    ['a stage without a budget check', r2 => async () => ({ source: r2.src, beginHeads: async () => r2.src, close: () => undefined }) as any, /no budget check/],
    ['a stage without a HEAD phase', r2 => async () => ({ source: r2.src, assertBudget: () => undefined, close: () => undefined }) as any, /no HEAD phase/],
    ['a stage that cannot close its credentials (L4)', r2 => async () => ({ source: r2.src, assertBudget: () => undefined, beginHeads: async () => r2.src }) as any, /cannot close its credentials/],
    ['a refused credential (the stage provider throws)', () => async () => { throw new R2SessionRefusal(['the private credential must grant exactly HeadObject']) }, R2SessionRefusal],
    ['a credential that would not outlive the stage (W7-e)', r2 => stageOf(r2.src, () => { throw new R2SessionRefusal(['the R2 credential has 100 s left but the R2 stage needs about 200 s (10 calls)']) }), /needs about 200 s/],
  ]
  it.each(refusedBeforeR2)('refuses %s — after the checkpoint, BEFORE any R2 call; nothing final published', async (_l, mk, want) => {
    const dir = freshDir()
    const r2 = prodR2()
    const run = runExtraction(params({ dir, r2: mk(r2) }))
    if (want instanceof RegExp) await expect(run).rejects.toThrow(want); else await expect(run).rejects.toBeInstanceOf(want)
    expect(r2.calls).toEqual([])
    expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES].sort())        // only the signed checkpoint
    const cp = publishedDataset(path.join(dir, CHECKPOINT_FILES[0]), keys.integrityKey)
    expect(cp.extraction.r2.state).toBe('not_started')
    expect(pendingPartialFiles()).toEqual([])
  })

  it('L1 (W7-a): a design-A source returned by the HEAD phase is refused before ANY HEAD; nothing final', async () => {
    const dir = freshDir()
    const r2 = prodR2()
    const workerKind = prodR2({ kind: 'metadata-worker', principal: 'inventory-extractor-client', operations: ['head', 'identity', 'list'], allowedActions: undefined, ttlSeconds: undefined })
    await expect(runExtraction(params({ dir, r2: stageOf(r2.src, undefined, undefined, () => workerKind.src) }))).rejects.toThrow(/only design B \(temporary credentials\) is accepted/)
    expect(r2.calls.every(c => c.startsWith('public:list:'))).toBe(true)
    expect(workerKind.calls).toEqual([])
    expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES].sort())
  })

  it('W7-e: the stage receives the Firestore-COMPLETE dataset; the budget check gets the estimate before any R2 call', async () => {
    const r2 = prodR2()
    const seen = { datasets: [] as any[], estimates: [] as R2WorkEstimate[] }
    let callsAtBudget = -1
    const r = await runExtraction(params({ r2: stageOf(r2.src, () => { callsAtBudget = r2.calls.length }, seen) }))
    expect(r.complete).toBe(true)
    expect(seen.datasets).toHaveLength(1)
    expect(seen.datasets[0].extraction).toMatchObject({ firestore: { state: 'exhausted' }, r2: { state: 'not_started' } })
    expect(seen.estimates).toHaveLength(1)
    expect(seen.estimates[0].calls).toBeGreaterThan(0)
    expect(callsAtBudget).toBe(0)
  })

  it('W7-f: R2-ONLY resume from the checkpoint — no Firestore read, no new checkpoint, the same complete result', async () => {
    const dir = freshDir()
    const failed = prodR2()
    await expect(runExtraction(params({ dir, r2: stageOf(failed.src, () => { throw new R2SessionRefusal(['too short']) }) }))).rejects.toBeInstanceOf(R2SessionRefusal)
    const cpText = fs.readFileSync(path.join(dir, CHECKPOINT_FILES[0]), 'utf8')
    const fsrc = prodFirestore(); const r2 = prodR2(); const id = freshIdentity(); const logs: string[] = []
    // the same output path: the existing checkpoint is not rewritten (an R2-only resume publishes none)
    const r = await runExtraction(params({ dir, firestore: fsrc.src, r2: stageOf(r2.src), identity: id.session, resumeText: cpText, log: l => logs.push(l) }))
    expect(fsrc.reads()).toBe(0)
    expect(r2.calls.length).toBeGreaterThan(0)
    expect(r.checkpoint).toBeUndefined()
    expect(r).toMatchObject({ firestore: 'exhausted', r2: 'complete', complete: true })
    expect(logs).toContain('resuming a verified Firestore checkpoint: the R2 stage only')
    expect(id.calls()).toBe(1)                                                       // assertFresh before the R2 stage only
    expect(fs.readFileSync(path.join(dir, CHECKPOINT_FILES[0]), 'utf8')).toBe(cpText)
    expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES, 'inventory-dataset.json', 'inventory-dataset.manifest.json'].sort())
    const direct = await runExtraction(params())
    expect(r.counts).toEqual(direct.counts)
    // a COMPLETED dataset is never resumed into a second R2 stage
    await expect(runExtraction(params({ resumeText: fs.readFileSync(r.output, 'utf8') }))).rejects.toThrow(/already ran/)
  })

  it('W7-h: R2 401/403 at the N-th call STOPS the stage — nothing final; the checkpoint then resumes cleanly', async () => {
    for (const nth of [1, 5]) {
      const dir = freshDir()
      const inner = prodR2()
      let n = 0
      const revoking: R2MetadataSource = {
        bucketIdentity: () => inner.src.bucketIdentity(),
        list: (...a) => { if (++n === nth) throw new R2CredentialRevokedError('the R2 credential was rejected (HTTP 403); the R2 stage stops'); return inner.src.list(...a) },
        head: (...a) => { if (++n === nth) throw new R2CredentialRevokedError('the R2 credential was rejected (HTTP 401); the R2 stage stops'); return inner.src.head(...a) },
      }
      await expect(runExtraction(params({ dir, r2: stageOf(revoking) }))).rejects.toBeInstanceOf(R2CredentialRevokedError)
      expect(n).toBe(nth)                                                            // no further R2 call after the stop
      expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES].sort())
      const resumed = await runExtraction(params({ resumeText: fs.readFileSync(path.join(dir, CHECKPOINT_FILES[0]), 'utf8') }))
      expect(resumed).toMatchObject({ r2: 'complete', complete: true })
    }
  })

  it('three credentials: EVERY listing runs first; the HEAD phase gets exactly the discovered approved keys; ZERO HEAD before it', async () => {
    const r2 = prodR2()
    const seen = { datasets: [] as any[], estimates: [] as R2WorkEstimate[], heads: [] as Array<readonly string[]> }
    let callsAtHeads: string[] = []
    const r = await runExtraction(params({ r2: stageOf(r2.src, undefined, seen, approved => { callsAtHeads = [...r2.calls]; void approved; return r2.src }) }))
    expect(r).toMatchObject({ r2: 'complete', complete: true })
    expect(seen.heads).toHaveLength(1)
    const listedApproved = mainWorld().r2.public.map(o => o.key).sort()
    expect(seen.heads[0]).toEqual(listedApproved)
    expect(callsAtHeads.length).toBeGreaterThan(0)
    expect(callsAtHeads.every(c => c.startsWith('public:list:'))).toBe(true)              // nothing but listings before the HEAD phase
    expect(r2.calls.slice(callsAtHeads.length).every(c => /^(private|public):head:/.test(c))).toBe(true)
  })

  it('a refused public HEAD credential stops the stage before ANY HEAD; a rerun from the checkpoint lists afresh with new credentials', async () => {
    const dir = freshDir()
    const r2 = prodR2()
    let providerCalls = 0
    const refusing: R2StageProvider = async ds => { providerCalls++; return stageOf(r2.src, undefined, undefined, () => { throw new R2SessionRefusal(['the public HEAD credential grants objects beyond the exact keys it is for']) })(ds) }
    await expect(runExtraction(params({ dir, r2: refusing }))).rejects.toBeInstanceOf(R2SessionRefusal)
    expect(r2.calls.length).toBeGreaterThan(0)
    expect(r2.calls.every(c => c.startsWith('public:list:'))).toBe(true)                  // listed, never HEADed
    expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES].sort())              // nothing final
    // the rerun: a NEW provider call (new credentials), a NEW listing — nothing from the failed run is reused
    const again = prodR2()
    const seen = { datasets: [] as any[], estimates: [] as R2WorkEstimate[], heads: [] as Array<readonly string[]> }
    const r = await runExtraction(params({ r2: stageOf(again.src, undefined, seen), resumeText: fs.readFileSync(path.join(dir, CHECKPOINT_FILES[0]), 'utf8') }))
    expect(providerCalls).toBe(1)
    expect(seen.datasets).toHaveLength(1)
    expect(again.calls.filter(c => c.startsWith('public:list:')).length).toBeGreaterThan(0)
    expect(r).toMatchObject({ r2: 'complete', complete: true })
  })

  it('an INCOMPLETE listing never enters the HEAD phase: no B prompt, no HEAD; the published dataset is incomplete', async () => {
    const inner = prodR2()
    const failingList: R2MetadataSource = {
      bucketIdentity: () => inner.src.bucketIdentity(),
      list: (side, prefix, cursor, limit) => (prefix === '' ? Promise.reject(Object.assign(new Error('bad listing'), { code: 'INVALID_RESPONSE' })) : inner.src.list(side, prefix, cursor, limit)),
      head: (...a) => inner.src.head(...a),
    }
    const seen = { datasets: [] as any[], estimates: [] as R2WorkEstimate[], heads: [] as Array<readonly string[]> }
    const r = await runExtraction(params({ r2: stageOf(failingList, undefined, seen) }))
    expect(seen.heads).toEqual([])
    expect(inner.calls.some(c => /:head:/.test(c))).toBe(false)
    expect(r).toMatchObject({ r2: 'stopped', complete: false })
    expect(publishedDataset(r.output, keys.integrityKey).incomplete).toContainEqual({ stage: 'r2', reason: 'the R2 listing did not complete, so no object was HEADed', resumable: false })
  })

  // ─── F-2 — cancellation during the R2 stage: no further R2 call; checkpoint kept; nothing final ───
  /** A production-kind R2 source over the fake world that aborts `controller` when `when(callIndex, op, prefixOrKey)` matches. */
  function aborting(controller: AbortController, when: (i: number, op: 'list' | 'head', k: string) => boolean) {
    const inner = prodR2()
    let i = 0
    const src: R2MetadataSource = {
      bucketIdentity: () => inner.src.bucketIdentity(),
      list: (side, prefix, cursor, limit) => { if (when(++i, 'list', prefix)) controller.abort(); return inner.src.list(side, prefix, cursor, limit) },
      head: (side, key) => { if (when(++i, 'head', key)) controller.abort(); return inner.src.head(side, key) },
    }
    return { src, calls: inner.calls }
  }
  it.each([
    ['during the listing', (i: number) => i === 2, (c: string[]) => expect(c.every(x => x.startsWith('public:list:'))).toBe(true)],
    ['between the listing and B (the whole-bucket listing was the last call)', (_i: number, op: string, k: string) => op === 'list' && k === '', (c: string[]) => expect(c.every(x => x.startsWith('public:list:'))).toBe(true)],
    ['during the HEAD phase', (_i: number, op: string) => op === 'head', (c: string[]) => expect(c.filter(x => /:head:/.test(x))).toHaveLength(1)],
  ] as const)('Ctrl-C %s: ExtractionInterrupted; no further R2 call; B never requested after it; only the checkpoint remains', async (_l, when, callsCheck) => {
    const dir = freshDir()
    const controller = new AbortController()
    const r2 = aborting(controller, when as (i: number, op: 'list' | 'head', k: string) => boolean)
    const seen = { datasets: [] as any[], estimates: [] as R2WorkEstimate[], heads: [] as Array<readonly string[]> }
    await expect(runExtraction(params({ dir, r2: stageOf(r2.src, undefined, seen), signal: controller.signal }))).rejects.toBeInstanceOf(ExtractionInterrupted)
    callsCheck(r2.calls)
    const n = r2.calls.length
    await new Promise(r => setTimeout(r, 20))
    expect(r2.calls).toHaveLength(n)                                              // nothing after the stop
    if (!r2.calls.some(x => /:head:/.test(x))) expect(seen.heads).toEqual([])      // B was never requested
    expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES].sort())
    expect(publishedDataset(path.join(dir, CHECKPOINT_FILES[0]), keys.integrityKey).extraction.r2.state).toBe('not_started')
    expect(pendingPartialFiles()).toEqual([])
  })
  it('Ctrl-C immediately before publication (after the R2 stage returned): nothing final; the checkpoint resumes cleanly', async () => {
    const dir = freshDir()
    const controller = new AbortController()
    await expect(runExtraction(params({ dir, signal: controller.signal, log: l => { if (l.startsWith('r2: ')) controller.abort() } }))).rejects.toBeInstanceOf(ExtractionInterrupted)
    expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES].sort())
    expect(pendingPartialFiles()).toEqual([])
    const resumed = await runExtraction(params({ resumeText: fs.readFileSync(path.join(dir, CHECKPOINT_FILES[0]), 'utf8') }))
    expect(resumed).toMatchObject({ r2: 'complete', complete: true })
  })

  // ─── L4 — the stage's credentials are closed exactly once on every outcome; closing never publishes ───
  /** Wraps a provider: counts the orchestrator's close() calls on the stage it returns; `throwOnClose` makes close() fail. */
  function counting(provider: R2StageProvider, throwOnClose = false) {
    const c = { closes: 0 }
    const wrapped: R2StageProvider = async ds => {
      const st = await provider(ds)
      return { ...st, close: () => { c.closes++; st.close(); if (throwOnClose) throw new Error('close failed') } }
    }
    return { provider: wrapped, c }
  }
  const outsidePrefix = (): R2MetadataSource => {
    const inner = prodR2()
    return { bucketIdentity: () => inner.src.bucketIdentity(), head: (...a) => inner.src.head(...a), list: async () => ({ items: [{ key: 'certificates/x.pdf', size: 1, etag: null, lastModified: null }], nextCursor: null }) }
  }
  const revokingAt = (nth: number): R2MetadataSource => {
    const inner = prodR2(); let n = 0
    const stop = () => { if (++n === nth) throw new R2CredentialRevokedError('the R2 listing credential was rejected (HTTP 403); the R2 stage stops') }
    return { bucketIdentity: () => inner.src.bucketIdentity(), list: (...a) => { stop(); return inner.src.list(...a) }, head: (...a) => { stop(); return inner.src.head(...a) } }
  }
  it.each([
    ['a refused listing budget (A)', () => stageOf(prodR2().src, () => { throw new R2SessionRefusal(['the listing credential has 10 s left']) }), R2SessionRefusal],
    ['a refused public HEAD credential (B)', () => stageOf(prodR2().src, undefined, undefined, () => { throw new R2SessionRefusal(['the public HEAD credential grants objects beyond the exact keys it is for']) }), R2SessionRefusal],
    ['an identity refusal after the provider (a fake R2 source)', () => stageOf(createFakeR2MetadataSource(mainWorld().r2)), /not a production identity/],
    ['R2 403 at the 1st call', () => stageOf(revokingAt(1)), R2CredentialRevokedError],
    ['R2 401/403 at the 6th call', () => stageOf(revokingAt(6)), R2CredentialRevokedError],
    ['a safety-check error from the extractor (a key outside the requested prefix)', () => stageOf(outsidePrefix()), InventoryTripwireError],
  ] as const)('L4: %s → the stage is closed exactly once; checkpoint kept; nothing final', async (_l, mk, want) => {
    const dir = freshDir()
    const { provider, c } = counting(mk() as R2StageProvider)
    const run = runExtraction(params({ dir, r2: provider }))
    if (want instanceof RegExp) await expect(run).rejects.toThrow(want); else await expect(run).rejects.toBeInstanceOf(want)
    expect(c.closes).toBe(1)
    expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES].sort())
    expect(pendingPartialFiles()).toEqual([])
  })
  it('L4: cancellation during the listing → closed exactly once; ExtractionInterrupted; checkpoint kept', async () => {
    const dir = freshDir()
    const controller = new AbortController()
    const inner = prodR2()
    const src: R2MetadataSource = { bucketIdentity: () => inner.src.bucketIdentity(), head: (...a) => inner.src.head(...a), list: (...a) => { controller.abort(); return inner.src.list(...a) } }
    const { provider, c } = counting(stageOf(src))
    await expect(runExtraction(params({ dir, r2: provider, signal: controller.signal }))).rejects.toBeInstanceOf(ExtractionInterrupted)
    expect(c.closes).toBe(1)
    expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES].sort())
  })
  it('L4: success → closed exactly once, BEFORE publication; the final dataset is published', async () => {
    const dir = freshDir()
    const logs: string[] = []
    let closesAtR2Log = -1
    const { provider, c } = counting(stageOf(prodR2().src))
    const r = await runExtraction(params({ dir, r2: provider, log: l => { logs.push(l); if (l.startsWith('r2: ')) closesAtR2Log = c.closes } }))
    expect(r).toMatchObject({ r2: 'complete', complete: true })
    expect(c.closes).toBe(1)
    expect(closesAtR2Log).toBe(1)                                                   // closed before anything final is written
  })
  it('L4: a close() that throws never masks the original failure and never publishes', async () => {
    const dir = freshDir()
    const { provider, c } = counting(stageOf(prodR2().src, () => { throw new R2SessionRefusal(['the listing credential has 10 s left']) }), true)
    await expect(runExtraction(params({ dir, r2: provider }))).rejects.toThrow(/the listing credential has 10 s left/)
    expect(c.closes).toBe(1)
    expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES].sort())
  })

  it('a failure while publishing the FINAL dataset leaves only the (already published) checkpoint', async () => {
    const dir = freshDir()
    let links = 0
    const io: PublishIo = { ...nodePublishIo, link: (from, to) => { if (++links === 3) throw new Error('link failed'); nodePublishIo.link(from, to) } }
    await expect(runExtraction(params({ dir, io }))).rejects.toThrow(/link failed/)
    expect(fs.readdirSync(dir).sort()).toEqual([...CHECKPOINT_FILES].sort())
    expect(pendingPartialFiles()).toEqual([])
  })

  it('a resume of a dataset for another project (validly signed) is refused before reads', async () => {
    const dir = freshDir()
    const c = await runExtraction(params({ dir, mode: 'canary', r2: undefined }))
    const payload = JSON.parse(fs.readFileSync(c.output, 'utf8')); delete payload.integrity
    payload.source.environment = 'production'
    const fsrc = prodFirestore()
    await expect(runExtraction(params({ firestore: fsrc.src, resumeText: serializeSignedArtifact('dataset', payload, keys.integrityKey) }))).rejects.toThrow(/different source, project, environment or database/)
    expect(fsrc.reads()).toBe(0)
  })

  it('an interruption during extraction publishes nothing', async () => {
    const dir = freshDir()
    const controller = new AbortController()
    const fsrc = prodFirestore({ onRead: () => controller.abort() })
    await expect(runExtraction(params({ dir, firestore: fsrc.src, signal: controller.signal }))).rejects.toBeInstanceOf(ExtractionInterrupted)
    expect(fsrc.reads()).toBeGreaterThan(0)
    expect(fs.readdirSync(dir)).toEqual([])
    expect(pendingPartialFiles()).toEqual([])
  })

  it('a failure while publishing removes every partial and already-linked file (all or nothing)', async () => {
    for (const failOn of ['manifest-link', 'dataset-link', 'second-write'] as const) {
      const dir = freshDir()
      let writes = 0
      const io: PublishIo = {
        writeExclusive: (f, t, m) => { if (failOn === 'second-write' && ++writes === 2) throw new Error('disk full'); nodePublishIo.writeExclusive(f, t, m) },
        link: (from, to) => { if ((failOn === 'manifest-link' && to.endsWith('.manifest.json')) || (failOn === 'dataset-link' && !to.endsWith('.manifest.json'))) throw new Error('link failed'); nodePublishIo.link(from, to) },
        unlink: nodePublishIo.unlink,
      }
      await expect(runExtraction(params({ dir, io }))).rejects.toThrow(/disk full|link failed/)
      expect(fs.readdirSync(dir), failOn).toEqual([])
    }
    expect(pendingPartialFiles()).toEqual([])
  })

  it('an interruption DURING publication (signal handler cleanup) leaves nothing behind', async () => {
    const dir = freshDir()
    const controller = new AbortController()
    let seen: string[] = []
    const io: PublishIo = {
      ...nodePublishIo,
      link: (from, to) => {
        seen = pendingPartialFiles()
        controller.abort(); cleanupPartialFiles()                               // what the CLI's SIGINT handler does
        nodePublishIo.link(from, to)                                             // the source temp file is gone → fails
      },
    }
    await expect(runExtraction(params({ dir, io, signal: controller.signal }))).rejects.toThrow()
    expect(seen.length).toBe(2)
    expect(fs.readdirSync(dir)).toEqual([])
    expect(pendingPartialFiles()).toEqual([])
  })
})
