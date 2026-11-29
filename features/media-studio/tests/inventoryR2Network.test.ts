// P2.3 WP-7 (W7-i) — the R2 network policy (r2NetworkPolicy.ts) and its integration into the WP-3 network guard
// (productionNetworkPolicy.ts / inventoryGuards.ts). OFFLINE: pure policy tests and a CHILD-PROCESS probe
// (fixtures/r2ProductionGuardProbe.ts) that installs the real guard WITH an R2 block over a recording stub fetch and a
// fake non-public resolver — so no request ever reaches a real service. Proven here:
//   • ONE R2 host per process (the pinned account), separate from the Google hosts (whose list and O-4 check are
//     unchanged); approved R2 shapes only — HEAD of canonical photo keys in the two pinned buckets, ListObjectsV2 of the
//     public bucket with encoding-type=url — and nothing else (methods, bodies, buckets, parameters, hosts, ports…);
//   • credential confinement both ways: a Google token never goes to R2; an AWS4 signature or a session token never goes
//     to a Google (or any other) host; a profile without an R2 block reaches no R2 host at all;
//   • TLS to the R2 host: 443, servername === host, verification never disabled or replaced; the REAL undici fetch
//     passes the TLS rule and is then stopped by the connection's own DNS (public addresses only);
//   • productionR2Fetch: the guard's own fetch, for exactly the pinned R2 block; one install per process;
//   • the existing Google/Firebase verdicts are identical with or without the R2 block.

import { beforeAll, describe, expect, it } from 'vitest'
import path from 'node:path'
import {
  R2_EMPTY_PAYLOAD_SHA256, R2_NETWORK_PRODUCTION_BUCKETS, R2_REQUEST_HEADER_NAMES, checkR2TlsTarget, isR2SigV4Authorization, evaluateR2NetworkRequest, isAws4Authorization, r2NetworkHost, r2NetworkTargetFromFlags,
  validateR2NetworkTarget, type R2GuardedRequest, type R2NetworkTarget,
} from '@/features/media-studio/inventory/r2NetworkPolicy'
import {
  PRODUCTION_NETWORK_HOSTS, checkTlsTarget, evaluateProductionRequest, validateNetworkTarget, type GuardedRequest,
} from '@/features/media-studio/inventory/productionNetworkPolicy'
import { INVENTORY_FIRESTORE_HOSTS } from '@/features/media-studio/inventory/extraction/production/productionAccessPolicy'
import { PRODUCTION_R2_BUCKETS } from '@/features/media-studio/inventory/extraction/production/r2AccessPolicy'
import { PRODUCTION_ACTIVATION } from '@/features/media-studio/inventory/productionActivation'
import { runInventoryCli } from './helpers/integrityTestKey'
import { inventoryNodeSupported as nodeSupportedForGuards } from '@/features/media-studio/inventory/inventoryGuards'
// RD-STORAGE Commit 1 — the guard refuses to install on Node < 22.15 (module.registerHooks); skip, do not fail.
const NODE_OK = nodeSupportedForGuards()

/* eslint-disable @typescript-eslint/no-explicit-any */
const ACCOUNT = '0123456789abcdef0123456789abcdef'
const OTHER = 'fedcba9876543210fedcba9876543210'
const HOST = `${ACCOUNT}.r2.cloudflarestorage.com`
const R2: R2NetworkTarget = Object.freeze({ environment: 'rehearsal', accountId: ACCOUNT, privateBucket: 'emu-private-assets', publicBucket: 'emu-public-assets' })
const PROJECT = 'registerdesk-sim1'
const TARGET = { projectId: PROJECT, databaseId: '(default)', r2: R2 }
const NO_R2 = { projectId: PROJECT, databaseId: '(default)' }
const KEY = 'events/race-a-Ab12/photos/medium/00000001-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
const LIST = `https://${HOST}/emu-public-assets?list-type=2&encoding-type=url&prefix=&max-keys=1000`
const AUTH = `AWS4-HMAC-SHA256 Credential=SENTINELPROBEKEY0000000000000001/20261124/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=${'a'.repeat(64)}`
/** The four headers the S3 client signs and sends (names only — what the guard reports). */
const SIGNED_NAMES = ['authorization', 'x-amz-content-sha256', 'x-amz-date', 'x-amz-security-token']
const req = (url: string, o: Partial<R2GuardedRequest> = {}): R2GuardedRequest => ({ url, method: 'GET', redirect: 'manual', hasSignal: true, authorization: AUTH, hasSecurityToken: true, hasBody: false, headerNames: SIGNED_NAMES, contentSha256: R2_EMPTY_PAYLOAD_SHA256, ...o })
const greq = (url: string, o: Partial<GuardedRequest> = {}): GuardedRequest => ({ url, method: 'GET', redirect: 'manual', hasSignal: true, authorization: AUTH, hasAmzSecurityToken: true, hasBody: false, headerNames: SIGNED_NAMES, amzContentSha256: R2_EMPTY_PAYLOAD_SHA256, ...o })

