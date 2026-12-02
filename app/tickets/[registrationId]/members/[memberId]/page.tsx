// /tickets/[registrationId]/members/[memberId]?token=… — Team Registration 2.0 · Phase 7.
//
// ONE team member's own ticket: their name, team, place in the team, own ticket code and own QR (the gate admits
// THIS person only — Phase 5). Opened with the booking's ticket token (the leader) or the member's own token
// (lib/tickets/memberTickets). Without a valid capability — or with the flag off, or for a member of another booking —
// the page does not exist. Validity is the parent booking's (the gate's rule): a refunded / cancelled booking, or a
// member no longer on the team, shows no scannable QR. No contact details, no money.

import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import Link from 'next/link'
import QRCode from 'qrcode'
import { Users, Download } from 'lucide-react'
import { EventUtilityLayout } from '@/components/marketing/layout/EventUtilityLayout'
import { loadMemberTicket, memberTicketHolder, memberTicketLinks } from '@/lib/tickets/memberTickets'

type PageProps = {
  params: Promise<{ registrationId: string; memberId: string }>
  searchParams: Promise<{ token?: string }>
}

export const metadata: Metadata = { title: 'Team member ticket – RegisterDesk', robots: { index: false, follow: false } }

export default async function MemberTicketPage({ params, searchParams }: PageProps) {
  const { registrationId, memberId } = await params
  const token = (await searchParams).token ?? ''
  const t = await loadMemberTicket(registrationId, memberId)
  if (!t.ok || !memberTicketHolder(registrationId, memberId, token)) notFound()
  const v = t.view
  const voided = v.validity.voided
  const qrSvg = voided ? '' : await QRCode.toString(v.qrValue, { type: 'svg', margin: 1, width: 220, color: { dark: '#000000', light: '#ffffff' } })
  const links = memberTicketLinks(registrationId, memberId, token)

  return (
    <EventUtilityLayout>
      <div className="h-full bg-muted font-sans">
        <div className="mx-auto w-full max-w-lg px-4 py-8 sm:py-12">
          {voided && (
            <div className="mb-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3" data-testid="member-ticket-void">
              <p className="text-[13px] font-semibold text-red-700">{v.validity.label}</p>
              <p className="mt-0.5 text-[12px] text-red-600">{v.validity.note ?? 'This ticket is not valid for entry.'}</p>
            </div>
          )}
          <div className={`overflow-hidden rounded-2xl border border-border bg-white shadow-md ${voided ? 'opacity-70' : ''}`} data-testid="member-ticket">
            <div className="bg-gradient-to-br from-[var(--action)]/30 via-[var(--action-end)]/20 to-transparent px-5 pb-4 pt-8">
              <h1 className="text-[20px] font-extrabold text-foreground">{v.eventName}</h1>
              <p className="mt-1 inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
                <Users className="size-4" aria-hidden /> {v.teamName || 'Team'} · Member {v.memberIndex} of {v.teamSize}{v.role === 'leader' ? ' (leader)' : ''}
              </p>
            </div>
            <div className="flex flex-col items-center gap-4 px-5 py-8">
              {voided ? (
                <div className="flex size-[248px] flex-col items-center justify-center rounded-xl border-2 border-dashed border-red-300 bg-red-50/50 p-4 text-center">
                  <p className="text-[14px] font-bold uppercase tracking-wide text-red-700">Not valid for entry</p>
                </div>
              ) : (
                <div className="overflow-hidden rounded-xl border border-border bg-white p-3.5 shadow-sm"
                  dangerouslySetInnerHTML={{ __html: qrSvg }} role="img" aria-label={`QR code for ticket ${v.ticketCode}`} />
              )}
              <div className="text-center">
                <p className="text-[18px] font-bold text-foreground">{v.name}</p>
                <p className="mt-2 font-mono text-[26px] font-bold tracking-[0.15em] text-foreground">{v.ticketCode}</p>
                <p className="mt-1 text-[11.5px] uppercase tracking-wider text-muted-foreground">Your own ticket code</p>
              </div>
            </div>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-4 border-t border-dashed border-border px-5 py-5">
              <div><dt className="text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">Pass</dt><dd className="mt-0.5 text-[13.5px] font-medium text-foreground">{v.passName}</dd></div>
              <div><dt className="text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">Status</dt><dd className="mt-0.5 text-[13.5px] font-medium text-foreground">{v.validity.label}</dd></div>
            </dl>
            <div className="border-t border-border bg-muted/20 px-5 py-3.5 text-center">
              <p className="text-[11px] text-muted-foreground">
                {voided ? 'This ticket is not valid for entry' : 'This ticket admits you only. Present this QR code or ticket code at the entry gate.'}
              </p>
            </div>
          </div>
          <div className="mt-5 flex flex-col items-center gap-3">
            {!voided && (
              <a href={links.pdfUrl} data-testid="member-ticket-pdf" className="inline-flex items-center gap-2 rounded-xl bg-action px-5 py-2.5 text-[13px] font-semibold text-action-foreground hover:opacity-90">
                <Download className="size-4" aria-hidden /> Download PDF
              </a>
            )}
            <Link href={`/events/${v.eventSlug}`} className="text-[13px] text-action hover:underline">&larr; Back to event page</Link>
          </div>
        </div>
      </div>
    </EventUtilityLayout>
  )
}
