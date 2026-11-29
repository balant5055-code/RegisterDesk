// lib/env.ts
// Single source of truth for all environment variables. Server-only.
// Never import this module from client components, pages, or browser bundles.
//
// Validation is skipped during `next build` (NEXT_PHASE === 'phase-production-build')
// so CI/CD pipelines that lack live secrets can still compile the application.
//
// OWNERSHIP (RD-ENV-ARCH-03): only the TRUE application-wide dependencies are
// boot-fatal here — FIREBASE_SERVICE_ACCOUNT_KEY, TICKET_SECRET, APP_URL. Every
// FEATURE-specific validation lives at its own subsystem boundary so a feature
// misconfiguration fails only that feature, never unrelated routes (e.g. OTP no
// longer fails because Razorpay is in test mode):
//   • Razorpay keys + live-key rule → lib/razorpay/client.ts
//   • SES paired credentials         → lib/email/index.ts
//   • Meta partial config            → lib/whatsapp/config.ts
//   • CRON_SECRET-in-production      → lib/cron/auth.ts (RD-CRON-ARCH-02)
// This module still exports every variable (as optional reads); only the throws moved.
//
// instrumentation.ts imports this module so the global validation fires once at
// server startup, before any route handler or request is processed.

const isBuildPhase = process.env.NEXT_PHASE === 'phase-production-build'

// ─── Validation helpers ───────────────────────────────────────────────────────

export function required(name: string, hint: string): string {
  if (isBuildPhase) return process.env[name] ?? ''
  const value = (process.env[name] ?? '').trim()
  if (!value) {
    throw new Error(
      `[env] Missing required environment variable: ${name}\n` +
      `  Hint: ${hint}\n` +
      `  Add it to .env.local for development or your deployment secrets for production.`,
    )
  }
  return value
}

function optional(name: string, fallback = ''): string {
  return (process.env[name] ?? fallback).trim()
}

// ─── Category A — Firebase Admin SDK ─────────────────────────────────────────
// Required: every API route uses Firestore or Firebase Auth via the Admin SDK.

export const FIREBASE_SERVICE_ACCOUNT_KEY = required(
  'FIREBASE_SERVICE_ACCOUNT_KEY',
  'Generate a service account key: Firebase Console → Project settings → Service accounts → ' +
  'Generate new private key. Base64-encode the JSON: ' +
  'node -e "console.log(Buffer.from(require(\'fs\').readFileSync(\'key.json\')).toString(\'base64\'))"',
)

// Firebase Storage bucket name (same value the client uses). Server-side
// certificate generation uploads the produced file via the Admin SDK and needs
// this to address the bucket. Optional so server startup is unaffected when it's
// absent; the certificate generator throws a clear error at upload time instead.
export const FIREBASE_STORAGE_BUCKET = optional('NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET')

// Optional Unicode (TTF/OTF) fonts for certificate rendering. When set, the
// certificate renderer embeds them so non-Latin participant names render
// correctly; otherwise it falls back to the built-in WinAnsi standard fonts.
// Alternatively, drop NotoSans-Regular.ttf / NotoSans-Bold.ttf into a
// `certificate-fonts/` directory at the project root.
export const CERT_FONT_REGULAR_URL = optional('CERT_FONT_REGULAR_URL')
export const CERT_FONT_BOLD_URL    = optional('CERT_FONT_BOLD_URL')

// Shared secret for scheduled (cron) endpoints. Vercel Cron sends it as
// `Authorization: Bearer <CRON_SECRET>`. When unset, cron endpoints reject all
// requests (fail-closed) so they can never be triggered anonymously.
export const CRON_SECRET = optional('CRON_SECRET')

// CRON_SECRET is MANDATORY in real production (P0-5), but that requirement is enforced
// in lib/cron/auth.ts — imported ONLY by the /api/cron/* routes — not here
// (RD-CRON-ARCH-02). A missing CRON_SECRET disables cron endpoints (fail-closed)
// WITHOUT crashing the rest of the app. isAuthorizedCron() still rejects every cron
// request when the secret is unset.

