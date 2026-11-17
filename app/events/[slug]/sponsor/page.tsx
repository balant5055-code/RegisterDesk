import { notFound }       from 'next/navigation'
import { getEventBySlug } from '@/lib/firebase/firestore/events'
import { canExposePublicEvent } from '@/lib/events/publicVisibility'
import { HomeShell }     from '@/components/discovery/home/HomeShell'
import SponsorApplyClient from './SponsorApplyClient'
import { buildMetadata }  from '@/lib/marketing/seo'
import { applicationPageCopy, isApplicationOpen } from '@/lib/events/applicationAvailability'
import type { Metadata }  from 'next'
import { isIndexableLiveEvent } from '@/lib/events/eventIndexability'

type Props = { params: Promise<{ slug: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params
  const event    = await getEventBySlug(slug)
  const ed       = event?.eventDetails as Record<string, unknown> | null
  const name     = typeof (ed?.info as Record<string, unknown> | null)?.name === 'string'
    ? (ed!.info as Record<string, unknown>).name as string
    : 'Event'
  // RD-SEO-02 · see the sibling /speak route — same gap, same fix, same helper, so the two
  // public application pages resolve their canonical URL identically.
  //
  // RD-SEO-02 itself added only that canonical — no description, Open Graph or robots. The robots
  // directive came with RD-SEO-03 / E2, and the description and social metadata with RD-SEO-8B below.
  // RD-SEO-03 · a PRIVATE parent event makes this page non-indexable too — see the sibling
  // /speak route for the full reasoning. Same expression as the parent event page, so the
  // three surfaces that describe one event cannot disagree about whether it may be indexed.
  //
  // RD-SEO-8B · SEO-13 — see the sibling /speak route: full metadata through buildMetadata, worded
  // from the state the visitor sees; the robots directive below is unchanged.
  const copy = applicationPageCopy('sponsor', name, ed)
  return {
    ...buildMetadata({ title: copy.title, description: copy.description, path: `/events/${slug}/sponsor` }),
    // RD-SEO-E2 — while the form is not open the page is only a "Not Open" / "Closed" notice carrying
    // the event's name: `noindex, follow` then, indexable again as soon as applications open.
    // The private-parent rule above it still wins (noindex, nofollow).
    // SEO-1 — and an event that is no longer live (ended, completed, cancelled) is noindex, follow.
    robots:     event?.visibility === 'private' ? { index: false, follow: false }
              : !isIndexableLiveEvent(event) || !isApplicationOpen(ed, 'sponsor') ? { index: false, follow: true } : undefined,
  }
}

export default async function SponsorPage({ params }: Props) {
  const { slug } = await params
  const event    = await getEventBySlug(slug)

  if (!event || !canExposePublicEvent(event.lifecycleStatus)) {
    notFound()
  }

  const ed           = event.eventDetails as Record<string, unknown> | null
  const applications = ed?.applications   as Record<string, unknown> | null
  const sponsorCfg   = applications?.sponsor as Record<string, unknown> | null
  const enabled      = sponsorCfg?.enabled === true

  const eventName   = typeof (ed?.info as Record<string, unknown> | null)?.name === 'string'
    ? (ed!.info as Record<string, unknown>).name as string
    : slug
  const closingDate = typeof sponsorCfg?.closingDate === 'string' ? sponsorCfg.closingDate : ''
  const message     = typeof sponsorCfg?.message     === 'string' ? sponsorCfg.message     : ''

  return (
    <HomeShell>
      <SponsorApplyClient
        slug={slug}
        eventName={eventName}
        enabled={enabled}
        closingDate={closingDate}
        customMessage={message}
      />
    </HomeShell>
  )
}
