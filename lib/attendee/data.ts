// Attendee portal data layer — server-only (Admin SDK).
//
// Every query is scoped to the attendee's normalized email (the session-derived
// owner). There is NO by-id access path here: ownership is enforced by the query
// itself, so an attendee can only ever read their own records. Routes call these
// functions and never re-implement query logic.
//
// ─── Pagination (P-1) ─────────────────────────────────────────────────────────
// Keyset pagination with SIGNED cursors (lib/attendee/listCursor): every list is ordered by
// its timestamp DESC with an explicit document-id tie-break in the same direction, and a
// page resumes with startAfter(<timestamp>, <id>) — the cursor document is never looked up,
// so a deleted record cannot restart the list and a crafted id cannot reach Firestore.
// The tie-break matches the direction Firestore appends implicitly, so the existing
// composite indexes (email ASC, <timestamp> DESC) serve these queries unchanged.
//
// Tickets and certificates are FILTERED lists (confirmed-with-code; not revoked). They scan
// forward until the page is full or SCAN_CAP records have been read, and the cursor marks
// the last SCANNED record — so a page may be short, but the list is never reported complete
// while unscanned records remain.

import { FieldPath, Timestamp }  from 'firebase-admin/firestore'
import type { Query, QueryDocumentSnapshot, DocumentData } from 'firebase-admin/firestore'
import { adminDb }          from '@/lib/firebase/admin'
import { APP_URL }          from '@/lib/env'
import { signTicketToken }  from '@/lib/tickets/generate'
import { bookingRequiresToken } from '@/lib/tickets/bookingAccess'
import { decodeCursor, encodeCursor, isValidDocId, type AttendeeListKind, type CursorPosition } from '@/lib/attendee/listCursor'
import { classifyEventTiming, type EventTiming, type EventScheduleInput } from '@/lib/attendee/eventTiming'
import { isTeamMembersV2Enabled, REGISTRATION_MEMBERS_COLLECTION, type RegistrationMemberDoc } from '@/lib/registrations/teamMembers'
import { loadTeamTickets, signMemberTicketToken, memberTicketLinks, memberBelongs, toMemberTicketView } from '@/lib/tickets/memberTickets'
import { memberEmailDelivery, type MemberContactFields } from '@/lib/registrations/memberContact'
import type { RegistrationDocument } from '@/lib/registrations/types'
import { ticketValidity }  from '@/lib/registrations/ticketValidity'
import { refundLabel, totalRefundedPaise } from '@/lib/registrations/paymentDisplay'
import { toISO }            from '@/lib/reports/format'
import { attendeePaidAtFields, type PaidAtSource } from '@/lib/attendee/paymentDate'
import { readAttendeeRefundHistories } from '@/lib/attendee/refundRecords'
import { refundTotalsState, attendeeRefundLine, refundFiguresTrusted } from '@/lib/attendee/refundConsistency'
import { signReceiptToken } from '@/lib/donations/receiptToken'
import type { DonationDocument }     from '@/lib/donations/types'
import { isPaidDonationStatus, PAID_DONATION_STATUSES } from '@/lib/attendee/identity'
import type { Certificate }          from '@/lib/certificates/types'

export { InvalidCursorError } from '@/lib/attendee/listCursor'
export type { EventTiming } from '@/lib/attendee/eventTiming'

const DEFAULT_LIMIT = 100
const MAX_LIMIT     = 200

/** Hard ceiling on records READ per request by a filtered list (tickets, certificates). */
export const SCAN_CAP  = 600
/** Smallest read batch while scanning a filtered list (keeps short pages from N tiny reads). */
const MIN_SCAN_BATCH   = 50

export interface PageOpts { limit?: number; cursor?: string }
export interface Page<T> { items: T[]; nextCursor: string | null }

function clampLimit(n?: number): number {
  return Math.min(MAX_LIMIT, Math.max(1, n ?? DEFAULT_LIMIT))
}

