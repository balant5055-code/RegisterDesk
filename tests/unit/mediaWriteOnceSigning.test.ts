// P2.2A · Media Studio write-once upload URLs — what the INSTALLED SDK actually signs.
//
// The REAL CloudflareR2Provider signs here, with dummy credentials and an `.invalid` endpoint (its
// config is the only thing mocked; no network is reachable). Each URL is then checked by an
// INDEPENDENT SigV4 verifier (features/media-studio/tests/helpers/signedPutStore.ts, node:crypto
// only — no SDK code), so "the header is signed" means "changing its value breaks the signature",
// not "the option name appeared somewhere". Nothing here says anything about Cloudflare R2's own
// enforcement — that needs a real bucket.

import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

vi.mock('@/features/platform-storage/providers/cloudflare-r2/config', async orig => {
  const { DUMMY_R2_CONFIG } = await import('@/features/media-studio/tests/helpers/signedPutStore')
  return { ...(await orig<typeof import('@/features/platform-storage/providers/cloudflare-r2/config')>()), requireR2Config: () => DUMMY_R2_CONFIG }
})

import { CloudflareR2Provider } from '@/features/platform-storage/providers/cloudflare-r2/CloudflareR2Provider'
import { StorageService } from '@/features/platform-storage/services/StorageService'
import { FakeStorageProvider } from '@/features/platform-storage/tests/fakeProvider'
import { StorageError } from '@/features/platform-storage/types/errors'
import { DUMMY_SECRET, SignedPutStore, browserFetch, verifyPresignedRequest } from '@/features/media-studio/tests/helpers/signedPutStore'
import { putRendition, renditionPutHeaders, STORAGE_SIGNATURE_REJECTED, STORAGE_WRITE_CONFLICT, UPLOAD_BODY_SIZE_MISMATCH } from '@/features/media-studio/utils/renditionPut'
import { putToSignedUrl } from '@/features/media-studio/utils/browserImage'
import { UploadRequestError, classifyUploadError } from '@/features/media-studio/utils/uploadErrors'
import { mediaUploadWriteOnceEnabled } from '@/features/media-studio/services/uploadService'

const provider = new CloudflareR2Provider()
const KEY = 'events/write-once-test/photos/original/abc123.jpg'
const LEN = 12_345
const signWriteOnce = (key = KEY, len = LEN, mimeType = 'image/jpeg') =>
  provider.generateSignedUrl({ path: key, operation: 'write', mimeType, expiresIn: 900, writeOnce: { contentLength: len } })
const signedHeadersOf = (url: string) => new URL(url).searchParams.get('X-Amz-SignedHeaders')
const verify = (url: string, headers: Record<string, string>, method = 'PUT') => verifyPresignedRequest({ method, url, headers, secret: DUMMY_SECRET })
const EXACT = { 'content-type': 'image/jpeg', 'content-length': String(LEN), 'if-none-match': '*' }

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

// ─── 0 · the verifier itself is not vacuous ──────────────────────────────────
describe('independent SigV4 verifier', () => {
  it('accepts an untouched SDK-signed URL and rejects a forged signature, an altered query or path, and an expired URL', async () => {
    const url = await signWriteOnce()
    expect(verify(url, EXACT)).toMatchObject({ ok: true })
    const forged = new URL(url); forged.searchParams.set('X-Amz-Signature', '0'.repeat(64))
    expect(verify(forged.toString(), EXACT)).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' })
    const longer = new URL(url); longer.searchParams.set('X-Amz-Expires', '604800')
    expect(verify(longer.toString(), EXACT)).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' })
    expect(verify(url.replace('abc123.jpg', 'abc124.jpg'), EXACT)).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' })
    expect(verify(url, EXACT, 'GET')).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' })
    expect(verifyPresignedRequest({ method: 'PUT', url, headers: EXACT, secret: DUMMY_SECRET, now: new Date(Date.now() + 901_000) })).toEqual({ ok: false, reason: 'EXPIRED' })
    expect(verifyPresignedRequest({ method: 'PUT', url, headers: EXACT, secret: 'another-secret' })).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' })
  })
})

