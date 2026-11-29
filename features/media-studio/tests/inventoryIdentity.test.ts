// P2.3 WP-2 — production identity acquisition and verification, OFFLINE (injected doubles only; no network, no
// credential, no production service). Covered: the fd 3 pipe-only token channel (Windows refused), token sealing and
// a SENTINEL leakage sweep; tokeninfo and testIamPermissions verification (W2-d lifetime/skew, W2-e scopes, O-4
// question set); the evidence client (production refused); the identity session's exact order and EVERY invalid case
// with zero Firestore reads, zero count calls, no key prompt and no publication; assertFresh(); W2-c
// IdentityRevokedError (production token only — the emulator keeps WP-1's numeric mapping); impersonated-ADC retired.

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspect } from 'node:util'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import {
  MAX_TOKEN_BYTES, TokenChannelError, readAccessTokenFromFd, sealAccessToken, type TokenChannelFs,
} from '@/features/media-studio/inventory/extraction/production/tokenChannel'
import {
  ALLOWED_TOKEN_SCOPES, IdentityEvidenceError, REQUIRED_TOKEN_SCOPE, TOKEN_LIFETIME, createIdentityEvidenceClient, verifyPermissionResponse, verifyTokenInfo,
} from '@/features/media-studio/inventory/extraction/production/identityEvidence'
import { IdentityRevokedError, IdentityVerificationError, establishProductionIdentity } from '@/features/media-studio/inventory/extraction/production/identitySession'
import { AdapterNotApprovedError, createProductionFirestoreCounter, createProductionFirestoreSource } from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import * as productionAdapter from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import { evaluateKeylessAuth } from '@/features/media-studio/inventory/extraction/production/firestoreAuthContract'
import { FirestoreRestError, authFailureFor, createFirestoreRestReaders } from '@/features/media-studio/inventory/extraction/production/firestoreRestClient'
import { TESTED_PERMISSIONS } from '@/features/media-studio/inventory/extraction/production/productionAccessPolicy'
import { createProductionR2Source } from '@/features/media-studio/inventory/extraction/production/r2ProductionAdapter'
import { extractFirestoreMetadata, type FirestoreMetadataSource } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { createFakeFirestoreCounter, createFakeFirestoreSource, createFakeR2MetadataSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY } from '@/features/media-studio/inventory/extraction/pseudonym'
import { SOURCE_FIELD_MASKS } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { mainWorld } from './helpers/extractionWorld'

/* eslint-disable @typescript-eslint/no-explicit-any */
const SENTINEL = 'ya29.CANARYsentinelTOKEN-0123456789abcdefghijklmnopqrstuvwxyz_WP2'
const PROJECT = 'registerdesk-sim1'
const PRINCIPAL = `rd-inventory-extractor@${PROJECT}.iam.gserviceaccount.com`
const CFG = { projectId: PROJECT, databaseId: '(default)', approvedPrincipal: PRINCIPAL }
const ENV = { METADATA_SERVER_DETECTION: 'none' }
const NOW = Date.parse('2026-11-24T12:00:00Z')
const CP = REQUIRED_TOKEN_SCOPE
const EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email'
const HOST = '127.0.0.1:18998'
const leaks: string[] = []                                                    // every rendering collected for the sentinel sweep
const record = (x: unknown) => { leaks.push(x instanceof Error ? `${x.name} ${x.message} ${x.stack ?? ''} ${JSON.stringify(x)}` : typeof x === 'string' ? x : `${inspect(x, { depth: 5 })} ${safeJson(x)}`) }
const safeJson = (x: unknown) => { try { return JSON.stringify(x) } catch { return '' } }

// ─── doubles ───────────────────────────────────────────────────────────────────

/** An injected fs for fd 3: its kind, its bytes (served in chunks), and what the reader did. */
function fdFs(kind: 'fifo' | 'file' | 'tty' | 'socket' | 'ebadf', data: Buffer = Buffer.from(`${SENTINEL}\n`), chunk = 7) {
  const seen = { fstat: 0, reads: 0, closed: 0, buffers: [] as Uint8Array[] }
  let off = 0
  const f: TokenChannelFs = {
    fstatSync: () => {
      seen.fstat++
      if (kind === 'ebadf') throw Object.assign(new Error('EBADF: bad file descriptor, fstat'), { code: 'EBADF' })
      return { isFIFO: () => kind === 'fifo', isFile: () => kind === 'file', isCharacterDevice: () => kind === 'tty', isSocket: () => kind === 'socket' }
    },
    readSync: (_fd, buf, o, len) => { seen.reads++; seen.buffers.push(buf); const n = Math.min(chunk, len, data.length - off); buf.set(data.subarray(off, off + n), o); off += n; return n },
    closeSync: () => { seen.closed++ },
  }
  return { f, seen }
}

