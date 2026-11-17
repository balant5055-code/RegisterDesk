// Attendee Auth · Batch C — building the attendee password-reset LINK. Pure (no imports).
//
// Firebase (Admin generatePasswordResetLink) returns a link to its own action handler that carries the one-time,
// expiring reset code as `oobCode`. Only that code is taken; the attendee is sent to OUR reset page, where Firebase
// itself checks and applies it (verifyPasswordResetCode / confirmPasswordReset on the 'rd-attendee' app). Nothing
// else from Firebase's link (apiKey, continueUrl, mode, lang) is forwarded.

export const ATTENDEE_RESET_PATH = '/attendee/reset'

/** `${appUrl}/attendee/reset?oobCode=…`, or null when the Firebase link carries no usable code. */
export function attendeeResetUrl(firebaseLink: string, appUrl: string): string | null {
  let code: string | null
  try { code = new URL(firebaseLink).searchParams.get('oobCode') } catch { return null }
  if (!code || !/^[A-Za-z0-9_-]{10,512}$/.test(code)) return null
  return `${appUrl.replace(/\/$/, '')}${ATTENDEE_RESET_PATH}?oobCode=${encodeURIComponent(code)}`
}

/** The reset code from our page's query string (`?oobCode=`), or null. Same shape rule as above. */
export function resetCodeFromSearch(search: string): string | null {
  let code: string | null
  try { code = new URLSearchParams(search).get('oobCode') } catch { return null }
  return code && /^[A-Za-z0-9_-]{10,512}$/.test(code) ? code : null
}
