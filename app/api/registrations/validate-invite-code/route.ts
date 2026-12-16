// POST /api/registrations/validate-invite-code
//
// Validates an invite code against the event's accessControl settings.
// Does NOT create any Firestore documents — read-only check.
// Used by the registration form to pre-validate before showing the form.
// The submit route independently re-validates on final submission.

import { NextRequest, NextResponse } from 'next/server'
import { getEventBySlug }            from '@/lib/firebase/firestore/events'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'
import { checkPassInvite, passVisibilityMode, PASS_INVITE_MESSAGES } from '@/lib/passes/passAccess'
import { validateInviteCode }        from '@/lib/registrations/inviteCode'
import { inviteCodeExhausted }       from '@/lib/registrations/inviteCodeUse'

export interface ValidateInviteCodeResponse {
  valid:   boolean
  error?:  string
}

export async function POST(
  req: NextRequest,
): Promise<NextResponse<ValidateInviteCodeResponse>> {
  // Rate limit: 30 attempts per 10 minutes per IP
  const ip = getClientIp(req)
  const rl = checkRateLimit(ip, 'validate-invite-code', 30, 10 * 60 * 1000)
  if (rl.limited) {
    return NextResponse.json(
      { valid: false, error: 'Too many attempts. Please try again later.' },
      { status: 429 },
    )
  }

  let body: unknown
  try { body = await req.json() } catch { body = null }

  const { slug, inviteCode, passId, passInviteCode } = (body as Record<string, unknown> | null) ?? {}
  if (typeof slug !== 'string' || !slug) {
    return NextResponse.json({ valid: false, error: 'slug is required' }, { status: 400 })
  }

  // RD-PASS-ACCESS S-2 — PASS mode: pre-checks an Invite Only pass's own code (same rate limit). The
  // submit / create-order routes and payment settlement re-check it; this only gates the form.
  if (typeof passId === 'string' && passId) {
    if (typeof passInviteCode !== 'string' || !passInviteCode.trim()) {
      return NextResponse.json({ valid: false, error: 'passInviteCode is required' }, { status: 400 })
    }
    const ev = await getEventBySlug(slug)
    const passes = Array.isArray((ev?.pricing as Record<string, unknown> | null)?.passes)
      ? ((ev!.pricing as Record<string, unknown>).passes as Record<string, unknown>[]) : []
    const pass = passes.find(p => p.id === passId)
    // A missing event / pass, or a pass that is not Invite Only, answers exactly like a wrong code: nothing here reveals which ids exist.
    const check = pass && passVisibilityMode(pass) === 'invite_only' ? checkPassInvite(pass, passInviteCode) : { ok: false as const, error: PASS_INVITE_MESSAGES.PASS_INVITE_INVALID }
    return NextResponse.json(check.ok ? { valid: true } : { valid: false, error: check.error })
  }
  if (typeof inviteCode !== 'string' || !inviteCode.trim()) {
    return NextResponse.json({ valid: false, error: 'inviteCode is required' }, { status: 400 })
  }

  const event = await getEventBySlug(slug)
  if (!event) {
    return NextResponse.json({ valid: false, error: 'Event not found' }, { status: 404 })
  }

  const result = validateInviteCode(event, inviteCode.trim())
  if (!result.valid) {
    return NextResponse.json({ valid: false, error: result.error }, { status: 200 })
  }
  // Told here only to someone who already has the right code; the registration transaction decides.
  const exhausted = await inviteCodeExhausted(slug, event)
  if (exhausted) return NextResponse.json({ valid: false, error: exhausted.error }, { status: 200 })

  return NextResponse.json({ valid: true })
}
