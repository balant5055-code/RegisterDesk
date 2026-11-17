// RD-WA-RETRY-01 · WhatsApp failure taxonomy — the ONE classification both the API and the
// dashboard speak.
//
// WHY THIS EXISTS. `lib/whatsapp/errors.ts` already normalises a Meta response into a safe
// message, but that message is prose: it is written for a log line, it changes whenever the
// copy is improved, and it cannot be branched on. Deciding "is this recoverable?", "should we
// warn about duplicates?" or "is the number the problem?" by matching on English is exactly
// how a UI silently stops recognising a case. This module turns the SAME inputs into a stable
// symbol instead, so behaviour keys off the symbol and prose stays free to change.
//
// PURE AND CLIENT-SAFE BY CONSTRUCTION. No imports at all — not the Admin SDK, not a route,
// nothing. The dashboard renders these strings, so anything else would bundle a server module
// into the browser.
//
// ═══ THE DISTINCTION THIS MUST NEVER LOSE ════════════════════════════════════
//
//   httpStatus 4xx      → Meta answered with a REFUSAL (bad request, auth, rate limit…). Nothing
//                         was queued. The outcome is a DECISION and is definite.
//   httpStatus 5xx      → Meta's own server failed while handling the request (Phase 5A). It
//                         may have failed AFTER queueing the message, and the wamid that would
//                         prove it never came back. Delivery is INDETERMINATE, not failed.
//   httpStatus ABSENT   → the request never completed (timeout / socket), or Meta's answer could
//                         not be read. Meta may already have accepted and queued the message;
//                         the wamid needed to reconcile it only ever arrives in the response we
//                         did not get. Delivery is genuinely INDETERMINATE, not failed.
//
// `isWhatsAppDeliveryUncertain` below is that structural rule, and every WhatsApp sender uses it
// to set `deliveryUnknown` (and to keep, rather than release, the message's funding hold). It is
// deliberately NOT string matching, so it cannot drift with Meta error copy. The failure LABELS
// (`classifyWhatsAppFailure`) are unchanged: a 5xx is still labelled META_SERVER_ERROR.

/** Stable failure categories. Behaviour branches on these, never on the message text. */
export type WhatsAppFailureReason =
  | 'INVALID_WHATSAPP_NUMBER'
  | 'INVALID_RECIPIENT'
  | 'TEMPLATE_ERROR'
  | 'AUTHENTICATION_ERROR'
  | 'RATE_LIMITED'
  | 'META_SERVER_ERROR'
  | 'NETWORK_TIMEOUT'
  | 'NETWORK_ERROR'
  | 'UNKNOWN_ERROR'

/**
 * Phase 5A.2 / 5A.3 — the ONE sentence for an outcome with no answer from Meta at all (timeout,
 * network interruption): delivery is unknown, not failed. Used for the stored reason
 * (describeUncertainWhatsAppOutcome) and for the logs page headline of the transport labels below.
 */
export const WHATSAPP_NO_RESPONSE_MESSAGE = 'Delivery status unknown — no response from Meta.'

/**
 * Phase 5A.3 — the stored reason for an organizer WhatsApp row that was still PENDING long after its
 * send (the process ended before the provider response was recorded, and no Meta webhook arrived).
 * Unknown — Meta may or may not have received it.
 */
export const WHATSAPP_OUTCOME_UNCONFIRMED_MESSAGE = 'Delivery status unknown — the send outcome could not be confirmed.'

/**
 * Organizer-facing copy. One sentence, no Meta codes, no jargon — the code and the raw
 * provider text stay available in Details, they just do not lead.
 * Phase 5A.3 — both transport labels (no HTTP status) read the approved no-response sentence.
 */
