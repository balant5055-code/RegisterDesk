// Team Registration 2.0 · Phase 10 — browser QA of member CANCELLATION, REPLACEMENT, the member REFUND request and the
// TEAM ANALYTICS panel, through the REAL app in REAL Chromium against the Firebase emulators.
//
//   node node_modules/dotenv-cli/cli.js -e .env.emulator -- npx tsx scripts/qa/teamMemberLifecycleBrowserQa.ts <shotsDir>
//
// Prerequisites (local only): Auth + Firestore emulators, the app on http://localhost:3187 under .env.emulator.
// Refuses to run otherwise. The teamMembersV2 flag is switched in the EMULATOR's stored config only, and left OFF.

import { chromium, type Page } from 'playwright-core'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROJECT = process.env.GCLOUD_PROJECT ?? ''
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !PROJECT.startsWith('demo-')) {
  console.error('Refusing: emulators + demo- project only.'); process.exit(2)
}
const BASE = 'http://localhost:3187'
const SHOTS = process.argv[2] ?? join(tmpdir(), 'rd-tml-shots')
mkdirSync(SHOTS, { recursive: true })
const OWNER = 'tmlqa-owner', EMAIL = 'tmlqa-owner@qa.test', PW = 'Tmlqa-Passw0rd-1', EV = 'tmlqa-relay'

let failures = 0
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  → ${JSON.stringify(detail)?.slice(0, 600)}`}`)
  if (!ok) failures++
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
type Json = Record<string, unknown>

