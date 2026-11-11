// RD-SEO-E2 · Is an event's speaker / sponsor application form OPEN? Pure, client-safe.
//
// The /events/[slug]/speak and /sponsor pages render a form when applications are open and a
// "Not Open" / "Closed" notice otherwise. While they show only the notice they are near-empty
// pages that carry the event's name, so their metadata marks them `noindex, follow` — and the
// moment the organizer opens applications (or extends the closing date) they are indexable again.
//
// The rule is the one the visitor already sees, copied from SpeakerApplyClient / SponsorApplyClient
// (`if (!enabled || closed)`, with `closed = !!closingDate && today > closingDate` on the UTC date),
// so the robots directive can never disagree with what the page renders.

export type ApplicationKind = 'speaker' | 'sponsor'

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

/** True when the `kind` application form is enabled and its closing date (if any) has not passed. */
export function isApplicationOpen(
  eventDetails: unknown,
  kind: ApplicationKind,
  today: string = new Date().toISOString().slice(0, 10),
): boolean {
  const cfg = rec(rec(rec(eventDetails).applications)[kind])
  if (cfg.enabled !== true) return false
  const closingDate = typeof cfg.closingDate === 'string' ? cfg.closingDate : ''
  return !(closingDate && today > closingDate)
}
