// POST /api/events/{slug}/certificates/photo/session
//
// Opens the photo part of ONE certificate on the public Certificate Center. Two answers:
//
//   • after a lookup alone — whether the design has a photo area, and nothing else. No grant is created. A lookup needs a
//     single guessable value (an email, a mobile, a bib from the results page), so it proves nothing about who is asking.
//   • with this ticket's code, or the owner's existing sign-in — a 20-minute grant to view, add, replace or remove the
//     photo, and a separate 20-minute token that downloads the PDF containing it.
//
// No account and no emailed code is needed. Rules, proofs and the accepted limit: lib/certificates/photoAccess.ts.

import { NextRequest, NextResponse } from 'next/server'
import { getCertificate, getTemplateById, getActiveTemplate } from '@/lib/certificates/firestore'
import { isValidCertificateId }      from '@/lib/certificates/id'
import { layoutHasAttendeePhoto }    from '@/lib/certificates/attendeePhotoLayout'
import { createCertificatePhotoGrant, GRANT_TTL_MS } from '@/lib/certificates/photoGrant'
import { verifyCertificateDownloadCapability, signPhotoDownloadCapability } from '@/lib/certificates/downloadCapability'
import { attendeeOwnsCertificate, consumeTicketCodeAttempt, layoutRevealsTicket, ticketCodeMatches } from '@/lib/certificates/photoAccess'
import type { PhotoProof }           from '@/lib/certificates/photoGrant'
import { getClientIp }               from '@/lib/rateLimit'
import { RATE_POLICY, checkPolicy }  from '@/lib/rateLimit/policies'

export const dynamic = 'force-dynamic'

type Params = { params: Promise<{ slug: string }> }

/** Unknown, wrong-event and revoked certificates are indistinguishable — no enumeration. */
const INVALID = () =>
  NextResponse.json({ error: 'That certificate is not available.' }, { status: 400 })

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { slug } = await params
  let body: { certificateId?: unknown; capability?: unknown; ticketCode?: unknown }
  try { body = await req.json() as typeof body }
  catch { return NextResponse.json({ error: 'Invalid request.' }, { status: 400 }) }

  const certificateId = typeof body.certificateId === 'string' ? body.certificateId.trim() : ''
  if (!isValidCertificateId(certificateId)) return INVALID()

  // Keyed by the certificate as well: a whole venue shares one address.
  const rl = checkPolicy(`${getClientIp(req)}|${certificateId}`, RATE_POLICY.certificatePhotoVerify)
  if (rl.limited) {
    return NextResponse.json(
      { error: 'Too many attempts. Please wait a moment and try again.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfter) } },
    )
  }

  // RD-SEC-01 · proof of a completed lookup. The certificate id alone is printed on the PDF, in
  // its verify URL and QR, so even the first answer needs this certificate's download capability.
  const capability = typeof body.capability === 'string' ? body.capability : ''
  if (!capability || !verifyCertificateDownloadCapability(certificateId, slug, capability)) return INVALID()

  const cert = await getCertificate(certificateId)
  if (!cert || cert.eventSlug !== slug) return INVALID()
  if (cert.status === 'revoked' || cert.revokedAt) return INVALID()

  // Server-derived or nothing. THE anchor of the whole design: a family sharing one mobile
  // and one email is separated here, and only here, by which certificate was selected.
  const registrationId = typeof cert.registrationId === 'string' ? cert.registrationId.trim() : ''
  if (!registrationId) return INVALID()

  // ═══ CAN THIS CERTIFICATE ACTUALLY PRINT A PHOTO? ═══════════════════════════
  //
  // Template precedence is deliberately the SAME as renderCertificateOnDemand's — pin to the
  // certificate's own templateId, fall back to the event's active template — so the answer
  // the Center is given describes the template the download will actually render against.
  // The detection itself is the ONE shared predicate; this route does not restate it.
  //
  // A failure reports `false` rather than throwing: hiding the upload is recoverable, while
  // offering one whose bytes could never appear on the PDF is the exact silent no-op this
  // field exists to prevent. The ticket code is refused then too: whether the design gives it away is unknown.
  let photoSupported = false
  let ticketCodeAllowed = false
  try {
    const template = cert.templateId
      ? (await getTemplateById(cert.templateId)) ?? await getActiveTemplate(cert.eventId, cert.organizerUid)
      : await getActiveTemplate(cert.eventId, cert.organizerUid)
    photoSupported = layoutHasAttendeePhoto(template?.layout)
    ticketCodeAllowed = photoSupported && !layoutRevealsTicket(template?.layout)
  } catch { /* both stay false — see above */ }

  const answer = (extra: Record<string, unknown>, status = 200) => NextResponse.json(
    { verified: false, photoSupported, ticketCodeAllowed, ...extra },
    { status, headers: { 'Cache-Control': 'no-store' } },
  )

  // ═══ IS IT THEIRS? ══════════════════════════════════════════════════════════
  const ticketCode = typeof body.ticketCode === 'string' ? body.ticketCode.trim() : ''
  let proof: PhotoProof | null = null
  if (photoSupported && await attendeeOwnsCertificate(cert).catch(() => 'signed_out') === 'owner') proof = 'owner_session'
  else if (ticketCode) {
    // One answer for every refusal: it must not say whose code it was, or that the design is the reason.
    const refused = () => answer({ error: 'That ticket code does not match this certificate.' }, 403)
    if (!ticketCodeAllowed) return refused()
    if (!(await consumeTicketCodeAttempt({ ...cert, certificateId })).allowed) {
      return answer({ error: 'Too many attempts for this certificate. Please try again in an hour.' }, 429)
    }
    if (!(await ticketCodeMatches({ ...cert, certificateId }, ticketCode))) return refused()
    proof = 'ticket_code'
  }
  if (!proof) return answer({})

  return answer({
    verified: true,
    grant: await createCertificatePhotoGrant({ certificateId, registrationId, eventSlug: slug, proof }),
    photoCapability: signPhotoDownloadCapability(certificateId, slug),
    expiresInMs: GRANT_TTL_MS,
  })
}
