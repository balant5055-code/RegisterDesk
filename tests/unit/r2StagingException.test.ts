// P2.2B.2 · B1 — the ONE staging-R2 exception, at BOTH enforcement points:
//   • lib/emulatorIsolation.ts (pre-start script + instrumentation.ts in the server), and
//   • requireR2Config / r2ConfigStatus (features/platform-storage/providers/cloudflare-r2/config.ts), independently.
// Offline: credentials are dummies, nothing is signed against or sent to any network.

import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  emulatorIsolationProblems, r2StagingTestVerdict, R2_STAGING_TEST_BUCKET_NAME, EMULATOR_AWS_KEY_PREFIX,
} from '@/lib/emulatorIsolation'

const NAME = R2_STAGING_TEST_BUCKET_NAME
const SAFE: Record<string, string> = {
  NEXT_PUBLIC_FIREBASE_EMULATOR: 'true', GCLOUD_PROJECT: 'demo-x', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-x',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099', FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
  RAZORPAY_KEY_ID: 'rzp_test_x', AWS_ACCESS_KEY_ID: `${EMULATOR_AWS_KEY_PREFIX}ONLY0000`, AWS_SECRET_ACCESS_KEY: 'x',
  AWS_CONFIG_FILE: '.none/c', AWS_SHARED_CREDENTIALS_FILE: '.none/k', AWS_EC2_METADATA_DISABLED: 'true', ADMIN_UIDS: 'emu-admin',
}
const CREDS = { R2_ACCOUNT_ID: 'dummy-account', R2_ACCESS_KEY_ID: 'DUMMYKEYID', R2_SECRET_ACCESS_KEY: 'DUMMY-SECRET-VALUE' }
const STAGING: Record<string, string> = { ...SAFE, ...CREDS, R2_STAGING_TEST_BUCKET: NAME, R2_BUCKET: NAME, R2_BUCKET_ENV: 'development' }
const names = (env: Record<string, string>, o = {}) => emulatorIsolationProblems(env, o).map(p => p.name)
const R2_CRED_NAMES = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']

/** Every way the exception must be refused: [label, overrides, the variable that must be named]. */
const REFUSALS: Array<[string, Record<string, string>, string]> = [
  ['marker names another bucket', { R2_STAGING_TEST_BUCKET: 'registerdesk-assets' }, 'R2_STAGING_TEST_BUCKET'],
  ['marker is a near miss (suffix)', { R2_STAGING_TEST_BUCKET: `${NAME}-2` }, 'R2_STAGING_TEST_BUCKET'],
  ['marker differs in case', { R2_STAGING_TEST_BUCKET: NAME.toUpperCase() }, 'R2_STAGING_TEST_BUCKET'],
  ['marker carries whitespace', { R2_STAGING_TEST_BUCKET: ` ${NAME}` }, 'R2_STAGING_TEST_BUCKET'],
  ['marker is a truthy flag, not the name', { R2_STAGING_TEST_BUCKET: 'true' }, 'R2_STAGING_TEST_BUCKET'],
  ['R2_BUCKET is another bucket', { R2_BUCKET: 'registerdesk-assets' }, 'R2_BUCKET'],
  ['R2_BUCKET is missing', { R2_BUCKET: '' }, 'R2_BUCKET'],
  ['R2_BUCKET differs in case', { R2_BUCKET: NAME.toUpperCase() }, 'R2_BUCKET'],
  ['R2_BUCKET carries whitespace', { R2_BUCKET: `${NAME} ` }, 'R2_BUCKET'],
  ['R2_BUCKET_ENV missing', { R2_BUCKET_ENV: '' }, 'R2_BUCKET_ENV'],
  ['R2_BUCKET_ENV production', { R2_BUCKET_ENV: 'production' }, 'R2_BUCKET_ENV'],
  ['R2_BUCKET_ENV preview', { R2_BUCKET_ENV: 'preview' }, 'R2_BUCKET_ENV'],
  ['R2_BUCKET_ENV wrong case', { R2_BUCKET_ENV: 'Development' }, 'R2_BUCKET_ENV'],
  ['R2_PUBLIC_URL set', { R2_PUBLIC_URL: 'https://media.example.com' }, 'R2_PUBLIC_URL'],
  ['R2_PUBLIC_BUCKET set', { R2_PUBLIC_BUCKET: 'registerdesk-public' }, 'R2_PUBLIC_BUCKET'],
  ['R2_PUBLIC_BUCKET_ENV set', { R2_PUBLIC_BUCKET_ENV: 'development' }, 'R2_PUBLIC_BUCKET_ENV'],
  ['VERCEL_ENV production', { VERCEL_ENV: 'production' }, 'VERCEL_ENV'],
  ['VERCEL_ENV preview', { VERCEL_ENV: 'preview' }, 'VERCEL_ENV'],
  ['VERCEL_ENV development', { VERCEL_ENV: 'development' }, 'VERCEL_ENV'],
  ['running on Vercel (VERCEL=1)', { VERCEL: '1' }, 'VERCEL'],
  ['a production Node build', { NODE_ENV: 'production' }, 'NODE_ENV'],
]