export const WHATSAPP_FAILURE_MESSAGE: Record<WhatsAppFailureReason, string> = {
  INVALID_WHATSAPP_NUMBER: 'This number is not registered on WhatsApp.',
  INVALID_RECIPIENT:       'This WhatsApp number is invalid. Please update the attendee’s number.',
  TEMPLATE_ERROR:          'WhatsApp could not send this message because the message template is unavailable or rejected.',
  AUTHENTICATION_ERROR:    'WhatsApp service authentication failed. Please check the WhatsApp configuration.',
  RATE_LIMITED:            'WhatsApp is temporarily rate-limiting messages. Please try again shortly.',
  META_SERVER_ERROR:       'WhatsApp temporarily failed to process this message.',
  NETWORK_TIMEOUT:         WHATSAPP_NO_RESPONSE_MESSAGE,
  NETWORK_ERROR:           WHATSAPP_NO_RESPONSE_MESSAGE,
  UNKNOWN_ERROR:           'WhatsApp delivery could not be confirmed.',
}

/**
 * Reasons whose cause is the RECIPIENT rather than the platform. Retry stays available for
 * them — the product rule is that every non-sent message has a recovery action — but the UI
 * says plainly that resending an unchanged number will fail the same way.
 */
const RECIPIENT_FAULT: ReadonlySet<WhatsAppFailureReason> = new Set([
  'INVALID_WHATSAPP_NUMBER', 'INVALID_RECIPIENT',
])

export function isRecipientFault(reason: WhatsAppFailureReason): boolean {
  return RECIPIENT_FAULT.has(reason)
}

/**
 * Meta Graph error codes this repository actually recognises, mapped to a category.
 *
 * Deliberately derived from `normalizeMetaError` in lib/whatsapp/errors.ts and NOTHING else —
 * no code is invented here. If Meta returns a code the normaliser does not know, it lands on
 * the httpStatus fallback below rather than being guessed at.
 *
 * NOTE ON `INVALID_WHATSAPP_NUMBER`: no code in this repository identifies "the number is not
 * a WhatsApp user" (Meta signals it outside the set the normaliser handles). The category is
 * defined because the UI must be able to say it, and because the Meta STATUS WEBHOOK can
 * deliver such a code on a failed delivery receipt — but nothing maps to it from the send
 * path yet. Adding the mapping means adding the code to errors.ts first, from Meta's
 * documentation, not from here.
 */
const CODE_REASON: Readonly<Record<number, WhatsAppFailureReason>> = {
  190:    'AUTHENTICATION_ERROR',   // access token expired / invalid
  10:     'AUTHENTICATION_ERROR',   // permission denied
  200:    'AUTHENTICATION_ERROR',
  803:    'AUTHENTICATION_ERROR',
  100:    'INVALID_RECIPIENT',      // invalid request parameter — in this send path the only
                                   // caller-supplied parameter is the recipient
  131030: 'INVALID_RECIPIENT',     // number not in the allowed list
  131047: 'TEMPLATE_ERROR',        // re-engagement required (24h window closed)
  132000: 'TEMPLATE_ERROR',        // template missing or not approved
  4:      'RATE_LIMITED',
  80007:  'RATE_LIMITED',
  130429: 'RATE_LIMITED',
  131048: 'RATE_LIMITED',          // messaging limit reached
  1:      'META_SERVER_ERROR',
  2:      'META_SERVER_ERROR',
}

export interface ClassifyInput {
  /** Meta Graph error code, when Meta returned one. */
  code?:       number | null
  /** HTTP status of the Graph response. ABSENT ⇒ the request never completed. */
  httpStatus?: number | null
  /**
   * The stored failure text. Used ONLY to tell a timeout from another transport failure, and
   * only when there is no httpStatus — i.e. where no structural signal exists at all. Never
   * consulted for a response Meta actually produced.
   */
  error?:      string | null
}

/**
 * Classify one failed WhatsApp attempt.
 *
 * Order matters: the structural transport check runs FIRST, so a request that never reached
 * Meta can never be mistaken for a Meta decision no matter what code or text is present.
 */
