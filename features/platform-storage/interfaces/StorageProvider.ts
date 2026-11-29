// RD-STORAGE-01 · Platform Storage — THE provider contract.
//
// SDK-FREE by contract. Nothing in this file may reference S3, R2, Azure, GCS or Firebase.
// If a signature ever needs a vendor concept to express itself, the abstraction has leaked
// and the fix belongs in the provider, not here.
//
// ─── What a provider is, and is not ──────────────────────────────────────────
// A provider is a DUMB byte store. It moves bytes to and from keys and reports what it
// knows about them.
//
// It does NOT:
//   • decide where an object goes            → utils/paths.ts
//   • generate object ids                    → utils/objectKey.ts
//   • validate type, size or extension       → utils/validation.ts
//   • compute checksums                      → utils/checksum.ts
//   • enforce the certificate rule           → utils/validation.ts
//
// All of that lives in StorageService, ABOVE the provider, so every provider inherits it
// identically and a new provider cannot forget a policy.
//
// ─── Adding a provider ───────────────────────────────────────────────────────
//   1. implement this interface
//   2. register it in providers/index.ts
// No business module changes. That is the entire point of this sprint.

import type {
  DownloadResult, ListOptions, ListResult, ObjectMetadata, SignedUrlOptions,
} from '@/features/platform-storage/types'

export interface ProviderPutInput {
  key:         string
  body:        Uint8Array
  mimeType:    string
  /** Small, provider-agnostic key/value pairs stored alongside the object. */
  metadata?:   Record<string, string>
  /** When false, an existing key must NOT be overwritten. */
  overwrite?:  boolean
  /** Cache-Control to serve with the object. Set for public, immutable assets. */
  cacheControl?: string
}

/**
 * The storage contract.
 *
 * Every method throws `StorageError` (types/errors.ts) and never a vendor error, so a
 * caller's error handling is identical across providers.
 */
export interface StorageProvider {
  /** Stable id, e.g. 'cloudflare-r2'. Recorded in logs and metadata. */
  readonly id: string

  /** Human name for diagnostics. */
  readonly name: string

  /**
   * True when the provider has everything it needs to run. Callers can degrade gracefully
   * instead of throwing on a cold path — this never throws.
   */
  isConfigured(): boolean

  upload(input: ProviderPutInput): Promise<ObjectMetadata>

  download(key: string): Promise<DownloadResult>

  /** Idempotent: deleting a missing key succeeds. */
  delete(key: string): Promise<void>

  copy(sourceKey: string, destinationKey: string): Promise<void>

  /** Copy then delete the source. Not atomic — no object store offers an atomic move. */
  move(sourceKey: string, destinationKey: string): Promise<void>

  exists(key: string): Promise<boolean>

  list(options: ListOptions): Promise<ListResult>

  /**
   * A short-lived URL. MUST be generated server-side: minting one requires the secret key,
   * which never reaches a browser.
   */
  generateSignedUrl(options: SignedUrlOptions): Promise<string>

  getMetadata(key: string): Promise<ObjectMetadata>

  /**
   * The durable public URL for a key, or null when the provider has no public base URL
   * configured. Only meaningful for objects stored with PUBLIC visibility.
   *
   * RD-STORAGE-04 — null as well for any key that is not an allow-listed public object
   * (utils/publicObjects.ts). A public URL is never produced for an arbitrary key.
   */
  publicUrl(key: string): string | null

  // ── RD-STORAGE-04 · the separate PUBLIC bucket ───────────────────────────────
  // Every method above addresses the PRIVATE bucket (the default, and the source of truth).
  // The public bucket is reachable ONLY through the three methods below, and only for keys
  // that pass `assertPublicObjectKey`. There is deliberately no "upload to public": bytes reach
  // the public bucket only as a COPY of an object already verified in the private bucket.
  // Each throws FORBIDDEN for a non-allow-listed key and NOT_CONFIGURED when public storage is
  // not enabled for this deployment.

  /**
   * Copy `key` from the private bucket to the SAME key in the public bucket, pinned to the
   * verified source version. RD-STORAGE-04 F2 — with `expectedEtag`, the copy is refused
   * (CONFLICT, nothing written) unless the source is still exactly that version. Resolves with the
   * source version (unquoted ETag) that was verified and copied.
   */
  copyToPublic(key: string, options?: { expectedEtag?: string }): Promise<{ sourceEtag: string }>

  /** Remove `key` from the public bucket. Idempotent. Never touches the private bucket. */
  deleteFromPublic(key: string): Promise<void>

  /** Whether `key` exists in the public bucket. */
  existsInPublic(key: string): Promise<boolean>

  /**
   * RD-STORAGE-04 Phase 2A — list the PUBLIC bucket under one approved prefix
   * (`assertPublicListPrefix`: `events/{slug}/photos/{medium|thumbnail}/`). Used by event-deletion
   * cleanup, which must not depend on any database record surviving.
   */
  listPublic(options: ListOptions): Promise<ListResult>

  // ── RD-STORAGE-04 Phase 2B.1 · READ-ONLY inspection for reconciliation ──────

  /** HEAD one allow-listed key in the PUBLIC bucket (size, content type, ETag). Throws NOT_FOUND when absent. */
  getPublicMetadata(key: string): Promise<ObjectMetadata>

  /**
   * A BOUNDED, paginated listing of the PUBLIC bucket outside the per-event prefixes — so a
   * reconciliation can find objects that should not be there at all. Read-only; `prefix` must be a
   * safe key prefix (or empty); `limit` is capped like every listing.
   */
  scanPublic(options: ListOptions): Promise<ListResult>
}
