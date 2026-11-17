import type { BreadcrumbItem } from '@/components/ui/Breadcrumbs'

// ─── Event type → human label ─────────────────────────────────────────────────

// RD-SEO-8E · SEO-33 — the SAME labels the /events and homepage category chips use
// (components/marketing/discovery/discoveryTaxonomy DISCOVERY_CATEGORIES). The breadcrumb said
// "Exhibitions", "Cultural", "Sports" and "Fundraising" where the chip it links to says "Expos",
// "Culture", "Sports & Runs" and "Fundraisers". Kept as a plain record rather than imported: the taxonomy
// module carries icon components, and this file is bundled into every event page's hero.
// tests/unit/phase8eContentBrand keeps the two lists identical. 'custom' ("Other") gets no crumb.
const EVENT_TYPE_LABELS: Record<string, string> = {
  community:   'Community',
  conference:  'Conferences',
  sports:      'Sports & Runs',
  workshop:    'Workshops',
  exhibition:  'Expos',
  cultural:    'Culture',
  awards:      'Awards',
  fundraising: 'Fundraisers',
  meetup:      'Meetups',
}

// ─── Helper ───────────────────────────────────────────────────────────────────

/**
 * Builds the breadcrumb trail for a public event page.
 *
 * Output shape: Home → Events → [Type Category] → [Event Title]
 *
 * Examples:
 *   community  → Home / Events / Community / Teach For Change NGO Summit 2026
 *   conference → Home / Events / Conferences / Bengaluru Tech Summit 2026
 *   sports     → Home / Events / Sports & Runs / Mumbai Marathon 2027
 */
export function buildEventBreadcrumbs(
  eventType?: string | null,
  eventTitle?: string | null,
): BreadcrumbItem[] {
  const crumbs: BreadcrumbItem[] = [
    { label: 'Home',   href: '/' },
    { label: 'Events', href: '/events' },
  ]

  const typeLabel = eventType ? EVENT_TYPE_LABELS[eventType] : undefined
  if (typeLabel && eventType) {
    crumbs.push({ label: typeLabel, href: `/events?type=${eventType}` })
  }

  if (eventTitle) {
    crumbs.push({ label: eventTitle })
  }

  return crumbs
}
