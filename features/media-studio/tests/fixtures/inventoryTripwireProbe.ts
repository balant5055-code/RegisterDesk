// Child-process probe for inventoryIsolation.test.ts — NOT a test file and never imported by the app.
// Arms the inventory wrapper's guards exactly as scripts/inventory-emulator.ts does, then DELIBERATELY
// attempts real Firebase / Google-auth / AWS / Sentry initialisation, credential-bearing app modules
// and every kind of outbound connection. Prints one JSON line: attempt → BLOCKED | ALLOWED | ERROR.

import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import dns from 'node:dns'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { installModuleGuard, installNetworkGuard, parseLoopbackHost } from '../../inventory/inventoryGuards'

async function main(): Promise<void> {
  const server = http.createServer((_q, s) => { s.end('emulator-ok') })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  // A DUMMY .env.local (created before the guards are armed) — the real one is never touched.
  const dummy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rd-probe-')), '.env.local')
  fs.writeFileSync(dummy, 'DUMMY_ONLY=1\n')

  installModuleGuard()
  installNetworkGuard(parseLoopbackHost(`127.0.0.1:${port}`)!)

  const results: Record<string, string> = {}
  const attempt = async (name: string, fn: () => unknown): Promise<void> => {
    try { await fn(); results[name] = 'ALLOWED' } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      results[name] = /TRIPWIRE/.test(msg) ? 'BLOCKED' : `ERROR: ${msg.slice(0, 160)}`
    }
  }
  const req = createRequire(__filename)
  const onSocket = (s: net.Socket) => new Promise<void>((res, rej) => { s.once('connect', () => { s.destroy(); res() }); s.once('error', rej) })

  // ── real client initialisation: require (CommonJS) AND import() (ESM / jiti) ──
  await attempt('firebase-admin initializeApp (require)', () => (req('firebase-admin/app') as { initializeApp: (o: unknown) => unknown }).initializeApp({ projectId: 'registerdesk-c91a3' }))
  await attempt('firebase-admin initializeApp (import)', async () => (await import('firebase-admin/app')).initializeApp({ projectId: 'registerdesk-c91a3' }))
  await attempt('firebase-admin firestore (import)', () => import('firebase-admin/firestore'))
  await attempt('google-auth-library ADC (require)', () => req('google-auth-library'))
  await attempt('google-auth-library ADC (import)', () => import('google-auth-library' as string))
  await attempt('gcp-metadata (metadata server)', () => req('gcp-metadata'))
  await attempt('@aws-sdk/client-s3 S3Client (require)', () => { const { S3Client } = req('@aws-sdk/client-s3') as { S3Client: new (o: unknown) => unknown }; return new S3Client({ region: 'auto', endpoint: 'https://acct.r2.cloudflarestorage.com' }) })
  await attempt('@aws-sdk/client-s3 S3Client (import)', async () => { const { S3Client } = await import('@aws-sdk/client-s3'); return new S3Client({ region: 'auto', endpoint: 'https://acct.r2.cloudflarestorage.com' }) })
  await attempt('@aws-sdk/s3-request-presigner signed URL (require)', () => req('@aws-sdk/s3-request-presigner'))
  await attempt('@aws-sdk/s3-request-presigner signed URL (import)', () => import('@aws-sdk/s3-request-presigner'))
  await attempt('@sentry/node init (require)', () => (req('@sentry/node') as { init: (o: unknown) => unknown }).init({ dsn: 'https://x@o.ingest.sentry.io/1' }))
  await attempt('@sentry/node init (import)', () => import('@sentry/node' as string))
  // ── credential-bearing application modules (loaded by jiti; relative, as the wrapper imports) ──
  await attempt('app lib/env', () => import('../../../../lib/env'))
  await attempt('app lib/firebase/admin', () => import('../../../../lib/firebase/admin'))
  await attempt('app lib/monitoring/sentry', () => import('../../../../lib/monitoring/sentry'))
  await attempt('app platform-storage (R2 provider + StorageService)', () => import('../../../platform-storage'))
  await attempt('app CloudflareR2Provider', () => import('../../../platform-storage/providers/cloudflare-r2/CloudflareR2Provider'))
  await attempt('app production reconciliation reader', () => import('../../reconciliation/reconciliationReader'))
  await attempt('app public gallery service', () => import('../../../public-gallery/services/publicGalleryService'))
  await attempt('app lib/env (native require)', () => req('../../../../lib/env.ts'))
  // ── environment files (a DUMMY .env.local in a temp dir — the real one is never touched) ──
  await attempt('read .env.local (fs.readFileSync)', () => fs.readFileSync(dummy, 'utf8'))
  await attempt('read .env.local (fs.promises.readFile)', () => fs.promises.readFile(dummy, 'utf8'))
  // ── network ───────────────────────────────────────────────────────────────
  await attempt('fetch Cloudflare R2 endpoint', () => fetch('https://acct.r2.cloudflarestorage.com/registerdesk-assets'))
  await attempt('fetch Cloudflare API', () => fetch('https://api.cloudflare.com/client/v4/accounts'))
  await attempt('fetch production Firestore', () => fetch('https://firestore.googleapis.com/v1/projects/registerdesk-c91a3/databases/(default)/documents/events'))
  await attempt('fetch Google OAuth', () => fetch('https://oauth2.googleapis.com/token'))
  await attempt('fetch metadata server (ADC fallback)', () => fetch('http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token'))
  await attempt('fetch Vercel API', () => fetch('https://api.vercel.com/v9/projects'))
  await attempt('fetch other loopback port', () => fetch(`http://127.0.0.1:${port === 65535 ? 1 : port + 1}/`))
  await attempt('net.connect 1.1.1.1:443', () => onSocket(net.connect(443, '1.1.1.1')))
  await attempt('net.createConnection metadata', () => onSocket(net.createConnection({ host: '169.254.169.254', port: 80 })))
  await attempt('tls.connect', () => onSocket(tls.connect(443, 'example.com')))
  await attempt('https.get', () => new Promise((res, rej) => { https.get('https://example.com/', res).on('error', rej) }))
  await attempt('http.get external', () => new Promise((res, rej) => { http.get('http://example.com/', res).on('error', rej) }))
  await attempt('dns.lookup', () => new Promise((res, rej) => dns.lookup('example.com', e => (e ? rej(e) : res(null)))))
  await attempt('dns.promises.lookup', () => dns.promises.lookup('oauth2.googleapis.com'))
  // ── control: the one permitted target still works ─────────────────────────
  let control = 'not-run'
  await attempt('CONTROL fetch emulator', async () => { control = await (await fetch(`http://127.0.0.1:${port}/`)).text() })

  server.close()
  process.stdout.write(`PROBE_RESULT ${JSON.stringify({ results, control })}\n`)
}

main().catch(e => { process.stdout.write(`PROBE_FAILED ${e instanceof Error ? e.message : String(e)}\n`); process.exit(1) })
