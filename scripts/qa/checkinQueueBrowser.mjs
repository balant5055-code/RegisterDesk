// RD-CHECKIN-AUDIT Gap B — the offline queue in a REAL browser (Chromium, real IndexedDB, real restarts).
//
//   node scripts/qa/checkinQueueBrowser.mjs
//
// Bundles the production modules lib/checkin/offlineDb.ts + lib/checkin/offlineSync.ts (esbuild), serves
// them from a private origin inside Playwright (no app server, no network, no Firebase), and drives the
// queue through: offline scans → event switch → sign-out → browser restart → another account → refused
// replay → handover stamp → sync (with a retryable failure and a duplicate) → original operator recovery.
// The SERVER side of the handover is proven against Firestore in tests/emulator/checkinGapsAB.emu.test.ts;
// here `postScan` is a recorder, so what is verified is what the device stores and sends.
//
// Exit code 0 = every check passed. Leaves nothing behind (temp profile deleted).

import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root   = resolve(import.meta.dirname, '..', '..')
const ORIGIN = 'http://rd-qa.invalid'

const entry = `
  import * as db from '@/lib/checkin/offlineDb'
  import * as sync from '@/lib/checkin/offlineSync'
  window.__q = { ...db, ...sync }
`
const bundle = (await build({
  stdin: { contents: entry, resolveDir: root, loader: 'ts' },
  bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022',
  alias: { '@': root }, logLevel: 'silent',
})).outputFiles[0].text

const profile = mkdtempSync(join(tmpdir(), 'rd-qa-idb-'))
let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  → ${JSON.stringify(detail)}`}`)
  if (!ok) failures++
}

