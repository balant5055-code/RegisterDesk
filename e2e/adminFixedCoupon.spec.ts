// ─── Admin · a FIXED-amount licence coupon is stored in paise ────────────────
//
// RD-COUPON-COMBINED regression. The Admin "New license coupon" dialog labels a fixed value in ₹
// but used to send the typed number AS paise, so "₹100" was stored as 100 paise (₹1). The dialog
// now sends Math.round(₹ × 100). A source assertion (tests/unit/combinedCouponUi.test.ts) cannot
// prove what a real browser submits and the server persists, so this spec drives the real dialog:
//
//   open License Center → Coupons → New coupon → Fixed (₹) → 100 → Create
//   ⇒ licenseCoupons/{code}.value === 10_000 (read back with the Admin SDK on the EMULATOR)
//   ⇒ reopening the coupon shows ₹100 (list cell and drawer)
//
// EMULATOR ONLY (refused otherwise). The Super Admin is the emulator's ADMIN_UIDS uid with a
// throwaway password set by this spec; the coupon it creates is removed afterwards.
//
// Run against a production server on the emulator (the app is not started for you):
//   npm run emu:start
//   npm run emu:build && npm run emu:serve      # :3187
//   npx dotenv -e .env.emulator -- playwright test --project=admin-coupons

import { test, expect, type Page } from '@playwright/test'
import { initializeApp, getApps } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { getAuth } from 'firebase-admin/auth'
import crypto from 'node:crypto'

const CODE = `E2EFIX${Date.now().toString(36).toUpperCase()}`
const EMAIL = 'e2e-coupon-admin@registerdesk.test'
const PASSWORD = `e2e-${crypto.randomBytes(9).toString('hex')}`

function emulatorApp() {
  const project = process.env.GCLOUD_PROJECT ?? ''
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !project.startsWith('demo-')) {
    throw new Error('admin-coupons writes Auth + Firestore and runs ONLY against the emulator (FIRESTORE_EMULATOR_HOST, FIREBASE_AUTH_EMULATOR_HOST, a demo- project). Load .env.emulator.')
  }
  return getApps()[0] ?? initializeApp({ projectId: project })
}
const superAdminUid = () => {
  const uid = (process.env.ADMIN_UIDS ?? '').split(',').map(s => s.trim()).filter(Boolean)[0]
  if (!uid) throw new Error('ADMIN_UIDS is empty — load .env.emulator')
  return uid
}

let createdUser = false

test.beforeAll(async () => {
  const auth = getAuth(emulatorApp())
  const uid = superAdminUid()
  try {
    await auth.updateUser(uid, { email: EMAIL, password: PASSWORD, emailVerified: true, disabled: false })
  } catch {
    await auth.createUser({ uid, email: EMAIL, password: PASSWORD, emailVerified: true })
    createdUser = true
  }
})

test.afterAll(async () => {
  const app = emulatorApp()
  await getFirestore(app).recursiveDelete(getFirestore(app).doc(`licenseCoupons/${CODE}`)).catch(() => null)
  if (createdUser) await getAuth(app).deleteUser(superAdminUid()).catch(() => null)
})

async function signIn(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => Object.keys(document.querySelector('#login-email') ?? {}).some(k => k.startsWith('__react')), undefined, { timeout: 60_000 })
  await page.locator('#login-email').fill(EMAIL)
  await page.locator('#login-password').fill(PASSWORD)
  await page.locator('form button[type=submit]').first().click()
  await page.waitForURL(url => !url.pathname.startsWith('/login'), { timeout: 60_000 })
}

/** License Center → Coupons, after hydration (a click before hydration does nothing). */
async function openCoupons(page: Page) {
  await page.goto('/admin/license-center', { waitUntil: 'domcontentloaded' })
  const tab = page.getByRole('button', { name: 'Coupons', exact: true }).or(page.getByRole('tab', { name: 'Coupons', exact: true })).first()
  await expect(tab).toBeVisible({ timeout: 60_000 })
  await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => Object.keys(b).some(k => k.startsWith('__react'))), undefined, { timeout: 60_000 })
  await tab.click()
  await expect(page.getByRole('button', { name: /New coupon/ })).toBeVisible({ timeout: 30_000 })
}

test('a fixed ₹100 coupon is persisted as 10,000 paise and shown again as ₹100', async ({ page }) => {
  await signIn(page)
  await openCoupons(page)

  await page.getByRole('button', { name: /New coupon/ }).click()
  // The panel itself (it scrolls when the form is taller than the viewport — at 1440×900 Create used to be unreachable).
  const dialog = page.getByTestId('coupon-create-dialog')
  await expect(dialog.getByRole('heading', { name: 'New license coupon' })).toBeVisible()
  const field = (label: string | RegExp) => dialog.locator('label').filter({ hasText: label }).locator('input, select').first()
  await field('Code').fill(CODE)
  await field('Type').selectOption('fixed')
  await expect(dialog.getByText(/Amount \(₹/)).toBeVisible()
  await field(/^Amount \(₹/).fill('100')
  await field('Reason (required, audited)').fill('E2E fixed-amount regression')
  await dialog.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(dialog).toBeHidden({ timeout: 30_000 })

  // What the server persisted — read straight from the emulator.
  const snap = await getFirestore(emulatorApp()).doc(`licenseCoupons/${CODE}`).get()
  expect(snap.exists).toBe(true)
  expect(snap.get('type')).toBe('fixed')
  expect(snap.get('value')).toBe(10_000)

  // Reopen: a fresh page load, the list row, then the coupon's drawer.
  await openCoupons(page)
  const row = page.locator('tr').filter({ has: page.getByRole('button', { name: CODE, exact: true }) })
  await expect(row).toBeVisible({ timeout: 30_000 })
  // The Type cell is the value label followed by the scope pill: exactly ₹100 (the old bug showed ₹1).
  await expect(row.locator('td').nth(1)).toHaveText(/^₹100(?![\d.,])/)
  await row.getByRole('button', { name: CODE, exact: true }).click()
  const drawer = page.locator('div.fixed.inset-0').filter({ has: page.getByRole('heading', { name: `Coupon ${CODE}` }) })
  await expect(drawer).toBeVisible({ timeout: 30_000 })
  await expect(drawer.getByText('₹100', { exact: true })).toBeVisible({ timeout: 30_000 })
})
