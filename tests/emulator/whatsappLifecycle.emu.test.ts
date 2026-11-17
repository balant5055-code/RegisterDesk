// RD-B6 · Task 8 — WhatsApp confirmation lifecycle and prepaid billing, end to end on the Firestore
// emulator: the REAL sender, funding hold, acceptance record, webhook recovery, approval and
// lifecycle transition. The Meta provider and the email engine are STUBBED — no message, email or
// money leaves the machine. Prepaid units are test allowances in the emulator.
//
//   E  email absent / email setup error / email failure ⇒ WhatsApp still sent (independent)
//   A  manual approval ⇒ one WhatsApp, only after approval, never twice (retries, repeats)
//   M  Meta accepted (wamid) / rejected / timeout / accepted WITHOUT a wamid
//   D  duplicate callbacks and retries ⇒ one charge per message
//   C  insufficient units; concurrent messages and concurrent duplicates ⇒ never over the allowance
//   L  pending-review switches reach the live event at approval
//   ∑  ledger consistency: purchased = consumed + remaining; one usage record per accepted message

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `wal${process.pid}`
const UID = `${P}-org`

type SendOutcome = { success: true; messageId?: string } | { success: false; httpStatus?: number; error: string; code?: number }
const h = vi.hoisted(() => ({
  sends: [] as { to: string; callbackData?: string }[],
  next: [] as (() => Promise<unknown>)[],
  emailAvailable: true, emailFails: false, brandingThrows: false, emails: 0, seq: 0,
}))

vi.mock('@/lib/communications/resolveCommunicationConfig', async orig => {
  const real = await orig<typeof import('@/lib/communications/resolveCommunicationConfig')>()
  return { ...real, getCommunicationConfig: async () => { const c = await real.getCommunicationConfig(); return { ...c, whatsapp: { ...c.whatsapp, enabled: true } } } }
})
vi.mock('@/lib/whatsapp', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp')>()),
  getMetaProvider: async () => ({
    sendTemplate: async (m: { to: string; callbackData?: string }) => {
      h.sends.push({ to: m.to, callbackData: m.callbackData })
      const step = h.next.shift()
      if (step) return step()
      return { success: true, messageId: `wamid.${P}.${++h.seq}`, status: 'accepted' }
    },
  }),
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      isAvailable: () => h.emailAvailable,
      send: async () => { h.emails++; return h.emailFails ? { success: false, error: 'SES said no (stub)' } : { success: true, messageId: 'email-stub' } },
    },
  }
})
vi.mock('@/lib/email/resolveEventProvider', () => ({ resolveEventEmailProvider: async () => 'ses' }))
vi.mock('@/lib/email/branding', async orig => ({
  ...(await orig<typeof import('@/lib/email/branding')>()),
  loadOrganizerEmailBranding: async () => { if (h.brandingThrows) throw new Error('branding store down (stub)'); return null },
}))
vi.mock('./../../lib/registrations/meetingAccess', async orig => ({ ...(await orig<object>()), meetingAccessForRegistration: async () => null }))
vi.mock('@/lib/registrations/meetingAccess', async orig => ({ ...(await orig<object>()), meetingAccessForRegistration: async () => null }))

type Json = Record<string, unknown>

