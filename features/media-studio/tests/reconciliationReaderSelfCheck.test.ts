// RD-STORAGE Commit 1 — the app-identity reconciliation reader checks the environment ITSELF.
//
// createReconciliationReader is the one reader that runs under the application's identity (Firebase Admin + the
// platform storage layer). Until now only the reconcile CLI's preflight stood in front of it, so any future importer
// (a route, a cron, another script) would have read production. These call it DIRECTLY — no CLI, no preflight — and
// prove it refuses everything but a dedicated loopback emulator, before it touches any dependency.

import { beforeEach, describe, expect, it, vi } from 'vitest'

const touched: string[] = []
const spy = (name: string, value: unknown = undefined) => vi.fn(() => { touched.push(name); return value })

vi.mock('@/lib/env', () => ({ R2_BUCKET: '' }))
vi.mock('@/lib/firebase/firestore/events', () => ({ getEventBySlug: spy('getEventBySlug', null) }))
vi.mock('@/lib/config/resolveMediaConfig', () => ({ resolveMediaConfig: spy('resolveMediaConfig', {}) }))
vi.mock('@/features/platform-storage', () => ({
  deploymentEnv: spy('deploymentEnv', 'development'),
  publicStorageStatus: spy('publicStorageStatus', { state: 'off', bucket: '' }),
  r2ConfigStatus: spy('r2ConfigStatus', { state: 'missing_credentials' }),
  storage: { listEvent: spy('storage.listEvent'), getMetadata: spy('storage.getMetadata'), listPublished: spy('storage.listPublished'), publishedMetadata: spy('storage.publishedMetadata'), scanPublishedBucket: spy('storage.scanPublishedBucket') },
}))
vi.mock('@/features/media-studio/repositories/assetRepo', () => ({ listEventAssetsByStatusPage: spy('listEventAssetsByStatusPage') }))
vi.mock('@/features/media-studio/repositories/galleryRepo', () => ({ listGalleriesPage: spy('listGalleriesPage') }))
vi.mock('@/features/public-gallery/services/publicGalleryService', () => ({ resolvePublicEvent: spy('resolvePublicEvent') }))

const { createReconciliationReader } = await import('@/features/media-studio/reconciliation/reconciliationReader')
const { reconciliationEnvironmentError } = await import('@/features/media-studio/reconciliation/cliPreflight')

const EMULATOR: Record<string, string> = {
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'demo-rdinv-local', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-rdinv-local',
  FIREBASE_SERVICE_ACCOUNT_KEY: 'emulator-placeholder', R2_ACCOUNT_ID: '', R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '',
}

beforeEach(() => { touched.length = 0 })

describe('createReconciliationReader — direct invocation, no CLI preflight', () => {
  it('a dedicated loopback emulator environment is accepted', () => {
    const r = createReconciliationReader(EMULATOR)
    expect(typeof r.environment).toBe('function')
    expect(touched).toEqual([])                                                    // creating it reads nothing
  })

  it.each([
    ['no emulator (production Firestore)', { ...EMULATOR, FIRESTORE_EMULATOR_HOST: '' }, /FIRESTORE_EMULATOR_HOST/],
    ['a non-loopback emulator host', { ...EMULATOR, FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' }, /loopback/],
    ['the production project', { ...EMULATOR, GCLOUD_PROJECT: 'registerdesk-c91a3' }, /dedicated inventory emulator project/],
    ['the shared development emulator project', { ...EMULATOR, GCLOUD_PROJECT: 'demo-registerdesk', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-registerdesk' }, /dedicated inventory emulator project/],
    ['inconsistent project ids', { ...EMULATOR, NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'registerdesk-c91a3' }, /disagrees with GCLOUD_PROJECT/],
    ['Google credentials', { ...EMULATOR, GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\sa.json' }, /GOOGLE_APPLICATION_CREDENTIALS/],
    ['R2 credentials', { ...EMULATOR, R2_ACCESS_KEY_ID: 'AKIA-FAKE', R2_SECRET_ACCESS_KEY: 'x' }, /Cloudflare R2/],
    ['a public bucket', { ...EMULATOR, R2_PUBLIC_BUCKET: 'registerdesk-public' }, /Cloudflare R2/],
    ['a Vercel production deployment', { ...EMULATOR, VERCEL: '1', VERCEL_ENV: 'production' }, /Vercel/],
    ['a Vercel preview deployment', { ...EMULATOR, VERCEL_ENV: 'preview' }, /Vercel/],
  ])('refuses %s — before touching any dependency', (_n, env, why) => {
    expect(() => createReconciliationReader(env)).toThrow(why)
    expect(touched).toEqual([])
  })

  it('with no argument it judges THIS process (a production-shaped process.env is refused)', () => {
    const saved = { ...process.env }
    try {
      delete process.env.FIRESTORE_EMULATOR_HOST
      process.env.GCLOUD_PROJECT = 'registerdesk-c91a3'
      expect(() => createReconciliationReader()).toThrow(/createReconciliationReader refused/)
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
      Object.assign(process.env, saved)
    }
  })

  it('the pure check agrees with the reader', () => {
    expect(reconciliationEnvironmentError(EMULATOR)).toBeNull()
    expect(reconciliationEnvironmentError({ ...EMULATOR, GCLOUD_PROJECT: 'demo-registerdesk' })).toMatch(/demo-registerdesk is never used/)
  })
})
