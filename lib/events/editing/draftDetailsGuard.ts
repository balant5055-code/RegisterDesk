// RD-EDIT-04 · What a DRAFT save may do to the stored `eventDetails`. PURE — no Firebase.
// Applied by PATCH /api/organizer/drafts/[draftId] (the wizard's only write path) to every
// `eventDetails` it receives, on the transactional snapshot of the stored draft.
//
// ═══ WHY ═════════════════════════════════════════════════════════════════════
// The wizard writes `eventDetails` as ONE object, rebuilt by its normalizer from the keys it knows.
// Whatever it does not know — a field another writer added, the sponsor ownership marker an older
// open tab never loaded, a type-specific key, a sponsor's description — was silently dropped by the
// next save. And the sponsor list was taken verbatim: a direct request could store anything.
//
// The rules (the same as the shared edit mapper's, lib/events/editing/recordListMerge.ts):
//
//   1. PRESERVE what the writer did not send — a top-level key absent from the incoming object keeps
//      its stored value; within `typeDetails` (same event type) an absent key keeps its stored value.
//      Deleting is explicit: an empty list, an empty string, null. Never an omission.
//   2. OWNERSHIP is one-way — once `sponsorOwnership: 'canonical'` is stored it stays, whatever the
//      save carries; the only value a save may introduce is 'canonical' itself.
//   3. RECORDS keep fields the editor does not carry — a submitted sponsor / person whose `id`
//      matches a stored one is merged ONTO it (description, libraryId, displayOrder… survive).
//   4. SPONSORS are validated — every entry is a named object with a unique id, or an UNCHANGED
//      stored entry (the editors carry records they cannot show, untouched, after the shown ones).

import { SPONSOR_OWNERSHIP_CANONICAL, PEOPLE_ROLE_FIELD } from '@/lib/events/eventPeople'
import { canonicalJson } from './editEligibility'

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNamed = (v: unknown): v is Rec & { name: string } => isRec(v) && typeof v.name === 'string' && v.name.trim() !== ''
const idOf = (v: Rec): string | null => (typeof v.id === 'string' && v.id !== '' ? v.id : null)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

export const MAX_SPONSORS = 100
export const MAX_SPONSOR_NAME = 200
const MAX_ID = 128

/** The record lists whose entries are matched by id and keep the fields an editor does not carry. */
const TYPE_RECORD_LISTS: readonly string[] = [
  PEOPLE_ROLE_FIELD.speaker, PEOPLE_ROLE_FIELD.trainer, PEOPLE_ROLE_FIELD.artist, PEOPLE_ROLE_FIELD.judge,
  'sponsors',   // the legacy sponsor list (read before ownership)
]

export type DraftDetailsGuard =
  | { ok: true;  eventDetails: Rec }
  | { ok: false; error: string; field: string }

/** Merge each submitted record onto the stored record with the same id (submitted values win). */
function fillById(submitted: unknown[], ...storedLists: unknown[][]): unknown[] {
  const byId = new Map<string, Rec>()
  for (const list of storedLists) {
    for (const e of list) {
      if (!isRec(e)) continue
      const id = idOf(e)
      if (id !== null && !byId.has(id)) byId.set(id, e)
    }
  }
  return submitted.map(e => {
    if (!isRec(e)) return e
    const id = idOf(e)
    const prior = id !== null ? byId.get(id) : undefined
    return prior ? { ...prior, ...e } : e
  })
}

/** Validate a submitted sponsor list against the stored ones. Returns an error message or null. */
export function sponsorListProblem(submitted: unknown, storedLists: unknown[][]): string | null {
  if (!Array.isArray(submitted)) return 'The sponsor list is not valid.'
  if (submitted.length > MAX_SPONSORS) return `An event can list at most ${MAX_SPONSORS} sponsors.`
  const unchanged = new Set(storedLists.flat().map(canonicalJson))
  const seen = new Set<string>()
  for (const entry of submitted) {
    // A record carried back exactly as stored is not new data: it is never re-judged (a list saved
    // before these rules must stay saveable), and the editors carry records they cannot show this way.
    if (unchanged.has(canonicalJson(entry))) {
      const id = isRec(entry) ? idOf(entry) : null
      if (id !== null) seen.add(id)
      continue
    }
    if (!isNamed(entry)) return 'Every sponsor needs a name.'
    if (entry.name.trim().length > MAX_SPONSOR_NAME) return `A sponsor name can be at most ${MAX_SPONSOR_NAME} characters.`
    if ('id' in entry && entry.id !== undefined && (typeof entry.id !== 'string' || entry.id.length > MAX_ID)) {
      return 'A sponsor has an invalid identifier.'
    }
    const id = idOf(entry)
    if (id !== null) {
      if (seen.has(id)) return 'The same sponsor appears twice.'
      seen.add(id)
    }
  }
  return null
}

/**
 * @param incoming    the `eventDetails` the save carries (already shape-checked as a plain object)
 * @param current     the stored `eventDetails` (transactional snapshot)
 * @param typeChanged the save also changes the event type / subtype — the stored type-specific
 *                    fields belong to the OLD type and are not carried into the new one
 */
export function guardDraftEventDetails(incoming: Rec, current: unknown, opts: { typeChanged: boolean }): DraftDetailsGuard {
  const cur = isRec(current) ? current : {}
  const out: Rec = { ...incoming }

  // 1 · top-level keys the writer did not send keep their stored value.
  for (const k of Object.keys(cur)) if (!(k in out)) out[k] = cur[k]

  // 2 · ownership is one-way.
  if (cur.sponsorOwnership === SPONSOR_OWNERSHIP_CANONICAL) out.sponsorOwnership = SPONSOR_OWNERSHIP_CANONICAL
  else if (out.sponsorOwnership !== SPONSOR_OWNERSHIP_CANONICAL) delete out.sponsorOwnership

  // 4 + 3 · a SUBMITTED sponsor list is validated, then keeps the fields of the stored records it names.
  const curTd = isRec(cur.typeDetails) ? cur.typeDetails : {}
  if ('sponsors' in incoming) {
    const stored = [arr(cur.sponsors), arr(curTd.sponsors)]
    const problem = sponsorListProblem(incoming.sponsors, stored)
    if (problem) return { ok: false, error: problem, field: 'eventDetails.sponsors' }
    out.sponsors = fillById(incoming.sponsors as unknown[], ...stored)
  }

  // 1 + 3 · type-specific fields, while the type is unchanged.
  if (!opts.typeChanged && isRec(cur.typeDetails)) {
    if (!('typeDetails' in incoming)) {
      out.typeDetails = cur.typeDetails
    } else if (isRec(incoming.typeDetails)) {
      const td: Rec = { ...incoming.typeDetails }
      for (const k of Object.keys(curTd)) if (!(k in td)) td[k] = curTd[k]
      for (const k of TYPE_RECORD_LISTS) {
        if (Array.isArray(td[k]) && Array.isArray(curTd[k]) && k in incoming.typeDetails) td[k] = fillById(td[k] as unknown[], curTd[k] as unknown[])
      }
      out.typeDetails = td
    }
  }

  return { ok: true, eventDetails: out }
}
