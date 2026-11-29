// Photos V1 · PH-16 — a decoded bitmap is ALWAYS closed, including when the image is refused.
//
// Same approach as browserImageProcessing.test.ts (no canvas in Node): `createImageBitmap` is a
// recording fake. Here it returns a real-looking ImageBitmap whose `close()` is observed.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { processImage } from '@/features/media-studio/utils/browserImage'
import { findProfile } from '@/features/media-studio/utils/compressionProfiles'

class FakeBitmap {
  closed = 0
  constructor(readonly width: number, readonly height: number) {}
  close() { this.closed++ }
}

function stub(width: number, height: number): FakeBitmap[] {
  const made: FakeBitmap[] = []
  vi.stubGlobal('ImageBitmap', FakeBitmap)
  vi.stubGlobal('createImageBitmap', async () => { const b = new FakeBitmap(width, height); made.push(b); return b })
  vi.stubGlobal('document', {
    createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({ fillRect: () => undefined, drawImage: () => undefined }),
      toBlob: (cb: (b: Blob | null) => void, mime: string) => cb(new Blob(['x'], { type: mime })),
    }),
  })
  return made
}
afterEach(() => vi.unstubAllGlobals())

const PLAN = { keepOriginal: true, generateMedium: true, generateThumbnail: true }
const file = () => new File([new Uint8Array(32)], 'p.jpg', { type: 'image/jpeg' })

describe('PH-16 · bitmap release', () => {
  it('an image with no readable dimensions is refused AND its bitmap is closed', async () => {
    const made = stub(0, 0)
    await expect(processImage(file(), findProfile('balanced'), PLAN, null, undefined, 'a'.repeat(64)))
      .rejects.toThrow('no readable dimensions')
    expect(made).toHaveLength(1)
    expect(made[0].closed).toBe(1)
  })

  it('a normal image is closed exactly once after its renditions are encoded', async () => {
    const made = stub(3000, 2000)
    const out = await processImage(file(), findProfile('balanced'), PLAN, null, undefined, 'a'.repeat(64))
    expect(out.renditions).toHaveLength(3)
    expect(made[0].closed).toBe(1)
  })
})
