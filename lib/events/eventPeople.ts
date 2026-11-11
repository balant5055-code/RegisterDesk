// RD-PEOPLE-01 Phase 1 · Shared, PURE resolvers for an event's SPONSORS and its PEOPLE.
// No Firebase, no React, no I/O — safe on the server, in the browser and in tests.
//
// ═══ WHY THIS EXISTS ═════════════════════════════════════════════════════════
// Sponsors and people are read by at least five places that each re-derive them: the public
// page mapping (lib/events/eventPageProps.ts), SEO structured data (lib/events/eventJsonLd.ts),
// the organizer event-detail API, the wizard's page preview and print-asset generation. They
// disagree today — e.g. the public page prefers `eventDetails.sponsors`, while the organizer API,
// the preview and print assets read only the legacy `typeDetails.sponsors` (Phase 0 audit,
// 2026-11-11). This module is the ONE place the rules live. Phase 1 adds it and pins it to the
// current public behaviour with parity tests; switching each reader over is later, separate work.
//
// ═══ STORAGE (unchanged by this module — it only reads) ══════════════════════
//   eventDetails.sponsors                    CANONICAL sponsors (what the wizard writes)
//   eventDetails.typeDetails.sponsors        LEGACY sponsors (old conference events; Settings writes here today)
//   eventDetails.typeDetails.speakers        conference speakers
//   eventDetails.typeDetails.trainers        workshop trainers
//   eventDetails.typeDetails.artists         cultural artists / performers
//   eventDetails.typeDetails.judges          awards jury
//   eventDetails.typeDetails.guestSpeakers   corporate-meetup guest speakers — PLAIN STRINGS, not objects
//   eventSpeakers/{id}  (collection)         conference SESSION speakers — a separate model, referenced by
//                                            sessions through `speakerIds`; deliberately NOT read here
//                                            (lib/sessions owns it).
//
// ═══ RULES ═══════════════════════════════════════════════════════════════════
// • Roles are never merged into a generic list. `resolveEventPeople` returns one list per role.
//   The two "view" functions below reproduce what the public page and SEO show TODAY; they return
//   role-TAGGED entries so a caller can always tell a judge from a speaker.
// • Nothing is mutated: every returned entry is a shallow copy, every list is a new array.
// • Malformed input never throws: a non-object `eventDetails`, a non-array list, a null / non-object
//   entry or a non-string name is skipped. (The current inline readers throw on a null entry or a
//   non-string name — see the parity tests; production has no such data as of 2026-11-11.)

import type { Speaker, Sponsor } from '@/components/wizard/eventDetailsConfig'
import { getTab6Config, makeBlankTypeDetails } from '@/components/wizard/eventDetailsConfig'

// ─── Shared helpers ───────────────────────────────────────────────────────────

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The event details object, or an empty record for anything that is not one. */
const detailsOf = (eventDetails: unknown): Rec => (isRec(eventDetails) ? eventDetails : {})

/** `eventDetails.typeDetails`, or an empty record. */
const typeDetailsOf = (ed: Rec): Rec => (isRec(ed.typeDetails) ? ed.typeDetails : {})

/** An entry counts when it is an object with a non-blank string `name` (the rule every reader applies). */
const isNamed = (e: unknown): e is Rec & { name: string } =>
  isRec(e) && typeof e.name === 'string' && e.name.trim() !== ''

/**
 * Sort key used by the PUBLIC PAGE today: `(x.order ?? 0)` used arithmetically, so a numeric
 * string coerces ('2' → 2). Anything that is not finite falls back to 0 instead of NaN, which
 * would make the comparator inconsistent.
 */
const pageOrder = (e: Rec): number => {
  const n = Number(e.order ?? 0)
  return Number.isFinite(n) ? n : 0
}

/** Sort key used by SEO structured data today: numbers only, everything else is 0. */
const seoOrder = (e: Rec): number => (typeof e.order === 'number' && Number.isFinite(e.order) ? e.order : 0)

