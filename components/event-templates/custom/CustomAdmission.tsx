// Custom Event template — admission (compact).
//
// One row per pass: name, description and inclusions on the left; price and its single
// action on the right, divided by a hairline. A pass that is not on sale YET keeps full
// contrast and states when it opens — the legacy TicketSection faded it to 60%, which
// read as broken. Section id stays `tickets` so every in-page link still lands here.

import Link from 'next/link'
import { ArrowRight, Users, Clock, Lock, Ticket, KeyRound } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { marketingButton } from '@/lib/marketing/theme'
import type { PassAvailability } from '@/lib/registrations/types'
import type { PassPublic } from '@/components/event-templates/types'
import { buildRegisterHref } from '@/lib/events/registerHref'
import { TAX_INCLUSIVE_NOTE, FEES_ADDED_AT_CHECKOUT_NOTE } from '@/lib/pricing/copy'
import type { ResolvedMilestoneAlert } from '@/lib/events/milestoneAlerts'
import { benefitIcon } from '@/components/event-templates/shared/ui/framework'
import { formatINR, passDisplayPrice } from '@/components/event-templates/shared/utils/format'
import { resolveFeaturedPassId } from '@/components/event-templates/shared/utils/featuredPass'
import { formatBenefits } from '@/components/event-templates/shared/registration/benefitLabels'
import { passNotes } from '@/components/event-templates/shared/registration/challengeModel'
import { MilestoneNotice } from '@/components/event-templates/shared/registration/MilestoneNotice'
import { LuxeBlock, LUXE_CARD, formatSalesMoment } from './luxe'
import { visibleAdmissionPasses, type AdmissionState } from './admissionModel'

/**
 * A description pasted from a document keeps that document's hard line breaks, which break
 * mid-sentence here ("print your / ticket"). A single break INTO a lowercase word is a wrapped
 * sentence, so it is joined; blank lines and breaks before a capital, digit or bullet are kept.
 */
function reflow(text: string): string {
  return text.replace(/([^\r\n])\r?\n(?=[a-z])/g, '$1 ')
}

/** A punched notch in the page tint (layered exactly as the body draws it). */
function Notch({ className }: { className: string }) {
  return (
    <span aria-hidden className={cn('absolute z-10 size-6 overflow-hidden rounded-full border border-border/60 bg-background', className)}>
      <span className="block size-full bg-surface-3/35" />
    </span>
  )
}

