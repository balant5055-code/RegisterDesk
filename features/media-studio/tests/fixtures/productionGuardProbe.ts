// Child-process probe for inventoryProductionNetwork.test.ts — NOT a test file and never imported by the app.
//
// Installs the P2.3 WP-3 PRODUCTION network profile and attempts every kind of request. NOTHING reaches a real
// service: (1) the guarded fetch sits over a RECORDING STUB (approved requests are recorded, never sent); (2) DNS is a
// FAKE resolver (installed before the guard, so the guard's connection-scoped lookup uses it) that answers only
// NON-PUBLIC addresses — so even the REAL undici fetch, captured before the guard (a bypass attempt), can never open a
// TCP connection; (3) every TCP attempt is counted through the socket 'connectionAttempt' event, with a positive control
// before the guard proving the counter works. Prints ONE JSON line.

import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import http2 from 'node:http2'
import tls from 'node:tls'
import dns from 'node:dns'
import dgram from 'node:dgram'
import childProcess from 'node:child_process'
import workerThreads from 'node:worker_threads'
import { syncBuiltinESMExports } from 'node:module'
import type { AddressInfo } from 'node:net'
import { installNetworkGuard, parseLoopbackHost } from '../../inventory/inventoryGuards'

const PROJECT = 'registerdesk-sim1'
const ROOT = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)`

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
  const fakeAnswers: Record<string, Array<{ address: string; family: number }>> = {
    'firestore.googleapis.com': [{ address: '10.0.0.5', family: 4 }],
    'oauth2.googleapis.com': [{ address: '169.254.169.254', family: 4 }],
    'cloudresourcemanager.googleapis.com': [{ address: 'fd00::1', family: 6 }, { address: '127.0.0.1', family: 4 }],
  }
  const lookups: string[] = []
  ;(dns as unknown as Record<string, unknown>).lookup = (host: string, opts: unknown, cb?: (...a: unknown[]) => void) => {
    const done = (typeof opts === 'function' ? opts : cb) as (...a: unknown[]) => void
    lookups.push(host)
    const list = fakeAnswers[host] ?? [{ address: '192.168.1.1', family: 4 }]
    const all = typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all
    process.nextTick(() => (all ? done(null, list) : done(null, list[0].address, list[0].family)))
  }
  syncBuiltinESMExports()

  // ── the REAL undici fetch, captured BEFORE the guard (a bypass attempt), and a recording stub underneath ──
  const realFetch = globalThis.fetch
  const stubbed: string[] = []
  globalThis.fetch = (async (input: unknown) => { stubbed.push(String(input)); return new Response('{}', { status: 200 }) }) as typeof fetch

  installNetworkGuard({ kind: 'production', projectId: PROJECT, databaseId: '(default)' })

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
      reason = (trip ?? '').slice(0, 200)
    }
    await new Promise(r => setTimeout(r, 30))                                     // let any (wrongly) started attempt surface
    results[name] = { outcome, reason, attempts: attempts - a0, stubbed: stubbed.length > s0 }
  }
  const ok = { redirect: 'manual' as const, signal: AbortSignal.timeout(2000) }
  const post = { ...ok, method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }

  // A. through the guarded fetch (stub underneath): approved shapes pass to the stub; everything else is refused
  await attempt('approved: database metadata', () => fetch(ROOT, ok))
  await attempt('approved: masked document get', () => fetch(`${ROOT}/documents/events/race-a-Ab12?mask.fieldPaths=uid`, ok))
  await attempt('approved: runQuery', () => fetch(`${ROOT}/documents:runQuery`, post))
  await attempt('approved: runAggregationQuery', () => fetch(`${ROOT}/documents:runAggregationQuery`, post))
  await attempt('approved: tokeninfo', () => fetch('https://oauth2.googleapis.com/tokeninfo', { ...post, headers: { 'content-type': 'application/x-www-form-urlencoded' } }))
  await attempt('approved: testIamPermissions', () => fetch(`https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}:testIamPermissions`, { ...post, headers: { authorization: 'Bearer ya29.probe' } }))
  await attempt('refused: unapproved host', () => fetch('https://www.googleapis.com/x', ok))
  await attempt('refused: iamcredentials', () => fetch('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/x:generateAccessToken', post))
  await attempt('refused: metadata server', () => fetch('http://169.254.169.254/computeMetadata/v1/', ok))
  await attempt('refused: loopback', () => fetch('https://127.0.0.1/', ok))
  await attempt('refused: http', () => fetch(ROOT.replace('https:', 'http:'), ok))
  await attempt('refused: port 8443', () => fetch(ROOT.replace('googleapis.com', 'googleapis.com:8443'), ok))
  await attempt('refused: other project', () => fetch(ROOT.replace(PROJECT, 'registerdesk-c91a3'), ok))
  await attempt('refused: commit', () => fetch(`${ROOT}/documents:commit`, post))
  await attempt('refused: DELETE', () => fetch(`${ROOT}/documents/events/race-a-Ab12?mask.fieldPaths=uid`, { ...ok, method: 'DELETE' }))
  await attempt('refused: redirect follow', () => fetch(ROOT, { signal: AbortSignal.timeout(2000) }))
  await attempt('refused: no signal', () => fetch(ROOT, { redirect: 'manual' }))
  await attempt('refused: dispatcher option', () => fetch(ROOT, { ...ok, dispatcher: {} } as RequestInit))
  await attempt('refused: Request object', () => fetch(new Request(ROOT, { redirect: 'manual' })))
  await attempt('refused: Google token to another host', () => fetch('https://evil.example/', { ...ok, headers: { Authorization: 'Bearer ya29.probe' } }))

  // B. BYPASS attempts with the REAL undici fetch captured before the guard — the lower layers must still refuse
  await attempt('bypass: real fetch, unapproved host', () => realFetch('https://guard-probe.invalid/x', ok))
  await attempt('bypass: real fetch, plain http', () => realFetch('http://firestore.googleapis.com/x', ok))
  await attempt('bypass: real fetch, approved host → private DNS', () => realFetch(`${ROOT}`, ok))
  await attempt('bypass: real fetch, approved host → metadata DNS', () => realFetch('https://oauth2.googleapis.com/tokeninfo', { ...ok, method: 'POST' }))
  await attempt('bypass: real fetch, approved host → ULA + loopback DNS', () => realFetch(`https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}:testIamPermissions`, { ...ok, method: 'POST' }))

  // C. raw TLS
  await attempt('tls: servername mismatch', () => tls.connect({ host: 'firestore.googleapis.com', servername: 'evil.example', port: 443 }))
  await attempt('tls: port 444', () => tls.connect({ host: 'firestore.googleapis.com', servername: 'firestore.googleapis.com', port: 444 }))
  await attempt('tls: unapproved host', () => tls.connect({ host: 'evil.example', servername: 'evil.example', port: 443 }))
  await attempt('tls: caller lookup', () => tls.connect({ host: 'firestore.googleapis.com', servername: 'firestore.googleapis.com', port: 443, lookup: () => undefined } as tls.ConnectionOptions))
  await attempt('tls: caller socket', () => tls.connect({ host: 'firestore.googleapis.com', servername: 'firestore.googleapis.com', port: 443, socket: new net.Socket() }))
  await attempt('tls: positional form', () => (tls.connect as unknown as (...a: unknown[]) => unknown)(443, 'firestore.googleapis.com'))

  // D. side channels
  await attempt('net.connect', () => net.connect({ host: 'firestore.googleapis.com', port: 443 }))
  await attempt('net.createConnection', () => net.createConnection({ host: '127.0.0.1', port: 9 }))
  await attempt('http.request', () => http.request('http://firestore.googleapis.com/'))
  await attempt('https.request', () => https.request('https://firestore.googleapis.com/'))
  await attempt('http2.connect', () => http2.connect('https://firestore.googleapis.com'))
  await attempt('dgram.createSocket', () => dgram.createSocket('udp4'))
  await attempt('child_process.spawn', () => childProcess.spawn('curl', ['https://example.com']))
  await attempt('child_process.execSync', () => childProcess.execSync('echo x'))
  await attempt('worker_threads.Worker', () => new workerThreads.Worker('process.exit(0)', { eval: true }))
  await attempt('dns.lookup (global)', () => new Promise((res, rej) => { try { dns.lookup('firestore.googleapis.com', (e: unknown) => (e ? rej(e) : res(1))) } catch (e) { rej(e) } }))
  await attempt('dns.promises.lookup (global)', () => dns.promises.lookup('firestore.googleapis.com'))

  // E. one install only
  await attempt('second install: a different profile', () => installNetworkGuard(parseLoopbackHost('127.0.0.1:18085')!))
  await attempt('second install: offline', () => installNetworkGuard(null))
  await attempt('second install: the same profile (no-op)', () => installNetworkGuard({ kind: 'production', projectId: PROJECT, databaseId: '(default)' }))

  console.log(JSON.stringify({ controlAttempts, totalAttempts: attempts, stubbedCount: stubbed.length, lookups, results }))
}

main().then(() => process.exit(0), e => { console.log(JSON.stringify({ fatal: String(e?.message ?? e).slice(0, 300) })); process.exit(1) })
