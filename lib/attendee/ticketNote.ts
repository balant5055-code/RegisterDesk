// M2-2 — attendee-facing ticket WORDING for the registration DETAIL page (API + UI share it).
//
// Review H-1: M0's ticketValidity().note can carry rupee amounts ("refunded (₹500)", "Partially
// refunded: ₹200"). It is never read, forwarded or rendered — one of three FIXED sentences is
// used instead.
//
// Review H-2: M0's `valid` mirrors the entry gate, which blocks only cancelled / pending /
// rejected / refunded — so a WAITLISTED registration, or one with an unexpected or missing
// status, is `valid` there. The attendee is told "valid for entry" ONLY when M0 says valid AND
// the registration status is exactly 'confirmed' (the same rule as the ticket page link,
// lib/attendee/data isAttendeeTicket). Everything else that is not voided is "not currently
// valid". Payment status, refund amounts and payment history are never inputs.
//
// Review M-2: for an unexpected status M0's label IS the raw status string. Only the exact
// labels M0 is known to produce are shown; anything else reads "Status unavailable".
//
// Nothing here changes M0's verdict (valid / voided / pageUrl) — it only words it.

export const TICKET_NOTE = {
  valid:   'This ticket is valid for entry.',
  voided:  'This ticket is no longer valid for entry.',
  invalid: 'This ticket is not currently valid for entry.',
} as const

export type TicketEntryState = keyof typeof TICKET_NOTE
/** One of the three approved sentences — the only note the attendee API ever sends. */
export type TicketNote = (typeof TICKET_NOTE)[TicketEntryState]

const STATE_BY_NOTE: ReadonlyMap<string, TicketEntryState> =
  new Map((Object.keys(TICKET_NOTE) as TicketEntryState[]).map(k => [TICKET_NOTE[k], k]))

/**
 * The entry state a RECEIVED note stands for (UI side — the browser has no registration status).
 * Only the exact approved sentences are recognised; anything else (missing, non-string, an
 * amount-bearing M0 note, arbitrary text) fails safe to 'invalid'.
 */
export function ticketEntryStateFromNote(note: unknown): TicketEntryState {
  return (typeof note === 'string' ? STATE_BY_NOTE.get(note) : undefined) ?? 'invalid'
}

/** The approved sentence to SHOW for a received note — never arbitrary server text. */
export function approvedTicketNote(note: unknown): TicketNote {
  return TICKET_NOTE[ticketEntryStateFromNote(note)]
}

/** The attendee-facing entry state. Fails safe: anything not provably valid+confirmed is not "valid". */
export function ticketEntryState(ticket: { valid?: unknown; voided?: unknown } | null | undefined, registrationStatus: unknown): TicketEntryState {
  if (ticket?.voided === true) return 'voided'
  if (ticket?.valid === true && registrationStatus === 'confirmed') return 'valid'
  return 'invalid'
}

/** The fixed, amount-free explanation for the ticket (SERVER side — needs the registration status). */
export function attendeeTicketNote(ticket: { valid?: unknown; voided?: unknown } | null | undefined, registrationStatus: unknown): TicketNote {
  return TICKET_NOTE[ticketEntryState(ticket, registrationStatus)]
}

/** The exact labels M0 ticketValidity is known to produce (+ the "Refund in progress" wording). */
export const KNOWN_TICKET_LABELS: ReadonlySet<string> = new Set([
  'Confirmed',
  'Waitlisted',
  'Pending',
  'Not approved',
  'Refunded',
  'Cancelled',
  'Refund in progress',
  'Confirmed · refund in progress',
  'Waitlisted · refund in progress',
])

export const UNKNOWN_TICKET_LABEL = 'Status unavailable'

/**
 * M2-7 · #2 — M0's ticketValidity() has no wording for a registration still awaiting payment: its label IS the raw
 * status "pending_payment" (it falls through to `reg.status`). The attendee sees that EXACT raw value as the approved
 * wording below — an explicit alias, matched exactly, never a pattern. M0 itself (its label, validity, voiding, the
 * public ticket page and the PDF) is unchanged; nothing here alters whether the ticket is valid.
 */
export const TICKET_LABEL_ALIASES: ReadonlyMap<string, string> = new Map([
  ['pending_payment', 'Payment pending'],
])
const ALIAS_LABELS: ReadonlySet<string> = new Set(TICKET_LABEL_ALIASES.values())

/**
 * The ticket label if it is one M0 is known to produce (or an approved alias of one of M0's raw labels), else
 * "Status unavailable" — never a raw status. Idempotent: an already-translated alias passes through unchanged (the
 * browser re-checks what the API sent).
 */
export function attendeeTicketLabel(label: unknown): string {
  if (typeof label !== 'string') return UNKNOWN_TICKET_LABEL
  if (KNOWN_TICKET_LABELS.has(label) || ALIAS_LABELS.has(label)) return label
  return TICKET_LABEL_ALIASES.get(label) ?? UNKNOWN_TICKET_LABEL
}