function tsToISO(ts: unknown): string | null {
  if (ts && typeof (ts as { toDate?: () => Date }).toDate === 'function') {
    return (ts as { toDate: () => Date }).toDate().toISOString()
  }
  return null
}

// ─── Keyset paging core ──────────────────────────────────────────────────────

interface KeysetSpec<T> {
  kind:       AttendeeListKind
  ownerEmail: string
  /** The email-scoped query, WITHOUT ordering. */
  base:       Query
  orderField: string
  /** Maps a record; null ⇒ not eligible (filtered lists only — it is still SCANNED). */
  map:        (doc: QueryDocumentSnapshot<DocumentData>) => T | null
  filtered:   boolean
}

function positionOf(doc: QueryDocumentSnapshot<DocumentData>, orderField: string): CursorPosition {
  const v = doc.get(orderField)
  if (!(v instanceof Timestamp)) {
    // Every writer stamps these fields with serverTimestamp(); a non-Timestamp value cannot be
    // resumed from exactly, and returning `null` would falsely claim the list is complete.
    throw new Error(`[attendee/data] sort field ${orderField} is not a Timestamp`)
  }
  return { seconds: v.seconds, nanos: v.nanoseconds, id: doc.id }
}

async function keysetPage<T>(spec: KeysetSpec<T>, opts: PageOpts): Promise<Page<T>> {
  const limit = clampLimit(opts.limit)
  // Throws InvalidCursorError before any read: a bad cursor never becomes "page one".
  const after = opts.cursor ? decodeCursor(opts.cursor, spec.kind, spec.ownerEmail) : null

  const ordered = spec.base.orderBy(spec.orderField, 'desc').orderBy(FieldPath.documentId(), 'desc')
  const from = (pos: CursorPosition | null, n: number) =>
    (pos ? ordered.startAfter(new Timestamp(pos.seconds, pos.nanos), pos.id) : ordered).limit(n)
  const cursorAt = (pos: CursorPosition) => encodeCursor(spec.kind, spec.ownerEmail, pos)

  if (!spec.filtered) {
    const snap = await from(after, limit + 1).get()
    const docs = snap.docs.slice(0, limit)
    const items = docs.map(d => spec.map(d)).filter((x): x is T => x !== null)
    const hasMore = snap.docs.length > limit
    return { items, nextCursor: hasMore ? cursorAt(positionOf(docs[docs.length - 1], spec.orderField)) : null }
  }

  // Filtered: scan forward until the page is full, the list ends, or SCAN_CAP is reached.
  const items: T[] = []
  let pos       = after
  let scanned   = 0
  let finished  = false   // the last batch was short AND fully consumed ⇒ nothing remains
  while (items.length < limit && scanned < SCAN_CAP) {
    const want = Math.min(SCAN_CAP - scanned, Math.max(limit - items.length, MIN_SCAN_BATCH))
    const snap = await from(pos, want).get()
    let consumed = 0
    for (const doc of snap.docs) {
      consumed++
      scanned++
      pos = positionOf(doc, spec.orderField)
      const m = spec.map(doc)
      if (m !== null) items.push(m)
      if (items.length === limit) break
    }
    if (snap.docs.length < want) {
      finished = consumed === snap.docs.length
      break
    }
  }
  // A continuation is returned whenever unscanned records MAY remain: the page filled, or the
  // scan cap was hit. Only a short, fully consumed final batch proves the list is complete.
  const nextCursor = !finished && pos && scanned > 0 ? cursorAt(pos) : null
  return { items, nextCursor }
}

// ─── Event schedules (for timing) ────────────────────────────────────────────

async function loadSchedules(slugs: string[]): Promise<Map<string, EventScheduleInput | null>> {
  const out = new Map<string, EventScheduleInput | null>()
  const unique = [...new Set(slugs.filter(isValidDocId))]
  if (unique.length === 0) return out
  const snaps = await adminDb.getAll(...unique.map(s => adminDb.collection('events').doc(s)))
  for (const s of snaps) {
    if (!s.exists) { out.set(s.id, null); continue }
    const ed = (s.data() as Record<string, unknown>).eventDetails as Record<string, unknown> | undefined
    out.set(s.id, (ed?.schedule as EventScheduleInput | undefined) ?? null)
  }
  return out
}

