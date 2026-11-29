// RD-STORAGE-04 · Private/public bucket routing and security guards.
//
// Three layers:
//   1. The PURE allow-list (utils/publicObjects.ts) — exhaustive over every storage asset type.
//   2. The PURE topology rules (utils/storageTopology.ts) — bucket safety + deployment isolation.
//   3. The REAL CloudflareR2Provider, with env stubbed and the S3 client's `send` intercepted, so
//      each test asserts WHICH BUCKET a command targets. Nothing reaches the network: `send` is
//      replaced, and presigning is pure SigV4 computation over dummy credentials.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StorageService } from '@/features/platform-storage/services/StorageService'
import { StorageError } from '@/features/platform-storage/types/errors'
import type { StorageAssetType } from '@/features/platform-storage/types'
import { generateObjectId } from '@/features/platform-storage/utils/objectKey'
import {
  allStorageAssetTypes, buildObjectKey, defaultVisibility,
} from '@/features/platform-storage/utils/paths'
import {
  PUBLIC_OBJECT_RULES, PUBLIC_OBJECT_TYPES, assertPublicObjectKey, classifyPublicObjectKey,
  isPublicObjectKey, verifyPublicCopySource,
} from '@/features/platform-storage/utils/publicObjects'
import {
  evaluatePrivateBucketIsolation, evaluatePublicBucket, resolveDeploymentEnv, validatePublicBaseUrl,
  type DeploymentEnv,
} from '@/features/platform-storage/utils/storageTopology'
import { allowedMimeTypes, assertVisibilityAllowed, maxBytesFor } from '@/features/platform-storage/utils/validation'
import { FakeStorageProvider } from './fakeProvider'

const SLUG  = 'kochi-marathon-YYw3OU'          // a real-shaped slug: upper case is valid (RD-MEDIA-03)
const UUID  = '0f8fad5b-d9cb-469f-a165-70867728950e'
const MED   = `events/${SLUG}/photos/medium/${UUID}.jpg`
const THUMB = `events/${SLUG}/photos/thumbnail/${UUID}.webp`
const ORIG  = `events/${SLUG}/photos/original/${UUID}.jpg`
const CERT  = `events/${SLUG}/certificates/${UUID}.pdf`

function keyFor(type: StorageAssetType): string {
  const slug = type.startsWith('event-') ? SLUG : null
  const mime = allowedMimeTypes(type)[0]
  return buildObjectKey({ type, eventSlug: slug, objectId: generateObjectId(mime) })
}

/**
 * The StorageError code of a rejection. Duck-typed on `name` + `code` rather than `instanceof`:
 * the provider tests re-import modules after `vi.resetModules()`, so their StorageError is a
 * different class object from the one imported at the top of this file.
 */
async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<string | null> {
  try {
    await (typeof p === 'function' ? p() : p)
    return null
  } catch (e) {
    const err = e as { name?: unknown; code?: unknown }
    return (e instanceof StorageError || err?.name === 'StorageError') && typeof err.code === 'string'
      ? err.code
      : `non-storage:${String(e)}`
  }
}

// ═══ 1. The public-object allow-list ══════════════════════════════════════════