export function classifyWhatsAppFailure(input: ClassifyInput): WhatsAppFailureReason {
  const httpStatus = typeof input.httpStatus === 'number' ? input.httpStatus : undefined

  // ── Transport: Meta never returned a verdict ────────────────────────────────
  if (httpStatus === undefined) {
    // `normalizeMetaNetworkError` emits exactly two messages, and this is the one place the
    // difference is only expressible in text — there is no status to read. A timeout and a
    // dead socket are both indeterminate; they differ only in what we tell the organizer.
    const text = (input.error ?? '').toLowerCase()
    if (text.includes('timed out') || text.includes('timeout')) return 'NETWORK_TIMEOUT'
    if (text.includes('network')) return 'NETWORK_ERROR'
    return 'UNKNOWN_ERROR'
  }

  // ── Meta answered: label it (a 5xx stays UNCERTAIN — see isWhatsAppDeliveryUncertain) ──
  const code = typeof input.code === 'number' ? input.code : undefined
  if (code !== undefined && CODE_REASON[code]) return CODE_REASON[code]

  if (httpStatus === 401 || httpStatus === 403) return 'AUTHENTICATION_ERROR'
  if (httpStatus === 429)                       return 'RATE_LIMITED'
  if (httpStatus >= 500)                        return 'META_SERVER_ERROR'
  return 'UNKNOWN_ERROR'
}

/**
 * Reasons an automatic resend may be attempted for, WITHOUT risking a duplicate message.
 *
 * ═══ THE RULE: RETRY ONLY WHAT META DEFINITIVELY REFUSED ═════════════════════
 * A retry is safe only when we know no message exists. That is true for exactly one class of
 * failure: Meta ANSWERED, and its answer was "not accepted, try later". Everything else is
 * excluded, for two different reasons:
 *
 *   · INDETERMINATE — `NETWORK_TIMEOUT`, `NETWORK_ERROR`, `UNKNOWN_ERROR`. These are the
 *     httpStatus-absent cases: the request never completed, so Meta may already have accepted
 *     and queued the message while the wamid that would prove it was lost with the response.
 *     Resending is how one attendee gets the same paid template twice. The whole point of the
 *     httpStatus distinction at the top of this file is that this case is NOT a failure, and
 *     it must not be treated as one here either.
 *
 *   · PERMANENT — `INVALID_RECIPIENT`, `INVALID_WHATSAPP_NUMBER`, `TEMPLATE_ERROR`,
 *     `AUTHENTICATION_ERROR`. Meta answered with a verdict that an identical resend cannot
 *     change. Retrying burns budget on a guaranteed second refusal and delays every recipient
 *     queued behind it.
 *
 * This is deliberately NOT the same question as `isRecipientFault`. That one asks "whose fault
 * is it" for the organizer's benefit and keeps MANUAL resend available for everything. This
 * one asks "may the machine resend this unattended", and is far narrower.
 *
 * ═══ WHY NOT `NormalizedMetaError.retriable` ═════════════════════════════════
 * errors.ts already carries a `retriable` hint, and reusing it would look like the obvious
 * economy. It is the wrong question. `normalizeMetaNetworkError` sets `retriable: true` for a
 * TIMEOUT and for a dead socket — correct for its purpose, which is "is it worth attempting
 * the HTTP call again", but catastrophic as a resend rule: those are exactly the cases where
 * Meta may already hold the message. Driving automatic resends off that flag would send a
 * second paid template to every attendee whose first send timed out.
 *
 * Transport-retry safety and delivery-duplicate safety are different questions that agree
 * everywhere except the one case that costs money. Hence a separate, narrower predicate.
 */
const AUTO_RETRYABLE: ReadonlySet<WhatsAppFailureReason> = new Set([
  'RATE_LIMITED',       // Meta REFUSED with 429 / a rate-limit code — nothing was queued.
  'META_SERVER_ERROR',  // Meta REFUSED with a "temporarily unavailable" code (1 / 2) on a 4xx.
])

/**
 * Is this reason, BY ITSELF, the kind of refusal a resend can fix? A reason alone is NOT enough to
 * resend: a 5xx (labelled META_SERVER_ERROR, or RATE_LIMITED when it carries a rate-limit code) is
 * an UNCERTAIN outcome. Automatic senders must use `mayAutoResendWhatsApp`, which checks both.
 */
export function isRetryableWhatsAppFailure(reason: WhatsAppFailureReason): boolean {
  return AUTO_RETRYABLE.has(reason)
}

