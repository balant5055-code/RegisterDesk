// Custom Event template — the compact body sections.
//
// Every section is a LuxeBlock in the main column, so they share one header, one rhythm
// and one left edge (the shared *Showcase sections are full-bleed bands with their own
// headers, which is what made the page read as mismatched). Each renders nothing when
// its data is absent — hide-when-empty, never a placeholder.
//
// Data handling reuses the shared helpers (getVideoEmbed, mediaToGallery,
// resolveOrganizerContact, the EventInfoSection label helpers); only the markup is local.

import {
  ArrowUpRight, Navigation, Mail, Phone, Globe, Plus, Monitor, MapPin, Clapperboard,
  Languages, Shirt, Clock3, RotateCcw, FileText, ShieldCheck, CircleHelp,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { marketingButton } from '@/lib/marketing/theme'
import type {
  AgendaSession, Speaker, Sponsor, OrganizerInfo, GalleryItem, FaqItem,
  PhysicalVenueConfig, OnlineVenueConfig, VenueMaps, RefundWindow,
} from '@/components/wizard/eventDetailsConfig'
import { ONLINE_PLATFORM_LABELS, SESSION_TYPE_LABELS, SPONSOR_TIER_LABELS } from '@/components/wizard/eventDetailsConfig'
import { formatDate, formatTime, getVideoEmbed } from '@/components/event-templates/shared/utils/format'
import { resolveOrganizerContact } from '@/components/event-templates/shared/people/contactModel'
import { languageLabel, timezoneLabel, refundLines } from '@/components/event-templates/shared/ui/EventInfoSection'
import { AttachmentChips } from '@/components/event-templates/shared/ui/framework'
import { RichText } from '@/components/event-templates/shared/ui/RichText'
import { FaInstagram, FaLinkedinIn, FaTwitter, FaFacebookF, FaYoutube } from 'react-icons/fa'
import type { IconType } from 'react-icons'
import { LuxeBlock, LUXE_CARD, LUXE_LABEL } from './luxe'
import { CustomGallery } from './CustomGallery'
import { VideoFacade } from '@/components/event-templates/shared/media/VideoFacade'
import { OrganizerLogo } from '@/components/event-templates/shared/people/OrganizerLogo'

const BODY = 'text-fs-base text-hero-ink-soft leading-relaxed'

// ─── About ──────────────────────────────────────────────────────────────────────
export function AboutBlock({ description }: { description: string }) {
  if (!description?.trim()) return null
  // RD-MARKDOWN-01 — the wizard's promised Markdown subset, rendered safely (shared/ui/RichText).
  return (
    <LuxeBlock id="about" eyebrow="The occasion" title="About the event">
      {/* 2026-10-31 (owner: "nice and luxury"): a framed reading card — a bronze rule down the
          left edge, a faint serif quote mark, and the first paragraph set as the lead. */}
      <div className={cn(LUXE_CARD, 'relative overflow-hidden px-6 py-6 sm:px-9 sm:py-8')}>
        <span aria-hidden className="absolute inset-y-6 left-0 w-[3px] rounded-r-full bg-gradient-to-b from-hero-accent-rule via-hero-accent-rule/40 to-transparent sm:inset-y-8" />
        <span aria-hidden className="pointer-events-none absolute right-5 top-3 select-none font-display text-[6rem] leading-[0.8] text-hero-accent-rule/15 sm:right-8 sm:top-4">&ldquo;</span>
        <RichText
          text={description}
          className={cn(
            'relative max-w-2xl space-y-4 break-words', BODY,
            '[&>p:first-child]:font-display [&>p:first-child]:text-fs-lg [&>p:first-child]:font-light [&>p:first-child]:leading-snug [&>p:first-child]:text-hero-ink',
            '[&_a]:font-medium [&_a]:text-action [&_a]:underline-offset-4 hover:[&_a]:underline',
          )}
        />
      </div>
    </LuxeBlock>
  )
}

// ─── Film ───────────────────────────────────────────────────────────────────────
export function FilmBlock({ url, title }: { url: string; title: string }) {
  const src = getVideoEmbed(url)
  if (!src) {
    // RD-CUSTOM-AUDIT-03 — a promo video on a host we cannot embed was silently dropped. A plain
    // http(s) link is offered instead (never an iframe of an unknown origin).
    const href = /^https?:\/\//i.test(url?.trim() ?? '') ? url.trim() : ''
    if (!href) return null
    return (
      <LuxeBlock id="film" eyebrow="Film" title="A glimpse of the event">
        <a href={href} target="_blank" rel="noopener noreferrer" className={cn(marketingButton({ variant: 'outline', size: 'md' }), 'gap-1.5')}>
          Watch the video <ArrowUpRight className="size-3.5" aria-hidden />
        </a>
      </LuxeBlock>
    )
  }
  // 2026-10-31 (owner: "nice and luxury"). A SCREENING ROOM: the film on a dark ink plate, a soft
  // spotlight above it and film-strip perforations along both edges. A YouTube SHORT is vertical —
  // in a 16:9 frame it sat between two grey bars — so it gets a portrait frame with a caption
  // beside it instead.
  const vertical = /youtube\.com\/shorts\//i.test(url ?? '')
  // RD-SEO-8D · SEO-25 — click-to-load, in the same box (portrait for a Short). It was lazy, but still
  // loaded the full player as soon as it neared the viewport. `autoplay` is added to `allow` so the one
  // press that mounts the player also starts it.
  const iframe = (
    <VideoFacade
      src={src}
      title={`${title} — video`}
      className={cn('block w-full rounded-control bg-black', vertical ? 'aspect-[9/16]' : 'aspect-video')}
      allow="accelerometer; autoplay; encrypted-media; gyroscope; picture-in-picture"
    />
  )
  return (
    <LuxeBlock id="film" eyebrow="Film" title="A glimpse of the event">
      <div className="relative isolate overflow-hidden rounded-surface bg-hero-ink px-3 py-7 shadow-[0_30px_60px_-36px_rgb(11_21_51_/_0.7)] sm:px-6 sm:py-9">
        <div aria-hidden className="pointer-events-none absolute -top-24 left-1/2 -z-10 h-56 w-[70%] -translate-x-1/2 rounded-full bg-[rgb(var(--action-rgb)_/_0.35)] blur-3xl" />
        <span aria-hidden className="absolute inset-x-4 top-2.5 h-1.5 bg-[repeating-linear-gradient(90deg,rgb(255_255_255_/_0.16)_0_12px,transparent_12px_24px)]" />
        <span aria-hidden className="absolute inset-x-4 bottom-2.5 h-1.5 bg-[repeating-linear-gradient(90deg,rgb(255_255_255_/_0.16)_0_12px,transparent_12px_24px)]" />

        {vertical ? (
          <div className="flex flex-col items-center gap-6 sm:flex-row sm:items-center sm:gap-10 sm:px-4">
            <div className="w-full max-w-[15rem] shrink-0 rounded-[calc(var(--radius-control)+6px)] bg-white/10 p-1.5 ring-1 ring-white/15">
              {iframe}
            </div>
            <div className="min-w-0 text-center text-white sm:text-left">
              <p className="inline-flex items-center gap-2 text-[0.625rem] font-semibold uppercase tracking-[0.24em] text-white/60">
                <Clapperboard className="size-3.5 text-hero-accent-rule" aria-hidden />
                Now showing
              </p>
              <p className="mt-3 line-clamp-3 text-balance font-display text-fs-xl font-light leading-tight sm:text-fs-2xl">{title}</p>
              <span aria-hidden className="mx-auto mt-4 block h-px w-12 bg-hero-accent-rule sm:mx-0" />
              <p className="mt-4 text-fs-sm text-white/65 leading-relaxed">A short film from the organizers — press play for a first look.</p>
            </div>
          </div>
        ) : (
          <div className="rounded-[calc(var(--radius-control)+6px)] bg-white/10 p-1.5 ring-1 ring-white/15">{iframe}</div>
        )}
      </div>
    </LuxeBlock>
  )
}

// ─── Programme ──────────────────────────────────────────────────────────────────
export function ProgrammeBlock({ agenda, speakers }: { agenda: AgendaSession[]; speakers: Speaker[] }) {
  const items = [...(agenda ?? [])]
    .filter(s => s?.title?.trim())
    .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.startTime || '').localeCompare(b.startTime || '') || a.order - b.order)
  if (items.length === 0) return null

  const byId = new Map(speakers.map(s => [s.id, s.name]))
  const days = [...new Set(items.map(s => s.date || ''))]
  const multiDay = days.length > 1

  // 2026-10-31 (owner: "next level"). A TIMELINE: the time on the left, a bronze rail with a
  // marker per session (a hollow one for a break), the session beside it. Multi-day programmes
  // open each day with a numbered day chip.
  return (
    <LuxeBlock id="programme" eyebrow="Programme" title="How the day unfolds">
      <div className="space-y-6">
        {days.map((day, d) => (
          <div key={day || 'undated'}>
            {multiDay && day && (
              <p className="mb-3 inline-flex items-center gap-2.5 rounded-pill border border-hero-accent-rule/30 bg-card py-1 pl-1 pr-3.5 shadow-sm">
                <span className="rounded-pill px-2.5 py-0.5 text-[0.625rem] font-semibold uppercase tracking-[0.16em] text-white" style={{ backgroundImage: 'var(--action-gradient)' }}>
                  Day {d + 1}
                </span>
                <span className="text-fs-xs font-semibold uppercase tracking-[0.14em] text-hero-ink">{formatDate(day)}</span>
              </p>
            )}
            <ol className={cn(LUXE_CARD, 'relative px-4 py-3 sm:px-6 sm:py-4')}>
              {items.filter(s => (s.date || '') === day).map(s => {
                const names = (s.speakerIds ?? []).map(id => byId.get(id)).filter(Boolean)
                // RD-CUSTOM-AUDIT-02 — the session editor's Session Type and Track were saved but never
                // shown. The default type ("Session") and a break add nothing, so only a real format shows.
                const kind  = !s.isBreak && s.type && s.type !== 'session' && s.type !== 'custom' ? SESSION_TYPE_LABELS[s.type] : ''
                const track = s.track?.trim() ? `${s.track.trim()} track` : ''
                const meta  = [kind, track, names.join(', '), s.location?.trim()].filter(Boolean).join(' · ')
                return (
                  <li key={s.id} className="group/row relative grid grid-cols-[5rem_1.375rem_minmax(0,1fr)] gap-x-3 py-3 sm:grid-cols-[6rem_1.375rem_minmax(0,1fr)]">
                    <p className="pt-0.5 text-right text-fs-xs font-semibold tabular-nums text-hero-ink">
                      {s.startTime ? formatTime(s.startTime) : ''}
                      {s.endTime ? <span className="mt-0.5 block font-normal text-hero-ink-soft/80">{formatTime(s.endTime)}</span> : null}
                    </p>
                    <span aria-hidden className="relative flex justify-center pt-1">
                      {/* The rail: drawn per row through the marker, so it can never drift off it. */}
                      <span className="absolute -bottom-3 -top-3 left-1/2 w-px -translate-x-1/2 bg-hero-accent-rule/35 group-first/row:top-2 group-last/row:bottom-auto group-last/row:h-5" />
                      <span className={cn(
                        'relative z-10 size-3 rounded-full ring-4 ring-card',
                        s.isBreak ? 'border border-dashed border-hero-accent-rule bg-card' : 'bg-hero-accent-rule shadow-[0_0_0_3px_rgb(var(--action-rgb)_/_0.08)]',
                      )} />
                    </span>
                    <div className={cn('min-w-0', s.isBreak && 'rounded-control bg-surface-3/50 px-3 py-1.5')}>
                      <p className={cn('leading-snug', s.isBreak ? 'text-fs-sm italic text-hero-ink-soft' : 'font-display text-fs-md text-hero-ink sm:text-fs-lg')}>{s.title}</p>
                      {s.description?.trim() && <p className="mt-1 text-fs-sm text-hero-ink-soft leading-relaxed">{s.description}</p>}
                      {meta && <p className="mt-1.5 text-[0.6875rem] font-semibold uppercase tracking-[0.12em] text-hero-accent-rule">{meta}</p>}
                    </div>
                  </li>
                )
              })}
            </ol>
          </div>
        ))}
      </div>
    </LuxeBlock>
  )
}

