// GET /api/certificates/[certificateId]/file
//
// Tracked download for a generated certificate (new `certificates` collection).
// Streams the stored PDF (same-origin) after enforcing the organizer's download
// settings. Increments downloadCount + lastDownloadedAt on a served download.
//
// Access model:
//   - Revoked certificates are always blocked (410), for everyone.
//   - Organizer (valid Bearer token, owner) always downloads — bypasses the
//     attendee-facing settings below. The dashboard uses an authenticated fetch.
//   - Public / attendee (no Bearer) is gated by CertificateSettings.download:
//       enabled:false           → 403 (downloads disabled)
//       allowAttendee:false     → 403 (only the organizer may download)
//       requireVerification:true→ require ?token == the certificate's verificationToken
//   - A stored PDF that was issued with the attendee's photo is served only to someone who may see that photo
//     (lib/certificates/photoAccess.ts). Everyone else gets the same certificate without it.
//   - Absent settings default to { enabled:true, requireVerification:false,
//     allowAttendee:true } so existing behavior is preserved.
//
// Used as the email download link (with ?token) so recipients can download when
// requireVerification is on.

import { NextRequest, NextResponse } from 'next/server'
import { adminAuth }                 from '@/lib/firebase/admin'
import { getCertificate, incrementCertificateDownload, getSettings } from '@/lib/certificates/firestore'
import { defaultCertificateSettings } from '@/lib/certificates/types'
import {
  looksLikeDownloadCapability, verifyCertificateDownloadCapability,
  looksLikePhotoDownloadCapability, verifyPhotoDownloadCapability,
} from '@/lib/certificates/downloadCapability'
import { issuedWithPhoto, mayDownloadWithPhoto } from '@/lib/certificates/photoAccess'
import { photoFreeCertificate }      from '@/lib/certificates/photoFreeFile'
import { isValidCertificateId }      from '@/lib/certificates/id'
import { safeFetchBytes, validateGeneratedCertificateUrl } from '@/lib/certificates/urlGuard'
import { signCertificateArtifact, certificateArtifactExists } from '@/lib/certificates/artifact'
// M2-12 — every failure answered in ONE way: the unchanged JSON for fetch / API callers, a safe page for a browser tab
import { certificateFileError }      from '@/lib/certificates/fileErrorResponse'
import { isStorageError }            from '@/features/platform-storage'
import { captureError }              from '@/lib/monitoring/sentry'
import { timingSafeEqualStr }        from '@/lib/security/timingSafe'
import { getClientIp }               from '@/lib/rateLimit'
import { RATE_POLICY, checkPolicy }  from '@/lib/rateLimit/policies'

