// EMAIL-DELIV-1 — READ-ONLY lookup of ONE address on the Amazon SES ACCOUNT-LEVEL suppression list.
//
// Why it exists: SES accepts a send to an address on the account suppression list (HTTP 200 + a MessageId) and then
// bounces it itself ("Amazon SES did not send the message to this address because it is on the suppression list for your
// account", status 5.1.1). The application cannot tell at send time, and its own list (emailSuppressionList, filled by the
// SES/SNS webhook) is empty while the webhook is not configured. A Super Admin resend therefore asks SES directly first.
//
// Read-only by construction: only GetSuppressedDestination is ever called — nothing here adds, removes or changes a
// suppression (DeleteSuppressedDestination / PutSuppressedDestination are never imported). Needs the IAM permission
// ses:GetSuppressedDestination; without it the answer is 'unknown' and callers fail closed (no resend).
//
// Server-only. The address is sent to SES and nowhere else; it is never logged.

import { GetSuppressedDestinationCommand, type SESv2Client } from '@aws-sdk/client-sesv2'

export type SesSuppressionLookup =
  | { state: 'suppressed'; reason: string; lastUpdated: string | null }
  | { state: 'not_suppressed' }
  /** SES could not answer (not configured, access denied, throttled, network) — NOT a "no". */
  | { state: 'unknown'; error: string }

const LOOKUP_TIMEOUT_MS = 8_000

/** PURE — turns the SDK outcome into a lookup result (exported for tests). */
export function interpretSuppressionLookup(outcome: { ok: true; value: unknown } | { ok: false; error: unknown }): SesSuppressionLookup {
  if (outcome.ok) {
    const d = (outcome.value as { SuppressedDestination?: { Reason?: unknown; LastUpdateTime?: unknown } } | null)?.SuppressedDestination
    if (!d) return { state: 'unknown', error: 'SES returned no suppression record' }
    const t = d.LastUpdateTime
    const lastUpdated = t instanceof Date && !Number.isNaN(t.getTime()) ? t.toISOString() : typeof t === 'string' ? t : null
    return { state: 'suppressed', reason: typeof d.Reason === 'string' && d.Reason ? d.Reason : 'UNKNOWN', lastUpdated }
  }
  const name = outcome.error && typeof outcome.error === 'object' && 'name' in outcome.error ? String((outcome.error as { name: unknown }).name) : ''
  if (name === 'NotFoundException') return { state: 'not_suppressed' }
  if (name === 'AccessDeniedException') return { state: 'unknown', error: 'SES refused the lookup (the IAM user needs ses:GetSuppressedDestination)' }
  if (name === 'TooManyRequestsException' || name === 'ThrottlingException') return { state: 'unknown', error: 'SES rate limit — try again shortly' }
  return { state: 'unknown', error: name ? `SES lookup failed (${name})` : 'SES lookup failed' }
}

/** Is this address on the SES account suppression list? `client` null ⇒ SES not configured ⇒ unknown. */
export async function lookupSesAccountSuppression(client: SESv2Client | null, email: string): Promise<SesSuppressionLookup> {
  if (!client) return { state: 'unknown', error: 'SES is not configured' }
  const address = email.trim()
  if (!address) return { state: 'unknown', error: 'No address' }
  try {
    const value = await client.send(new GetSuppressedDestinationCommand({ EmailAddress: address }), { abortSignal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) })
    return interpretSuppressionLookup({ ok: true, value })
  } catch (error) {
    return interpretSuppressionLookup({ ok: false, error })
  }
}