describe('public-object allow-list (pure)', () => {
  it('admits exactly the photo medium and thumbnail renditions', () => {
    expect([...PUBLIC_OBJECT_TYPES].sort()).toEqual(['event-photo-medium', 'event-photo-thumbnail'])
    expect(PUBLIC_OBJECT_RULES.map(r => r.rendition).sort()).toEqual(['medium', 'thumbnail'])
  })

  it('accepts real keys built by buildObjectKey for every allowed MIME type of an approved rendition', () => {
    for (const type of PUBLIC_OBJECT_TYPES) {
      for (const mime of allowedMimeTypes(type)) {
        const key = buildObjectKey({ type, eventSlug: SLUG, objectId: generateObjectId(mime) })
        const v = classifyPublicObjectKey(key)
        expect(v.ok, key).toBe(true)
        if (v.ok) expect(v.eventSlug).toBe(SLUG)
      }
    }
  })

  it('every approved type is PUBLIC by default and may legally be stored PUBLIC', () => {
    for (const type of PUBLIC_OBJECT_TYPES) {
      expect(defaultVisibility(type)).toBe('PUBLIC')
      expect(() => assertVisibilityAllowed(type, 'PUBLIC')).not.toThrow()
    }
  })

  it('REJECTS a real key of EVERY other asset type (default private — exhaustive)', () => {
    const others = allStorageAssetTypes().filter(t => !PUBLIC_OBJECT_TYPES.has(t))
    // The categories the brief names must all be in the refused set.
    for (const must of [
      'event-photo-original', 'event-certificate', 'event-certificate-template',
      'event-registration-document', 'event-report', 'event-attendee-photo',
      'event-certificate-photo', 'event-certificate-photo-tmp',
    ] as StorageAssetType[]) {
      expect(others).toContain(must)
    }
    for (const type of others) {
      expect(isPublicObjectKey(keyFor(type)), type).toBe(false)
    }
  })

  it('rejects originals, certificates and documents with FORBIDDEN', () => {
    for (const key of [ORIG, CERT, `events/${SLUG}/registration-documents/${UUID}.pdf`, `events/${SLUG}/reports/${UUID}.csv`]) {
      expect(() => assertPublicObjectKey(key)).toThrow(StorageError)
      try { assertPublicObjectKey(key) } catch (e) { expect((e as StorageError).code).toBe('FORBIDDEN') }
    }
  })

  it('rejects unknown categories and unknown renditions', () => {
    for (const key of [
      `events/${SLUG}/photos/large/${UUID}.jpg`,          // unknown rendition
      `events/${SLUG}/photos/${UUID}.jpg`,                 // no rendition
      `events/${SLUG}/videos/medium/${UUID}.jpg`,          // unknown category
      `events/${SLUG}/banners/${UUID}.jpg`,                // public-by-default but not approved
      `events/${SLUG}/finisher-badges/${UUID}.png`,        // not approved
      `events/${SLUG}/branding/${UUID}.png`,               // not approved
      `photos/medium/${UUID}.jpg`,                         // outside events/{slug}/
      `organizers/uid/event-gallery/${UUID}.jpg`,          // a convention that does not exist here
      `system/${UUID}.json`,
    ]) {
      expect(isPublicObjectKey(key), key).toBe(false)
    }
  })

  it('rejects traversal, malformed and look-alike keys', () => {
    for (const key of [
      `events/${SLUG}/photos/medium/../original/${UUID}.jpg`,
      `events/../photos/medium/${UUID}.jpg`,
      `/events/${SLUG}/photos/medium/${UUID}.jpg`,
      `events//photos/medium/${UUID}.jpg`,
      `events/${SLUG}/photos/medium//${UUID}.jpg`,
      `events\\${SLUG}\\photos\\medium\\${UUID}.jpg`,
      `events/${SLUG}/photos/medium/${UUID}.jpg\u0000`,
      `events/${SLUG}/photos/medium/sub/${UUID}.jpg`,       // nested
      `events/${SLUG}/photos/medium/${UUID.toUpperCase()}.jpg`, // not a generated id
      `events/${SLUG}/photos/medium/not-a-uuid.jpg`,
      `events/${SLUG}/photos/medium/${UUID}`,               // no extension
      `events/${SLUG}/photos/medium/${UUID}.svg`,
      `events/${SLUG}/photos/medium/${UUID}.pdf`,
      `events/${SLUG}/photos/medium/${UUID}.jpeg`,           // canonical extension is .jpg
      `events/${SLUG}/photos/medium/${UUID}.jpg.html`,
      `events/${SLUG}/photos/medium/${UUID}.jpg?x=1`,
      `events/my.slug/photos/medium/${UUID}.jpg`,           // dots are never in a slug
      `events/${SLUG}/photos/medium/%2e%2e/${UUID}.jpg`,
      `events/${SLUG}/PHOTOS/medium/${UUID}.jpg`,
      '',
    ]) {
      expect(isPublicObjectKey(key), JSON.stringify(key)).toBe(false)
    }
    for (const bad of [null, undefined, 42, {}, ['x']]) expect(isPublicObjectKey(bad)).toBe(false)
  })
})

// ═══ 2. Topology + isolation rules (pure) ═════════════════════════════════════

describe('deployment environment', () => {
  it('maps VERCEL_ENV and treats anything else (or unset) as development', () => {
    expect(resolveDeploymentEnv('production')).toBe('production')
    expect(resolveDeploymentEnv('preview')).toBe('preview')
    expect(resolveDeploymentEnv('development')).toBe('development')
    expect(resolveDeploymentEnv('  PRODUCTION ')).toBe('production')
    expect(resolveDeploymentEnv(undefined)).toBe('development')
    expect(resolveDeploymentEnv('')).toBe('development')
    expect(resolveDeploymentEnv('staging')).toBe('development')
  })
})

