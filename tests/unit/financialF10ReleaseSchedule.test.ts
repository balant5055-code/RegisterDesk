// F-10 — settlement release schedule consistency: the hourly schedule (one path), the UNCHANGED eligibility rule, the
// release-health planner, the IST payout weekend and the pending legal wording. Behaviour on real Firestore:
// tests/emulator/financialF10SettlementRelease.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, existsSync } from 'node:fs'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import { nextReleaseRunHealth, releaseRunState, RELEASE_HEALTH_PERSISTENT_RUNS, RELEASE_BACKLOG_ALERT_MS } from '@/lib/settlements/releaseRunHealth'
import { istWeekday, isIstWeekend } from '@/lib/settlements/payoutCalendar'
import { BUSINESS_CONFIG_DEFAULTS } from '@/lib/config/businessConfig'
import { SETTLEMENT_SUMMARY, ORGANIZER_AGREEMENT_VERSION } from '@/lib/legal/organizerAgreement'
import { CRON_INTERVAL_MS, isStale } from '@/lib/operations/healthMetrics'

const read = (p: string) => readFileSync(p, 'utf8').replace(/\r/g, '')
const MIN = 60_000, HOUR = 60 * MIN
const workflows = () => readdirSync('.github/workflows').filter(f => f.endsWith('.yml')).map(f => ({ f, src: read(`.github/workflows/${f}`) }))

describe('B · the hourly schedule — ONE scheduled release path', () => {
  it('release-funds is called by exactly one workflow step, in the hourly Group C workflow, first', () => {
    const calls = workflows().flatMap(w => w.src.split('\n').filter(l => /^\s+curl /.test(l) && l.includes('/api/cron/release-funds')).map(() => w.f))
    expect(calls).toEqual(['cron-cleanup.yml'])
    const c = read('.github/workflows/cron-cleanup.yml')
    expect(/^\s+- cron: '([^']+)'/m.exec(c)?.[1]).toBe('0 * * * *')
    expect(c).toMatch(/concurrency:\n\s+group: cron-cleanup\n\s+cancel-in-progress: false/)          // no overlapping workflow runs
    expect(c).toContain('CRON_BASE_URL: ${{ secrets.CRON_BASE_URL }}')
    expect(c).toContain('CRON_SECRET: ${{ secrets.CRON_SECRET }}')
    const steps = [...c.matchAll(/api\/cron\/([a-z0-9-]+)/g)].map(m => m[1])
    expect(steps[0]).toBe('release-funds')
    expect(c).toContain('--retry 2 --retry-delay 5 --max-time 65 --fail-with-body')                // client timeout > maxDuration 60 s
    expect(read('app/api/cron/release-funds/route.ts')).toContain('export const maxDuration = 60')
    expect(read('.github/workflows/cron-maintenance.yml')).not.toMatch(/curl[^\n]*release-funds/)
    expect(JSON.parse(read('vercel.json')).crons).toBeUndefined()                                   // no second scheduler
  })

  it('the monitor expects it hourly; a single missed run does not alert, a stopped job does within ~2 h', () => {
    expect(CRON_INTERVAL_MS['release-funds']).toBe(HOUR)
    const now = Date.UTC(2026, 10, 5, 10, 30)
    expect(isStale('release-funds', now - 70 * MIN, now)).toBe(false)
    expect(isStale('release-funds', now - 126 * MIN, now)).toBe(true)
  })

  it('the delay after eligibility is under one run interval on the hourly schedule (whatever the minute it became eligible)', () => {
    // runs at minute 0 of every hour (+ GitHub scheduling delay, not modelled): an eligible row waits until the next run
    const nextRun = (t: number) => Math.ceil(t / HOUR) * HOUR
    for (let m = 0; m < 60; m += 7) {
      const eligibleAt = Date.UTC(2026, 10, 5, 9, m, 13)
      const wait = nextRun(eligibleAt) - eligibleAt
      expect(wait).toBeGreaterThanOrEqual(0)
      expect(wait).toBeLessThan(HOUR)                              // was up to 24 h on the daily schedule
    }
  })

  it('the manual Super Admin release and the cron use the SAME service (no second release path)', () => {
    const files = ['app/api/cron/release-funds/route.ts', 'app/api/admin/finance/release-funds/route.ts']
    for (const f of files) expect(read(f)).toMatch(/import \{ releaseEligibleFunds[^}]*\}\s+from '@\/lib\/settlements\/releaseFunds'/)
    expect(read('app/api/admin/finance/release-funds/route.ts')).toContain('requireSuperAdmin(req)')
  })
})

