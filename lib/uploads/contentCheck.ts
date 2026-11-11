// RD-B5 Task 7 · what an uploaded image ACTUALLY is — PURE (no storage, no DOM).
//
// Media Studio photos and photo-branding overlays are PUT straight to storage with a signed URL.
// The signature binds the declared Content-Type, but a declared type is only a claim: the bytes
// could be anything. On completion the server reads the first bytes of the stored object and
// requires them to agree with the declared type before the file is registered. The certificate
// template and attendee photo flows already do the equivalent.

import { sniffImageMime } from '@/lib/registrations/attendeePhotoMime'

export type UploadedImageMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/avif'

/** How many leading bytes the checks below need. */
export const IMAGE_SNIFF_BYTES = 32

/** The real image type from its magic bytes, or null for anything else. Never throws. */
export function sniffUploadedImage(b: Uint8Array): UploadedImageMime | null {
  const base = sniffImageMime(b)
  if (base) return base
  // AVIF — an ISO-BMFF `ftyp` box whose major brand is avif / avis.
  if (b.length >= 12
      && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11])
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
  }
  return null
}

const ALIAS: Record<string, string> = { 'image/jpg': 'image/jpeg', 'image/pjpeg': 'image/jpeg' }

/** True only when the bytes are an image of exactly the declared type. */
export function contentMatchesDeclared(head: Uint8Array | null, declaredMime: string): boolean {
  if (!head) return false
  const declared = (declaredMime ?? '').split(';')[0].trim().toLowerCase()
  const sniffed = sniffUploadedImage(head)
  return sniffed !== null && sniffed === (ALIAS[declared] ?? declared)
}
