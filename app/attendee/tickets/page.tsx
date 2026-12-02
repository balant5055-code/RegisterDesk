'use client'

import { useState } from 'react'
import { Mail } from 'lucide-react'
import {
  AttendeePageHeader, ListSkeleton, ErrorState, EmptyState, LoadMoreButton, useAttendeeList,
} from '@/components/attendee/ui'
import { AttendeeTicketCard } from '@/components/attendee/TicketCard'
import type { AttendeeTicket } from '@/lib/attendee/data'

export default function AttendeeTicketsPage() {
  const { items, loading, error, reload, loadMore, hasMore, loadingMore, loadMoreError } = useAttendeeList<AttendeeTicket>('/api/attendee/tickets')

  return (
    <div>
      <AttendeePageHeader title="Tickets" subtitle="Download tickets for your confirmed registrations." />

      {loading ? <ListSkeleton />
        : error ? <ErrorState message={error} onRetry={reload} />
        : !items || (items.length === 0 && !hasMore) ? <EmptyState title="No tickets yet" hint="Tickets appear here once a registration is confirmed." />
        : (
          <>
          {items.length === 0 && <EmptyState title="Nothing to show here yet" hint="Load more to keep looking through your older registrations." />}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {items.map(t => (
              // Team Registration 2.0 · Phase 7 — a member's own ticket, or the leader's booking with the team's tickets.
              <AttendeeTicketCard key={t.member ? t.member.memberId : t.registrationId} ticket={t}>
                {t.member && <EmailMyTicket memberId={t.member.memberId} initial={t.member.emailTicket} />}
                {t.team && t.team.length > 0 && <TeamList team={t.team} />}
              </AttendeeTicketCard>
            ))}
          </div>
          <LoadMoreButton hasMore={hasMore} loading={loadingMore} error={loadMoreError} onClick={loadMore} />
          </>
        )}
    </div>
  )
}

/** Phase 7 — the leader's booking: every member's own ticket. Names and codes only. */
function TeamList({ team }: { team: NonNullable<AttendeeTicket['team']> }) {
  return (
    <div data-testid="attendee-team-tickets" className="rounded-lg border border-border">
      <p className="border-b border-border px-3 py-2 text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">Team tickets</p>
      <ul className="divide-y divide-border">
        {team.map(m => (
          <li key={m.memberId} className="flex items-center justify-between gap-2 px-3 py-2">
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-medium text-foreground">{m.name}{m.role === 'leader' ? ' (you)' : ''}</span>
              <span className="text-[11.5px] text-muted-foreground">Member {m.memberIndex} of {m.teamSize} · <span className="font-mono">{m.ticketCode}</span>{!m.valid && ' · not valid'}</span>
            </span>
            <a href={m.downloadUrl} target="_blank" rel="noopener noreferrer" className="shrink-0 text-[12px] font-semibold text-primary hover:underline">PDF</a>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Phase 7 — the member's own consent, from this verified session, to receive their ticket by email. */
function EmailMyTicket({ memberId, initial }: { memberId: string; initial: 'opted_in' | 'available' }) {
  const [state, setState] = useState<'opted_in' | 'available' | 'sending' | 'error'>(initial)
  if (state === 'opted_in') {
    return <p data-testid="member-email-state" className="text-center text-[12px] text-muted-foreground">Ticket email requested — it will be sent to this address.</p>
  }
  return (
    <button type="button" data-testid="member-email-ticket" disabled={state === 'sending'}
      onClick={async () => {
        setState('sending')
        try {
          const res = await fetch(`/api/attendee/member-tickets/${encodeURIComponent(memberId)}/email`, { method: 'POST' })
          setState(res.ok ? 'opted_in' : 'error')
        } catch { setState('error') }
      }}
      className="inline-flex items-center justify-center gap-2 rounded-lg border border-border px-4 py-2 text-[13px] font-semibold text-foreground hover:bg-muted disabled:opacity-50">
      <Mail className="size-4" aria-hidden /> {state === 'error' ? 'Could not send — try again' : 'Email me this ticket'}
    </button>
  )
}