describe.skipIf(!NODE_OK)('W7-i · the R2 network target (pinned before any credential)', () => {
  it('accepts exactly a 32-hex account and two distinct, environment-appropriate buckets', () => {
    expect(validateR2NetworkTarget(R2)).toBeNull()
    expect(validateR2NetworkTarget({ environment: 'production', accountId: ACCOUNT, privateBucket: 'registerdesk-assets', publicBucket: 'registerdesk-public' })).toBeNull()
    for (const [t, msg] of [
      [{ ...R2, accountId: 'ABCDEF' }, /32 lowercase hexadecimal/], [{ ...R2, accountId: HOST }, /32 lowercase hexadecimal/],
      [{ ...R2, environment: 'production' }, /exactly the production/], [{ ...R2, privateBucket: 'registerdesk-assets' }, /never use a production bucket/],
      [{ ...R2, publicBucket: R2.privateBucket }, /must differ/], [{ ...R2, publicBucket: 'Bad_Bucket' }, /public bucket name/],
      [{ ...R2, extra: 1 }, /exactly its environment/], [{ ...R2, environment: 'staging' }, /production or rehearsal/], [null, /malformed/], ['x', /malformed/],
    ] as const) expect(validateR2NetworkTarget(t), JSON.stringify(t)).toMatch(msg)
  })
  it('the guard\'s production bucket names are exactly the access policy\'s (checked at load as well)', () => {
    expect({ ...R2_NETWORK_PRODUCTION_BUCKETS }).toEqual({ ...PRODUCTION_R2_BUCKETS })
  })
  it('from CLI flags: production names the account only; a rehearsal names its own buckets; nothing is inferred', () => {
    expect(r2NetworkTargetFromFlags({ environment: 'production', account: ACCOUNT })).toEqual({ ok: true, target: { environment: 'production', accountId: ACCOUNT, privateBucket: 'registerdesk-assets', publicBucket: 'registerdesk-public' } })
    expect(r2NetworkTargetFromFlags({ environment: 'rehearsal', account: ACCOUNT, privateBucket: R2.privateBucket, publicBucket: R2.publicBucket })).toEqual({ ok: true, target: R2 })
    for (const [f, msg] of [
      [{ environment: 'production' }, /--r2-account is required/], [{ environment: 'rehearsal' }, /--r2-account is required/],
      [{ environment: 'production', account: ACCOUNT, privateBucket: 'x-y-z' }, /are refused/],
      [{ environment: 'rehearsal', account: ACCOUNT, publicBucket: R2.publicBucket }, /needs --r2-private-bucket and --r2-public-bucket/],
      [{ environment: 'rehearsal', account: 'nope', privateBucket: R2.privateBucket, publicBucket: R2.publicBucket }, /32 lowercase hexadecimal/],
      [{ environment: 'simulation', account: ACCOUNT }, /production or rehearsal/],
    ] as const) {
      const r = r2NetworkTargetFromFlags(f as any)
      expect(r.ok, JSON.stringify(f)).toBe(false)
      if (!r.ok) expect(r.error).toMatch(msg)
    }
  })
})

