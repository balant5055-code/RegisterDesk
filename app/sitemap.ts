import type { MetadataRoute } from 'next'
import { adminDb } from '@/lib/firebase/admin'
import { isContentTakenDown } from '@/lib/admin/moderation'
import type { ModerationStatus } from '@/lib/admin/moderation'
import { PUBLIC_BASE_URL } from '@/lib/seo/canonicalBase'
import { assembleSitemap, eventSitemapEligible, SITEMAP_SOURCE_LIMIT, type SitemapEntry } from '@/lib/seo/sitemapAssembly'
import { linkedEventSlugOf, linkedEventsAllowingCampaigns } from '@/lib/campaigns/linkedEventGate'
import { CAMPAIGN_INDEXABLE_STATUS, CAMPAIGN_INDEXABLE_VISIBILITY } from '@/lib/campaigns/campaignIndexability'
import { COMMERCIAL_PAGE_LIST } from '@/content/marketing/commercial-pages'
import { solutionPath } from '@/content/marketing/solution-pages'
import { SITEMAP_LIFECYCLE, INDEX_SELECT_FIELDS } from '@/lib/events/eventIndexability'
import { rawEventResultsArePublic } from '@/lib/events/publicResultsGate'

/** RBC — events read per getAll() when gating the results URLs. */
const RESULTS_EVENT_CHUNK = 300

// LS1: sitemap.xml (was missing) — static marketing/discovery routes plus every
// published event and active donation campaign. Regenerated hourly (ISR). If
// Firestore is unavailable (e.g. build phase), the static entries are still served.
export const revalidate = 3600

// RD-SEO-01 · <lastmod> is emitted ONLY from a real stored timestamp.
//
// The former version fell back to `new Date()`, which meant (a) every static page and
// (b) any event missing publishedAt/updatedAt advertised "changed just now" on every
// hourly ISR regeneration. Google explicitly discounts lastmod for the WHOLE site once
// it catches the value being inaccurate, so a fabricated date is worse than none.
// Returning undefined omits the element, which the sitemap protocol allows.
function tsToDate(...candidates: unknown[]): Date | undefined {
  for (const ts of candidates) {
    if (ts && typeof (ts as { toDate?: () => Date }).toDate === 'function') {
      const d = (ts as { toDate: () => Date }).toDate()
      if (d instanceof Date && !Number.isNaN(d.getTime())) return d
    }
  }
  return undefined
}

// RD-SEO-8F.1 · SEO-29 — a source that returns exactly SITEMAP_SOURCE_LIMIT documents may have been cut short. Logged
// (the source name and the count only) so the cap is observable long before it matters; the URLs it did read are listed.
function noteSourceLimit(source: 'events' | 'results' | 'campaigns', size: number): void {
  if (size >= SITEMAP_SOURCE_LIMIT) console.warn(`[sitemap] ${source} source reached its ${SITEMAP_SOURCE_LIMIT}-document read limit — move to a sitemap index (generateSitemaps)`)
}

