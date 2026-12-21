// M2-12 — every failure answer of GET /api/certificates/[certificateId]/file, in ONE place.
//
// Before: each failure was `NextResponse.json({ error })`. The attendee portal, the certificate emails and the organizer
// dashboard's PDF link all OPEN that URL in a browser tab, so a missing file, a revoked certificate or a storage outage
// showed the attendee raw JSON (`{"error":"Not found"}`) — and error responses carried no cache policy at all.
//
// Now:
//   • a top-level BROWSER NAVIGATION with no credentials (Sec-Fetch-Mode: navigate, or an Accept that asks for HTML, and
//     no Authorization header) gets a small, static, accessible HTML page explaining what happened and what to do;
//   • every other caller — the organizer hub's authenticated fetch, the public Certificate Center's fetch, API clients —
//     gets EXACTLY the JSON it got before: same status, same `{ error }` text (new reasons get new, plain text);
//   • every failure is `Cache-Control: no-store` and `X-Robots-Tag: noindex`.
// Nothing request-derived is echoed (no certificate id, token, key, bucket, URL or provider message), so the page has no
// injection surface and leaks nothing about storage or about whose certificate it is.

import { NextResponse, type NextRequest } from 'next/server'

export type CertificateFileErrorReason =
  | 'rate_limited' | 'not_found' | 'revoked' | 'replaced' | 'downloads_disabled' | 'downloads_restricted'
  | 'verification_required' | 'photo_access_expired' | 'file_missing' | 'storage_unavailable'

interface ErrorCopy { status: number; json: string; title: string; body: string }

/** Status + the JSON text (unchanged for every pre-existing reason) + the attendee-facing page copy. */
export const CERTIFICATE_FILE_ERRORS: Readonly<Record<CertificateFileErrorReason, ErrorCopy>> = {
  rate_limited:          { status: 429, json: 'Too many requests. Please try again shortly.',
    title: 'Too many download attempts', body: 'Please wait a minute, then try downloading your certificate again.' },
  not_found:             { status: 404, json: 'Not found',
    title: 'Certificate not found', body: 'We could not find this certificate. Check the link, or open your certificates from your attendee account.' },
  revoked:               { status: 410, json: 'This certificate has been revoked',
    title: 'This certificate has been revoked', body: 'It is no longer available for download. Please contact the event organizer if you think this is a mistake.' },
  replaced:              { status: 410, json: 'This certificate has been replaced and is no longer valid',
    title: 'This certificate has been replaced', body: 'It is no longer valid. Please ask the event organizer for the current certificate.' },
  downloads_disabled:    { status: 403, json: 'Downloads are disabled for this certificate.',
    title: 'Downloads are turned off', body: 'The organizer has turned off downloads for this certificate.' },
  downloads_restricted:  { status: 403, json: 'Downloads are restricted by the organizer.',
    title: 'Download not available', body: 'The organizer has restricted downloads for this certificate.' },
  verification_required: { status: 403, json: 'Verification required to download this certificate.',
    title: 'This download link is not valid', body: 'Open the certificate from your email or from your attendee account to get a working download link.' },
  // 401 is used for nothing else here, so the Certificate Center can recognise it.
  photo_access_expired:  { status: 401, json: 'This page has been open for a while. Search for your certificate again to download it.',
    title: 'This download link has expired', body: 'Search for your certificate again to get a new download link.' },
  file_missing:          { status: 404, json: 'The certificate file is not available',
    title: 'Certificate file unavailable', body: 'The file for this certificate is not available right now. Please contact the event organizer.' },
  storage_unavailable:   { status: 502, json: 'Could not read the certificate file',
    title: 'Certificate temporarily unavailable', body: 'We could not load your certificate just now. Please try again in a few minutes.' },
}

/** A top-level browser navigation without credentials — the only caller that should see a page, not JSON. */
export function wantsHtmlPage(req: Pick<NextRequest, 'headers'>): boolean {
  if (req.headers.get('authorization')) return false
  if (req.headers.get('sec-fetch-mode') === 'navigate') return true
  return /\btext\/html\b/i.test(req.headers.get('accept') ?? '')
}

const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } as const

/** The static HTML body. Exported for tests. Contains only the fixed copy above — nothing from the request. */
export function certificateErrorPage(reason: CertificateFileErrorReason): string {
  const c = CERTIFICATE_FILE_ERRORS[reason]
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${c.title} | RegisterDesk</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;
background:#fff;color:#0f172a;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}
main{width:100%;max-width:440px;border:1px solid #e2e8f0;border-radius:16px;padding:28px 24px;text-align:center;box-shadow:0 1px 2px rgba(15,23,42,.06)}
.brand{font-size:13px;font-weight:700;letter-spacing:.02em;color:#4f46e5;margin:0 0 16px}
h1{font-size:20px;line-height:1.3;margin:0 0 8px}p{font-size:14px;line-height:1.55;color:#475569;margin:0 0 20px}
a{display:inline-block;border-radius:10px;padding:10px 16px;font-size:14px;font-weight:600;text-decoration:none;color:#fff;background:#4f46e5}
a:focus-visible{outline:3px solid #a5b4fc;outline-offset:2px}a:hover{background:#4338ca}
</style></head>
<body><main><p class="brand">RegisterDesk</p><h1>${c.title}</h1><p>${c.body}</p>
<a href="/attendee/certificates">Go to my certificates</a></main></body></html>`
}

/** The ONE failure response: HTML for a browser navigation, the unchanged JSON for everything else; never cached. */
export function certificateFileError(
  req: Pick<NextRequest, 'headers'>,
  reason: CertificateFileErrorReason,
  extraHeaders: Record<string, string> = {},
): NextResponse {
  const c = CERTIFICATE_FILE_ERRORS[reason]
  if (wantsHtmlPage(req)) {
    return new NextResponse(certificateErrorPage(reason), {
      status: c.status,
      headers: { ...BASE_HEADERS, ...extraHeaders, 'Content-Type': 'text/html; charset=utf-8' },
    })
  }
  return NextResponse.json({ error: c.json }, { status: c.status, headers: { ...BASE_HEADERS, ...extraHeaders } })
}
