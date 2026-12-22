// POST /api/events/[slug]/certificates/lookup
//
// PUBLIC endpoint behind the event-day QR poster. An attendee identifies themselves with
// EXACTLY ONE of an email, a mobile number, a registration id or a bib number, and receives
// the certificates for THAT EVENT only.
//
// Mobile and bib are TWO-HOP: neither is stored on the certificate record, so the
// registration is resolved first and the certificates are then fetched by id.
//
// ═══ EVENT SCOPING ═══════════════════════════════════════════════════════════
// The slug comes from the URL and is applied to every query as an equality filter. A
// family email used at three different events returns only the certificates belonging to
// the event whose QR was scanned. There is no code path that queries certificates without
// the eventSlug filter.
//
// ═══ WHAT IS RETURNED ════════════════════════════════════════════════════════
// A deliberately tiny projection: participant name, certificate id, event name, status,
// and a freshly minted short-lived download capability. The stored `verificationToken` —
// a PERMANENT credential — is never returned, because the identifiers accepted here are
// guessable and would otherwise trade a guess for indefinite access. Email, phone,
// organizerUid, registrationId, payment fields and the raw document never leave the server.
//
// ═══ ENUMERATION ═════════════════════════════════════════════════════════════
// Every miss returns the SAME empty payload. "No certificate for this email", "that email
// belongs to another event", "the certificate exists but is revoked" and "no such
// registration id" are indistinguishable to the caller. Rate limiting bounds the guess
// rate; the uniform response is what makes the guesses worthless.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { COLLECTIONS }               from '@/lib/certificates/constants'
import { signCertificateDownloadCapability } from '@/lib/certificates/downloadCapability'
import { getClientIp }               from '@/lib/rateLimit'
import { RATE_POLICY, checkPolicy, type RatePolicy } from '@/lib/rateLimit/policies'

/** RD-CERT-SEC-02 — lookups per client IP across ALL identifiers (see the check below). */
const LOOKUP_PER_IP: RatePolicy = { route: 'certificate-lookup-ip', limit: 120, windowMs: 10 * 60 * 1000 }
import { normalizePhoneNumber }     from '@/lib/communication/phone'
import type { Certificate }          from '@/lib/certificates/types'
import { isRegisterDeskTicketId }   from '@/lib/registrations/ticketCode'

export const dynamic = 'force-dynamic'

/** Cap on returned rows. A family is a handful; anything larger is not a real lookup. */
const MAX_RESULTS = 25

/** Firestore caps an `in` filter at 10 values, which also bounds the first hop of the
 *  two-hop modes. A family is a handful; anything larger is not a real lookup. */
const IN_CHUNK = 10

type Params = { params: Promise<{ slug: string }> }

/**
 * Registration ids for a mobile number, within this event.
 *
 * `attendee.phone` is stored AS TYPED (trimmed), not in a canonical form — the same person
 * may be "+91 99168 03664", "9916803664" or "919916803664" depending on the form they
 * filled. Rather than migrate live data, the small set of plausible spellings is queried in
 * ONE indexed `in` filter, so this stays a single read regardless of how many variants exist.
 */
async function registrationIdsByPhone(slug: string, raw: string): Promise<string[]> {
  const e164 = normalizePhoneNumber(raw)          // digits only, with country code
  if (!e164) return []
  const national = e164.length > 10 ? e164.slice(-10) : e164

  const variants = [...new Set([raw.trim(), e164, `+${e164}`, national, `+91${national}`, `91${national}`])]
    .filter(v => v.length > 0)
    .slice(0, IN_CHUNK)

  const snap = await adminDb.collection('registrations')
    .where('eventSlug', '==', slug)
    .where('attendee.phone', 'in', variants)
    .limit(IN_CHUNK)
    .get()
  return snap.docs.map(d => d.id)
}

/**
 * Registration ids for a TICKET CODE, within this event.
 *
 * `ticketCode` ("RD-XXXXXXXX") is the code printed on the ticket and encoded in the check-in
 * QR. It is a DIFFERENT identifier from the registration id — the registration id is the
 * Firestore document id, a uuid — so it gets its own mode rather than being accepted by the
 * registration-id field, which would silently return nothing.
 *
 * Resolved through `registrations` rather than the certificate's `data` snapshot: the
 * registration is the authoritative record and always carries the code, while the snapshot
 * only carries whatever placeholders existed when that certificate was issued.
 *
 * Upper-cased because the codes are minted upper-case and an attendee reading one off a
 * ticket will often type it in lower case.
 */
