// RD-STAFF-SEC-02 M3 — idle-session policy for the GATE surfaces (/staff, /ops). PURE: no React, no Firebase.
//
// A gate device is a shared tablet at an entrance. Before this, /ops and /staff had NO idle timeout (the
// organizer dashboard's 60-minute guard is mounted only in the (dashboard) layout), so a tablet left signed in
// stayed signed in until the organizer suspended the account or reset its password.
//
// Approved policy: sign out after 8 HOURS without activity — long enough for a full shift of intermittent
// scanning — with a warning 5 minutes before. The shared session manager (lib/session/useSessionManager)
// enforces it; this file only decides the numbers and when the guard may run.

export const GATE_IDLE_TIMEOUT_MS = 8 * 60 * 60 * 1000
export const GATE_WARN_BEFORE_MS  = 5 * 60 * 1000
/** Where a timed-out gate operator signs in again — never the organizer /login. */
export const GATE_LOGIN_PATH      = '/staff/login'

/**
 * The guard runs only for a SIGNED-IN user, and never on a sign-in page. Signed out there is nothing to time
 * out; and running on the sign-in page itself would redirect to it again — a loop.
 */
export function isGateGuardEnabled(signedIn: boolean, pathname: string | null | undefined): boolean {
  if (!signedIn) return false
  const p = pathname ?? ''
  return !(p === GATE_LOGIN_PATH || p.startsWith(`${GATE_LOGIN_PATH}/`) || /\/staff-login\/?$/.test(p))
}
