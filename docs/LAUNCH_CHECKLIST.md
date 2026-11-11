# RegisterDesk — Production Launch Checklist

Single source of truth for taking RegisterDesk live. Every item must be **green**
before General Availability. Grouped by dependency. Owner column is the team
responsible.

Legend: ⛔ blocks launch · ⚠️ required before scaling · ✅ verify

---

## 1. Firebase (Auth + Firestore + Storage)

| # | Item | Sev | Owner |
|---|------|-----|-------|
| 1.1 | Firebase project created; service-account key generated and base64-encoded into `FIREBASE_SERVICE_ACCOUNT_KEY` | ⛔ | Platform |
| 1.2 | `NEXT_PUBLIC_FIREBASE_*` web config set (apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId) | ⛔ | Platform |
| 1.3 | **Authentication** → Email/Password provider enabled; email-verification (OTP) flow tested end-to-end | ⛔ | Platform |
| 1.4 | **Firestore rules deployed** (`npm run deploy:firebase:production`) — default-deny; all financial/PII collections server-only | ⛔ | Platform |
| 1.5 | **Firestore indexes deployed** (`npm run deploy:firebase:production`) — includes `scheduledReminders(status,sendAt)` and `registrations(eventSlug,status)` added for the reminder engine | ⛔ | Platform |
| 1.6 | **Storage rules deployed** (`npm run deploy:firebase:production`) — owner-scoped writes, size + content-type limits, wildcard deny | ⛔ | Platform |
| 1.7 | Storage bucket `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` set (needed for certificate uploads) | ⚠️ | Platform |
| 1.8 | Firestore in **production mode** (not test mode); location chosen close to `ap-south-1` | ⛔ | Platform |

> **Index note:** reminders will NOT dispatch until 1.5 is deployed — the dispatch
> query throws `FAILED_PRECONDITION` without the composite index.
>
> **Deploy shortcut (GA-7E S1):** items 1.4–1.6 run together via `npm run deploy:firebase`
> (`npm run deploy:firebase:production`). These artifacts
> deploy SEPARATELY from the Vercel code deploy — run this on **every** release that
> changes `firestore.rules`, `firestore.indexes.json`, or `storage.rules`, and again on
> any code rollback so rules/indexes never drift ahead of the code.

## 2. Razorpay (Payments)

| # | Item | Sev | Owner |
|---|------|-----|-------|
| 2.1 | `RAZORPAY_KEY_ID` is a **live** key (`rzp_live_*`) — startup refuses test keys in production | ⛔ | Finance |
| 2.1a | `ALLOW_RAZORPAY_TEST_IN_PRODUCTION` is **unset / false** — the RD-PAYMENT-01 dev escape hatch MUST be removed before launch (with it `=true`, production accepts test keys and real transactions would silently void) | ⛔ | Finance |
| 2.2 | `RAZORPAY_KEY_SECRET` set (server-only) | ⛔ | Finance |
| 2.3 | `RAZORPAY_WEBHOOK_SECRET` set | ⛔ | Finance |
| 2.4 | `NEXT_PUBLIC_RAZORPAY_KEY_ID` set (client checkout) — **silent checkout failure if missing** | ⛔ | Finance |
| 2.5 | **BOTH webhook URLs registered** in Razorpay dashboard with the same secret: `/api/webhooks/razorpay` (registration + wallet top-up + registration refund) AND `/api/razorpay/webhook` (donations) | ⛔ | Finance |
| 2.6 | Webhook events subscribed **per endpoint**, in **Live** mode, exactly as listed in "2.6 · Webhook events by endpoint" below — the registration endpoint needs **11** events (payments, refunds incl. `refund.created` / `refund.failed`, and all six `payment.dispute.*`), the donation endpoint **4**. Not verified until an operator completes the 2.6 verification steps below. | ⛔ | Finance |
| 2.7 | **Payment capture = Automatic** (Razorpay dashboard → Payment capture settings, all payments) and the late-authorization window reviewed. RegisterDesk creates orders WITHOUT a capture instruction and confirms a registration on the checkout signature, so correctness depends on account-level auto-capture. The recovery sweep refuses to settle a payment still `authorized` (RD-FIN-02 · R2), but verify-payment does not re-fetch status. | ⛔ | Finance |
| 2.7 | Settlement/payout bank details configured in Razorpay | ⚠️ | Finance |

