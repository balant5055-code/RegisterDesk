// Team Registration 2.0 · Phase 4 — browser QA of the organizer roster, member search and member detail.
//
//   node node_modules/dotenv-cli/cli.js -e .env.emulator -- npx tsx scripts/qa/teamMembersBrowserQa.ts <shotsDir>
//
// Prerequisites (local only): Auth + Firestore emulators on 127.0.0.1:9099 / 8080 (the browser client's fixed
// ports), the app on http://localhost:3187 under .env.emulator. Refuses to run otherwise.
// Data is built with the REAL Phase 1 creation and Phase 3 migration code. The teamMembersV2 flag is switched in
// the EMULATOR's stored config only (system/businessConfiguration) — never in code defaults, never in production.

import { chromium } from 'playwright-core'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROJECT = process.env.GCLOUD_PROJECT ?? ''
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !PROJECT.startsWith('demo-')) {
  console.error('Refusing: emulators + demo- project only.'); process.exit(2)
}
const BASE = 'http://localhost:3187'
const SHOTS = process.argv[2] ?? join(tmpdir(), 'rd-tm-shots')
mkdirSync(SHOTS, { recursive: true })
const OWNER = 'tmqa-owner', EV = 'tmqa-relay', EMAIL = 'tmqa-owner@qa.test', PW = 'Tmqa-Passw0rd-1'

