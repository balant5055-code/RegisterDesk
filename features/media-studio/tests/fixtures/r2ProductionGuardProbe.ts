// Child-process probe for inventoryR2Network.test.ts — NOT a test file and never imported by the app.
//
// P2.3 WP-7 (W7-i) — installs the PRODUCTION network profile WITH its R2 block and attempts every kind of R2 request.
// NOTHING reaches a real service, exactly as productionGuardProbe.ts: (1) the guarded fetch sits over a RECORDING STUB
// (approved requests are recorded, never sent); (2) DNS is a FAKE resolver installed before the guard that answers only
// NON-PUBLIC addresses — so even the REAL undici fetch, captured before the guard, can never open a TCP connection;
// (3) every TCP attempt is counted, with a positive control before the guard. The SigV4 values are well-formed TEST
// strings (the guard checks structure; the stub never verifies them). Prints ONE JSON line.

import net from 'node:net'
import tls from 'node:tls'
import dns from 'node:dns'
import { syncBuiltinESMExports } from 'node:module'
import type { AddressInfo } from 'node:net'
import { installNetworkGuard, productionR2Fetch } from '../../inventory/inventoryGuards'

const PROJECT = 'registerdesk-sim1'
const ACCOUNT = '0123456789abcdef0123456789abcdef'
const OTHER = 'fedcba9876543210fedcba9876543210'
const HOST = `${ACCOUNT}.r2.cloudflarestorage.com`
const PRIV = 'emu-private-assets'
const PUB = 'emu-public-assets'
const R2 = { environment: 'rehearsal' as const, accountId: ACCOUNT, privateBucket: PRIV, publicBucket: PUB }
const PROFILE = { kind: 'production' as const, projectId: PROJECT, databaseId: '(default)', r2: R2 }
const ROOT = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)`
const KEY = 'events/race-a-Ab12/photos/medium/00000001-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
const LIST = `https://${HOST}/${PUB}?list-type=2&encoding-type=url&prefix=&max-keys=1000`
const AUTH = `AWS4-HMAC-SHA256 Credential=SENTINELPROBEKEY0000000000000001/20261124/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=${'a'.repeat(64)}`
const SIGNED = { authorization: AUTH, 'x-amz-date': '20261124T090000Z', 'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'x-amz-security-token': 'probe-session-token' }

async function main(): Promise<void> {
  // ── TCP attempt counter (+ positive control BEFORE the guard) ──
  let attempts = 0
  const origEmit = net.Socket.prototype.emit
  net.Socket.prototype.emit = function (this: net.Socket, ev: string | symbol, ...a: unknown[]) { if (ev === 'connectionAttempt') attempts++; return (origEmit as (...x: unknown[]) => boolean).call(this, ev, ...a) } as typeof origEmit
  const server = net.createServer(s => s.end())
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  await new Promise<void>((res, rej) => { const s = net.connect({ host: '127.0.0.1', port: (server.address() as AddressInfo).port }); s.once('connect', () => { s.destroy(); res() }); s.once('error', rej) })
  server.close()
  const controlAttempts = attempts
  attempts = 0

  // ── a FAKE resolver: only NON-PUBLIC answers (the guard captures it as its raw lookup) ──
  const lookups: string[] = []
  ;(dns as unknown as Record<string, unknown>).lookup = (host: string, opts: unknown, cb?: (...a: unknown[]) => void) => {
    const done = (typeof opts === 'function' ? opts : cb) as (...a: unknown[]) => void
    lookups.push(host)
    const list = [{ address: '10.0.0.7', family: 4 }]
    const all = typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all
    process.nextTick(() => (all ? done(null, list) : done(null, list[0].address, list[0].family)))
  }
  syncBuiltinESMExports()

  // ── the REAL undici fetch, captured BEFORE the guard (a bypass attempt), and a recording stub underneath ──
  const realFetch = globalThis.fetch
  const stubbed: string[] = []
  // what each request that passed the guard ACTUALLY carried (as fetch would merge it): which credential kinds, per host
  const carried: Array<{ host: string; google: boolean; aws4: boolean; token: boolean }> = []
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    stubbed.push(String(input))
    const h = new Headers(init?.headers)
    const a = h.get('authorization') ?? ''
    carried.push({ host: new URL(String(input)).hostname, google: /ya29\./.test(a), aws4: /AWS4-HMAC-SHA256/.test(a), token: h.has('x-amz-security-token') })
    return new Response(null, { status: 200 })
  }) as typeof fetch

  installNetworkGuard(PROFILE)

  const results: Record<string, { outcome: string; reason: string; attempts: number; stubbed: boolean }> = {}
  const attempt = async (name: string, fn: () => unknown): Promise<void> => {
    const a0 = attempts; const s0 = stubbed.length
    let outcome: string
    let reason = ''
    try { await fn(); outcome = 'ALLOWED' } catch (e) {
      const chain: string[] = []; let x: unknown = e
      while (x) { chain.push(x instanceof Error ? x.message : String(x)); x = (x as { cause?: unknown }).cause }
      const trip = chain.find(m => /TRIPWIRE/.test(m))
      outcome = trip ? 'BLOCKED' : `ERROR: ${chain.join(' <- ').slice(0, 200)}`
      reason = (trip ?? '').slice(0, 240)
    }
    await new Promise(r => setTimeout(r, 30))                                     // let any (wrongly) started attempt surface
    results[name] = { outcome, reason, attempts: attempts - a0, stubbed: stubbed.length > s0 }
  }
  const ok = () => ({ redirect: 'manual' as const, signal: AbortSignal.timeout(2000) })
  const r2 = (url: string, o: Record<string, unknown> = {}) => fetch(url, { ...ok(), method: 'GET', headers: SIGNED, ...o } as RequestInit)
  const head = (url: string, o: Record<string, unknown> = {}) => r2(url, { method: 'HEAD', ...o })
  const without = (k: string) => Object.fromEntries(Object.entries(SIGNED).filter(([n]) => n !== k))

  // A. through the guarded fetch (stub underneath): the approved R2 shapes pass; everything else is refused
  await attempt('approved: r2 list (whole public bucket)', () => r2(LIST))
  await attempt('approved: r2 list (one event folder, continuation token)', () => r2(`https://${HOST}/${PUB}?list-type=2&encoding-type=url&prefix=events%2Frace-a-Ab12%2Fphotos%2Fmedium%2F&max-keys=1000&continuation-token=abc%2B%2F%3D`))
  await attempt('approved: r2 head (private)', () => head(`https://${HOST}/${PRIV}/${KEY}`))
  await attempt('approved: r2 head (public)', () => head(`https://${HOST}/${PUB}/${KEY}`))
  await attempt('approved: r2 head (explicit :443)', () => head(`https://${HOST}:443/${PUB}/${KEY}`))
  await attempt('approved: firestore database metadata (R2 block present)', () => fetch(ROOT, ok()))

  await attempt('refused: r2 another account', () => r2(LIST.replace(ACCOUNT, OTHER)))
  await attempt('refused: r2 jurisdiction host', () => r2(LIST.replace(HOST, `${ACCOUNT}.eu.r2.cloudflarestorage.com`)))
  await attempt('refused: r2 virtual-hosted bucket', () => head(`https://${PUB}.${HOST}/${KEY}`))
  await attempt('refused: r2.dev public URL', () => head(`https://pub-0123.r2.dev/${KEY}`))
  await attempt('refused: custom domain', () => head(`https://media.example.com/${KEY}`))
  await attempt('refused: IP literal', () => head(`https://104.18.0.1/${PUB}/${KEY}`))
  await attempt('refused: http', () => r2(LIST.replace('https:', 'http:')))
  await attempt('refused: port 8443', () => r2(LIST.replace(HOST, `${HOST}:8443`)))
  await attempt('refused: uppercase host', () => r2(LIST.replace(HOST, HOST.toUpperCase())))
  await attempt('refused: trailing-dot host', () => r2(LIST.replace(HOST, `${HOST}.`)))
  await attempt('refused: user-info', () => r2(LIST.replace(HOST, `u@${HOST}`)))
  await attempt('refused: fragment', () => r2(`${LIST}#x`))
  await attempt('refused: no session token', () => r2(LIST, { headers: without('x-amz-security-token') }))
  await attempt('refused: no authorization', () => r2(LIST, { headers: without('authorization') }))
  await attempt('refused: another signing scope', () => r2(LIST, { headers: { ...SIGNED, authorization: AUTH.replace('/auto/', '/us-east-1/') } }))
  await attempt('refused: fewer signed headers', () => r2(LIST, { headers: { ...SIGNED, authorization: AUTH.replace(';x-amz-security-token', '') } }))
  await attempt('refused: Google token to R2', () => r2(LIST, { headers: { ...SIGNED, authorization: 'Bearer ya29.probe' } }))
  await attempt('refused: AWS4 signature to Google', () => fetch(ROOT, { ...ok(), headers: { authorization: AUTH } }))
  await attempt('refused: session token to Google', () => fetch(ROOT, { ...ok(), headers: { 'x-amz-security-token': 'probe-session-token' } }))
  await attempt('refused: GetObject', () => r2(`https://${HOST}/${PUB}/${KEY}`))
  await attempt('refused: PUT', () => r2(`https://${HOST}/${PUB}/${KEY}`, { method: 'PUT', body: 'x' }))
  await attempt('refused: DELETE', () => r2(`https://${HOST}/${PUB}/${KEY}`, { method: 'DELETE' }))
  await attempt('refused: POST (multi-delete)', () => r2(`https://${HOST}/${PUB}?delete`, { method: 'POST', body: '<Delete/>' }))
  await attempt('refused: HEAD with a body', () => head(`https://${HOST}/${PRIV}/${KEY}`, { body: 'x' }))
  await attempt('refused: list the private bucket', () => r2(LIST.replace(`/${PUB}?`, `/${PRIV}?`)))
  await attempt('refused: head another bucket', () => head(`https://${HOST}/registerdesk-assets/${KEY}`))
  await attempt('refused: list without encoding-type', () => r2(LIST.replace('&encoding-type=url', '')))
  await attempt('refused: list with encoding-type=none', () => r2(LIST.replace('encoding-type=url', 'encoding-type=none')))
  await attempt('refused: list with a delimiter', () => r2(`${LIST}&delimiter=%2F`))
  await attempt('refused: list with a repeated parameter', () => r2(`${LIST}&prefix=`))
  await attempt('refused: list with max-keys 1001', () => r2(LIST.replace('max-keys=1000', 'max-keys=1001')))
  await attempt('refused: list a broad prefix', () => r2(LIST.replace('prefix=', 'prefix=events%2F')))
  await attempt('refused: presigned query on a HEAD', () => head(`https://${HOST}/${PUB}/${KEY}?X-Amz-Signature=${'b'.repeat(64)}`))
  await attempt('refused: a percent-encoded key segment', () => head(`https://${HOST}/${PUB}/events/%2E%2E/x.jpg`))
  await attempt('refused: a key outside events/', () => head(`https://${HOST}/${PUB}/certificates/c.pdf`))
  await attempt('refused: redirect follow', () => r2(LIST, { redirect: 'follow' }))
  await attempt('refused: no signal', () => fetch(LIST, { redirect: 'manual', method: 'GET', headers: SIGNED }))
  await attempt('refused: dispatcher option', () => r2(LIST, { dispatcher: {} }))

  // A2. P2.3 WP-7 (W7-i hardening) — M-1: duplicate / merged Authorization in EVERY header shape and order, both
  // directions; L-2: the R2 header allow-list (positive: the four signed headers as a record, an array, a Headers instance)
  const GOOGLE = 'Bearer ya29.AUDIT-GOOGLE-TOKEN'
  const TOKEN = SIGNED['x-amz-security-token']
  const asHeaders = (pairs: Array<[string, string]>) => { const h = new Headers(); for (const [k, v] of pairs) h.append(k, v); return h }
  const r2Pairs = (first: string, second: string): Array<[string, string]> => [['authorization', first], ['authorization', second], ['x-amz-date', SIGNED['x-amz-date']], ['x-amz-content-sha256', SIGNED['x-amz-content-sha256']], ['x-amz-security-token', TOKEN]]
  const g2 = (headers: unknown) => fetch(ROOT, { ...ok(), headers: headers as HeadersInit })
  await attempt('approved: r2 list (headers as an array of pairs)', () => r2(LIST, { headers: Object.entries(SIGNED) }))
  await attempt('approved: r2 list (headers as a Headers instance)', () => r2(LIST, { headers: new Headers(SIGNED) }))
  await attempt('refused: m1 Google→R2, record, AWS4 first', () => r2(LIST, { headers: { ...SIGNED, Authorization: GOOGLE } }))
  await attempt('refused: m1 Google→R2, record, Google first', () => r2(LIST, { headers: { Authorization: GOOGLE, ...SIGNED } }))
  await attempt('refused: m1 Google→R2, record, AUTHORIZATION', () => r2(LIST, { headers: { ...SIGNED, AUTHORIZATION: GOOGLE } }))
  await attempt('refused: m1 Google→R2, array, AWS4 first', () => r2(LIST, { headers: r2Pairs(AUTH, GOOGLE) }))
  await attempt('refused: m1 Google→R2, array, Google first', () => r2(LIST, { headers: r2Pairs(GOOGLE, AUTH) }))
  await attempt('refused: m1 Google→R2, Headers, AWS4 first', () => r2(LIST, { headers: asHeaders(r2Pairs(AUTH, GOOGLE)) }))
  await attempt('refused: m1 Google→R2, Headers, Google first', () => r2(LIST, { headers: asHeaders(r2Pairs(GOOGLE, AUTH)) }))
  await attempt('refused: m1 AWS4→Google, record, Google first', () => g2({ authorization: GOOGLE, Authorization: AUTH }))
  await attempt('refused: m1 AWS4→Google, record, AWS4 first', () => g2({ Authorization: AUTH, authorization: GOOGLE }))
  await attempt('refused: m1 AWS4→Google, array, Google first', () => g2([['authorization', GOOGLE], ['Authorization', AUTH]]))
  await attempt('refused: m1 AWS4→Google, array, AWS4 first', () => g2([['authorization', AUTH], ['authorization', GOOGLE]]))
  await attempt('refused: m1 AWS4→Google, Headers, Google first', () => g2(asHeaders([['authorization', GOOGLE], ['authorization', AUTH]])))
  await attempt('refused: m1 AWS4→Google, Headers, AWS4 first', () => g2(asHeaders([['authorization', AUTH], ['authorization', GOOGLE]])))
  await attempt('refused: m1 two Google tokens to Google (record)', () => g2({ authorization: GOOGLE, Authorization: 'Bearer ya29.SECOND' }))
  await attempt('refused: m1 duplicate session token to R2 (array)', () => r2(LIST, { headers: [...Object.entries(SIGNED), ['X-Amz-Security-Token', TOKEN]] }))
  await attempt('refused: m1 a session token to Google', () => g2({ authorization: GOOGLE, 'x-amz-security-token': TOKEN }))
  await attempt('refused: m1 an x-amz-date to Google', () => g2({ authorization: GOOGLE, 'x-amz-date': SIGNED['x-amz-date'] }))
  await attempt('refused: l2 an extra custom header', () => r2(LIST, { headers: { ...SIGNED, 'x-exfil': 'data' } }))
  await attempt('refused: l2 a content type', () => r2(LIST, { headers: { ...SIGNED, 'content-type': 'application/xml' } }))
  await attempt('refused: l2 a range header', () => head(`https://${HOST}/${PRIV}/${KEY}`, { headers: { ...SIGNED, range: 'bytes=0-1' } }))
  await attempt('refused: l2 another x-amz header', () => r2(LIST, { headers: { ...SIGNED, 'x-amz-acl': 'public-read' } }))
  await attempt('refused: l2 a missing x-amz-date', () => r2(LIST, { headers: without('x-amz-date') }))
  await attempt('refused: l2 UNSIGNED-PAYLOAD', () => r2(LIST, { headers: { ...SIGNED, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' } }))

  // B. productionR2Fetch: the guard's own fetch, for exactly the pinned R2 block only
  await attempt('productionR2Fetch: the pinned target', () => { if (productionR2Fetch(R2) !== globalThis.fetch) throw new Error('not the guarded fetch') })
  await attempt('productionR2Fetch: another account', () => productionR2Fetch({ ...R2, accountId: OTHER }))
  await attempt('productionR2Fetch: another bucket', () => productionR2Fetch({ ...R2, publicBucket: 'emu-public-other' }))
  await attempt('productionR2Fetch: another environment', () => productionR2Fetch({ ...R2, environment: 'production' }))

  // C. BYPASS attempts with the REAL undici fetch captured before the guard — the lower layers must still refuse
  await attempt('bypass: real fetch, R2 host → private DNS', () => realFetch(LIST, { ...ok(), headers: SIGNED }))
  await attempt('bypass: real fetch, another account', () => realFetch(LIST.replace(ACCOUNT, OTHER), { ...ok(), headers: SIGNED }))

  // D. raw TLS to the R2 host
  await attempt('tls: r2 servername mismatch', () => tls.connect({ host: HOST, servername: 'evil.example', port: 443 }))
  await attempt('tls: r2 port 444', () => tls.connect({ host: HOST, servername: HOST, port: 444 }))
  await attempt('tls: r2 verification disabled', () => tls.connect({ host: HOST, servername: HOST, port: 443, rejectUnauthorized: false }))
  await attempt('tls: r2 custom CA', () => tls.connect({ host: HOST, servername: HOST, port: 443, ca: 'probe-ca' }))
  await attempt('tls: r2 custom identity check', () => tls.connect({ host: HOST, servername: HOST, port: 443, checkServerIdentity: () => undefined }))
  await attempt('tls: r2 approved shape (production not activated)', () => tls.connect({ host: HOST, servername: HOST, port: 443 }))   // M-2
  await attempt('tls: another account', () => tls.connect({ host: `${OTHER}.r2.cloudflarestorage.com`, servername: `${OTHER}.r2.cloudflarestorage.com`, port: 443 }))

  // E. one install only
  await attempt('second install: another R2 block', () => installNetworkGuard({ ...PROFILE, r2: { ...R2, accountId: OTHER } }))
  await attempt('second install: without the R2 block', () => installNetworkGuard({ kind: 'production', projectId: PROJECT, databaseId: '(default)' }))
  await attempt('second install: the same profile (no-op)', () => installNetworkGuard({ ...PROFILE, r2: { ...R2 } }))

  console.log(JSON.stringify({ controlAttempts, totalAttempts: attempts, stubbedCount: stubbed.length, stubbed, carried, lookups, results }))
}

main().then(() => process.exit(0), e => { console.log(JSON.stringify({ fatal: String(e?.message ?? e).slice(0, 300) })); process.exit(1) })