describe('public bucket evaluation', () => {
  const base = {
    privateBucket: 'registerdesk-assets', publicBucket: 'registerdesk-public',
    publicUrl: 'https://media.registerdesk.example', publicBucketEnv: 'production',
    deploymentEnv: 'production' as DeploymentEnv,
  }

  it('fully enabled only when every condition holds', () => {
    const s = evaluatePublicBucket(base)
    expect(s).toEqual({ state: 'ready', writable: true, servable: true, bucket: 'registerdesk-public', baseUrl: 'https://media.registerdesk.example', reasons: [] })
  })

  it('F7: reports a distinct state for each reason it is off', () => {
    expect(evaluatePublicBucket({ ...base, publicBucket: '' }).state).toBe('not_configured')
    expect(evaluatePublicBucket({ ...base, publicBucket: 'registerdesk-assets' }).state).toBe('invalid_topology')
    expect(evaluatePublicBucket({ ...base, privateBucket: '' }).state).toBe('invalid_topology')
    expect(evaluatePublicBucket({ ...base, publicBucket: 'Bad_Name' }).state).toBe('invalid_topology')
    expect(evaluatePublicBucket({ ...base, publicBucketEnv: '' }).state).toBe('env_undeclared')
    expect(evaluatePublicBucket({ ...base, publicBucketEnv: 'staging' }).state).toBe('env_mismatch')
    expect(evaluatePublicBucket({ ...base, publicBucketEnv: 'preview' }).state).toBe('env_mismatch')
    expect(evaluatePublicBucket({ ...base, publicUrl: '' }).state).toBe('url_invalid')
  })

  it('missing public configuration disables public storage safely', () => {
    const s = evaluatePublicBucket({ ...base, publicBucket: '' })
    expect(s.writable).toBe(false); expect(s.servable).toBe(false); expect(s.bucket).toBe(''); expect(s.baseUrl).toBe('')
  })

  it('REFUSES identical private and public buckets (case-insensitive)', () => {
    for (const pub of ['registerdesk-assets', 'REGISTERDESK-ASSETS', ' registerdesk-assets ']) {
      const s = evaluatePublicBucket({ ...base, publicBucket: pub })
      expect(s.writable, pub).toBe(false)
      expect(s.reasons.join(' ')).toMatch(/must differ/)
    }
  })

  it('refuses an invalid bucket name or a missing private bucket', () => {
    expect(evaluatePublicBucket({ ...base, publicBucket: 'Bad_Name' }).writable).toBe(false)
    expect(evaluatePublicBucket({ ...base, privateBucket: '' }).writable).toBe(false)
  })

  it('missing isolation declaration fails CLOSED for public writes', () => {
    const s = evaluatePublicBucket({ ...base, publicBucketEnv: '' })
    expect(s.writable).toBe(false)
    expect(s.reasons.join(' ')).toMatch(/R2_PUBLIC_BUCKET_ENV/)
    expect(evaluatePublicBucket({ ...base, publicBucketEnv: 'staging' }).writable).toBe(false)
  })

  it('Preview must not use a Production public bucket, and Production must not use a Preview one', () => {
    expect(evaluatePublicBucket({ ...base, deploymentEnv: 'preview', publicBucketEnv: 'production' }).writable).toBe(false)
    expect(evaluatePublicBucket({ ...base, deploymentEnv: 'production', publicBucketEnv: 'preview' }).writable).toBe(false)
    expect(evaluatePublicBucket({ ...base, deploymentEnv: 'development', publicBucketEnv: 'production' }).writable).toBe(false)
    expect(evaluatePublicBucket({ ...base, deploymentEnv: 'preview', publicBucketEnv: 'preview' }).writable).toBe(true)
  })

  it('writable but NOT servable without a valid public base URL (fill before serve)', () => {
    const s = evaluatePublicBucket({ ...base, publicUrl: '' })
    expect(s.writable).toBe(true); expect(s.servable).toBe(false); expect(s.baseUrl).toBe('')
  })
})

describe('public base URL validation', () => {
  it('normalises a valid https origin (and optional path prefix)', () => {
    expect(validatePublicBaseUrl('https://media.registerdesk.in/', 'production')).toEqual({ ok: true, baseUrl: 'https://media.registerdesk.in' })
    expect(validatePublicBaseUrl('https://cdn.example.com/rd//', 'production')).toEqual({ ok: true, baseUrl: 'https://cdn.example.com/rd' })
  })

  it('refuses non-https, credentials, queries, fragments and garbage', () => {
    for (const raw of ['http://media.example.com', 'https://u:p@media.example.com', 'https://media.example.com?x=1', 'https://media.example.com#a', 'not a url', '']) {
      expect(validatePublicBaseUrl(raw, 'production').ok, raw).toBe(false)
    }
  })

  it('never accepts the private R2 API endpoint as a public base', () => {
    expect(validatePublicBaseUrl('https://acct123.r2.cloudflarestorage.com', 'production').ok).toBe(false)
    expect(validatePublicBaseUrl('https://acct123.r2.cloudflarestorage.com/registerdesk-public', 'preview').ok).toBe(false)
  })

  it('refuses r2.dev in production, allows it outside production', () => {
    expect(validatePublicBaseUrl('https://pub-abc.r2.dev', 'production').ok).toBe(false)
    expect(validatePublicBaseUrl('https://pub-abc.r2.dev', 'preview').ok).toBe(true)
  })
})

describe('private bucket isolation', () => {
  it('undeclared is allowed (backward compatible) and warns on Preview', () => {
    expect(evaluatePrivateBucketIsolation({ privateBucketEnv: '', deploymentEnv: 'production' })).toEqual({ ok: true, declared: false, reason: '' })
    const preview = evaluatePrivateBucketIsolation({ privateBucketEnv: '', deploymentEnv: 'preview' })
    expect(preview.ok).toBe(true)
    expect(preview.reason).toMatch(/Preview/)
  })

  it('a DECLARED mismatch is refused; a match is allowed', () => {
    expect(evaluatePrivateBucketIsolation({ privateBucketEnv: 'production', deploymentEnv: 'preview' }).ok).toBe(false)
    expect(evaluatePrivateBucketIsolation({ privateBucketEnv: 'preview', deploymentEnv: 'production' }).ok).toBe(false)
    expect(evaluatePrivateBucketIsolation({ privateBucketEnv: 'bogus', deploymentEnv: 'production' }).ok).toBe(false)
    expect(evaluatePrivateBucketIsolation({ privateBucketEnv: 'production', deploymentEnv: 'production' })).toEqual({ ok: true, declared: true, reason: '' })
  })
})