const tokenInfoBody = (over: Record<string, unknown> = {}) => ({
  azp: '1', aud: '1', scope: `${CP} ${EMAIL_SCOPE}`, exp: String(NOW / 1000 + 3000), expires_in: '3000',
  email: PRINCIPAL, email_verified: 'true', access_type: 'online', ...over,
})
type Scenario = { tokeninfo?: () => Response | Promise<Response>; iam?: () => Response | Promise<Response> }
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

/** The evidence test double: routes by path; records every request (method, url, headers, body). */
function evidenceDouble(sc: Scenario = {}) {
  const seen: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url, init })
    const p = new URL(url).pathname
    if (p === '/tokeninfo') return (sc.tokeninfo ?? (() => json(200, tokenInfoBody())))()
    if (p === `/v1/projects/${PROJECT}:testIamPermissions`) return (sc.iam ?? (() => json(200, { permissions: ['datastore.entities.get', 'datastore.entities.list'] })))()
    return json(404, {})
  }) as unknown as typeof fetch
  return { client: createIdentityEvidenceClient({ target: { kind: 'loopback-double', hostPort: HOST }, timeoutMs: 2000, fetchImpl }), seen }
}
const okMetadata = () => async () => ({ name: `projects/${PROJECT}/databases/(default)`, type: 'FIRESTORE_NATIVE' })

/**
 * The CLI's order, end to end, with COUNTED readers: establish the identity → only then the key prompt → only then
 * reads (a fake extraction over counted sources) and an R2 pass. Returns what happened.
 */
async function cliFlow(opts: { sc?: Scenario; metadata?: (auth: any) => Promise<unknown>; env?: Record<string, string | undefined>; cfg?: typeof CFG } = {}) {
  const w = mainWorld()
  let reads = 0; let counts = 0; let prompts = 0; let r2 = 0; let metadataCalls = 0
  const source = createFakeFirestoreSource(w.collections, { onCall: () => { reads++ } })
  const counter = createFakeFirestoreCounter(w.collections, { onCall: () => { counts++ } })
  const r2src = createFakeR2MetadataSource(w.r2, { onCall: () => { r2++ } })
  const ev = evidenceDouble(opts.sc)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-wp2-'))
  let error: unknown = null
  try {
    const session = await establishProductionIdentity({
      cfg: opts.cfg ?? CFG, token: sealAccessToken(SENTINEL), evidence: ev.client, env: opts.env ?? ENV, now: () => NOW,
      readDatabaseMetadata: async auth => { metadataCalls++; return (opts.metadata ?? okMetadata())(auth) },
    })
    record(session); record(session.auth)
    prompts++                                                                  // the hidden key prompts would run here
    await extractFirestoreMetadata({ source, counter, start: { projectId: 'demo-rdinv-test', environment: 'emulator' }, retry: { sleep: async () => {} } })
    await r2src.list('public', 'events/race-a-Ab12/photos/medium/', null, 10)
    fs.writeFileSync(path.join(dir, 'published.json'), '{}')
  } catch (e) { error = e; record(e) }
  const files = fs.readdirSync(dir); fs.rmSync(dir, { recursive: true, force: true })
  return { error, reads, counts, prompts, r2, files, metadataCalls, requests: ev.seen }
}

