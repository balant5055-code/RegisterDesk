// Team Registration 2.0 · final-audit B2 — browser QA of TEAM booking ticket access, through the REAL app in REAL
// Chromium against the Firebase emulators. Every scenario is an attempt by someone holding a member's link / ids.
//
//   node node_modules/dotenv-cli/cli.js -e .env.emulator -- npx tsx scripts/qa/teamAuditFixesBrowserQa.ts <shotsDir>
//
// Prerequisites (local only): Auth + Firestore emulators, the app on http://localhost:3187 under .env.emulator.
// Refuses to run otherwise. The teamMembersV2 flag is switched in the EMULATOR's stored config only, and left OFF.

import { chromium, type Page } from 'playwright-core'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROJECT = process.env.GCLOUD_PROJECT ?? ''
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !PROJECT.startsWith('demo-')) {
  console.error('Refusing: emulators + demo- project only.'); process.exit(2)
}
const BASE = 'http://localhost:3187'
const SHOTS = process.argv[2] ?? join(tmpdir(), 'rd-tafx-shots')
mkdirSync(SHOTS, { recursive: true })
const OWNER = 'tafxqa-owner', EMAIL = 'tafxqa-owner@qa.test', PW = 'Tafxqa-Passw0rd-1', EV = 'tafxqa-relay'

let failures = 0
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  → ${JSON.stringify(detail)?.slice(0, 500)}`}`)
  if (!ok) failures++
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
type Json = Record<string, unknown>

