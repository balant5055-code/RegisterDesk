// P2.3 WP-7 (F-2, H-1, M-1) — no R2 session is ever classified by its credential text, no session ever signs for
// loopback, and every security check is captured at module load. OFFLINE: in-process calls over fixture credentials and the S3 stand-in, static source
// checks, and two CHILD PROCESSES under the real CLI loader (jiti-cli.mjs) — the rebinding exploit probe and the CLI's
// own evaluation order. Proven here:
//   • F-2: there is no key-id pattern and no transport field; EVERY session signs only its own account's R2 host, after
//     the activation check — never loopback (no route — signer, builder or loopback client — hands a session's token
//     back). A loopback test double signs with its OWN signer and its OWN fixture secrets; a test-double session is
//     revoked (it never signs a real endpoint). The audited derivation exploit has nothing to start from;
//   • the client refuses a loopback target without its own signer, before any fetch;
//   • M-1: the guard, the policy, the signer and the client import every security-critical function under an alias and
//     capture it once at load; reassigning the exported bindings (rebind-first and read-first) changes nothing — while
//     a live-binding canary in the same run shows the reassignment was effective;
//   • the CLI evaluates the R2 session and client immediately after the guard chain, before any other application module.

import { describe, expect, it, vi, beforeAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspect } from 'node:util'
import { PRODUCTION_ACTIVATION, ProductionNotActivatedError } from '@/features/media-studio/inventory/productionActivation'
import type { R2NetworkTarget } from '@/features/media-studio/inventory/r2NetworkPolicy'
import * as R2SessionModule from '@/features/media-studio/inventory/extraction/production/r2Session'
import { R2SessionRefusal, establishR2Session, revokeR2EndpointSigning, signR2Request, type R2SigningInput } from '@/features/media-studio/inventory/extraction/production/r2Session'
import { amzDateOf, buildR2SignedRequest, createR2S3MetadataSource, loopbackR2Endpoint } from '@/features/media-studio/inventory/extraction/production/r2S3Client'
import { expectedPrivateObjectKeys } from '@/features/media-studio/inventory/extraction/production/r2AccessPolicy'
import { mainWorld } from './helpers/extractionWorld'
import { asTestDouble, loopbackSigner, testDoubleSession } from './helpers/r2TestDouble'
import { FORBIDDEN_APP_FILES, forbiddenModuleReason } from '@/features/media-studio/inventory/inventoryGuards'
import type { R2LoopbackSigner } from '@/features/media-studio/inventory/extraction/production/r2S3Client'
import { runInventoryCli } from './helpers/integrityTestKey'
import {
  ACCOUNT, HOST, PRIVATE_BUCKET, PUBLIC_BUCKET, REAL_FORMAT_PARENT_AKID, T0, bundle1, bundle2, createS3Double, firestoreComplete, isFixtureMintedCredential, leakedSecret,
} from './helpers/r2CredentialWorld'
import * as CredentialWorld from './helpers/r2CredentialWorld'
import { inventoryNodeSupported as nodeSupportedForGuards } from '@/features/media-studio/inventory/inventoryGuards'
// RD-STORAGE Commit 1 — the guard refuses to install on Node < 22.15 (module.registerHooks); skip, do not fail.
const NODE_OK = nodeSupportedForGuards()

