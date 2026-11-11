// PL-A9B · P1-2 — the emulator-profile ISOLATION rules. PURE: no imports, no I/O, never returns a value — only the NAME
// of a variable and why it is unsafe. Used twice:
//   • scripts/emulator/assertIsolation.mjs — before `emu:dev` / `emu:build` / `emu:serve` start, on the env resolved
//     exactly as Next.js resolves it (.env.emulator via dotenv-cli, then .env.local for every key still unset);
//   • instrumentation.ts — inside the ACTUAL server process at startup, whenever NEXT_PUBLIC_FIREBASE_EMULATOR=true:
//     a violation stops the server (fail closed), however it was launched.
//
// Why: `.env.local` holds PRODUCTION credentials (a live Razorpay key, Cashfree, Upstash, Vercel, the real Super Admin
// uids) and Next.js loads it for every key `.env.emulator` leaves unset; an EMPTY AWS key makes the AWS SDK fall back to
// the machine's credential chain (~/.aws). Any of these turns "fully emulated" localhost into production traffic.

export interface IsolationProblem { name: string; reason: string }

type Env = Record<string, string | undefined>

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[?::1\]?)(:\d+)?$/i
/** The marker every emulator-profile AWS access key id must carry — a real key never does. */
export const EMULATOR_AWS_KEY_PREFIX = 'AKIAEMULATOR'

const blank = (v: string | undefined) => v === undefined || v.trim() === ''

export function emulatorIsolationProblems(env: Env, opts: { productionAdminUids?: readonly string[] } = {}): IsolationProblem[] {
  const out: IsolationProblem[] = []
  const bad = (name: string, reason: string) => out.push({ name, reason })

  // ── Firebase: the emulators only ──
  if (env.NEXT_PUBLIC_FIREBASE_EMULATOR !== 'true') bad('NEXT_PUBLIC_FIREBASE_EMULATOR', 'must be "true" in the emulator profile')
  for (const k of ['GCLOUD_PROJECT', 'NEXT_PUBLIC_FIREBASE_PROJECT_ID']) {
    if (!/^demo-/.test(env[k] ?? '')) bad(k, 'must be a demo- project (Firebase tooling never routes a demo- project to a real backend)')
  }
  for (const k of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST']) {
    if (!LOOPBACK_HOST.test(env[k] ?? '')) bad(k, 'must point at a loopback emulator host')
  }

  // ── payments ──
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && /rzp_live_/i.test(v)) bad(k, 'holds a LIVE Razorpay value')
  }
  if (!blank(env.RAZORPAY_KEY_ID) && !/^rzp_test_/.test(env.RAZORPAY_KEY_ID ?? '')) bad('RAZORPAY_KEY_ID', 'must be empty or a rzp_test_ placeholder')
  for (const k of ['CASHFREE_CLIENT_ID', 'CASHFREE_CLIENT_SECRET']) if (!blank(env[k])) bad(k, 'must be empty')
  if ((env.CASHFREE_ENV ?? '').toLowerCase() === 'production') bad('CASHFREE_ENV', 'must not be production')

  // ── other external services ──
  for (const k of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'VERCEL_OIDC_TOKEN', 'RESEND_API_KEY', 'SES_FROM_EMAIL',
    'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'SENTRY_DSN', 'NEXT_PUBLIC_SENTRY_DSN', 'SENTRY_AUTH_TOKEN']) {
    if (!blank(env[k])) bad(k, 'must be empty (no real dispatch / storage / telemetry from the emulator profile)')
  }
  for (const k of Object.keys(env)) {
    if (/^(META_|WHATSAPP_|WABA_)/.test(k) && !blank(env[k]) && k !== 'META_WEBHOOK_VERIFY_TOKEN') bad(k, 'must be empty (no WhatsApp / Meta dispatch)')
  }

  // ── AWS: STATIC placeholder credentials, so the SDK never walks its credential chain ──
  if (!(env.AWS_ACCESS_KEY_ID ?? '').startsWith(EMULATOR_AWS_KEY_PREFIX)) {
    bad('AWS_ACCESS_KEY_ID', `must be a ${EMULATOR_AWS_KEY_PREFIX}… placeholder — empty falls back to the machine's AWS credential chain`)
  }
  if (blank(env.AWS_SECRET_ACCESS_KEY)) bad('AWS_SECRET_ACCESS_KEY', 'must be a non-empty placeholder (static credentials disable the credential chain)')
  if (!blank(env.AWS_SESSION_TOKEN)) bad('AWS_SESSION_TOKEN', 'must be empty')
  for (const k of ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE']) if (blank(env[k])) bad(k, 'must point at a file that does not exist (no ~/.aws profile can be read)')
  if (env.AWS_EC2_METADATA_DISABLED !== 'true') bad('AWS_EC2_METADATA_DISABLED', 'must be "true"')

  // ── authorization: never the production Super Admins ──
  if (blank(env.ADMIN_UIDS)) bad('ADMIN_UIDS', 'must be set explicitly in .env.emulator (otherwise .env.local\'s production admins apply)')
  const prod = new Set((opts.productionAdminUids ?? []).map(s => s.trim()).filter(Boolean))
  if (prod.size && (env.ADMIN_UIDS ?? '').split(',').map(s => s.trim()).some(u => prod.has(u))) bad('ADMIN_UIDS', 'contains a production Super Admin uid')

  return out
}

/** Throws (names only, never values) when the emulator profile is not isolated. */
export function assertEmulatorIsolation(env: Env, opts: { productionAdminUids?: readonly string[] } = {}): void {
  const p = emulatorIsolationProblems(env, opts)
  if (p.length) throw new Error(`Emulator profile is NOT isolated from production — refusing to start:\n${p.map(x => `  • ${x.name}: ${x.reason}`).join('\n')}`)
}
