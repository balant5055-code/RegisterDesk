// RD-SEO-8F.2 · SEO-32 — intrinsic image dimensions: ONE validation rule for every place that stores or renders them.
//
// An image's pixel size is captured where the bytes are produced (the event builder's crop / compression canvas, Media
// Studio's rendition canvas) and stored beside its URL. A renderer that knows the size sets `width` / `height` on the
// <img>, so the browser reserves the box (CSS `aspect-ratio: auto w / h`) before the file arrives — no layout shift.
//
//   VALID     both values are integers in 1..MAX_IMAGE_DIMENSION. Anything else — missing, zero, negative,
//             fractional, a numeric string, NaN, absurdly large, or only ONE of the two — is treated as UNKNOWN.
//   UNKNOWN   the image renders exactly as it always has (no attributes). Legacy uploads have no dimensions and
//             are never fetched or decoded to discover them.
//   SAFE      the attributes only reserve space BEFORE load. Once the image decodes, its own aspect ratio wins
//             (`aspect-ratio: auto …`), so a wrong stored value can never distort or crop the artwork.
// Pure and client-safe.

/** Larger than any image this product produces (Media Studio's largest edge is 4000 px); refuses absurd values. */
export const MAX_IMAGE_DIMENSION = 20_000

export interface ImageDimensions {
  width:  number
  height: number
}

const valid = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_IMAGE_DIMENSION

/** Both values valid → the pair; otherwise null (a size is meaningless without its partner). */
export function sanitizeImageDimensions(width: unknown, height: unknown): ImageDimensions | null {
  return valid(width) && valid(height) ? { width, height } : null
}

/** The stored dimensions of a media object (`{ value, width?, height? }`), or null when absent / malformed. */
export function assetDimensions(asset: unknown): ImageDimensions | null {
  if (!asset || typeof asset !== 'object') return null
  const a = asset as { width?: unknown; height?: unknown }
  return sanitizeImageDimensions(a.width, a.height)
}

/** Spread onto an <img>: `{ width, height }` when known, nothing at all when not (legacy rendering is unchanged). */
export function imageDimensionAttrs(dims: ImageDimensions | null | undefined): { width?: number; height?: number } {
  const d = dims ? sanitizeImageDimensions(dims.width, dims.height) : null
  return d ? { width: d.width, height: d.height } : {}
}
