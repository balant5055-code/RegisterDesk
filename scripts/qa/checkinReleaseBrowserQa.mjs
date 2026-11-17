// RD-CHECKIN-RELEASE C — browser QA of offline recovery and walk-in idempotency through the REAL app.
//
// Prerequisites (all local, nothing shared):
//   • Auth + Firestore emulators on 127.0.0.1:9099 / 8080 (the browser client's fixed ports), demo- project
//   • the app on http://localhost:3187 under .env.emulator (NEXT_DIST_DIR=.next-<tag>)
// Run:  npx dotenv -e .env.emulator -- node scripts/qa/checkinReleaseBrowserQa.mjs <screenshotDir>
//
// Refuses to run unless FIRESTORE_EMULATOR_HOST + FIREBASE_AUTH_EMULATOR_HOST are set and the project is demo-*.
// One Chromium profile = one gate device, with real IndexedDB. Every outcome is checked in Firestore.

import { chromium } from 'playwright-core'
import { initializeApp } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { getAuth } from 'firebase-admin/auth'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROJECT = process.env.GCLOUD_PROJECT ?? ''
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !PROJECT.startsWith('demo-')) {
  console.error('Refusing: this script only runs against the Firebase emulators with a demo- project.')
  process.exit(2)
}
const BASE  = process.env.QA_BASE_URL ?? 'http://localhost:3187'
const SHOTS = process.argv[2] ?? join(tmpdir(), 'rd-qa-shots')
mkdirSync(SHOTS, { recursive: true })

initializeApp({ projectId: PROJECT })
const db = getFirestore()
const auth = getAuth()

const OWNER = 'qa-owner', MGR = 'qa-mgr', LEAD = 'qa-lead', GONE = 'qa-gone'
const EVA = 'qa-ev-a', EVB = 'qa-ev-b'
const PW = 'qa-Password-123'
const RUN = Date.now().toString(36)   // walk-in emails are unique per run: earlier runs' rows never count
const EMAIL = { [OWNER]: 'owner@qa.test', [MGR]: 'manager@qa.test', [LEAD]: 'lead@qa.test' }

let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  → ${JSON.stringify(detail)?.slice(0, 600)}`}`)
  if (!ok) failures++
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, ms = 20_000) {
  const t = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(250) }
}

