// Team Registration 2.0 · Phase 6 — OFFLINE individual member check-in through the REAL app, in REAL Chromium with
// REAL IndexedDB (two persistent profiles = two gate devices), against the Firebase emulators.
//
//   node node_modules/dotenv-cli/cli.js -e .env.emulator -- npx tsx scripts/qa/teamMembersOfflineBrowserQa.ts <shotsDir>
//
// Prerequisites (local only): Auth + Firestore emulators on 127.0.0.1:9099 / 8080, the app on http://localhost:3187
// under .env.emulator. Refuses to run otherwise. Members come from the REAL Phase 1 creation and Phase 3 migration;
// the operator removal uses the REAL team service. Network loss is Chromium's own offline emulation. Every outcome is
// checked in Firestore. The teamMembersV2 flag is switched in the EMULATOR's stored config only, and left OFF.

import { chromium, type BrowserContext, type Page } from 'playwright-core'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROJECT = process.env.GCLOUD_PROJECT ?? ''
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !PROJECT.startsWith('demo-')) {
  console.error('Refusing: emulators + demo- project only.'); process.exit(2)
}
const BASE = 'http://localhost:3187'
const SHOTS = process.argv[2] ?? join(tmpdir(), 'rd-tmoff-shots')
mkdirSync(SHOTS, { recursive: true })
const OWNER = 'tmoff-owner', LEAD = 'tmoff-lead', LEAD2 = 'tmoff-lead2', MGR = 'tmoff-mgr'
const EMAIL: Record<string, string> = { [OWNER]: 'tmoff-owner@qa.test', [LEAD]: 'tmoff-lead@qa.test', [LEAD2]: 'tmoff-lead2@qa.test', [MGR]: 'tmoff-mgr@qa.test' }
const PW = 'Tmoff-Passw0rd-1'
const EVA = 'tmoff-relay-a', EVB = 'tmoff-relay-b'

let failures = 0
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  → ${JSON.stringify(detail)?.slice(0, 700)}`}`)
  if (!ok) failures++
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until<T>(fn: () => Promise<T>, ms = 30_000): Promise<T> {
  const t = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(300) }
}
type Json = Record<string, unknown>