describe.skipIf(!NODE_OK)('W7-i · R2 request rules (structure; the client adds the exact key sets)', () => {
  it('permits exactly: HEAD of a canonical photo key in either pinned bucket; ListObjectsV2 of the public bucket with encoding-type=url', () => {
    for (const [r, purpose] of [
      [req(`https://${HOST}/emu-private-assets/${KEY}`, { method: 'HEAD' }), 'r2 head'],
      [req(`https://${HOST}/emu-public-assets/${KEY}`, { method: 'HEAD' }), 'r2 head'],
      [req(`https://${HOST}:443/emu-public-assets/${KEY}`, { method: 'HEAD' }), 'r2 head'],
      [req(LIST), 'r2 list'],
      [req(`https://${HOST}/emu-public-assets?list-type=2&encoding-type=url&prefix=events%2Frace-a-Ab12%2Fphotos%2Fthumbnail%2F&max-keys=1&continuation-token=a%2B%2F%3D`), 'r2 list'],
      [req(`https://${HOST}/emu-public-assets?max-keys=10&prefix=&encoding-type=url&list-type=2`), 'r2 list'],
    ] as const) expect(evaluateR2NetworkRequest(r, R2), r.url).toEqual({ ok: true, host: HOST, purpose })
  })
  it.each([
    ['another account', req(LIST.replace(ACCOUNT, OTHER)), /exactly the approved account endpoint/],
    ['a jurisdiction host', req(LIST.replace(HOST, `${ACCOUNT}.eu.r2.cloudflarestorage.com`)), /exactly the approved account endpoint/],
    ['a virtual-hosted bucket', req(`https://emu-public-assets.${HOST}/${KEY}`, { method: 'HEAD' }), /exactly the approved account endpoint/],
    ['r2.dev', req(`https://pub-1.r2.dev/${KEY}`, { method: 'HEAD' }), /exactly the approved account endpoint/],
    ['http', req(LIST.replace('https:', 'http:')), /only https/],
    ['port 8443', req(LIST.replace(HOST, `${HOST}:8443`)), /exactly the approved account endpoint/],
    ['an uppercase host', req(LIST.replace(HOST, HOST.toUpperCase())), /exactly the approved account endpoint/],
    ['a trailing dot', req(LIST.replace(HOST, `${HOST}.`)), /exactly the approved account endpoint/],
    ['user-info', req(LIST.replace(HOST, `u@${HOST}`)), /exactly the approved account endpoint/],
    ['a fragment', req(`${LIST}#f`), /fragment/],
    ['a dot segment', req(`https://${HOST}/emu-public-assets/events/../x.jpg`, { method: 'HEAD' }), /dot segments/],
    ['an encoded dot segment', req(`https://${HOST}/emu-public-assets/events/%2E%2E/x.jpg`, { method: 'HEAD' }), /dot segments|canonical/],
    ['a percent-encoded key', req(`https://${HOST}/emu-public-assets/events/a%20b.jpg`, { method: 'HEAD' }), /canonical, unescaped/],
    ['a key outside events/', req(`https://${HOST}/emu-public-assets/certificates/c.pdf`, { method: 'HEAD' }), /canonical, unescaped/],
    ['another bucket', req(`https://${HOST}/registerdesk-assets/${KEY}`, { method: 'HEAD' }), /another bucket/],
    ['a HEAD with a query (presigned)', req(`https://${HOST}/emu-public-assets/${KEY}?X-Amz-Signature=x`, { method: 'HEAD' }), /carries no query/],
    ['GetObject', req(`https://${HOST}/emu-public-assets/${KEY}`), /only the public bucket may be listed/],
    ['list the private bucket', req(LIST.replace('/emu-public-assets?', '/emu-private-assets?')), /only the public bucket/],
    ['PUT', req(`https://${HOST}/emu-public-assets/${KEY}`, { method: 'PUT' }), /only HEAD and ListObjectsV2/],
    ['DELETE', req(`https://${HOST}/emu-public-assets/${KEY}`, { method: 'DELETE' }), /only HEAD and ListObjectsV2/],
    ['POST', req(`https://${HOST}/emu-public-assets?delete`, { method: 'POST' }), /only HEAD and ListObjectsV2/],
    ['a lowercase method', req(`https://${HOST}/emu-public-assets/${KEY}`, { method: 'head' }), /only HEAD and ListObjectsV2/],
    ['a body', req(`https://${HOST}/emu-public-assets/${KEY}`, { method: 'HEAD', hasBody: true }), /never carries a body/],
    ['redirects followed', req(LIST, { redirect: 'follow' }), /redirects must be disabled/],
    ['no signal', req(LIST, { hasSignal: false }), /AbortSignal/],
    ['no authorization', req(LIST, { authorization: null }), /signed with SigV4/],
    ['a Google token', req(LIST, { authorization: 'Bearer ya29.x' }), /signed with SigV4/],
    ['another scope', req(LIST, { authorization: AUTH.replace('/auto/s3/', '/us-east-1/s3/') }), /signed with SigV4/],
    ['another service', req(LIST, { authorization: AUTH.replace('/auto/s3/', '/auto/sts/') }), /signed with SigV4/],
    ['fewer signed headers', req(LIST, { authorization: AUTH.replace(';x-amz-security-token', '') }), /signed with SigV4/],
    ['more signed headers', req(LIST, { authorization: AUTH.replace('host;', 'host;range;') }), /signed with SigV4/],
    ['no session token', req(LIST, { hasSecurityToken: false }), /session token/],
    ['no encoding-type', req(LIST.replace('&encoding-type=url', '')), /encoding-type=url/],
    ['encoding-type=none', req(LIST.replace('encoding-type=url', 'encoding-type=none')), /encoding-type=url/],
    ['list-type=1', req(LIST.replace('list-type=2', 'list-type=1')), /list-type=2/],
    ['a delimiter', req(`${LIST}&delimiter=%2F`), /unapproved or repeated/],
    ['a repeated parameter', req(`${LIST}&prefix=`), /unapproved or repeated/],
    ['a bare parameter', req(`${LIST}&versions`), /malformed/],
    ['max-keys 1001', req(LIST.replace('max-keys=1000', 'max-keys=1001')), /max-keys/],
    ['max-keys 0', req(LIST.replace('max-keys=1000', 'max-keys=0')), /max-keys/],
    ['no prefix', req(LIST.replace('&prefix=', '')), /canonical prefix/],
    ['a broad prefix', req(LIST.replace('prefix=', 'prefix=events%2F')), /per-event rendition folder/],
    ['a raw-slash prefix', req(LIST.replace('prefix=', 'prefix=events/race-a-Ab12/photos/medium/')), /canonical prefix/],
    ['a malformed continuation token', req(`${LIST}&continuation-token=a%2`), /continuation token/],
  ])('refuses %s', (_l, r, msg) => {
    const v = evaluateR2NetworkRequest(r, R2)
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.reason).toMatch(msg)
  })
})

