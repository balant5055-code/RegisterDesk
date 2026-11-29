// RD-STORAGE-05 Phase 2C.2 — isolation guards for the EMULATOR-ONLY inventory wrapper.
//
// This module imports NOTHING from the application (node built-ins only), so it can be loaded and
// armed before any other code. It provides:
//   • checkInventoryEnvironment — refuses a process environment that carries ANY application,
//     production, preview, credential or real-storage configuration (e.g. a loaded .env.local);
//   • parseLoopbackHost / isDemoProject — the only Firestore target and project accepted;
//   • installModuleGuard — refuses to RESOLVE Firebase / Google auth / AWS SDK / Sentry packages and
//     the application modules that read credentials or construct real clients;
//   • installNetworkGuard — refuses every outbound connection except plain HTTP to the ONE loopback
//     emulator host:port (no TLS, no DNS for anything but localhost, no metadata server);
//   • readOnlySurface — a tripwire proxy: touching any member the read-only port does not declare
//     (upload, delete, signedUrl, set, …) throws immediately.
//
// These are defence in depth for an emulator-only tool. They are NOT a production security boundary
// and this wrapper is NOT approved for production use (see docs/RD-STORAGE-05-ISOLATED-INVENTORY-WRAPPER.md).
//
// P2.3 WP-3 — installNetworkGuard also has a PRODUCTION profile (HTTPS to the O-4 hosts, per purpose; see
// productionNetworkPolicy.ts). It is additive: the offline and loopback profiles behave exactly as before. It does
// not enable production by itself — every production factory/target still refuses (two locks; productionActivation.ts).

import { INVENTORY_MIN_NODE, inventoryNodeSupported } from './toolingRequirements'
import nodeModule from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import tls from 'node:tls'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import http2 from 'node:http2'
import dgram from 'node:dgram'
import childProcess from 'node:child_process'
import workerThreads from 'node:worker_threads'
// P2.3 WP-3 — the production profile's pure policy (derived from the O-4 policy; no I/O, no application code).
import { checkTlsTarget as importedCheckTlsTarget, evaluateProductionRequest as importedEvaluateProductionRequest, isPublicAddress as importedIsPublicAddress, validateNetworkTarget as importedValidateNetworkTarget, type ProductionNetworkTarget } from './productionNetworkPolicy'
import type { R2NetworkTarget } from './r2NetworkPolicy'
// P2.3 WP-7 (M-2) — the ONE activation policy (it imports only the dependency-free adapterErrors.ts: no cycle).
import { assertProductionActivated as importedAssertProductionActivated } from './productionActivation'

// P2.3 WP-7 (M-1) — the policy and activation functions, captured ONCE at module load (the guard loads first): a later
// reassignment of an exported binding (jiti reads `module.fn` at call time) can never replace what the guard calls.
const checkTlsTarget = importedCheckTlsTarget
const evaluateProductionRequest = importedEvaluateProductionRequest
const isPublicAddress = importedIsPublicAddress
const validateNetworkTarget = importedValidateNetworkTarget
const assertProductionActivated = importedAssertProductionActivated

// RD-STORAGE Commit 1 — shared tooling requirements (pure module), re-exported for existing importers.
export {
  INVENTORY_MIN_NODE, inventoryNodeSupported,
  DEDICATED_INVENTORY_PROJECT_PREFIX, isDedicatedInventoryProject, DEDICATED_PROJECT_REFUSAL,
} from './toolingRequirements'

export class InventoryTripwireError extends Error {
  constructor(message: string) {
    super(`TRIPWIRE: ${message}`)
    this.name = 'InventoryTripwireError'
  }
}

// ─── environment ───────────────────────────────────────────────────────────────

