# RD-PRIVREG-01 — invite codes and hidden passes

How the event-wide invite code is enforced, what happens to a use when a registration is cancelled, and what the
public pages say when every pass is hidden.

Status: included in the consolidated December 2026 release (branch `release/consolidated-2026-12-17`).

## The invite code

The rules apply to an event whose access is "invite code" (`accessControl.type === 'invite_code'`). An Invite Only
pass has its own separate code (`lib/passes/passAccess.ts`), which this document does not cover.

| Setting | Rule |
|---|---|
| Code Expiry | Works through the **end** of that day in the event's timezone. |
| Expire after event start | Stops working at the event's start time, in the event's timezone. |
| Max Uses | Refused once that many registrations have used the code. Blank = unlimited. |
| One use per email | An email with a registration on this code cannot use it again. Case and spacing are ignored. |

The limits are decided inside the transaction that writes the registration (`lib/registrations/inviteCodeUse.ts`),
so two people racing for the last use cannot both get it. For paid passes they are also checked before a payment
order is created.

**What counts as a use:** one self-registration. A team booking is one use, and a registration waiting for approval
counts. A retry of the same submission does not count again. Organizer walk-ins and imports need no code and use none.

## Cancellation policy: a use is never restored

**Cancelling a registration does not give its invite-code use back.** This is deliberate and confirmed by the owner
(2026-12-16). It holds for free and paid registrations, and whether or not the payment is refunded.

| After a cancellation | Result |
|---|---|
| Uses counted against Max Uses | Unchanged |
| A code that had reached Max Uses | Stays used up, for that email and everyone else |
| "One use per email" for that email | Released: the email may register again **if uses remain**, and that counts as another use |
| The cancelled registration is restored by the organizer | No additional use is counted |

Rejecting a pending registration restores nothing either: the use stays counted and the email stays recorded.

To let more people in after a cancellation, the organizer raises Max Uses or sets a new code (a new code starts from
zero).

Tests: `tests/emulator/privateRegistrationHardening.emu.test.ts`, "cancellation does not restore an invite-code use".

## What the public pages say

When registration is open and every pass on sale is hidden, the event page and the registration page show one of:

- **Registration is by direct link** — at least one hidden pass is Private.
- **Registration is by invitation** — the hidden passes are all Invite Only.

This covers every event type except running events (see Known limits), including Workshop and Awards, which used to
show no pass section at all. The Workshop and Conference banners no longer say registration is closed in this case.

The templates receive two booleans (`hiddenPasses`), never a pass, so no hidden name, id, price or code can reach the
page. If any public pass is active, the page is unchanged. If registration is closed, or no pass is on sale, Workshop
and Awards still show no notice.

## Known limits

- Running, marathon and run event pages (`SportsTemplate`) still show "Closed" and no notice when every pass is
  hidden. Their registration page does show the notice.
- Counting starts when this change is released. Registrations made earlier are not counted towards Max Uses or one
  use per email.
- If two payments race for the last use, the second is captured but held for manual review. It is not refunded
  automatically.
- Restoring a cancelled registration does not re-record its email for "one use per email".

## Verification (2026-12-16)

Logs are in `C:\Users\balag\Bala\rdfix-privreg-evidence\`, outside the repository.

| Check | Result | Log |
|---|---|---|
| New suite, `privateRegistrationHardening` | 60 of 60 passed | `30-*` |
| 24 registration, payment and capacity suites (new suite included) | 428 passed, 1 failed (`teamRegistration` D1, below) | `30-*` |
| Unit tests | 21,666 passed, 2 timed out at 5 s, 13 skipped, 1 file not executed (below) | `31-*` |
| The two timed-out unit files, rerun | 50 of 50 passed | `33-*` |
| TypeScript | 0 errors | `40-*` |
| ESLint on changed files | 0 errors, 12 warnings, all present on the baseline | `41-*` |
| Production build | Passed | `42-*` |

`10-*` and `24-*` are earlier runs. Each shows one failure in the new suite: the Conference banner saying "Registration
closed" while registration was open. That is fixed, and `30-*` is the run after the fix.

### Two emulator failures that predate this change

The baseline is a copy of commit `c13144d`, checked file by file against the commit (`00-baseline-tree-check.txt`).
Each row was run the same way on the baseline and on the changed code, and gave the same result.

| Run | Baseline | Changed | Logs |
|---|---|---|---|
| 23 registration and payment suites in one shared project | 367 passed, 2 failed | 367 passed, same 2 failed | `23-*` |
| `plA8cConfirmationOutbox` alone, empty project | 13 passed | 13 passed | `20-*` |
| `teamRegistration`, default project | 12 passed | 12 passed | `22-*` |
| `teamRegistration`, custom project | 11 passed, 1 failed | 11 passed, 1 failed | `21-*` |

1. **`plA8cConfirmationOutbox` — "an email failure never undoes the registration".** The test drains at most 50
   queued messages from the whole project. Messages left by earlier suites fill that batch, so its own message is
   still `pending`. It passes in an empty project.
2. **`teamRegistration` — "D1 · Warn Only".** The test needs a signed-in user's verified email. It gets no warning back
   when the suite runs under a custom project id, and passes under the default one. The likely cause is that the Auth
   emulator's token belongs to its default project, so the custom project rejects it.

### Not executed: `tests/unit/certificateEmailPreference.test.ts`

**Status: NOT EXECUTED — neither passed nor failed.** The file cannot load without a real Firebase service-account
key: it imports `lib/certificates/firestore`, which initialises `lib/firebase/admin` from
`FIREBASE_SERVICE_ACCOUNT_KEY`. The only such key is the production one, and it was deliberately not copied, read or
used here. The baseline stops at the same point (`32-baseline-key-dependent-test.txt`). This change does not touch
certificates or that initialisation.

To run it, use a machine where the key is already set up.
