'use client'

// One attendee ticket card (moved verbatim out of app/attendee/tickets/page.tsx so it can be
// rendered in isolation by tests).
//
// P-1 C1(a): every CONFIRMED registration is a ticket, so a card can now arrive without a
// usable code (legacy or hand-edited data). Such a card shows a compact "unavailable" note
// and NO download action: the PDF route draws its QR from the code, so offering it would hand
// the attendee an invalid ticket. Cards with a code render exactly as before.
//
// M0: a VOIDED ticket (ticketValidity — fully refunded / cancelled; the gate refuses it) is
// excluded from the list server-side. Defence in depth: should one ever reach the card, it
// shows "not valid for entry" with NO code, NO download link and NO share action.
//
// M1-6: a valid ticket also links to its public ticket page ("View ticket & QR") — the QR is
// rendered THERE, under M0's rules; no QR data is sent to or drawn by the portal. The link
// appears only when the server sent ticketPageUrl (null when voided or the code is unusable)
// and only on the already-gated "available" branch.

//
// Team Registration 2.0 · Phase 7: a team MEMBER's own ticket names who, within which team; the leader's booking
// card carries the team's tickets. Both extras are passed in as `children` (rendered at the foot of the card), so
// every safeguard above applies to member tickets unchanged.
import type { ReactNode } from 'react'
import Link from 'next/link'
import { Ticket, Download, Calendar, AlertCircle, QrCode, Users } from 'lucide-react'
import { TimingBadge, fmtDate } from '@/components/attendee/ui'
import type { AttendeeTicket } from '@/lib/attendee/data'

const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40'

export function AttendeeTicketCard({ ticket: t, children }: { ticket: AttendeeTicket; children?: ReactNode }) {
  const voided    = t.voided === true
  const available = !voided && t.ticketCodeAvailable !== false && !!t.ticketCode && !!t.downloadUrl

  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4" data-testid={t.kind === 'member' ? 'attendee-member-ticket' : 'attendee-ticket'}>
      <div className="flex items-start gap-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/[0.08] text-primary"><Ticket className="size-4.5 size-[18px]" aria-hidden /></div>
        <div className="min-w-0">
          <p className="truncate text-[14px] font-semibold text-foreground">{t.eventName || 'Event'}</p>
          {(t.eventDate || t.eventTiming) && (
            <div className="mt-0.5 flex flex-wrap items-center gap-2">
              {t.eventDate && (
                <p className="flex items-center gap-1 text-[12.5px] text-muted-foreground">
                  <Calendar className="size-3.5" aria-hidden /> {fmtDate(t.eventDate)}
                </p>
              )}
              <TimingBadge timing={t.eventTiming} />
            </div>
          )}
          {/* Team Registration 2.0 · Phase 7 — a team member's OWN ticket: who, within which team */}
          {t.member && (
            <p className="mt-0.5 flex items-center gap-1 text-[12.5px] text-muted-foreground">
              <Users className="size-3.5" aria-hidden /> {t.member.name} · {t.member.teamName || 'Team'} · Member {t.member.memberIndex} of {t.member.teamSize}
            </p>
          )}
        </div>
      </div>
      {voided ? (
        <p className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12.5px] text-red-700" data-testid="ticket-voided">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          This ticket is not valid for entry.
        </p>
      ) : available ? (
        <>
          <div className="rounded-lg bg-muted/40 px-3 py-2 text-center">
            <p className="text-[10.5px] font-semibold uppercase tracking-widest text-muted-foreground">{t.member ? 'Your Ticket Code' : 'Ticket Code'}</p>
            <p className="mt-0.5 font-mono text-[16px] font-bold tracking-[0.12em] text-foreground">{t.ticketCode}</p>
          </div>
          <div className="flex flex-col gap-2">
            <a href={t.downloadUrl!} target="_blank" rel="noopener noreferrer"
              aria-label={`Download ticket for ${t.eventName || 'this event'} (PDF, opens in a new tab)`}
              className={`inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2 text-[13.5px] font-semibold text-primary-foreground shadow-sm transition-opacity hover:opacity-90 ${FOCUS_RING}`}
              style={{ backgroundImage: 'var(--primary-gradient)' }}>
              <Download className="size-4" aria-hidden /> Download Ticket
            </a>
            {t.ticketPageUrl && (
              <Link href={t.ticketPageUrl} data-testid="ticket-page-link"
                aria-label={`View ticket and QR code for ${t.eventName || 'this event'}`}
                className={`inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-card px-4 py-2 text-[13.5px] font-semibold text-foreground transition-colors hover:bg-muted ${FOCUS_RING}`}>
                <QrCode className="size-4" aria-hidden /> View ticket &amp; QR
              </Link>
            )}
          </div>
        </>
      ) : (
        <p className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-[12.5px] text-muted-foreground" data-testid="ticket-code-unavailable">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          Ticket code unavailable — contact the organizer.
        </p>
      )}
      {children}
    </div>
  )
}
