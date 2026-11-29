// P2.3 WP-7 (F-2) — signing with activation ENABLED, in ISOLATION. In this test file only, vitest replaces the activation
// check with an open one (vi.mock — a test-module mock; nothing in the application can do this, and the real
// PRODUCTION_ACTIVATION stays { approved: false, approvalRef: null }). Proven here:
//   • a TEST-DOUBLE session (revoked by the helper) NEVER signs a real R2 host — not even its account host, activation open;
//   • credential B installed AFTER the revocation stays revoked;
//   • a session created through the real path (fixture or real-format key — no classification) signs ONLY its own
//     account host (the stand-in verifies it) — never loopback, localhost, [::1] or another account.
// Offline: the S3 stand-in is a pure function; nothing is sent.

import { describe, expect, it, vi } from 'vitest'

vi.mock('@/features/media-studio/inventory/productionActivation', async importOriginal => {
  const real = await importOriginal<typeof import('@/features/media-studio/inventory/productionActivation')>()
  return { ...real, assertProductionActivated: () => undefined }                 // OPEN — this test file only
})

import { PRODUCTION_ACTIVATION, assertProductionActivated } from '@/features/media-studio/inventory/productionActivation'
import { R2_REQUEST_HEADER_NAMES, type R2NetworkTarget } from '@/features/media-studio/inventory/r2NetworkPolicy'
import { establishR2Session, signR2Request, type R2SigningInput } from '@/features/media-studio/inventory/extraction/production/r2Session'
import { amzDateOf } from '@/features/media-studio/inventory/extraction/production/r2S3Client'
import { expectedPrivateObjectKeys } from '@/features/media-studio/inventory/extraction/production/r2AccessPolicy'
import { mainWorld } from './helpers/extractionWorld'
import { testDoubleSession } from './helpers/r2TestDouble'
import { ACCOUNT, HOST, PRIVATE_BUCKET, PUBLIC_BUCKET, REAL_FORMAT_PARENT_AKID, T0, bundle1, bundle2, createS3Double, firestoreComplete } from './helpers/r2CredentialWorld'

const NETWORK: R2NetworkTarget = Object.freeze({ environment: 'rehearsal', accountId: ACCOUNT, privateBucket: PRIVATE_BUCKET, publicBucket: PUBLIC_BUCKET })
const OTHER_HOST = 'fedcba9876543210fedcba9876543210.r2.cloudflarestorage.com'
const sig = (host: string, p: string, o: Partial<R2SigningInput> = {}): R2SigningInput => ({ host, method: 'HEAD', path: p, query: [], amzDate: amzDateOf(T0 + 2000), ...o })
async function world(o: { realFormat: boolean; testDouble?: boolean }) {
  const w = mainWorld()
  const d = await firestoreComplete(w)
  const p = { blob: bundle1(d, o.realFormat ? { parentAkid: REAL_FORMAT_PARENT_AKID } : {}).text, environment: 'rehearsal' as const, dataset: d, nowMs: T0 + 1000, expected: NETWORK }
  const session = o.testDouble ? testDoubleSession(p) : establishR2Session(p)
  return { w, session, keys: expectedPrivateObjectKeys(d) }
}

describe('F-2 · with activation OPEN (isolated vi.mock): revocation and the ONE account host decide', () => {
  it('the mock is in effect here, and the real constant is untouched', () => {
    expect(() => assertProductionActivated('x')).not.toThrow()
    expect(PRODUCTION_ACTIVATION).toEqual({ approved: false, approvalRef: null })
  })
  it('a TEST-DOUBLE session (revoked) never signs any host — its account host included — whatever its key format', async () => {
    for (const realFormat of [false, true]) {
      const { session, keys } = await world({ realFormat, testDouble: true })
      for (const h of [HOST, OTHER_HOST, `${HOST}:443`, 'evil.example', '127.0.0.1:9']) {
        for (const role of ['privateHead', 'list'] as const) {
          const p = role === 'list' ? `/${PUBLIC_BUCKET}` : `/${PRIVATE_BUCKET}/${keys[0]}`
          expect(() => signR2Request(session.credential(role)!, sig(h, p, role === 'list' ? { method: 'GET' } : {})), `${realFormat} ${role} → ${h}`).toThrow(/endpoint signing was revoked for this session/)
        }
      }
    }
  })
  it('credential B installed AFTER the revocation stays revoked (activation open)', async () => {
    const { session, w } = await world({ realFormat: false, testDouble: true })
    const pub = w.r2.public.map(o => o.key).filter(k => k.startsWith('events/')).slice(0, 1)
    session.installPublicHead({ blob: bundle2(pub).text, approvedKeys: pub, nowMs: T0 + 1500 })
    expect(() => signR2Request(session.credential('publicHead')!, sig(HOST, `/${PUBLIC_BUCKET}/${pub[0]}`))).toThrow(/revoked/)
  })
  it('a session created through the REAL path signs its own account host (the stand-in verifies it) — never loopback or another host', async () => {
    for (const realFormat of [false, true]) {
      const { session, keys, w } = await world({ realFormat })
      const c = session.credential('privateHead')!
      const h = signR2Request(c, sig(HOST, `/${PRIVATE_BUCKET}/${keys[0]}`))
      expect(Object.keys(h).sort()).toEqual([...R2_REQUEST_HEADER_NAMES])
      const double = createS3Double(w.r2)
      expect((await double.fetchImpl(`https://${HOST}/${PRIVATE_BUCKET}/${keys[0]}`, { method: 'HEAD', headers: h, redirect: 'manual' })).status).toBe(200)
      expect(double.signatureFailures).toEqual([])
      for (const bad of ['127.0.0.1:9', 'localhost:9000', '[::1]:9', OTHER_HOST, `${HOST}:443`]) {
        expect(() => signR2Request(c, sig(bad, `/${PRIVATE_BUCKET}/${keys[0]}`)), `${realFormat} ${bad}`).toThrow(/never loopback or any other host/)
      }
    }
  })
})
