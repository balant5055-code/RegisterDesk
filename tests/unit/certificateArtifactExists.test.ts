// M2-12 — certificateArtifactExists (lib/certificates/artifact): the storage existence check the download route makes
// before minting a signed URL. Real function; the storage service is a double so every provider answer is exact.

import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ mode: 'yes' as 'yes' | 'no' | 'hang' | 'credentials' | 'not_configured', keys: [] as string[] }))

vi.mock('@/features/platform-storage', async () => {
  const errors = await vi.importActual<typeof import('@/features/platform-storage/types/errors')>('@/features/platform-storage/types/errors')
  return {
    StorageError: errors.StorageError,
    buildObjectKey: () => 'events/x/certificates/y.pdf',
    storage: {
      exists: (key: string) => {
        h.keys.push(key)
        if (h.mode === 'yes') return Promise.resolve(true)
        if (h.mode === 'no') return Promise.resolve(false)
        if (h.mode === 'hang') return new Promise<boolean>(() => { /* never answers */ })
        if (h.mode === 'credentials') return Promise.reject(new errors.StorageError('INVALID_CREDENTIALS', 'denied', 'InvalidAccessKeyId'))
        return Promise.reject(new errors.StorageError('NOT_CONFIGURED', 'R2 is not configured'))
      },
    },
  }
})

import { certificateArtifactExists, ARTIFACT_EXISTS_TIMEOUT_MS } from '@/lib/certificates/artifact'
import { StorageError } from '@/features/platform-storage/types/errors'

beforeEach(() => { h.mode = 'yes'; h.keys.length = 0 })

describe('M2-12 · certificateArtifactExists', () => {
  it('present → true; absent (NOT_FOUND) → false; asks for exactly the given key', async () => {
    expect(await certificateArtifactExists('events/a/certificates/RDC-2026-AAAAAA.pdf')).toBe(true)
    h.mode = 'no'
    expect(await certificateArtifactExists('events/a/certificates/RDC-2026-AAAAAA.pdf')).toBe(false)
    expect(h.keys).toEqual(['events/a/certificates/RDC-2026-AAAAAA.pdf', 'events/a/certificates/RDC-2026-AAAAAA.pdf'])
  })
  it('a provider that cannot answer is NOT "absent": the StorageError propagates (route → 502)', async () => {
    for (const mode of ['credentials', 'not_configured'] as const) {
      h.mode = mode
      await expect(certificateArtifactExists('k')).rejects.toBeInstanceOf(StorageError)
    }
  })
  it('a hanging provider times out as a StorageError (PROVIDER_ERROR / TIMEOUT) instead of holding the request', async () => {
    h.mode = 'hang'
    const t0 = Date.now()
    const err = await certificateArtifactExists('k', 50).catch(e => e)
    expect(err).toBeInstanceOf(StorageError)
    expect(err).toMatchObject({ code: 'PROVIDER_ERROR', providerCode: 'TIMEOUT' })
    expect(Date.now() - t0).toBeLessThan(2_000)
    expect(ARTIFACT_EXISTS_TIMEOUT_MS).toBe(5_000)
  })
})
