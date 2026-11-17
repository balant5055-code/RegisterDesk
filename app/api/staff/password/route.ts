// POST /api/staff/password — a staff operator changes their OWN password.
//
// RD-CHECKIN-2.0; RD-STAFF-SEC-02 M1.
//
// ═══ THE CURRENT PASSWORD IS VERIFIED HERE, SERVER-SIDE ══════════════════════
// This route used to accept a new password on the strength of a valid ID token alone, on the theory that the
// client had re-authenticated first. Nothing enforced that: anyone holding a signed-in gate device could set a
// new password and lock the operator out. Now the request must carry the CURRENT password, and this route
// checks it against Firebase Auth itself (lib/staff/verifyPassword) — for the CALLER's own account — before
// anything changes. After the change every session of the account is revoked, and the change is audited.
//
// Neither password is stored, logged, echoed back, or written to any audit record.

import { NextRequest, NextResponse } from 'next/server'
import { verifyCaller }              from '@/lib/team/access'
import { getStaffAccount, setOwnStaffPassword } from '@/lib/staff/service'
import { verifyCurrentPassword }     from '@/lib/staff/verifyPassword'
import { staffEmailForUsername }     from '@/lib/staff/types'
import { checkRateLimit }            from '@/lib/rateLimit'

export const dynamic = 'force-dynamic'

const CHECK_COPY: Record<string, string> = {
  CURRENT_PASSWORD_INVALID: 'Your current password is incorrect.',
  ACCOUNT_MISMATCH:         'Your current password is incorrect.',
  TOO_MANY_ATTEMPTS:        'Too many attempts. Try again shortly.',
  VERIFY_UNAVAILABLE:       'Could not verify your current password. Please try again.',
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const caller = await verifyCaller(req)
  if (!caller) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  // Password changes are rare; a tight budget keeps this from being usable to
  // hammer the Auth backend from one session. (Instance-local — RD-STAFF-SEC-02 L6, deferred.)
  const rl = checkRateLimit(caller.uid, 'staff-password', 5, 10 * 60_000)
  if (rl.limited) {
    return NextResponse.json({ error: 'Too many attempts. Try again shortly.' }, { status: 429 })
  }

  // Only a staff credential may use this. Organizers and email-invited members own
  // real mailboxes and change their password through the ordinary reset flow.
  const staff = await getStaffAccount(caller.uid)
  if (!staff) return NextResponse.json({ error: 'Not a staff account.' }, { status: 403 })
  if (staff.status !== 'active') {
    return NextResponse.json({ error: 'This account is suspended.' }, { status: 403 })
  }

  let password: string
  let currentPassword: string
  try {
    const body = await req.json() as { password?: unknown; currentPassword?: unknown }
    if (typeof body.password !== 'string') {
      return NextResponse.json({ error: 'A new password is required.' }, { status: 400 })
    }
    if (typeof body.currentPassword !== 'string' || !body.currentPassword) {
      return NextResponse.json({ error: 'Enter your current password.', reason: 'CURRENT_PASSWORD_REQUIRED' }, { status: 400 })
    }
    password = body.password
    currentPassword = body.currentPassword
  } catch {
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400 })
  }

  // The account's own sign-in address — derived from the stored username, never from the request.
  const check = await verifyCurrentPassword({
    uid: caller.uid, email: staffEmailForUsername(staff.username), currentPassword,
  })
  if (!check.ok) {
    return NextResponse.json({ error: CHECK_COPY[check.code], reason: check.code }, { status: check.status })
  }
  if (password === currentPassword) {
    return NextResponse.json({ error: 'Choose a password different from the current one.', reason: 'PASSWORD_UNCHANGED' }, { status: 400 })
  }

  const result = await setOwnStaffPassword(caller.uid, password)
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })

  // Every session is now revoked, including the one that sent this request: the client signs in again with
  // the new password.
  return NextResponse.json({ ok: true, signInAgain: true })
}
