// Team Registration 2.0 · Phase 7 — browser QA of member tickets (leader ticket page, member ticket page, attendee
// portal) through the REAL app, in REAL Chromium, against the Firebase emulators.
//
//   node node_modules/dotenv-cli/cli.js -e .env.emulator -- npx tsx scripts/qa/teamMembersTicketsBrowserQa.ts <shotsDir>
//
// Prerequisites (local only): Auth + Firestore emulators on 127.0.0.1:9099 / 8080, the app on http://localhost:3187
// under .env.emulator. Refuses to run otherwise. Members come from the REAL Phase 1 creation.
// The attendee portal session: there is no inbox to read an OTP from in the emulator, so the script writes the SAME
// session record + signed cookie a completed email-OTP login produces (lib/attendee/auth). Nothing else is bypassed.
// The teamMembersV2 flag is switched in the EMULATOR's stored config only, and left OFF.

import { chromium, type BrowserContext } from 'playwright-core'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROJECT = process.env.GCLOUD_PROJECT ?? ''
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !PROJECT.startsWith('demo-')) {
  console.error('Refusing: emulators + demo- project only.'); process.exit(2)
}
const BASE = 'http://localhost:3187'
const SHOTS = process.argv[2] ?? join(tmpdir(), 'rd-tmt-shots')
mkdirSync(SHOTS, { recursive: true })
const OWNER = 'tmtqa-owner', EV = 'tmtqa-relay', D = 'tmtqa-relay'
const LEAD = 'asha.tmtqa@example.in', BALA = 'bala.tmtqa@example.in'