// ═══ 3a. StorageService policy (above any provider) ═══════════════════════════

describe('StorageService — public routing policy', () => {
  const service = (opts: ConstructorParameters<typeof FakeStorageProvider>[0] = {}) => {
    const provider = new FakeStorageProvider(opts)
    return { provider, service: new StorageService(provider) }
  }

  it('never yields a public URL for private or original objects, even if a provider would', () => {
    const { service: s } = service()   // the fake provider would happily build a URL for anything
    expect(s.publicUrl(ORIG)).toBeNull()
    expect(s.publicUrl(CERT)).toBeNull()
    expect(s.publicUrl(`events/${SLUG}/registration-documents/${UUID}.pdf`)).toBeNull()
    expect(s.publicUrl(MED)).toBe(`https://cdn.test/${MED}`)
  })

  it('publishCopy copies only an allow-listed object, leaving the private object in place', async () => {
    const { provider, service: s } = service({ publicBucketWritable: true })
    provider.objects.set(MED, { body: new Uint8Array([1]), mimeType: 'image/jpeg', metadata: {}, cacheControl: null, updatedAt: '' })
    provider.objects.set(ORIG, { body: new Uint8Array([2]), mimeType: 'image/jpeg', metadata: {}, cacheControl: null, updatedAt: '' })

    await s.publishCopy(MED)
    expect(provider.publicObjects.has(MED)).toBe(true)
    expect(provider.objects.has(MED)).toBe(true)          // private source untouched
    expect(await s.isPublished(MED)).toBe(true)

    expect(await codeOf(s.publishCopy(ORIG))).toBe('FORBIDDEN')
    expect(await codeOf(s.publishCopy(CERT))).toBe('FORBIDDEN')
    expect(provider.publicObjects.has(ORIG)).toBe(false)

    await s.unpublish(MED)
    expect(provider.publicObjects.has(MED)).toBe(false)
    expect(provider.objects.has(MED)).toBe(true)          // unpublish never touches private
  })

  it('public operations are NOT_CONFIGURED when the public bucket is not enabled', async () => {
    const { service: s } = service({ publicBucketWritable: false })
    expect(await codeOf(s.publishCopy(MED))).toBe('NOT_CONFIGURED')
    expect(await codeOf(s.unpublish(MED))).toBe('NOT_CONFIGURED')
    expect(await codeOf(s.isPublished(MED))).toBe('NOT_CONFIGURED')
  })

  it('validates the key BEFORE the provider: a refused key is FORBIDDEN even when public is off', async () => {
    const { service: s } = service({ publicBucketWritable: false })
    expect(await codeOf(s.publishCopy(ORIG))).toBe('FORBIDDEN')
    expect(await codeOf(s.unpublish(`events/${SLUG}/photos/medium/../x.jpg`))).toBe('FORBIDDEN')
  })

  it('private signed URLs are unchanged (backward compatibility)', async () => {
    const { provider, service: s } = service()
    const cert = await s.resolveUrl({ path: CERT, visibility: 'SIGNED_URL' })
    expect(cert).toContain('sig=fake')
    const orig = await s.generateSignedUrl({ path: ORIG, expiresIn: 300 })
    expect(orig).toContain('sig=fake')
    expect(provider.signed.map(o => o.path)).toEqual([CERT, ORIG])
  })
})

// ═══ 3b. The REAL R2 provider — which bucket each command targets ═════════════

const R2_BASE_ENV: Record<string, string> = {
  R2_ACCOUNT_ID: 'acct0123456789', R2_BUCKET: 'registerdesk-assets',
  R2_ACCESS_KEY_ID: 'AKIATESTTESTTEST', R2_SECRET_ACCESS_KEY: 'test-secret-not-real',
  R2_PUBLIC_BUCKET: 'registerdesk-public', R2_PUBLIC_BUCKET_ENV: 'production',
  R2_PUBLIC_URL: 'https://media.registerdesk.example', VERCEL_ENV: 'production', R2_BUCKET_ENV: '',
}

interface SentCommand { name: string; input: Record<string, unknown> }

/** A scripted S3 response: return a value, or throw an AWS-shaped error. */
type Respond = (name: string, input: Record<string, unknown>) => unknown

/** An error shaped like the SDK's service exceptions (what `translate` reads). */
const awsError = (name: string, status: number) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } })

const VERIFIED_ETAG = '"etag-verified-1"'

/** Default: a valid 1-byte JPEG source with a stable ETag, and a copy that echoes it. */
const defaultRespond: Respond = (name) => {
  if (name === 'HeadObjectCommand') return { ContentType: 'image/jpeg', ContentLength: 1, ETag: VERIFIED_ETAG }
  if (name === 'CopyObjectCommand') return { CopyObjectResult: { ETag: VERIFIED_ETAG } }
  if (name === 'GetObjectCommand') return { ContentType: 'image/jpeg', Body: { transformToByteArray: async () => new Uint8Array([1]) } }
  if (name === 'ListObjectsV2Command') return { Contents: [], IsTruncated: false }
  return {}
}