function startDateOf(schedule: EventScheduleInput | null | undefined): string | null {
  return typeof schedule?.startDate === 'string' && schedule.startDate ? schedule.startDate : null
}

// ─── Registrations ────────────────────────────────────────────────────────────

export interface AttendeeRegistration {
  registrationId: string
  eventName:      string
  eventSlug:      string
  status:         string
  registeredAt:   string | null
  ticketCode:     string
  paymentStatus:  string
  /** paise; M2-5: null when the stored amount is missing / invalid (shown as unavailable — never guessed as ₹0) */
  amountPaid:     number | null
  /** P-1 (additive): the event's start date, 'YYYY-MM-DD', when scheduled. */
  eventDate:      string | null
  /** P-1 (additive): classified in the event's timezone at request time. */
  eventTiming:    EventTiming
  /** M1-5 (additive): lib/registrations/paymentDisplay.refundLabel — the organizer/export wording; null = no refund. */
  refundLabel:    string | null
  /** M1-5 (additive): lib/registrations/paymentDisplay.totalRefundedPaise — counted/completed refunds only.
   *  M2-6A · F3: null (with refundLabel) when the refund records do not confirm it (refundLine says why). */
  refundedPaise:  number | null
  /** M1-5 (additive): the public ticket page, ONLY for a ticket M0 deems valid (isAttendeeTicket + usable code). */
  ticketPageUrl:  string | null
  /** PAID_AT-2 (additive): when the payment was taken / confirmed (lib/attendee/paymentDate) — both or neither. */
  paidAt:         string | null
  paidAtSource:   PaidAtSource | null
  /** M2-5: the ONE refund line the detail page shows too (lib/attendee/refundConsistency); null = nothing to say */
  refundLine:     string | null
}

/** M1-5: the ticket page link for a registration — only when it holds a valid (M0) ticket with a usable code. */
export function attendeeTicketUrl(registrationId: string, reg: { status?: unknown; paymentStatus?: unknown; ticketCode?: unknown; memberModel?: unknown }): string | null {
  if (!isAttendeeTicket(reg) || usableTicketCode(reg.ticketCode) === null) return null
  // Team Registration 2.0 · final-audit B2 — a member-model booking's page requires the signed booking token; this is
  // the booking holder's own (verified-session) link, so it carries it. Every other booking keeps the plain link.
  const path = `/tickets/${encodeURIComponent(registrationId)}`
  return bookingRequiresToken(reg) ? `${path}?token=${encodeURIComponent(signTicketToken(registrationId))}` : path
}