let failures = 0
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  → ${JSON.stringify(detail)?.slice(0, 600)}`}`)
  if (!ok) failures++
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function main() {
  const { adminDb } = await import('@/lib/firebase/admin')
  const { ATTENDEE_SESSION_SECRET } = await import('@/lib/env')
  const setFlag = (on: boolean) => adminDb.doc('system/businessConfiguration').set({ featureFlags: { teamMembersV2: on } }, { merge: true })

  // ── Seed ──────────────────────────────────────────────────────────────────────
  const shape = { eventDetails: { seo: { urlSlug: EV }, info: { name: 'Kochi Relay 2026' }, schedule: { startDate: '2026-12-06', startTime: '06:30' },
    venue: { type: 'physical', physical: { name: 'Marine Drive', city: 'Kochi' } } },
    registrationForm: { registrationRules: {} }, pricing: { passes: [{ id: 'p-relay', name: 'Relay team', price: 0, unlimited: true, status: 'active' }] } }
  await adminDb.doc(`users/${OWNER}/eventDrafts/${D}`).set({ status: 'published', ...shape })
  await adminDb.doc(`events/${EV}`).set({ uid: OWNER, draftId: D, lifecycleStatus: 'published', ...shape })
  for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', EV).get()).docs) await d.ref.delete()
  for (const d of (await adminDb.collection('registrationMembers').where('eventSlug', '==', EV).get()).docs) await d.ref.delete()
  await setFlag(true)
  const { createRegistration } = await import('@/lib/firebase/firestore/registrations')
  const mk = async (lead: { name: string; email: string }, members?: { name: string; email?: string }[]) => (await createRegistration({
    eventSlug: EV, passId: 'p-relay', passName: 'Relay team', passCapacity: null, eventName: 'Kochi Relay 2026', organizerUid: OWNER,
    attendee: lead, approvalMode: 'auto', ...(members ? { team: { name: 'Rockets', members: members.map(m => ({ ...m })), size: members.length + 1 } } : {}),
  })).registrationId
  const team = await mk({ name: 'Asha Kumar', email: LEAD }, [{ name: 'Bala Raman', email: BALA }, { name: 'Chen Li' }])
  const refunded = await mk({ name: 'Rhea Menon', email: 'rhea.tmtqa@example.in' }, [{ name: 'Ravi Das' }])
  await adminDb.doc(`registrations/${refunded}`).update({ paymentStatus: 'refunded' })
  const solo = await mk({ name: 'Sofia Solo', email: 'sofia.tmtqa@example.in' })
  await adminDb.doc(`notificationOutbox/member_ticket_${team}_m2`).delete().catch(() => {})
  await sleep(61_000)   // the app server caches the config for 60 s; a previous run leaves the flag OFF

  const { signTicketToken } = await import('@/lib/tickets/generate')
  const { signMemberTicketToken } = await import('@/lib/tickets/memberTickets')
  const m2Code = ((await adminDb.doc(`registrationMembers/${team}_m2`).get()).data() as { ticketCode: string }).ticketCode

  // A verified attendee-portal session, as a completed email-OTP login leaves it.
  async function portalSession(ctx: BrowserContext, email: string) {
    const id = randomBytes(32).toString('hex')
    await adminDb.doc(`attendeeSessions/${id}`).set({ attendeeEmail: email, attendeeEmailNormalized: email, createdAt: new Date(), updatedAt: new Date(),
      lastLoginAt: new Date(), ip: '127.0.0.1', userAgent: 'qa', expiresAt: new Date(Date.now() + 3_600_000) })
    const sig = createHmac('sha256', ATTENDEE_SESSION_SECRET).update(id).digest('hex')
    await ctx.clearCookies()
    await ctx.addCookies([{ name: 'attendee_session', value: `${id}.${sig}`, url: BASE, httpOnly: true, sameSite: 'Lax' }])
  }

  const profile = mkdtempSync(join(tmpdir(), 'rd-tmtqa-'))
  const ctx = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1360, height: 900 } })
  const page = ctx.pages()[0] ?? await ctx.newPage()
  page.setDefaultTimeout(180_000)
  try {
    // 1 · The leader's ticket page: every member's own ticket. Final-audit B2 — a team booking's page is opened with
    // the signed booking token, exactly as the holder's confirmation link now carries it.
    await page.goto(`${BASE}/tickets/${team}?token=${signTicketToken(team)}`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="team-tickets"]')
    const rows = await page.locator('[data-testid="team-ticket-row"]').allInnerTexts()
    const sec = await page.locator('[data-testid="team-tickets"]').innerText()
    check('LEADER TICKET PAGE · a team section with all 3 members, positions and own codes',
      rows.length === 3 && rows[0].includes('Asha Kumar') && rows[0].includes('Member 1 of 3') && rows[1].includes('Bala Raman') && rows[1].includes(m2Code), rows)
    check('LEADER TICKET PAGE · no member email or phone on the page', !sec.includes(BALA) && !/@/.test(sec), sec)
    await page.locator('[data-testid="team-tickets"]').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(SHOTS, '1-leader-team-tickets.png'), fullPage: true })

    // 2 · A member's own ticket page, opened from the leader's list.
    await page.locator('[data-testid="team-ticket-row"]').nth(1).locator('a:has-text("Open ticket")').click()
    await page.waitForSelector('[data-testid="member-ticket"]')
    const mt = await page.locator('[data-testid="member-ticket"]').innerText()
    check('MEMBER TICKET · own name, team, position, own code and a QR',
      mt.includes('Bala Raman') && mt.includes('Rockets · Member 2 of 3') && mt.includes(m2Code) && await page.isVisible(`[aria-label="QR code for ticket ${m2Code}"]`), mt)
    check('MEMBER TICKET · the link carries the MEMBER’s own token, not the booking’s', page.url().includes(`token=${signMemberTicketToken(`${team}_m2`)}`), page.url())
    await page.screenshot({ path: join(SHOTS, '2-member-ticket.png'), fullPage: true })
    const pdfRes = await page.request.get(`${BASE}/api/tickets/${team}/members/${team}_m2/pdf?token=${signMemberTicketToken(`${team}_m2`)}`)
    check('MEMBER PDF · downloads as a PDF', pdfRes.status() === 200 && (pdfRes.headers()['content-type'] ?? '').includes('application/pdf'), pdfRes.status())

    // 3 · Refusals.
    const wrong = await page.goto(`${BASE}/tickets/${team}/members/${team}_m3?token=${signMemberTicketToken(`${team}_m2`)}`)
    check('ACCESS · a member’s token never opens another member’s ticket (404)', wrong?.status() === 404, wrong?.status())
    const none = await page.goto(`${BASE}/tickets/${team}/members/${team}_m2`)
    check('ACCESS · no token: no ticket (404)', none?.status() === 404, none?.status())
    const other = await page.goto(`${BASE}/tickets/${solo}/members/${team}_m2?token=${signTicketToken(solo)}`)
    check('ACCESS · another booking’s token never opens this team’s member (404)', other?.status() === 404, other?.status())

    // 4 · A refunded booking: the member ticket is voided (no QR).
    await page.goto(`${BASE}/tickets/${refunded}/members/${refunded}_m2?token=${signTicketToken(refunded)}`)
    await page.waitForSelector('[data-testid="member-ticket-void"]')
    check('REFUNDED · member ticket says not valid for entry and shows no QR',
      (await page.locator('[data-testid="member-ticket-void"]').innerText()).includes('Refunded') && !(await page.locator('[aria-label^="QR code for ticket"]').count()))
    await page.screenshot({ path: join(SHOTS, '3-member-ticket-refunded.png'), fullPage: true })

    // 5 · An individual booking's ticket page is unchanged.
    await page.goto(`${BASE}/tickets/${solo}`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('text=Sofia Solo')
    check('INDIVIDUAL · ticket page has no team section', !(await page.isVisible('[data-testid="team-tickets"]')))

    // 6 · Attendee portal — the LEADER sees the whole team.
    await portalSession(ctx, LEAD)
    await page.goto(`${BASE}/attendee/tickets`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="attendee-team-tickets"]')
    const lt = await page.locator('[data-testid="attendee-team-tickets"]').innerText()
    check('PORTAL · LEADER · the booking lists every member’s ticket', ['Asha Kumar', 'Bala Raman', 'Chen Li'].every(n => lt.includes(n)) && !lt.includes(BALA), lt)
    await page.screenshot({ path: join(SHOTS, '4-portal-leader.png'), fullPage: true })

    // 7 · Attendee portal — the MEMBER sees ONLY their own ticket, and may ask for it by email.
    await portalSession(ctx, BALA)
    await page.goto(`${BASE}/attendee/tickets`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="attendee-member-ticket"]')
    const cards = await page.locator('[data-testid="attendee-member-ticket"], [data-testid="attendee-ticket"]').allInnerTexts()
    check('PORTAL · MEMBER · exactly one ticket: their own (name, team, position, own code), no team list',
      cards.length === 1 && cards[0].includes('Bala Raman') && cards[0].includes('Member 2 of 3') && cards[0].includes(m2Code)
        && !(await page.isVisible('[data-testid="attendee-team-tickets"]')) && !cards[0].includes('Chen Li'), cards)
    await page.click('[data-testid="member-email-ticket"]')
    await page.waitForSelector('[data-testid="member-email-state"]')
    const ob = await adminDb.doc(`notificationOutbox/member_ticket_${team}_m2`).get()
    const consent = ((await adminDb.doc(`registrationMembers/${team}_m2`).get()).data() as { contactConsent?: { email?: { address?: string; state?: string } } }).contactConsent?.email
    check('PORTAL · MEMBER · "Email me this ticket" records consent for the verified address and queues ONE message',
      ob.exists && consent?.address === BALA && consent?.state === 'opted_in', { ob: ob.exists, consent })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="attendee-member-ticket"]')
    check('PORTAL · MEMBER · after reload the request is remembered (no second button)', await page.isVisible('[data-testid="member-email-state"]') && !(await page.isVisible('[data-testid="member-email-ticket"]')))
    await page.screenshot({ path: join(SHOTS, '5-portal-member.png'), fullPage: true })

    // Phone width.
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`${BASE}/tickets/${team}/members/${team}_m2?token=${signMemberTicketToken(`${team}_m2`)}`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="member-ticket"]')
    check('PHONE (390 px) · member ticket fits without horizontal scroll', !(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)))
    await page.screenshot({ path: join(SHOTS, '6-member-ticket-phone.png'), fullPage: true })
    await page.setViewportSize({ width: 1360, height: 900 })

    // 8 · Flag OFF.
    await setFlag(false)
    await sleep(61_000)
    const off = await page.goto(`${BASE}/tickets/${team}/members/${team}_m2?token=${signTicketToken(team)}`)
    check('FLAG OFF · member ticket pages do not exist (404)', off?.status() === 404, off?.status())
    await page.goto(`${BASE}/tickets/${team}?token=${signTicketToken(team)}`, { waitUntil: 'domcontentloaded' })   // B2: flag-independent
    await page.waitForSelector('text=Asha Kumar')
    check('FLAG OFF · the leader’s ticket page is the booking ticket only (no team section)', !(await page.isVisible('[data-testid="team-tickets"]')))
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