async function loadProvider(env: Partial<Record<string, string>>, respond: Respond = defaultRespond) {
  for (const [k, v] of Object.entries({ ...R2_BASE_ENV, ...env })) vi.stubEnv(k, v ?? '')
  vi.resetModules()
  const sdk = await import('@aws-sdk/client-s3')
  const sent: SentCommand[] = []
  vi.spyOn(sdk.S3Client.prototype, 'send').mockImplementation(async (cmd: unknown) => {
    const c = cmd as { constructor: { name: string }; input: Record<string, unknown> }
    sent.push({ name: c.constructor.name, input: c.input })
    return respond(c.constructor.name, c.input)
  })
  const { CloudflareR2Provider } = await import('@/features/platform-storage/providers/cloudflare-r2/CloudflareR2Provider')
  const config = await import('@/features/platform-storage/providers/cloudflare-r2/config')
  return { provider: new CloudflareR2Provider(), config, sent }
}

describe('CloudflareR2Provider — bucket routing (env stubbed, network intercepted)', () => {
  beforeEach(() => { vi.restoreAllMocks() })
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.resetModules() })

  it('private objects stay in the PRIVATE bucket (default routing unchanged)', async () => {
    const { provider, sent } = await loadProvider({})
    await provider.delete(CERT)
    await provider.exists(ORIG)
    await provider.upload({ key: ORIG, body: new Uint8Array([1]), mimeType: 'image/jpeg' })
    expect(sent.map(s => s.input.Bucket)).toEqual(['registerdesk-assets', 'registerdesk-assets', 'registerdesk-assets'])
  })

  it('copyToPublic reads the PRIVATE source and writes the SAME key to the PUBLIC bucket', async () => {
    const { provider, sent } = await loadProvider({})
    await provider.copyToPublic(MED)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({ name: 'HeadObjectCommand', input: { Bucket: 'registerdesk-assets', Key: MED } })
    expect(sent[1].name).toBe('CopyObjectCommand')
    expect(sent[1].input).toMatchObject({
      Bucket: 'registerdesk-public', Key: MED, CopySource: `registerdesk-assets/${MED}`,
      CopySourceIfMatch: VERIFIED_ETAG,
      MetadataDirective: 'REPLACE', ContentType: 'image/jpeg', CacheControl: 'public, max-age=3600',
    })
  })

  it('deleteFromPublic / existsInPublic address ONLY the public bucket', async () => {
    const { provider, sent } = await loadProvider({})
    await provider.deleteFromPublic(THUMB)
    await provider.existsInPublic(THUMB)
    expect(sent.map(s => [s.name, s.input.Bucket])).toEqual([
      ['DeleteObjectCommand', 'registerdesk-public'], ['HeadObjectCommand', 'registerdesk-public'],
    ])
  })

  it('refuses originals, certificates and traversal BEFORE any network call', async () => {
    const { provider, sent } = await loadProvider({})
    for (const key of [ORIG, CERT, `events/${SLUG}/photos/medium/../original/${UUID}.jpg`]) {
      expect(await codeOf(provider.copyToPublic(key))).toBe('FORBIDDEN')
      expect(await codeOf(provider.deleteFromPublic(key))).toBe('FORBIDDEN')
      expect(await codeOf(provider.existsInPublic(key))).toBe('FORBIDDEN')
    }
    expect(sent).toHaveLength(0)
  })

  it('public URL: allow-listed keys only, on the public domain only', async () => {
    const { provider } = await loadProvider({})
    expect(provider.publicUrl(MED)).toBe(`https://media.registerdesk.example/${MED}`)
    expect(provider.publicUrl(ORIG)).toBeNull()
    expect(provider.publicUrl(CERT)).toBeNull()
    expect(provider.publicUrl(`events/${SLUG}/finisher-badges/${UUID}.png`)).toBeNull()
  })

  it('backward compatible: with no public bucket, a public URL is never produced (even if R2_PUBLIC_URL is set)', async () => {
    const { provider, sent } = await loadProvider({ R2_PUBLIC_BUCKET: '', R2_PUBLIC_BUCKET_ENV: '' })
    expect(provider.publicUrl(MED)).toBeNull()
    expect(await codeOf(provider.copyToPublic(MED))).toBe('NOT_CONFIGURED')
    expect(sent).toHaveLength(0)
  })

  it('REFUSES an identical public bucket: no public URL, no public write', async () => {
    const { provider, sent } = await loadProvider({ R2_PUBLIC_BUCKET: 'registerdesk-assets' })
    expect(provider.publicUrl(MED)).toBeNull()
    expect(await codeOf(provider.copyToPublic(MED))).toBe('NOT_CONFIGURED')
    expect(sent).toHaveLength(0)
  })

  it('fill-before-serve: writable without R2_PUBLIC_URL, but no public URL yet', async () => {
    const { provider, sent } = await loadProvider({ R2_PUBLIC_URL: '' })
    expect(provider.publicUrl(MED)).toBeNull()
    await provider.copyToPublic(MED)
    expect(sent.at(-1)?.input.Bucket).toBe('registerdesk-public')
  })

  it('private signed URLs still sign against the PRIVATE bucket, never the public domain', async () => {
    const { provider } = await loadProvider({})
    const url = await provider.generateSignedUrl({ path: CERT, operation: 'read', expiresIn: 300 })
    expect(url).toContain('registerdesk-assets')
    expect(url).toContain('acct0123456789.r2.cloudflarestorage.com')
    expect(url).not.toContain('registerdesk-public')
    expect(url).not.toContain('media.registerdesk.example')
    expect(url).toContain('X-Amz-Signature=')
  })
})

