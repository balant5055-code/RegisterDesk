// RD-STORAGE-04 · Private / public bucket topology and deployment isolation. PURE.
//
// No SDK, no I/O and no env reads: every input is a parameter, so each rule is unit-testable
// without mutating process.env. providers/cloudflare-r2/config.ts feeds it the real values.
//
// ═══ THE TWO BUCKETS ══════════════════════════════════════════════════════════
//   R2_BUCKET         PRIVATE. The source of truth for EVERY object, including the display
//                     renditions that may also be copied to the public bucket. Never given a
//                     public domain. All existing operations keep using it, unchanged.
//   R2_PUBLIC_BUCKET  PUBLIC. A derived copy of allow-listed objects only
//                     (utils/publicObjects.ts). Optional: when it is absent, invalid, or not
//                     declared for THIS deployment, public storage is simply OFF and the app
//                     behaves exactly as before (public images are signed from R2_BUCKET).
//
// ═══ TWO SEPARATE SWITCHES ════════════════════════════════════════════════════
//   writable  — copies may be written to / deleted from the public bucket. Needs a valid,
//               distinct R2_PUBLIC_BUCKET declared (R2_PUBLIC_BUCKET_ENV) for this deployment.
//   servable  — durable public URLs may be handed to browsers. Needs `writable` AND a valid
//               R2_PUBLIC_URL. Kept separate so a later phase can fill the bucket BEFORE any
//               visitor is pointed at it.
//
// ═══ ISOLATION (Preview must never touch Production storage, and vice versa) ═══
//   The deployment environment is VERCEL_ENV (production | preview | development; unset ⇒
//   development, i.e. a local machine).
//   • Public bucket: R2_PUBLIC_BUCKET_ENV is REQUIRED and must equal the deployment
//     environment. Missing or mismatched ⇒ public storage OFF (fail closed for new writes).
//   • Private bucket: R2_BUCKET_ENV is OPTIONAL (backward compatible — every existing
//     deployment has none). When declared it must equal the deployment environment, or every
//     storage operation is refused. When undeclared on a Preview deployment, the app warns:
//     today Preview shares Production's credentials and bucket.

export type DeploymentEnv = 'production' | 'preview' | 'development'

const DEPLOYMENT_ENVS: readonly DeploymentEnv[] = ['production', 'preview', 'development']

export function isDeploymentEnv(v: unknown): v is DeploymentEnv {
  return typeof v === 'string' && (DEPLOYMENT_ENVS as readonly string[]).includes(v)
}

/** Pure. VERCEL_ENV → the deployment environment. Anything unrecognised (or unset) ⇒ development. */
export function resolveDeploymentEnv(vercelEnv: string | null | undefined): DeploymentEnv {
  const v = (vercelEnv ?? '').trim().toLowerCase()
  return isDeploymentEnv(v) ? v : 'development'
}

/** Bucket names are compared case-insensitively: R2 bucket names are lower-case. */
const sameBucket = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** R2 bucket naming: 3–63 chars, lower-case letters, digits and hyphens, not edged by a hyphen. */
const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/

export type PublicBaseUrlVerdict = { ok: true; baseUrl: string } | { ok: false; reason: string }

/**
 * Pure. Validates the public media base URL (R2_PUBLIC_URL) and normalises it (no trailing `/`).
 *
 * Refused:
 *   • anything that is not an absolute https URL, or carries credentials, a query or a hash;
 *   • the private S3 API endpoint (`*.r2.cloudflarestorage.com`) — it requires a signature and
 *     naming it as "public" would only leak the account id into every page;
 *   • an `r2.dev` development URL on a PRODUCTION deployment (Cloudflare rate-limits r2.dev and
 *     does not support it for production traffic).
 */
