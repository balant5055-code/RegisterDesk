// RD-DOWNLOADS-01 · "Downloads" — the event page's two signposts to the attendee's own documents.
//
// Both destinations already exist and are the ONLY way to a ticket or certificate from the
// public event page:
//   • /events/[slug]/download-ticket  — ticket lookup (ticket ID + registered mobile, rate-limited)
//   • /events/[slug]/certificates     — Certificate Center (email / mobile / ticket code lookup)
// The links carry ONLY the event slug. Identity, ownership, revoked / replaced / deleted
// certificate rules and file access all stay on those pages and their APIs — nothing here
// fetches, generates or exposes a document, and opening either page consumes no credit.
//
// The section is ALWAYS shown (it does not wait for a certificate to exist: these are links
// to lookup pages, not to files). A destination only renders where the public may see the
// event — the Certificate Center 404s otherwise — so outside a public lifecycle state (the
// Super Admin pre-approval preview of a draft or pending event) each card is shown as
// unavailable instead of linking to a page that would 404.
//
// Presentational + directive-free, so server and client templates can both render it. Each
// template supplies its own classes (`DownloadCardStyles`) and section wrapper, so the cards
// keep that template's design rather than one shared look.

import Link from 'next/link'
import { Ticket, Award, ArrowRight, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { canExposePublicEvent } from '@/lib/events/publicVisibility'
import { downloadTicketHref } from './DownloadTicketLink'

export { downloadTicketHref }

export function certificateCenterHref(slug: string): string {
  return `/events/${encodeURIComponent(slug)}/certificates`
}

export const DOWNLOADS_SECTION_ID = 'downloads'
export const DOWNLOADS_UNAVAILABLE_NOTE = 'Available once this event is live.'

export type AttendeeDownloadId = 'ticket' | 'certificate'

export interface AttendeeDownloadItem {
  id:          AttendeeDownloadId
  title:       string
  description: string
  action:      string
  icon:        LucideIcon
  /** null ⇒ the destination is not reachable for this event right now; render the unavailable state. */
  href:        string | null
}

/** The two cards, in order. Pure — the destinations are decided here and nowhere else. */
export function attendeeDownloadItems(slug: string, lifecycleStatus: string | null | undefined): AttendeeDownloadItem[] {
  const live = !!slug && canExposePublicEvent(lifecycleStatus)
  return [
    {
      id: 'ticket', icon: Ticket,
      title:       'Download Ticket',
      description: 'Already registered? Enter your ticket ID and registered mobile number to get your ticket again.',
      action:      'Find my ticket',
      href:        live ? downloadTicketHref(slug) : null,
    },
    {
      id: 'certificate', icon: Award,
      title:       'Download Certificate',
      description: 'Look up your participation certificate with your email, mobile number or ticket code once the organizer issues it.',
      action:      'Find my certificate',
      href:        live ? certificateCenterHref(slug) : null,
    },
  ]
}

/** One template's look for the cards. Every key is a class string; none is required. */
export interface DownloadCardStyles {
  list?:        string
  card?:        string
  /** Added to `card` for a reachable destination (hover / focus affordances). */
  cardLink?:    string
  /** Added to `card` when the destination is unavailable. */
  cardOff?:     string
  iconWrap?:    string
  icon?:        string
  title?:       string
  description?: string
  action?:      string
  /** The unavailable note, in place of `action`. */
  note?:        string
}

export function AttendeeDownloadCards({ slug, lifecycleStatus, styles = {}, headingLevel = 'h3' }: {
  slug:             string
  lifecycleStatus:  string | null | undefined
  styles?:          DownloadCardStyles
  headingLevel?:    'h3' | 'h4'
}) {
  const s = styles
  const H = headingLevel
  return (
    <ul className={cn('grid gap-4 sm:grid-cols-2', s.list)}>
      {attendeeDownloadItems(slug, lifecycleStatus).map(item => {
        const Icon = item.icon
        const body = (
          <>
            <span aria-hidden className={cn('flex size-11 shrink-0 items-center justify-center rounded-full bg-action/10', s.iconWrap)}>
              <Icon className={cn('size-5 text-action', s.icon)} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <H className={cn('text-fs-md font-semibold leading-snug text-foreground', s.title)}>{item.title}</H>
              <span className={cn('mt-1 text-fs-sm leading-relaxed text-muted-foreground', s.description)}>{item.description}</span>
              {item.href ? (
                <span className={cn('mt-3 inline-flex items-center gap-1.5 text-fs-sm font-semibold text-action', s.action)}>
                  {item.action}
                  <ArrowRight aria-hidden className="size-4 shrink-0 transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" />
                </span>
              ) : (
                <span className={cn('mt-3 text-fs-xs font-medium text-muted-foreground', s.note)}>{DOWNLOADS_UNAVAILABLE_NOTE}</span>
              )}
            </span>
          </>
        )
        const base = cn('flex h-full min-w-0 items-start gap-4 rounded-panel border border-border bg-card p-5', s.card)
        return (
          <li key={item.id} className="min-w-0">
            {item.href ? (
              <Link
                href={item.href}
                data-attendee-download={item.id}
                className={cn(
                  base, 'group transition-[border-color,box-shadow] duration-200',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action/50 focus-visible:ring-offset-2',
                  s.cardLink,
                )}
              >
                {body}
              </Link>
            ) : (
              <div data-attendee-download={item.id} data-unavailable="true" aria-disabled="true" className={cn(base, 'opacity-70', s.cardOff)}>
                {body}
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}
