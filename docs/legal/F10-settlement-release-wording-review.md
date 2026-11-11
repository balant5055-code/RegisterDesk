# F-10 — settlement release wording: request for legal review

**Status: PROPOSED — pending qualified legal approval. Not published, not active.**
The active organizer agreement (`ORGANIZER_AGREEMENT_VERSION = '2026-10-30'`, `lib/legal/organizerAgreement.ts`) and
the event wizard summary are **unchanged**. Nothing in this note is shown to organizers until it is approved and a new
agreement version is issued.

## Why a change is proposed

The agreement says net proceeds become available **48 hours after each payment**. That is the hold rule, but it is not
exactly what the platform does, and it never said when the money is actually moved:

| | What the platform does (F-10) |
|---|---|
| When the 48 hours start | When the payment is **credited to the organizer's settlement ledger** (`paidAt`, written by the ledger credit) — normally seconds after the payment, but later when a payment is recovered by reconciliation (e.g. a missed confirmation) |
| How the 48 hours are counted | Exact elapsed hours (absolute time): not calendar days, not business days; weekends and holidays are counted |
| When the money moves | Not at the 48-hour mark itself: the **next hourly settlement run** moves it from *pending* to *available* — normally within an hour (scheduled hourly since F-10; it was once a day before, i.e. up to ~72 hours) |
| What can stop it | A registration awaiting the organizer's approval; a refund or a refund under review; a cancellation of a paid registration; a payment dispute (chargeback); an integrity check; recovery of an amount the organizer owes (clawback) is taken from the release first |
| After release | "Available" money can be requested as a payout, except amounts **reserved** against open cancellations, disputes or outstanding debt (F-09) |

The hold length is a platform setting (`settlements.holdHours`, 48 today). The wording below states 48 hours; any
future change of the setting should come with a new agreement version.

## Current wording (active — unchanged)

> **Funds available** — Net proceeds become available for settlement 48 hours after each payment

Event wizard summary row: `Settlement: On request · 48h after payment`

## Proposed wording (for approval)

> **Funds available** — Net proceeds become eligible for release 48 hours after the payment is credited to your
> settlement ledger. Eligible proceeds are released to your available balance automatically during the next scheduled
> (hourly) settlement run, subject to any applicable approval, refund, cancellation, dispute or other financial hold,
> and after recovering any amount you owe. Amounts reserved against open refunds, cancellations, disputes or
> outstanding debts cannot be requested as a payout until they are resolved.

Event wizard summary row (proposed): `Settlement: On request · released hourly once 48h have passed since the payment was credited`

The other three agreement statements (payment received, settlement request, bank transfer — "no fixed payout date is
guaranteed") are unchanged.

## Points for the reviewer

1. **Eligibility vs availability** — the proposal separates the 48-hour *eligibility* from the actual *release*, which
   happens at a scheduled run; "normally within an hour" is deliberately not promised in the agreement text.
2. **Holds** — the agreement now names the holds that can delay a release; the current wording implies an unconditional
   48 hours.
3. **Ledger credit, not payment time** — usually identical; they differ only when a payment is recovered late.
4. **Backward compatibility** — organizers who accepted version `2026-10-30` keep it: the platform behaviour it described
   is not made worse (release is now faster than before). A new version, once approved, is accepted on the organizer's
   next submission (the existing re-acceptance mechanism); no earlier acceptance is rewritten.

## After approval (not done now)

- Update `SETTLEMENT_SUMMARY` and bump `ORGANIZER_AGREEMENT_VERSION` in `lib/legal/organizerAgreement.ts`, together with
  its pinned test (`tests/unit/batch7PublishAgreement.test.ts`) and `tests/unit/financialF10ReleaseSchedule.test.ts`.
- Update the event wizard summary row (`app/(dashboard)/dashboard/events/new/page.tsx`).
