import type { NextConfig } from 'next'

// ─── Environment flag ─────────────────────────────────────────────────────────
// next.config.ts is evaluated by the Next.js CLI, so NODE_ENV is already set
// ('development' for `next dev`, 'production' for `next build`).

const isDev = process.env.NODE_ENV === 'development'

// RD-EVENT-17 — same explicit opt-in as lib/firebase/emulator.ts. Fail-safe off: anything
// other than the exact string 'true' leaves the production CSP untouched.
const useEmulator = process.env.NEXT_PUBLIC_FIREBASE_EMULATOR === 'true'

/**
 * RD-PAYMENT-CASHFREE-CHECKOUT-06 — Cashfree's browser checkout, CSP side.
 *
 * Cashfree's SDK is served from sdk.cashfree.com and renders its modal in an iframe from its
 * own origin, so without these the checkout is refused by default-src before a single line
 * of our code runs.
 *
 * ═══ WHY THIS NOW TRACKS THE PROVIDER GATES, NOT NODE_ENV ═══════════════════
 *
 * It used to be `SANDBOX_ENABLED && NODE_ENV !== 'production'`, which meant a production
 * deployment could enable Cashfree server-side and still have its own CSP block the SDK —
 * a failure that appears only in a real browser, on the payment screen.
 *
 * It now mirrors the two server-side gates exactly: sandbox opt-in outside production, OR
 * the production opt-in inside production. A deployment with NEITHER flag — which is every
 * deployment today — emits a BYTE-IDENTICAL CSP to before this phase, so no environment
 * gains a script or frame origin because Cashfree was merely prepared.
 */
const cashfreeSandbox =
  process.env.CASHFREE_SANDBOX_ENABLED === 'true' &&
  // Mirrors `isCashfreeSandboxEnabled()` exactly. Without this the CSP was BROADER than the
  // server gate: with CASHFREE_ENV=production on a dev machine the SDK origin was allowed
  // while the server would never issue a Cashfree handoff. Harmless in itself, but a CSP
  // that permits more than the app can use is drift, and drift is what gets missed later.
  process.env.CASHFREE_ENV !== 'production' &&
  process.env.NODE_ENV !== 'production'

const cashfreeProduction =
  process.env.CASHFREE_PRODUCTION_ENABLED === 'true' &&
  process.env.CASHFREE_ENV === 'production' &&
  process.env.NODE_ENV === 'production'

const cashfreeEnabled = cashfreeSandbox || cashfreeProduction

// ─── Content-Security-Policy ─────────────────────────────────────────────────
//
// Key decisions:
//
//   script-src 'unsafe-inline'
//     Next.js App Router injects inline hydration scripts.  A nonce-based
//     upgrade is tracked as a future hardening item.
//
//   script-src 'unsafe-eval' (development only)
//     Turbopack HMR and React DevTools both require eval().  Blocked in
//     production where neither tool runs.
//
//   connect-src ws://localhost:* (development only)
//     Next.js Fast Refresh communicates over a WebSocket to the dev server.
//     'self' does not cover ws:// scheme, so it must be listed explicitly.
//     Omitted from production builds.
//
//   img-src https:
//     Firebase Storage CDN, Unsplash, organiser-supplied image URLs.
//
//   connect-src *.googleapis.com / *.firebaseio.com / wss:
//     Firebase Auth token refresh, Firestore listeners, Storage uploads.
//
//   frame-src 'self' blob: checkout.razorpay.com api.razorpay.com
//                    www.youtube.com www.youtube-nocookie.com player.vimeo.com
//     Razorpay checkout renders inside an iframe from the razorpay origins.
//     'self' + blob: allow the certificate builder to frame server-generated
//     PDF previews delivered as same-origin blob: URLs. The YouTube/Vimeo
//     origins allow the organiser's promotional video to embed (normalised to
//     an /embed/ URL before rendering) on the event page and the wizard preview.
//
//   script-src https://apis.google.com  +  frame-src https://<NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN>
//     Firebase Auth popup sign-in (organizer social login). The SDK loads Google's iframe
//     loader from apis.google.com and frames /__/auth/iframe from the auth domain before it
//     opens the provider popup; without both, no popup ever opens. Exact origins only.
//
//   frame-ancestors 'none'
//     Clickjacking protection. X-Frame-Options: DENY covers older browsers.

