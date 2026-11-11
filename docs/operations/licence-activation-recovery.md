# Licence activation recovery (F-05) — operations runbook

The `service-orders-reconcile` cron (every 10 minutes, `.github/workflows/cron-recovery.yml`) also looks
for **captured licence activation payments** (`licenseOrders/lic_<draftId>`, purpose `purchase`) whose
`payment.captured` webhook was missed and whose organizer never returned to the checkout.

What it does with them is controlled by **one deployment setting**: `LICENCE_ACTIVATION_SWEEP_MODE`.

| Value | Behaviour |
|---|---|
| unset, `report`, or anything else (**default — safe**) | Looks payments up at Razorpay and **reports** what it would do. Writes nothing: no activation, no hold, no recovery case, no cursor. |
| `enforce` (case- and whitespace-insensitive) | Settles each captured payment through the **webhook's own recovery** (`lib/licensing/licencePaymentRecovery.ts`): activated once, or durably held / reviewed. Keeps a recovery case for anything it cannot conclude. |

Code: `lib/licensing/serviceOrderSweep.ts` (activation walks, recovery cases, history walk),
`app/api/cron/service-orders-reconcile/route.ts` (the setting), `lib/operations/healthMetrics.ts` (health).

---

## 1. How it differs from `SERVICE_ORDER_SWEEP_MODE`

