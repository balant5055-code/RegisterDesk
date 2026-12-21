// GET/POST/DELETE /api/events/{slug}/certificates/photo?certificateId=…
//
// RD-CERT-PHOTO-03 — the PUBLIC Certificate Center's photo.
//
// ─── Who may call it ─────────────────────────────────────────────────────────
// Every verb needs a photo grant for THIS certificate, and the grant must rest on a proof of ownership
// (lib/certificates/photoAccess.ts): the ticket code was checked when it was minted, or the caller is signed in right now
// as the registration's owner. A public lookup, its download capability, and a grant minted before proofs existed
// open nothing here — not even viewing the photo.
//
// ─── Why this does not touch the registration ────────────────────────────────
// The photo belongs to the certificate. The attendee portal (/api/attendee/photo) owns
// `registration.attendeePhotoKey`; the two are deliberately separate and must not be merged.
//
// ─── What the browser may and may not decide ─────────────────────────────────
// It supplies the certificateId (checked against the grant) and the image bytes. It does
// NOT supply registrationId, photoKey, storage path or event scope: registrationId comes
// from the grant, which took it from the certificate record, and the key is built by
// StorageService from server-side values only.

import { NextRequest, NextResponse } from 'next/server'
import { uploadsRefusal } from '@/lib/uploads/uploadControlServer'
import { storage, buildObjectKey, generateObjectId } from '@/features/platform-storage'
import {
  verifyCertificatePhotoGrant, setCertificatePhotoGrantKey, clearCertificatePhotoGrantKey,
} from '@/lib/certificates/photoGrant'
import { isValidCertificateId }        from '@/lib/certificates/id'
import { getCertificate }              from '@/lib/certificates/firestore'
import { attendeeOwnsCertificate, consumePhotoChange } from '@/lib/certificates/photoAccess'
import { changeCertificatePhoto }      from '@/lib/certificates/photoChange'
import { cleanCertificatePhoto }       from '@/lib/certificates/photoImage'
import type { PhotoProof }             from '@/lib/certificates/photoGrant'
import { sniffImageMime, ATTENDEE_PHOTO_MAX_BYTES } from '@/lib/registrations/attendeePhoto'
import { getClientIp }              from '@/lib/rateLimit'
import { RATE_POLICY, checkPolicy } from '@/lib/rateLimit/policies'

export const dynamic     = 'force-dynamic'
export const maxDuration = 30

type Params = { params: Promise<{ slug: string }> }

const STATUS: Record<string, number> = {
  unauthorized: 401, verification_required: 401, forbidden: 403, not_found: 404,
  too_large: 413, unsupported_type: 415, invalid_image: 415, empty: 400, too_many_changes: 429,
}
function fail(error: string): NextResponse {
  return NextResponse.json({ error }, { status: STATUS[error] ?? 400 })
}

type RouteContext =
  | { error: NextResponse }
  | {
      error?:         undefined
      token:          string
      proof:          PhotoProof
      certificateId:  string
      eventSlug:      string
      /** The grant's TEMPORARY photo, when a grant is in play. */
      grantPhotoKey?: string
      /** The PERSISTED photo, read from the certificate record. Never from the request. */
      photoKey?:      string
    }

/**
 * Resolves the grant for every verb below.
 *
 * `slug` comes from the URL and `certificateId` from the query, and BOTH are re-checked
 * against the stored grant — so a grant for one certificate cannot be replayed against
 * another, nor the same certificate reached through a different event's URL.
 */
async function context(req: NextRequest, slug: string, opts: { write: boolean }): Promise<RouteContext> {
  const certificateId = req.nextUrl.searchParams.get('certificateId') ?? ''
  if (!isValidCertificateId(certificateId)) return { error: fail('unauthorized') }

  const rl = checkPolicy(`${getClientIp(req)}|${certificateId}`, opts.write ? RATE_POLICY.certificatePhotoWrite : RATE_POLICY.certificatePhotoRead)
  if (rl.limited) {
    return { error: NextResponse.json(
      { error: 'Too many requests. Please try again shortly.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfter) } },
    ) }
  }

  const token = req.headers.get('x-certificate-grant') ?? ''
  const grant = token ? await verifyCertificatePhotoGrant(token, certificateId, slug) : null
  if (!grant) return { error: fail('unauthorized') }

  // The certificate is the ownership boundary — loaded server-side, every time.
  const cert = await getCertificate(certificateId)
  if (!cert || cert.eventSlug !== slug) return { error: fail('unauthorized') }
  if (cert.status === 'revoked' || cert.status === 'replaced' || cert.revokedAt) return { error: fail('forbidden') }

  if (grant.registrationId !== cert.registrationId) return { error: fail('forbidden') }

  // The ticket code was checked when the grant was minted. A grant from a sign-in is worth nothing without that sign-in:
  // it is re-checked on every call, so signing out, or a shared browser, ends the access at once.
  if (grant.proof !== 'ticket_code') {
    const who = await attendeeOwnsCertificate(cert)
    if (who !== 'owner') return { error: fail(who === 'signed_out' ? 'verification_required' : 'forbidden') }
  }

  return {
    token,
    proof: grant.proof ?? 'owner_session',
    certificateId,
    eventSlug: slug,
    ...(grant.photoKey ? { grantPhotoKey: grant.photoKey } : {}),
    ...(cert.attendeePhotoKey ? { photoKey: cert.attendeePhotoKey } : {}),
  }
}

/** The PERSISTED certificate photo, as a short-lived signed URL. */
export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { slug } = await params
  const ctx = await context(req, slug, { write: false })
  if (ctx.error) return ctx.error

  // The key comes from the certificate record resolved above — never from the request.
  if (!ctx.photoKey) return NextResponse.json({ hasPhoto: false, url: null })

  try {
    const url = await storage.generateSignedUrl({ path: ctx.photoKey, expiresIn: 300 })
    return NextResponse.json({ hasPhoto: true, url }, { headers: { 'Cache-Control': 'no-store' } })
  } catch {
    // Reference present, object unreadable — report "no photo" rather than 500ing, exactly
    // as the portal route and certificate rendering both degrade.
    return NextResponse.json({ hasPhoto: false, url: null })
  }
}

