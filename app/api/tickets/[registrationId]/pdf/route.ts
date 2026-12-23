// GET /api/tickets/[registrationId]/pdf
//
// Generates a downloadable PDF ticket on-the-fly.
//
// Authorization (checked in order):
//   1. ?token=<hmac>  — HMAC-SHA256(TICKET_SECRET, registrationId) signed link.
//                       Generated server-side by the ticket page and email flows.
//   2. Authorization: Bearer <firebase-id-token>  — authenticated as the
//      registration owner (reg.uid === uid) or the event organizer
//      (reg.organizerUid === uid).
//
// There is no unauthenticated fallback: TICKET_SECRET is required at startup
// (lib/env.ts — the server does not boot without it), and a request that
// presents neither a valid signed token nor an authorized Firebase ID token
// is refused with 403. Knowing the registration id alone grants nothing.
//
// QR code is rendered as filled rectangles from the qrcode matrix so no canvas
// native module is needed.

import { NextRequest, NextResponse }   from 'next/server'
import { ticketValidity } from '@/lib/registrations/ticketValidity'
import { adminDb, adminAuth }           from '@/lib/firebase/admin'
import { getClientIp }                  from '@/lib/rateLimit'
import { RATE_POLICY, checkPolicy }     from '@/lib/rateLimit/policies'
import { getEventBySlug }               from '@/lib/firebase/firestore/events'
import { buildQrValue, verifyTicketToken } from '@/lib/tickets/generate'
import { generateTicketPdf } from '@/lib/tickets/pdf'
import { brandedTicketPdfOrNull, resolveOrganizerBranding, LOGO_WAIT_MS } from '@/lib/tickets/brandedTicket'
import { ticketTime } from '@/lib/tickets/ticketBranding'
import { ticketPaymentDetails } from '@/lib/tickets/ticketPayment'
import { publicTicketAccess, pdfStatusWord, TICKET_UNAVAILABLE } from '@/lib/tickets/publicTicketAccess'
import { isValidDocId }       from '@/lib/attendee/listCursor'
import type { RegistrationDocument }    from '@/lib/registrations/types'
import type { EventDetailsDraft }       from '@/components/wizard/eventDetailsConfig'

// ─── Helpers ──────────────────────────────────────────────────────────────────

const NO_STORE = { 'Cache-Control': 'no-store' } as const

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

function fmt(dateStr: string): string {
  if (!dateStr) return ''
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', {
    weekday: 'short', day: 'numeric', month: 'long', year: 'numeric',
  })
}

function toIso(val: unknown): string | null {
  if (!val) return null
  if (typeof val === 'object' && 'toDate' in (val as object)) {
    return (val as { toDate: () => Date }).toDate().toISOString()
  }
  return null
}

/** "17 Dec 2026" from a stored Timestamp, or '' — the one date style the ticket uses. */
function dayOf(val: unknown): string {
  const iso = toIso(val)
  return iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : ''
}

/**
 * RD-TICKET-PAYMENT — the organizer for the standard ticket's header: the event's organizer name, and the logo the
 * organizer-branded ticket already resolves (event logo, else the account's; PNG/JPEG checked). A missing or unusable
 * logo leaves the name alone; a missing name leaves the header to RegisterDesk. Never a reason to fail the ticket.
 */