// ── Fixtures ─────────────────────────────────────────────────────────────────────
const TICKETS = {
  gone1: 'RD-QAGONE01', gone2: 'RD-QAGONE02', legacy1: 'RD-QALEGACY1', own1: 'RD-QAOWN01', b1: 'RD-QAEVB01',
}
async function seed() {
  // A clean slate for THIS run's fixtures: earlier runs' history, approvals and counters never count.
  for (const key of Object.keys(TICKETS)) {
    for (const sub of ['checkinHistory', 'auditLog']) {
      const snap = await db.collection(`registrations/qa-${key}/${sub}`).get()
      for (const d of snap.docs) await d.ref.delete()
    }
  }
  for (const d of (await db.collection('checkinHandovers').where('workspaceUid', '==', OWNER).get()).docs) await d.ref.delete()
  for (const uid of [OWNER, MGR, LEAD]) {
    await auth.deleteUser(uid).catch(() => {})
    await auth.createUser({ uid, email: EMAIL[uid], password: PW, emailVerified: true, displayName: uid.replace('qa-', 'QA ') })
    await db.doc(`users/${uid}`).set({ name: uid.replace('qa-', 'QA '), email: EMAIL[uid], role: 'organizer', createdAt: new Date() })
  }
  const passes = [
    { id: 'p-free', name: 'General', price: 0,   unlimited: true, quantity: null },
    { id: 'p-paid', name: 'VIP',     price: 500, unlimited: true, quantity: null },
  ]
  for (const ev of [EVA, EVB]) {
    const shape = {
      eventDetails: { seo: { urlSlug: ev }, info: { name: ev === EVA ? 'QA Marathon A' : 'QA Marathon B' } },
      registrationForm: { fields: [], registrationRules: {} }, pricing: { passes },
    }
    await db.doc(`users/${OWNER}/eventDrafts/${ev}`).set({ status: 'published', ...shape })
    await db.doc(`events/${ev}`).set({ uid: OWNER, lifecycleStatus: 'published', ...shape })
    await db.doc(`identifierConfigs/${ev}`).set({ eventSlug: ev, enabled: false })
  }
  const member = (uid, role, perms) => db.doc(`teamMembers/qa-m-${uid}`).set({
    organizerUid: OWNER, memberUid: uid, email: EMAIL[uid], role, permissions: perms, eventIds: [],
    status: 'active', invitedBy: OWNER, invitedAt: new Date(), acceptedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), inviteToken: null,
  })
  await member(MGR, 'manager', ['events', 'registrations', 'checkin', 'walkin', 'participants'])
  await member(LEAD, 'checkin_lead', ['checkin', 'walkin'])
  // A removed gate operator (the Staff remediation's tombstone).
  await db.doc(`staffAccounts/${GONE}`).set({ displayName: 'Removed Ravi', organizerUid: OWNER, status: 'removed', eventIds: [] })
  const reg = (key, ev, name) => db.doc(`registrations/qa-${key}`).set({
    organizerUid: OWNER, eventSlug: ev, eventName: 'QA', status: 'confirmed', paymentStatus: 'not_required',
    passId: 'p-free', passName: 'General', amount: 0, attendee: { name, email: `${key}@attendee.qa.test` },
    ticketCode: TICKETS[key], checkedIn: false, registeredAt: new Date(),
  })
  await reg('gone1', EVA, 'Gone One'); await reg('gone2', EVA, 'Gone Two'); await reg('legacy1', EVA, 'Legacy One')
  await reg('own1', EVA, 'Own One');   await reg('b1', EVB, 'Bee One')
}

