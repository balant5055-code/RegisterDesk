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

// ─── RD-SEO-8B · SEO-13 — the pages' own title and description ──────────────────
//
// What the page says about itself in search results and link previews, worded from the SAME
// state the visitor sees: the form (open), "… Closed" (its closing date has passed) or
// "… Not Open" (not enabled). A notice page therefore never claims applications are being taken.
// The closing date is printed only when the form is open, and read as a calendar day (UTC), the
// way the open/closed test above reads it.

export type ApplicationState = 'open' | 'closed' | 'not_open'

/** The state the visitor sees — the client's own `if (!enabled || closed)` split, named. */
export function applicationState(
  eventDetails: unknown,
  kind: ApplicationKind,
  today: string = new Date().toISOString().slice(0, 10),
): ApplicationState {
  const cfg = rec(rec(rec(eventDetails).applications)[kind])
  if (cfg.enabled !== true) return 'not_open'
  return isApplicationOpen(eventDetails, kind, today) ? 'open' : 'closed'
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

/** "12 March 2027" for a YYYY-MM-DD closing date; '' when there is none or it is malformed. */
function closingDay(eventDetails: unknown, kind: ApplicationKind): string {
  const d = rec(rec(rec(eventDetails).applications)[kind]).closingDate
  if (typeof d !== 'string' || !ISO_DAY.test(d)) return ''
  const date = new Date(`${d}T00:00:00Z`)
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
}

/** Title and description for /events/{slug}/speak (speaker) or /sponsor (sponsor). */
export function applicationPageCopy(
  kind: ApplicationKind,
  eventName: string,
  eventDetails: unknown,
  today: string = new Date().toISOString().slice(0, 10),
): { title: string; description: string } {
  const state = applicationState(eventDetails, kind, today)
  const close = state === 'open' ? closingDay(eventDetails, kind) : ''
  const closes = close ? ` Applications close on ${close}.` : ''
  if (kind === 'speaker') {
    if (state === 'open') return {
      title:       `Apply to Speak at ${eventName} | RegisterDesk`,
      description: `Submit a speaker application for ${eventName} through RegisterDesk.${closes}`,
    }
    return {
      title:       `Speaker Applications – ${eventName} | RegisterDesk`,
      description: state === 'closed'
        ? `Speaker applications for ${eventName} have closed.`
        : `Speaker applications for ${eventName} are not open at the moment.`,
    }
  }
  if (state === 'open') return {
    title:       `Become a Sponsor of ${eventName} | RegisterDesk`,
    description: `Submit a sponsorship application for ${eventName} through RegisterDesk.${closes}`,
  }
  return {
    title:       `Sponsorship Applications – ${eventName} | RegisterDesk`,
    description: state === 'closed'
      ? `Sponsorship applications for ${eventName} have closed.`
      : `Sponsorship applications for ${eventName} are not open at the moment.`,
  }
}