/** Named entries of a raw list, shallow-copied, in source order. Non-arrays yield []. */
function namedCopies(list: unknown): Rec[] {
  return Array.isArray(list) ? list.filter(isNamed).map(e => ({ ...e })) : []
}

/** Stable sort into a NEW array (Array.prototype.sort is stable since ES2019). */
const sortedBy = <T>(list: T[], key: (x: T) => number): T[] => [...list].sort((a, b) => key(a) - key(b))

// ─── Sponsors ─────────────────────────────────────────────────────────────────

/** Where a resolved sponsor list came from. */
export type SponsorSource = 'canonical' | 'legacy' | 'none'

export interface ResolvedSponsors {
  /** Named sponsors, shallow-copied, ordered by `order`. */
  readonly sponsors: Sponsor[]
  readonly source:   SponsorSource
}

/**
 * The sponsors of an event.
 *
 * 1. A NON-EMPTY `eventDetails.sponsors` array is authoritative. "Non-empty" means the stored array
 *    has entries — even if none of them is named yet. That is deliberate and matches the public page
 *    today: once an organizer has a canonical list, stale legacy data must never resurface.
 * 2. Otherwise the legacy `eventDetails.typeDetails.sponsors` array is used.
 * 3. The two are NEVER concatenated.
 * Entries keep every stored field (id, tier, logoUrl, …); only unnamed / malformed entries are dropped.
 */
export function resolveSponsors(eventDetails: unknown): ResolvedSponsors {
  const { stored, source } = sponsorSourceList(eventDetails)
  return { sponsors: sortedBy(namedCopies(stored), pageOrder) as unknown as Sponsor[], source }
}

// ─── Sponsor OWNERSHIP (RD-PEOPLE-01 Phase 3 follow-up) ──────────────────────
//
// THE PROBLEM: "a non-empty canonical list wins, else legacy" cannot express "this event has NO
// sponsors". Emptying the canonical list made the legacy `typeDetails.sponsors` reappear.
//
// THE RULE: `eventDetails.sponsorOwnership === 'canonical'` means the canonical list has been taken
// over by an editor and is authoritative — EVEN WHEN EMPTY. Every sponsor edit sets it (Settings via
// PATCH /edit, the event editor, rollback); nothing else does, so an unrelated edit never changes
// ownership. Without the marker the original rule applies unchanged, so every existing event keeps
// its current behaviour. Legacy data is never deleted; once owned it is simply no longer read.
//
// WHY INSIDE eventDetails: it is the one object EVERY writer already carries end to end — the
// wizard (its normalizer now declares the field), the draft API, Save Changes, publish and PATCH /edit
// — so the marker travels with the list it describes, to the draft and the live event alike.

export const SPONSOR_OWNERSHIP_CANONICAL = 'canonical' as const

/** True once an editor has taken ownership of the canonical sponsor list. */
export function hasCanonicalSponsorOwnership(eventDetails: unknown): boolean {
  return detailsOf(eventDetails).sponsorOwnership === SPONSOR_OWNERSHIP_CANONICAL
}

/**
 * The STORED sponsor array the rule above selects — raw and unfiltered (named, unnamed and malformed
 * entries alike, in stored order) — plus the other, non-selected list. Readers use `resolveSponsors`;
 * this exists for WRITERS, which must preserve what readers never show (RD-PEOPLE-01 Phase 3).
 * Returned arrays are shallow copies; entries are the stored references (callers must not mutate).
 */
export function sponsorSourceList(eventDetails: unknown): {
  stored: unknown[]; source: SponsorSource; canonical: unknown[]; legacy: unknown[]; owned: boolean
} {
  const ed = detailsOf(eventDetails)
  const canonical = Array.isArray(ed.sponsors) ? [...ed.sponsors] : []
  const legacyRaw = typeDetailsOf(ed).sponsors
  const legacy    = Array.isArray(legacyRaw) ? [...legacyRaw] : []
  const owned     = hasCanonicalSponsorOwnership(ed)
  // Owned: the canonical list is the answer, empty or not — the legacy list is never consulted.
  if (owned)                return { stored: canonical, source: canonical.length > 0 ? 'canonical' : 'none', canonical, legacy, owned }
  if (canonical.length > 0) return { stored: canonical, source: 'canonical', canonical, legacy, owned }
  if (legacy.length > 0)    return { stored: legacy,    source: 'legacy',    canonical, legacy, owned }
  return { stored: [], source: 'none', canonical, legacy, owned }
}

