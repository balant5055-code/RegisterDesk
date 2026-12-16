// The certificate WITHOUT the attendee's photo, for a caller who has not proved it is theirs. Server-only.
//
// Only needed when the stored PDF already contains a photo (the attendee had one in their portal when it was issued).
// Rendered once, stored beside the personalized renders, and reused. The issued artifact is never touched.

import { createHash } from 'node:crypto'
import { storage, buildObjectKey } from '@/features/platform-storage'
import { captureError } from '@/lib/monitoring/sentry'
import { certificateArtifactExists, signCertificateArtifact } from './artifact'
import type { Certificate } from './types'

export type PhotoFreeFile = { url: string } | { bytes: Uint8Array } | null

/** A re-issued certificate gets a new key, so an outdated copy is never served. */
function photoFreeKey(cert: Certificate): string {
  const at = (cert as { regeneratedAt?: { toMillis?: () => number } | null }).regeneratedAt?.toMillis?.() ?? 0
  const version = createHash('sha256').update(`${cert.fileKey ?? cert.fileUrl ?? ''}|${at}`).digest('hex').slice(0, 16)
  return buildObjectKey({ type: 'event-certificate', eventSlug: cert.eventSlug, scopeId: 'personalized', objectId: `${cert.certificateId}__nophoto-${version}.pdf` })
}

/** null ⇒ it could not be produced. The caller must refuse, never fall back to the PDF that has the photo. */
export async function photoFreeCertificate(cert: Certificate): Promise<PhotoFreeFile> {
  const report = (err: unknown) => captureError(err, { scope: 'certificate_photo_free', area: 'certificate', certificateId: cert.certificateId })
  const key = photoFreeKey(cert)
  try {
    if (await certificateArtifactExists(key)) return { url: await signCertificateArtifact(key, cert.certificateId) }
  } catch (err) { report(err) }

  // Loaded only when needed: an ordinary download must not pay for the PDF engine.
  const { renderCertificateOnDemand } = await import('./generate')
  const rendered = await renderCertificateOnDemand(cert.certificateId, { withoutPhoto: true })
  if (!rendered.ok) { report(new Error(`photo_free_render_failed:${rendered.error}`)); return null }
  try {
    await storage.upload({
      type: 'event-certificate', eventSlug: cert.eventSlug, scopeId: 'personalized', id: key.slice(key.lastIndexOf('/') + 1),
      body: rendered.bytes, mimeType: 'application/pdf', visibility: 'SIGNED_URL', uploadedBy: `certificate:${cert.certificateId}`,
    })
    return { url: await signCertificateArtifact(key, cert.certificateId) }
  } catch (err) {
    report(err)
    return { bytes: rendered.bytes }
  }
}