describe('A · the 48-hour eligibility rule is UNCHANGED', () => {
  const src = read('lib/settlements/releaseFunds.ts')
  it('cutoff = now − holdHours (exact elapsed hours), paidAt <= cutoff, oldest first; holdHours default 48', () => {
    expect(src).toContain('const cutoff = Timestamp.fromMillis(Date.now() - settlements.holdHours * 60 * 60 * 1000)')
    expect(src).toContain(".where('paidAt',        '<=', cutoff)")
    expect(src).toContain(".orderBy('paidAt', 'asc')")
    expect(BUSINESS_CONFIG_DEFAULTS.settlements.holdHours).toBe(48)
    expect(src).not.toMatch(/Weekend|Holiday|getDay|Asia\/Kolkata/)          // no calendar / weekend logic in the release
  })
  it('the hold clock starts at the ledger credit (paidAt is written by the credit itself)', () => {
    expect(read('lib/firebase/firestore/platformTransactions.ts')).toMatch(/\.\.\.data,[\s\S]{0,1600}?paidAt:\s+FieldValue\.serverTimestamp\(\),/)
  })
})

describe('C / E / F · the release-health planner', () => {
  const r = (o: Partial<{ processed: number; failures: number; stoppedByRowCap: boolean; stoppedByBudget: boolean }> = {}) =>
    ({ processed: 0, releasedAmountPaise: 0, failures: 0, ...o })
  it('states: a disabled run is never a release; refused vs nothing due; settlements disabled / frozen', () => {
    const p = { enabled: true, frozen: false, autoRelease: true }
    expect(releaseRunState({ ...p, autoRelease: false }, null)).toBe('auto_release_disabled')
    expect(releaseRunState({ ...p, enabled: false }, r())).toBe('settlements_disabled')
    expect(releaseRunState({ ...p, frozen: true }, r())).toBe('frozen')
    expect(releaseRunState(p, r({ processed: 2 }))).toBe('released')
    expect(releaseRunState(p, r({ failures: 1 }))).toBe('refused')
    expect(releaseRunState(p, r())).toBe('nothing_due')
    expect(releaseRunState(p, null)).toBe('failed')
  })
  it('streaks count consecutive runs and reset on a clean run; ONE transient failure stays below the alert threshold', () => {
    let h = nextReleaseRunHealth(null, { state: 'failed' }, 1)
    expect(h.consecutiveFailedRuns).toBe(1)
    expect(h.consecutiveFailedRuns).toBeLessThan(RELEASE_HEALTH_PERSISTENT_RUNS)
    h = nextReleaseRunHealth(h, { state: 'nothing_due', result: r(), oldest: null }, 2)
    expect(h.consecutiveFailedRuns).toBe(0)
    for (let i = 0; i < RELEASE_HEALTH_PERSISTENT_RUNS; i++) h = nextReleaseRunHealth(h, { state: 'released', result: r({ processed: 500, stoppedByRowCap: true }), oldest: { overdueMs: 4 * HOUR, txId: 't' } }, 10 + i)
    expect(h).toMatchObject({ consecutiveCappedRuns: RELEASE_HEALTH_PERSISTENT_RUNS, lastStoppedByRowCap: true, oldestOverdueMs: 4 * HOUR, lastState: 'released' })
    expect(h.oldestOverdueMs!).toBeGreaterThan(RELEASE_BACKLOG_ALERT_MS)
    h = nextReleaseRunHealth(h, { state: 'released', result: r({ processed: 3 }), oldest: null }, 20)
    expect(h).toMatchObject({ consecutiveCappedRuns: 0, oldestOverdueMs: null })
  })
  it('a disabled run counts as disabled (not a release) and keeps the last known backlog figure', () => {
    let h = nextReleaseRunHealth(null, { state: 'released', result: r({ processed: 1 }), oldest: { overdueMs: 5 * MIN, txId: 'x' } }, 100)
    h = nextReleaseRunHealth(h, { state: 'auto_release_disabled' }, 200)
    expect(h).toMatchObject({ lastState: 'auto_release_disabled', consecutiveDisabledRuns: 1, lastReleasedAtMs: 100, lastProcessed: 0, oldestOverdueMs: 5 * MIN })
  })
})

