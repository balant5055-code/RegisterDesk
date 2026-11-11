// RD-PEOPLE-01 Phase 3 · How an EDITED list (sponsors, speakers) is written back over what is stored.
// PURE — no Firebase. Used by the shared edit mapper (lib/events/editing/applyEdit.ts), so a forward
// edit and a rollback apply the same rules.
//
// ═══ WHY ═════════════════════════════════════════════════════════════════════
// The organizer editor only ever SEES named entries: readers (lib/events/eventPeople.ts) drop
// null / malformed / unnamed records, and the detail API sends a reduced shape (id, name, logo…).
// Writing the submitted array verbatim therefore silently destroyed (a) every record the editor
// never displayed and (b) every stored field the editor does not carry (description, displayOrder,
// libraryId, sourceType…). This module separates three things that used to be one:
//
//   1. VALIDATION of newly submitted data — every submitted entry must be an object with a non-blank
//      string `name` and, when it has an `id`, an id not repeated in the submission. Refused with
//      RangeError (the edit routes answer 400).
//   2. PRESERVATION of previously stored data — an entry the editor could not show (not a named
//      object) is kept, untouched, after the submitted entries; a submitted entry that matches a
//      stored one by `id` is merged ONTO it, so fields the editor does not know survive.
//   3. EXPLICIT DELETION — a stored entry the editor DID show (named, with an id) that is absent
//      from the submission was removed by the user, and is dropped.
//
// A stored entry that is named but has NO id cannot be matched (the API shows it under a generated
// id), so a list save over one is refused rather than guessed at. Production has none (Phase 0).

import { sponsorSourceList, SPONSOR_OWNERSHIP_CANONICAL } from '@/lib/events/eventPeople'

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNamed = (v: unknown): v is Rec & { name: string } => isRec(v) && typeof v.name === 'string' && v.name.trim() !== ''
const idOf = (v: Rec): string | null => (typeof v.id === 'string' && v.id !== '' ? v.id : null)

export interface MergedList {
  /** The list to store. */
  merged:    unknown[]
  /** Stored entries the editor never showed, carried over unchanged. */
  preserved: number
  /** Ids of shown entries the user removed. */
  deleted:   string[]
}

/**
 * Merge an edited list onto the stored one. `label` names the record kind in error messages
 * ("sponsor", "speaker"). Never mutates its inputs.
 */
export function mergeEditedRecords(stored: unknown, submitted: unknown, label: string): MergedList {
  if (!Array.isArray(submitted)) throw new RangeError(`The ${label} list is not valid.`)

  const seen = new Set<string>()
  for (const entry of submitted) {
    if (!isNamed(entry)) throw new RangeError(`Every ${label} needs a name.`)
    const id = idOf(entry)
    if (id !== null) {
      if (seen.has(id)) throw new RangeError(`The same ${label} appears twice.`)
      seen.add(id)
    }
  }

  const current = Array.isArray(stored) ? stored : []
  const shownById = new Map<string, Rec>()
  const hidden: unknown[] = []
  for (const entry of current) {
    if (!isNamed(entry)) { hidden.push(entry); continue }
    const id = idOf(entry)
    if (id === null) {
      throw new RangeError(`An existing ${label} has no identifier, so this list cannot be saved safely here. Edit it in the event editor.`)
    }
    shownById.set(id, entry)
  }

  const merged: unknown[] = (submitted as Rec[]).map(entry => {
    const id = idOf(entry)
    const prior = id !== null ? shownById.get(id) : undefined
    return prior ? { ...prior, ...entry } : { ...entry }
  })
  const deleted = [...shownById.keys()].filter(id => !seen.has(id))
  return { merged: [...merged, ...hidden], preserved: hidden.length, deleted }
}

/**
 * RD-PEOPLE-01 Phase 3 follow-up · THE sponsor edit, for EVERY editor — Settings (via the shared
 * PATCH /edit mapper, which rollback also uses) and the event editor (wizard), which writes the
 * returned fields into its draft. One function, so both follow the same rules:
 *
 *   • `submitted` is the edited version of the list the editor SHOWED — `resolveSponsors()` of the
 *     same event details (canonical, else legacy before ownership).
 *   • It is merged over the STORED source list (validation / preservation / explicit deletion above).
 *   • The result is written to the canonical `eventDetails.sponsors` only, together with the
 *     ownership marker — so an emptied list stays empty and legacy sponsors never resurface. The
 *     legacy `typeDetails.sponsors` is neither written nor deleted.
 *
 * Throws RangeError for invalid submitted data (the routes answer 400; the wizard shows the message).
 */
export function applySponsorListEdit(eventDetails: unknown, submitted: unknown): {
  sponsors: unknown[]; sponsorOwnership: typeof SPONSOR_OWNERSHIP_CANONICAL
} {
  const { merged } = mergeEditedRecords(sponsorSourceList(eventDetails).stored, submitted, 'sponsor')
  return { sponsors: merged, sponsorOwnership: SPONSOR_OWNERSHIP_CANONICAL }
}