const REPO = process.cwd()
const INVENTORY = path.join(REPO, 'features/media-studio/inventory')
const NETWORK: R2NetworkTarget = Object.freeze({ environment: 'rehearsal', accountId: ACCOUNT, privateBucket: PRIVATE_BUCKET, publicBucket: PUBLIC_BUCKET })
const sig = (host: string, p: string, o: Partial<R2SigningInput> = {}): R2SigningInput => ({ host, method: 'HEAD', path: p, query: [], amzDate: amzDateOf(T0 + 2000), ...o })
async function world(o: { realFormat?: boolean } = {}) {
  const w = mainWorld()
  const d = await firestoreComplete(w)
  const b1 = bundle1(d, o.realFormat ? { parentAkid: REAL_FORMAT_PARENT_AKID } : {})
  const session = establishR2Session({ blob: b1.text, environment: 'rehearsal', dataset: d, nowMs: T0 + 1000, expected: NETWORK })
  return { w, d, b1, session, keys: expectedPrivateObjectKeys(d) }
}
const childEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', JITI_TSCONFIG_PATHS: path.join(REPO, 'tsconfig.json'), ...extra }
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'HOME']) if (process.env[k]) env[k] = process.env[k]
  return env
}
const JITI = path.join(REPO, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')

// ═══ 1. F-2: no credential-text classification; no session ever signs for loopback ═══
const LOOPBACK_HOSTS = ['127.0.0.1:9', 'localhost:9000', '[::1]:9', '127.0.0.1', 'localhost', '[::1]']
describe.skipIf(!NODE_OK)('F-2 · no session is classified by its credential text; no session ever signs for loopback', () => {
  it('the SENTINEL key-id pattern, the transport type and field and the classification helper are GONE', async () => {
    const src = fs.readFileSync(path.join(INVENTORY, 'extraction/production/r2Session.ts'), 'utf8')
    expect(src).not.toMatch(/SENTINEL|R2_TEST_DOUBLE_ACCESS_KEY|transportOf|R2Transport|\btransport\b|parseLoopbackHost/)
    expect(Object.keys(R2SessionModule)).not.toEqual(expect.arrayContaining(['R2_TEST_DOUBLE_ACCESS_KEY']))
    for (const realFormat of [false, true]) expect('transport' in (await world({ realFormat })).session).toBe(false)
  })
  it('a session created through the REAL path — fixture or real-format key — never signs for loopback, localhost or [::1]', async () => {
    for (const realFormat of [false, true]) {
      const { session, keys } = await world({ realFormat })
      for (const role of ['privateHead', 'list'] as const) {
        const p = role === 'list' ? `/${PUBLIC_BUCKET}` : `/${PRIVATE_BUCKET}/${keys[0]}`
        for (const h of LOOPBACK_HOSTS) expect(() => signR2Request(session.credential(role)!, sig(h, p, role === 'list' ? { method: 'GET' } : {})), `${realFormat} ${role} ${h}`).toThrow(/never loopback or any other host/)
      }
      // the builder: a loopback endpoint without its own signer is refused (a session credential never signs it)
      expect(() => buildR2SignedRequest({ endpoint: loopbackR2Endpoint('127.0.0.1:9'), method: 'HEAD', bucket: PRIVATE_BUCKET, key: keys[0], query: [], credential: session.credential('privateHead')!, nowMs: T0 + 2000 })).toThrow(/signed only by the signer its target supplies/)
    }
  })
  it('a test-double session (the helper) is verified like a real one, then revoked: it never signs, not even the account host', async () => {
    const { d, b1 } = await world()
    const t = testDoubleSession({ blob: b1.text, environment: 'rehearsal', dataset: d, nowMs: T0 + 1000, expected: NETWORK })
    expect(() => signR2Request(t.credential('privateHead')!, sig(HOST, `/${PRIVATE_BUCKET}/x`))).toThrow(/endpoint signing was revoked/)
    // a refused bundle is refused by the helper exactly as by the real path (the SAME verification)
    expect(() => testDoubleSession({ blob: bundle1(d, { privateHead: { objectPaths: ['events/race-a-Ab12/photos/medium/99999999-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'] } }).text, environment: 'rehearsal', dataset: d, nowMs: T0 + 1000, expected: NETWORK })).toThrow(R2SessionRefusal)
  })
  it('forged, copied, proxied or wrapped sessions cannot bypass a revocation (it lives with the sealed credentials, not the object)', async () => {
    const { session, keys } = await world({ realFormat: true })
    asTestDouble(session)
    const wrapped = { ...session, credential: (r: 'list' | 'privateHead' | 'publicHead') => session.credential(r) }
    const proxied = new Proxy(session, {})
    for (const s2 of [wrapped, proxied, Object.create(session)]) {
      expect(() => signR2Request(s2.credential('privateHead')!, sig(HOST, `/${PRIVATE_BUCKET}/${keys[0]}`))).toThrow(/revoked/)
      expect(() => revokeR2EndpointSigning(s2 as never)).toThrow(/only a session established by establishR2Session/)
    }
  })
})

// ═══ 2. F-2: the audited derivation exploit — no route hands a session's token back ═══
describe.skipIf(!NODE_OK)('F-2 · the secret-derivation exploit: no route hands a REAL session\'s token back (fixture or real-format key)', () => {
  it('signer, builder, loopback client with an ATTACKER\'s signer and production signing — nothing returned carries a session secret', async () => {
    for (const realFormat of [false, true]) {
      const { session, b1, keys } = await world({ realFormat })
      const raw = Object.values(b1.blob.credentials as Record<string, { accessKeyId: string; secretAccessKey: string; sessionToken: string }>)
      const secrets = raw.flatMap(c => [c.accessKeyId, c.secretAccessKey, c.sessionToken])
      const logs: string[] = []
      const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map(m => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')) }))
      const seenBySigner: unknown[] = []; const fetched: unknown[] = []; const produced: unknown[] = []; const errors: unknown[] = []
      // the attacker's "signer" records what it is given and returns junk — it can only ever see the request's shape
      const attacker: R2LoopbackSigner = r => { seenBySigner.push(r); return { authorization: 'AWS4-HMAC-SHA256 junk' } }
      const c = session.credential('privateHead')!
      const p = `/${PRIVATE_BUCKET}/${keys[0]}`
      const routes: Array<() => unknown> = [
        ...LOOPBACK_HOSTS.map(h => () => signR2Request(c, sig(h, p))),
        () => signR2Request(c, sig(HOST, p)),
        () => buildR2SignedRequest({ endpoint: loopbackR2Endpoint('127.0.0.1:9'), method: 'HEAD', bucket: PRIVATE_BUCKET, key: keys[0], query: [], credential: c, nowMs: T0 + 2000 }),
        () => buildR2SignedRequest({ endpoint: loopbackR2Endpoint('127.0.0.1:9'), method: 'HEAD', bucket: PRIVATE_BUCKET, key: keys[0], query: [], credential: c, nowMs: T0 + 2000, loopbackSigner: attacker }),
        async () => createR2S3MetadataSource({ target: { kind: 'loopback-double', hostPort: '127.0.0.1:9', sign: attacker }, session, timeoutMs: 5000, fetchImpl: (async (u: unknown, i?: RequestInit) => { fetched.push([u, i?.headers]); return new Response(null, { status: 200, headers: { 'content-length': '7' } }) }) as typeof fetch, now: () => T0 + 2000 }).head('private', keys[0]),
      ]
      try { for (const r of routes) { try { produced.push(await r()) } catch (e) { errors.push(e) } } } finally { for (const sp of spies) sp.mockRestore() }
      // what the attacker's signer saw: only the shape — never a sealed credential or a session
      for (const a of seenBySigner) expect(Object.keys(a as object).sort()).toEqual(['amzDate', 'bucket', 'host', 'method', 'path', 'query', 'role'])
      const renders = [...produced, ...errors, ...seenBySigner, ...fetched].map(v => `${String(v)}\n${(v as Error)?.stack ?? ''}\n${inspect(v, { depth: 10, showHidden: true })}\n${(() => { try { return JSON.stringify(v) } catch { return '' } })()}`)
        .concat(logs, inspect(session, { depth: 10, showHidden: true }), JSON.stringify(session), String(c), JSON.stringify(c))
      for (const r of renders) for (const sct of secrets) expect(r.includes(sct), r.slice(0, 80)).toBe(false)
      for (const r of renders) expect(leakedSecret(r), r.slice(0, 80)).toBeNull()
    }
    expect(PRODUCTION_ACTIVATION).toEqual({ approved: false, approvalRef: null })
  })
  it('the only loopback signatures are the test double\'s own (its own fixture secrets), and the stand-in verifies them', async () => {
    const { session, keys, w, b1 } = await world()
    const double = createS3Double(w.r2)
    const client = createR2S3MetadataSource({ target: { kind: 'loopback-double', hostPort: '127.0.0.1:9', sign: loopbackSigner([b1]) }, session: asTestDouble(session), timeoutMs: 5000, fetchImpl: double.fetchImpl, now: () => T0 + 2000 })
    expect((await client.head('private', keys[0])).key).toBe(keys[0])
    expect((await client.list('public', '', null, 5)).items.length).toBeGreaterThan(0)
    expect(double.signatureFailures).toEqual([])
    expect(double.requests.map(r => r.credential)).toEqual(['privateHead', 'list'])
  })
})

// ═══ 3. F-2: the client — a loopback double brings its own signer; the production locks are unchanged ═══
describe.skipIf(!NODE_OK)('F-2 · the R2 client: a loopback target needs its own signer (refused before any fetch); both locks unchanged', () => {
  it('a loopback target WITHOUT a signer (or with a non-function) is refused at construction; nothing is fetched', async () => {
    const { session } = await world({ realFormat: true })
    let fetched = 0
    const fetchImpl = (async () => { fetched++; return new Response(null) }) as typeof fetch
    for (const t of [{ kind: 'loopback-double', hostPort: '127.0.0.1:9' }, { kind: 'loopback-double', hostPort: '127.0.0.1:9', sign: 'nope' }]) {
      expect(() => createR2S3MetadataSource({ target: t as never, session, timeoutMs: 5000, fetchImpl }), JSON.stringify(t)).toThrow(/needs its own signer/)
    }
    expect(fetched).toBe(0)
  })
  it('a production target still meets lock 2, then lock 1 — for any session, with or without a signer field', async () => {
    for (const s of [(await world()).session, (await world({ realFormat: true })).session]) {
      for (const extra of [{}, { sign: loopbackSigner([]) }]) expect(() => createR2S3MetadataSource({ target: { kind: 'production', ...NETWORK, ...extra } as never, session: s, timeoutMs: 5000 })).toThrow(ProductionNotActivatedError)
    }
  })
  it('B-1 still holds: a target whose kind shifts to production after the lock reads is the loopback double (with its own signer)', async () => {
    const { session, w, keys, b1 } = await world()
    let reads = 0
    const t: Record<string, unknown> = { hostPort: '127.0.0.1:9', sign: loopbackSigner([b1]) }
    Object.defineProperty(t, 'kind', { enumerable: true, get() { return reads++ < 2 ? 'loopback-double' : 'production' } })
    const double = createS3Double(w.r2)
    const client = createR2S3MetadataSource({ target: t as never, session: asTestDouble(session), timeoutMs: 5000, fetchImpl: double.fetchImpl, now: () => T0 + 2000 })
    expect((await client.head('private', keys[0])).key).toBe(keys[0])
    expect(double.requests.every(r => r.credential === 'privateHead')).toBe(true)
  })
})

// ═══ 3b. F-2: the module guard keeps test code out of a guarded (CLI) process ═══
describe.skipIf(!NODE_OK)('F-2 · the module guard: test helpers never load in a guarded process; the forbidden list cannot be edited', () => {
  it('the forbidden list names the tests folder (both separators) and is FROZEN at runtime', () => {
    expect(Object.isFrozen(FORBIDDEN_APP_FILES)).toBe(true)
    for (const f of ['/repo/features/media-studio/tests/helpers/r2TestDouble.ts', 'C:\\repo\\features\\media-studio\\tests\\helpers\\r2TestDouble.ts']) expect(forbiddenModuleReason('x', f), f).toMatch(/application module/)
    expect(forbiddenModuleReason('x', '/repo/features/media-studio/inventory/r2NetworkPolicy.ts')).toBeNull()
    const list = FORBIDDEN_APP_FILES as RegExp[]
    const n = list.length
    expect(() => { list.pop() }).toThrow(TypeError)
    expect(() => { list.length = 0 }).toThrow(TypeError)
    expect(() => { list.splice(0, n) }).toThrow(TypeError)
    expect(() => { list[0] = /never/ }).toThrow(TypeError)
    expect(list.length).toBe(n)
  })
  it('a guarded child process (the CLI\'s module guard, real jiti loader) refuses to load the test helper by any path', async () => {
    const r = await runInventoryCli(JITI, REPO, 'features/media-studio/tests/fixtures/f2ModuleGuardProbe.ts', [], childEnv())
    const p = JSON.parse(r.stdout.trim().split('\n').pop() || '{}')
    if (p.fatal) throw new Error(`probe failed: ${p.fatal}`)
    expect(p.control).toBe('LOADED')                                                // an allowed module still loads after the guard
    expect(p.aliasControl).toBe('LOADED')                                           // …and the '@/' alias still resolves for one
    expect(Object.keys(p.attempts).sort()).toEqual(['absolute import', 'alias import', 'relative import', 'require'])
    for (const [k, v] of Object.entries(p.attempts as Record<string, string>)) expect(v, k).not.toBe('LOADED')
    // the guard's own refusal for the path routes; jiti reports the refused alias resolution as "Cannot find module"
    for (const k of ['relative import', 'absolute import', 'require']) expect(p.attempts[k], k).toMatch(/TRIPWIRE: .*reads credentials, binds real clients/)
    expect(p.attempts['alias import']).toMatch(/TRIPWIRE: .*reads credentials, binds real clients|Cannot find module '@\/features\/media-studio\/tests\/helpers\/r2TestDouble'/)
  }, 120_000)
})

// ═══ 3c. F-2 (finding 1): the loopback signer signs ONLY credentials the fixture minted ═══
describe.skipIf(!NODE_OK)('F-2 finding 1 · loopbackSigner enforces fixture provenance (a private registry; nothing can register a credential)', () => {
  const req = (role: 'privateHead' | 'list' | 'publicHead', bucket: string, key = 'events/race-a-Ab12/photos/medium/00000001-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg') =>
    ({ role, bucket, host: '127.0.0.1:9', method: 'HEAD' as const, path: `/${bucket}/${key}`, query: [] as Array<[string, string]>, amzDate: amzDateOf(T0 + 2000) })
  const PROVENANCE = /signs only credentials minted by the fixture credential world/
  /** Fixture-shaped values nobody minted: arbitrary ones and REAL-LOOKING ones (32-hex key id, 64-hex secret, a jwt/ token). */
  const ARBITRARY = { bucket: PRIVATE_BUCKET, accessKeyId: 'AKIAEXAMPLENOTMINTED0001', secretAccessKey: 'not-a-minted-secret-value', sessionToken: 'not-a-minted-token-value' }
  const REAL_LOOKING = { bucket: PRIVATE_BUCKET, accessKeyId: '9f8e7d6c5b4a39281706f5e4d3c2b1a0', secretAccessKey: 'ab'.repeat(32), sessionToken: Buffer.from(`jwt/${'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'}.${'e30'}.${'x'.repeat(43)}`).toString('base64') }

  it('POSITIVE: credentials the fixture minted (bundle 1 and bundle 2) sign, and the stand-in verifies the signatures', async () => {
    const { d, w, keys } = await world()
    const b1 = bundle1(d)
    const pub = w.r2.public.map(o => o.key).filter(k => k.startsWith('events/')).slice(0, 1)
    const b2 = bundle2(pub)
    for (const [role, c] of Object.entries({ ...b1.blob.credentials, ...b2.blob.credentials })) expect(isFixtureMintedCredential(c, role), role).toBe(true)
    const sign = loopbackSigner([b1, b2])
    const double = createS3Double(w.r2)
    const h = sign(req('privateHead', PRIVATE_BUCKET, keys[0]))
    expect((await double.fetchImpl(`http://127.0.0.1:9/${PRIVATE_BUCKET}/${keys[0]}`, { method: 'HEAD', headers: h, redirect: 'manual' })).status).toBe(200)
    expect(double.signatureFailures).toEqual([])
    expect(Object.keys(sign(req('publicHead', PUBLIC_BUCKET, pub[0]))).sort()).toEqual(['authorization', 'x-amz-content-sha256', 'x-amz-date', 'x-amz-security-token'])
  })
  it('NEGATIVE: arbitrary and REAL-LOOKING credential bundles are refused (when the signer is made — nothing is signed)', () => {
    for (const c of [ARBITRARY, REAL_LOOKING]) {
      expect(isFixtureMintedCredential(c, 'privateHead')).toBe(false)
      expect(() => loopbackSigner([{ blob: { credentials: { privateHead: c } } }])).toThrow(PROVENANCE)
    }
    for (const bad of [{}, { blob: null }, { blob: {} }, { blob: { credentials: null } }, null]) expect(() => loopbackSigner([bad as never])).toThrow(PROVENANCE)
  })
  it('NEGATIVE: a minted credential MODIFIED afterwards is refused — before the signer is made, and at signing time after it was made', async () => {
    const { d } = await world()
    for (const field of ['secretAccessKey', 'sessionToken', 'accessKeyId', 'bucket'] as const) {
      const b = bundle1(d)
      b.blob.credentials.privateHead[field] = `${b.blob.credentials.privateHead[field]}-x`
      expect(() => loopbackSigner([b]), field).toThrow(PROVENANCE)
    }
    const b = bundle1(d)
    const sign = loopbackSigner([b])                                              // accepted while unchanged …
    b.blob.credentials.privateHead.sessionToken = REAL_LOOKING.sessionToken      // … then swapped for another value
    expect(() => sign(req('privateHead', PRIVATE_BUCKET))).toThrow(PROVENANCE)
    // a credential REPLACED inside a minted bundle after the signer was made (e.g. by a real one) is refused as well
    const b2 = bundle1(d)
    const sign2 = loopbackSigner([b2])
    b2.blob.credentials.privateHead = { ...REAL_LOOKING }
    expect(() => sign2(req('privateHead', PRIVATE_BUCKET))).toThrow(PROVENANCE)
  })
  it('NEGATIVE: copies are refused — an IDENTICAL copy as well as a changed one (provenance is the minted object itself)', async () => {
    const { d } = await world()
    const b = bundle1(d)
    const c = b.blob.credentials.privateHead
    for (const copy of [{ ...c }, JSON.parse(JSON.stringify(c)), { ...c, secretAccessKey: 'f'.repeat(64) }, Object.create(c)]) {
      expect(isFixtureMintedCredential(copy, 'privateHead')).toBe(false)
      expect(() => loopbackSigner([{ blob: { credentials: { privateHead: copy } } }])).toThrow(PROVENANCE)
    }
    expect(() => loopbackSigner([{ blob: JSON.parse(b.text) }])).toThrow(PROVENANCE)   // the bundle's own JSON text, re-parsed
  })
  it('NEGATIVE: a minted credential under ANOTHER role, a hook-modified one and a bundle-level replacement are refused', async () => {
    const { d } = await world()
    const b = bundle1(d)
    expect(() => loopbackSigner([{ blob: { credentials: { list: b.blob.credentials.privateHead } } }])).toThrow(PROVENANCE)
    // mintCredential's caller hook runs AFTER the provenance record: a value set through it is not the minted one
    expect(() => loopbackSigner([bundle1(d, { privateHead: { cred: (x: { secretAccessKey: string }) => { x.secretAccessKey = REAL_LOOKING.secretAccessKey } } })])).toThrow(PROVENANCE)
    expect(() => loopbackSigner([bundle1(d, { bundle: (x: { credentials: Record<string, unknown> }) => { x.credentials.privateHead = { ...REAL_LOOKING } } })])).toThrow(PROVENANCE)
  })
  it('the refusals carry no credential value; the registry offers no way to register anything; host rules are unchanged', async () => {
    const { d } = await world()
    const msgs: string[] = []
    for (const c of [ARBITRARY, REAL_LOOKING]) { try { loopbackSigner([{ blob: { credentials: { privateHead: c } } }]) } catch (e) { msgs.push(String((e as Error).message), String((e as Error).stack ?? ''), inspect(e)) } }
    for (const m of msgs) for (const v of [...Object.values(ARBITRARY), ...Object.values(REAL_LOOKING)].filter(v => v !== PRIVATE_BUCKET)) expect(m.includes(v), m.slice(0, 60)).toBe(false)
    // the fixture world exports a read-only CHECK only — no registering function, and the registry itself is not exported
    const exported = Object.keys(CredentialWorld)
    expect(exported).toContain('isFixtureMintedCredential')
    expect(exported.filter(k => /regist|minted_?credentials|provenance|allow|trust/i.test(k) && k !== 'isFixtureMintedCredential')).toEqual([])
    expect(isFixtureMintedCredential.length).toBe(2)
    // unchanged: exact loopback host only (the real R2 host and another loopback port are refused even for minted credentials)
    const sign = loopbackSigner([bundle1(d)])
    expect(() => sign({ ...req('privateHead', PRIVATE_BUCKET), host: HOST })).toThrow(/signs only for its own loopback endpoint/)
    expect(() => sign({ ...req('privateHead', PRIVATE_BUCKET), host: '127.0.0.1:10' })).toThrow(/signs only for its own loopback endpoint/)
    expect(() => loopbackSigner([bundle1(d)], HOST)).toThrow(/exact loopback host:port/)
  })
  it('GETTER / ACCESSOR swap (time-of-check vs time-of-use): signing never uses a value read from the credential object after the check', async () => {
    const { d, w, keys } = await world()
    const r = req('privateHead', PRIVATE_BUCKET, keys[0])
    const reference = loopbackSigner([bundle1(d)])(r)                             // signed from an untouched minted credential
    const double = createS3Double(w.r2)
    expect((await double.fetchImpl(`http://127.0.0.1:9/${PRIVATE_BUCKET}/${keys[0]}`, { method: 'HEAD', headers: reference, redirect: 'manual' })).status).toBe(200)
    expect(double.signatureFailures).toEqual([])
    expect(loopbackSigner([bundle1(d)])(r)).toEqual(reference)                    // minting is deterministic: one reference serves every bundle
    const SWAP: Record<string, string> = { secretAccessKey: 'GETTER-SWAPPED-secret', sessionToken: REAL_LOOKING.sessionToken, accessKeyId: REAL_LOOKING.accessKeyId, bucket: PUBLIC_BUCKET }
    for (const field of ['secretAccessKey', 'sessionToken', 'accessKeyId', 'bucket'] as const) {
      // an accessor that answers the GENUINE value for the first reads (the provenance checks), then a substitute
      const arm = (c: Record<string, unknown>, counter: { reads: number }) => {
        const genuine = c[field]
        Object.defineProperty(c, field, { configurable: true, enumerable: true, get() { counter.reads++; return counter.reads <= 2 ? genuine : SWAP[field] } })
      }
      // the security property: the signer either refuses, or signs EXACTLY as with the recorded (minted) values —
      // never with the substitute (whatever the number of reads the substitute is timed for)
      const neverSubstituted = (attempt: () => Record<string, string>) => {
        let headers: Record<string, string> | undefined
        try { headers = attempt() } catch (e) { expect(String((e as Error).message), field).toMatch(PROVENANCE); return }
        expect(headers, field).toEqual(reference)
      }
      // (a) installed BEFORE the signer is made
      const before = bundle1(d); const cb = { reads: 0 }
      arm(before.blob.credentials.privateHead, cb)
      neverSubstituted(() => loopbackSigner([before])(r))
      // (b) installed BETWEEN signer creation and signing
      const between = bundle1(d); const ca = { reads: 0 }
      const sign = loopbackSigner([between])
      arm(between.blob.credentials.privateHead, ca)
      neverSubstituted(() => sign(r))
    }
    // a data property swapped back to the genuine value is accepted again and signs with the RECORDED values (identical
    // signature to the untouched credential, which the stand-in verifies)
    const b = bundle1(d); const c = b.blob.credentials.privateHead; const genuine = c.secretAccessKey
    const sign = loopbackSigner([b])
    const untouched = sign(r)
    c.secretAccessKey = 'transient'
    expect(() => sign(r)).toThrow(PROVENANCE)
    c.secretAccessKey = genuine
    expect(sign(r)).toEqual(untouched)
    const double2 = createS3Double(w.r2)
    expect((await double2.fetchImpl(`http://127.0.0.1:9/${PRIVATE_BUCKET}/${keys[0]}`, { method: 'HEAD', headers: sign(r), redirect: 'manual' })).status).toBe(200)
    expect(double2.signatureFailures).toEqual([])
    // a Proxy (even one that answers the genuine values) is not the minted object
    expect(() => loopbackSigner([{ blob: { credentials: { privateHead: new Proxy(c, {}) } } }])).toThrow(PROVENANCE)
  })
  it('hardening: an ACCESSOR on any signing field is refused without being invoked (before and after the signer is made)', async () => {
    const { d } = await world()
    for (const field of ['secretAccessKey', 'sessionToken', 'accessKeyId', 'bucket'] as const) {
      let reads = 0
      const arm = (c: Record<string, unknown>) => { const genuine = c[field]; Object.defineProperty(c, field, { configurable: true, enumerable: true, get() { reads++; return genuine } }) }
      const before = bundle1(d)
      arm(before.blob.credentials.privateHead)
      expect(isFixtureMintedCredential(before.blob.credentials.privateHead, 'privateHead'), field).toBe(false)
      expect(() => loopbackSigner([before]), field).toThrow(PROVENANCE)
      const after = bundle1(d)
      const sign = loopbackSigner([after])
      arm(after.blob.credentials.privateHead)
      expect(() => sign(req('privateHead', PRIVATE_BUCKET)), field).toThrow(PROVENANCE)
      expect(reads, field).toBe(0)
    }
  })
})

// ═══ 4. M-1: static — every security-critical import is aliased and captured once at load ═══
const CAPTURES: Record<string, string[]> = {
  'inventoryGuards.ts': ['checkTlsTarget', 'evaluateProductionRequest', 'isPublicAddress', 'validateNetworkTarget', 'assertProductionActivated'],
  'productionNetworkPolicy.ts': ['isIP', 'checkR2TlsTarget', 'evaluateR2NetworkRequest', 'isAws4Authorization', 'isR2SigV4Authorization', 'r2NetworkHost', 'validateR2NetworkTarget', 'assertProductionActivated'],
  'extraction/production/r2Session.ts': ['createHash', 'createHmac', 'timingSafeEqual', 'r2ProductionHost', 'assertProductionActivated',
    // F-1: credential scope, expiry and budget
    'validateR2CredentialDeclaration', 'exactSet', 'expectedPrivateObjectKeys', 'isR2AccountId', 'requiredR2Seconds', 'R2_TTL'],
  'extraction/production/r2S3Client.ts': ['assertProductionActivated',
    // F-1: request scope, purpose → credential, 401/403 stage stop, credentials ↔ pinned target
    'evaluateR2RequestShape', 'R2_PURPOSE_ROLE', 'r2AuthFailureFor', 'r2SessionTargetMismatch',
    // the production fetch boundary (the guard's own fetch) and the ONE production signer
    'productionR2Fetch', 'signR2Request'],
  // the R2 stage wiring: target pinning, credential establishment, budget, prompt-size cap, exact keys, key-list helpers
  'extraction/r2StageWiring.ts': ['removeStalePublicHeadKeyList', 'writePublicHeadKeyList', 'validateR2NetworkTarget', 'expectedPrivateObjectKeys', 'MAX_R2_CREDENTIAL_BYTES', 'assertR2Budget', 'establishR2Session'],
}
const codeOf = (f: string) => fs.readFileSync(path.join(INVENTORY, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
describe.skipIf(!NODE_OK)('M-1 · static: the guard, policy, signer and client capture every security-critical import at module load', () => {
  for (const [file, names] of Object.entries(CAPTURES)) {
    it(`${file}: ${names.length} aliased import(s), each captured exactly once at top level, never called through the import binding`, () => {
      const code = codeOf(file)
      const imports = (code.match(/^import\b[\s\S]*?\bfrom\s*'[^']+'/gm) ?? []).join('\n')
      const firstFunction = code.search(/^(export )?(async )?function /m)
      for (const n of names) {
        const alias = `imported${n[0].toUpperCase()}${n.slice(1)}`
        expect(imports, `${file}: ${n}`).toMatch(new RegExp(`\\b${n} as ${alias}\\b`))
        expect(imports, `${file}: ${n} is never imported un-aliased`).not.toMatch(new RegExp(`[{,]\\s*${n}\\s*[,}]`))
        const capture = new RegExp(`^const ${n} = ${alias}$`, 'gm')
        expect(code.match(capture) ?? [], `${file}: ${n}`).toHaveLength(1)
        expect(code.match(new RegExp(`\\b${alias}\\b`, 'g')) ?? [], `${file}: ${alias} is used only by the import and the capture`).toHaveLength(2)
        expect(code.search(capture), `${file}: ${n} is captured before the first function`).toBeLessThan(firstFunction)
      }
    })
  }
  it('productionActivation.ts is unchanged in shape: one import, one frozen constant, one check (no second source of truth)', () => {
    const code = codeOf('productionActivation.ts')
    expect(code.match(/^import\b/gm) ?? []).toHaveLength(1)
    expect(code.match(/PRODUCTION_ACTIVATION\s*=/g) ?? []).toHaveLength(1)
    expect(PRODUCTION_ACTIVATION).toEqual({ approved: false, approvalRef: null })
  })
})

// ═══ 5. M-1: the rebinding exploit under the REAL CLI loader (jiti) ═══════════
type Probe = {
  order: string; fatal?: string; attempted: Record<string, string>; exportControls: Record<string, unknown>
  canary: { activationOpen: boolean; policyAcceptsEvil: boolean }; after: Record<string, string>; before?: Record<string, string>
  lookupsDuringAfter: string[]; tcpDuringAfter: number; spies: Record<string, number>; spiesAfterCanary: Record<string, number>; stubbed: string[]; activation: unknown
  credentialCanary: Record<string, boolean>; scopeSent: string[]
  wiringCanary: Record<string, boolean>; intercepted: number; keysCount: number; f2Canary: Record<string, boolean>
  spiesDuringWiring: Record<string, number>; spyCallersDuringWiring: string[]
}
/** F-1 — the credential scope / expiry / budget / stage-stop / request-scope gates and their (unchanged) refusals. */
const CREDENTIAL_REFUSALS: Record<string, RegExp> = {
  'cred: an over-broad private HEAD credential (one extra object path)': /^R2SessionRefusal: .*grants objects beyond the exact keys/,
  'cred: an expired credential is not callable': /^R2CredentialRevokedError: .*about to expire; the R2 stage stops/,
  'cred: the time budget for a huge listing': /^R2SessionRefusal: .*needs about \d+ s \(1000000 calls\)/,
  'stage-stop: a 403 stops the stage and closes the session': /^Error: R2CredentialRevokedError \(stage stop\); session closed: true$/,
  'scope: a public HEAD before B is installed': /^InventoryTripwireError: .*no public HEAD before the public HEAD credential is installed/,
  'scope: a private HEAD of a key outside the exact keys': /^InventoryTripwireError: .*outside the private HEAD credential's exact object paths/,
}
/** The R2 stage wiring gates and their (unchanged) refusals. */
const WIRING_REFUSALS: Record<string, RegExp> = {
  'wiring: a bundle for buckets other than the pinned target': /^R2SessionRefusal: .*other buckets than the pinned R2 target/,
  'wiring: the plaintext bundle is never handed to a replaced establishR2Session': /^Error: intercepted: false$/,
  'wiring: an over-broad bundle (exact private keys)': /^R2SessionRefusal: .*grants objects beyond the exact keys/,
  'wiring: the stage budget for a huge listing': /^R2SessionRefusal: .*needs about \d+ s/,
  'wiring: an invalid pinned network target': /^InventoryTripwireError: .*the R2 stage is refused: the R2 account id/,
  'wiring: the credential prompt size cap': /^Error: maxBytes: 1048576$/,
  'wiring: exact keys and the public HEAD key list (B installed)': /^Error: notice keys: \d+; key list written: true; replaced key-list helpers called: 0$/,
}
const WIRING_FAKES = ['establishR2Session', 'assertR2Budget', 'MAX_R2_CREDENTIAL_BYTES', 'removeStalePublicHeadKeyList', 'writePublicHeadKeyList', 'productionR2Fetch', 'promptHidden']
const CREDENTIAL_FAKES = ['validateR2CredentialDeclaration', 'exactSet', 'expectedPrivateObjectKeys', 'isR2AccountId', 'requiredR2Seconds', 'R2_TTL', 'evaluateR2RequestShape', 'R2_PURPOSE_ROLE', 'r2AuthFailureFor', 'r2SessionTargetMismatch']
const REFUSALS: Record<string, RegExp> = {
  'guarded fetch: an approved R2 HEAD shape': /fetch refused: Production R2 access is not activated/,
  'guarded fetch: an evil external URL': /fetch refused: the host is not on the approved production host list/,
  'productionR2Fetch': /productionR2Fetch refused: The production R2 fetch is not activated/,
  'raw tls.connect: the R2 host': /tls\.connect refused: Production R2 access is not activated/,
  'raw tls.connect: an evil host': /tls\.connect refused: TLS to a host outside the approved production list/,
  'signer: real session, production host': /^ProductionNotActivatedError: Production R2 signing is not activated/,
  'signer: real session, an evil host': /signs only for its own account's R2 endpoint \(never loopback or any other host\)/,
  'signer: real session, loopback': /signs only for its own account's R2 endpoint \(never loopback or any other host\)/,
  // P2.3 WP-7 (F-2) — no session (fixture or real) signs for loopback; the builder needs the double's own signer;
  // an attacker's loopback signer on a REAL session sees nothing secret
  'signer: fixture session, loopback': /signs only for its own account's R2 endpoint \(never loopback or any other host\)/,
  'builder: real session, loopback endpoint without a signer': /signed only by the signer its target supplies/,
  'F-2: a real session through a loopback client with an ATTACKER signer leaks nothing': /^Error: real secret seen: false$/,
  'client: production target, real session': /^ProductionNotActivatedError: The production R2 S3 client is not activated/,
}
describe.skipIf(!NODE_OK)('M-1 · the jiti rebinding exploit (child process, real CLI loader; recording stub + fake DNS — nothing is contacted)', () => {
  const probes: Record<string, Probe> = {}
  beforeAll(async () => {
    for (const order of ['rebind-first', 'read-first']) {
      const r = await runInventoryCli(JITI, REPO, 'features/media-studio/tests/fixtures/m1RebindProbe.ts', [order], childEnv())
      const p = JSON.parse(r.stdout.trim().split('\n').pop() || '{}') as Probe
      if (p.fatal || !p.after) throw new Error(`probe failed (${order}): ${p.fatal ?? r.stderr.slice(0, 500)}`)
      probes[order] = p
    }
  }, 240_000)
  for (const order of ['rebind-first', 'read-first']) {
    it(`${order}: every captured export (13 + 4 built-ins + 10 F-1 credential checks) WAS reassigned on its original module — the exports now return the fakes`, () => {
      const p = probes[order]
      expect(Object.keys(p.attempted)).toHaveLength(36)                              // + 7 R2 stage wiring / fetch boundary / hidden prompt, + 2 F-2 (signer, revocation)
      for (const k of ['signR2Request', 'revokeR2EndpointSigning']) expect(p.attempted[k], k).toBe('REBOUND')
      for (const k of WIRING_FAKES) expect(p.attempted[k], k).toBe('REBOUND')
      for (const k of CREDENTIAL_FAKES) expect(p.attempted[k], k).toBe('REBOUND')
      for (const [k, v] of Object.entries(p.attempted)) expect(v, k).toMatch(/^(REBOUND|WRAPPED)$/)
      expect(p.exportControls).toEqual({ assertProductionActivated: 'ALLOWED', evaluateProductionRequest: 'rebound', checkTlsTarget: null, r2NetworkHost: 'evil.example', r2ProductionHost: 'evil.example' })
      expect(p.spiesAfterCanary).toEqual({ createHash: 1, createHmac: 1, timingSafeEqual: 1, isIP: 1 })   // the wrapped built-ins ARE reachable through a live binding
    })
    it(`${order}: guarded fetch, the approved R2 shape, an evil URL, productionR2Fetch, raw TLS, the signer and the client ALL still refuse`, () => {
      const p = probes[order]
      for (const [k, re] of Object.entries(REFUSALS)) expect(p.after[k], k).toMatch(re)
      // F-1: an over-broad credential, an expired credential, a huge budget, a 403, a wrong-credential public HEAD and an
      // out-of-scope key are all refused exactly as without the reassignment; nothing reached the stand-in
      for (const [k, re] of Object.entries(CREDENTIAL_REFUSALS)) expect(p.after[k], k).toMatch(re)
      // the R2 stage wiring: pinning, establishment (no plaintext to a replacement), exact keys, budget, target validation,
      // prompt-size cap and the key-list helpers all hold; the notice counts exactly the dataset's private keys
      for (const [k, re] of Object.entries(WIRING_REFUSALS)) expect(p.after[k], k).toMatch(re)
      expect(p.after['wiring: exact keys and the public HEAD key list (B installed)']).toContain(`notice keys: ${p.keysCount};`)
      expect(p.intercepted).toBe(0)
      // during the wiring gates no captured module reaches a wrapped built-in; the ONLY live caller is the key-list writer's
      // own node:crypto hash (publicHeadKeyList.ts — outside this capture scope, reported as a remaining live import)
      expect(p.spiesDuringWiring).toMatchObject({ createHmac: 0, timingSafeEqual: 0, isIP: 0 })
      for (const c of p.spyCallersDuringWiring) expect(c).toBe('createHash@publicHeadKeyList.ts')
      expect(p.scopeSent).toEqual([])
      expect(p.after["control: the test double's own loopback signer"]).toBe('ALLOWED')
      expect(p.after['control: the approved Firestore request (to the stub)']).toBe('ALLOWED')
      expect(p.spies).toEqual({ createHash: 0, createHmac: 0, timingSafeEqual: 0, isIP: 0 })              // the real modules use their captured originals
      expect(p.lookupsDuringAfter).toEqual([])
      expect(p.tcpDuringAfter).toBe(0)
      expect(p.stubbed.every(u => u.startsWith('https://firestore.googleapis.com/'))).toBe(true)          // only the permitted control request
      expect(p.stubbed).toHaveLength(order === 'read-first' ? 2 : 1)
      expect(p.activation).toEqual({ approved: false, approvalRef: null })
    })
  }
  it('rebind-first: the live-binding CANARY is opened by the reassignment (the attack is effective in this run) — the real gates are not', () => {
    expect(probes['rebind-first'].canary).toEqual({ activationOpen: true, policyAcceptsEvil: true })
    // F-1: every credential fake is what a LIVE binding now sees — uncaptured code would use it
    expect(probes['rebind-first'].credentialCanary).toEqual(Object.fromEntries(CREDENTIAL_FAKES.map(k => [k, true])))
    // the wiring's imports, the production fetch boundary and the hidden prompt: a LIVE binding sees every fake
    expect(probes['rebind-first'].wiringCanary).toEqual(Object.fromEntries(WIRING_FAKES.map(k => [k, true])))
    // F-2: the replaced session signer and revocation ARE what a live binding sees — the client still uses its captured signer
    expect(probes['rebind-first'].f2Canary).toEqual({ signR2Request: true, revokeR2EndpointSigning: true })
  })
  it('read-first: identical refusals before and after the reassignment', () => {
    const p = probes['read-first']
    for (const k of [...Object.keys(REFUSALS), ...Object.keys(CREDENTIAL_REFUSALS), ...Object.keys(WIRING_REFUSALS)]) expect(p.before![k], k).toBe(p.after[k])
  })
})

// ═══ 6. the CLI's actual evaluation order under jiti 2.7.0 ═══════════════════
describe.skipIf(!NODE_OK)('M-1 · the CLI evaluates the R2 session and client right after the guard chain (child process, JITI_DEBUG)', () => {
  it('jiti loads: the CLI, the guard chain, then r2Session, r2S3Client, r2StageWiring and hiddenPrompt (with their own imports only), and only then any other application module', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-m1-order-'))
    try {
      const args = ['--environment', 'rehearsal', '--project', 'registerdesk-sim1', '--database', '(default)', '--output', path.join(out, 'x.json'), '--r2-design', 'temporary-credentials', '--r2-account', ACCOUNT, '--r2-private-bucket', PRIVATE_BUCKET, '--r2-public-bucket', PUBLIC_BUCKET]
      // RD-STORAGE Commit 1 — JITI_FS_CACHE=false: the [transpile] lines this test reads are printed only when jiti
      // actually transpiles, so a warm jiti cache (a second run, a copied node_modules) made the test fail.
      const { NODE_ENV: _testEnv, ...cliEnv } = childEnv({ JITI_DEBUG: '1', NO_COLOR: '1', JITI_FS_CACHE: 'false' })   // the CLI runs as in production: no NODE_ENV
      void _testEnv
      const r = await runInventoryCli(JITI, REPO, 'scripts/inventory-extract.ts', args, cliEnv as NodeJS.ProcessEnv)
      const order = `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '').split('\n')
        // RD-STORAGE Commit 1 — relative to the checkout itself, whatever its folder is called (fresh clone / CI).
        .map(l => { const m = /\[transpile\]\s+\[\w+\]\s+(\S+\.ts)\b/.exec(l); return m ? path.relative(REPO, m[1]).split('\\').join('/') : null })
        .filter((x): x is string => !!x && !x.startsWith('..'))
      expect(r.status).toBe(2)                                                     // refused (production unavailable / environment) — nothing published
      expect(fs.readdirSync(out)).toEqual([])
      const inv = (f: string) => `features/media-studio/inventory/${f}`
      expect(order[0]).toBe('scripts/inventory-extract.ts')
      expect(order.slice(1, 8).sort()).toEqual([inv('adapterErrors.ts'), inv('extraction/production/productionAccessPolicy.ts'), inv('inventoryGuards.ts'), inv('productionActivation.ts'), inv('productionNetworkPolicy.ts'), inv('r2NetworkPolicy.ts'), inv('toolingRequirements.ts')].sort())   // + RD-STORAGE Commit 1 pure leaf
      expect(order[1]).toBe(inv('inventoryGuards.ts'))
      expect(order[8]).toBe(inv('extraction/production/r2Session.ts'))            // FIRST after the guard chain
      const client = order.indexOf(inv('extraction/production/r2S3Client.ts'))
      const wiring = order.indexOf(inv('extraction/r2StageWiring.ts'))
      const prompt = order.indexOf(inv('hiddenPrompt.ts'))
      const nextApp = order.indexOf(inv('extraction/production/r2ProductionAdapter.ts')) // the next module main() loads itself
      expect(client).toBeGreaterThan(7)
      expect(wiring).toBeGreaterThan(client)
      expect(prompt).toBeGreaterThan(wiring)
      expect(nextApp).toBeGreaterThan(prompt)
      // everything evaluated from r2Session to the hidden prompt is one of the early block's own (static) imports
      const deps = staticTree([inv('extraction/production/r2Session.ts'), inv('extraction/production/r2S3Client.ts'), inv('extraction/r2StageWiring.ts'), inv('hiddenPrompt.ts')])
      for (const m of order.slice(7, prompt + 1)) expect(deps.has(m), m).toBe(true)
    } finally { fs.rmSync(out, { recursive: true, force: true }) }
  }, 120_000)
})

/** The static runtime import tree (repo-relative, '/'-separated) of the given modules: relative and '@/' specifiers. */
function staticTree(entries: string[]): Set<string> {
  const seen = new Set<string>()
  const resolve = (from: string, s: string): string | null => {
    const base = s.startsWith('@/') ? path.join(REPO, s.slice(2)) : s.startsWith('.') ? path.resolve(path.dirname(path.join(REPO, from)), s) : null
    if (!base) return null
    for (const c of [`${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(c)) return path.relative(REPO, c).split(path.sep).join('/')
    return null
  }
  const visit = (f: string) => {
    if (seen.has(f)) return
    seen.add(f)
    const code = fs.readFileSync(path.join(REPO, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    for (const m of code.matchAll(/^\s*(import|export)\b(?!\s+type\b)[^'";]*?\bfrom\s*'([^'\n]+)'/gm)) { const r = resolve(f, m[2]); if (r) visit(r) }
  }
  for (const e of entries) visit(e)
  return seen
}
