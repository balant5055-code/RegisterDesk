// RD-E360-P3 · Super Admin attendee management — the PURE privacy and filter rules. Client-safe (no I/O).
//
// ═══ THE RULE ════════════════════════════════════════════════════════════════════════════════
// Attendee contact data leaves the server MASKED, always, from every listing and detail read. The only way to
// see an email address, phone number, full ticket code, a sensitive form answer or a document's file name is the
// reveal endpoint, which needs a reason and writes an audit row BEFORE it answers — and answers nothing when the
// audit row cannot be written. Exports follow the same rule: reason first, audit row awaited, then the file.
//
// Masking is done here, in one place, so the list, the drawer and the export cannot disagree.

import type { PaymentStatus, RegistrationStatus } from '@/lib/registrations/types'

// ─── Masking ──────────────────────────────────────────────────────────────────────────────────

const DOT = '•'
const dots = (n: number) => DOT.repeat(Math.max(1, n))

/** alice.smith@example.com → a•••h@e•••.com. Never returns any middle character of either part. */
export function maskEmail(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const v = raw.trim()
  const at = v.lastIndexOf('@')
  if (at <= 0) return `${v[0]}${dots(3)}`
  const local = v.slice(0, at), domain = v.slice(at + 1)
  const dot = domain.lastIndexOf('.')
  const host = dot > 0 ? domain.slice(0, dot) : domain
  const tld = dot > 0 ? domain.slice(dot) : ''
  const l = local.length <= 2 ? `${local[0]}${dots(3)}` : `${local[0]}${dots(3)}${local[local.length - 1]}`
  return `${l}@${host ? host[0] : ''}${dots(3)}${tld}`
}

/** +91 98765 43210 → •••••••210 (the last three digits only). */
export function maskPhone(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  const digits = String(raw).replace(/\D/g, '')
  if (!digits) return null
  return `${dots(7)}${digits.slice(-3)}`
}

/** RD-ORTS-00071 → RD-••••-•••71. A full code is enough to impersonate the holder at a gate. */
export function maskTicketCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const v = raw.trim()
  const tail = v.slice(-2)
  const head = /^rd[-_]/i.test(v) ? v.slice(0, 3) : ''
  return `${head}${dots(4)}-${dots(3)}${tail}`
}

/** Form field types whose answers are personal contact or identity data — hidden until revealed. */
export const SENSITIVE_FIELD_TYPES: readonly string[] = ['email', 'mobile', 'address', 'file']

export const HIDDEN_ANSWER = 'Hidden — reveal to view'

/** One form answer as the drawer shows it before a reveal. */
export function maskedAnswer(type: string | null | undefined, value: unknown): { value: string; masked: boolean } {
  const text = answerText(value)
  if (type === 'email') return { value: maskEmail(text) ?? '—', masked: true }
  if (type === 'mobile') return { value: maskPhone(text) ?? '—', masked: true }
  if (type && SENSITIVE_FIELD_TYPES.includes(type)) return { value: text ? HIDDEN_ANSWER : '—', masked: !!text }
  // An answer of a NON-contact type that nonetheless holds an email address or a phone number is masked too:
  // a "Guardian" text field is where people type contact details the form never asked for as such.
  // Only an answer that IS one address is shown part-masked: with other words around it, the whole answer is hidden.
  if (/(?:\+?\d[\d\s()-]{8,}\d)/.test(text)) return { value: HIDDEN_ANSWER, masked: true }
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(text)) return { value: /^[^\s@,;/]+@[^\s@,;/]+$/.test(text) ? maskEmail(text) ?? HIDDEN_ANSWER : HIDDEN_ANSWER, masked: true }
  return { value: text || '—', masked: false }
}

export function answerText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.map(answerText).filter(Boolean).join(', ')
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>
    // File answers store an object; only its name is meaningful to a reader.
    if (typeof o.name === 'string') return o.name
    if (typeof o.originalFilename === 'string') return o.originalFilename
    return Object.values(o).map(answerText).filter(Boolean).join(', ')
  }
  return String(value).slice(0, 2000)
}