// Rate limiting is served by the in-process fixed-window limiter (lib/rateLimit.ts);
// Upstash Redis was removed (RD-REDIS-REMOVE) — no Redis env vars are required.

// ─── Category A — HMAC secrets ───────────────────────────────────────────────
// Required: ticket PDF tokens, receipt PDF tokens, and unsubscribe link tokens
// all depend on TICKET_SECRET.  The server cannot sign or verify any token
// without it.

export const TICKET_SECRET = required(
  'TICKET_SECRET',
  'Generate with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
)

// RECEIPT_TOKEN_SECRET is optional — falls back to TICKET_SECRET so projects
// that have only one secret set still work correctly.
export const RECEIPT_TOKEN_SECRET =
  optional('RECEIPT_TOKEN_SECRET') || TICKET_SECRET

// ATTENDEE_SESSION_SECRET signs the attendee_session cookie and the certificate-photo grant, and is the
// base of the attendee keyed identifiers (lib/security/serverKeys). Attendee Auth Batch F (F2): it is
// the attendee's OWN secret — there is NO fallback to TICKET_SECRET (or any other application secret).
// Not boot-fatal, so organizer, ticket and payment routes are never taken down by its absence; instead
// every attendee use re-checks it (lib/security/serverKeys · attendeeSessionSecret) and FAILS CLOSED
// when it is missing or weaker than 32 characters: no attendee session is issued or accepted.
// Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
export const ATTENDEE_SESSION_SECRET = optional('ATTENDEE_SESSION_SECRET')

// PAYOUT_PII_SECRET keys the AES-256-GCM encryption of stored payout PII (PAN /
// account number / IFSC). Optional — falls back to TICKET_SECRET so single-secret
// deployments still work. Rotating this secret makes existing ciphertext
// undecryptable, so set a dedicated value before storing real payout data.
export const PAYOUT_PII_SECRET =
  optional('PAYOUT_PII_SECRET') || TICKET_SECRET

// ─── Category B (feature) — Razorpay ─────────────────────────────────────────
// Payment order creation, signature verification, and webhook processing require
// these. Raw reads only — the "required" + live-key (rzp_live_*) enforcement lives in
// lib/razorpay/client.ts (RD-ENV-ARCH-03), the payment ownership boundary, so a
// missing/test Razorpay key fails ONLY payment endpoints, never OTP/dashboard/certs.
export const RAZORPAY_KEY_ID        = optional('RAZORPAY_KEY_ID')
export const RAZORPAY_KEY_SECRET    = optional('RAZORPAY_KEY_SECRET')
export const RAZORPAY_WEBHOOK_SECRET = optional('RAZORPAY_WEBHOOK_SECRET')

// ─── Category A — Application URL ────────────────────────────────────────────
// Required: all email links (ticket PDFs, receipt PDFs, waitlist conversion,
// certificate download, unsubscribe) embed absolute URLs built from this value.
// Missing this makes every outgoing email contain broken links.

export const APP_URL = required(
  'NEXT_PUBLIC_APP_URL',
  'Set to the base URL of your deployed application, e.g. https://registerdesk.in (no trailing slash).',
).replace(/\/$/, '')

// ─── Category B — Email provider (Amazon SES) ────────────────────────────────
// SES is the sole email provider. When SES_FROM_EMAIL is blank, email is disabled
// and all sends are silently skipped (registrations still succeed). Region: a PRODUCTION
// deployment with email enabled must set AWS_REGION explicitly (any valid region — production
// uses ap-south-1; lib/email/sesRegion.ts, enforced at the email boundary like the credential
// pair). Unset outside production it defaults to us-east-1. Credentials are optional — omit them to use an
// attached IAM role via the SDK's default credential chain.

