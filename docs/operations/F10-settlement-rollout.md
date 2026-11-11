# F-10 — hourly settlement release: rollout and rollback

**Scope:** moving the automatic settlement release (`/api/cron/release-funds`) from one daily run to an hourly run.
**What changes:** only *when* the release job runs. **What does not change:** which settlements are eligible, every
financial hold, and the money movement itself (`lib/settlements/releaseFunds.ts`).

| | Before F-10 | After F-10 |
|---|---|---|
| Scheduled by | `.github/workflows/cron-maintenance.yml` (Group D), `0 2 * * *` — 02:00 UTC / 07:30 IST, daily | `.github/workflows/cron-cleanup.yml` (Group C), `0 * * * *` — every hour, first step |
| Eligibility | `paidAt` ≤ now − `settlements.holdHours` (48) | **unchanged** |
| Wait after eligibility | up to ~24 h (48–72 h after the ledger credit) | under ~1 h (+ GitHub scheduling delay) |
| Monitor expects (`CRON_INTERVAL_MS['release-funds']`) | 24 h — stale after 48 h 5 min | 60 min — stale after 2 h 5 min |

---

## 1. Pre-deployment checks

- [ ] **Application and workflow changes are ready together** — in the same change set:
  - `.github/workflows/cron-cleanup.yml` contains the `release-funds` step (first step, `--retry 2 --retry-delay 5
    --max-time 65 --fail-with-body`, job `timeout-minutes: 12`, concurrency group `cron-cleanup`);
  - `.github/workflows/cron-maintenance.yml` no longer contains it;
  - `lib/operations/healthMetrics.ts` has `CRON_INTERVAL_MS['release-funds'] = 60 * MIN`;
  - the F-10 code (`app/api/cron/release-funds/route.ts`, `lib/settlements/releaseRunHealth.ts`, the release preview and
    stuck-release report changes) is part of the same deployment.
  - `tests/unit/financialF10ReleaseSchedule.test.ts`, `tests/unit/cronAlertIntervals.test.ts` and
    `tests/unit/cronScheduleDoc.test.ts` pass — they fail if a second scheduled release path or a mismatched interval exists.
- [ ] **`settlements.autoRelease` in production** — Admin › Business Configuration › Settlements › *Auto-release*.
  - `true`: the hourly job releases eligible settlements (the intended state).
  - `false`: the hourly job releases nothing; every run is recorded as `auto_release_disabled` and Operations health warns.
    Decide deliberately — do not change it as part of this rollout unless that is the intended decision.
  - Also confirm *Enabled* is on and *Frozen* is off (otherwise runs are recorded as `settlements_disabled` / `frozen`).
- [ ] **Cron secrets** (`docs/GITHUB_CRON_SETUP.md`):
  - GitHub repository secret `CRON_SECRET` is set and **identical** to the Vercel environment variable `CRON_SECRET`;
  - GitHub repository secret `CRON_BASE_URL` is the production origin, **no trailing slash**.
  No new secret or environment variable is introduced by F-10.
- [ ] **The 48-hour eligibility rule is unchanged** — in `lib/settlements/releaseFunds.ts`:
  `const cutoff = Timestamp.fromMillis(Date.now() - settlements.holdHours * 60 * 60 * 1000)` and
  `.where('paidAt', '<=', cutoff)`, ordered by `paidAt` ascending; `settlements.holdHours` is 48 in production. The hold
  starts at `paidAt`, the time the payment was credited to the organizer's ledger.
- [ ] **The active organizer agreement is unchanged** — `ORGANIZER_AGREEMENT_VERSION = '2026-10-30'` and the
  *Funds available* line ("Net proceeds become available for settlement 48 hours after each payment") in
  `lib/legal/organizerAgreement.ts`; the event wizard still shows "On request · 48h after payment".

## 2. Deployment order

The application and the workflow change **must reach production together**:

1. Merge the change set to the **default branch** — GitHub runs scheduled workflows only from the default branch, so the
   hourly `cron-cleanup.yml` takes effect only once it is there.
2. Deploy the application from that same commit.

Do not leave a window in which one side is live without the other:

| Live | Not live | Effect |
|---|---|---|
| Application (expects hourly runs) | Hourly workflow (still daily) | About 2 hours after every daily run the monitor raises a **critical** "Cron(s) have stopped running: release-funds" alert, and backlog warnings follow — false alarms that hide real ones |
| Hourly workflow | Application | The previous application code releases hourly through the same exactly-once service — harmless, but the new health signals (`releaseHealth`, the *Settlement release (hourly)* panel, the dispute-held reporting) are not recorded yet |

If the two cannot be released in one step, keep the rollout window as short as possible and acknowledge the expected
false alert rather than changing either side further.

## 3. First hourly execution