// ─── 1 · the emulator guard ──────────────────────────────────────────────────
describe('emulator guard — staging exception', () => {
  it('ACCEPTS real R2 credentials when every staging condition holds', () => {
    expect(r2StagingTestVerdict(STAGING)).toEqual({ active: true, ok: true })
    expect(names(STAGING)).toEqual([])
  })
  it('accepts the exception with NODE_ENV development or test, and no credentials at all', () => {
    expect(names({ ...STAGING, NODE_ENV: 'development' })).toEqual([])
    expect(names({ ...STAGING, NODE_ENV: 'test' })).toEqual([])
    const noCreds = { ...STAGING }; for (const k of R2_CRED_NAMES) delete noCreds[k]
    expect(names(noCreds)).toEqual([])
  })
  it('marker ABSENT: exactly the previous rule — every R2 credential is refused', () => {
    const env = { ...STAGING }; delete env.R2_STAGING_TEST_BUCKET
    expect(r2StagingTestVerdict(env)).toEqual({ active: false })
    expect(names(env).sort()).toEqual([...R2_CRED_NAMES].sort())
    for (const k of R2_CRED_NAMES) expect(names({ ...SAFE, [k]: 'x' }), k).toEqual([k])
  })
  it('a BLANK marker counts as absent (no exception)', () => {
    for (const blank of ['', '   ']) {
      expect(r2StagingTestVerdict({ ...STAGING, R2_STAGING_TEST_BUCKET: blank })).toEqual({ active: false })
      expect(names({ ...STAGING, R2_STAGING_TEST_BUCKET: blank }).sort()).toEqual([...R2_CRED_NAMES].sort())
    }
  })
  it.each(REFUSALS)('%s → refused, the condition is named AND the credentials stay forbidden', (_l, o, name) => {
    const env = { ...STAGING, ...o }
    expect(r2StagingTestVerdict(env)).toMatchObject({ active: true, ok: false })
    const n = names(env)
    expect(n).toContain(name)
    for (const k of R2_CRED_NAMES) expect(n, k).toContain(k)
  })
  it.each([
    ['live Razorpay key', { RAZORPAY_KEY_SECRET: 'rzp_live_abc' }, 'RAZORPAY_KEY_SECRET'],
    ['non-test Razorpay key id', { RAZORPAY_KEY_ID: 'rzp_live_x' }, 'RAZORPAY_KEY_ID'],
    ['Cashfree credential', { CASHFREE_CLIENT_ID: 'cf' }, 'CASHFREE_CLIENT_ID'],
    ['Upstash token', { UPSTASH_REDIS_REST_TOKEN: 't' }, 'UPSTASH_REDIS_REST_TOKEN'],
    ['Vercel OIDC token', { VERCEL_OIDC_TOKEN: 't' }, 'VERCEL_OIDC_TOKEN'],
    ['SES sender', { SES_FROM_EMAIL: 'a@b.c' }, 'SES_FROM_EMAIL'],
    ['Resend key', { RESEND_API_KEY: 're_x' }, 'RESEND_API_KEY'],
    ['Meta token', { META_ACCESS_TOKEN: 'EAA' }, 'META_ACCESS_TOKEN'],
    ['Sentry DSN', { SENTRY_DSN: 'https://x@o0.ingest.sentry.io/1' }, 'SENTRY_DSN'],
    ['empty AWS key', { AWS_ACCESS_KEY_ID: '' }, 'AWS_ACCESS_KEY_ID'],
    ['real-looking AWS key', { AWS_ACCESS_KEY_ID: 'AKIAREALKEY000000000' }, 'AWS_ACCESS_KEY_ID'],
    ['AWS session token', { AWS_SESSION_TOKEN: 'x' }, 'AWS_SESSION_TOKEN'],
    ['AWS metadata enabled', { AWS_EC2_METADATA_DISABLED: '' }, 'AWS_EC2_METADATA_DISABLED'],
    ['production Firestore host', { FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' }, 'FIRESTORE_EMULATOR_HOST'],
    ['non-demo project', { GCLOUD_PROJECT: 'registerdesk-prod' }, 'GCLOUD_PROJECT'],
    ['emulator flag off', { NEXT_PUBLIC_FIREBASE_EMULATOR: 'false' }, 'NEXT_PUBLIC_FIREBASE_EMULATOR'],
    ['admins left to .env.local', { ADMIN_UIDS: '' }, 'ADMIN_UIDS'],
  ])('the exception does NOT relax any other rule: %s → still refused', (_l, o, name) => {
    expect(names({ ...STAGING, ...o })).toContain(name)
  })
  it('a production Super Admin uid is still refused with the exception active', () => {
    expect(names({ ...STAGING, ADMIN_UIDS: 'emu,PROD1' }, { productionAdminUids: ['PROD1'] })).toContain('ADMIN_UIDS')
  })
  it('problems carry names and reasons only — never a value', () => {
    const p = emulatorIsolationProblems({ ...STAGING, R2_BUCKET: 'registerdesk-assets', VERCEL_ENV: 'production' })
    const text = JSON.stringify(p)
    for (const v of ['DUMMY-SECRET-VALUE', 'DUMMYKEYID', 'dummy-account']) expect(text).not.toContain(v)
  })
})

// ─── 2 · requireR2Config, independently ──────────────────────────────────────
const R2_VARS = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_BUCKET_ENV', 'R2_PUBLIC_URL',
  'R2_PUBLIC_BUCKET', 'R2_PUBLIC_BUCKET_ENV', 'R2_STAGING_TEST_BUCKET', 'VERCEL_ENV', 'VERCEL']
const STAGING_CONFIG: Record<string, string> = { ...CREDS, R2_STAGING_TEST_BUCKET: NAME, R2_BUCKET: NAME, R2_BUCKET_ENV: 'development' }

/** Fresh modules on a controlled environment (lib/env reads process.env at load). */
async function loadConfig(env: Record<string, string>) {
  vi.resetModules()
  for (const k of R2_VARS) vi.stubEnv(k, '')
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  return import('@/features/platform-storage/providers/cloudflare-r2/config')
}
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules() })