describe('CloudflareR2Provider — Preview / Production isolation', () => {
  beforeEach(() => { vi.restoreAllMocks() })
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.resetModules() })

  it('a Preview deployment cannot use a public bucket declared for Production', async () => {
    const { provider, sent } = await loadProvider({ VERCEL_ENV: 'preview', R2_PUBLIC_BUCKET_ENV: 'production' })
    expect(provider.publicUrl(MED)).toBeNull()
    expect(await codeOf(provider.copyToPublic(MED))).toBe('NOT_CONFIGURED')
    expect(sent).toHaveLength(0)
  })

  it('a Production deployment cannot use a public bucket declared for Preview', async () => {
    const { provider } = await loadProvider({ VERCEL_ENV: 'production', R2_PUBLIC_BUCKET_ENV: 'preview' })
    expect(await codeOf(provider.copyToPublic(MED))).toBe('NOT_CONFIGURED')
  })

  it('missing R2_PUBLIC_BUCKET_ENV fails closed for public writes', async () => {
    const { provider, config } = await loadProvider({ R2_PUBLIC_BUCKET_ENV: '' })
    expect(await codeOf(provider.copyToPublic(MED))).toBe('NOT_CONFIGURED')
    expect(config.publicStorageStatus().reasons.join(' ')).toMatch(/R2_PUBLIC_BUCKET_ENV/)
  })

  it('a DECLARED private-bucket mismatch refuses every storage operation', async () => {
    const { provider, config, sent } = await loadProvider({ VERCEL_ENV: 'preview', R2_BUCKET_ENV: 'production' })
    expect(config.isR2Configured()).toBe(false)
    expect(provider.isConfigured()).toBe(false)
    expect(await codeOf(provider.upload({ key: ORIG, body: new Uint8Array([1]), mimeType: 'image/jpeg' }))).toBe('NOT_CONFIGURED')
    expect(await codeOf(provider.generateSignedUrl({ path: CERT, operation: 'read' }))).toBe('NOT_CONFIGURED')
    expect(sent).toHaveLength(0)
  })

  it('undeclared private bucket on Preview keeps working (backward compatible) but warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { provider, sent } = await loadProvider({ VERCEL_ENV: 'preview', R2_PUBLIC_BUCKET_ENV: 'preview' })
    await provider.exists(ORIG)
    await provider.exists(CERT)
    expect(sent.map(s => s.input.Bucket)).toEqual(['registerdesk-assets', 'registerdesk-assets'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toMatch(/Preview/)
  })

  it('the status diagnostic never contains a secret', async () => {
    const { config } = await loadProvider({ R2_PUBLIC_BUCKET: 'registerdesk-assets' })
    const text = JSON.stringify([config.publicStorageStatus(), config.privateBucketIsolation()])
    expect(text).not.toContain('test-secret-not-real')
    expect(text).not.toContain('AKIATESTTESTTEST')
  })
})

// ═══ Phase 1.1 · F3 — public copy source verification (pure) ═════════════════

describe('F3 · verifyPublicCopySource (pure)', () => {
  const good = { contentType: 'image/jpeg', contentLength: 1024, etag: VERIFIED_ETAG }

  it('accepts an allowed image whose type matches the key extension, within the size ceiling', () => {
    expect(verifyPublicCopySource(MED, good)).toEqual({ ok: true, mimeType: 'image/jpeg', etag: VERIFIED_ETAG })
    expect(verifyPublicCopySource(THUMB, { ...good, contentType: 'image/webp' }).ok).toBe(true)
    expect(verifyPublicCopySource(MED, { ...good, contentType: 'IMAGE/JPEG; charset=binary' }).ok).toBe(true) // normalised
  })

  it('rejects missing, generic and disallowed Content-Types', () => {
    for (const contentType of [undefined, null, '', '   ', 'application/octet-stream', 'binary/octet-stream',
      'image/svg+xml', 'image/gif', 'text/html', 'application/pdf', 'image/heic']) {
      const v = verifyPublicCopySource(MED, { ...good, contentType })
      expect(v.ok, String(contentType)).toBe(false)
      if (!v.ok) expect(v.code).toBe('UNSUPPORTED_TYPE')
    }
  })

  it('rejects a type whose extension does not match the key', () => {
    const v = verifyPublicCopySource(MED /* .jpg */, { ...good, contentType: 'image/png' })
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.code).toBe('UNSUPPORTED_TYPE')
  })

  it('enforces the rendition size ceiling and a positive size', () => {
    const over = (n: number, key = MED) => verifyPublicCopySource(key, { ...good, contentLength: n })
    expect(over(maxBytesFor('event-photo-medium')).ok).toBe(true)
    const big = over(maxBytesFor('event-photo-medium') + 1)
    expect(big.ok).toBe(false); if (!big.ok) expect(big.code).toBe('FILE_TOO_LARGE')
    const bigThumb = verifyPublicCopySource(THUMB, { ...good, contentType: 'image/webp', contentLength: maxBytesFor('event-photo-thumbnail') + 1 })
    expect(bigThumb.ok).toBe(false)
    for (const n of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined, null]) {
      const v = verifyPublicCopySource(MED, { ...good, contentLength: n as number })
      expect(v.ok, String(n)).toBe(false)
    }
  })

  it('requires an ETag (the copy must be pinnable)', () => {
    for (const etag of [undefined, null, '', '  ']) {
      const v = verifyPublicCopySource(MED, { ...good, etag })
      expect(v.ok).toBe(false); if (!v.ok) expect(v.code).toBe('PROVIDER_ERROR')
    }
  })

  it('rejects non-allow-listed keys before looking at metadata', () => {
    const v = verifyPublicCopySource(ORIG, good)
    expect(v.ok).toBe(false); if (!v.ok) expect(v.code).toBe('FORBIDDEN')
  })
})

