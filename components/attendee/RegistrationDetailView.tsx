'use client'

// M2-2 — one registration's details for its attendee. Presentational only: it renders the
// AttendeeRegistrationDetailResponse the API built from the M2-1 service (an explicit allow-list
// with NO registration status) — nothing is re-derived, and nothing received is trusted blindly.
//
// Wording rules (M2-1 review conditions):
//   • payment: ONLY paymentStatusLabel for text and paymentTone for styling (re-checked here;
//     unknown → neutral) — the raw payment status is not in the response at all (review M-3);
//   • ticket:  the label re-checked against M0's known labels ("Status unavailable" otherwise —
//              review M-2) + the note ONLY if it is exactly one of the three approved, amount-
//              free sentences (lib/attendee/ticketNote); anything else — missing, an M0 note
//              with an amount, arbitrary text — shows "not currently valid" (reviews H-1/H-2).
//              The badge tone follows the same validated note. No arbitrary server text;
//   • no registration-status badge: the raw status (e.g. "confirmed" on a refunded
//     registration, or "pending_payment") is never shown — the ticket badge is the authority
//     (review M-1);
//   • the ticket page link appears ONLY when the service sent ticket.pageUrl (M0-gated);
//   • the event image / public link appear only when the service sent them (public events).
// M2-3 — the payment summary (original amount, INR, counted refunds, net, method, the ticket code as the attendee's
// reference) and the payment history from the response's `payment` (lib/attendee/paymentSummary) — never a payment /
// order id, gateway field, fee or organizer data. Refund history is M2-4.
// No QR data, no organizer data, no form answers.
// M2-7 — #5/#3: a refund line that needs one carries a fixed explanation (lib/attendee/refundConsistency.refundExplanation,
// keyed by the approved line text only — no figure is computed or re-derived here). #6: Refund history spans both columns
// on desktop and cards keep their natural height (no stretched empty card); mobile order is unchanged.

import Link from 'next/link'
import { ArrowLeft, Calendar, Clock, MapPin, Globe, QrCode, ExternalLink, Ticket, CreditCard, User, RotateCcw } from 'lucide-react'
import type { RefundEntryState, RefundEntryType, RefundDateKind } from '@/lib/attendee/refundHistory'
import { netIsStatable, refundExplanation, REFUND_TOTAL_UNAVAILABLE, type RefundTotalsState } from '@/lib/attendee/refundConsistency'
import { cn } from '@/lib/utils/cn'
import { TimingBadge, fmtDate } from '@/components/attendee/ui'
import { formatRupees, type Tone } from '@/lib/attendee/registrationDisplay'
import { attendeeTicketLabel, approvedTicketNote, ticketEntryStateFromNote, type TicketEntryState } from '@/lib/attendee/ticketNote'
import { safePaymentTone, type AttendeeRegistrationDetailResponse } from '@/lib/attendee/registrationDetailResponse'
import { attendeeDisplayDate, formatAttendeeDate } from '@/lib/attendee/paymentDate'

const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40'
const TONE: Record<Tone, string> = {
  ok:      'bg-accent-money-bg    text-accent-money-fg    ring-accent-money-fg/20',
  pending: 'bg-accent-pending-bg  text-accent-pending-fg  ring-accent-pending-fg/20',
  refund:  'bg-accent-critical-bg text-accent-critical-fg ring-accent-critical-fg/20',
  muted:   'bg-muted text-muted-foreground ring-border',
  unknown: 'bg-muted text-muted-foreground ring-border',
}

function Badge({ label, tone, testId }: { label: string; tone: Tone; testId?: string }) {
  return <span data-testid={testId} className={cn('inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1', TONE[tone])}>{label}</span>
}

function Section({ title, icon: Icon, className, children }: { title: string; icon: React.ElementType; className?: string; children: React.ReactNode }) {
  return (
    <section className={cn('min-w-0 rounded-2xl border border-border bg-card p-4 sm:p-5', className)} aria-labelledby={`sec-${title}`}>
      <h2 id={`sec-${title}`} className="mb-3 flex items-center gap-2 text-[13px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Icon className="size-4" aria-hidden /> {title}
      </h2>
      {children}
    </section>
  )
}

/** M2-3 — a received amount in paise, only when it is a safe non-negative integer. */
const paise = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (<>
    <dt className="text-[12.5px] text-muted-foreground">{label}</dt>
    <dd className="min-w-0 break-words text-[13.5px] text-foreground">{children}</dd>
  </>)
}

/** The badge tone follows the SAME entry state as the note: valid → ok, voided → refund (red), otherwise pending. */
const ENTRY_TONE: Record<TicketEntryState, Tone> = { valid: 'ok', voided: 'refund', invalid: 'pending' }