/**
 * Phase 5A — was this failed send's outcome UNCERTAIN (Meta may have accepted the message)?
 *
 *   · no HTTP status — the request never completed (timeout, dropped connection) or Meta's
 *     answer could not be read;
 *   · HTTP 5xx — Meta's server failed while handling it, possibly after queueing it.
 *
 * Only a 4xx (incl. 429) is a DEFINITE refusal. An uncertain outcome is never recorded as failed,
 * never auto-resent, and KEEPS its funding hold for Meta's status webhook (or the hold sweep) to
 * settle. A successful send is never uncertain.
 */
export function isWhatsAppDeliveryUncertain(result: { success?: boolean; httpStatus?: number | null }): boolean {
  if (result.success === true) return false
  const httpStatus = typeof result.httpStatus === 'number' ? result.httpStatus : undefined
  return httpStatus === undefined || httpStatus >= 500
}

/**
 * Phase 5A.1 — the organizer-facing sentence for a Meta 5xx: WhatsApp answered with a server error
 * and never confirmed the message. It says "did not confirm", never "failed" — the message may have
 * been delivered. (The HTTP status and Meta's own text stay in the row's providerResponse.)
 */
export const WHATSAPP_SERVER_ERROR_UNCONFIRMED_MESSAGE =
  'WhatsApp reported a server error and did not confirm whether the message was delivered.'

/**
 * Phase 5A — the stored reason for an uncertain outcome (says "unknown", never claims non-delivery).
 * Phase 5A.1 — a Meta 5xx uses WHATSAPP_SERVER_ERROR_UNCONFIRMED_MESSAGE. An outcome with NO answer
 * at all (timeout, dropped connection, unreadable reply) keeps its own wording: Meta reported no
 * server error there, so the sentence must not claim one.
 * Phase 5A.2 — that sentence is fixed: WHATSAPP_NO_RESPONSE_MESSAGE (declared beside the message map,
 * which uses it too). The transport detail (timeout, dropped connection) stays in the row's
 * providerResponse, as Meta's text does for a 5xx.
 */
export function describeUncertainWhatsAppOutcome(result: { httpStatus?: number | null; error?: string | null }): string {
  return typeof result.httpStatus === 'number'
    ? WHATSAPP_SERVER_ERROR_UNCONFIRMED_MESSAGE
    : WHATSAPP_NO_RESPONSE_MESSAGE
}

/**
 * Phase 5A — may an AUTOMATIC sender resend this failed attempt without risking a duplicate?
 * Only a DEFINITE refusal of a retryable kind. Anything uncertain — whatever its label — is never
 * resent automatically.
 */
export function mayAutoResendWhatsApp(input: ClassifyInput): boolean {
  if (isWhatsAppDeliveryUncertain({ httpStatus: input.httpStatus })) return false
  return isRetryableWhatsAppFailure(classifyWhatsAppFailure(input))
}

/** Convenience: classification plus the sentence the organizer reads. */
export function describeWhatsAppFailure(
  input: ClassifyInput,
): { reason: WhatsAppFailureReason; message: string; recipientFault: boolean } {
  const reason = classifyWhatsAppFailure(input)
  // Phase 5A.1 — a Meta 5xx is an UNCERTAIN outcome, not a refusal: whatever its label (META_SERVER_ERROR,
  // or RATE_LIMITED when a 5xx carries a rate-limit code), the organizer reads that it was not confirmed.
  // A "temporarily unavailable" code on a 4xx is a definite refusal and keeps its own sentence.
  const serverError = typeof input.httpStatus === 'number' && input.httpStatus >= 500
  // Phase 5A.3 — a row whose stored reason IS the approved no-response sentence (written by the
  // transactional senders) reads that sentence, not the generic UNKNOWN_ERROR one. Label unchanged.
  const storedNoResponse = typeof input.httpStatus !== 'number' && (input.error ?? '').trim() === WHATSAPP_NO_RESPONSE_MESSAGE
  return {
    reason,
    message:        serverError ? WHATSAPP_SERVER_ERROR_UNCONFIRMED_MESSAGE
                  : storedNoResponse ? WHATSAPP_NO_RESPONSE_MESSAGE
                  : WHATSAPP_FAILURE_MESSAGE[reason],
    recipientFault: isRecipientFault(reason),
  }
}
