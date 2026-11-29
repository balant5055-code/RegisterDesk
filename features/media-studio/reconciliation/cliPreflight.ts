// RD-STORAGE-04 Phase 2B.1.1 — the reconciliation CLI's SAFETY PREFLIGHT. PURE: no imports, no I/O
// of its own (the caller injects the file reader), no env reads (the caller passes a shell snapshot).
//
// It runs BEFORE any module that reads the environment is loaded, and decides — or refuses — the
// exact environment the scan will use. EMULATOR-ONLY in this phase: there is no production option.
//
// Refuses (exit code 2) unless ALL hold:
//   • `--read-only` is present (the only mode that exists);
//   • `--env-file <path>` is given and the file exists and is readable (no `.env.local` default);
//   • the env FILE is authoritative for every sensitive variable: a shell value that differs is a
//     refusal, never a silent redirect — except the emulator HOSTS, which the shell may set ONLY to a
//     loopback host (127.0.0.1 / localhost / ::1), reported as "from shell";
//   • FIRESTORE_EMULATOR_HOST is set to a loopback host:port (so Firebase Admin uses the emulator and
//     initialises with NO credential — lib/firebase/admin.ts);
//   • the Firebase Admin project (GCLOUD_PROJECT — what Admin uses in emulator mode) is a `demo-…`
//     project equal to the expected one, and every other project id variable agrees with it;
//   • VERCEL_ENV is not production/preview, GOOGLE_APPLICATION_CREDENTIALS is empty;
//   • NO R2 credential and NO public bucket are configured — a scan in this phase never reaches a
//     real Cloudflare bucket. Private and public inspection are therefore reported as SKIPPED.

import { DEDICATED_PROJECT_REFUSAL, isDedicatedInventoryProject } from '../inventory/toolingRequirements'
// The pure tooling requirements, re-exported so the reconcile CLI (which statically imports only node built-ins and
// this preflight) can check the Node version before anything else loads.
export { INVENTORY_MIN_NODE, inventoryNodeSupported } from '../inventory/toolingRequirements'

// RD-STORAGE Commit 1 — a DEDICATED reconciliation emulator project; the shared development project
// (demo-registerdesk) is refused, like every other inventory/reconciliation tool (inventoryGuards).
export const DEFAULT_EMULATOR_PROJECT = 'demo-rdinv-local'

/** Variables that decide WHERE the scan connects. The env file is authoritative for each. */
export const SENSITIVE_KEYS = [
  'FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST',
  'GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'NEXT_PUBLIC_FIREBASE_PROJECT_ID', 'FIREBASE_CONFIG',
  'FIREBASE_SERVICE_ACCOUNT_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  'R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY',
  'R2_PUBLIC_BUCKET', 'R2_PUBLIC_BUCKET_ENV', 'R2_PUBLIC_URL', 'R2_BUCKET_ENV', 'VERCEL_ENV',
] as const

/** The shell may point these at a LOOPBACK emulator only (e.g. a private port). */
const SHELL_OVERRIDABLE_HOSTS = new Set(['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST'])

const R2_CREDENTIALS = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'] as const

export interface PreflightInput {
  argv:     readonly string[]
  /** A snapshot of the shell environment BEFORE anything is loaded. */
  shellEnv: Readonly<Record<string, string | undefined>>
  /** Reads the env file: its text, or null when it does not exist / cannot be read. */
  readFile: (path: string) => string | null
}

export interface PreflightOk {
  ok: true
  /** Variables to APPLY to process.env (file values, plus a permitted loopback host override). */
  apply:   Record<string, string>
  envFile: string
  firestore: { emulatorHost: string; hostSource: 'env file' | 'shell'; adminProjectId: string }
  deploymentEnv: string
  privateInspection: { status: 'skipped'; reason: string }
  publicInspection:  { status: 'skipped'; reason: string }
}
export interface PreflightRefusal { ok: false; exitCode: 2; error: string }
export type PreflightResult = PreflightOk | PreflightRefusal

function argValue(argv: readonly string[], name: string): string | null | undefined {
  const i = argv.indexOf(name)
  if (i === -1) return undefined
  const v = argv[i + 1]
  return v === undefined || v.startsWith('--') ? null : v
}