// ═══ Phase 1.1 · provider failure paths (env stubbed, network intercepted) ═════

describe('Phase 1.1 · CloudflareR2Provider failure paths', () => {
  beforeEach(() => { vi.restoreAllMocks() })
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.resetModules() })

  const withHead = (head: unknown): Respond => (name, input) =>
    name === 'HeadObjectCommand' ? head : defaultRespond(name, input)
  const failing = (cmd: string, err: Error): Respond => (name, input) => {
    if (name === cmd) throw err
    return defaultRespond(name, input)
  }

  // (a)
  it('(a) existsInPublic: false on 404; propagates 403 and a missing bucket', async () => {
    let p = await loadProvider({}, failing('HeadObjectCommand', awsError('NotFound', 404)))
    expect(await p.provider.existsInPublic(MED)).toBe(false)
    vi.restoreAllMocks()
    p = await loadProvider({}, failing('HeadObjectCommand', awsError('AccessDenied', 403)))
    expect(await codeOf(p.provider.existsInPublic(MED))).toBe('INVALID_CREDENTIALS')
    vi.restoreAllMocks()
    p = await loadProvider({}, failing('HeadObjectCommand', awsError('NoSuchBucket', 404)))
    expect(await codeOf(p.provider.existsInPublic(MED))).toBe('BUCKET_NOT_FOUND')
  })

  // (b)
  it('(b) deleteFromPublic: 404 is a successful deletion; a missing bucket is NOT', async () => {
    let p = await loadProvider({}, failing('DeleteObjectCommand', awsError('NoSuchKey', 404)))
    await expect(p.provider.deleteFromPublic(MED)).resolves.toBeUndefined()
    vi.restoreAllMocks()
    p = await loadProvider({}, failing('DeleteObjectCommand', awsError('NoSuchBucket', 404)))
    expect(await codeOf(p.provider.deleteFromPublic(MED))).toBe('BUCKET_NOT_FOUND')
  })

  // (c)
  it('(c) a source HEAD 404 / 403 prevents any copy', async () => {
    for (const [err, code] of [[awsError('NotFound', 404), 'NOT_FOUND'], [awsError('AccessDenied', 403), 'INVALID_CREDENTIALS']] as const) {
      vi.restoreAllMocks()
      const { provider, sent } = await loadProvider({}, failing('HeadObjectCommand', err))
      expect(await codeOf(provider.copyToPublic(MED))).toBe(code)
      expect(sent.map(s => s.name)).toEqual(['HeadObjectCommand'])
    }
  })

  // (d)
  it('(d) a missing, generic, disallowed or mismatched Content-Type never reaches the public bucket', async () => {
    for (const head of [
      { ContentLength: 10, ETag: VERIFIED_ETAG },                                        // missing type
      { ContentType: 'application/octet-stream', ContentLength: 10, ETag: VERIFIED_ETAG }, // generic
      { ContentType: 'text/html', ContentLength: 10, ETag: VERIFIED_ETAG },               // disallowed
      { ContentType: 'image/svg+xml', ContentLength: 10, ETag: VERIFIED_ETAG },           // disallowed
      { ContentType: 'image/png', ContentLength: 10, ETag: VERIFIED_ETAG },               // .jpg key, png bytes
      { ContentType: 'image/jpeg', ContentLength: 11 * 1024 * 1024, ETag: VERIFIED_ETAG }, // over 10 MB medium ceiling
      { ContentType: 'image/jpeg', ContentLength: 0, ETag: VERIFIED_ETAG },               // empty
      { ContentType: 'image/jpeg', ContentLength: 10 },                                   // no ETag
    ]) {
      vi.restoreAllMocks()
      const { provider, sent } = await loadProvider({}, withHead(head))
      const code = await codeOf(provider.copyToPublic(MED))
      expect(code, JSON.stringify(head)).not.toBeNull()
      expect(sent.map(s => s.name), JSON.stringify(head)).toEqual(['HeadObjectCommand'])
    }
  })

  // F4
  it('F4: the copy is conditional on the verified ETag; a changed source is CONFLICT, a deleted one NOT_FOUND', async () => {
    let p = await loadProvider({}, failing('CopyObjectCommand', awsError('PreconditionFailed', 412)))
    expect(await codeOf(p.provider.copyToPublic(MED))).toBe('CONFLICT')
    expect(p.sent[1].input.CopySourceIfMatch).toBe(VERIFIED_ETAG)
    vi.restoreAllMocks()
    p = await loadProvider({}, failing('CopyObjectCommand', awsError('NoSuchKey', 404)))
    expect(await codeOf(p.provider.copyToPublic(MED))).toBe('NOT_FOUND')
    expect(p.sent.filter(s => s.name === 'DeleteObjectCommand')).toHaveLength(0)
  })

  it('F4: a copy whose resulting ETag differs from the verified one is removed from the public bucket only', async () => {
    const { provider, sent } = await loadProvider({}, (name, input) =>
      name === 'CopyObjectCommand' ? { CopyObjectResult: { ETag: '"something-else"' } } : defaultRespond(name, input))
    expect(await codeOf(provider.copyToPublic(MED))).toBe('CONFLICT')
    const del = sent.find(s => s.name === 'DeleteObjectCommand')
    expect(del?.input).toMatchObject({ Bucket: 'registerdesk-public', Key: MED })
    expect(sent.some(s => s.name === 'DeleteObjectCommand' && s.input.Bucket === 'registerdesk-assets')).toBe(false)
  })

  // (e)
  it('(e) download, metadata, list, copy, move and signed upload never use the public bucket', async () => {
    const { provider, sent } = await loadProvider({})
    await provider.download(ORIG)
    await provider.getMetadata(CERT)
    await provider.list({ prefix: `events/${SLUG}/photos/medium/` })
    await provider.copy(MED, `events/${SLUG}/photos/medium/1f8fad5b-d9cb-469f-a165-70867728950e.jpg`)
    await provider.move(THUMB, `events/${SLUG}/photos/thumbnail/2f8fad5b-d9cb-469f-a165-70867728950e.webp`)
    expect(sent.length).toBeGreaterThanOrEqual(6)
    for (const s of sent) {
      expect(s.input.Bucket, s.name).toBe('registerdesk-assets')
      if (s.input.CopySource) expect(String(s.input.CopySource).startsWith('registerdesk-assets/')).toBe(true)
    }
    const put = await provider.generateSignedUrl({ path: MED, operation: 'write', mimeType: 'image/jpeg', expiresIn: 300 })
    expect(put).toContain('registerdesk-assets')
    expect(put).not.toContain('registerdesk-public')
    expect(put).not.toContain('media.registerdesk.example')
  })

  it('a missing PRIVATE bucket is no longer mistaken for a missing object', async () => {
    const { provider } = await loadProvider({}, failing('DeleteObjectCommand', awsError('NoSuchBucket', 404)))
    expect(await codeOf(provider.delete(CERT))).toBe('BUCKET_NOT_FOUND')
  })
})

