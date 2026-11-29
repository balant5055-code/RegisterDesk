// RD-STORAGE-04 · THE public-object allow-list. PURE — no SDK, no I/O, no env.
//
// ═══ WHAT THIS DECIDES ════════════════════════════════════════════════════════
// Which object keys may EVER exist in, be copied to, be deleted from, or be addressed by a
// durable URL on the separate PUBLIC bucket (R2_PUBLIC_BUCKET). Every public-bucket operation
// in the provider and the service calls `assertPublicObjectKey` first, so this file is the
// single place that answers "may this be public?".
//
// ═══ THE RULES ════════════════════════════════════════════════════════════════
//   • ALLOW-LIST, never deny-list. A key is public only when it matches one rule below EXACTLY;
//     everything else — originals, certificates, registration documents, attendee and
//     certificate photos, reports, templates, branding overlays, finisher badges, marketing
//     assets, `system/…`, and any category added in future — is refused by default.
//   • Patterns are DERIVED from the real key builder (paths.ts `typeSegment`, `SLUG` rules)
//     and the real MIME policy (validation.ts `allowedMimeTypes` → objectKey.ts
//     `extensionForMime`), so the allow-list cannot drift from where keys are actually written.
//   • A key must be the exact shape `buildObjectKey` produces for an approved type:
//       events/{slug}/photos/{medium|thumbnail}/{uuid}.{ext}
//     No nesting, no scope segment, no different id format, no traversal, no other extension.
//     "Under a photos directory" is NOT enough — `photos/original/` shares that directory.
//
// Adding a category is a deliberate act: add a rule, and the tests in
// features/platform-storage/tests/publicStorage.test.ts force its default visibility to be
// PUBLIC and its key shape to round-trip through buildObjectKey.

import { StorageError } from '@/features/platform-storage/types/errors'
import type { StorageAssetType } from '@/features/platform-storage/types'
import type { StorageErrorCode } from '@/features/platform-storage/types/errors'
import { extensionForMime } from '@/features/platform-storage/utils/objectKey'
import { assertSafeKey, typeSegment } from '@/features/platform-storage/utils/paths'
import { allowedMimeTypes, maxBytesFor, normalizeMimeType } from '@/features/platform-storage/utils/validation'

/** One approved public object category + rendition. */
export interface PublicObjectRule {
  /** The storage asset type whose keys this rule admits. */
  readonly type:      StorageAssetType
  /** Human-readable category, for diagnostics and documentation. */
  readonly category:  'event-photo'
  /** The image rendition. Originals are never a public rendition. */
  readonly rendition: 'medium' | 'thumbnail'
}

/**
 * THE approved public categories (Phase 1 — RD-STORAGE-04).
 *
 * Only the two DISPLAY renditions of event photos. Deliberately NOT included (they stay in the
 * private bucket and are served by signed URL exactly as today) until separately approved:
 *   event-photo-original      — the photographer's full-resolution asset (may carry EXIF/GPS)
 *   event-finisher-badge      — names a participant and their result
 *   event-branding-overlay    — organizer artwork; only the organizer UI reads it
 *   event-banner, marketing-* — no writer exists in the codebase today
 */
export const PUBLIC_OBJECT_RULES: readonly PublicObjectRule[] = [
  { type: 'event-photo-medium',    category: 'event-photo', rendition: 'medium' },
  { type: 'event-photo-thumbnail', category: 'event-photo', rendition: 'thumbnail' },
]

/** The asset types that may be public, as a set. */
export const PUBLIC_OBJECT_TYPES: ReadonlySet<StorageAssetType> =
  new Set(PUBLIC_OBJECT_RULES.map(r => r.type))

/** Same character rules as paths.ts SLUG_RE (letters, digits, `-`, `_`; no dots, no slashes). */
const SLUG = '[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?'
/** `crypto.randomUUID()` output — the only id format generateObjectId mints. */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

interface CompiledRule { rule: PublicObjectRule; re: RegExp }

function compile(rule: PublicObjectRule): CompiledRule {
  const extensions = [...new Set(
    allowedMimeTypes(rule.type).map(extensionForMime).filter((e): e is string => !!e),
  )]
  if (extensions.length === 0) {
    // A rule whose type has no canonical extension could never match a generated key.
    throw new StorageError('INVALID_INPUT', `Public rule ${rule.type} has no allowed extension.`)
  }
  const segment = escapeRe(typeSegment(rule.type))
  const ext = extensions.map(escapeRe).join('|')
  return { rule, re: new RegExp(`^events/(${SLUG})/${segment}/(${UUID})\\.(${ext})$`) }
}

const COMPILED: readonly CompiledRule[] = PUBLIC_OBJECT_RULES.map(compile)

export type PublicKeyVerdict =
  | { ok: true;  rule: PublicObjectRule; eventSlug: string; objectId: string; extension: string }
  | { ok: false; reason: string }

/**
 * Pure. Classifies a key against the allow-list. Never throws.
 *
 * Unsafe keys (traversal, absolute, backslash, `//`, control characters, over-long) are refused
 * with the same guard every other storage operation uses, before any pattern is consulted.
 */
