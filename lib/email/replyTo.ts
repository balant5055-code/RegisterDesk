// EMAIL-REL-5 — the PLATFORM reply-to address. Server-only policy, pure helpers.
//
// Source (Business Configuration, edited by admins only — never a value from a browser request):
//   communication.email.replyTo   (the email channel's own setting)  →  else  branding.defaultReplyTo
// Both default to '' ⇒ NO Reply-To header: behaviour is unchanged until an admin sets one.
//
// The address is validated and normalized server-side on every use (the communication field's own validator only
// checks "is a string"). An invalid value is DROPPED — the email is sent without a Reply-To, never with a malformed
// or header-injecting one — and reported (without the value) so it can be fixed.
//
// The sending identity is untouched: From stays the verified RegisterDesk sender (SES_FROM_EMAIL / RESEND_FROM_EMAIL).
// A Reply-To only tells mail clients where replies go; it cannot change who the mail is from.
//
// NOT implemented (policy undecided — see the Phase 5 report): an ORGANIZER reply-to for attendee emails. No
// organizer-level reply-to field exists today (emailBranding.supportEmail is a footer mailto link only), and routing
// attendee replies to an organizer-entered address is a product decision.

const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/

/** Pure: a safe, normalized single address, or null. Rejects lists, display names, CR/LF and reserved test domains. */
export function normalizeReplyTo(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!s || s.length > 254 || /[\r\n\s,;<>"]/.test(s)) return null
  if (!EMAIL.test(s)) return null
  const [local, domain] = [s.slice(0, s.lastIndexOf('@')), s.slice(s.lastIndexOf('@') + 1).toLowerCase()]
  if (local.length > 64) return null
  if (/\.(invalid|test|example|localhost)$/.test(domain) || domain === 'localhost') return null
  return `${local}@${domain}`
}

export type ReplyToResolution =
  | { address: string; source: 'communication.email.replyTo' | 'branding.defaultReplyTo' }
  | { address: null; source: 'none' | 'invalid'; invalidField?: string }

/** Pure: the platform reply-to from the two configured fields (the channel setting wins when set). */
export function resolvePlatformReplyTo(communicationReplyTo: unknown, brandingReplyTo: unknown): ReplyToResolution {
  const pick = (raw: unknown, source: 'communication.email.replyTo' | 'branding.defaultReplyTo'): ReplyToResolution | null => {
    if (typeof raw !== 'string' || !raw.trim()) return null
    const address = normalizeReplyTo(raw)
    return address ? { address, source } : { address: null, source: 'invalid', invalidField: source }
  }
  return pick(communicationReplyTo, 'communication.email.replyTo') ?? pick(brandingReplyTo, 'branding.defaultReplyTo') ?? { address: null, source: 'none' }
}

let warned = ''
/** Logs an invalid configured reply-to once per field (never the value). */
export function warnInvalidReplyTo(r: ReplyToResolution): void {
  if (r.address !== null || r.source !== 'invalid' || warned === r.invalidField) return
  warned = r.invalidField ?? ''
  console.warn('[email] the configured reply-to address is invalid and is ignored', { field: r.invalidField })
}

/** Pure: is this the shape of a verified sender address (used to report a misconfigured From at startup). */
export function senderAddressProblem(fromEmail: string): string | null {
  if (!fromEmail) return 'missing'
  const n = normalizeReplyTo(fromEmail)
  if (!n) return 'not_a_valid_address'
  return null
}
