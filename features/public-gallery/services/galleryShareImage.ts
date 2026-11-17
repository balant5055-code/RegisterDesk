// RD-SEO-8C · SEO-16 — the image a public gallery page shows in link previews. Server only.
//
//   public event  → the gallery's own published cover (a PUBLIC photo — the gallery services only
//                   ever return covers of `visibility === 'PUBLIC'` assets), else the event's public
//                   share image / banner / logo (lib/events/eventJsonLd `eventSocialImage`), else
//                   undefined so the caller uses the site image.
//   PRIVATE event → undefined, always. An invite-only event's gallery stays reachable by its link
//                   (RD-SEO-8A · SEO-02) but a preview card is copied wherever the link is pasted;
//                   it must not carry the event's photos or banner along with it. The site image
//                   stands in.
//
// Only the image is decided here; robots stays with galleryRobots (Phase 8A), unchanged.

import { getEventBySlug } from '@/lib/firebase/firestore/events'
import type { EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'
import { eventSocialImage } from '@/lib/events/eventJsonLd'

const isWebUrl = (v: unknown): v is string => typeof v === 'string' && /^https?:\/\//i.test(v.trim())

/**
 * A cover is resolved through the shared rendition resolver, which prefers the durable PUBLIC URL
 * but falls back to a short-lived SIGNED URL when the bucket has no public domain. A signed URL in
 * a preview card breaks as soon as it expires (crawlers fetch long after render), so it is not a
 * shareable image — skipped in favour of the event image. Recognises S3 SigV4 (R2) and the common
 * expiring-signature query markers.
 */
const isExpiringSignedUrl = (url: string): boolean =>
  /[?&](x-amz-signature|x-amz-expires|x-goog-signature|signature|expires|token)=/i.test(url)

export async function galleryShareImage(
  eventSlug: string,
  isPrivate: boolean,
  coverUrl: string | null | undefined,
): Promise<string | undefined> {
  if (isPrivate) return undefined
  if (isWebUrl(coverUrl) && !isExpiringSignedUrl(coverUrl)) return coverUrl.trim()
  // Request-cached: resolvePublicEvent has already read this event for the same request.
  const event = await getEventBySlug(eventSlug).catch(() => null)
  return eventSocialImage((event?.eventDetails ?? null) as unknown as EventDetailsDraft | null)
}