> **Two-webhook note:** missing either URL silently disables crash-recovery
> reconciliation for that money type. Both are required.

### 2.6 · Webhook events by endpoint

Established from the route source (PL-A3, 2026-11-08). Razorpay sends each registered URL only the events
subscribed on **that** URL, so the two endpoints are configured separately. `<production-domain>` is the
deployed app's public origin (`NEXT_PUBLIC_APP_URL`); HTTPS on port 443, method `POST`.

**A. `https://<production-domain>/api/webhooks/razorpay`** — registrations, registration refunds and disputes,
wallet top-ups, licence / service-order recovery, non-registration refund records. Subscribe **all 11**:

| Event | Handled by (`app/api/webhooks/razorpay/route.ts`) | Why it is required |
|---|---|---|
| `payment.captured` | `POST` → registration settlement (`settleCapturedRegistration`), wallet top-up credit, licence recovery (`recoverLicensePaymentCaptured`), orphan licence-payment hold | Settles a paid registration / top-up / licence when the browser never returned |
| `payment.failed` | `POST` → `markPaymentIntentFailed` (only an intent still `created`) | Closes abandoned registration intents |
| `refund.created` | `handleRefundCreated` | S-02b / S-02c: blocks settlement of, and holds the organizer net of, a payment being refunded; links refund operations |
| `refund.processed` | `handleRegistrationRefund` | Applies a registration refund (ledger reversal, counters, hold closure); records non-registration refunds |
| `refund.failed` | `handleRegistrationRefundFailed` | Records a failed refund; licence / service-payout failure states |
| `payment.dispute.created` | `handleDisputeEvent` (`lib/disputes/paymentDisputes.ts`) | Opens the dispute; holds / reserves the disputed settlement |
| `payment.dispute.under_review` | `handleDisputeEvent` | Keeps the dispute open and protected |
| `payment.dispute.action_required` | `handleDisputeEvent` | Keeps the dispute open and protected |
| `payment.dispute.won` | `handleDisputeEvent` | Lifts this dispute's hold / reservation |
| `payment.dispute.lost` | `handleDisputeEvent` → `applyDisputeLoss` | A full loss with consistent evidence reverses the settlement (existing reversal / clawback); a partial or contradictory loss goes to Super Admin review |
| `payment.dispute.closed` | `handleDisputeEvent` | Sends an outcome-less close to Super Admin review |

Every other event (e.g. `payment.authorized`, `payment.pending`, `refund.speed_changed`) is acknowledged `200`
and ignored by this endpoint — not required. The dispute events only have an effect once the dispute code
(P2.3 / WS4) is deployed; subscribe them in the same release.

**B. `https://<production-domain>/api/razorpay/webhook`** — donations only. Subscribe these **4**:

| Event | Handled by (`app/api/razorpay/webhook/route.ts`) |
|---|---|
| `payment.captured` | `handlePaymentCaptured` → `completeDonation` |
| `payment.failed` | `handlePaymentFailed` → `failDonation` |
| `refund.processed` | `handleRefundProcessed` → `settleDonationRefundOutcome` |
| `refund.failed` | `handleRefundFailed` → `recordDonationRefundGatewayOutcome` |

