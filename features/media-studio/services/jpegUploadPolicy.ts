// Task 1.1 P2 · Server-side JPEG upload policy for Media Studio — PURE (no I/O).
//
// A direct API caller holds the same session as the browser, so the browser's encoder settings
// prove nothing. This decides, from the stored bytes' REAL structure (lib/uploads/jpegStructure.ts,
// a bounded ≤ 64 KB header parse) and the profile BOUND AT /prepare, whether a rendition may be
// recorded:
//
//   • it must be a well-formed baseline / extended / progressive JPEG, 8-bit, greyscale or YCbCr
//     (malformed, truncated, oversized header, CMYK, 12-bit, lossless/arithmetic/hierarchical → refused);
//   • it must carry no EXIF, XMP, IPTC, COM, MPF or unrecognised APPn segment. JFIF (APP0), ICC
//     colour profiles (APP2 — Chrome/Edge embed one on EVERY canvas JPEG) and Adobe (APP14) are allowed;
//   • its longest edge must not exceed the approved edge: master = the bound profile
//     (Balanced 4000 · Web 2560 · Ultra 1920), medium 1600, thumbnail 400.
//
// Anything the parser cannot establish as safe is refused (fail closed). Client-declared
// dimensions and a profile id sent at completion are never consulted.

import { MAX_SCAN_BYTES, parseJpegStructure, type JpegMetadataFlags } from '@/lib/uploads/jpegStructure'
import { DEFAULT_PROFILE_ID, WRITABLE_PROFILE_IDS, findProfile } from '@/features/media-studio/utils/compressionProfiles'
import { maxEdgeFor } from '@/features/media-studio/utils/renditionPolicy'
import type { MediaRendition } from '@/features/media-studio/types'

/** Bytes read from the start of each stored rendition (also covers the 32-byte magic check). */
export const JPEG_POLICY_SCAN_BYTES = MAX_SCAN_BYTES

export type JpegPolicyCode = 'UPLOAD_JPEG_INVALID' | 'UPLOAD_JPEG_METADATA' | 'UPLOAD_JPEG_DIMENSIONS'

export type JpegPolicyVerdict =
  | { ok: true; width: number; height: number }
  | { ok: false; code: JpegPolicyCode; reason: string; message: string }

/** Metadata kinds that are refused, in reporting order. */
const PROHIBITED: ReadonlyArray<readonly [keyof JpegMetadataFlags, string]> = [
  ['exif', 'EXIF'], ['xmp', 'XMP'], ['iptc', 'IPTC'], ['comment', 'COM'], ['mpf', 'MPF'], ['otherApp', 'APPN'],
]

// ─── /prepare: the profile this upload is bound to ───────────────────────────

/**
 * The profile id a /prepare request binds its reservation to. Omitted (`undefined` / `null`) →
 * Balanced, for clients that predate profile binding. Anything else must be exactly one of the
 * writable preset ids; withdrawn ids (`custom`, `original`, `premium`) and junk are refused.
 */
export function bindPrepareProfile(raw: unknown): { ok: true; profileId: string } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, profileId: DEFAULT_PROFILE_ID }
  if (typeof raw === 'string' && WRITABLE_PROFILE_IDS.has(raw)) return { ok: true, profileId: raw }
  return { ok: false }
}

/**
 * The profile a completion is checked against: the one stored on the reservation (or on the
 * already-ready asset for a replay). Reservations made before profile binding store `unknown`,
 * and legacy ids resolve the same way — to Balanced (findProfile's single fallback).
 */
export function boundProfileId(stored: unknown): string {
  return findProfile(typeof stored === 'string' ? stored : '').id
}

// ─── /complete: one rendition's verdict ──────────────────────────────────────

export function evaluateJpegRendition(rendition: MediaRendition, profileId: string, head: Uint8Array | null): JpegPolicyVerdict {
  const r = parseJpegStructure(head)
  if (!r.valid || r.width === null || r.height === null) {
    return {
      ok: false, code: 'UPLOAD_JPEG_INVALID', reason: r.reason ?? 'UNKNOWN',
      message: `The ${rendition} image is not a valid, supported JPEG. Please upload the photo again from Media Studio.`,
    }
  }
  const found = PROHIBITED.find(([flag]) => r.metadata[flag])
  if (found) {
    return {
      ok: false, code: 'UPLOAD_JPEG_METADATA', reason: found[1],
      message: `The ${rendition} image contains embedded metadata, which Media Studio does not store. Please upload the photo again from Media Studio.`,
    }
  }
  const max = maxEdgeFor(rendition, profileId)
  if (Math.max(r.width, r.height) > max) {
    return {
      ok: false, code: 'UPLOAD_JPEG_DIMENSIONS', reason: 'EDGE_EXCEEDED',
      message: `The ${rendition} image is larger than ${max}px on its longest edge, the limit for this upload's compression profile.`,
    }
  }
  return { ok: true, width: r.width, height: r.height }
}

/** One safe diagnostic line for a refusal: kinds and codes only — no keys, ids, names or bytes. */
export function jpegPolicyRejectionLog(rendition: MediaRendition, profileId: string, v: Extract<JpegPolicyVerdict, { ok: false }>): string {
  return JSON.stringify({ event: 'media_jpeg_policy_rejected', rendition, profile: profileId, code: v.code, reason: v.reason })
}
