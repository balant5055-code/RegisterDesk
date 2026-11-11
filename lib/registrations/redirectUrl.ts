// RD-B4 Task 6 · "After Registration → Redirect to URL" — PURE (client and server safe).
//
// The organizer's redirect destination is only ever read from the EVENT document on the server
// (never from a query string), so it cannot be used as an open redirect. This decides whether that
// stored value is safe to send an attendee to; anything else is ignored and the normal success page
// stays as it is.

export const REDIRECT_URL_MAX = 2048
/** Seconds the success page shows before redirecting. */
export const REDIRECT_COUNTDOWN_SECONDS = 5

/**
 * The URL to redirect to, or null. Accepts only an absolute http(s) URL with a host and no embedded
 * credentials — `javascript:`, `data:`, relative and protocol-relative values are refused.
 */
export function safeRedirectUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value || value.length > REDIRECT_URL_MAX) return null
  // Absolute only: a relative or protocol-relative value ("//evil.example") is never resolved.
  if (!/^https?:\/\//i.test(value)) return null
  let url: URL
  try { url = new URL(value) } catch { return null }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (!url.hostname || url.username || url.password) return null
  return url.toString()
}

/** The configured redirect for an event's registration rules, validated; null when not configured. */
export function registrationRedirectFor(rules: { afterRegistration?: unknown; redirectUrl?: unknown } | null | undefined): string | null {
  return rules?.afterRegistration === 'redirect_url' ? safeRedirectUrl(rules.redirectUrl) : null
}

/**
 * Whether the success page may redirect: a CONFIRMED registration, on the attendee's first arrival
 * (`fresh`). Pending approval, waitlisted, rejected or a revisit keeps the page.
 */
export function shouldRedirectAfterRegistration(input: { status: unknown; fresh: boolean; redirectUrl: string | null }): boolean {
  return input.fresh && input.status === 'confirmed' && input.redirectUrl !== null
}
