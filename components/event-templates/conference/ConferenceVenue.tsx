'use client'

// 2026-10-31 · the summit's VENUE: the map runs the full width of the band and a floating
// venue card sits on it (name · address · directions · getting-here · online platform). On a
// phone the card stacks under the map. With no physical venue (online only) the card stands
// alone. Venue maps (layout / parking / gates) follow as a row of framed images. Which
// blocks show, and the directions and join-link rules, are unchanged.

import { motion } from 'framer-motion'
import { Navigation, Globe, ExternalLink, MapPin } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import type { PhysicalVenueConfig, OnlineVenueConfig, VenueMaps } from '@/components/wizard/eventDetailsConfig'
import { ONLINE_PLATFORM_LABELS } from '@/components/wizard/eventDetailsConfig'
import { ConfSection, SectionHead, FIELD, CARD, HEAD_GAP, INK_ACTION, OUTLINE_ACTION, type Tone } from './editorial/primitives'

interface ConferenceVenueProps {
  venueType: 'physical' | 'online' | 'hybrid'
  venueName: string
  physical?: PhysicalVenueConfig
  online?:   OnlineVenueConfig
  mapsLink:  string
  venueMaps: VenueMaps | null
  index?:    number
  tone?:     Tone
}

export function ConferenceVenue({ venueType, venueName, physical, online, mapsLink, venueMaps, index, tone = 'white' }: ConferenceVenueProps) {
  const showPhysical = (venueType === 'physical' || venueType === 'hybrid') && venueName?.trim()
  const showOnline   = (venueType === 'online'   || venueType === 'hybrid') && online?.platform
  if (!showPhysical && !showOnline) return null

  const addressParts = [
    physical?.addressLine1,
    physical?.addressLine2,
    physical?.city,
    physical?.state,
    physical?.pincode,
  ].filter(Boolean)

  const platformLabel = online?.platform
    ? (ONLINE_PLATFORM_LABELS[online.platform] ?? online.platform)
    : ''

  const mapImages = venueMaps ? [
    venueMaps.layoutImageUrl?.trim()  && { label: 'Venue layout', url: venueMaps.layoutImageUrl  },
    venueMaps.parkingMapUrl?.trim()   && { label: 'Parking',      url: venueMaps.parkingMapUrl   },
    venueMaps.entryGateMapUrl?.trim() && { label: 'Entry gates',  url: venueMaps.entryGateMapUrl },
  ].filter(Boolean) as { label: string; url: string }[] : []

  const directionsHref = mapsLink?.trim() || (physical
    ? `https://maps.google.com/?q=${encodeURIComponent([venueName, physical.city, physical.state].filter(Boolean).join(', '))}`
    : '')

  const mapQuery = showPhysical ? [venueName, ...addressParts].filter(Boolean).join(', ') : ''
  const embedSrc = mapQuery ? `https://maps.google.com/maps?q=${encodeURIComponent(mapQuery)}&z=15&output=embed` : ''

  const card = (
    <div className={cn(CARD, 'p-6 shadow-[0_30px_60px_-30px_rgb(11_21_51_/_0.45)] sm:p-7')}>
      {showPhysical && (
        <>
          <div className="flex items-start gap-3.5">
            <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-[var(--radius-control)] text-white" style={{ backgroundImage: 'var(--action-gradient)' }}>
              <MapPin className="size-[18px]" strokeWidth={1.75} />
            </span>
            <div className="min-w-0">
              <h3 className="text-balance text-fs-lg font-semibold leading-snug tracking-[-0.01em] text-hero-ink">{venueName}</h3>
              {addressParts.length > 0 && (
                <address className="mt-1.5 text-fs-sm not-italic leading-relaxed text-hero-ink-soft">{addressParts.join(', ')}</address>
              )}
            </div>
          </div>
          {directionsHref && (
            <a href={directionsHref} target="_blank" rel="noopener noreferrer" className={cn('mt-5 w-full', INK_ACTION)}>
              <Navigation className="size-4" aria-hidden />
              Get directions
            </a>
          )}
          {physical?.instructions?.trim() && (
            <div className="mt-6 border-t border-border/70 pt-5">
              <p className={FIELD}>Getting here</p>
              <p className="mt-2 whitespace-pre-line text-fs-sm leading-relaxed text-hero-ink-soft">{physical.instructions}</p>
            </div>
          )}
        </>
      )}

      {showOnline && (
        <div className={cn(showPhysical && 'mt-6 border-t border-border/70 pt-5')}>
          <p className={FIELD}>Online</p>
          <p className="mt-1.5 text-fs-md font-semibold text-hero-ink">
            {showPhysical ? 'Also streamed on ' : 'Hosted on '}{platformLabel}
          </p>
          {online?.meetingUrl && !online?.revealAfterRegistration ? (
            <a href={online.meetingUrl} target="_blank" rel="noopener noreferrer" className={cn('mt-4', OUTLINE_ACTION)}>
              <Globe className="size-4" aria-hidden />
              Join link
              <ExternalLink className="size-3.5" aria-hidden />
            </a>
          ) : (
            <p className="mt-1.5 text-fs-sm leading-relaxed text-hero-ink-soft">
              The event link will be shared with registered attendees by email before the event.
            </p>
          )}
        </div>
      )}
    </div>
  )

  return (
    <ConfSection id="venue" tone={tone}>
      <SectionHead index={index} kicker="Location" title={showPhysical ? 'The venue' : 'How to join'} />

      <motion.div
        initial={{ opacity: 0, y: 14 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, amount: 0.1 }}
        transition={{ duration: 0.45, ease: [0.25, 0, 0, 1] }}
        className={HEAD_GAP}
      >
        {embedSrc ? (
          <div className="relative">
            <div className="relative aspect-[4/3] w-full overflow-hidden rounded-panel border border-border/70 bg-muted/40 sm:aspect-[16/9] lg:aspect-[21/9]">
              <iframe
                src={embedSrc}
                title={`Map of ${venueName}`}
                loading="lazy"
                referrerPolicy="no-referrer-when-downgrade"
                className="absolute inset-0 size-full border-0"
              />
            </div>
            {/* The floating card: on the map from lg, under it below. */}
            <div className="mt-4 lg:absolute lg:bottom-6 lg:right-6 lg:top-6 lg:mt-0 lg:w-[24rem] lg:overflow-y-auto">
              {card}
            </div>
          </div>
        ) : (
          <div className="max-w-xl">{card}</div>
        )}
      </motion.div>

      {mapImages.length > 0 && (
        <ul className="mt-8 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {mapImages.map(img => (
            <li key={img.label} className={cn(CARD, 'overflow-hidden')}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={img.url} alt={img.label} className="h-48 w-full object-cover" loading="lazy" />
              <p className={cn('border-t border-border/70 px-4 py-3', FIELD)}>{img.label}</p>
            </li>
          ))}
        </ul>
      )}
    </ConfSection>
  )
}
