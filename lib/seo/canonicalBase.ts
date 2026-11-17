// RD-SEO-8F.1 · SEO-12 — THE public base URL: the one origin every canonical, metadata URL, Open Graph URL, sitemap
// <loc>, robots Sitemap line and structured-data @id/url is built on.
//
// ═══ WHY ONE SOURCE ══════════════════════════════════════════════════════════════════════════════════════════════
// There were three, and they disagreed:
//   • lib/env BASE_URL ............ NEXT_PUBLIC_BASE_URL, else https://registerdesk.in
//   • branding.baseUrl default .... NEXT_PUBLIC_BASE_URL, else NEXT_PUBLIC_APP_URL, else https://registerdesk.in
//   • getBrandingConfig().baseUrl . the above, overridable at RUNTIME from Firestore (Super Admin)
// With NEXT_PUBLIC_BASE_URL unset, marketing canonicals pointed at the deployment origin while results canonicals
// pointed at registerdesk.in; a stored override moved event, campaign, sitemap and robots URLs but not the rest — a
// results page could even carry a canonical from one source and JSON-LD from another.
//
// ═══ THE RULE ═════════════════════════════════════════════════════════════════════════════════════════════════════
//   NEXT_PUBLIC_BASE_URL, normalized to an origin (protocol + lowercased host + port, no path, no trailing slash),
//   else https://registerdesk.in.
// NEVER NEXT_PUBLIC_APP_URL: that is the DEPLOYMENT's own origin (a Vercel preview, localhost) — right for emails and
// downloads (lib/email/appUrl), wrong for a canonical. Never runtime configuration: the canonical host is a deploy-time
// fact, and a static page cannot read Firestore anyway.
// A Vercel PRODUCTION build additionally refuses a non-https, localhost or *.vercel.app value (falls back to the
// production host) so a mistyped environment variable can never publish preview or local canonicals.
//
// PRODUCTION REQUIREMENT: NEXT_PUBLIC_BASE_URL=https://registerdesk.in
//
// Pure and client-safe (NEXT_PUBLIC_* is inlined at build): no server import, no I/O.

/** The production host — the fallback when NEXT_PUBLIC_BASE_URL is absent or unusable. */
export const PRODUCTION_BASE_URL = 'https://registerdesk.in'

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/i

/**
 * Normalizes a configured base URL to a bare origin, or returns the production host.
 * `strict` (a Vercel production build) also rejects http, local hosts and *.vercel.app preview hosts.
 */
export function normalizePublicBaseUrl(raw: string | undefined | null, strict = false): string {
  const value = (raw ?? '').trim()
  if (!value) return PRODUCTION_BASE_URL
  let url: URL
  try { url = new URL(value) } catch { return PRODUCTION_BASE_URL }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return PRODUCTION_BASE_URL
  if (!url.hostname) return PRODUCTION_BASE_URL
  if (strict && (url.protocol !== 'https:' || LOCAL_HOST.test(url.hostname) || /\.vercel\.app$/i.test(url.hostname))) {
    return PRODUCTION_BASE_URL
  }
  return url.origin   // protocol + lowercased host (+ non-default port); never a path or a trailing slash
}

/** The public base URL for this build. */
export const PUBLIC_BASE_URL: string = normalizePublicBaseUrl(
  process.env.NEXT_PUBLIC_BASE_URL,
  process.env.VERCEL_ENV === 'production',
)

/** An absolute public URL for a site path ('/events/x' → 'https://registerdesk.in/events/x'). */
export function publicUrl(path: string): string {
  return new URL(path.startsWith('/') ? path : `/${path}`, PUBLIC_BASE_URL).toString()
}
