// Team Registration 2.0 · Phase 9 — browser QA of the capacity-counting setting (event Settings, with the
// booking-based warning) and the team price summary on the public registration page, through the REAL app in REAL
// Chromium against the Firebase emulators.
//
//   node node_modules/dotenv-cli/cli.js -e .env.emulator -- npx tsx scripts/qa/teamCapacityPricingBrowserQa.ts <shotsDir>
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
const SHOTS = process.argv[2] ?? join(tmpdir(), 'rd-tcp-shots')
mkdirSync(SHOTS, { recursive: true })
const OWNER = 'tcpqa-owner', EMAIL = 'tcpqa-owner@qa.test', PW = 'Tcpqa-Passw0rd-1', EV = 'tcpqa-marathon'
const WARNING_TITLE = "You're changing how event capacity is calculated"
const WARNING_BODY = "Booking-based capacity counts each registration as one unit, regardless of the number of team members. For example, a team of five will consume only one capacity unit instead of five. This may allow more participants than the event's stated capacity. Are you sure you want to continue?"

let failures = 0
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  → ${JSON.stringify(detail)?.slice(0, 600)}`}`)
  if (!ok) failures++
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function main() {
  const { adminDb, adminAuth } = await import('@/lib/firebase/admin')
  const setFlag = (on: boolean) => adminDb.doc('system/businessConfiguration').set({ featureFlags: { teamMembersV2: on, coupons: true } }, { merge: true })
  const liveUnit = async () => (await adminDb.doc(`events/${EV}`).get()).data()?.capacityUnit

  // ── Seed ──────────────────────────────────────────────────────────────────────
  await adminAuth.deleteUser(OWNER).catch(() => {})
  await adminAuth.createUser({ uid: OWNER, email: EMAIL, password: PW, emailVerified: true, displayName: 'Capacity QA Owner' })
  await adminDb.doc(`users/${OWNER}`).set({ uid: OWNER, name: 'Capacity QA Owner', email: EMAIL, role: 'organizer', accountStatus: 'active', workspaceOwner: true, createdAt: new Date() })
  const shape = {
    eventType: 'sports', visibility: 'public',
    eventDetails: { seo: { urlSlug: EV }, info: { name: 'Kochi City Marathon' }, schedule: { startDate: '2027-02-14', startTime: '06:00', endDate: '2027-02-14', endTime: '11:00', timezone: 'Asia/Kolkata' } },
    registrationForm: { sections: [], registrationRules: { registrationMode: 'both', teamSettings: { minTeamSize: 2, maxTeamSize: 6, teamNameRequired: true } } },
    pricing: { eventType: 'paid', passes: [{ id: 'p-10k', name: '10K Marathon Pass', price: 500, quantity: 100, unlimited: false, status: 'active' }] },
    capacityUnit: 'person',
  }
  await adminDb.doc(`users/${OWNER}/eventDrafts/${EV}`).set({ status: 'published', lifecycleStatus: 'published', ...shape })
  await adminDb.doc(`events/${EV}`).set({ uid: OWNER, draftId: EV, slug: EV, lifecycleStatus: 'published', totalCapacity: null, ...shape })
  await adminDb.doc(`registrationCounters/${EV}`).set({ eventSlug: EV, totalCount: 0, passCounts: {}, statsVersion: 2 })
  for (const d of (await adminDb.collection(`events/${EV}/coupons`).get()).docs) await d.ref.delete()
  await adminDb.doc(`events/${EV}/coupons/FIX250`).set({ code: 'FIX250', type: 'fixed', value: 25000, active: true, applicablePassIds: [], currentUses: 0, maxUses: null, validFrom: null, validUntil: null, description: '₹250 off' })
  await setFlag(true)
  await sleep(61_000)   // the app server caches the config for 60 s; a previous run leaves the flag OFF

  const profile = mkdtempSync(join(tmpdir(), 'rd-tcpqa-'))
  const ctx = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1360, height: 900 } })
  const page = ctx.pages()[0] ?? await ctx.newPage()
  page.setDefaultTimeout(180_000)
  const dialog = '[aria-labelledby="confirm-title"]'
  const openSettings = async (p: Page) => {
    await p.goto(`${BASE}/dashboard/events/${EV}?tab=settings`, { waitUntil: 'domcontentloaded' })
    await p.waitForSelector('[data-testid="settings-capacity-counting"]')
  }
  const checked = (p: Page, unit: string) => p.getAttribute(`[data-testid="capacity-unit-${unit}"]`, 'aria-checked')
  // The entry-kind radios are visually hidden inputs; choose one only once React has hydrated the page.
  const entryKind = async (p: Page, option: 'A team' | 'Just me') => {
    const sel = `input[name="rd-entry-kind"][value="${option}"]`
    await p.waitForFunction(s => { const el = document.querySelector(s); return !!el && Object.keys(el).some(k => k.startsWith('__react')) }, sel, { timeout: 180_000 })
    await p.check(sel, { force: true })
  }
  try {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => { const el = document.querySelector('#login-email'); return !!el && Object.keys(el).some(k => k.startsWith('__react')) }, null, { timeout: 180_000 })
    await page.fill('#login-email', EMAIL); await page.fill('#login-password', PW)
    await Promise.all([page.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 180_000 }), page.click('form button[type=submit]')])

    // 1 · Settings shows the method in force with plain-language choices (no internal names).
    await openSettings(page)
    const section = await page.locator('[data-testid="settings-capacity-counting"]').innerText()
    check('SETTINGS · People-based selected; both options explained; no internal field names',
      await checked(page, 'person') === 'true' && section.includes('A team of five uses five places') && section.includes('A team of five uses one place') && !/capacityUnit|registration'|person'/.test(section), section)
    await page.locator('[data-testid="settings-capacity-counting"]').screenshot({ path: join(SHOTS, '1-settings-people.png') })

    // 2 · Switching to booking-based warns with the exact wording; Cancel keeps people-based and saves nothing.
    await page.click('[data-testid="capacity-unit-registration"]')
    await page.waitForSelector(dialog)
    const d = await page.locator(dialog).innerText()
    check('WARNING · exact title, body and actions', d.includes(WARNING_TITLE) && d.includes(WARNING_BODY) && d.includes('Switch to booking-based') && d.includes('Cancel'), d)
    await page.screenshot({ path: join(SHOTS, '2-warning.png') })
    await page.locator(`${dialog} button:has-text("Cancel")`).click()
    await page.waitForSelector(dialog, { state: 'detached' })
    check('CANCEL · still people-based in the UI and the database', await checked(page, 'person') === 'true' && await liveUnit() === 'person')

    // 3 · Escape also cancels; repeated clicks open one dialog only.
    await page.click('[data-testid="capacity-unit-registration"]')
    await page.waitForSelector(dialog)
    await page.click('[data-testid="capacity-unit-registration"]', { force: true }).catch(() => {})
    check('REPEATED CLICKS · one dialog', await page.locator(dialog).count() === 1)
    await page.keyboard.press('Escape')
    await page.waitForSelector(dialog, { state: 'detached' })
    check('ESCAPE · nothing saved', await liveUnit() === 'person')

    // 4 · Confirm → saved through the edit route (draft and live together).
    await page.click('[data-testid="capacity-unit-registration"]')
    await page.waitForSelector(dialog)
    await page.locator(`${dialog} button:has-text("Switch to booking-based")`).click()
    await page.waitForFunction(() => document.querySelector('[data-testid="capacity-unit-registration"]')?.getAttribute('aria-checked') === 'true')
    await sleep(500)
    check('CONFIRM · booking-based saved on the live event and the draft',
      await liveUnit() === 'registration' && (await adminDb.doc(`users/${OWNER}/eventDrafts/${EV}`).get()).data()?.capacityUnit === 'registration')

    // 5 · Back to people-based: no warning.
    await openSettings(page)
    await page.click('[data-testid="capacity-unit-person"]')
    await sleep(300)
    check('PEOPLE-BASED · no warning for this direction', await page.locator(dialog).count() === 0)
    await page.waitForFunction(() => document.querySelector('[data-testid="capacity-unit-person"]')?.getAttribute('aria-checked') === 'true')
    await sleep(500)
    check('PEOPLE-BASED · saved', await liveUnit() === 'person')

    // 6 · Mobile width.
    await page.setViewportSize({ width: 390, height: 844 })
    await openSettings(page)
    await page.locator('[data-testid="settings-capacity-counting"]').scrollIntoViewIfNeeded()
    const box = await page.locator('[data-testid="settings-capacity-counting"]').boundingBox()
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    check('MOBILE · the section fits the screen, no horizontal scroll', !!box && box.width <= 390 && !overflow, { box, overflow })
    await page.locator('[data-testid="settings-capacity-counting"]').screenshot({ path: join(SHOTS, '3-settings-mobile.png') })
    await page.click('[data-testid="capacity-unit-registration"]')
    await page.waitForSelector(dialog)
    await page.screenshot({ path: join(SHOTS, '4-warning-mobile.png') })
    await page.locator(`${dialog} button:has-text("Cancel")`).click()
    await page.setViewportSize({ width: 1360, height: 900 })

    // 7 · Registration page: a team of five at ₹500 each, then the ₹250 coupon.
    await page.goto(`${BASE}/events/${EV}/register?passId=p-10k`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('text=A team')
    check('INDIVIDUAL · no team price block', await page.locator('[data-testid="team-price-summary"]').count() === 0)
    await entryKind(page, 'A team')
    for (let i = 0; i < 3; i++) await page.click('button:has-text("Add a member")')
    await page.waitForSelector('[data-testid="team-price-summary"]')
    const txt = async () => page.locator('[data-testid="team-price-summary"]').innerText()
    const t1 = await txt()
    check('TEAM · 10K Marathon Pass ₹500/person · Team size 5 · Subtotal ₹2,500 · Total ₹2,500',
      t1.includes('10K Marathon Pass') && t1.includes('₹500/person') && /Team size\s*5/.test(t1) && /Subtotal\s*₹2,500/.test(t1) && /Total payable\s*₹2,500/.test(t1), t1)
    await page.fill('input[placeholder="Enter code"]', 'FIX250')
    await page.click('button:has-text("Apply")')
    await page.waitForSelector('[data-testid="team-price-discount"]')
    const t2 = await txt()
    check('COUPON · discount ₹250 → Total payable ₹2,250', /Coupon discount\s*−₹250/.test(t2) && /Total payable\s*₹2,250/.test(t2), t2)
    await page.locator('[data-testid="team-price-summary"]').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(SHOTS, '5-team-price.png'), fullPage: true })
    const server = await page.evaluate(async slug => (await fetch('/api/registrations/fee-preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, passId: 'p-10k', couponCode: 'FIX250', teamSize: 5 }) })).json(), EV)
    check('SERVER · the same total (₹2,250) from the server preview', (server as { amountPaise?: number }).amountPaise === 225000, server)
    // Shrinking the team re-checks the coupon against the new total.
    await page.click('button[aria-label="Remove member 5"]')
    await page.waitForFunction(() => /Team size\s*4/.test(document.querySelector('[data-testid="team-price-summary"]')?.textContent ?? '')
      && /Total payable\s*₹1,750/.test(document.querySelector('[data-testid="team-price-summary"]')?.textContent?.replace(/\s+/g, ' ') ?? ''), null, { timeout: 30_000 }).catch(() => {})
    const t3 = await txt()
    check('TEAM SIZE CHANGE · 4 × ₹500 = ₹2,000 − ₹250 = ₹1,750', /Subtotal\s*₹2,000/.test(t3) && /Total payable\s*₹1,750/.test(t3), t3)
    // Back to "Just me": the individual price, unchanged.
    await entryKind(page, 'Just me')
    await sleep(500)
    check('JUST ME · team price block gone', await page.locator('[data-testid="team-price-summary"]').count() === 0)
    await page.setViewportSize({ width: 390, height: 844 })
    await entryKind(page, 'A team')
    await page.waitForSelector('[data-testid="team-price-summary"]')
    await page.locator('[data-testid="team-price-summary"]').scrollIntoViewIfNeeded()
    const overflow2 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    check('MOBILE · team price block fits, no horizontal scroll', !overflow2)
    await page.locator('[data-testid="team-price-summary"]').screenshot({ path: join(SHOTS, '6-team-price-mobile.png') })
    await page.setViewportSize({ width: 1360, height: 900 })

    // 8 · Flag OFF: the setting disappears, a team is one pass price again.
    await setFlag(false)
    await sleep(61_000)
    await page.goto(`${BASE}/dashboard/events/${EV}?tab=settings`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="settings-tab"]')
    check('FLAG OFF · no capacity-counting section', await page.locator('[data-testid="settings-capacity-counting"]').count() === 0)
    await page.goto(`${BASE}/events/${EV}/register?passId=p-10k`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('text=A team')
    await entryKind(page, 'A team')
    await sleep(500)
    check('FLAG OFF · no per-participant team price', await page.locator('[data-testid="team-price-summary"]').count() === 0)
  } finally {
    await setFlag(false)
    await ctx.close()
  }
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch(err => { console.error(err); process.exit(1) })