// ═══ 1. the token channel ══════════════════════════════════════════════════════
describe('WP-2 · token channel: fd 3, a pipe only; Windows refused; sealed', () => {
  it('Windows is refused BEFORE fd 3 is touched — clearly, with no fallback', () => {
    const { f, seen } = fdFs('fifo')
    const e = (() => { try { readAccessTokenFromFd({ fs: f, platform: 'win32' }) } catch (x) { return x } })() as TokenChannelError
    expect(e).toBeInstanceOf(TokenChannelError); expect(e.code).toBe('TOKEN_CHANNEL_WINDOWS')
    expect(e.message).toMatch(/unavailable on Windows; run the production extraction in Cloud Shell/)
    expect(seen.fstat).toBe(0); expect(seen.reads).toBe(0)
  })
  it('a pipe on fd 3 (Linux / Cloud Shell): read in chunks to EOF, one trailing newline allowed, buffer zeroed, fd closed', () => {
    for (const tail of ['', '\n', '\r\n']) {
      const { f, seen } = fdFs('fifo', Buffer.from(`${SENTINEL}${tail}`))
      const t = readAccessTokenFromFd({ fs: f, platform: 'linux' })
      expect(t.bearer()).toBe(SENTINEL)
      expect(seen.reads).toBeGreaterThan(3)
      for (const b of seen.buffers) expect(b.every(x => x === 0)).toBe(true)
      expect(seen.closed).toBe(1)
    }
  })
  it('fd 3 missing, a file (a token on disk), a terminal or a socket → refused; nothing is read', () => {
    const cases: Array<['ebadf' | 'file' | 'tty' | 'socket', string, RegExp]> = [
      ['ebadf', 'TOKEN_CHANNEL_UNAVAILABLE', /no identity token on fd 3/], ['file', 'TOKEN_CHANNEL_NOT_A_PIPE', /a file.*never from a file/],
      ['tty', 'TOKEN_CHANNEL_NOT_A_PIPE', /terminal/], ['socket', 'TOKEN_CHANNEL_NOT_A_PIPE', /socket/],
    ]
    for (const [kind, code, msg] of cases) {
      const { f, seen } = fdFs(kind)
      const e = (() => { try { readAccessTokenFromFd({ fs: f, platform: 'linux' }) } catch (x) { return x } })() as TokenChannelError
      expect(e.code, kind).toBe(code); expect(e.message).toMatch(msg); expect(seen.reads).toBe(0)
      record(e)
    }
  })
  it('empty, short, multi-line, spaced, foreign characters or oversized → refused; the value is never echoed', () => {
    const bad = ['', '\n', 'short', `${SENTINEL}\n${SENTINEL}`, `${SENTINEL} x`, `${SENTINEL}\t`, `${SENTINEL}é`, `${SENTINEL}"`, 'x'.repeat(MAX_TOKEN_BYTES + 1)]
    for (const v of bad) {
      const { f, seen } = fdFs('fifo', Buffer.from(v, 'utf8'), 1024)
      const e = (() => { try { readAccessTokenFromFd({ fs: f, platform: 'linux' }) } catch (x) { return x } })() as TokenChannelError
      expect(e, JSON.stringify(v.slice(0, 20))).toBeInstanceOf(TokenChannelError)
      expect(['TOKEN_INVALID', 'TOKEN_TOO_LARGE']).toContain(e.code)
      for (const b of seen.buffers) expect(b.every(x => x === 0)).toBe(true)
      record(e)
    }
    const { f } = fdFs('fifo', Buffer.from('x'.repeat(MAX_TOKEN_BYTES)), 4096)
    expect(readAccessTokenFromFd({ fs: f, platform: 'linux' }).bearer()).toHaveLength(MAX_TOKEN_BYTES)   // the limit itself is fine
  })
  it('a sealed token renders as [redacted] everywhere except bearer()', () => {
    const t = sealAccessToken(SENTINEL)
    for (const r of [String(t), `${t}`, JSON.stringify(t), JSON.stringify({ t }), inspect(t), inspect({ t }, { depth: 5 }), Object.values(t).map(String).join()]) {
      expect(r).not.toContain(SENTINEL); expect(r.length).toBeGreaterThan(0)
    }
    expect(Object.isFrozen(t)).toBe(true)
    expect(t.bearer()).toBe(SENTINEL)
  })
})

