// RD-SEO-B — /event-ticketing-platform route. Server Component (config only).
// Content and intent: content/marketing/commercial-pages.ts. Rendered by the shared SolutionPage.

import type { Metadata } from 'next'
import { SolutionPage } from '@/components/marketing/solutions/SolutionPage'
import { buildMetadata } from '@/lib/marketing/seo'
import { solutionPath } from '@/content/marketing/solution-pages'
import { COMMERCIAL_PAGES } from '@/content/marketing/commercial-pages'

const CONFIG = COMMERCIAL_PAGES.ticketing

export const metadata: Metadata = buildMetadata({ title: CONFIG.seo.title, description: CONFIG.seo.description, path: solutionPath(CONFIG) })

export default function EventTicketingPlatformPage() {
  return <SolutionPage config={CONFIG} />
}