/** Every variable the application reads (from .env.example) plus real-storage / provider families. */
export const APPLICATION_ENV_NAMES: readonly string[] = [
  'NEXT_PUBLIC_FIREBASE_API_KEY', 'NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN', 'NEXT_PUBLIC_FIREBASE_PROJECT_ID',
  'NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET', 'NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID', 'NEXT_PUBLIC_FIREBASE_APP_ID',
  'NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID', 'NEXT_PUBLIC_FIREBASE_EMULATOR',
  'FIREBASE_SERVICE_ACCOUNT_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'NEXT_PUBLIC_RAZORPAY_KEY_ID', 'RAZORPAY_WEBHOOK_SECRET',
  'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'SES_FROM_EMAIL', 'SES_FROM_NAME', 'SUPPORT_EMAIL',
  'META_APP_ID', 'META_APP_SECRET', 'META_ACCESS_TOKEN', 'META_PHONE_NUMBER_ID', 'META_BUSINESS_ACCOUNT_ID',
  'META_WEBHOOK_VERIFY_TOKEN', 'META_API_VERSION',
  'TICKET_SECRET', 'NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_BASE_URL', 'ADMIN_UIDS', 'CRON_SECRET',
  'WALLET_TOPUP_SWEEP_MODE', 'LICENCE_ACTIVATION_SWEEP_MODE', 'SENTRY_DSN', 'NEXT_PUBLIC_SENTRY_DSN',
  'OPS_ALERT_WEBHOOK_URL', 'RESEND_WEBHOOK_SECRET', 'RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'RESEND_FROM_NAME',
  'RECEIPT_TOKEN_SECRET', 'ATTENDEE_SESSION_SECRET', 'PAYOUT_PII_SECRET',
  'R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_PUBLIC_URL',
  'R2_PUBLIC_BUCKET', 'R2_PUBLIC_BUCKET_ENV', 'R2_BUCKET_ENV',
]

/** Whole families refused by prefix (credentials, real storage, providers, monitoring, deployment). */
const REFUSED_PREFIXES = [
  'R2_', 'AWS_', 'CLOUDFLARE_', 'CF_', 'SENTRY_', 'NEXT_PUBLIC_SENTRY', 'NEXT_PUBLIC_FIREBASE_', 'NEXT_PUBLIC_R2',
  'RAZORPAY_', 'NEXT_PUBLIC_RAZORPAY', 'CASHFREE_', 'NEXT_PUBLIC_CASHFREE', 'SES_', 'META_', 'WHATSAPP_',
  'RESEND_', 'GOOGLE_', 'CLOUDSDK_', 'GCP_', 'VERCEL_',
]
/** Any variable whose NAME says it holds a secret or credential. */
const SECRET_NAME = /(SECRET|PRIVATE_KEY|ACCESS_KEY|PASSWORD|CREDENTIAL|SERVICE_ACCOUNT|API_KEY|_TOKEN$|^TOKEN$)/i

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const EMULATOR_HOST_VARS = ['FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST', 'FIREBASE_DATABASE_EMULATOR_HOST', 'PUBSUB_EMULATOR_HOST']
const PROJECT_VARS = ['GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'FIREBASE_PROJECT_ID']

export interface LoopbackHost { host: string; port: number; hostPort: string }

/** `127.0.0.1:18085`, `localhost:18085` or `[::1]:18085` — nothing else. */
export function parseLoopbackHost(v: unknown): LoopbackHost | null {
  if (typeof v !== 'string') return null
  const m = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(v.trim())
  if (!m) return null
  const port = Number(m[2])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host: m[1] === '[::1]' ? '::1' : m[1], port, hostPort: `${m[1]}:${port}` }
}

/** A Firebase demo project: never backed by real resources. */
export function isDemoProject(v: unknown): v is string {
  return typeof v === 'string' && /^demo-[a-z0-9][a-z0-9-]{0,40}$/.test(v)
}

/**
 * Refuses (returns an error message) unless the process environment is free of application,
 * production, preview, credential and real-storage configuration. Values are never echoed.
 */
export function checkInventoryEnvironment(
  env: Record<string, string | undefined>,
  expect: { projectId: string; emulatorHostPort: string },
): string | null {
  const set = Object.entries(env).filter(([, v]) => typeof v === 'string' && v.trim() !== '')
  for (const [k, raw] of set) {
    const v = (raw as string).trim()
    if (k === 'VERCEL_ENV') {
      if (v === 'production' || v === 'preview') return `VERCEL_ENV is "${v}" — the inventory wrapper never runs as a deployed environment.`
      if (v !== 'development') return 'VERCEL_ENV has an unrecognised value — unset it.'
      continue
    }
    if (k === 'FIRESTORE_EMULATOR_HOST') {
      if (v !== expect.emulatorHostPort) return 'FIRESTORE_EMULATOR_HOST differs from --firestore-emulator-host — unset it or make them equal.'
      continue
    }
    if (EMULATOR_HOST_VARS.includes(k)) {
      if (!parseLoopbackHost(v)) return `${k} is not a loopback emulator host — unset it.`
      continue
    }
    if (PROJECT_VARS.includes(k)) {
      if (v !== expect.projectId) return `${k} names a different project than --project — unset it.`
      continue
    }
    if (APPLICATION_ENV_NAMES.includes(k)) return `${k} is set — the application environment (e.g. .env.local) must not be loaded for an inventory run. Use a clean shell.`
    if (REFUSED_PREFIXES.some(p => k.startsWith(p))) return `${k} is set — credential, provider, deployment or real-storage configuration is refused.`
    if (k.startsWith('FIREBASE_') || k === 'FIREBASE_TOKEN') return `${k} is set — Firebase configuration other than loopback emulator hosts is refused.`
    if (SECRET_NAME.test(k)) return `${k} looks like a credential — unset it before running the inventory wrapper.`
  }
  return null
}

