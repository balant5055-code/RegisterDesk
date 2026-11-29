// P2.3 WP-5 (K-3) — the RESTRICTED launcher for the four offline inventory tools.
//
// The offline tools accept the integrity key ONLY from a parent process over a private IPC channel
// (integrityKeyHandoff.ts) — never from arguments, the environment, stdin or a file. This module is that parent:
//   • exactly ONE of four fixed tools, by name — import | scan | merge | plan — each mapped to a FIXED script path in
//     this repository; no executable, path, shell or command string is ever taken from the caller;
//   • the child is `<this node> <jiti-cli> <fixed script> <tool arguments…>`, spawned WITHOUT a shell, with stdio
//     [ignore, out, out, ipc]; the key is handed over in memory when the child asks (serveIntegrityKey), once;
//   • tool arguments are non-secret: key-like flags, control characters and ANY rendering of the key are refused;
//     the environment must not carry key- or token-like names, nor the key in any value;
//   • the key copy is zeroed when the child exits; the IPC channel is closed; an abort (Ctrl-C, SIGTERM) kills the
//     child, escalating to SIGKILL; a spawn failure resolves (never hangs).
// HMAC verification and key-id matching stay entirely in the tools (unchanged).

import path from 'node:path'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { assertIntegrityKey } from './integrity'
import { serveIntegrityKey, KEY_REQUEST_TYPE } from './integrityKeyHandoff'

/** The ONLY tools the launcher can start, and their fixed scripts (relative to the repository root). */
export const OFFLINE_TOOLS = Object.freeze({
  import: 'scripts/import-inventory-dataset.ts',
  scan:   'scripts/inventory-emulator.ts',
  merge:  'scripts/merge-reconcile-reports.ts',
  plan:   'scripts/plan-public-backfill.ts',
} as const)
export type OfflineTool = keyof typeof OFFLINE_TOOLS
const TOOL_NAMES: readonly string[] = Object.freeze(Object.keys(OFFLINE_TOOLS))

export class OfflineLauncherRefusal extends Error {
  constructor(message: string) { super(message); this.name = 'OfflineLauncherRefusal' }
}

/** Exact match of one of the four names — never a path, an executable, a prototype key or a command string. */
export function resolveOfflineTool(name: unknown): OfflineTool {
  if (typeof name !== 'string' || !TOOL_NAMES.includes(name)) {
    throw new OfflineLauncherRefusal(`the tool must be one of: ${TOOL_NAMES.join(', ')} (no paths, executables or commands)`)
  }
  return name as OfflineTool
}

/** Every rendering of the key a careless argument or variable could carry. */
export function keyForms(key: Uint8Array): string[] {
  const b = Buffer.from(key)
  return [b.toString('hex'), b.toString('base64'), b.toString('base64').replace(/=+$/, ''), b.toString('base64url')]
}
const containsKey = (s: string, forms: readonly string[]) => forms.some(f => s.includes(f) || s.toLowerCase().includes(f.toLowerCase()))

const KEY_FLAG = /^--?([a-z-]*key[a-z-]*|integrity[a-z-]*|pseudonym[a-z-]*|hmac[a-z-]*|token[a-z-]*|secret[a-z-]*|password[a-z-]*)(=.*)?$/i
const CONTROL = /[\u0000-\u001f\u007f]/

/** Tool arguments are non-secret. With `forms`, any argument carrying the key in any rendering is refused. */
export function checkToolArgs(args: unknown, forms: readonly string[] = []): string[] {
  if (!Array.isArray(args)) throw new OfflineLauncherRefusal('the tool arguments must be a list')
  args.forEach((a, i) => {
    if (typeof a !== 'string') throw new OfflineLauncherRefusal(`argument ${i + 1} is not text`)
    if (a.length > 4096) throw new OfflineLauncherRefusal(`argument ${i + 1} is too long`)
    if (CONTROL.test(a)) throw new OfflineLauncherRefusal(`argument ${i + 1} contains a control character`)
    if (KEY_FLAG.test(a)) throw new OfflineLauncherRefusal(`argument ${i + 1} looks like a key or token option — keys are never passed as arguments`)
    if (forms.length && containsKey(a, forms)) throw new OfflineLauncherRefusal(`argument ${i + 1} contains the integrity key — keys are never passed as arguments`)
  })
  return args as string[]
}