// ═══ Phase 1.1 · F7 — diagnostics ═════════════════════════════════════════════

describe('F7 · storage diagnostics', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.resetModules() })

  it('distinguishes missing credentials, environment mismatch, missing public config and invalid topology', async () => {
    let { config } = await loadProvider({ R2_SECRET_ACCESS_KEY: '', R2_PUBLIC_BUCKET: '' })
    let d = config.storageDiagnostics()
    expect(d.private.state).toBe('missing_credentials')
    expect(d.private.missing).toEqual(['R2_SECRET_ACCESS_KEY'])
    expect(d.public.state).toBe('not_configured')

    ;({ config } = await loadProvider({ VERCEL_ENV: 'preview', R2_BUCKET_ENV: 'production' }))
    d = config.storageDiagnostics()
    expect(d.private.state).toBe('env_mismatch')
    expect(d.private.missing).toEqual([])          // a mismatch is never reported as "missing"
    expect(config.missingR2Vars()).toEqual([])
    expect(config.isR2Configured()).toBe(false)

    ;({ config } = await loadProvider({ R2_PUBLIC_BUCKET: 'registerdesk-assets' }))
    expect(config.storageDiagnostics().public.state).toBe('invalid_topology')

    ;({ config } = await loadProvider({}))
    d = config.storageDiagnostics()
    expect(d.private.state).toBe('ok')
    expect(d.public.state).toBe('ready')
    expect(config.r2ConfigStatus()).toEqual({ state: 'ok', missing: [], reason: '' })
  })

  it('never contains credentials or the account id', async () => {
    for (const env of [{}, { R2_PUBLIC_BUCKET: 'registerdesk-assets' }, { VERCEL_ENV: 'preview', R2_BUCKET_ENV: 'production' }]) {
      const { config } = await loadProvider(env)
      const text = JSON.stringify([config.storageDiagnostics(), config.r2ConfigStatus()])
      for (const secret of ['test-secret-not-real', 'AKIATESTTESTTEST', 'acct0123456789']) expect(text).not.toContain(secret)
    }
  })

  it('the environment-mismatch refusal names the mismatch, not a credential', async () => {
    const { provider } = await loadProvider({ VERCEL_ENV: 'preview', R2_BUCKET_ENV: 'production' })
    let message = ''
    try { await provider.exists(CERT) } catch (e) { message = (e as Error).message }
    expect(message).toMatch(/environment mismatch/)
    expect(message).not.toContain('test-secret-not-real')
  })
})