/**
 * Upload / replace, then FINALIZE.
 *
 * Ordering is the whole safety story: copy → commit Firestore → only then delete anything.
 * A failure after the copy rolls the new object back and leaves the previous photo and its
 * reference exactly as they were, so Firestore can never point at an object that is gone.
 */
export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { slug } = await params
  const ctx = await context(req, slug, { write: true })
  if (ctx.error) return ctx.error
  // RD-B5 Task 7 — the platform File Uploads switch, read fresh (fails closed). Viewing the existing photo is unaffected.
  const uploadsOff = await uploadsRefusal()
  if (uploadsOff) return uploadsOff

  const declared = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (Number(req.headers.get('content-length') ?? '0') > ATTENDEE_PHOTO_MAX_BYTES) return fail('too_large')

  const received = new Uint8Array(await req.arrayBuffer())
  if (received.byteLength === 0) return fail('empty')
  if (received.byteLength > ATTENDEE_PHOTO_MAX_BYTES) return fail('too_large')

  // The bytes must BE what the request says they are — same check the portal path applies — and then a whole, reasonably
  // sized picture. What is stored is the cleaned copy: no location data, no hidden content.
  const sniffed = sniffImageMime(received)
  if (!sniffed || sniffed !== declared) return fail('unsupported_type')
  const bytes = cleanCertificatePhoto(received, sniffed)
  if (!bytes) return fail('invalid_image')

  if (!(await consumePhotoChange(ctx)).allowed) return fail('too_many_changes')

  // 1. Land it in the temporary namespace first, so a rejected or abandoned upload never
  //    occupies the persistent one.
  const tmp = await storage.upload({
    type: 'event-certificate-photo-tmp',
    eventSlug: slug, scopeId: ctx.certificateId,
    body: bytes, mimeType: sniffed, uploadedBy: `certificate:${ctx.certificateId}`,
  })
  const tmpKey = tmp.metadata.path
  await setCertificatePhotoGrantKey(ctx.token, ctx.certificateId, slug, tmpKey).catch(() => null)

  // 2. Copy into the PERSISTENT, certificate-scoped location.
  const permKey = buildObjectKey({
    type: 'event-certificate-photo', eventSlug: slug,
    scopeId: ctx.certificateId, objectId: generateObjectId(sniffed),
  })
  try {
    await storage.copy(tmpKey, permKey)
  } catch {
    await storage.delete(tmpKey).catch(() => {})
    return fail('upload_failed')
  }

  // 3. Commit the reference. Until this succeeds nothing is deleted.
  try {
    await changeCertificatePhoto({ certificateId: ctx.certificateId, eventSlug: slug, photoKey: permKey, via: ctx.proof })
  } catch {
    // The old photo and its reference are untouched. Roll the new object back — unless the commit did land and only its
    // answer was lost, or that cannot be told: an unused object is harmless, a missing one is not.
    const now = await getCertificate(ctx.certificateId).catch(() => null)
    if (now && now.attendeePhotoKey !== permKey) await storage.delete(permKey).catch(() => {})
    await storage.delete(tmpKey).catch(() => {})
    return fail('upload_failed')
  }

  // 4. Committed. The photo it replaced is kept for a while (photoChange.ts); only the temporary copy goes now.
  await storage.delete(tmpKey).catch(() => {})
  await clearCertificatePhotoGrantKey(ctx.token, ctx.certificateId, slug).catch(() => null)

  return NextResponse.json({ success: true, hasPhoto: true })
}

/** Remove. Idempotent — removing a photo that is already gone succeeds. */
export async function DELETE(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { slug } = await params
  const ctx = await context(req, slug, { write: true })
  if (ctx.error) return ctx.error

  // Server-side key only — the browser never names what gets removed.
  if (ctx.photoKey) {
    if (!(await consumePhotoChange(ctx)).allowed) return fail('too_many_changes')
    await changeCertificatePhoto({ certificateId: ctx.certificateId, eventSlug: slug, photoKey: null, via: ctx.proof })
  }
  if (ctx.grantPhotoKey) {
    await storage.delete(ctx.grantPhotoKey).catch(() => {})
  }
  await clearCertificatePhotoGrantKey(ctx.token, ctx.certificateId, slug).catch(() => null)

  return NextResponse.json({ success: true, hasPhoto: false })
}
