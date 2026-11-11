// RD-EDIT-04 · The event draft's VERSION — optimistic concurrency for the wizard. PURE.
//
// The version is the draft's `updatedAt` in epoch milliseconds. Every server writer of a draft's
// content already stamps `updatedAt` (draft saves, Settings /edit, rollback, Save Changes, publish,
// lifecycle transitions), so ANY change made elsewhere moves the version — no new field, no change
// to the stored shape. The draft API serialises the same value (serializeDraft → toMillis), so the
// browser's copy and the server's comparison read one number.
//
// A save carries the version it was based on. When the stored version differs, the save is refused
// (409 DRAFT_CONFLICT) and NOTHING is written: an older browser session can no longer replace newer
// `eventDetails` / pricing / form data wholesale. The organizer then chooses — load the latest
// version, or explicitly keep their own — and nothing is discarded silently.
//
// A save WITHOUT a version is refused once the draft has one (RD-SETTINGS-06, below).

export const DRAFT_CONFLICT_CODE = 'DRAFT_CONFLICT'
export const DRAFT_VERSION_HEADER = 'x-draft-base-version'
export const DRAFT_CONFLICT_MESSAGE =
  'This event was changed somewhere else (another tab, another device or a teammate) after you opened it. ' +
  'Nothing was saved. Review the latest version before saving again.'

/** The stored draft's version (epoch ms), or null when it has never been stamped. */
export function draftVersionOf(d: Record<string, unknown> | null | undefined): number | null {
  const v = d?.updatedAt
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const t = v as { toMillis?: () => number } | null | undefined
  return t && typeof t.toMillis === 'function' ? t.toMillis() : null
}

/** A client-supplied version: a finite, non-negative integer, else null (= no check requested). */
export function parseDraftVersion(raw: unknown): number | null {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null
}

// RD-SETTINGS-06 · Phase 4 left version-less saves accepted "as before" for older clients. The only
// client of the draft save is the event editor, and an OLDER copy of it (a tab left open across a
// deploy) is exactly the stale session that can overwrite newer data wholesale. A draft that HAS a
// version therefore requires one: a save without it is refused (428) and writes nothing; the editor
// asks the organizer to reload, and its unsaved edits stay in its crash-recovery snapshot.
// A draft that has never been stamped (no updatedAt) cannot be compared and is accepted as before.
export const DRAFT_VERSION_REQUIRED_CODE = 'DRAFT_VERSION_REQUIRED'
export const DRAFT_VERSION_REQUIRED_MESSAGE =
  'This editor is out of date. Reload the page to keep editing — nothing was saved, and your unsaved changes will be offered back to you.'
