// GET/POST /api/cron/onboarding-reminders
//
// EMAIL-REL-4 — stages the two ONE-TIME organizer onboarding reminders (verify email: 24 h after signup; publish a
// first event: 30 days after verification). lib/organizers/onboardingReminders does the work: a bounded, cursor-
// paged walk over each reminder's anchor, a transaction per account (eligibility re-read, message + account mark
// staged together — overlapping runs never duplicate), messages delivered through the durable outbox.
//
//   ?dryRun=1   counts what a run WOULD stage; writes nothing (no message, no account mark, no cursor) — allowed
//               while the switch is off.
//
// Off (featureFlags.organizerOnboardingReminders = false, the default): stages nothing. Never moves money.
//
// Auth: `Authorization: Bearer <CRON_SECRET>` (fail-closed). Scheduled every 10 minutes in
// .github/workflows/cron-recovery.yml (Group B), before ops-alerts so staged messages drain the same tick.

import { NextRequest, NextResponse } from 'next/server'
import { isAuthorizedCron, cronUnauthorized } from '@/lib/cron/auth'
import { withCronMetrics } from '@/lib/cron/withMetrics'
import { getFeatureFlags } from '@/lib/config/resolveFeatureFlags'
import { runOnboardingReminders } from '@/lib/organizers/onboardingReminders'

export const dynamic     = 'force-dynamic'
export const maxDuration = 60

async function handle(req: NextRequest): Promise<NextResponse> {
  if (!isAuthorizedCron(req)) return cronUnauthorized()
  const dryRun = req.nextUrl.searchParams.get('dryRun') === '1'
  try {
    const enabled = (await getFeatureFlags()).organizerOnboardingReminders === true
    const metrics = await runOnboardingReminders({ enabled, dryRun, batch: 100, budgetMs: 40_000 })
    return NextResponse.json(metrics)
  } catch (err) {
    console.error('[cron/onboarding-reminders] run failed', err)
    return NextResponse.json({ error: 'onboarding reminders run failed' }, { status: 500 })
  }
}

export const GET  = withCronMetrics('onboarding-reminders', handle)
export const POST = withCronMetrics('onboarding-reminders', handle)