const STATIC_PATHS: Array<[string, number]> = [
  ['',                       1.0],
  // RD-SEO-EVENTS — /events is now a real page (the public event index; it was a 307 to `/`).
  // Like /results and /causes it is listed only while it has something to show — see the end of
  // sitemap(). The per-event '/events/{id}' entries below are unaffected.
  // RD-SEO-REWORK — /results and /causes are NOT static entries any more: each is listed only
  // when it has content (see the end of sitemap()), mirroring the noindex its page sets while
  // empty. The per-race and per-campaign URLs below are dynamic, as before.
  ['/pricing',               0.7],
  ['/support',               0.6],
  ['/about',                 0.5],
  ['/contact',               0.5],
  ['/security',              0.4],
  ['/privacy',               0.3],
  ['/terms',                 0.3],
  ['/refund-policy',         0.3],
  ['/cookie-policy',         0.3],
  ['/solutions/conferences', 0.6],
  ['/solutions/corporate',   0.6],
  ['/solutions/fundraisers', 0.6],
  ['/solutions/schools',     0.6],
  ['/solutions/sports',      0.6],
  // RD-SEO-B · the commercial landing pages. Generated from their registry, so a page added
  // there is listed here without a second edit.
  ...COMMERCIAL_PAGE_LIST.map((p): [string, number] => [solutionPath(p), 0.8]),
]

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // RD-SEO-8F.1 · SEO-12 — the ONE public base URL (lib/seo/canonicalBase), the host every page's canonical uses.
  const BASE_URL = PUBLIC_BASE_URL

  // No lastModified: these pages change on redeploy, and this route regenerates hourly,
  // so any date emitted here would be invented rather than observed (see tsToDate).
  const staticEntries: MetadataRoute.Sitemap = STATIC_PATHS.map(([path, priority]) => ({
    url: `${BASE_URL}${path}`,
    changeFrequency: 'weekly',
    priority,
  }))

  // RD-SEO-8F.1 · SEO-29 — one list per source; lib/seo/sitemapAssembly orders, de-duplicates and bounds them.
  const eventEntries:    SitemapEntry[] = []
  const resultEntries:   SitemapEntry[] = []
  const campaignEntries: SitemapEntry[] = []
  // RD-SEO-REWORK · whether the three content indexes have anything to show. null = could not be
  // read, which lists the page (fail open, exactly like its own robots check).
  let hasResults: boolean | null = null
  let hasCauses:  boolean | null = null
  let hasEvents:  boolean | null = null

  // RBC release prep (2026-11-10) — every source has its OWN failure boundary. Before, events, results and campaigns
  // shared one try: a failed events read silently dropped the results and campaign URLs too. Now a source that fails
  // is logged (its name and the error CODE only — never a document, slug or message that could carry user data) and
  // only ITS URLs are left out this run; the sitemap regenerates hourly.
  const sourceFailed = (source: 'events' | 'results' | 'campaigns', err: unknown) => {
    const code = (err as { code?: unknown } | null)?.code
    console.error(`[sitemap] ${source} source unavailable — its URLs are omitted this run`,
      typeof code === 'string' || typeof code === 'number' ? { code } : {})
  }

  // ═══ Events ═══════════════════════════════════════════════════════════════
  try {
    // Visibility and moderation are filtered IN MEMORY, exactly as listPublishedEvents
    // does: 'active' moderation is the ABSENCE of the field so it cannot be queried, and
    // keeping one equality filter means this needs no composite index.
    // SEO-1 — ONLY LIVE events are listed (lib/events/eventIndexability, the rule the event page's
    // robots tag reads): published / registration_closed, public, not taken down, last day not past.
    // Completed and cancelled events are not read at all — their pages stay up for attendees,
    // with noindex, and (SEO-2) /events no longer lists them either.
    // Kept to the same single-field filter (one 'in' clause) so no composite index is needed;
    // visibility, moderation and the date are filtered in memory below.
    const events = await adminDb.collection('events')
      .where('lifecycleStatus', 'in', [...SITEMAP_LIFECYCLE])
      .select('publishedAt', 'updatedAt', ...INDEX_SELECT_FIELDS).limit(SITEMAP_SOURCE_LIMIT).get()
    noteSourceLimit('events', events.size)
    for (const d of events.docs) {
      const data = d.data() as {
        updatedAt?: unknown; publishedAt?: unknown; lifecycleStatus?: string
        visibility?: unknown; moderationStatus?: ModerationStatus; eventDetails?: unknown
      }
      // A PRIVATE event stays reachable by its link (that is the product), but it is an invite-only page — never advertised.
      // An admin-taken-down event 404s on its own page (a guaranteed soft-404). SEO-1 — an ended or completed event is not a
      // live listing. RD-SEO-8F.1 — the same three rules, as one pure function (lib/seo/sitemapAssembly).
      if (!eventSitemapEligible(data)) continue
      eventEntries.push({
        url: `${BASE_URL}/events/${d.id}`,
        lastModified: tsToDate(data.updatedAt, data.publishedAt),
        changeFrequency: 'daily',
        priority: 0.8,
      })
    }
    // RD-SEO-EVENTS · /events lists exactly these public events; with none it is an empty state.
    // SEO-2 — /events lists exactly the live events, so it is listed only while one exists.
    hasEvents = eventEntries.length > 0
  } catch (err) { sourceFailed('events', err) }

  // ═══ RD-RESULTS-PUBLIC-FIX-01 · published race results ═══════════════════
  try {
    // Read from the SNAPSHOT collection filtered on `status == "live"` — the same gate
    // every public results page applies. A draft, a superseded version and a cancelled
    // import therefore cannot reach the sitemap, and no second rule decides it.
    //
    // Only the EVENT-level results page is listed. RD-SEO-8A · SEO-06 (owner decision,
    // 2026-11-16): a race leaderboard (/results/{event}/{race}) lists runners by name, stays
    // public but is `noindex, follow`, so it is not advertised here — a sitemap entry for a
    // noindex page is a contradictory signal. The race slug is still read: a snapshot without
    // one is malformed and does not make its event listable.
    // Event URLs are de-duplicated because an event with four races has four snapshots.
    const snapshots = await adminDb.collection('raceResultSnapshots')
      .where('status', '==', 'live')
      .select('eventSlug', 'passSlug', 'publishedAt')
      .limit(SITEMAP_SOURCE_LIMIT)
      .get()
    noteSourceLimit('results', snapshots.size)

    const byEvent = new Map<string, Array<{ passSlug: string; lastModified: Date | undefined }>>()
    for (const d of snapshots.docs) {
      const data = d.data()
      const eventSlug = typeof data.eventSlug === 'string' ? data.eventSlug : ''
      const passSlug  = typeof data.passSlug  === 'string' ? data.passSlug  : ''
      if (!eventSlug || !passSlug) continue
      const list = byEvent.get(eventSlug) ?? []
      list.push({ passSlug, lastModified: tsToDate(data.publishedAt) })
      byEvent.set(eventSlug, list)
    }

    // RBC (2026-11-10) — results are listed ONLY for an event whose results the public may see: publicly viewable
    // (lifecycle allow-list, not taken down) AND not private (lib/events/publicResultsGate — the rule every results
    // page, the /results landing and the badge route apply). One batched read of the events, in chunks; an event
    // that is missing or unreadable is NOT listed (a failed read rejects this source as a whole).
    const slugs = [...byEvent.keys()]
    const publicSlugs = new Set<string>()
    for (let i = 0; i < slugs.length; i += RESULTS_EVENT_CHUNK) {
      const chunk = slugs.slice(i, i + RESULTS_EVENT_CHUNK)
      const snaps = await adminDb.getAll(...chunk.map(s => adminDb.doc(`events/${s}`)))
      snaps.forEach((snap, j) => { if (rawEventResultsArePublic(snap.exists ? snap.data() as Record<string, unknown> : null)) publicSlugs.add(chunk[j]) })
    }

    for (const [eventSlug, races] of byEvent) {
      if (!publicSlugs.has(eventSlug)) continue
      resultEntries.push({
        url: `${BASE_URL}/results/${eventSlug}`,
        lastModified: races[0].lastModified,
        // Results stop changing once published — a correction is rare, unlike an event
        // page whose details move until race day.
        changeFrequency: 'monthly',
        priority: 0.7,
      })
    }
    hasResults = publicSlugs.size > 0
  } catch (err) { sourceFailed('results', err) }

  // ═══ Donation campaigns ═══════════════════════════════════════════════════
  try {
    // Mirrors the canonical /causes gate (listCampaigns): active + publicly visible.
    // Served by the existing (status, visibility, publishedAt) composite index.
    // RD-SEO-8B · SEO-15 — the values come from lib/campaigns/campaignIndexability, the rule the
    // campaign page's robots directive reads: only what is listed here is indexable there.
    const campaigns = await adminDb.collection('donationCampaigns')
      .where('status', '==', CAMPAIGN_INDEXABLE_STATUS)
      .where('visibility', '==', CAMPAIGN_INDEXABLE_VISIBILITY)
      .select('updatedAt', 'publishedAt', 'moderationStatus', 'slug', 'campaignType', 'linkedEventSlug', 'linkedEventId')
      .limit(SITEMAP_SOURCE_LIMIT).get()
    noteSourceLimit('campaigns', campaigns.size)

    // A campaign linked to an event is advertised only while that event is public — the same
    // rule its page and donation orders apply (lib/campaigns/linkedEventGate). One batched read.
    const campaignDocs = campaigns.docs
    const allowedLinkedEvents = await linkedEventsAllowingCampaigns(
      campaignDocs.map(d => linkedEventSlugOf(d.data(), d.id)).filter((s): s is string => !!s),
    )
    for (const d of campaignDocs) {
      const data = d.data() as {
        updatedAt?: unknown; publishedAt?: unknown; moderationStatus?: ModerationStatus
      }
      // Same moderation axis as the events above — status stays 'active' on takedown.
      if (isContentTakenDown(data.moderationStatus)) continue
      const linkedEvent = linkedEventSlugOf(d.data(), d.id)
      if (linkedEvent !== null && !allowedLinkedEvents.has(linkedEvent)) continue
      campaignEntries.push({
        url: `${BASE_URL}/campaign/${d.id}`,
        lastModified: tsToDate(data.updatedAt, data.publishedAt),
        changeFrequency: 'daily',
        priority: 0.6,
      })
    }
    // The same gates /causes applies (listCampaigns): active, public, not taken down, and a linked
    // event that is itself public. A failed campaigns read stays null (listed).
    hasCauses = campaignEntries.length > 0
  } catch (err) { sourceFailed('campaigns', err) }

  // A sitemap must not repeat a <loc>. Every producer above is already unique by
  // construction (doc ids are unique; event results are de-duplicated by slug), so this
  // is a guarantee rather than a fix — it keeps that property true if a future producer
  // is added, and costs one pass over a few thousand strings.
  if (hasResults !== false) staticEntries.push({ url: `${BASE_URL}/results`, changeFrequency: 'weekly', priority: 0.8 })
  if (hasCauses  !== false) staticEntries.push({ url: `${BASE_URL}/causes`,  changeFrequency: 'weekly', priority: 0.8 })
  if (hasEvents  !== false) staticEntries.push({ url: `${BASE_URL}/events`,  changeFrequency: 'daily',  priority: 0.9 })

  // RD-SEO-8F.1 · SEO-29 — deterministic order, no repeated <loc>, never more than the protocol's 50,000 URLs.
  const { entries, truncated } = assembleSitemap({ staticEntries, events: eventEntries, results: resultEntries, campaigns: campaignEntries })
  if (truncated > 0) console.warn(`[sitemap] ${truncated} URLs omitted to stay within the 50,000-URL protocol limit — move to a sitemap index`)
  return entries
}