describe.skipIf(!NODE_OK)('W7-i · WP-3 integration: separate host, two-way confinement, Google verdicts unchanged', () => {
  it('the Google host list and its O-4 check are unchanged — the R2 host is never on it', () => {
    expect([...PRODUCTION_NETWORK_HOSTS].sort()).toEqual([...INVENTORY_FIRESTORE_HOSTS].sort())
    expect(PRODUCTION_NETWORK_HOSTS.some(h => h.includes('cloudflarestorage') || h.includes('r2'))).toBe(false)
    expect(r2NetworkHost(ACCOUNT)).toBe(HOST)
  })
  it('with the R2 block: the approved R2 shapes pass EVERY R2 rule, and are then refused only because production is not activated (M-2)', () => {
    for (const [u, o, purpose] of [[LIST, {}, 'r2 list'], [`https://${HOST}/emu-private-assets/${KEY}`, { method: 'HEAD' }, 'r2 head']] as const) {
      expect(evaluateR2NetworkRequest(req(u, o), R2), purpose).toEqual({ ok: true, host: HOST, purpose })
      expect(evaluateProductionRequest(greq(u, o), TARGET), purpose).toEqual({ ok: false, reason: expect.stringMatching(/^Production R2 access is not activated: production execution has not been approved/) })
    }
    expect(validateNetworkTarget(TARGET)).toBeNull()
    expect(validateNetworkTarget({ ...TARGET, r2: { ...R2, accountId: 'x' } as any })).toMatch(/32 lowercase hexadecimal/)
  })
  it('without the R2 block: NO R2 host at all, and an R2 credential goes nowhere', () => {
    const v = evaluateProductionRequest(greq(LIST), NO_R2)
    expect(v.ok).toBe(false)
    expect(evaluateProductionRequest(greq(LIST, { authorization: null, hasAmzSecurityToken: false, headerNames: [] }), NO_R2)).toMatchObject({ ok: false, reason: /not on the approved production host list/ })
  })
  it('confinement both ways: Google token → R2 refused; AWS4 or session token → Google refused; another R2 account refused', () => {
    const root = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)`
    expect(evaluateProductionRequest(greq(LIST, { authorization: 'Bearer ya29.x' }), TARGET)).toMatchObject({ ok: false, reason: /Google access token may be sent only/ })
    expect(evaluateProductionRequest(greq(root, { hasAmzSecurityToken: false }), TARGET)).toMatchObject({ ok: false, reason: /R2 credential .* only to the approved R2 host/ })
    expect(evaluateProductionRequest(greq(root, { authorization: null }), TARGET)).toMatchObject({ ok: false, reason: /R2 credential .* only to the approved R2 host/ })
    expect(evaluateProductionRequest(greq(LIST.replace(ACCOUNT, OTHER)), TARGET)).toMatchObject({ ok: false, reason: /R2 credential .* only to the approved R2 host/ })
    expect(isAws4Authorization(AUTH)).toBe(true)
    expect(isAws4Authorization(' aws4-hmac-sha256 Credential=x')).toBe(true)
    expect(isAws4Authorization('Bearer ya29.x')).toBe(false)
  })
  it('every Google/Firebase verdict is IDENTICAL with or without the R2 block', () => {
    const root = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)`
    const cases: GuardedRequest[] = [
      { url: root, method: 'GET', redirect: 'manual', hasSignal: true, authorization: 'Bearer ya29.x' },
      { url: `${root}/documents/events/race-a-Ab12?mask.fieldPaths=uid`, method: 'GET', redirect: 'manual', hasSignal: true, authorization: 'Bearer ya29.x' },
      { url: `${root}/documents:runQuery`, method: 'POST', redirect: 'manual', hasSignal: true, authorization: 'Bearer ya29.x', hasBody: true },
      { url: 'https://oauth2.googleapis.com/tokeninfo', method: 'POST', redirect: 'manual', hasSignal: true, authorization: null },
      { url: `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}:testIamPermissions`, method: 'POST', redirect: 'manual', hasSignal: true, authorization: 'Bearer ya29.x' },
      { url: `${root}/documents:commit`, method: 'POST', redirect: 'manual', hasSignal: true, authorization: 'Bearer ya29.x' },
      { url: 'https://www.googleapis.com/x', method: 'GET', redirect: 'manual', hasSignal: true, authorization: null },
      { url: root, method: 'GET', redirect: 'follow', hasSignal: true, authorization: null },
      { url: 'https://evil.example/', method: 'GET', redirect: 'manual', hasSignal: true, authorization: 'Bearer ya29.x' },
    ]
    for (const c of cases) expect(evaluateProductionRequest(c, TARGET), c.url).toEqual(evaluateProductionRequest(c, NO_R2))
  })
  it('TLS: the R2 host on 443 with servername === host, verification intact; Google TLS unchanged', () => {
    expect(checkR2TlsTarget({ host: HOST, servername: HOST, port: 443 }, R2)).toBeNull()                         // every R2 TLS rule passes …
    expect(checkTlsTarget({ host: HOST, servername: HOST, port: 443 }, TARGET)).toMatch(/^Production R2 access is not activated/)   // … M-2: but not while locked
    expect(checkTlsTarget({ host: HOST, servername: HOST, port: 443 }, NO_R2)).toMatch(/outside the approved production list/)
    expect(checkTlsTarget({ host: HOST, servername: HOST, port: 443 })).toMatch(/outside the approved production list/)
    expect(checkTlsTarget({ host: `${OTHER}.r2.cloudflarestorage.com`, servername: `${OTHER}.r2.cloudflarestorage.com`, port: 443 }, TARGET)).toMatch(/outside the approved production list/)
    for (const [o, msg] of [
      [{ host: HOST, servername: 'evil.example', port: 443 }, /server name/], [{ host: HOST, servername: HOST, port: 444 }, /port 443/],
      [{ host: HOST, servername: HOST, port: 443, rejectUnauthorized: false }, /never be disabled/], [{ host: HOST, servername: HOST, port: 443, ca: 'x' }, /trust store/],
      [{ host: HOST, servername: HOST, port: 443, checkServerIdentity: () => undefined }, /identity check/], [{ host: HOST, servername: HOST, port: 443, pfx: 'x' }, /client certificate/],
    ] as const) expect(checkR2TlsTarget(o as any, R2), JSON.stringify(Object.keys(o))).toMatch(msg)
    for (const h of PRODUCTION_NETWORK_HOSTS) expect(checkTlsTarget({ host: h, servername: h, port: 443 }, TARGET)).toBe(checkTlsTarget({ host: h, servername: h, port: 443 }))
  })
  it('production stays locked', () => {
    expect(PRODUCTION_ACTIVATION).toEqual({ approved: false, approvalRef: null })
  })
})

