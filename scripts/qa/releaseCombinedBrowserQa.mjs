// Combined release — browser QA of the Staff, Attendee and Recently Completed work in the REAL app.
//
// Prerequisites (local only): Auth + Firestore emulators on 127.0.0.1:9099 / 8080 (demo- project); the app on
// http://localhost:3187 under .env.emulator. Refuses to run otherwise.
// Run:  node node_modules/dotenv-cli/cli.js -e .env.emulator -- node scripts/qa/releaseCombinedBrowserQa.mjs <shotsDir>
//
//   STAFF     owner creates a gate credential through the real API → staff signs in with the temporary password
//             → forced password change → lands on the gate → an unsynced scan is queued → 8 h idle (virtual
//             clock) → signed out to /staff/login; the attendee cache is gone and the scan is kept
//   ATTENDEE  email-code sign-in through the real UI → the attendee's registration is listed
//   PUBLIC    homepage and /events show Recently Completed with a finished event; the upcoming one is not
//             duplicated in it

import { chromium } from 'playwright-core'
import { initializeApp } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { getAuth } from 'firebase-admin/auth'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROJECT = process.env.GCLOUD_PROJECT ?? ''
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !PROJECT.startsWith('demo-')) {
  console.error('Refusing: emulators + demo- project only.'); process.exit(2)
}
const BASE  = 'http://localhost:3187'
const SHOTS = process.argv[2] ?? join(tmpdir(), 'rd-rel-shots')
mkdirSync(SHOTS, { recursive: true })
initializeApp({ projectId: PROJECT })
const db = getFirestore(), auth = getAuth()

const RUN   = Date.now().toString(36)
const OWNER = 'rq-owner', EV = 'rq-ev-live', DONE = `rq-ev-done-${RUN}`
const PW    = 'Rq-Passw0rd-2026'
let failures = 0
const check = (label, ok, detail) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  → ${JSON.stringify(detail)?.slice(0, 500)}`}`); if (!ok) failures++ }
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, ms = 30_000) { const t = Date.now(); for (;;) { const v = await fn(); if (v || Date.now() - t > ms) return v; await sleep(300) } }
const day = n => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)

