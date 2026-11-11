// RD-EDIT-04 · The edit-history record for a wizard "Save Changes" — the same record PATCH /edit
// (Settings) writes, built from what the copy actually changes on the LIVE event. PURE — no Firebase.
//
// ═══ ROLLBACK COMPATIBILITY ══════════════════════════════════════════════════
// `before` / `after` / `changedFields` use EXACTLY the Settings vocabulary (EventEditPayload keys,
// read by the shared extractEditableSnapshot), so the existing rollback (POST edit-history) replays
// `before` through the same mapper as any Settings edit — sponsors and speakers included. Nothing the
// rollback route reads changes shape.
//
// Save Changes also moves content Settings cannot edit — type-specific fields (judges, categories,
// tracks, waiver…), the registration form, access control, non-commercial pass details. Those are
// recorded as `contentSections` (which areas changed), with the type-specific before/after values
// when they are small. They are an AUDIT of the change; rollback restores the Settings fields only,
// exactly as it always has (the editor is where those sections are changed back).

import type { EventEditPayload } from '@/types/events'
import { extractEditableSnapshot } from './applyEdit'
import { IMPACTFUL_EDIT_KEYS, relevantImpactfulFields } from './fieldClassification'
import { canonicalJson } from './editEligibility'

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Keys never recorded as a change: identity (pinned) and internal markers / stamps. */
const IGNORED_DETAIL_KEYS = new Set(['sponsorOwnership'])
/** The live fee model is preserved by the copy (RD-EVENT-COMMERCE-05E) — never a Save Changes change. */
const IGNORED_FLAT_KEYS = new Set(['feeModel'])
/** Type-specific before/after values are kept only while the record stays small. */
export const SECTION_VALUES_MAX_BYTES = 48_000

export interface LiveContentChange {
  changedFields:   string[]
  impactfulFields: string[]
  before:          Partial<EventEditPayload>
  after:           Partial<EventEditPayload>
  contentSections: string[]
  sectionValues:   { before: Rec; after: Rec } | null
}

/** Firestore-safe plain copy: no undefined, Timestamps as epoch millis. */
export function plainCopy<T>(v: T): T {
  return JSON.parse(canonicalJson(v)) as T
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b)

function changedKeys(a: unknown, b: unknown, prefix: string, ignore: Set<string> = new Set()): string[] {
  const ra = isRec(a) ? a : {}, rb = isRec(b) ? b : {}
  const keys = [...new Set([...Object.keys(ra), ...Object.keys(rb)])].filter(k => !ignore.has(k)).sort()
  return keys.filter(k => !same(ra[k], rb[k])).map(k => `${prefix}${k}`)
}

/**
 * What copying `update` onto the live document changes, in edit-history terms.
 * `live` is the live document before the copy; `update` is buildLiveContentSync's `update`.
 */
export function describeLiveContentChange(live: Rec, update: Rec): LiveContentChange {
  const next: Rec = { ...live, ...update }

  // ── The Settings vocabulary (rollback-compatible) ──
  const b = extractEditableSnapshot(live) as Rec
  const a = extractEditableSnapshot(next) as Rec
  // A list the event never had is recorded as an empty list (never undefined): replaying it removes
  // what was added, which is what rolling back an addition means.
  for (const k of ['speakers', 'sponsors']) { if (b[k] === undefined) b[k] = []; if (a[k] === undefined) a[k] = [] }
  const flatKeys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter(k => !IGNORED_FLAT_KEYS.has(k))
  const changedFields = flatKeys.filter(k => !same(b[k], a[k]))
  const impactfulSet = new Set(IMPACTFUL_EDIT_KEYS)
  // RD-SETTINGS-06 · a venue field counts only when the venue type uses it (editor defaults are not news).
  const impactfulFields = relevantImpactfulFields(changedFields.filter(k => impactfulSet.has(k)), [b.venueType as string, a.venueType as string])
  // Only defined values: a rollback replays these through the Settings mapper, which needs real values.
  const pick = (src: Rec) => Object.fromEntries(changedFields.filter(k => src[k] !== undefined).map(k => [k, src[k]])) as Partial<EventEditPayload>

  // ── Every content area that changed (audit) ──
  const ld = isRec(live.eventDetails) ? live.eventDetails : {}
  const nd = isRec(next.eventDetails) ? next.eventDetails : {}
  const detailSections = changedKeys(ld, nd, 'eventDetails.', new Set([...IGNORED_DETAIL_KEYS, 'typeDetails']))
  const typeSections = changedKeys(ld.typeDetails, nd.typeDetails, 'eventDetails.typeDetails.')
  const pricingSections = changedKeys(live.pricing, next.pricing, 'pricing.')
  const otherSections = (['registrationForm', 'accessControl'] as const).filter(k => k in update && !same(live[k], next[k]))
  const contentSections = [...detailSections, ...typeSections, ...pricingSections, ...otherSections]

  // ── Type-specific values (event-specific fields), when small enough to keep on the record ──
  let sectionValues: LiveContentChange['sectionValues'] = null
  if (typeSections.length > 0) {
    const ltd = isRec(ld.typeDetails) ? ld.typeDetails : {}, ntd = isRec(nd.typeDetails) ? nd.typeDetails : {}
    const keyOf = (s: string) => s.slice('eventDetails.typeDetails.'.length)
    const values = {
      before: Object.fromEntries(typeSections.map(s => [s, ltd[keyOf(s)] ?? null])),
      after:  Object.fromEntries(typeSections.map(s => [s, ntd[keyOf(s)] ?? null])),
    }
    if (canonicalJson(values).length <= SECTION_VALUES_MAX_BYTES) sectionValues = plainCopy(values)
  }

  return {
    changedFields, impactfulFields,
    before: plainCopy(pick(b)), after: plainCopy(pick(a)),
    contentSections, sectionValues,
  }
}

/** True when the copy changes nothing an organizer or attendee could see — no history is written. */
export function isEmptyChange(c: LiveContentChange): boolean {
  return c.changedFields.length === 0 && c.contentSections.length === 0
}