// ─── Reasons ──────────────────────────────────────────────────────────────────────────────────

export const REVEAL_REASON_MIN = 10
export const REVEAL_REASON_MAX = 500

export type ReasonCheck = { ok: true; reason: string } | { ok: false; error: string }

/** A reveal / export reason: trimmed, 10–500 characters. Checked on the server; the client shows the same rule. */
export function checkReason(v: unknown): ReasonCheck {
  if (typeof v !== 'string') return { ok: false, error: `A reason of at least ${REVEAL_REASON_MIN} characters is required.` }
  const reason = v.trim().replace(/\s+/g, ' ')
  if (reason.length < REVEAL_REASON_MIN) return { ok: false, error: `A reason of at least ${REVEAL_REASON_MIN} characters is required.` }
  if (reason.length > REVEAL_REASON_MAX) return { ok: false, error: `The reason must be at most ${REVEAL_REASON_MAX} characters.` }
  return { ok: true, reason }
}

// ─── Directory filters ────────────────────────────────────────────────────────────────────────

export const REGISTRATION_STATUSES: readonly RegistrationStatus[] = ['confirmed', 'pending', 'cancelled', 'rejected', 'waitlisted']
/** Payment states that are NOT refund states (those are the refund filter's). */
export const PAYMENT_FILTERS: readonly PaymentStatus[] = ['paid', 'pending', 'not_required']
export const REFUND_FILTERS: readonly PaymentStatus[] = ['refund_pending', 'refunded']
export const PAGE_SIZES = [25, 50, 100] as const
export const DEFAULT_PAGE = 25