// ═══ 2. evidence verifiers ═════════════════════════════════════════════════════
describe('WP-2 · tokeninfo and testIamPermissions verifiers', () => {
  const ctx = { approvedPrincipal: PRINCIPAL, nowMs: NOW, minRemainingSec: TOKEN_LIFETIME.minRemainingAtStartSec }
  it('accepts the approved principal, lifetime and scopes (strings or numbers)', () => {
    expect(verifyTokenInfo(tokenInfoBody(), ctx)).toEqual({ ok: true, email: PRINCIPAL, expiresInSec: 3000, expiresAtMs: NOW + 3_000_000, scopes: [CP, EMAIL_SCOPE] })
    expect(verifyTokenInfo(tokenInfoBody({ expires_in: 3000, exp: NOW / 1000 + 3000, email_verified: true, scope: `${CP} openid` }), ctx).ok).toBe(true)
    expect(ALLOWED_TOKEN_SCOPES).toEqual([CP, EMAIL_SCOPE, 'openid'])
  })
  it.each([
    ['a rejected token', { error: 'invalid_token' }, /rejected/], ['an error description', { error_description: 'x' }, /rejected/],
    ['a user account', { email: 'owner@gmail.com' }, /not the approved inventory identity/], ['another service account', { email: `firebase-adminsdk@${PROJECT}.iam.gserviceaccount.com` }, /not the approved/],
    ['no email', { email: undefined }, /not the approved/], ['an unverified email', { email_verified: 'false' }, /not verified/],
    ['no expiry', { expires_in: undefined }, /expiry is unknown/], ['a zero expiry', { expires_in: '0' }, /expiry is unknown/], ['a non-numeric expiry', { expires_in: '1e3' }, /expiry is unknown/],
    ['expiring too soon', { expires_in: '599', exp: String(NOW / 1000 + 599) }, /less than 600 s/], ['an over-long lifetime', { expires_in: '3601', exp: String(NOW / 1000 + 3601) }, /exceeds 3600 s/],
    ['no exp', { exp: undefined }, /expiry time is unknown/], ['clock skew (ahead)', { exp: String(NOW / 1000 + 3000 + 301) }, /clock skew/], ['clock skew (behind)', { exp: String(NOW / 1000 + 3000 - 301) }, /clock skew/],
    ['no scope', { scope: undefined }, /lacks the required scope/], ['no cloud-platform', { scope: EMAIL_SCOPE }, /lacks the required scope/],
    ['an extra scope', { scope: `${CP} https://www.googleapis.com/auth/drive` }, /outside the approved set/],
  ] as Array<[string, Record<string, unknown>, RegExp]>)('refuses %s', (_n, over, msg) => {
    const v = verifyTokenInfo(tokenInfoBody(over), ctx)
    expect(v.ok).toBe(false)
    const reasons = (v as { reasons: string[] }).reasons.join(' | ')
    expect(reasons).toMatch(msg)
    expect(reasons).not.toMatch(/gmail|firebase-adminsdk|drive/)                       // values are never echoed
  })
  it('a malformed tokeninfo is refused', () => { for (const x of [null, [], 'x', 1]) expect(verifyTokenInfo(x, ctx).ok).toBe(false) })
  it('permission replies: only asked names, no repeats, the exact shape', () => {
    expect(verifyPermissionResponse({ permissions: ['datastore.entities.get'] })).toEqual({ ok: true, granted: ['datastore.entities.get'] })
    expect(verifyPermissionResponse({})).toEqual({ ok: true, granted: [] })
    for (const bad of [null, [], { permissions: 'x' }, { permissions: [1] }, { permissions: [], extra: 1 }, { permissions: ['datastore.entities.get', 'datastore.entities.get'] }, { permissions: ['secretmanager.versions.access'] }]) {
      expect(verifyPermissionResponse(bad).ok, JSON.stringify(bad)).toBe(false)
    }
  })
})