/** The sponsor list alone — the shape every sponsor reader consumes. */
export function extractSponsors(eventDetails: unknown): Sponsor[] {
  return resolveSponsors(eventDetails).sponsors
}

// ─── People ───────────────────────────────────────────────────────────────────

/** A role whose entries are full person records. */
export type PersonRole = 'speaker' | 'trainer' | 'artist' | 'judge'

/** Every people role, including corporate-meetup guest speakers (stored as plain strings). */
export type PeopleRole = PersonRole | 'guestSpeaker'

/** Where each role is stored under `eventDetails.typeDetails`. */
export const PEOPLE_ROLE_FIELD = {
  speaker:      'speakers',
  trainer:      'trainers',
  artist:       'artists',
  judge:        'judges',
  guestSpeaker: 'guestSpeakers',
} as const satisfies Record<PeopleRole, string>

const PERSON_ROLES: readonly PersonRole[] = ['speaker', 'trainer', 'artist', 'judge']

/** One person together with the role they hold — so a judge can never pass for a speaker. */
export interface RoledPerson {
  readonly role:   PersonRole
  readonly person: Speaker
}

/** An event's people, one list per role. Session speakers (eventSpeakers) are NOT included. */
export interface EventPeople {
  readonly speakers:      Speaker[]
  readonly trainers:      Speaker[]
  readonly artists:       Speaker[]
  readonly judges:        Speaker[]
  /** Corporate-meetup guest speakers: plain strings, exactly as stored (blank / non-string dropped). */
  readonly guestSpeakers: string[]
}

/** Named entries of one person role, shallow-copied, in SOURCE order (unsorted). */
function rawRole(td: Rec, role: PersonRole): Rec[] {
  return namedCopies(td[PEOPLE_ROLE_FIELD[role]])
}

/**
 * The event's people, role by role. Each list is ordered by `order` (the public page's rule).
 * Never merges roles, never de-duplicates stored data (that is a reporting concern — see
 * `findCrossRoleIdCollisions`), never creates an entry that is not stored.
 */
export function resolveEventPeople(eventDetails: unknown): EventPeople {
  return resolveTypeDetailsPeople(detailsOf(eventDetails).typeDetails)
}

/**
 * The same as `resolveEventPeople`, for a caller that holds only `eventDetails.typeDetails`
 * (e.g. a public template, which receives `typeDetails` as a prop).
 */
export function resolveTypeDetailsPeople(typeDetails: unknown): EventPeople {
  const td: Rec = isRec(typeDetails) ? typeDetails : {}
  const role = (r: PersonRole) => sortedBy(rawRole(td, r), pageOrder) as unknown as Speaker[]
  const guests = td[PEOPLE_ROLE_FIELD.guestSpeaker]
  return {
    speakers:      role('speaker'),
    trainers:      role('trainer'),
    artists:       role('artist'),
    judges:        role('judge'),
    guestSpeakers: Array.isArray(guests) ? guests.filter((g): g is string => typeof g === 'string' && g.trim() !== '') : [],
  }
}

/**
 * The people role an event TYPE features, or null when its details have no people list.
 *
 * Derived from the wizard's own type configuration — `getTab6Config` (type/subtype → details
 * section) and `makeBlankTypeDetails` (the fields that section stores) — so no event-type table is
 * duplicated here. Conference (incl. Rotary / Corporate) → speaker, workshop → trainer,
 * cultural → artist, awards → judge, corporate meetup → guestSpeaker; sports, exhibition,
 * fundraising, community, founder/alumni meetups and custom → null.
 */