export async function listAttendeeRegistrations(
  normalizedEmail: string,
  opts: PageOpts = {},
): Promise<Page<AttendeeRegistration>> {
  const page = await keysetPage<Omit<AttendeeRegistration, 'eventDate' | 'eventTiming' | 'refundLine'>>({
    kind:       'registrations',
    ownerEmail: normalizedEmail,
    base:       adminDb.collection('registrations').where('attendee.email', '==', normalizedEmail),
    orderField: 'registeredAt',
    filtered:   false,
    map: doc => {
      const d = doc.data() as RegistrationDocument
      const paid = attendeePaidAtFields(d as { paidAt?: unknown; paidAtSource?: unknown })
      return {
        registrationId: doc.id,
        eventName:      d.eventName ?? '',
        eventSlug:      d.eventSlug ?? '',
        status:         d.status,
        // PAID_AT-2 — the SAME normalizer as the detail service (lib/reports/format.toISO), so list and detail agree
        registeredAt:   toISO(d.registeredAt),
        ticketCode:     d.ticketCode ?? '',
        paymentStatus:  d.paymentStatus,
        amountPaid:     typeof d.amount === 'number' && Number.isSafeInteger(d.amount) && d.amount >= 0 ? d.amount : null,
        // M1-5 — the existing shared rules, never a second copy (same wording as the organizer
        // drawer and the export; M0's validity rule decides the ticket link).
        refundLabel:    refundLabel(d),
        refundedPaise:  totalRefundedPaise(d),
        ticketPageUrl:  attendeeTicketUrl(doc.id, d),
        paidAt:         paid.paidAt,
        paidAtSource:   paid.paidAtSource,
      }
    },
  }, opts)

  // M2-5 — the page's refund records (ids from THIS attendee's owner-filtered query only), batched, so the list's refund
  // line is cross-checked exactly as the detail page's is; a failed read degrades to the registration's own line (logged)
  const [schedules, refundHistories] = await Promise.all([
    loadSchedules(page.items.map(r => r.eventSlug)),
    readAttendeeRefundHistories(page.items.map(r => r.registrationId)),
  ])
  const now = new Date()
  return {
    items: page.items.map(r => {
      const schedule = schedules.get(r.eventSlug) ?? null
      const refunded = r.refundedPaise ?? 0
      const refundRecords = refundHistories.get(r.registrationId) ?? null
      const totals = refundTotalsState(refunded, refundRecords)
      const trusted = refundFiguresTrusted(totals)
      return {
        ...r, eventDate: startDateOf(schedule), eventTiming: classifyEventTiming(schedule, now),
        refundLine: attendeeRefundLine({ paymentStatus: r.paymentStatus, refundLabel: r.refundLabel, refundedPaise: refunded, totals, history: refundRecords }),
        // M2-6A · F3 — an untrusted refund figure is withheld from the API (the line above explains it), never sent
        refundedPaise: trusted ? r.refundedPaise : null,
        refundLabel:   trusted ? r.refundLabel : null,
      }
    }),
    nextCursor: page.nextCursor,
  }
}

// ─── Event identity (RD-RUNNER-01) ───────────────────────────────────────────

/**
 * Who this attendee is AT ONE EVENT.
 *
 * Added here, not in a feature module, because this file's contract is the reason it works:
 * every query is scoped to the session-derived email and there is no by-id access path, so
 * ownership is enforced by the query itself.
 *
 * THE SECURITY PROPERTY: the bib is READ, never accepted. A caller cannot ask for "bib 137"
 * — they can only ask for "my photos", and the platform decides which bib that is. Bib
 * numbers are printed on the public leaderboard, so a bib supplied by a caller would be no
 * authentication at all.
 *
 * Only a CONFIRMED registration counts. Draft, pending, waitlisted, cancelled and rejected
 * registrations are not an identity at this event.
 */
export interface AttendeeEventIdentity {
  registrationId: string
  organizerUid:   string
  eventSlug:      string
  eventName:      string
  /** Null when the organizer has not assigned one — nothing can be matched without it. */
  bibNumber:      string | null
}

export async function findAttendeeEventIdentity(
  normalizedEmail: string, eventSlug: string,
): Promise<AttendeeEventIdentity | null> {
  if (!normalizedEmail || !eventSlug) return null

  const snap = await adminDb.collection('registrations')
    .where('attendee.email', '==', normalizedEmail)
    .where('eventSlug',      '==', eventSlug)
    .where('status',         '==', 'confirmed')
    // One person can hold more than one confirmed entry at an event (a relay leg, a second
    // distance). The first WITH A BIB is used; the cap keeps a pathological account bounded.
    .limit(10)
    .get()

  if (snap.empty) return null

  const rows = snap.docs.map(d => {
    const r = d.data() as RegistrationDocument & { organizerUid?: string }
    return {
      registrationId: d.id,
      organizerUid:   typeof r.organizerUid === 'string' ? r.organizerUid : '',
      eventSlug:      r.eventSlug ?? eventSlug,
      eventName:      r.eventName ?? '',
      bibNumber:      typeof r.bibNumber === 'string' && r.bibNumber !== '' ? r.bibNumber : null,
    }
  }).filter(r => r.organizerUid !== '')

  return rows.find(r => r.bibNumber !== null) ?? rows[0] ?? null
}