/** CR-tolerant KEY=VALUE parser (quotes stripped, comments ignored). Values never leave this module. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    out[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  return out
}

/** host:port on a loopback interface — never a remote host. */
/**
 * RD-STORAGE Commit 1 — the reader's OWN emulator-only check (createReconciliationReader runs it on every call),
 * independent of this CLI preflight, so a future importer — a route, a cron, another script — can never read
 * production through the application's identity. The same rules the preflight leaves in force after it applies the
 * env file. Returns why the environment is refused, or null. Pure: reads only the object it is given.
 */
export function reconciliationEnvironmentError(env: Record<string, string | undefined>): string | null {
  const v = (k: string) => (env[k] ?? '').trim()
  const host = v('FIRESTORE_EMULATOR_HOST')
  if (!host || !isLoopbackHost(host)) return 'FIRESTORE_EMULATOR_HOST must be set to a loopback emulator host:port'
  for (const k of ['FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST']) {
    if (v(k) && !isLoopbackHost(v(k))) return `${k} must be empty or a loopback host:port`
  }
  const project = v('GCLOUD_PROJECT')
  if (!isDedicatedInventoryProject(project)) return `GCLOUD_PROJECT: ${DEDICATED_PROJECT_REFUSAL}`
  for (const k of ['GOOGLE_CLOUD_PROJECT', 'NEXT_PUBLIC_FIREBASE_PROJECT_ID']) {
    if (v(k) && v(k) !== project) return `${k} disagrees with GCLOUD_PROJECT`
  }
  if (v('VERCEL') || v('VERCEL_ENV') === 'production' || v('VERCEL_ENV') === 'preview') return 'running as a Vercel deployment is refused'
  if (v('GOOGLE_APPLICATION_CREDENTIALS')) return 'GOOGLE_APPLICATION_CREDENTIALS is set — emulator-only reads use no Google credentials'
  const r2 = [...R2_CREDENTIALS, 'R2_PUBLIC_BUCKET', 'R2_PUBLIC_URL'].filter(k => v(k))
  if (r2.length) return `Cloudflare R2 configuration is present (${r2.join(', ')}) — emulator-only reads never contact R2`
  return null
}

export function isLoopbackHost(v: string): boolean {
  const m = v.trim().match(/^(127\.0\.0\.1|localhost|\[::1\]|::1):(\d{1,5})$/)
  return !!m && Number(m[2]) > 0 && Number(m[2]) < 65536
}

const refuse = (error: string): PreflightRefusal => ({ ok: false, exitCode: 2, error })
const val = (e: Record<string, string | undefined>, k: string) => (e[k] ?? '').trim()

