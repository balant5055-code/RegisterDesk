// PL-A9B — browser-audit remediation: pure rules, provider behaviour and source contracts.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: () => ({}) }) }, adminAuth: {} }))
vi.mock('@/lib/firebase/firestore/emailSuppressionList', () => ({ isSuppressed: async () => false }))

import { collectFormErrors, visibleFieldIds } from '@/lib/registrations/validateFormResponses'
import { emulatorIsolationProblems, EMULATOR_AWS_KEY_PREFIX } from '@/lib/emulatorIsolation'
import { sesFailureDefinitelyUnsent, SESProvider } from '@/lib/email/ses'

const ROOT = process.cwd()
const src = (p: string) => readFileSync(join(ROOT, p), 'utf8')

// ── P1-1 · conditional fields ─────────────────────────────────────────────────────────────────────
type F = Record<string, unknown>
const field = (id: string, o: F = {}) => ({ id, label: id, type: 'text', required: false, visible: true, placeholder: '', helperText: '', options: [], validation: {}, section: 's', conditionalLogic: null, passVisibility: 'all', ...o })
const rule = (o: F) => ({ id: String(Math.random()), operator: 'equals', enabled: true, ...o })
const sections = (fields: F[]) => [{ id: 's', title: 'S', description: '', order: 0, fields }] as never
const errs = (fs: F[], rules: F[], values: Record<string, string>) => collectFormErrors(sections(fs), rules as never, 'p', values).map(e => e.fieldId)

