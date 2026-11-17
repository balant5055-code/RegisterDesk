// GET /api/attendee/auth/policy — M1-2: the PUBLIC attendee login policy.
//
// The login form needs three numbers the server already enforces: how many digits the code
// has (verify-otp checks security.otpDigits), how long to wait before offering "Resend"
// (request-otp's per-email cooldown, security.otpResendWaitSeconds) and how long a code lives
// (security.otpTtlSeconds). Without them the form hard-coded six digits.
//
// PUBLIC, and safe to be: the values are identical for every caller, carry nothing about any
// email or account, and are already served to every browser by /api/config/public (security
// POLICY section). Exactly three fields are projected — never the whole section — so a field
// added to security config later can never leak through here.
//
// Why a separate route and not extra fields on request-otp: that route's response is pinned to
// exactly { success: true } by its anti-enumeration tests, and the shared tree has pending
// edits to it.

import { NextResponse }      from 'next/server'
import { getSecurityConfig } from '@/lib/config/resolveSecurityConfig'
import { DEFAULT_LOGIN_POLICY, validCodeLength, validCodeTtl, validResendAfter, type AttendeeLoginPolicy } from '@/lib/attendee/loginPolicy'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(): Promise<NextResponse> {
  try {
    const sec = await getSecurityConfig()
    // The configuration engine validates these on write; re-checked here so a malformed
    // value can never reach the form (each falls back to its code default, as config does).
    const policy: AttendeeLoginPolicy = {
      codeLength:         validCodeLength(sec.otpDigits)            ? sec.otpDigits            : DEFAULT_LOGIN_POLICY.codeLength,
      resendAfterSeconds: validResendAfter(sec.otpResendWaitSeconds) ? sec.otpResendWaitSeconds : DEFAULT_LOGIN_POLICY.resendAfterSeconds,
      codeTtlSeconds:     validCodeTtl(sec.otpTtlSeconds)            ? sec.otpTtlSeconds        : DEFAULT_LOGIN_POLICY.codeTtlSeconds,
    }
    return NextResponse.json(policy, { headers: NO_STORE })
  } catch {
    // Never guess: the form falls back to its defaults, and the server still decides.
    return NextResponse.json({ error: 'policy_unavailable' }, { status: 503, headers: NO_STORE })
  }
}
