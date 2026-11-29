// P2.3 WP-7 (W7-i) — the R2 S3-compatible HTTPS transport (r2S3Client.ts), OFFLINE. Proven here:
//   • the production endpoint: exactly https://<accountId>.r2.cloudflarestorage.com (path-style, port 443); invalid
//     accounts, buckets, environments, jurisdiction / virtual-hosted / r2.dev / custom-domain / IP / user-info /
//     trailing-dot / other-port forms refused;
//   • SigV4 on that host: region auto, service s3, the session token signed as x-amz-security-token, exactly four signed
//     headers, canonical host and path — recomputed independently by the stand-in (which verifies like Cloudflare);
//     a FRESH signature on every retry;
//   • ListObjectsV2 sends encoding-type=url; Key and Prefix are decoded strictly; malformed or ambiguous encodings fail
//     closed (INVALID_RESPONSE → the listing is incomplete → no B, no HEAD); parser limits preserved;
//   • every 3xx is REDIRECT_REFUSED (never followed, never retried); 429/5xx and network failures retried within the
//     WP-8 bounds; a TLS failure maps to UNAVAILABLE without its message;
//   • A/B/C boundaries hold over the transport; the production branch stays locked (both locks), with no injected fetch
//     and no guard → no fetch; credential material never appears in any rendering.
// No socket, no DNS, no Cloudflare: the only transport is the injected stand-in.