describe('P1-1 · conditional show / hide / require / optional (the shared rule the client now renders by)', () => {
  const diet = field('diet', { type: 'dropdown', required: true, options: ['None', 'Other'] })
  const other = field('other', { visible: false })
  const showReq = [rule({ sourceFieldId: 'diet', value: 'Other', action: 'show', targetFieldId: 'other' }), rule({ sourceFieldId: 'diet', value: 'Other', action: 'require', targetFieldId: 'other' })]
  it('a field hidden by default is NOT visible / validated until its show rule matches', () => {
    expect([...visibleFieldIds(sections([diet, other]), showReq as never, 'p', { diet: 'None' })]).toEqual(['diet'])
    expect(errs([diet, other], showReq, { diet: 'None' })).toEqual([])
  })
  it('show + require: once "Other" is chosen the field is visible AND required', () => {
    expect([...visibleFieldIds(sections([diet, other]), showReq as never, 'p', { diet: 'Other' })]).toEqual(['diet', 'other'])
    expect(errs([diet, other], showReq, { diet: 'Other' })).toEqual(['other'])
    expect(errs([diet, other], showReq, { diet: 'Other', other: 'Jain' })).toEqual([])
  })
  it('hide: a required field hidden by its rule is never validated', () => {
    const name = field('nick', { required: true })
    const r = [rule({ sourceFieldId: 'diet', value: 'None', action: 'hide', targetFieldId: 'nick' })]
    expect(errs([diet, name], r, { diet: 'None' })).toEqual([])
    expect(errs([diet, name], r, { diet: 'Other' })).toEqual(['nick'])
  })
  it('make_optional: a required field stops being required when its rule matches', () => {
    const g = field('gst', { required: true })
    const r = [rule({ sourceFieldId: 'diet', value: 'None', action: 'make_optional', targetFieldId: 'gst' })]
    expect(errs([diet, g], r, { diet: 'None' })).toEqual([])
    expect(errs([diet, g], r, { diet: 'Other' })).toEqual(['gst'])
  })
  it('a field hidden by the organizer with NO show rule stays out entirely', () => {
    const hidden = field('internal', { visible: false, required: true })
    expect(errs([diet, hidden], [], { diet: 'None' })).toEqual([])
  })
  it('the client keeps show-rule targets in the rendered set and renders by computed state', () => {
    const rc = src('app/events/[slug]/register/RegisterClient.tsx')
    expect(rc).toMatch(/const showTargets = useMemo\(\s*\(\) => new Set\(conditionalRules\.filter\(r => r\.enabled && r\.action === 'show'\)\.map\(r => r\.targetFieldId\)\)/)
    expect(rc).toContain('(f.visible !== false || showTargets.has(f.id)) && passShowsField(f, selectedPassId)')
    expect(rc).toMatch(/const visibleFields = section\.fields\.filter\(f => \{\s*const s = fieldStates\.get\(f\.id\)\s*return s\?\.visible !== false/)
  })
})

// ── P1-2 · emulator isolation ─────────────────────────────────────────────────────────────────────
const SAFE: Record<string, string> = {
  NEXT_PUBLIC_FIREBASE_EMULATOR: 'true', GCLOUD_PROJECT: 'demo-x', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-x',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099', FIREBASE_STORAGE_EMULATOR_HOST: 'localhost:9199',
  RAZORPAY_KEY_ID: 'rzp_test_x', AWS_ACCESS_KEY_ID: `${EMULATOR_AWS_KEY_PREFIX}ONLY0000`, AWS_SECRET_ACCESS_KEY: 'x',
  AWS_CONFIG_FILE: '.none/c', AWS_SHARED_CREDENTIALS_FILE: '.none/k', AWS_EC2_METADATA_DISABLED: 'true', ADMIN_UIDS: 'emu-admin',
}
const names = (env: Record<string, string>, o = {}) => emulatorIsolationProblems(env, o).map(p => p.name)
describe('P1-2 · emulator isolation rules', () => {
  it('a fully isolated profile passes', () => expect(names(SAFE)).toEqual([]))
  it.each([
    ['live Razorpay key anywhere', { RAZORPAY_KEY_SECRET: 'rzp_live_abc' }, 'RAZORPAY_KEY_SECRET'],
    ['non-test Razorpay key id', { RAZORPAY_KEY_ID: 'rzp_live_x' }, 'RAZORPAY_KEY_ID'],
    ['Cashfree credential', { CASHFREE_CLIENT_ID: 'cf' }, 'CASHFREE_CLIENT_ID'],
    ['Cashfree production', { CASHFREE_ENV: 'production' }, 'CASHFREE_ENV'],
    ['Upstash token', { UPSTASH_REDIS_REST_TOKEN: 't' }, 'UPSTASH_REDIS_REST_TOKEN'],
    ['Vercel token', { VERCEL_OIDC_TOKEN: 't' }, 'VERCEL_OIDC_TOKEN'],
    ['SES sender (email on)', { SES_FROM_EMAIL: 'a@b.c' }, 'SES_FROM_EMAIL'],
    ['Resend key', { RESEND_API_KEY: 're_x' }, 'RESEND_API_KEY'],
    ['Meta token', { META_ACCESS_TOKEN: 'EAA' }, 'META_ACCESS_TOKEN'],
    ['Sentry DSN', { SENTRY_DSN: 'https://x@o0.ingest.sentry.io/1' }, 'SENTRY_DSN'],
    ['EMPTY AWS key (credential-chain fallback)', { AWS_ACCESS_KEY_ID: '' }, 'AWS_ACCESS_KEY_ID'],
    ['a REAL-looking AWS key', { AWS_ACCESS_KEY_ID: 'AKIAREALKEY000000000' }, 'AWS_ACCESS_KEY_ID'],
    ['AWS session token', { AWS_SESSION_TOKEN: 'x' }, 'AWS_SESSION_TOKEN'],
    ['no AWS config isolation', { AWS_CONFIG_FILE: '' }, 'AWS_CONFIG_FILE'],
    ['metadata not disabled', { AWS_EC2_METADATA_DISABLED: '' }, 'AWS_EC2_METADATA_DISABLED'],
    ['a production Firestore host', { FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' }, 'FIRESTORE_EMULATOR_HOST'],
    ['a non-demo project', { GCLOUD_PROJECT: 'registerdesk-prod' }, 'GCLOUD_PROJECT'],
    ['emulator flag off', { NEXT_PUBLIC_FIREBASE_EMULATOR: 'false' }, 'NEXT_PUBLIC_FIREBASE_EMULATOR'],
    ['admins left to .env.local', { ADMIN_UIDS: '' }, 'ADMIN_UIDS'],
  ])('%s → refused', (_n, o, name) => expect(names({ ...SAFE, ...o })).toContain(name))
  it('a production Super Admin uid is refused (compared, never printed)', () => {
    expect(names({ ...SAFE, ADMIN_UIDS: 'emu-admin,PROD123' }, { productionAdminUids: ['PROD123'] })).toContain('ADMIN_UIDS')
    const p = emulatorIsolationProblems({ ...SAFE, RAZORPAY_KEY_SECRET: 'rzp_live_SECRETVALUE' })
    expect(JSON.stringify(p)).not.toContain('SECRETVALUE')
  })
  it('END TO END: the real pre-start check passes on the repository profile, resolved exactly as Next resolves it', () => {
    const out = execFileSync(process.execPath, [join(ROOT, 'node_modules/dotenv-cli/cli.js'), '-e', '.env.emulator', '--', process.execPath,
      '--experimental-strip-types', '--disable-warning=ExperimentalWarning', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', 'scripts/emulator/assertIsolation.mjs', '--dev'],
      { cwd: ROOT, env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' }, encoding: 'utf8' })
    expect(out).toContain('Emulator isolation verified')
    expect(existsSync(join(ROOT, '.emulator-no-aws'))).toBe(false)
  }, 60_000)
  it('it is wired in front of every server-starting emulator script, and enforced in-process', () => {
    const pkg = JSON.parse(src('package.json')).scripts as Record<string, string>
    expect(pkg['emu:dev']).toMatch(/assertIsolation\.mjs --dev && dotenv -e \.env\.emulator -- next dev/)
    expect(pkg['emu:build']).toMatch(/^npm run emu:assert && /)
    expect(pkg['emu:serve']).toMatch(/^npm run emu:assert && /)
    expect(src('instrumentation.ts')).toMatch(/if \(process\.env\.NEXT_PUBLIC_FIREBASE_EMULATOR === 'true'\) \{\s*const \{ assertEmulatorIsolation \} = await import\('\.\/lib\/emulatorIsolation'\)\s*assertEmulatorIsolation\(process\.env\)/)
  })
})

// ── P2-1 · SES network-failure classification ─────────────────────────────────────────────────────
const netErr = (o: Record<string, unknown>) => Object.assign(new Error(String(o.message ?? 'x')), o)
describe('P2-1 · a provably-unsent network failure is DEFINITE; everything uncertain stays ambiguous', () => {
  it.each([
    ['ECONNREFUSED at connect (observed shape)', { code: 'ECONNREFUSED', syscall: 'connect', errno: -4078 }, true],
    ['ENOTFOUND at DNS', { code: 'ENOTFOUND', syscall: 'getaddrinfo' }, true],
    ['EAI_AGAIN at DNS', { code: 'EAI_AGAIN', syscall: 'getaddrinfo' }, true],
    ['ENETUNREACH at connect', { code: 'ENETUNREACH', syscall: 'connect' }, true],
    ['EHOSTUNREACH at connect', { code: 'EHOSTUNREACH', syscall: 'connect' }, true],
    ['ECONNRESET mid-request (observed: name TimeoutError)', { name: 'TimeoutError', code: 'ECONNRESET', message: 'socket hang up' }, false],
    ['EPIPE while writing', { code: 'EPIPE', syscall: 'write' }, false],
    ['ETIMEDOUT (read)', { code: 'ETIMEDOUT', syscall: 'read' }, false],
    ['AbortError (our timeout)', { name: 'AbortError' }, false],
    ['TimeoutError', { name: 'TimeoutError' }, false],
    ['ECONNREFUSED WITHOUT the failing stage (cannot prove)', { code: 'ECONNREFUSED' }, false],
    ['ECONNREFUSED on a non-connect stage', { code: 'ECONNREFUSED', syscall: 'write' }, false],
    ['SES answered 5xx', { name: 'InternalFailure', $metadata: { httpStatusCode: 503 } }, false],
    ['SES answered 4xx', { name: 'MessageRejected', $metadata: { httpStatusCode: 400 } }, false],
  ])('%s → unsent=%s', (_n, o, want) => expect(sesFailureDefinitelyUnsent(netErr(o))).toBe(want))
  it('walks the cause chain', () => {
    expect(sesFailureDefinitelyUnsent(netErr({ name: 'Wrapper', cause: netErr({ code: 'ENOTFOUND', syscall: 'getaddrinfo' }) }))).toBe(true)
    expect(sesFailureDefinitelyUnsent(null)).toBe(false)
  })

  const provider = (err: unknown) => new SESProvider({ send: async () => { throw err } } as never, 'noreply@registerdesk.test', 'RD')
  const send = (p: SESProvider) => (p as unknown as { send: (to: string, s: string, h: string) => Promise<Record<string, unknown>> }).send('attendee.secret@example.test', 'Subject', '<p>x</p>')
  it('provider: a refused connection is a DEFINITE failure (no deliveryUnknown) — the outbox retries it', async () => {
    const r = await send(provider(netErr({ code: 'ECONNREFUSED', syscall: 'connect', message: 'connect ECONNREFUSED' })))
    expect(r).toMatchObject({ success: false, error: 'Email service unreachable (not sent)' })
    expect(r.deliveryUnknown).toBeUndefined()
  })
  it('provider: a reset / timeout keeps deliveryUnknown (never blindly re-sent)', async () => {
    expect(await send(provider(netErr({ name: 'TimeoutError', code: 'ECONNRESET', message: 'socket hang up' })))).toMatchObject({ success: false, deliveryUnknown: true })
    expect(await send(provider(netErr({ name: 'AbortError' })))).toMatchObject({ success: false, deliveryUnknown: true })
  })
  it('provider: a 4xx stays definite, a 5xx stays ambiguous (unchanged)', async () => {
    expect((await send(provider(netErr({ name: 'MessageRejected', $metadata: { httpStatusCode: 400 } })))).deliveryUnknown).toBeUndefined()
    expect(await send(provider(netErr({ name: 'InternalFailure', $metadata: { httpStatusCode: 503 } })))).toMatchObject({ deliveryUnknown: true })
  })
  it('P3-3 · the failure log never carries the recipient address', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await send(provider(netErr({ code: 'ECONNREFUSED', syscall: 'connect' })))
    const logged = JSON.stringify(spy.mock.calls)
    spy.mockRestore()
    expect(logged).not.toContain('attendee.secret@example.test')
    expect(logged).toContain('networkCode')
  })
})

// ── P2-2 / P2-3 / P3 · source contracts ───────────────────────────────────────────────────────────
describe('P2-2 · resend + drawer delivery state', () => {
  it('the resend service claims transactionally, releases on a definite failure, keeps on ambiguity', () => {
    const s = src('lib/registrations/resendTicketEmail.ts')
    expect(s).toMatch(/export const RESEND_WINDOW_MS = 2 \* 60_000/)
    expect(s).toMatch(/const claimed = await adminDb\.runTransaction\(async tx => \{[\s\S]{0,600}tx\.update\(regRef, \{ ticketResendClaimedAt: Timestamp\.now\(\) \}\)/)
    // EMAIL-REL-1 — eligibility is re-checked on the registration read INSIDE the claim transaction
    expect(s).toMatch(/const fresh = await tx\.get\(regRef\)\s*\n\s*const now = confirmationSkipReason\(/)
    expect(s).toMatch(/if \(claimed === 'too_soon'\) return \{ ok: false, error: RESEND_TOO_SOON, status: 429 \}/)
    expect(s).toMatch(/if \(emailStatus === 'failed' && !ambiguous\) await regRef\.update\(\{ ticketResendClaimedAt: FieldValue\.delete\(\) \}\)/)
  })
  it('the organizer route exposes status only, behind the same authorization + ownership', () => {
    const r = src('app/api/organizer/registrations/[registrationId]/resend-email/route.ts')
    expect(r).toMatch(/export async function GET[\s\S]{0,400}authorizeWorkspace\(req, 'registrations'\)[\s\S]{0,300}loadOwnedRegistration\(registrationId, authz\.workspaceUid\)/)
    expect(r).not.toContain('boxSnap.data()')                      // only the status field is read from the outbox
    expect(r).toMatch(/const raw = boxSnap\.exists \? boxSnap\.get\('status'\) : null/)
  })
  it('the drawer shows the delivery state, explains unconfirmed / failed, and guards the resend', () => {
    const c = src('app/(dashboard)/dashboard/events/[eventId]/registrations/RegistrationsClient.tsx')
    expect(c).toContain('data-testid="ticket-email-delivery-note"')
    expect(c).toContain('Delivery of the ticket email could not be confirmed')
    expect(c).toMatch(/disabled=\{emailSending \|\| !token \|\| delivery\?\.resendCoolingDown === true\}/)
  })
})
describe('P2-3 · P3 fixes', () => {
  it('top bar: feature label from lg, chevron from sm, tighter selector', () => {
    const h = src('components/dashboard/DashboardHeader.tsx')
    expect(h).toContain('<span className="hidden lg:inline">Request a feature</span>')
    expect(h).toMatch(/'hidden size-3 text-muted-foreground transition-transform duration-150 sm:block'/)
    expect(src('components/dashboard/EventSelector.tsx')).toContain("'w-[min(15rem,calc(100vw-16.25rem))] sm:w-64'")
  })
  it('free events: no payment wording', () => {
    expect(src('app/events/[slug]/register/RegistrationUI.tsx')).toContain("isPaid ? 'A few details, one secure payment, and your ticket is on its way.' : 'A few details, and your ticket is on its way.'")
    const p = src('app/events/[slug]/register/CheckoutPanels.tsx')
    expect(p).toContain("description={paymentRequired ? 'Required before payment.' : 'Required before you register.'}")
    expect(p).toContain("title={paymentRequired ? 'Payment Summary' : 'Registration Summary'}")
    expect(src('app/events/[slug]/register/RegisterClient.tsx')).toContain('paymentRequired={!isFreeCheckout}')
  })
  it('void tickets: no "present this QR", no Share', () => {
    // M2-10 — withheld for every ticket that is not usable (a superset of the voided ones: notUsable = !access.usable)
    const page = src('app/tickets/[registrationId]/page.tsx')
    expect(page).toMatch(/const notUsable\s+= !access\.usable/)
    expect(page).toContain("{notUsable ? 'This ticket is not valid for entry' : 'Present this QR code or ticket code at the entry gate'}")
    expect(page).toContain('cancelled={notUsable}')
    expect(src('app/tickets/[registrationId]/TicketActions.tsx')).toMatch(/\{!cancelled && \(\s*<button type="button" onClick=\{\(\) => void share\(\)\}/)
  })
  it('finance overview exact; console negatives via the shared formatter; mobile overflow fixes', () => {
    const w = src('components/dashboard/finance/RevenueWalletSummary.tsx')
    expect(w).not.toContain('formatCompactINR(')
    expect(w.match(/formatExactINR\(/g)?.length).toBe(5)
    const fc = src('app/(admin)/admin/finance/PageClient.tsx')
    expect(fc).not.toMatch(/`₹\$\{\(n \/ 100\)\.toLocaleString/)
    expect(src('app/(admin)/admin/analytics/PageClient.tsx')).toContain('<div className="min-w-0 rounded-xl border border-border bg-card">')
    expect(src('app/events/[slug]/register/RegistrationUI.tsx')).toContain('<span className="hidden sm:inline"> to Event</span>')
  })
})
