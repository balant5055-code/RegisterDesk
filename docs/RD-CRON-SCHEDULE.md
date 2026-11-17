# RD-CRON-SCHEDULE — what runs, and how often

> **Corrected in RD-WALLET-W2.g (G11).** This file previously described an all-Vercel-Cron
> plan (RD-CRON-CLOSURE-01: "24 routes, 23 scheduled", per-route cadences such as every minute
> or every 5 minutes) that was **never shipped**. The real scheduler is GitHub Actions. Every
> schedule below is copied from the workflow files, and `tests/unit/cronScheduleDoc.test.ts`
> fails if this table and the workflows disagree. Setup, secrets and troubleshooting live in
> [GITHUB_CRON_SETUP.md](GITHUB_CRON_SETUP.md).

## Source of truth

- **`.github/workflows/cron-*.yml`** — four grouped workflows. Each step is
  `curl -X POST "$CRON_BASE_URL/api/cron/<route>"` with `Authorization: Bearer $CRON_SECRET`,
  `continue-on-error: true` and `--retry 2`. The steps of a group run **sequentially**, in the
  order listed.
- **`vercel.json`** is `{}` — it declares **no** crons. Never add one there for a route that a
  workflow already calls: every route must have exactly one scheduler.
- **37** cron routes exist under `app/api/cron/`; **all 37** are scheduled, each exactly once.

## Schedules (UTC)

GitHub Actions cron runs in **UTC**. Scheduled runs can start several minutes late under load;
treat every cadence as "at most this often".

| Workflow | Group | Schedule | Routes, in order |
|---|---|---|---|
| `cron-runners.yml` | A — queue runners | `*/5 * * * *` | `broadcasts`, `email-broadcasts`, `whatsapp-broadcasts`, `print-generation`, `print-packaging`, `certificate-jobs`, `certificate-email-jobs`, `registration-import`, `registration-bulk`, `report-exports`, `identifier-assign`, `timing-tags`, `media-jobs`, `ai-jobs`, `whatsapp-inbound`, `job-reaper` |
| `cron-recovery.yml` | B — financial recovery, retries, dispatch | `*/10 * * * *` | `registration-reconciliation`, `donation-reconciliation`, `wallet-reconciliation`, `badge-orders-reconcile`, `service-orders-reconcile`, `badge-rounds-reconcile`, `media-credit-reconciliation`, `media-credit-sessions`, `webhooks`, `reminders`, `review-deadlines`, `onboarding-reminders`, `capacity-alerts`, `ops-alerts` |
| `cron-cleanup.yml` | C — hourly: settlement release + cleanup | `0 * * * *` | `release-funds`, `certificate-claims`, `whatsapp-templates` |
| `cron-maintenance.yml` | D — daily maintenance | `0 2 * * *` | `global-reconciliation`, `session-reconciliation`, `storage-cleanup`, `print-runs-reconcile` |

`0 2 * * *` is 02:00 UTC = **07:30 IST**.

## Organizer onboarding reminders (EMAIL-REL-4)

- **`onboarding-reminders` — every 10 minutes** (Group B, after `review-deadlines`, before `ops-alerts`). Two
  ONE-TIME emails per organizer account: "verify your email" 24 h after signup (still unverified per Firebase Auth),
  and "publish your first event" 30 days after email verification (no event submitted / published). Off by default:
  `featureFlags.organizerOnboardingReminders`, Super Admin only. No backfill — only accounts that fall due after the
  first enabled run; a reminder more than 3 days (verify) / 14 days (publish) late is skipped. `?dryRun=1` counts
  without writing. Read-only existing-organizer assessment: `GET /api/admin/onboarding-reminders` (Super Admin).

## Event review deadlines (RD-REVIEW-02)

