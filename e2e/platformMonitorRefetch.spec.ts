// ─── Admin · Platform Monitor must not refetch by itself ─────────────────────
//
// RD-READS-01. On 2026-12-17 the Infrastructure tab requested /api/admin/operations in an endless loop (each response
// re-rendered the page, which made a new callback, which re-ran the fetch): ~3.9M Firestore reads in two hours. Only a
// real browser shows that, so this spec counts the page's actual requests.
//
// EMULATOR ONLY (refused otherwise). Signs in as the emulator's ADMIN_UIDS Super Admin. No server is started:
//   npm run emu:start
//   npm run emu:build && npm run emu:serve      # :3187
//   npx dotenv -e .env.emulator -- playwright test --project=platform-monitor

import { test, expect, type Page } from '@playwright/test'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import crypto from 'node:crypto'

const EMAIL = 'e2e-monitor-admin@registerdesk.test'
const PASSWORD = `e2e-${crypto.randomBytes(9).toString('hex')}`
const QUIET_MS = 6_000        // the loop repeated every ~1.6s or faster, so this would see several
let createdUser = false

function emulatorAuth() {
  const project = process.env.GCLOUD_PROJECT ?? ''
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST || !process.env.FIRESTORE_EMULATOR_HOST || !project.startsWith('demo-')) {
    throw new Error('platform-monitor runs ONLY against the emulator (load .env.emulator).')
  }
  return getAuth(getApps()[0] ?? initializeApp({ projectId: project }))
}
const superAdminUid = () => {
  const uid = (process.env.ADMIN_UIDS ?? '').split(',').map(s => s.trim()).filter(Boolean)[0]
  if (!uid) throw new Error('ADMIN_UIDS is empty — load .env.emulator')
  return uid
}

test.beforeAll(async () => {
  const auth = emulatorAuth(), uid = superAdminUid()
  try { await auth.updateUser(uid, { email: EMAIL, password: PASSWORD, emailVerified: true, disabled: false }) }
  catch { await auth.createUser({ uid, email: EMAIL, password: PASSWORD, emailVerified: true }); createdUser = true }
})
test.afterAll(async () => { if (createdUser) await emulatorAuth().deleteUser(superAdminUid()).catch(() => null) })

async function openMonitor(page: Page) {
  const calls = { operations: 0, overview: 0 }
  page.on('request', r => {
    const p = new URL(r.url()).pathname
    if (p === '/api/admin/operations') calls.operations++
    if (p === '/api/admin/platform-monitor/overview') calls.overview++
  })
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => Object.keys(document.querySelector('#login-email') ?? {}).some(k => k.startsWith('__react')), undefined, { timeout: 60_000 })
  await page.locator('#login-email').fill(EMAIL)
  await page.locator('#login-password').fill(PASSWORD)
  await page.locator('form button[type=submit]').first().click()
  await page.waitForURL(url => !url.pathname.startsWith('/login'), { timeout: 60_000 })
  await page.goto('/admin/platform-monitor')
  return calls
}
const tab = (page: Page, name: string) => page.locator('button', { hasText: new RegExp(`^${name}$`) }).first()
const panel = (page: Page) => page.locator('p[title*="cron"]').first()

test('Infrastructure loads once; re-renders and Refresh do not repeat it; returning to the tab loads once more', async ({ page }) => {
  const calls = await openMonitor(page)
  // the Overview tab shows the critical alerts: its own single request
  await expect(page.getByText('Critical alerts')).toBeVisible()
  await expect.poll(() => calls.operations).toBe(1)

  // 1 · opening Infrastructure: one request, then silence
  await tab(page, 'Infrastructure').click()
  await expect(page.getByText('release-funds')).toBeVisible()
  await page.waitForTimeout(QUIET_MS)
  expect(calls.operations, 'opening the tab must send exactly one request').toBe(2)
  await expect(panel(page)).toHaveText(/cron/)              // the health panel still receives the signal

  // 2 · the page re-renders (Refresh reloads the overview): the tab must not ask again
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect.poll(() => calls.overview).toBe(2)
  await page.waitForTimeout(QUIET_MS)
  expect(calls.operations, 'a parent re-render must not refetch').toBe(2)
  await expect(panel(page)).toHaveText(/cron/)

  // 3 · leaving and coming back: one fresh request, and no loop while away
  await tab(page, 'Security').click()
  await page.waitForTimeout(2_000)
  expect(calls.operations).toBe(2)
  await tab(page, 'Infrastructure').click()
  await expect(page.getByText('release-funds')).toBeVisible()
  await page.waitForTimeout(QUIET_MS)
  expect(calls.operations, 'returning to the tab loads it once').toBe(3)
})

test('the cron signal is kept when Infrastructure answers before the overview', async ({ page }) => {
  let release = () => {}
  const held = new Promise<void>(r => { release = r })
  await page.route('**/api/admin/platform-monitor/overview', async r => { await held; await r.continue() })
  const calls = await openMonitor(page)
  await tab(page, 'Infrastructure').click()
  await expect(page.getByText('release-funds')).toBeVisible()
  release()
  await expect(panel(page)).toHaveText(/cron/)
  await page.waitForTimeout(QUIET_MS)
  expect(calls.operations).toBe(1)
})