async function main() {
  const { adminDb, adminAuth } = await import('@/lib/firebase/admin')
  const { signTicketToken } = await import('@/lib/tickets/generate')
  const { signMemberTicketToken } = await import('@/lib/tickets/memberTickets')
  const setFlag = (on: boolean) => adminDb.doc('system/businessConfiguration').set({ featureFlags: { teamMembersV2: on } }, { merge: true })

  // ── Seed ──────────────────────────────────────────────────────────────────────
  await adminAuth.deleteUser(OWNER).catch(() => {})
  await adminAuth.createUser({ uid: OWNER, email: EMAIL, password: PW, emailVerified: true, displayName: 'Access QA Owner' })
  await adminDb.doc(`users/${OWNER}`).set({ uid: OWNER, name: 'Access QA Owner', email: EMAIL, role: 'organizer', accountStatus: 'active', workspaceOwner: true, createdAt: new Date() })
  const shape = {
    eventDetails: { seo: { urlSlug: EV }, info: { name: 'Kochi Relay Access QA' } },
    registrationForm: { registrationRules: { registrationMode: 'both', teamSettings: { minTeamSize: 2, maxTeamSize: 6, teamNameRequired: true } } },
    pricing: { eventType: 'free', passes: [{ id: 'p-relay', name: 'Relay team', price: 0, unlimited: true, status: 'active' }] },
  }
  await adminDb.doc(`users/${OWNER}/eventDrafts/${EV}`).set({ status: 'published', lifecycleStatus: 'published', createdAt: new Date(), updatedAt: new Date(), ...shape })
  await adminDb.doc(`events/${EV}`).set({ uid: OWNER, draftId: EV, slug: EV, lifecycleStatus: 'published', ...shape })
  await adminDb.doc(`registrationCounters/${EV}`).set({ eventSlug: EV, totalCount: 0, passCounts: {}, statsVersion: 2 })
  for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', EV).get()).docs) await adminDb.recursiveDelete(d.ref)
  for (const d of (await adminDb.collection('registrationMembers').where('eventSlug', '==', EV).get()).docs) await d.ref.delete()
  await setFlag(true)
  const { createRegistration } = await import('@/lib/firebase/firestore/registrations')
  const mk = (lead: string, t?: string[]) => createRegistration({
    eventSlug: EV, passId: 'p-relay', passName: 'Relay team', passCapacity: null, eventName: 'Kochi Relay Access QA', organizerUid: OWNER,
    attendee: { name: lead, email: `${lead.split(' ')[0].toLowerCase()}@lead.example.in`, phone: '+91 98765 43210' }, approvalMode: 'auto',
    ...(t ? { team: { name: `Team ${lead.split(' ')[1]}`, members: t.map(name => ({ name, email: `${name.split(' ')[0].toLowerCase()}@member.example.in` })), size: t.length + 1 } } : {}),
  } as never).then(r => r.registrationId)
  const rid = await mk('Asha Kumar', ['Bala Raman', 'Chen Li', 'Dev Nair'])
  const other = await mk('Omar Iqbal', ['Olivia Das'])
  const solo = await mk('Sofia Solo')
  const lead = (await adminDb.doc(`registrations/${rid}`).get()).data() as Json
  const m2 = (await adminDb.doc(`registrationMembers/${rid}_m2`).get()).data() as Json
  await adminDb.doc(`registrationMembers/${rid}_m3`).update({ status: 'cancelled', cancellation: { at: new Date(), by: OWNER, workspaceUid: OWNER, reason: 'QA' } })
  await sleep(61_000)   // the app server caches the config for 60 s; a previous run leaves the flag OFF

  const profile = mkdtempSync(join(tmpdir(), 'rd-tafxqa-'))
  const ctx = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1280, height: 900 } })
  const page = ctx.pages()[0] ?? await ctx.newPage()
  page.setDefaultTimeout(180_000)
  const open = async (p: Page, path: string) => { const r = await p.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' }); await sleep(300); return { status: r?.status() ?? 0, html: await p.content() } }
  const leadCode = String(lead.ticketCode)
  try {
    // 1 · The bare registration id (what every member's QR and link carries).
    const bare = await open(page, `/tickets/${rid}`)
    check('1 · bare registration id → "needs its secure link"; no QR, no team, no names, no receipt',
      await page.isVisible('[data-testid="ticket-access-required"]') && !bare.html.includes('data-testid="team-tickets"') && !bare.html.includes('crispEdges')
        && !bare.html.includes('Asha Kumar') && !bare.html.includes('Bala Raman') && !bare.html.includes(leadCode) && !bare.html.includes('/api/receipts/'), { status: bare.status })
    await page.screenshot({ path: join(SHOTS, '1-bare-id.png') })

    // 2 · The valid booking token (the holder's email link).
    const good = await open(page, `/tickets/${rid}?token=${signTicketToken(rid)}`)
    check('2 · valid booking token → the full team set (lead QR + every member)',
      await page.isVisible('[data-testid="team-tickets"]') && good.html.includes(leadCode) && (await page.locator('[data-testid="team-ticket-row"]').count()) === 4)
    await page.screenshot({ path: join(SHOTS, '2-valid-token.png'), fullPage: true })

    // 3 · Another booking's (valid) token.
    const wrong = await open(page, `/tickets/${rid}?token=${signTicketToken(other)}`)
    check('3 · another booking’s token → refused', await page.isVisible('[data-testid="ticket-access-required"]') && !wrong.html.includes(leadCode))

    // 4 · A member-only link: that member only.
    const memberLink = `/tickets/${rid}/members/${rid}_m2?token=${signMemberTicketToken(`${rid}_m2`)}`
    const mine = await open(page, memberLink)
    check('4 · member link → that member’s own ticket only (no other member, no booking code)',
      await page.isVisible('[data-testid="member-ticket"]') && mine.html.includes('Bala Raman') && mine.html.includes(String(m2.ticketCode))
        && !mine.html.includes('Asha Kumar') && !mine.html.includes('Dev Nair') && !mine.html.includes(leadCode) && !mine.html.includes('Team booking'))
    await page.screenshot({ path: join(SHOTS, '4-member-link.png'), fullPage: true })

    // 5 · From the member link, reach for the lead's QR: strip the member part, reuse the member's token on the booking.
    const strip = await open(page, `/tickets/${rid}`)
    const reuse = await open(page, `/tickets/${rid}?token=${signMemberTicketToken(`${rid}_m2`)}`)
    const pdf = await page.evaluate(async ({ rid, t }) => (await fetch(`/api/tickets/${rid}/pdf?token=${t}`)).status, { rid, t: signMemberTicketToken(`${rid}_m2`) })
    check('5 · member cannot reach the lead’s QR: stripped URL, member token on the booking page, member token on the booking PDF',
      !strip.html.includes(leadCode) && !reuse.html.includes(leadCode) && await page.isVisible('[data-testid="ticket-access-required"]') && pdf >= 400, { pdf })

    // 6 · Certificate download through an unauthorized URL.
    const dl = await page.evaluate(async ({ rid, t }) => {
      const a = await fetch(`/api/certificates/download/${rid}`)
      const b = await fetch(`/api/certificates/download/${rid}?access=${t}`)
      return [a.status, (await a.json()).reason, b.status, (await b.json()).reason]
    }, { rid, t: signTicketToken(other) })
    check('6 · certificate download by bare id / another booking’s token → not found', dl[0] === 404 && dl[1] === 'not_found' && dl[2] === 404 && dl[3] === 'not_found', dl)

    // 7 · A cancelled member's own ticket: void, no QR.
    const voided = await open(page, `/tickets/${rid}/members/${rid}_m3?token=${signMemberTicketToken(`${rid}_m3`)}`)
    check('7 · cancelled member → "no longer on the team", no QR, no other member',
      await page.isVisible('[data-testid="member-ticket-void"]') && !voided.html.includes('crispEdges') && !voided.html.includes(leadCode))
    await page.screenshot({ path: join(SHOTS, '7-cancelled.png'), fullPage: true })

    // 8 · The organizer: signed in, asks the server for the link, opens the team set.
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => { const el = document.querySelector('#login-email'); return !!el && Object.keys(el).some(k => k.startsWith('__react')) }, null, { timeout: 180_000 })
    await page.fill('#login-email', EMAIL); await page.fill('#login-password', PW)
    let bearer = ''
    page.on('request', r => { const a = r.headers().authorization; if (a?.startsWith('Bearer ') && r.url().includes('/api/')) bearer = a.slice(7) })
    await Promise.all([page.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 180_000 }), page.click('form button[type=submit]')])
    for (let i = 0; i < 60 && !bearer; i++) await sleep(500)
    const link = await page.evaluate(async ({ rid, bearer }) => { const r = await fetch(`/api/organizer/registrations/${rid}/ticket-link`, { headers: { authorization: `Bearer ${bearer}` } }); return { s: r.status, b: await r.json() } }, { rid, bearer })
    const org = link.s === 200 ? await open(page, String((link.b as Json).url)) : { status: 0, html: '' }
    check('8 · organizer → server-issued link → the full team set', link.s === 200 && await page.isVisible('[data-testid="team-tickets"]') && org.html.includes(leadCode), link)
    const noAuth = await page.evaluate(async rid => (await fetch(`/api/organizer/registrations/${rid}/ticket-link`)).status, rid)
    check('8b · the ticket-link endpoint refuses an unauthenticated caller', noAuth === 401 || noAuth === 403, noAuth)

    // Compatibility · an individual booking's bare link still opens, exactly as before.
    await open(page, `/tickets/${solo}`)
    check('COMPAT · an individual booking’s bare link is unchanged', !(await page.isVisible('[data-testid="ticket-access-required"]')) && (await page.content()).includes('Sofia Solo'))
  } finally {
    await setFlag(false)
    await ctx.close()
  }
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch(err => { console.error(err); process.exit(1) })
