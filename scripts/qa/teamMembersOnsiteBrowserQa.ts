// Team Registration 2.0 · Phase 8 — browser QA of ON-SITE TEAM registration (the gate's Walk-in panel) and the
// team's individual ID cards, through the REAL app in REAL Chromium against the Firebase emulators.
//
//   node node_modules/dotenv-cli/cli.js -e .env.emulator -- npx tsx scripts/qa/teamMembersOnsiteBrowserQa.ts <shotsDir>
//
// Prerequisites (local only): Auth + Firestore emulators on 127.0.0.1:9099 / 8080, the app on http://localhost:3187
// under .env.emulator. Refuses to run otherwise. The teamMembersV2 flag is switched in the EMULATOR's stored config
// only, and left OFF. ID cards use the real print-job routes with the signed-in organizer's own credential.

import { chromium, type Page } from 'playwright-core'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROJECT = process.env.GCLOUD_PROJECT ?? ''
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !PROJECT.startsWith('demo-')) {
  console.error('Refusing: emulators + demo- project only.'); process.exit(2)
}
const BASE = 'http://localhost:3187'
const SHOTS = process.argv[2] ?? join(tmpdir(), 'rd-tos-shots')
mkdirSync(SHOTS, { recursive: true })
const OWNER = 'tosqa-owner', EMAIL = 'tosqa-owner@qa.test', PW = 'Tosqa-Passw0rd-1', EV = 'tosqa-relay'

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
  await adminAuth.createUser({ uid: OWNER, email: EMAIL, password: PW, emailVerified: true, displayName: 'Desk QA Owner' })
  await adminDb.doc(`users/${OWNER}`).set({ uid: OWNER, name: 'Desk QA Owner', email: EMAIL, role: 'organizer', accountStatus: 'active', workspaceOwner: true, createdAt: new Date() })
  const shape = {
    eventDetails: { seo: { urlSlug: EV }, info: { name: 'Kochi Relay On-site' } },
    registrationForm: { registrationRules: { registrationMode: 'both', teamSettings: { minTeamSize: 2, maxTeamSize: 4, teamNameRequired: true } } },
    pricing: { passes: [{ id: 'p-relay', name: 'Relay team', price: 0, unlimited: true, status: 'active' }] },
  }
  await adminDb.doc(`users/${OWNER}/eventDrafts/${EV}`).set({ status: 'published', ...shape })
  await adminDb.doc(`events/${EV}`).set({ uid: OWNER, draftId: EV, slug: EV, lifecycleStatus: 'published', ...shape })
  await adminDb.doc(`identifierConfigs/${EV}`).set({ eventSlug: EV, enabled: false })
  await adminDb.doc(`registrationCounters/${EV}`).set({ eventSlug: EV, totalCount: 0, passCounts: {}, statsVersion: 2 })
  for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', EV).get()).docs) await d.ref.delete()
  for (const d of (await adminDb.collection('registrationMembers').where('eventSlug', '==', EV).get()).docs) await d.ref.delete()
  const { createPrintTemplate, savePrintDesign } = await import('@/lib/printAssets/firestore')
  const { PRINT_COLLECTIONS } = await import('@/lib/printAssets/collections')
  const badge = PRINT_COLLECTIONS.flatMap(c => c.templates).find(t => t.name === 'Runner Badge')!
  const tpl = await createPrintTemplate(OWNER, OWNER, { eventId: EV, name: 'Team ID card QA', assetType: 'ID_CARD', canvas: badge.canvas })
  await savePrintDesign(tpl.id, badge.design, { actorUid: OWNER })
  await setFlag(true)
  await sleep(61_000)   // the app server caches the config for 60 s; a previous run leaves the flag OFF

  const profile = mkdtempSync(join(tmpdir(), 'rd-tosqa-'))
  const ctx = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1360, height: 900 } })
  const page = ctx.pages()[0] ?? await ctx.newPage()
  page.setDefaultTimeout(180_000)
  let bearer = ''
  page.on('request', r => { const a = r.headers().authorization; if (a?.startsWith('Bearer ') && r.url().includes('/api/')) bearer = a.slice(7) })
  const openWalkin = async (p: Page) => {
    await p.goto(`${BASE}/dashboard/events/${EV}/checkin`, { waitUntil: 'domcontentloaded' })
    await p.locator('[role=tab]:has-text("Walk-in")').first().click()
    await p.waitForSelector('#wi-name')
  }
  try {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => { const el = document.querySelector('#login-email'); return !!el && Object.keys(el).some(k => k.startsWith('__react')) }, null, { timeout: 180_000 })
    await page.fill('#login-email', EMAIL); await page.fill('#login-password', PW)
    await Promise.all([page.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 180_000 }), page.click('form button[type=submit]')])

    // 1 · The Team option is offered (flag on, team event).
    await openWalkin(page)
    await page.waitForSelector('[data-testid="walkin-kind-team"]')
    check('WALK-IN · Individual / Team choice offered', await page.isVisible('[data-testid="walkin-kind-individual"]') && await page.isVisible('[data-testid="walkin-kind-team"]'))
    await page.click('[data-testid="walkin-kind-team"]')
    await page.waitForSelector('[data-testid="walkin-roster"]')

    // 2 · Validation in the UI (and the server).
    await page.fill('#wi-team', 'Rockets')
    await page.fill('#wi-name', 'Asha Kumar')
    await page.fill('#wi-email', 'asha.tosqa@example.in')
    await page.click('button:has-text("Register team")')
    check('VALIDATION · a member without a name is refused', (await page.locator('p[role=alert]').innerText()).includes('name for every team member'))

    // 3 · A team of three, member 3 not here yet.
    await page.fill('[aria-label="Member 2 name"]', 'Bala Raman')
    await page.click('[data-testid="walkin-add-member"]')
    await page.fill('[aria-label="Member 3 name"]', 'Chen Li with a very long name that should wrap neatly on the card')
    await page.fill('[aria-label="Member 3 email"]', 'chen.tosqa@example.in')
    await page.locator('[data-testid="walkin-roster"] input[type=checkbox]').nth(1).uncheck()
    await page.screenshot({ path: join(SHOTS, '1-team-form.png'), fullPage: true })
    await page.click('button:has-text("Register team")')
    await page.waitForSelector('[data-testid="walkin-team-members"]')
    const done = await page.locator('[data-testid="walkin-team-members"]').innerText()
    check('DONE · three members, each with an own code; member 3 "checks in later"; no contacts echoed',
      done.includes('Asha Kumar') && done.includes('Bala Raman') && done.includes('Chen Li') && /Checks in later/.test(done) && (done.match(/Checked in/g) ?? []).length === 2 && !done.includes('@'), done)
    await page.screenshot({ path: join(SHOTS, '2-team-registered.png'), fullPage: true })
    const booking = (await adminDb.collection('registrations').where('eventSlug', '==', EV).where('team.name', '==', 'Rockets').get()).docs[0]
    const id = booking.id
    const b = booking.data() as Json
    const m3 = (await adminDb.doc(`registrationMembers/${id}_m3`).get()).data() as Json
    check('DB · member-model booking, leader = m1 (booking code), present members admitted, booking not complete',
      b.memberModel === 'v2' && b.registrationSource === 'walkin' && b.checkedIn === false && (b.memberCheckin as Json)?.admitted === 2
        && ((await adminDb.doc(`registrationMembers/${id}_m1`).get()).data() as Json).ticketCode === b.ticketCode && (m3.checkin as Json).state === 'not_checked_in', { b: b.memberCheckin, m3: m3.checkin })

    // 4 · Member 3 arrives: their own code at the gate admits them only.
    await page.locator('[role=tab]:has-text("Ticket code")').first().click()
    await page.waitForSelector('#ci-ticket')
    await page.fill('#ci-ticket', m3.ticketCode as string)
    await page.click('button:has-text("Find attendee")')
    await page.waitForSelector('[aria-labelledby="attendee-confirm-title"]')
    const card = await page.locator('[aria-labelledby="attendee-confirm-title"]').innerText()
    check('GATE · member 3’s own code shows "Member 3 of 3" and the booking', card.includes('Member 3 of 3') && card.includes(b.ticketCode as string), card.slice(0, 400))
    await page.locator('[aria-labelledby="attendee-confirm-title"] button:has-text("Check In")').click()
    await page.waitForSelector('section[role=status]')
    const b2 = (await adminDb.doc(`registrations/${id}`).get()).data() as Json
    check('GATE · member 3 admitted; now the whole team is in → the booking completes', b2.checkedIn === true && (b2.memberCheckin as Json)?.complete === true, b2.memberCheckin)

    // 5 · An individual walk-in: unchanged.
    await openWalkin(page)
    await page.click('[data-testid="walkin-kind-individual"]')
    await page.fill('#wi-name', 'Sofia Solo')
    await page.fill('#wi-email', 'sofia.tosqa@example.in')
    await page.click('button:has-text("Register and check in")')
    await page.waitForSelector('text=Registered and checked in')
    const solo = (await adminDb.collection('registrations').where('attendee.email', '==', 'sofia.tosqa@example.in').get()).docs[0].data() as Json
    check('INDIVIDUAL · registered and checked in exactly as before (no members)', solo.checkedIn === true && !('memberModel' in solo) && !(await page.isVisible('[data-testid="walkin-team-members"]')))

    // 6 · ID cards: one per member, each with the member's own code; the complete team set as one PDF.
    const api = (path: string, init?: { method?: string; body?: unknown }) => page.evaluate(async ({ path, init, bearer }) => {
      const r = await fetch(path, { method: init?.method ?? 'GET', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, ...(init?.body ? { body: JSON.stringify(init.body) } : {}) })
      const ct = r.headers.get('content-type') ?? ''
      return { status: r.status, ct, json: ct.includes('json') ? await r.json() : null, size: ct.includes('pdf') ? (await r.arrayBuffer()).byteLength : 0 }
    }, { path, init, bearer })
    const created = await api('/api/organizer/print-jobs', { method: 'POST', body: { templateId: tpl.id, filters: { registrationIds: [id] } } })
    const jobId = (created.json as Json)?.jobId as string
    check('ID CARDS · a print job for the team booking is created', created.status === 201 && !!jobId, created)
    let items: Json[] = []
    for (let i = 0; i < 30; i++) {
      await api(`/api/organizer/print-jobs/${jobId}/process`, { method: 'POST' })
      const r = await api(`/api/organizer/print-jobs/${jobId}/items`)
      items = ((r.json as Json)?.items ?? []) as Json[]
      if (items.length === 3 && items.every(x => x.ready)) break
      await sleep(1000)
    }
    const codes = await Promise.all([1, 2, 3].map(async k => ((await adminDb.doc(`registrationMembers/${id}_m${k}`).get()).data() as Json).ticketCode))
    check('ID CARDS · three cards — one per member, each with that member’s own code',
      items.length === 3 && items.every(x => x.ready) && items.map(x => x.ticketCode).join() === codes.join() && items.map(x => x.name).includes('Bala Raman'), items)
    const one = await api(`/api/organizer/print-jobs/${jobId}/items/${encodeURIComponent(items[1].registrationId as string)}/download`)
    check('ID CARDS · an individual member’s card downloads as a PDF', one.status === 200 && one.ct.includes('pdf') && one.size > 1000, one)
    const set = await api(`/api/organizer/print-jobs/${jobId}/sheets`, { method: 'POST', body: { registrationIds: items.map(x => x.registrationId) } })
    check('ID CARDS · the complete team set downloads as one PDF', set.status === 200 && set.ct.includes('pdf') && set.size > one.size, set)

    // Phone width.
    await page.setViewportSize({ width: 390, height: 844 })
    await openWalkin(page)
    await page.click('[data-testid="walkin-kind-team"]')
    await page.waitForSelector('[data-testid="walkin-roster"]')
    check('PHONE (390 px) · the team form fits without horizontal scroll', !(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)))
    await page.screenshot({ path: join(SHOTS, '3-team-form-phone.png'), fullPage: true })
    await page.setViewportSize({ width: 1360, height: 900 })

    // 7 · Flag OFF: no Team option; the server refuses a team regardless.
    await setFlag(false)
    await sleep(61_000)
    await openWalkin(page)
    await sleep(1500)
    check('FLAG OFF · the Team option is gone', !(await page.isVisible('[data-testid="walkin-kind-team"]')))
    const forced = await api('/api/checkin/walkin', { method: 'POST', body: { slug: EV, passId: 'p-relay', name: 'X', email: 'x.tosqa@example.in', paymentMode: 'free', team: { name: 'T', members: [{ name: 'Y' }] } } })
    check('FLAG OFF · a crafted team request is refused by the server', forced.status === 400 && (forced.json as Json)?.reason === 'TEAM_WALKIN_DISABLED', forced)
  } catch (err) {
    console.error('ERROR', err)
    failures++
  } finally {
    await ctx.close().catch(() => {})
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }) } catch { /* temp */ }
    await setFlag(false)
  }
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}
main().catch(err => { console.error(err); process.exit(1) })