// ─── 1 · what a write-once URL binds ─────────────────────────────────────────
describe('Media Studio write-once signing (real provider, installed SDK)', () => {
  it('signs content-length, content-type, host and if-none-match as HEADERS (not query parameters)', async () => {
    const url = new URL(await signWriteOnce())
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host;if-none-match')
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900')                      // lifetime unchanged
    for (const k of url.searchParams.keys()) expect(k.toLowerCase()).not.toMatch(/if-none-match|content-length|content-type/)
  })
  it('the signature binds each VALUE: only the exact length, type and condition verify', async () => {
    const url = await signWriteOnce()
    expect(verify(url, EXACT)).toEqual({ ok: true, signedHeaders: ['content-length', 'content-type', 'host', 'if-none-match'] })
    for (const [name, value] of [
      ['content-length', String(LEN + 1)], ['content-length', String(LEN - 1)], ['content-length', '0'],
      ['content-type', 'image/png'], ['content-type', 'text/html'],
      ['if-none-match', '"some-etag"'], ['if-none-match', '**'],
    ]) {
      expect(verify(url, { ...EXACT, [name]: value }), `${name}: ${value}`).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' })
    }
    for (const missing of ['content-length', 'content-type', 'if-none-match']) {
      const h: Record<string, string> = { ...EXACT }; delete h[missing]
      expect(verify(url, h), `without ${missing}`).toEqual({ ok: false, reason: 'MISSING_SIGNED_HEADER' })
    }
  })
  it('each URL binds its own length and key', async () => {
    const a = await signWriteOnce(KEY, 100), b = await signWriteOnce(KEY.replace('abc123', 'def456'), 200)
    expect(verify(a, { ...EXACT, 'content-length': '100' })).toMatchObject({ ok: true })
    expect(verify(b, { ...EXACT, 'content-length': '200' })).toMatchObject({ ok: true })
    expect(verify(a, { ...EXACT, 'content-length': '200' })).toMatchObject({ ok: false })
  })
  it('refuses to sign a write-once URL without a real length or content type, or for a read', async () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(provider.generateSignedUrl({ path: KEY, operation: 'write', mimeType: 'image/jpeg', writeOnce: { contentLength: bad } })).rejects.toBeInstanceOf(StorageError)
    }
    await expect(provider.generateSignedUrl({ path: KEY, operation: 'write', writeOnce: { contentLength: 10 } })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(provider.generateSignedUrl({ path: KEY, operation: 'read', writeOnce: { contentLength: 10 } })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})

// ─── 2 · everything else is signed exactly as before ─────────────────────────
describe('other signed URLs are unchanged', () => {
  it('a plain write URL (branding, certificates, documents) still signs only content-type + host', async () => {
    const url = await provider.generateSignedUrl({ path: KEY, operation: 'write', mimeType: 'image/png', expiresIn: 900 })
    expect(signedHeadersOf(url)).toBe('content-type;host')
    // …so, as before, it accepts any length and no condition (the documented P2.1 gap for those flows)
    expect(verify(url, { 'content-type': 'image/png', 'content-length': '999999' })).toMatchObject({ ok: true })
    expect(verify(url, { 'content-type': 'image/jpeg' })).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' })
  })
  it('a read URL still signs only host', async () => {
    expect(signedHeadersOf(await provider.generateSignedUrl({ path: KEY, operation: 'read', expiresIn: 300 }))).toBe('host')
  })
  it('StorageService forwards writeOnce ONLY when asked — every existing call reaches the provider byte-identical', async () => {
    const fake = new FakeStorageProvider()
    const svc = new StorageService(fake)
    await svc.generateSignedUrl({ path: KEY, operation: 'write', mimeType: 'image/png', expiresIn: 900 })
    await svc.generateSignedUrl({ path: KEY, operation: 'read' })
    await svc.generateSignedUrl({ path: KEY, operation: 'write', mimeType: 'image/jpeg', expiresIn: 900, writeOnce: { contentLength: 7 } })
    expect(fake.signed[0]).toEqual({ path: KEY, operation: 'write', expiresIn: 900, mimeType: 'image/png', responseContentDisposition: undefined })
    expect('writeOnce' in fake.signed[0]).toBe(false)
    expect('writeOnce' in fake.signed[1]).toBe(false)
    expect(fake.signed[2]).toMatchObject({ writeOnce: { contentLength: 7 } })
  })
  it('only the Media Studio rendition service asks for writeOnce (inventory: a new caller is noticed)', () => {
    const ROOT = process.cwd()
    const hits: string[] = []
    const walk = (dir: string) => { for (const n of fs.readdirSync(dir)) {
      const p = path.join(dir, n)
      if (fs.statSync(p).isDirectory()) { if (!['node_modules', 'tests'].includes(n) && !n.startsWith('.next')) walk(p) }
      else if (/\.(ts|tsx)$/.test(n) && /writeOnce:\s*\{\s*contentLength/.test(fs.readFileSync(p, 'utf8'))) hits.push(path.relative(ROOT, p).replace(/\\/g, '/'))
    } }
    for (const d of ['app', 'features', 'lib', 'components']) walk(path.join(ROOT, d))
    expect(hits.sort()).toEqual(['features/media-studio/services/uploadService.ts'])
  })
})

// ─── 3 · the switch ──────────────────────────────────────────────────────────
describe('MEDIA_UPLOAD_WRITE_ONCE', () => {
  it('is OFF unless exactly "on"', () => {
    expect(mediaUploadWriteOnceEnabled({})).toBe(false)
    for (const v of ['', 'off', 'true', '1', 'yes', 'enabled', 'onn']) expect(mediaUploadWriteOnceEnabled({ MEDIA_UPLOAD_WRITE_ONCE: v }), v).toBe(false)
    for (const v of ['on', 'ON', ' on ']) expect(mediaUploadWriteOnceEnabled({ MEDIA_UPLOAD_WRITE_ONCE: v }), v).toBe(true)
  })
})

// ─── 4 · the browser PUT against the intended contract ───────────────────────
const blob = (n: number, fill = 7) => new Blob([new Uint8Array(n).fill(fill)], { type: 'image/jpeg' })

describe('Media Studio browser PUT (putRendition) against the write-once contract', () => {
  it('sends exactly Content-Type + If-None-Match: * for a write-once URL; never a script Content-Length', () => {
    expect(renditionPutHeaders({ mimeType: 'image/jpeg', writeOnce: true })).toEqual({ 'Content-Type': 'image/jpeg', 'If-None-Match': '*' })
    expect(renditionPutHeaders({ mimeType: 'image/jpeg' })).toEqual({ 'Content-Type': 'image/jpeg' })
    expect(renditionPutHeaders({ mimeType: 'image/jpeg', writeOnce: false })).toEqual({ 'Content-Type': 'image/jpeg' })
  })

  it('first PUT succeeds; a second PUT to the SAME URL is 412 → write_conflict (retryable, NOT an invalid file); the stored object is unchanged', async () => {
    const store = new SignedPutStore()
    const sent: Array<{ url: string; headers: Record<string, string> }> = []
    vi.stubGlobal('fetch', browserFetch(store, sent))
    const url = await signWriteOnce(KEY, 64)
    await putRendition({ uploadUrl: url, mimeType: 'image/jpeg', writeOnce: true }, blob(64, 1), 64)
    expect(store.objects.get(KEY)?.bytes[0]).toBe(1)
    expect(sent[0].headers).toEqual({ 'content-type': 'image/jpeg', 'if-none-match': '*' })

    const err = await putRendition({ uploadUrl: url, mimeType: 'image/jpeg', writeOnce: true }, blob(64, 2), 64).catch(e => e)
    expect(err).toBeInstanceOf(UploadRequestError)
    expect(err).toMatchObject({ status: 412, code: STORAGE_WRITE_CONFLICT })
    expect(String(err.message)).not.toContain('http')                                 // the URL never leaks into an error
    const failure = classifyUploadError(err)
    expect(failure).toMatchObject({ kind: 'write_conflict', retryable: true })
    expect(failure.kind).not.toBe('file_rejected')
    expect(store.objects.get(KEY)?.bytes[0]).toBe(1)                                   // not overwritten
  })

  it('an overwrite attempt by a raw client is refused whichever way it is made', async () => {
    const store = new SignedPutStore()
    const url = await signWriteOnce(KEY, 64)
    const body = new Uint8Array(64).fill(1)
    expect(store.put(url, { 'content-type': 'image/jpeg', 'if-none-match': '*', 'content-length': '64' }, body).status).toBe(200)
    expect(store.put(url, { 'content-type': 'image/jpeg', 'if-none-match': '*', 'content-length': '64' }, new Uint8Array(64).fill(9)).status).toBe(412)
    expect(store.put(url, { 'content-type': 'image/jpeg', 'content-length': '64' }, body)).toMatchObject({ status: 403, reason: 'MISSING_SIGNED_HEADER' })   // condition dropped
    expect(store.put(url, { 'content-type': 'image/jpeg', 'if-none-match': '*', 'content-length': '5000000' }, new Uint8Array(5_000_000)).status).toBe(403)  // bigger body
    expect(store.put(url, { 'content-type': 'text/html', 'if-none-match': '*', 'content-length': '64' }, body).status).toBe(403)
    expect(store.put(url, { 'if-none-match': '*', 'content-length': '64' }, body).status).toBe(403)                                                          // type dropped
    expect(store.objects.get(KEY)?.bytes[0]).toBe(1)
  })

  it('a body of the wrong length fails at the store (403, signature) → signature_rejected, retryable', async () => {
    const store = new SignedPutStore()
    vi.stubGlobal('fetch', browserFetch(store))
    const url = await signWriteOnce(KEY, 64)
    const err = await putRendition({ uploadUrl: url, mimeType: 'image/jpeg', writeOnce: true }, blob(65), 65).catch(e => e)
    expect(err).toMatchObject({ status: 403, code: STORAGE_SIGNATURE_REJECTED })
    expect(classifyUploadError(err)).toMatchObject({ kind: 'signature_rejected', retryable: true })
    expect(store.objects.has(KEY)).toBe(false)
  })

  it('a body that does not match the declared size is caught before anything is sent', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const err = await putRendition({ uploadUrl: await signWriteOnce(KEY, 64), mimeType: 'image/jpeg', writeOnce: true }, blob(65), 64).catch(e => e)
    expect(err).toMatchObject({ code: UPLOAD_BODY_SIZE_MISMATCH })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(classifyUploadError(err)).toMatchObject({ retryable: true })
  })

  it('different keys are independent: a failed key does not affect a new one', async () => {
    const store = new SignedPutStore()
    vi.stubGlobal('fetch', browserFetch(store))
    const first = await signWriteOnce(KEY, 64)
    await putRendition({ uploadUrl: first, mimeType: 'image/jpeg', writeOnce: true }, blob(64), 64)
    await expect(putRendition({ uploadUrl: first, mimeType: 'image/jpeg', writeOnce: true }, blob(64), 64)).rejects.toMatchObject({ code: STORAGE_WRITE_CONFLICT })
    const freshKey = KEY.replace('abc123', 'retry999')
    await putRendition({ uploadUrl: await signWriteOnce(freshKey, 64), mimeType: 'image/jpeg', writeOnce: true }, blob(64, 3), 64)
    expect(store.objects.get(freshKey)?.bytes[0]).toBe(3)
  })

  it('network failures and timeouts stay retryable (the queue then prepares a NEW reservation)', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch') })
    const net = await putRendition({ uploadUrl: await signWriteOnce(), mimeType: 'image/jpeg', writeOnce: true }, blob(LEN), LEN).catch(e => e)
    expect(classifyUploadError(net)).toMatchObject({ kind: 'network', retryable: true })

    vi.useFakeTimers()
    vi.stubGlobal('fetch', (_u: string, init: RequestInit) => new Promise((_r, reject) => {
      init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    }))
    const pending = putRendition({ uploadUrl: 'https://x.invalid/k', mimeType: 'image/jpeg', writeOnce: true }, blob(4), 4).catch(e => e)
    await vi.advanceTimersByTimeAsync(120_001)
    expect(classifyUploadError(await pending)).toMatchObject({ kind: 'timeout', retryable: true })
  })

  it('other statuses keep their previous classification (5xx provider, 429 rate limit)', async () => {
    for (const [status, kind] of [[503, 'provider'], [429, 'provider'], [500, 'provider']] as const) {
      vi.stubGlobal('fetch', async () => new Response(null, { status }))
      const e = await putRendition({ uploadUrl: 'https://x.invalid/k', mimeType: 'image/jpeg' }, blob(4), 4).catch(x => x)
      expect(classifyUploadError(e).kind, String(status)).toBe(kind)
    }
  })

  it('the SHARED putToSignedUrl (branding, certificate templates) is unchanged: Content-Type only, prose errors', async () => {
    const sent: Array<{ url: string; headers: Record<string, string> }> = []
    const store = new SignedPutStore()
    vi.stubGlobal('fetch', browserFetch(store, sent))
    const url = await provider.generateSignedUrl({ path: 'events/x/branding/logo.png', operation: 'write', mimeType: 'image/png', expiresIn: 900 })
    await putToSignedUrl(url, new Blob([new Uint8Array(10)]), 'image/png')
    expect(sent[0].headers).toEqual({ 'content-type': 'image/png' })
    vi.stubGlobal('fetch', async () => new Response(null, { status: 403 }))
    await expect(putToSignedUrl(url, new Blob([new Uint8Array(10)]), 'image/png')).rejects.toThrow('Upload failed (403). Please retry.')
  })
})