/** Key- and token-like variable NAMES are refused; with `forms`, so is any VALUE carrying the key. Names only in messages. */
export function checkLauncherEnvironment(env: Record<string, string | undefined>, forms: readonly string[] = []): string | null {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (/INTEGRITY|HMAC|PSEUDONYM|INVENTORY_KEY/i.test(name)) return `${name} is set — keys are never read from the environment`
    if (/ACCESS_TOKEN|_TOKEN$|^TOKEN$|TOKEN_FILE/i.test(name)) return `${name} is set — tokens are never read from the environment`
    if (forms.length && containsKey(value, forms)) return `${name} contains the integrity key — keys are never placed in the environment`
  }
  return null
}

const MIN_DISTINCT_BYTES = 16
function checkKey(key: unknown): asserts key is Uint8Array {
  assertIntegrityKey(key)                                                       // length, degenerate, public test key
  if (new Set(key).size < MIN_DISTINCT_BYTES) throw new OfflineLauncherRefusal('the integrity key is not random enough (too few distinct bytes)')
}

export interface OfflineRunResult {
  /** The child's exit code (null when it was killed or never started). */
  status: number | null
  signal: string | null
  /** True when the child asked for the key over IPC (and was answered). */
  keyRequested: boolean
  interrupted: boolean
  /** A spawn failure, by class only. */
  spawnError: string | null
  stdout?: string
  stderr?: string
}

export async function runOfflineTool(p: {
  tool: OfflineTool
  args: string[]
  key: Uint8Array
  repoRoot: string
  env: Record<string, string | undefined>
  /** 'inherit' for the operator; 'pipe' captures output (tests). */
  stdio?: 'inherit' | 'pipe'
  signal?: AbortSignal
  /** Injected for tests (to observe exactly what is spawned); defaults to child_process.spawn. */
  spawnImpl?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  killGraceMs?: number
}): Promise<OfflineRunResult> {
  const tool = resolveOfflineTool(p.tool)
  checkKey(p.key)
  const forms = keyForms(p.key)
  const args = checkToolArgs(p.args, forms)
  const envProblem = checkLauncherEnvironment(p.env, forms)
  if (envProblem) throw new OfflineLauncherRefusal(envProblem)
  if (p.signal?.aborted) return { status: null, signal: null, keyRequested: false, interrupted: true, spawnError: null }

  const repoRoot = path.resolve(p.repoRoot)
  const script = path.join(repoRoot, OFFLINE_TOOLS[tool])
  const jitiCli = path.join(repoRoot, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(p.env)) if (typeof v === 'string') env[k] = v
  env.JITI_TSCONFIG_PATHS = path.join(repoRoot, 'tsconfig.json')               // fixed, non-secret
  const out = p.stdio === 'pipe' ? 'pipe' : 'inherit'
  const key = new Uint8Array(p.key)                                             // our own copy, zeroed at the end
  const doSpawn = p.spawnImpl ?? spawn

  return await new Promise<OfflineRunResult>(resolve => {
    let stdout = '', stderr = ''
    let keyRequested = false
    let interrupted = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let child: ChildProcess
    const finish = (r: Omit<OfflineRunResult, 'keyRequested' | 'interrupted' | 'stdout' | 'stderr'>) => {
      if (settled) return
      settled = true
      key.fill(0)
      if (killTimer) clearTimeout(killTimer)
      p.signal?.removeEventListener('abort', onAbort)
      try { if (child?.connected) child.disconnect() } catch { /* already closed */ }
      resolve({ ...r, keyRequested, interrupted, ...(out === 'pipe' ? { stdout, stderr } : {}) })
    }
    const onAbort = () => {
      interrupted = true
      if (!child || child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGTERM')
      killTimer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }, p.killGraceMs ?? 5000)
    }
    try {
      child = doSpawn(process.execPath, [jitiCli, script, ...args], { cwd: repoRoot, env: env as NodeJS.ProcessEnv, stdio: ['ignore', out, out, 'ipc'], shell: false, windowsHide: true })
    } catch (e) {
      return finish({ status: null, signal: null, spawnError: (e as { code?: string })?.code ?? 'SPAWN_FAILED' })
    }
    child.stdout?.on('data', d => { stdout += d })
    child.stderr?.on('data', d => { stderr += d })
    child.on('message', (m: unknown) => { if ((m as { type?: unknown } | null)?.type === KEY_REQUEST_TYPE) keyRequested = true })
    try { serveIntegrityKey(child, key) } catch { child.kill('SIGKILL'); return finish({ status: null, signal: null, spawnError: 'KEY_HANDOFF_FAILED' }) }
    child.once('error', e => finish({ status: null, signal: null, spawnError: (e as { code?: string })?.code ?? 'SPAWN_FAILED' }))
    child.once('close', (code, sig) => finish({ status: code, signal: sig, spawnError: null }))
    p.signal?.addEventListener('abort', onAbort, { once: true })
  })
}