export function featuredPeopleRole(eventType: string | null | undefined, eventSubtype?: string | null): PeopleRole | null {
  const cfg = getTab6Config(eventType ?? null, eventSubtype ?? null)
  if (!cfg) return null
  const blank = makeBlankTypeDetails(cfg.sectionType) as unknown as Rec
  for (const role of [...PERSON_ROLES, 'guestSpeaker'] as const) {
    if (Array.isArray(blank[PEOPLE_ROLE_FIELD[role]])) return role
  }
  return null
}

/** typeDetails field → EventPeople key, for the four person roles. */
const PERSON_LIST: Record<PersonRole, 'speakers' | 'trainers' | 'artists' | 'judges'> = {
  speaker: 'speakers', trainer: 'trainers', artist: 'artists', judge: 'judges',
}

/**
 * The person list an event TYPE features: conference → speakers, workshop → trainers,
 * cultural → artists, awards → judges. Types whose featured role is not a person record
 * (corporate-meetup guest speakers are strings) or that feature no people fall back to the
 * stored speakers list, so a legacy event with speakers keeps showing them. Never merges roles.
 */
export function featuredPeopleList(
  eventType: string | null | undefined,
  eventSubtype: string | null | undefined,
  eventDetails: unknown,
): Speaker[] {
  const people = resolveEventPeople(eventDetails)
  const role = featuredPeopleRole(eventType, eventSubtype)
  return role && role !== 'guestSpeaker' ? people[PERSON_LIST[role]] : people.speakers
}

// ─── Views that reproduce TODAY's consumers (parity-pinned by tests) ──────────

/**
 * The public page's speaker section AS IT IS TODAY (lib/events/eventPageProps.ts `extractSpeakers`):
 * speakers, trainers, artists and judges, in that source order, then one stable sort by `order`.
 * Every entry is tagged with its role. Templates that prefer a role list (workshop → trainers,
 * cultural → artists) or present this list as a jury (awards) do so on top of it.
 */
export function publicSpeakerSection(eventDetails: unknown): RoledPerson[] {
  const td = typeDetailsOf(detailsOf(eventDetails))
  const tagged = PERSON_ROLES.flatMap(role => rawRole(td, role).map(p => ({ role, person: p as unknown as Speaker })))
  return sortedBy(tagged, x => pageOrder(x.person as unknown as Rec))
}

/**
 * The people SEO structured data lists AS IT IS TODAY (lib/events/eventJsonLd.ts `eventPerformers`,
 * before its own cap, switch and mapping): speakers, trainers and artists — NOT judges (an awards
 * jury is not performing) — stably sorted by a NUMERIC `order` only.
 */
export function seoPerformers(eventDetails: unknown): RoledPerson[] {
  const td = typeDetailsOf(detailsOf(eventDetails))
  const tagged = (['speaker', 'trainer', 'artist'] as const)
    .flatMap(role => rawRole(td, role).map(p => ({ role, person: p as unknown as Speaker })))
  return sortedBy(tagged, x => seoOrder(x.person as unknown as Rec))
}

/**
 * Stored people whose `id` appears under MORE THAN ONE role in the same event — the footprint a
 * copy between role lists leaves (e.g. trainers saved back as speakers). Reports only; it never
 * changes or hides anything. Same-name matches are deliberately NOT reported: two people may
 * share a name, so a name alone is not evidence of a duplicate.
 */
export function findCrossRoleIdCollisions(eventDetails: unknown): { id: string; roles: PersonRole[] }[] {
  const td = typeDetailsOf(detailsOf(eventDetails))
  const rolesById = new Map<string, PersonRole[]>()
  for (const role of PERSON_ROLES) {
    for (const p of rawRole(td, role)) {
      if (typeof p.id !== 'string' || p.id === '') continue
      const roles = rolesById.get(p.id) ?? []
      if (!roles.includes(role)) rolesById.set(p.id, [...roles, role])
    }
  }
  return [...rolesById].filter(([, roles]) => roles.length > 1).map(([id, roles]) => ({ id, roles }))
}