| | `SERVICE_ORDER_SWEEP_MODE` | `LICENCE_ACTIVATION_SWEEP_MODE` |
|---|---|---|
| Orders | capacity changes (`cap_…`) and pre-publish add-ons (`add_…`) | licence activations (`lic_…`) and their superseded archives (`lic_…__sup_…`) |
| Settles through | `serviceOrderSettlement.settleServiceOrderCapture` | `licencePaymentRecovery.recoverLicensePaymentCaptured` (the webhook's path) |
| Parser | trimmed, lower-cased `enforce` — the shared `lib/cron/sweepMode.ts` (F-08 B) | the same shared parser (also `WALLET_TOPUP_SWEEP_MODE`) |
| Lease | `system/serviceOrderSweep` | `system/serviceOrderSweep_activation` |

They are **independent**: enforcing one never enforces the other.

---

## 2. What an enforcing run does

1. **Recovery cases first.** Every open case in `licenceActivationRecovery/{orderDocId}` that is *due* is re-examined,
   whatever the order's age (at most 25 per run).
2. **Recent orders.** `created` orders older than 30 minutes and `failed` / `expired` orders (incl. superseded archives),
   up to 7 days old: each captured payment is looked up and settled.
3. **History.** A slow, cursor-paged walk over older orders that no run ever enrolled: at most 10 gateway lookups per run.
   An old order with a captured, authorised or unknown payment is **enrolled** as a recovery case (never settled in that
   step); step 1 settles or holds it on the next run. The cursor wraps, so every old order is eventually revisited.

Every payment is settled only from **gateway evidence** for that order's own Razorpay order id, with amount and
currency checked against the order, and through the shared activation and its lifecycle guard:

| Situation | Result |
|---|---|
| captured, matching, never-submitted draft | activated once (`licenseOrders` paid, `licenseHistory`) |
| amount / currency mismatch | payment-keyed review `failedRefunds/license_review_<paymentId>` |
| draft deleted (with or without a deletion record), or missing | F-04 hold `failedRefunds/license_hold_lic_<draftId>` (`license_event_deleted`) |
| superseded order (new checkout, publish, draft deletion) | `superseded_paid` hold; any further payment ⇒ `license_dup_<paymentId>` |
| order held for another payment | payment-keyed duplicate `license_dup_<paymentId>` |
| order document neither `lic_<eventId>` nor its archive | review `order_mismatch` — never settled |
| authorised, not captured · unknown / timed-out lookup · transient failure | nothing settled; **recovery case** kept open |

Bounds per run: page size 200, ~40 s budget, 8 s per Razorpay lookup (halts after 2 consecutive timeouts), at most 25
settlements, 25 recovery cases and 10 history lookups. One enforcing activation run at a time (its own lease).

### Recovery cases (`licenceActivationRecovery/{orderDocId}`)

| Field | Meaning |
|---|---|
| `status` | `open` until a conclusive result, then `resolved` (with `resolution`: `settled`, `no_captured_payment`, …) |
| `lastReason` | why it is open: `lookup_failed`, `lookup_timeout`, `settle_retry`, `authorized`, `settle_cap`, `order_missing`, `historical_payment`, … |
| `attempts`, `nextAttemptAtMs` | back-off: 10 min × 2^(attempts − 1), at most 24 h |
| `origin`, `category` | `historical` for history enrolments; `order` / `archive` / `untrusted` |

A case is never closed by age. A case that never concludes (for example an order whose Razorpay lookup fails for ever)
stays open, is retried at most daily, and keeps the health alert raised until a Super Admin resolves it.

---

## 3. Verifying the effective mode

Every cron response includes:

```json
{ "effectiveModes": { "serviceOrders": "report", "licenceActivation": "enforce" },
  "activation": { "mode": "enforce", "skipped": null, "activated": 0, "recorded": 0, "unresolved": 0, "capped": false,
                  "recovery": { "open": 0, "examined": 0, "deferred": 0, "enrolled": 0, "resolved": 0 },
                  "history": { "scanned": 0, "lookups": 0, "enrolled": 0, "alreadyEnrolled": 0, … } } }
```

- **GitHub Actions** — the `service-orders-reconcile` step of `cron-recovery.yml` prints the response body.
- **Server logs** — one line per run: `[cron/service-orders-reconcile] run { serviceOrders, licenceActivation, activated, recorded, unresolved, capped, recoveryOpen, recoveryResolved }`.
- **Monitoring (Sentry)** — report runs raise `activation_orders.sweep_report` events for each payment they *would*
  settle; enforcing runs never do. Enforcing runs raise `activation_orders.sweep_settle` (a settlement that must be
  retried) and `activation_orders.sweep_unresolved` (unknown gateway answer).
- **Shared recovery logs** — `[licence-recovery:sweep] …` (sweep) versus `[licence-recovery:webhook] …` (webhook).

`licenceActivation: "off"` means the activation walks were disabled for that run (not a production setting).

---

## 4. Health and alerts (`GET /api/admin/operations`, platform admin)

| Metric (`financial.*`) | Alert | Meaning |
|---|---|---|
| `licenceActivationRecoveryOpen` | `licence_activation_recovery_open` (warning) | open recovery cases — unresolved captured / authorised / unknown activation payments |
| `activationOrdersStaleCreated` | — | `created` activation orders 30 min – 7 days old (mostly abandoned checkouts) |
| `licencePaymentReviewsAwaitingReview` | existing | payment-keyed reviews (mismatches, untrusted documents, orphans) |
| `failedRefunds` (open) | existing | holds incl. `superseded_paid`, `license_event_deleted`, duplicates |
| cron staleness (`service-orders-reconcile`, 10 min) | existing | the cron itself stopped running |

Phase 0 report `activation-orders` (`scripts/report-financial-phase0.ts`, emulator-only) lists every `created`
activation order regardless of age.

---

## 5. Before enabling enforcement in production — safety checks

1. Run in **report** mode for at least several days. Review the `activation.proposed` entries and the
   `activation_orders.sweep_report` events: each proposed outcome should match what a manual check of the order shows.
2. Confirm `activation.unresolved` and `history.unknown` are low and explained (Razorpay reachability).
3. Confirm `CRON_SECRET` is set and the cron step succeeds (`cronMetrics`, no staleness alert).
4. Confirm the webhook is healthy (`webhookDeliveries` failed count) — enforcement is a backstop, not a replacement.
5. Confirm someone owns the Super Admin queues (`failedRefunds`, licence payment reviews, open recovery cases):
   enforcement creates holds and reviews; it never refunds automatically.
6. Do **not** change `SERVICE_ORDER_SWEEP_MODE` at the same time.

## 6. Deployment steps

1. Set `LICENCE_ACTIVATION_SWEEP_MODE=enforce` on the target deployment (Vercel → Project → Settings → Environment
   Variables), for the intended environment only.
2. Redeploy (environment variables apply to new deployments).
3. Wait for the next 10-minute run; verify `effectiveModes.licenceActivation === "enforce"` (section 3).
4. Watch the first runs: `activation.activated`, `recorded`, `unresolved`, `recovery.open`, and the health alerts.

## 7. Rollback to report mode

1. Set `LICENCE_ACTIVATION_SWEEP_MODE=report` (or remove it) and redeploy.
2. Verify `effectiveModes.licenceActivation === "report"` on the next run.
3. Nothing needs undoing: activations and holds already made are the same records the webhook makes; open recovery
   cases simply stop being advanced (they are read, not written, in report mode) and resume when enforcement returns.

`.env.example` is gitignored (`.env*`); this document is the tracked reference for the setting.