async function registrationIdsByTicketCode(slug: string, raw: string): Promise<string[]> {
  const code = raw.toUpperCase()
  const snap = await adminDb.collection('registrations')
    .where('eventSlug', '==', slug)
    .where('ticketCode', '==', code)
    .limit(IN_CHUNK)
    .get()
  return snap.docs.map(d => d.id)
}

/** Registration ids for a bib number, within this event. Exact match — bibs are stored as
 *  assigned (e.g. "0042"), and normalising here would guess at the organizer's scheme. */
async function registrationIdsByBib(slug: string, bib: string): Promise<string[]> {
  const snap = await adminDb.collection('registrations')
    .where('eventSlug', '==', slug)
    .where('bibNumber', '==', bib)
    .limit(IN_CHUNK)
    .get()
  return snap.docs.map(d => d.id)
}

export interface CertificateLookupResult {
  participantName:    string
  certificateId:      string
  eventName:          string
  status:             string
  /** Short-lived, certificate-scoped. NOT the permanent verificationToken. */
  downloadCapability: string
}

export interface CertificateLookupResponse {
  results: CertificateLookupResult[]
}

/** The one shape every miss returns — see the enumeration note above. */
const EMPTY: CertificateLookupResponse = { results: [] }

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { slug } = await params
  if (!slug) return NextResponse.json(EMPTY)

  let body: { email?: unknown; registrationId?: unknown; mobile?: unknown; bibNumber?: unknown; ticketCode?: unknown }
  try { body = await req.json() as typeof body }
  catch { return NextResponse.json({ error: 'Invalid request.' }, { status: 400 }) }

  const email          = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  let   registrationId = typeof body.registrationId === 'string' ? body.registrationId.trim() : ''
  const mobile         = typeof body.mobile === 'string' ? body.mobile.trim() : ''
  const bibNumber      = typeof body.bibNumber === 'string' ? body.bibNumber.trim() : ''
  let   ticketCode     = typeof body.ticketCode === 'string' ? body.ticketCode.trim() : ''
  // RD-CERT-WA-V4 — the certificate WhatsApp shows the attendee's TICKET ID ("RD-XXXXXXXX") under the Meta-approved label
  // "Registration ID", so an attendee may paste it into the Registration ID box. A value of that shape is the ticket code
  // (a registration's document id is a uuid and never looks like one): it is looked up — and throttled — as one.
  if (registrationId && !ticketCode && isRegisterDeskTicketId(registrationId.toUpperCase())) { ticketCode = registrationId; registrationId = '' }

  // Exactly one mode. Accepting several would mean an implicit OR whose result set is harder
  // to reason about than the sum of its parts — and easy to get subtly wrong.
  const supplied = [email, registrationId, mobile, bibNumber, ticketCode].filter(Boolean)
  if (supplied.length !== 1) {
    return NextResponse.json(
      { error: 'Enter exactly one of: email, mobile number, ticket code, registration ID or bib number.' },
      { status: 400 },
    )
  }
  // ═══ RD-CERT-SCALE-01 · THROTTLE PER IP **AND** IDENTIFIER ══════════════════
  //
  // WHY THE KEY CHANGED. This limiter is process-local and was keyed on client IP alone. At a
  // live event a whole venue shares one NAT address, so ~the 16th attendee to look up their
  // own certificate in a minute was refused — a legitimate attendee denied their certificate
  // by a control aimed at someone else. Per-instance fanout made it sporadic rather than
  // absent, which is worse: it reads as flakiness, not as a limit.
  //
  // WHY IT IS STILL AN ENUMERATION GUARD. The limit and window are UNCHANGED (15/min). What
  // changed is the bucket: guessing requires many DIFFERENT identifiers, and each distinct
  // identifier from one IP still gets only 15 attempts per minute. A thousand attendees each
  // asking about themselves are a thousand independent buckets; one attacker walking a
  // thousand guesses is throttled on every one of them. Removing or widening the limit would
  // have traded the guard away — re-keying does not.
  //
  // WHY IT MOVED BELOW THE PARSE. The key needs the identifier, so the body must be read
  // first. Everything before this point is bounded and side-effect free — a JSON parse, a
  // type check and a length check — and NO Firestore read happens above it. The throttle
  // still precedes every query, which is what it exists to protect.
  //
  // The value is normalized exactly as the query below normalizes it, so "A@B.com" and
  // "a@b.com" share a bucket and cannot be used to double the allowance. The mode prefix
  // keeps a bib and a ticket code that happen to read alike in separate buckets.
  const lookupKey =
      email          ? `e:${email}`
    : registrationId ? `r:${registrationId}`
    : mobile         ? `m:${normalizePhoneNumber(mobile) || mobile}`
    : bibNumber      ? `b:${bibNumber}`
    :                  `t:${ticketCode}`

  // RD-CERT-SEC-02 — a SECOND, per-IP cap on top of the per-identifier one. The bucket above is
  // keyed per identifier (so a venue sharing one NAT address is not starved), which also gave
  // every newly GUESSED bib / mobile a fresh allowance: enumeration was unbounded. This cap is
  // sized for a shared venue address (well above what real attendees need) and bounds guessing.
  const ip = getClientIp(req)
  const ipRl = checkPolicy(ip, LOOKUP_PER_IP)
  const rl = ipRl.limited ? ipRl : checkPolicy(`${ip}|${lookupKey}`, RATE_POLICY.certificateLookup)
  if (rl.limited) {
    return NextResponse.json(
      { error: 'Too many lookups. Please wait a moment and try again.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfter) } },
    )
  }

  // Cheap shape check only. An invalid-looking value falls through to the uniform empty
  // response rather than a distinct error, so probing cannot use validation as an oracle.
  if (email && (!email.includes('@') || email.length > 254)) return NextResponse.json(EMPTY)
  if (registrationId && registrationId.length > 128)         return NextResponse.json(EMPTY)
  if (mobile && mobile.length > 32)                          return NextResponse.json(EMPTY)
  if (bibNumber && bibNumber.length > 64)                    return NextResponse.json(EMPTY)
  if (ticketCode && ticketCode.length > 64)                  return NextResponse.json(EMPTY)

  // Indexed, event-scoped equality queries — never a scan.
  //   certificates:  eventSlug + attendeeEmail
  //   certificates:  eventSlug + registrationId
  //   registrations: eventSlug + attendee.phone      (mobile — two hops, see below)
  //   registrations: eventSlug + bibNumber           (bib    — two hops, see below)
  let snap: FirebaseFirestore.QuerySnapshot
  try {
    const base = adminDb.collection(COLLECTIONS.CERTIFICATES).where('eventSlug', '==', slug)

    if (mobile || bibNumber || ticketCode) {
      // ── TWO-HOP MODES ──────────────────────────────────────────────────────
      // Neither a phone number nor a bib is stored on the certificate record, so the
      // registration is resolved first and the certificates are fetched by id.
      //
      // BOUNDED BY CONSTRUCTION: the first hop is capped at IN_CHUNK and the second is a
      // single `in` query over those ids — never one query per registration, so a family of
      // three costs exactly two reads, the same as a family of ten.
      const regIds = mobile
        ? await registrationIdsByPhone(slug, mobile)
        : ticketCode
          ? await registrationIdsByTicketCode(slug, ticketCode)
          : await registrationIdsByBib(slug, bibNumber)

      if (regIds.length === 0) return NextResponse.json(EMPTY)
      snap = await base.where('registrationId', 'in', regIds).limit(MAX_RESULTS).get()
    } else {
      snap = await (email
        ? base.where('attendeeEmail', '==', email)
        : base.where('registrationId', '==', registrationId)
      ).limit(MAX_RESULTS).get()
    }
  } catch (err) {
    // Never surface a Firestore error; a missing index must not become an oracle either.
    console.error('[certificate-lookup] query_failed', {
      slug, mode: email ? 'email' : registrationId ? 'registrationId' : mobile ? 'mobile' : ticketCode ? 'ticketCode' : 'bib',
      name: err instanceof Error ? err.name : 'unknown',
    })
    return NextResponse.json({ error: 'Lookup is temporarily unavailable.' }, { status: 503 })
  }

  const results: CertificateLookupResult[] = []
  for (const doc of snap.docs) {
    const c = doc.data() as Certificate
    // Revoked certificates are omitted entirely — and omitted the same way a non-existent
    // one is, so the response cannot confirm that a revoked certificate ever existed.
    if (c.status === 'revoked' || c.revokedAt) continue
    if (c.status === 'replaced') continue   // the certificate that took its place is the one to find
    if (!c.certificateId) continue

    results.push({
      participantName:    c.attendeeName ?? '',
      certificateId:      c.certificateId,
      eventName:          c.eventName ?? '',
      status:             c.status ?? 'issued',
      downloadCapability: signCertificateDownloadCapability(c.certificateId, slug),
    })
  }

  // Stable order so a family sees the same sequence on every search.
  results.sort((a, b) => a.participantName.localeCompare(b.participantName))

  return NextResponse.json({ results } satisfies CertificateLookupResponse, {
    headers: { 'Cache-Control': 'no-store' },
  })
}
