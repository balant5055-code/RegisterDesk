// Team Registration 2.0 · Phase 7 — the team LEADER's view of every member's ticket, on the booking's ticket page.
//
// Shown only when teamMembersV2 is on and the booking is on the member model. Each member: name, place in the team,
// own ticket code, and links to their OWN ticket (page + PDF) carrying THAT member's capability — so the leader can
// forward each person exactly one ticket. Never anyone's email or phone.

import Link from 'next/link'
import { Users, Download } from 'lucide-react'
import { signMemberTicketToken, memberTicketLinks, type MemberTicketView } from '@/lib/tickets/memberTickets'

export function TeamTickets({ registrationId, team }: { registrationId: string; team: MemberTicketView[] }) {
  return (
    <section aria-labelledby="team-tickets-h" data-testid="team-tickets" className="mt-6 overflow-hidden rounded-2xl border border-border bg-white shadow-sm">
      <div className="flex items-center gap-3 border-b border-border px-5 py-4 sm:px-6">
        <Users className="size-5 shrink-0 text-action" aria-hidden />
        <div className="min-w-0">
          <h2 id="team-tickets-h" className="text-[14px] font-bold text-foreground">Team tickets</h2>
          <p className="text-[12px] text-muted-foreground">
            Every team member has their own ticket and QR code. Each checks in individually — share each person their own ticket.
          </p>
        </div>
      </div>
      <ul className="divide-y divide-border">
        {team.map(m => {
          const links = memberTicketLinks(registrationId, m.memberId, signMemberTicketToken(m.memberId))
          return (
            <li key={m.memberId} data-testid="team-ticket-row" className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 sm:px-6">
              <div className="min-w-0">
                <p className="truncate text-[13.5px] font-semibold text-foreground">{m.name}</p>
                <p className="text-[12px] text-muted-foreground">
                  Member {m.memberIndex} of {m.teamSize}{m.role === 'leader' ? ' · leader' : ''} · <span className="font-mono">{m.ticketCode}</span>
                  {!m.validity.valid && <span className="font-semibold text-red-600"> · {m.validity.label}</span>}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Link href={links.pageUrl} className="rounded-lg border border-border px-3 py-1.5 text-[12px] font-semibold text-foreground hover:bg-muted">
                  Open ticket
                </Link>
                <a href={links.pdfUrl} className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-[12px] font-semibold text-foreground hover:bg-muted">
                  <Download className="size-3.5" aria-hidden /> PDF
                </a>
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