The first hourly run may release **more settlements than a typical hour**: settlements that became eligible since the
last daily run were waiting for the next 02:00 UTC run and are released by the first hourly run instead. **This is
expected.**

- No settlement is released before its 48 hours have elapsed since its ledger credit.
- Every settlement is still released in its own transaction that re-reads it and every hold — refund review,
  cancellation liability, payment dispute, organizer approval, integrity, event cancellation protection — and recovers
  any clawback debt first. Held settlements stay held.
- Each run releases at most 500 settlements within a 40-second budget, oldest first; anything not reached is taken by
  the next hourly run.

## 4. Post-deployment verification

After the first two or three hourly runs:

- [ ] **GitHub Actions** — *Cron - Group C (cleanup, hourly)* runs every hour; the `release-funds` step succeeds; the
  `certificate-claims` and `whatsapp-templates` steps still run. *Cron - Group D (maintenance, daily)* no longer has a
  `release-funds` step.
- [ ] **`operationsMetrics/release-funds.releaseHealth.lastState`** (Firestore, read-only) — `released` or `nothing_due`
  is healthy. Investigate `refused` (eligible settlements were refused, e.g. a pending balance that cannot cover them),
  `failed`, `auto_release_disabled`, `settlements_disabled` or `frozen`. `lastRunAtMs` advances every hour.
- [ ] **Operations page › *Settlement release (hourly)*** — last run, last release, oldest overdue release, the
  consecutive row-limit / time-budget / refused-run counters and settlements held by a dispute.
- [ ] **No failed, refused, withheld or backlogged settlements left unexplained:**
  - Operations health warnings: `settlement_auto_release_disabled`, `settlement_release_paused`,
    `settlement_release_row_cap`, `settlement_release_budget`, `settlement_release_refusals`,
    `settlement_release_failing` (each only after 3 consecutive runs) and `settlement_release_backlog` (a releasable
    settlement more than 3 hours past its eligibility);
  - Admin › Finance › Release engine preview: `withheld` (awaiting approval, integrity, **dispute-held**) and
    `scheduledRun`;
  - the stuck-release integrity report (rows more than 6 hours past eligibility).
- [ ] **No duplicate scheduled release path** — `api/cron/release-funds` appears in exactly one workflow
  (`cron-cleanup.yml`); `vercel.json` declares no crons. The Super Admin manual release
  (`POST /api/admin/finance/release-funds`) and a manual workflow run use the same protected release service.

## 5. Rollback

Restore the previous **daily** schedule and its monitoring **together**, in one change set, deployed the same way
(default branch + application):

1. Move the `release-funds` step back into `.github/workflows/cron-maintenance.yml` (after `session-reconciliation`,
   before `storage-cleanup`, `--max-time 65`) and remove it from `.github/workflows/cron-cleanup.yml` — exactly one
   scheduled path at all times.
2. `lib/operations/healthMetrics.ts` — `CRON_INTERVAL_MS['release-funds'] = 24 * 60 * MIN` (back under Group D).
3. The thresholds sized for an hourly run, which a daily schedule would trip every day:
   `RELEASE_BACKLOG_ALERT_MS` (3 h, `lib/settlements/releaseRunHealth.ts`) and `STUCK_RELEASE_GRACE_MS` (6 h,
   `lib/reconciliation/stuckReleases.ts`, 48 h before F-10).
4. The pins that follow the schedule: `tests/unit/cronAlertIntervals.test.ts`, `tests/unit/financialF10ReleaseSchedule.test.ts`,
   `tests/emulator/manualRefunds.emu.test.ts` (R2), and the tables in `docs/RD-CRON-SCHEDULE.md` and
   `docs/GITHUB_CRON_SETUP.md` (checked by `tests/unit/cronScheduleDoc.test.ts`).

**Why both sides together:**

- schedule rolled back, monitoring not → a **critical** "release-funds stopped" alert about 2 hours after every daily
  run, plus daily backlog and stuck-release warnings;
- monitoring rolled back, schedule not → a stopped hourly job is noticed only after ~48 hours instead of ~2 hours.

**Never compensate for a scheduling problem by moving money by hand.** Do not lift holds, mark settlements released,
edit wallet balances or shorten `holdHours`. If releases are late, fix or roll back the schedule; the next run releases
every eligible settlement through the normal protected path. A Super Admin manual release uses the same rules and holds
as the cron — it is not a way around them.

## 6. Legal

- The revised agreement wording in `docs/legal/F10-settlement-release-wording-review.md` is a **proposal** and stays
  **inactive**: it is not shown to organizers and is not part of this rollout.
- Publishing it requires qualified legal approval and a separately approved new agreement version
  (`ORGANIZER_AGREEMENT_VERSION`), together with the event wizard summary and the pinned agreement test.
- Until then the active agreement (version `2026-10-30`) and its "48 hours after each payment" wording remain in force.