// ─── Speakers ───────────────────────────────────────────────────────────────────
export function SpeakersBlock({ speakers }: { speakers: Speaker[] }) {
  const list = [...(speakers ?? [])].filter(s => s?.name?.trim()).sort((a, b) => a.order - b.order)
  if (list.length === 0) return null
  // 2026-10-31 (owner: "next level"). Portrait cards: the photograph (or a monogram plate) at
  // real size, the name in the serif, the role and organisation, the bio in two lines, LinkedIn.
  return (
    <LuxeBlock id="speakers" eyebrow="Guests" title="Speakers & guests">
      <ul className={cn('grid gap-3 sm:gap-4', list.length === 1 ? 'sm:max-w-xs' : list.length === 2 ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-3')}>
        {list.map(s => (
          <li key={s.id} className={cn(LUXE_CARD, 'group flex flex-col overflow-hidden transition-[border-color,box-shadow] duration-300 hover:border-hero-accent-rule/40')}>
            <div className="relative aspect-[4/5] overflow-hidden bg-surface-3">
              {s.photoUrl?.trim() ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={s.photoUrl} alt="" className="absolute inset-0 size-full object-cover object-[center_25%] transition-transform duration-700 ease-out group-hover:scale-[1.04] motion-reduce:transition-none" loading="lazy" />
              ) : (
                <span aria-hidden className="absolute inset-0 flex flex-col items-center justify-center bg-gradient-to-b from-surface-3/60 to-surface-3">
                  <span className="font-display text-[3.5rem] font-light leading-none text-hero-accent-rule">{s.name.trim().charAt(0).toUpperCase()}</span>
                  <span className="mt-3 h-px w-8 bg-hero-accent-rule/60" />
                </span>
              )}
            </div>
            <div className="flex flex-1 flex-col p-3.5 sm:p-4">
              <p className="font-display text-fs-md leading-snug text-hero-ink sm:text-fs-lg">{s.name}</p>
              {(s.title?.trim() || s.company?.trim()) && (
                <p className="mt-1 text-fs-xs leading-snug text-hero-ink-soft">{[s.title?.trim(), s.company?.trim()].filter(Boolean).join(' · ')}</p>
              )}
              {s.bio?.trim() && <p className="mt-2 line-clamp-2 text-fs-xs leading-relaxed text-hero-ink-soft/90">{s.bio}</p>}
              {s.social?.linkedin?.trim() && (
                <a href={s.social.linkedin} target="_blank" rel="noopener noreferrer" aria-label={`${s.name} on LinkedIn`} className="mt-auto inline-flex w-fit items-center gap-1.5 pt-3 text-fs-xs font-medium text-hero-ink-soft transition-colors hover:text-action">
                  <span aria-hidden className="flex size-5 items-center justify-center rounded-full bg-hero-ink text-ink-on-media"><FaLinkedinIn className="size-2.5" /></span>
                  LinkedIn
                </a>
              )}
            </div>
          </li>
        ))}
      </ul>
    </LuxeBlock>
  )
}

// ─── Venue ──────────────────────────────────────────────────────────────────────
export function VenueBlock({ venueType, venueName, physical, online, mapsLink, maps }: {
  venueType: 'physical' | 'online' | 'hybrid'
  venueName: string
  physical?: PhysicalVenueConfig
  online?:   OnlineVenueConfig
  mapsLink:  string
  maps:      VenueMaps | null
}) {
  const addr     = physical
  const lines    = [addr?.addressLine1, addr?.addressLine2].map(s => s?.trim()).filter(Boolean) as string[]
  // RD-CUSTOM-AUDIT-02 — the Country the organizer entered completes the printed address.
  const cityLine = [addr?.city, addr?.state, addr?.pincode, addr?.country].map(s => s?.trim()).filter(Boolean).join(', ')
  // Same existence rule as VenueShowcase: real address atoms, never the "Venue TBA" label.
  const hasAddress  = !!(addr?.name?.trim() || lines.length || cityLine || mapsLink?.trim())
  const hasPhysical = venueType !== 'online' && hasAddress
  const hasOnline   = venueType !== 'physical'
    && !!(online?.meetingUrl?.trim() || online?.joinInstructions?.trim() || online?.platform)
  if (!hasPhysical && !hasOnline) return null

  const name  = addr?.name?.trim() || venueName?.trim() || ''
  const query = [name, addr?.addressLine1, addr?.addressLine2, addr?.city, addr?.state, addr?.pincode, addr?.country]
    .map(s => s?.trim()).filter(Boolean).join(', ')
  const embedSrc   = query ? `https://maps.google.com/maps?q=${encodeURIComponent(query)}&z=14&output=embed` : ''
  const directions = mapsLink?.trim() || (query ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}` : '')
  const mapLinks = [
    { label: 'Venue layout', url: maps?.layoutImageUrl ?? '' },
    { label: 'Parking',      url: maps?.parkingMapUrl ?? '' },
    { label: 'Entry gate',   url: maps?.entryGateMapUrl ?? '' },
  ].filter(m => m.url.trim())
  const platform = online
    ? (online.platform === 'custom' && online.platformCustomName?.trim()
        ? online.platformCustomName.trim()
        : ONLINE_PLATFORM_LABELS[online.platform] ?? 'Online')
    : 'Online'

  return (
    <LuxeBlock id="venue" eyebrow="Venue" title={hasPhysical ? 'Where it happens' : 'How to join'}>
      <div className="space-y-3">
        {hasPhysical && (
          // 2026-10-31 (owner: "nice and luxury"): the map framed inside the card (inset, with a
          // hairline), the address as a small plaque, and directions as the one filled action.
          <div className={cn(LUXE_CARD, 'grid gap-2 overflow-hidden p-2 sm:grid-cols-2 xl:grid-cols-5')}>
            {embedSrc && (
              <div className="relative aspect-[16/10] overflow-hidden rounded-control bg-surface-3 ring-1 ring-inset ring-border/60 sm:aspect-auto xl:col-span-3 sm:min-h-[18rem]">
                <iframe
                  src={embedSrc}
                  title={`Map — ${name}`}
                  className="absolute inset-0 size-full"
                  loading="lazy"
                  referrerPolicy="no-referrer-when-downgrade"
                />
              </div>
            )}
            <div className={cn('flex flex-col gap-5 px-3 pb-3 pt-4 sm:px-4 sm:py-4', embedSrc ? 'xl:col-span-2' : 'sm:col-span-2 xl:col-span-5')}>
              <div>
                <div className="flex items-center gap-3">
                  <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-full border border-hero-accent-rule/30 bg-gradient-to-b from-card to-surface-3/60 shadow-[0_4px_10px_-6px_rgb(11_21_51_/_0.35)]">
                    <MapPin className="size-4 text-hero-accent-rule" />
                  </span>
                  <p className={LUXE_LABEL}>The venue</p>
                </div>
                <p className="mt-4 text-balance font-display text-fs-lg font-light text-hero-ink leading-snug xl:text-fs-xl">{name}</p>
                <span aria-hidden className="mt-3 block h-px w-10 bg-hero-accent-rule" />
                {(lines.length > 0 || cityLine) && (
                  <p className="mt-3 text-fs-sm text-hero-ink-soft leading-relaxed">
                    {[...lines, cityLine].filter(Boolean).join(', ')}
                  </p>
                )}
                {addr?.instructions?.trim() && (
                  <p className="mt-3 whitespace-pre-line border-t border-border/60 pt-3 text-fs-xs text-hero-ink-soft leading-relaxed">{addr.instructions}</p>
                )}
              </div>
              <div className="mt-auto space-y-3">
                {mapLinks.length > 0 && <AttachmentChips links={mapLinks} />}
                {directions && (
                  <a
                    href={directions}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="group inline-flex h-11 w-full items-center justify-center gap-2 rounded-[var(--radius-control)] bg-hero-ink text-fs-sm font-semibold text-ink-on-media shadow-[0_12px_24px_-14px_rgb(11_21_51_/_0.8)] transition-[opacity,transform] hover:opacity-90 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2"
                  >
                    <Navigation className="size-3.5 text-hero-accent-rule transition-transform group-hover:-translate-y-px group-hover:translate-x-px" aria-hidden />
                    Get directions
                  </a>
                )}
              </div>
            </div>
          </div>
        )}

        {hasOnline && online && (
          <div className={cn(LUXE_CARD, 'flex items-start gap-3.5 p-5 sm:p-6')}>
            <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-control border border-hero-accent-rule/25 bg-surface-3/60">
              <Monitor className="size-4 text-hero-accent-rule" />
            </span>
            <div className="min-w-0">
              <p className="text-fs-sm font-medium text-hero-ink">Online via {platform}</p>
              {online.joinInstructions?.trim() && <p className="mt-1 whitespace-pre-line text-fs-xs text-hero-ink-soft leading-relaxed">{online.joinInstructions}</p>}
              {online.revealAfterRegistration
                ? <p className="mt-1 text-fs-xs text-hero-ink-soft">The joining link is shared after you register.</p>
                : online.meetingUrl?.trim() && (
                  <a href={online.meetingUrl} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex items-center gap-1 text-fs-xs font-medium text-action hover:underline">
                    Join link <ArrowUpRight className="size-3" aria-hidden />
                  </a>
                )}
            </div>
          </div>
        )}
      </div>
    </LuxeBlock>
  )
}

// ─── Organizer ──────────────────────────────────────────────────────────────────
const HOST_PILL = 'inline-flex h-10 items-center justify-center gap-2 rounded-pill border border-border/70 bg-card px-4 text-fs-sm font-medium text-hero-ink shadow-sm transition-colors hover:border-hero-accent-rule/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action max-sm:flex-1'
const SOCIAL_ICONS: Record<string, IconType> = {
  Instagram: FaInstagram, LinkedIn: FaLinkedinIn, Twitter: FaTwitter, Facebook: FaFacebookF, YouTube: FaYoutube,
}
export function OrganizerBlock({ organizer, supportEmail, supportPhone = '', showSocial = true }: {
  organizer: OrganizerInfo; supportEmail: string; supportPhone?: string; showSocial?: boolean
}) {
  const contact = resolveOrganizerContact({ supportEmail, organizerEmail: organizer.email, organizerPhone: organizer.phone })
  const website = organizer.website?.trim()
  // RD-CUSTOM-ORG-01 — the Organizer tab's contact phone is attendee-facing (the publish checklist
  // warns "No Contact Phone — attendees … have no way to reach you"), but it was only the THIRD
  // fallback of the Contact button behind two emails, the organizer email being required — so it
  // never appeared. It is now its own Call action, unless the Contact button already dials it or
  // "Good to know" already lists the same number as the support phone.
  const phone    = organizer.phone?.trim() || ''
  const showCall = !!phone && !contact.href.startsWith('tel:') && phone !== supportPhone.trim()
  const about   = organizer.bio?.trim() || organizer.tagline?.trim()
  // RD-CUSTOM-PUBLIC-01 — the organizer's social links (Organizer tab), honouring the
  // "Show social links" toggle. Every other template renders them; this one had dropped them.
  const s = organizer.social
  const socials = showSocial ? ([
    s?.instagram?.trim() && { label: 'Instagram', url: s.instagram.trim() },
    s?.linkedin?.trim()  && { label: 'LinkedIn',  url: s.linkedin.trim() },
    s?.twitter?.trim()   && { label: 'Twitter',   url: s.twitter.trim() },
    s?.facebook?.trim()  && { label: 'Facebook',  url: s.facebook.trim() },
    s?.youtube?.trim()   && { label: 'YouTube',   url: s.youtube.trim() },
  ].filter(Boolean) as { label: string; url: string }[]) : []
  // RD-CUSTOM-ORG-01 — "Event Hashtags" (Organizer tab, beside the social links) were saved and
  // never rendered. Shown with the social links, under the same "Show social links" toggle.
  const hashtags = showSocial
    ? [...new Set((s?.hashtags ?? []).map(h => (typeof h === 'string' ? h.trim().replace(/^#+/, '') : '')).filter(Boolean))]
    : []
  return (
    <LuxeBlock id="organizer" eyebrow="Hosted by" title={organizer.name}>
      {/* 2026-10-31 (owner: "improve this section — it is important"). ONE host card:
            · the head — a tinted band with the organizer's mark in a bronze-ringed frame, a
              "Your host" label and their words (or the invitation to get in touch);
            · the actions — Contact as the one filled button, Call and Website beside it;
            · the foot — "Follow" with each network's own icon, and the event hashtags. */}
      <div className={cn(LUXE_CARD, 'relative overflow-hidden')}>
        <div className="relative overflow-hidden bg-gradient-to-br from-surface-3/80 via-surface-3/30 to-card px-5 pb-5 pt-6 sm:px-7 sm:pb-6 sm:pt-7">
          <div aria-hidden className="pointer-events-none absolute -right-20 -top-24 size-56 rounded-full bg-hero-accent-rule/10 blur-3xl" />
          <div className="relative flex items-start gap-4 sm:gap-6">
            <span className="relative shrink-0 rounded-surface bg-card p-1.5 shadow-[0_14px_30px_-18px_rgb(11_21_51_/_0.55)] ring-1 ring-hero-accent-rule/35">
              <OrganizerLogo
                src={organizer.logoUrl}
                alt=""
                className="block size-14 rounded-control object-contain sm:size-[4.5rem]"
                loading="lazy"
                fallback={
                  <span aria-hidden className="flex size-14 items-center justify-center rounded-control bg-gradient-to-b from-surface-3/40 to-surface-3 font-display text-fs-3xl font-light text-hero-ink sm:size-[4.5rem]">
                    {organizer.name.trim().charAt(0).toUpperCase()}
                  </span>
                }
              />
            </span>
            <div className="min-w-0 flex-1 pt-0.5">
              <p className="flex items-center gap-2 text-[0.625rem] font-semibold uppercase tracking-[0.22em] text-hero-accent-rule">
                <span aria-hidden className="h-px w-5 bg-hero-accent-rule" />
                Your host
              </p>
              <p className={cn('mt-2 max-w-2xl', about ? BODY : 'font-display text-fs-lg font-light italic leading-snug text-hero-ink')}>
                {about || 'Questions about this event? Reach the organizer directly.'}
              </p>
            </div>
          </div>

          {(contact.href || website || showCall) && (
            <div className="relative mt-5 flex flex-wrap gap-2.5 sm:mt-6 sm:pl-[calc(4.5rem+0.75rem+1.5rem)]">
              {contact.href && (
                <a
                  href={contact.href}
                  className="group inline-flex h-10 items-center justify-center gap-2 rounded-pill bg-hero-ink px-5 text-fs-sm font-semibold text-ink-on-media shadow-[0_12px_24px_-14px_rgb(11_21_51_/_0.8)] transition-[opacity,transform] hover:opacity-90 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2 max-sm:flex-1"
                >
                  {contact.href.startsWith('tel:') ? <Phone className="size-3.5 text-hero-accent-rule" aria-hidden /> : <Mail className="size-3.5 text-hero-accent-rule" aria-hidden />}
                  Contact
                </a>
              )}
              {showCall && (
                <a href={`tel:${phone}`} aria-label={`Call ${organizer.name} on ${phone}`} className={HOST_PILL}>
                  <Phone className="size-3.5 text-hero-accent-rule" aria-hidden />
                  Call
                </a>
              )}
              {website && (
                <a href={website} target="_blank" rel="noopener noreferrer" className={HOST_PILL}>
                  <Globe className="size-3.5 text-hero-accent-rule" aria-hidden />
                  Website
                  <ArrowUpRight className="size-3 text-hero-ink-soft" aria-hidden />
                </a>
              )}
            </div>
          )}
        </div>

        {(socials.length > 0 || hashtags.length > 0) && (
          <div className="flex flex-col gap-3 border-t border-border/60 bg-surface-3/40 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-7">
            {socials.length > 0 && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <span className="text-[0.625rem] font-semibold uppercase tracking-[0.22em] text-hero-eyebrow">Follow</span>
                <ul aria-label={`${organizer.name} on social media`} className="flex flex-wrap gap-2">
                  {socials.map(soc => {
                    const Icon = SOCIAL_ICONS[soc.label] ?? Globe
                    return (
                      <li key={soc.label}>
                        <a
                          href={soc.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex h-8 items-center gap-1.5 rounded-pill border border-border/70 bg-card pl-2 pr-3 text-fs-xs font-medium text-hero-ink-soft shadow-sm transition-colors hover:border-hero-accent-rule/50 hover:text-hero-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action"
                        >
                          <span aria-hidden className="flex size-5 items-center justify-center rounded-full bg-hero-ink text-ink-on-media">
                            <Icon className="size-2.5" />
                          </span>
                          {soc.label}
                        </a>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
            {hashtags.length > 0 && (
              <p className="flex flex-wrap gap-x-2.5 gap-y-1 text-fs-xs font-semibold text-hero-accent-rule">
                {hashtags.map(h => <span key={h}>#{h}</span>)}
              </p>
            )}
          </div>
        )}
      </div>
    </LuxeBlock>
  )
}

// ─── Gallery ────────────────────────────────────────────────────────────────────
export function GalleryBlock({ items }: { items: GalleryItem[] }) {
  const images = (items ?? []).filter(g => g?.enabled !== false && g?.url?.trim() && (!g.type || g.type === 'image' || g.type === 'poster' || g.type === 'banner' || g.type === 'drone'))
  if (images.length === 0) return null
  // RD-CUSTOM-AUDIT-02 — every image the organizer added (up to 6 uploaded + 20 by URL). This
  // used to stop at the first six, silently dropping the rest; they are lazy-loaded.
  // 2026-10-31: a count-aware bento wall with an in-page viewer (CustomGallery, a client island).
  return (
    <LuxeBlock
      id="gallery"
      eyebrow="Gallery"
      title="Moments"
      aside={images.length > 1 ? <p className="text-fs-xs font-medium tabular-nums text-hero-ink-soft">{images.length} photographs</p> : undefined}
    >
      <CustomGallery
        photos={images.map(g => ({ id: g.id, url: g.url, thumb: g.thumbnail?.trim() || g.url, title: g.title?.trim() || '' }))}
      />
    </LuxeBlock>
  )
}

// ─── Sponsors ───────────────────────────────────────────────────────────────────
export function SponsorsBlock({ sponsors }: { sponsors: Sponsor[] }) {
  const list = (sponsors ?? [])
    .filter(s => s?.enabled !== false && (s?.name?.trim() || s?.logoUrl?.trim()))
    .sort((a, b) => (a.displayOrder ?? a.order) - (b.displayOrder ?? b.order))
  if (list.length === 0) return null
  // 2026-10-31 (owner: "next level"). Partner plaques: the logo (or a monogram and the name) on
  // a quiet card, the tier in small caps above it, a lift and bronze edge on hover when it links.
  return (
    <LuxeBlock id="sponsors" eyebrow="Partners" title="With the support of">
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {list.map(s => {
          const tier = s.tier ? SPONSOR_TIER_LABELS[s.tier] : ''
          const inner = (
            <>
              {tier && <span className="text-[0.5625rem] font-semibold uppercase tracking-[0.2em] text-hero-accent-rule">{tier}</span>}
              <span className="flex h-12 w-full items-center justify-center">
                {s.logoUrl?.trim()
                  // eslint-disable-next-line @next/next/no-img-element
                  ? <img src={s.logoUrl} alt={s.name} className="max-h-12 w-auto max-w-full object-contain" loading="lazy" />
                  : (
                    <span className="flex min-w-0 items-center gap-2.5">
                      <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-full border border-hero-accent-rule/30 bg-surface-3/60 font-display text-fs-md text-hero-ink">
                        {s.name.trim().charAt(0).toUpperCase()}
                      </span>
                      <span className="min-w-0 text-left font-display text-fs-sm leading-tight text-hero-ink">{s.name}</span>
                    </span>
                  )}
              </span>
            </>
          )
          const box = 'flex h-28 flex-col items-center justify-center gap-2.5 px-4 text-center'
          return (
            <li key={s.id}>
              {s.website?.trim()
                ? <a href={s.website} target="_blank" rel="noopener noreferrer" className={cn(LUXE_CARD, box, 'transition-[border-color,transform,box-shadow] duration-300 hover:-translate-y-0.5 hover:border-hero-accent-rule/50 motion-reduce:hover:translate-y-0')}>{inner}</a>
                : <div className={cn(LUXE_CARD, box)}>{inner}</div>}
            </li>
          )
        })}
      </ul>
    </LuxeBlock>
  )
}

// ─── Good to know ───────────────────────────────────────────────────────────────
export function EssentialsBlock({ language, dressCode, timezone, refundWindow, refundPolicyUrl, termsUrl, privacyPolicyUrl, faqUrl, supportEmail, supportPhone }: {
  language: string; dressCode: string; timezone?: string
  refundWindow?: RefundWindow | null; refundPolicyUrl: string
  /** RD-CUSTOM-PUBLIC-01 — the Organizer tab's policy / FAQ links; the template had dropped them. */
  termsUrl?: string; privacyPolicyUrl?: string; faqUrl?: string
  supportEmail: string; supportPhone: string
}) {
  const refunds = refundWindow && !refundWindow.useExternalPolicyUrl ? refundLines(refundWindow) : []
  const rows: { label: string; lines: string[]; href?: string }[] = [
    language?.trim()  ? { label: 'Language',   lines: [languageLabel(language.trim())] } : null,
    dressCode?.trim() ? { label: 'Dress code', lines: [dressCode.trim()] } : null,
    timezone?.trim()  ? { label: 'Timezone',   lines: [timezoneLabel(timezone.trim())] } : null,
    refunds.length    ? { label: 'Refunds',    lines: refunds } : null,
    !refunds.length && refundPolicyUrl?.trim() ? { label: 'Refunds', lines: ['Read the refund policy'], href: refundPolicyUrl.trim() } : null,
    termsUrl?.trim()         ? { label: 'Terms',   lines: ['Read the terms & conditions'], href: termsUrl.trim() } : null,
    privacyPolicyUrl?.trim() ? { label: 'Privacy', lines: ['Read the privacy policy'],     href: privacyPolicyUrl.trim() } : null,
    faqUrl?.trim()           ? { label: 'FAQ',     lines: ['Read the full FAQ'],           href: faqUrl.trim() } : null,
    supportEmail?.trim() ? { label: 'Email', lines: [supportEmail.trim()], href: `mailto:${supportEmail.trim()}` } : null,
    supportPhone?.trim() ? { label: 'Phone', lines: [supportPhone.trim()], href: `tel:${supportPhone.trim()}` } : null,
  ].filter(Boolean) as { label: string; lines: string[]; href?: string }[]
  if (rows.length === 0) return null

  // 2026-10-31 (owner: "improve — nice and luxury"). Each essential is its own small card: a
  // bronze-edged medallion with the subject's icon, the small-caps label, the value. A row that
  // links (policy, FAQ, email, phone) shows an arrow that nudges on hover.
  return (
    <LuxeBlock id="event-info" eyebrow="Essentials" title="Good to know">
      <dl className="grid gap-3 sm:grid-cols-2">
        {rows.map((r, i) => {
          const Icon = ESSENTIAL_ICONS[r.label] ?? CircleHelp
          return (
            <div
              key={r.label}
              className={cn(
                LUXE_CARD, 'group flex min-w-0 items-start gap-4 px-5 py-4 transition-[border-color,box-shadow] duration-300 hover:border-hero-accent-rule/40 sm:px-6 sm:py-5',
                // A lone final card spans the row so the grid never ends on an empty half.
                i === rows.length - 1 && rows.length % 2 === 1 && 'sm:col-span-2',
              )}
            >
              <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-full border border-hero-accent-rule/30 bg-gradient-to-b from-card to-surface-3/60 shadow-[0_4px_10px_-6px_rgb(11_21_51_/_0.35)]">
                <Icon className="size-4 text-hero-accent-rule" />
              </span>
              <div className="min-w-0 flex-1 pt-0.5">
                <dt className={LUXE_LABEL}>{r.label}</dt>
                {r.lines.map((line, j) => (
                  <dd key={j} className="mt-1.5 break-words text-fs-sm font-medium text-hero-ink leading-snug">
                    {r.href
                      ? (
                        <a href={r.href} target={r.href.startsWith('http') ? '_blank' : undefined} rel="noopener noreferrer" className="inline-flex items-center gap-1 underline-offset-4 hover:text-action hover:underline">
                          {line}
                          <ArrowUpRight className="size-3.5 shrink-0 text-hero-accent-rule transition-transform group-hover:-translate-y-px group-hover:translate-x-px" aria-hidden />
                        </a>
                      )
                      : line}
                  </dd>
                ))}
              </div>
            </div>
          )
        })}
      </dl>
    </LuxeBlock>
  )
}

const ESSENTIAL_ICONS: Record<string, LucideIcon> = {
  Language: Languages, 'Dress code': Shirt, Timezone: Clock3, Refunds: RotateCcw,
  Terms: FileText, Privacy: ShieldCheck, FAQ: CircleHelp, Email: Mail, Phone: Phone,
}

// ─── FAQ ────────────────────────────────────────────────────────────────────────
export function FaqBlock({ items }: { items: FaqItem[] }) {
  const list = (items ?? [])
    .filter(f => f?.enabled !== false && f?.question?.trim() && f?.answer?.trim())
    .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0))
  if (list.length === 0) return null
  return (
    <LuxeBlock id="faq" eyebrow="Questions" title="Frequently asked">
      <div className={cn(LUXE_CARD, 'divide-y divide-border/60')}>
        {list.map(f => (
          <details key={f.id} className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 px-5 py-4 text-fs-sm font-medium text-hero-ink transition-colors hover:bg-surface-3/30 sm:px-6 [&::-webkit-details-marker]:hidden">
              {f.question}
              <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-full border border-hero-accent-rule/30 transition-colors group-open:bg-surface-3/70">
                <Plus className="size-3.5 text-hero-accent-rule transition-transform duration-200 group-open:rotate-45" />
              </span>
            </summary>
            <div className="-mt-1 px-5 pb-5 sm:px-6">
              <p className={cn('whitespace-pre-line', 'text-fs-sm text-hero-ink-soft leading-relaxed')}>{f.answer}</p>
              <AttachmentChips attachments={f.attachments} links={f.links} className="mt-3" />
            </div>
          </details>
        ))}
      </div>
    </LuxeBlock>
  )
}
