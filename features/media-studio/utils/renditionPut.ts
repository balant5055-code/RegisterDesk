// P2.2A · The Media Studio rendition PUT — the browser's only write to object storage for photos.
//
// Kept SEPARATE from `putToSignedUrl` (utils/browserImage.ts) on purpose: that function is shared
// with photo branding and certificate templates, whose signed URLs are unchanged and must stay so.
//
// When /uploads/prepare marks a rendition `writeOnce`, its URL was signed with `If-None-Match: *`
// and the exact declared `Content-Length` (platform-storage `writeOnce`). This PUT then:
//   • sends `If-None-Match: *` — required by the signature, and what makes the store refuse to
//     create the key a second time (an overwrite after /complete);
//   • does NOT set Content-Length: browsers forbid scripts from setting it and always derive it
//     from the body, so the body must be exactly the declared size — checked here before sending;
//   • keeps the signed Content-Type.
// Failures are STRUCTURED (UploadRequestError) so the queue classifies them without parsing prose:
//   412 → STORAGE_WRITE_CONFLICT  (the key already exists: write-once condition failed)
//   403 → STORAGE_SIGNATURE_REJECTED (expired, or a signed header did not match)
// The caller's existing failure path applies unchanged: the pending reservation is released and a
// retry prepares a NEW reservation with NEW keys. This function never retries, and nothing ever
// PUTs to the same URL twice. The URL is never included in an error or log.

import { UploadRequestError } from '@/features/media-studio/utils/uploadErrors'
import { UPLOAD_TIMEOUT_MS } from '@/features/media-studio/utils/browserImage'

export const STORAGE_WRITE_CONFLICT = 'STORAGE_WRITE_CONFLICT'
export const STORAGE_SIGNATURE_REJECTED = 'STORAGE_SIGNATURE_REJECTED'
export const UPLOAD_BODY_SIZE_MISMATCH = 'UPLOAD_BODY_SIZE_MISMATCH'

export interface RenditionPutTarget {
  uploadUrl: string
  mimeType:  string
  writeOnce?: boolean
}

/** The request headers a rendition PUT sends — exactly the signed ones a script may set. */
export function renditionPutHeaders(target: Pick<RenditionPutTarget, 'mimeType' | 'writeOnce'>): Record<string, string> {
  return target.writeOnce
    ? { 'Content-Type': target.mimeType, 'If-None-Match': '*' }
    : { 'Content-Type': target.mimeType }
}

export async function putRendition(
  target: RenditionPutTarget, blob: Blob, declaredSize: number, signal?: AbortSignal,
): Promise<void> {
  // The signed Content-Length is the size declared at /prepare; the browser will send blob.size.
  if (target.writeOnce && blob.size !== declaredSize) {
    throw new UploadRequestError('This photo changed size after the upload was prepared. Please retry.', 0, UPLOAD_BODY_SIZE_MISMATCH, null)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort)

  try {
    const res = await fetch(target.uploadUrl, {
      method:  'PUT',
      body:    blob,
      headers: renditionPutHeaders(target),
      signal:  controller.signal,
    })
    if (res.status === 412) {
      throw new UploadRequestError('Storage already holds a file for this upload link.', 412, STORAGE_WRITE_CONFLICT, null)
    }
    if (res.status === 403) {
      throw new UploadRequestError('Storage refused this upload link.', 403, STORAGE_SIGNATURE_REJECTED, null)
    }
    if (!res.ok) {
      // Unchanged wording: `classifyUploadError` reads the status from it (rate limit vs refusal).
      throw new Error(`Upload failed (${res.status}). Please retry.`)
    }
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new Error(signal?.aborted ? 'Upload aborted.' : 'Upload timed out.')
    }
    throw e
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