import { describe, expect, it } from 'vitest'
import { inspect } from 'node:util'
import { InventoryTripwireError, productionR2Fetch } from '@/features/media-studio/inventory/inventoryGuards'
import { ProductionNotActivatedError, PRODUCTION_ACTIVATION } from '@/features/media-studio/inventory/productionActivation'
import { AdapterNotApprovedError } from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import {
  EMPTY_PAYLOAD_SHA256, R2RequestError, amzDateOf, buildR2SignedRequest, createR2S3MetadataSource, decodeS3UrlEncoded, loopbackR2Endpoint, parseListObjectsV2,
  resolveR2ProductionEndpoint, rfc3986, signV4, validateR2ProductionEndpoint,
} from '@/features/media-studio/inventory/extraction/production/r2S3Client'
import { R2SessionRefusal, establishR2Session, r2SessionTargetMismatch, type R2Session } from '@/features/media-studio/inventory/extraction/production/r2Session'
import { checkR2ProductionHost, expectedPrivateObjectKeys } from '@/features/media-studio/inventory/extraction/production/r2AccessPolicy'
import { extractR2Metadata, type R2MetadataSource } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { signArtifact } from '@/features/media-studio/inventory/integrity'
import type { SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import type { FakeR2Object } from '@/features/media-studio/inventory/extraction/fakeSources'
import { R2_EMPTY_PAYLOAD_SHA256, R2_REQUEST_HEADER_NAMES, type R2NetworkTarget } from '@/features/media-studio/inventory/r2NetworkPolicy'
import { mainWorld } from './helpers/extractionWorld'
import { TEST_INTEGRITY_KEY } from './helpers/integrityTestKey'
import {
  ACCOUNT, HOST, PRIVATE_BUCKET, PUBLIC_BUCKET, T0, bundle1, bundle2, createS3Double, firestoreComplete, leakedSecret, listXml, s3UrlEncode, type S3DoubleOpts,
} from './helpers/r2CredentialWorld'
import { loopbackSigner, testDoubleSession, type MintedBundle } from './helpers/r2TestDouble'

/* eslint-disable @typescript-eslint/no-explicit-any */
const NETWORK: R2NetworkTarget = Object.freeze({ environment: 'rehearsal', accountId: ACCOUNT, privateBucket: PRIVATE_BUCKET, publicBucket: PUBLIC_BUCKET })
const PROD_TARGET = { kind: 'production' as const, ...NETWORK }
/** An approved-format photo key that is in NEITHER credential's exact object paths. */
const NOT_MINE = 'events/race-a-Ab12/photos/medium/99999999-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
const noLeak = (...xs: unknown[]) => { for (const x of xs) { const t = typeof x === 'string' ? x : `${inspect(x, { depth: 8 })}\n${JSON.stringify(x) ?? ''}`; expect(leakedSecret(t)).toBeNull() } }

async function world(o: { fault?: S3DoubleOpts['fault']; extraPublic?: FakeR2Object[]; fetchWrap?: (f: typeof fetch) => typeof fetch } = {}) {
  const w = mainWorld()
  const d = await firestoreComplete(w)
  const clock = { t: T0 + 1000 }
  const minted: MintedBundle[] = [bundle1(d)]                                    // F-2: the test's OWN fixture credentials
  const session = testDoubleSession({ blob: (minted[0] as ReturnType<typeof bundle1>).text, environment: 'rehearsal', dataset: d, nowMs: clock.t, expected: NETWORK })
  const sign = loopbackSigner(minted)
  const model = { ...w.r2, public: [...w.r2.public, ...(o.extraPublic ?? [])] }
  const double = createS3Double(model, { fault: o.fault })
  const fetchImpl = o.fetchWrap ? o.fetchWrap(double.fetchImpl) : double.fetchImpl
  const client = createR2S3MetadataSource({ target: { kind: 'loopback-double', hostPort: '127.0.0.1:9', sign }, session, timeoutMs: 5000, fetchImpl, now: () => clock.t })
  return { d, session, double, client, clock, model, keys: expectedPrivateObjectKeys(d), minted, sign }
}
const extract = (s: { d: SanitizedDataset; client: R2MetadataSource; session: R2Session; clock: { t: number }; minted: MintedBundle[] }) => extractR2Metadata({
  source: s.client, dataset: signArtifact('dataset', s.d, TEST_INTEGRITY_KEY), integrityKey: TEST_INTEGRITY_KEY, now: () => s.clock.t,
  retry: { sleep: async () => undefined }, wholePublicBucketListing: true,
  headPhase: async approved => { if (approved.length) { const b2 = bundle2(approved); s.minted.push(b2); s.session.installPublicHead({ blob: b2.text, approvedKeys: approved, nowMs: s.clock.t }) } return s.client },
})

// ═══ 1. the production endpoint ═══════════════════════════════════════════════
describe('W7-i · the production endpoint: https://<accountId>.r2.cloudflarestorage.com, path-style, port 443', () => {
  it('a valid target validates to exactly the account endpoint (default jurisdiction, the host the token audience names)', () => {
    const e = validateR2ProductionEndpoint(PROD_TARGET)
    expect(e).toEqual({ origin: `https://${ACCOUNT}.r2.cloudflarestorage.com`, host: `${ACCOUNT}.r2.cloudflarestorage.com` })
    expect(e.host).toBe(HOST)
    expect(Object.isFrozen(e)).toBe(true)
    expect(validateR2ProductionEndpoint({ kind: 'production', environment: 'production', accountId: ACCOUNT, privateBucket: 'registerdesk-assets', publicBucket: 'registerdesk-public' }).origin).toBe(`https://${HOST}`)
  })
  it('M-2: while production is not activated, a production endpoint (the signing capability) is refused — even for a valid target', () => {
    expect(PRODUCTION_ACTIVATION).toEqual({ approved: false, approvalRef: null })
    expect(() => resolveR2ProductionEndpoint(PROD_TARGET)).toThrow(ProductionNotActivatedError)
    expect(() => resolveR2ProductionEndpoint(PROD_TARGET)).toThrow(AdapterNotApprovedError)
  })
  it.each([
    ['a short account id', { ...PROD_TARGET, accountId: 'abc123' }],
    ['an uppercase account id', { ...PROD_TARGET, accountId: ACCOUNT.toUpperCase() }],
    ['a non-hex account id', { ...PROD_TARGET, accountId: 'g'.repeat(32) }],
    ['an account given as a host', { ...PROD_TARGET, accountId: `${ACCOUNT}.r2.cloudflarestorage.com` }],
    ['a jurisdiction-suffixed account', { ...PROD_TARGET, accountId: `${ACCOUNT}.eu` }],
    ['an account with a port', { ...PROD_TARGET, accountId: `${ACCOUNT}:443` }],
    ['production on other buckets', { ...PROD_TARGET, environment: 'production' }],
    ['a rehearsal on a production bucket', { ...PROD_TARGET, publicBucket: 'registerdesk-public' }],
    ['the same bucket twice', { ...PROD_TARGET, publicBucket: PRIVATE_BUCKET }],
    ['an invalid bucket name', { ...PROD_TARGET, privateBucket: 'Bad_Bucket' }],
    ['an extra field (an endpoint override)', { ...PROD_TARGET, endpoint: 'https://example.com' }],
    ['a missing bucket', { kind: 'production', environment: 'rehearsal', accountId: ACCOUNT, privateBucket: PRIVATE_BUCKET }],
    ['an unknown environment', { ...PROD_TARGET, environment: 'staging' }],
    ['the loopback double', { kind: 'loopback-double', hostPort: '127.0.0.1:9' }],
    ['nothing', null],
  ])('refuses %s (validation: tripwire; resolution: the activation lock first)', (_l, t) => {
    expect(() => validateR2ProductionEndpoint(t)).toThrow(InventoryTripwireError)
    expect(() => resolveR2ProductionEndpoint(t)).toThrow(ProductionNotActivatedError)
  })
  it('the host rule refuses every other form (jurisdiction, virtual-hosted, r2.dev, custom domain, IP, user-info, trailing dot, ports, http)', () => {
    expect(checkR2ProductionHost(`https://${HOST}/b/k`, ACCOUNT)).toBeNull()
    for (const u of [
      `https://${ACCOUNT}.eu.r2.cloudflarestorage.com/b`, `https://${ACCOUNT}.fedramp.r2.cloudflarestorage.com/b`, `https://${PUBLIC_BUCKET}.${HOST}/k`,
      'https://pub-0123.r2.dev/k', 'https://media.example.com/k', 'https://104.18.0.1/b', `https://user@${HOST}/b`, `https://${HOST}./b`,
      `https://${HOST}:8443/b`, `https://${HOST}:80/b`, `http://${HOST}/b`, `https://${HOST.toUpperCase()}/b`, `https://${'f'.repeat(32)}.r2.cloudflarestorage.com/b`,
      `https://${HOST}.evil.test/b`,
    ]) expect(checkR2ProductionHost(u, ACCOUNT), u).not.toBeNull()
  })
})

// ═══ 1b. B-1 — the factory reads the target ONCE ══════════════════════════════
describe('W7-i hardening (B-1) · a target whose kind changes between reads can never pass the production locks', () => {
  /** A target whose `kind` getter answers `seq[i]` on its i-th read (the last value repeats); counts the reads. */
  const shifting = (seq: string[], extra: Record<string, unknown> = {}) => {
    const t: any = { ...NETWORK, ...extra, reads: 0 }
    Object.defineProperty(t, 'kind', { enumerable: true, get() { const v = seq[Math.min(t.reads, seq.length - 1)]; t.reads++; return v } })
    return t
  }
  it('loopback first, production afterwards (the audited bypass): treated as the loopback double — never production; kind read ONCE', async () => {
    const s = await world()
    let calls = 0
    const fetchImpl = (async () => { calls++; return new Response(null) }) as typeof fetch
    // the EXACT audited sequence (loopback for both lock reads, production afterwards) and the shorter one
    for (const seq of [['loopback-double', 'loopback-double', 'production'], ['loopback-double', 'production']]) {
      const t = shifting(seq, { sign: s.sign })                                    // F-2: the loopback double brings its signer
      expect(() => createR2S3MetadataSource({ target: t, session: s.session, timeoutMs: 5000, fetchImpl }), seq.join()).toThrow(/loopback host:port/)
      expect(t.reads, seq.join()).toBe(1)
    }
    // with a loopback host:port it IS just the loopback double: its requests go to the injected stand-in, never to R2
    const t2 = shifting(['loopback-double', 'production'], { hostPort: '127.0.0.1:9', sign: s.sign })
    const c = createR2S3MetadataSource({ target: t2, session: s.session, timeoutMs: 5000, fetchImpl: s.double.fetchImpl, now: () => s.clock.t })
    expect(t2.reads).toBe(1)
    await c.list('public', '', null, 5)
    expect(s.double.requests.every(r => r.method === 'GET')).toBe(true)
    expect(calls).toBe(0)
  })
  it('production first, loopback afterwards: lock 2 refuses, then lock 1 (each construction reads kind once)', async () => {
    const s = await world()
    for (const seq of [['production', 'loopback-double'], ['production', 'loopback-double', 'production'], ['production']]) {
      const t = shifting(seq, { hostPort: '127.0.0.1:9' })
      expect(() => createR2S3MetadataSource({ target: t, session: s.session, timeoutMs: 5000, fetchImpl: s.double.fetchImpl }), seq.join()).toThrow(ProductionNotActivatedError)
      expect(t.reads, seq.join()).toBe(1)
    }
    expect(s.double.requests).toEqual([])
  })
  it('a Proxy whose every read alternates cannot pass either: a refused production target or a plain loopback double', async () => {
    const s = await world()
    for (const startProduction of [true, false]) {
      let n = 0
      const p = new Proxy({ ...NETWORK, hostPort: '127.0.0.1:9', sign: s.sign, kind: 'x' }, {
        get(target, key, recv) { if (key === 'kind') return (n++ % 2 === 0) === startProduction ? 'production' : 'loopback-double'; return Reflect.get(target, key, recv) },
      })
      const mk = () => createR2S3MetadataSource({ target: p as any, session: s.session, timeoutMs: 5000, fetchImpl: s.double.fetchImpl, now: () => s.clock.t })
      if (startProduction) expect(mk).toThrow(ProductionNotActivatedError)
      else {
        const c = mk()
        await c.list('public', '', null, 5)
      }
    }
    expect(s.double.requests.every(r => r.credential === 'list')).toBe(true)
  })
  it('both production locks stay effective for a plain production target, with or without an injected fetch', async () => {
    const s = await world()
    for (const o of [{ fetchImpl: s.double.fetchImpl }, {}]) {
      const mk = () => createR2S3MetadataSource({ target: PROD_TARGET, session: s.session, timeoutMs: 5000, ...o })
      expect(mk).toThrow(ProductionNotActivatedError)
      expect(mk).toThrow(AdapterNotApprovedError)
    }
    expect(s.double.requests).toEqual([])
  })
})

// ═══ 2. SigV4 on the production host ══════════════════════════════════════════
describe('W7-i · SigV4 for R2: region auto, service s3, the session token signed, canonical host and path', () => {
  /** The production-host request exactly as buildR2SignedRequest forms it (the SAME signV4 call), without its production capability. */
  const signFor = (host: string, method: 'HEAD' | 'GET', path: string, query: Array<[string, string]>, cred: any, nowMs: number) => {
    const signed = signV4({ method, host, path, query, headers: { 'x-amz-content-sha256': EMPTY_PAYLOAD_SHA256 }, payloadHash: EMPTY_PAYLOAD_SHA256, region: 'auto', service: 's3', accessKeyId: cred.accessKeyId, secretAccessKey: cred.secretAccessKey, sessionToken: cred.sessionToken, amzDate: amzDateOf(nowMs) })
    const { host: _h, ...headers } = signed.headers
    void _h
    const search = query.length ? `?${query.map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).join('&')}` : ''
    return { url: `https://${host}${path}${search}`, headers, canonicalRequest: signed.canonicalRequest }
  }
  it('a private HEAD on the production host: path-style URL, exactly the four allow-listed headers; the stand-in verifies it', async () => {
    const s = await world()
    const cred = bundle1(s.d).blob.credentials.privateHead                        // M-2 (D3): the test's OWN minted credential — the session never hands out secrets
    const req = signFor(HOST, 'HEAD', `/${PRIVATE_BUCKET}/${s.keys[0]}`, [], cred, s.clock.t)
    expect(req.url).toBe(`https://${HOST}/${PRIVATE_BUCKET}/${s.keys[0]}`)
    expect(Object.keys(req.headers).sort()).toEqual([...R2_REQUEST_HEADER_NAMES])
    expect(req.headers['x-amz-security-token']).toBe(cred.sessionToken)
    expect(req.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=[A-Za-z0-9]+\/20261124\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/)
    expect(req.canonicalRequest.split('\n').slice(0, 4)).toEqual(['HEAD', `/${PRIVATE_BUCKET}/${s.keys[0]}`, '', `host:${HOST}`])
    const res = await s.double.fetchImpl(req.url, { method: 'HEAD', headers: req.headers, redirect: 'manual' })
    expect(res.status).toBe(200)
    expect(s.double.signatureFailures).toEqual([])
    expect(s.double.requests.at(-1)).toMatchObject({ credential: 'privateHead', bucket: PRIVATE_BUCKET, key: s.keys[0] })
  })
  it('a listing on the production host: encoding-type=url signed with the other parameters; another host fails the signature', async () => {
    const s = await world()
    const req = signFor(HOST, 'GET', `/${PUBLIC_BUCKET}`, [['list-type', '2'], ['encoding-type', 'url'], ['prefix', ''], ['max-keys', '1000']], bundle1(s.d).blob.credentials.list, s.clock.t)
    expect(req.url).toBe(`https://${HOST}/${PUBLIC_BUCKET}?list-type=2&encoding-type=url&prefix=&max-keys=1000`)
    expect((await s.double.fetchImpl(req.url, { method: 'GET', headers: req.headers, redirect: 'manual' })).status).toBe(200)
    expect(s.double.signatureFailures).toEqual([])
    const other = req.url.replace(ACCOUNT, 'fedcba9876543210fedcba9876543210')
    expect((await s.double.fetchImpl(other, { method: 'GET', headers: req.headers, redirect: 'manual' })).status).toBe(403)
    expect(s.double.signatureFailures.at(-1)).toMatch(/signature mismatch/)
  })
  it('the session token is part of the signature: a swapped token is rejected', async () => {
    const s = await world()
    const req = signFor(HOST, 'HEAD', `/${PRIVATE_BUCKET}/${s.keys[0]}`, [], bundle1(s.d).blob.credentials.privateHead, s.clock.t)
    const swapped = { ...req.headers, 'x-amz-security-token': bundle1(s.d).blob.credentials.list.sessionToken }
    expect((await s.double.fetchImpl(req.url, { method: 'HEAD', headers: swapped, redirect: 'manual' })).status).toBe(403)
  })
  it('the request builder (loopback endpoint): the same four headers as the network allow-list; every rendering redacted', async () => {
    const s = await world()
    const req = buildR2SignedRequest({ endpoint: loopbackR2Endpoint('127.0.0.1:9'), method: 'HEAD', bucket: PRIVATE_BUCKET, key: s.keys[0], query: [], credential: s.session.credential('privateHead')!, nowMs: s.clock.t, loopbackSigner: s.sign })
    expect(req.url).toBe(`http://127.0.0.1:9/${PRIVATE_BUCKET}/${s.keys[0]}`)
    expect(Object.keys(req.headers).sort()).toEqual([...R2_REQUEST_HEADER_NAMES])
    expect(req.headers['x-amz-content-sha256']).toBe(R2_EMPTY_PAYLOAD_SHA256)
    expect(JSON.stringify(req)).toBe('"[redacted signed R2 request]"')
    expect(inspect(req)).toBe('[redacted signed R2 request]')
    noLeak(req, `${req}`)
  })
  it('M-2: the builder signs ONLY for an endpoint the client minted — a forged production or loopback object, or a copy, is refused', async () => {
    const s = await world()
    const cred = s.session.credential('privateHead')!
    const build = (endpoint: any) => () => buildR2SignedRequest({ endpoint, method: 'HEAD', bucket: PRIVATE_BUCKET, key: s.keys[0], query: [], credential: cred, nowMs: s.clock.t, loopbackSigner: s.sign })
    const minted = loopbackR2Endpoint('127.0.0.1:9')
    for (const forged of [
      { kind: 'production', origin: `https://${HOST}`, host: HOST },
      Object.freeze({ kind: 'production', origin: `https://${HOST}`, host: HOST }),
      { kind: 'loopback-double', origin: `https://${HOST}`, host: HOST },
      { kind: 'loopback-double', origin: 'http://127.0.0.1:9', host: '127.0.0.1:9' },
      { ...minted }, null,
    ]) expect(build(forged), JSON.stringify(forged)).toThrow(/signed only for an endpoint resolved by the R2 client/)
    expect(build(minted)).not.toThrow()
    for (const hp of [HOST, `${HOST}:443`, '10.0.0.1:9000', 'example.com:80', '127.0.0.1']) expect(() => loopbackR2Endpoint(hp), hp).toThrow(InventoryTripwireError)
  })
  it('a FRESH signature on every retry (503 then 200): a new x-amz-date and signature, both valid', async () => {
    // the FIRST HEAD of the run answers 503 once; the clock moves 1 s per request, so each attempt is signed at a new time
    const sent: Array<{ date: string; auth: string }> = []
    const ref: { clock?: { t: number }; failed: boolean } = { failed: false }
    const s = await world({
      fault: (_n, r) => { if (r.method === 'HEAD' && !ref.failed) { ref.failed = true; return 503 } return null },
      fetchWrap: f => (async (u: any, init: any) => { if (init.method === 'HEAD') sent.push({ date: init.headers['x-amz-date'], auth: init.headers.authorization }); ref.clock!.t += 1000; return f(u, init) }) as typeof fetch,
    })
    ref.clock = s.clock
    const r = await extract(s)
    expect(r.extraction.r2.state).toBe('complete')
    const heads = s.double.heads()
    expect(heads[0].status).toBe(503)
    expect(heads[1]).toMatchObject({ key: heads[0].key, bucket: heads[0].bucket, status: 200 })   // the retry of the same object
    expect(sent[0].date).not.toBe(sent[1].date)
    expect(sent[0].auth).not.toBe(sent[1].auth)
    expect(s.double.signatureFailures).toEqual([])                                     // both signatures verified
  })
})

// ═══ 3. ListObjectsV2 with encoding-type=url ══════════════════════════════════
describe('W7-i · ListObjectsV2: encoding-type=url is sent; keys and prefix decoded strictly; ambiguity fails closed', () => {
  const E = { bucket: PUBLIC_BUCKET, prefix: 'events/race-a-Ab12/photos/medium/', maxKeys: 10, encoding: 'url' as const }
  const K = 'events/race-a-Ab12/photos/medium/00000001-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
  it('every listing request carries encoding-type=url exactly once (and the client refuses to list without it)', async () => {
    const s = await world()
    await s.client.list('public', '', null, 1000)
    await s.client.list('public', 'events/race-a-Ab12/photos/medium/', null, 1000)
    expect(s.double.lists()).toHaveLength(2)
    for (const r of s.double.lists()) expect(r.query['encoding-type']).toBe('url')
  })
  it('decodes valid encodings: escaped and raw "/", multi-byte UTF-8, sub-delimiters; a BOM is kept, not dropped', () => {
    expect(decodeS3UrlEncoded('events%2Frace-a-Ab12%2Fphotos')).toBe('events/race-a-Ab12/photos')
    expect(decodeS3UrlEncoded('events/race-a-Ab12/photos')).toBe('events/race-a-Ab12/photos')
    expect(decodeS3UrlEncoded('caf%C3%A9%20%E2%82%AC.jpg')).toBe('café €.jpg')
    expect(decodeS3UrlEncoded("a!$&'()*,;=:@b")).toBe("a!$&'()*,;=:@b")
    expect(decodeS3UrlEncoded('a%2Bb')).toBe('a+b')
    expect(decodeS3UrlEncoded('%EF%BB%BFx')).toBe(`${String.fromCharCode(0xfeff)}x`)
    expect(decodeS3UrlEncoded('')).toBe('')
  })
  it.each([
    ['a raw "+" (space or plus? — ambiguous)', 'a+b'],
    ['a raw space', 'a b'],
    ['a truncated escape', 'a%2'],
    ['a non-hex escape', 'a%G0'],
    ['a lone "%"', '%'],
    ['invalid UTF-8', 'a%C3%28'],
    ['an overlong UTF-8 form', '%C0%AF'],
    ['a lone surrogate (CESU)', '%ED%A0%80'],
    ['a NUL', 'a%00b'],
    ['a control character', 'a%1Fb'],
    ['DEL', 'a%7Fb'],
    ['a raw non-ASCII character', 'café'],
    ['a raw "#"', 'a#b'],
    ['a raw "?"', 'a?b'],
    ['a raw backslash', 'a\\b'],
    ['more than 1024 bytes', '%41'.repeat(1025)],
  ])('refuses %s', (_l, v) => {
    expect(() => decodeS3UrlEncoded(v)).toThrow(R2RequestError)
    try { decodeS3UrlEncoded(v) } catch (e: any) { expect(e.code).toBe('INVALID_RESPONSE') }
  })
  it('the parser decodes Key and the echoed Prefix; requires the EncodingType echo when asked; refuses it when not asked', () => {
    const xml = listXml(E.bucket, E.prefix, 10, [{ key: K, size: 5, etag: 'e' }, { key: 'events/race-a-Ab12/photos/medium/a b+c.jpg', size: 6, etag: 'f' }], null, 'url')
    expect(xml).toContain('<EncodingType>url</EncodingType>')
    expect(xml).toContain(s3UrlEncode(K))
    expect(parseListObjectsV2(xml, E).items.map(i => i.key)).toEqual([K, 'events/race-a-Ab12/photos/medium/a b+c.jpg'])
    const bad = (x: string, e: Parameters<typeof parseListObjectsV2>[1] = E) => { try { parseListObjectsV2(x, e); return null } catch (err: any) { return err.code } }
    expect(bad(xml.replace('<EncodingType>url</EncodingType>', ''))).toBe('INVALID_RESPONSE')                         // asked, not echoed
    expect(bad(xml.replace('<EncodingType>url</EncodingType>', '<EncodingType>none</EncodingType>'))).toBe('INVALID_RESPONSE')
    expect(bad(xml.replace('<EncodingType>url</EncodingType>', '<EncodingType>url</EncodingType><EncodingType>url</EncodingType>'))).toBe('INVALID_RESPONSE')
    expect(bad(xml, { bucket: E.bucket, prefix: E.prefix, maxKeys: 10 })).toBe('INVALID_RESPONSE')                   // echoed, not asked
    expect(bad(xml.replace(s3UrlEncode(K), `${K}+x`))).toBe('INVALID_RESPONSE')                                        // a raw "+" in a key
    expect(bad(xml.replace(s3UrlEncode(K), 'events%2Fbad%ZZ'))).toBe('INVALID_RESPONSE')
    expect(bad(xml.replace(`<Prefix>${s3UrlEncode(E.prefix)}</Prefix>`, `<Prefix>${E.prefix.replace(/\//g, '%2f')}x</Prefix>`))).toBe('INVALID_RESPONSE')   // prefix echo differs after decoding
    expect(bad(xml.replace(`<Key>${s3UrlEncode(K)}</Key>`, '<Key>%00</Key>'))).toBe('INVALID_RESPONSE')
  })
  it('pagination with encoded keys is preserved; a truncated page without a token is still refused', () => {
    const page = listXml(E.bucket, E.prefix, 1, [{ key: K, size: 5, etag: 'e' }], 'tok+/=', 'url')
    expect(parseListObjectsV2(page, { ...E, maxKeys: 1 })).toEqual({ items: [{ key: K, size: 5, etag: '"e"', lastModified: null }], nextCursor: 'tok+/=' })
    const noTok = page.replace(/<NextContinuationToken>.*<\/NextContinuationToken>/, '')
    expect(() => parseListObjectsV2(noTok, { ...E, maxKeys: 1 })).toThrow(R2RequestError)
  })
  it('a stray key that needs encoding (space, "+") lists and decodes; it is recorded as a stray, never HEADed', async () => {
    const stray: FakeR2Object = { key: 'events/race-a-Ab12/photos/medium/a b+c.jpg', size: 3, contentType: 'image/jpeg', etag: 's', body: 'CANARY' }
    const s = await world({ extraPublic: [stray] })
    const out = await extract(s)
    expect(out.objects.public.some(o => o.key === stray.key && o.contentType === null)).toBe(true)
    expect(s.double.heads().some(h => h.key === stray.key)).toBe(false)
    expect(out.findings.some(f => f.code === 'OUTSIDE_ALLOW_LIST')).toBe(true)
  })
  it('an ambiguous key in a real listing response fails closed: the listing is incomplete → no B, no HEAD', async () => {
    const s = await world({
      fault: (_n, r) => (r.method === 'GET' && r.query.prefix === '' ? { body: listXml(PUBLIC_BUCKET, '', 1000, [{ key: 'events/race-a-Ab12/photos/medium/a+b.jpg', size: 1, etag: 'e' }], null).replace('<KeyCount>', '<EncodingType>url</EncodingType><KeyCount>') } : null),
    })
    let headPhaseCalls = 0
    const out = await extractR2Metadata({
      source: s.client, dataset: signArtifact('dataset', s.d, TEST_INTEGRITY_KEY), integrityKey: TEST_INTEGRITY_KEY, now: () => s.clock.t,
      retry: { sleep: async () => undefined }, wholePublicBucketListing: true, headPhase: async () => { headPhaseCalls++; return s.client },
    })
    expect(out.errors.some(e => e.cause === 'INVALID_RESPONSE')).toBe(true)
    expect(out.incomplete.some(i => i.stage === 'r2')).toBe(true)
    expect(headPhaseCalls).toBe(0)
    expect(s.double.heads()).toEqual([])
  })
})

// ═══ 4. redirects, retries, network and TLS failures ══════════════════════════
describe('W7-i · redirects refused; bounded retry with fresh signatures; network / TLS failures', () => {
  it.each([301, 302, 303, 307, 308])('a %i on a private HEAD is REDIRECT_REFUSED — sent once, never followed, never retried', async status => {
    let target = ''
    const s = await world({ fault: (_n, r) => (r.method === 'HEAD' && r.bucket === PRIVATE_BUCKET && r.key === target ? status : null) })
    target = s.keys[1]
    const out = await extract(s)
    expect(out.errors).toContainEqual({ stage: 'r2', where: 'private:<head>', cause: 'REDIRECT_REFUSED' })
    expect(s.double.heads().filter(r => r.bucket === PRIVATE_BUCKET && r.key === target)).toHaveLength(1)
  })
  it('a 3xx on a listing is refused once: the listing is incomplete, so nothing is HEADed', async () => {
    const s = await world({ fault: (_n, r) => (r.method === 'GET' && r.query.prefix === '' ? 307 : null) })
    let headPhaseCalls = 0
    const out = await extractR2Metadata({
      source: s.client, dataset: signArtifact('dataset', s.d, TEST_INTEGRITY_KEY), integrityKey: TEST_INTEGRITY_KEY, now: () => s.clock.t,
      retry: { sleep: async () => undefined }, wholePublicBucketListing: true, headPhase: async () => { headPhaseCalls++; return s.client },
    })
    expect(out.errors.some(e => e.cause === 'REDIRECT_REFUSED')).toBe(true)
    expect(s.double.lists().filter(r => r.query.prefix === '')).toHaveLength(1)
    expect(headPhaseCalls).toBe(0)
    expect(s.double.heads()).toEqual([])
  })
  it.each([429, 500, 502, 503, 504])('a persistent %i is retried exactly up to the WP-8 bound (3 attempts), then recorded', async status => {
    let target = ''
    const s = await world({ fault: (_n, r) => (r.method === 'HEAD' && r.bucket === PRIVATE_BUCKET && r.key === target ? status : null) })
    target = s.keys[0]
    const out = await extract(s)
    expect(out.errors).toContainEqual({ stage: 'r2', where: 'private:<head>', cause: `HTTP_${status}` })
    expect(s.double.heads().filter(r => r.bucket === PRIVATE_BUCKET && r.key === target)).toHaveLength(3)
  })
  it.each([400, 405, 409, 412, 501])('a %i is not transient: sent once, never retried', async status => {
    let target = ''
    const s = await world({ fault: (_n, r) => (r.method === 'HEAD' && r.bucket === PRIVATE_BUCKET && r.key === target ? status : null) })
    target = s.keys[0]
    await extract(s)
    expect(s.double.heads().filter(r => r.bucket === PRIVATE_BUCKET && r.key === target)).toHaveLength(1)
  })
  it('a network failure is UNAVAILABLE (transient, retried); a TLS failure likewise — its message never surfaces', async () => {
    let target = ''
    const tlsErr = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`certificate has expired for ${ACCOUNT}`), { code: 'CERT_HAS_EXPIRED' }) })
    const s = await world({
      fetchWrap: f => (async (u: any, init: any) => { if (init.method === 'HEAD' && String(u).endsWith(target)) throw tlsErr; return f(u, init) }) as typeof fetch,
    })
    target = s.keys[0]
    const e = await s.client.head('private', target).then(() => null, x => x)
    expect(e).toBeInstanceOf(R2RequestError)
    expect(e.code).toBe('UNAVAILABLE')
    expect(e.message).not.toMatch(/certificate|CERT_|0123456789abcdef/)
    expect(e.cause).toBeUndefined()
  })
})

