// Team Registration 2.0 · Phase 5 — browser QA of individual member check-in at the gate workspace.
//
//   node node_modules/dotenv-cli/cli.js -e .env.emulator -- npx tsx scripts/qa/teamMembersCheckinBrowserQa.ts <shotsDir>
//
// Prerequisites (local only): Auth + Firestore emulators on 127.0.0.1:9099 / 8080, the app on http://localhost:3187
// under .env.emulator. Refuses to run otherwise. Data is built with the REAL Phase 1 creation and Phase 3 migration;
// the teamMembersV2 flag is switched in the EMULATOR's stored config only, and left OFF at the end.

import { chromium, type Page } from 'playwright-core'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROJECT = process.env.GCLOUD_PROJECT ?? ''
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !PROJECT.startsWith('demo-')) {
  console.error('Refusing: emulators + demo- project only.'); process.exit(2)
}
const BASE = 'http://localhost:3187'
const SHOTS = process.argv[2] ?? join(tmpdir(), 'rd-tmci-shots')
mkdirSync(SHOTS, { recursive: true })
const OWNER = 'tmciqa-owner', EV = 'tmciqa-relay', EMAIL = 'tmciqa-owner@qa.test', PW = 'Tmciqa-Passw0rd-1'

let failures = 0
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  → ${JSON.stringify(detail)?.slice(0, 500)}`}`)
  if (!ok) failures++
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function main() {
  const { adminDb, adminAuth } = await import('@/lib/firebase/admin')
  const { Timestamp } = await import('firebase-admin/firestore')
  const setFlag = (on: boolean) => adminDb.doc('system/businessConfiguration').set({ featureFlags: { teamMembersV2: on } }, { merge: true })
  const reg = async (id: string) => (await adminDb.doc(`registrations/${id}`).get()).data() as Record<string, unknown>
  const mem = async (id: string, k: number) => (await adminDb.doc(`registrationMembers/${id}_m${k}`).get()).data() as Record<string, unknown>

  // ── Seed ──────────────────────────────────────────────────────────────────────
  await adminAuth.deleteUser(OWNER).catch(() => {})
  await adminAuth.createUser({ uid: OWNER, email: EMAIL, password: PW, emailVerified: true, displayName: 'Gate QA Owner' })
  await adminDb.doc(`users/${OWNER}`).set({ name: 'Gate QA Owner', email: EMAIL, role: 'organizer', createdAt: new Date() })
  const shape = { eventDetails: { seo: { urlSlug: EV }, info: { name: 'Kochi Relay 2026' } }, registrationForm: { registrationRules: { registrationMode: 'both' } },
    pricing: { passes: [{ id: 'p-relay', name: 'Relay team', price: 0, unlimited: true, status: 'active' }] } }
  await adminDb.doc(`users/${OWNER}/eventDrafts/${EV}`).set({ status: 'published', ...shape })
  await adminDb.doc(`events/${EV}`).set({ uid: OWNER, draftId: EV, lifecycleStatus: 'published', ...shape })
  await adminDb.doc(`registrationCounters/${EV}`).set({ eventSlug: EV, totalCount: 0, passCounts: {}, statsVersion: 2 })
  await adminDb.doc(`identifierConfigs/${EV}`).set({ eventSlug: EV, enabled: false })
  await adminDb.doc(`staffAccounts/tmciqa-gate`).set({ displayName: 'Gate Meera', organizerUid: OWNER, status: 'active' })
  for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', EV).get()).docs) {
    for (const h of (await d.ref.collection('checkinHistory').get()).docs) await h.ref.delete()
    await d.ref.delete()
  }
  for (const d of (await adminDb.collection('registrationMembers').where('eventSlug', '==', EV).get()).docs) await d.ref.delete()

  await setFlag(true)
  const { createRegistration } = await import('@/lib/firebase/firestore/registrations')
  const rockets = (await createRegistration({ eventSlug: EV, passId: 'p-relay', passName: 'Relay team', passCapacity: null, eventName: 'Kochi Relay 2026', organizerUid: OWNER,
    attendee: { name: 'Asha Kumar', email: 'asha@example.in' }, approvalMode: 'auto',
    team: { name: 'Rockets', members: [{ name: 'José Ortega' }, { name: 'Bala Raman' }, { name: 'Chen Li' }, { name: 'Divya Nair' }], size: 5, captainIndex: 1 } })).registrationId
  const legacy = `${EV}-legacy-novas`
  await adminDb.doc(`registrations/${legacy}`).set({ organizerUid: OWNER, eventSlug: EV, passId: 'p-relay', passName: 'Relay team', status: 'confirmed', paymentStatus: 'not_required',
    attendee: { name: 'Nina Varghese', email: 'nina@example.in' }, ticketCode: 'RD-TMCINOV1', registrationType: 'team',
    team: { name: 'Novas', members: [{ name: 'Noel Thomas' }, { name: 'Nadia Khan' }], size: 3 },
    checkedIn: true, checkedInAt: Timestamp.fromMillis(Date.UTC(2026, 10, 2, 6, 45)), checkedInBy: 'tmciqa-gate', checkedInSource: 'qr', registeredAt: new Date(), updatedAt: new Date() })
  await adminDb.doc('ticketCodeClaims/RD-TMCINOV1').set({ registrationId: legacy, eventSlug: EV })
  const { migrateEventTeamMembers } = await import('@/lib/registrations/teamMembersMigration')
  await migrateEventTeamMembers({ eventSlug: EV, execute: true, actor: 'browser-qa' })
  const solo = (await createRegistration({ eventSlug: EV, passId: 'p-relay', passName: 'Relay team', passCapacity: null, eventName: 'Kochi Relay 2026', organizerUid: OWNER,
    attendee: { name: 'Sofia Solo', email: 'sofia@example.in' }, approvalMode: 'auto' })).registrationId
  const leadCode = (await reg(rockets)).ticketCode as string
  const m3Code = (await mem(rockets, 3)).ticketCode as string
  const novas2 = (await mem(legacy, 2)).ticketCode as string
  const soloCode = (await reg(solo)).ticketCode as string

  // ── Browser ───────────────────────────────────────────────────────────────────
  const profile = mkdtempSync(join(tmpdir(), 'rd-tmciqa-'))
  const ctx = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1360, height: 900 } })
  const page = ctx.pages()[0] ?? await ctx.newPage()
  page.setDefaultTimeout(120_000)
  const text = (p: Page, sel: string) => p.locator(sel).first().innerText().catch(() => '')
  try {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => { const el = document.querySelector('#login-email'); return !!el && Object.keys(el).some(k => k.startsWith('__react')) }, null, { timeout: 180_000 })
    await page.fill('#login-email', EMAIL); await page.fill('#login-password', PW)
    await Promise.all([page.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 120_000 }), page.click('form button[type=submit]')])

    const openGate = async () => {
      await page.goto(`${BASE}/dashboard/events/${EV}/checkin`, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('#ci-ticket, [role=tab]:has-text("Ticket code") >> visible=true', { timeout: 180_000 })
        .catch(async e => { await page.screenshot({ path: join(SHOTS, 'debug-gate.png') }); console.log((await page.locator('body').innerText()).slice(0, 800)); throw e })
      if (!(await page.isVisible('#ci-ticket'))) await page.locator('[role=tab]:has-text("Ticket code") >> visible=true').first().click()
      await page.waitForSelector('#ci-ticket')
    }
    const find = async (code: string) => {
      await page.fill('#ci-ticket', code)
      await page.click('button:has-text("Find attendee")')
      await page.waitForSelector('button:has-text("Check In"), button:has-text("Continue"), button:has-text("Undo check-in"), [role=status], button:has-text("Cancel"), button:has-text("Close")', { timeout: 60_000 })
      await sleep(800)
    }
    const confirmBtn = () => page.locator('button:has-text("Check In"), button:has-text("Continue")').first()
    const outcome = () => text(page, 'section[role=status]')
    const next = async () => { await page.locator('button:has-text("Next attendee"), button:has-text("Scan next")').first().click(); await page.waitForSelector('#ci-ticket') }
    const cancel = async () => { await page.locator('[role=dialog] button:has-text("Cancel"), [role=dialog] button:has-text("Close")').first().click(); await page.waitForSelector('#ci-ticket') }

    // 1 · Flag OFF — the booking-level gate exactly as before: a member code is unknown.
    await setFlag(false)
    await sleep(61_000)   // the server's config cache (60 s)
    await openGate()
    await find(m3Code)
    const off = await outcome()
    check('FLAG OFF · a member code is "not found" at the gate', /not found|No ticket|not recogni/i.test(off) || !(await confirmBtn().isVisible()), off)
    await page.screenshot({ path: join(SHOTS, '1-flag-off-member-code.png') })
    check('FLAG OFF · nothing written to the member', ((await mem(rockets, 3)).checkin as { state: string }).state === 'not_checked_in')

    // 2 · Flag ON.
    await setFlag(true)
    await sleep(61_000)
    await openGate()
    await find(m3Code)
    const card = await page.locator('body').innerText()
    check('CONFIRM · member name, team position and booking reference', card.includes('Bala Raman') && card.includes('Rockets · Member 3 of 5') && card.includes(leadCode), card.slice(0, 600))
    check('CONFIRM · no identifier prompt and a direct "Check In" for a member', !card.includes('you will be asked for it next') && await page.isVisible('[role=dialog] button:has-text("Check In")'))
    await page.screenshot({ path: join(SHOTS, '2-member-confirm.png') })
    await confirmBtn().click()
    await page.waitForSelector('section[role=status]')
    const ok = await outcome()
    check('SUCCESS · individual check-in stated, team line shown', ok.includes('Bala Raman') && ok.includes('Individual check-in — only this team member was admitted.') && ok.includes('Member 3 of 5'), ok)
    check('SUCCESS · no booking-level undo offered for a member', !(await page.locator('section[role=status] button:has-text("Undo")').count()))
    await page.screenshot({ path: join(SHOTS, '3-member-success.png') })
    const r = await reg(rockets)
    check('DB · only that member is in; booking not checked in; summary 1 of 5',
      ((await mem(rockets, 3)).checkin as { state: string }).state === 'checked_in'
      && ((await mem(rockets, 2)).checkin as { state: string }).state === 'not_checked_in'
      && r.checkedIn === false && (r.memberCheckin as { admitted: number; total: number }).admitted === 1, { checkedIn: r.checkedIn, mc: r.memberCheckin })
    await next()

    // 3 · Duplicate scan of the same member.
    await find(m3Code)
    const dup = await page.locator('body').innerText()
    check('DUPLICATE · shown as already checked in, with no undo for a member', /already/i.test(dup) && !(await page.locator('button:has-text("Undo check-in")').count()), dup.slice(0, 600))
    await page.screenshot({ path: join(SHOTS, '4-member-duplicate.png') })
    await cancel()

    // 4 · Leader's original QR → m1 only.
    await find(leadCode)
    const lead = await page.locator('body').innerText()
    check('LEADER · the booking code identifies the leader (Member 1 of 5, leader)', lead.includes('Asha Kumar') && lead.includes('Member 1 of 5 (leader)'), lead.slice(0, 600))
    await confirmBtn().click()
    await page.waitForSelector('section[role=status]')
    const lr = await reg(rockets)
    check('LEADER · admits the leader only (2 of 5), booking still not checked in',
      ((await mem(rockets, 1)).checkin as { state: string }).state === 'checked_in' && ((await mem(rockets, 4)).checkin as { state: string }).state === 'not_checked_in'
      && lr.checkedIn === false && (lr.memberCheckin as { admitted: number }).admitted === 2, lr.memberCheckin)
    await next()

    // 5 · Legacy group member.
    await find(novas2)
    const lg = await text(page, '[data-testid="member-legacy-group"]')
    check('LEGACY · shown as admitted with the team before individual check-in, no new check-in', lg.includes('Admitted with the team before individual check-in existed') && lg.includes('No new check-in is needed'), lg)
    await page.screenshot({ path: join(SHOTS, '5-legacy-group.png') })
    const nm = await mem(legacy, 2)
    check('LEGACY · member record untouched', (nm.checkin as { state: string }).state === 'legacy_group')
    await cancel()

    // 6 · An individual ticket — unchanged workflow (no team row; undo still offered after success).
    await find(soloCode)
    const sc = await page.locator('body').innerText()
    check('INDIVIDUAL · no team row on the card', sc.includes('Sofia Solo') && !/Member \d+ of \d+/.test(sc), sc.slice(0, 400))
    await confirmBtn().click()
    await page.waitForSelector('section[role=status]')
    const so = await outcome()
    check('INDIVIDUAL · checked in as before, undo still offered', !so.includes('Individual check-in') && (await page.locator('section[role=status] button:has-text("Undo")').count()) > 0, so)
    check('INDIVIDUAL · booking checked in', (await reg(solo)).checkedIn === true)
    await page.screenshot({ path: join(SHOTS, '6-individual-success.png') })
    await next()

    // Phone width.
    await page.setViewportSize({ width: 390, height: 844 })
    await find((await mem(rockets, 5)).ticketCode as string)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    check('PHONE (390 px) · the member confirmation fits without horizontal scroll', !overflow)
    await page.screenshot({ path: join(SHOTS, '7-member-confirm-phone.png') })
  } finally {
    await ctx.close()
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }) } catch { /* temp */ }
    await setFlag(false)   // leave the emulator's flag OFF, as the product default
  }
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}
main().catch(err => { console.error(err); process.exit(1) })
