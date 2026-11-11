// POST /api/registrations/check-duplicate
//
// Lightweight, pre-payment duplicate-registration pre-check (RD-ATTENDEE-03A H2).
// Lets the register form warn "you're already registered" BEFORE opening Razorpay,
// so an attendee never pays for a registration the server would reject (paid duplicates
// otherwise surface only after payment, triggering a refund). This is advisory only —
// create-order / submit / verify-payment remain the authoritative gate. It reveals only
// existence for the email/phone the caller themselves typed (the same disclosure that
// already happens at submit), and is rate-limited to prevent enumeration.

import { NextRequest, NextResponse } from 'next/server'
import { getEventBySlug }              from '@/lib/firebase/firestore/events'
import { checkDuplicateRegistration, findDuplicateWarning, resolveDuplicatePolicy, warningLookupScope } from '@/lib/registrations/duplicateCheck'
import { adminAuth } from '@/lib/firebase/admin'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'
import type { RegistrationRules }      from '@/components/wizard/registrationFormConfig'

interface CheckDuplicateBody {
  slug:   string
  email?: string
  phone?: string
}

export interface CheckDuplicateResponse {
  duplicate: boolean
  field?:    'email' | 'mobile'
  /**
   * RD-B3 Task 5 — Warn Only: an existing registration uses this email / mobile, but the event
   * ALLOWS it. The page asks the attendee to confirm; it never blocks on this.
   */
  warning?:  { field: 'email' | 'mobile' }
  error?:    string
}

export async function POST(req: NextRequest): Promise<NextResponse<CheckDuplicateResponse>> {
  // Enumeration guard: 20 checks/min/IP.
  const ip = getClientIp(req)
  const rl = checkRateLimit(ip, 'check-duplicate', 20, 60 * 1000)
  if (rl.limited) {
    return NextResponse.json(
      { duplicate: false, error: 'Too many requests. Please try again later.' },
      { status: 429, headers: { 'Retry-After': String(Math.ceil((rl.resetAt - Date.now()) / 1000)) } },
    )
  }

  let body: CheckDuplicateBody
  try {
    body = (await req.json()) as CheckDuplicateBody
  } catch {
    return NextResponse.json({ duplicate: false, error: 'Invalid request body' }, { status: 400 })
  }

  const slug  = body.slug?.trim()
  const email = body.email?.trim()
  const phone = body.phone?.trim()
  if (!slug || (!email && !phone)) {
    // Nothing to check → not a duplicate (never blocks the flow).
    return NextResponse.json({ duplicate: false })
  }

  const event = await getEventBySlug(slug)
  if (!event) return NextResponse.json({ duplicate: false })

  const regRules = (event.registrationForm?.registrationRules as RegistrationRules | undefined)
  const result = await checkDuplicateRegistration({
    slug,
    email,
    phone,
    limitPerEmail:  regRules?.limitPerEmail  ?? false,
    limitPerMobile: regRules?.limitPerMobile ?? false,
  })

  if (result.duplicate) {
    return NextResponse.json({ duplicate: true, ...(result.field ? { field: result.field } : {}) })
  }
  // RD-B11 R2 — a Warn Only match is reported only for identifiers the caller has PROVEN are theirs
  // (verified ID token), so this public endpoint cannot be used to find out who is registered.
  const scope = warningLookupScope({ email, phone }, await verifiedCaller(req))
  const warning = scope.email || scope.phone
    ? await findDuplicateWarning({
        slug, email: scope.email, phone: scope.phone, policy: resolveDuplicatePolicy(regRules),
        limitPerEmail: regRules?.limitPerEmail ?? false, limitPerMobile: regRules?.limitPerMobile ?? false,
      })
    : null
  return NextResponse.json({ duplicate: false, ...(warning ? { warning } : {}) })
}

/** The signed-in caller's verified identifiers (optional — guests are allowed; an invalid token is a guest). */
async function verifiedCaller(req: NextRequest): Promise<{ email: string | null; emailVerified: boolean; phone: string | null } | null> {
  const header = req.headers.get('authorization') ?? ''
  const token  = header.startsWith('Bearer ') ? header.slice(7) : ''
  if (!token) return null
  try {
    const d = await adminAuth.verifyIdToken(token)
    return { email: d.email ?? null, emailVerified: d.email_verified === true, phone: d.phone_number ?? null }
  } catch {
    return null
  }
}