// ─── Tickets (derived from confirmed registrations) ──────────────────────────

// ─── Ticket eligibility — ONE definition for the list AND the dashboard count ─
//
// P-1 C1(a): a ticket is every CONFIRMED registration. The list used to also require a
// ticketCode while the summary counted only the status, so a confirmed registration without
// a code (not producible by current code, but possible in legacy or hand-edited data) made
// the dashboard total exceed the list. Both now read this single rule: the list filters with
// isAttendeeTicket() and the count queries `status == ATTENDEE_TICKET_STATUS`.
//
// A confirmed registration WITHOUT a usable code is still listed — flagged, never hidden —
// but gets no PDF link: the PDF route would print a QR built from a missing code.
//
// M0 (refund-aware): a ticket must also not be VOIDED by ticketValidity() — the entry gate's
// own rule (checkInBlockReason). For a confirmed registration the only voiding state is a FULL
// refund (`paymentStatus == ATTENDEE_TICKET_VOID_PAYMENT_STATUS`); refund-in-progress and
// partially refunded registrations stay valid, exactly as the gate admits them. The count
// mirrors this as   count(confirmed) − count(confirmed ∧ paymentStatus == 'refunded')
// — equality filters only, so a registration with NO paymentStatus field is still counted
// (a `!=` filter would silently drop it).

export const ATTENDEE_TICKET_STATUS = 'confirmed'
/** The one paymentStatus that voids a confirmed ticket (ticketValidity → blockReason 'REFUNDED'). */
export const ATTENDEE_TICKET_VOID_PAYMENT_STATUS = 'refunded'

/** The list-side form of the summary's ticket count. ONE rule: confirmed and not voided. */
export function isAttendeeTicket(reg: { status?: unknown; paymentStatus?: unknown }): boolean {
  if (reg.status !== ATTENDEE_TICKET_STATUS) return false
  const paymentStatus = typeof reg.paymentStatus === 'string' ? reg.paymentStatus : null
  return !ticketValidity({ status: ATTENDEE_TICKET_STATUS, paymentStatus }).voided
}

/** The stored code, trimmed, or null when it is missing / empty / not a string. */
export function usableTicketCode(code: unknown): string | null {
  return typeof code === 'string' && code.trim() !== '' ? code.trim() : null
}

export interface AttendeeTicket {
  registrationId: string
  /** '' when the registration has no usable code (see ticketCodeAvailable). */
  ticketCode:     string
  eventName:      string
  eventDate:      string | null
  /** C1(a): null when the code is unavailable — no PDF (and so no QR) is offered. */
  downloadUrl:    string | null
  /** C1(a) (additive): false for a confirmed registration with a missing or empty code. */
  ticketCodeAvailable: boolean
  /** M0 (additive): ticketValidity().voided — never true for a listed ticket (voided ones are
   *  excluded), carried so the card can refuse a download link even if one slipped through. */
  voided:         boolean
  /** M1-6 (additive): the public ticket page (QR shown there under M0's rules) — the SAME
   *  attendeeTicketUrl the Registrations list uses; null when voided or the code is unusable. */
  ticketPageUrl:  string | null
  /** P-1 (additive): classified in the event's timezone at request time. */
  eventTiming:    EventTiming
  /** Team Registration 2.0 · Phase 7 — 'member' = a team member's OWN ticket (this attendee is that member). */
  kind?:          'booking' | 'member'
  /** Phase 7 — the team leader's booking: every member's own ticket (names and codes only — no contacts). */
  team?:          AttendeeTeamTicket[]
  /** Phase 7 — on a member ticket: who, within which team. */
  member?:        { memberId: string; name: string; memberIndex: number; teamSize: number; teamName: string; role: 'leader' | 'member'
                    ticketPageUrl: string
                    /** Email-me-my-ticket: already given (and sent / queued), or available to ask for. */
                    emailTicket: 'opted_in' | 'available' }
}