`refund.created` and the dispute events are not handled by this endpoint (recorded as `skipped`) — do not rely on it
for them. ⚠️ **Event identity (PL-A3 finding, fixed in PL-A4 — not yet deployed):** the route used to require a
top-level `id` in the body, which Razorpay's event body does not carry, and answered `400` to every genuine delivery.
It now keys deliveries by the `x-razorpay-event-id` header (else the exact signed body's SHA-256). After deploying,
confirm in step 4 below that URL B's deliveries answer `2xx`.

**Secret.** Both routes verify `X-Razorpay-Signature` (HMAC-SHA256 of the raw body) with the single variable
`RAZORPAY_WEBHOOK_SECRET`, so **both** dashboard webhooks must be saved with that **same** secret value. A missing
secret fails closed (both routes load `lib/razorpay/client.ts`, which requires it). After rotating it, update the
variable and both webhooks together.

**2.6 verification steps (operator — Razorpay Dashboard, Live mode):**

1. Accounts & Settings → Webhooks (**Live** mode, not Test): exactly one webhook for URL A and one for URL B, with the
   production origin, HTTPS, and status **Active**.
2. URL A has exactly the 11 events in table A ticked; URL B the 4 in table B.
3. Both webhooks' secret equals the deployed `RAZORPAY_WEBHOOK_SECRET` (re-enter it if unknown; never paste it into
   tickets or chat).
4. Delivery logs for each URL: recent deliveries answered `2xx`. Investigate any `400` (signature mismatch / unusable
   payload) or `5xx` (retried) responses and any delivery Razorpay reports as failed.
5. Record the date, operator and screenshots of the event lists in the release notes. Until then 2.5 / 2.6 stay ⛔.

## 3. Amazon SES (Email)

| # | Item | Sev | Owner |
|---|------|-----|-------|
| 3.1 | Sending domain verified + DKIM configured | ⛔ | Comms |
| 3.2 | Moved out of **SES sandbox** (production sending access) | ⛔ | Comms |
| 3.3 | `SES_FROM_EMAIL` set — **when blank, ALL email is silently disabled** (registrations still succeed, but no tickets/receipts/OTP) | ⛔ | Comms |
| 3.4 | `AWS_REGION` set EXPLICITLY to the SES sender's region (production: `ap-south-1`; production refuses to load email without it), and either both `AWS_ACCESS_KEY_ID`+`AWS_SECRET_ACCESS_KEY` OR an attached IAM role | ⛔ | Comms |
| 3.5 | `SES_FROM_NAME` set (default `RegisterDesk`) | ✅ | Comms |
| 3.6 | **Bounce/complaint handling** — see Known Gap below | ⚠️ | Comms |

> **Known gap (track before scaling volume):** the delivery webhook
> (`/api/webhooks/resend`) parses Resend/Svix events, but SES emits bounces via
> **SNS**. Stand up an SNS endpoint feeding `addToSuppressionList`, or the
> suppression list won't populate → SES reputation risk. `RESEND_WEBHOOK_SECRET`
> gates the existing webhook.

## 4. Meta WhatsApp (optional channel)

| # | Item | Sev | Owner |
|---|------|-----|-------|
| 4.1 | All-or-nothing: `META_APP_ID`, `META_APP_SECRET`, `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_BUSINESS_ACCOUNT_ID`, `META_WEBHOOK_VERIFY_TOKEN` (partial config = startup fail) | ⚠️ | Comms |
| 4.2 | WhatsApp templates approved in Meta Business Manager | ⚠️ | Comms |
| 4.3 | **Awareness:** WhatsApp is foundation-only — no message is routed to WhatsApp yet. Do NOT advertise WhatsApp delivery until wiring is complete. Leave all `META_*` unset to keep the channel disabled. | ✅ | Comms |

## 5. Rate limiting

| # | Item | Sev | Owner |
|---|------|-----|-------|
| 5.1 | No setup required — rate limiting is served by the built-in in-process limiter (`lib/rateLimit.ts`). **Upstash Redis was removed (RD-REDIS-REMOVE); no Redis account or env vars are needed.** Money/OTP correctness is guaranteed by Firestore (payment idempotency + signatures; per-email OTP attempt counters), independent of rate limiting. | ✅ | Platform |

## 6. Vercel Cron