describeEmu('WhatsApp lifecycle + prepaid billing — real code, stubbed Meta and email', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let sendConfirmationEmail: typeof import('@/lib/registrations/sendConfirmationEmail')['sendConfirmationEmail']
  let sendWhatsAppConfirmation: typeof import('@/lib/registrations/sendWhatsAppConfirmation')['sendWhatsAppConfirmation']
  let sendApprovalWhatsApp: typeof import('@/lib/registrations/approvalWhatsApp')['sendApprovalWhatsApp']
  let regsLib: typeof import('@/lib/firebase/firestore/registrations')
  let reconcile: typeof import('@/lib/whatsapp/acceptanceRecovery')['reconcileWhatsAppAcceptance']
  let lifecycle: typeof import('@/lib/events/lifecycle')
  const trees = new Set<string>()
  let n = 0

  async function event(purchased: number | null, o: { whatsappEnabled?: boolean } = {}) {
    const k = ++n
    const d = `${P}-d${k}`, slug = `${P}-ev${k}`
    trees.add(`events/${slug}`); trees.add(`eventServiceAllowances/${d}`); trees.add(`registrationCounters/${slug}`)
    await adminDb.doc(`events/${slug}`).set({
      uid: UID, draftId: d, slug, lifecycleStatus: 'published', status: 'published', totalCapacity: 500,
      pricing: { whatsappEnabled: o.whatsappEnabled ?? true, passes: [{ id: 'p1', name: 'Entry', price: 0, unlimited: true, status: 'active' }] },
      eventDetails: { info: { name: `WA ${k}` }, schedule: { startDate: '2099-12-31' } },
    })
    if (purchased !== null) await adminDb.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, whatsapp: { purchased, consumed: 0, onExhausted: 'block' } })
    return { d, slug }
  }
  async function registration(slug: string, o: { status?: string; phone?: string | null } = {}) {
    const id = `${P}-r${++n}`
    trees.add(`registrations/${id}`)
    await adminDb.doc(`registrations/${id}`).set({
      id, eventSlug: slug, passId: 'p1', passName: 'Entry', eventName: 'WA event', organizerUid: UID, status: o.status ?? 'confirmed',
      paymentStatus: 'not_required', amount: 0, ticketCode: `TK${n}`,
      attendee: { name: 'Asha', email: `a${n}@rd.test`, ...(o.phone === null ? {} : { phone: o.phone ?? `+9198${String(n).padStart(8, '0')}` }) },
    })
    return id
  }
  const reg = async (id: string) => (await adminDb.doc(`registrations/${id}`).get()).data() as Json
  // The sender records skip / failure statuses fire-and-forget (it never blocks on them), so a test waits for them.
  const settledStatus = async (id: string, ms = 5000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) {
      const s = (await reg(id)).whatsappStatus
      if (s) return s
    }
    return (await reg(id)).whatsappStatus
  }
  const allowance = async (d: string) => ((await adminDb.doc(`eventServiceAllowances/${d}`).get()).data()?.whatsapp ?? {}) as { purchased: number; consumed: number }
  const usageCount = async (d: string) => (await adminDb.collection(`eventServiceAllowances/${d}/usage`).get()).size
  const confirm = (id: string, slug: string) => sendWhatsAppConfirmation({ registrationId: id, organizerUid: UID, eventSlug: slug, attendeeName: 'Asha', eventName: 'WA event', ticketCode: 'TK' })
  const emailArgs = (id: string, slug: string) => ({ registrationId: id, ticketCode: 'TK', attendeeName: 'Asha', attendeeEmail: 'a@rd.test', eventName: 'WA event', passName: 'Entry', rawDetails: {}, organizerUid: UID, eventSlug: slug })
  const consistent = async (d: string) => {
    const a = await allowance(d)
    expect(a.consumed).toBeGreaterThanOrEqual(0)
    expect(a.consumed).toBeLessThanOrEqual(a.purchased)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ sendConfirmationEmail } = await import('@/lib/registrations/sendConfirmationEmail'))
    ;({ sendWhatsAppConfirmation } = await import('@/lib/registrations/sendWhatsAppConfirmation'))
    ;({ sendApprovalWhatsApp } = await import('@/lib/registrations/approvalWhatsApp'))
    regsLib = await import('@/lib/firebase/firestore/registrations')
    ;({ reconcileWhatsAppAcceptance: reconcile } = await import('@/lib/whatsapp/acceptanceRecovery'))
    lifecycle = await import('@/lib/events/lifecycle')
  }, T)
  beforeEach(() => { h.sends = []; h.next = []; h.emailAvailable = true; h.emailFails = false; h.brandingThrows = false; h.emails = 0 })
  afterAll(async () => {
    for (const p of trees) await adminDb.recursiveDelete(adminDb.doc(p)).catch(() => null)
    for (const col of ['communicationUsage', 'emailLogs', 'whatsappHolds', 'walletTransactions']) {
      for (const d of (await adminDb.collection(col).where('organizerUid', '==', UID).get().catch(() => null))?.docs ?? []) await d.ref.delete().catch(() => null)
    }
    for (const d of (await adminDb.collection('whatsappHolds').get()).docs.filter(x => x.id.includes(P))) await d.ref.delete().catch(() => null)
  }, T)

  // ─── E · email independence ──────────────────────────────────────────────────

  it('E1 · email NOT configured ⇒ the WhatsApp confirmation is still sent and billed once', async () => {
    const { d, slug } = await event(2)
    const id = await registration(slug)
    h.emailAvailable = false
    await sendConfirmationEmail(emailArgs(id, slug))
    expect(h.emails).toBe(0)
    expect(h.sends).toHaveLength(1)
    expect((await reg(id)).whatsappStatus).toBe('sent')
    expect((await allowance(d)).consumed).toBe(1)
  }, T)

  it('E2 · an email SETUP error (before sending) still lets WhatsApp go — and the error still reaches the caller', async () => {
    const { slug } = await event(2)
    const id = await registration(slug)
    h.brandingThrows = true
    await expect(sendConfirmationEmail(emailArgs(id, slug))).rejects.toThrow(/branding store down/)
    expect(h.sends).toHaveLength(1)
    expect((await reg(id)).whatsappStatus).toBe('sent')
  }, T)

  it('E3 · an email DELIVERY failure ⇒ WhatsApp still sent', async () => {
    const { slug } = await event(2)
    const id = await registration(slug)
    h.emailFails = true
    await sendConfirmationEmail(emailArgs(id, slug))
    expect(h.emails).toBe(1)
    expect(h.sends).toHaveLength(1)
  }, T)

  it('E4 · WhatsApp switched off for the event ⇒ nothing sent, nothing charged (email unaffected)', async () => {
    const { d, slug } = await event(2, { whatsappEnabled: false })
    const id = await registration(slug)
    await sendConfirmationEmail(emailArgs(id, slug))
    expect(h.emails).toBe(1)
    expect(h.sends).toHaveLength(0)
    expect((await allowance(d)).consumed).toBe(0)
  }, T)

  // ─── A · manual approval ──────────────────────────────────────────────────────

  it('A1 · nothing is sent while pending; approval sends ONE confirmation; repeats and retries send nothing more', async () => {
    const { d, slug } = await event(3)
    const id = await registration(slug, { status: 'pending' })
    await sendApprovalWhatsApp(id)                    // before approval: not confirmed ⇒ nothing
    expect(h.sends).toHaveLength(0)

    await regsLib.approveRegistration(id, UID)
    await sendApprovalWhatsApp(id)
    expect(h.sends).toHaveLength(1)
    expect((await reg(id)).whatsappStatus).toBe('sent')

    await expect(regsLib.approveRegistration(id, UID)).rejects.toMatchObject({ name: 'NotPendingError' })   // repeated approval refused
    await sendApprovalWhatsApp(id); await sendApprovalWhatsApp(id)                                           // retries
    expect(h.sends).toHaveLength(1)
    expect((await allowance(d)).consumed).toBe(1)
    expect(await usageCount(d)).toBe(1)
  }, T)

  it('A2 · concurrent approval sends for the same registration ⇒ exactly one message, one unit', async () => {
    const { d, slug } = await event(3)
    const id = await registration(slug, { status: 'pending' })
    await regsLib.approveRegistration(id, UID)
    await Promise.all([sendApprovalWhatsApp(id), sendApprovalWhatsApp(id), sendApprovalWhatsApp(id)])
    expect(h.sends).toHaveLength(1)
    expect((await allowance(d)).consumed).toBe(1)
  }, T)

  it('A3 · the approval routes send WhatsApp only AFTER approveRegistration, independently of the email', async () => {
    const { readFileSync } = await import('node:fs')
    const single = readFileSync('app/api/organizer/registrations/[registrationId]/approve/route.ts', 'utf8').replace(/\r\n/g, '\n')
    expect(single.indexOf('await approveRegistration(registrationId, uid)')).toBeLessThan(single.indexOf('sendApprovalWhatsApp(registrationId)'))
    expect(single).toMatch(/await runAfterResponse\(`whatsapp-approval \$\{registrationId\}`, \(\) => sendApprovalWhatsApp\(registrationId\)\)/)
    const bulk = readFileSync('app/api/organizer/registrations/bulk-approve/route.ts', 'utf8').replace(/\r\n/g, '\n')
    // RD-B11 D2 — only committed approvals, within the request's budget; the rest stay queued.
    expect(bulk.indexOf('await approveRegistration(id, uid)')).toBeLessThan(bulk.indexOf('sendApprovalWhatsAppBatch('))
    expect(bulk).toContain('sendApprovalWhatsAppBatch(eligible.map(e => e.id), startedAt + APPROVAL_WA_ROUTE_BUDGET_MS)')
  }, T)

  // ─── RD-B11 D2 · durable approval dispatch ──────────────────────────────────────

  it('A4 · approval QUEUES its WhatsApp in the approval transaction; a batch past its budget defers instead of losing it', async () => {
    const { slug } = await event(5)
    const ids = [await registration(slug, { status: 'pending' }), await registration(slug, { status: 'pending' }), await registration(slug, { status: 'pending' })]
    for (const id of ids) await regsLib.approveRegistration(id, UID)
    for (const id of ids) expect((await reg(id)).approvalWhatsAppState).toBe('queued')
    const { sendApprovalWhatsAppBatch } = await import('@/lib/registrations/approvalWhatsApp')
    expect(await sendApprovalWhatsAppBatch(ids, Date.now() - 1)).toEqual({ attempted: 0, deferred: 3 })   // the route ran out of time
    expect(h.sends).toHaveLength(0)
    for (const id of ids) expect((await reg(id)).approvalWhatsAppState).toBe('queued')                   // still recoverable
  }, T)

  it('A5 · the cron drain sends every queued approval exactly once (only after the grace period); re-draining sends nothing', async () => {
    const { d, slug } = await event(5)
    const ids = [await registration(slug, { status: 'pending' }), await registration(slug, { status: 'pending' })]
    for (const id of ids) await regsLib.approveRegistration(id, UID)
    const { drainApprovalWhatsApp, APPROVAL_WA_QUEUE_GRACE_MS } = await import('@/lib/registrations/approvalWhatsApp')
    await drainApprovalWhatsApp({ deadlineMs: Date.now() + 30_000 })                                      // within the grace period: the route's turn
    expect(h.sends.filter(x => ids.some(id => x.callbackData?.includes(id)))).toHaveLength(0)
    const later = Date.now() + APPROVAL_WA_QUEUE_GRACE_MS + 1_000
    await drainApprovalWhatsApp({ deadlineMs: Date.now() + 30_000, nowMs: later })
    const mine = () => h.sends.filter(x => ids.some(id => x.callbackData?.includes(id)))
    expect(mine()).toHaveLength(2)
    for (const id of ids) {
      expect((await reg(id)).approvalWhatsAppState).toBe('done')
      expect((await reg(id)).whatsappStatus).toBe('sent')
    }
    await drainApprovalWhatsApp({ deadlineMs: Date.now() + 30_000, nowMs: later })
    expect(mine()).toHaveLength(2)
    expect((await allowance(d)).consumed).toBe(2)
  }, T)

  it('A6 · the route and the cron racing for the same approval ⇒ one message, one unit', async () => {
    const { d, slug } = await event(3)
    const id = await registration(slug, { status: 'pending' })
    await regsLib.approveRegistration(id, UID)
    const { drainApprovalWhatsApp, APPROVAL_WA_QUEUE_GRACE_MS } = await import('@/lib/registrations/approvalWhatsApp')
    await Promise.all([
      sendApprovalWhatsApp(id), sendApprovalWhatsApp(id),
      drainApprovalWhatsApp({ deadlineMs: Date.now() + 30_000, nowMs: Date.now() + APPROVAL_WA_QUEUE_GRACE_MS + 1_000 }),
    ])
    expect(h.sends.filter(x => x.callbackData?.includes(id))).toHaveLength(1)
    expect((await allowance(d)).consumed).toBe(1)
  }, T)

  it('A7 · an attempt interrupted after the credit was reserved is recovered as UNKNOWN (never re-sent, never charged twice); a cancelled one is closed', async () => {
    const { d, slug } = await event(3)
    const id = await registration(slug, { status: 'pending' })
    await regsLib.approveRegistration(id, UID)
    // The interrupted instance: it claimed the send and reserved the unit, then died before Meta.
    const { reserveWhatsAppFunding, confirmationHoldLedgerId } = await import('@/lib/whatsapp/funding')
    const unitKey = `wa_reg_${id}`
    const held = await reserveWhatsAppFunding({ organizerUid: UID, draftId: d, unitKey, holdLedgerId: confirmationHoldLedgerId(id, unitKey),
      legacyPricePaise: 0, source: 'registration_confirmation', ledger: { referenceId: id, description: 'interrupted', eventSlug: slug, metadata: {} } } as never)
    expect(held.ok).toBe(true)
    const { Timestamp } = await import('firebase-admin/firestore')
    await adminDb.doc(`registrations/${id}`).update({ approvalWhatsAppState: 'sending', approvalWhatsAppAt: Timestamp.fromMillis(Date.now() - 11 * 60_000) })
    const { drainApprovalWhatsApp } = await import('@/lib/registrations/approvalWhatsApp')
    expect((await drainApprovalWhatsApp({ deadlineMs: Date.now() + 30_000 })).recovered).toBeGreaterThanOrEqual(1)
    expect(h.sends.filter(x => x.callbackData?.includes(id))).toHaveLength(0)
    expect(await reg(id)).toMatchObject({ approvalWhatsAppState: 'done', whatsappStatus: 'unknown' })
    // …with the deterministic comm-log row the organizer confirms delivery and retries from.
    const { unknownLogId } = await import('@/lib/whatsapp/acceptance')
    const row = (await adminDb.doc(`emailLogs/${unknownLogId(unitKey)}`).get()).data()
    trees.add(`emailLogs/${unknownLogId(unitKey)}`)
    expect(row).toMatchObject({ channel: 'whatsapp', deliveryUnknown: true, registrationId: id, status: 'failed' })
    expect((await allowance(d)).consumed).toBe(1)                  // the one reserved unit, nothing more

    // A queued approval whose registration is no longer confirmed sends nothing and closes the marker.
    const id2 = await registration(slug, { status: 'pending' })
    await regsLib.approveRegistration(id2, UID)
    await adminDb.doc(`registrations/${id2}`).update({ status: 'cancelled' })
    await sendApprovalWhatsApp(id2)
    expect(h.sends.filter(x => x.callbackData?.includes(id2))).toHaveLength(0)
    expect((await reg(id2)).approvalWhatsAppState).toBe('done')
  }, T)

  it('A8 · two drains racing over the same STALE attempt: only one claims it (a send that completes is never marked unknown)', async () => {
    const { d, slug } = await event(3)
    const id = await registration(slug, { status: 'pending' })
    await regsLib.approveRegistration(id, UID)
    const { Timestamp } = await import('firebase-admin/firestore')
    await adminDb.doc(`registrations/${id}`).update({ approvalWhatsAppState: 'sending', approvalWhatsAppAt: Timestamp.fromMillis(Date.now() - 11 * 60_000) })
    const { drainApprovalWhatsApp } = await import('@/lib/registrations/approvalWhatsApp')
    await Promise.all([1, 2, 3].map(() => drainApprovalWhatsApp({ deadlineMs: Date.now() + 30_000 })))
    expect(h.sends.filter(x => x.callbackData?.includes(id))).toHaveLength(1)        // nothing was held ⇒ it is sent, once
    expect(await reg(id)).toMatchObject({ approvalWhatsAppState: 'done', whatsappStatus: 'sent' })
    expect((await allowance(d)).consumed).toBe(1)
  }, T)

  it('A9 · the drain PAGES: every due approval is reached even with a tiny page size', async () => {
    const { slug } = await event(10)
    const ids: string[] = []
    for (let i = 0; i < 4; i++) { const id = await registration(slug, { status: 'pending' }); await regsLib.approveRegistration(id, UID); ids.push(id) }
    const { drainApprovalWhatsApp, APPROVAL_WA_QUEUE_GRACE_MS } = await import('@/lib/registrations/approvalWhatsApp')
    await drainApprovalWhatsApp({ deadlineMs: Date.now() + 60_000, limit: 1, maxPages: 500, nowMs: Date.now() + APPROVAL_WA_QUEUE_GRACE_MS + 1_000 })
    for (const id of ids) expect((await reg(id)).approvalWhatsAppState).toBe('done')
    expect(h.sends.filter(x => ids.some(id => x.callbackData?.includes(id)))).toHaveLength(4)
  }, T)

  // ─── M · Meta outcomes ────────────────────────────────────────────────────────

  it('M1 · accepted WITH a wamid ⇒ sent, one unit consumed, one usage record, no hold left', async () => {
    const { d, slug } = await event(2)
    const id = await registration(slug)
    await confirm(id, slug)
    const r = await reg(id)
    expect(r).toMatchObject({ whatsappStatus: 'sent' })
    expect(typeof r.whatsappMessageId).toBe('string')
    expect(await allowance(d)).toMatchObject({ consumed: 1 })
    expect(await usageCount(d)).toBe(1)
    expect((await adminDb.doc(`whatsappHolds/wa_reg_${id}`).get()).exists).toBe(false)
  }, T)

  it('M2 · Meta REJECTED (HTTP 400) ⇒ failed, the unit is given back, nothing charged', async () => {
    const { d, slug } = await event(2)
    const id = await registration(slug)
    h.next.push(async () => ({ success: false, httpStatus: 400, error: 'Template not found', code: 132001 }))
    await confirm(id, slug)
    expect(await settledStatus(id)).toBe('failed')
    expect((await allowance(d)).consumed).toBe(0)
    await consistent(d)
  }, T)

  it('M3 · TIMEOUT (no HTTP answer) ⇒ unknown, hold KEPT, deterministic log row, never re-sent automatically', async () => {
    const { d, slug } = await event(2)
    const id = await registration(slug)
    h.next.push(async () => ({ success: false, httpStatus: undefined, error: 'The operation was aborted due to timeout' }))
    await confirm(id, slug)
    expect((await reg(id)).whatsappStatus).toBe('unknown')
    expect((await allowance(d)).consumed).toBe(1)                                       // hold kept
    expect((await adminDb.doc(`emailLogs/waun_wa_reg_${id}`).get()).get('deliveryUnknown')).toBe(true)
    await confirm(id, slug); await sendConfirmationEmail(emailArgs(id, slug))
    expect(h.sends).toHaveLength(1)                                                     // no automatic resend
  }, T)

  it('M4 · accepted WITHOUT a wamid ⇒ UNKNOWN (was: no record at all), hold kept, never re-sent; the webhook bills it ONCE', async () => {
    const { d, slug } = await event(2)
    const id = await registration(slug)
    h.next.push(async () => ({ success: true, messageId: undefined, status: 'accepted' }))
    await confirm(id, slug)
    expect((await reg(id)).whatsappStatus).toBe('unknown')
    const log = (await adminDb.doc(`emailLogs/waun_wa_reg_${id}`).get()).data()!
    expect(log).toMatchObject({ deliveryUnknown: true, channel: 'whatsapp' })
    expect((await allowance(d)).consumed).toBe(1)
    expect(await usageCount(d)).toBe(1)                                                  // the hold itself
    await confirm(id, slug); await sendApprovalWhatsApp(id)
    expect(h.sends).toHaveLength(1)                                                      // no automatic resend

    // Meta's status webhook arrives with the wamid and our callback data ⇒ the acceptance is recorded
    // against the SAME hold: billed once, never twice, however many callbacks arrive.
    const ev = { wamid: `wamid.${P}.late`, status: 'sent' as const, timestampMs: Date.now(), callbackData: h.sends[0].callbackData }
    expect(await reconcile(ev)).toBe('recovered')
    expect(await reconcile(ev)).toBe('already')
    expect(await reconcile({ ...ev, status: 'delivered' })).toBe('already')
    expect((await reg(id)).whatsappStatus).toBe('sent')
    expect((await allowance(d)).consumed).toBe(1)
    expect((await adminDb.doc(`communicationUsage/wa_msg_wamid.${P}.late`).get()).exists).toBe(true)
  }, T)

  it('D1 · duplicate status callbacks for an already-recorded message change nothing', async () => {
    const { d, slug } = await event(2)
    const id = await registration(slug)
    await confirm(id, slug)
    const wamid = String((await reg(id)).whatsappMessageId)
    const ev = { wamid, status: 'delivered' as const, timestampMs: Date.now(), callbackData: h.sends[0].callbackData }
    for (let i = 0; i < 3; i++) expect(await reconcile(ev)).toBe('already')
    expect((await allowance(d)).consumed).toBe(1)
    expect(await usageCount(d)).toBe(1)
  }, T)

  // ─── C · units and concurrency ────────────────────────────────────────────────

  it('C1 · no units bought, or used up ⇒ skipped, nothing sent, nothing charged (no legacy balance)', async () => {
    const none = await event(null)
    const a = await registration(none.slug)
    await adminDb.doc(`organizerWallets/${UID}`).set({ balancePaise: 100_000, currency: 'INR' })
    trees.add(`organizerWallets/${UID}`)
    await confirm(a, none.slug)
    expect(await settledStatus(a)).toBe('skipped_allowance_exhausted')
    const used = await event(1)
    const b = await registration(used.slug), c = await registration(used.slug)
    await confirm(b, used.slug); await confirm(c, used.slug)
    expect(await settledStatus(c)).toBe('skipped_allowance_exhausted')
    expect(h.sends).toHaveLength(1)
    expect((await adminDb.doc(`organizerWallets/${UID}`).get()).get('balancePaise')).toBe(100_000)   // legacy balance untouched
  }, T)

  it('C2 · 8 concurrent confirmations against 3 units ⇒ exactly 3 sent and charged, 5 skipped, never over', async () => {
    const { d, slug } = await event(3)
    const ids = await Promise.all(Array.from({ length: 8 }, () => registration(slug)))
    await Promise.all(ids.map(id => confirm(id, slug)))
    const statuses = await Promise.all(ids.map(id => settledStatus(id)))
    expect(statuses.filter(s => s === 'sent')).toHaveLength(3)
    expect(statuses.filter(s => s === 'skipped_allowance_exhausted')).toHaveLength(5)
    expect(h.sends).toHaveLength(3)
    expect(await allowance(d)).toMatchObject({ purchased: 3, consumed: 3 })
    expect(await usageCount(d)).toBe(3)
  }, T)

  it('C3 · concurrent duplicates of ONE confirmation ⇒ one message, one unit', async () => {
    const { d, slug } = await event(5)
    const id = await registration(slug)
    await Promise.all([confirm(id, slug), confirm(id, slug), confirm(id, slug), confirm(id, slug)])
    expect(h.sends).toHaveLength(1)
    expect((await allowance(d)).consumed).toBe(1)
  }, T)

  // ─── L · pending-review switches reach the live event at approval ─────────────

  it('L1 · approval copies ONLY whatsappEnabled / certEnabled / smsEnabled from the reviewed draft; absent flags and everything else untouched', async () => {
    const draftId = `${P}-ld`, slug = `${P}-live`
    trees.add(`users/${UID}/eventDrafts/${draftId}`); trees.add(`events/${slug}`)
    const passes = [{ id: 'p1', name: 'Entry', price: 500, quantity: 100, status: 'active' }]
    await adminDb.doc(`users/${UID}/eventDrafts/${draftId}`).set({
      status: 'pending_review', lifecycleStatus: 'pending_review',
      eventDetails: { info: { name: 'Live sync' }, seo: { urlSlug: slug } },
      // Phase 5F.2 — the draft also turns the cancellation WhatsApp switch on (a fourth service flag)
      pricing: { eventType: 'paid', whatsappEnabled: true, certEnabled: true, whatsappCancellationEnabled: true, passes: [{ ...passes[0], price: 999 }] },   // smsEnabled absent
    })
    await adminDb.doc(`events/${slug}`).set({
      uid: UID, draftId, slug, status: 'pending_review', lifecycleStatus: 'pending_review',
      eventDetails: { info: { name: 'Live sync' }, seo: { urlSlug: slug } },
      pricing: { eventType: 'paid', whatsappEnabled: false, certEnabled: false, smsEnabled: true, passes },
    })
    const r = await lifecycle.applyLifecycleTransition(UID, draftId, 'approve', undefined, undefined, `${P}-admin`, { expectedStatus: 'pending_review' })
    expect(r, JSON.stringify(r)).toMatchObject({ success: true })
    const live = (await adminDb.doc(`events/${slug}`).get()).data()!
    expect(live.lifecycleStatus).toBe('published')
    expect(live.pricing).toMatchObject({ whatsappEnabled: true, certEnabled: true, smsEnabled: true, whatsappCancellationEnabled: true })   // sms untouched (draft had none)
    expect((live.pricing as { passes: { price: number }[] }).passes[0].price).toBe(500)                  // no price / pass copied
    // Phase 5F.2 (documented correction) — four service flags, still flags only
    expect(lifecycle.APPROVAL_SYNCED_SERVICE_FLAGS).toEqual(['whatsappEnabled', 'certEnabled', 'smsEnabled', 'whatsappCancellationEnabled'])
  }, T)
})