describe('requireR2Config — staging exception, enforced independently', () => {
  it('marker absent: unchanged — any configured bucket is used exactly as before', async () => {
    const c = await loadConfig({ ...CREDS, R2_BUCKET: 'registerdesk-assets' })
    expect(c.requireR2Config()).toMatchObject({ bucket: 'registerdesk-assets', publicBucket: '', publicUrl: '' })
    expect(c.r2ConfigStatus().state).toBe('ok')
  })
  it('marker present and every condition met: the staging bucket, and nothing public', async () => {
    const c = await loadConfig(STAGING_CONFIG)
    expect(c.requireR2Config()).toMatchObject({ bucket: NAME, publicBucket: '', publicUrl: '' })
    expect(c.r2ConfigStatus().state).toBe('ok')
    expect(c.isR2Configured()).toBe(true)
  })
  it.each(REFUSALS)('%s → requireR2Config throws NOT_CONFIGURED and storage reports itself unusable', async (_l, o) => {
    const c = await loadConfig({ ...STAGING_CONFIG, ...o })
    let err: unknown
    try { c.requireR2Config() } catch (e) { err = e }
    expect(err).toMatchObject({ code: 'NOT_CONFIGURED' })
    // An empty R2_BUCKET is already refused one step earlier, as missing; every other case is the staging refusal.
    expect(c.r2ConfigStatus().state).toBe(o.R2_BUCKET === '' ? 'missing_credentials' : 'env_mismatch')
    expect(c.isR2Configured()).toBe(false)
    const text = String((err as Error).message) + c.r2ConfigStatus().reason
    for (const v of ['DUMMY-SECRET-VALUE', 'DUMMYKEYID', 'dummy-account']) expect(text).not.toContain(v)
  })
  it('the provider itself cannot sign for any other bucket while the marker is set (offline: refused before any request)', async () => {
    const c = await loadConfig({ ...STAGING_CONFIG, R2_BUCKET: 'registerdesk-assets' })
    expect(() => c.requireR2Config()).toThrow()
    const { CloudflareR2Provider } = await import('@/features/platform-storage/providers/cloudflare-r2/CloudflareR2Provider')
    await expect(new CloudflareR2Provider().generateSignedUrl({ path: 'events/x/photos/original/a.jpg', operation: 'write', mimeType: 'image/jpeg' }))
      .rejects.toMatchObject({ code: 'NOT_CONFIGURED' })
  })
  it('with the marker valid, a write URL can ONLY name the staging bucket (offline signing with dummy credentials)', async () => {
    await loadConfig(STAGING_CONFIG)
    const { CloudflareR2Provider } = await import('@/features/platform-storage/providers/cloudflare-r2/CloudflareR2Provider')
    const url = new URL(await new CloudflareR2Provider().generateSignedUrl({ path: 'events/p22b-wo-x/photos/original/a.jpg', operation: 'write', mimeType: 'image/jpeg', expiresIn: 60 }))
    const bucketInHost = url.host.startsWith(`${NAME}.`)
    const bucketInPath = url.pathname.startsWith(`/${NAME}/`)
    expect(bucketInHost || bucketInPath).toBe(true)
    expect(url.host.endsWith('.r2.cloudflarestorage.com')).toBe(true)
  })
})
