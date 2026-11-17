// Attendee Auth · Batch A (E5) — browser-side handling of an ATTENDEE principal that is signed in
// to the DEFAULT (organizer) Firebase app.
//
// The organizer client — components/auth/AuthProvider (mounted by each organizer surface) and the organizer
// login page — runs on the default Firebase app with persisted sign-in. An attendee account (any
// `rd_principal` custom claim, lib/auth/principalClaim) must never be treated as an organizer there:
// it is signed out of THE DEFAULT APP ONLY and sent to the attendee sign-in experience. The server
// already refuses such a token everywhere (verifyCaller, admin, the organizer auth routes, rules);
// this is the matching UX, so the organizer UI never boots for it.
//
// Scope: only the Auth instance it is HANDED is signed out. The separate, in-memory 'rd-attendee'
// Firebase app planned for Batch C is a different Auth instance and is never touched here.

import { signOut, type Auth, type User } from 'firebase/auth'
import { hasPrincipalClaim } from '@/lib/auth/principalClaim'
import { ATTENDEE_LOGIN } from '@/lib/attendee/nextPath'

/** Where an attendee principal is sent from the organizer surfaces. */
export const ATTENDEE_SIGN_IN_PATH = ATTENDEE_LOGIN

/**
 * True when this signed-in user's ID token carries a principal claim. Reads the CACHED token
 * (getIdTokenResult refreshes only an expired one). If the claims cannot be read, answers false —
 * today's behaviour — because the server is the control and refuses such a token regardless.
 */
export async function isAttendeePrincipalUser(user: Pick<User, 'getIdTokenResult'> | null | undefined): Promise<boolean> {
  if (!user) return false
  try {
    const result = await user.getIdTokenResult()
    return hasPrincipalClaim(result.claims)
  } catch {
    return false
  }
}

/** Signs the given (default, organizer) Auth instance out. Never throws. */
export async function signOutDefaultAppPrincipal(defaultAuth: Auth): Promise<void> {
  await signOut(defaultAuth).catch(() => { /* already signed out / offline: nothing to undo */ })
}

/** Is this path already part of the attendee experience (no redirect needed)? */
export function isAttendeePath(pathname: string | null | undefined): boolean {
  return typeof pathname === 'string' && (pathname === '/attendee' || pathname.startsWith('/attendee/'))
}