async function open() {
  const ctx = await chromium.launchPersistentContext(profile, { headless: true })
  await ctx.route(`${ORIGIN}/**`, route => route.request().url().endsWith('/q.js')
    ? route.fulfill({ contentType: 'text/javascript', body: bundle })
    : route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>q</title><script src="/q.js"></script>' }))
  const page = ctx.pages()[0] ?? await ctx.newPage()
  await page.goto(`${ORIGIN}/`)
  await page.waitForFunction(() => !!window.__q)
  return { ctx, page }
}

/**
 * runOfflineSync as `operatorUid` in the page, with a scripted server. Returns the outcome and the bodies the
 * device sent.
 */
const syncAs = (page, operatorUid, answers) => page.evaluate(async ({ operatorUid, answers }) => {
  const q = window.__q
  const sent = []
  const out = await q.runOfflineSync({
    operatorUid,
    store: { list: () => q.getQueue(), update: (id, patch) => q.updateQueueItem(id, patch) },
    getToken: async () => 'tok',
    postScan: async (body) => {
      sent.push(body)
      const a = answers.shift() ?? { status: 200, body: { success: true, alreadyCheckedIn: false } }
      return { status: a.status, json: async () => a.body }
    },
    now: () => new Date().toISOString(),
  })
  return { out, sent }
}, { operatorUid, answers })

const queue = page => page.evaluate(() => window.__q.getQueue())

try {
  // ── 1. Operator "gone" scans offline at two events ────────────────────────────
  let { ctx, page } = await open()
  await page.evaluate(async () => {
    const q = window.__q
    await q.setCurrentEvent('ev-a')
    await q.replaceAttendees('ev-a', [{ registrationId: 'r1', ticketCode: 'RD-A1', attendeeName: 'Asha', passName: 'G',
      eventSlug: 'ev-a', status: 'confirmed', paymentStatus: 'paid', checkedIn: false, checkedInAt: null }])
    const base = { source: 'offline', status: 'pending', operatorUid: 'gone', operatorName: 'Ravi' }
    await q.enqueue({ ...base, ticketCode: 'RD-A1', registrationId: 'r1', attendeeName: 'Asha', eventSlug: 'ev-a', eventName: 'Event A', scannedAt: '2026-11-11T05:01:00.000Z' })
    await q.enqueue({ ...base, ticketCode: 'RD-A2', registrationId: 'r2', attendeeName: 'Bala', eventSlug: 'ev-a', eventName: 'Event A', scannedAt: '2026-11-11T05:02:00.000Z' })
    await q.enqueue({ ...base, ticketCode: 'RD-B1', registrationId: 'r3', attendeeName: 'Chen', eventSlug: 'ev-b', eventName: 'Event B', scannedAt: '2026-11-11T05:03:00.000Z' })
    await q.enqueue({ ...base, ticketCode: 'RD-A9', registrationId: 'r9', attendeeName: 'Done', eventSlug: 'ev-a', scannedAt: '2026-11-11T04:00:00.000Z', status: 'synced' })
  })
  check('4 queue items written to IndexedDB', (await queue(page)).length === 4)

  // ── 2. Event switch: the attendee cache goes, unsynced scans stay ─────────────
  await page.evaluate(() => window.__q.setCurrentEvent('ev-b'))
  let q = await queue(page)
  check('event switch clears the attendee cache', await page.evaluate(() => window.__q.countAttendees()) === 0)
  check('event switch keeps all 3 pending scans (prunes only the synced one)',
    q.length === 3 && q.every(i => i.status === 'pending'), q)

  // ── 3. Sign-out ───────────────────────────────────────────────────────────────
  await page.evaluate(() => window.__q.clearDeviceCacheOnSignOut())
  q = await queue(page)
  check('sign-out keeps all 3 pending scans with their operator, event and scan time',
    q.length === 3 && q.every(i => i.operatorUid === 'gone' && i.scannedAt.startsWith('2026-11-11T05:0')), q)
  check('sign-out clears the current-event marker', await page.evaluate(() => window.__q.getCurrentEvent()) === null)

  // ── 4. Browser restart, a DIFFERENT account signs in ──────────────────────────
  await ctx.close()
  ;({ ctx, page } = await open())
  q = await queue(page)
  check('after a full browser restart all 3 scans are still in IndexedDB', q.length === 3, q)
  const groups = await page.evaluate(async () => window.__q.recoveryGroups(await window.__q.getQueue(), 'mgr'))
  check('the manager sees 2 recovery groups (per operator + event) naming Ravi',
    groups.length === 2 && groups.every(g => g.operatorUid === 'gone' && g.operatorName === 'Ravi')
      && groups.find(g => g.eventSlug === 'ev-a')?.ticketCodes.join() === 'RD-A1,RD-A2', groups)

  // ── 5. Neither the manager (before approval) nor a gate lead can replay them ──
  let r = await syncAs(page, 'mgr', [])
  check('manager without a handover: nothing sent', r.sent.length === 0, r)
  r = await syncAs(page, 'lead', [])
  check('another operator: nothing sent', r.sent.length === 0, r)

  // ── 6. Approved handover stamped on ev-a only ─────────────────────────────────
  const HO = { id: 'hoTEST123456', approvedBy: 'mgr', reason: 'left before syncing', approvedAt: '2026-11-11T09:00:00.000Z', expiresAtMs: Date.now() + 3600_000 }
  const evA = groups.find(g => g.eventSlug === 'ev-a')
  const wrong = await page.evaluate(({ ids, HO }) => window.__q.stampHandover(ids, 'someone-else', HO), { ids: evA.ids, HO })
  check('a stamp naming the wrong original operator changes nothing', wrong === 0)
  const stamped = await page.evaluate(({ ids, HO }) => window.__q.stampHandover(ids, 'gone', HO), { ids: evA.ids, HO })
  q = await queue(page)
  check('handover stamped on exactly the 2 ev-a scans', stamped === 2
    && q.filter(i => i.handover?.id === HO.id).map(i => i.ticketCode).sort().join() === 'RD-A1,RD-A2', q)
  check('stamping never rewrote the original operator', q.every(i => i.operatorUid === 'gone'), q)

  // ── 7. Restart again, then sync as the manager: one ok, one 503 ───────────────
  await ctx.close()
  ;({ ctx, page } = await open())
  check('the handover stamp survives a restart', (await queue(page)).filter(i => i.handover).length === 2)
  r = await syncAs(page, 'mgr', [
    { status: 200, body: { success: true, alreadyCheckedIn: false } },
    { status: 503, body: null },
  ])
  check('manager sync sends only the 2 handed-over scans (ev-b untouched)',
    r.sent.length === 2 && r.sent.every(b => b.eventSlug === 'ev-a'), r.sent)
  check('each body carries the handover, the ORIGINAL operator and the ORIGINAL scan time',
    r.sent.every(b => b.handoverId === HO.id && b.originalOperatorUid === 'gone' && b.source === 'offline-sync')
      && r.sent[0].scannedAt === '2026-11-11T05:01:00.000Z', r.sent)
  q = await queue(page)
  check('first synced; the 503 one stays PENDING with its error', q.find(i => i.ticketCode === 'RD-A1').status === 'synced'
    && q.find(i => i.ticketCode === 'RD-A2').status === 'pending' && q.find(i => i.ticketCode === 'RD-A2').lastError === 'HTTP_503', q)

  // Retry: the server had committed after all → "already checked in" → synced, never a second admission.
  r = await syncAs(page, 'mgr', [{ status: 200, body: { success: true, alreadyCheckedIn: true } }])
  q = await queue(page)
  check('retry sends only the remaining scan, the duplicate answer marks it synced',
    r.sent.length === 1 && r.sent[0].ticketCode === 'RD-A2' && r.out.duplicates === 1
      && q.find(i => i.ticketCode === 'RD-A2').status === 'synced', { r, q })
  r = await syncAs(page, 'mgr', [])
  check('a further sync sends nothing (synced is never replayed)', r.sent.length === 0, r)

  // ── 8. The ORIGINAL operator recovers their own remaining scan ────────────────
  await page.evaluate(() => window.__q.clearDeviceCacheOnSignOut())   // manager signs out
  await ctx.close()
  ;({ ctx, page } = await open())
  r = await syncAs(page, 'gone', [{ status: 200, body: { success: true, alreadyCheckedIn: false } }])
  check('the original operator replays their ev-b scan, with no handover fields, original time kept',
    r.sent.length === 1 && r.sent[0].ticketCode === 'RD-B1' && !('handoverId' in r.sent[0])
      && r.sent[0].scannedAt === '2026-11-11T05:03:00.000Z', r.sent)
  q = await queue(page)
  // The manager's sign-out pruned the two SERVER-CONFIRMED ev-a items (the only thing housekeeping may delete);
  // the last one is synced now and will be pruned the same way at the next event switch / sign-out.
  check('every scan reached the server; only server-confirmed items were ever pruned',
    q.length === 1 && q[0].ticketCode === 'RD-B1' && q[0].status === 'synced', q)
  await ctx.close()
} catch (err) {
  console.error('ERROR', err)
  failures++
} finally {
  rmSync(profile, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