// ─── module guard ──────────────────────────────────────────────────────────────

/** Packages that construct real Firebase / Google / AWS / Sentry clients. */
export const FORBIDDEN_PACKAGE = /^(firebase-admin|firebase|@firebase|@google-cloud|google-auth-library|gcp-metadata|googleapis|google-gax|@grpc|@aws-sdk|@smithy|@sentry|@opentelemetry)(\/|$)/

/**
 * Application files that read credentials, initialise real clients, or bind the PRODUCTION reader.
 * Matched against the resolved absolute path (jiti resolves every TypeScript module through
 * Module._resolveFilename, so this covers app modules as well as packages).
 */
export const FORBIDDEN_APP_FILES: readonly RegExp[] = Object.freeze([
  /[\\/]lib[\\/]env\.ts$/,
  /[\\/]lib[\\/]firebase[\\/]/,
  /[\\/]lib[\\/]monitoring[\\/]/,
  /[\\/]instrumentation\.ts$/,
  /[\\/]features[\\/]platform-storage[\\/]index\.ts$/,
  /[\\/]features[\\/]platform-storage[\\/](providers|services)[\\/]/,
  /[\\/]features[\\/]media-studio[\\/]reconciliation[\\/](reconciliationReader|cliPreflight)\.ts$/,
  /[\\/]features[\\/]media-studio[\\/](repositories|services|jobs)[\\/]/,
  /[\\/]features[\\/]public-gallery[\\/]/,
  /[\\/]lib[\\/]config[\\/](businessConfigService|resolveMediaConfig)\.ts$/,
  /[\\/]lib[\\/]events[\\/](lifecycle|publicEventAccess)\.ts$/,
  /[\\/]\.env[^\\/]*$/,
  // P2.3 WP-7 (F-2) — test code (test doubles, their signers and fixture credentials) never loads in a guarded process
  /[\\/]features[\\/]media-studio[\\/]tests[\\/]/,
])

/** The same packages, recognised by their INSTALLED path (loaders that resolve to absolute paths). */
export const FORBIDDEN_PACKAGE_PATH = /[\\/]node_modules[\\/](firebase-admin|firebase|@firebase|@google-cloud|google-auth-library|gcp-metadata|googleapis|google-gax|@grpc|@aws-sdk|@smithy|@sentry|@opentelemetry)[\\/]/

type ResolveFn = (request: string, ...rest: unknown[]) => string
interface ModuleInternals {
  _resolveFilename: ResolveFn
  registerHooks?: (hooks: { resolve: (s: string, c: unknown, next: (s: string, c: unknown) => { url: string }) => { url: string } }) => unknown
  syncBuiltinESMExports?: () => void
}
const mod = nodeModule as unknown as ModuleInternals
let moduleGuardInstalled = false

/** Explains why a module request / resolved file is refused, or null when allowed. */
export function forbiddenModuleReason(request: string, resolved: string | null): string | null {
  if (FORBIDDEN_PACKAGE.test(request) || FORBIDDEN_PACKAGE_PATH.test(request)) return `module "${shortPath(request)}" may initialise a real Firebase/Google/AWS/Sentry client`
  if (resolved && FORBIDDEN_PACKAGE_PATH.test(resolved)) return `module ${shortPath(resolved)} may initialise a real Firebase/Google/AWS/Sentry client`
  if (resolved && FORBIDDEN_APP_FILES.some(re => re.test(resolved))) return `application module ${shortPath(resolved)} reads credentials, binds real clients or is an environment file`
  return null
}
const shortPath = (p: string) => p.split(/[\\/]/).slice(-3).join('/')

function pathOf(p: unknown): string | null {
  if (typeof p === 'string') return p.startsWith('file:') ? fileURLToPath(p) : p
  if (p instanceof URL) return p.protocol === 'file:' ? fileURLToPath(p) : null
  if (Buffer.isBuffer(p)) return p.toString('utf8')
  return null
}

