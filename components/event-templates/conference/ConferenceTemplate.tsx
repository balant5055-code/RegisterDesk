'use client'

import { motion, MotionConfig } from 'framer-motion'
import { cn } from '@/lib/utils/cn'
import type { EventDetailProps } from '@/components/event-templates/types'
import { LinkedCampaignSection } from '@/components/event-templates/shared/donation/LinkedCampaignSection'
import { languageLabel, timezoneLabel, refundLines } from '@/components/event-templates/shared/ui/EventInfoSection'
import { getVideoEmbed } from '@/components/event-templates/shared/utils/format'
import { VideoFacade } from '@/components/event-templates/shared/media/VideoFacade'
import type { ConferenceDetails } from '@/components/wizard/eventDetailsConfig'
import { EventDetailsFramework } from '@/components/event-templates/EventDetailsFramework'
import { RichText } from '@/components/event-templates/shared/ui/RichText'
import { allPassesSoldOut } from '@/components/event-templates/shared/registration/soldOut'
import { hallName } from './editorial/place'
import { ConferenceHero }        from './ConferenceHero'
import { ConferenceSectionNav, type ConfNavItem } from './ConferenceSectionNav'
import { ConferenceSpeakers }    from './ConferenceSpeakers'
import { ConferenceAgenda }      from './ConferenceAgenda'
import { ConferenceTickets }     from './ConferenceTickets'
import { ConferenceGallery }     from './ConferenceGallery'
import { ConferenceVenue }       from './ConferenceVenue'
import { ConferenceSponsors }    from './ConferenceSponsors'
import { ConferenceOrganizer }   from './ConferenceOrganizer'
import { ConferenceFAQ, conferenceFaqs } from './ConferenceFAQ'
import { ConferenceDownloads }   from './ConferenceDownloads'
import { ConfSection, SectionHead, CARD, FIELD, HEAD_GAP, type Tone } from './editorial/primitives'

// ─── Template ──────────────────────────────────────────────────────────────────

