// PO-1 · Server-side JPEG enforcement for NEW Media Studio renditions (pure helpers + service guard).
// The route-level behaviour (real /prepare and /complete on the Firestore emulator) is covered by
// tests/emulator/mediaStudioJpegEnforcement.emu.test.ts.

import { describe, expect, it } from 'vitest'
import {
  MEDIA_STUDIO_RENDITION_MIME, isMediaStudioRenditionMime, mediaStudioStoredFormatError, prepareUploads,
} from '@/features/media-studio/services/uploadService'
import { allowedMimeTypes } from '@/features/platform-storage'

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
const PNG  = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...new Array(16).fill(0)])
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, ...new Array(16).fill(0)])
const AVIF = new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, ...new Array(20).fill(0)])

describe('PO-1 · /prepare: declared type', () => {
  it('accepts only image/jpeg (normalized)', () => {
    expect(MEDIA_STUDIO_RENDITION_MIME).toBe('image/jpeg')
    for (const ok of ['image/jpeg', 'IMAGE/JPEG', ' image/jpeg ', 'image/jpeg; charset=binary']) expect(isMediaStudioRenditionMime(ok), ok).toBe(true)
    for (const bad of ['image/png', 'image/webp', 'image/avif', 'image/gif', 'image/heic', 'image/jpg', 'image/pjpeg', 'application/octet-stream', '', 'jpeg']) {
      expect(isMediaStudioRenditionMime(bad), bad).toBe(false)
    }
  })

  it('prepareUploads refuses a non-JPEG rendition before minting any URL', async () => {
    for (const mimeType of ['image/png', 'image/webp', 'image/avif']) {
      const out = await prepareUploads({ eventSlug: 'race-a', renditions: [{ rendition: 'original', mimeType, size: 1000 }] })
      expect(out, mimeType).toMatchObject({ ok: false, status: 415 })
    }
    const mixed = await prepareUploads({ eventSlug: 'race-a', renditions: [{ rendition: 'thumbnail', mimeType: 'image/webp', size: 10 }, { rendition: 'original', mimeType: 'image/jpeg', size: 1000 }] })
    expect(mixed).toMatchObject({ ok: false, status: 415 })
  })

  it('does NOT narrow the platform storage policy (older PNG/WebP/AVIF photos stay valid for public copies)', () => {
    for (const t of ['event-photo-original', 'event-photo-medium', 'event-photo-thumbnail'] as const) {
      expect(allowedMimeTypes(t)).toEqual(expect.arrayContaining(['image/jpeg', 'image/png', 'image/webp', 'image/avif']))
    }
  })
})

describe('PO-1 · /complete: stored object must be JPEG by type AND bytes', () => {
  it('accepts a JPEG stored as image/jpeg', () => {
    expect(mediaStudioStoredFormatError('image/jpeg', JPEG)).toBeNull()
  })

  it('refuses PNG, WebP and AVIF objects even with perfectly valid signatures', () => {
    expect(mediaStudioStoredFormatError('image/png', PNG)).toMatch(/JPEG/)
    expect(mediaStudioStoredFormatError('image/webp', WEBP)).toMatch(/JPEG/)
    expect(mediaStudioStoredFormatError('image/avif', AVIF)).toMatch(/JPEG/)
  })

  it('refuses a JPEG Content-Type over non-JPEG bytes, and JPEG bytes under another type', () => {
    expect(mediaStudioStoredFormatError('image/jpeg', PNG)).toMatch(/JPEG/)
    expect(mediaStudioStoredFormatError('image/jpeg', WEBP)).toMatch(/JPEG/)
    expect(mediaStudioStoredFormatError('image/png', JPEG)).toMatch(/JPEG/)
  })

  it('refuses unreadable or empty heads and missing types', () => {
    expect(mediaStudioStoredFormatError('image/jpeg', null)).toMatch(/JPEG/)
    expect(mediaStudioStoredFormatError('image/jpeg', new Uint8Array(0))).toMatch(/JPEG/)
    expect(mediaStudioStoredFormatError('', JPEG)).toMatch(/JPEG/)
  })
})