/**
 * Three independent layers, because no single Node hook sees every loader:
 *   1. Module._resolveFilename — CommonJS require (by request AND by resolved path);
 *   2. module.registerHooks resolve — native ESM import() and require (Node ≥ 22.15);
 *   3. fs read guard — refuses to READ the bytes of a forbidden package, application module or
 *      .env file. jiti (which loads the TypeScript) and the CommonJS loader both read source through
 *      `fs.readFileSync`, so even a module resolved by a loader's own resolver cannot be evaluated.
 */
export function installModuleGuard(): void {
  if (moduleGuardInstalled) return
  // Fail closed: never install a guard with a missing layer.
  if (!inventoryNodeSupported() || typeof mod.registerHooks !== 'function') {
    throw new InventoryTripwireError(`the inventory tooling requires Node.js ${INVENTORY_MIN_NODE} or later (module.registerHooks); this is ${process.versions.node}`)
  }
  moduleGuardInstalled = true

  const original = mod._resolveFilename
  mod._resolveFilename = function guardedResolve(this: unknown, request: string, ...rest: unknown[]): string {
    const early = forbiddenModuleReason(request, null)
    if (early) throw new InventoryTripwireError(early)
    const out = original.call(this, request, ...rest)
    const late = forbiddenModuleReason(request, out)
    if (late) throw new InventoryTripwireError(late)
    return out
  }

  if (typeof mod.registerHooks === 'function') {
    mod.registerHooks({
      resolve(specifier, context, next) {
        const early = forbiddenModuleReason(specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier, null)
        if (early) throw new InventoryTripwireError(early)
        const r = next(specifier, context)
        if (r.url.startsWith('file:')) {
          const late = forbiddenModuleReason(specifier, fileURLToPath(r.url))
          if (late) throw new InventoryTripwireError(late)
        }
        return r
      },
    })
  }

  const f = fs as unknown as Record<string, (...a: unknown[]) => unknown>
  const guardRead = (name: string) => {
    const orig = f[name]
    f[name] = function (this: unknown, p: unknown, ...rest: unknown[]) {
      const abs = pathOf(p)
      if (abs) {
        const why = forbiddenModuleReason('', path.resolve(abs))
        if (why) throw new InventoryTripwireError(`read refused: ${why}`)
      }
      return orig.call(this, p, ...rest)
    }
  }
  for (const name of ['readFileSync', 'readFile', 'openSync', 'open', 'createReadStream']) guardRead(name)
  const fp = fs.promises as unknown as Record<string, (...a: unknown[]) => unknown>
  for (const name of ['readFile', 'open']) {
    const orig = fp[name]
    fp[name] = function (this: unknown, p: unknown, ...rest: unknown[]) {
      const abs = pathOf(p)
      if (abs) {
        const why = forbiddenModuleReason('', path.resolve(abs))
        if (why) return Promise.reject(new InventoryTripwireError(`read refused: ${why}`))
      }
      return orig.call(this, p, ...rest)
    }
  }
  // Make ESM named imports of node:fs (`import { readFileSync } from 'node:fs'`) see the guard too.
  mod.syncBuiltinESMExports?.()
}

// ─── network guard ─────────────────────────────────────────────────────────────

let networkAllowed: LoopbackHost | null = null
let networkGuardInstalled = false
/** P2.3 WP-3 — the PRODUCTION profile's pinned target (null for the offline and loopback profiles). */
let productionTarget: ProductionNetworkTarget | null = null
let installedProfileKey: string | null = null

/** P2.3 WP-3 — the production profile: HTTPS to the O-4 hosts only, per purpose (productionNetworkPolicy.ts). */
export interface ProductionNetworkProfile {
  kind: 'production'; projectId: string; databaseId: string
  /** P2.3 WP-7 (W7-i) — the ONE R2 account and its two buckets (r2NetworkPolicy.ts); absent ⇒ no R2 host at all. */
  r2?: R2NetworkTarget
}
export type NetworkProfile = LoopbackHost | ProductionNetworkProfile | null
const isProductionProfile = (p: NetworkProfile): p is ProductionNetworkProfile => !!p && (p as { kind?: unknown }).kind === 'production'
const r2ProfileKey = (r2: R2NetworkTarget | undefined) => (r2 === undefined ? '' : `|r2:${r2.environment}:${r2.accountId}/${r2.privateBucket}/${r2.publicBucket}`)
const profileKey = (p: NetworkProfile) => p === null ? 'offline' : isProductionProfile(p) ? `production:${p.projectId}/${p.databaseId}${r2ProfileKey(p.r2)}` : `loopback:${p.hostPort}`
/** P2.3 WP-7 (W7-i) — the guarded fetch this guard installed (the ONLY fetch the production R2 client may use). */
let installedGuardedFetch: typeof fetch | null = null

