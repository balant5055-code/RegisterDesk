// Centralized rate-limit POLICIES (EA-3 S2). Server-only.
//
// This is the SINGLE place per-category request quotas live. It deliberately does
// NOT introduce a new limiter — it composes the existing in-process limiter
// (lib/rateLimit.ts). PL-A8 · P3-10: there is NO distributed limiter — Redis was removed (RD-REDIS-REMOVE); the
// financial / OTP chokepoints call lib/rateLimit/redis.ts, which is the SAME per-instance limiter under a legacy
// name. Cross-instance protection comes from Firestore (payment idempotency, per-email OTP counters). These policies cover authenticated
// low-frequency mutations and expensive public generation endpoints, where a
// per-instance counter is appropriate defense-in-depth against abuse/automation.
//
// NOT blanket: each policy is scoped to an endpoint CATEGORY with a quota matched
// to that category's cost and legitimate usage (a payment ≠ a report export ≠ an
// image upload ≠ a PDF download ≠ public registration). Routes reference a named
// policy instead of hand-rolling magic numbers, so quotas stay consistent and
// auditable in one file.

import { NextResponse } from 'next/server'
import { checkRateLimit } from '@/lib/rateLimit'

export interface RatePolicy {
  route:    string   // limiter namespace (keeps categories from sharing a bucket)
  limit:    number   // max requests per window per identifier
  windowMs: number
}

const MIN  = 60 * 1000
const HOUR = 60 * MIN

/**
 * Named policies by endpoint category. Identifiers are the organizer uid for
 * authenticated mutations, or the client IP for public/expensive generation.
 */
export const RATE_POLICY = {
  // Sensitive account mutations (per organizer uid) — abuse / accidental-repeat guard.
  accountDeletion: { route: 'account-delete',  limit: 3,  windowMs: HOUR },  // irreversible
  // RD-TEAM-IMPL-01 — this bounded team invitations, which sent mail. That flow is
  // gone; the budget now bounds STAFF CREATION, which sends nothing but mints a
  // credential and an Auth user. The key is left unchanged so an in-flight window
  // is not reset by a rename, and the limit still suits the shape: issuing gate
  // credentials is deliberate work, never a burst.
  teamInvite:      { route: 'team-invite',      limit: 20, windowMs: HOUR },  // mints workspace access
  brandingUpdate:  { route: 'branding-update',  limit: 30, windowMs: HOUR },
  apiKeyCreate:    { route: 'api-key-create',   limit: 10, windowMs: HOUR },  // creates a credential

  // Expensive on-the-fly PDF generation (per client IP) — CPU-exhaustion guard.
  pdfDownload:     { route: 'pdf-download',      limit: 60, windowMs: MIN },

  // Unauthenticated public application forms (per client IP) — spam / write- and
  // email-amplification guard. Tolerant of shared-NAT applicants (10/hour).
  publicApplication: { route: 'public-application', limit: 10, windowMs: HOUR },

  // Public certificate lookup (per client IP) — ENUMERATION guard. The Event Day
  // Certificate Center accepts a registration id or an email, both guessable, so the
  // limit is tight enough to make bulk guessing useless while still covering a family
  // checking several spellings at a kiosk. Paired with a uniform no-result response:
  // rate limiting alone cannot stop enumeration if the answers differ.
  certificateLookup: { route: 'certificate-lookup', limit: 15, windowMs: MIN },

  // ─── Certificate photo (RD-CERT-PHOTO-03) ──────────────────────────────────
  // All three are keyed by client IP AND certificate: a whole venue shares one address. The limits that hold for one
  // certificate whatever the address are in lib/certificates/photoAccess.ts.
  // Opening a photo session. The grant is what turns a guessable public
  // identifier into a short-lived WRITE credential, so it is the tighter of the two.
  certificatePhotoVerify: { route: 'certificate-photo-verify', limit: 20, windowMs: HOUR },
  // Grant-authorized photo write. The grant already bounds a client to ONE
  // certificate for its lifetime; this only stops a granted client from hammering storage.
  certificatePhotoWrite:  { route: 'certificate-photo-write',  limit: 30, windowMs: HOUR },
  // Showing the stored photo. Its own budget, so looking never uses up the changes.
  certificatePhotoRead:   { route: 'certificate-photo-read',   limit: 120, windowMs: HOUR },

  // ─── Public ticket lookup (RD-TICKET-PUB-01) ───────────────────────────────
  // "Download your ticket", per client IP. Tighter than certificateLookup because a hit
  // mints a ticket DOWNLOAD capability, and because this endpoint requires TWO matching
  // identifiers rather than one — a legitimate attendee needs a couple of attempts, never
  // a dozen. Paired with a uniform no-result response; rate limiting alone cannot stop
  // enumeration if the answers differ.
  ticketLookup:    { route: 'ticket-lookup',    limit: 10, windowMs: MIN },

  // ─── Search & notification surfaces (RD-SRCH-NTF WP1) ──────────────────────
  // Keyed by the VERIFIED uid (never the IP), and applied only after authentication, so an
  // unauthenticated flood never spends a real user's budget. Per-instance like every policy
  // here: they bound runaway clients and read cost, they are not an authorization boundary.
  // Admin search — the ⌘K palette sends 3 requests per query; list-page search boxes share it.
  adminSearch:                  { route: 'admin-search',             limit: 180, windowMs: MIN },
  // Organizer search, keyed `${workspaceUid}:${callerUid}` — one operator cannot exhaust a workspace.
  organizerSearch:              { route: 'organizer-search',         limit: 120, windowMs: MIN },
  // Check-in TICKET-CODE lookups (every gate QR scan and typed ticket code), same key. A separate,
  // higher bucket so a busy gate — or several gate phones signed in as one staff member — is never
  // refused mid-entry, and never spends the free-text search budget. A ticket lookup is ONE exact
  // read, and codes are RD- + 8 random chars (29^8 ≈ 5×10^11), so even 600/min cannot enumerate them.
  checkinTicketLookup:          { route: 'checkin-ticket-lookup',    limit: 600, windowMs: MIN },
  // Notification feed GET (admin + organizer): polling, focus refetch and snapshot-triggered bursts.
  notificationFeed:             { route: 'notification-feed',        limit: 120, windowMs: MIN },
  // Super Admin mark-read POST (single-item clicks and "Mark all read").
  adminNotificationMarkRead:    { route: 'admin-notification-read',  limit: 60,  windowMs: MIN },
  // Organizer read-all — one click can make up to 10 continuation calls.
  organizerNotificationReadAll: { route: 'org-notification-readall', limit: 30,  windowMs: MIN },

  // ─── Certificate delivery (CERT-P4) ───────────────────────────────────────
  // Keyed `${workspaceUid}:${callerUid}`. A review reads every chosen certificate; a start sends real messages.
  certificateDeliveryReview:    { route: 'cert-delivery-review',     limit: 40,  windowMs: MIN },
  certificateDeliveryStart:     { route: 'cert-delivery-start',      limit: 60,  windowMs: HOUR },
  certificateSingleSend:        { route: 'cert-single-send',         limit: 60,  windowMs: HOUR },
  certificateRecipientSearch:   { route: 'cert-recipient-search',    limit: 90,  windowMs: MIN },
} as const satisfies Record<string, RatePolicy>

