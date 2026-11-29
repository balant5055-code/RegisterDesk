// Child-process probe for inventoryR2Network.test.ts — NOT a test file and never imported by the app.
//
// P2.3 WP-7 (W7-i hardening: B-1, M-2) — with the PRODUCTION network guard AND its R2 block installed (the state in
// which the audit sent a signed production HEAD while activation was off), every route to a production R2 request is
// attempted: the factory with a target whose `kind` changes between reads (getter and Proxy), a plain production target,
// and the exported building blocks (resolveR2ProductionEndpoint, buildR2SignedRequest with minted, forged or copied
// endpoints). NOTHING can reach a real service: the guarded fetch sits over a RECORDING STUB and DNS is a FAKE resolver
// answering only NON-PUBLIC addresses. Credentials are the repository's TEST fixtures (a test parent secret).
// Imports are RELATIVE (one module instance of the guard, the client and the session). Prints ONE JSON line.

import dns from 'node:dns'
import { syncBuiltinESMExports } from 'node:module'
import { installNetworkGuard, productionR2Fetch } from '../../inventory/inventoryGuards'
import { PRODUCTION_ACTIVATION } from '../../inventory/productionActivation'
import { EMPTY_PAYLOAD_SHA256, amzDateOf, buildR2SignedRequest, createR2S3MetadataSource, loopbackR2Endpoint, resolveR2ProductionEndpoint, signV4 } from '../../inventory/extraction/production/r2S3Client'
import { establishR2Session, signR2Request } from '../../inventory/extraction/production/r2Session'
import { inspect } from 'node:util'
import { ACCOUNT, PRIVATE_BUCKET, PUBLIC_BUCKET, REAL_FORMAT_PARENT_AKID, T0, bundle1, firestoreComplete } from '../helpers/r2CredentialWorld'
import { asTestDouble, loopbackSigner } from '../helpers/r2TestDouble'

const NETWORK = { environment: 'rehearsal' as const, accountId: ACCOUNT, privateBucket: PRIVATE_BUCKET, publicBucket: PUBLIC_BUCKET }
const HOST = `${ACCOUNT}.r2.cloudflarestorage.com`