type Params = { params: Promise<{ certificateId: string }> }

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { certificateId } = await params

  // Throttle on the stored-PDF fetch/stream (same policy as ticket PDFs).
  //
  // RD-CERT-SCALE-01 — keyed on IP **and** the certificate, not IP alone. A whole venue
  // shares one NAT address at a live event, so an IP-only bucket refused legitimate attendees
  // downloading their own certificates. Limit and window are UNCHANGED (60/min): repeatedly
  // pulling the SAME certificate from one address is still throttled exactly as before, while
  // a thousand attendees fetching a thousand different certificates no longer collide.
  //
  // Moved below the params read because the key needs the id. Nothing above it touches
  // Firestore or storage — the throttle still precedes every read and every gate.
  const rl = checkPolicy(`${getClientIp(req)}|${certificateId}`, RATE_POLICY.pdfDownload)
  if (rl.limited) {
    return certificateFileError(req, 'rate_limited', { 'Retry-After': String(rl.retryAfter) })
  }

  if (!isValidCertificateId(certificateId)) {
    return certificateFileError(req, 'not_found')
  }

  const cert = await getCertificate(certificateId)
  // RD-CERT-ARTIFACT-01 — a certificate is downloadable if it has EITHER artifact:
  //   • `fileKey`  — the canonical R2 object written by issuance/regeneration (current)
  //   • `fileUrl`  — the legacy Firebase Storage pointer (pre-R2 records)
  // Requiring `fileUrl` alone would 404 every certificate issued after artifact
  // persistence, because that path deliberately writes `fileUrl: null`.
  //
  // M2-12 — only a MISSING RECORD is answered here. A record with no artifact is now answered after every gate below
  // ("file unavailable", still 404), so a caller who has not earned the download learns nothing extra from it.
  if (!cert) {
    return certificateFileError(req, 'not_found')
  }

  // Revoked is always blocked — for organizer and attendee alike.
  if (cert.status === 'revoked') {
    return certificateFileError(req, 'revoked')
  }

  // Is this an authenticated request from the owning organizer?
  let isOrganizer = false
  const authHeader = req.headers.get('authorization') ?? ''
  if (authHeader.startsWith('Bearer ')) {
    try {
      const uid = (await adminAuth.verifyIdToken(authHeader.slice(7))).uid
      isOrganizer = uid === cert.organizerUid
    } catch { /* ignore — treat as public */ }
  }

  // Replaced: no longer anyone's certificate. Only the organizer still opens the original file, for the record.
  if (cert.status === 'replaced' && !isOrganizer) {
    return certificateFileError(req, 'replaced')
  }

  const token = req.nextUrl.searchParams.get('token') ?? ''

  // Attendee-facing gating (organizer bypasses).
  if (!isOrganizer) {
    const download = (await getSettings(cert.eventId))?.download ?? defaultCertificateSettings().download

    if (!download.enabled) {
      return certificateFileError(req, 'downloads_disabled')
    }
    if (!download.allowAttendee) {
      return certificateFileError(req, 'downloads_restricted')
    }
    const viaPhoto = verifyPhotoDownloadCapability(cert.certificateId, cert.eventSlug, token)
    // Say so, rather than quietly hand over a certificate without the photo the attendee expects.
    if (!viaPhoto && looksLikePhotoDownloadCapability(token)) {
      return certificateFileError(req, 'photo_access_expired')
    }
    if (download.requireVerification) {
      // TWO accepted credentials, never a bypass:
      //   • the PERMANENT verificationToken — the emailed link, unchanged below
      //   • a SHORT-LIVED capability minted by the Event Day Certificate Center, which
      //     identifies people by guessable email / registration id and therefore must
      //     never be handed the permanent token
      //
      // The shapes are disjoint (capability = "<expiry>.<64 hex>", permanent = bare
      // 64 hex), so `looksLikeDownloadCapability` routes to exactly one comparison —
      // a capability can never be tried against, or substituted for, the permanent token.
      const viaCapability = looksLikeDownloadCapability(token)
        && verifyCertificateDownloadCapability(cert.certificateId, cert.eventSlug, token)

      const viaPermanent = !!cert.verificationToken && timingSafeEqualStr(token, cert.verificationToken)

      if (!viaPhoto && !viaCapability && !viaPermanent) {
        return certificateFileError(req, 'verification_required')
      }
    }
  }

  // ═══ ISSUED WITH A PHOTO, AND THE CALLER HAS NOT SHOWN IT IS THEIRS ══════════
  if (!isOrganizer && (cert.fileKey || cert.fileUrl) && issuedWithPhoto(cert) && !(await mayDownloadWithPhoto(cert, token))) {
    const file = await photoFreeCertificate(cert)
    if (!file) return certificateFileError(req, 'storage_unavailable')   // never the copy that has the photo
    void incrementCertificateDownload(certificateId).catch(() => {})
    if ('url' in file) return NextResponse.redirect(new URL(file.url), { status: 302, headers: { 'Cache-Control': 'no-store' } })
    return new NextResponse(Buffer.from(file.bytes), {
      status: 200,
      headers: {
        'Content-Type':        'application/pdf',
        'Content-Disposition': `attachment; filename="certificate-${certificateId}.pdf"`,
        'Cache-Control':       'no-store',
      },
    })
  }

  // ═══ RD-CERT-ARTIFACT-01 · THE CANONICAL ARTIFACT, BY REDIRECT ══════════════
  //
  // Placed AFTER every gate above — revocation, organizer ownership, the download
  // settings and the verification token — because a signed URL is a bearer credential.
  // It is minted only once the request has already earned the bytes.
  //
  // `fileKey` WINS over `fileUrl`, and that precedence is a correctness requirement, not
  // a preference. Regeneration writes the new artifact to `fileKey` and deliberately
  // leaves `fileUrl` in place as provenance (see recordCertificateRegeneration), so a
  // regenerated legacy certificate carries BOTH — a current R2 object and a superseded
  // Firebase render, potentially from a different template.
  //
  // For the same reason a signing failure must NOT fall back to `fileUrl`: serving the
  // superseded document would be a wrong certificate returned as success, which is worse
  // than failing. It degrades to the route's existing 502 instead — the same response
  // this endpoint already returns when the stored file cannot be read.
  if (cert.fileKey) {
    // M2-12 — invalid storage metadata (a non-string or blank key) is a broken record: the file cannot be served. It is
    // NOT a reason to fall back to `fileUrl` (the precedence rule above), and never reaches storage.
    if (typeof cert.fileKey !== 'string' || !cert.fileKey.trim()) {
      captureError(new Error('certificate fileKey is not a usable storage key'), { scope: 'certificate_artifact_sign', area: 'certificate', certificateId })
      return certificateFileError(req, 'file_missing')
    }
    try {
      // M2-12 — a signed URL is minted without touching storage, so a deleted / never-written object used to be "served"
      // as a 302 onto the provider's own XML error page (which names the object key). Ask storage first (timed).
      if (!(await certificateArtifactExists(cert.fileKey))) {
        captureError(new Error('certificate artifact missing from storage'), { scope: 'certificate_artifact_sign', area: 'certificate', certificateId })
        return certificateFileError(req, 'file_missing')
      }
      const url = await signCertificateArtifact(cert.fileKey, cert.certificateId)
      // Best-effort tracking — never block the download on a counter write.
      void incrementCertificateDownload(certificateId).catch(() => {})
      // 302, not 307: a GET with no body to preserve, and the target is a one-shot
      // credential rather than a permanent location. `Content-Disposition: attachment`
      // is folded into the signature by signCertificateArtifact, so it cannot be
      // stripped from the URL.
      return NextResponse.redirect(new URL(url), {
        status: 302,
        headers: { 'Cache-Control': 'no-store' },
      })
    } catch (err) {
      captureError(err, { scope: 'certificate_artifact_sign', area: 'certificate', certificateId })
      // An unsafe / malformed key is a broken record, not an outage. Everything else (not configured, credentials, bucket,
      // network, timeout) is storage being unavailable — the same 502 as before, never "the file is missing".
      if (isStorageError(err) && err.code === 'INVALID_INPUT') return certificateFileError(req, 'file_missing')
      return certificateFileError(req, 'storage_unavailable')
    }
  }

  // Only reachable with NO `fileKey` (that branch always returns), and the guard above
  // rejected the neither-artifact case — so `fileUrl` is necessarily set here. Re-checked
  // explicitly rather than asserted with `!`, so that if either branch above is ever
  // edited, this degrades to the existing 404 instead of fetching `null`.
  // M2-12 — this is also where a certificate with NO artifact at all now lands (after every gate): the record exists,
  // its file does not.
  if (typeof cert.fileUrl !== 'string' || !cert.fileUrl.trim()) {
    return certificateFileError(req, 'file_missing')
  }

  // Fetch the stored PDF (SSRF-guarded) and stream it same-origin.
  let bytes: Uint8Array
  try {
    bytes = await safeFetchBytes(cert.fileUrl, validateGeneratedCertificateUrl(cert.fileUrl))
  } catch (err) {
    // M2-12 — a stored URL that fails validation, or a file the store says is gone (403/404), is a missing file; any
    // other failure (network, 5xx, size) is the store being unavailable. Neither detail reaches the caller.
    const msg = err instanceof Error ? err.message : ''
    const missing = (err instanceof Error && err.name === 'SsrfBlockedError') || /^fetch_failed:(403|404|410)$/.test(msg)
    return certificateFileError(req, missing ? 'file_missing' : 'storage_unavailable')
  }

  // Best-effort tracking — never block the download on a counter write.
  void incrementCertificateDownload(certificateId).catch(() => {})

  return new NextResponse(Buffer.from(bytes), {
    status: 200,
    headers: {
      'Content-Type':        'application/pdf',
      'Content-Disposition': `inline; filename="certificate-${certificateId}.pdf"`,
      'Cache-Control':       'no-store',
    },
  })
}
