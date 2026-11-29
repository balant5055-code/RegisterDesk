// RD-STORAGE-04 Phase 1.1 · F6 — public image hosts come ONLY from validated public storage config.
//
//   • next.config.ts r2RemotePattern() is a self-contained copy of the storage rule (next.config.ts
//     cannot safely import a TS module — see the comment there). This suite proves the copy and
//     features/platform-storage/utils/storageTopology.ts agree across an env matrix.
//   • lib/events/galleryLimits.ts platformStorageHosts() trusts an R2 host only when validated.

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  validatePublicMediaHostname, validatedPublicMediaHost,
} from '@/features/platform-storage/utils/storageTopology'

const FIXED_IMAGE_HOSTS = new Set([
  'firebasestorage.googleapis.com', 'storage.googleapis.com', 'res.cloudinary.com', 'images.unsplash.com',
])

const FULL = {
  R2_BUCKET: 'registerdesk-assets', R2_PUBLIC_BUCKET: 'registerdesk-public',
  R2_PUBLIC_URL: 'https://media.registerdesk.example', R2_PUBLIC_BUCKET_ENV: 'production', VERCEL_ENV: 'production',
}
type Env = Partial<typeof FULL>
const KEYS = Object.keys(FULL) as (keyof typeof FULL)[]

function stub(env: Env) {
  for (const k of KEYS) vi.stubEnv(k, env[k] ?? '')
  vi.stubEnv('NEXT_PUBLIC_R2_PUBLIC_HOST', '')
}

async function r2Patterns(env: Env) {
  stub(env)
  vi.resetModules()
  const cfg = (await import('../../next.config')).default
  return (cfg.images?.remotePatterns ?? [])
    .filter(p => typeof p === 'object' && 'hostname' in p && !FIXED_IMAGE_HOSTS.has(p.hostname))
    .map(p => p as { protocol?: string; hostname: string; pathname?: string })
}

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules() })

const MATRIX: [string, Env][] = [
  ['fully configured production',          FULL],
  ['nothing configured (today)',           {}],
  ['R2_PUBLIC_URL alone',                  { R2_BUCKET: 'registerdesk-assets', R2_PUBLIC_URL: 'https://media.registerdesk.example', VERCEL_ENV: 'production' }],
  ['same bucket',                          { ...FULL, R2_PUBLIC_BUCKET: 'registerdesk-assets' }],
  ['same bucket, different case',          { ...FULL, R2_PUBLIC_BUCKET: 'REGISTERDESK-ASSETS' }],
  ['invalid bucket name',                  { ...FULL, R2_PUBLIC_BUCKET: 'Bad_Name' }],
  ['env undeclared',                       { ...FULL, R2_PUBLIC_BUCKET_ENV: '' }],
  ['preview using production bucket',      { ...FULL, VERCEL_ENV: 'preview' }],
  ['production using preview bucket',      { ...FULL, R2_PUBLIC_BUCKET_ENV: 'preview' }],
  ['local (VERCEL_ENV unset) vs prod',     { ...FULL, VERCEL_ENV: '' }],
  ['preview, own bucket',                  { ...FULL, VERCEL_ENV: 'preview', R2_PUBLIC_BUCKET_ENV: 'preview' }],
  ['http URL',                             { ...FULL, R2_PUBLIC_URL: 'http://media.registerdesk.example' }],
  ['private API endpoint as URL',          { ...FULL, R2_PUBLIC_URL: 'https://acct.r2.cloudflarestorage.com' }],
  ['r2.dev in production',                 { ...FULL, R2_PUBLIC_URL: 'https://pub-abc.r2.dev' }],
  ['r2.dev in preview',                    { ...FULL, VERCEL_ENV: 'preview', R2_PUBLIC_BUCKET_ENV: 'preview', R2_PUBLIC_URL: 'https://pub-abc.r2.dev' }],
  ['URL with credentials',                 { ...FULL, R2_PUBLIC_URL: 'https://u:p@media.registerdesk.example' }],
  ['URL with query',                       { ...FULL, R2_PUBLIC_URL: 'https://media.registerdesk.example/?x=1' }],
  ['garbage URL',                          { ...FULL, R2_PUBLIC_URL: 'not a url' }],
  ['URL with path prefix',                 { ...FULL, R2_PUBLIC_URL: 'https://cdn.example.com/rd/' }],
]

