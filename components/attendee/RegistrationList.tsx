'use client'

// M1-5 — the attendee Registrations list: a table from the `xl` breakpoint up (with the sidebar
// beside it, narrower screens cannot fit six columns), stacked cards below it (no horizontal
// scroll at 390px). M2-7 · #1: the table moved from `lg` to `xl` — at 1024–1279px the content area
// (≈720px) could not hold it — and it is fitted to the ≈854px content area at 1280/1440: tighter cell
// padding, an Event column that never collapses to one word per line, and the two row actions
// stacked so the Details action is always inside the table (no hidden horizontal scroll). Presentational only — the page owns loading,
// errors and pagination. Payment wording comes from lib/attendee/registrationDisplay (which
// only words what the server computed); the ticket link appears ONLY when the server sent a
// ticketPageUrl, i.e. when M0's validity rule says the ticket is valid.

import Link from 'next/link'
import { Ticket, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { StatusBadge, TimingBadge } from '@/components/attendee/ui'
import { registrationPaymentView, type Tone } from '@/lib/attendee/registrationDisplay'
import { attendeeDisplayDate, formatAttendeeDate } from '@/lib/attendee/paymentDate'
import type { AttendeeRegistration } from '@/lib/attendee/data'

const TONE: Record<Tone, string> = {
  ok:      'bg-accent-money-bg    text-accent-money-fg    ring-accent-money-fg/20',
  pending: 'bg-accent-pending-bg  text-accent-pending-fg  ring-accent-pending-fg/20',
  refund:  'bg-accent-critical-bg text-accent-critical-fg ring-accent-critical-fg/20',
  muted:   'bg-muted text-muted-foreground ring-border',
  unknown: 'bg-muted text-muted-foreground ring-border',
}
const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40'

function PaymentBadge({ label, tone }: { label: string; tone: Tone }) {
  return <span className={cn('inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1', TONE[tone])}>{label}</span>
}

function TicketLink({ r }: { r: AttendeeRegistration }) {
  if (!r.ticketPageUrl) return null
  return (
    <Link href={r.ticketPageUrl} aria-label={`View ticket for ${r.eventName || 'this event'}`}
      className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-[12px] font-medium text-foreground hover:bg-muted', FOCUS_RING)}>
      <Ticket className="size-3.5" aria-hidden /> View Ticket
    </Link>
  )
}

/** PAID_AT-2: the row's date — "Paid on" / "Payment confirmed" / "Registered" (lib/attendee/paymentDate), IST. */
function RowDate({ r }: { r: AttendeeRegistration }) {
  const d = attendeeDisplayDate(r)
  if (!d) return <span data-testid="registration-date">—</span>
  return (
    <span data-testid="registration-date" data-kind={d.kind}>
      <span className="block text-[11px] text-muted-foreground/80">{d.label}</span>
      <span>{formatAttendeeDate(d.iso)}</span>
    </span>
  )
}

/** M2-2: the registration's own detail page — every registration has one. */
function DetailsLink({ r }: { r: AttendeeRegistration }) {
  return (
    <Link href={`/attendee/registrations/${encodeURIComponent(r.registrationId)}`} data-testid="registration-details-link"
      aria-label={`View registration details for ${r.eventName || 'this event'}`}
      className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-[12px] font-medium text-foreground hover:bg-muted', FOCUS_RING)}>
      Details <ChevronRight className="size-3.5" aria-hidden />
    </Link>
  )
}

/** Desktop: the table. The ticket code sits under the event name so every column fits. */
export function RegistrationTable({ items }: { items: AttendeeRegistration[] }) {
  return (
    <div className="hidden overflow-x-auto rounded-2xl border border-border xl:block" data-testid="registrations-table">
      <table className="w-full text-[13.5px]">
        <caption className="sr-only">Your registrations, with payment and refund details</caption>
        <thead>
          <tr className="border-b border-border bg-muted/40 text-left text-[12px] font-semibold text-muted-foreground">
            <th scope="col" className="px-3 py-2.5">Event</th>
            <th scope="col" className="px-3 py-2.5">Status</th>
            <th scope="col" className="px-3 py-2.5">Date</th>
            <th scope="col" className="px-3 py-2.5 text-right">Amount</th>
            <th scope="col" className="px-3 py-2.5">Payment</th>
            <th scope="col" className="px-3 py-2.5 text-right">Action</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {items.map(r => {
            const pay = registrationPaymentView(r)
            return (
              <tr key={r.registrationId} className="hover:bg-muted/20">
                <td className="min-w-[12rem] px-3 py-3 font-medium text-foreground">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-words">{r.eventName || '—'}</span>
                    <TimingBadge timing={r.eventTiming} />
                  </div>
                  {r.ticketCode && <div className="mt-0.5 whitespace-nowrap font-mono text-[11.5px] font-normal text-muted-foreground"><span className="sr-only">Ticket code </span>{r.ticketCode}</div>}
                </td>
                <td className="px-3 py-3"><StatusBadge status={r.status} /></td>
                <td className="whitespace-nowrap px-3 py-3 text-muted-foreground"><RowDate r={r} /></td>
                {/* M2-7 · #1 — a rupee amount never wraps; a word ("Amount unavailable") may, so it cannot widen the column */}
                <td className="px-3 py-3 text-right font-semibold text-foreground">
                  <span className={pay.amount.startsWith('₹') ? 'whitespace-nowrap' : 'inline-block max-w-[6.5rem]'}>{pay.amount}</span>
                </td>
                <td className="max-w-[12rem] px-3 py-3">
                  <div className="flex flex-col items-start gap-1">
                    <PaymentBadge {...pay.status} />
                    {r.refundLine && <span className="text-[12px] text-muted-foreground" data-testid="refund-line">{r.refundLine}</span>}
                  </div>
                </td>
                <td className="whitespace-nowrap px-3 py-3 text-right">
                  <div className="flex flex-col items-end gap-1.5">
                    {r.ticketPageUrl ? <TicketLink r={r} /> : <><span className="text-[12px] text-muted-foreground/50" aria-hidden>—</span><span className="sr-only">No ticket</span></>}
                    <DetailsLink r={r} />
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/** Mobile: one card per registration, every field labelled, nothing wider than the screen. */
export function RegistrationCards({ items }: { items: AttendeeRegistration[] }) {
  return (
    <ul className="flex flex-col gap-3 xl:hidden" data-testid="registrations-cards" aria-label="Your registrations">
      {items.map(r => {
        const pay = registrationPaymentView(r)
        const date = attendeeDisplayDate(r)
        return (
          <li key={r.registrationId} className="min-w-0 rounded-2xl border border-border bg-card p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="break-words text-[14px] font-semibold text-foreground">{r.eventName || 'Event'}</h2>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <StatusBadge status={r.status} />
                  <TimingBadge timing={r.eventTiming} />
                </div>
              </div>
              <p className="shrink-0 text-right text-[15px] font-bold text-foreground">{pay.amount}</p>
            </div>
            {/* M2-7 · #7 — a FIXED label column: an `auto` column grew with the longest label ("Payment confirmed"),
                so that card's values sat further right than every other card's. Labels wrap at a space; values align. */}
            <dl className="mt-3 grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12.5px]">
              <dt className="text-muted-foreground">{date?.label ?? 'Registered'}</dt>
              <dd className="text-foreground" data-testid="registration-date" data-kind={date?.kind ?? 'none'}>{date ? formatAttendeeDate(date.iso) : '—'}</dd>
              <dt className="text-muted-foreground">Payment</dt>
              <dd className="flex flex-wrap items-center gap-1.5">
                <PaymentBadge {...pay.status} />
                {r.refundLine && <span className="text-muted-foreground" data-testid="refund-line">{r.refundLine}</span>}
              </dd>
              {r.ticketCode && (<>
                <dt className="text-muted-foreground">Ticket code</dt>
                <dd className="break-all font-mono text-foreground">{r.ticketCode}</dd>
              </>)}
            </dl>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {r.ticketPageUrl && <TicketLink r={r} />}
              <DetailsLink r={r} />
            </div>
          </li>
        )
      })}
    </ul>
  )
}