/**
 * P2.3 WP-7 (W7-i) — the fetch for the PRODUCTION R2 client: the guard's own wrapper, and only when the guard is
 * installed with the production profile whose R2 block is EXACTLY `t` (same environment, account and buckets). Never
 * an injected fetch, never the loopback or offline profile, never another account.
 */
export function productionR2Fetch(t: R2NetworkTarget): typeof fetch {
  const pinned = productionTarget?.r2
  if (!pinned || !installedGuardedFetch) throw new InventoryTripwireError('the production R2 client needs the production network guard with its R2 profile installed')
  if (r2ProfileKey(pinned) !== r2ProfileKey(t)) throw new InventoryTripwireError('the production R2 client targets another R2 account or bucket than the installed network guard')
  if (globalThis.fetch !== installedGuardedFetch) throw new InventoryTripwireError('the global fetch is not the installed network guard')
  // P2.3 WP-7 (M-2) — and never while production is not activated (the same policy the guarded fetch and TLS apply)
  try { assertProductionActivated('The production R2 fetch') } catch (e) { throw new InventoryTripwireError(`productionR2Fetch refused: ${(e as Error).message}`) }
  return installedGuardedFetch
}

const hostOf = (h: unknown): string => (typeof h === 'string' && h ? h.replace(/^\[|\]$/g, '') : 'localhost')
function assertAllowedConnection(host: unknown, port: unknown, what: string): void {
  const h = hostOf(host)
  const p = Number(port)
  if (!LOOPBACK_HOSTS.has(h)) throw new InventoryTripwireError(`${what} to non-loopback host ${h} refused`)
  if (!networkAllowed || p !== networkAllowed.port) throw new InventoryTripwireError(`${what} to loopback port ${Number.isFinite(p) ? p : '?'} refused (only the emulator port is allowed)`)
}

/** Parses net.connect / createConnection argument shapes: (options), (port, host), (path). */
function connectTarget(args: unknown[]): { host: unknown; port: unknown; path?: unknown } {
  const a0 = args[0]
  if (a0 && typeof a0 === 'object') { const o = a0 as Record<string, unknown>; return { host: o.host, port: o.port, path: o.path } }
  if (typeof a0 === 'number' || (typeof a0 === 'string' && /^\d+$/.test(a0))) return { port: a0, host: args[1] }
  return { host: undefined, port: undefined, path: a0 }
}

/**
 * P2.3 WP-3 — the lookup injected into an approved TLS connection: the resolution that connection ACTUALLY uses
 * (proven: Node's fetch → tls.connect → options.lookup, with and without autoSelectFamily). Only the approved host
 * is resolved, and EVERY returned address must be public — a mixed public/private answer (DNS rebinding) is refused
 * whole, never filtered. Exported for in-process tests with a fake resolver.
 */
export function createGuardedLookup(rawLookup: (...a: unknown[]) => unknown, approvedHost: string) {
  return function guardedLookup(hostname: string, options: unknown, callback: (...a: unknown[]) => void): void {
    const cb = typeof options === 'function' ? options as (...a: unknown[]) => void : callback
    const opts = typeof options === 'object' && options !== null ? options as Record<string, unknown> : typeof options === 'number' ? { family: options } : {}
    if (hostname !== approvedHost) { process.nextTick(() => cb(new InventoryTripwireError('DNS lookup of a name other than the approved TLS host refused'))); return }
    rawLookup(hostname, opts, (err: unknown, address: unknown, family: unknown) => {
      if (err) return cb(err)
      const list = Array.isArray(address) ? address as Array<{ address?: unknown }> : [{ address }]
      if (list.length === 0 || !list.every(a => isPublicAddress(a.address))) return cb(new InventoryTripwireError(`DNS for ${hostname} returned a non-public address; refused`))
      return cb(null, address, family)
    })
  }
}