| # | Item | Sev | Owner |
|---|------|-----|-------|
| 6.1 | Deployed on **Vercel Pro** — the 20 crons include per-minute schedules Hobby cannot run | ⛔ | Platform |
| 6.2 | `CRON_SECRET` set — **mandatory in true production**; without it every cron fails closed and all background processing stops (reconciliation, webhooks, broadcasts, reminders, fund release, certificates) | ⛔ | Platform |
| 6.3 | All 20 crons present in `vercel.json` and firing (check `cronMetrics` / `/api/health` / logs) | ⛔ | Platform |
| 6.4 | `OPS_ALERT_WEBHOOK_URL` set (Slack/PagerDuty proxy) so critical ops alerts page on-call independently of email (GA-7E S1) | ⚠️ | Platform |
| 6.5 | External uptime monitor pointed at **`GET /api/health`** (GA-7E S1) | ⚠️ | Platform |

## 7. Secrets / HMAC

| # | Item | Sev | Owner |
|---|------|-----|-------|
| 7.1 | `TICKET_SECRET` set (32-byte hex) — backs ticket/receipt/attendee-session/payout-PII tokens | ⛔ | Platform |
| 7.2 | Optionally set dedicated `RECEIPT_TOKEN_SECRET`, `ATTENDEE_SESSION_SECRET`, `PAYOUT_PII_SECRET` (fall back to `TICKET_SECRET`) | ✅ | Platform |
| 7.3 | `PAYOUT_PII_SECRET` set to a **dedicated** value BEFORE storing real payout PII (rotating it later makes existing ciphertext undecryptable) | ⚠️ | Finance |

## 8. App URL / DNS / SSL

| # | Item | Sev | Owner |
|---|------|-----|-------|
| 8.1 | `NEXT_PUBLIC_APP_URL` set to the production base URL, no trailing slash — **all email links embed this** | ⛔ | Platform |
| 8.2 | `NEXT_PUBLIC_BASE_URL` set for SEO/OG canonical URLs | ⚠️ | Platform |
| 8.3 | Primary domain + DNS pointed to Vercel; SSL/TLS auto-provisioned and valid | ⛔ | Platform |
| 8.4 | Organizer custom domains (if used) verified via `/admin/domains` | ✅ | Platform |
| 8.5 | Default OpenGraph card present at `/marketing/og/default.png` (replace the placeholder with a 1200×630 branded asset) | ⚠️ | Comms |

## 9. Monitoring

| # | Item | Sev | Owner |
|---|------|-----|-------|
| 9.1 | `SENTRY_DSN` set — money paths + cron catch blocks call `captureError`/`captureFinancialError`; without it they degrade to console.error | ⚠️ | Platform |
| 9.2 | `cronMetrics` reviewed for all 20 crons after first day (durations vs `maxDuration`) | ✅ | Platform |
| 9.3 | Alerting on: cron failures, `suspiciousPayments` writes, `failedRefunds` writes, `reconciliationReports` mismatches | ⚠️ | Platform |

## 10. Backup / Recovery

| # | Item | Sev | Owner |
|---|------|-----|-------|
| 10.1 | Firestore **scheduled backups** enabled (GCP Firestore managed backups or scheduled export to GCS) | ⛔ | Platform |
| 10.2 | Backup restore drill performed at least once | ⚠️ | Platform |
| 10.3 | Storage bucket versioning / lifecycle policy set | ✅ | Platform |
| 10.4 | Secrets stored in a manager (not committed); `.env*` gitignored (verified) | ⛔ | Platform |
| 10.5 | Disaster-recovery runbook reviewed by on-call (see `OPERATIONS_RUNBOOK.md`) | ⛔ | Platform |

---

## Pre-GA hard gates (the short list)

1. Deploy Firestore **indexes** (1.5) — reminders depend on it.
2. Register **both** Razorpay webhooks (2.5).
3. `CRON_SECRET` + Vercel **Pro** (6.1, 6.2).
4. All required env (2.x, 3.3, 7.1, 8.1). *(No Redis/Upstash — removed.)*
5. Firestore **backups** enabled (10.1).
6. SES out of sandbox (3.2).
