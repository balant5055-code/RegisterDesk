// PO-1 / Task 1.1 · The approved Media Studio rendition policy — PURE (no DOM, no I/O), so the
// browser encoder (utils/browserImage.ts) and the server's verification share ONE source of truth.
//
// The master follows the selected preset (compressionProfiles.ts):
//   Balanced 4000 px / q85 · Web 2560 px / q78 · Ultra 1920 px / q68
// and can never exceed MASTER_MAX_EDGE / MASTER_JPEG_QUALITY_MAX. Medium takes the preset quality
// capped at 82; the thumbnail is always q72. Every rendition is JPEG and never upscaled.

import { findProfile } from './compressionProfiles'
import type { MediaRendition } from '@/features/media-studio/types'

export const MEDIUM_MAX_EDGE            = 1600
export const THUMBNAIL_MAX_EDGE         = 400
export const MASTER_MAX_EDGE            = 4000
export const MASTER_JPEG_QUALITY_MAX    = 85
export const MEDIUM_JPEG_QUALITY_MAX    = 82
export const THUMBNAIL_JPEG_QUALITY     = 72
export const RENDITION_OUTPUT_MIME      = 'image/jpeg'

/** The longest edge a rendition may have under a profile (legacy/unknown ids resolve to Balanced). */
export function maxEdgeFor(rendition: MediaRendition, profileId: string): number {
  if (rendition === 'medium') return MEDIUM_MAX_EDGE
  if (rendition === 'thumbnail') return THUMBNAIL_MAX_EDGE
  return Math.min(findProfile(profileId).maxWidth, MASTER_MAX_EDGE)
}