/** The Authorization header of a fetch init, whatever shape the headers take (never echoed). */
function authorizationOf(headers: unknown): string | null {
  if (!headers) return null
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get('authorization')
  if (Array.isArray(headers)) { const h = headers.find(e => Array.isArray(e) && String(e[0]).toLowerCase() === 'authorization'); return h ? String(h[1]) : null }
  if (typeof headers === 'object') { const k = Object.keys(headers).find(x => x.toLowerCase() === 'authorization'); return k ? String((headers as Record<string, unknown>)[k]) : null }
  return null
}
/** P2.3 WP-7 (W7-i) — whether a header is present in a fetch init, whatever shape the headers take (never its value). */
function hasHeader(headers: unknown, name: string): boolean {
  if (!headers) return false
  if (typeof (headers as Headers).has === 'function') return (headers as Headers).has(name)
  if (Array.isArray(headers)) return headers.some(e => Array.isArray(e) && String(e[0]).toLowerCase() === name)
  if (typeof headers === 'object') return Object.keys(headers).some(x => x.toLowerCase() === name)
  return false
}
/**
 * P2.3 WP-7 (W7-i, M-1 / L-2) — every header NAME of a fetch init, lower-cased, DUPLICATES KEPT (a plain record with
 * "authorization" and "Authorization", or an array with the name twice, yields it twice — fetch would merge them into
 * one value). A Headers instance has already merged them (one name). Null for any other shape. Never a value.
 */
function headerNamesOf(headers: unknown): string[] | null {
  if (headers === undefined || headers === null) return []
  if (typeof (headers as Headers).forEach === 'function' && typeof (headers as Headers).get === 'function') { const n: string[] = []; (headers as Headers).forEach((_v, k) => n.push(k.toLowerCase())); return n }
  if (Array.isArray(headers)) return headers.every(e => Array.isArray(e) && e.length === 2) ? headers.map(e => String(e[0]).toLowerCase()) : null
  if (typeof headers === 'object' && Object.getPrototypeOf(headers) === Object.prototype) return Object.keys(headers).map(k => k.toLowerCase())
  return null
}
/** P2.3 WP-7 (W7-i, L-2) — the (single) value of a non-credential header, whatever shape the headers take. */
function headerValueOf(headers: unknown, name: string): string | null {
  if (!headers) return null
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name)
  if (Array.isArray(headers)) { const h = headers.find(e => Array.isArray(e) && String(e[0]).toLowerCase() === name); return h ? String(h[1]) : null }
  if (typeof headers === 'object') { const k = Object.keys(headers).find(x => x.toLowerCase() === name); return k ? String((headers as Record<string, unknown>)[k]) : null }
  return null
}
/** The ONLY fetch init members a production request may carry (`dispatcher` — a custom agent or proxy — is refused). */
const PRODUCTION_INIT_KEYS = new Set(['method', 'headers', 'body', 'redirect', 'signal'])

/**
 * After this, the ONLY permitted outbound traffic is:
 *   • null       — NOTHING at all (offline tools);
 *   • LoopbackHost — plain HTTP to that one loopback emulator host:port;
 *   • production — (P2.3 WP-3) HTTPS to the approved O-4 hosts, each request matching a purpose row of
 *     productionNetworkPolicy.ts (host, method, pinned path, query, redirect: 'manual', AbortSignal, token confinement),
 *     TLS only with servername === host on 443, and the connection's OWN DNS resolution (an injected lookup)
 *     admitting only PUBLIC addresses — plus a post-connect remote-address check. Plain TCP/HTTP, raw https,
 *     http2, global DNS, UDP, child processes and worker threads are refused.
 * Every refusal happens before a socket exists. P2.3 WP-3 (W3-d): the guard is installed ONCE per process — a second
 * install with a DIFFERENT profile throws (the same profile again is a no-op).
 */