async function headerOrganizer(event: unknown, name: string): Promise<{ name: string; logo: { bytes: Uint8Array; type: 'png' | 'jpeg' } | null } | null> {
  if (!name) return null
  try {
    const b = await resolveOrganizerBranding(event, LOGO_WAIT_MS.pdf)
    const m = b.ok ? /^data:image\/(png|jpeg);base64,(.+)$/.exec(b.organizer.logoDataUri) : null
    return { name, logo: m ? { bytes: new Uint8Array(Buffer.from(m[2], 'base64')), type: m[1] as 'png' | 'jpeg' } : null }
  } catch (err) {
    console.error('[tickets/pdf] organizer logo unavailable — name only:', err instanceof Error ? err.name : 'error')
    return { name, logo: null }
  }
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function GET(
  req:    NextRequest,
  context: { params: Promise<{ registrationId: string }> },
): Promise<NextResponse> {
  const { registrationId } = await context.params
  // M2-10 — a malformed id (".." , "__x__", over-long) made Firestore throw (500); it is simply not found.
  if (!isValidDocId(registrationId)) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  // Throttle on-the-fly PDF generation per client IP (CPU-exhaustion guard).
  const rl = checkPolicy(getClientIp(req), RATE_POLICY.pdfDownload)
  if (rl.limited) return NextResponse.json(
    { error: 'Too many requests. Please try again later.' },
    { status: 429, headers: { 'Retry-After': String(rl.retryAfter) } },
  )

  // ── Load registration ─────────────────────────────────────────────────────
  const regSnap = await adminDb.collection('registrations').doc(registrationId).get()
  if (!regSnap.exists) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const reg = regSnap.data() as RegistrationDocument
  // M2-10 — a stored document can lack the attendee block the type promises; never throw on it (no data is invented)
  if (!reg.attendee || typeof reg.attendee !== 'object') reg.attendee = { name: '' } as RegistrationDocument['attendee']

  // ── Authorization ─────────────────────────────────────────────────────────
  // Path 1: HMAC-signed token in query string (generated by signTicketToken).
  // Path 2: Firebase ID token — registration owner (reg.uid) or organizer.
  // Both paths require valid credentials; there is no unauthenticated fallback.
  const tokenParam = req.nextUrl.searchParams.get('token') ?? ''
  if (tokenParam) {
    if (!verifyTicketToken(registrationId, tokenParam)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    // Token verified — proceed
  } else {
    // Path 2: Firebase ID token (registration owner or organizer)
    const bearerToken = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '')
    let authed = false

    if (bearerToken) {
      try {
        const decoded = await adminAuth.verifyIdToken(bearerToken)
        const uid = decoded.uid
        authed = (reg.uid === uid) || (reg.organizerUid === uid)
      } catch {
        // Invalid token — fall through to 403
      }
    }

    if (!authed) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
  }

  // M2-10 — the shared public-ticket verdict (M0 + a usable ticket code). Decided only AFTER the
  // caller proved access, so the 409 below tells an unauthenticated caller nothing.
  const access = publicTicketAccess(reg)
  if (access.ticketCode === null) {
    // No ticket code: there is nothing truthful to print as a ticket. Neutral wording, no state.
    return NextResponse.json({ error: TICKET_UNAVAILABLE }, { status: 409, headers: NO_STORE })
  }
  // The QR payload is computed ONLY for a usable ticket (a non-usable one never carries one), and for a usable ticket it
  // is derived EXACTLY as before — byte-identical, so check-in is unaffected.
  const qrValue = access.usable ? (reg.ticket?.qrValue ?? buildQrValue(reg.eventSlug, registrationId, reg.ticketCode)) : ''
  const validity = ticketValidity(reg)

  // ── Load event ────────────────────────────────────────────────────────────
  // M2-10 — a registration without an event slug renders without schedule / venue instead of throwing
  const event    = isValidDocId(reg.eventSlug) ? await getEventBySlug(reg.eventSlug) : null
  const ed       = event?.eventDetails as EventDetailsDraft | undefined
  const startDate = ed?.schedule?.startDate ?? ''
  const startTime = ed?.schedule?.startTime ?? ''
  const venueType = ed?.venue?.type
  const venueName = venueType === 'online'
    ? (ed?.venue?.online?.platform ?? 'Online')
    : (ed?.venue?.physical?.name ?? '')
  const venueCity = venueType !== 'online' ? (ed?.venue?.physical?.city ?? '') : ''

  // Venue as one display string; the generator wraps it against real font metrics.
  const venueLabel = [venueName, venueCity].filter(Boolean).join(', ')

  const registeredOn = dayOf(reg.registeredAt)
  // RD-TICKET-PAYMENT — only what the stored, verified registration states (lib/tickets/ticketPayment); free → no section.
  const payment = ticketPaymentDetails(reg, dayOf(reg.paidAt))
  const organizerName = text(ed?.organizer?.name).trim()

  // ── Build PDF ─────────────────────────────────────────────────────────────
  // RD-TICKET-REDESIGN: the layout moved to lib/tickets/pdf.ts, mirroring how the receipt
  // PDF is organised. Same library, same sanitising discipline — not a second PDF system.
  // The route keeps what only the route can do: authorization, the bounded reads, and the
  // QR payload below, which is passed through byte-identical so check-in is unaffected.
  let pdfBytes: Uint8Array
  try {
    // The organizer's design, for a usable ticket only; null (off, no usable logo…) keeps the standard one.
    const branded = access.usable ? await brandedTicketPdfOrNull(event, {
      qrValue, ticketCode: access.ticketCode, eventName: text(reg.eventName), attendeeName: text(reg.attendee.name), passName: text(reg.passName),
    }, { registrationId, registeredOn }) : null
    pdfBytes = branded ?? await generateTicketPdf({
    qrValue,
    ticketCode:     access.ticketCode,
    // RD-TICKET-PAYMENT — the registration id is not printed on the ticket, so it is not passed.
    // M2-10 — stored documents can lack these; the generator omits an absent value, never prints "undefined"
    attendeeName:   reg.attendee.name ?? '',
    passName:       text(reg.passName),
    eventName:      text(reg.eventName),
    ...(startDate ? { eventDate: fmt(startDate) } : {}),
    // RD-TICKET-MOBILE — 12-hour "10:00 AM" (the wizard stores "10:00"; an older "05:00 AM" is printed as stored)
    ...(startTime ? { eventTime: ticketTime(startTime) } : {}),
    ...(venueLabel ? { venue: venueLabel } : {}),
    ...(registeredOn ? { registeredOn } : {}),
    // PL-A7 · P2-13 — the gate's verdict: a refunded / cancelled ticket prints its status and NO scannable QR.
    // M2-10 — and so does every other registration that is not a usable ticket (pending, rejected, waitlisted…).
    status:         pdfStatusWord(access, validity.pdfStatus),
    voided:         !access.usable,
    organizer:      await headerOrganizer(event, organizerName),
    payment,
    })
  } catch (err) {
    // Internal detail stays in the server log; the caller gets a generic answer.
    console.error('[tickets/pdf] generation failed:', err instanceof Error ? err.name : 'error')
    return NextResponse.json({ error: 'The ticket could not be generated. Please try again later.' }, { status: 500, headers: NO_STORE })
  }

  return new NextResponse(Buffer.from(pdfBytes), {
    status: 200,
    headers: {
      'Content-Type':        'application/pdf',
      'Content-Disposition': `attachment; filename="ticket-${access.ticketCode.replace(/[^A-Za-z0-9_-]/g, '') || 'download'}.pdf"`,
      'Cache-Control':       'no-store',
    },
  })
}