// ═══ 5. A/B/C over the transport ══════════════════════════════════════════════
describe('W7-i · A/B/C boundaries over the transport (the caller never chooses a credential)', () => {
  it('A lists only the public bucket; B HEADs only exact approved public keys; C only exact private keys; refusals send nothing', async () => {
    const s = await world()
    const pub = s.model.public[0].key
    await s.client.list('public', '', null, 10)
    await expect(s.client.list('private', '', null, 10)).rejects.toThrow(/never listed/)
    await expect(s.client.head('public', pub)).rejects.toThrow(/no public HEAD before/)
    await expect(s.client.head('private', NOT_MINE)).rejects.toThrow(/outside the private HEAD credential/)
    const b2 = bundle2([pub]); s.minted.push(b2)
    s.session.installPublicHead({ blob: b2.text, approvedKeys: [pub], nowMs: s.clock.t })
    await s.client.head('public', pub)
    await s.client.head('private', s.keys[0])
    await expect(s.client.head('public', NOT_MINE)).rejects.toThrow(/outside the public HEAD credential/)
    expect(s.double.requests.map(r => `${r.method}:${r.bucket}:${r.credential}`)).toEqual([`GET:${PUBLIC_BUCKET}:list`, `HEAD:${PUBLIC_BUCKET}:publicHead`, `HEAD:${PRIVATE_BUCKET}:privateHead`])
  })
  it('a wrong-purpose credential is rejected where it is enforced: C signing a public HEAD, A signing a HEAD, B signing a list → 403', async () => {
    const s = await world()
    const pub = s.model.public[0].key
    const b2 = bundle2([pub])
    s.session.installPublicHead({ blob: b2.text, approvedKeys: [pub], nowMs: s.clock.t })
    const wrongPurpose = loopbackSigner([...s.minted, b2], '127.0.0.1:9', { anyBucket: true })   // F-2: signs with the role's credential for ANY bucket
    const ep = loopbackR2Endpoint('127.0.0.1:9')
    const send = (r: { url: string; headers: Record<string, string> }, method: string) => s.double.fetchImpl(r.url, { method, headers: r.headers, redirect: 'manual' })
    const C = s.session.credential('privateHead')!, A = s.session.credential('list')!, B = s.session.credential('publicHead')!
    expect((await send(buildR2SignedRequest({ endpoint: ep, method: 'HEAD', bucket: PUBLIC_BUCKET, key: pub, query: [], credential: C, nowMs: s.clock.t, loopbackSigner: wrongPurpose }), 'HEAD')).status).toBe(403)
    expect((await send(buildR2SignedRequest({ endpoint: ep, method: 'HEAD', bucket: PRIVATE_BUCKET, key: s.keys[0], query: [], credential: A, nowMs: s.clock.t, loopbackSigner: wrongPurpose }), 'HEAD')).status).toBe(403)
    expect((await send(buildR2SignedRequest({ endpoint: ep, method: 'GET', bucket: PUBLIC_BUCKET, query: [['list-type', '2'], ['encoding-type', 'url'], ['prefix', ''], ['max-keys', '10']], credential: B, nowMs: s.clock.t, loopbackSigner: wrongPurpose }), 'GET')).status).toBe(403)
    expect((await send(buildR2SignedRequest({ endpoint: ep, method: 'GET', bucket: PRIVATE_BUCKET, key: s.keys[0], query: [], credential: C, nowMs: s.clock.t, loopbackSigner: wrongPurpose }), 'GET')).status).toBe(403)   // GetObject
  })
  it('the session must match the pinned target (environment, account, buckets) — and a mismatching bundle is refused', async () => {
    const s = await world()
    expect(r2SessionTargetMismatch(s.session, NETWORK)).toBeNull()
    expect(r2SessionTargetMismatch(s.session, { ...NETWORK, accountId: 'fedcba9876543210fedcba9876543210' })).toMatch(/another account/)
    expect(r2SessionTargetMismatch(s.session, { ...NETWORK, privateBucket: 'emu-other' })).toMatch(/other buckets/)
    expect(r2SessionTargetMismatch(s.session, { ...NETWORK, publicBucket: 'emu-other' })).toMatch(/other buckets/)
    expect(r2SessionTargetMismatch(s.session, { ...NETWORK, environment: 'production' })).toMatch(/another environment/)
    const blob = bundle1(s.d).text
    for (const expected of [{ ...NETWORK, accountId: 'fedcba9876543210fedcba9876543210' }, { ...NETWORK, publicBucket: 'emu-other' }]) {
      expect(() => establishR2Session({ blob, environment: 'rehearsal', dataset: s.d, nowMs: s.clock.t, expected })).toThrow(R2SessionRefusal)
    }
    expect(() => establishR2Session({ blob: bundle1(s.d, { accountId: 'fedcba9876543210fedcba9876543210' }).text, environment: 'rehearsal', dataset: s.d, nowMs: s.clock.t, expected: NETWORK })).toThrow(R2SessionRefusal)
  })
})