export function installNetworkGuard(allow: NetworkProfile): void {
  const key = profileKey(allow)
  if (networkGuardInstalled) {
    if (key !== installedProfileKey) throw new InventoryTripwireError('the network guard is already installed with a different profile; it is installed once per process')
    return
  }
  if (isProductionProfile(allow)) {
    const bad = validateNetworkTarget(allow)
    if (bad) throw new InventoryTripwireError(bad)
    productionTarget = Object.freeze({
      projectId: allow.projectId, databaseId: allow.databaseId,
      ...(allow.r2 === undefined ? {} : { r2: Object.freeze({ environment: allow.r2.environment, accountId: allow.r2.accountId, privateBucket: allow.r2.privateBucket, publicBucket: allow.r2.publicBucket }) }),
    })
    networkAllowed = null
  } else networkAllowed = allow
  networkGuardInstalled = true
  installedProfileKey = key

  const originalFetch = globalThis.fetch
  const guardedFetch = (async (input: unknown, init?: unknown) => {
    if (productionTarget) {
      if (typeof input !== 'string' && !(input instanceof URL)) throw new InventoryTripwireError('fetch refused: a production request must be a URL with an explicit init (no Request objects)')
      const i = (init ?? {}) as Record<string, unknown>
      if (typeof i !== 'object' || Object.keys(i).some(k => !PRODUCTION_INIT_KEYS.has(k))) throw new InventoryTripwireError('fetch refused: the request carries an unapproved option (e.g. a dispatcher or agent)')
      const verdict = evaluateProductionRequest({
        url: typeof input === 'string' ? input : input.href,
        method: typeof i.method === 'string' ? i.method : 'GET',
        redirect: i.redirect, hasSignal: i.signal instanceof AbortSignal, authorization: authorizationOf(i.headers),
        hasAmzSecurityToken: hasHeader(i.headers, 'x-amz-security-token'), hasBody: i.body !== undefined && i.body !== null,
        headerNames: headerNamesOf(i.headers), amzContentSha256: headerValueOf(i.headers, 'x-amz-content-sha256'),
      }, productionTarget)
      if (!verdict.ok) throw new InventoryTripwireError(`fetch refused: ${verdict.reason}`)
      return originalFetch(input as Parameters<typeof fetch>[0], init as Parameters<typeof fetch>[1])
    }
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as { url?: string })?.url ?? ''
    let u: URL
    try { u = new URL(href) } catch { throw new InventoryTripwireError('fetch with an unparseable URL refused') }
    if (u.protocol !== 'http:') throw new InventoryTripwireError(`fetch over ${u.protocol} refused`)
    assertAllowedConnection(u.hostname, u.port || '80', 'fetch')
    return originalFetch(input as Parameters<typeof fetch>[0], init as Parameters<typeof fetch>[1])
  }) as typeof fetch
  globalThis.fetch = guardedFetch
  installedGuardedFetch = guardedFetch

  const guardConnect = (orig: (...a: unknown[]) => unknown, what: string) => function (this: unknown, ...args: unknown[]) {
    if (productionTarget) throw new InventoryTripwireError(`${what} refused (the production profile permits TLS to the approved hosts only — never plain TCP)`)
    const t = connectTarget(args)
    if (t.path !== undefined && t.port === undefined) throw new InventoryTripwireError(`${what} to a local socket path refused`)
    assertAllowedConnection(t.host, t.port, what)
    return orig.apply(this, args)
  }
  const n = net as unknown as Record<string, (...a: unknown[]) => unknown>
  n.connect = guardConnect(n.connect, 'net.connect')
  n.createConnection = guardConnect(n.createConnection, 'net.createConnection')
  const refuse = (what: string) => () => { throw new InventoryTripwireError(`${what} refused (TLS is never used by the emulator-only wrapper)`) }
  // DNS as the guard found it: used ONLY by the connection-scoped guarded lookup below (production profile).
  const rawLookup = (dns as unknown as { lookup: (...a: unknown[]) => unknown }).lookup
  if (productionTarget) {
    const origTlsConnect = tls.connect
    const guardedLookup = (approvedHost: string) => createGuardedLookup((...a: unknown[]) => rawLookup.call(dns, ...a), approvedHost)
    ;(tls as unknown as Record<string, unknown>).connect = function (this: unknown, ...args: unknown[]) {
      const a0 = args[0]
      if (!a0 || typeof a0 !== 'object') throw new InventoryTripwireError('tls.connect refused: an options object is required')
      const o = { ...(a0 as Record<string, unknown>) }
      if (o.socket !== undefined || o.path !== undefined || o.lookup !== undefined) throw new InventoryTripwireError('tls.connect refused: a caller-supplied socket, path or resolver is not permitted')
      const why = checkTlsTarget(o, productionTarget)
      if (why) throw new InventoryTripwireError(`tls.connect refused: ${why}`)
      o.lookup = guardedLookup(o.host as string)
      const sock = (origTlsConnect as unknown as (...a: unknown[]) => tls.TLSSocket).call(this, o, ...args.slice(1))
      // defence in depth: the address actually connected to must be public
      sock.once('connect', () => { if (!isPublicAddress(sock.remoteAddress)) sock.destroy(new InventoryTripwireError('connected to a non-public address; refused')) })
      return sock
    }
  } else (tls as unknown as Record<string, unknown>).connect = refuse('tls.connect')
  ;(https as unknown as Record<string, unknown>).request = refuse('https.request')
  ;(https as unknown as Record<string, unknown>).get = refuse('https.get')
  const h = http as unknown as Record<string, (...a: unknown[]) => unknown>
  for (const fn of ['request', 'get'] as const) {
    const orig = h[fn]
    h[fn] = function (this: unknown, ...args: unknown[]) {
      if (productionTarget) throw new InventoryTripwireError(`http.${fn} refused (the production profile permits HTTPS via fetch only)`)
      const a0 = args[0]
      let host: unknown, port: unknown
      if (typeof a0 === 'string' || a0 instanceof URL) { const u = new URL(String(a0)); host = u.hostname; port = u.port || '80' }
      else { const o = (a0 ?? {}) as Record<string, unknown>; host = o.hostname ?? o.host; port = o.port ?? 80 }
      assertAllowedConnection(host, port, `http.${fn}`)
      return orig.apply(this, args)
    }
  }
  const d = dns as unknown as Record<string, (...a: unknown[]) => unknown>
  const origLookup = d.lookup
  d.lookup = function (this: unknown, hostname: unknown, ...rest: unknown[]) {
    if (productionTarget) throw new InventoryTripwireError('DNS lookup refused (the production profile resolves only inside an approved TLS connection)')
    if (hostname !== 'localhost') throw new InventoryTripwireError(`DNS lookup of ${String(hostname)} refused`)
    return origLookup.call(this, hostname, ...rest)
  }
  for (const fn of ['resolve', 'resolve4', 'resolve6', 'resolveAny']) {
    d[fn] = () => { throw new InventoryTripwireError(`dns.${fn} refused`) }
  }
  const dp = dns.promises as unknown as Record<string, (...a: unknown[]) => unknown>
  const origPLookup = dp.lookup
  dp.lookup = function (this: unknown, hostname: unknown, ...rest: unknown[]) {
    if (productionTarget) throw new InventoryTripwireError('DNS lookup refused (the production profile resolves only inside an approved TLS connection)')
    if (hostname !== 'localhost') throw new InventoryTripwireError(`DNS lookup of ${String(hostname)} refused`)
    return origPLookup.call(this, hostname, ...rest)
  }
  // P2.3 WP-3 — the production profile also closes the side channels that would carry traffic past this guard:
  // HTTP/2, UDP, child processes (curl, gcloud…) and worker threads (fresh, unguarded module instances).
  if (productionTarget) {
    const no = (what: string) => () => { throw new InventoryTripwireError(`${what} refused under the production network profile`) }
    const h2 = http2 as unknown as Record<string, unknown>; h2.connect = no('http2.connect')
    const ug = dgram as unknown as Record<string, unknown>; ug.createSocket = no('dgram.createSocket')
    const cp = childProcess as unknown as Record<string, unknown>
    for (const fn of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[fn] = no(`child_process.${fn}`)
    ;(workerThreads as unknown as Record<string, unknown>).Worker = function () { throw new InventoryTripwireError('worker_threads.Worker refused under the production network profile') }
  }
  // ESM named imports of node:net / node:tls / node:dns / node:http(s) see the guarded functions too.
  mod.syncBuiltinESMExports?.()
}