export interface DirectoryFilters {
  status:  RegistrationStatus | null
  /** paymentStatus equality — the payment OR the refund filter (both live on paymentStatus). */
  payment: PaymentStatus | null
  passId:  string | null
  checkin: 'yes' | 'no' | null
  q:       string | null
  limit:   number
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/

export type FilterParse = { ok: true; filters: DirectoryFilters } | { ok: false; error: string; field: string }

/** Parse the directory's query parameters. Unknown values are refused (400), never silently ignored. */
export function parseDirectoryFilters(get: (k: string) => string | null): FilterParse {
  const status = get('status') || null
  if (status && !REGISTRATION_STATUSES.includes(status as RegistrationStatus)) return { ok: false, field: 'status', error: 'Unknown registration status.' }
  const pay = get('payment') || null
  if (pay && !PAYMENT_FILTERS.includes(pay as PaymentStatus)) return { ok: false, field: 'payment', error: 'Unknown payment status.' }
  const refund = get('refund') || null
  if (refund && !REFUND_FILTERS.includes(refund as PaymentStatus)) return { ok: false, field: 'refund', error: 'Unknown refund status.' }
  if (pay && refund) return { ok: false, field: 'refund', error: 'Choose a payment status or a refund status, not both — they are the same field.' }
  const passId = get('passId') || null
  if (passId && !SAFE_ID.test(passId)) return { ok: false, field: 'passId', error: 'Invalid pass.' }
  const checkin = get('checkin') || null
  if (checkin && checkin !== 'yes' && checkin !== 'no') return { ok: false, field: 'checkin', error: 'Check-in filter must be yes or no.' }
  const rawQ = (get('q') ?? '').trim()
  const q = rawQ ? rawQ.slice(0, 120) : null
  const rawLimit = Number(get('limit') ?? DEFAULT_PAGE)
  const limit = (PAGE_SIZES as readonly number[]).includes(rawLimit) ? rawLimit : DEFAULT_PAGE
  return {
    ok: true,
    filters: {
      status: status as RegistrationStatus | null,
      payment: (pay ?? refund) as PaymentStatus | null,
      passId, checkin: checkin as 'yes' | 'no' | null, q, limit,
    },
  }
}

/** The filters as an audit row records them — values only, never a search term that could be personal data. */
export function filtersForAudit(f: DirectoryFilters): Record<string, string | boolean | null> {
  return {
    status: f.status, payment: f.payment, passId: f.passId, checkin: f.checkin,
    // The search text itself may be an email address or a name: the audit records THAT a search narrowed it.
    searched: !!f.q,
  }
}

// ─── Rows ─────────────────────────────────────────────────────────────────────────────────────

/** One directory row — masked contact data, no money. */
export interface AttendeeRow {
  registrationId: string
  name:           string
  email:          string | null
  phone:          string | null
  ticketCode:     string | null
  passId:         string | null
  passName:       string | null
  status:         string | null
  paymentStatus:  string | null
  checkedIn:      boolean
  checkedInAt:    string | null
  registeredAt:   string | null
  identifier:     string | null
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

export function isoOf(v: unknown): string | null {
  if (v && typeof (v as { toDate?: () => Date }).toDate === 'function') return (v as { toDate: () => Date }).toDate().toISOString()
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString()
  return null
}

export function attendeeRow(id: string, d: Record<string, unknown>): AttendeeRow {
  const a = (d.attendee ?? {}) as Record<string, unknown>
  const ident = (d.identifier ?? null) as { value?: unknown } | null
  return {
    registrationId: id,
    name: str(a.name) ?? '—',
    email: maskEmail(a.email),
    phone: maskPhone(a.phone),
    ticketCode: maskTicketCode(d.ticketCode),
    passId: str(d.passId), passName: str(d.passName),
    status: str(d.status), paymentStatus: str(d.paymentStatus),
    checkedIn: d.checkedIn === true, checkedInAt: d.checkedIn === true ? isoOf(d.checkedInAt) : null,
    registeredAt: isoOf(d.registeredAt),
    identifier: str(ident?.value) ?? str(d.bibNumber),
  }
}

// ─── Export masking ───────────────────────────────────────────────────────────────────────────

export type ExportContact = 'masked' | 'full'
export const EXPORT_ROW_CAP = 10_000

/** Gateway references: the last four characters only, in EVERY export — as every Event 360 list and drawer shows them. */
export const REFERENCE_EXPORT_KEYS: readonly string[] = ['paymentId', 'razorpayOrderId', 'referenceNumber', 'refundId']

/** Payment, order and refund references shortened, in a masked AND a full-contact export. */
export function shortenExportReferences(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row }
  for (const k of REFERENCE_EXPORT_KEYS) {
    const v = out[k]
    if (v !== null && v !== undefined && v !== '') out[k] = `…${String(v).slice(-4)}`
  }
  return out
}

/** Free text another system wrote: a provider's error message can quote the recipient. */
const PROVIDER_TEXT_KEYS: readonly string[] = ['emailFailureReason', 'whatsappFailureReason']

/**
 * Masks one export row (masked exports only). Form answers go through `maskedAnswer` — the rule the attendee drawer uses —
 * so an email address or phone number typed into an ordinary text question is hidden here too. `customTypes` is
 * fieldId → field type; an answer whose question is no longer on the form has no type and still gets the content check.
 */
export function maskExportRow(
  row: Record<string, unknown>, customTypes: Record<string, string>, prefix: string, scrub: (s: string) => string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row }
  for (const [k, v] of Object.entries(out)) {
    if (v === null || v === undefined || v === '') continue
    if (k === 'email') out[k] = maskEmail(v)
    else if (k === 'phone') out[k] = maskPhone(v)
    else if (k === 'ticketCode') out[k] = maskTicketCode(v)
    else if (PROVIDER_TEXT_KEYS.includes(k)) out[k] = scrub(String(v))
    else if (k.startsWith(prefix)) {
      const m = maskedAnswer(customTypes[k.slice(prefix.length)], v)
      if (m.masked) out[k] = m.value          // an ordinary answer keeps its own value and type
    }
  }
  return out
}
