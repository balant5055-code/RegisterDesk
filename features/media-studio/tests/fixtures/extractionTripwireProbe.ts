// Child-process probe for inventoryExtractionIsolation.test.ts — NOT a test file, never imported by the app.
// Arms the guards, proves the extraction modules load UNDER them, then deliberately attempts real
// client initialisation, credential lookup, network/DNS, object-content and URL access.

import { createRequire } from 'node:module'
import dns from 'node:dns'
import net from 'node:net'
import { installModuleGuard, installNetworkGuard, parseLoopbackHost } from '../../inventory/inventoryGuards'

async function main(): Promise<void> {
  installModuleGuard()
  installNetworkGuard(parseLoopbackHost('127.0.0.1:18099')!)
  const results: Record<string, string> = {}
  const attempt = async (name: string, fn: () => unknown) => {
    try { await fn(); results[name] = 'ALLOWED' } catch (e) {
      const m = e instanceof Error ? e.message : String(e)
      results[name] = /TRIPWIRE/.test(m) ? 'BLOCKED' : `ERROR: ${m.slice(0, 140)}`
    }
  }
  // the extraction stack itself must load under the guards
  const ext = await import('../../inventory/extraction/firestoreMetadataExtractor')
  const r2 = await import('../../inventory/extraction/r2MetadataExtractor')
  const fakes = await import('../../inventory/extraction/fakeSources')
  const imp = await import('../../inventory/extraction/datasetImporter')
  const seed = await import('../../inventory/extraction/emulatorSeeder')
  results['LOADED extraction modules'] = [ext.extractFirestoreMetadata, r2.extractR2Metadata, fakes.createFakeR2MetadataSource, imp.importDataset, seed.createEmulatorSeeder].every(f => typeof f === 'function') ? 'ALLOWED' : 'ERROR'

  const req = createRequire(__filename)
  await attempt('Firebase Admin initializeApp', () => (req('firebase-admin/app') as { initializeApp: (o: unknown) => unknown }).initializeApp({ projectId: 'registerdesk-c91a3' }))
  await attempt('Firebase Admin applicationDefault (import)', async () => (await import('firebase-admin/app')).applicationDefault())
  await attempt('Google credential lookup (google-auth-library)', async () => { const { GoogleAuth } = await import('google-auth-library' as string); return new GoogleAuth().getClient() })
  await attempt('metadata server lookup (gcp-metadata)', () => req('gcp-metadata'))
  await attempt('AWS/R2 S3Client', async () => { const { S3Client } = await import('@aws-sdk/client-s3'); return new S3Client({ region: 'auto', endpoint: 'https://acct.r2.cloudflarestorage.com' }) })
  await attempt('signed URL generation (presigner)', () => import('@aws-sdk/s3-request-presigner'))
  await attempt('Sentry', () => import('@sentry/node' as string))
  await attempt('fetch Google OAuth token endpoint', () => fetch('https://oauth2.googleapis.com/token'))
  await attempt('fetch metadata server', () => fetch('http://169.254.169.254/computeMetadata/v1/'))
  await attempt('fetch production Firestore', () => fetch('https://firestore.googleapis.com/v1/projects/registerdesk-c91a3/databases/(default)/documents/mediaAssets'))
  await attempt('fetch Cloudflare R2', () => fetch('https://acct.r2.cloudflarestorage.com/registerdesk-assets?list-type=2'))
  await attempt('fetch Cloudflare API', () => fetch('https://api.cloudflare.com/client/v4/accounts'))
  await attempt('fetch Vercel API', () => fetch('https://api.vercel.com/v9/projects'))
  await attempt('net.connect external', () => new Promise((res, rej) => { const s = net.connect(443, '1.1.1.1'); s.once('connect', res); s.once('error', rej) }))
  await attempt('DNS lookup', () => dns.promises.lookup('storage.googleapis.com'))
  const src = fakes.createFakeR2MetadataSource({ privateBucket: 'p-bucket', publicBucket: 'q-bucket', private: [{ key: 'events/x/photos/medium/a.jpg', size: 1, contentType: 'image/jpeg', etag: 'e', body: 'BYTES' }], public: [] })
  await attempt('object content via getObject', () => (src as unknown as { getObject: (k: string) => unknown }).getObject('events/x/photos/medium/a.jpg'))
  await attempt('object content via body', () => (src as unknown as Record<string, unknown>).body)
  await attempt('signed URL via source', () => (src as unknown as { signedUrl: (k: string) => unknown }).signedUrl('events/x/photos/medium/a.jpg'))
  await attempt('public URL via source', () => (src as unknown as { publicUrl: (k: string) => unknown }).publicUrl('events/x/photos/medium/a.jpg'))
  await attempt('extraction outside the allow-list', () => ext.assertAllowedPath('registrations'))
  process.stdout.write(`PROBE_RESULT ${JSON.stringify(results)}\n`)
}
main().catch(e => { process.stdout.write(`PROBE_FAILED ${e instanceof Error ? e.message : String(e)}\n`); process.exit(1) })