// Firebase Auth popup sign-in also frames a hidden helper page (`/__/auth/iframe`) from the
// project's auth domain, so frame-src must allow that ONE exact origin. Taken from the same
// NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN the client SDK uses, and emitted only when it is a plain
// hostname (no scheme, path, port or wildcard), so a malformed value can never widen the policy.
// Against the emulator the helper page is served by the Auth emulator itself; that origin is
// added only under the same explicit opt-in as the emulator connect-src entries above.
const firebaseAuthDomain = (process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN ?? '').trim().toLowerCase()
const firebaseAuthFrameSrc = [
  ...(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(firebaseAuthDomain)
    ? [`https://${firebaseAuthDomain}`] : []),
  ...(useEmulator ? ['http://127.0.0.1:9099'] : []),
]

function buildCSP(): string {
  const connectSrc = [
  "'self'",
  'https://*.googleapis.com',
  'https://*.firebaseio.com',
  'wss://*.firebaseio.com',

  // Cloudflare R2 uploads
  'https://*.r2.cloudflarestorage.com',

  'https://api.razorpay.com',
  'https://lumberjack.razorpay.com',

  ...(isDev ? ['ws://localhost:*', 'ws://127.0.0.1:*'] : []),

  // RD-EVENT-17 — Firebase Emulator Suite (auth 9099, firestore 8080, storage 9199).
  //
  // The emulators are served over PLAIN HTTP on a loopback port, which `'self'` and the
  // https://*.googleapis.com entries above do not cover, so every SDK call is refused by
  // connect-src. This is not a dev-only concern: profiling runs a PRODUCTION build against
  // the emulators, so it cannot be gated on `isDev`.
  //
  // Gated on the same explicit opt-in flag as the SDK wiring, so a real production build —
  // where the variable is unset or 'false' — emits a byte-identical CSP.
  ...(useEmulator ? ['http://127.0.0.1:9099', 'http://127.0.0.1:8080', 'http://127.0.0.1:9199', 'ws://127.0.0.1:*'] : []),

  // The Cashfree SDK calls its own API from the browser while the modal is open.
  // Sandbox-only — absent from a production CSP.
  ...(cashfreeEnabled ? ['https://sandbox.cashfree.com', 'https://api.cashfree.com', 'https://sdk.cashfree.com', 'https://payments.cashfree.com'] : []),
]

  const scriptSrc = [
    "'self'",
    "'unsafe-inline'",
    // Turbopack and React DevTools require eval() in development
    ...(isDev ? ["'unsafe-eval'"] : []),
    'checkout.razorpay.com',
    // Firebase Auth popup sign-in (organizer social login): the SDK loads Google's iframe
    // loader (gapi, /js/api.js) from this exact origin before it can open the provider popup.
    // Without it signInWithPopup fails before any window opens. One exact origin, no wildcard.
    'https://apis.google.com',
    // Sandbox-only; absent from a production CSP. See `cashfreeSandbox`.
    ...(cashfreeEnabled ? ['https://sdk.cashfree.com'] : []),
  ]

  return [
    "default-src 'self'",
    `script-src ${scriptSrc.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src ${connectSrc.join(' ')}`,
    // maps.google.com — the venue map iframe on public event pages (VenueShowcase).
    // www.google.com is required as well: maps.google.com/maps?…&output=embed REDIRECTS
    // to www.google.com/maps/embed?…, and CSP is re-evaluated on the redirect target, so
    // allow-listing only the first host still fails on the hop.
    // The Cashfree entries are sandbox-only (see `cashfreeSandbox`) — a production CSP is
    // byte-identical to before this phase. The modal is framed from the sandbox origin, and
    // payments.cashfree.com is the host its bank/UPI hop lands on.
    `frame-src 'self' blob: checkout.razorpay.com api.razorpay.com https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com https://maps.google.com https://www.google.com${
      cashfreeEnabled ? ' https://sandbox.cashfree.com https://api.cashfree.com https://payments.cashfree.com https://sdk.cashfree.com' : ''}${
      firebaseAuthFrameSrc.length ? ` ${firebaseAuthFrameSrc.join(' ')}` : ''}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ')
}

// ─── Security headers ─────────────────────────────────────────────────────────

const securityHeaders = [
  // Force HTTPS for two years; include subdomains; eligible for preload list.
  {
    key:   'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload',
  },
  // Prevent MIME-type sniffing on served assets.
  {
    key:   'X-Content-Type-Options',
    value: 'nosniff',
  },
  // Block this site from being framed (legacy browser support).
  {
    key:   'X-Frame-Options',
    value: 'DENY',
  },
  // Limit referrer information sent to third-party origins.
  {
    key:   'Referrer-Policy',
    value: 'strict-origin-when-cross-origin',
  },
  // ─── Permissions-Policy ─────────────────────────────────────────────────────
  //
  // ═══ WHY THE SEPARATOR IS A COMMA ═════════════════════════════════════════
  // This header is a Structured Field DICTIONARY (RFC 8941), whose members are
  // separated by COMMAS. It previously used semicolons — borrowed from CSP, which is a
  // different grammar — so Chrome failed to parse the header and discarded it ENTIRELY,
  // logging "Parse of permissions policy failed" on every page load. The policy was
  // therefore enforcing nothing at all, anywhere on the site, since it was written.
  //
  // ═══ WHY camera AND geolocation ARE (self) AND NOT () ══════════════════════
  // The old comment said "features not used by this application". That was true when it
  // was written and is not true now — and because the header was being discarded, both
  // features kept working and nobody found out:
  //
  //   • camera      — the gate check-in QR scanner. `@zxing/browser`'s
  //                   `decodeFromVideoDevice` opens a video device, so the dependency
  //                   calls getUserMedia on our behalf (which is why a source-level
  //                   search for getUserMedia finds nothing).
  //                   app/(dashboard)/dashboard/events/[eventId]/checkin/QrScanner.tsx
  //   • geolocation — "Use my location" on the public events discovery page.
  //                   components/marketing/discovery/LocationPicker.tsx
  //
  // Shipping `camera=()` alongside a working parse would have silently killed check-in
  // scanning at the gate, on race day, with no error the operator could act on. So the
  // policy is corrected to match what the product actually does.
  //
  // `(self)` is still a RESTRICTION, not a new capability: it permits only same-origin
  // documents and denies every embedded third-party iframe, which is the whole job of
  // this header. Nothing gains an ability it did not already exercise.
  //
  // `microphone=()` stays fully disabled — genuinely unused, and now genuinely enforced.
  //
  // Adding a feature that needs camera/microphone/geolocation in a THIRD-PARTY frame
  // means changing this line deliberately; it will now actually be enforced.
  {
    key:   'Permissions-Policy',
    value: 'camera=(self), microphone=(), geolocation=(self)',
  },
  {
    key:   'Content-Security-Policy',
    value: buildCSP(),
  },
]

// ─── Next.js config ───────────────────────────────────────────────────────────

/**
 * RD-MEDIA-01 — allows next/image to render photos served from object storage.
 *
 * The hostname comes from R2_PUBLIC_URL because it is deployment-specific. A malformed or
 * absent value yields an EMPTY list rather than a wildcard: failing closed keeps the
 * image allow-list meaningful, and an unconfigured deployment simply cannot serve photos —
 * which is the correct outcome, not a security hole.
 */
//
// RD-STORAGE-04 F6 — the host is trusted ONLY when it is VALIDATED public storage: a distinct
// R2_PUBLIC_BUCKET (never R2_BUCKET), declared for THIS deployment (R2_PUBLIC_BUCKET_ENV ===
// VERCEL_ENV), with a valid https R2_PUBLIC_URL that is not the private R2 API endpoint and not
// r2.dev in production. A bare R2_PUBLIC_URL is no longer enough. The pathname is narrowed from
// `/**` to the two allow-listed display renditions.
//
// Why this is a self-contained COPY of features/platform-storage/utils/storageTopology.ts
// (evaluatePublicBucket) rather than an import: "Module resolution in next.config.ts is currently
// limited to CommonJS" (Next docs, 02-typescript.md), and native TypeScript resolution depends on the
// Node version, which differs between local (22.x) and Vercel (24.x) builds. A pure inline copy
// cannot break the build. tests/unit/publicStorageHosts.test.ts proves the two stay identical.
const R2_DEPLOYMENT_ENVS = ['production', 'preview', 'development']
const R2_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/

function r2RemotePattern(): NonNullable<NonNullable<NextConfig['images']>['remotePatterns']> {
  const env = process.env
  const privateBucket = (env.R2_BUCKET ?? '').trim()
  const publicBucket  = (env.R2_PUBLIC_BUCKET ?? '').trim()
  if (!publicBucket || !privateBucket) return []
  if (publicBucket.toLowerCase() === privateBucket.toLowerCase()) return []
  if (!R2_BUCKET_NAME_RE.test(publicBucket)) return []
  const vercelEnv  = (env.VERCEL_ENV ?? '').trim().toLowerCase()
  const deployment = R2_DEPLOYMENT_ENVS.includes(vercelEnv) ? vercelEnv : 'development'
  if ((env.R2_PUBLIC_BUCKET_ENV ?? '').trim().toLowerCase() !== deployment) return []

  const raw = (env.R2_PUBLIC_URL ?? '').trim()
  if (!raw) return []
  let url: URL
  try { url = new URL(raw) } catch { return [] }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return []
  const host = url.hostname.toLowerCase()
  if (host === 'r2.cloudflarestorage.com' || host.endsWith('.r2.cloudflarestorage.com')) return []
  if (deployment === 'production' && (host === 'r2.dev' || host.endsWith('.r2.dev'))) return []

  const prefix = url.pathname.replace(/\/+$/, '')
  return ['medium', 'thumbnail'].map(rendition => ({
    protocol: 'https' as const, hostname: host, port: '', pathname: `${prefix}/events/*/photos/${rendition}/*`,
  }))
}

const nextConfig: NextConfig = {
  // RD-SEO-8D · SEO-38 — no `X-Powered-By: Next.js` response header. It advertises the framework
  // (and invites version fingerprinting) and does nothing for a visitor or a crawler.
  poweredByHeader: false,
  // RD-EVENT-29 — build isolation for the emulator profile.
  //
  // THE TRAP THIS REMOVES: `next start` reads its build manifest once, at boot. Running a
  // plain `npm run build` afterwards replaces `.next` underneath the already-running
  // emulator server, which then serves chunk filenames that no longer exist — every JS
  // request 500s with `text/plain`, the page server-renders but never hydrates, and the
  // login button silently does nothing. It presents as an auth failure and is not one.
  //
  // This cost real debugging time in RD-EVENT-17, 25, 28 and 29. Options considered:
  //   B (stop `build` clobbering) — needs a guard on the standard build. Rejected: it
  //     touches the production path to fix a dev-only problem.
  //   C (always rebuild before verifying) — a convention, not a mechanism. It is exactly
  //     the convention that was already documented and still forgotten four times.
  //   A (separate output dir) — chosen. The two builds can no longer occupy the same
  //     directory, so the collision is impossible rather than merely discouraged.
  //
  // Production is untouched: with `NEXT_DIST_DIR` unset this is `.next`, byte-identical to
  // before. Only `.env.emulator` sets it.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  // Loads its .wasm file from its own folder (certificate text shaping), so it is not bundled.
  serverExternalPackages: ['harfbuzzjs'],
  images: {
    // Trusted image providers only. Kept in sync with APPROVED_IMAGE_HOSTS in
    // lib/utils/imageUrl.ts. Google cached thumbnails (encrypted-tbn0.gstatic.com)
    // and googleusercontent mirrors are intentionally NOT allowed — organiser
    // cover URLs are validated against this list and fall back to a placeholder.
    remotePatterns: [
      { protocol: 'https', hostname: 'firebasestorage.googleapis.com', port: '', pathname: '/**' },
      { protocol: 'https', hostname: 'storage.googleapis.com',         port: '', pathname: '/**' },
      { protocol: 'https', hostname: 'res.cloudinary.com',             port: '', pathname: '/**' },
      { protocol: 'https', hostname: 'images.unsplash.com',            port: '', pathname: '/**' },
      // RD-MEDIA-01: the object-storage public domain, read from R2_PUBLIC_URL at build
      // time. Derived rather than hardcoded because the hostname is deployment-specific —
      // a self-hosted CDN, an r2.dev subdomain, or a custom domain. When the variable is
      // unset the entry is omitted entirely, so the allow-list never grows a bogus host.
      ...r2RemotePattern(),
    ],
  },

  async headers() {
    return [
      {
        source:  '/(.*)',
        headers: securityHeaders,
      },
      // Prevent browsers from serving stale cached HTML for dashboard routes.
      // Without this, pressing Back after logout could show a cached page shell
      // before onAuthStateChanged redirects to login.
      {
        source:  '/dashboard(.*)',
        headers: [
          { key: 'Cache-Control', value: 'no-store, must-revalidate' },
        ],
      },
      // RD-SEO-8B · SEO-11 — the organizer dashboard and the Super Admin console are client
      // layouts, which cannot export `metadata`, so they carried no noindex of their own and
      // relied on robots.txt alone. The directive is sent as a RESPONSE HEADER instead, on the
      // section root and every path beneath it. Additive: it sits beside the security and
      // cache headers above (Next applies every matching entry), and touches no public route.
      ...PRIVATE_APP_NOINDEX_SOURCES.map(source => ({
        source,
        headers: [{ key: 'X-Robots-Tag', value: 'noindex' }],
      })),
    ]
  },

  // SEO-1 — the /platform/* marketing pages were public from 2026-07-17 to 2026-10-07 (deleted in
  // d48131d) and now 404. Where a page of today says the SAME thing, the old URL moves there
  // permanently so its search history carries over. Pages with no true equivalent
  // (/platform/certificates, /finance, /identifiers, /resources) are deliberately NOT redirected:
  // sending them to a loosely related page or the home page would be a soft 404 to Google.
  async redirects() {
    return SEO_PERMANENT_REDIRECTS.map(([source, destination]) => ({ source, destination, permanent: true }))
  },
}

/** RD-SEO-8B · SEO-11 — the private application routes answered with `X-Robots-Tag: noindex`. */
export const PRIVATE_APP_NOINDEX_SOURCES: ReadonlyArray<string> = [
  '/dashboard',
  '/dashboard/:path*',
  '/admin',
  '/admin/:path*',
]

export const SEO_PERMANENT_REDIRECTS: ReadonlyArray<readonly [string, string]> = [
  ['/platform',              '/event-management-software'],
  ['/platform/registration', '/event-registration-platform'],
  ['/platform/payments',     '/event-ticketing-platform'],
  ['/platform/check-in',     '/qr-code-event-check-in'],
  ['/platform/participants', '/event-registration-platform'],
  ['/platform/security',     '/security'],
]

export default nextConfig
