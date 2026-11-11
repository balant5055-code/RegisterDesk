// RD-SEO-B — /event-registration-platform route. Server Component (config only).
// Content and intent: content/marketing/commercial-pages.ts. Rendered by the shared SolutionPage.

import type { Metadata } from 'next'
import { SolutionPage } from '@/components/marketing/solutions/SolutionPage'
import { buildMetadata } from '@/lib/marketing/seo'
import { solutionPath } from '@/content/marketing/solution-pages'
import { COMMERCIAL_PAGES } from '@/content/marketing/commercial-pages'

const CONFIG = COMMERCIAL_PAGES.registration

export const metadata: Metadata = buildMetadata({ title: CONFIG.seo.title, description: CONFIG.seo.description, path: solutionPath(CONFIG) })

export default function EventRegistrationPlatformPage() {
  return <SolutionPage config={CONFIG} />
}
