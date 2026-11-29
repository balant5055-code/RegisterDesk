// RD-STORAGE-01 · Cloudflare R2 — configuration. SERVER ONLY.
//
// ─── Follows RD-ENV-ARCH-03 ──────────────────────────────────────────────────
// `lib/env.ts` states the rule: only TRUE application-wide dependencies are boot-fatal;
// every FEATURE-specific validation lives at its own subsystem boundary, "so a feature
// misconfiguration fails only that feature, never unrelated routes".
//
// Storage is a feature. The five R2 variables are therefore read as OPTIONAL in lib/env.ts
// and validated HERE. An unconfigured R2 must not stop the app booting, break an OTP login,
// or fail a payment — it must fail exactly one thing: storage.
//
// No secret in this file is ever exported to the client. There is no NEXT_PUBLIC_ variable
// here except the public base URL, which is public by definition.

import {
  R2_ACCESS_KEY_ID, R2_ACCOUNT_ID, R2_BUCKET, R2_BUCKET_ENV, R2_PUBLIC_BUCKET, R2_PUBLIC_BUCKET_ENV,
  R2_PUBLIC_URL, R2_SECRET_ACCESS_KEY, R2_STAGING_TEST_BUCKET, VERCEL_ENV,
} from '@/lib/env'
import { R2_STAGING_TEST_BUCKET_NAME, r2StagingTestVerdict } from '@/lib/emulatorIsolation'
import { StorageError } from '@/features/platform-storage/types/errors'
import {
  evaluatePrivateBucketIsolation, evaluatePublicBucket, resolveDeploymentEnv,
  type DeploymentEnv, type PrivateBucketIsolation, type PublicBucketStatus,
} from '@/features/platform-storage/utils/storageTopology'

export interface R2Config {
  accountId:       string
  /** The PRIVATE bucket — every existing operation, and the source of truth for all objects. */
  bucket:          string
  accessKeyId:     string
  secretAccessKey: string
  /**
   * RD-STORAGE-04 — base URL of the separate PUBLIC bucket. Empty unless that bucket is fully
   * enabled for this deployment (see `publicStorageStatus`). It is NEVER a domain for `bucket`:
   * a public domain is no longer assumed to belong to the private bucket.
   */
  publicUrl:       string
  /** RD-STORAGE-04 — the separate PUBLIC bucket; empty unless copies may be written to it. */
  publicBucket:    string
  endpoint:        string
}

/** RD-STORAGE-04 — this deployment's environment (VERCEL_ENV; unset ⇒ development). */
export function deploymentEnv(): DeploymentEnv {
  return resolveDeploymentEnv(VERCEL_ENV)
}

/**
 * RD-STORAGE-04 — whether, and how far, the separate public bucket may be used. Never throws,
 * never includes a secret: safe for a health check or admin diagnostic.
 */
export function publicStorageStatus(): PublicBucketStatus {
  return evaluatePublicBucket({
    privateBucket:   R2_BUCKET,
    publicBucket:    R2_PUBLIC_BUCKET,
    publicUrl:       R2_PUBLIC_URL,
    publicBucketEnv: R2_PUBLIC_BUCKET_ENV,
    deploymentEnv:   deploymentEnv(),
  })
}

/** RD-STORAGE-04 — the private bucket's isolation verdict. Never throws. */
export function privateBucketIsolation(): PrivateBucketIsolation {
  return evaluatePrivateBucketIsolation({ privateBucketEnv: R2_BUCKET_ENV, deploymentEnv: deploymentEnv() })
}

let warnedUndeclaredIsolation = false

/** R2's S3-compatible endpoint. Region is always `auto`. */
export function r2Endpoint(accountId: string): string {
  return `https://${accountId}.r2.cloudflarestorage.com`
}

export const R2_REGION = 'auto'

/** Which required variables are missing. Empty ⇒ configured. */
export function missingR2Vars(): string[] {
  const missing: string[] = []
  if (!R2_ACCOUNT_ID)        missing.push('R2_ACCOUNT_ID')
  if (!R2_BUCKET)            missing.push('R2_BUCKET')
  if (!R2_ACCESS_KEY_ID)     missing.push('R2_ACCESS_KEY_ID')
  if (!R2_SECRET_ACCESS_KEY) missing.push('R2_SECRET_ACCESS_KEY')
  return missing
}

/**
 * Credentials present AND the private bucket not refused by a declared isolation mismatch.
 * Never throws — a misdeclared deployment degrades exactly like an unconfigured one.
 * WHY it is false: `r2ConfigStatus()` / `storageDiagnostics()`.
 */
export function isR2Configured(): boolean {
  return r2ConfigStatus().state === 'ok'
}

/**
 * RD-STORAGE-04 F7 — why private storage is (un)usable, as a stable code. `missingR2Vars()` lists
 * only missing CREDENTIAL variables; an environment mismatch is reported here, never as "missing".
 *   ok                   usable
 *   missing_credentials  one or more of R2_ACCOUNT_ID / R2_BUCKET / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
 *   env_mismatch         R2_BUCKET_ENV is declared and invalid or not this deployment's environment
 */
export function r2ConfigStatus(): { state: 'ok' | 'missing_credentials' | 'env_mismatch'; missing: string[]; reason: string } {
  const missing = missingR2Vars()
  if (missing.length > 0) {
    return { state: 'missing_credentials', missing, reason: `Missing: ${missing.join(', ')}.` }
  }
  const staging = stagingTestRefusal()
  if (staging) return { state: 'env_mismatch', missing: [], reason: staging }
  const isolation = privateBucketIsolation()
  if (!isolation.ok) return { state: 'env_mismatch', missing: [], reason: isolation.reason }
  return { state: 'ok', missing: [], reason: '' }
}