export function runPreflight(input: PreflightInput): PreflightResult {
  const { argv, shellEnv } = input
  if (!argv.includes('--read-only')) {
    return refuse('Refusing to run: pass --read-only to acknowledge this is a read-only inspection (no other mode exists).')
  }
  const envFile = argValue(argv, '--env-file')
  if (envFile === undefined || envFile === null || envFile.trim() === '') {
    return refuse('Refusing to run: --env-file <path> is REQUIRED (there is no default — .env.local is never loaded implicitly). Use the emulator env file, e.g. --env-file .env.emulator.')
  }
  const text = input.readFile(envFile)
  if (text === null) return refuse(`Refusing to run: the env file "${envFile}" does not exist or cannot be read.`)
  const file = parseEnvFile(text)

  const expectedProject = (argValue(argv, '--expect-project') ?? DEFAULT_EMULATOR_PROJECT).trim()
  if (!isDedicatedInventoryProject(expectedProject)) {
    return refuse(`Refusing to run: --expect-project: ${DEDICATED_PROJECT_REFUSAL}; got "${expectedProject}". Production projects are not supported in this phase.`)
  }

  // ── the env file is authoritative; the shell may not silently redirect ──────
  const apply: Record<string, string> = { ...file }
  const hostSource: Record<string, 'env file' | 'shell'> = {}
  for (const k of SENSITIVE_KEYS) {
    const shell = val(shellEnv, k)
    if (!shell) continue
    const fromFile = val(file, k)
    if (shell === fromFile) continue
    if (SHELL_OVERRIDABLE_HOSTS.has(k)) {
      if (!isLoopbackHost(shell)) return refuse(`Refusing to run: shell variable ${k} is not a loopback emulator host (127.0.0.1 / localhost / ::1 with a port).`)
      apply[k] = shell
      hostSource[k] = 'shell'
      continue
    }
    return refuse(`Refusing to run: shell variable ${k} differs from ${envFile}. The env file is authoritative for connection settings; unset ${k} in the shell.`)
  }
  const resolved: Record<string, string> = { ...apply }

  // ── emulator-only ───────────────────────────────────────────────────────────
  const host = val(resolved, 'FIRESTORE_EMULATOR_HOST')
  if (!host) return refuse('Refusing to run: FIRESTORE_EMULATOR_HOST is not set — this command runs against the Firestore emulator only.')
  if (!isLoopbackHost(host)) return refuse('Refusing to run: FIRESTORE_EMULATOR_HOST must be a loopback host:port (127.0.0.1 / localhost / ::1).')
  for (const k of ['FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST']) {
    const v = val(resolved, k)
    if (v && !isLoopbackHost(v)) return refuse(`Refusing to run: ${k} must be empty or a loopback host:port.`)
  }

  // Firebase Admin's project in emulator mode is GCLOUD_PROJECT (lib/firebase/admin.ts).
  const adminProject = val(resolved, 'GCLOUD_PROJECT')
  if (!adminProject) return refuse('Refusing to run: GCLOUD_PROJECT is not set — the Firebase Admin emulator project must be explicit.')
  if (adminProject !== expectedProject) {
    return refuse(`Refusing to run: the Firebase Admin project "${adminProject}" is not the expected emulator project "${expectedProject}".`)
  }
  for (const k of ['GOOGLE_CLOUD_PROJECT', 'NEXT_PUBLIC_FIREBASE_PROJECT_ID']) {
    const v = val(resolved, k)
    if (v && v !== adminProject) return refuse(`Refusing to run: ${k} ("${v}") disagrees with GCLOUD_PROJECT ("${adminProject}") — inconsistent emulator configuration.`)
  }
  const vercel = val(resolved, 'VERCEL_ENV').toLowerCase()
  if (vercel === 'production' || vercel === 'preview') return refuse(`Refusing to run: VERCEL_ENV is "${vercel}" — this command never runs as a deployed environment.`)
  if (val(resolved, 'GOOGLE_APPLICATION_CREDENTIALS')) return refuse('Refusing to run: GOOGLE_APPLICATION_CREDENTIALS is set — emulator-only scans use no Google credentials.')

  // ── no real Cloudflare R2 in this phase ─────────────────────────────────────
  const r2Set = R2_CREDENTIALS.filter(k => val(resolved, k))
  if (r2Set.length > 0) return refuse(`Refusing to run: R2 credentials are configured (${r2Set.join(', ')}) — emulator-only scans never contact Cloudflare R2. Use an env file with empty R2 credentials.`)
  if (val(resolved, 'R2_PUBLIC_BUCKET')) return refuse('Refusing to run: R2_PUBLIC_BUCKET is configured — emulator-only scans never contact Cloudflare R2.')

  return {
    ok: true,
    apply,
    envFile,
    firestore: { emulatorHost: host, hostSource: hostSource.FIRESTORE_EMULATOR_HOST ?? 'env file', adminProjectId: adminProject },
    deploymentEnv: vercel || 'development',
    privateInspection: { status: 'skipped', reason: 'R2 not configured' },
    publicInspection:  { status: 'skipped', reason: 'public storage not configured' },
  }
}

/** The banner printed before anything runs. Variable names and non-secret identifiers only. */
export function formatPreflightBanner(p: PreflightOk): string {
  return [
    'RegisterDesk public media reconciliation — READ-ONLY · EMULATOR-ONLY',
    `env file: ${p.envFile} · deployment: ${p.deploymentEnv}`,
    `Firestore: EMULATOR at ${p.firestore.emulatorHost} (host from ${p.firestore.hostSource}) · Firebase Admin project: ${p.firestore.adminProjectId}`,
    `private inspection: ${p.privateInspection.status} (${p.privateInspection.reason})`,
    `public inspection: ${p.publicInspection.status} (${p.publicInspection.reason})`,
  ].join('\n')
}