/** Phase 7 — one member's ticket in the leader's team list. */
export interface AttendeeTeamTicket {
  memberId:      string
  name:          string
  memberIndex:   number
  teamSize:      number
  role:          'leader' | 'member'
  ticketCode:    string
  valid:         boolean
  ticketPageUrl: string
  downloadUrl:   string
}

export async function listAttendeeTickets(
  normalizedEmail: string,
  opts: PageOpts = {},
): Promise<Page<AttendeeTicket>> {
  // Filtered while scanning (pages fill instead of returning short). Eligibility is
  // isAttendeeTicket() — identical to the summary's ticket count.
  const page = await keysetPage<{ registrationId: string; ticketCode: string | null; eventName: string; eventSlug: string; voided: boolean; ticketPageUrl: string | null }>({
    kind:       'tickets',
    ownerEmail: normalizedEmail,
    base:       adminDb.collection('registrations').where('attendee.email', '==', normalizedEmail),
    orderField: 'registeredAt',
    filtered:   true,
    map: doc => {
      const d = doc.data() as RegistrationDocument
      if (!isAttendeeTicket(d)) return null
      return {
        registrationId: doc.id, ticketCode: usableTicketCode(d.ticketCode), eventName: d.eventName ?? '', eventSlug: d.eventSlug ?? '',
        voided: ticketValidity(d).voided,
        ticketPageUrl: attendeeTicketUrl(doc.id, d),
      }
    },
  }, opts)

  const schedules = await loadSchedules(page.items.map(t => t.eventSlug))
  const now = new Date()
  const items: AttendeeTicket[] = page.items.map(t => {
    const schedule = schedules.get(t.eventSlug) ?? null
    return {
      registrationId:      t.registrationId,
      ticketCode:          t.ticketCode ?? '',
      eventName:           t.eventName,
      eventDate:           startDateOf(schedule),
      // No usable code, or a voided ticket ⇒ no signed PDF link at all (the token is not even minted).
      downloadUrl:         t.ticketCode && !t.voided
        ? `${APP_URL}/api/tickets/${t.registrationId}/pdf?token=${encodeURIComponent(signTicketToken(t.registrationId))}`
        : null,
      ticketCodeAvailable: t.ticketCode !== null,
      voided:              t.voided,
      ticketPageUrl:       t.voided ? null : t.ticketPageUrl,
      eventTiming:         classifyEventTiming(schedule, now),
    }
  })

  // ── Team Registration 2.0 · Phase 7 ─────────────────────────────────────────
  if (await isTeamMembersV2Enabled()) {
    // The LEADER holds the booking, and with it every member's own ticket (a voided booking lists no team).
    for (const item of items) {
      if (item.voided) continue
      const team = await loadTeamTickets(item.registrationId)
      if (!team || team.length === 0) continue
      item.kind = 'booking'
      item.team = team.map(m => {
        const links = memberTicketLinks(m.registrationId, m.memberId, signMemberTicketToken(m.memberId))
        return {
          memberId: m.memberId, name: m.name, memberIndex: m.memberIndex, teamSize: m.teamSize, role: m.role,
          ticketCode: m.ticketCode, valid: m.validity.valid,
          ticketPageUrl: `${APP_URL}${links.pageUrl}`, downloadUrl: `${APP_URL}${links.pdfUrl}`,
        }
      })
    }
    // A MEMBER sees their OWN ticket — found by the email this session PROVED (OTP), never by phone or name — and
    // nobody else's. Listed with the first page only (a person is on a handful of teams, not hundreds).
    if (!opts.cursor) items.push(...await listOwnMemberTickets(normalizedEmail, new Set(items.map(i => i.registrationId)), now))
  }
  // nextCursor advances over the raw scan so paging continues despite filtering.
  return { items, nextCursor: page.nextCursor }
}

/**
 * Team Registration 2.0 · Phase 7 — the member tickets whose own email is this session's verified email, on bookings
 * that would admit someone, where the member is still on the team. Bookings this attendee already holds (as leader)
 * are skipped: their tickets are listed there, as the team.
 */
