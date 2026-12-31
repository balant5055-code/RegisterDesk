// EMAIL-DELIV-1 — WHY an email failed, from what the log ACTUALLY holds. PURE and client-safe (the Super Admin recovery
// page renders the same diagnosis the server decides with).
//
// What an emailLogs row can carry (nothing here invents more):
//   • `error` — one of: the provider's RAW diagnostic (the reminder engine / sign-in codes store errorDetail:
//     `name=X · message=… · code=… · requestId=… · httpStatusCode=N`; Resend: `type · message`), a NORMALISED label only
//     (the attendee senders: 'SES rate limit exceeded', 'Email rejected by SES', …), 'bounce' / 'complaint' (a provider
//     webhook), or RegisterDesk's own reason;
//   • `providerEvent` — the SES webhook's bounce / complaint record (bounce type, sub-type, SMTP diagnostic, time);
//   • `deliveryUnknown`, `provider`.
// A provider error CODE is shown only when the log holds one (a raw diagnostic, or "Email delivery failed (Code)"): a
// normalised label maps from several codes, so no code is guessed from it. A bounce or complaint is reported only when a
// provider webhook recorded one. Where the log holds no diagnostic, that is said: DIAGNOSTIC_UNAVAILABLE.
//
// Whether a resend may happen NOW is decided by the server at resend time (lib/email-recovery/server.ts) from live state;
// `retryable` here only says whether the PAST attempt was a definite, temporary non-send that a resend could fix.

import type { ProviderEventRecord } from '@/lib/email-logs/types'
import { SERVICE_RESTRICTED_MESSAGE } from '@/lib/events/serviceRestrictions'

export type FailureCategory =
  | 'invalid_address'        // the provider refused the address as malformed — never sent
  | 'hard_bounce'            // accepted, then the receiving server permanently rejected it — ONLY with SES's bounce type / sub-type
  | 'bounce_unknown'         // a bounce was reported, but the record holds no bounce type, sub-type or diagnostic
  | 'soft_bounce'            // a transient bounce the record gives no more specific reason for
  // RD-NOTIFY-ADMIN-02 — the receiving side, ONLY from SES's own bounce sub-type or SMTP diagnostic (never guessed):
  | 'null_mx'                // the recipient DOMAIN publishes a null MX (RFC 7505): it accepts no email at all
  | 'dns_failure'            // the recipient domain's mail servers could not be found (DNS lookup failed / no such domain)
  | 'recipient_server_temporary' // the recipient's mail server answered with a temporary (4xx) failure, or SES gave up retrying
  | 'mailbox_full'           // the recipient mailbox is full / over quota
  | 'invalid_recipient'      // the receiving server says the mailbox does not exist (user unknown / NoEmail)
  | 'ses_suppression'        // SES did not send: the address is on the SES suppression list (not a new bounce)
  | 'platform_suppression'   // RegisterDesk did not send: the address is on its own suppression list
  | 'complaint'              // the recipient reported the email as spam
  | 'rate_limit'             // provider rate limit / throttling / sending quota — not sent
  | 'invalid_credentials'    // the provider rejected RegisterDesk's credentials — not sent
  | 'sandbox_unverified'     // SES sandbox (recipient not verified) or an unverified sender identity — not sent
  | 'provider_rejection'     // the provider refused the message for another (or unrecorded) reason
  | 'configuration_error'    // email disabled / no provider / account suspended or paused — not sent
  | 'temporary_failure'      // the provider was unreachable before the request was sent, or a transient read failure
  | 'event_restricted'       // a Super Admin restricted email for the event
  | 'delivery_unknown'       // no definite answer — the email MAY have been delivered
  | 'unknown'                // no recognised or no recorded reason

/** U = the record holds no provider evidence to place it in A–E (nothing is guessed). */
export type FailureGroup = 'A' | 'B' | 'C' | 'D' | 'E' | 'U'

