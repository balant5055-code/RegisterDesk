// RD-STORAGE-01 · CloudflareR2Provider — SERVER ONLY.
//
// The ONLY file in RegisterDesk permitted to import an S3/R2 SDK. Everything else in the
// codebase talks to StorageService, which talks to the StorageProvider interface.
//
// R2 is S3-API-compatible, so `@aws-sdk/client-s3` is the client. That SDK family is
// already trusted in this repo (`@aws-sdk/client-sesv2` powers email), so this adds
// siblings to a present vendor rather than a new supply-chain root. The alternative —
// hand-rolling SigV4 — would mean writing security-critical signing code by hand.
//
// Every vendor error is translated into a `StorageError` before it leaves this file, so no
// caller ever catches an `S3ServiceException`.

import {
  CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand,
  ListObjectsV2Command, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

import { StorageError } from '@/features/platform-storage/types/errors'
import type {
  DownloadResult, ListOptions, ListResult, ObjectMetadata, SignedUrlOptions,
} from '@/features/platform-storage/types'
import type { ProviderPutInput, StorageProvider } from '@/features/platform-storage/interfaces/StorageProvider'
import { assertSafeKey } from '@/features/platform-storage/utils/paths'
import {
  assertPublicListPrefix, assertPublicObjectKey, isPublicObjectKey, verifyPublicCopySource,
} from '@/features/platform-storage/utils/publicObjects'
import {
  LIST_MAX_KEYS, PUBLIC_BUCKET_CACHE_CONTROL, R2_REGION, SIGNED_URL_DEFAULT_SECONDS, SIGNED_URL_MAX_SECONDS,
  isR2Configured, publicStorageStatus, requireR2Config, type R2Config,
} from './config'

/** Vendor error shape we read without importing a class. */
interface AwsLikeError {
  name?:      string
  message?:   string
  $metadata?: { httpStatusCode?: number }
  Code?:      string
}

/**
 * Maps a vendor failure onto the module's error vocabulary.
 *
 * The vendor's own code is preserved in `providerCode` for logs, never in the message a
 * route might surface.
 */
function translate(err: unknown, context: string): StorageError {
  const e = (err ?? {}) as AwsLikeError
  const code   = e.name ?? e.Code ?? 'UnknownError'
  const status = e.$metadata?.httpStatusCode

  // RD-STORAGE-04 — the bucket check comes FIRST: R2/S3 report a missing bucket as HTTP 404 too, and
  // reading it as "object not found" would make exists() say false and delete() succeed against a
  // bucket that does not exist. (A HEAD carries no response body, so a HEAD against a missing bucket
  // still arrives as a bare `NotFound` — the SDK cannot tell the two apart there.)
  if (code === 'NoSuchBucket') {
    return new StorageError('BUCKET_NOT_FOUND', `${context}: the configured bucket does not exist.`, code)
  }
  if (code === 'NoSuchKey' || code === 'NotFound' || status === 404) {
    return new StorageError('NOT_FOUND', `${context}: object not found.`, code)
  }
  // RD-STORAGE-04 F4 — a conditional copy whose source no longer matches the verified ETag.
  if (code === 'PreconditionFailed' || status === 412) {
    return new StorageError('CONFLICT', `${context}: the source object changed since it was verified.`, code)
  }
  if (
    code === 'InvalidAccessKeyId' || code === 'SignatureDoesNotMatch' ||
    code === 'AccessDenied' || status === 401 || status === 403
  ) {
    return new StorageError(
      'INVALID_CREDENTIALS',
      `${context}: the storage credentials were rejected.`,
      code,
    )
  }
  return new StorageError('PROVIDER_ERROR', `${context}: storage operation failed.`, code)
}

/** Collects a streamed body into bytes, whatever stream flavour the SDK returns. */
async function toBytes(body: unknown): Promise<Uint8Array> {
  if (!body) return new Uint8Array()

  // Node 18+ / undici streams and Blobs expose these directly.
  const maybe = body as {
    transformToByteArray?: () => Promise<Uint8Array>
    arrayBuffer?: () => Promise<ArrayBuffer>
    [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>
  }

  if (typeof maybe.transformToByteArray === 'function') return await maybe.transformToByteArray()
  if (typeof maybe.arrayBuffer === 'function') return new Uint8Array(await maybe.arrayBuffer())

  if (typeof maybe[Symbol.asyncIterator] === 'function') {
    const chunks: Uint8Array[] = []
    let total = 0
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      chunks.push(chunk); total += chunk.length
    }
    const out = new Uint8Array(total)
    let offset = 0
    for (const c of chunks) { out.set(c, offset); offset += c.length }
    return out
  }

  throw new StorageError('PROVIDER_ERROR', 'Unrecognised response body from the storage provider.')
}

function isoOrNull(d: Date | undefined): string | null {
  return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null
}

/** R2 returns an ETag; for a single-part upload it is the md5, quoted. Strip the quotes. */
function cleanEtag(etag: string | undefined): string | null {
  return etag ? etag.replace(/^"|"$/g, '') : null
}

export class CloudflareR2Provider implements StorageProvider {
  readonly id   = 'cloudflare-r2'
  readonly name = 'Cloudflare R2'

  private client: S3Client | null = null
  private presigner: S3Client | null = null
  private config: R2Config | null = null

  /** Never throws — lets a caller degrade instead of failing a cold path. */
  isConfigured(): boolean {
    return isR2Configured()
  }

  /** Lazy: the client is built on first use, so importing this file costs nothing and an
   *  unconfigured deployment fails only when storage is actually used. */
  private conn(): { client: S3Client; presigner: S3Client; config: R2Config } {
    if (!this.client || !this.presigner || !this.config) {
      const config = requireR2Config()
      const credentials = {
        accessKeyId:     config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      }
      this.config = config
      this.client = new S3Client({ region: R2_REGION, endpoint: config.endpoint, credentials })

      // ─── Why a SECOND client exists, used only for presigning ──────────────────
      // AWS SDK v3 defaults `requestChecksumCalculation` to WHEN_SUPPORTED, so it computes
      // a CRC32 over the request body and sends it with every PutObject. When the SDK owns
      // the upload (see `upload` below) that is a genuine integrity check and is kept.
      //
      // PRESIGNING is the case where it is not merely useless but actively wrong. A presign
      // request carries NO body, so the SDK checksums the empty payload — producing the
      // constant `x-amz-checksum-crc32=AAAAAA==` — and bakes that value into the signed
      // query string. The browser then PUTs real bytes, R2 compares them against a checksum
      // for zero bytes, and rejects the upload. Every direct-to-storage upload fails, and
      // the browser only ever sees an opaque CORS/400.
      //
      // WHEN_REQUIRED keeps the checksum for operations that genuinely mandate one and drops
      // it here. Scoped to its own client so the server-side upload path above is completely
      // untouched — its requests remain byte-identical.
      this.presigner = new S3Client({
        region:   R2_REGION,
        endpoint: config.endpoint,
        credentials,
        requestChecksumCalculation: 'WHEN_REQUIRED',
      })
    }
    return { client: this.client, presigner: this.presigner, config: this.config }
  }

  // ── Write ───────────────────────────────────────────────────────────────────

  async upload(input: ProviderPutInput): Promise<ObjectMetadata> {
    assertSafeKey(input.key)
    const { client, config } = this.conn()

    if (input.overwrite === false && await this.exists(input.key)) {
      throw new StorageError('ALREADY_EXISTS', `An object already exists at ${input.key}.`)
    }

    try {
      await client.send(new PutObjectCommand({
        Bucket:       config.bucket,
        Key:          input.key,
        Body:         input.body,
        ContentType:  input.mimeType,
        CacheControl: input.cacheControl,
        Metadata:     input.metadata,
      }))
    } catch (err) {
      throw translate(err, `upload ${input.key}`)
    }

    return {
      path:      input.key,
      size:      input.body.byteLength,
      mimeType:  input.mimeType,
      updatedAt: new Date().toISOString(),
      checksum:  null,   // the service supplies the sha256 it computed before upload
    }
  }

  // ── Read ────────────────────────────────────────────────────────────────────

  async download(key: string): Promise<DownloadResult> {
    assertSafeKey(key)
    const { client, config } = this.conn()

    try {
      const res = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
      const body = await toBytes(res.Body)
      return {
        body,
        mimeType: res.ContentType ?? 'application/octet-stream',
        size:     body.byteLength,
      }
    } catch (err) {
      throw translate(err, `download ${key}`)
    }
  }

  async getMetadata(key: string): Promise<ObjectMetadata> {
    assertSafeKey(key)
    const { client, config } = this.conn()

    try {
      const res = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }))
      return {
        path:      key,
        size:      res.ContentLength ?? 0,
        mimeType:  res.ContentType ?? 'application/octet-stream',
        updatedAt: isoOrNull(res.LastModified),
        checksum:  cleanEtag(res.ETag),
      }
    } catch (err) {
      throw translate(err, `metadata ${key}`)
    }
  }

  async exists(key: string): Promise<boolean> {
    assertSafeKey(key)
    const { client, config } = this.conn()

    try {
      await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }))
      return true
    } catch (err) {
      const translated = translate(err, `exists ${key}`)
      if (translated.code === 'NOT_FOUND') return false
      // A credential or bucket problem must NOT be reported as "the object is absent".
      throw translated
    }
  }

  async list(options: ListOptions): Promise<ListResult> {
    const { client, config } = this.conn()
    const limit = Math.min(Math.max(1, options.limit ?? LIST_MAX_KEYS), LIST_MAX_KEYS)

    try {
      const res = await client.send(new ListObjectsV2Command({
        Bucket:            config.bucket,
        Prefix:            options.prefix,
        MaxKeys:           limit,
        ContinuationToken: options.cursor ?? undefined,
      }))

      const objects: ObjectMetadata[] = (res.Contents ?? []).map(o => ({
        path:      o.Key ?? '',
        size:      o.Size ?? 0,
        // ListObjectsV2 does not return content types; a caller needing one calls
        // getMetadata for that key rather than being handed a guess.
        mimeType:  'application/octet-stream',
        updatedAt: isoOrNull(o.LastModified),
        checksum:  cleanEtag(o.ETag),
      })).filter(o => o.path !== '')

      return {
        objects,
        nextCursor: res.IsTruncated ? (res.NextContinuationToken ?? null) : null,
      }
    } catch (err) {
      throw translate(err, `list ${options.prefix}`)
    }
  }

  // ── Move / copy / delete ────────────────────────────────────────────────────

  async copy(sourceKey: string, destinationKey: string): Promise<void> {
    assertSafeKey(sourceKey)
    assertSafeKey(destinationKey)
    const { client, config } = this.conn()

    try {
      await client.send(new CopyObjectCommand({
        Bucket:     config.bucket,
        // CopySource is `{bucket}/{key}` and must be URI-encoded.
        CopySource: `${config.bucket}/${encodeURIComponent(sourceKey).replace(/%2F/g, '/')}`,
        Key:        destinationKey,
      }))
    } catch (err) {
      throw translate(err, `copy ${sourceKey}`)
    }
  }

  /** Copy then delete. NOT atomic — no object store offers an atomic move. If the delete
   *  fails the copy stands, which leaves a duplicate rather than losing data. */
  async move(sourceKey: string, destinationKey: string): Promise<void> {
    await this.copy(sourceKey, destinationKey)
    await this.delete(sourceKey)
  }

  /** Idempotent: deleting a missing key succeeds, so a retry is always safe. */
  async delete(key: string): Promise<void> {
    assertSafeKey(key)
    const { client, config } = this.conn()

    try {
      await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }))
    } catch (err) {
      const translated = translate(err, `delete ${key}`)
      if (translated.code === 'NOT_FOUND') return
      throw translated
    }
  }

  // ── URLs ────────────────────────────────────────────────────────────────────

  /**
   * Signed URL. SERVER ONLY — minting one requires the secret key.
   *
   * The lifetime is clamped: a signed URL is a bearer token, and an over-long one is a
   * durable public link by another name.
   */
  async generateSignedUrl(options: SignedUrlOptions): Promise<string> {
    assertSafeKey(options.path)
    const { client, presigner, config } = this.conn()

    const expiresIn = Math.min(
      Math.max(1, options.expiresIn ?? SIGNED_URL_DEFAULT_SECONDS),
      SIGNED_URL_MAX_SECONDS,
    )

    const isWrite = options.operation === 'write'

    // P2.2A — opt-in write-once, exact-length PUT (Media Studio photo renditions only). Validated
    // here, before anything is signed: a write-once URL with no real length would be meaningless.
    const writeOnce = options.writeOnce
    if (writeOnce !== undefined) {
      if (!isWrite) throw new StorageError('INVALID_INPUT', `sign ${options.path}: writeOnce applies to write URLs only.`)
      if (!Number.isSafeInteger(writeOnce.contentLength) || writeOnce.contentLength <= 0) {
        throw new StorageError('INVALID_INPUT', `sign ${options.path}: writeOnce needs a positive integer content length.`)
      }
      if (!options.mimeType) throw new StorageError('INVALID_INPUT', `sign ${options.path}: writeOnce needs a content type.`)
    }

    // RD-CERT-ARTIFACT-01 — `ResponseContentDisposition` is folded into the SIGNATURE, so a
    // recipient cannot strip or rewrite it to turn an attachment into an inline render.
    // Ignored for `write`, where the header has no meaning.
    //
    // P2.2A — with `writeOnce`, the PUT also carries `If-None-Match: *` and the exact
    // `Content-Length`. The SDK serialises both as request HEADERS (not query parameters), and the
    // SigV4 presigner signs every header present on the request that is not on its unsignable list —
    // neither is — so both land in `X-Amz-SignedHeaders` with their values in the canonical request.
    // tests/unit/mediaWriteOnceSigning.test.ts proves this against the installed SDK with an
    // independent SigV4 verifier, rather than trusting the option names.
    const command = isWrite
      ? new PutObjectCommand({
          Bucket: config.bucket, Key: options.path, ContentType: options.mimeType,
          ...(writeOnce ? { IfNoneMatch: '*', ContentLength: writeOnce.contentLength } : {}),
        })
      : new GetObjectCommand({
          Bucket: config.bucket,
          Key:    options.path,
          ...(options.responseContentDisposition
            ? { ResponseContentDisposition: options.responseContentDisposition }
            : {}),
        })

    try {
      // A write is signed by the checksum-free client (see `conn`) and binds `content-type`
      // into the signature: without listing it as signable, SigV4 signs only `host`, and the
      // ContentType passed above would be a suggestion the uploader could simply ignore —
      // letting anyone holding the URL store, say, HTML at an image key. Every caller PUTs
      // through `putToSignedUrl`, which sends exactly the mimeType it was handed here.
      //
      // Reads keep the original client and the original options: that path is in production
      // today and is deliberately left byte-identical.
      return isWrite
        ? await getSignedUrl(presigner, command, {
            expiresIn,
            signableHeaders: writeOnce
              ? new Set(['content-type', 'content-length', 'if-none-match'])
              : new Set(['content-type']),
          })
        : await getSignedUrl(client, command, { expiresIn })
    } catch (err) {
      throw translate(err, `sign ${options.path}`)
    }
  }

  /**
   * The durable URL of a key in the separate PUBLIC bucket, or null.
   *
   * RD-STORAGE-04 — null unless ALL of: R2 is configured; the public bucket is fully enabled for
   * this deployment (distinct bucket, matching R2_PUBLIC_BUCKET_ENV, valid R2_PUBLIC_URL); and
   * `key` is an allow-listed public object. It used to return `${R2_PUBLIC_URL}/${key}` for ANY
   * safe key, which made R2_PUBLIC_URL a domain for the PRIVATE bucket. A null makes every caller
   * fall back to a signed URL from the private bucket — exactly today's production behaviour.
   */
  publicUrl(key: string): string | null {
    if (!this.isConfigured()) return null
    const { config } = this.conn()
    if (!config.publicUrl || !config.publicBucket) return null
    assertSafeKey(key)
    if (!isPublicObjectKey(key)) return null
    return `${config.publicUrl}/${key}`
  }

  // ── RD-STORAGE-04 · the separate PUBLIC bucket ─────────────────────────────
  // Reached ONLY through these methods. The key is validated against the allow-list BEFORE the
  // configuration is even read, so a refused key never costs a network call. Every other method
  // in this class still addresses `config.bucket` (private), byte-for-byte as before.

  /** The public bucket, or NOT_CONFIGURED naming why it is off (never a secret). */
  private publicBucketOrThrow(context: string): { client: S3Client; config: R2Config; bucket: string } {
    const { client, config } = this.conn()
    if (!config.publicBucket) {
      const why = publicStorageStatus().reasons.join(' ') || 'Public storage is disabled.'
      throw new StorageError('NOT_CONFIGURED', `${context}: ${why}`)
    }
    return { client, config, bucket: config.publicBucket }
  }

  /**
   * Copies `key` from the PRIVATE bucket to the SAME key in the PUBLIC bucket. The private object
   * is never moved, modified or deleted.
   *
   *   1. HEAD the private source.
   *   2. F3 — verify it: an allowed image type for the key's rendition, a type whose extension
   *      matches the key, a positive size within the rendition's ceiling, and an ETag. Anything
   *      else is refused and NOTHING reaches the public bucket.
   *   3. F4 — copy CONDITIONALLY (`CopySourceIfMatch` = the verified ETag): if the source was
   *      replaced or deleted after step 1, the copy fails (CONFLICT / NOT_FOUND) instead of
   *      publishing bytes that were never verified.
   *   4. Belt and braces: if the copy reports an ETag different from the verified one, the public
   *      copy is removed and CONFLICT is thrown.
   *
   * The copy carries the VERIFIED Content-Type and the bounded public-copy Cache-Control.
   * `MetadataDirective: 'REPLACE'` also drops the source's user metadata (uploader id, original
   * filename) — none of it belongs on a public object.
   */
  async copyToPublic(key: string, options?: { expectedEtag?: string }): Promise<{ sourceEtag: string }> {
    assertPublicObjectKey(key)
    const { client, config, bucket } = this.publicBucketOrThrow(`publish ${key}`)

    let head: { ContentType?: string; ContentLength?: number; ETag?: string }
    try {
      head = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }))
    } catch (err) {
      throw translate(err, `publish ${key} (read source)`)
    }

    const verdict = verifyPublicCopySource(key, {
      contentType: head.ContentType, contentLength: head.ContentLength, etag: head.ETag,
    })
    if (!verdict.ok) throw new StorageError(verdict.code, `publish ${key}: refused — ${verdict.reason}`)

    // RD-STORAGE-04 F2 — the caller's RECORDED source version must still be the current one;
    // otherwise nothing is copied (an old confirmation must never cover a changed source).
    if (options?.expectedEtag !== undefined && cleanEtag(options.expectedEtag) !== cleanEtag(verdict.etag)) {
      throw new StorageError('CONFLICT', `publish ${key}: the source is no longer the recorded version.`)
    }

    let resultEtag: string | null = null
    try {
      const res = await client.send(new CopyObjectCommand({
        Bucket:            bucket,
        Key:               key,
        // CopySource is `{bucket}/{key}` and must be URI-encoded — the SOURCE is the private bucket.
        CopySource:        `${config.bucket}/${encodeURIComponent(key).replace(/%2F/g, '/')}`,
        CopySourceIfMatch: verdict.etag,
        MetadataDirective: 'REPLACE',
        ContentType:       verdict.mimeType,
        CacheControl:      PUBLIC_BUCKET_CACHE_CONTROL,
      }))
      resultEtag = cleanEtag(res?.CopyObjectResult?.ETag)
    } catch (err) {
      throw translate(err, `publish ${key}`)
    }

    if (resultEtag !== null && resultEtag !== cleanEtag(verdict.etag)) {
      await this.deleteFromPublic(key).catch(() => undefined)   // best effort; the reconciler is authoritative
      throw new StorageError('CONFLICT', `publish ${key}: the copied object does not match the verified source; the public copy was removed.`)
    }
    return { sourceEtag: cleanEtag(verdict.etag) ?? '' }
  }

  /** Removes `key` from the PUBLIC bucket only. Idempotent. */
  async deleteFromPublic(key: string): Promise<void> {
    assertPublicObjectKey(key)
    const { client, bucket } = this.publicBucketOrThrow(`unpublish ${key}`)
    try {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
    } catch (err) {
      const translated = translate(err, `unpublish ${key}`)
      if (translated.code === 'NOT_FOUND') return
      throw translated
    }
  }

  /** Phase 2B.1 — HEAD one allow-listed key in the PUBLIC bucket. Read-only. */
  async getPublicMetadata(key: string): Promise<ObjectMetadata> {
    assertPublicObjectKey(key)
    const { client, bucket } = this.publicBucketOrThrow(`public metadata ${key}`)
    try {
      const res = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
      return {
        path: key, size: res.ContentLength ?? 0, mimeType: res.ContentType ?? 'application/octet-stream',
        updatedAt: isoOrNull(res.LastModified), checksum: cleanEtag(res.ETag),
      }
    } catch (err) {
      throw translate(err, `public metadata ${key}`)
    }
  }

  /** Phase 2B.1 — bounded, paginated listing of the PUBLIC bucket (reconciliation only). Read-only. */
  async scanPublic(options: ListOptions): Promise<ListResult> {
    if (options.prefix !== '') assertSafeKey(options.prefix)
    const { client, bucket } = this.publicBucketOrThrow('public scan')
    const limit = Math.min(Math.max(1, options.limit ?? LIST_MAX_KEYS), LIST_MAX_KEYS)
    try {
      const res = await client.send(new ListObjectsV2Command({
        Bucket: bucket, Prefix: options.prefix || undefined, MaxKeys: limit, ContinuationToken: options.cursor ?? undefined,
      }))
      const objects: ObjectMetadata[] = (res.Contents ?? []).map(o => ({
        path: o.Key ?? '', size: o.Size ?? 0, mimeType: 'application/octet-stream',
        updatedAt: isoOrNull(o.LastModified), checksum: cleanEtag(o.ETag),
      })).filter(o => o.path !== '')
      return { objects, nextCursor: res.IsTruncated ? (res.NextContinuationToken ?? null) : null }
    } catch (err) {
      throw translate(err, 'public scan')
    }
  }

  /** Lists the PUBLIC bucket under one approved event rendition prefix only. */
  async listPublic(options: ListOptions): Promise<ListResult> {
    assertPublicListPrefix(options.prefix)
    const { client, bucket } = this.publicBucketOrThrow(`public list ${options.prefix}`)
    const limit = Math.min(Math.max(1, options.limit ?? LIST_MAX_KEYS), LIST_MAX_KEYS)
    try {
      const res = await client.send(new ListObjectsV2Command({
        Bucket: bucket, Prefix: options.prefix, MaxKeys: limit, ContinuationToken: options.cursor ?? undefined,
      }))
      const objects: ObjectMetadata[] = (res.Contents ?? []).map(o => ({
        path: o.Key ?? '', size: o.Size ?? 0, mimeType: 'application/octet-stream',
        updatedAt: isoOrNull(o.LastModified), checksum: cleanEtag(o.ETag),
      })).filter(o => o.path !== '')
      return { objects, nextCursor: res.IsTruncated ? (res.NextContinuationToken ?? null) : null }
    } catch (err) {
      throw translate(err, `public list ${options.prefix}`)
    }
  }

  /** Whether `key` exists in the PUBLIC bucket. */
  async existsInPublic(key: string): Promise<boolean> {
    assertPublicObjectKey(key)
    const { client, bucket } = this.publicBucketOrThrow(`public exists ${key}`)
    try {
      await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
      return true
    } catch (err) {
      const translated = translate(err, `public exists ${key}`)
      if (translated.code === 'NOT_FOUND') return false
      throw translated
    }
  }
}