// ─── read-only tripwire surface ────────────────────────────────────────────────

/** Members a Promise/inspection machinery may probe; returning undefined for them is harmless. */
const PROBE_KEYS = new Set(['then', 'toJSON', 'constructor', 'asymmetricMatch', '$$typeof', 'nodeType', 'tagName', '@@__IMMUTABLE_ITERABLE__@@', '@@__IMMUTABLE_RECORD__@@'])

/**
 * Wraps a port so that touching ANY member it does not declare throws immediately — e.g. a write,
 * upload, copy, delete or signed-URL method that some future change tries to call — and so that it
 * cannot be extended or modified at runtime.
 */
export function readOnlySurface<T extends object>(target: T, label: string): T {
  const allowed = new Set(Object.keys(target))
  Object.freeze(target)
  return new Proxy(target, {
    get(t, prop, recv) {
      if (typeof prop === 'symbol') return Reflect.get(t, prop, recv)
      if (allowed.has(prop)) return Reflect.get(t, prop, recv)
      if (PROBE_KEYS.has(prop)) return undefined
      throw new InventoryTripwireError(`${label}.${prop} is not part of the read-only surface`)
    },
    set(_t, prop) { throw new InventoryTripwireError(`${label}.${String(prop)} cannot be assigned`) },
    defineProperty(_t, prop) { throw new InventoryTripwireError(`${label}.${String(prop)} cannot be defined`) },
    deleteProperty(_t, prop) { throw new InventoryTripwireError(`${label}.${String(prop)} cannot be deleted`) },
    setPrototypeOf() { throw new InventoryTripwireError(`${label} prototype cannot be changed`) },
  })
}
