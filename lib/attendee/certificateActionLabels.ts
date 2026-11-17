// M2-9 · #5 — unique accessible names for each certificate card's "Verify" and "Download" links. PURE.
//
// Before: every card exposed two links named just "Verify" and "Download", so a screen-reader user listing links heard
// the same two names once per certificate with no way to tell them apart.
//
// Only text the card ALREADY SHOWS is used — the event name and the formatted issue date. Never the certificate id, the
// verification token, the URL, or the attendee's name / email. Each name starts with the visible word ("Download …",
// "Verify …") so speech-input users can still say what they see (WCAG 2.5.3 Label in Name). When two certificates share
// an event name AND issue date, an ordinal ("certificate 2 of 3") keeps every name unique. Both links open a new tab,
// which the name says.

export interface CertificateLabelInput {
  eventName: string | null | undefined
  /** the issue date exactly as the card displays it (already formatted) */
  issuedLabel: string | null | undefined
}

export interface CertificateActionLabels { download: string; verify: string }

const clean = (s: string | null | undefined) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '')

export function certificateActionLabels(items: readonly CertificateLabelInput[]): CertificateActionLabels[] {
  const subjects = items.map(c => {
    const event = clean(c.eventName) || 'your event'
    const issued = clean(c.issuedLabel)
    return { event, issued, key: `${event.toLowerCase()}\u0000${issued.toLowerCase()}` }
  })
  const totals = new Map<string, number>()
  for (const s of subjects) totals.set(s.key, (totals.get(s.key) ?? 0) + 1)
  const seen = new Map<string, number>()
  return subjects.map(s => {
    const total = totals.get(s.key)!
    const n = (seen.get(s.key) ?? 0) + 1
    seen.set(s.key, n)
    const what = total > 1 ? `certificate ${n} of ${total} for ${s.event}` : `certificate for ${s.event}`
    const when = s.issued ? `, issued ${s.issued}` : ''
    return {
      download: `Download ${what}${when} (opens in a new tab)`,
      verify:   `Verify ${what}${when} (opens in a new tab)`,
    }
  })
}
