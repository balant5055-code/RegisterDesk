// Phase 7.6 (M-8) — ONE phone identity for the public ticket lookup: the rate-limit key, the registration lookup and the
// "ticket id + mobile must agree" check all resolve a typed number through the SAME canonicalisation. Pure (no I/O).
//
// Canonical form = the platform's existing E.164 normalisation (lib/communication/phone · validatePhoneNumber):
//   "+91 90000 00002", "+919000000002", "919000000002", "09000000002", "9000000002"  →  919000000002
// A bare 10-digit number takes the platform default country (India, +91) — the rule every other phone path already
// uses. A number written WITH its country code keeps it, so "+1 650 555 1234" (US) and "650 555 1234" (→ +91) are
// DIFFERENT identities and are never merged (the previous "last 10 digits" key merged them).
//
// Registrations store the phone AS TYPED (no migration, nothing rewritten). The lookup therefore asks for the realistic
// stored spellings of the ONE canonical number — Indian formats only for an Indian number; any other country only its
// exact and E.164 forms — never a spelling that belongs to another country's number. The query's `in` filter takes at
// most 30 values.

import { validatePhoneNumber } from '@/lib/communication/phone'

export const PHONE_VARIANT_CAP = 30
const INDIA_CC = '91'

/** The canonical E.164 digits (no '+'), or null for an invalid / unusable number. */
export function canonicalPhone(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const v = validatePhoneNumber(raw)
  return v.valid && v.normalizedPhone ? v.normalizedPhone : null
}

const isIndian = (e164: string) => e164.startsWith(INDIA_CC) && e164.length === 12

/**
 * The stored spellings a registration of THIS number may carry (≤ PHONE_VARIANT_CAP), for an equality / `in` query.
 * Empty for an invalid number. Indian numbers: the common national, trunk-0, +91 / 91 and grouped (5-5, 3-3-4) forms.
 */
export function phoneLookupVariants(raw: string): string[] {
  const e164 = canonicalPhone(raw)
  if (!e164) return []
  const out = new Set<string>([raw.trim(), e164, `+${e164}`])
  if (isIndian(e164)) {
    const n = e164.slice(2)
    const a = n.slice(0, 5), b = n.slice(5)                    // 90000 00002
    const c = n.slice(0, 3), d = n.slice(3, 6), e = n.slice(6) // 900 000 0002
    for (const s of [
      n, `0${n}`, `91${n}`, `+91 ${n}`, `91 ${n}`, `+91-${n}`, `(+91) ${n}`,
      `${a} ${b}`, `+91 ${a} ${b}`, `91 ${a} ${b}`, `0${a} ${b}`, `+91${a} ${b}`,
      `${a}-${b}`, `+91-${a}-${b}`, `+91 ${a}-${b}`, `0${a}-${b}`,
      `${c} ${d} ${e}`, `+91 ${c} ${d} ${e}`, `${c}-${d}-${e}`, `+91-${c}-${d}-${e}`,
    ]) out.add(s)
  } else if (e164.startsWith('1') && e164.length === 11) {
    // North American Numbering Plan (+1): the grouping is unambiguous (3-3-4) — always WITH the country code, so no
    // spelling here can be read as a bare (Indian) 10-digit number.
    const c = e164.slice(1, 4), d = e164.slice(4, 7), e = e164.slice(7)
    for (const s of [`+1 ${c} ${d} ${e}`, `+1-${c}-${d}-${e}`, `+1 (${c}) ${d}-${e}`, `+1 ${c}-${d}-${e}`, `1 ${c} ${d} ${e}`, `1-${c}-${d}-${e}`]) out.add(s)
  }
  // Any other country: only its exact and E.164 spellings (its national grouping is not knowable here).
  return [...out].slice(0, PHONE_VARIANT_CAP)
}

/** Do a stored phone and a supplied phone denote the same canonical number? (Invalid ⇒ only an exact raw match.) */
export function samePhone(stored: unknown, supplied: unknown): boolean {
  const a = canonicalPhone(stored), b = canonicalPhone(supplied)
  if (a && b) return a === b
  return typeof stored === 'string' && typeof supplied === 'string' && !!stored.trim() && stored.trim() === supplied.trim()
}

/**
 * The per-number RATE-LIMIT key: the canonical number when valid; otherwise the raw digits marked as such (an invalid
 * number matches nobody, but repeated junk is still counted). Never merges two countries.
 */
export function phoneRateLimitKey(raw: string): string {
  const e164 = canonicalPhone(raw)
  return e164 ? `e164:${e164}` : `raw:${raw.replace(/\D+/g, '').slice(0, 20)}`
}
