// POST /api/attendee/auth/password-session — Attendee Auth Batch C: EMAIL + PASSWORD sign-in for attendee ACCOUNTS.
//
// Body: { idToken, signOutOtherSessions? }
//   idToken               — a FRESH Firebase ID token from a password sign-in on the separate, in-memory 'rd-attendee'
//                           Firebase app (lib/firebase/attendeeApp). The browser signs that app out right after.
//   signOutOtherSessions  — true from the password-reset page: every earlier session for the account ends first.
//
// Order (each step refuses before the next runs):
//   1. ATTENDEE_SESSION_SECRET present and strong (Batch F · F2) — else 503, nothing verified.
//   2. Per-IP throttle (shared, fails closed). Firebase's own sign-in protection applies to the password itself.
//   3. lib/attendee/passwordSession · verifyAttendeePasswordToken — revocation-checked token, password provider, fresh
//      sign-in, rd_principal === 'attendee', verified email, ACTIVE attendee account with this uid, no organizer
//      profile. Any failure is ONE generic answer (never which check failed); a disabled account is told so (the
//      requester proved the password).
//   4. Every earlier attendee session for the email is revoked (Batch F epoch) when Firebase reports a credential
//      change (tokensValidAfterTime advanced — production Firebase advances it on a password reset) OR when the reset
//      page asks for it (signOutOtherSessions) — so a reset never depends on tokensValidAfterTime alone.
//   5. The Batch F session (epoch-stamped, own secret), authMethod 'email_password', with the account uid.
//
// Never: an organizer / staff / legacy Firebase identity, a token from the default (organizer) app without the claim,
// account creation, or any change to guest registration. Logout stays POST /api/attendee/logout (the cookie session).

import { NextRequest, NextResponse } from 'next/server'
import { getClientIp } from '@/lib/rateLimit'
import { consumeSharedLimit } from '@/lib/rateLimit/shared'
import { createAttendeeSession, revokeAttendeeSessions } from '@/lib/attendee/auth'
import { isStrongServerSecret } from '@/lib/security/serverKeys'
import { ATTENDEE_SESSION_SECRET } from '@/lib/env'
import { verifyAttendeePasswordToken, revokeIfCredentialsChanged } from '@/lib/attendee/passwordSession'
import { ACCOUNT_DISABLED_MESSAGE } from '@/lib/attendee/accountState'

const SIGN_IN_UNAVAILABLE = 'Sign-in is temporarily unavailable. Please try again later.'
/** The one public failure for a token that is not a usable attendee password sign-in. */
const PASSWORD_FAILURE    = 'Incorrect email or password.'

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ip = getClientIp(req)

  if (!isStrongServerSecret(ATTENDEE_SESSION_SECRET)) {
    console.error('[attendee/password-session] ATTENDEE_SESSION_SECRET is missing or weak — attendee sign-in disabled')
    return NextResponse.json({ error: SIGN_IN_UNAVAILABLE }, { status: 503 })
  }

  const rl = await consumeSharedLimit({ scope: 'attendee-password-session-ip-hour', key: ip, limit: 120, windowSeconds: 60 * 60 })
  if (!rl.allowed) return NextResponse.json({ error: 'Too many attempts. Please try again later.' }, { status: 429 })

  let idToken: string
  let signOutOthers = false
  try {
    const body = await req.json() as Record<string, unknown>
    idToken = typeof body.idToken === 'string' ? body.idToken : ''
    // Sent by the password-reset page right after Firebase accepted the new password: end EVERY earlier session for
    // this account before issuing this one. Authenticated by the same proof as any password sign-in (a fresh,
    // revocation-checked password token of THIS active account), so it can only ever end the caller's own sessions —
    // and whoever holds that proof could already use "sign out of all devices".
    signOutOthers = body.signOutOtherSessions === true
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }
  if (!idToken || idToken.length > 8192) return NextResponse.json({ error: PASSWORD_FAILURE }, { status: 401 })

  const verified = await verifyAttendeePasswordToken(idToken)
  if (!verified.ok) {
    if (verified.kind === 'disabled')    return NextResponse.json({ error: ACCOUNT_DISABLED_MESSAGE, reason: 'ACCOUNT_DISABLED' }, { status: 403 })
    if (verified.kind === 'unavailable') return NextResponse.json({ error: SIGN_IN_UNAVAILABLE }, { status: 503 })
    return NextResponse.json({ error: PASSWORD_FAILURE }, { status: 401 })
  }

  try {
    // Revocation FIRST, then the new session (createAttendeeSession reads the epoch after the increment, so this
    // device's new session is valid and every earlier one is not). If revocation fails, NO session is issued: the
    // caller gets 503 and retries — success is never reported while older sessions may still be valid.
    const revoked = await revokeIfCredentialsChanged(verified.uid, verified.email)
    if (signOutOthers && !revoked) await revokeAttendeeSessions(verified.email, 'password_reset')
    await createAttendeeSession({
      email: verified.email, normalizedEmail: verified.email, ip,
      userAgent: (req.headers.get('user-agent') ?? 'unknown').slice(0, 400),
      authMethod: 'email_password', uid: verified.uid,
    })
  } catch (err) {
    console.error('[attendee/password-session] session could not be issued', { error: err instanceof Error ? err.name : 'unknown' })
    return NextResponse.json({ error: SIGN_IN_UNAVAILABLE }, { status: 503 })
  }
  return NextResponse.json({ authenticated: true, email: verified.email })
}
