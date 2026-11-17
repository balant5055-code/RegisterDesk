import { notFound }       from 'next/navigation'
import { getEventBySlug } from '@/lib/firebase/firestore/events'
import { canExposePublicEvent } from '@/lib/events/publicVisibility'
import { HomeShell }     from '@/components/discovery/home/HomeShell'
import SpeakerApplyClient from './SpeakerApplyClient'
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
  // RD-SEO-02 · this page is indexable and was the only public event sub-route with no
  // canonical, so a crawler reaching it through a tracked or query-stringed link had
  // nothing telling it which URL is the real one. `canonical()` is the shared helper every
  // marketing page already resolves its URL through (lib/marketing/seo.ts), so there is one
  // definition of the site's base URL rather than a second copy declared here.
  //
  // RD-SEO-02 itself added only that canonical — no description, Open Graph or robots. The robots
  // directive came with RD-SEO-03 / E2, and the description and social metadata with RD-SEO-8B below.
  // RD-SEO-03 · a PRIVATE parent event makes this page non-indexable too.
  //
  // The rule is not invented here. `lib/events/publicVisibility.ts` names the "speaker/sponsor
  // application" as one of the public surfaces it governs; the sitemap withholds a private
  // event's URLs; and the event detail page has carried this exact directive since RD-SEO-01,
  // for the stated reason that a private event stays reachable by its link but must never be
  // indexed. This route applied the LIFECYCLE half of that contract (canExposePublicEvent 404s
  // a non-public status in the body) and silently dropped the VISIBILITY half — so a published
  // invite-only event kept an indexable /speak page advertising it, which is the one path in
  // that the parent's directive and the sitemap were both closing.
  //
  // Same expression as the parent route, deliberately, so the two cannot drift. `event?.` and
  // not `event.`: this function tolerates a missing event and returns a fallback title.
  //
  // RD-SEO-8B · SEO-13 (owner-approved) — the page now describes itself fully through the shared
  // buildMetadata helper: a branded title, a description, its own canonical, and Open Graph +
  // Twitter blocks whose URL is THIS page — it used to inherit the root's (the homepage URL and
  // the site-wide description). The wording follows what the visitor sees: "Apply to Speak" only
  // while the form is open, a "not open" / "closed" notice otherwise (applicationPageCopy). The
  // robots directive below is unchanged and still overrides buildMetadata's default.
  const copy = applicationPageCopy('speaker', name, ed)
  return {
    ...buildMetadata({ title: copy.title, description: copy.description, path: `/events/${slug}/speak` }),
    // RD-SEO-E2 — while the form is not open the page is only a "Not Open" / "Closed" notice carrying
    // the event's name: `noindex, follow` then, indexable again as soon as applications open.
    // The private-parent rule above it still wins (noindex, nofollow).
    // SEO-1 — and an event that is no longer live (ended, completed, cancelled) is noindex, follow.
    robots:     event?.visibility === 'private' ? { index: false, follow: false }
              : !isIndexableLiveEvent(event) || !isApplicationOpen(ed, 'speaker') ? { index: false, follow: true } : undefined,
  }
}

export default async function SpeakPage({ params }: Props) {
  const { slug } = await params
  const event    = await getEventBySlug(slug)

  if (!event || !canExposePublicEvent(event.lifecycleStatus)) {
    notFound()
  }

  const ed           = event.eventDetails as Record<string, unknown> | null
  const applications = ed?.applications   as Record<string, unknown> | null
  const speakerCfg   = applications?.speaker as Record<string, unknown> | null
  const enabled      = speakerCfg?.enabled === true

  const eventName   = typeof (ed?.info as Record<string, unknown> | null)?.name === 'string'
    ? (ed!.info as Record<string, unknown>).name as string
    : slug
  const closingDate = typeof speakerCfg?.closingDate === 'string' ? speakerCfg.closingDate : ''
  const message     = typeof speakerCfg?.message     === 'string' ? speakerCfg.message     : ''

  return (
    <HomeShell>
      <SpeakerApplyClient
        slug={slug}
        eventName={eventName}
        enabled={enabled}
        closingDate={closingDate}
        customMessage={message}
      />
    </HomeShell>
  )
}