// ═══ 3. the evidence client ════════════════════════════════════════════════════
describe('WP-2 · evidence client: production refused; the exact requests; sanitized transport', () => {
  it('the production target is refused at construction — nothing is sent; a non-loopback double or bad timeout is refused', () => {
    let sent = 0
    const f = (async () => { sent++; return json(200, {}) }) as unknown as typeof fetch
    expect(() => createIdentityEvidenceClient({ target: { kind: 'production' }, timeoutMs: 1000, fetchImpl: f })).toThrow(AdapterNotApprovedError)
    expect(() => createIdentityEvidenceClient({ target: { kind: 'loopback-double', hostPort: 'oauth2.googleapis.com:443' }, timeoutMs: 1000, fetchImpl: f })).toThrow(/loopback/)
    for (const t of [0, 60_001, 1.5]) expect(() => createIdentityEvidenceClient({ target: { kind: 'loopback-double', hostPort: HOST }, timeoutMs: t, fetchImpl: f })).toThrow(/timeout/)
    expect(() => createIdentityEvidenceClient({ target: { kind: 'other' } as any, timeoutMs: 1000, fetchImpl: f })).toThrow(InventoryTripwireError)
    expect(sent).toBe(0)
  })
  it('tokeninfo: POST with the token in the FORM BODY (never the URL, no Authorization); testIamPermissions: Bearer + the 25 tested names', async () => {
    const { client, seen } = evidenceDouble()
    const t = sealAccessToken(SENTINEL)
    await client.tokenInfo(t); await client.testIamPermissions(t, PROJECT)
    const [ti, iam] = seen
    expect(ti.url).toBe(`http://${HOST}/tokeninfo`); expect(ti.url).not.toContain(SENTINEL)
    expect(ti.init.method).toBe('POST'); expect(ti.init.body).toBe(`access_token=${encodeURIComponent(SENTINEL)}`)
    expect((ti.init.headers as Record<string, string>).Authorization).toBeUndefined()
    expect(iam.url).toBe(`http://${HOST}/v1/projects/${PROJECT}:testIamPermissions`); expect(iam.url).not.toContain(SENTINEL)
    expect((iam.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SENTINEL}`)
    expect(JSON.parse(String(iam.init.body))).toEqual({ permissions: [...TESTED_PERMISSIONS] })
    for (const s of seen) { expect(s.init.redirect).toBe('manual'); expect(s.init.signal).toBeInstanceOf(AbortSignal) }
    expect(() => client.testIamPermissions(t, 'Bad Project')).toThrow(InventoryTripwireError)
  })
  it('errors: HTTP status, redirect, network, a REAL cancelling timeout, oversized and non-JSON — never the token or the body', async () => {
    const t = sealAccessToken(SENTINEL)
    const run = async (res: () => Response | Promise<Response>): Promise<any> => { const e = await evidenceDouble({ tokeninfo: res }).client.tokenInfo(t).catch(x => x); record(e); return e }
    expect((await run(() => json(400, { error: 'invalid_token', error_description: `CANARY ${SENTINEL}` }))).code).toBe(400)
    expect((await run(() => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }))).code).toBe(302)
    expect((await run(() => json(200, {}, { 'content-length': String(64 * 1024 + 1) }))).code).toBe('INVALID_RESPONSE')
    expect((await run(() => new Response('x'.repeat(64 * 1024 + 1), { status: 200 }))).code).toBe('INVALID_RESPONSE')
    expect((await run(() => new Response(`not json ${SENTINEL}`, { status: 200 }))).code).toBe('INVALID_RESPONSE')
    const net: any = await createIdentityEvidenceClient({ target: { kind: 'loopback-double', hostPort: HOST }, timeoutMs: 2000, fetchImpl: (async () => { throw new TypeError(`fetch failed ${SENTINEL}`) }) as any }).tokenInfo(t).catch(x => x)
    expect(net.code).toBe('UNAVAILABLE'); record(net)
    let aborted = false
    const hanging = (async (_u: unknown, init: RequestInit) => new Promise<Response>((_, rej) => init.signal!.addEventListener('abort', () => { aborted = true; rej(init.signal!.reason) }))) as unknown as typeof fetch
    const to: any = await createIdentityEvidenceClient({ target: { kind: 'loopback-double', hostPort: HOST }, timeoutMs: 50, fetchImpl: hanging }).tokenInfo(t).catch(x => x)
    expect(to.code).toBe('TIMEOUT'); expect(aborted).toBe(true); record(to)
    for (const e of [net, to]) expect(e).toBeInstanceOf(IdentityEvidenceError)
  })
})

// ═══ 4. the identity session: order + every invalid case → zero reads ═════════
describe('WP-2 · establishing the identity: exact order; every invalid case reads nothing', () => {
  it('a valid identity: verified impersonated identity, sealed auth, expiry — then (and only then) the prompt and reads', async () => {
    const r = await cliFlow()
    expect(r.error).toBeNull()
    expect(r.prompts).toBe(1); expect(r.reads).toBeGreaterThan(0)
    expect(r.requests.map(q => new URL(q.url).pathname)).toEqual(['/tokeninfo', `/v1/projects/${PROJECT}:testIamPermissions`])
    expect(r.metadataCalls).toBe(1)
    const ev = evidenceDouble()
    const s = await establishProductionIdentity({ cfg: CFG, token: sealAccessToken(SENTINEL), evidence: ev.client, env: ENV, now: () => NOW, readDatabaseMetadata: okMetadata() })
    expect(s.identity).toEqual({ kind: 'impersonated-service-account', verified: true, principal: PRINCIPAL, projectId: PROJECT, databaseId: '(default)' })
    expect(s.auth.bearerToken()).toBe(SENTINEL)
    expect(s.expiresAtMs).toBe(NOW + 3_000_000)
    record(s); record(s.auth)
  })

  const iamOf = (permissions: unknown) => () => json(200, { permissions })
  const md = (name: string, type = 'FIRESTORE_NATIVE') => async () => ({ name, type })
  const cases: Array<[string, Parameters<typeof cliFlow>[0], RegExp, { tokeninfo: boolean; iam: boolean; metadata: boolean }]> = [
    // 0. configuration — no network at all
    ['metadata-server fallback not disabled', { env: {} }, /METADATA_SERVER_DETECTION/, { tokeninfo: false, iam: false, metadata: false }],
    ['application credentials in the environment', { env: { ...ENV, FIREBASE_SERVICE_ACCOUNT_KEY: 'eyJ' } }, /application credentials are refused/, { tokeninfo: false, iam: false, metadata: false }],
    ['a key file configured', { env: { ...ENV, GOOGLE_APPLICATION_CREDENTIALS: 'C:\\k.json' } }, /key files are refused/, { tokeninfo: false, iam: false, metadata: false }],
    ['a principal that is not the inventory account', { cfg: { ...CFG, approvedPrincipal: `firebase-adminsdk@${PROJECT}.iam.gserviceaccount.com` } }, /dedicated inventory service account/, { tokeninfo: false, iam: false, metadata: false }],
    // 1. tokeninfo — nothing after it
    ['tokeninfo HTTP 400 (invalid or expired token)', { sc: { tokeninfo: () => json(400, { error: 'invalid_token' }) } }, /token information could not be obtained \(HTTP 400\)/, { tokeninfo: true, iam: false, metadata: false }],
    ['tokeninfo with an error', { sc: { tokeninfo: () => json(200, { error: 'invalid_token' }) } }, /rejected/, { tokeninfo: true, iam: false, metadata: false }],
    ['a user account token', { sc: { tokeninfo: () => json(200, tokenInfoBody({ email: 'owner@gmail.com' })) } }, /not the approved inventory identity/, { tokeninfo: true, iam: false, metadata: false }],
    ['another service account token', { sc: { tokeninfo: () => json(200, tokenInfoBody({ email: `other@${PROJECT}.iam.gserviceaccount.com` })) } }, /not the approved inventory identity/, { tokeninfo: true, iam: false, metadata: false }],
    ['a token without an email (no userinfo scope)', { sc: { tokeninfo: () => json(200, tokenInfoBody({ email: undefined })) } }, /not the approved/, { tokeninfo: true, iam: false, metadata: false }],
    ['an expired / soon-expiring token', { sc: { tokeninfo: () => json(200, tokenInfoBody({ expires_in: '599', exp: String(NOW / 1000 + 599) })) } }, /less than 600 s/, { tokeninfo: true, iam: false, metadata: false }],
    ['an over-long token lifetime', { sc: { tokeninfo: () => json(200, tokenInfoBody({ expires_in: '7200', exp: String(NOW / 1000 + 7200) })) } }, /exceeds 3600 s/, { tokeninfo: true, iam: false, metadata: false }],
    ['clock skew', { sc: { tokeninfo: () => json(200, tokenInfoBody({ exp: String(NOW / 1000 + 9000) })) } }, /clock skew/, { tokeninfo: true, iam: false, metadata: false }],
    ['an unapproved scope', { sc: { tokeninfo: () => json(200, tokenInfoBody({ scope: `${CP} https://www.googleapis.com/auth/devstorage.full_control` })) } }, /outside the approved set/, { tokeninfo: true, iam: false, metadata: false }],
    ['a tokeninfo redirect', { sc: { tokeninfo: () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } }) } }, /HTTP 302/, { tokeninfo: true, iam: false, metadata: false }],
    // 2. permissions — no metadata read
    ['a missing required read', { sc: { iam: iamOf(['datastore.entities.get']) } }, /missing required permission datastore.entities.list/, { tokeninfo: true, iam: true, metadata: true }],
    ['an excessive permission (other data)', { sc: { iam: iamOf(['datastore.entities.get', 'datastore.entities.list', 'storage.objects.get']) } }, /excessive permissions/, { tokeninfo: true, iam: true, metadata: true }],
    ['a write permission', { sc: { iam: iamOf(['datastore.entities.get', 'datastore.entities.list', 'datastore.entities.update']) } }, /write\/admin permission/, { tokeninfo: true, iam: true, metadata: true }],
    ['a key-creation permission', { sc: { iam: iamOf(['datastore.entities.get', 'datastore.entities.list', 'iam.serviceAccountKeys.create']) } }, /excessive permissions/, { tokeninfo: true, iam: true, metadata: true }],
    ['a permission that was not asked about', { sc: { iam: iamOf(['datastore.entities.get', 'datastore.entities.list', 'secretmanager.versions.access']) } }, /not asked about/, { tokeninfo: true, iam: true, metadata: false }],
    ['a malformed permission reply', { sc: { iam: () => json(200, { permissions: 'all' }) } }, /malformed/, { tokeninfo: true, iam: true, metadata: false }],
    ['testIamPermissions HTTP 403', { sc: { iam: () => json(403, {}) } }, /granted permissions could not be obtained \(HTTP 403\)/, { tokeninfo: true, iam: true, metadata: false }],
    // 3. database metadata
    ['another database', { metadata: md(`projects/${PROJECT}/databases/analytics`) }, /different database/, { tokeninfo: true, iam: true, metadata: true }],
    ['another project', { metadata: md(`projects/registerdesk-c91a3/databases/(default)`) }, /different project/, { tokeninfo: true, iam: true, metadata: true }],
    ['a Datastore-mode database', { metadata: md(`projects/${PROJECT}/databases/(default)`, 'DATASTORE_MODE') }, /not a Firestore Native database/, { tokeninfo: true, iam: true, metadata: true }],
    ['malformed metadata', { metadata: async () => ({ name: 42 }) }, /not a Firestore Native database/, { tokeninfo: true, iam: true, metadata: true }],
    ['a metadata read refused (403)', { metadata: async () => { throw new FirestoreRestError(403) } }, /database metadata could not be obtained \(HTTP 403\)/, { tokeninfo: true, iam: true, metadata: true }],
  ]
  it.each(cases)('%s → refused: zero Firestore reads, zero count calls, no key prompt, no R2, nothing published', async (_n, opts, msg, expected) => {
    const r = await cliFlow(opts)
    expect(r.error).toBeInstanceOf(IdentityVerificationError)
    expect((r.error as Error).message).toMatch(msg)
    expect(r.reads).toBe(0); expect(r.counts).toBe(0); expect(r.prompts).toBe(0); expect(r.r2).toBe(0); expect(r.files).toEqual([])
    const paths = r.requests.map(q => new URL(q.url).pathname)
    expect(paths.includes('/tokeninfo')).toBe(expected.tokeninfo)
    expect(paths.includes(`/v1/projects/${PROJECT}:testIamPermissions`)).toBe(expected.iam)
    expect(r.metadataCalls > 0).toBe(expected.metadata)
    expect((r.error as Error).message).not.toContain(SENTINEL)
  })
})