describe('I · payout weekend (IST), payout requests only', () => {
  it('IST weekend boundaries (the server clock is UTC)', () => {
    expect(isIstWeekend(Date.UTC(2026, 10, 6, 18, 29, 59))).toBe(false)   // Fri 23:59:59 IST
    expect(isIstWeekend(Date.UTC(2026, 10, 6, 18, 30, 0))).toBe(true)     // Sat 00:00 IST (still Friday in UTC)
    expect(istWeekday(Date.UTC(2026, 10, 6, 18, 30, 0))).toBe(6)
    expect(isIstWeekend(Date.UTC(2026, 10, 8, 18, 29, 59))).toBe(true)    // Sun 23:59:59 IST
    expect(isIstWeekend(Date.UTC(2026, 10, 8, 18, 30, 0))).toBe(false)    // Mon 00:00 IST (still Sunday in UTC)
    expect(istWeekday(Date.UTC(2026, 10, 8, 18, 30, 0))).toBe(1)
  })
  it('the default is unchanged (weekend payout requests allowed) and the route uses the IST helper', () => {
    expect(BUSINESS_CONFIG_DEFAULTS.settlements.allowWeekendSettlement).toBe(true)
    const route = read('app/api/organizer/settlements/route.ts')
    expect(route).toContain('if (isIstWeekend(Date.now())) {')
    expect(route).not.toContain('new Date().getDay()')
    expect(read('app/(admin)/admin/business-configuration/fields.ts')).toContain("label: 'Allow weekend payout requests'")
  })
})

describe('H · agreement wording — the active text is unchanged; the revision is a separate proposal', () => {
  it('the active agreement and the wizard still say what they said (version unchanged)', () => {
    expect(ORGANIZER_AGREEMENT_VERSION).toBe('2026-10-30')
    expect(SETTLEMENT_SUMMARY.find(s => s.label === 'Funds available')?.sub).toBe('Net proceeds become available for settlement 48 hours after each payment')
    expect(read('app/(dashboard)/dashboard/events/new/page.tsx')).toContain("'On request · 48h after payment'")
  })
  it('the legal-review note quotes the current wording and proposes one that separates eligibility from release', () => {
    const p = 'docs/legal/F10-settlement-release-wording-review.md'
    expect(existsSync(p)).toBe(true)
    const doc = read(p)
    expect(doc).toContain('PROPOSED — pending qualified legal approval')
    expect(doc).toContain('Net proceeds become available for settlement 48 hours after each payment')   // the current text, quoted
    const proposed = doc.split('## Proposed wording')[1]?.split('## Points for the reviewer')[0] ?? ''
    for (const s of ['eligible for release 48 hours after the payment is credited to your', 'next scheduled', 'hourly', 'hold', 'cancellation', 'dispute'])
      expect(proposed, s).toContain(s)
  })
})

describe('G · the documentation states the runtime behaviour', () => {
  it('RD-CRON-SCHEDULE: hourly, Group C, exact holdHours from the ledger credit, legal wording pending', () => {
    const d = read('docs/RD-CRON-SCHEDULE.md')
    for (const s of ['**hourly** (Group C', 'CREDITED', '`settlements.holdHours` (default **48**)', 'pending legal approval', 'one missed run never alerts'])
      expect(d, s).toContain(s)
    for (const f of ['app/api/cron/release-funds/route.ts', 'lib/settlements/releaseFunds.ts', 'app/api/admin/finance/release-funds/route.ts', 'lib/reconciliation/stuckReleases.ts'])
      expect(read(f), f).not.toMatch(/daily at 02:00 UTC — cron-maintenance|\/\/ Hourly: automatically/)
  })
})
