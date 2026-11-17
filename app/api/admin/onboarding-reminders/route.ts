// GET /api/admin/onboarding-reminders
//
// EMAIL-REL-4 — Super Admin only, READ-ONLY. The state of the organizer onboarding reminders and a DRY-RUN
// assessment of existing organizers (what a backfill would touch): eligible for each reminder, suppressed because
// already verified, with a submitted / published event, suspended / banned / deleted, and with missing or
// inconsistent verification data. It stages nothing and writes nothing — a real backfill is a separate, approved
// operation. Bounded: `?maxUsers=` (default 5000, max 20000); `truncated: true` when the cap was reached.
// The switch itself is edited in Business Configuration → Feature Flags (Super Admin only).

import { NextRequest, NextResponse } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { getFeatureFlags } from '@/lib/config/resolveFeatureFlags'
import { assessOnboardingBackfill, ONBOARDING_STATE_DOC, ONBOARDING_DELAY_MS, ONBOARDING_LATENESS_MS } from '@/lib/organizers/onboardingReminders'

export const dynamic     = 'force-dynamic'
export const maxDuration = 300

const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response
  const maxRaw = Number(req.nextUrl.searchParams.get('maxUsers'))
  const maxUsers = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(Math.trunc(maxRaw), 20_000) : 5000
  try {
    const [flags, state, assessment] = await Promise.all([
      getFeatureFlags(),
      adminDb.doc(ONBOARDING_STATE_DOC).get(),
      assessOnboardingBackfill({ maxUsers }),
    ])
    return NextResponse.json({
      enabled: flags.organizerOnboardingReminders === true,
      policy: { delayMs: ONBOARDING_DELAY_MS, latenessMs: ONBOARDING_LATENESS_MS, backfill: 'none (the cron reminds only accounts that fall due after it was first enabled)' },
      state: state.exists ? state.data() : null,
      dryRunAssessment: assessment,
    }, { headers: NO_STORE })
  } catch (err) {
    console.error('[admin/onboarding-reminders] assessment failed', err)
    return NextResponse.json({ error: 'The assessment could not be completed.' }, { status: 500, headers: NO_STORE })
  }
}