// ═══ 5. assertFresh, IdentityRevokedError and W2-c ═════════════════════════════
describe('WP-2 · staying verified: assertFresh(), IdentityRevokedError, production-only 401/403 stop', () => {
  const establish = async (sc: Scenario, now: () => number) => establishProductionIdentity({ cfg: CFG, token: sealAccessToken(SENTINEL), evidence: evidenceDouble(sc).client, env: ENV, now, readDatabaseMetadata: okMetadata() })
  it('passes while valid; refuses a near-expiry locally (no request), a revoked token, another principal, a too-short remaining life', async () => {
    let t = NOW
    let info: () => Response = () => json(200, tokenInfoBody())
    const s = await establish({ tokeninfo: () => info() }, () => t)
    await expect(s.assertFresh()).resolves.toBeUndefined()
    t = NOW + 3_000_000 - 119_000                                                 // < 120 s left: refused before any request
    await expect(s.assertFresh()).rejects.toBeInstanceOf(IdentityRevokedError)
    t = NOW
    for (const next of [() => json(401, {}), () => json(200, { error: 'invalid_token' }), () => json(200, tokenInfoBody({ email: 'owner@gmail.com' })), () => json(200, tokenInfoBody({ expires_in: '100', exp: String(NOW / 1000 + 100) }))]) {
      info = next
      const e = await s.assertFresh().catch(x => x)
      expect(e).toBeInstanceOf(IdentityRevokedError); expect(e).toBeInstanceOf(InventoryTripwireError); record(e)
      expect(e.message).toMatch(/obtain a fresh token and resume/)
    }
  })
  it('an IdentityRevokedError from a source STOPS extraction (re-thrown, never retried or recorded)', async () => {
    let calls = 0
    const inner = createFakeFirestoreSource(mainWorld().collections)
    const source: FirestoreMetadataSource = { identity: inner.identity, queryPage: inner.queryPage, getDocument: async (c, id, m) => { if (c === 'events') { calls++; throw new IdentityRevokedError('the production identity was rejected (HTTP 401)') } return inner.getDocument(c, id, m) } }
    await expect(extractFirestoreMetadata({ source, start: { projectId: 'demo-rdinv-test', environment: 'emulator' }, retry: { sleep: async () => {} } })).rejects.toBeInstanceOf(IdentityRevokedError)
    expect(calls).toBe(1)                                                         // WP-8 never retries it
  })
  it('W2-c: 401/403 become IdentityRevokedError ONLY with a production token; the emulator keeps WP-1 numeric codes', async () => {
    for (const s of [401, 403]) { expect(authFailureFor(s, 'production-token')).toBeInstanceOf(IdentityRevokedError); expect(authFailureFor(s, 'emulator-bypass')).toBeNull() }
    for (const s of [400, 404, 429, 500, 503]) expect(authFailureFor(s, 'production-token')).toBeNull()
    const id = { kind: 'fake' as const, verified: true as const, principal: null, projectId: 'demo-rdinv-test', testPseudonymKey: FAKE_SOURCE_TEST_PSEUDONYM_KEY }
    for (const status of [401, 403]) {
      const { source } = createFirestoreRestReaders({ target: { kind: 'emulator', hostPort: HOST, projectId: 'demo-rdinv-test' }, identity: id, timeoutMs: 1000, fetchImpl: (async () => json(status, {})) as any })
      const e = await source.getDocument('events', 'race-a-Ab12', SOURCE_FIELD_MASKS.events).catch(x => x)
      expect(e).toBeInstanceOf(FirestoreRestError); expect(e.code).toBe(status); expect(e).not.toBeInstanceOf(IdentityRevokedError)
    }
  })
})

