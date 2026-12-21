// /tickets/[registrationId]
//
// Public attendee ticket page.  Secured by the non-guessable UUID — knowing the URL is
// equivalent to presenting the ticket.  Shows no financial figures inline; a paid receipt
// is offered only as a signed, gated download (same trust model as the ticket PDF).

import type { Metadata }     from 'next'
import { notFound }          from 'next/navigation'
import Link                  from 'next/link'
import { Calendar, MapPin, Clock, Check } from 'lucide-react'
import QRCode                from 'qrcode'
// PL-A7 · P2-13 — the ticket's status and validity come from the entry gate's own rule
import { ticketValidity }      from '@/lib/registrations/ticketValidity'
// M2-10 — "may this registration be presented as a USABLE ticket?" (M0 + confirmed + a real ticket code; M0 unchanged)
import { publicTicketAccess, PUBLIC_TICKET_MESSAGE } from '@/lib/tickets/publicTicketAccess'
import { attendeeTicketLabel } from '@/lib/attendee/ticketNote'
import { isValidDocId }      from '@/lib/attendee/listCursor'
import { adminDb }           from '@/lib/firebase/admin'
import { getEventBySlug }    from '@/lib/firebase/firestore/events'
import { buildQrValue, signTicketToken } from '@/lib/tickets/generate'
import { signReceiptToken }  from '@/lib/receipts/token'
import { getCertificateByRegistrationId, getSettings, getTemplate } from '@/lib/certificates/firestore'
import { registrationCertificates } from '@/lib/certificates/registrationDownload'
import { CERTIFICATE_TYPE_LABELS } from '@/lib/certificates/constants'
import { defaultCertificateSettings } from '@/lib/certificates/types'
import { EventUtilityLayout } from '@/components/marketing/layout/EventUtilityLayout'
import { TicketActions, type TicketCalendar } from './TicketActions'
import { TicketSuccessBanner } from './TicketSuccessBanner'
import { TeamTickets }       from './TeamTickets'
import { loadTeamTickets }   from '@/lib/tickets/memberTickets'
import { bookingAccessAllowed } from '@/lib/tickets/bookingAccess'
import type { RegistrationDocument } from '@/lib/registrations/types'
import type { EventDetailsDraft }    from '@/components/wizard/eventDetailsConfig'
import { portableImageSrc } from '@/lib/utils/imageUrl'

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmt(dateStr: string | undefined | null): string {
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

// ─── Metadata ─────────────────────────────────────────────────────────────────

type PageProps = {
  params: Promise<{ registrationId: string }>
  /** `?success=1` is set by the post-registration CTA. Absent on a cold URL. */
  /** Final-audit B2 — `?token=` is the signed booking token a member-model booking's page requires. */
  searchParams: Promise<{ success?: string; token?: string }>
}

// RD-SEO-8A · SEO-19 — a ticket URL is a bearer link (see the header): it is shared, pasted into
// chats and unfurled into link previews. Its metadata therefore names NO person — no attendee
// name, email, phone or ticket code — in the title, description or any social tag (this page
// sets none of its own, so previews use the root layout's generic site card). Every branch,
// found or not, answers `noindex, nofollow`.
const TICKET_ROBOTS = { index: false, follow: false } as const
const TICKET_DESCRIPTION = 'An event ticket issued through RegisterDesk. Present the QR code or ticket ID at the entry gate.'
const TICKET_NOT_FOUND: Metadata = { title: 'Ticket Not Found – RegisterDesk', robots: TICKET_ROBOTS }

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { registrationId } = await params
  const { token } = await searchParams
  // M2-10 — a malformed id made Firestore throw (500); it is simply not found
  if (!isValidDocId(registrationId)) return TICKET_NOT_FOUND
  // A failed read gets the same not-found metadata (still noindex); the page body makes its own read.
  const snap = await adminDb.collection('registrations').doc(registrationId).get().catch(() => null)
  if (!snap?.exists) return TICKET_NOT_FOUND
  const reg = snap.data() as RegistrationDocument
  // Final-audit B2 — without the booking token a member-model booking's page names nobody, not even in its title.
  if (!bookingAccessAllowed(registrationId, reg as { memberModel?: unknown }, token)) {
    return { title: 'Team ticket – RegisterDesk', robots: { index: false, follow: false } }
  }
  // M2-10 — stored documents can lack fields the type promises: never throw, never print "undefined"
  const eventName = typeof reg.eventName === 'string' && reg.eventName ? reg.eventName : 'Event'
  return {
    title:       `Ticket – ${eventName} – RegisterDesk`,
    description: TICKET_DESCRIPTION,
    robots:      TICKET_ROBOTS,  // don't index individual tickets
  }
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function TicketPage({ params, searchParams }: PageProps) {
  const { registrationId } = await params
  // Presentation-only flag. It grants no access and is never trusted for anything:
  // the ticket renders identically with or without it.
  const justRegistered = (await searchParams).success === '1'
  const { token: bookingToken } = await searchParams   // final-audit B2

  // ── Load registration ─────────────────────────────────────────────────────
  // M2-10 — a malformed id made Firestore throw (500); it is the same generic not-found as a missing one
  if (!isValidDocId(registrationId)) notFound()
  const regSnap = await adminDb.collection('registrations').doc(registrationId).get()
  if (!regSnap.exists) notFound()

  const reg = regSnap.data() as RegistrationDocument
  // M2-10 — a stored document can lack the attendee block the type promises; never throw on it (nothing is invented)
  if (!reg.attendee || typeof reg.attendee !== 'object') reg.attendee = { name: '' } as RegistrationDocument['attendee']

  // M2-10 — the ONE verdict for this page and the PDF route: is this a USABLE entry ticket? Only then is a QR built,
  // the ticket offered for download, and the attendee told to present it. M0 decides voiding; this adds nothing to M0.
  const access = publicTicketAccess(reg)

  // ── Final-audit B2 — a TEAM booking's full ticket set needs the signed booking token ─────────────────────
  // Every member's own QR and ticket link carries this registration id, so for a member-model booking the id alone
  // must not open the lead's admitting QR, every teammate's ticket, or the receipt with the lead's contact details.
  // Nothing about the booking is rendered or computed before this check. Every other booking: unchanged.
  if (!bookingAccessAllowed(registrationId, reg as { memberModel?: unknown }, bookingToken)) {
    // The same public chrome as every ticket page (EventUtilityLayout); only the notice inside differs.
    return (
      <EventUtilityLayout>
        <div data-testid="ticket-access-required" className="mx-auto flex min-h-[60vh] max-w-md flex-col items-center justify-center px-4 py-16 text-center">
          <h1 className="text-xl font-bold text-foreground">This team ticket needs its secure link</h1>
          <p className="mt-3 text-[14px] leading-relaxed text-muted-foreground">
            Open it from the link in the booking confirmation email. Team members: use the link to your own ticket,
            or find it with your own ticket code.
          </p>
        </div>
      </EventUtilityLayout>
    )
  }

  // ── Signed download token (null when TICKET_SECRET is not configured) ─────
  const pdfToken = signTicketToken(registrationId)

  // ── QR value (fall back for legacy registrations without ticket.qrValue) ──
  // M2-10 — computed ONLY for a usable ticket (a ticketless one produced a payload ending in "undefined"); for a usable
  // ticket it is derived exactly as before, so check-in is unaffected.
  const qrValue = access.usable ? (reg.ticket?.qrValue ?? buildQrValue(reg.eventSlug, registrationId, reg.ticketCode)) : null

  // ── Generate QR SVG server-side ───────────────────────────────────────────
  const qrSvg = qrValue === null ? null : await QRCode.toString(qrValue, {
    type:   'svg',
    margin: 1,
    width:  220,
    color:  { dark: '#000000', light: '#ffffff' },
  })

  // ── Load event details ────────────────────────────────────────────────────
  // M2-10 — a registration without a usable event slug renders without schedule / venue instead of throwing
  const event = isValidDocId(reg.eventSlug) ? await getEventBySlug(reg.eventSlug) : null
  const ed    = event?.eventDetails as EventDetailsDraft | undefined

  const bannerUrl  = portableImageSrc(ed?.media?.coverBanner?.value)   // RD-POSTER-01 — never a blob: / malformed source
  const startDate  = ed?.schedule?.startDate ?? ''
  const startTime  = ed?.schedule?.startTime ?? ''
  const endTime    = ed?.schedule?.endTime   ?? ''
  const venueType  = ed?.venue?.type
  const venueName  = venueType === 'online'
    ? (ed?.venue?.online?.platform ?? 'Online')
    : (ed?.venue?.physical?.name ?? '')
  const venueCity  = venueType !== 'online' ? (ed?.venue?.physical?.city ?? '') : ''

  // H-6: full address, organizer, directions + contact targets, calendar, receipt (paid).
  const physical      = ed?.venue?.physical
  const fullAddress   = venueType !== 'online'
    ? [physical?.addressLine1, physical?.addressLine2, physical?.city, physical?.state, physical?.pincode].filter(Boolean).join(', ')
    : ''
  const organizerName = ed?.organizer?.name?.trim() ?? ''
  const directionsUrl = venueType !== 'online'
    ? (physical?.mapsLink?.trim()
        || (fullAddress ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([physical?.name, fullAddress].filter(Boolean).join(', '))}` : null))
    : null
  const orgEmail       = ed?.organizer?.email?.trim() || ed?.support?.supportEmail?.trim() || ''
  const orgPhone       = ed?.organizer?.phone?.trim() || ed?.support?.supportPhone?.trim() || ''
  const contactHref    = orgEmail ? `mailto:${orgEmail}` : orgPhone ? `tel:${orgPhone}` : null
  const contactIsEmail = !!orgEmail

  const baseUrl   = process.env.NEXT_PUBLIC_APP_URL ?? ''
  const shareUrl  = `${baseUrl}/tickets/${registrationId}`
  const pdfUrl    = `/api/tickets/${registrationId}/pdf${pdfToken ? `?token=${pdfToken}` : ''}`
  const isPaid    = reg.paymentStatus === 'paid' && (reg.amount ?? 0) > 0
  const receiptUrl = isPaid
    ? `${baseUrl}/api/receipts/${registrationId}?token=${encodeURIComponent(signReceiptToken(registrationId))}`
    : null
  const calendar: TicketCalendar | null = startDate
    ? {
        startDate,
        endDate:   ed?.schedule?.endDate ?? startDate,
        startTime,
        endTime,
        location:  (venueType === 'online' || venueType === 'hybrid')
          ? (ed?.venue?.online?.platform ? `${ed.venue.online.platform} (Online)` : 'Online')
          : [venueName, venueCity].filter(Boolean).join(', '),
      }
    : null

  const registeredAt = toIso(reg.registeredAt)
  const checkedInAt  = toIso(reg.checkedInAt)

  // PL-A7 · P2-13 — a FULLY REFUNDED registration used to read "Confirmed" with a scannable QR while the gate refused it.
  // The label, the void state and the note now come from ticketValidity (the gate's checkInBlockReason); partial refunds
  // and refunds still in progress keep a valid ticket, as the gate does.
  const validity     = ticketValidity(reg)
  // Team Registration 2.0 · Phase 7 — the booking holder (team leader) sees every member's own ticket. Null when the
  // flag is off or the booking is not on the member model: the page is then exactly as before.
  const team = await loadTeamTickets(registrationId, reg)
  const isCancelled  = validity.voided
  // M2-10 — anything that is not a usable ticket (voided, pending, rejected, waitlisted, unknown status, no code) is
  // presented as NOT valid for entry: no QR, no download / calendar / share, no "present this at the gate".
  const notUsable    = !access.usable
  const blockMessage = access.block && access.block !== 'voided' ? PUBLIC_TICKET_MESSAGE[access.block] : null
  const statusLabel  = validity.label
  // M2-10 — shown as M0's label, but never a raw stored status ("pending_payment" → "Payment pending"; unknown →
  // "Status unavailable"); every label M0 is known to produce passes through unchanged
  const statusText   = attendeeTicketLabel(statusLabel)
  const timeLabel = startTime ? `${startTime}${endTime ? `–${endTime}` : ''}` : ''

  // ── Certificate eligibility ───────────────────────────────────────────────
  // Find eventId by scanning organizer drafts for matching slug
  let certEventId: string | null = null
  if (reg.organizerUid) {
    const draftsSnap = await adminDb.collection(`users/${reg.organizerUid}/eventDrafts`).get()
    for (const d of draftsSnap.docs) {
      const data    = d.data() as Record<string, unknown>
      const details = (data.eventDetails as Record<string, unknown>) ?? {}
      const seo     = (details.seo as Record<string, unknown>) ?? {}
      if (seo.urlSlug === reg.eventSlug) { certEventId = d.id; break }
    }
  }

  // CERT-P4 — certificates issued by the Certificate Center need no legacy template: they are found by the booking.
  const certUsable = reg.status === 'confirmed' && !validity.voided && reg.paymentStatus !== 'refunded'
  const issued = certUsable ? await registrationCertificates(registrationId, reg) : { standing: [], withdrawn: null }
  const certDownload = issued.standing.length ? (await getSettings(issued.standing[0].eventId))?.download ?? defaultCertificateSettings().download : null
  const modernCerts = certDownload?.enabled && certDownload.allowAttendee ? issued.standing : []

  const certTemplate = certEventId && certUsable && !issued.standing.length && !issued.withdrawn ? await getTemplate(certEventId) : null
  const legacyEnabled = !!certTemplate?.enabled
  const certEnabled  = legacyEnabled || modernCerts.length > 0
  const legacyReady  = legacyEnabled && (certTemplate!.type === 'participation' || reg.checkedIn)
  const certIneligibleReason: string | null = modernCerts.length
    ? certDownload!.requireVerification ? 'Your certificate is ready. Open it from the link in your certificate email.' : null
    : legacyEnabled && !legacyReady
      ? 'Check-in required to download certificate'
      // The download never creates a certificate, so a button is offered only for one that exists.
      : legacyEnabled && !(await getCertificateByRegistrationId(registrationId)) ? 'Your certificate has not been issued yet.' : null
  const certAccess = (reg as { memberModel?: unknown }).memberModel === 'v2' ? `access=${encodeURIComponent(pdfToken)}` : ''
  const certLinks = certIneligibleReason ? [] : modernCerts.length
    ? modernCerts.map(c => ({ key: c.certificateId, label: modernCerts.length > 1 ? `Download ${CERTIFICATE_TYPE_LABELS[c.certificateType] ?? 'certificate'}` : 'Download Certificate', query: [certAccess, `certificate=${encodeURIComponent(c.certificateId)}`].filter(Boolean).join('&') }))
    : [{ key: 'legacy', label: 'Download Certificate', query: certAccess }]

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <EventUtilityLayout>
      {/*
        LAYOUT — the ticket is the primary artifact, so it owns the wide main column and
        the QR keeps its full size at every breakpoint. Supporting material (actions,
        certificate) sits in a sticky rail on desktop and simply stacks underneath on
        mobile. The page previously used max-w-lg, which rendered a phone-width card
        centred in a desktop viewport; the grid is what fixes that, not extra decoration.
      */}
      <div className="h-full bg-muted font-sans print:bg-white">
        <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6 sm:py-10 lg:py-12">

          {justRegistered && <TicketSuccessBanner eventName={reg.eventName} />}

          {/* ── Cancelled banner ──────────────────────────────────────────── */}
          {isCancelled && (
            <div className="mb-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3" data-testid="ticket-void-banner">
              <p className="text-[13px] font-semibold text-red-700">{validity.blockReason === 'REFUNDED' ? 'This registration has been refunded' : 'This registration has been cancelled'}</p>
              <p className="mt-0.5 text-[12px] text-red-600">{validity.note ?? 'This ticket is no longer valid for entry.'}</p>
            </div>
          )}
          {/* M2-10 — every other non-usable registration says so plainly (no amounts, no payment detail) */}
          {blockMessage && (
            <div role="status" className="mb-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3" data-testid="ticket-not-usable-banner" data-block={access.block}>
              <p className="text-[13px] font-semibold text-amber-900">{blockMessage.title}</p>
              <p className="mt-0.5 text-[12px] text-amber-800">{blockMessage.body}</p>
            </div>
          )}
          {!notUsable && validity.note && (
            <div className="mb-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3" data-testid="ticket-refund-note">
              <p className="text-[12.5px] text-amber-800">{validity.note}</p>
            </div>
          )}

          <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12 lg:gap-8">

            {/* ══ Main column — the ticket itself ══════════════════════════ */}
            <div className="lg:col-span-7 xl:col-span-8">
              <div className={`overflow-hidden rounded-2xl border border-border bg-white shadow-md print:break-inside-avoid print:shadow-none ${notUsable ? 'opacity-70' : ''}`}>

                {/* Banner */}
                {bannerUrl ? (
                  <div className="relative h-40 overflow-hidden sm:h-52">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={bannerUrl} alt="" className="h-full w-full object-cover" />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/65 to-transparent" />
                    <div className="absolute bottom-4 left-5 right-5">
                      <h1 className="text-[20px] font-extrabold leading-snug text-white drop-shadow sm:text-[24px]">
                        {reg.eventName}
                      </h1>
                    </div>
                  </div>
                ) : (
                  <div className="flex h-28 items-end bg-gradient-to-br from-[var(--action)]/30 via-[var(--action-end)]/20 to-transparent px-5 pb-4 sm:h-36">
                    <h1 className="text-[20px] font-extrabold text-foreground sm:text-[24px]">{reg.eventName}</h1>
                  </div>
                )}

                {/* Date + time + venue (quick glance) */}
                {(startDate || venueName) && (
                  <div className="flex flex-wrap gap-x-6 gap-y-2 border-b border-border px-5 py-3.5 sm:px-6">
                    {startDate && (
                      <span className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
                        <Calendar className="size-4 shrink-0" aria-hidden /> {fmt(startDate)}
                      </span>
                    )}
                    {timeLabel && (
                      <span className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
                        <Clock className="size-4 shrink-0" aria-hidden /> {timeLabel}
                      </span>
                    )}
                    {venueName && (
                      <span className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
                        <MapPin className="size-4 shrink-0" aria-hidden /> {[venueName, venueCity].filter(Boolean).join(', ')}
                      </span>
                    )}
                  </div>
                )}

                {/* QR code + ticket code — the scannable core, unchanged in size */}
                <div className="flex flex-col items-center gap-4 px-5 py-8 sm:px-6">
                  {reg.checkedIn && (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-3 py-1 text-[12px] font-semibold text-emerald-700">
                      <Check className="size-3.5" aria-hidden /> Checked In {checkedInAt ? `at ${new Date(checkedInAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}` : ''}
                    </span>
                  )}

                  {/* QR — inline SVG, server-generated. QR payload semantics untouched. PL-A7 · P2-13: withheld for a
                      refunded / cancelled ticket — the gate refuses it, so the page must not present it as scannable. */}
                  {/* M2-10 — likewise for EVERY non-usable registration (pending, rejected, waitlisted, unknown, no code):
                      no QR is built at all, so none can be presented. */}
                  {notUsable || qrSvg === null || access.ticketCode === null ? (
                    <div data-testid="ticket-qr-void" className="flex size-[248px] flex-col items-center justify-center rounded-xl border-2 border-dashed border-red-300 bg-red-50/50 p-4 text-center">
                      <p className="text-[14px] font-bold uppercase tracking-wide text-red-700">Not valid for entry</p>
                      <p className="mt-1 text-[12px] text-red-600">{access.block === 'unavailable' ? 'Ticket code unavailable' : statusText}</p>
                    </div>
                  ) : (
                  <div
                    className="overflow-hidden rounded-xl border border-border bg-white p-3.5 shadow-sm"
                    dangerouslySetInnerHTML={{ __html: qrSvg }}
                    role="img"
                    aria-label={`QR code for ticket ${access.ticketCode}`}
                  />
                  )}

                  {/* M2-10 — a missing code is not printed as an empty heading or "undefined" */}
                  {access.ticketCode !== null && (
                    <div className="text-center">
                      <p className="font-mono text-[26px] font-bold tracking-[0.15em] text-foreground sm:text-[30px]">
                        {access.ticketCode}
                      </p>
                      <p className="mt-1 text-[11.5px] uppercase tracking-wider text-muted-foreground">Ticket code</p>
                    </div>
                  )}
                </div>

                {/* Perforated divider — the notch colour matches the page canvas */}
                <div className="relative mx-5 border-t border-dashed border-border sm:mx-6" aria-hidden>
                  <span className="absolute -left-8 top-1/2 size-4 -translate-y-1/2 rounded-full bg-muted" />
                  <span className="absolute -right-8 top-1/2 size-4 -translate-y-1/2 rounded-full bg-muted" />
                </div>

                {/* Ticket details (semantic definition list) */}
                <dl className="grid grid-cols-1 gap-x-8 gap-y-5 px-5 py-6 sm:grid-cols-2 sm:px-6">
                  <Detail label="Attendee"        value={typeof reg.attendee.name === 'string' && reg.attendee.name ? reg.attendee.name : '—'} />
                  <Detail label="Pass"            value={typeof reg.passName === 'string' && reg.passName ? reg.passName : '—'} />
                  <Detail label="Status"          value={statusText} />
                  {organizerName && <Detail label="Organizer" value={organizerName} />}
                  {fullAddress   && <Detail label="Address" value={fullAddress} full />}
                  <Detail label="Registration ID" value={registrationId} mono full />
                  {access.ticketCode !== null && <Detail label="Ticket ID" value={access.ticketCode} mono />}
                  {registeredAt && (
                    <Detail label="Registered" value={new Date(registeredAt).toLocaleDateString('en-IN', {
                      day: 'numeric', month: 'short', year: 'numeric',
                    })} />
                  )}
                </dl>

                <div className="border-t border-border bg-muted/20 px-5 py-3.5 text-center sm:px-6">
                  <p className="text-[11px] text-muted-foreground">
                    Powered by <span className="font-semibold text-foreground">RegisterDesk</span>
                    {/* PL-A9B · P3-2 — a refunded / cancelled ticket must not tell anyone to present it */}
                    {/* M2-10 — and neither must any other non-usable registration */}
                    {' · '}{notUsable ? 'This ticket is not valid for entry' : 'Present this QR code or ticket code at the entry gate'}
                  </p>
                </div>
              </div>
              {team && team.length > 0 && <TeamTickets registrationId={registrationId} team={team} />}
            </div>

            {/* ══ Sidebar — actions and certificate ════════════════════════ */}
            {/* Sticky only from lg up, where there is vertical room for it to help. */}
            <aside className="lg:col-span-5 lg:sticky lg:top-24 xl:col-span-4">
              <div className="space-y-5">

                <TicketActions
                  eventName={reg.eventName}
                  eventSlug={reg.eventSlug}
                  pdfUrl={pdfUrl}
                  receiptUrl={receiptUrl}
                  directionsUrl={directionsUrl}
                  contactHref={contactHref}
                  contactIsEmail={contactIsEmail}
                  shareUrl={shareUrl}
                  calendar={calendar}
                  // M2-10 — `cancelled` hides Download Ticket, Add to Calendar, Directions, Share and the receipt: applied to
                  // every non-usable registration, not only voided ones, so no unusable ticket is offered for download.
                  cancelled={notUsable}
                />

                {/* Certificate section */}
                {certEnabled && (
                  <section aria-labelledby="ticket-cert-h" className="overflow-hidden rounded-2xl border border-border bg-white shadow-sm">
                    <div className="flex items-center gap-3 border-b border-border px-5 py-4">
                      {/* Award icon inline SVG to avoid pulling in a client component */}
                      <svg className="size-5 shrink-0 text-action" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" aria-hidden>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 18.75h-9m9 0a3 3 0 013 3h-15a3 3 0 013-3m9 0v-3.375c0-.621-.503-1.125-1.125-1.125h-.871M7.5 18.75v-3.375c0-.621.504-1.125 1.125-1.125h.872m5.007 0H9.497m5.007 0a7.454 7.454 0 01-.982-3.172M9.497 14.25a7.454 7.454 0 00.981-3.172M5.25 4.236c-.982.143-1.954.317-2.916.52A6.003 6.003 0 007.73 9.728M5.25 4.236V4.5c0 2.108.966 3.99 2.48 5.228M5.25 4.236V2.721C7.456 2.41 9.71 2.25 12 2.25c2.291 0 4.545.16 6.75.47v1.516M7.73 9.728a6.726 6.726 0 002.748 1.35m8.272-6.842V4.5c0 2.108-.966 3.99-2.48 5.228m2.48-5.492a46.32 46.32 0 012.916.52 6.003 6.003 0 01-5.395 4.972m0 0a6.726 6.726 0 01-2.749 1.35m0 0a6.772 6.772 0 01-3.044 0" />
                      </svg>
                      <div className="min-w-0">
                        <h2 id="ticket-cert-h" className="text-[14px] font-bold text-foreground">Your Certificate</h2>
                        <p className="text-[12px] text-muted-foreground">
                          {modernCerts.length > 1 ? `${modernCerts.length} certificates`
                            : modernCerts.length ? CERTIFICATE_TYPE_LABELS[modernCerts[0].certificateType] ?? 'Certificate'
                            : certTemplate!.type === 'participation' ? 'Certificate of Participation' : 'Certificate of Completion'}
                        </p>
                      </div>
                    </div>

                    <div className="px-5 py-4">
                      {certLinks.length ? (
                        <div className="space-y-3">
                          <p className="text-[13px] text-muted-foreground">
                            {certLinks.length > 1 ? 'Your certificates are ready to download.' : 'Your certificate is ready to download.'}
                          </p>
                          {certLinks.map(link => <a
                            key={link.key}
                            href={`/api/certificates/download/${registrationId}${link.query ? `?${link.query}` : ''}`}
                            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-action px-5 py-2.5 text-[13px] font-semibold text-action-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                          >
                            <svg className="size-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" aria-hidden>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
                            </svg>
                            {link.label}
                          </a>)}
                        </div>
                      ) : (
                        <div className="flex items-start gap-2 text-[13px] text-muted-foreground">
                          <svg className="mt-0.5 size-4 shrink-0 text-amber-500" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" aria-hidden>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z" />
                          </svg>
                          {certIneligibleReason}
                        </div>
                      )}
                    </div>
                  </section>
                )}

                {/* Back to event link (chrome — hidden when printing) */}
                <div className="text-center print:hidden">
                  <Link
                    href={`/events/${reg.eventSlug}`}
                    className="inline-block rounded-md text-[13px] text-action hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                  >
                    &larr; Back to event page
                  </Link>
                </div>
              </div>
            </aside>
          </div>
        </div>
      </div>
    </EventUtilityLayout>
  )
}

// ─── Small helper ─────────────────────────────────────────────────────────────

function Detail({ label, value, full, mono }: { label: string; value: string; full?: boolean; mono?: boolean }) {
  return (
    <div className={full ? 'sm:col-span-2' : ''}>
      <dt className="text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
      </dt>
      <dd className={`mt-0.5 text-[13.5px] font-medium text-foreground${mono ? ' break-all font-mono text-[11.5px]' : ''}`}>
        {value}
      </dd>
    </div>
  )
}