export interface PolicyCheck {
  limited:    boolean
  retryAfter: number   // seconds — for the Retry-After header
}

/**
 * Applies a centralized policy to an identifier (organizer uid or client IP).
 * Reuses the in-process fixed-window limiter; returns whether to block plus a
 * Retry-After value. Routes build their own 429 in their existing response shape
 * (kept backward-compatible), e.g.:
 *
 *   const rl = checkPolicy(uid, RATE_POLICY.accountDeletion)
 *   if (rl.limited) return NextResponse.json(
 *     { error: 'Too many requests. Please try again later.' },
 *     { status: 429, headers: { 'Retry-After': String(rl.retryAfter) } })
 */
export function checkPolicy(identifier: string, policy: RatePolicy): PolicyCheck {
  const r = checkRateLimit(identifier, policy.route, policy.limit, policy.windowMs)
  return { limited: r.limited, retryAfter: Math.max(1, Math.ceil((r.resetAt - Date.now()) / 1000)) }
}

/** The one sentence every RD-SRCH-NTF throttle answers with (clients may show it verbatim). */
export const RATE_LIMITED_MESSAGE = 'Too many requests. Please wait a moment and try again.'

/**
 * RD-SRCH-NTF WP1 — applies `policy` to an authenticated identity and returns the 429 to send
 * (`{ error, code: 'RATE_LIMITED' }` + Retry-After, merged with the route's own headers), or null
 * when the request may proceed. The body keeps the `{ error }` shape every caller already reads.
 */
export function rateLimitedResponse(identifier: string, policy: RatePolicy, headers: Record<string, string> = {}): NextResponse<{ error: string; code: 'RATE_LIMITED' }> | null {
  const rl = checkPolicy(identifier, policy)
  if (!rl.limited) return null
  return NextResponse.json(
    { error: RATE_LIMITED_MESSAGE, code: 'RATE_LIMITED' },
    { status: 429, headers: { ...headers, 'Retry-After': String(rl.retryAfter) } },
  )
}