export function classifyPublicObjectKey(key: unknown): PublicKeyVerdict {
  if (typeof key !== 'string') return { ok: false, reason: 'The key is not a string.' }
  try {
    assertSafeKey(key)
  } catch {
    return { ok: false, reason: 'The key is unsafe (empty, absolute, traversal, or control characters).' }
  }
  for (const { rule, re } of COMPILED) {
    const m = re.exec(key)
    if (m) return { ok: true, rule, eventSlug: m[1], objectId: `${m[2]}.${m[3]}`, extension: m[3] }
  }
  return { ok: false, reason: 'The key is not an approved public object (allow-list: event photo medium/thumbnail renditions only).' }
}

/** Pure. True only for an allow-listed public object key. */
export function isPublicObjectKey(key: unknown): key is string {
  return classifyPublicObjectKey(key).ok
}

/**
 * RD-STORAGE-04 Phase 2A — the ONLY prefixes the public bucket may be LISTED under: one event's
 * approved rendition folders, `events/{slug}/photos/{medium|thumbnail}/`. Derived from the same
 * rules as the key allow-list, so a listing can never reach outside approved public objects.
 */
export function publicListPrefixesForEvent(eventSlug: string): string[] {
  if (!new RegExp(`^${SLUG}$`).test(eventSlug)) {
    throw new StorageError('INVALID_INPUT', `Invalid event slug for a public listing: ${JSON.stringify(eventSlug.slice(0, 80))}`)
  }
  return PUBLIC_OBJECT_RULES.map(r => `events/${eventSlug}/${typeSegment(r.type)}/`)
}

const LIST_PREFIX_RE = new RegExp(
  `^events/${SLUG}/(?:${PUBLIC_OBJECT_RULES.map(r => escapeRe(typeSegment(r.type))).join('|')})/$`,
)

/** Throws FORBIDDEN unless `prefix` is exactly one event's approved public rendition folder. */
export function assertPublicListPrefix(prefix: unknown): asserts prefix is string {
  if (typeof prefix !== 'string' || !LIST_PREFIX_RE.test(prefix)) {
    throw new StorageError('FORBIDDEN', `Refused public listing prefix: ${JSON.stringify(String(prefix).slice(0, 120))}`)
  }
}

/** What the private bucket reports about a copy source (HEAD). */
export interface PublicCopySource {
  contentType?:   string | null
  contentLength?: number | null
  etag?:          string | null
}

export type PublicCopyVerdict =
  | { ok: true;  mimeType: string; etag: string }
  | { ok: false; code: StorageErrorCode; reason: string }

/**
 * Pure — RD-STORAGE-04 F3. May THIS stored object be copied to the public bucket?
 *
 * The key alone is not enough: the bytes at an allow-listed key must also BE an allowed image of
 * the matching type. Refused (nothing is copied):
 *   • a key outside the allow-list                                        → FORBIDDEN
 *   • a missing, generic (`application/octet-stream`) or disallowed type  → UNSUPPORTED_TYPE
 *   • a type whose canonical extension differs from the key's extension   → UNSUPPORTED_TYPE
 *   • a missing / zero size, or one above the rendition's ceiling         → INVALID_INPUT / FILE_TOO_LARGE
 *   • no ETag — the copy could not be pinned to the verified bytes (F4)    → PROVIDER_ERROR
 */
export function verifyPublicCopySource(key: string, src: PublicCopySource): PublicCopyVerdict {
  const k = classifyPublicObjectKey(key)
  if (!k.ok) return { ok: false, code: 'FORBIDDEN', reason: k.reason }
  const type = k.rule.type

  const mimeType = normalizeMimeType(src.contentType ?? '')
  if (!mimeType) return { ok: false, code: 'UNSUPPORTED_TYPE', reason: 'The source object has no Content-Type.' }
  if (!allowedMimeTypes(type).includes(mimeType)) {
    return { ok: false, code: 'UNSUPPORTED_TYPE', reason: `The source Content-Type ${mimeType} is not allowed for ${type}.` }
  }
  if (extensionForMime(mimeType) !== k.extension) {
    return { ok: false, code: 'UNSUPPORTED_TYPE', reason: `The source Content-Type ${mimeType} does not match the key's .${k.extension} extension.` }
  }

  const size = src.contentLength
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'The source object has no positive size.' }
  }
  if (size > maxBytesFor(type)) {
    return { ok: false, code: 'FILE_TOO_LARGE', reason: `The source object (${size} bytes) exceeds the ${maxBytesFor(type)}-byte limit for ${type}.` }
  }

  const etag = (src.etag ?? '').trim()
  if (!etag) return { ok: false, code: 'PROVIDER_ERROR', reason: 'The source object has no ETag, so the copy cannot be pinned to the verified bytes.' }

  return { ok: true, mimeType, etag }
}

/**
 * Throws `FORBIDDEN` unless `key` is an allow-listed public object. Called before EVERY
 * public-bucket operation (copy, delete, existence check, URL).
 */
export function assertPublicObjectKey(key: unknown): asserts key is string {
  const verdict = classifyPublicObjectKey(key)
  if (!verdict.ok) {
    const shown = typeof key === 'string' ? JSON.stringify(key.slice(0, 120)) : String(key)
    throw new StorageError('FORBIDDEN', `Refused for the public bucket: ${shown}. ${verdict.reason}`)
  }
}
