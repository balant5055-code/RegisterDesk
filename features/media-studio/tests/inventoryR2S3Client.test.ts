// P2.3 WP-7 — design B's S3 client (hand-rolled SigV4, path-style, HEAD + ListObjectsV2 only) against a LOOPBACK test
// double that verifies every signature and enforces each credential's scope.
//
//   • SigV4 against AWS's published signing test suite (aws-c-auth v4: get-vanilla, query order, unreserved and UTF-8
//     query encoding, session token)
//   • the strict, bounded ListObjectsV2 parser: pagination, malformed XML, DOCTYPE / entities / comments / CDATA,
//     unknown elements, depth, size, bucket/prefix echo, KeyCount, truncation without a token
//   • the production endpoint is refused (lock 2 then lock 1) before anything is formed; only a loopback double
//   • every rejected request sends NOTHING (GetObject shapes, unapproved keys, private listing, broad prefixes)
//   • THREE credentials (genuine Cloudflare format; the stand-in verifies each token's HMAC and enforces its own scope):
//     every listing with A first — ZERO HEADs before B; B installed once for EXACTLY the discovered approved keys;
//     private HEAD with C only, public HEAD with B only; an orphan copy HEADed with B; an incomplete listing (strays,
//     truncation, failure) never requests B and HEADs nothing; a refused B stops the stage before any HEAD;
//     401/403 from A, B or C stop the stage; transient retry and exhaustion; 404; timeouts; the per-call expiry floor;
//     no credential value in any dataset, error or rendering
// The only socket used is one 127.0.0.1 server (ephemeral port) in the last test.

import { afterAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { inspect } from 'node:util'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import { ProductionNotActivatedError } from '@/features/media-studio/inventory/productionActivation'
import { AdapterNotApprovedError } from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import { STRAY_FINDING_COLLECTION, isDatasetComplete, validateDataset, type ExtractionLimits, type SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { R2ExtractionCancelled, extractR2Metadata, type R2MetadataSource } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import { signArtifact } from '@/features/media-studio/inventory/integrity'
import { expectedPrivateObjectKeys } from '@/features/media-studio/inventory/extraction/production/r2AccessPolicy'
import { R2CredentialRevokedError, R2SessionRefusal, type R2Session } from '@/features/media-studio/inventory/extraction/production/r2Session'
import {
  EMPTY_PAYLOAD_SHA256, MAX_LIST_RESPONSE_BYTES, R2RequestError, amzDateOf, createR2S3MetadataSource, encodeS3Path, parseListObjectsV2, rfc3986, signV4,
} from '@/features/media-studio/inventory/extraction/production/r2S3Client'
import type { FakeR2Object } from '@/features/media-studio/inventory/extraction/fakeSources'
import { buildExtractionWorld, mainWorld } from './helpers/extractionWorld'
import { TEST_INTEGRITY_KEY } from './helpers/integrityTestKey'
import { T0, bundle1, bundle2, createS3Double, firestoreComplete, leakedSecret, listXml, type S3DoubleOpts } from './helpers/r2CredentialWorld'
import { loopbackSigner, testDoubleSession, type MintedBundle } from './helpers/r2TestDouble'
import type { R2LoopbackSigner } from '@/features/media-studio/inventory/extraction/production/r2S3Client'

/* eslint-disable @typescript-eslint/no-explicit-any */

// ═══ 1. SigV4 — AWS's published test suite ═══════════════════════════════════
describe('WP-7 · SigV4 against the published AWS signing test suite', () => {
  const ctx = { host: 'example.amazonaws.com', region: 'us-east-1', service: 'service', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', amzDate: '20150830T123600Z', payloadHash: EMPTY_PAYLOAD_SHA256 }
  const UTF8_KEY = String.fromCodePoint(0x1234)
  const UNRESERVED = '-._~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
  const vectors: Array<{ name: string; query: Array<[string, string]>; token?: string; canonical: string; sts?: string; signature: string }> = [
    {
      name: 'get-vanilla', query: [],
      canonical: `GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n${EMPTY_PAYLOAD_SHA256}`,
      sts: 'AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\nbb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63',
      signature: '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    },
    {
      name: 'get-vanilla-query-order-key-case', query: [['Param2', 'value2'], ['Param1', 'value1']],
      canonical: `GET\n/\nParam1=value1&Param2=value2\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n${EMPTY_PAYLOAD_SHA256}`,
      sts: 'AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\n816cd5b414d056048ba4f7c5386d6e0533120fb1fcfa93762cf0fc39e2cf19e0',
      signature: 'b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500',
    },
    {
      name: 'get-vanilla-query-unreserved', query: [[UNRESERVED, UNRESERVED]],
      canonical: `GET\n/\n${UNRESERVED}=${UNRESERVED}\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n${EMPTY_PAYLOAD_SHA256}`,
      signature: '9c3e54bfcdf0b19771a7f523ee5669cdf59bc7cc0884027167c21bb143a40197',
    },
    {
      name: 'get-vanilla-utf8-query', query: [[UTF8_KEY, 'bar']],
      canonical: `GET\n/\n%E1%88%B4=bar\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n${EMPTY_PAYLOAD_SHA256}`,
      signature: '2cdec8eed098649ff3a119c94853b13c643bcf08f8b0a1d91e12c9027818dd04',
    },
    {
      name: 'get-vanilla-with-session-token', query: [], token: '6e86291e8372ff2a2260956d9b8aae1d763fbf315fa00fa31553b73ebf194267',
      canonical: `GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\nx-amz-security-token:6e86291e8372ff2a2260956d9b8aae1d763fbf315fa00fa31553b73ebf194267\n\nhost;x-amz-date;x-amz-security-token\n${EMPTY_PAYLOAD_SHA256}`,
      sts: 'AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\n067b36aa60031588cea4a4cde1f21215227a047690c72247f1d70b32fbbfad2b',
      signature: '07ec1639c89043aa0e3e2de82b96708f198cceab042d4a97044c66dd9f74e7f8',
    },
  ]
  it.each(vectors)('$name', v => {
    const out = signV4({ ...ctx, method: 'GET', path: '/', query: v.query, sessionToken: v.token })
    expect(out.canonicalRequest).toBe(v.canonical)
    if (v.sts) expect(out.stringToSign).toBe(v.sts)
    expect(out.signature).toBe(v.signature)
    expect(out.authorization).toBe(`AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=${v.token ? 'host;x-amz-date;x-amz-security-token' : 'host;x-amz-date'}, Signature=${v.signature}`)
  })
  it('encoding helpers: RFC 3986 (unreserved kept), S3 paths encode each segment once, amz dates', () => {
    expect(rfc3986("a b!'()*~-._/")).toBe('a%20b%21%27%28%29%2A~-._%2F')
    expect(encodeS3Path('bkt', 'events/a b/photos/medium/x+y.jpg')).toBe('/bkt/events/a%20b/photos/medium/x%2By.jpg')
    expect(encodeS3Path('bkt')).toBe('/bkt')
    expect(amzDateOf(Date.parse('2015-08-30T12:36:00.123Z'))).toBe('20150830T123600Z')
    expect(() => signV4({ ...ctx, method: 'GET', path: '/', query: [], amzDate: '2015-08-30' })).toThrow(/amz date/)
  })
})

// ═══ 2. the strict ListObjectsV2 parser ═══════════════════════════════════════
describe('WP-7 · strict, bounded ListObjectsV2 parsing', () => {
  const E = { bucket: 'emu-public-assets', prefix: 'events/race-a-Ab12/photos/medium/', maxKeys: 2 }
  const K1 = 'events/race-a-Ab12/photos/medium/00000001-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
  const K2 = 'events/race-a-Ab12/photos/medium/00000002-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
  const good = listXml(E.bucket, E.prefix, 2, [{ key: K1, size: 10, etag: 'e1' }, { key: K2, size: 20, etag: 'e2' }], 'tok-2')
  const parse = (xml: string, e = E) => parseListObjectsV2(xml, e)
  it('parses a page and its continuation; the last page has no cursor', () => {
    expect(parse(good)).toEqual({ items: [{ key: K1, size: 10, etag: '"e1"', lastModified: null }, { key: K2, size: 20, etag: '"e2"', lastModified: null }], nextCursor: 'tok-2' })
    expect(parse(listXml(E.bucket, E.prefix, 2, [{ key: K1, size: 1, etag: 'e' }], null))).toMatchObject({ nextCursor: null })
    expect(parse(listXml(E.bucket, '', 1000, [], null), { ...E, prefix: '', maxKeys: 1000 })).toEqual({ items: [], nextCursor: null })
  })
  it('decodes the five XML entities and numeric references; tolerates a BOM, the XML declaration and whitespace', () => {
    const k = 'a&b<c>"d\'e é'
    const xml = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">\n  <Name>b</Name><Prefix></Prefix><KeyCount>1</KeyCount><IsTruncated>false</IsTruncated>\n  <Contents><Key>a&amp;b&lt;c&gt;&quot;d&apos;e&#32;&#xE9;</Key><Size>5</Size></Contents>\n</ListBucketResult>`
    expect(parse(xml, { bucket: 'b', prefix: '', maxKeys: 10 }).items[0].key).toBe(k)
  })
  const bad: Array<[string, string]> = [
    ['a DOCTYPE', good.replace('<ListBucketResult', '<!DOCTYPE x [<!ENTITY e "x">]><ListBucketResult')],
    ['a comment', good.replace('<Name>', '<!-- c --><Name>')],
    ['CDATA', good.replace(`<Key>${K1}</Key>`, `<Key><![CDATA[${K1}]]></Key>`)],
    ['a processing instruction', good.replace('<Name>', '<?pi x?><Name>')],
    ['an unknown entity', good.replace('<Name>emu-public-assets', '<Name>emu-public-assets&ent;')],
    ['a bare ampersand', good.replace('<Name>emu-public-assets', '<Name>emu&public-assets')],
    ['a control-character reference', good.replace('<Name>emu-public-assets', '<Name>emu-public-assets&#1;')],
    ['a surrogate reference', good.replace('<Name>emu-public-assets', '<Name>emu&#xD800;')],
    ['an attribute on a child', good.replace('<Name>', '<Name a="1">')],
    ['another namespace', good.replace('2006-03-01', '2099-01-01')],
    ['a CommonPrefixes element', good.replace('</ListBucketResult>', '<CommonPrefixes><Prefix>x/</Prefix></CommonPrefixes></ListBucketResult>')],
    ['an Owner inside Contents', good.replace('<StorageClass>', '<Owner><ID>x</ID></Owner><StorageClass>')],
    ['an unknown Contents child', good.replace('<StorageClass>', '<Url>https://x</Url><StorageClass>')],
    ['nesting deeper than 3', good.replace(`<Key>${K1}</Key>`, `<Key><X>${K1}</X></Key>`)],
    ['text beside elements', good.replace('<Name>', 'stray<Name>')],
    ['another bucket', good.replace('<Name>emu-public-assets</Name>', '<Name>registerdesk-public</Name>')],
    ['another prefix', good.replace(`<Prefix>${E.prefix}</Prefix>`, '<Prefix>events/</Prefix>')],
    ['a repeated Name', good.replace('<Name>', '<Name>emu-public-assets</Name><Name>')],
    ['more Contents than max-keys', listXml(E.bucket, E.prefix, 2, [{ key: K1, size: 1, etag: 'e' }, { key: K2, size: 1, etag: 'e' }, { key: K1, size: 1, etag: 'e' }], null)],
    ['a KeyCount that disagrees', good.replace('<KeyCount>2</KeyCount>', '<KeyCount>3</KeyCount>')],
    ['truncation without a token', good.replace(/<NextContinuationToken>.*<\/NextContinuationToken>/, '')],
    ['a missing IsTruncated', good.replace(/<IsTruncated>.*<\/IsTruncated>/, '')],
    ['an IsTruncated that is not a boolean', good.replace('<IsTruncated>true</IsTruncated>', '<IsTruncated>yes</IsTruncated>')],
    ['a non-numeric Size', good.replace('<Size>10</Size>', '<Size>1e3</Size>')],
    ['a negative Size', good.replace('<Size>10</Size>', '<Size>-1</Size>')],
    ['a Contents without Key', good.replace(`<Key>${K1}</Key>`, '')],
    ['a repeated Key', good.replace(`<Key>${K1}</Key>`, `<Key>${K1}</Key><Key>${K2}</Key>`)],
    ['a mismatched close tag', good.replace('</Name>', '</Prefix>')],
    ['an unclosed document', good.replace('</ListBucketResult>', '')],
    ['two roots', `${good}${good}`],
    ['another root', good.replace(/ListBucketResult/g, 'ListAllMyBucketsResult')],
    ['an error document', '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code></Error>'],
    ['a self-closing root', '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>'],
    ['trailing garbage', `${good}<`],
    ['an oversized body', good + ' '.repeat(MAX_LIST_RESPONSE_BYTES)],
  ]
  it.each(bad)('refuses %s (INVALID_RESPONSE)', (_l, xml) => {
    try { parse(xml); throw new Error('accepted') } catch (e) {
      expect(e).toBeInstanceOf(R2RequestError)
      expect((e as R2RequestError).code).toBe('INVALID_RESPONSE')
      expect((e as Error).message).not.toContain('events/')
    }
  })
})

// ═══ 3. the client: setup over the stand-in ═══════════════════════════════════
interface Setup {
  d: SanitizedDataset; session: R2Session; keys: string[]; model: ReturnType<typeof mainWorld>['r2']
  double: ReturnType<typeof createS3Double>; client: ReturnType<typeof createR2S3MetadataSource>
  clock: { t: number }
  /** What the HEAD phase received, and how many requests had been sent when it was entered. */
  phase: { calls: string[][]; requestsAtEntry: number[] }
  headPhase: (approved: string[]) => Promise<R2MetadataSource>
  /** F-2 — the fixture bundles this setup minted, and the loopback signer over them */
  minted: MintedBundle[]
  sign: R2LoopbackSigner
  signal?: AbortSignal
}
async function setup(o: { world?: ReturnType<typeof mainWorld>; limits?: Partial<ExtractionLimits>; fault?: S3DoubleOpts['fault']; timeoutMs?: number; extraPublic?: FakeR2Object[]; bundleB?: (approved: string[]) => string; signal?: AbortSignal } = {}): Promise<Setup> {
  const w = o.world ?? mainWorld()
  const d = await firestoreComplete(w, o.limits)
  const keys = expectedPrivateObjectKeys(d)
  const clock = { t: T0 + 1000 }
  const minted: MintedBundle[] = [bundle1(d)]                                    // F-2: the test's OWN fixture credentials
  const session = testDoubleSession({ blob: (minted[0] as ReturnType<typeof bundle1>).text, environment: 'rehearsal', dataset: d, nowMs: clock.t })
  const sign = loopbackSigner(minted)
  const model = { ...w.r2, public: [...w.r2.public, ...(o.extraPublic ?? [])] }
  const double = createS3Double(model, { fault: o.fault })
  const client = createR2S3MetadataSource({ target: { kind: 'loopback-double', hostPort: '127.0.0.1:9', sign }, session, timeoutMs: o.timeoutMs ?? 5_000, fetchImpl: double.fetchImpl, now: () => clock.t, signal: o.signal })
  const phase = { calls: [] as string[][], requestsAtEntry: [] as number[] }
  const headPhase = async (approved: string[]) => {
    phase.calls.push([...approved]); phase.requestsAtEntry.push(double.requests.length)
    if (approved.length) { minted.push(bundle2(approved)); session.installPublicHead({ blob: (o.bundleB ?? (k => bundle2(k).text))(approved), approvedKeys: approved, nowMs: clock.t }) }
    return client
  }
  return { d, session, keys, model, double, client, clock, phase, headPhase, signal: o.signal, minted, sign }
}
const extract = (s: Setup) => extractR2Metadata({
  source: s.client, dataset: signArtifact('dataset', s.d, TEST_INTEGRITY_KEY), integrityKey: TEST_INTEGRITY_KEY, now: () => s.clock.t,
  retry: { sleep: async () => undefined }, wholePublicBucketListing: true, headPhase: s.headPhase, signal: s.signal,
})
const noLeak = (...xs: unknown[]) => { for (const x of xs) { const t = typeof x === 'string' ? x : `${inspect(x, { depth: 8 })}\n${JSON.stringify(x) ?? ''}`; expect(leakedSecret(t)).toBeNull() } }
const obj = (key: string): FakeR2Object => ({ key, size: 7, contentType: 'application/octet-stream', etag: 'stray', body: 'CANARY-STRAY' })
const PRIV = 'emu-private-assets', PUBB = 'emu-public-assets'

describe('WP-7 · the S3 client: production refused; loopback stand-in only; nothing sent for a refused shape', () => {
  it('the production target is refused (lock 2: activation; lock 1: not approved) before anything is formed', async () => {
    const s = await setup()
    let calls = 0
    const fetchImpl = (async () => { calls++; return new Response(null) }) as typeof fetch
    expect(() => createR2S3MetadataSource({ target: { kind: 'production', environment: 'rehearsal', accountId: s.session.accountId, privateBucket: PRIV, publicBucket: PUBB }, session: s.session, timeoutMs: 5000, fetchImpl })).toThrow(ProductionNotActivatedError)
    expect(() => createR2S3MetadataSource({ target: { kind: 'production', environment: 'rehearsal', accountId: s.session.accountId, privateBucket: PRIV, publicBucket: PUBB }, session: s.session, timeoutMs: 5000, fetchImpl })).toThrow(AdapterNotApprovedError)
    expect(calls).toBe(0)
  })
  it('refuses a non-loopback stand-in, an unknown target and an out-of-range timeout', async () => {
    const s = await setup()
    const mk = (target: any, timeoutMs = 5000) => () => createR2S3MetadataSource({ target, session: s.session, timeoutMs, fetchImpl: s.double.fetchImpl })
    for (const hp of ['example.com:443', '10.0.0.1:9000', '0.0.0.0:80', `${s.session.accountId}.r2.cloudflarestorage.com:443`, '127.0.0.1', '127.0.0.1:0']) expect(mk({ kind: 'loopback-double', hostPort: hp, sign: s.sign }), hp).toThrow(InventoryTripwireError)
    expect(mk({ kind: 'worker' })).toThrow(/unknown R2 target/)
    expect(mk(null)).toThrow(/target is required/)
    for (const t of [0, 60_001, 1.5]) expect(mk({ kind: 'loopback-double', hostPort: '127.0.0.1:9', sign: s.sign }, t)).toThrow(/timeout/)
    expect(s.double.requests).toEqual([])
  })
  it('identity: temporary credentials, HeadObject + ListObjectsV2, the listing credential\'s lifetime — never a key id', async () => {
    const s = await setup()
    expect(s.client.bucketIdentity()).toEqual({ kind: 'temporary-credentials', verified: true, privateBucket: PRIV, publicBucket: PUBB, principal: 'inventory-temporary-credential', allowedActions: ['HeadObject', 'ListObjectsV2'], ttlSeconds: 3000 })
    noLeak(s.client.bucketIdentity(), s.client, s.session)
  })
  it('a refused request sends NOTHING — including a public HEAD of an approved key before B is installed', async () => {
    const s = await setup()
    const APPROVED = s.model.public[0].key
    const ORIGINAL = 'events/race-a-Ab12/photos/original/00000001-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
    const NOT_MINE = 'events/race-a-Ab12/photos/medium/99999999-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
    const refused: Array<[() => Promise<unknown>, RegExp]> = [
      [() => s.client.head('public', APPROVED), /no public HEAD before the public HEAD credential is installed/],
      [() => s.client.head('public', ORIGINAL), /approved photo/],
      [() => s.client.head('private', ORIGINAL), /approved photo/],
      [() => s.client.head('private', NOT_MINE), /outside the private HEAD credential's exact object paths/],
      [() => s.client.head('public', 'certificates/c1.pdf'), /approved photo/],
      [() => s.client.head('public', 'events/../x.jpg'), /safe|approved/],
      [() => s.client.list('private', '', null, 10), /never listed/],
      [() => s.client.list('public', 'events/', null, 10), /not an approved per-event photo prefix/],
      [() => s.client.list('public', '', '', 10), /continuation token/],
    ]
    for (const [r, msg] of refused) {
      const e = await r().then(() => null, x => x)
      expect(e).toBeInstanceOf(InventoryTripwireError)
      expect(e.message).toMatch(msg)
      noLeak(String(e?.message))
    }
    { const b2 = bundle2([APPROVED]); s.minted.push(b2); s.session.installPublicHead({ blob: b2.text, approvedKeys: [APPROVED], nowMs: s.clock.t }) }
    expect(await s.client.head('public', NOT_MINE).then(() => null, x => x)).toBeInstanceOf(InventoryTripwireError)   // outside B's exact keys
    expect(s.double.requests).toEqual([])
    const surface = s.client as any
    for (const m of ['get', 'getObject', 'put', 'putObject', 'copy', 'delete', 'deleteObject', 'createMultipartUpload', 'sign', 'presign']) expect(() => surface[m]).toThrow()
  })
  it('lists the public bucket page by page with continuation tokens — the listing credential A only', async () => {
    const s = await setup({ extraPublic: Array.from({ length: 5 }, (_, i) => obj(`zz-root/${i}.bin`)) })
    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do { const p: { items: Array<{ key: string }>; nextCursor: string | null } = await s.client.list('public', '', cursor, 2); seen.push(...p.items.map(i => i.key)); cursor = p.nextCursor; pages++ } while (cursor)
    expect(seen).toEqual(s.model.public.map(o => o.key).sort())
    expect(pages).toBe(Math.ceil(s.model.public.length / 2))
    expect(s.double.signatureFailures).toEqual([])
    expect(s.double.requests.every(r => r.credential === 'list' && r.method === 'GET' && r.key === null && r.query['list-type'] === '2')).toBe(true)
  })
})

// ═══ 4. end to end through extractR2Metadata (gated HEAD phase) ═══════════════
describe('WP-7 · R2 stage over the stand-in: list with A → install B for the discovered keys → HEAD with B and C', () => {
  it('a clean bucket: ZERO HEADs before B; each operation signed by its own credential; orphans HEADed with B; complete', async () => {
    const s = await setup()
    const out = await extract(s)
    expect(out.extraction.r2.state).toBe('complete')
    expect(out.incomplete).toEqual([])
    expect(validateDataset(JSON.parse(JSON.stringify(out))).ok).toBe(true)                // a publishable (signed-valid) dataset
    expect(isDatasetComplete(out)).toBe(true)
    expect(out.storage).toMatchObject({ kind: 'r2-temp-credentials', principal: 'inventory-temporary-credential', allowedActions: ['HeadObject', 'ListObjectsV2'], ttlSeconds: 3000 })
    expect(s.double.signatureFailures).toEqual([])
    // the HEAD phase ran ONCE, after every listing, with exactly the approved public keys the listing discovered
    expect(s.phase.calls).toEqual([s.model.public.map(o => o.key).sort()])
    const before = s.double.requests.slice(0, s.phase.requestsAtEntry[0])
    const after = s.double.requests.slice(s.phase.requestsAtEntry[0])
    expect(before.length).toBeGreaterThan(0)
    expect(before.every(r => r.method === 'GET' && r.credential === 'list')).toBe(true)     // NO HEAD before B
    expect(after.every(r => r.method === 'HEAD')).toBe(true)
    // each operation used only its designated credential
    expect(s.double.lists().every(r => r.credential === 'list' && r.bucket === PUBB)).toBe(true)
    expect(s.double.heads().filter(r => r.bucket === PRIV).every(r => r.credential === 'privateHead' && s.keys.includes(r.key!))).toBe(true)
    expect(s.double.heads().filter(r => r.bucket === PUBB).every(r => r.credential === 'publicHead')).toBe(true)
    expect(new Set(s.double.heads().filter(r => r.bucket === PRIV).map(r => r.key))).toEqual(new Set(s.keys))
    // the orphan copy (no Firestore record) is HEADed with B and recorded with its type
    const orphan = s.model.public.find(o => o.etag === 'e-orphan')!
    expect(s.double.heads().find(r => r.key === orphan.key)).toMatchObject({ credential: 'publicHead', status: 200 })
    expect(out.objects.public.find(o => o.key === orphan.key)).toMatchObject({ contentType: 'image/jpeg' })
    // only HEAD and ListObjectsV2 were ever sent: no GetObject / Put / Copy / Delete / multipart / admin
    expect(s.double.requests.every(r => r.method === 'HEAD' || (r.method === 'GET' && r.key === null && r.query['list-type'] === '2'))).toBe(true)
    expect(s.double.requests.filter(r => r.status === 403)).toEqual([])
    expect(out.objects.private.length).toBe(s.keys.length - 1)                        // race-f medium is missing (404)
    expect(out.errors).toEqual([])
    noLeak(out)
  })
  it('a whole-bucket stray leaves the listing incomplete: B is NEVER requested and NOTHING is HEADed', async () => {
    const strays = [
      obj('stray-root.txt'), obj('certificates/c1.pdf'), obj('events/race-a-Ab12/branding/logo.png'),
      obj('events/race-a-Ab12/photos/original/00000077-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'),
      obj('events/race-zz-Ab12/photos/medium/00000078-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'),
    ]
    const s = await setup({ extraPublic: strays })
    const out = await extract(s)
    expect(s.phase.calls).toEqual([])
    expect(s.double.heads()).toEqual([])
    expect(s.session.credential('publicHead')).toBeNull()
    expect(validateDataset(JSON.parse(JSON.stringify(out))).ok).toBe(true)                // a publishable (signed-valid) dataset
    expect(out.extraction.r2.state).toBe('stopped')
    expect(isDatasetComplete(out)).toBe(false)
    expect(out.incomplete).toEqual(expect.arrayContaining([
      { stage: 'r2', reason: 'the public bucket holds 4 object(s) outside every approved event photo folder', resumable: false },
      { stage: 'r2', reason: 'the public bucket holds 1 photo object(s) of events outside this extraction', resumable: false },
      { stage: 'r2', reason: 'the R2 listing did not complete, so no object was HEADed', resumable: false },
    ]))
    for (const k of ['stray-root.txt', 'certificates/', 'branding/logo.png', '/original/', 'race-zz']) expect(JSON.stringify(out)).not.toContain(k)   // counted, never recorded
  })
  it('an O-2 stray inside an approved folder is recorded from the listing, never put in B, never HEADed', async () => {
    const nested = 'events/race-a-Ab12/photos/medium/nested/x.jpg'
    const s = await setup({ extraPublic: [obj(nested)] })
    const out = await extract(s)
    expect(s.phase.calls).toHaveLength(1)
    expect(s.phase.calls[0]).not.toContain(nested)
    expect(s.double.heads().some(r => r.key === nested)).toBe(false)
    expect(out.findings).toContainEqual(expect.objectContaining({ code: 'OUTSIDE_ALLOW_LIST', collection: STRAY_FINDING_COLLECTION }))
    expect(out.objects.public.find(o => o.key === nested)).toMatchObject({ contentType: null })
  })
  it('a whole-bucket listing beyond the record limit: incomplete; no B; no HEAD', async () => {
    const s = await setup({ limits: { maxRecords: 1100 }, extraPublic: Array.from({ length: 1200 }, (_, i) => obj(`zz-bulk/${String(i).padStart(5, '0')}.bin`)) })
    const out = await extract(s)
    expect(out.incomplete).toContainEqual({ stage: 'r2', reason: 'the whole public bucket listing exceeded 1100 keys and was not completed', resumable: false })
    expect(validateDataset(JSON.parse(JSON.stringify(out))).ok).toBe(true)                // a publishable (signed-valid) dataset
    expect(s.double.lists().filter(r => r.query.prefix === '').length).toBe(2)
    expect(s.phase.calls).toEqual([]); expect(s.double.heads()).toEqual([])
  })
  it('a failed or malformed listing: incomplete; no B; no HEAD', async () => {
    const s = await setup({ fault: (_n, r) => (r.method === 'GET' && r.query.prefix === 'events/race-a-Ab12/photos/medium/' ? { body: '<!DOCTYPE x><ListBucketResult/>' } : null) })
    const out = await extract(s)
    expect(out.errors).toContainEqual({ stage: 'r2', where: 'public:<list>', cause: 'INVALID_RESPONSE' })
    expect(out.incomplete).toContainEqual({ stage: 'r2', reason: 'public listing failed for event race-a-Ab12', resumable: false })
    expect(s.phase.calls).toEqual([]); expect(s.double.heads()).toEqual([])
  })
  it('a refused B (an extra key) stops the stage before ANY HEAD; the session is closed', async () => {
    const extra = 'events/race-a-Ab12/photos/medium/99999999-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
    const s = await setup({ bundleB: k => bundle2([...k, extra]).text })
    const e = await extract(s).then(() => null, x => x)
    expect(e).toBeInstanceOf(R2SessionRefusal)
    expect(e.reasons.join()).toMatch(/beyond the exact keys/)
    expect(s.double.heads()).toEqual([])
    expect(() => s.session.assertCallable('privateHead', s.clock.t)).toThrow(/closed/)
    noLeak(e, e.message)
  })
  it('a refused B (missing a discovered key) stops the stage before ANY HEAD', async () => {
    const s = await setup({ bundleB: k => bundle2(k.slice(1)).text })
    await expect(extract(s)).rejects.toBeInstanceOf(R2SessionRefusal)
    expect(s.double.heads()).toEqual([])
  })
})

describe('WP-7 · 401/403 from A, B or C stop the stage; transient retry; 404; timeouts; expiry floor', () => {
  it.each([
    ['A: 401 at the first request', (n: number) => n === 1, 401, 'listing'],
    ['A: 403 during the whole-bucket listing', (_n: number, r: any) => r.method === 'GET' && r.query.prefix === '', 403, 'listing'],
    ['C: 403 at the first private HEAD', (_n: number, r: any) => r.method === 'HEAD' && r.bucket === PRIV, 403, 'private HEAD'],
    ['C: 401 at the 3rd private HEAD', (() => { let k = 0; return (_n: number, r: any) => r.method === 'HEAD' && r.bucket === PRIV && ++k === 3 })(), 401, 'private HEAD'],
    ['B: 403 at the first public HEAD', (_n: number, r: any) => r.method === 'HEAD' && r.bucket === PUBB, 403, 'public HEAD'],
    ['B: 401 at the 2nd public HEAD', (() => { let k = 0; return (_n: number, r: any) => r.method === 'HEAD' && r.bucket === PUBB && ++k === 2 })(), 401, 'public HEAD'],
  ] as const)('%s → R2CredentialRevokedError; never retried; nothing after it', async (_l, hit, status, label) => {
    let stopAt = -1
    const s = await setup({ fault: (n, r) => { if (stopAt === -1 && hit(n, r)) { stopAt = n; return status } return null } })
    const e = await extract(s).then(() => null, x => x)
    expect(e).toBeInstanceOf(R2CredentialRevokedError)
    expect(e.message).toMatch(new RegExp(`R2 ${label} credential was rejected \\(HTTP ${status}\\).*Firestore checkpoint`))
    expect(s.double.requests.length).toBe(stopAt)                                     // immediate: no retry, no next call
    noLeak(e, e.message)
  })
  it('transient 503s are retried (bounded) and recover with exactly the clean result', async () => {
    const clean = await extract(await setup())
    let target = ''
    let failures = 0
    const s = await setup({ fault: (_n, r) => (r.method === 'HEAD' && r.bucket === PRIV && r.key === target && failures++ < 2 ? 503 : null) })
    target = s.keys[0]
    const out = await extract(s)
    expect(out.errors).toEqual([])
    expect(out.extraction.r2.state).toBe('complete')
    expect(s.double.heads().filter(r => r.bucket === PRIV && r.key === target).map(r => r.status)).toEqual([503, 503, 200])
    expect(out.objects.private.length).toBe(clean.objects.private.length)
  })
  it.each([
    ['503 every time', 503, 'HTTP_503'],
    ['429 every time', 429, 'HTTP_429'],
    ['a network failure every time', 'network', 'UNAVAILABLE'],
  ] as const)('exhaustion (%s): 3 attempts, then the recorded cause and non-resumable incompleteness', async (_l, fault, cause) => {
    let target = ''
    const s = await setup({ fault: (_n, r) => (r.method === 'HEAD' && r.bucket === PRIV && r.key === target ? fault : null) })
    target = s.keys[0]
    const out = await extract(s)
    expect(s.double.heads().filter(r => r.bucket === PRIV && r.key === target)).toHaveLength(3)
    expect(out.errors).toContainEqual({ stage: 'r2', where: 'private:<head>', cause })
    expect(out.incomplete).toContainEqual({ stage: 'r2', reason: 'a private source object could not be inspected', resumable: false })
    expect(isDatasetComplete(out)).toBe(false)
  })
  it('a timeout cancels the request, is retried, and exhausts as TIMEOUT', async () => {
    let target = ''
    const s = await setup({ timeoutMs: 40, fault: (_n, r) => (r.method === 'HEAD' && r.bucket === PRIV && r.key === target ? 'hang' : null) })
    target = s.keys[1]
    const out = await extract(s)
    expect(out.errors).toContainEqual({ stage: 'r2', where: 'private:<head>', cause: 'TIMEOUT' })
    expect(s.double.heads().filter(r => r.bucket === PRIV && r.key === target)).toHaveLength(3)
  })
  it('404 is an observation (missing object), not an error; a redirect is never followed (recorded, not retried)', async () => {
    let target = ''
    const s = await setup({ fault: (_n, r) => (r.method === 'HEAD' && r.bucket === PRIV && r.key === target ? 301 : null) })
    target = s.keys[2]
    const out = await extract(s)
    expect(out.errors).toEqual([{ stage: 'r2', where: 'private:<head>', cause: 'REDIRECT_REFUSED' }])
    expect(s.double.heads().filter(r => r.bucket === PRIV && r.key === target)).toHaveLength(1)
    expect(s.double.requests.filter(r => r.status === 404).length).toBe(1)
  })
  it('the per-call expiry floor: once a credential has < 30 s left, the stage stops BEFORE sending', async () => {
    const s = await setup()
    const real = s.double.fetchImpl
    let sent = 0
    s.client = createR2S3MetadataSource({
      target: { kind: 'loopback-double', hostPort: '127.0.0.1:9', sign: s.sign }, session: s.session, timeoutMs: 5000, now: () => s.clock.t,
      fetchImpl: (async (...a: Parameters<typeof fetch>) => { if (++sent === 4) s.clock.t = s.session.expiresAtMs('list')! - 29_000; return real(...a) }) as typeof fetch,
    })
    const e = await extract(s).then(() => null, x => x)
    expect(e).toBeInstanceOf(R2CredentialRevokedError)
    expect(e.message).toMatch(/listing credential is about to expire/)
    expect(s.double.requests).toHaveLength(4)
  })
})

// ═══ 5. one real loopback socket ══════════════════════════════════════════════
describe('WP-7 · over a real 127.0.0.1 socket (global fetch, manual redirects, signed headers)', () => {
  const servers: http.Server[] = []
  afterAll(async () => { for (const sv of servers) await new Promise(r => sv.close(r)) })
  it('LIST (A), private HEAD (C) and public HEAD (B) round-trip; every signature verifies; a 302 is not followed', async () => {
    const s = await setup()
    let redirectHits = 0
    let redirectNext = false
    const server = http.createServer(async (req, res) => {
      if (req.url === '/elsewhere') { redirectHits++; res.writeHead(200).end(); return }
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) if (k === 'authorization' || k.startsWith('x-amz-')) headers[k] = String(v)
      const r = await s.double.fetchImpl(`http://${req.headers.host}${req.url}`, { method: req.method, headers, redirect: 'manual' })
      if (redirectNext) { redirectNext = false; res.writeHead(302, { location: '/elsewhere' }).end(); return }
      const h: Record<string, string> = {}
      r.headers.forEach((v, k) => { h[k] = v })
      res.writeHead(r.status, h)
      res.end(req.method === 'HEAD' ? undefined : Buffer.from(await r.arrayBuffer()))
    })
    servers.push(server)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    const client = createR2S3MetadataSource({ target: { kind: 'loopback-double', hostPort: `127.0.0.1:${port}`, sign: loopbackSigner(s.minted, `127.0.0.1:${port}`) }, session: s.session, timeoutMs: 5000, now: () => s.clock.t })
    const page = await client.list('public', '', null, 1000)
    expect(page.items.map(i => i.key)).toEqual(s.model.public.map(o => o.key).sort())
    expect(await client.head('private', s.keys[0])).toMatchObject({ key: s.keys[0], contentType: 'image/jpeg', lastModified: null })
    const pub = s.model.public[0].key
    { const b2 = bundle2([pub]); s.minted.push(b2); s.session.installPublicHead({ blob: b2.text, approvedKeys: [pub], nowMs: s.clock.t }) }
    expect(await client.head('public', pub)).toMatchObject({ key: pub })
    redirectNext = true
    const e = await client.head('private', s.keys[1]).then(() => null, x => x)
    expect(e).toBeInstanceOf(R2RequestError); expect(e.code).toBe('REDIRECT_REFUSED')
    expect(redirectHits).toBe(0)
    expect(s.double.requests.map(r => r.credential)).toEqual(['list', 'privateHead', 'publicHead', 'privateHead'])
    expect(s.double.signatureFailures).toEqual([])
  })
})

// ═══ 6. F-2 — cancellation (Ctrl-C) ═══════════════════════════════════════════
describe('F-2 · cancellation: no further R2 call once it is observed; nothing returned', () => {
  /** Runs the stage with an abort fired from inside the stand-in when `when` matches (that request is still answered). */
  const run = async (when: (n: number, r: { method: string; query: Record<string, string> }) => boolean, extra: Parameters<typeof setup>[0] = {}) => {
    const c = new AbortController()
    let firedAt = -1
    const s = await setup({ ...extra, signal: c.signal, fault: (n, r) => { if (firedAt === -1 && when(n, r)) { firedAt = n; c.abort() } return extra.fault?.(n, r) ?? null } })
    const e = await extract(s).then(() => null, x => x)
    return { s, e, firedAt }
  }
  it('during the listing: the next LIST is never sent; no B; no HEAD', async () => {
    const { s, e, firedAt } = await run(n => n === 3)
    expect(e).toBeInstanceOf(R2ExtractionCancelled)
    expect(s.double.requests).toHaveLength(firedAt)
    expect(s.double.heads()).toEqual([])
    expect(s.phase.calls).toEqual([])
  })
  it('between the listing and B: the last LIST completes, B is never requested, nothing is HEADed', async () => {
    const { s, e } = await run((_n, r) => r.method === 'GET' && r.query.prefix === '')
    expect(e).toBeInstanceOf(R2ExtractionCancelled)
    expect(s.double.requests.every(r => r.method === 'GET')).toBe(true)
    expect(s.phase.calls).toEqual([])
    expect(s.session.credential('publicHead')).toBeNull()
  })
  it('during the HEAD phase: no HEAD after the one in flight', async () => {
    let heads = 0
    const { s, e, firedAt } = await run((_n, r) => r.method === 'HEAD' && ++heads === 4)
    expect(e).toBeInstanceOf(R2ExtractionCancelled)
    expect(s.double.requests).toHaveLength(firedAt)
    expect(s.double.heads()).toHaveLength(4)
  })
  it('during the LAST call: the stage still returns nothing (checked before returning)', async () => {
    const clean = await setup()
    await extract(clean)
    const total = clean.double.requests.length
    const { s, e } = await run(n => n === total)
    expect(e).toBeInstanceOf(R2ExtractionCancelled)
    expect(s.double.requests).toHaveLength(total)
  })
  it('an IN-FLIGHT request is cancelled at once (not after the 5 s timeout) and never retried', async () => {
    const c = new AbortController()
    let target = ''
    const s = await setup({ signal: c.signal, timeoutMs: 5_000, fault: (_n, r) => (r.method === 'HEAD' && r.key === target ? (setTimeout(() => c.abort(), 30), 'hang') : null) })
    target = s.keys[0]
    const t0 = Date.now()
    const e = await extract(s).then(() => null, x => x)
    expect(e).toBeInstanceOf(R2ExtractionCancelled)
    expect(Date.now() - t0).toBeLessThan(2_000)
    expect(s.double.heads().filter(r => r.key === target)).toHaveLength(1)
    expect(s.double.requests.at(-1)!.key).toBe(target)
  })
  it('an already-cancelled run sends nothing; the client refuses to send after cancellation (CANCELLED, not retried)', async () => {
    const c = new AbortController(); c.abort()
    const s = await setup({ signal: c.signal })
    await expect(extract(s)).rejects.toBeInstanceOf(R2ExtractionCancelled)
    const e = await s.client.list('public', '', null, 10).then(() => null, x => x)
    expect(e).toBeInstanceOf(R2RequestError); expect(e.code).toBe('CANCELLED')
    expect(s.double.requests).toEqual([])
  })
  it('a closed session (the CLI closes it on Ctrl-C) refuses every credential and B, sending nothing', async () => {
    const s = await setup()
    s.session.close(); s.session.close()                                            // idempotent
    for (const role of ['list', 'privateHead', 'publicHead'] as const) expect(() => s.session.assertCallable(role, s.clock.t)).toThrow(/session was closed/)
    expect(await s.client.head('private', s.keys[0]).then(() => null, x => x)).toBeInstanceOf(R2CredentialRevokedError)
    expect(() => s.session.installPublicHead({ blob: bundle2([s.model.public[0].key]).text, approvedKeys: [s.model.public[0].key], nowMs: s.clock.t })).toThrow(/closed/)
    expect(s.double.requests).toEqual([])
  })
})

// ═══ 7. L6 — every F-4 incompleteness condition stops the gated stage before B and before any HEAD ═══
describe('L6 · the incompleteness gate: each listing condition → no B, no HEAD (production gate, unchanged)', () => {
  const GATE = { stage: 'r2', reason: 'the R2 listing did not complete, so no object was HEADed', resumable: false }
  /** The gate's observable contract: the HEAD phase is never entered; zero HEADs; B never installed; stopped; publishable. */
  const assertGated = (s: Setup, out: SanitizedDataset, reason: string | RegExp) => {
    expect(s.phase.calls).toEqual([])
    expect(s.double.heads()).toEqual([])
    expect(s.session.credential('publicHead')).toBeNull()
    expect(out.extraction.r2.state).toBe('stopped')
    expect(isDatasetComplete(out)).toBe(false)
    expect(out.incomplete).toContainEqual(GATE)
    expect(out.incomplete.some(i => i.stage === 'r2' && (typeof reason === 'string' ? i.reason === reason : reason.test(i.reason)))).toBe(true)
    expect(validateDataset(JSON.parse(JSON.stringify(out))).ok).toBe(true)
    expect(s.double.requests.every(r => r.method === 'GET' && r.credential === 'list')).toBe(true)
  }
  const uuidKey = (i: number) => `events/race-a-Ab12/photos/medium/${String(900 + i).padStart(8, '0')}-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg`

  it('an UNSAFE listed key (never echoed, never HEADed)', async () => {
    const unsafe = 'events/race-a-Ab12/photos/medium/../x.jpg'
    const s = await setup({ extraPublic: [obj(unsafe)] })
    const out = await extract(s)
    assertGated(s, out, 'a listed public key of event race-a-Ab12 is unsafe and was not inspected')
    expect(JSON.stringify(out)).not.toContain('../x.jpg')
  })
  it('PER-PREFIX truncation (more listed objects than maxObjectsPerPrefix)', async () => {
    const s = await setup({ limits: { maxObjectsPerPrefix: 2 }, extraPublic: [uuidKey(1), uuidKey(2), uuidKey(3)].map(k => ({ ...obj(k), contentType: 'image/jpeg' })) })
    const out = await extract(s)
    assertGated(s, out, 'public listing truncated for event race-a-Ab12 (2)')
  })
  it('the RECORD LIMIT reached while recording listed strays', async () => {
    const base = await firestoreComplete()
    const records = base.records.galleries.length + base.records.events.length + base.records.mediaSettings.length + base.records.mediaAssets.length
    const strays = ['nested/a.jpg', 'nested/b.jpg'].map(n => obj(`events/race-a-Ab12/photos/medium/${n}`))
    const s = await setup({ limits: { maxRecords: records + 1 }, extraPublic: strays })
    const out = await extract(s)
    assertGated(s, out, `record limit reached (${records + 1})`)
    expect(out.objects.public).toHaveLength(1)                                      // the first stray fitted; the second did not
  })
  it('the WHOLE-BUCKET listing fails (non-transient)', async () => {
    const s = await setup({ fault: (_n, r) => (r.method === 'GET' && r.query.prefix === '' ? 400 : null) })
    const out = await extract(s)
    assertGated(s, out, 'the whole public bucket listing failed')
    expect(out.errors).toContainEqual({ stage: 'r2', where: 'public:<list-all>', cause: 'HTTP_400' })
  })
  it('a PER-EVENT listing exhausts its retries (503 every time)', async () => {
    const s = await setup({ fault: (_n, r) => (r.method === 'GET' && r.query.prefix === 'events/race-a-Ab12/photos/medium/' ? 503 : null) })
    const out = await extract(s)
    assertGated(s, out, 'public listing failed for event race-a-Ab12')
    expect(out.errors).toContainEqual({ stage: 'r2', where: 'public:<list>', cause: 'HTTP_503' })
    expect(s.double.lists().filter(r => r.query.prefix === 'events/race-a-Ab12/photos/medium/')).toHaveLength(3)
  })
  it('an event SLUG that cannot form a public prefix (valid as a document id, invalid as a slug)', async () => {
    const w = buildExtractionWorld([
      { slug: 'race-a-Ab12', eventId: 'evA', uid: 'org1', galleries: ['g01'], assets: [{ publish: ['medium', 'thumbnail'], confirm: ['medium', 'thumbnail'] }] },
      { slug: 'race.dot', eventId: 'evD', uid: 'org2', galleries: ['g02'], assets: [{}] },
    ])
    const s = await setup({ world: w })
    const out = await extract(s)
    assertGated(s, out, 'an event slug cannot form a public prefix')
  })
  it('control: the same stand-in with no condition enters the HEAD phase (the gate, not the fixture, blocks above)', async () => {
    const s = await setup()
    const out = await extract(s)
    expect(s.phase.calls).toHaveLength(1)
    expect(s.double.heads().length).toBeGreaterThan(0)
    expect(out.incomplete).not.toContainEqual(GATE)
  })
})

// ═══ 8. L4 — a 401/403 from ANY credential closes the whole session at once (defence in depth) ═══
describe('L4 · 401/403 closes every credential of the session immediately', () => {
  it.each([
    ['A (listing)', (_n: number, r: { method: string }) => r.method === 'GET'],
    ['C (private HEAD)', (_n: number, r: { method: string; bucket: string }) => r.method === 'HEAD' && r.bucket === PRIV],
    ['B (public HEAD)', (_n: number, r: { method: string; bucket: string }) => r.method === 'HEAD' && r.bucket === PUBB],
  ] as const)('%s rejected → R2CredentialRevokedError and the session is closed for all three credentials', async (_l, hit) => {
    let fired = false
    const s = await setup({ fault: (n, r) => (!fired && hit(n, r as never) ? ((fired = true), 403) : null) })
    await expect(extract(s)).rejects.toBeInstanceOf(R2CredentialRevokedError)
    for (const role of ['list', 'privateHead', 'publicHead'] as const) expect(() => s.session.assertCallable(role, s.clock.t)).toThrow(/session was closed/)
    const before = s.double.requests.length
    expect(await s.client.list('public', '', null, 10).then(() => null, x => x)).toBeInstanceOf(R2CredentialRevokedError)
    expect(s.double.requests).toHaveLength(before)                                   // nothing more is sent
  })
})
