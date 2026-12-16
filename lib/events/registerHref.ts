// RD-ATTENDEE-01 Phase 1 (A): the ONE canonical builder for the public registration
// URL. Every registration entry point (pass card, hero deep-link, login redirect,
// pass-picker) must use this so the route (/events/[slug]/register) and the query
// parameter (passId) can never drift again. Historically some templates hand-wrote
// `/e/${slug}/register?pass=` — a non-existent route + wrong param — which 404'd the
// purchase path; this helper is the single source that prevents that.
import { isPubliclyListedPass, isHiddenPass, passVisibilityMode } from '@/lib/passes/passAccess'

/**
 * RD-EVENT-46 — the ONE canonical builder for a public event page URL.
 *
 * The publish success screen hand-wrote `/e/${slug}`, which is not a route: the public page
 * is `app/events/[slug]`. Organizers who published then copied the link received a 404. That
 * is the SAME wrong prefix this module's registration helper was created to eliminate — it
 * simply survived in a second place. Adding the sibling builder here means the event page and
 * its registration path can never drift apart again.
 */
export function buildEventHref(slug: string): string {
  return `/events/${slug}`
}

export function buildRegisterHref(slug: string, passId?: string | null): string {
  const base = `${buildEventHref(slug)}/register`
  return passId ? `${base}?passId=${encodeURIComponent(passId)}` : base
}

// ─── RD-REGLINK-01 · which registration link the organizer should share ───────────────────────────
//
// The dashboard's "Copy Reg Link" always copied /events/{slug}/register. That page lists ONLY public
// passes (lib/passes/passAccess · registrationPagePasses), so for an event whose passes are all Private /
// Invite Only it showed "This ticket type could not be found". The link that works for a hidden pass is
// its own direct link (?passId=…) — the one the Passes tab and the Private-pass email already give.
//
//   a publicly listed pass  → 'generic'  the event registration link (unchanged; hidden passes stay hidden)
//   exactly one hidden pass → 'single'   that pass's direct link
//   several hidden passes   → 'choose'   one direct link per pass; the organizer picks — never a generic link
//   no active pass at all   → 'generic'  unchanged
//
// Organizer-side only: built from the owner-authorised event the dashboard loaded. Never used on a public page.
export interface HiddenPassLink {
  passId:     string
  name:       string
  visibility: 'private' | 'invite_only'
  href:       string
}
export type OrganizerRegistrationLinks =
  | { kind: 'generic'; href: string }
  | { kind: 'single';  link: HiddenPassLink }
  | { kind: 'choose';  links: HiddenPassLink[] }

export function organizerRegistrationLinks(
  slug: string,
  passes: ReadonlyArray<{ id?: unknown; name?: unknown; status?: unknown; visibility?: unknown }>,
): OrganizerRegistrationLinks {
  const generic = { kind: 'generic' as const, href: buildRegisterHref(slug) }
  if (passes.some(isPubliclyListedPass)) return generic
  const links: HiddenPassLink[] = passes
    .filter(p => isHiddenPass(p) && typeof p.id === 'string' && p.id.length > 0)
    .map(p => ({
      passId:     p.id as string,
      name:       String(p.name).trim(),
      visibility: passVisibilityMode(p) as 'private' | 'invite_only',
      href:       buildRegisterHref(slug, p.id as string),
    }))
  if (links.length === 0) return generic
  return links.length === 1 ? { kind: 'single', link: links[0] } : { kind: 'choose', links }
}