- **`review-deadlines` — every 10 minutes** (Group B, after `reminders` and before `ops-alerts`,
  so the notices it stages are delivered by the same tick's outbox drain). After a Super Admin
  requests changes it sends the reminders (+12 h, +22 h), moves the event to **Action Required**
  when the first 24-hour deadline passes, sends a reminder 4 h before the second deadline, and
  closes the event (`lifecycleStatus: 'cancelled'` + `reviewClosure.source: 'deadline_expired'`)
  when the second 24-hour deadline passes. Every step is a status + review-cycle compare-and-set,
  so repeated or overlapping runs do nothing twice. It never moves money.
- A run may act up to ~10 minutes (more under GitHub load) after a deadline; the deadline itself
  is still exact, because resubmission and voluntary closure are refused by the server once it
  has passed, whether or not this job has run yet.
- It is scheduled only from the **default branch**: the step takes effect once this workflow
  change is merged to `master`. It uses the existing `CRON_BASE_URL` / `CRON_SECRET` secrets —
  no new secret, and it queries a single-field range (`reviewDeadlineNextAt <= now`), so no new
  Firestore index is needed.

## What the cadence means for money paths

- **`wallet-reconciliation` — every 10 minutes** (Group B). One run does three things, in order:
  the W2.a retry of recorded top-up credits, the W2.c stale top-up sweep (report mode unless
  `WALLET_TOPUP_SWEEP_MODE=enforce`), and the abandoned-order watch. A captured top-up whose
  credit failed is therefore retried within about 10 minutes (then on the W2.a backoff).
  Records the retry gives up on (`exhausted`), refusals (`needs_review`) and duplicate payments
  (`duplicate_payment`) are never retried by any cron — they wait for a Super Admin
  (Admin › Wallet Top-ups) and are counted on the Operations dashboard.
- **`registration-reconciliation`, `donation-reconciliation`, `media-credit-reconciliation`** —
  every 10 minutes, the same idempotent replay of a credit for a captured payment.
- **`release-funds`** — **hourly** (Group C, first step; F-10 — moved from the daily Group D run, it is the only
  scheduled release path). A ledger row becomes eligible once its `paidAt` — the time it was CREDITED to the
  organizer's ledger, not the gateway capture time — is at least `settlements.holdHours` (default **48**) elapsed
  hours old: absolute time, no calendar days, weekends or holidays. The next hourly run releases it, so the wait
  after eligibility is under an hour, plus GitHub's scheduling delay (a few minutes, occasionally more). Oldest
  first, at most 500 rows and a 40-second budget per run; rows not reached stay eligible for the next run. Each
  row is released in its own transaction that re-reads it and every hold (refund review, cancellation liability,
  payment dispute, organizer approval, integrity, event cancellation protection) and recovers clawback debt
  first — a retried, repeated or overlapping run (or a Super Admin manual release) never releases a row twice.
  Every run records its state on `operationsMetrics/release-funds.releaseHealth`; Operations health warns when
  automatic release is disabled / paused, when the row limit or time budget stops 3 runs in a row, when eligible
  rows are refused or the job fails 3 runs in a row, and when a releasable row has waited more than 3 hours past
  its eligibility. A stopped job is the cron-staleness alert (2 h 5 min — one missed run never alerts). The
  organizer agreement still says "48 hours after each payment"; revised wording is **pending legal approval**
  (`docs/legal/F10-settlement-release-wording-review.md`).
- **`webhooks`** — every 10 minutes (Group B): a due webhook re-delivery waits up to ~10 minutes.
- **`ops-alerts`** — every 10 minutes, last in Group B, after the recovery jobs of the same tick.
- **`badge-orders-reconcile`** — every 10 minutes (Group B). ID-badge purchase checkouts expire 30
  minutes after creation; after a further 30-minute grace the sweep settles a captured payment the
  client and webhook missed (activated once, or held for review), expires an order Razorpay confirms
  unpaid, and leaves an authorised or unknown one for the next run. Captures on an order expired in
  the last 7 days are held, never activated. It never refunds.
- **`service-orders-reconcile`** — every 10 minutes (Group B), right after `badge-orders-reconcile`
  (financial remediation Phase 3). Capacity-change and add-on orders still `created` 30 minutes after
  creation (and younger than 7 days) are looked up at Razorpay; every CAPTURED payment the browser
  confirm and the webhook missed is settled through the shared settlement — applied once, or held for
  Super Admin review. Recent failed / expired / refunded orders are re-checked for late captures, which
  are held. An authorised or unknown status is left unresolved and reported. It never refunds and never
  expires an order. **Report-only** unless `SERVICE_ORDER_SWEEP_MODE=enforce` is set (see *Recovery sweep
  modes* below); one enforcing run at a time (lease in `system/serviceOrderSweep`, which also holds its cursors).
- **`badge-rounds-reconcile`** — every 10 minutes (Group B), right after `badge-orders-reconcile`. Settles
  ID-badge billing rounds left open by a job that ended without settling them (crash, failed or
  cancelled job — including an Operations Center cancel whose settlement failed — or a deleted job).
  Its own 40-second budget and a saved cursor (`system/printBadgeRoundSweep`), so it does not depend
  on time left over in `print-generation`, whose inline sweep stays as a fast path. A round of a job
  that is still running is never settled, however old; such rounds are counted as `staleActive`.
  A round that fails to settle is retried first on the next run. It never charges or refunds.
- **`capacity-alerts`** — listed in Group B, but **held back since 2026-10-13**: its step runs only
  when the repository Actions variable `CAPACITY_ALERTS_ENABLED` is exactly `true`. Unset or any
  other value skips it on both scheduled and manual runs, so no capacity-threshold notification is
  sent until an owner sets that variable (Settings → Secrets and variables → Actions → Variables).

## Differences from the earlier (unshipped) plan

These are facts about the live schedule, recorded so nobody reads the old cadences as current.
Whether any of them should change is a separate decision.

| Route | Earlier plan | Actual |
|---|---|---|
| `broadcasts`, `webhooks` | every minute | every 5 min (A) / every 10 min (B) |
| the eight queue runners (`certificate-jobs`, `email-broadcasts`, …) | every 2 minutes | every 5 minutes (A) |
| `wallet-`, `donation-`, `registration-reconciliation`, `media-credit-reconciliation`, `media-credit-sessions`, `ops-alerts` | every 5 minutes | every 10 minutes (B) |
| `reminders` | every 15 minutes | every 10 minutes (B) |
| `release-funds` | hourly | hourly (C) — F-10; it ran daily at 02:00 UTC (D) until then |
| `global-reconciliation`, `session-reconciliation` | 21:30 / 21:45 UTC, 15 min apart | 02:00 UTC, one after the other in one job (D) |
| `storage-cleanup` | 22:00 UTC | 02:00 UTC, last in D |
| `certificate-claims` | every 5 minutes ("well inside" its 15-minute claim TTL) | hourly (C) — not re-assessed here |
| `ai-jobs` | not scheduled | every 5 minutes (A) |
| `media-jobs` | every 10 minutes | every 5 minutes (A) |
| `capacity-alerts`, `certificate-email-jobs`, `identifier-assign`, `timing-tags`, `whatsapp-inbound`, `job-reaper` | (did not exist) | as in the table above |

## Overlap safety

- **One run per group at a time** — each workflow has its own `concurrency` group with
  `cancel-in-progress: false`, so a slow run delays the next tick instead of overlapping it, and
  the steps inside a run are sequential.
- **Idempotent routes** — the financial drainers replay exactly-once credits
  (`recordPlatformTransactionAndCredit`, `atomicTopupCredit`); the queue runners are lease- and
  cursor-fenced; deletes re-check age.
- **Bounded work** — each route caps its own work per call (`MAX_PER_RUN`, `LIMIT`, `budgetMs`,
  …) and resumes from a cursor. `curl --max-time` is 65 s, except the two 300-second daily
  reconciliations in Group D, which use 320 s.

## Recovery sweep modes (F-08)

Three deployment environment variables (Vercel; the GitHub workflows pass only `CRON_BASE_URL` and `CRON_SECRET`)
decide whether a recovery sweep **reports** or **enforces**. All three use the one parser `lib/cron/sweepMode.ts`:
the value is trimmed and lower-cased, and only exactly `enforce` enforces. Unset, empty, `report`, `true`, `1`,
`yes`, `on`, `enforced`, a quoted `"enforce"` or a value with an inline comment all **report**.

| Variable | Cron | Default | Report mode writes | Enforce mode |
|---|---|---|---|---|
| `SERVICE_ORDER_SWEEP_MODE` | `service-orders-reconcile` (capacity `cap_…` and add-on `add_…` orders) | report | only its report state `system/serviceOrderSweep_report` (report cursors + findings per pass) | settles captured payments through `settleServiceOrderCapture` (applied once or held); lease; recovery cases `serviceOrderRecovery` |
| `LICENCE_ACTIVATION_SWEEP_MODE` | same cron (licence activation `lic_…` orders) | report | nothing | settles through the webhook's `recoverLicensePaymentCaptured`; own lease; recovery cases `licenceActivationRecovery` — see `docs/operations/licence-activation-recovery.md` |
| `WALLET_TOPUP_SWEEP_MODE` | `wallet-reconciliation` (stale top-up sweep + abandoned watch) | report | its cursors and alert-dedup state in `reconciliationCursors` | credits one confirmed capture, holds multiple captures, records mismatches, abandons unpaid orders after 7 days |

Always on, whatever the variables say: the top-up **retry** drain (records the webhook already created) and the
`badge-orders-reconcile` sweep.

**Report completeness (service orders).** A report run pages each walk from its own report cursor and commits that
page's findings together with the cursor, so successive runs cover every eligible order. The response's `coverage`
says `complete` (every walk finished at least one full pass) and `clean` (complete, and no pass found a captured,
authorised or unresolved payment or an error, and no recovery case is open). **An incomplete report is never clean**;
`oldestCycleCompletedAtMs` says how current a clean report is. Enforcement checkpoints are separate and untouched.

**Past the 7-day window (service orders, enforce).** An order the sweep cannot conclude (unknown or timed-out lookup,
authorised but not captured, a vanished order, a settlement refused because the order changed, an error) is kept as
an open `serviceOrderRecovery/{orderId}` case with back-off and revisited every run whatever its age, through the
same examination and shared settlement, until a conclusive result. A bounded history walk (10 lookups per run) finds
older orders no enforcing run saw — e.g. captured while the sweep only reported — and enrols those with a payment.

**Where to check what ran.** Each run returns `effectiveModes`, logs one structured line, and records the effective
modes and report completeness on `operationsMetrics/{cron}.lastRunInfo`. Operations health shows them (*Recovery
sweeps*) with the open recovery cases, and warns when a service-order report is not clean.

**Before enforcing `SERVICE_ORDER_SWEEP_MODE`:** wait for a report that is `complete` and `clean` (or whose findings
were reviewed), set the variable on the one deployment, redeploy, and confirm `effectiveModes.serviceOrders` is
`enforce` on the next run. To roll back, set it to `report` (or remove it) and redeploy. `.env.example` is not
tracked in Git; this section is the reference.

## Not verifiable from the repository

Whether the workflows are enabled on GitHub, whether `CRON_SECRET` / `CRON_BASE_URL` are set, and
how late GitHub actually starts each scheduled run. Check the Actions tab and the Operations
dashboard's cron-health panel (`operationsMetrics`).
