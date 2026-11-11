// RD-B5 Task 7 · the platform-wide File Uploads switch — PURE (client and server safe).
//
//   platformSettings/uploads { enabled: boolean, updatedAt, updatedBy, reason }
//
// Covers ORGANIZER and ATTENDEE uploads only. Files the platform GENERATES (certificates, badges,
// reports, exports, ZIPs, print packages) never consult it. Turning it off never deletes, changes or
// hides an existing file — it refuses NEW uploads.
//
// The three states, and why:
//   no document           ON   — every installation before this switch existed keeps working
//   enabled === false     OFF  — a Super Admin turned uploads off
//   anything else         OFF  — the document exists but is unreadable or malformed: fail CLOSED
// `storage.rules` applies the identical rule to browser uploads into Firebase Storage
// (`!exists(doc) || get(doc).data.enabled == true`, and a failed read denies).

export const UPLOAD_SETTINGS_COLLECTION = 'platformSettings'
export const UPLOAD_SETTINGS_ID = 'uploads'
export const UPLOAD_SETTINGS_DOC = `${UPLOAD_SETTINGS_COLLECTION}/${UPLOAD_SETTINGS_ID}`

export const UPLOADS_DISABLED_CODE = 'UPLOADS_DISABLED'
export const UPLOADS_DISABLED_MESSAGE =
  'File uploads are turned off right now. Your existing files are not affected — please try again later.'
export const UPLOADS_UNAVAILABLE_MESSAGE =
  'We couldn’t confirm that file uploads are available, so nothing was uploaded. Please try again in a moment.'

export type UploadControlStatus = 'enabled' | 'disabled' | 'unreadable'

export interface UploadControlState {
  enabled: boolean
  status:  UploadControlStatus
}

/** The settings read, as the server saw it. `ok: false` ⇔ Firestore could not be read. */
export type UploadSettingsRead = { ok: true; exists: boolean; data?: unknown } | { ok: false }

export function resolveUploadControl(read: UploadSettingsRead): UploadControlState {
  if (!read.ok) return { enabled: false, status: 'unreadable' }
  if (!read.exists) return { enabled: true, status: 'enabled' }
  const enabled = (read.data as { enabled?: unknown } | null | undefined)?.enabled
  if (enabled === true) return { enabled: true, status: 'enabled' }
  if (enabled === false) return { enabled: false, status: 'disabled' }
  return { enabled: false, status: 'unreadable' }   // present but malformed — fail closed
}

/** The message for a refused upload. */
export function uploadsRefusalMessage(status: UploadControlStatus): string {
  return status === 'disabled' ? UPLOADS_DISABLED_MESSAGE : UPLOADS_UNAVAILABLE_MESSAGE
}