// ═══ 6. the production branch stays locked ════════════════════════════════════
describe('W7-i · the production target stays locked (both locks); no injected fetch; no guard → no fetch', () => {
  it('the activation constant is unchanged', () => {
    expect(PRODUCTION_ACTIVATION).toEqual({ approved: false, approvalRef: null })
  })
  it('a VALID production target is refused first by lock 2, then lock 1 — with or without an injected fetch; nothing sent', async () => {
    const s = await world()
    let calls = 0
    const fetchImpl = (async () => { calls++; return new Response(null) }) as typeof fetch
    for (const o of [{ fetchImpl }, {}]) {
      const mk = () => createR2S3MetadataSource({ target: PROD_TARGET, session: s.session, timeoutMs: 5000, ...o })
      expect(mk).toThrow(ProductionNotActivatedError)
      expect(mk).toThrow(AdapterNotApprovedError)
    }
    expect(calls).toBe(0)
    expect(s.double.requests).toEqual([])
  })
  it('the guard\'s production R2 fetch is unavailable without the production guard (it is never the plain global fetch)', () => {
    expect(() => productionR2Fetch(NETWORK)).toThrow(InventoryTripwireError)
    expect(() => productionR2Fetch(NETWORK)).toThrow(/production network guard with its R2 profile installed/)
  })
  it('the loopback double remains available and refuses every non-loopback host (no fallback to or from production)', async () => {
    const s = await world()
    for (const hp of [`${HOST}:443`, HOST, '10.0.0.1:9000', 'example.com:443']) {
      expect(() => createR2S3MetadataSource({ target: { kind: 'loopback-double', hostPort: hp, sign: s.sign }, session: s.session, timeoutMs: 5000, fetchImpl: s.double.fetchImpl })).toThrow(/loopback host:port/)
    }
    expect((await s.client.list('public', '', null, 5)).items.length).toBeGreaterThan(0)
  })
})