// ── Browser helpers ──────────────────────────────────────────────────────────────
async function login(page, uid) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => {
    const el = document.querySelector('#login-email')
    return !!el && Object.keys(el).some(k => k.startsWith('__react'))
  }, null, { timeout: 120_000 })
  await page.fill('#login-email', EMAIL[uid])
  await page.fill('#login-password', PW)
  await Promise.all([
    page.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 60_000 }),
    page.click('form button[type=submit]'),
  ])
}
async function openGate(page, ev) {
  await page.goto(`${BASE}/ops/checkin/${ev}`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('button:has-text("Walk-in"), button:has-text("Scan")', { timeout: 120_000 })
  await sleep(1500)   // the hook's init: event selection, cache refresh, recovery checks
}
const idb = (page, fn, arg) => page.evaluate(async ({ fn, arg }) => {
  const open = () => new Promise((res, rej) => { const r = indexedDB.open('rd-checkin'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
  const all = (d, s) => new Promise((res, rej) => { const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
  const add = (d, s, v) => new Promise((res, rej) => { const t = d.transaction(s, 'readwrite'); t.objectStore(s).add(v); t.oncomplete = () => res(); t.onerror = () => rej(t.error) })
  const d = await open()
  try {
    if (fn === 'queue')     return await all(d, 'checkInSyncQueue')
    if (fn === 'attendees') return await all(d, 'attendees')
    if (fn === 'add')       { for (const v of arg) await add(d, 'checkInSyncQueue', v); return true }
  } finally { d.close() }
}, { fn, arg })
/** The bearer token the APP itself sends — the signed-in account's real, current credential. */
let lastBearer = null
const trackBearer = page => page.on('request', r => {
  const h = r.headers().authorization
  if (h?.startsWith('Bearer ') && r.url().includes('/api/checkin/')) lastBearer = h.slice(7)
})
const regDoc  = async key => (await db.doc(`registrations/qa-${key}`).get()).data()
const history = async key => (await db.collection(`registrations/qa-${key}/checkinHistory`).get()).docs.map(d => d.data())
const stateOf = (page, testId) => page.getAttribute(`[data-testid="${testId}"]`, 'data-state').catch(() => null)

// ── Run ──────────────────────────────────────────────────────────────────────────
const profile = mkdtempSync(join(tmpdir(), 'rd-qa-gate-'))
try {
  await seed()
  const ctx  = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1280, height: 900 } })
  const page = ctx.pages()[0] ?? await ctx.newPage()
  page.setDefaultTimeout(60_000)
  trackBearer(page)

  // ── 1. A GATE LEAD on the device; the queue holds a removed operator's and a legacy build's scans ──
  await login(page, LEAD)
  await openGate(page, EVA)
  await idb(page, 'add', [
    { ticketCode: TICKETS.gone1, registrationId: 'qa-gone1', attendeeName: 'Gone One', eventSlug: EVA, eventName: 'QA Marathon A',
      scannedAt: '2026-11-11T05:01:00.000Z', source: 'offline', status: 'pending', operatorUid: GONE, operatorName: 'Ravi' },
    { ticketCode: TICKETS.gone2, registrationId: 'qa-gone2', attendeeName: 'Gone Two', eventSlug: EVA, eventName: 'QA Marathon A',
      scannedAt: '2026-11-11T05:02:00.000Z', source: 'offline', status: 'pending', operatorUid: GONE, operatorName: 'Ravi' },
    // An OLDER build's item: no operator at all.
    { ticketCode: TICKETS.legacy1, registrationId: 'qa-legacy1', attendeeName: 'Legacy One', eventSlug: EVA, eventName: 'QA Marathon A',
      scannedAt: '2026-11-11T04:45:00.000Z', source: 'offline', status: 'pending' },
  ])
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-testid="offline-recovery"]', { timeout: 60_000 })
  await until(async () => (await stateOf(page, `recovery-operator-${EVA}`)) !== 'checking')
  check('LEAD · OfflineRecoveryPanel renders', await page.isVisible('[data-testid="offline-recovery"]'))
  check('LEAD · removed operator shows "recovery required" (no approve control)',
    await stateOf(page, `recovery-operator-${EVA}`) === 'removed-recovery-required'
      && !(await page.isVisible(`[data-testid="recovery-operator-${EVA}-approve"]`)), await stateOf(page, `recovery-operator-${EVA}`))
  check('LEAD · legacy items show "Legacy recovery required" (no approve control)',
    await stateOf(page, `recovery-legacy-${EVA}`) === 'legacy-recovery-required'
      && (await page.textContent(`[data-testid="recovery-legacy-${EVA}"]`)).includes('Legacy recovery required'))
  await page.screenshot({ path: join(SHOTS, '1-lead-recovery-required.png'), fullPage: true })

  // Unauthorized: the lead calls the approval API directly with their own real token.
  const leadTok = lastBearer
  const forced = await page.evaluate(async ({ tok, ev, gone, t }) => {
    const post = body => fetch('/api/checkin/offline-handover', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` }, body: JSON.stringify(body) })
      .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))
    return {
      named:  await post({ eventSlug: ev, originalOperatorUid: gone, reason: 'forcing it', ticketCodes: [t] }),
      legacy: await post({ eventSlug: ev, legacy: true, originalOperatorUid: null, reason: 'forcing it', ticketCodes: [t] }),
    }
  }, { tok: leadTok, ev: EVA, gone: GONE, t: TICKETS.gone1 })
  check('LEAD · direct API approval attempts are refused (403 HANDOVER_NOT_PERMITTED, both kinds)',
    forced.named.status === 403 && forced.legacy.status === 403 && forced.named.body?.error === 'HANDOVER_NOT_PERMITTED', forced)
  await sleep(2000)
  check('LEAD · nothing was synced under the lead: all 3 still pending on the device, none admitted on the server',
    (await idb(page, 'queue')).filter(i => i.status === 'pending').length === 3
      && !(await regDoc('gone1')).checkedIn && !(await regDoc('legacy1')).checkedIn)

  // ── 2. Account switch on the SAME device: lead → manager, without signing out first ──
  await login(page, MGR)
  const afterSwitch = await idb(page, 'queue')
  check('SWITCH · the account switch kept every pending scan, with its operator / event / scan time',
    afterSwitch.length === 3 && afterSwitch.every(i => i.status === 'pending')
      && afterSwitch.find(i => i.ticketCode === TICKETS.gone1)?.operatorUid === GONE
      && afterSwitch.find(i => i.ticketCode === TICKETS.legacy1)?.operatorUid === undefined
      && afterSwitch.find(i => i.ticketCode === TICKETS.gone1)?.scannedAt === '2026-11-11T05:01:00.000Z', afterSwitch)
  check('SWITCH · the transition cleared the previous account’s attendee cache', (await idb(page, 'attendees')).length === 0)

  await openGate(page, EVA)
  await page.waitForSelector(`[data-testid="recovery-operator-${EVA}-approve"]`, { timeout: 60_000 })
  check('MANAGER · removed operator offers the handover form', await stateOf(page, `recovery-operator-${EVA}`) === 'removed-approvable')
  check('MANAGER · legacy group offers the legacy handover form', await stateOf(page, `recovery-legacy-${EVA}`) === 'legacy-approvable')
  await page.screenshot({ path: join(SHOTS, '2-manager-approvable.png'), fullPage: true })

  // Reason is mandatory in the UI too.
  await page.click(`[data-testid="recovery-operator-${EVA}-approve"]`)
  check('MANAGER · approving without a reason is refused in the form',
    (await page.textContent(`[data-testid="recovery-operator-${EVA}"]`)).includes('Give a reason'))

  // ── 3. Authorized handover of the removed operator's scans ───────────────────
  await page.fill(`[data-testid="recovery-operator-${EVA}-reason"]`, 'Ravi left before the uplink came back')
  await page.click(`[data-testid="recovery-operator-${EVA}-approve"]`)
  const g1 = await until(async () => { const d = await regDoc('gone1'); const e = await regDoc('gone2'); return d.checkedIn && e.checkedIn ? [d, e] : null })
  check('HANDOVER · both scans admitted on the server', !!g1)
  if (g1) {
    const [d] = g1
    check('HANDOVER · checkedInBy = the ORIGINAL operator; the manager recorded as the syncer',
      d.checkedInBy === GONE && d.checkedInSyncedBy === MGR && typeof d.checkedInHandoverId === 'string', d)
    const ho = (await db.doc(`checkinHandovers/${d.checkedInHandoverId}`).get()).data()
    check('HANDOVER · approval record: approver, reason, timestamp, original operator, tickets',
      ho?.approvedBy === MGR && ho?.reason === 'Ravi left before the uplink came back' && !!ho?.approvedAt
        && ho?.originalOperatorUid === GONE && ho?.kind === 'removed_operator'
        && [TICKETS.gone1, TICKETS.gone2].every(t => ho.ticketCodes.includes(t)), ho)
    const [h] = await history('gone1')
    check('HANDOVER · history: operator = original, syncedBy = manager, original device scan time kept, server time separate',
      h?.operatorUid === GONE && h?.syncedByUid === MGR && h?.deviceScannedAt === '2026-11-11T05:01:00.000Z'
        && h?.handoverApprovedBy === MGR && d.checkedInAt.toMillis() > Date.parse('2026-11-11T05:01:00.000Z'), h)
  }

  // ── 4. Legacy recovery ──────────────────────────────────────────────────────
  await page.fill(`[data-testid="recovery-legacy-${EVA}-reason"]`, 'Old app version left this scan on the tablet')
  await page.click(`[data-testid="recovery-legacy-${EVA}-approve"]`)
  const l1 = await until(async () => { const d = await regDoc('legacy1'); return d.checkedIn ? d : null })
  check('LEGACY · admitted only after the explicit approval', !!l1)
  if (l1) {
    check('LEGACY · no operator invented: no checkedInBy, checkedInOperatorUnknown, manager as syncer',
      !('checkedInBy' in l1) && l1.checkedInOperatorUnknown === true && l1.checkedInSyncedBy === MGR, l1)
    const [h] = await history('legacy1')
    check('LEGACY · history: operatorUid null + operatorUnknown, original scan time kept',
      h?.operatorUid === null && h?.operatorUnknown === true && h?.syncedByUid === MGR && h?.deviceScannedAt === '2026-11-11T04:45:00.000Z', h)
  }
  await until(async () => !(await page.isVisible('[data-testid="offline-recovery"]')), 15_000)
  check('MANAGER · the recovery panel is gone once everything synced', !(await page.isVisible('[data-testid="offline-recovery"]')))
  const qAfter = await idb(page, 'queue')
  check('DEVICE · stamped items kept their original operator (and the legacy one still names none)',
    qAfter.filter(i => i.handover).every(i => (i.ticketCode === TICKETS.legacy1 ? i.operatorUid === undefined : i.operatorUid === GONE))
      && qAfter.every(i => i.status === 'synced'), qAfter)
  await page.screenshot({ path: join(SHOTS, '3-manager-after-sync.png'), fullPage: true })

  // ── 5. Event switch with an unsynced own scan (server unreachable for /scan) ─
  await page.route('**/api/checkin/scan', r => r.fulfill({ status: 503, body: '{}' }))
  await idb(page, 'add', [{ ticketCode: TICKETS.own1, registrationId: 'qa-own1', attendeeName: 'Own One', eventSlug: EVA, eventName: 'QA Marathon A',
    scannedAt: '2026-11-11T06:00:00.000Z', source: 'offline', status: 'pending', operatorUid: MGR, operatorName: 'QA mgr' }])
  await openGate(page, EVB)
  const attB = await idb(page, 'attendees')
  const qB   = await idb(page, 'queue')
  check('EVENT SWITCH · attendee cache now holds only Event B', attB.length > 0 && attB.every(a => a.eventSlug === EVB), attB.map(a => a.eventSlug))
  check('EVENT SWITCH · the unsynced Event A scan is kept (pending, own operator, original time)',
    qB.some(i => i.ticketCode === TICKETS.own1 && i.status === 'pending' && i.operatorUid === MGR && i.scannedAt === '2026-11-11T06:00:00.000Z'), qB)
  await page.unroute('**/api/checkin/scan')
  await page.reload({ waitUntil: 'domcontentloaded' })
  const own = await until(async () => { const d = await regDoc('own1'); return d.checkedIn ? d : null })
  check('EVENT SWITCH · once the server is back, the Event A scan syncs under its own operator',
    own?.checkedInBy === MGR && !('checkedInSyncedBy' in (own ?? {})), own)
  const [ownH] = await history('own1')
  check('EVENT SWITCH · history records scanner = syncer = manager, device time kept', ownH?.operatorUid === MGR && ownH?.syncedByUid === MGR
    && ownH?.deviceScannedAt === '2026-11-11T06:00:00.000Z', ownH)

  // ── 6. Walk-in through the actual UI ─────────────────────────────────────────
  await openGate(page, EVA)
  await page.click('button:has-text("Walk-in")')
  await page.waitForSelector('#wi-name')
  const keys = []
  page.on('request', r => { if (r.url().endsWith('/api/checkin/walkin') && r.method() === 'POST') keys.push(JSON.parse(r.postData() ?? '{}').idempotencyKey) })
  // The first response is LOST: the request reaches the server and commits, the browser never hears back.
  let dropNext = true
  await page.route('**/api/checkin/walkin', async r => {
    if (r.request().method() !== 'POST' || !dropNext) return r.continue()
    dropNext = false
    await r.fetch()          // delivered to the real server
    await r.abort('failed')  // …and the answer is lost
  })
  const walkEmail = `walkin.dup.${RUN}@attendee.qa.test`
  await page.fill('#wi-name', 'Walk Dup'); await page.fill('#wi-email', walkEmail)
  await page.click('button:has-text("Register and check in")')
  await page.waitForSelector('p[role="alert"]')
  check('WALK-IN · a lost response shows the network error', (await page.textContent('p[role="alert"]')).includes('Network error'))
  await page.click('button:has-text("Register and check in")')
  await page.waitForSelector('text=Registered and checked in')
  const dupRegs = await db.collection('registrations').where('attendee.email', '==', walkEmail).get()
  check('WALK-IN · resubmitting the SAME form reuses the key and creates exactly ONE registration',
    keys.length === 2 && keys[0] && keys[0] === keys[1] && dupRegs.size === 1, { keys, n: dupRegs.size })
  await page.screenshot({ path: join(SHOTS, '4-walkin-done.png'), fullPage: true })

  // Edited form after a lost response: a NEW submission, a NEW key.
  await page.click('button:has-text("Register another")')
  await page.waitForSelector('#wi-name')
  keys.length = 0; dropNext = true
  await page.fill('#wi-name', 'Walk Edit'); await page.fill('#wi-email', `walkin.edit1.${RUN}@attendee.qa.test`)
  await page.click('button:has-text("Register and check in")')
  await page.waitForSelector('p[role="alert"]')
  await page.fill('#wi-email', `walkin.edit2.${RUN}@attendee.qa.test`)
  await page.click('button:has-text("Register and check in")')
  await page.waitForSelector('text=Registered and checked in')
  check('WALK-IN · an EDITED form is a new submission with a NEW key', keys.length === 2 && keys[0] !== keys[1], keys)
  const e1 = await db.collection('registrations').where('attendee.email', '==', `walkin.edit1.${RUN}@attendee.qa.test`).get()
  const e2 = await db.collection('registrations').where('attendee.email', '==', `walkin.edit2.${RUN}@attendee.qa.test`).get()
  check('WALK-IN · …so each version is its own registration (the lost first one did commit)', e1.size === 1 && e2.size === 1, { e1: e1.size, e2: e2.size })

  // ── 7. Sign-out keeps nothing sensitive and loses nothing unsynced ───────────
  await page.route('**/api/checkin/scan', r => r.fulfill({ status: 503, body: '{}' }))
  await idb(page, 'add', [{ ticketCode: TICKETS.b1, registrationId: 'qa-b1', attendeeName: 'Bee One', eventSlug: EVB, eventName: 'QA Marathon B',
    scannedAt: '2026-11-11T07:00:00.000Z', source: 'offline', status: 'pending', operatorUid: MGR }])
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' })
  const profileBtn = await page.waitForSelector('[aria-label="Open profile menu"]', { timeout: 120_000 }).catch(() => null)
  if (!profileBtn) {
    await page.screenshot({ path: join(SHOTS, 'debug-dashboard.png'), fullPage: true })
    throw new Error(`no profile menu at ${page.url()}`)
  }
  await profileBtn.click()
  await page.click('button:has-text("Sign out")')
  await until(async () => (await idb(page, 'attendees')).length === 0, 15_000)
  const qOut = await idb(page, 'queue')
  check('SIGN-OUT · attendee cache cleared (completed by the next page load even though sign-out navigated at once)',
    (await idb(page, 'attendees')).length === 0)
  check('SIGN-OUT · the account marker went with it', !(await page.evaluate(() => new Promise(res => {
    const r = indexedDB.open('rd-checkin'); r.onsuccess = () => { const q = r.result.transaction('meta').objectStore('meta').getAll(); q.onsuccess = () => { res(q.result.length > 0); r.result.close() } }
  }))))
  check('SIGN-OUT · the unsynced scan survives sign-out', qOut.some(i => i.ticketCode === TICKETS.b1 && i.status === 'pending' && i.operatorUid === MGR), qOut)

  await ctx.close()
} catch (err) {
  console.error('ERROR', err)
  failures++
} finally {
  // Chromium may still hold a cache journal for a moment after closing.
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }) } catch { /* temp dir */ }
}
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