// ═══ 6. retired paths, blocked factories, the sentinel sweep, module boundaries ═
describe('WP-2 · retired ADC, production still blocked, no token anywhere', () => {
  it('impersonated-adc is refused by the contract and its verifier no longer exists', () => {
    const r = evaluateKeylessAuth(CFG, { credentialSource: 'impersonated-adc', tokenInfo: { email: PRINCIPAL }, tokenExpiresInSeconds: 3000, effectiveProjectId: PROJECT, effectiveDatabaseId: '(default)', grantedPermissions: ['datastore.entities.get', 'datastore.entities.list'] }, ENV)
    expect(r.ok).toBe(false); expect((r as { reasons: string[] }).reasons.join()).toMatch(/impersonated ADC credentials are retired/)
    expect('verifyImpersonatedAdc' in productionAdapter).toBe(false)
  })
  it('every production factory and production evidence/REST target still refuses', () => {
    const cfg = { projectId: 'registerdesk-c91a3', databaseId: '(default)', approvedPrincipal: 'rd-inventory-extractor@registerdesk-c91a3.iam.gserviceaccount.com' }
    expect(() => createProductionFirestoreSource(cfg)).toThrow(AdapterNotApprovedError)
    expect(() => createProductionFirestoreCounter(cfg)).toThrow(AdapterNotApprovedError)
    for (const d of ['metadata-worker', 'temporary-credentials'] as const) expect(() => createProductionR2Source(d)).toThrow(AdapterNotApprovedError)
    expect(() => createIdentityEvidenceClient({ target: { kind: 'production' }, timeoutMs: 1000 })).toThrow(AdapterNotApprovedError)
    expect(() => createFirestoreRestReaders({ target: { kind: 'production', projectId: cfg.projectId, databaseId: '(default)' }, identity: { kind: 'impersonated-service-account', verified: false, principal: cfg.approvedPrincipal, projectId: cfg.projectId, databaseId: '(default)' }, auth: { bearerToken: () => SENTINEL }, timeoutMs: 1000 })).toThrow(AdapterNotApprovedError)
  })
  it('the SENTINEL token never appears in any error, reason, session, auth or log rendering collected above', () => {
    expect(leaks.length).toBeGreaterThan(40)
    for (const l of leaks) expect(l).not.toContain(SENTINEL)
  })
  it('the new modules use no environment, files, sockets, SDKs or logging of their own; the token channel uses only the injected fs', () => {
    const dir = path.join(process.cwd(), 'features/media-studio/inventory/extraction/production')
    for (const f of ['tokenChannel.ts', 'identityEvidence.ts', 'identitySession.ts']) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      expect(src, f).not.toMatch(/process\.env|['"]node:|readFileSync|writeFileSync|console\.|child_process|google-auth-library|firebase-admin/)
      expect([...src.matchAll(/\bfrom '([^']+)'/g)].every(m => m[1].startsWith('./') || m[1].startsWith('../')), f).toBe(true)
    }
    expect(fs.readFileSync(path.join(dir, 'tokenChannel.ts'), 'utf8')).not.toMatch(/^import /m)
  })
})
