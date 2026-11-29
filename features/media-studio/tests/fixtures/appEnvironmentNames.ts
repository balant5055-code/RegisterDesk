// RD-STORAGE Commit 1 — the application environment variable NAMES the inventory guard must treat as 'the
// application environment is loaded' (features/media-studio/inventory/inventoryGuards.ts · checkInventoryEnvironment).
//
// A TRACKED copy of the variable names in the repository's .env.example. That file is git-ignored (.gitignore: .env*),
// so a test that read it failed on every fresh clone and on CI. NAMES ONLY — never a value. When .env.example gains a
// variable, add its name here; the drift check in inventoryWrapper.test.ts compares this list with lib/env.ts.
export const ENV_EXAMPLE_NAMES: readonly string[] = [
  'NEXT_PUBLIC_FIREBASE_API_KEY',
  'NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN',
  'NEXT_PUBLIC_FIREBASE_PROJECT_ID',
  'NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET',
  'NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID',
  'NEXT_PUBLIC_FIREBASE_APP_ID',
  'FIREBASE_SERVICE_ACCOUNT_KEY',
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'NEXT_PUBLIC_RAZORPAY_KEY_ID',
  'RAZORPAY_WEBHOOK_SECRET',
  'AWS_REGION',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'SES_FROM_EMAIL',
  'SES_FROM_NAME',
  'SUPPORT_EMAIL',
  'META_APP_ID',
  'META_APP_SECRET',
  'META_ACCESS_TOKEN',
  'META_PHONE_NUMBER_ID',
  'META_BUSINESS_ACCOUNT_ID',
  'META_WEBHOOK_VERIFY_TOKEN',
  'META_API_VERSION',
  'TICKET_SECRET',
  'NEXT_PUBLIC_APP_URL',
  'NEXT_PUBLIC_BASE_URL',
  'ADMIN_UIDS',
  'CRON_SECRET',
  'WALLET_TOPUP_SWEEP_MODE',
  'LICENCE_ACTIVATION_SWEEP_MODE',
  'SENTRY_DSN',
  'OPS_ALERT_WEBHOOK_URL',
  'RESEND_WEBHOOK_SECRET',
  'RESEND_API_KEY',
  'RESEND_FROM_EMAIL',
  'RESEND_FROM_NAME',
  'RECEIPT_TOKEN_SECRET',
  'ATTENDEE_SESSION_SECRET',
  'PAYOUT_PII_SECRET',
  'R2_ACCOUNT_ID',
  'R2_BUCKET',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_PUBLIC_BUCKET',
  'R2_PUBLIC_URL',
  'NEXT_PUBLIC_FIREBASE_EMULATOR',
]

/**
 * Names lib/env.ts declares that .env.example does not list. Each is reviewed here instead of silently passing the
 * drift check. NODE_ENV and VERCEL_ENV are handled explicitly by the guard; the others are non-secret application
 * settings the guard does not refuse today (reported in the RD-STORAGE Commit 1 review; a guard change needs approval).
 */
export const LIB_ENV_NAMES_NOT_IN_EXAMPLE: readonly string[] = [
  'CERT_FONT_REGULAR_URL',
  'CERT_FONT_BOLD_URL',
  'SES_SNS_TOPIC_ARNS',
  'R2_PUBLIC_BUCKET_ENV',
  'R2_BUCKET_ENV',
  'VERCEL_ENV',
  'R2_STAGING_TEST_BUCKET',
  'AI_AUTO_ANALYZE_ON_UPLOAD',
  'NODE_ENV',
]