export function validatePublicBaseUrl(raw: string | null | undefined, env: DeploymentEnv): PublicBaseUrlVerdict {
  const value = (raw ?? '').trim()
  if (!value) return { ok: false, reason: 'R2_PUBLIC_URL is not set.' }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return { ok: false, reason: 'R2_PUBLIC_URL is not a valid URL.' }
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'R2_PUBLIC_URL must use https.' }
  if (url.username || url.password) return { ok: false, reason: 'R2_PUBLIC_URL must not contain credentials.' }
  if (url.search || url.hash) return { ok: false, reason: 'R2_PUBLIC_URL must not contain a query or fragment.' }
  const host = url.hostname.toLowerCase()
  if (host === 'r2.cloudflarestorage.com' || host.endsWith('.r2.cloudflarestorage.com')) {
    return { ok: false, reason: 'R2_PUBLIC_URL must be the public bucket\'s domain, not the private R2 API endpoint.' }
  }
  if (env === 'production' && (host === 'r2.dev' || host.endsWith('.r2.dev'))) {
    return { ok: false, reason: 'R2_PUBLIC_URL must not be an r2.dev URL in production; attach a custom domain to the public bucket.' }
  }
  return { ok: true, baseUrl: `${url.origin}${url.pathname}`.replace(/\/+$/, '') }
}

export interface PublicBucketInput {
  /** R2_BUCKET — the private bucket. */
  privateBucket:   string
  /** R2_PUBLIC_BUCKET. */
  publicBucket:    string
  /** R2_PUBLIC_URL. */
  publicUrl:       string
  /** R2_PUBLIC_BUCKET_ENV — which deployment environment the public bucket belongs to. */
  publicBucketEnv: string
  /** The resolved deployment environment (resolveDeploymentEnv(VERCEL_ENV)). */
  deploymentEnv:   DeploymentEnv
}

/**
 * RD-STORAGE-04 F7 — WHY public storage is in the state it is, as a stable code:
 *   not_configured    R2_PUBLIC_BUCKET is not set (the normal state today)
 *   invalid_topology  the private bucket is missing, the two buckets are the same, or the name is invalid
 *   env_undeclared    R2_PUBLIC_BUCKET_ENV is not set
 *   env_mismatch      R2_PUBLIC_BUCKET_ENV is invalid or names another deployment environment
 *   url_invalid       writable, but R2_PUBLIC_URL is missing or invalid — no public URLs
 *   ready             writable and servable
 */
export type PublicBucketState =
  | 'not_configured' | 'invalid_topology' | 'env_undeclared' | 'env_mismatch' | 'url_invalid' | 'ready'

export interface PublicBucketStatus {
  /** Stable reason code (F7). */
  state:    PublicBucketState
  /** Copies may be written to / deleted from the public bucket. */
  writable: boolean
  /** Durable public URLs may be generated (implies writable). */
  servable: boolean
  /** The public bucket name — empty unless writable. */
  bucket:   string
  /** The public base URL — empty unless servable. */
  baseUrl:  string
  /** Why public storage is (partly) off; empty when fully on. Never contains a secret. */
  reasons:  string[]
}

/**
 * Pure. Whether — and how far — the separate public bucket may be used by this deployment.
 * Fails CLOSED: any doubt leaves public storage off, which is exactly today's behaviour.
 */
export function evaluatePublicBucket(input: PublicBucketInput): PublicBucketStatus {
  const off = (state: PublicBucketState, reason: string): PublicBucketStatus =>
    ({ state, writable: false, servable: false, bucket: '', baseUrl: '', reasons: [reason] })
  const publicBucket = (input.publicBucket ?? '').trim()
  if (!publicBucket) return off('not_configured', 'R2_PUBLIC_BUCKET is not set — public storage is disabled.')
  if (!(input.privateBucket ?? '').trim()) {
    return off('invalid_topology', 'R2_BUCKET is not set — the private bucket must be configured first.')
  }
  // The security rule first, so the refusal names the real danger whatever the spelling.
  if (sameBucket(publicBucket, input.privateBucket)) {
    return off('invalid_topology', 'R2_PUBLIC_BUCKET must differ from R2_BUCKET — the private bucket must never be public.')
  }
  if (!BUCKET_NAME_RE.test(publicBucket)) return off('invalid_topology', 'R2_PUBLIC_BUCKET is not a valid R2 bucket name.')
  const declared = (input.publicBucketEnv ?? '').trim().toLowerCase()
  if (!declared) {
    return off('env_undeclared', 'R2_PUBLIC_BUCKET_ENV is not set — declare which deployment environment the public bucket belongs to.')
  }
  if (!isDeploymentEnv(declared)) {
    return off('env_mismatch', `R2_PUBLIC_BUCKET_ENV must be one of ${DEPLOYMENT_ENVS.join(', ')}.`)
  }
  if (declared !== input.deploymentEnv) {
    return off('env_mismatch', `R2_PUBLIC_BUCKET_ENV declares "${declared}" but this deployment is "${input.deploymentEnv}" — refusing to use another environment's public bucket.`)
  }
  const url = validatePublicBaseUrl(input.publicUrl, input.deploymentEnv)
  if (!url.ok) {
    return { state: 'url_invalid', writable: true, servable: false, bucket: publicBucket, baseUrl: '', reasons: [`Public URLs disabled: ${url.reason}`] }
  }
  return { state: 'ready', writable: true, servable: true, bucket: publicBucket, baseUrl: url.baseUrl, reasons: [] }
}

