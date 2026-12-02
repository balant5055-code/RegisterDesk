// Team Registration 2.0 · Phase 8 — one printed card PER TEAM MEMBER. PURE (no I/O): safe for the billing store too.
//
// A print job's items are keyed by their `registrationId` field, and every reader (downloads, sheets, packages,
// combined runs, retry / regenerate, the item list) passes those ids around. A team member's card therefore gets an
// ITEM KEY in that same field — `{registrationId}__{memberId}` — and keeps the booking in `bookingId`. Everything
// that only lists / selects / downloads items works unchanged; the few places that read the registration or bill a
// card resolve the key back to (booking, member) through here. An individual registration's item key is its
// registration id, exactly as before — its items are byte-identical.

const SEP = '__'

/** The item key of one member's card. */
export function memberPrintItemKey(registrationId: string, memberId: string): string {
  return `${registrationId}${SEP}${memberId}`
}

/**
 * PURE — which booking (and which member, if any) an item key names. A member key is recognised only when its
 * member part is a member OF THAT BOOKING (`{registrationId}_m{n}`), so no registration id can be misread as one.
 */
export function parsePrintItemKey(key: string): { registrationId: string; memberId: string | null } {
  const i = key.indexOf(SEP)
  if (i > 0) {
    const registrationId = key.slice(0, i), memberId = key.slice(i + SEP.length)
    if (new RegExp(`^${registrationId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_m\\d+$`).test(memberId)) return { registrationId, memberId }
  }
  return { registrationId: key, memberId: null }
}

/** The booking an item key belongs to — the billing claim's key (one claim per booking: blueprint decision 7). */
export function bookingIdOfPrintItemKey(key: string): string {
  return parsePrintItemKey(key).registrationId
}

/** PURE — the distinct bookings behind a list of item keys, in first-seen order. */
export function bookingIdsOfPrintItemKeys(keys: readonly string[]): string[] {
  return [...new Set(keys.map(bookingIdOfPrintItemKey))]
}

/** PURE — "Member 2 of 5" (or '' for an individual card). */
export function memberPositionLabel(m: { memberIndex?: number; teamSize?: number } | null): string {
  return m && m.memberIndex && m.teamSize ? `Member ${m.memberIndex} of ${m.teamSize}` : ''
}