export function ConferenceTemplate(props: EventDetailProps) {
  const {
    eventMilestoneAlert,
    slug,
    registrationOpen, regClosedMessage,
    title, tagline, description,
    bannerUrl, promoVideoUrl,
    startDate, startTime, endDate, endTime, doorsOpenTime,
    venueType, physical, online, venueName, mapsLink, venueMaps,
    showVenueMap,
    organizer, showOrg, showSocial,
    isFreeEvent, attendeePaysFees, passes, availability,
    speakers, sponsors,
    gallery,
    showSpeakers, showSponsors, showAgenda, showGallery, showAttendeeCount,
    agenda,
    typeDetails,
    faqUrl, supportEmail, supportPhone, termsUrl, refundPolicyUrl, privacyPolicyUrl,
  } = props

  const td     = typeDetails as ConferenceDetails | null
  const tracks = td?.tracks ?? []

  const totalAttendees = Object.values(availability)[0]?.eventTotalCount ?? 0

  // ═══ 2026-10-31 · page order + rhythm (owner: "sections and spacing not aligned, not in
  // proper order"). The order now follows how an attendee decides:
  //   Passes (owner, 2026-10-31: the first section) → Overview (+ promo video + at-a-glance
  //   essentials) → Speakers → Programme → Who you will meet → Gallery → Venue → Partners → Organiser → FAQ.
  // Light bands ALTERNATE white / paper by their rendered position (the dark Speakers band
  // is outside the alternation), so two same-coloured bands never touch whatever is hidden.
  // Every numbered band gets its position among the bands that actually RENDER, so the
  // numerals never skip. Each condition is the one the band itself uses to decide.
  const embedUrl     = promoVideoUrl?.trim() ? getVideoEmbed(promoVideoUrl) : null
  const showLanguage = !!props.language?.trim() && props.language.trim() !== 'en'
  const tzLabel      = props.timezone?.trim() ? timezoneLabel(props.timezone.trim()) : null
  const rw           = props.refundWindow
  const refundText   = rw && !rw.useExternalPolicyUrl ? refundLines(rw) : []
  const refundHref   = (rw?.useExternalPolicyUrl || refundText.length === 0) ? (refundPolicyUrl?.trim() || null) : null
  const essentials   = [
    showLanguage    && { label: 'Language',   value: languageLabel(props.language!.trim()) },
    props.dressCode?.trim() && { label: 'Dress code', value: props.dressCode!.trim() },
    tzLabel         && { label: 'Timezone',   value: tzLabel },
  ].filter(Boolean) as { label: string; value: string }[]
  const hasRefund    = refundText.length > 0 || !!refundHref
  const showGlance   = tracks.length > 0 || essentials.length > 0 || hasRefund

  const hasStory     = !!description?.trim() || !!embedUrl
  const showAbout    = hasStory || showGlance
  const showSpeakerB = showSpeakers && speakers.length > 0
  const showAgendaB  = showAgenda && agenda.some(s => s.title?.trim())
  const showGalleryB = showGallery && gallery.some(a => a.value?.trim())
  const showSponsorB = showSponsors && sponsors.length > 0
  const showVenueB   = ((venueType === 'physical' || venueType === 'hybrid') && !!hallName(venueType, venueName ?? '', physical))
    || ((venueType === 'online' || venueType === 'hybrid') && !!online?.platform)
  const showOrgB     = showOrg && !!organizer?.name?.trim()
  // RD-CONF-FAQ-01 — the organiser's own questions count; an FAQ link alone is a support route.
  const hasFaqs      = conferenceFaqs(props.faq).length > 0
  const showFaqB     = hasFaqs || !!(faqUrl || supportEmail || supportPhone || termsUrl || refundPolicyUrl || privacyPolicyUrl)

  // A fact reads label — value across a narrow card, and label over value across the full width.
  const fact      = hasStory ? 'flex items-baseline justify-between gap-4' : 'space-y-1'
  const factValue = cn('min-w-0 break-words text-fs-sm font-semibold text-hero-ink', hasStory && 'text-right')

  const order = [
    'tickets', showSpeakerB && 'speakers', showAbout && 'about', showAgendaB && 'schedule',
    // RD-CONF-NET-01 — no "who you will meet" band: its personas were hard-coded claims, and no event
    // stores its own (ConferenceNetworking renders only organiser-provided personas).
    showGalleryB && 'gallery', showVenueB && 'venue', showSponsorB && 'sponsors', showOrgB && 'organizer',
    // RD-DOWNLOADS-01: always rendered — links to the ticket and certificate lookup pages.
    'downloads',
    showFaqB && 'faq',
  ].filter(Boolean) as string[]
  const n = (key: string) => { const i = order.indexOf(key); return i < 0 ? undefined : i }
  // 2026-10-31: every band is light now (Speakers left the dark stage), so all of them alternate.
  const light = order
  const tone  = (key: string): Tone => (light.indexOf(key) % 2 === 0 ? 'white' : 'paper')

  // The sticky section bar lists only the bands that render.
  const NAV_LABEL: Record<string, string> = {
    about: 'Overview', speakers: 'Speakers', schedule: 'Programme', tickets: 'Passes',
    // Without questions that band is the organizer's support contacts (see ConferenceFAQ).
    venue: 'Venue', sponsors: 'Partners', downloads: 'Downloads', faq: hasFaqs ? 'FAQ' : 'Support',
  }
  const navItems: ConfNavItem[] = order.filter(k => NAV_LABEL[k]).map(k => ({ id: k, label: NAV_LABEL[k]! }))
  const activePassCount = passes.filter(p => p.status !== 'inactive').length
  // A closed event says "closed", whatever is left; sold out is only a state of an OPEN one.
  const soldOut = registrationOpen && allPassesSoldOut(passes, availability)

  return (
    <EventDetailsFramework
      props={props}
      eventType={props.eventType}
      // The plain shell — the breadcrumb is drawn INSIDE the dark stage by the hero.
      shell="marketing"
      lifecycleTone="light"
      completedMessage="This event has concluded. Thank you to all our attendees!"
      registrationTargetId="tickets"
      showStickyCta={!soldOut}
    >
      {/* RD-CONF-A11Y-01 — every framer-motion entrance below honours prefers-reduced-motion. */}
      <MotionConfig reducedMotion="user">
      <ConferenceHero
        eventType={props.eventType}
        title={title}
        tagline={tagline}
        eventSubtype={props.eventSubtype}
        bannerUrl={bannerUrl}
        startDate={startDate}
        startTime={startTime}
        endDate={endDate}
        endTime={endTime}
        doorsOpenTime={doorsOpenTime}
        description={description}
        slug={slug}
        venueName={venueName}
        venueType={venueType}
        physical={physical}
        registrationOpen={registrationOpen}
        soldOut={soldOut}
        isFreeEvent={isFreeEvent}
        passes={passes}
        hiddenPasses={props.hiddenPasses}
        speakers={speakers}
        agenda={agenda}
        tracks={tracks}
        totalAttendees={totalAttendees}
        showAttendeeCount={showAttendeeCount}
        secondaryAction={showAgendaB ? { href: '#schedule', label: 'View programme' }
          : showAbout ? { href: '#about', label: 'About the event' } : undefined}
      />

      <ConferenceSectionNav items={navItems} showCta={registrationOpen && !soldOut && activePassCount > 0} />

      {/* ── Passes — the first section (owner, 2026-10-31) ── */}
      <ConferenceTickets
        passes={passes}
        isFreeEvent={isFreeEvent}
        attendeePaysFees={attendeePaysFees}
        slug={slug}
        availability={availability}
        eventMilestoneAlert={eventMilestoneAlert}
        registrationOpen={registrationOpen}
        soldOut={soldOut}
        closedMessage={regClosedMessage}
        hiddenPasses={props.hiddenPasses}
        index={n('tickets')}
        tone={tone('tickets')}
      />

      {/* ── Speakers, on stage — the second section (owner, 2026-10-31) ── */}
      {showSpeakerB && (
        <ConferenceSpeakers speakers={speakers} agenda={agenda} index={n('speakers')} tone={tone('speakers')} />
      )}

      {/* ── Overview: description + promo video | at a glance ── */}
      {showAbout && (
        <ConfSection id="about" tone={tone('about')}>
          <SectionHead index={n('about')} kicker="Overview" title="About the conference" />
          <div className={cn(HEAD_GAP, 'grid gap-8', showGlance && hasStory && 'lg:grid-cols-[minmax(0,7fr)_minmax(0,4fr)] lg:gap-12')}>
            {/* With no description or video the facts take the full width, not half of an empty row. */}
            {hasStory && (
            <motion.div
              initial={{ opacity: 0, y: 14 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true, amount: 0.1 }}
              transition={{ duration: 0.5, ease: [0.25, 0, 0, 1] }}
              className="min-w-0"
            >
              {description?.trim() && (
                <RichText text={description} className="max-w-[70ch] text-fs-base leading-[1.8] text-hero-ink-soft" />
              )}
              {embedUrl && (
                <div className={cn('overflow-hidden rounded-panel border border-border/70 bg-black', description?.trim() && 'mt-8')}>
                  <div className="relative aspect-video">
                    {/* RD-SEO-8D · SEO-25 — click-to-load (it was lazy, but still loaded the full
                        player as soon as it neared the viewport). */}
                    <VideoFacade
                      src={embedUrl}
                      title="Conference video"
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                      className="absolute inset-0 size-full border-0"
                    />
                  </div>
                </div>
              )}
            </motion.div>
            )}

            {showGlance && (
              <aside className={cn(CARD, 'relative min-w-0 self-start overflow-hidden p-6 sm:p-7', hasStory && 'lg:sticky lg:top-[calc(var(--disc-nav-h,4.5rem)+4.5rem)]')}>
                <span aria-hidden className="absolute inset-x-0 top-0 h-1" style={{ backgroundImage: 'var(--action-gradient)' }} />
                <p className={FIELD}>At a glance</p>
                {tracks.length > 0 && (
                  <>
                    <p className="mt-4 text-fs-md font-semibold text-hero-ink">{tracks.length} {tracks.length === 1 ? 'track' : 'parallel tracks'}</p>
                    <ul className={cn('mt-3', hasStory ? 'space-y-2' : 'grid gap-2 sm:grid-cols-2 lg:grid-cols-3')}>
                      {tracks.map(t => (
                        <li key={t.id} className="flex items-center gap-3 rounded-[var(--radius-control)] border border-border/70 px-3 py-2.5 text-fs-sm font-medium text-hero-ink">
                          <span aria-hidden className="h-6 w-1 shrink-0 rounded-full" style={{ backgroundColor: t.color || 'var(--action)' }} />
                          {t.name}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {(essentials.length > 0 || hasRefund) && (
                  <dl className={cn(hasStory ? 'space-y-3' : 'grid gap-5 sm:grid-cols-2 lg:grid-cols-3', tracks.length > 0 && 'mt-5 border-t border-border/70 pt-5', tracks.length === 0 && 'mt-4')}>
                    {essentials.map(e => (
                      <div key={e.label} className={fact}>
                        <dt className={FIELD}>{e.label}</dt>
                        <dd className={factValue}>{e.value}</dd>
                      </div>
                    ))}
                    {hasRefund && (
                      <div className={fact}>
                        <dt className={FIELD}>Refunds</dt>
                        <dd className={factValue}>
                          {refundText.length > 0 ? refundText.join(' · ') : (
                            <a href={refundHref!} target="_blank" rel="noopener noreferrer" className="text-action hover:underline">Refund policy</a>
                          )}
                        </dd>
                      </div>
                    )}
                  </dl>
                )}
              </aside>
            )}
          </div>
        </ConfSection>
      )}

      {showAgendaB && (
        <ConferenceAgenda agenda={agenda} speakers={speakers} tracks={tracks} index={n('schedule')} tone={tone('schedule')} />
      )}



      {showGalleryB && (
        <ConferenceGallery gallery={gallery} index={n('gallery')} tone={tone('gallery')} />
      )}

      <ConferenceVenue
        venueType={venueType}
        venueName={venueName}
        physical={physical}
        online={online}
        mapsLink={mapsLink}
        venueMaps={showVenueMap ? venueMaps : null}
        index={n('venue')}
        tone={tone('venue')}
      />

      {showSponsorB && (
        <ConferenceSponsors sponsors={sponsors} index={n('sponsors')} tone={tone('sponsors')} />
      )}

      {showOrgB && organizer && (
        <ConferenceOrganizer organizer={organizer} showSocial={showSocial} index={n('organizer')} tone={tone('organizer')} />
      )}

      <ConferenceDownloads slug={slug} lifecycleStatus={props.lifecycleStatus} index={n('downloads')} tone={tone('downloads')} />

      <ConferenceFAQ
        items={props.faq}
        faqUrl={faqUrl}
        supportEmail={supportEmail}
        supportPhone={supportPhone}
        termsUrl={termsUrl}
        refundPolicyUrl={refundPolicyUrl}
        privacyPolicyUrl={privacyPolicyUrl}
        index={n('faq')}
        tone={tone('faq')}
      />

      {props.linkedCampaign && (
        <LinkedCampaignSection campaign={props.linkedCampaign} eventSlug={slug} />
      )}
      </MotionConfig>
    </EventDetailsFramework>
  )
}