/**
 * Pure — RD-STORAGE-04 F6. The ONE validated public media host (lower-case hostname), or null.
 *
 * Non-null only when the public bucket is fully servable for this deployment — so an image host is
 * trusted exactly when the storage layer itself would hand out a URL on it. A bare R2_PUBLIC_URL
 * (no distinct public bucket, no matching R2_PUBLIC_BUCKET_ENV) yields null. No imports: safe to use
 * from client code (lib/events/galleryLimits.ts).
 */
export function validatedPublicMediaHost(env: {
  R2_BUCKET?: string; R2_PUBLIC_BUCKET?: string; R2_PUBLIC_URL?: string
  R2_PUBLIC_BUCKET_ENV?: string; VERCEL_ENV?: string
}): string | null {
  const status = evaluatePublicBucket({
    privateBucket:   env.R2_BUCKET ?? '',
    publicBucket:    env.R2_PUBLIC_BUCKET ?? '',
    publicUrl:       env.R2_PUBLIC_URL ?? '',
    publicBucketEnv: env.R2_PUBLIC_BUCKET_ENV ?? '',
    deploymentEnv:   resolveDeploymentEnv(env.VERCEL_ENV),
  })
  if (!status.servable) return null
  try { return new URL(status.baseUrl).hostname.toLowerCase() } catch { return null }
}

/** A bare DNS hostname (no scheme, port, path, credentials or wildcard). */
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/**
 * Pure — RD-STORAGE-04 F6. Validates a host supplied as a bare hostname (the browser-inlined
 * NEXT_PUBLIC_R2_PUBLIC_HOST). Refuses non-hostnames and the private R2 API endpoint.
 */
export function validatePublicMediaHostname(raw: string | null | undefined): string | null {
  const host = (raw ?? '').trim().toLowerCase()
  if (!HOSTNAME_RE.test(host)) return null
  if (host === 'r2.cloudflarestorage.com' || host.endsWith('.r2.cloudflarestorage.com')) return null
  return host
}

export interface PrivateBucketIsolation {
  /** False only when R2_BUCKET_ENV is declared and does not match this deployment. */
  ok:       boolean
  /** Whether R2_BUCKET_ENV was declared at all. */
  declared: boolean
  /** Problem or advisory; empty when declared and matching. */
  reason:   string
}

/**
 * Pure. The private bucket's isolation verdict.
 *
 * Backward compatible: an undeclared R2_BUCKET_ENV is allowed (ok: true) — every deployment
 * today has none. A DECLARED mismatch is refused, because it means this deployment is pointed
 * at another environment's bucket.
 */
export function evaluatePrivateBucketIsolation(input: { privateBucketEnv: string; deploymentEnv: DeploymentEnv }): PrivateBucketIsolation {
  const declared = input.privateBucketEnv.trim().toLowerCase()
  if (!declared) {
    return {
      ok: true, declared: false,
      reason: input.deploymentEnv === 'preview'
        ? 'R2_BUCKET_ENV is not set on a Preview deployment — Preview may be sharing Production\'s private bucket.'
        : '',
    }
  }
  if (!isDeploymentEnv(declared)) {
    return { ok: false, declared: true, reason: `R2_BUCKET_ENV must be one of ${DEPLOYMENT_ENVS.join(', ')}.` }
  }
  if (declared !== input.deploymentEnv) {
    return { ok: false, declared: true, reason: `R2_BUCKET_ENV declares "${declared}" but this deployment is "${input.deploymentEnv}" — refusing to use another environment's bucket.` }
  }
  return { ok: true, declared: true, reason: '' }
}