function locationLines(loc: NonNullable<AttendeeRegistrationDetailResponse['event']['location']>): string[] {
  const lines: string[] = []
  if (loc.type !== 'online') {
    const place = [loc.venueName, loc.address].filter(Boolean).join(', ')
    const area  = [loc.city, loc.state, loc.country].filter(Boolean).join(', ')
    if (place) lines.push(place)
    if (area) lines.push(area)
  }
  if (loc.type !== 'physical') lines.push(loc.onlinePlatform ? `Online · ${loc.onlinePlatform}` : 'Online')
  return lines
}

export function RegistrationDetailView({ detail: d }: { detail: AttendeeRegistrationDetailResponse }) {
  const payTone = safePaymentTone(d.paymentTone)       // styling only; the text shown is d.paymentStatusLabel
  const payDate = attendeeDisplayDate(d)                // PAID_AT-2 — re-validated; truthful label (lib/attendee/paymentDate)
  // M2-3 — the summary, re-checked here: amounts must be safe non-negative integers, history entries known shapes
  const pay = d.payment && typeof d.payment === 'object' ? d.payment : null
  const refunded = paise(pay?.refundedPaise) ?? 0
  // M2-5 — the server's cross-check of the M2-3 total against the M2-4 history; anything unrecognised is treated as
  // 'unverified' (no net stated, no line invented) — never as agreement
  const refundTotals: RefundTotalsState = (['consistent', 'legacy', 'unverified', 'mismatch'] as const).includes(d.refunds?.totals as RefundTotalsState) ? d.refunds.totals : 'unverified'
  const refundLine = typeof d.refunds?.line === 'string' && d.refunds.line ? d.refunds.line : (refundTotals === 'mismatch' ? REFUND_TOTAL_UNAVAILABLE : null)
  const refundWhy = refundExplanation(refundLine)          // M2-7 — fixed sentence for an approved line, else null
  const history = Array.isArray(pay?.history) ? pay!.history.filter(e => e && e.type === 'payment' && (e.state === 'completed' || e.state === 'pending')) : []
  // M2-4 — refund entries re-checked: known type + state only; a malformed date is dropped (never "Invalid Date")
  const refundsAvailable = d.refunds?.available === true
  const refundHistory = refundsAvailable && Array.isArray(d.refunds?.history)
    ? d.refunds.history
        .filter(r => r && (r.type === 'gateway' || r.type === 'manual') && REFUND_STATES.has(r.state))
        .map(r => {
          const date = typeof r.date === 'string' && Number.isFinite(Date.parse(r.date)) ? r.date : null
          const dateKind = date && (r.dateKind === 'requested' || r.dateKind === 'completed' || r.dateKind === 'failed') ? r.dateKind : null
          return { ...r, date: dateKind ? date : null, dateKind }
        })
    : []
  const s = d.event.schedule
  const timeText = s && (s.startTime || s.endTime) ? [s.startTime, s.endTime].filter(Boolean).join(' – ') + (s.timezone ? ` (${s.timezone})` : '') : null
  const dateText = s?.startDate ? (s.endDate && s.endDate !== s.startDate ? `${fmtDate(s.startDate)} – ${fmtDate(s.endDate)}` : fmtDate(s.startDate)) : null
  const location = d.event.location ? locationLines(d.event.location) : []

  return (
    <div className="flex flex-col gap-4" data-testid="registration-detail">
      <Link href="/attendee/registrations" className={cn('inline-flex w-fit items-center gap-1.5 rounded-md text-[13px] font-medium text-muted-foreground hover:text-foreground', FOCUS_RING)}>
        <ArrowLeft className="size-4" aria-hidden /> Back to registrations
      </Link>

      <div className="min-w-0">
        <h1 className="break-words text-[20px] font-bold tracking-tight text-foreground">{d.event.name || 'Registration'}</h1>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <TimingBadge timing={d.event.timing} />
        </div>
      </div>

      {d.event.imageUrl && (
        // eslint-disable-next-line @next/next/no-img-element -- remote organizer image; same pattern as the public event templates
        <img src={d.event.imageUrl} alt={`${d.event.name} event banner`} loading="lazy" decoding="async"
          className="aspect-[3/1] w-full rounded-2xl border border-border object-cover" data-testid="event-image" />
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-start">
        <Section title="Ticket" icon={Ticket}>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge label={attendeeTicketLabel(d.ticket?.label)} tone={ENTRY_TONE[ticketEntryStateFromNote(d.ticket?.note)]} testId="ticket-label" />
            </div>
            <p className="text-[12.5px] text-muted-foreground" data-testid="ticket-note">{approvedTicketNote(d.ticket?.note)}</p>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
              <Row label="Ticket code"><span className="break-all font-mono">{d.ticketCode ?? '—'}</span></Row>
              <Row label="Pass">{d.pass.name || '—'}</Row>
            </dl>
            {d.ticket.pageUrl && (
              <Link href={d.ticket.pageUrl} data-testid="ticket-page-link" aria-label={`View ticket and QR code for ${d.event.name || 'this event'}`}
                className={cn('inline-flex w-full items-center justify-center gap-2 rounded-lg border border-border bg-card px-4 py-2 text-[13.5px] font-semibold text-foreground transition-colors hover:bg-muted sm:w-fit', FOCUS_RING)}>
                <QrCode className="size-4" aria-hidden /> View ticket &amp; QR
              </Link>
            )}
          </div>
        </Section>

        <Section title="Event" icon={Calendar}>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
            {dateText && <Row label="Date"><span className="inline-flex items-center gap-1.5"><Calendar className="size-3.5 text-muted-foreground" aria-hidden />{dateText}</span></Row>}
            {timeText && <Row label="Time"><span className="inline-flex items-center gap-1.5"><Clock className="size-3.5 text-muted-foreground" aria-hidden />{timeText}</span></Row>}
            {location.length > 0 && (
              <Row label="Location">
                <span className="inline-flex items-start gap-1.5">
                  {d.event.location?.type === 'online' ? <Globe className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden /> : <MapPin className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
                  <span>{location.map(l => <span key={l} className="block">{l}</span>)}</span>
                </span>
              </Row>
            )}
            {!dateText && !timeText && location.length === 0 && <Row label="Details">Event details are not available.</Row>}
          </dl>
          {d.event.publicUrl && (
            <Link href={d.event.publicUrl} data-testid="event-page-link" aria-label={`View the ${d.event.name || 'event'} event page`}
              className={cn('mt-3 inline-flex items-center gap-1.5 rounded-md text-[13px] font-medium text-primary hover:underline', FOCUS_RING)}>
              View event page <ExternalLink className="size-3.5" aria-hidden />
            </Link>
          )}
        </Section>

        <Section title="Registration" icon={User}>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
            <Row label="Registered"><span data-testid="registered-date">{formatAttendeeDate(d.registeredAt)}</span></Row>
            <Row label="Name">{d.attendee.name || '—'}</Row>
            <Row label="Email"><span className="break-all">{d.attendee.email}</span></Row>
            {d.attendee.phone && <Row label="Phone">{d.attendee.phone}</Row>}
          </dl>
        </Section>

        <Section title="Payment" icon={CreditCard}>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
            <Row label="Status"><Badge label={d.paymentStatusLabel} tone={payTone} testId="payment-label" /></Row>
            {/* PAID_AT-2 — only a recorded payment time; a legacy registration shows its registration date above */}
            {payDate && payDate.kind !== 'registered' && (
              <Row label={payDate.label}><span data-testid="payment-date" data-kind={payDate.kind}>{formatAttendeeDate(payDate.iso)}</span></Row>
            )}
            {/* M2-3 — the summary: the ORIGINAL amount, kept apart from what was refunded (refund history is M2-4) */}
            {pay && pay.kind !== 'free' && (<>
              <Row label="Amount paid">
                <span data-testid="payment-amount">{paise(pay.amountPaise) !== null ? <>{formatRupees(paise(pay.amountPaise)!)}{pay.currency === 'INR' && <span className="ml-1 text-[11.5px] text-muted-foreground">INR</span>}</> : 'Amount unavailable'}</span>
              </Row>
              {/* M2-5 — the SAME refund line as the registrations list (server: lib/attendee/refundConsistency) */}
              {refundLine && (
                <Row label="Refunds">
                  <span data-testid="payment-refunds" data-totals={refundTotals}>{refundLine}</span>
                </Row>
              )}
              {paise(pay.netPaise) !== null && refunded > 0 && netIsStatable(refundTotals) && (
                <Row label="Net after refunds"><span data-testid="payment-net" className="font-semibold">{formatRupees(paise(pay.netPaise)!)}</span></Row>
              )}
              {typeof pay.methodLabel === 'string' && pay.methodLabel && <Row label="Method"><span data-testid="payment-method">{pay.methodLabel}</span></Row>}
              <Row label="Reference"><span className="font-mono" data-testid="payment-reference">{d.ticketCode ?? '—'}</span></Row>
            </>)}
          </dl>
          {refundWhy && pay && pay.kind !== 'free' && (
            <p className="mt-3 rounded-lg bg-muted/40 px-3 py-2 text-[12.5px] leading-relaxed text-muted-foreground" data-testid="refund-explanation">{refundWhy}</p>
          )}
          {pay && pay.kind !== 'free' && (
            <div className="mt-4 border-t border-border pt-3">
              <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Payment history</h3>
              {history.length === 0 ? (
                <p className="mt-2 text-[13px] text-muted-foreground" data-testid="payment-history-empty">No payment record is available for this registration.</p>
              ) : (
                <ol className="mt-2 flex flex-col gap-2" data-testid="payment-history">
                  {history.map((e, i) => (
                    <li key={i} className="flex items-start justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2" data-testid="payment-event" data-state={e.state}>
                      <span className="min-w-0">
                        <span className="block text-[13px] font-medium text-foreground">{e.state === 'pending' ? 'Awaiting payment' : 'Payment'}</span>
                        <span className="block text-[12px] text-muted-foreground">
                          {e.state === 'pending' ? 'Not yet received' : payDate ? `${payDate.label} ${formatAttendeeDate(payDate.iso)}` : '—'}
                        </span>
                      </span>
                      <span className="shrink-0 text-[13px] font-semibold text-foreground">{paise(e.amountPaise) !== null ? formatRupees(paise(e.amountPaise)!) : '—'}</span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}
        </Section>

        {/* M2-4 — refund history: separate from the payment history; each refund once, oldest first */}
        <Section title="Refund history" icon={RotateCcw} className="lg:col-span-2">
          {!refundsAvailable ? (
            <p className="text-[13px] text-muted-foreground" data-testid="refund-history-unavailable">Refund history is temporarily unavailable. Please try again later.</p>
          ) : refundHistory.length === 0 ? (
            <p className="text-[13px] text-muted-foreground" data-testid="refund-history-empty">
              {refundTotals === 'legacy' ? 'Details of earlier refunds are not available.' : 'No refunds for this registration.'}
            </p>
          ) : (
            <ol className="flex flex-col gap-2" data-testid="refund-history">
              {refundHistory.map((r, i) => {
                const st = REFUND_STATE[r.state]
                return (
                  <li key={i} className="rounded-lg bg-muted/40 px-3 py-2" data-testid="refund-entry" data-state={r.state} data-type={r.type}>
                    <div className="flex items-start justify-between gap-3">
                      <span className="min-w-0">
                        <span className="block text-[13px] font-medium text-foreground">{r.type === 'manual' ? 'Manual refund' : 'Online refund'}</span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-1.5">
                          <Badge label={st.label} tone={st.tone} />
                          {r.date && r.dateKind && <span className="text-[12px] text-muted-foreground" data-testid="refund-date">{REFUND_DATE_LABEL[r.dateKind]} {formatAttendeeDate(r.date)}</span>}
                        </span>
                      </span>
                      <span className="shrink-0 text-[13px] font-semibold text-foreground" data-testid="refund-amount">{paise(r.amountPaise) !== null && r.amountPaise! > 0 ? formatRupees(r.amountPaise!) : '—'}</span>
                    </div>
                    {st.note(r.type) && <p className="mt-1 text-[12px] text-muted-foreground" data-testid="refund-note">{st.note(r.type)}</p>}
                  </li>
                )
              })}
            </ol>
          )}
        </Section>
      </div>
    </div>
  )
}

/** M2-4 — attendee wording per refund state (truthful: only a completed refund is called completed). */
const REFUND_STATE: Record<RefundEntryState, { label: string; tone: Tone; note: (t: RefundEntryType) => string | null }> = {
  requested:    { label: 'Refund requested',  tone: 'pending', note: () => 'A direct refund has been requested. It has not been paid yet.' },
  processing:   { label: 'Refund processing', tone: 'pending', note: () => 'The payment provider has accepted this refund and is processing it.' },
  completed:    { label: 'Refund completed',  tone: 'ok',      note: t => (t === 'manual' ? 'Paid to you directly, outside the online payment.' : null) },
  failed:       { label: 'Refund failed',     tone: 'refund',  note: () => 'The payment provider could not complete this refund. No money was returned by this attempt.' },
  under_review: { label: 'Under review',      tone: 'unknown', note: () => 'Our team is reviewing this refund.' },
}
const REFUND_DATE_LABEL: Record<RefundDateKind, string> = { requested: 'Requested', completed: 'Completed', failed: 'Failed' }
const REFUND_STATES = new Set(Object.keys(REFUND_STATE))
