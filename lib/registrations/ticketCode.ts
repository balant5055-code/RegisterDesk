import { randomBytes } from 'crypto'

// Character set excludes letters visually ambiguous with digits: B≈8, I≈1, O≈0, S≈5
const CHARSET = 'ACDEFGHJKLMNPQRTUVWXYZ2346789'

// Thrown inside a Firestore transaction when the generated ticket code is already
// claimed by another registration.  Callers must retry with a freshly generated code.
export class TicketCodeCollisionError extends Error {
  constructor() {
    super('Ticket code already claimed — caller must retry with a new code')
    this.name = 'TicketCodeCollisionError'
  }
}

/**
 * Generates a cryptographically random, human-readable ticket code.
 * Format:  RD-XXXXXXXX   (8 chars from CHARSET, 29^8 ≈ 500 billion possibilities)
 * Example: RD-K7QMAT3P
 *
 * Uniqueness is enforced by claiming a ticketCodeClaims/{code} document inside
 * the same Firestore transaction that creates the registration.  On collision
 * (probability ~0.000002% at 10,000 registrations), callers retry with a new code.
 */
export function generateTicketCode(): string {
  const bytes = randomBytes(8)
  const code  = Array.from(bytes)
    .map(b => CHARSET[b % CHARSET.length])
    .join('')
  return `RD-${code}`
}

/**
 * RD-CERT-WA-V4 — the RegisterDesk TICKET ID as attendees see it: "RD-" + an upper-case body, generated
 * ("RD-K7QMAT3P") or imported with more hyphenated parts ("RD-ORTS-00071"). This is `registrations/{id}.ticketCode`,
 * printed on the ticket, in the QR and in the confirmation. It is NOT the registration's Firestore document id (a uuid
 * such as "ff906443-1887-…"), which must never be shown to an attendee as their ID.
 */
const TICKET_ID_RE = /^RD-[A-Z0-9]+(?:-[A-Z0-9]+)*$/

/** True for a well-formed RegisterDesk ticket ID (see above); false for a uuid, a blank or anything else. */
export function isRegisterDeskTicketId(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 64 && TICKET_ID_RE.test(v)
}
