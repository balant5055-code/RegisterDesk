// The organizer's logo for tickets: fetched from OUR storage, checked, and kept briefly in memory — SERVER ONLY.
//
// The download used to be cut off after 2 s. Functions run far from the storage bucket, so a perfectly good logo was
// regularly dropped and every ticket quietly kept the RegisterDesk design. Now the download has a realistic limit of its
// own, each caller decides how long IT can wait, and one download serves every ticket that needs the same logo.
//
// Kept in memory: the organizer's public logo only, by its exact link (an upload gets a new link), for a few minutes.
// Never a ticket, a QR code or anything about an attendee.

import { safeFetchBytes, validateStorageUrl } from '@/lib/certificates/urlGuard'
import { cleanCertificatePhoto } from '@/lib/certificates/photoImage'
import { sniffImageMime } from '@/lib/registrations/attendeePhotoMime'
import type { BrandingProblem } from './ticketBranding'

/** The limit of one download attempt. Callers wait less (`waitMs`); a download that outlives its caller still helps the next ticket. */
export const LOGO_DOWNLOAD_MS = 8_000
const MAX_BYTES = 5 * 1024 * 1024
const KEEP_MS = 10 * 60_000, KEEP_ENTRIES = 16, KEEP_MAX_CHARS = 2 * 1024 * 1024

/** `reason` is a fixed word for the server log: never a link, a name or an error text. */
export type LogoResult =
  | { ok: true;  dataUri: string }
  | { ok: false; problem: BrandingProblem; reason: string }

const kept = new Map<string, { until: number; result: Promise<LogoResult> }>()

/** For tests. */
export const forgetLogos = (): void => kept.clear()

/**
 * The whole file is checked, not just its first bytes, by the check used for certificate photos: the image renderer
 * fails on WebP and on damaged files, and draws a GIF as a blank.
 */
function usable(bytes: Uint8Array): LogoResult {
  const mime  = sniffImageMime(bytes)
  if (mime !== 'image/png' && mime !== 'image/jpeg') return { ok: false, problem: 'logo_unusable', reason: 'not_png_or_jpeg' }
  const clean = cleanCertificatePhoto(bytes, mime)
  return clean
    ? { ok: true, dataUri: `data:${mime};base64,${Buffer.from(clean).toString('base64')}` }
    : { ok: false, problem: 'logo_unusable', reason: 'damaged_or_too_many_pixels' }
}

/** A short word for why a download failed. The error itself can hold the link, so it is never logged. */
function failure(err: unknown): { reason: string; retry: boolean } {
  const { name, message } = err instanceof Error ? err : { name: '', message: '' }
  if (name === 'TimeoutError' || name === 'AbortError') return { reason: 'download_timeout', retry: false }
  const status = /^fetch_failed:(\d+)$/.exec(message)?.[1]
  if (status) return { reason: `http_${status}`, retry: Number(status) >= 500 }
  return { reason: 'network_error', retry: true }
}

async function download(url: string, check: ReturnType<typeof validateStorageUrl>): Promise<LogoResult> {
  const until = Date.now() + LOGO_DOWNLOAD_MS
  for (let attempt = 1; ; attempt++) {
    try {
      return usable(await safeFetchBytes(url, check, { timeoutMs: Math.max(1, until - Date.now()), maxBytes: MAX_BYTES }))
    } catch (err) {
      if (err instanceof Error && err.message === 'file_too_large') return { ok: false, problem: 'logo_unusable', reason: 'file_too_large' }
      const { reason, retry } = failure(err)
      if (!retry || attempt > 1 || Date.now() >= until) return { ok: false, problem: 'logo_unreachable', reason }
    }
  }
}

/** One download per link at a time; a good or unusable answer is kept, a failed download is tried again by the next ticket. */
function shared(url: string, check: ReturnType<typeof validateStorageUrl>): Promise<LogoResult> {
  const now = Date.now(), hit = kept.get(url)
  if (hit && hit.until > now) return hit.result
  const result = download(url, check)
  const entry  = { until: now + KEEP_MS, result }
  kept.delete(url)
  kept.set(url, entry)
  while (kept.size > KEEP_ENTRIES) kept.delete(kept.keys().next().value as string)
  void result.then(r => {
    if ((r.ok ? r.dataUri.length > KEEP_MAX_CHARS : r.problem === 'logo_unreachable') && kept.get(url) === entry) kept.delete(url)
  })
  return result
}

export type LogoSource =
  | { ok: true; kind: 'inline'; base64: string }
  | { ok: true; kind: 'storage'; check: ReturnType<typeof validateStorageUrl> }
  | { ok: false; problem: BrandingProblem; reason: string }

/**
 * Pure — may this stored value be used as the owner's logo at all, BEFORE anything is downloaded? The same rules
 * readOrganizerLogo applies first: an inline image within the size limit, or a link into this organizer's own storage
 * (the rule of lib/printAssets/render/assets), never another site. Whether the file itself is a usable PNG / JPEG is
 * only known once it is read.
 */
export function organizerLogoSource(value: string, ownerUid: string): LogoSource {
  const inline = /^data:image\/[a-z+.-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(value)
  if (inline) {
    return inline[1].length > MAX_BYTES * 1.4
      ? { ok: false, problem: 'logo_unusable', reason: 'file_too_large' }
      : { ok: true, kind: 'inline', base64: inline[1] }
  }
  if (/^data:/i.test(value)) return { ok: false, problem: 'logo_unusable', reason: 'not_png_or_jpeg' }
  const check = validateStorageUrl(value)
  const own = check.ok && [`organizer-assets/${ownerUid}/`, `event-assets/${ownerUid}/`].some(p => check.objectPath?.startsWith(p))
  if (!own) return { ok: false, problem: 'logo_external', reason: check.ok ? 'not_this_organizers_file' : check.reason ?? 'invalid_url' }
  return { ok: true, kind: 'storage', check }
}

/** A stored logo value: the wizard keeps an uploaded logo inline, Settings keeps a link into our own storage. Never throws. */
export async function readOrganizerLogo(value: string, ownerUid: string, waitMs: number): Promise<LogoResult> {
  const source = organizerLogoSource(value, ownerUid)
  if (!source.ok) return source
  if (source.kind === 'inline') return usable(new Uint8Array(Buffer.from(source.base64, 'base64')))
  const check = source.check

  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<LogoResult>(resolve => {
    timer = setTimeout(() => resolve({ ok: false, problem: 'logo_unreachable', reason: 'wait_timeout' }), Math.max(0, waitMs))
  })
  try { return await Promise.race([shared(value, check), late]) } finally { clearTimeout(timer) }
}