async function listOwnMemberTickets(normalizedEmail: string, heldBookings: Set<string>, now: Date): Promise<AttendeeTicket[]> {
  if (!normalizedEmail) return []
  const snap = await adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).where('email', '==', normalizedEmail).limit(50).get()
  const found: Array<{ m: RegistrationMemberDoc & MemberContactFields; reg: RegistrationDocument }> = []
  for (const d of snap.docs) {
    const m = d.data() as RegistrationMemberDoc & MemberContactFields
    if (heldBookings.has(m.registrationId)) continue
    const rSnap = await adminDb.collection('registrations').doc(m.registrationId).get()
    if (!rSnap.exists) continue
    const reg = rSnap.data() as RegistrationDocument
    if (!memberBelongs(m, m.registrationId, reg) || reg.status !== 'confirmed') continue
    found.push({ m, reg })
  }
  // The same event date / timing the booking's own card shows (P-1), from the event's schedule.
  const schedules = await loadSchedules(found.map(f => f.reg.eventSlug ?? ''))
  const out: AttendeeTicket[] = []
  for (const { m, reg } of found) {
    const v = toMemberTicketView(m, reg)
    if (!v.validity.valid) continue
    const links = memberTicketLinks(m.registrationId, m.memberId, signMemberTicketToken(m.memberId))
    const schedule = schedules.get(reg.eventSlug ?? '') ?? null
    const code = usableTicketCode(v.ticketCode)
    out.push({
      registrationId: m.registrationId, ticketCode: code ?? '', eventName: v.eventName, eventDate: startDateOf(schedule),
      // A member ticket is listed only while valid (above): never voided; links only with a usable code.
      downloadUrl: code ? `${APP_URL}${links.pdfUrl}` : null,
      ticketCodeAvailable: code !== null,
      voided: false,
      ticketPageUrl: code ? `${APP_URL}${links.pageUrl}` : null,
      eventTiming: classifyEventTiming(schedule, now),
      kind: 'member',
      member: {
        memberId: m.memberId, name: v.name, memberIndex: v.memberIndex, teamSize: v.teamSize, teamName: v.teamName, role: v.role,
        ticketPageUrl: `${APP_URL}${links.pageUrl}`,
        emailTicket: memberEmailDelivery(m).ok ? 'opted_in' : 'available',
      },
    })
  }
  return out
}

// ─── Donations ────────────────────────────────────────────────────────────────

export interface AttendeeDonation {
  donationId:    string
  campaignName:  string
  amount:        number   // paise
  status:        string
  donatedAt:     string | null
  receiptNumber: string | null
  /** M1-6 (additive): the receipt page with its existing signed capability (signReceiptToken —
   *  the same token the success page and receipt email carry); null when no receipt was issued. */
  receiptUrl:    string | null
}

/** M1-6: the receipt link for one of THIS attendee's donations (the list is already scoped to the
 *  session's email), or null when the donation has no (valid) receipt id. */
export function attendeeReceiptUrl(receiptId: unknown): string | null {
  if (!isValidDocId(receiptId)) return null
  return `/donations/receipt/${encodeURIComponent(receiptId)}?token=${encodeURIComponent(signReceiptToken(receiptId))}`
}

export async function listAttendeeDonations(
  normalizedEmail: string,
  opts: PageOpts = {},
): Promise<Page<AttendeeDonation>> {
  return keysetPage<AttendeeDonation>({
    kind:       'donations',
    ownerEmail: normalizedEmail,
    base:       adminDb.collection('donations').where('donorEmail', '==', normalizedEmail),
    orderField: 'createdAt',
    // Attendee Auth Batch F (F4 · L-10) — only PAID donations (successful / refunded) are history; unpaid
    // attempts (initiated / pending / failed) are skipped while scanning — the same filtered-list mechanism
    // as tickets and certificates, so the query (and its index) is unchanged.
    filtered:   true,
    map: doc => {
      const d = doc.data() as DonationDocument
      if (!isPaidDonationStatus(d.status)) return null
      return {
        donationId:    doc.id,
        campaignName:  d.campaignTitle ?? '',
        amount:        typeof d.amountPaise === 'number' ? d.amountPaise : 0,
        status:        d.status,
        donatedAt:     tsToISO(d.paidAt) ?? tsToISO(d.createdAt),
        receiptNumber: d.receiptNumber ?? null,
        receiptUrl:    attendeeReceiptUrl(d.receiptId),
      }
    },
  }, opts)
}

