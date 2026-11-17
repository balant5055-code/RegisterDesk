// Attendee Auth · Batch C — the attendee PASSWORD shape rule. Pure (no imports): shared by the browser forms and the
// server routes, so both refuse the same input with the same words. Firebase Authentication stores and verifies the
// password; this module never hashes, stores or logs one. (Firebase's own project password policy, if configured,
// still applies on top — its refusal is reported generically.)

export const ATTENDEE_PASSWORD_MIN = 8
export const ATTENDEE_PASSWORD_MAX = 128

/** null when acceptable; otherwise the message to show. Never echoes the password. */
export function attendeePasswordProblem(password: unknown): string | null {
  if (typeof password !== 'string') return 'Enter a password.'
  if (password.length < ATTENDEE_PASSWORD_MIN) return `Use at least ${ATTENDEE_PASSWORD_MIN} characters.`
  if (password.length > ATTENDEE_PASSWORD_MAX) return `Use at most ${ATTENDEE_PASSWORD_MAX} characters.`
  if (password.trim().length === 0) return 'A password can’t be only spaces.'
  return null
}
