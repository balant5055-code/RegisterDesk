// RD-SEO-8F.1 · SEO-29 — the pure half of app/sitemap.ts: eligibility, ordering, de-duplication and the protocol limit.
//
// app/sitemap.ts reads Firestore (bounded: one select()-ed query per source, at most SITEMAP_SOURCE_LIMIT documents
// each, served in document-id order — Firestore's default — so WHICH documents are read is deterministic too) and hands
// the rows here. Everything decided about the output lives in this file, so it can be tested on datasets far larger
// than any emulator fixture.
//
//   ORDER     the static pages in their declared order (home first), then events, results and campaigns — each group
//             sorted by URL. Deterministic: the same data always produces the same file, byte for byte, which keeps
//             ISR regenerations and crawler diffs quiet. No ordering by "importance" is invented.
//   UNIQUE    a <loc> is never repeated (first occurrence wins — a static page outranks a dynamic duplicate).
//   LIMIT     the sitemap protocol allows 50,000 URLs per file. The output never exceeds it: the tail of the dynamic
//             groups is dropped and REPORTED (logged by the caller) rather than producing an invalid file. Reaching it
//             is the signal to move to a sitemap index (generateSitemaps) — see the Phase 8F.1 report.
// Priority and changeFrequency values are carried through unchanged; nothing here adds or alters them.

import type { MetadataRoute } from 'next'
import { isContentTakenDown, type ModerationStatus } from '@/lib/admin/moderation'
import { isIndexableLiveEvent } from '@/lib/events/eventIndexability'

export type SitemapEntry = MetadataRoute.Sitemap[number]

/** The sitemap protocol's per-file URL limit (sitemaps.org). */
export const SITEMAP_URL_LIMIT = 50_000

/** Documents read per Firestore source per regeneration — bounds reads and memory (unchanged from before). */
export const SITEMAP_SOURCE_LIMIT = 5000

/**
 * Whether an event document may appear in the sitemap — the rule its own page's robots tag reads:
 * public (an explicit 'private' is withheld; legacy null stays listed), not taken down, and live (SEO-1).
 */
export function eventSitemapEligible(data: {
  visibility?: unknown; moderationStatus?: ModerationStatus | unknown; lifecycleStatus?: unknown; eventDetails?: unknown
}): boolean {
  if (data.visibility === 'private') return false
  if (isContentTakenDown(data.moderationStatus as ModerationStatus)) return false
  return isIndexableLiveEvent(data as Parameters<typeof isIndexableLiveEvent>[0])
}

const byUrl = (a: SitemapEntry, b: SitemapEntry) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0)

export interface AssembledSitemap {
  entries:    SitemapEntry[]
  duplicates: number   // entries dropped because their <loc> already appeared
  truncated:  number   // entries dropped to stay within SITEMAP_URL_LIMIT
}

/** Orders, de-duplicates and bounds the sitemap. Pure; never mutates its inputs. */
export function assembleSitemap(
  groups: { staticEntries: SitemapEntry[]; events: SitemapEntry[]; results: SitemapEntry[]; campaigns: SitemapEntry[] },
  limit: number = SITEMAP_URL_LIMIT,
): AssembledSitemap {
  const ordered = [
    ...groups.staticEntries,                 // declared order
    ...[...groups.events].sort(byUrl),
    ...[...groups.results].sort(byUrl),
    ...[...groups.campaigns].sort(byUrl),
  ]
  const seen = new Set<string>()
  const unique: SitemapEntry[] = []
  for (const e of ordered) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    unique.push(e)
  }
  const entries = unique.length > limit ? unique.slice(0, limit) : unique
  return { entries, duplicates: ordered.length - unique.length, truncated: unique.length - entries.length }
}