export const AWS_REGION            = optional('AWS_REGION', 'us-east-1')
export const AWS_ACCESS_KEY_ID     = optional('AWS_ACCESS_KEY_ID')
export const AWS_SECRET_ACCESS_KEY = optional('AWS_SECRET_ACCESS_KEY')
export const SES_FROM_EMAIL        = optional('SES_FROM_EMAIL')
export const SES_FROM_NAME         = optional('SES_FROM_NAME', 'RegisterDesk')

// The paired-credential validation (both AWS keys set together) lives in
// lib/email/index.ts (RD-ENV-ARCH-03) — the email subsystem boundary — so a
// half-configured SES pair fails only when the email module loads.

// RD-COMMS-P2-C — the SNS topic(s) the SES delivery webhook (/api/webhooks/ses) accepts, as a
// comma-separated list of TopicArns (e.g. arn:aws:sns:ap-south-1:123456789012:ses-notifications).
// A valid AWS signature only proves a message came from SOME SNS topic — any AWS account can
// create one — so only these topics are trusted. Blank ⇒ the webhook fails closed (503).
export const SES_SNS_TOPIC_ARNS = optional('SES_SNS_TOPIC_ARNS')

// Svix-style signing secret for the inbound email delivery webhook.
// Optional: when blank, the webhook route fails closed (rejects all calls).
export const RESEND_WEBHOOK_SECRET = optional('RESEND_WEBHOOK_SECRET')
// RD-EMAIL-PROVIDER — Resend send-side configuration. Server-only; Resend is treated as
// unavailable when either is absent (same rule SES uses for SES_FROM_EMAIL).
export const RESEND_API_KEY    = optional('RESEND_API_KEY')
export const RESEND_FROM_EMAIL = optional('RESEND_FROM_EMAIL')
export const RESEND_FROM_NAME  = optional('RESEND_FROM_NAME')

// ─── Category B (feature) — WhatsApp (Meta Cloud API) ────────────────────────
// Foundation only (Phase G3.1): the Notification Engine can DISCOVER Meta as a
// provider. Raw reads only — the partial-config validation ("once any META_* is set,
// all core vars are required") lives in lib/whatsapp/config.ts (RD-ENV-ARCH-03), the
// WhatsApp subsystem boundary, so it fires only when WhatsApp loads. When none of
// these are set, WhatsApp is disabled. META_API_VERSION is optional (sane default).

export const META_APP_ID               = optional('META_APP_ID')
export const META_APP_SECRET           = optional('META_APP_SECRET')
export const META_ACCESS_TOKEN         = optional('META_ACCESS_TOKEN')
export const META_PHONE_NUMBER_ID      = optional('META_PHONE_NUMBER_ID')
export const META_BUSINESS_ACCOUNT_ID  = optional('META_BUSINESS_ACCOUNT_ID')
export const META_WEBHOOK_VERIFY_TOKEN = optional('META_WEBHOOK_VERIFY_TOKEN')
export const META_API_VERSION          = optional('META_API_VERSION', 'v21.0')

// ─── Category C — Optional ────────────────────────────────────────────────────

// Comma-separated Firebase UIDs for admin bootstrap. Falls back to '' — without
// it admin access still works via Firebase custom claims ({ admin: true }).
export const ADMIN_UIDS = optional('ADMIN_UIDS')

// Base URL for Open Graph / SEO meta tags on public pages.
// RD-SEO-8F.1 · SEO-12 — the ONE public base URL (lib/seo/canonicalBase): NEXT_PUBLIC_BASE_URL normalized to an origin,
// else https://registerdesk.in. Re-exported under its historical name so every existing importer is unchanged.
export { PUBLIC_BASE_URL as BASE_URL } from '@/lib/seo/canonicalBase'