describe('F6 · next.config.ts image host == validated public storage', () => {
  for (const [label, env] of MATRIX) {
    it(`agrees with storageTopology: ${label}`, async () => {
      const expected = validatedPublicMediaHost(env)
      const patterns = await r2Patterns(env)
      if (expected === null) {
        expect(patterns).toEqual([])
      } else {
        expect(patterns.map(p => p.hostname)).toEqual([expected, expected])
        expect(patterns.every(p => p.protocol === 'https')).toBe(true)
      }
    })
  }

  it('narrows the path to the two allow-listed renditions (never `/**`)', async () => {
    expect((await r2Patterns(FULL)).map(p => p.pathname)).toEqual([
      '/events/*/photos/medium/*', '/events/*/photos/thumbnail/*',
    ])
    expect((await r2Patterns({ ...FULL, R2_PUBLIC_URL: 'https://cdn.example.com/rd/' })).map(p => p.pathname)).toEqual([
      '/rd/events/*/photos/medium/*', '/rd/events/*/photos/thumbnail/*',
    ])
  })

  it('the fixed image hosts are untouched', async () => {
    stub({})
    vi.resetModules()
    const cfg = (await import('../../next.config')).default
    const hosts = (cfg.images?.remotePatterns ?? []).map(p => (p as { hostname: string }).hostname)
    expect(new Set(hosts)).toEqual(FIXED_IMAGE_HOSTS)
  })
})

describe('F6 · galleryLimits platformStorageHosts', () => {
  async function hosts(env: Env, browserHost = '') {
    stub(env)
    vi.stubEnv('NEXT_PUBLIC_R2_PUBLIC_HOST', browserHost)
    vi.resetModules()
    const m = await import('@/lib/events/galleryLimits')
    return m.platformStorageHosts()
  }

  it('trusts the R2 host only with fully validated public storage (server)', async () => {
    expect(await hosts(FULL)).toContain('media.registerdesk.example')
    expect(await hosts({ R2_BUCKET: 'registerdesk-assets', R2_PUBLIC_URL: 'https://media.registerdesk.example' }))
      .not.toContain('media.registerdesk.example')        // a bare R2_PUBLIC_URL is NOT trusted any more
    expect(await hosts({ ...FULL, R2_PUBLIC_BUCKET: 'registerdesk-assets' })).not.toContain('media.registerdesk.example')
    expect(await hosts({ ...FULL, VERCEL_ENV: 'preview' })).not.toContain('media.registerdesk.example')
  })

  it('server config is authoritative: an unvalidated browser host is ignored on the server', async () => {
    const h = await hosts({ R2_BUCKET: 'registerdesk-assets' }, 'evil.example.com')
    expect(h).not.toContain('evil.example.com')
  })

  it('browser (no server env): accepts only a valid bare hostname that is not the private endpoint', async () => {
    expect(await hosts({}, 'media.registerdesk.example')).toContain('media.registerdesk.example')
    for (const bad of ['https://media.registerdesk.example', 'media.registerdesk.example/x', '*.example.com',
      'acct.r2.cloudflarestorage.com', 'localhost', 'a b.example.com', 'user@host.example.com']) {
      const h = await hosts({}, bad)
      expect(h, bad).toEqual(['firebasestorage.googleapis.com', 'storage.googleapis.com'])
    }
  })

  it('validatePublicMediaHostname is strict', () => {
    expect(validatePublicMediaHostname(' Media.RegisterDesk.Example ')).toBe('media.registerdesk.example')
    expect(validatePublicMediaHostname('')).toBeNull()
    expect(validatePublicMediaHostname(undefined)).toBeNull()
    expect(validatePublicMediaHostname('x.r2.cloudflarestorage.com')).toBeNull()
  })
})