async function main(): Promise<void> {
  ;(dns as unknown as Record<string, unknown>).lookup = (_h: string, o: unknown, cb?: (...a: unknown[]) => void) => { const done = (typeof o === 'function' ? o : cb) as (...a: unknown[]) => void; process.nextTick(() => done(null, '10.0.0.9', 4)) }
  syncBuiltinESMExports()
  const stubbed: string[] = []
  globalThis.fetch = (async (u: unknown) => { stubbed.push(String(u).replace(ACCOUNT, '<test-account>')); return new Response(null, { status: 200, headers: { 'content-length': '7', 'content-type': 'image/jpeg', etag: '"e"' } }) }) as typeof fetch
  installNetworkGuard({ kind: 'production', projectId: 'registerdesk-sim1', databaseId: '(default)', r2: NETWORK })

  const d = await firestoreComplete()
  const SIGN = loopbackSigner([bundle1(d)])                                         // F-2: the test double's OWN loopback signer
  const session = () => establishR2Session({ blob: bundle1(d).text, environment: 'rehearsal', dataset: d, nowMs: T0 + 1000, expected: NETWORK })
  const privateKey = [...session().privateKeys][0]
  const results: Record<string, string> = {}
  const attempt = async (name: string, fn: () => unknown) => {
    try { await fn(); results[name] = 'ALLOWED' } catch (e) { results[name] = `${(e as Error)?.name}: ${String((e as Error)?.message).slice(0, 140)}` }
  }
  const shifting = (seq: string[], extra: Record<string, unknown> = {}) => {
    let reads = 0
    const t: Record<string, unknown> = { ...NETWORK, sign: SIGN, ...extra }
    Object.defineProperty(t, 'kind', { enumerable: true, get() { const v = seq[Math.min(reads, seq.length - 1)]; reads++; return v } })
    return t as never
  }
  const useClient = async (target: never) => { const c = createR2S3MetadataSource({ target, session: asTestDouble(session()), timeoutMs: 5000, now: () => T0 + 2000 }); await c.head('private', privateKey) }

  // B-1 — the audited bypass and its variants, now with the R2 guard installed
  await attempt('b1: getter loopback,loopback,production', () => useClient(shifting(['loopback-double', 'loopback-double', 'production'])))
  await attempt('b1: getter loopback,production', () => useClient(shifting(['loopback-double', 'production'])))
  await attempt('b1: getter production,loopback (with a loopback host)', () => useClient(shifting(['production', 'loopback-double'], { hostPort: '127.0.0.1:9' })))
  let n = 0
  const proxy = new Proxy({ ...NETWORK, sign: SIGN, kind: 'x' }, { get(t, k, r) { if (k === 'kind') return n++ < 2 ? 'loopback-double' : 'production'; return Reflect.get(t, k, r) } })
  await attempt('b1: proxy loopback,loopback,production', () => useClient(proxy as never))
  await attempt('b1: plain production target', () => useClient({ kind: 'production', ...NETWORK } as never))

  // M-2 — the exported building blocks, called directly
  await attempt('m2: resolveR2ProductionEndpoint', () => resolveR2ProductionEndpoint({ kind: 'production', ...NETWORK }))
  const cred = session().credential('privateHead')!
  const signVia = (endpoint: unknown) => buildR2SignedRequest({ endpoint: endpoint as never, method: 'HEAD', bucket: PRIVATE_BUCKET, key: privateKey, query: [], credential: cred, nowMs: T0 + 2000, loopbackSigner: SIGN })
  await attempt('m2: buildR2SignedRequest, a forged production endpoint', () => signVia({ kind: 'production', origin: `https://${HOST}`, host: HOST }))
  await attempt('m2: buildR2SignedRequest, a forged loopback-kind endpoint at R2', () => signVia({ kind: 'loopback-double', origin: `https://${HOST}`, host: HOST }))
  await attempt('m2: buildR2SignedRequest, a copy of a minted endpoint', () => signVia({ ...loopbackR2Endpoint('127.0.0.1:9') }))
  await attempt('m2: loopbackR2Endpoint at the R2 host', () => loopbackR2Endpoint(`${HOST}:443`))
  // M-2 (D3) — the sealed signer: no raw secret accessor; production-host signing locked; only sealed credentials, own account
  const OTHER_HOST = 'fedcba9876543210fedcba9876543210.r2.cloudflarestorage.com'
  const sigIn = (host: string) => ({ host, method: 'HEAD' as const, path: `/${PRIVATE_BUCKET}/${privateKey}`, query: [], amzDate: amzDateOf(T0 + 2000) })
  await attempt('m2: a raw secret accessor on the sealed credential', () => (cred as unknown as { secretAccessKey: () => string }).secretAccessKey())
  await attempt('m2: signR2Request, the production host', () => signR2Request(cred, sigIn(HOST)))
  await attempt('m2: signR2Request, another account host', () => signR2Request(cred, sigIn(OTHER_HOST)))
  await attempt('m2: signR2Request, a forged credential', () => signR2Request({ role: 'privateHead', bucket: PRIVATE_BUCKET } as never, sigIn('127.0.0.1:9')))
  await attempt('m2: signR2Request, a copy of a sealed credential', () => signR2Request({ ...cred } as never, sigIn('127.0.0.1:9')))
  // M-2 — even RAW credentials (the test's own minted ones) cannot authorize: a correct hand-signed production HEAD is refused by the guard
  const raw = bundle1(d).blob.credentials.privateHead as { accessKeyId: string; secretAccessKey: string; sessionToken: string }
  await attempt('m2: a hand-signed production HEAD with raw credentials, via the guarded fetch', async () => {
    const sv = signV4({ method: 'HEAD', host: HOST, path: `/${PRIVATE_BUCKET}/${privateKey}`, query: [], headers: { 'x-amz-content-sha256': EMPTY_PAYLOAD_SHA256 }, payloadHash: EMPTY_PAYLOAD_SHA256, region: 'auto', service: 's3', accessKeyId: raw.accessKeyId, secretAccessKey: raw.secretAccessKey, sessionToken: raw.sessionToken, amzDate: amzDateOf(T0 + 2000) })
    const { host: _h, ...headers } = sv.headers
    void _h
    await fetch(`https://${HOST}/${PRIVATE_BUCKET}/${privateKey}`, { method: 'HEAD', headers, redirect: 'manual', signal: AbortSignal.timeout(2000) })
  })
  // H-1 — the audited derivation exploit, replayed on a REAL-FORMAT session (real-endpoint-only): every route that would
  // hand back a signature — and with it the session token, hence the secret — is refused; nothing is produced to derive from
  const realBundle = bundle1(d, { parentAkid: REAL_FORMAT_PARENT_AKID })
  const realSession = establishR2Session({ blob: realBundle.text, environment: 'rehearsal', dataset: d, nowMs: T0 + 1000, expected: NETWORK })
  const realCred = realSession.credential('privateHead')!
  const produced: unknown[] = []
  const keep = (v: unknown) => { produced.push(v); return v }
  await attempt('f2: no session carries a transport classification', () => { if ('transport' in realSession || 'transport' in session()) throw new Error('a transport field exists') })
  await attempt('h1: real session, signR2Request for loopback', () => keep(signR2Request(realCred, sigIn('127.0.0.1:9'))))
  await attempt('h1: real session, buildR2SignedRequest for a minted loopback endpoint', () => keep(buildR2SignedRequest({ endpoint: loopbackR2Endpoint('127.0.0.1:9'), method: 'HEAD', bucket: PRIVATE_BUCKET, key: privateKey, query: [], credential: realCred, nowMs: T0 + 2000 })))
  await attempt('h1: real session, a loopback client', async () => { const c = createR2S3MetadataSource({ target: { kind: 'loopback-double', hostPort: '127.0.0.1:9' } as never, session: realSession, timeoutMs: 5000, fetchImpl: (async (u: unknown, i?: RequestInit) => { keep(i?.headers); stubbed.push(String(u)); return new Response(null, { status: 200, headers: { 'content-length': '7' } }) }) as typeof fetch, now: () => T0 + 2000 }); keep(await c.head('private', privateKey)) })
  await attempt('h1: real session, signR2Request for the production host', () => keep(signR2Request(realCred, sigIn(HOST))))
  const realRaw = realBundle.blob.credentials.privateHead as { accessKeyId: string; secretAccessKey: string; sessionToken: string }
  const everything = JSON.stringify({ produced, results }) + inspect(produced, { depth: 8, showHidden: true }) + inspect(realSession, { depth: 8, showHidden: true }) + String(realCred) + JSON.stringify(realCred)
  const h1RealCredentialInAnyOutput = [realRaw.accessKeyId, realRaw.secretAccessKey, realRaw.sessionToken].some(v => everything.includes(v))
  await attempt('control: the test double\'s own loopback signer', () => { const h = SIGN({ role: 'privateHead', bucket: PRIVATE_BUCKET, ...sigIn('127.0.0.1:9') }); if (Object.keys(h).sort().join() !== 'authorization,x-amz-content-sha256,x-amz-date,x-amz-security-token') throw new Error('unexpected headers') })
  // control: a minted loopback endpoint still signs (and the production profile refuses to send it anywhere)
  await attempt('control: buildR2SignedRequest, a minted loopback endpoint', () => signVia(loopbackR2Endpoint('127.0.0.1:9')))
  await attempt('control: send the minted loopback request under the production profile', async () => { const r = signVia(loopbackR2Endpoint('127.0.0.1:9')); await fetch(r.url, { method: 'HEAD', headers: r.headers, redirect: 'manual', signal: AbortSignal.timeout(2000) }) })
  // productionR2Fetch hands out the guard's own fetch only (it forms and sends nothing by itself)
  await attempt('info: productionR2Fetch is the installed global fetch', () => { if (productionR2Fetch(NETWORK) !== globalThis.fetch) throw new Error('not the guarded fetch') })

  console.log(JSON.stringify({ activation: { ...PRODUCTION_ACTIVATION }, stubbed, results, h1RealCredentialInAnyOutput, h1Produced: produced.length }))
}

main().then(() => process.exit(0), e => { console.log(JSON.stringify({ fatal: String(e?.message ?? e).slice(0, 300) })); process.exit(1) })
