import Link from 'next/link'
import { Lock, Ticket, Users, Clock, CheckCircle2, ShieldCheck, ArrowRight } from 'lucide-react'
import { buildRegisterHref } from '@/lib/events/registerHref'
import { cn } from '@/lib/utils/cn'
import { marketingButton } from '@/lib/marketing/theme'
import type { PassAvailability } from '@/lib/registrations/types'
import type { PassPublic } from '@/components/event-templates/types'
import { SectionWrapper } from '@/components/event-templates/shared/ui/SectionWrapper'
import { AvailabilityBadge } from '@/components/event-templates/shared/registration/AvailabilityBadge'
import { formatINR, formatDateShort, passDisplayPrice } from '@/components/event-templates/shared/utils/format'
import { organizerFeaturedPassId } from '@/components/event-templates/shared/utils/featuredPass'
import { TAX_INCLUSIVE_NOTE, FEES_ADDED_AT_CHECKOUT_NOTE } from '@/lib/pricing/copy'
import { MilestoneNotice } from './MilestoneNotice'
import { hiddenPassNotice, type HiddenPasses } from './hiddenPassNotice'
import { formatBenefits } from './benefitLabels'
import { DownloadTicketLink } from './DownloadTicketLink'
import type { ResolvedMilestoneAlert } from '@/lib/events/milestoneAlerts'