// ─── Certificates ─────────────────────────────────────────────────────────────

export interface AttendeeCertificate {
  certificateId:   string
  eventName:       string
  issuedAt:        string | null
  verificationUrl: string
  downloadUrl:     string
}

export async function listAttendeeCertificates(
  normalizedEmail: string,
  opts: PageOpts = {},
): Promise<Page<AttendeeCertificate>> {
  // Revoked certificates aren't downloadable — excluded while scanning (filtered list).
  return keysetPage<AttendeeCertificate>({
    kind:       'certificates',
    ownerEmail: normalizedEmail,
    base:       adminDb.collection('certificates').where('attendeeEmail', '==', normalizedEmail),
    orderField: 'generatedAt',
    filtered:   true,
    map: doc => {
      const c = doc.data() as Certificate
      if (c.status === 'revoked' || c.status === 'replaced') return null
      return {
        certificateId:   c.certificateId,
        eventName:       c.eventName ?? '',
        issuedAt:        tsToISO(c.generatedAt),
        verificationUrl: `${APP_URL}/verify/certificate/${c.certificateId}`,
        downloadUrl:     c.verificationToken
          ? `${APP_URL}/api/certificates/${c.certificateId}/file?token=${encodeURIComponent(c.verificationToken)}`
          : `${APP_URL}/api/certificates/${c.certificateId}/file`,
      }
    },
  }, opts)
}

// ─── Summary counts (dashboard) ───────────────────────────────────────────────

export interface AttendeeSummary {
  registrations: number
  tickets:       number
  donations:     number
  certificates:  number
}

/**
 * Server-side count aggregation with EXACTLY the ownership filters of the lists above — no
 * record is loaded. Equality-only filters, so the existing single-field indexes serve them.
 * Throws on any failure (the route reports it); a failed count is never reported as zero.
 */
export async function getAttendeeSummary(normalizedEmail: string): Promise<AttendeeSummary> {
  const count = async (q: Query): Promise<number> => (await q.count().get()).data().count
  const registrations = adminDb.collection('registrations').where('attendee.email', '==', normalizedEmail)
  const certificates  = adminDb.collection('certificates').where('attendeeEmail', '==', normalizedEmail)

  const confirmed = registrations.where('status', '==', ATTENDEE_TICKET_STATUS)
  // Batch F (F4 · L-10) — EXACTLY the donation list's rule: paid donations only. One two-equality count per
  // paid status (the same index-free shape as the voided-ticket count above), summed.
  const donorDonations = adminDb.collection('donations').where('donorEmail', '==', normalizedEmail)
  const [regs, ticketsConfirmed, ticketsVoided, donationsSuccessful, donationsRefunded, certsAll, certsRevoked, certsReplaced] = await Promise.all([
    count(registrations),
    // Tickets — EXACTLY the list's rule (isAttendeeTicket): every confirmed registration,
    // with or without a usable code, minus the fully refunded (voided) ones.
    count(confirmed),
    count(confirmed.where('paymentStatus', '==', ATTENDEE_TICKET_VOID_PAYMENT_STATUS)),
    count(donorDonations.where('status', '==', PAID_DONATION_STATUSES[0])),
    count(donorDonations.where('status', '==', PAID_DONATION_STATUSES[1])),
    count(certificates),
    count(certificates.where('status', '==', 'revoked')),
    count(certificates.where('status', '==', 'replaced')),
  ])
  return {
    registrations: regs,
    tickets:       Math.max(0, ticketsConfirmed - ticketsVoided),
    donations:     donationsSuccessful + donationsRefunded,
    certificates:  Math.max(0, certsAll - certsRevoked - certsReplaced),
  }
}