export interface FailureDiagnosis {
  category:       FailureCategory
  categoryLabel:  string
  group:          FailureGroup
  /** Permanent / temporary — null when the record cannot establish which (never guessed). */
  permanent:      boolean | null
  /** The past attempt was a definite, fixable non-send. Never true for permanent failures or "may have been delivered". */
  retryable:      boolean
  /** Human-readable: what happened and what it means. */
  explanation:    string
  /** The provider's own error code / bounce sub-type — only when the log holds it. */
  errorCode:      string | null
  httpStatus:     number | null
  /** The provider's message / SMTP diagnostic, addresses masked — or DIAGNOSTIC_UNAVAILABLE. */
  diagnostic:     string
  diagnosticAvailable: boolean
  /** What the log stored as its reason, addresses masked ('' when nothing). */
  storedReason:   string
  bounceType:     string | null
  bounceSubType:  string | null
  providerEventAt: string | null
}

export const DIAGNOSTIC_UNAVAILABLE = 'Failure reason unavailable – provider diagnostic not received'
/** The explanation of a bounce whose type the record does not hold. */
export const BOUNCE_TYPE_UNKNOWN_EXPLANATION = 'Provider diagnostic not received'
/** The exact `error` the email transports store for a suppressed recipient (lib/email/ses.ts, resend.ts). */
export const SUPPRESSED_ERROR = 'Recipient is suppressed'

export const CATEGORY_LABEL: Record<FailureCategory, string> = {
  invalid_address:      'Invalid email address',
  hard_bounce:          'Hard bounce',
  bounce_unknown:       'Bounce – type unknown',
  soft_bounce:          'Soft / transient bounce',
  null_mx:              'Recipient domain accepts no email (null MX)',
  dns_failure:          'Recipient domain DNS lookup failed',
  recipient_server_temporary: 'Temporary recipient mail-server failure',
  mailbox_full:         'Mailbox full',
  invalid_recipient:    'Invalid recipient (mailbox does not exist)',
  ses_suppression:      'SES suppression',
  platform_suppression: 'RegisterDesk suppression',
  complaint:            'Recipient complaint',
  rate_limit:           'Rate limit / throttling',
  invalid_credentials:  'Invalid provider credentials',
  sandbox_unverified:   'SES sandbox / unverified identity',
  provider_rejection:   'Provider rejection',
  configuration_error:  'Configuration error',
  temporary_failure:    'Temporary failure',
  event_restricted:     'Event email restricted',
  delivery_unknown:     'Delivery unknown',
  unknown:              'Unknown / unavailable diagnostic',
}

const SPEC: Record<FailureCategory, { group: FailureGroup; permanent: boolean | null; retryable: boolean }> = {
  invalid_address:      { group: 'B', permanent: true,  retryable: false },
  hard_bounce:          { group: 'B', permanent: true,  retryable: false },
  bounce_unknown:       { group: 'U', permanent: null,  retryable: false },   // delivery status cannot be safely established
  soft_bounce:          { group: 'D', permanent: false, retryable: true  },
  // A domain with no mail service, or one whose DNS SES could not resolve after hours of retries: a resend cannot
  // succeed until the domain is fixed, so it is never retried from here. Permanence is set from the event (below).
  null_mx:              { group: 'B', permanent: true,  retryable: false },
  dns_failure:          { group: 'B', permanent: null,  retryable: false },
  recipient_server_temporary: { group: 'D', permanent: false, retryable: true },
  mailbox_full:         { group: 'D', permanent: false, retryable: true  },
  invalid_recipient:    { group: 'B', permanent: true,  retryable: false },
  ses_suppression:      { group: 'E', permanent: true,  retryable: false },
  platform_suppression: { group: 'E', permanent: true,  retryable: false },
  complaint:            { group: 'E', permanent: true,  retryable: false },
  rate_limit:           { group: 'D', permanent: false, retryable: true  },
  invalid_credentials:  { group: 'A', permanent: false, retryable: true  },
  sandbox_unverified:   { group: 'A', permanent: false, retryable: true  },
  provider_rejection:   { group: 'A', permanent: true,  retryable: false },
  configuration_error:  { group: 'C', permanent: false, retryable: true  },
  temporary_failure:    { group: 'D', permanent: false, retryable: true  },
  event_restricted:     { group: 'C', permanent: false, retryable: true  },
  delivery_unknown:     { group: 'U', permanent: null,  retryable: false },
  unknown:              { group: 'U', permanent: null,  retryable: false },
}