export function TicketSection({ passes, isFreeEvent, attendeePaysFees = false, slug, availability, eventMilestoneAlert, registrationOpen, closedMessage, hiddenPasses }: {
  passes:           PassPublic[]
  isFreeEvent:      boolean
  /** RD-CUSTOM-PUBLIC-01 · fees are added at checkout (server-resolved). Absent ⇒ false. */
  attendeePaysFees?: boolean
  slug:             string
  availability:     Record<string, PassAvailability>
  /** EVENT-TOTAL milestone, resolved server-side. Absent ⇒ nothing renders. */
  eventMilestoneAlert?: ResolvedMilestoneAlert | null
  registrationOpen: boolean
  closedMessage:    string
  /** RD-PRIVREG-01 — see EventDetailProps.hiddenPasses. Absent ⇒ none. */
  hiddenPasses?:    HiddenPasses
}) {
  const visiblePasses = passes.filter(p => {
    if (p.status === 'inactive') return false
    if (p.hideWhenSoldOut && availability[p.id]?.status === 'sold_out') return false
    return true
  })
  const notice = hiddenPassNotice(passes, hiddenPasses)
  // 03B.3: highlight the organizer's explicit featured pass; else the first pass (prior default).
  const flaggedId = organizerFeaturedPassId(visiblePasses)

  return (
    <SectionWrapper
      id="tickets"
      title={isFreeEvent ? 'Registration' : 'Ticket Categories'}
      subtitle={
        registrationOpen && !isFreeEvent && visiblePasses.length > 0
          ? (attendeePaysFees ? FEES_ADDED_AT_CHECKOUT_NOTE : TAX_INCLUSIVE_NOTE)
          : undefined
      }
    >
      {!registrationOpen ? (
        <div className="flex flex-col items-center gap-3 rounded-xl bg-muted/40 py-10 text-center">
          <Lock className="size-6 text-muted-foreground/40" aria-hidden />
          <div>
            <p className="text-sm font-bold text-foreground">Registrations Closed</p>
            <p className="mt-1 max-w-xs text-xs text-muted-foreground">
              {closedMessage || 'Registration is no longer available.'}
            </p>
          </div>
        </div>
      ) : visiblePasses.length === 0 ? (
        <div className="rounded-xl bg-muted/40 py-10 text-center">
          <Ticket className="mx-auto mb-2 size-8 text-muted-foreground/30" aria-hidden />
          <p className="text-sm font-bold text-foreground">{notice?.title ?? 'Registration Coming Soon'}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{notice?.body ?? 'Tickets will be available shortly.'}</p>
        </div>
      ) : (
        <>
          {/* EVENT-TOTAL milestone — one notice for the whole event, above the pass list. */}
          <MilestoneNotice alert={eventMilestoneAlert} className="mb-4 mt-0" />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {visiblePasses.map((pass, idx) => {
              const avail     = availability[pass.id]
              const soldOut   = avail?.status === 'sold_out'
              const scheduled = pass.saleState === 'scheduled'
              const ended     = pass.saleState === 'ended'
              const unavailable = soldOut || scheduled || ended
              const isPopular = (flaggedId ? pass.id === flaggedId : idx === 0) && visiblePasses.length > 1

              return (
                <div
                  key={pass.id}
                  className={cn(
                    'relative flex flex-col rounded-2xl border bg-card transition-all duration-200',
                    unavailable
                      ? 'border-border opacity-60'
                      : isPopular
                        ? 'border-action/50 shadow-[var(--shadow-brand-md)]'
                        : 'border-border hover:border-action/30 hover:shadow-[var(--shadow-md)]',
                  )}
                >
                  {isPopular && !unavailable && (
                    <div
                      className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full px-3 py-0.5 text-[10px] font-bold text-white"
                      style={{ backgroundImage: 'var(--action-gradient)' }}
                    >
                      Most Popular
                    </div>
                  )}

                  <div className="flex flex-1 flex-col p-4">
                    <div className="flex items-start justify-between gap-2">
                      <h4 className="text-sm font-bold text-foreground">{pass.name}</h4>
                      <AvailabilityBadge avail={avail} />
                    </div>

                    {pass.description && (
                      <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground line-clamp-2">
                        {pass.description}
                      </p>
                    )}

                    <div className="mt-3">
                      <p className={cn(
                        'text-xl font-bold leading-none tabular-nums',
                        isFreeEvent || pass.price === 0 ? 'text-emerald-600' : 'text-foreground',
                      )}>
                        {isFreeEvent || pass.price === 0 ? 'Free' : formatINR(passDisplayPrice(pass))}
                      </p>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      {pass.showRemainingSeats && avail?.remaining != null && !unavailable && (
                        <span className="flex items-center gap-1">
                          <Users className="size-3 shrink-0" aria-hidden />
                          {avail.remaining.toLocaleString('en-IN')} seats left
                        </span>
                      )}
                      {scheduled && pass.salesStartDate && (
                        <span className="flex items-center gap-1">
                          <Clock className="size-3 shrink-0" aria-hidden />
                          Starts {formatDateShort(pass.salesStartDate)}
                        </span>
                      )}
                      {pass.salesEndDate && !unavailable && (
                        <span className="flex items-center gap-1">
                          <Clock className="size-3 shrink-0" aria-hidden />
                          Ends {formatDateShort(pass.salesEndDate)}
                        </span>
                      )}
                    </div>

                    {/* Booking Milestone Alert — informational only; resolved server-side. */}
                    <MilestoneNotice alert={pass.milestoneAlert} />

                    {formatBenefits(pass.benefits).length > 0 && (
                      <ul className="mt-2.5 flex flex-col gap-1 border-t border-border/40 pt-2.5">
                        {formatBenefits(pass.benefits).map((b, i) => (
                          <li key={i} className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                            <CheckCircle2 className="size-3 shrink-0 text-action" aria-hidden />
                            {b}
                          </li>
                        ))}
                      </ul>
                    )}

                    <div className="flex-1" />

                    <div className="mt-3">
                      {unavailable ? (
                        <span className={cn(
                          marketingButton({ variant: 'outline', size: 'md' }),
                          'w-full cursor-not-allowed opacity-40',
                        )}>
                          {soldOut
                            ? 'Sold Out'
                            : scheduled
                              ? `Sales start ${pass.salesStartDate ? formatDateShort(pass.salesStartDate) : 'soon'}`
                              : 'Sales ended'}
                        </span>
                      ) : (
                        <Link
                          href={buildRegisterHref(slug, pass.id)}
                          className={cn(marketingButton({ emphasis: 'gradient', variant: 'primary', size: 'sm' }), 'w-full gap-1.5')}
                        >
                          Register Now
                          <ArrowRight className="size-3.5" aria-hidden />
                        </Link>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>

          <p className="mt-4 flex items-center justify-center gap-1 text-center text-[10.5px] text-muted-foreground">
            <ShieldCheck className="size-3.5 shrink-0 text-action/60" aria-hidden />
            Group discounts available for 10+ participants
          </p>
        </>
      )}

      {/* The way back to an existing ticket, shown whenever the event has passes, including
          once registration has closed (that is when people most need it). */}
      {visiblePasses.length > 0 && (
        <div className="mt-5 flex justify-center">
          <DownloadTicketLink slug={slug} />
        </div>
      )}
    </SectionWrapper>
  )
}
