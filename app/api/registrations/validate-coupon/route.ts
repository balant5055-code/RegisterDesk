// POST /api/registrations/validate-coupon
//
// Public endpoint — returns a discount preview without incrementing currentUses.
// Rate limited to prevent brute-force code enumeration.
// Never trust the client price: priceRupees is loaded from Firestore.

import { NextRequest, NextResponse } from 'next/server'
import { getEventBySlug }            from '@/lib/firebase/firestore/events'
import { validateCoupon }            from '@/lib/coupons/validate'
import { resolveEffectivePassPricePaise, eventTimezone } from '@/lib/pricing/earlyBird'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'
import { getFeatureFlags }           from '@/lib/config/resolveFeatureFlags'
import { bookingPrice, previewTeamSize } from '@/lib/registrations/teamPricing'
import { isTeamMembersV2Enabled } from '@/lib/registrations/teamMembers'

interface ValidateCouponBody {
  slug:       string
  passId:     string
  couponCode: string
  /** Team Registration 2.0 · Phase 9 — the team's size (preview only; clamped to the event's bounds). */
  teamSize?:  unknown
}

export interface ValidateCouponResponse {
  valid:          boolean
  discountPaise?: number
  finalPaise?:    number
  type?:          string
  description?:   string
  error?:         string
}

export async function POST(
  req: NextRequest,
): Promise<NextResponse<ValidateCouponResponse>> {
  // Rate limit: 15 attempts per minute per IP — prevents enumeration
  const ip = getClientIp(req)
  const rl = checkRateLimit(ip, 'validate-coupon', 15, 60 * 1000)
  if (rl.limited) {
    return NextResponse.json(
      { valid: false, error: 'Too many requests. Please try again later.' },
      {
        status: 429,
        headers: {
          'Retry-After':       String(Math.ceil((rl.resetAt - Date.now()) / 1000)),
          'X-RateLimit-Limit': '15',
          'X-RateLimit-Reset': String(rl.resetAt),
        },
      },
    )
  }

  let body: ValidateCouponBody
  try {
    body = (await req.json()) as ValidateCouponBody
  } catch {
    return NextResponse.json({ valid: false, error: 'Invalid request body' }, { status: 400 })
  }

  const { slug, passId, couponCode } = body
  if (!slug || !passId || !couponCode?.trim()) {
    return NextResponse.json(
      { valid: false, error: 'slug, passId, and couponCode are required' },
      { status: 400 },
    )
  }

  // Feature flag (Business Configuration) — global coupons master switch.
  if (!(await getFeatureFlags()).coupons) {
    return NextResponse.json({ valid: false, error: 'Coupons are currently disabled.' }, { status: 403 })
  }

  // Load event from Firestore — never trust client-supplied price
  const event = await getEventBySlug(slug)
  if (!event) {
    return NextResponse.json({ valid: false, error: 'Event not found' }, { status: 404 })
  }

  const rawPricing = event.pricing as Record<string, unknown> | null
  const passes     = Array.isArray(rawPricing?.passes)
    ? (rawPricing!.passes as Record<string, unknown>[])
    : []
  const pass = passes.find(p => p.id === passId)
  if (!pass) {
    return NextResponse.json({ valid: false, error: 'Pass not found' }, { status: 404 })
  }

  // C2: discount from the SAME base create-order/submit charge — the early-bird price
  // while active, else regular. Previously this used the raw regular `pass.price`, so
  // during an active early bird the preview discounted a higher base than the charge,
  // making the amount shown at checkout differ from the amount charged.
  // Phase 9 — the coupon is tried against the booking's total (pass price × the team's participants, flag on), the
  // same base create-order discounts; the client's size is clamped to the event's bounds and only previews.
  const teamsOn = await isTeamMembersV2Enabled()
  const regRules = (event.registrationForm as { registrationRules?: Record<string, unknown> } | null | undefined)?.registrationRules ?? null
  const size = previewTeamSize(body.teamSize, regRules as Parameters<typeof previewTeamSize>[1], teamsOn)
  const originalPaise = bookingPrice(resolveEffectivePassPricePaise(pass, Date.now(), eventTimezone(event)), size > 1 ? { size } : null, teamsOn).subtotalPaise

  const result = await validateCoupon(slug, couponCode, passId, originalPaise)

  if (!result.valid) {
    return NextResponse.json({ valid: false, error: result.error })
  }

  return NextResponse.json({
    valid:          true,
    discountPaise:  result.discountPaise,
    finalPaise:     result.finalPaise,
    type:           result.coupon!.type,
    description:    result.coupon!.description,
  })
}
