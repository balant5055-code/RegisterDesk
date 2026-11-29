// P2.3 O-2 (WP-7 offline hardening) — ONE canonical ETag form for the inventory and reconciliation.
//
// S3-style HEAD/LIST return ETags QUOTED ("abc"); a Worker binding and the app's own R2 provider return
// them UNQUOTED (abc) — the app stores the unquoted form (CloudflareR2Provider `cleanEtag`) and its
// confirmation check compares the same way (publicCopyConfirmation `cleanEtag`). This is the same rule:
// trim, then drop a leading and/or a trailing double quote. Nothing else is rewritten, so:
//   • "abc" ≡ abc
//   • a WEAK validator stays distinct: W/"abc" → W/"abc  ≠ abc  (never treated as the strong ETag)
//   • empty, blank or quote-only ("", ") → null: there is no recorded version (an investigation case)
// Pure; no imports. Values read from Firestore are kept as observed — only comparisons are normalized.

export function normalizeEtag(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim().replace(/^"|"$/g, '')
  return v === '' ? null : v
}

/** Two versions are the same only when BOTH are present and equal after normalization. */
export function sameEtag(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normalizeEtag(a)
  return x !== null && x === normalizeEtag(b)
}