async function seed() {
  await auth.deleteUser(OWNER).catch(() => {})
  await auth.createUser({ uid: OWNER, email: 'rq-owner@qa.test', password: PW, emailVerified: true })
  await db.doc(`users/${OWNER}`).set({ name: 'RQ Owner', email: 'rq-owner@qa.test', role: 'organizer', createdAt: new Date() })
  const passes = [{ id: 'p-free', name: 'General', price: 0, unlimited: true, quantity: null }]
  const shape = (slug, name, date) => ({
    eventDetails: { seo: { urlSlug: slug }, info: { name, eventType: 'running' }, schedule: { startDate: date, endDate: date }, location: { city: 'Kochi' } },
    registrationForm: { fields: [], registrationRules: {} }, pricing: { passes },
  })
  await db.doc(`users/${OWNER}/eventDrafts/${EV}`).set({ status: 'published', ...shape(EV, 'RQ Live Marathon', day(10)) })
  await db.doc(`events/${EV}`).set({ uid: OWNER, lifecycleStatus: 'published', publishedAt: new Date(), ...shape(EV, 'RQ Live Marathon', day(10)) })
  await db.doc(`identifierConfigs/${EV}`).set({ eventSlug: EV, enabled: false })
  await db.doc(`events/${DONE}`).set({ uid: OWNER, lifecycleStatus: 'completed', publishedAt: new Date(Date.now() - 20 * 86_400_000), ...shape(DONE, `RQ Finished Run ${RUN}`, day(-3)) })
  await db.doc('registrations/rq-att-1').set({
    organizerUid: OWNER, eventSlug: EV, eventName: 'RQ Live Marathon', status: 'confirmed', paymentStatus: 'not_required',
    passId: 'p-free', passName: 'General', amount: 0, attendee: { name: 'Attendee Anu', email: `anu.${RUN}@attendee.qa.test` },
    ticketCode: `RD-RQATT${RUN}`.toUpperCase().slice(0, 20), checkedIn: false, registeredAt: new Date(),
  })
  await db.doc('registrations/rq-gate-1').set({
    organizerUid: OWNER, eventSlug: EV, eventName: 'RQ Live Marathon', status: 'confirmed', paymentStatus: 'not_required',
    passId: 'p-free', passName: 'General', amount: 0, attendee: { name: 'Gate Guest', email: 'gate.guest@attendee.qa.test' },
    ticketCode: 'RD-RQGATE01', checkedIn: false, registeredAt: new Date(),
  })
}
async function ownerToken() {
  const r = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'rq-owner@qa.test', password: PW, returnSecureToken: true }) })
  return (await r.json()).idToken
}
const idb = (page, fn, arg) => page.evaluate(async ({ fn, arg }) => {
  const exists = (await indexedDB.databases()).some(d => d.name === 'rd-checkin')
  if (!exists) return fn === 'add' ? false : []
  const d = await new Promise((res, rej) => { const r = indexedDB.open('rd-checkin'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
  try {
    if (fn === 'add') { await new Promise((res, rej) => { const t = d.transaction('checkInSyncQueue', 'readwrite'); for (const v of arg) t.objectStore('checkInSyncQueue').add(v); t.oncomplete = res; t.onerror = () => rej(t.error) }); return true }
    return await new Promise((res, rej) => { const r = d.transaction(fn).objectStore(fn).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
  } finally { d.close() }
}, { fn, arg })
const hydrated = (page, sel) => page.waitForFunction(s => { const el = document.querySelector(s); return !!el && Object.keys(el).some(k => k.startsWith('__react')) }, sel, { timeout: 180_000 })

const profiles = []
const newCtx = async () => { const p = mkdtempSync(join(tmpdir(), 'rd-rq-')); profiles.push(p); return chromium.launchPersistentContext(p, { headless: true, viewport: { width: 1280, height: 900 } }) }

try {
  await seed()

  // ── STAFF ─────────────────────────────────────────────────────────────────────
  const username = `rq.gate.${RUN}`.slice(0, 32)
  const tok = await ownerToken()
  const created = await fetch(`${BASE}/api/organizer/staff`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ username, displayName: 'Gate Meera', role: 'checkin_staff', eventIds: [EV] }),
  })
  const createdBody = await created.json()
  check('STAFF · owner creates a gate credential through the real API (201, temporary password returned once)',
    created.status === 201 && typeof createdBody.temporaryPassword === 'string', { status: created.status, keys: Object.keys(createdBody ?? {}) })
  const staffId = createdBody?.staff?.staffId

  const sctx = await newCtx()
  const spage = sctx.pages()[0] ?? await sctx.newPage()
  spage.setDefaultTimeout(90_000)
  await spage.clock.install()   // virtual clock — the 8 h idle limit is reached without waiting 8 h
  await spage.goto(`${BASE}/staff/login`, { waitUntil: 'domcontentloaded' })
  await hydrated(spage, '#staff-username')
  await spage.fill('#staff-username', username)
  await spage.fill('#staff-password', createdBody.temporaryPassword)
  await spage.click('form button[type=submit]')
  await spage.waitForSelector('#staff-new', { timeout: 90_000 })
  check('STAFF · the temporary password forces a password change before the gate', await spage.isVisible('#staff-new'))
  await spage.fill('#staff-new', PW); await spage.fill('#staff-confirm', PW)
  await Promise.all([spage.waitForURL(u => u.pathname.startsWith('/ops/checkin/'), { timeout: 120_000 }), spage.click('form button[type=submit]')])
  await spage.waitForSelector('button:has-text("Scan"), button:has-text("Ticket code")', { timeout: 180_000 })
  check('STAFF · after the change the operator lands on the gate for their event', spage.url().includes(`/ops/checkin/${EV}`), spage.url())
  check('STAFF · the stored profile no longer requires a change', (await db.doc(`staffAccounts/${staffId}`).get()).data()?.mustChangePassword === false)
  await until(async () => (await idb(spage, 'attendees')).length > 0, 30_000)
  check('STAFF · the gate cached the event’s attendee list', (await idb(spage, 'attendees')).length > 0)
  await spage.route('**/api/checkin/scan', r => r.fulfill({ status: 503, body: '{}' }))   // keep the scan unsynced
  await idb(spage, 'add', [{ ticketCode: 'RD-RQGATE01', registrationId: 'rq-gate-1', attendeeName: 'Gate Guest', eventSlug: EV,
    scannedAt: new Date().toISOString(), source: 'offline', status: 'pending', operatorUid: staffId }])
  await spage.screenshot({ path: join(SHOTS, 'staff-gate.png'), fullPage: true })

  // 8 hours of inactivity on the virtual clock.
  await spage.clock.fastForward('08:01:00')
  const out = await until(async () => spage.url().includes('/staff/login'), 60_000)
  check('STAFF · 8 h idle signs the operator out to /staff/login', !!out, spage.url())
  await spage.waitForLoadState('domcontentloaded')
  await until(async () => (await idb(spage, 'attendees')).length === 0, 30_000)
  check('STAFF · after the idle sign-out the attendee cache is cleared', (await idb(spage, 'attendees')).length === 0)
  const q = await idb(spage, 'checkInSyncQueue')
  check('STAFF · …and the unsynced scan is kept, still owned by the operator', q.some(i => i.ticketCode === 'RD-RQGATE01' && i.status === 'pending' && i.operatorUid === staffId), q)
  await sctx.close()

  // ── ATTENDEE ──────────────────────────────────────────────────────────────────
  const email = `anu.${RUN}@attendee.qa.test`
  const actx = await newCtx()
  const apage = actx.pages()[0] ?? await actx.newPage()
  apage.setDefaultTimeout(90_000)
  await apage.goto(`${BASE}/attendee/login`, { waitUntil: 'domcontentloaded' })
  await hydrated(apage, 'input[type=email]')
  await apage.fill('input[type=email]', email)
  await apage.click('form button[type=submit]')
  await apage.waitForSelector('input[autocomplete="one-time-code"]', { timeout: 90_000 })
  // The code is issued AFTER the response (anti-enumeration); email is off in the emulator, so the test sets a
  // code it knows on the record the server just created — same hashing as lib/otp.
  const otpRef = db.doc(`attendeeOtpRequests/${email}`)
  const issued = await until(async () => (await otpRef.get()).exists, 30_000)
  check('ATTENDEE · a code request for a registered email issues an OTP record (after the response)', !!issued)
  const code = String(100000 + (randomBytes(3).readUIntBE(0, 3) % 900000)).slice(0, 6)
  const salt = randomBytes(16).toString('hex')
  await otpRef.update({ codeHash: createHash('sha256').update(code + salt).digest('hex'), salt, attempts: 0, expiresAt: new Date(Date.now() + 5 * 60_000) })
  await hydrated(apage, 'input[autocomplete="one-time-code"]')
  await apage.fill('input[autocomplete="one-time-code"]', code)
  await Promise.all([apage.waitForURL(u => !u.pathname.startsWith('/attendee/login'), { timeout: 120_000 }), apage.click('[data-testid="login-verify"]')])
  check('ATTENDEE · the correct code signs in and leaves the login page', !apage.url().includes('/attendee/login'), apage.url())
  check('ATTENDEE · the code is single-use (the record is consumed)', !(await otpRef.get()).exists)
  await apage.goto(`${BASE}/attendee/registrations`, { waitUntil: 'domcontentloaded' })
  const listed = await until(async () => (await apage.content()).includes('RQ Live Marathon'), 90_000)
  check('ATTENDEE · the attendee’s registration is listed', !!listed)
  await apage.screenshot({ path: join(SHOTS, 'attendee-registrations.png'), fullPage: true })
  await actx.close()

  // ── PUBLIC: Recently Completed ────────────────────────────────────────────────
  const pctx = await newCtx()
  const ppage = pctx.pages()[0] ?? await pctx.newPage()
  ppage.setDefaultTimeout(180_000)
  for (const path of ['/', '/events']) {
    await ppage.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' })
    const sec = await ppage.waitForSelector('[aria-labelledby="recently-completed-heading"]', { timeout: 180_000 }).catch(() => null)
    const text = sec ? await sec.textContent() : ''
    check(`PUBLIC · ${path} renders Recently Completed with the finished event`, !!sec && text.includes(`RQ Finished Run ${RUN}`), text?.slice(0, 200))
    check(`PUBLIC · ${path} does not list the UPCOMING event as completed`, !text.includes('RQ Live Marathon'))
    await ppage.screenshot({ path: join(SHOTS, `public${path === '/' ? '-home' : '-events'}.png`), fullPage: true })
  }
  await pctx.close()
} catch (err) {
  console.error('ERROR', err); failures++
} finally {
  for (const p of profiles) { try { rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }) } catch { /* temp */ } }
}
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