async function main() {
  const { adminDb, adminAuth } = await import('@/lib/firebase/admin')
  const setFlag = (on: boolean) => adminDb.doc('system/businessConfiguration').set({ featureFlags: { teamMembersV2: on } }, { merge: true })

  // ── Seed ──────────────────────────────────────────────────────────────────────
  await adminAuth.deleteUser(OWNER).catch(() => {})
  await adminAuth.createUser({ uid: OWNER, email: EMAIL, password: PW, emailVerified: true, displayName: 'Lifecycle QA Owner' })
  await adminDb.doc(`users/${OWNER}`).set({ uid: OWNER, name: 'Lifecycle QA Owner', email: EMAIL, role: 'organizer', accountStatus: 'active', workspaceOwner: true, createdAt: new Date() })
  const shape = {
    eventDetails: { seo: { urlSlug: EV }, info: { name: 'Kochi Relay 2026' } },
    registrationForm: { registrationRules: { registrationMode: 'both', teamSettings: { minTeamSize: 2, maxTeamSize: 6, teamNameRequired: true } } },
    pricing: { eventType: 'free', passes: [{ id: 'p-relay', name: 'Relay team', price: 0, unlimited: true, status: 'active' }] },
    capacityUnit: 'person',
  }
  // updatedAt/createdAt: the dashboard's event list (and so the analytics event selector) orders by them.
  await adminDb.doc(`users/${OWNER}/eventDrafts/${EV}`).set({ status: 'published', lifecycleStatus: 'published', createdAt: new Date(), updatedAt: new Date(), ...shape })
  await adminDb.doc(`events/${EV}`).set({ uid: OWNER, draftId: EV, slug: EV, lifecycleStatus: 'published', ...shape })
  await adminDb.doc(`registrationCounters/${EV}`).set({ eventSlug: EV, totalCount: 0, passCounts: {}, statsVersion: 2 })
  for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', EV).get()).docs) await adminDb.recursiveDelete(d.ref)
  for (const d of (await adminDb.collection('registrationMembers').where('eventSlug', '==', EV).get()).docs) await d.ref.delete()
  await setFlag(true)
  const { createRegistration } = await import('@/lib/firebase/firestore/registrations')
  const rid = (await createRegistration({ eventSlug: EV, passId: 'p-relay', passName: 'Relay team', passCapacity: null, eventName: 'Kochi Relay 2026', organizerUid: OWNER,
    attendee: { name: 'Asha Kumar', email: 'asha@example.in' }, approvalMode: 'auto',
    team: { name: 'Rockets', members: [{ name: 'Bala Raman' }, { name: 'Chen Li' }, { name: 'Dev Nair' }], size: 4 } })).registrationId
  const mem = async (k: number) => (await adminDb.doc(`registrationMembers/${rid}_m${k}`).get()).data() as Json
  await sleep(61_000)   // the app server caches the config for 60 s; a previous run leaves the flag OFF

  const profile = mkdtempSync(join(tmpdir(), 'rd-tmlqa-'))
  const ctx = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1360, height: 900 } })
  const page = ctx.pages()[0] ?? await ctx.newPage()
  page.setDefaultTimeout(180_000)
  const dialog = '[aria-labelledby="confirm-title"]'
  const openMember = async (p: Page, name: string) => {
    await p.goto(`${BASE}/dashboard/events/${EV}/registrations`, { waitUntil: 'domcontentloaded' })
    await p.waitForSelector('[data-testid="team-members-open"]')
    await p.click('[data-testid="team-members-open"]')
    await p.waitForSelector('[data-testid="team-members-row"]')
    await p.check('[data-testid="team-members-inactive"]')
    await p.locator(`[data-testid="team-members-row"]:has-text("${name}")`).first().click()
    await p.waitForSelector('[data-testid="team-member-detail"]')
  }
  try {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => { const el = document.querySelector('#login-email'); return !!el && Object.keys(el).some(k => k.startsWith('__react')) }, null, { timeout: 180_000 })
    await page.fill('#login-email', EMAIL); await page.fill('#login-password', PW)
    await Promise.all([page.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 180_000 }), page.click('form button[type=submit]')])

    // 1 · The leader cannot be cancelled on their own.
    await openMember(page, 'Asha Kumar')
    check('LEADER · no Cancel action; the reason is explained', await page.isVisible('[data-testid="member-leader-note"]') && !(await page.isVisible('[data-testid="member-cancel"]')))

    // 2 · Cancel a member: the reason prompt; "Keep member" changes nothing; then cancelled with a reason.
    await openMember(page, 'Chen Li')
    await page.click('[data-testid="member-cancel"]')
    await page.waitForSelector(dialog)
    const d = await page.locator(dialog).innerText()
    check('CANCEL · prompt says the ticket stops, payment unchanged, no refund', d.includes('Cancel Chen Li?') && d.includes('no refund is made'), d)
    await page.screenshot({ path: join(SHOTS, '1-cancel-prompt.png') })
    await page.locator(`${dialog} button:has-text("Keep member")`).click()
    await page.waitForSelector(dialog, { state: 'detached' })
    check('KEEP · nothing changed', (await mem(3)).status === 'active' && await page.isVisible('[data-testid="team-members-drawer"]'))
    await page.click('[data-testid="member-cancel"]')
    await page.waitForSelector(dialog)
    await page.locator(`${dialog} textarea, ${dialog} input`).first().fill('Injured in training')
    await page.locator(`${dialog} button:has-text("Cancel member")`).click()
    await page.waitForSelector('[data-testid="member-replace-open"]')
    const detail = await page.locator('[data-testid="team-member-detail"]').innerText()
    check('CANCELLED · chip, reason and the next actions shown; database agrees',
      detail.includes('Cancelled') && detail.includes('Injured in training') && (await mem(3)).status === 'cancelled', detail.slice(0, 500))
    await page.screenshot({ path: join(SHOTS, '2-cancelled.png') })

    // 3 · A refund for a FREE booking's place is refused with the reason (nothing is requested).
    await page.click('[data-testid="member-refund"]')
    await page.waitForSelector('[data-testid="member-action-error"]')
    check('REFUND · refused on a free booking, with the reason', (await page.innerText('[data-testid="member-action-error"]')).includes('no captured payment'))

    // 4 · Replace: a new person, new code; the cancelled code stays invalid.
    await page.click('[data-testid="member-replace-open"]')
    await page.fill('[aria-label="Replacement name"]', 'Farah Sub')
    await page.fill('[aria-label="Replacement email (optional)"]', 'farah@example.in')
    await page.fill('[aria-label="Reason"]', 'Teammate swap')
    await page.screenshot({ path: join(SHOTS, '3-replace-form.png') })
    await page.click('[data-testid="member-replace-submit"]')
    await page.waitForSelector(dialog)
    await page.locator(`${dialog} button:has-text("Replace member")`).click()
    await page.waitForFunction(() => document.querySelector('#team-members-title')?.textContent?.includes('Farah Sub'))
    const m5 = await mem(5)
    const m3 = await mem(3)
    check('REPLACED · the new member is shown, active, with a new code; the old one is "replaced"',
      m5?.status === 'active' && m5.name === 'Farah Sub' && m5.ticketCode !== m3.ticketCode && m3.status === 'replaced' && m3.replacedBy === `${rid}_m5`)
    await page.screenshot({ path: join(SHOTS, '4-replacement.png') })

    // 5 · Repeated clicks: one cancellation only.
    await openMember(page, 'Dev Nair')
    await page.click('[data-testid="member-cancel"]')
    await page.waitForSelector(dialog)
    await page.locator(`${dialog} textarea, ${dialog} input`).first().fill('Could not travel')
    await page.locator(`${dialog} button:has-text("Cancel member")`).dblclick().catch(() => {})
    await page.waitForSelector('[data-testid="member-replace-open"]')
    const audit = (await adminDb.collection(`registrations/${rid}/auditLog`).where('action', '==', 'member_cancelled').get()).size
    check('REPEATED CLICKS · cancelled once (two cancellations in total, one per member)', audit === 2, audit)

    // 6 · Mobile width.
    await page.setViewportSize({ width: 390, height: 844 })
    await openMember(page, 'Dev Nair')
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    check('MOBILE · member detail and actions fit, no horizontal scroll', !overflow && await page.isVisible('[data-testid="member-actions"]'))
    await page.screenshot({ path: join(SHOTS, '5-mobile-actions.png') })
    await page.setViewportSize({ width: 1360, height: 900 })

    // 7 · Analytics: the team panel on Registrations, people and bookings apart.
    const overview = page.waitForResponse(r => r.url().includes('/api/organizer/analytics/overview/'), { timeout: 180_000 })
      .then(async r => ({ url: r.url(), status: r.status(), teams: !!((await r.json().catch(() => ({}))) as { analytics?: { teams?: unknown } }).analytics?.teams }))
      .catch(e => ({ error: String(e) }))
    await page.goto(`${BASE}/dashboard/analytics/registrations?eventId=${EV}`, { waitUntil: 'domcontentloaded' })
    console.log('overview response:', JSON.stringify(await overview))
    await page.waitForSelector('[data-testid="analytics-teams"]', { timeout: 60_000 })
      .catch(async e => { await page.screenshot({ path: join(SHOTS, '6-analytics-FAIL.png'), fullPage: true }); throw e })
    const t = (await page.innerText('[data-testid="analytics-teams"]')).replace(/\s+/g, ' ')
    check('ANALYTICS · 1 team booking; 3 active, 2 cancelled, 1 replaced; nobody checked in yet',
      // innerText follows the CSS uppercase on the labels, so the labels are matched case-insensitively.
      /Team bookings 1\b/i.test(t) && /Active members 3\b/i.test(t) && /Cancelled 2\b/i.test(t) && t.includes('1 replaced') && /Checked in 0\b/i.test(t) && /Not yet checked in 3\b/i.test(t)
        && /5 recorded in total/.test(t) && /Relay team 3 0/.test(t), t)
    check('ANALYTICS · no member contact detail appears', !t.includes('@') && !t.includes('Farah'))
    await page.locator('[data-testid="analytics-teams"]').screenshot({ path: join(SHOTS, '6-analytics.png') })

    // 8 · Flag OFF: no team panel, no member actions.
    await setFlag(false)
    await sleep(61_000)
    await page.goto(`${BASE}/dashboard/analytics/registrations?eventId=${EV}`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('text=Registration trend', { timeout: 180_000 })
    await sleep(1500)
    check('FLAG OFF · no team analytics panel', await page.locator('[data-testid="analytics-teams"]').count() === 0)
    const off = await page.evaluate(async ({ ev, id }) => (await fetch(`/api/organizer/events/${ev}/team-members/${id}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'test flag off' }) })).status, { ev: EV, id: `${rid}_m2` })
    check('FLAG OFF · member cancellation refused by the server', off >= 401, off)
  } finally {
    await setFlag(false)
    await ctx.close()
  }
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch(err => { console.error(err); process.exit(1) })