let failures = 0
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  → ${JSON.stringify(detail)?.slice(0, 400)}`}`)
  if (!ok) failures++
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function main() {
  const { adminDb, adminAuth } = await import('@/lib/firebase/admin')
  const { Timestamp } = await import('firebase-admin/firestore')
  const setFlag = (on: boolean) => adminDb.doc('system/businessConfiguration').set({ featureFlags: { teamMembersV2: on } }, { merge: true })

  // ── Seed ──────────────────────────────────────────────────────────────────────
  await adminAuth.deleteUser(OWNER).catch(() => {})
  await adminAuth.createUser({ uid: OWNER, email: EMAIL, password: PW, emailVerified: true, displayName: 'Team QA Owner' })
  await adminDb.doc(`users/${OWNER}`).set({ name: 'Team QA Owner', email: EMAIL, role: 'organizer', createdAt: new Date() })
  const shape = { eventDetails: { seo: { urlSlug: EV }, info: { name: 'Kochi Relay 2026' } }, registrationForm: { registrationRules: { registrationMode: 'both' } },
    pricing: { passes: [{ id: 'p-relay', name: 'Relay team', price: 0, unlimited: true, status: 'active' }] } }
  await adminDb.doc(`users/${OWNER}/eventDrafts/${EV}`).set({ status: 'published', ...shape })
  await adminDb.doc(`events/${EV}`).set({ uid: OWNER, draftId: EV, lifecycleStatus: 'published', ...shape })
  await adminDb.doc(`registrationCounters/${EV}`).set({ eventSlug: EV, totalCount: 0, passCounts: {}, statsVersion: 2 })
  await adminDb.doc(`staffAccounts/tmqa-gate`).set({ displayName: 'Gate Meera', organizerUid: OWNER, status: 'active' })
  for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', EV).get()).docs) await d.ref.delete()
  for (const d of (await adminDb.collection('registrationMembers').where('eventSlug', '==', EV).get()).docs) await d.ref.delete()

  await setFlag(true)   // Phase 1 creation reads the flag (fresh process: no cache)
  const { createRegistration } = await import('@/lib/firebase/firestore/registrations')
  const team = async (lead: { name: string; email: string; phone?: string }, t: { name: string; members: { name: string; email?: string; phone?: string }[] }) =>
    (await createRegistration({ eventSlug: EV, passId: 'p-relay', passName: 'Relay team', passCapacity: null, eventName: 'Kochi Relay 2026', organizerUid: OWNER,
      attendee: lead, approvalMode: 'auto', team: { ...t, size: t.members.length + 1, captainIndex: 1 } })).registrationId
  const rockets = await team({ name: 'Asha Kumar', email: 'asha@example.in', phone: '+91 98765 43210' },
    { name: 'Rockets', members: [{ name: 'José Ortega', phone: '+91 98765 00001' }, { name: 'Bala Raman', email: 'bala@example.in' }, { name: 'Chen Li' }] })
  const cancelled = await team({ name: 'Carl Mehta', email: 'carl@example.in' }, { name: 'Comets', members: [{ name: 'Cara Joseph' }] })
  await adminDb.doc(`registrations/${cancelled}`).update({ status: 'cancelled' })
  // A legacy booking checked in as a group, migrated by the real Phase 3 migration.
  const legacy = `${EV}-legacy-novas`
  await adminDb.doc(`registrations/${legacy}`).set({ organizerUid: OWNER, eventSlug: EV, passId: 'p-relay', passName: 'Relay team', status: 'confirmed', paymentStatus: 'not_required',
    attendee: { name: 'Nina Varghese', email: 'nina@example.in' }, ticketCode: 'RD-NOVAS001', registrationType: 'team',
    team: { name: 'Novas', members: [{ name: 'Noel Thomas' }, { name: 'Nadia Khan' }], size: 3 },
    checkedIn: true, checkedInAt: Timestamp.fromMillis(Date.UTC(2026, 10, 2, 6, 45)), checkedInBy: 'tmqa-gate', checkedInSource: 'qr', registeredAt: new Date(), updatedAt: new Date() })
  await adminDb.doc('ticketCodeClaims/RD-NOVAS001').set({ registrationId: legacy, eventSlug: EV })
  const { migrateEventTeamMembers } = await import('@/lib/registrations/teamMembersMigration')
  await migrateEventTeamMembers({ eventSlug: EV, execute: true, actor: 'browser-qa' })
  const unmigrated = `${EV}-legacy-owls`
  await adminDb.doc(`registrations/${unmigrated}`).set({ organizerUid: OWNER, eventSlug: EV, passId: 'p-relay', passName: 'Relay team', status: 'confirmed', paymentStatus: 'not_required',
    attendee: { name: 'Omar Iqbal', email: 'omar@example.in' }, ticketCode: 'RD-OWLS0001', registrationType: 'team',
    team: { name: 'Owls', members: [{ name: 'Olivia Das' }], size: 2 }, checkedIn: false, registeredAt: new Date(), updatedAt: new Date() })
  const solo = (await createRegistration({ eventSlug: EV, passId: 'p-relay', passName: 'Relay team', passCapacity: null, eventName: 'Kochi Relay 2026', organizerUid: OWNER,
    attendee: { name: 'Sofia Solo', email: 'sofia@example.in' }, approvalMode: 'auto' })).registrationId
  void solo

  // ── Browser ───────────────────────────────────────────────────────────────────
  const profile = mkdtempSync(join(tmpdir(), 'rd-tmqa-'))
  const ctx = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1360, height: 900 } })
  const page = ctx.pages()[0] ?? await ctx.newPage()
  page.setDefaultTimeout(120_000)
  try {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => { const el = document.querySelector('#login-email'); return !!el && Object.keys(el).some(k => k.startsWith('__react')) }, null, { timeout: 180_000 })
    await page.fill('#login-email', EMAIL); await page.fill('#login-password', PW)
    await Promise.all([page.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 120_000 }), page.click('form button[type=submit]')])

    const openRegs = async () => {
      await page.goto(`${BASE}/dashboard/events/${EV}/registrations`, { waitUntil: 'domcontentloaded' })
      await page.locator('text=Asha Kumar >> visible=true').first().waitFor({ timeout: 180_000 })
      await sleep(1500)
    }
    const openBooking = async (who: string) => {
      await page.locator(`[aria-label="View details for ${who}"] >> visible=true`).first().click()
      await page.waitForSelector(`text=${who} >> visible=true`)
      await page.waitForSelector('text=Audit', { timeout: 60_000 }).catch(() => null)
      await sleep(1500)
    }
    const closeBooking = async () => { await page.keyboard.press('Escape'); await sleep(500) }

    // 1 · Flag OFF — nothing new anywhere.
    await setFlag(false)
    await sleep(61_000)   // the server's config cache (60 s)
    await openRegs()
    check('FLAG OFF · no "Team members" button', !(await page.isVisible('[data-testid="team-members-open"]')))
    await openBooking('Asha Kumar')
    check('FLAG OFF · a member-model team booking shows no roster', !(await page.isVisible('[data-testid="team-roster"]')))
    await page.screenshot({ path: join(SHOTS, '1-flag-off-booking.png'), fullPage: false })
    await closeBooking()

    // 2 · Flag ON.
    await setFlag(true)
    await sleep(61_000)
    await openRegs()
    await page.waitForSelector('[data-testid="team-members-open"]', { timeout: 60_000 })
    check('FLAG ON · "Team members" button appears beside Import / Export', await page.isVisible('[data-testid="team-members-open"]'))

    // Roster inside the booking drawer.
    await openBooking('Asha Kumar')
    await page.waitForSelector('[data-testid="team-roster"]', { timeout: 60_000 })
    const rosterText = await page.textContent('[data-testid="team-roster"]') ?? ''
    check('ROSTER · team name, booking reference and "4 of 4 people"', rosterText.includes('Rockets') && rosterText.includes('4 of 4 people'), rosterText.slice(0, 200))
    const rows = await page.locator('[data-testid="team-roster-member"]').allTextContents()
    check('ROSTER · leader first, then members in order, with leader/captain badges', rows.length === 4 && rows[0].includes('Asha Kumar') && rows[0].includes('Leader')
      && rows[1].includes('José Ortega') && rows[1].includes('Captain'), rows)
    check('ROSTER · contacts shown when available, a clear "No contact details" otherwise', rows[0].includes('asha@example.in') && rows[3].includes('No contact details'), rows[3])
    // innerText keeps the visual separation between elements (textContent runs "example.in" into "RD-…").
    const rosterInner = await page.innerText('[data-testid="team-roster"]')
    check('ROSTER · no amounts or payment wording on the roster', !/₹|\bINR\b|\bamount\b|\bpaid\b/i.test(rosterInner), rosterInner)
    await page.locator('[data-testid="team-roster"]').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(SHOTS, '2-booking-roster.png'), fullPage: false })
    await closeBooking()

    // Legacy-group roster.
    await openBooking('Nina Varghese')
    await page.waitForSelector('[data-testid="team-roster"]', { timeout: 60_000 })
    const novas = await page.textContent('[data-testid="team-roster"]') ?? ''
    check('LEGACY · "Admitted with team" + explanation naming the operator; not "checked in" individually',
      novas.includes('Admitted with team') && novas.includes('Gate Meera') && novas.includes('not checked in individually'), novas.slice(0, 300))
    await page.locator('[data-testid="team-roster"]').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(SHOTS, '3-legacy-group-roster.png'), fullPage: false })
    await closeBooking()

    // Unmigrated team and individual: unchanged.
    await openBooking('Omar Iqbal')
    check('UNMIGRATED team booking · current screen, no roster', !(await page.isVisible('[data-testid="team-roster"]')))
    await closeBooking()
    await openBooking('Sofia Solo')
    check('INDIVIDUAL booking · current screen, no roster', !(await page.isVisible('[data-testid="team-roster"]')))
    await closeBooking()

    // Member list + search.
    await page.click('[data-testid="team-members-open"]')
    await page.waitForSelector('[data-testid="team-members-row"]')
    const listed = await page.locator('[data-testid="team-members-row"]').allTextContents()
    check('MEMBERS · live members listed; the cancelled booking’s members hidden by default',
      listed.some(t => t.includes('José Ortega')) && listed.some(t => t.includes('Noel Thomas')) && !listed.some(t => t.includes('Carl Mehta')), listed.length)
    await page.screenshot({ path: join(SHOTS, '4-members-drawer.png'), fullPage: false })
    const search = async (field: string, q: string) => {
      await page.selectOption('[data-testid="team-members-field"]', field)
      await page.fill('[data-testid="team-members-q"]', q)
      await page.click('[data-testid="team-members-search"]')
      await sleep(1200)
      await page.waitForSelector('[data-testid="team-members-row"], [data-testid="team-members-empty"]')
      return page.locator('[data-testid="team-members-row"]').allTextContents()
    }
    check('SEARCH name "jose" (accent-insensitive)', (await search('name', 'jose')).every(t => t.includes('José')) )
    check('SEARCH phone "+91 98765-00001"', (await search('phone', '+91 98765-00001')).some(t => t.includes('José Ortega')))
    check('SEARCH email', (await search('email', 'BALA@example.in')).some(t => t.includes('Bala Raman')))
    check('SEARCH team "rock"', (await search('team', 'rock')).length === 4)
    check('SEARCH ticket (the lead’s booking code)', (await search('ticket', 'rd-novas001')).some(t => t.includes('Nina Varghese')))
    check('SEARCH booking id', (await search('registration', rockets)).length === 4)
    await page.check('[data-testid="team-members-inactive"]')
    const withInactive = await search('team', 'comets')
    check('SEARCH including inactive · the cancelled booking’s members are labelled "Booking cancelled"', withInactive.length === 2 && withInactive.every(t => t.includes('Booking cancelled')), withInactive)
    await page.screenshot({ path: join(SHOTS, '5-search-inactive.png'), fullPage: false })

    // Member detail + link to the booking.
    await page.uncheck('[data-testid="team-members-inactive"]')
    await search('name', 'noel')
    await page.locator('[data-testid="team-members-row"]').first().click()
    await page.waitForSelector('[data-testid="team-member-detail"]')
    const det = await page.textContent('[data-testid="team-member-detail"]') ?? ''
    check('DETAIL · identity, team, ticket, status, legacy attendance, booking reference — and no payment details',
      det.includes('Noel Thomas') && det.includes('Novas') && det.includes('RD-NOVAS001') && det.includes('Admitted with team') && det.includes('Payment and refunds are managed on the booking') && !/₹/.test(det), det.slice(0, 300))
    await page.screenshot({ path: join(SHOTS, '6-member-detail.png'), fullPage: false })
    await page.click('[data-testid="team-member-open-booking"]')
    await sleep(2500)
    check('DETAIL · "Open booking" leads to the parent booking in the registrations list', await page.locator('text=Nina Varghese >> visible=true').count() > 0)

    // Phone width.
    await page.setViewportSize({ width: 390, height: 844 })
    await page.click('[data-testid="team-members-open"]')
    await page.waitForSelector('[data-testid="team-members-row"]')
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    check('PHONE (390 px) · the drawer fits without horizontal scroll', !overflow)
    await page.screenshot({ path: join(SHOTS, '7-members-phone.png'), fullPage: false })
  } finally {
    await ctx.close()
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }) } catch { /* temp */ }
    await setFlag(false)   // leave the emulator's flag OFF, as the product default
  }
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}
main().catch(err => { console.error(err); process.exit(1) })