async function main() {
  const { adminDb, adminAuth } = await import('@/lib/firebase/admin')
  const { Timestamp } = await import('firebase-admin/firestore')
  const setFlag = (on: boolean) => adminDb.doc('system/businessConfiguration').set({ featureFlags: { teamMembersV2: on } }, { merge: true })
  const reg = async (id: string) => (await adminDb.doc(`registrations/${id}`).get()).data() as Json
  const mem = async (id: string, k: number) => (await adminDb.doc(`registrationMembers/${id}_m${k}`).get()).data() as Json
  const mstate = async (id: string, k: number) => ((await mem(id, k)).checkin as Json).state as string
  const hist = async (id: string) => (await adminDb.collection(`registrations/${id}/checkinHistory`).get()).docs.map(d => d.data() as Json)

  // ── Seed ──────────────────────────────────────────────────────────────────────
  for (const uid of [OWNER, LEAD, LEAD2, MGR]) {
    await adminAuth.deleteUser(uid).catch(() => {})
    await adminAuth.createUser({ uid, email: EMAIL[uid], password: PW, emailVerified: true, displayName: uid.replace('tmoff-', 'QA ') })
    await adminDb.doc(`users/${uid}`).set({ name: uid.replace('tmoff-', 'QA '), email: EMAIL[uid], role: 'organizer', createdAt: new Date() })
  }
  for (const d of (await adminDb.collection('checkinHandovers').where('workspaceUid', '==', OWNER).get()).docs) await d.ref.delete()
  const passes = [{ id: 'p-relay', name: 'Relay team', price: 0, unlimited: true, status: 'active' }]
  for (const ev of [EVA, EVB]) {
    const shape = { eventDetails: { seo: { urlSlug: ev }, info: { name: ev === EVA ? 'Kochi Relay A' : 'Kochi Relay B' } }, registrationForm: { fields: [], registrationRules: {} }, pricing: { passes } }
    await adminDb.doc(`users/${OWNER}/eventDrafts/${ev}`).set({ status: 'published', ...shape })
    await adminDb.doc(`events/${ev}`).set({ uid: OWNER, draftId: ev, lifecycleStatus: 'published', ...shape })
    await adminDb.doc(`identifierConfigs/${ev}`).set({ eventSlug: ev, enabled: false })
    await adminDb.doc(`registrationCounters/${ev}`).set({ eventSlug: ev, totalCount: 0, passCounts: {}, statsVersion: 2 })
    for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', ev).get()).docs) {
      for (const x of (await d.ref.collection('checkinHistory').get()).docs) await x.ref.delete()
      await d.ref.delete()
    }
    for (const d of (await adminDb.collection('registrationMembers').where('eventSlug', '==', ev).get()).docs) await d.ref.delete()
  }
  const teamRow = (uid: string, role: string, perms: string[]) => adminDb.doc(`teamMembers/tmoff-m-${uid}`).set({
    organizerUid: OWNER, memberUid: uid, email: EMAIL[uid], role, permissions: perms, eventIds: [], status: 'active',
    invitedBy: OWNER, invitedAt: new Date(), acceptedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), inviteToken: null,
  })
  await teamRow(LEAD, 'checkin_lead', ['checkin', 'walkin'])
  await teamRow(LEAD2, 'checkin_lead', ['checkin', 'walkin'])
  await teamRow(MGR, 'manager', ['events', 'registrations', 'checkin', 'walkin', 'participants'])

  await setFlag(true)
  const { createRegistration } = await import('@/lib/firebase/firestore/registrations')
  const mk = async (ev: string, lead: string, team?: { name: string; members: string[] }) => (await createRegistration({
    eventSlug: ev, passId: 'p-relay', passName: 'Relay team', passCapacity: null, eventName: ev === EVA ? 'Kochi Relay A' : 'Kochi Relay B', organizerUid: OWNER,
    attendee: { name: lead, email: `${lead.toLowerCase().replace(/\s+/g, '.')}@example.in` }, approvalMode: 'auto',
    ...(team ? { team: { name: team.name, members: team.members.map(name => ({ name })), size: team.members.length + 1 } } : {}),
  })).registrationId
  const rockets = await mk(EVA, 'Asha Kumar', { name: 'Rockets', members: ['José Ortega', 'Bala Raman', 'Chen Li', 'Divya Nair'] })
  const comets  = await mk(EVA, 'Carl Mehta', { name: 'Comets', members: ['Cara Joseph', 'Kiran Rao'] })
  const fresh   = await mk(EVA, 'Farah Iqbal', { name: 'Falcons', members: ['Femi Adu'] })
  const bees    = await mk(EVB, 'Bina Shah', { name: 'Bees', members: ['Boris Lee'] })
  const legacy = `${EVA}-legacy-novas`
  await adminDb.doc(`registrations/${legacy}`).set({ organizerUid: OWNER, eventSlug: EVA, passId: 'p-relay', passName: 'Relay team', status: 'confirmed', paymentStatus: 'not_required',
    attendee: { name: 'Nina Varghese', email: 'nina@example.in' }, ticketCode: 'RD-TMOFNOV1', registrationType: 'team', eventName: 'Kochi Relay A',
    team: { name: 'Novas', members: [{ name: 'Noel Thomas' }, { name: 'Nadia Khan' }], size: 3 },
    checkedIn: true, checkedInAt: Timestamp.fromMillis(Date.UTC(2026, 10, 2, 6, 45)), checkedInBy: 'tmoff-old-gate', checkedInSource: 'qr', registeredAt: new Date(), updatedAt: new Date() })
  await adminDb.doc('ticketCodeClaims/RD-TMOFNOV1').set({ registrationId: legacy, eventSlug: EVA })
  const { migrateEventTeamMembers } = await import('@/lib/registrations/teamMembersMigration')
  await migrateEventTeamMembers({ eventSlug: EVA, execute: true, actor: 'browser-qa' })
  // An UNMIGRATED team: a legacy team booking written after the migration ran (no member docs, no claims for members).
  const owls = `${EVA}-legacy-owls`
  await adminDb.doc(`registrations/${owls}`).set({ organizerUid: OWNER, eventSlug: EVA, passId: 'p-relay', passName: 'Relay team', status: 'confirmed', paymentStatus: 'not_required',
    attendee: { name: 'Omar Iqbal', email: 'omar@example.in' }, ticketCode: 'RD-TMOFOWL1', registrationType: 'team', eventName: 'Kochi Relay A',
    team: { name: 'Owls', members: [{ name: 'Olivia Das' }], size: 2 }, checkedIn: false, registeredAt: new Date(), updatedAt: new Date() })
  await adminDb.doc('ticketCodeClaims/RD-TMOFOWL1').set({ registrationId: owls, eventSlug: EVA })
  const solo = await mk(EVA, 'Sofia Solo')                                               // individual
  const C = {
    r1: (await reg(rockets)).ticketCode as string, r2: (await mem(rockets, 2)).ticketCode as string, r3: (await mem(rockets, 3)).ticketCode as string,
    r4: (await mem(rockets, 4)).ticketCode as string, r5: (await mem(rockets, 5)).ticketCode as string,
    c1: (await reg(comets)).ticketCode as string, c2: (await mem(comets, 2)).ticketCode as string, c3: (await mem(comets, 3)).ticketCode as string,
    f1: (await reg(fresh)).ticketCode as string, f2: (await mem(fresh, 2)).ticketCode as string,
    b2: (await mem(bees, 2)).ticketCode as string,
    n2: (await mem(legacy, 2)).ticketCode as string, solo: (await reg(solo)).ticketCode as string, owls: (await reg(owls)).ticketCode as string,
  }

  // The app server caches the config for 60 s; a previous run leaves the flag OFF. Let it see ON before any request.
  await sleep(61_000)

  // ── Browser helpers ───────────────────────────────────────────────────────────
  const profiles: string[] = []
  const contexts: BrowserContext[] = []
  async function device(profile?: string): Promise<{ ctx: BrowserContext; page: Page; profile: string }> {
    const p = profile ?? mkdtempSync(join(tmpdir(), 'rd-tmoff-'))
    if (!profile) profiles.push(p)
    const ctx = await chromium.launchPersistentContext(p, { headless: true, viewport: { width: 1360, height: 900 } })
    contexts.push(ctx)
    const page = ctx.pages()[0] ?? await ctx.newPage()
    page.setDefaultTimeout(120_000)
    return { ctx, page, profile: p }
  }
  async function login(page: Page, uid: string) {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => { const el = document.querySelector('#login-email'); return !!el && Object.keys(el).some(k => k.startsWith('__react')) }, null, { timeout: 180_000 })
    await page.fill('#login-email', EMAIL[uid]); await page.fill('#login-password', PW)
    await Promise.all([page.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 120_000 }), page.click('form button[type=submit]')])
  }
  async function openGate(page: Page, ev: string) {
    await page.goto(`${BASE}/ops/checkin/${ev}`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[role=tab]:has-text("Ticket code")', { timeout: 180_000 }).catch(async e => {
      await page.screenshot({ path: join(SHOTS, `debug-gate-${Date.now()}.png`), fullPage: true }).catch(() => {})
      console.log('GATE DID NOT OPEN at', page.url(), '\n', (await page.locator('body').innerText().catch(() => '')).slice(0, 800))
      throw e
    })
    await sleep(1500)
  }
  const idb = (page: Page, store: 'checkInSyncQueue' | 'attendees' | 'meta') => page.evaluate(async (s) => {
    const d = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open('rd-checkin'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
    try { return await new Promise<Json[]>((res, rej) => { const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => res(r.result as Json[]); r.onerror = () => rej(r.error) }) }
    finally { d.close() }
  }, store)
  const cacheReady = (page: Page, ev: string) => until(async () => (await idb(page, 'attendees')).some(a => a.eventSlug === ev && a.member), 60_000)
  async function manual(page: Page) {
    if (!(await page.isVisible('#ci-ticket'))) await page.locator('[role=tab]:has-text("Ticket code")').first().click()
    await page.waitForSelector('#ci-ticket')
  }
  /** Enter a code at the gate (offline: straight to the device's offline path) and return the outcome card text. */
  async function enter(page: Page, code: string): Promise<string> {
    await manual(page)
    await page.fill('#ci-ticket', code)
    await page.click('button:has-text("Find attendee")')
    await page.waitForSelector('section[role=status]', { timeout: 30_000 })
    const t = await page.locator('section[role=status]').first().innerText()
    // The card's label is CSS-uppercased ("QUEUED — NOT YET CONFIRMED"); compare in lower case.
    return t.toLowerCase()
  }
  const next = async (page: Page) => { await page.locator('section[role=status] button:has-text("Next attendee")').first().click(); await page.waitForSelector('#ci-ticket') }
  const queueFor = async (page: Page, code: string) => (await idb(page, 'checkInSyncQueue')).filter(i => i.ticketCode === code)
  const chipStates = (page: Page) => page.$$eval('[data-testid="offline-scan"]', els => els.map(e => [(e.textContent ?? '').slice(0, 60), e.getAttribute('data-state')]))
  const blockScan = (page: Page) => page.route('**/api/checkin/scan', r => r.abort('failed'))
  const unblockScan = (page: Page) => page.unroute('**/api/checkin/scan')

  try {
    // ═══ 1. Device A (gate lead) caches the event online, then loses the network ═══
    const A = await device()
    await login(A.page, LEAD)
    await openGate(A.page, EVA)
    check('CACHE · the device holds members’ own tickets for this event', !!await cacheReady(A.page, EVA))
    const att = await idb(A.page, 'attendees')
    const lead = att.find(a => a.ticketCode === C.r1)
    check('CACHE · the leader’s code is member 1 (never a whole-booking entry); m3 is its own ticket',
      (lead?.member as Json)?.memberIndex === 1 && (att.find(a => a.ticketCode === C.r3)?.member as Json)?.memberIndex === 3
        && att.filter(a => a.registrationId === rockets).every(a => a.member), lead)

    await A.ctx.setOffline(true)
    await A.page.waitForSelector('text=Offline. Scans are checked against')
    const q3 = await enter(A.page, C.r3)
    check('OFFLINE MEMBER · queued, named, team position + booking, "only this team member"',
      q3.includes('queued') && q3.includes('bala raman') && q3.includes('rockets · member 3 of 5') && q3.includes(`booking ${C.r1.toLowerCase()}`)
        && q3.includes('offline individual check-in — only this team member'), q3)
    await A.page.screenshot({ path: join(SHOTS, '1-offline-member-queued.png') })
    const [item3] = await queueFor(A.page, C.r3)
    check('QUEUE · member id, booking, event, organizer, team, position, original operator, device time, key, device, gate session, source',
      item3?.memberId === `${rockets}_m3` && item3?.registrationId === rockets && item3?.eventSlug === EVA && item3?.organizerUid === OWNER
        && item3?.teamName === 'Rockets' && item3?.memberIndex === 3 && item3?.teamSize === 5 && item3?.bookingRef === C.r1
        && item3?.operatorUid === LEAD && typeof item3?.scannedAt === 'string' && /^[0-9a-f-]{36}$/.test(String(item3?.idempotencyKey))
        && typeof item3?.deviceId === 'string' && typeof item3?.gateSessionId === 'string' && item3?.source === 'offline' && item3?.status === 'pending', item3)
    check('SERVER · nothing admitted while offline', (await mstate(rockets, 3)) === 'not_checked_in')
    await next(A.page)

    const dup = await enter(A.page, C.r3)
    check('DUPLICATE (same device) · "already checked in", member named, nothing queued again',
      dup.includes('already checked in') && dup.includes('member 3 of 5') && (await queueFor(A.page, C.r3)).length === 1, dup)
    await A.page.screenshot({ path: join(SHOTS, '2-offline-member-duplicate.png') })
    await next(A.page)

    const l1 = await enter(A.page, C.r1)
    check('LEADER offline · the booking code queues member 1 only', l1.includes('member 1 of 5') && l1.includes('asha kumar'), l1)
    await next(A.page)
    await enter(A.page, C.r2); await next(A.page)
    const lg = await enter(A.page, C.n2)
    check('LEGACY GROUP offline · "already", admitted with the team before individual check-in; nothing queued',
      lg.includes('already checked in') && lg.includes('admitted with the team before individual check-in existed') && (await queueFor(A.page, C.n2)).length === 0, lg)
    await next(A.page)
    const so = await enter(A.page, C.solo)
    check('INDIVIDUAL offline · queued exactly as before (no team line)', so.includes('queued') && so.includes('sofia solo') && !/member \d+ of/.test(so), so)
    await next(A.page)
    const ow = await enter(A.page, C.owls)
    check('UNMIGRATED team offline · queued booking-level as before', ow.includes('queued') && ow.includes('omar iqbal') && !/member \d+ of/.test(ow), ow)
    await next(A.page)
    const list1 = await chipStates(A.page)
    check('LIST · every offline scan listed as "Pending sync", members with their team line',
      list1.length === 5 && list1.every(([, s]) => s === 'pending'), list1)
    await A.page.screenshot({ path: join(SHOTS, '3-offline-list-pending.png'), fullPage: true })

    // ═══ 2. Browser restart while scans are pending ═══
    await A.ctx.close()
    const A2 = await device(A.profile)
    await blockScan(A2.page)        // the uplink is back for pages, but the check-in server is unreachable
    // The app keeps a sign-in for the browser SESSION unless "Remember me" is ticked, so a restart signs the operator
    // out: they sign in again, and their pending scans must still be there, still theirs.
    await login(A2.page, LEAD)
    await openGate(A2.page, EVA)
    const qr = await idb(A2.page, 'checkInSyncQueue')
    check('RESTART · all 5 pending scans survived the browser restart, unchanged (operator, device time, key)',
      qr.length === 5 && qr.every(i => i.status === 'pending' && i.operatorUid === LEAD)
        && qr.find(i => i.ticketCode === C.r3)?.idempotencyKey === item3.idempotencyKey && qr.find(i => i.ticketCode === C.r3)?.scannedAt === item3.scannedAt, qr)
    await until(async () => (await chipStates(A2.page)).length === 5, 20_000)
    check('RESTART · still listed as pending (a failed sync never drops a scan)', (await chipStates(A2.page)).every(([, s]) => s === 'pending'))

    // ═══ 3. Network recovery → sync ═══
    await unblockScan(A2.page)
    await A2.page.click('button:has-text("Sync now")')
    await until(async () => (await mstate(rockets, 3)) === 'checked_in' && (await mstate(rockets, 2)) === 'checked_in' && (await reg(solo)).checkedIn === true, 45_000)
    const m3 = (await mem(rockets, 3)).checkin as Json & { at: { toMillis(): number } }
    check('SYNC · member admitted, ORIGINAL operator, device scan time kept apart from server time, same key / device / gate',
      m3.state === 'checked_in' && m3.by === LEAD && m3.syncedBy === LEAD && m3.deviceScannedAt === item3.scannedAt
        && m3.at.toMillis() >= Date.parse(String(item3.scannedAt)) && m3.idempotencyKey === item3.idempotencyKey
        && m3.deviceId === item3.deviceId && m3.gateSessionId === item3.gateSessionId, m3)
    check('SYNC · only the scanned members are in: m1, m2, m3 — m4, m5 not; booking not checked in as a whole',
      (await mstate(rockets, 4)) === 'not_checked_in' && (await mstate(rockets, 5)) === 'not_checked_in' && (await mstate(rockets, 1)) === 'checked_in'
        && (await reg(rockets)).checkedIn === false && ((await reg(rockets)).memberCheckin as Json)?.admitted === 3, await reg(rockets))
    const h3 = (await hist(rockets)).find(e => e.memberId === `${rockets}_m3`)
    check('HISTORY · member entry with operator, syncer, device time, key, device, gate session',
      h3?.scope === 'member' && h3?.operatorUid === LEAD && h3?.syncedByUid === LEAD && h3?.method === 'offline' && h3?.deviceScannedAt === item3.scannedAt
        && h3?.idempotencyKey === item3.idempotencyKey && h3?.gateSessionId === item3.gateSessionId, h3)
    check('SYNC · individual and unmigrated bookings admitted booking-level as before',
      (await reg(solo)).checkedIn === true && (await reg(owls)).checkedIn === true && !(await reg(owls)).memberCheckin)
    check('LEGACY · untouched by the whole run', ((await mem(legacy, 2)).checkin as Json).state === 'legacy_group' && (await hist(legacy)).length === 0)
    await until(async () => (await chipStates(A2.page)).every(([, s]) => s === 'synced'), 20_000)
    check('LIST · every scan now "Synced"', (await chipStates(A2.page)).every(([, s]) => s === 'synced'), await chipStates(A2.page))
    await A2.page.screenshot({ path: join(SHOTS, '4-after-sync.png'), fullPage: true })

    // ═══ 4. The same member scanned offline on TWO devices ═══
    const B = await device()
    await login(B.page, LEAD2)
    await openGate(B.page, EVA)
    await cacheReady(B.page, EVA)
    await A2.ctx.setOffline(true); await B.ctx.setOffline(true)
    await A2.page.waitForSelector('text=Offline. Scans are checked against'); await B.page.waitForSelector('text=Offline. Scans are checked against')
    const a4 = await enter(A2.page, C.r4); await next(A2.page)
    const b4 = await enter(B.page, C.r4); await next(B.page)
    check('TWO DEVICES · both queue the same member offline', a4.includes('queued') && b4.includes('queued'), [a4, b4])
    await A2.ctx.setOffline(false)
    await until(async () => (await mstate(rockets, 4)) === 'checked_in', 45_000)
    await B.ctx.setOffline(false)
    const bItem = await until(async () => { const [i] = await queueFor(B.page, C.r4); return i?.status === 'synced' ? i : null }, 45_000)
    check('TWO DEVICES · the second device’s scan settles as a DUPLICATE (not admitted twice, not a conflict)',
      bItem?.syncResult === 'duplicate' && (await hist(rockets)).filter(e => e.memberId === `${rockets}_m4`).length === 1, bItem)
    const m4 = (await mem(rockets, 4)).checkin as Json
    check('TWO DEVICES · the first admission stands: device A’s operator and key', m4.by === LEAD && m4.idempotencyKey === (await queueFor(A2.page, C.r4))[0]?.idempotencyKey, m4)
    await until(async () => (await chipStates(B.page)).some(([, s]) => s === 'duplicate'), 20_000)
    check('LIST (device B) · shown as "Already checked in"', (await B.page.locator('[data-testid="offline-scan"][data-state="duplicate"]').innerText()).includes('Already checked in'))
    await B.page.screenshot({ path: join(SHOTS, '5-device-b-duplicate.png'), fullPage: true })

    // ═══ 5. Event switch while a member scan is pending ═══
    await A2.ctx.setOffline(true)
    await enter(A2.page, C.c2); await next(A2.page)
    await blockScan(A2.page)
    await A2.ctx.setOffline(false)
    await openGate(A2.page, EVB)
    const qB = await idb(A2.page, 'checkInSyncQueue')
    const attB = await idb(A2.page, 'attendees')
    check('EVENT SWITCH · the cache now holds only Event B; the pending Event A member scan is kept with ITS event',
      attB.length > 0 && attB.every(a => a.eventSlug === EVB) && qB.some(i => i.ticketCode === C.c2 && i.status === 'pending' && i.eventSlug === EVA && i.memberId === `${comets}_m2`), qB)
    await unblockScan(A2.page)
    await A2.page.reload({ waitUntil: 'domcontentloaded' })
    await until(async () => (await mstate(comets, 2)) === 'checked_in', 45_000)
    check('EVENT SWITCH · synced to Event A from Event B’s gate, as that member only',
      ((await mem(comets, 2)).checkin as Json).eventSlug === EVA && (await mstate(comets, 1)) === 'not_checked_in')
    check('EVENT B · its own member untouched', ((await mem(bees, 2)).checkin as Json).state === 'not_checked_in')

    // ═══ 6. Account switch with a pending scan ═══
    await openGate(A2.page, EVA)
    await cacheReady(A2.page, EVA)
    await A2.ctx.setOffline(true)
    await enter(A2.page, C.c3); await next(A2.page)
    await blockScan(A2.page)
    await A2.ctx.setOffline(false)
    await login(A2.page, MGR)
    await unblockScan(A2.page)
    await openGate(A2.page, EVA)
    await sleep(4000)
    const qSwitch = (await queueFor(A2.page, C.c3))[0]
    check('ACCOUNT SWITCH · the lead’s pending scan is kept (pending, still the lead’s) and NOT replayed by the manager',
      qSwitch?.status === 'pending' && qSwitch?.operatorUid === LEAD && (await mstate(comets, 3)) === 'not_checked_in', qSwitch)
    // The panel asks the server where that operator stands; wait for the answer rather than reading "checking".
    const rec = await until(async () => {
      const s = await A2.page.getAttribute(`[data-testid="recovery-operator-${EVA}"]`, 'data-state').catch(() => null)
      return s && s !== 'checking' ? s : null
    }, 30_000)
    check('ACCOUNT SWITCH · shown to the manager as another operator’s scan, kept for them (no handover for an active operator)', rec === 'kept-for-operator', rec)
    await A2.page.screenshot({ path: join(SHOTS, '6-account-switch-kept.png'), fullPage: true })
    await login(A2.page, LEAD)
    await openGate(A2.page, EVA)
    await until(async () => (await mstate(comets, 3)) === 'checked_in', 45_000)
    const c3 = (await mem(comets, 3)).checkin as Json
    check('ACCOUNT SWITCH · back as the lead, it syncs under the lead (never the manager)', c3.by === LEAD && c3.syncedBy === LEAD, c3)

    // ═══ 7. Operator removed with a pending scan → manager handover ═══
    await B.ctx.setOffline(true)
    await enter(B.page, C.c1); await next(B.page)
    await blockScan(B.page)
    await B.ctx.setOffline(false)
    const { removeMember } = await import('@/lib/team/service')
    const removed = await removeMember({ organizerUid: OWNER, ownerUid: OWNER, callerUid: OWNER, memberId: `tmoff-m-${LEAD2}` })
    await until(async () => !(await adminDb.collection('teamAuditLogs').where('organizerUid', '==', OWNER).where('action', '==', 'team.removed').where('metadata.memberUid', '==', LEAD2).get()).empty, 10_000)
    check('REMOVAL · the second gate lead is removed through the real team service', removed.ok === true, removed)
    await login(B.page, MGR)
    await unblockScan(B.page)
    await openGate(B.page, EVA)
    await B.page.waitForSelector(`[data-testid="recovery-operator-${EVA}-approve"]`, { timeout: 60_000 })
    check('REMOVAL · the manager is offered the handover for the removed operator’s member scan',
      (await B.page.getAttribute(`[data-testid="recovery-operator-${EVA}"]`, 'data-state')) === 'removed-approvable')
    await B.page.fill(`[data-testid="recovery-operator-${EVA}-reason"]`, 'Lead two left before the uplink returned')
    await B.page.click(`[data-testid="recovery-operator-${EVA}-approve"]`)
    await until(async () => (await mstate(comets, 1)) === 'checked_in', 45_000)
    const c1 = (await mem(comets, 1)).checkin as Json
    check('HANDOVER · member 1 admitted as the ORIGINAL (removed) operator, the manager recorded as syncer, under the approval',
      c1.by === LEAD2 && c1.syncedBy === MGR && typeof c1.handoverId === 'string', c1)
    const hc1 = (await hist(comets)).find(e => e.memberId === `${comets}_m1`)
    check('HANDOVER · history keeps operator / syncer / approver / device time apart', hc1?.operatorUid === LEAD2 && hc1?.syncedByUid === MGR && hc1?.handoverApprovedBy === MGR && typeof hc1?.deviceScannedAt === 'string', hc1)
    check('COMETS · all three members in → the booking completes once', (await reg(comets)).checkedIn === true && (await reg(comets)).checkedInSource === 'members')
    await B.page.screenshot({ path: join(SHOTS, '7-handover-synced.png'), fullPage: true })

    // ═══ 8. Feature flag OFF ═══
    await setFlag(false)
    await sleep(61_000)   // the server's config cache
    await login(A2.page, LEAD)
    await openGate(A2.page, EVA)
    await until(async () => (await idb(A2.page, 'attendees')).some(a => a.eventSlug === EVA), 30_000)
    await sleep(2000)
    const attOff = await idb(A2.page, 'attendees')
    check('FLAG OFF · the cache holds no member tickets', attOff.length > 0 && !attOff.some(a => a.member), attOff.filter(a => a.member).length)
    await A2.ctx.setOffline(true)
    const nf = await enter(A2.page, C.f2)
    check('FLAG OFF · a member’s own code is not a ticket offline', nf.includes('ticket not found'), nf)
    await next(A2.page)
    const fl = await enter(A2.page, C.f1)
    check('FLAG OFF · the lead’s code queues the booking as before (no member line)', fl.includes('queued') && !/member \d+ of/.test(fl), fl)
    await A2.page.screenshot({ path: join(SHOTS, '8-flag-off.png') })
    await next(A2.page)
    await A2.ctx.setOffline(false)
    await until(async () => (await reg(fresh)).checkedIn === true, 45_000)
    check('FLAG OFF · synced booking-level, members untouched', (await reg(fresh)).checkedIn === true && (await mstate(fresh, 1)) === 'not_checked_in' && (await mstate(fresh, 2)) === 'not_checked_in')

    // Phone width.
    await A2.page.setViewportSize({ width: 390, height: 844 })
    await sleep(500)
    check('PHONE (390 px) · the gate with the offline scan list fits without horizontal scroll',
      !(await A2.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)))
    await A2.page.screenshot({ path: join(SHOTS, '9-phone.png'), fullPage: true })
  } catch (err) {
    console.error('ERROR', err)
    failures++
  } finally {
    for (const c of contexts) await c.close().catch(() => {})
    for (const p of profiles) { try { rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }) } catch { /* temp */ } }
    await setFlag(false)
  }
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}
main().catch(err => { console.error(err); process.exit(1) })