describe.skipIf(!NODE_OK)('W7-i hardening (M-1, L-2) · one credential per request; the R2 header allow-list', () => {
  const ROOT = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)`
  const BEARER = 'Bearer ya29.AUDIT-GOOGLE-TOKEN'
  const g = (o: Partial<GuardedRequest>) => greq(ROOT, { authorization: BEARER, hasAmzSecurityToken: false, headerNames: ['authorization'], amzContentSha256: null, ...o })
  it('M-1: duplicate Authorization names (any case, any order) are refused on EVERY host — R2 and Google alike', () => {
    for (const names of [['authorization', 'authorization'], [...SIGNED_NAMES, 'authorization']]) {
      expect(evaluateProductionRequest(greq(LIST, { headerNames: names }), TARGET), names.join()).toMatchObject({ ok: false, reason: /duplicate Authorization/ })
      expect(evaluateProductionRequest(g({ headerNames: names }), TARGET), names.join()).toMatchObject({ ok: false, reason: /duplicate Authorization/ })
      expect(evaluateProductionRequest(g({ headerNames: names }), NO_R2), names.join()).toMatchObject({ ok: false, reason: /duplicate Authorization/ })
    }
    expect(evaluateProductionRequest(greq(LIST, { headerNames: [...SIGNED_NAMES, 'x-amz-security-token'] }), TARGET)).toMatchObject({ ok: false, reason: /duplicate session-token/ })
  })
  it('M-1: a MERGED or mixed Authorization value (as a Headers instance would carry it) is refused — in both directions', () => {
    expect(evaluateProductionRequest(greq(LIST, { authorization: `${AUTH}, ${BEARER}` }), TARGET)).toMatchObject({ ok: false, reason: /exactly one credential/ })
    expect(evaluateProductionRequest(g({ authorization: `${BEARER}, ${AUTH}` }), TARGET)).toMatchObject({ ok: false, reason: /exactly one credential/ })
    expect(evaluateProductionRequest(g({ authorization: `${BEARER}, ${AUTH}` }), NO_R2)).toMatchObject({ ok: false, reason: /exactly one credential/ })
    for (const a of ['Bearer a, Bearer b', 'Basic dXNlcjpwYXNz', 'Bearer', 'AWS4-HMAC-SHA256 Credential=x']) {
      expect(evaluateProductionRequest(g({ authorization: a }), TARGET).ok, a).toBe(false)
    }
    expect(isR2SigV4Authorization(AUTH)).toBe(true)
    expect(isR2SigV4Authorization(`${AUTH}, ${BEARER}`)).toBe(false)
  })
  it('M-1: unreadable header shapes are refused; any x-amz-* header goes ONLY to the pinned R2 host', () => {
    expect(evaluateProductionRequest(g({ headerNames: null }), TARGET)).toMatchObject({ ok: false, reason: /plain record, an array of pairs or a Headers instance/ })
    for (const n of ['x-amz-date', 'x-amz-content-sha256', 'x-amz-security-token', 'x-amz-anything']) {
      expect(evaluateProductionRequest(g({ headerNames: ['authorization', n] }), TARGET), n).toMatchObject({ ok: false, reason: /only to the approved R2 host/ })
    }
  })
  it('the Google requests the inventory really sends are unchanged (one bearer, a content type)', () => {
    expect(evaluateProductionRequest(g({}), TARGET)).toMatchObject({ ok: true, host: 'firestore.googleapis.com' })
    expect(evaluateProductionRequest(g({ url: `${ROOT}/documents:runQuery`, method: 'POST', hasBody: true, headerNames: ['authorization', 'content-type'] }), TARGET)).toMatchObject({ ok: true, purpose: 'runQuery' })
    expect(evaluateProductionRequest(g({ url: 'https://oauth2.googleapis.com/tokeninfo', method: 'POST', authorization: null, headerNames: ['content-type'] }), TARGET)).toMatchObject({ ok: true, purpose: 'tokeninfo' })
  })
  it('L-2: an R2 request carries EXACTLY the four signed headers, once each, with the empty-payload hash', () => {
    expect([...R2_REQUEST_HEADER_NAMES]).toEqual(SIGNED_NAMES)
    expect(evaluateR2NetworkRequest(req(LIST, { headerNames: [...SIGNED_NAMES].reverse() }), R2)).toMatchObject({ ok: true })
    for (const [label, o, msg] of [
      ['an extra custom header', { headerNames: [...SIGNED_NAMES, 'x-custom'] }, /exactly the four signed headers/],
      ['a content type', { headerNames: [...SIGNED_NAMES, 'content-type'] }, /exactly the four signed headers/],
      ['a range header', { headerNames: [...SIGNED_NAMES, 'range'] }, /exactly the four signed headers/],
      ['another x-amz header', { headerNames: [...SIGNED_NAMES, 'x-amz-acl'] }, /exactly the four signed headers/],
      ['a second authorization', { headerNames: [...SIGNED_NAMES, 'authorization'] }, /exactly the four signed headers/],
      ['a second session token', { headerNames: [...SIGNED_NAMES, 'x-amz-security-token'] }, /exactly the four signed headers/],
      ['a missing x-amz-date', { headerNames: SIGNED_NAMES.filter(n => n !== 'x-amz-date') }, /exactly the four signed headers/],
      ['no header names', { headerNames: [] }, /exactly the four signed headers/],
      ['UNSIGNED-PAYLOAD', { contentSha256: 'UNSIGNED-PAYLOAD' }, /empty-payload hash/],
      ['another payload hash', { contentSha256: 'a'.repeat(64) }, /empty-payload hash/],
    ] as const) {
      const v = evaluateR2NetworkRequest(req(LIST, o as Partial<R2GuardedRequest>), R2)
      expect(v.ok, label).toBe(false)
      if (!v.ok) expect(v.reason, label).toMatch(msg)
    }
  })
})

describe.skipIf(!NODE_OK)('W7-i · the installed guard WITH its R2 block (child process; recording stub + fake non-public DNS — nothing is contacted)', () => {
  type Row = { outcome: string; reason: string; attempts: number; stubbed: boolean }
  let probe: { controlAttempts: number; totalAttempts: number; stubbedCount: number; stubbed: string[]; carried: Array<{ host: string; google: boolean; aws4: boolean; token: boolean }>; lookups: string[]; results: Record<string, Row>; fatal?: string }
  beforeAll(async () => {
    const repo = process.cwd()
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', JITI_TSCONFIG_PATHS: path.join(repo, 'tsconfig.json') }
    for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'HOME']) if (process.env[k]) env[k] = process.env[k]
    const r = await runInventoryCli(path.join(repo, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs'), repo, 'features/media-studio/tests/fixtures/r2ProductionGuardProbe.ts', [], env)
    probe = JSON.parse(r.stdout.trim().split('\n').pop() || '{}')
    if (probe.fatal || !probe.results) throw new Error(`probe failed: ${probe.fatal ?? r.stderr.slice(0, 500)}`)
  }, 120_000)

  it('the TCP-attempt counter works (positive control), and NOTHING ever opened a connection', () => {
    expect(probe.controlAttempts).toBeGreaterThanOrEqual(1)
    expect(probe.totalAttempts).toBe(0)
    for (const [name, r] of Object.entries(probe.results)) expect(r.attempts, name).toBe(0)
  })
  it('M-2: the approved R2 shapes are BLOCKED while production is not activated (nothing reaches even the stub); Firestore passes, unchanged; every other request is BLOCKED by its own rule', () => {
    const approved = Object.entries(probe.results).filter(([n]) => n.startsWith('approved:'))
    expect(approved).toHaveLength(8)                                                   // W7-i hardening: + the four signed headers as an array and as Headers
    for (const [n, r] of approved) {
      if (n === 'approved: firestore database metadata (R2 block present)') { expect(r, n).toMatchObject({ outcome: 'ALLOWED', stubbed: true }); continue }
      expect(r, n).toMatchObject({ outcome: 'BLOCKED', stubbed: false, attempts: 0, reason: expect.stringMatching(/fetch refused: Production R2 access is not activated/) })
    }
    expect(probe.stubbedCount).toBe(1)
    expect(probe.stubbed.some(u => u.includes('cloudflarestorage'))).toBe(false)
    const refused = Object.entries(probe.results).filter(([n]) => n.startsWith('refused:'))
    expect(refused.length).toBeGreaterThanOrEqual(35)
    for (const [n, r] of refused) { expect(r.outcome, n).toBe('BLOCKED'); expect(r.stubbed, n).toBe(false); expect(r.reason, n).not.toMatch(/not activated/) }   // M-2: each refused by its OWN rule first
    expect(probe.results['refused: Google token to R2'].reason).toMatch(/Google access token may be sent only/)
    expect(probe.results['refused: AWS4 signature to Google'].reason).toMatch(/only to the approved R2 host/)
    expect(probe.results['refused: session token to Google'].reason).toMatch(/only to the approved R2 host/)
    expect(probe.results['refused: r2 another account'].reason).toMatch(/only to the approved R2 host/)
    expect(probe.results['refused: no session token'].reason).toMatch(/session token/)
    expect(probe.results['refused: list without encoding-type'].reason).toMatch(/encoding-type=url/)
    expect(probe.results['refused: redirect follow'].reason).toMatch(/redirects must be disabled/)
    expect(probe.results['refused: dispatcher option'].reason).toMatch(/unapproved option/)
    // no credential value is ever echoed in a refusal
    for (const [n, r] of Object.entries(probe.results)) expect(r.reason, n).not.toMatch(/probe-session-token|SENTINELPROBEKEY|a{64}/)
  })
  it('M-1 through the REAL guard: duplicate or merged Authorization in a record, an array or Headers, either order, either direction — refused', () => {
    const m1 = Object.entries(probe.results).filter(([n]) => n.startsWith('refused: m1 '))
    expect(m1.length).toBe(17)
    for (const [n, r] of m1) {
      expect(r, n).toMatchObject({ outcome: 'BLOCKED', stubbed: false, attempts: 0 })
      expect(r.reason, n).toMatch(/duplicate Authorization|exactly one credential|Google access token may be sent only|only to the approved R2 host|duplicate session-token/)
      expect(r.reason, n).not.toMatch(/ya29|AUDIT-GOOGLE|SENTINELPROBEKEY|probe-session-token/)
    }
    for (const n of ['refused: m1 Google→R2, record, AWS4 first', 'refused: m1 Google→R2, array, AWS4 first', 'refused: m1 AWS4→Google, record, AWS4 first', 'refused: m1 AWS4→Google, array, Google first']) {
      expect(probe.results[n].reason, n).toMatch(/duplicate Authorization/)
    }
    for (const n of ['refused: m1 Google→R2, Headers, AWS4 first', 'refused: m1 AWS4→Google, Headers, Google first']) expect(probe.results[n].reason, n).toMatch(/exactly one credential/)
  })
  it('no credential ever reached an unintended host: nothing Google at R2, nothing AWS4 / session token at Google', () => {
    expect(probe.carried).toHaveLength(probe.stubbedCount)
    for (const c of probe.carried) {
      if (c.host === HOST) expect(c, JSON.stringify(c)).toMatchObject({ google: false })
      else expect(c, JSON.stringify(c)).toMatchObject({ aws4: false, token: false })
    }
    expect(probe.carried.filter(c => c.host === HOST)).toEqual([])                   // M-2: nothing reaches R2 while production is not activated
  })
  it('L-2 through the REAL guard: only the four signed headers reach R2 (record, array or Headers); anything else is refused', () => {
    for (const n of ['approved: r2 list (headers as an array of pairs)', 'approved: r2 list (headers as a Headers instance)']) expect(probe.results[n], n).toMatchObject({ outcome: 'BLOCKED', reason: expect.stringMatching(/not activated/) })   // past every L-2 rule; M-2 lock last
    const l2 = Object.entries(probe.results).filter(([n]) => n.startsWith('refused: l2 '))
    expect(l2.length).toBe(6)
    for (const [n, r] of l2) expect(r, n).toMatchObject({ outcome: 'BLOCKED', stubbed: false, reason: expect.stringMatching(/exactly the four signed headers|empty-payload hash/) })
  })
  it('productionR2Fetch: refused for another R2 block, and — M-2 — refused for the pinned block too while production is not activated', () => {
    expect(probe.results['productionR2Fetch: the pinned target']).toMatchObject({ outcome: 'BLOCKED', reason: expect.stringMatching(/productionR2Fetch refused: The production R2 fetch is not activated/) })
    for (const n of ['productionR2Fetch: another account', 'productionR2Fetch: another bucket', 'productionR2Fetch: another environment']) {
      expect(probe.results[n], n).toMatchObject({ outcome: 'BLOCKED', reason: expect.stringMatching(/another R2 account or bucket/) })
    }
  })
  it('M-2: the REAL undici fetch is refused at the TLS gate (production not activated) — no DNS lookup, no connection; another account fails at TLS', () => {
    expect(probe.results['bypass: real fetch, R2 host → private DNS']).toMatchObject({ outcome: 'BLOCKED', attempts: 0, stubbed: false, reason: expect.stringMatching(/tls\.connect refused: Production R2 access is not activated/) })
    expect(probe.results['bypass: real fetch, another account']).toMatchObject({ outcome: 'BLOCKED', reason: expect.stringMatching(/tls\.connect refused: TLS to a host outside/) })
    expect(probe.lookups).toEqual([])                                                  // M-2: refused before the connection resolves anything
  })
  it('raw TLS to R2: wrong servername, port, disabled verification, custom CA or identity check, another account — refused', () => {
    for (const n of ['tls: r2 servername mismatch', 'tls: r2 port 444', 'tls: r2 verification disabled', 'tls: r2 custom CA', 'tls: r2 custom identity check', 'tls: another account']) {
      expect(probe.results[n], n).toMatchObject({ outcome: 'BLOCKED', attempts: 0 })
    }
    expect(probe.results['tls: r2 verification disabled'].reason).toMatch(/never be disabled/)
    for (const n of ['tls: r2 servername mismatch', 'tls: r2 port 444', 'tls: r2 verification disabled', 'tls: r2 custom CA', 'tls: r2 custom identity check']) expect(probe.results[n].reason, n).not.toMatch(/not activated/)
    expect(probe.results['tls: r2 approved shape (production not activated)']).toMatchObject({ outcome: 'BLOCKED', attempts: 0, reason: expect.stringMatching(/tls\.connect refused: Production R2 access is not activated/) })
  })
  it('the guard is installed once: another R2 block (or none) throws; the same profile is a no-op', () => {
    expect(probe.results['second install: another R2 block']).toMatchObject({ outcome: 'BLOCKED', reason: expect.stringMatching(/installed once per process/) })
    expect(probe.results['second install: without the R2 block']).toMatchObject({ outcome: 'BLOCKED', reason: expect.stringMatching(/installed once per process/) })
    expect(probe.results['second install: the same profile (no-op)'].outcome).toBe('ALLOWED')
  })
})

describe.skipIf(!NODE_OK)('W7-i hardening (B-1, M-2) · with the R2 guard INSTALLED, no route forms or sends a production R2 request (child process; stub + fake DNS)', () => {
  let probe: { activation: { approved: boolean; approvalRef: string | null }; stubbed: string[]; results: Record<string, string>; h1RealCredentialInAnyOutput: boolean; h1Produced: number; fatal?: string }
  beforeAll(async () => {
    const repo = process.cwd()
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', JITI_TSCONFIG_PATHS: path.join(repo, 'tsconfig.json') }
    for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'HOME']) if (process.env[k]) env[k] = process.env[k]
    const r = await runInventoryCli(path.join(repo, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs'), repo, 'features/media-studio/tests/fixtures/r2LockProbe.ts', [], env)
    probe = JSON.parse(r.stdout.trim().split('\n').pop() || '{}')
    if (probe.fatal || !probe.results) throw new Error(`probe failed: ${probe.fatal ?? r.stderr.slice(0, 500)}`)
  }, 120_000)

  it('activation stays off, and NOT ONE request reached even the recording stub', () => {
    expect(probe.activation).toEqual({ approved: false, approvalRef: null })
    expect(probe.stubbed).toEqual([])
  })
  it('B-1: a getter or Proxy target that answers loopback to the lock reads is the loopback double — never production', () => {
    for (const n of ['b1: getter loopback,loopback,production', 'b1: getter loopback,production', 'b1: proxy loopback,loopback,production']) {
      expect(probe.results[n], n).toMatch(/^InventoryTripwireError: .*loopback host:port/)
    }
    expect(probe.results['b1: getter production,loopback (with a loopback host)']).toMatch(/^ProductionNotActivatedError: /)
    expect(probe.results['b1: plain production target']).toMatch(/^ProductionNotActivatedError: /)
  })
  it('M-2: the exported building blocks refuse — no production endpoint, no request signed for a forged or copied endpoint', () => {
    expect(probe.results['m2: resolveR2ProductionEndpoint']).toMatch(/^ProductionNotActivatedError: /)
    for (const n of ['m2: buildR2SignedRequest, a forged production endpoint', 'm2: buildR2SignedRequest, a forged loopback-kind endpoint at R2', 'm2: buildR2SignedRequest, a copy of a minted endpoint']) {
      expect(probe.results[n], n).toMatch(/^InventoryTripwireError: .*signed only for an endpoint resolved by the R2 client/)
    }
    expect(probe.results['m2: loopbackR2Endpoint at the R2 host']).toMatch(/^InventoryTripwireError: .*loopback host:port/)
  })
  it('controls: a minted loopback endpoint still signs, and the production profile refuses to send it; productionR2Fetch is only the guard\'s own fetch', () => {
    expect(probe.results['control: buildR2SignedRequest, a minted loopback endpoint']).toBe('ALLOWED')
    expect(probe.results['control: send the minted loopback request under the production profile']).toMatch(/^InventoryTripwireError: .*only https/)
    expect(probe.results['info: productionR2Fetch is the installed global fetch']).toMatch(/^InventoryTripwireError: .*productionR2Fetch refused: .*not activated/)   // M-2
  })
  it('M-2 (D3): no raw secret accessor; the sealed signer refuses the production host while locked, another account, a forged or copied credential; loopback still signs', () => {
    expect(probe.results['m2: a raw secret accessor on the sealed credential']).toMatch(/^TypeError: /)
    // F-2: no key-id classification — the fixture session is an ordinary session: the production host meets the
    // activation lock; another account (like loopback) is refused outright
    expect(probe.results['m2: signR2Request, the production host']).toMatch(/^ProductionNotActivatedError: Production R2 signing is not activated/)
    expect(probe.results['m2: signR2Request, another account host']).toMatch(/^InventoryTripwireError: .*never loopback or any other host/)
    for (const n of ['m2: signR2Request, a forged credential', 'm2: signR2Request, a copy of a sealed credential']) expect(probe.results[n], n).toMatch(/^InventoryTripwireError: .*not sealed by an R2 session/)
    expect(probe.results['control: the test double\'s own loopback signer']).toBe('ALLOWED')
  })
  it('H-1: the derivation exploit on a REAL-FORMAT session — no loopback signature, builder, loopback client or production signature; no credential in any output', () => {
    expect(probe.results['f2: no session carries a transport classification']).toBe('ALLOWED')
    expect(probe.results['h1: real session, signR2Request for loopback']).toMatch(/^InventoryTripwireError: .*never loopback or any other host/)
    expect(probe.results['h1: real session, buildR2SignedRequest for a minted loopback endpoint']).toMatch(/^InventoryTripwireError: .*signed only by the signer its target supplies/)
    expect(probe.results['h1: real session, a loopback client']).toMatch(/^InventoryTripwireError: .*loopback test-double target needs its own signer/)
    expect(probe.results['h1: real session, signR2Request for the production host']).toMatch(/^ProductionNotActivatedError: Production R2 signing is not activated/)
    expect(probe.h1Produced).toBe(0)                                                   // nothing was returned to derive a secret from
    expect(probe.h1RealCredentialInAnyOutput).toBe(false)
    expect(probe.stubbed).toEqual([])                                                  // the loopback client's fetch was never reached either
  })
  it('M-2: RAW credentials alone authorize nothing — a correctly hand-signed production HEAD is refused by the guard (and never reached the stub)', () => {
    expect(probe.results['m2: a hand-signed production HEAD with raw credentials, via the guarded fetch']).toMatch(/^InventoryTripwireError: .*fetch refused: Production R2 access is not activated/)
    expect(probe.stubbed).toEqual([])
  })
})