function PassRow({ pass, slug, avail, isFreeEvent, featured, position }: {
  pass: PassPublic; slug: string; avail?: PassAvailability; isFreeEvent: boolean; featured: boolean; position: number
}) {
  const soldOut   = avail?.status === 'sold_out'
  const scheduled = pass.saleState === 'scheduled'
  const ended     = pass.saleState === 'ended'
  const onSale    = !soldOut && !scheduled && !ended
  const free      = isFreeEvent || pass.price === 0
  const benefits  = formatBenefits(pass.benefits, pass.customBenefits)
  const opens     = formatSalesMoment(pass.salesStartDate)
  const closes    = formatSalesMoment(pass.salesEndDate)
  // RD-CUSTOM-AUDIT-02 — the pass builder's early-bird and booking / policy settings. The price
  // shown was already the early-bird price, with nothing saying so or when it ends; the
  // per-booking limit and transfer / refund / waitlist / group flags were not shown at all.
  const display   = passDisplayPrice(pass)
  const earlyBird = !free && pass.earlyBirdEnabled === true && display < pass.price
  const ebEnds    = earlyBird ? formatSalesMoment(pass.earlyBirdEndDate) : ''
  const notes     = passNotes(pass)
  const lit       = featured && onSale

  // 2026-10-31 (owner: "improve — nice and luxury"). Each pass is an ADMISSION TICKET, the same
  // language as the registration card: the pass on the left (number, name, what it includes,
  // the booking notes), and the price on a tinted STUB behind a dashed perforation with punched
  // notches — beside it from sm, below it on phones.
  return (
    <article className={cn(
      LUXE_CARD, 'group relative grid overflow-hidden transition-[box-shadow,border-color] duration-300 sm:grid-cols-[minmax(0,1fr)_15.5rem]',
      'hover:shadow-[0_2px_4px_rgb(15_23_42_/_0.04),0_30px_60px_-36px_rgb(11_21_51_/_0.45)]',
      lit && 'border-action/35',
      !onSale && 'bg-card/80',
    )}>
      <span
        aria-hidden
        className={cn('absolute inset-x-0 top-0 h-1', !lit && 'bg-gradient-to-r from-hero-accent-rule/60 via-hero-accent-rule/25 to-transparent')}
        style={lit ? { backgroundImage: 'var(--action-gradient)' } : undefined}
      />

      {/* ── The pass */}
      <div className="min-w-0 px-5 pb-5 pt-6 sm:px-7 sm:pb-7 sm:pt-7">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[0.625rem] font-semibold uppercase tracking-[0.22em] text-hero-eyebrow">
            Pass {String(position + 1).padStart(2, '0')}
          </span>
          {lit && (
            <span className="rounded-pill px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-[0.16em] text-white shadow-sm" style={{ backgroundImage: 'var(--action-gradient)' }}>
              Recommended
            </span>
          )}
        </div>
        <h3 className="mt-2 font-display text-fs-xl font-light tracking-[-0.01em] text-hero-ink leading-snug sm:text-[1.625rem]">{pass.name}</h3>
        {pass.description?.trim() && (
          <p className="mt-2 max-w-prose whitespace-pre-line text-fs-sm text-hero-ink-soft leading-relaxed">{reflow(pass.description)}</p>
        )}

        {benefits.length > 0 && (
          <div className="mt-5">
            <p className="flex items-center gap-2 text-[0.625rem] font-semibold uppercase tracking-[0.2em] text-hero-eyebrow">
              <span aria-hidden className="h-px w-4 bg-hero-accent-rule" />
              Included
            </p>
            <ul className="mt-2.5 flex flex-wrap gap-2">
              {benefits.map(b => {
                const Icon = benefitIcon(b)
                return (
                  <li key={b} className="inline-flex items-center gap-1.5 rounded-pill border border-hero-accent-rule/25 bg-gradient-to-b from-card to-surface-3/50 py-1 pl-1.5 pr-3 text-fs-xs font-medium text-hero-ink shadow-[0_4px_10px_-8px_rgb(11_21_51_/_0.4)]">
                    <span aria-hidden className="flex size-5 items-center justify-center rounded-full bg-hero-accent-rule/12">
                      <Icon className="size-3 text-hero-accent-rule" />
                    </span>
                    {b}
                  </li>
                )
              })}
            </ul>
          </div>
        )}
        {notes.length > 0 && (
          <ul className="mt-4 space-y-1.5 text-fs-xs text-hero-ink-soft">
            {notes.map(n => (
              <li key={n} className="flex items-center gap-2">
                <span aria-hidden className="size-1 shrink-0 rotate-45 bg-hero-accent-rule" />
                {n}
              </li>
            ))}
          </ul>
        )}
        <MilestoneNotice alert={pass.milestoneAlert} />
      </div>

      {/* ── The stub */}
      <div className="relative flex flex-col justify-between gap-5 border-t-2 border-dashed border-border bg-gradient-to-b from-surface-3/60 to-surface-3/25 px-5 pb-5 pt-6 sm:border-l-2 sm:border-t-0 sm:px-6 sm:pb-6 sm:pt-7">
        <Notch className="-left-3 -top-3" />
        <Notch className="-right-3 -top-3 sm:-bottom-3 sm:-left-3 sm:right-auto sm:top-auto" />

        <div>
          <p className="text-[0.625rem] font-semibold uppercase tracking-[0.2em] text-hero-eyebrow">Admission</p>
          <p className="mt-2 font-display text-[2.25rem] font-light tabular-nums tracking-[-0.02em] text-hero-ink leading-none">
            {free ? 'Free' : formatINR(display)}
          </p>
          {earlyBird && (
            <p className="mt-2 text-fs-xs text-hero-ink-soft">
              <span className="sr-only">Regular price </span>
              <s className="tabular-nums">{formatINR(pass.price)}</s>
              {' · '}Early bird{ebEnds ? ` until ${ebEnds}` : ''}
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-1.5 text-fs-xs text-hero-ink">
            {pass.showRemainingSeats && avail?.remaining != null && onSale && (
              <p className="inline-flex items-center gap-1.5 rounded-pill bg-hero-accent-rule/10 px-2.5 py-1 font-medium">
                <Users className="size-3.5 shrink-0 text-hero-accent-rule" aria-hidden />
                {avail.remaining.toLocaleString('en-IN')} places left
              </p>
            )}
            {onSale && closes && (
              <p className="flex w-full items-start gap-1.5 pt-1 text-hero-ink-soft">
                <Clock className="mt-px size-3.5 shrink-0 text-hero-accent-rule" aria-hidden />
                Closes {closes}
              </p>
            )}
          </div>
        </div>

        {onSale ? (
          <Link
            href={buildRegisterHref(slug, pass.id)}
            className={cn(marketingButton({ emphasis: 'gradient', variant: 'primary', size: 'md' }), 'group/cta relative w-full gap-1.5 overflow-hidden')}
          >
            <span aria-hidden className="pointer-events-none absolute inset-y-0 -left-1/2 w-1/3 -skew-x-12 bg-white/25 opacity-0 transition-[left,opacity] duration-700 ease-out group-hover/cta:left-[120%] group-hover/cta:opacity-100 motion-reduce:hidden" />
            {free ? 'Register' : 'Get ticket'}
            <ArrowRight className="size-3.5 transition-transform group-hover/cta:translate-x-0.5" aria-hidden />
          </Link>
        ) : (
          <p role="status" className="rounded-[var(--radius-control)] border border-hero-accent-rule/40 bg-card px-3 py-2.5 text-center text-fs-sm font-semibold leading-snug text-hero-ink">
            {soldOut ? 'Sold out' : scheduled ? `Opens ${opens || 'soon'}` : 'Sales closed'}
          </p>
        )}
      </div>
    </article>
  )
}

export function CustomAdmission({ admission, passes, availability, slug, isFreeEvent, attendeePaysFees = false, registrationAccess = 'open', approvalRequired = false, eventMilestoneAlert }: {
  admission:    AdmissionState
  passes:       PassPublic[]
  availability: Record<string, PassAvailability>
  slug:         string
  isFreeEvent:  boolean
  /** RD-CUSTOM-PUBLIC-01 · fees are added at checkout — never claim "prices include taxes" then. */
  attendeePaysFees?: boolean
  /** RD-CUSTOM-AUDIT-03 · Access Control mode and manual approval — told to the attendee up front. */
  registrationAccess?: 'open' | 'invite_code' | 'approved_contacts'
  approvalRequired?: boolean
  eventMilestoneAlert?: ResolvedMilestoneAlert | null
}) {
  const visible    = visibleAdmissionPasses(passes, availability)
  const featuredId = resolveFeaturedPassId(visible)
  const anyPaid    = !isFreeEvent && visible.some(p => p.price > 0)

  return (
    <LuxeBlock
      id="tickets"
      eyebrow="Admission"
      title="Reserve your place"
      aside={admission.kind === 'open' && anyPaid
        ? <p className="text-fs-xs text-hero-ink-soft">{attendeePaysFees ? FEES_ADDED_AT_CHECKOUT_NOTE : TAX_INCLUSIVE_NOTE}</p>
        : undefined}
    >
      {admission.kind === 'closed' || admission.kind === 'soon' || admission.kind === 'link_only' || admission.kind === 'invite_only' ? (
        <div className={cn(LUXE_CARD, 'flex items-center gap-4 p-5 sm:p-6')}>
          <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-full border border-hero-accent-rule/30 bg-surface-3/60">
            {admission.kind === 'closed'
              ? <Lock className="size-4 text-hero-accent-rule" />
              : <Ticket className="size-4 text-hero-accent-rule" />}
          </span>
          <div>
            <p className="text-fs-md font-medium text-hero-ink">
              {admission.kind === 'closed' ? 'Registration is closed'
                : admission.kind === 'link_only' ? 'Registration is by direct link'
                : admission.kind === 'invite_only' ? 'Registration is by invitation'
                : 'Registration opens soon'}
            </p>
            <p className="mt-0.5 text-fs-sm text-hero-ink-soft">
              {admission.kind === 'closed' ? admission.message
                : admission.kind === 'link_only' ? 'Passes for this event are shared privately. Use the registration link you received from the organizer.'
                : admission.kind === 'invite_only' ? 'Passes for this event require an invitation. Use the link and invite code you received from the organizer.'
                : 'Passes for this event will be published shortly.'}
            </p>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* RD-CUSTOM-AUDIT-03 — how registration works here, before the attendee clicks through
              to a form that would otherwise be the first to say so. */}
          {(registrationAccess !== 'open' || approvalRequired) && (
            <ul className={cn(LUXE_CARD, 'relative space-y-1 py-3.5 pl-14 pr-5 text-fs-sm text-hero-ink-soft')}>
              <span aria-hidden className="absolute left-4 top-3 flex size-7 items-center justify-center rounded-full border border-hero-accent-rule/30 bg-surface-3/60">
                <KeyRound className="size-3.5 text-hero-accent-rule" />
              </span>
              {registrationAccess === 'invite_code' && <li>An invite code from the organizer is required to register.</li>}
              {approvalRequired && <li>Registrations are confirmed once the organizer approves them.</li>}
            </ul>
          )}
          <MilestoneNotice alert={eventMilestoneAlert} className="mt-0" />
          {visible.map((pass, i) => (
            <PassRow
              key={pass.id}
              position={i}
              pass={pass}
              slug={slug}
              avail={availability[pass.id]}
              isFreeEvent={isFreeEvent}
              featured={pass.id === featuredId}
            />
          ))}
        </div>
      )}
    </LuxeBlock>
  )
}