export const FAILURE_GROUP_LABEL: Record<FailureGroup, string> = {
  A: 'Amazon SES / provider account', B: 'Recipient address', C: 'RegisterDesk / configuration', D: 'Temporary', E: 'Permanent (suppressed / complaint)',
  U: 'Not established — no provider evidence',
}

// ─── parsing what the log holds ──────────────────────────────────────────────────────────────────────────────────────

/** Every email address in a provider string, masked. */
export function maskAddresses(s: string): string {
  return s.replace(/[^\s@<>()[\]"',;:]+@[^\s@<>()[\]"',;:]+/g, m => maskEmail(m))
}

export interface ParsedProviderError { code: string | null; httpStatus: number | null; message: string | null; raw: boolean }

/** PURE — the code / status / message a stored `error` actually contains (nothing guessed). */
export function parseProviderError(error: string): ParsedProviderError {
  const e = error.trim()
  if (/(?:^|\s·\s)name=/.test(e)) {                                         // SES errorDetail
    const f: Record<string, string> = {}
    for (const part of e.split(/\s·\s/)) { const m = /^([a-zA-Z]+)=([\s\S]*)$/.exec(part.trim()); if (m) f[m[1]] = m[2].trim() }
    const status = Number(f.httpStatusCode)
    return { code: f.name || f.code || null, httpStatus: Number.isFinite(status) && status > 0 ? status : null, message: f.message || null, raw: true }
  }
  const resend = /^([a-z][a-z0-9_]+) · ([\s\S]+)$/.exec(e)                  // Resend errorDetail: `type · message`
  if (resend) return { code: resend[1], httpStatus: null, message: resend[2].trim(), raw: true }
  const wrapped = /^Email delivery failed \(([A-Za-z]+)\)$/.exec(e)          // the SES normaliser's fallback keeps the name
  if (wrapped) return { code: wrapped[1], httpStatus: null, message: null, raw: false }
  return { code: null, httpStatus: null, message: null, raw: false }
}

const THROTTLE_CODES = new Set(['ThrottlingException', 'TooManyRequestsException', 'LimitExceededException', 'rate_limit_exceeded', 'daily_quota_exceeded'])
const CREDENTIAL_CODES = new Set([
  'UnrecognizedClientException', 'InvalidClientTokenId', 'SignatureDoesNotMatch', 'AccessDeniedException', 'IncompleteSignature',
  'ExpiredTokenException', 'missing_api_key', 'invalid_api_key', 'restricted_api_key',
])
const ACCOUNT_CODES = new Set(['AccountSuspendedException', 'SendingPausedException'])
const ADDRESS_HINT = /\b(address|domain|recipient|mailbox|local[- ]part|dot-dot)\b|`to`|\bto\b field/i

// RD-NOTIFY-ADMIN-02 — receiving-side evidence in an SES bounce diagnostic / status. Matched ONLY against what SES
// recorded (bouncedRecipients[].diagnosticCode / status); with no diagnostic none of these is ever chosen.
const NULL_MX_DIAG      = /null\s*MX|\b5\.1\.10\b|does not accept (e-?)?mail/i
const DNS_FAIL_DIAG     = /unable to (look ?up|resolve) DNS|DNS (lookup|resolution) (failed|error)|host or domain name not found|domain (name )?not found|NXDOMAIN|no (MX|mail exchanger)|\b5\.1\.2\b|\b[45]\.4\.4\b/i
const MAILBOX_FULL_DIAG = /mailbox (is )?full|over quota|quota exceeded|insufficient (system )?storage|\b[45]\.2\.2\b/i
const NO_MAILBOX_DIAG   = /\b5\.1\.1\b|user unknown|unknown user|no such (user|mailbox|recipient)|mailbox (unavailable|not found|does not exist)|recipient (address )?(rejected|not found|unknown)|address rejected/i
const TEMP_SERVER_DIAG  = /(^|[^0-9.])4\d\d([^0-9]|$)|\b4\.\d{1,3}\.\d{1,3}\b|message expired/i

// ─── the diagnosis ───────────────────────────────────────────────────────────────────────────────────────────────────

export interface DiagnosableLog {
  status?:            string | null
  error?:             string | null
  deliveryUnknown?:   boolean | null
  lastProviderEvent?: string | null
  providerEvent?:     Partial<ProviderEventRecord> | null
}

export function diagnoseEmailFailure(log: DiagnosableLog): FailureDiagnosis {
  const error = (log.error ?? '').trim()
  const ev = log.providerEvent ?? null
  const evKind = ev?.kind ?? log.lastProviderEvent ?? null
  const parsed = parseProviderError(error)
  const storedReason = maskAddresses(error).slice(0, 400)
  const parsedMessage = parsed.message ? maskAddresses(parsed.message).slice(0, 400) : ''

  /** `diagnostic` omitted ⇒ the parsed provider message (if the log holds one); '' ⇒ the log holds none. */
  const out = (category: FailureCategory, explanation: string, o: Partial<FailureDiagnosis> = {}): FailureDiagnosis => {
    const diagnostic = o.diagnostic !== undefined ? o.diagnostic : parsedMessage
    return {
      category, categoryLabel: CATEGORY_LABEL[category], ...SPEC[category], explanation,
      errorCode: parsed.code, httpStatus: parsed.httpStatus,
      storedReason, bounceType: null, bounceSubType: null, providerEventAt: null,
      ...o,
      diagnostic: diagnostic || DIAGNOSTIC_UNAVAILABLE, diagnosticAvailable: !!diagnostic,
    }
  }

  // 1. A provider WEBHOOK event: the newest, most specific fact (SES confirmed it).
  if (ev && (ev.kind === 'bounce' || ev.kind === 'transient_bounce' || ev.kind === 'complaint')) {
    const extra: Partial<FailureDiagnosis> = {
      errorCode: ev.bounceSubType ?? ev.complaintType ?? null, httpStatus: null,
      diagnostic: ev.diagnostic ? maskAddresses(ev.diagnostic).slice(0, 400) : '',
      bounceType: ev.bounceType ?? null, bounceSubType: ev.bounceSubType ?? null, providerEventAt: ev.at ?? null,
    }
    if (ev.kind === 'complaint') return out('complaint', 'The recipient marked this email as spam (reported by Amazon SES). Never resent.', extra)
    // RD-NOTIFY-ADMIN-02 — what the RECEIVING side said, from SES's sub-type / diagnostic only. Suppression sub-types
    // keep their meaning (checked first below for permanent bounces; never a transient sub-type).
    const diag = ev.diagnostic ?? ''
    const permanentEv = ev.kind === 'bounce'
    if (ev.bounceSubType !== 'OnAccountSuppressionList' && ev.bounceSubType !== 'Suppressed') {
      if (diag && NULL_MX_DIAG.test(diag)) {
        return out('null_mx', 'The recipient’s domain publishes a “null MX” record: it does not accept email at all. The address cannot receive mail until the domain owner configures a mail server. Not resent.', extra)
      }
      if (diag && DNS_FAIL_DIAG.test(diag)) {
        return out('dns_failure', permanentEv
          ? 'The recipient’s domain could not be found in DNS, so Amazon SES could not locate its mail server. Check the domain in the address. Not resent.'
          : 'Amazon SES could not look up the recipient domain’s mail servers in DNS and gave up after retrying. Usually the domain has no working mail service, or its DNS is broken. Not resent until the domain is checked.',
          { ...extra, permanent: permanentEv ? true : false })
      }
      if (ev.bounceSubType === 'MailboxFull' || (diag && MAILBOX_FULL_DIAG.test(diag))) {
        return out('mailbox_full', 'The recipient’s mailbox is full (over quota). Temporary — a resend may succeed once they free space.', extra)
      }
      if (permanentEv && (ev.bounceSubType === 'NoEmail' || (diag && NO_MAILBOX_DIAG.test(diag)))) {
        return out('invalid_recipient', 'The receiving server says this mailbox does not exist (user unknown). The address is wrong or closed. Never resent.', extra)
      }
    }
    if (ev.kind === 'transient_bounce') {
      if (diag && TEMP_SERVER_DIAG.test(diag)) {
        return out('recipient_server_temporary', 'The recipient’s mail server answered with a temporary failure, and Amazon SES has already retried it. A later resend may succeed.', extra)
      }
      return out('soft_bounce', `The receiving server temporarily refused the email (${ev.bounceSubType ?? 'transient'}). Amazon SES has already retried it.`, extra)
    }
    if (ev.bounceSubType === 'OnAccountSuppressionList') {
      return out('ses_suppression', 'Amazon SES did not send this email: the address is on the SES account suppression list from an EARLIER bounce or complaint. This is not a new bounce. Verify the address and the suppression reason before any resend.', extra)
    }
    if (ev.bounceSubType === 'Suppressed') {
      return out('ses_suppression', 'Amazon SES did not send this email: the address is on the SES global suppression list (it has hard-bounced for many senders). This is not a new bounce.', extra)
    }
    // A hard bounce ONLY on SES's own evidence: its bounce type (Permanent) or sub-type is on the record.
    if (ev.bounceType || ev.bounceSubType) {
      return out('hard_bounce', `The address was accepted, then the receiving server permanently rejected it (${ev.bounceType ?? 'Permanent'} · ${ev.bounceSubType ?? 'no sub-type'}) — usually the mailbox does not exist. Never resent.`, extra)
    }
    return out('bounce_unknown', BOUNCE_TYPE_UNKNOWN_EXPLANATION, extra)
  }
  if (evKind === 'complaint') return out('complaint', 'The recipient marked this email as spam (reported by the provider). Never resent.', { diagnostic: '' })

  // 2. A generic "bounce" (older SES webhook; the Resend webhook for ANY bounce): no type, sub-type or diagnostic — whether
  //    it was permanent, temporary or an SES suppression is NOT established, so it is not called a hard bounce, and its
  //    delivery status cannot be safely established: never retried.
  if (error === 'bounce') return out('bounce_unknown', BOUNCE_TYPE_UNKNOWN_EXPLANATION, { diagnostic: '' })
  if (error === 'complaint') return out('complaint', 'The provider reported a spam complaint. Never resent.', { diagnostic: '' })

  // 3. Not sent by RegisterDesk's own decision, or no definite answer.
  if (error === SUPPRESSED_ERROR) {
    return out('platform_suppression', 'RegisterDesk did not send this email: the address is on its suppression list (an earlier SES bounce or complaint). Never resent automatically.', { diagnostic: '' })
  }
  if (log.deliveryUnknown === true || /^(Email send timed out|Email provider timed out)$/.test(error)) {
    return out('delivery_unknown', 'The provider gave no definite answer (timeout, dropped connection or server error) — the email may already have been delivered, so it is never resent automatically.')
  }
  if (error === SERVICE_RESTRICTED_MESSAGE.email) return out('event_restricted', 'Not sent: a Super Admin had restricted email for this event. It can be resent once email is allowed again.', { diagnostic: '' })
  if (error === 'email_disabled') return out('configuration_error', 'Not sent: email was switched off platform-wide in Business Configuration.', { diagnostic: '' })
  if (error === 'provider_unavailable') return out('configuration_error', 'Not sent: the selected email provider was not configured on the server.', { diagnostic: '' })
  if (error === 'Email service unreachable (not sent)') return out('temporary_failure', 'Not sent: the email service could not be reached, and the request provably never left RegisterDesk.', { diagnostic: '' })
  if (error === 'event controls could not be read' || error === 'deferred_deadline' || error === 'Retry could not be completed') {
    return out('temporary_failure', 'Not sent: a transient problem inside RegisterDesk stopped the attempt before the provider was called.', { diagnostic: '' })
  }

  // 4. The provider's answer — by its CODE when the log holds one, else by the normalised label.
  const code = parsed.code ?? ''
  const msg = parsed.message ?? ''
  if (THROTTLE_CODES.has(code) || /^(SES rate limit exceeded|Email provider rate limit reached)$/.test(error)) {
    return out('rate_limit', 'Not sent: the provider refused it because RegisterDesk sent too fast (rate limit / throttling). A temporary failure — safe to resend.')
  }
  if (error === 'SES sending quota exceeded') return out('rate_limit', 'Not sent: the Amazon SES 24-hour sending quota was reached. Temporary — safe to resend once the quota resets.', { diagnostic: '' })
  if (CREDENTIAL_CODES.has(code) || error === 'Email provider rejected the credentials') {
    return out('invalid_credentials', 'Not sent: the provider rejected RegisterDesk’s credentials (invalid, expired or unauthorised key). Fix the credentials, then it is safe to resend.')
  }
  if (code === 'MessageRejected' && /not verified/i.test(msg)) {
    return out('sandbox_unverified', 'Not sent: Amazon SES was in sandbox mode and the recipient address was not verified. Safe to resend once SES production access is active.')
  }
  if (code === 'MailFromDomainNotVerifiedException' || error === 'Sender identity not verified in SES') {
    return out('sandbox_unverified', 'Not sent: the sender identity (address or domain) was not verified in Amazon SES. Safe to resend once it is verified.')
  }
  if (ACCOUNT_CODES.has(code) || error === 'SES account suspended' || error === 'SES sending is paused') {
    return out('configuration_error', 'Not sent: the Amazon SES account was suspended or its sending paused.')
  }
  if ((code === 'BadRequestException' || code === 'validation_error' || code === 'InvalidParameterValue') && ADDRESS_HINT.test(msg)) {
    return out('invalid_address', 'Not sent: the provider refused the address as malformed. It was never delivered and is not a bounce. Correct the address first.')
  }
  if (code === 'MessageRejected' || code === 'BadRequestException' || code === 'validation_error' || code === 'InvalidParameterValue') {
    return out('provider_rejection', 'Not sent: the provider refused the message. See the provider diagnostic. Not resent automatically.')
  }
  if (error === 'Invalid email request') {
    return out('provider_rejection', 'Not sent: Amazon SES refused the request as invalid. This log kept only the normalised label, so the specific reason (often a malformed address) was not recorded. Not resent automatically.', { diagnostic: '' })
  }
  if (error === 'Email rejected by SES' || error === 'Email rejected by Resend') {
    return out('provider_rejection', 'Not sent: the provider rejected the message. This log kept only the normalised label, so the provider’s reason was not recorded. Not resent automatically.', { diagnostic: '' })
  }

  // 5. Anything else is NOT guessed.
  if (!error) return out('unknown', 'No failure reason was recorded for this email.', { diagnostic: '' })
  return out('unknown', 'The stored reason is not a recognised provider error. Review the stored reason before any resend; it is not resent automatically.')
}

// ─── shared helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

/** The template keys the recovery workflow can resend today: both go through the registration's ONE outbox message. */
export const RESENDABLE_TEMPLATE_KEYS: ReadonlySet<string> = new Set(['registration_submitted', 'registration_approved'])

export const EMAIL_TYPE_LABEL: Record<string, string> = {
  registration_submitted: 'Registration confirmation', registration_approved: 'Registration approval',
  registration_rejected: 'Registration rejected', registration_cancelled: 'Registration cancelled',
  registration_pending_approval: 'Awaiting approval', refund_confirmed: 'Refund confirmation',
  event_reminder: 'Event reminder', broadcast: 'Broadcast', event_cancelled: 'Event cancelled', event_updated: 'Event updated',
  spot_available: 'Waitlist — spot available', waitlist_joined: 'Waitlist joined', donation_receipt: 'Donation receipt',
  EMAIL_VERIFICATION: 'Email verification',
}
export const emailTypeLabel = (k: string): string => EMAIL_TYPE_LABEL[k] ?? (k || 'Unknown type')
export const providerLabel = (p: string): string => (p === 'ses' ? 'Amazon SES' : p === 'resend' ? 'Resend' : p || 'Unknown')

/** "as•••@gmail.com" — enough to tell rows apart, never the full address. */
export function maskEmail(email: string): string {
  const e = email.trim()
  const at = e.lastIndexOf('@')
  if (at < 1) return '•••'
  const local = e.slice(0, at)
  return `${local.slice(0, Math.min(2, local.length))}•••${e.slice(at)}`
}