// Sentry DSN for error monitoring. Optional — when unset, lib/monitoring/sentry.ts
// degrades to console.error only (never throws, never blocks business logic).
// ─── Platform Storage — Cloudflare R2 (RD-STORAGE-01) ────────────────────────
// OPTIONAL here by design, per the ownership rule at the top of this file: storage is a
// FEATURE, so a missing R2 credential must fail storage only — never boot, never an OTP
// login, never a payment. Validation lives at the subsystem boundary:
//   features/platform-storage/providers/cloudflare-r2/config.ts
// R2_PUBLIC_URL is intentionally not required: a bucket with no public domain is a valid
// (stricter) setup in which every object is private or signed.
export const R2_ACCOUNT_ID        = optional('R2_ACCOUNT_ID')
export const R2_BUCKET            = optional('R2_BUCKET')
export const R2_ACCESS_KEY_ID     = optional('R2_ACCESS_KEY_ID')
export const R2_SECRET_ACCESS_KEY = optional('R2_SECRET_ACCESS_KEY')
export const R2_PUBLIC_URL        = optional('R2_PUBLIC_URL')
// RD-STORAGE-04 — the separate PUBLIC bucket and deployment isolation. All OPTIONAL and
// server-only (never NEXT_PUBLIC_). Absent ⇒ public storage is off and R2_BUCKET is used exactly
// as before. Rules: features/platform-storage/utils/storageTopology.ts.
//   R2_PUBLIC_BUCKET      the public bucket's name; must differ from R2_BUCKET.
//   R2_PUBLIC_BUCKET_ENV  production | preview | development — REQUIRED for the public bucket to
//                         be used; must equal this deployment's VERCEL_ENV.
//   R2_BUCKET_ENV         production | preview | development — optional declaration for the
//                         PRIVATE bucket; when set it must equal VERCEL_ENV or storage is refused.
// R2_PUBLIC_URL, when the public bucket is enabled, is the PUBLIC bucket's custom domain only.
export const R2_PUBLIC_BUCKET     = optional('R2_PUBLIC_BUCKET')
export const R2_PUBLIC_BUCKET_ENV = optional('R2_PUBLIC_BUCKET_ENV')
export const R2_BUCKET_ENV        = optional('R2_BUCKET_ENV')
// Vercel's deployment environment (production | preview | development); unset locally.
export const VERCEL_ENV           = optional('VERCEL_ENV')
// P2.2B.2 — staging-only R2 write-once verification. Set ONLY in a local, temporary env file. It cannot name a bucket:
// any value other than the hard-coded staging bucket is a refusal (lib/emulatorIsolation.ts `r2StagingTestVerdict`).
export const R2_STAGING_TEST_BUCKET = optional('R2_STAGING_TEST_BUCKET')

// ─── AI pipeline (RD-AI-01) ──────────────────────────────────────────────────
// Whether a finished photo upload automatically enters the AI queue. OPTIONAL and
// FAIL-SAFE OFF: an AI inference is metered, so analysing every uploaded photo must be a
// deliberate deployment decision rather than something that switches itself on the day a
// provider is added. Read at the subsystem boundary (features/ai/services/aiQueue.ts).
// Provider credentials are NOT here — each provider validates its own at its own boundary.
export const AI_AUTO_ANALYZE_ON_UPLOAD = optional('AI_AUTO_ANALYZE_ON_UPLOAD')

export const SENTRY_DSN = optional('SENTRY_DSN')

// GA-7E S1 — out-of-band critical-alert channel (independent of SES). A generic JSON
// webhook: a Slack Incoming Webhook URL works directly (reads the `text` field); any
// generic endpoint / a PagerDuty Events proxy receives the full JSON. Optional — when
// unset, critical alerts deliver via email only (unchanged). No provider SDK, no new
// subsystem — just one more notifier alongside the existing email path.
export const OPS_ALERT_WEBHOOK_URL = optional('OPS_ALERT_WEBHOOK_URL')
// Deployment environment tag for Sentry events (Vercel sets VERCEL_ENV).
export const SENTRY_ENVIRONMENT = optional('VERCEL_ENV') || optional('NODE_ENV') || 'development'