/**
 * P2.2B.2 — the staging-R2 exception, enforced HERE independently of the emulator guard. Marker absent ⇒ null (no
 * effect: every existing deployment behaves exactly as before). Marker present ⇒ every condition of
 * `r2StagingTestVerdict` must hold on the RAW environment, and the bucket this process will actually use must be the
 * hard-coded staging bucket; otherwise storage is refused. Returns the refusal reason (variable NAMES only) or null.
 */
function stagingTestRefusal(): string | null {
  const raw = process.env
  if (!R2_STAGING_TEST_BUCKET && !(raw.R2_STAGING_TEST_BUCKET ?? '').trim()) return null
  const verdict = r2StagingTestVerdict(raw)
  const problems = verdict.active && !verdict.ok ? verdict.problems.map(p => p.name) : []
  if (R2_BUCKET !== R2_STAGING_TEST_BUCKET_NAME && !problems.includes('R2_BUCKET')) problems.push('R2_BUCKET')
  return problems.length
    ? `Cloudflare R2 refused: the staging test marker is set, so only the staging bucket may be used and every staging condition must hold (check: ${problems.join(', ')}).`
    : null
}

/**
 * RD-STORAGE-04 F7 — one secret-free report for a health check or admin diagnostic. Contains only
 * variable NAMES, bucket names, environment names and reason codes — never a credential or the
 * account id.
 */
export function storageDiagnostics(): {
  deploymentEnv: DeploymentEnv
  private: { state: 'ok' | 'missing_credentials' | 'env_mismatch'; missing: string[]; isolationDeclared: boolean; reason: string; bucket: string }
  public:  { state: PublicBucketStatus['state']; writable: boolean; servable: boolean; bucket: string; reasons: string[] }
} {
  const priv = r2ConfigStatus()
  const isolation = privateBucketIsolation()
  const pub = publicStorageStatus()
  return {
    deploymentEnv: deploymentEnv(),
    private: {
      state: priv.state, missing: priv.missing, isolationDeclared: isolation.declared,
      reason: priv.reason || isolation.reason,
      bucket: R2_BUCKET,
    },
    public: { state: pub.state, writable: pub.writable, servable: pub.servable, bucket: pub.bucket, reasons: pub.reasons },
  }
}

/**
 * The validated config, or a `NOT_CONFIGURED` StorageError naming exactly what is missing.
 *
 * `R2_PUBLIC_URL` is deliberately NOT required: a bucket with no public domain is a valid
 * setup — every object is then private or signed, which is the stricter posture.
 */
export function requireR2Config(): R2Config {
  const missing = missingR2Vars()
  if (missing.length > 0) {
    throw new StorageError(
      'NOT_CONFIGURED',
      `Cloudflare R2 is not configured. Missing: ${missing.join(', ')}. `
      + 'Set them in .env.local for development or in your deployment secrets.',
    )
  }

  // P2.2B.2 — while the staging marker is set, ONLY the hard-coded staging bucket, under every staging condition.
  const staging = stagingTestRefusal()
  if (staging) throw new StorageError('NOT_CONFIGURED', staging)

  // RD-STORAGE-04 — a DECLARED private-bucket environment must match this deployment. The message
  // names the mismatch (F7) and never a credential.
  const isolation = privateBucketIsolation()
  if (!isolation.ok) throw new StorageError('NOT_CONFIGURED', `Cloudflare R2 refused (environment mismatch): ${isolation.reason}`)
  if (!isolation.declared && isolation.reason && !warnedUndeclaredIsolation) {
    warnedUndeclaredIsolation = true
    console.warn(`[platform-storage] ${isolation.reason} Set R2_BUCKET_ENV once Preview has its own bucket.`)
  }

  const pub = publicStorageStatus()
  return {
    accountId:       R2_ACCOUNT_ID,
    bucket:          R2_BUCKET,
    accessKeyId:     R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
    publicUrl:       pub.servable ? pub.baseUrl : '',
    publicBucket:    pub.writable ? pub.bucket : '',
    endpoint:        r2Endpoint(R2_ACCOUNT_ID),
  }
}

// ─── Tunables ─────────────────────────────────────────────────────────────────

/** Default signed-URL lifetime. Short: a signed URL is a bearer token. */
export const SIGNED_URL_DEFAULT_SECONDS = 300          // 5 minutes

/** Hard ceiling. AWS SigV4 itself caps presigned URLs at 7 days; we are far stricter. */
export const SIGNED_URL_MAX_SECONDS = 60 * 60 * 24     // 24 hours

/** Page size ceiling for `list`, so one call can never fetch an unbounded page. */
export const LIST_MAX_KEYS = 1000

/** Cache-Control for PUBLIC, immutable objects — the key contains a uuid, so content at a
 *  given key never changes. */
export const PUBLIC_CACHE_CONTROL = 'public, max-age=31536000, immutable'

/**
 * RD-STORAGE-04 — Cache-Control for COPIES in the separate public bucket. Deliberately NOT
 * `immutable` for a year: a public copy is removed when its photo stops being public, and a
 * year-long cache would keep serving it. One hour bounds that revocation lag; a later phase
 * may tune it together with CDN purge-on-unpublish.
 */
export const PUBLIC_BUCKET_CACHE_CONTROL = 'public, max-age=3600'

/** Cache-Control for private objects, so no shared cache ever retains them. */
export const PRIVATE_CACHE_CONTROL = 'private, no-store'
