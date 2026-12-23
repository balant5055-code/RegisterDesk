// GET /api/tickets/[registrationId]/members/[memberId]/pdf — Team Registration 2.0 · Phase 7.
//
// ONE team member's own ticket PDF: that member's name, team, position, own ticket code and own QR (which the gate
// resolves to that member only — Phase 5). Same renderer, same rate limit, same voiding rule as the booking's ticket.
//
// Authorization (lib/tickets/memberTickets):
//   • ?token= the BOOKING's ticket token (the leader holds every member's ticket), or that MEMBER's own token;
//   • or a Firebase ID token of the event's organizer.
// The member must belong to the registration in the URL — a token for one booking never opens another's members.
// Flag off, unknown ids, a member of another booking: 404, indistinguishable.

import { NextRequest, NextResponse } from 'next/server'
import { adminAuth } from '@/lib/firebase/admin'
import { getClientIp } from '@/lib/rateLimit'
import { RATE_POLICY, checkPolicy } from '@/lib/rateLimit/policies'
import { getEventBySlug } from '@/lib/firebase/firestore/events'
import { generateTicketPdf } from '@/lib/tickets/pdf'
import { brandedTicketPdfOrNull } from '@/lib/tickets/brandedTicket'
import { publicTicketAccess } from '@/lib/tickets/publicTicketAccess'
import { loadMemberTicket, memberTicketHolder } from '@/lib/tickets/memberTickets'
import type { EventDetailsDraft } from '@/components/wizard/eventDetailsConfig'

type Ctx = { params: Promise<{ registrationId: string; memberId: string }> }

function fmt(dateStr: string): string {
  if (!dateStr) return ''
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' })
}

export async function GET(req: NextRequest, context: Ctx): Promise<NextResponse> {
  const { registrationId, memberId } = await context.params

  const rl = checkPolicy(getClientIp(req), RATE_POLICY.pdfDownload)
  if (rl.limited) return NextResponse.json({ error: 'Too many requests. Please try again later.' },
    { status: 429, headers: { 'Retry-After': String(rl.retryAfter) } })

  const t = await loadMemberTicket(registrationId, memberId)
  if (!t.ok) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const token = req.nextUrl.searchParams.get('token') ?? ''
  let authed = memberTicketHolder(registrationId, memberId, token) !== null
  if (!authed && !token) {
    const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '')
    if (bearer) {
      try { authed = (await adminAuth.verifyIdToken(bearer)).uid === t.reg.organizerUid } catch { authed = false }
    }
  }
  if (!authed) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const event = await getEventBySlug(t.reg.eventSlug)
  const ed = event?.eventDetails as EventDetailsDraft | undefined
  const startDate = ed?.schedule?.startDate ?? ''
  const startTime = ed?.schedule?.startTime ?? ''
  const venueName = ed?.venue?.type === 'online' ? (ed?.venue?.online?.platform ?? 'Online') : (ed?.venue?.physical?.name ?? '')
  const venueCity = ed?.venue?.type !== 'online' ? (ed?.venue?.physical?.city ?? '') : ''
  const venue = [venueName, venueCity].filter(Boolean).join(', ')
  const v = t.view

  // The organizer's design, for a valid ticket only; null (off, no usable logo…) keeps the standard one.
  const branded = publicTicketAccess(t.reg).usable && v.validity.valid ? await brandedTicketPdfOrNull(event, {
    qrValue: v.qrValue, ticketCode: v.ticketCode, eventName: v.eventName, attendeeName: v.name,
    passName: [v.passName, v.teamName].filter(Boolean).join(' · '), position: `Member ${v.memberIndex} of ${v.teamSize}`,
  }, { registrationId }) : null
  const pdf = branded ?? await generateTicketPdf({
    qrValue:        v.qrValue,
    ticketCode:     v.ticketCode,
    // RD-TICKET-PAYMENT — the registration id is no longer printed on a ticket.
    attendeeName:   v.name,
    // The team line rides in the pass row: the renderer is shared, and the member's place in the team is the point.
    passName:       `${v.passName} · ${v.teamName || 'Team'} · Member ${v.memberIndex} of ${v.teamSize}${v.role === 'leader' ? ' (leader)' : ''}`,
    eventName:      v.eventName,
    ...(startDate ? { eventDate: fmt(startDate) } : {}),
    ...(startTime ? { eventTime: startTime } : {}),
    ...(venue ? { venue } : {}),
    status:         v.validity.pdfStatus,
    voided:         v.validity.voided,
  })
  return new NextResponse(Buffer.from(pdf), {
    status: 200,
    headers: {
      'Content-Type':        'application/pdf',
      'Content-Disposition': `attachment; filename="ticket-${v.ticketCode}.pdf"`,
      'Cache-Control':       'no-store',
    },
  })
}
