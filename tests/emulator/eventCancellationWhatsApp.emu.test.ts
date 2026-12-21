// Phase 5F.2 — the event-cancellation WhatsApp on REAL Firestore (private emulator, demo project only).
//
// Real: the organizer /status route + lifecycle, the cancellation protection pass, the attendee outbox (lease, backoff,
// 'unconfirmed'), the platform configuration read, STOP records, the prepaid allowance ledger + funding holds, the
// acceptance record and the status-webhook recovery. Stubbed: Meta ENTIRELY (a scripted provider — no request leaves the
// process, no real recipient), the email engine (recorded), workspace auth, Razorpay, Sentry, Next's after().

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `ecw${process.pid}`

const h = vi.hoisted(() => ({
  emails: [] as Array<{ type: string; to: string }>,
  wa: [] as Array<{ to: string; templateName: string; languageCode: string; callbackData?: string }>,
  waNext: [] as Array<'ok' | '4xx' | '5xx' | 'timeout'>,
  waDelayMs: 0,
  stopThrows: false,
  onStopCheck: null as null | (() => Promise<unknown>),
  afters: [] as Array<() => unknown>,
  uid: '',
  n: 0,
  // Phase 5F.3 — the email engine refuses (a definite failure), and the Super Admin guard's verdict
  emailFail: false,
  superUid: '' as string,
  // Phase 5F.3.1 — the monitoring reads fail (simulates an unreadable / index-refused query)
  monitorThrows: false,
}))
vi.mock('@/lib/notifications/cancellationMonitoring', async orig => {
  const real = await orig<typeof import('@/lib/notifications/cancellationMonitoring')>()
  return {
    ...real,
    getCancellationNoticeHealth: async () => { if (h.monitorThrows) throw new Error('simulated: query failed'); return real.getCancellationNoticeHealth() },
    getEventCancellationNoticeSummary: async (slug: string, at: number | null) => { if (h.monitorThrows) throw new Error('simulated: query failed'); return real.getEventCancellationNoticeSummary(slug, at) },
  }
})
vi.mock('@/lib/admin/financialGuard', async orig => {
  const real = await orig<typeof import('@/lib/admin/financialGuard')>()
  const { NextResponse } = await import('next/server')
  return { ...real, requireSuperAdmin: async () => (h.superUid ? { uid: h.superUid } : { response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }) }
})
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (type: string, p: Record<string, unknown>) => {
        h.emails.push({ type, to: String(p.to) })
        return h.emailFail ? { success: false, error: 'mailbox unavailable (stub)' } : { success: true }
      },
    },
  }
})
vi.mock('@/lib/whatsapp', async orig => {
  const real = await orig<typeof import('@/lib/whatsapp')>()
  return {
    ...real,
    getMetaProvider: async () => ({
      channel: 'whatsapp', phoneNumberId: 'stub', businessAccountId: 'stub',
      sendTemplate: async (m: { to: string; templateName: string; languageCode: string; callbackData?: string }) => {
        if (h.waDelayMs) await new Promise(r => setTimeout(r, h.waDelayMs))
        h.wa.push(m)
        const s = h.waNext.shift() ?? 'ok'
        if (s === '4xx') return { success: false, httpStatus: 400, code: 131026, error: 'Message undeliverable' }
        if (s === '5xx') return { success: false, httpStatus: 503, error: 'Service unavailable' }
        if (s === 'timeout') return { success: false, error: 'timeout' }
        return { success: true, messageId: `wamid.${P}.${++h.n}` }
      },
      sendTestMessage: async () => { throw new Error('not in tests') },
    }),
  }
})
vi.mock('@/lib/whatsapp/broadcastConsent', async orig => {
  const real = await orig<typeof import('@/lib/whatsapp/broadcastConsent')>()
  return { ...real, isWhatsAppNumberOptedOut: async (phone: string) => { await h.onStopCheck?.(); if (h.stopThrows) throw new Error('STOP store unavailable'); return real.isWhatsAppNumberOptedOut(phone) } }
})
vi.mock('@/lib/team/workspace', () => ({ authorizeWorkspace: async () => ({ ok: true, workspaceUid: h.uid, callerUid: h.uid }) }))
vi.mock('@/lib/registrations/sendWhatsAppConfirmation', () => ({ sendWhatsAppConfirmation: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_ecw', RAZORPAY_KEY_SECRET: 'x',
  razorpay: { orders: { fetchPayments: async () => ({ items: [] }) }, payments: { fetchMultipleRefund: async () => ({ items: [] }), refund: async () => { throw new Error('no refund in this suite') } } },
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => { h.afters.push(fn) } }))

describeEmu('Phase 5F.2 · event cancellation WhatsApp (real Firestore, Meta stubbed)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let outbox: typeof import('@/lib/notifications/outbox')
  let pol: typeof import('@/lib/whatsapp/eventCancellationPolicy')
  let prot: typeof import('@/lib/registrations/eventCancellationProtection')
  let consent: typeof import('@/lib/whatsapp/broadcastConsent')
  let recovery: typeof import('@/lib/whatsapp/acceptanceRecovery')
  let cfg: typeof import('@/lib/config/businessConfigService')
  const ORG = `${P}-org`
  let n = 0

  const tick = () => new Promise(r => setTimeout(r, 60))
  const flush = async () => { for (let i = 0; i < 6; i++) { await tick(); if (!h.afters.length) break; while (h.afters.length) await h.afters.shift()!() } }
  const drainAll = async (now = Date.now()) => { await flush(); for (let i = 0; i < 4; i++) await outbox.drainOutbox(50, now) }
  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  const ledger = async (slug: string) => (await db.collection('eventServiceAllowances').doc(slug).get()).get('whatsapp') as { purchased: number; consumed: number }
  const waFor = (phone: string) => h.wa.filter(m => m.to === phone)
  const emailsTo = (to: string) => h.emails.filter(e => e.type === 'EVENT_CANCELLED' && e.to === to)

  const record = (o: Record<string, unknown> = {}) => {
    const id = { templateName: 'event_cancelled', language: 'en_US', version: 1 }
    return { enabled: true, ...id, metaTemplateId: '1234567890', approvalStatus: 'approved', metaStatusRaw: 'APPROVED', verifiedAt: new Date(Date.now() - 60_000).toISOString() /* 5F.2 follow-up: evidence must be < 24 h old */, verifiedBy: 'super-test', ...o }
  }
  /** The platform block in the (emulator) configuration document. null removes it (= never configured). */
  async function setPlatform(rec: Record<string, unknown> | null) {
    const ref = db.collection('system').doc('businessConfiguration')
    await ref.set({ communication: { whatsapp: { eventCancellation: rec === null ? FS.FieldValue.delete() : rec } }, _meta: { version: 1 } }, { merge: true })
    cfg.businessConfig.invalidateCache()
  }
  async function seedEvent(slug: string, o: { cancelSwitch?: boolean; whatsapp?: boolean; units?: number } = {}) {
    await db.doc(`users/${ORG}/eventDrafts/${slug}`).set({
      lifecycleStatus: 'published', status: 'published',
      eventDetails: { info: { name: `Event ${slug}` }, seo: { urlSlug: slug }, schedule: { startDate: '2099-01-01', startTime: '06:00' } },
    })
    await db.collection('events').doc(slug).set({
      slug, uid: ORG, draftId: slug, lifecycleStatus: 'published', totalCapacity: null, planType: 'paid_event',
      eventDetails: { info: { name: `Event ${slug}` }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02', startTime: '06:00', endTime: '12:00', timezone: 'Asia/Kolkata' }, venue: { type: 'physical', physical: { name: 'Marina', city: 'Chennai' } } },
      pricing: {
        passes: [{ id: 'p1', name: '5K', price: 0, status: 'active', unlimited: true, quantity: null }],
        whatsappEnabled: o.whatsapp ?? true,
        ...(o.cancelSwitch === undefined ? {} : { whatsappCancellationEnabled: o.cancelSwitch }),
      },
    })
    await db.collection('eventServiceAllowances').doc(slug).set({ draftId: slug, organizerUid: ORG, whatsapp: { purchased: o.units ?? 10, consumed: 0, onExhausted: 'block' } })
  }
  async function seedReg(slug: string, o: Record<string, unknown> = {}) {
    const id = `${P}-r${++n}`
    const phone = `9198765${String(10000 + n).slice(-5)}`
    const email = `att.${P}.${n}@example.test`
    await db.collection('registrations').doc(id).set({
      id, eventSlug: slug, eventName: `Event ${slug}`, passId: 'p1', passName: '5K', organizerUid: ORG,
      attendee: { name: `Attendee ${n}`, email, phone: `+${phone}` }, status: 'confirmed', paymentStatus: 'not_required', amount: 0,
      ticketCode: `RD-${String(n).padStart(8, '0')}`, registeredAt: FS.Timestamp.now(), ...o,
    })
    return { id, email, phone }
  }
  async function statusCancel(slug: string) {
    h.uid = ORG
    const { POST } = await import('@/app/api/organizer/events/[eventId]/status/route')
    const res = await POST(new NextRequest(`http://x/api/organizer/events/${slug}/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cancel', cancelReason: 'Venue flooded' }) }), { params: Promise.resolve({ eventId: slug }) })
    return res.status
  }
  const cancelledAt = async (slug: string) => ((await db.collection('events').doc(slug).get()).get('cancelledAt') as { toMillis(): number }).toMillis()
  const waId = (slug: string, at: number, regId: string) => pol.eventCancelledWhatsAppOutboxId(slug, at, regId)
  const waMessages = async (regId: string) => (await db.collection('notificationOutbox').where('audience.registrationId', '==', regId).get()).docs
    .filter(d => (d.get('audience') as { notification?: string }).notification === 'event_cancelled_whatsapp')

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    outbox = await import('@/lib/notifications/outbox')
    pol = await import('@/lib/whatsapp/eventCancellationPolicy')
    prot = await import('@/lib/registrations/eventCancellationProtection')
    consent = await import('@/lib/whatsapp/broadcastConsent')
    recovery = await import('@/lib/whatsapp/acceptanceRecovery')
    cfg = await import('@/lib/config/businessConfigService')
    await db.doc(`users/${ORG}`).set({ uid: ORG, role: 'organizer', accountStatus: 'active', workspaceOwner: true, email: `${ORG}@example.test` })
  }, T)
  beforeEach(async () => {
    await flush(); h.afters.length = 0; h.emails.length = 0; h.wa.length = 0; h.waNext.length = 0; h.waDelayMs = 0; h.stopThrows = false; h.onStopCheck = null
    h.emailFail = false; h.superUid = ''; h.monitorThrows = false
    await setPlatform(record())
  }, T)
  afterAll(async () => {
    await setPlatform(null).catch(() => null)
    for (const c of ['registrations', 'notificationOutbox', 'emailLogs', 'eventCancellationProtection', 'events', 'cancellationLiabilities', 'eventServiceAllowances', 'whatsappHolds', 'communicationUsage', consent.WHATSAPP_OPT_OUTS]) {
      const snap = await db.collection(c).get()
      for (const d of snap.docs) if (d.id.includes(P) || JSON.stringify(d.data()).includes(P)) await d.ref.delete().catch(() => null)
    }
  }, T)

  it('1 · DEFAULT configuration (no platform block) sends no WhatsApp — the email still goes', async () => {
    await setPlatform(null)
    const slug = `${P}-ev-default`
    await seedEvent(slug, { cancelSwitch: true })
    const a = await seedReg(slug)
    expect(await statusCancel(slug)).toBe(200)
    await drainAll()
    expect(await waMessages(a.id)).toHaveLength(0)
    expect(h.wa).toHaveLength(0)
    expect(emailsTo(a.email)).toHaveLength(1)
  }, T)

  it('2 · platform ON with the event switch OFF (and absent) sends nothing', async () => {
    for (const [i, sw] of [false, undefined].entries()) {
      const slug = `${P}-ev-evoff${i}`
      await seedEvent(slug, { cancelSwitch: sw })
      const a = await seedReg(slug)
      await statusCancel(slug); await drainAll()
      expect(await waMessages(a.id)).toHaveLength(0)
      expect(emailsTo(a.email)).toHaveLength(1)
    }
    expect(h.wa).toHaveLength(0)
  }, T)

  it('3 · event ON with the platform switch OFF sends nothing', async () => {
    await setPlatform(record({ enabled: false }))
    const slug = `${P}-ev-platoff`
    await seedEvent(slug, { cancelSwitch: true })
    const a = await seedReg(slug)
    await statusCancel(slug); await drainAll()
    expect(await waMessages(a.id)).toHaveLength(0)
    expect(h.wa).toHaveLength(0)
  }, T)

  it('4 · incorrect approval evidence (stale version / malformed / unverified) sends nothing', async () => {
    for (const [i, rec] of [record({ version: 2 }), { ...record(), verifiedAt: 'soon' }, record({ approvalStatus: 'unverified', metaTemplateId: '' })].entries()) {
      await setPlatform(rec)
      const slug = `${P}-ev-badappr${i}`
      await seedEvent(slug, { cancelSwitch: true })
      const a = await seedReg(slug)
      await statusCancel(slug); await drainAll()
      expect(await waMessages(a.id)).toHaveLength(0)
    }
    expect(h.wa).toHaveLength(0)
  }, T)

  it('5 · all gates pass: exactly ONE message, sent once, one prepaid unit, accepted — and the email too', async () => {
    const slug = `${P}-ev-ok`
    await seedEvent(slug, { cancelSwitch: true, units: 5 })
    const a = await seedReg(slug)
    expect(await statusCancel(slug)).toBe(200)
    const at = await cancelledAt(slug)
    expect(await box(waId(slug, at, a.id))).toMatchObject({ status: 'pending', audience: { notification: 'event_cancelled_whatsapp', registrationId: a.id, eventSlug: slug, cancelledAtMs: at } })
    await drainAll()
    expect(waFor(a.phone)).toHaveLength(1)
    expect(waFor(a.phone)[0]).toMatchObject({ templateName: 'event_cancelled', languageCode: 'en_US', callbackData: `rd1:evc:${a.id}:${at}` })
    expect(await box(waId(slug, at, a.id))).toMatchObject({ status: 'sent' })
    expect(await ledger(slug)).toMatchObject({ purchased: 5, consumed: 1 })
    const unitKey = pol.eventCancelledWhatsAppUnitKey(slug, at, a.id)
    expect((await db.collection('eventServiceAllowances').doc(slug).collection('usage').doc(unitKey).get()).get('acceptedWamid')).toMatch(/^wamid\./)
    expect((await db.collection('whatsappHolds').doc(unitKey).get()).exists).toBe(false)
    expect(emailsTo(a.email)).toHaveLength(1)
  }, T)

  it('6 · a duplicate cancellation pass (replay + cron) creates no duplicate message or send', async () => {
    const slug = `${P}-ev-dup`
    await seedEvent(slug, { cancelSwitch: true })
    const a = await seedReg(slug)
    await statusCancel(slug); await drainAll()
    await db.collection('eventCancellationProtection').doc(slug).update({ status: 'running', cursor: null })
    await prot.drainEventCancellationProtections({ budgetMs: 20_000 })
    await prot.protectCancelledEvent(slug, { budgetMs: 8_000 })
    await drainAll(); await drainAll(Date.now() + 86_400_000)
    expect(await waMessages(a.id)).toHaveLength(1)
    expect(waFor(a.phone)).toHaveLength(1)
    expect((await ledger(slug)).consumed).toBe(1)
  }, T)

  it('7 · concurrent workers cannot double-reserve or double-send', async () => {
    const slug = `${P}-ev-conc`
    await seedEvent(slug, { cancelSwitch: true })
    const a = await seedReg(slug)
    await statusCancel(slug)
    h.afters.length = 0                                                     // do not let the inline delivery run
    const id = waId(slug, await cancelledAt(slug), a.id)
    h.waDelayMs = 150
    await Promise.all([1, 2, 3, 4].map(() => outbox.deliverOutboxMessage(id)))
    h.waDelayMs = 0
    await drainAll()
    expect(waFor(a.phone)).toHaveLength(1)
    expect((await ledger(slug)).consumed).toBe(1)
  }, T)

  it('8 · STOP recorded after staging blocks the send (no hold, no charge)', async () => {
    const slug = `${P}-ev-stop`
    await seedEvent(slug, { cancelSwitch: true })
    const a = await seedReg(slug)
    await statusCancel(slug)
    h.afters.length = 0
    await db.collection(consent.WHATSAPP_OPT_OUTS).doc(consent.whatsappPhoneKey(a.phone)!).set({ state: 'opted_out', phoneKey: consent.whatsappPhoneKey(a.phone), note: P })
    await drainAll()
    expect(await box(waId(slug, await cancelledAt(slug), a.id))).toMatchObject({ status: 'skipped', skipReason: 'opted_out' })
    expect(waFor(a.phone)).toHaveLength(0)
    expect((await ledger(slug)).consumed).toBe(0)
  }, T)

  it('9 · a STOP lookup failure blocks the send (retryable, no hold) — and the retry re-checks it', async () => {
    const slug = `${P}-ev-stopfail`
    await seedEvent(slug, { cancelSwitch: true })
    const a = await seedReg(slug)
    await statusCancel(slug)
    const id = waId(slug, await cancelledAt(slug), a.id)
    h.stopThrows = true
    await flush()
    expect(await box(id)).toMatchObject({ status: 'pending', attempts: 1 })
    expect(waFor(a.phone)).toHaveLength(0)
    expect((await ledger(slug)).consumed).toBe(0)
    // the retry passes through STOP again: now opted out ⇒ still nothing sent
    h.stopThrows = false
    await db.collection(consent.WHATSAPP_OPT_OUTS).doc(consent.whatsappPhoneKey(a.phone)!).set({ state: 'opted_out', note: P })
    await db.collection('notificationOutbox').doc(id).update({ nextAttemptAt: FS.Timestamp.now() })
    expect(await outbox.deliverOutboxMessage(id)).toBe('skipped')
    expect(waFor(a.phone)).toHaveLength(0)
  }, T)

  it('10 · insufficient prepaid capacity blocks the send — the email is unaffected', async () => {
    const slug = `${P}-ev-nofunds`
    await seedEvent(slug, { cancelSwitch: true, units: 1 })
    const a = await seedReg(slug), b = await seedReg(slug)
    await statusCancel(slug); await drainAll()
    expect(h.wa).toHaveLength(1)                                            // one unit ⇒ one message
    expect((await ledger(slug)).consumed).toBe(1)
    const at = await cancelledAt(slug)
    const statuses = [await box(waId(slug, at, a.id)), await box(waId(slug, at, b.id))].map(m => `${m?.status}:${m?.skipReason ?? ''}`).sort()
    expect(statuses).toEqual(['sent:', 'skipped:whatsapp_capacity_required'])
    expect(emailsTo(a.email)).toHaveLength(1); expect(emailsTo(b.email)).toHaveLength(1)
  }, T)

  it('11 · a definite 4xx refusal releases the hold (unit back) and retries through every gate', async () => {
    const slug = `${P}-ev-4xx`
    await seedEvent(slug, { cancelSwitch: true })
    const a = await seedReg(slug)
    h.waNext.push('4xx')
    await statusCancel(slug); await flush()
    const at = await cancelledAt(slug), id = waId(slug, at, a.id)
    expect(await box(id)).toMatchObject({ status: 'pending', attempts: 1 })
    expect((await ledger(slug)).consumed).toBe(0)
    expect((await db.collection('whatsappHolds').doc(pol.eventCancelledWhatsAppUnitKey(slug, at, a.id)).get()).exists).toBe(false)
    expect(emailsTo(a.email)).toHaveLength(1)
  }, T)

  it('12–14 · 5xx / timeout keep the hold, are never resent; the webhook settles that hold ONCE; a duplicate webhook is a no-op', async () => {
    for (const [i, kind] of (['5xx', 'timeout'] as const).entries()) {
      const slug = `${P}-ev-unk${i}`
      await seedEvent(slug, { cancelSwitch: true })
      const a = await seedReg(slug)
      h.waNext.push(kind)
      await statusCancel(slug)
      await drainAll(); await drainAll(Date.now() + 2 * 86_400_000)
      const at = await cancelledAt(slug), id = waId(slug, at, a.id), unitKey = pol.eventCancelledWhatsAppUnitKey(slug, at, a.id)
      expect(await box(id)).toMatchObject({ status: 'unconfirmed' })
      expect(waFor(a.phone)).toHaveLength(1)                                // never resent
      expect((await ledger(slug)).consumed).toBe(1)                         // hold KEPT
      expect((await db.collection('whatsappHolds').doc(unitKey).get()).exists).toBe(true)
      expect((await db.collection('emailLogs').doc(`waun_${unitKey}`).get()).get('deliveryUnknown')).toBe(true)
      // Meta's status webhook proves the acceptance
      const wamid = `wamid.${P}.late${i}`
      const ev = { wamid, status: 'sent' as const, timestampMs: Date.now(), callbackData: `rd1:evc:${a.id}:${at}` }
      expect(await recovery.reconcileWhatsAppAcceptance(ev)).toBe('recovered')
      expect(await recovery.reconcileWhatsAppAcceptance(ev)).toBe('already')
      expect(await recovery.reconcileWhatsAppAcceptance({ ...ev, status: 'delivered' })).toBe('already')
      expect((await ledger(slug)).consumed).toBe(1)                         // settled against the SAME hold, once
      expect((await db.collection('eventServiceAllowances').doc(slug).collection('usage').doc(unitKey).get()).get('acceptedWamid')).toBe(wamid)
      expect((await db.collection('whatsappHolds').doc(unitKey).get()).exists).toBe(false)
      expect((await db.collection('communicationUsage').where('providerMessageId', '==', wamid).get()).size).toBe(1)
      const log = await db.collection('emailLogs').doc(`waun_${unitKey}`).get()
      expect(log.get('status')).toBe('sent'); expect(log.get('deliveryUnknown')).toBeUndefined()   // the unknown row upgraded, not duplicated
    }
  }, T)

  it('15–16 · WhatsApp blocked or failing: the email is sent once, and no cancellation / financial state changes', async () => {
    const slug = `${P}-ev-iso`
    await seedEvent(slug, { cancelSwitch: true })
    const a = await seedReg(slug)
    for (let i = 0; i < 8; i++) h.waNext.push('4xx')
    await statusCancel(slug)
    await flush()
    const snapshot = async () => JSON.stringify({
      reg: (await db.collection('registrations').doc(a.id).get()).data(),
      ev: (({ lifecycleStatus, cancelledAt, cancelReason }) => ({ lifecycleStatus, cancelledAt, cancelReason }))((await db.collection('events').doc(slug).get()).data() as Record<string, unknown>),
      liability: (await db.collection('cancellationLiabilities').doc(a.id).get()).data() ?? null,
      wallet: (await db.collection('organizerWallets').doc(ORG).get()).data() ?? null,
      purchased: (await ledger(slug)).purchased,
      marker: (({ status, cancelledAtMs, protected: prot2, scanned }) => ({ status, cancelledAtMs, prot2, scanned }))((await db.collection('eventCancellationProtection').doc(slug).get()).data() as Record<string, unknown>),
    })
    const before = await snapshot()
    const id = waId(slug, await cancelledAt(slug), a.id)
    for (let i = 0; i < 9; i++) { await db.collection('notificationOutbox').doc(id).update({ nextAttemptAt: FS.Timestamp.now() }).catch(() => null); await outbox.deliverOutboxMessage(id) }
    expect(await box(id)).toMatchObject({ status: 'failed' })              // retries exhausted, visible
    expect((await ledger(slug)).consumed).toBe(0)                           // every refusal gave its unit back
    expect(await snapshot()).toBe(before)
    await drainAll()
    expect(emailsTo(a.email)).toHaveLength(1)
  }, T)

  it('16b · the event switch turned OFF after the gates passed: the unit goes back, nothing is sent, the email still goes', async () => {
    await setPlatform(record())
    const slug = `${P}-ev-race`
    await seedEvent(slug, { cancelSwitch: true })
    const a = await seedReg(slug)
    h.onStopCheck = async () => { await db.collection('events').doc(slug).update({ 'pricing.whatsappCancellationEnabled': false }) }
    await statusCancel(slug); await drainAll()
    expect(await box(waId(slug, await cancelledAt(slug), a.id))).toMatchObject({ status: 'skipped', skipReason: 'event_disabled' })
    expect(h.wa).toHaveLength(0)
    expect((await ledger(slug)).consumed).toBe(0)
    expect(emailsTo(a.email)).toHaveLength(1)
  }, T)

  it('18 · the event switch: only the OWNING organizer can change it (PATCH /edit writes draft + live); absent stays off', async () => {
    const slug = `${P}-ev-edit`
    await seedEvent(slug)                                                   // switch absent ⇒ off
    const chosen = { version: 1, categories: { certificateReady: false } }                // an edit must not lose these
    for (const p of [`events/${slug}`, `users/${ORG}/eventDrafts/${slug}`]) await db.doc(p).update({ whatsappNotifications: chosen })
    expect((await db.collection('events').doc(slug).get()).get('pricing.whatsappCancellationEnabled')).toBeUndefined()
    const { PATCH } = await import('@/app/api/organizer/events/[eventId]/edit/route')
    const patch = (as: string, v: boolean) => { h.uid = as; return PATCH(new NextRequest(`http://x/api/organizer/events/${slug}/edit`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ whatsappCancellationEnabled: v }) }), { params: Promise.resolve({ eventId: slug }) }) }
    const intruder = `${P}-intruder`
    expect((await patch(intruder, true)).status).toBe(404)                  // not their draft
    expect((await db.collection('events').doc(slug).get()).get('pricing.whatsappCancellationEnabled')).toBeUndefined()
    const own = await patch(ORG, true)
    expect(own.status, JSON.stringify(await own.clone().json())).toBe(200)
    expect((await db.collection('events').doc(slug).get()).get('pricing.whatsappCancellationEnabled')).toBe(true)
    expect((await db.doc(`users/${ORG}/eventDrafts/${slug}`).get()).get('pricing.whatsappCancellationEnabled')).toBe(true)
    for (const p of [`events/${slug}`, `users/${ORG}/eventDrafts/${slug}`]) expect((await db.doc(p).get()).get('whatsappNotifications')).toEqual(chosen)
    // the general WhatsApp switch is untouched by it
    expect((await db.collection('events').doc(slug).get()).get('pricing.whatsappEnabled')).toBe(true)
  }, T)

  it('17 · a gate switched OFF after staging blocks delivery (event switch, then platform switch)', async () => {
    const s1 = `${P}-ev-late1`, s2 = `${P}-ev-late2`
    await seedEvent(s1, { cancelSwitch: true }); await seedEvent(s2, { cancelSwitch: true })
    const a = await seedReg(s1), b = await seedReg(s2)
    await statusCancel(s1); await statusCancel(s2)
    h.afters.length = 0
    const id1 = waId(s1, await cancelledAt(s1), a.id), id2 = waId(s2, await cancelledAt(s2), b.id)
    expect(await box(id1)).toBeDefined(); expect(await box(id2)).toBeDefined()
    await db.collection('events').doc(s1).update({ 'pricing.whatsappCancellationEnabled': false })
    expect(await outbox.deliverOutboxMessage(id1)).toBe('skipped')
    await setPlatform(record({ enabled: false }))
    expect(await outbox.deliverOutboxMessage(id2)).toBe('skipped')
    expect(await box(id1)).toMatchObject({ skipReason: 'event_disabled' })
    expect(await box(id2)).toMatchObject({ skipReason: 'platform_disabled' })
    expect(h.wa).toHaveLength(0)
    expect((await ledger(s1)).consumed + (await ledger(s2)).consumed).toBe(0)
  }, T)

  // ═══ 5F.2 follow-up ═══════════════════════════════════════════════════════════════════════════════════════════════

  const H = 3_600_000
  const ago = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()
  async function retryRoute(logId: string, as = ORG) {
    h.uid = as
    const { POST } = await import('@/app/api/organizer/whatsapp-logs/[logId]/retry/route')
    const res = await POST(new NextRequest(`http://x/api/organizer/whatsapp-logs/${logId}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }), { params: Promise.resolve({ logId }) })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  /** Cancels an event whose only registration finds NO capacity: the ids of its message, unit and log row. */
  async function capacitySkipped(name: string) {
    const slug = `${P}-${name}`
    await seedEvent(slug, { cancelSwitch: true, units: 0 })
    const a = await seedReg(slug)
    await statusCancel(slug); await drainAll()
    const at = await cancelledAt(slug)
    const unitKey = pol.eventCancelledWhatsAppUnitKey(slug, at, a.id)
    return { slug, a, at, id: waId(slug, at, a.id), unitKey, logId: `wacap_${unitKey}` }
  }
  const addCapacity = (slug: string, n: number) => db.collection('eventServiceAllowances').doc(slug).set({ whatsapp: { purchased: n } }, { merge: true })
  const holdExists = async (slug: string, unitKey: string) => (await db.collection('whatsappHolds').doc(unitKey).get()).exists
    || (await db.collection('eventServiceAllowances').doc(slug).collection('usage').doc(unitKey).get()).exists

  it('F1 · approval evidence older than 24 h blocks staging AND a message staged while it was fresh', async () => {
    await setPlatform(record({ verifiedAt: ago(25 * H) }))
    const s1 = `${P}-ev-stale1`
    await seedEvent(s1, { cancelSwitch: true })
    const a = await seedReg(s1)
    await statusCancel(s1); await drainAll()
    expect(await waMessages(a.id)).toHaveLength(0)                          // not even staged
    expect(emailsTo(a.email)).toHaveLength(1)                               // the email is unaffected
    await setPlatform(record())                                             // fresh
    const s2 = `${P}-ev-stale2`
    await seedEvent(s2, { cancelSwitch: true })
    const b = await seedReg(s2)
    await statusCancel(s2)
    h.afters.length = 0
    await setPlatform(record({ verifiedAt: ago(24 * H + 60_000) }))         // expires before delivery
    const id = waId(s2, await cancelledAt(s2), b.id)
    expect(await outbox.deliverOutboxMessage(id)).toBe('skipped')
    expect(await box(id)).toMatchObject({ skipReason: 'approval_stale' })
    expect(h.wa).toHaveLength(0)
    expect((await ledger(s2)).consumed).toBe(0)
  }, T)

  it('F2 · insufficient capacity: no hold, one skipped message + one row, and NO automatic retry', async () => {
    const x = await capacitySkipped('ev-cap0')
    expect(await box(x.id)).toMatchObject({ status: 'skipped', skipReason: 'whatsapp_capacity_required' })
    expect(await holdExists(x.slug, x.unitKey)).toBe(false)
    expect((await ledger(x.slug)).consumed).toBe(0)
    expect((await db.collection('emailLogs').doc(x.logId).get()).data()).toMatchObject({ status: 'skipped', templateKey: 'event_cancelled', channel: 'whatsapp', registrationId: x.a.id })
    // capacity appears and days pass: the cron does NOT retry it on its own
    await addCapacity(x.slug, 5)
    await drainAll(Date.now() + 3 * 86_400_000)
    expect(await box(x.id)).toMatchObject({ status: 'skipped' })
    expect(h.wa).toHaveLength(0)
  }, T)

  it('F3 · retry while capacity is STILL insufficient: refused, nothing reserved, still retryable later', async () => {
    const x = await capacitySkipped('ev-cap1')
    const r = await retryRoute(x.logId)
    expect(r.status).toBe(402)
    expect(await holdExists(x.slug, x.unitKey)).toBe(false)
    expect(h.wa).toHaveLength(0)
    expect(await box(x.id)).toMatchObject({ status: 'skipped', skipReason: 'whatsapp_capacity_required' })
    expect((await db.collection('emailLogs').doc(x.logId).get()).get('status')).toBe('skipped')   // claim released
    expect(((await box(x.id))?.manualRetries as unknown[]).length).toBe(1)
  }, T)

  it('F4 · capacity added ⇒ an AUTHORIZED retry sends the SAME message once, one unit; a second retry is refused', async () => {
    const x = await capacitySkipped('ev-cap2')
    expect((await retryRoute(x.logId, `${P}-intruder`)).status).toBe(403)   // another organizer: refused, nothing claimed
    expect((await db.collection('emailLogs').doc(x.logId).get()).get('status')).toBe('skipped')
    await addCapacity(x.slug, 3)
    const r = await retryRoute(x.logId)
    expect(r, JSON.stringify(r)).toMatchObject({ status: 200, body: { success: true } })
    expect(waFor(x.a.phone)).toHaveLength(1)
    expect(waFor(x.a.phone)[0].callbackData).toBe(`rd1:evc:${x.a.id}:${x.at}`)
    expect(await box(x.id)).toMatchObject({ status: 'sent' })
    expect(await waMessages(x.a.id)).toHaveLength(1)                        // the same message — no new outbox record
    expect((await ledger(x.slug)).consumed).toBe(1)
    // again: the row is no longer a capacity skip, and the message is delivered
    expect((await retryRoute(x.logId)).status).toBe(409)
    const { retryEventCancelledWhatsApp } = await import('@/lib/whatsapp/eventCancellation')
    expect(await retryEventCancelledWhatsApp({ registrationId: x.a.id, eventSlug: x.slug, organizerUid: ORG, by: ORG })).toEqual({ kind: 'refused', reason: 'already_delivered' })
    expect(waFor(x.a.phone)).toHaveLength(1)
    expect((await ledger(x.slug)).consumed).toBe(1)
    expect((await db.collection('communicationUsage').where('eventSlug', '==', x.slug).get()).size).toBe(1)   // one charge record
  }, T)

  it('F5 · STOP after the original staging blocks the retry (nothing reserved or sent)', async () => {
    const x = await capacitySkipped('ev-cap3')
    await db.collection(consent.WHATSAPP_OPT_OUTS).doc(consent.whatsappPhoneKey(x.a.phone)!).set({ state: 'opted_out', note: P })
    await addCapacity(x.slug, 3)
    expect((await retryRoute(x.logId)).status).toBe(409)
    expect(await box(x.id)).toMatchObject({ status: 'skipped', skipReason: 'opted_out' })
    expect(await holdExists(x.slug, x.unitKey)).toBe(false)
    expect(h.wa).toHaveLength(0)
    expect((await retryRoute(x.logId)).status).toBe(409)                    // not claimable again
  }, T)

  it('F6 · a retry whose send is UNCERTAIN keeps its one hold and can never be retried again', async () => {
    const x = await capacitySkipped('ev-cap4')
    await addCapacity(x.slug, 3)
    h.waNext.push('5xx')
    expect((await retryRoute(x.logId)).status).toBe(504)
    expect(await box(x.id)).toMatchObject({ status: 'unconfirmed' })
    expect((await ledger(x.slug)).consumed).toBe(1)                         // hold kept
    expect((await retryRoute(x.logId)).status).toBe(409)
    const { retryEventCancelledWhatsApp } = await import('@/lib/whatsapp/eventCancellation')
    expect(await retryEventCancelledWhatsApp({ registrationId: x.a.id, eventSlug: x.slug, organizerUid: ORG, by: ORG })).toEqual({ kind: 'refused', reason: 'not_resendable' })
    await drainAll(Date.now() + 3 * 86_400_000)
    expect(waFor(x.a.phone)).toHaveLength(1)                                // never resent
    expect((await ledger(x.slug)).consumed).toBe(1)                         // never charged twice
  }, T)

  it('F7 · concurrent retries of one row: one claim, one send, one unit', async () => {
    const x = await capacitySkipped('ev-cap5')
    await addCapacity(x.slug, 3)
    h.waDelayMs = 120
    const rs = await Promise.all([retryRoute(x.logId), retryRoute(x.logId), retryRoute(x.logId)])
    h.waDelayMs = 0
    expect(rs.map(r => r.status).sort()).toEqual([200, 409, 409])
    expect(waFor(x.a.phone)).toHaveLength(1)
    expect((await ledger(x.slug)).consumed).toBe(1)
  }, T)

  // ═══ Phase 5F.3 · monitoring ══════════════════════════════════════════════════════════════════════════════════════

  type LogItem = { id: string; registrationId: string; eventSlug: string; templateKey: string; messageKind: string; cancellationState: string | null; retryAvailable: boolean; retryNote: string | null; retryOutcome: string | null }
  async function waLogs(as = ORG): Promise<LogItem[]> {
    h.uid = as
    const { GET } = await import('@/app/api/organizer/whatsapp-logs/route')
    const res = await GET(new NextRequest('http://x/api/organizer/whatsapp-logs?limit=200'))
    const body = await res.json() as { items?: LogItem[] }
    return body.items ?? []
  }
  async function summary(eventId: string, as = ORG) {
    h.uid = as
    const { GET } = await import('@/app/api/organizer/events/[eventId]/cancellation-notices/route')
    const res = await GET(new NextRequest(`http://x/api/organizer/events/${eventId}/cancellation-notices`), { params: Promise.resolve({ eventId }) })
    return { status: res.status, body: await res.json() as Record<string, any> }   // eslint-disable-line @typescript-eslint/no-explicit-any
  }
  async function adminView(superUid = 'super-test') {
    h.superUid = superUid
    const { GET } = await import('@/app/api/admin/whatsapp-templates/event-cancellation/route')
    const res = await GET(new NextRequest('http://x/api/admin/whatsapp-templates/event-cancellation'))
    return { status: res.status, body: await res.json() as Record<string, any> }   // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  it('M1 · an organizer cannot read another organizer’s cancellation logs or event summary', async () => {
    const x = await capacitySkipped('ev-mon1')
    const intruder = `${P}-intruder`
    expect((await waLogs(intruder)).filter(l => l.eventSlug === x.slug)).toHaveLength(0)
    expect((await summary(x.slug, intruder)).status).toBe(404)
    // the owner sees their own
    expect((await waLogs()).filter(l => l.eventSlug === x.slug).length).toBeGreaterThan(0)
    const own = await summary(x.slug)
    expect(own).toMatchObject({ status: 200, body: { success: true, cancelled: true, setting: { eventCancellationWhatsApp: true, eventWhatsApp: true, platformAvailable: true } } })
    expect(JSON.stringify(own.body)).not.toMatch(/example\.test|\+?9198765|Attendee \d/)            // counts only — nothing personal
  }, T)

  it('M2–M3 · Super Admin inspects approval status; a stale approval shows BLOCKED and nothing is changed', async () => {
    expect((await adminView('')).status).toBe(403)
    const ok = await adminView()
    expect(ok.status).toBe(200)
    expect(ok.body.freshness).toMatchObject({ state: 'fresh', sendingBlocked: false, requiredAction: 'none', lastVerifiedBy: 'super-test' })
    expect(ok.body.freshness.remainingMs).toBeGreaterThan(23 * H)
    expect(ok.body.monitoring).toMatchObject({ email: expect.any(Object), whatsapp: expect.any(Object) })
    await setPlatform(record({ verifiedAt: ago(25 * H) }))
    const before = JSON.stringify((await db.collection('system').doc('businessConfiguration').get()).data())
    const stale = await adminView()
    expect(stale.body.freshness).toMatchObject({ state: 'expired', sendingBlocked: true, requiredAction: 'verify_with_meta', remainingMs: 0 })
    expect(stale.body.record.enabled).toBe(true)                            // the switch is not touched by viewing
    expect(JSON.stringify((await db.collection('system').doc('businessConfiguration').get()).data())).toBe(before)   // no write, no extension
    await setPlatform(record({ verifiedAt: ago(19 * H) }))
    expect((await adminView()).body.freshness.state).toBe('expiring')
  }, T)

  it('M4 · a capacity skip appears ONCE despite repeated cancellation passes; retry is offered', async () => {
    const x = await capacitySkipped('ev-mon4')
    await db.collection('eventCancellationProtection').doc(x.slug).update({ status: 'running', cursor: null })
    await prot.drainEventCancellationProtections({ budgetMs: 20_000 })
    await prot.protectCancelledEvent(x.slug, { budgetMs: 8_000 })
    await drainAll(Date.now() + 86_400_000)
    const s = await summary(x.slug)
    expect(s.body.whatsapp).toMatchObject({ total: 1, skippedCapacity: 1, sent: 0 })
    expect(s.body.email).toMatchObject({ total: 1, sent: 1 })
    const rows = (await waLogs()).filter(l => l.registrationId === x.a.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: x.logId, messageKind: 'event_cancellation', cancellationState: 'skipped_capacity', retryAvailable: true, retryNote: 'capacity_skipped', retryOutcome: null })
  }, T)

  it('M5 · manual retry: still-no-capacity, then sent — the row and the counts follow', async () => {
    const x = await capacitySkipped('ev-mon5')
    expect((await retryRoute(x.logId)).status).toBe(402)
    let row = (await waLogs()).find(l => l.id === x.logId)!
    expect(row).toMatchObject({ retryOutcome: 'still_no_capacity', retryAvailable: true, cancellationState: 'skipped_capacity' })
    await addCapacity(x.slug, 2)
    expect((await retryRoute(x.logId)).status).toBe(200)
    row = (await waLogs()).find(l => l.id === x.logId)!
    expect(row).toMatchObject({ retryOutcome: 'sent', retryAvailable: false })
    const sentRow = (await waLogs()).find(l => l.registrationId === x.a.id && l.id !== x.logId)!
    expect(sentRow).toMatchObject({ messageKind: 'event_cancellation', cancellationState: 'sent', retryAvailable: false, retryNote: 'already_accepted' })
    expect((await summary(x.slug)).body.whatsapp).toMatchObject({ total: 1, sent: 1, skippedCapacity: 0 })
  }, T)

  it('M6–M7 · an UNCONFIRMED message is shown, never retryable; webhook replays do not move any count', async () => {
    const x = await capacitySkipped('ev-mon6')
    await addCapacity(x.slug, 2)
    h.waNext.push('5xx')
    expect((await retryRoute(x.logId)).status).toBe(504)
    const rows = (await waLogs()).filter(l => l.registrationId === x.a.id)
    expect(rows.find(l => l.id === x.logId)).toMatchObject({ retryOutcome: 'unconfirmed', retryAvailable: false })
    expect(rows.find(l => l.id === `waun_${x.unitKey}`)).toMatchObject({ cancellationState: 'unconfirmed', retryAvailable: false, retryNote: 'delivery_unknown' })
    expect((await retryRoute(`waun_${x.unitKey}`)).status).toBe(409)
    const s1 = (await summary(x.slug)).body.whatsapp
    expect(s1).toMatchObject({ total: 1, unconfirmed: 1 })
    const a1 = (await adminView()).body.monitoring
    // Meta's webhook proves the acceptance — twice (a replay)
    const ev = { wamid: `wamid.${P}.mon6`, status: 'sent' as const, timestampMs: Date.now(), callbackData: `rd1:evc:${x.a.id}:${x.at}` }
    expect(await recovery.reconcileWhatsAppAcceptance(ev)).toBe('recovered')
    const a2 = (await adminView()).body.monitoring
    expect(await recovery.reconcileWhatsAppAcceptance(ev)).toBe('already')
    const a3 = (await adminView()).body.monitoring
    expect(a3.whatsapp).toEqual(a2.whatsapp)                               // the replay changed nothing
    expect(a2.whatsapp).toEqual(a1.whatsapp)                               // the outbox record stays 'unconfirmed' (5A semantics)
    expect((await summary(x.slug)).body.whatsapp).toEqual(s1)
    expect((await ledger(x.slug)).consumed).toBe(1)
  }, T)

  it('M8 · a mandatory cancellation email that exhausts its retries stays visible (event, platform)', async () => {
    const slug = `${P}-ev-mon8`
    await seedEvent(slug)
    const a = await seedReg(slug)
    const a0 = (await adminView()).body.monitoring.email.failed as number
    h.emailFail = true
    await statusCancel(slug); await flush()
    const ao = await import('@/lib/notifications/attendeeOutbox')
    const id = ao.eventCancelledOutboxId(slug, await cancelledAt(slug), a.id)
    expect(await box(id)).toMatchObject({ status: 'pending', attempts: 1 })   // a retryable failure, as before (5F.1)
    expect((await summary(slug)).body.email).toMatchObject({ total: 1, pending: 1, failed: 0 })
    await db.collection('notificationOutbox').doc(id).update({ attempts: outbox.OUTBOX_MAX_ATTEMPTS - 1, nextAttemptAt: FS.Timestamp.now() })
    expect(await outbox.deliverOutboxMessage(id)).toBe('failed')
    expect((await summary(slug)).body.email).toMatchObject({ total: 1, failed: 1, pending: 0 })
    expect((await adminView()).body.monitoring.email.failed).toBe(a0 + 1)
  }, T)

  // ═══ Phase 5F.3.1 · monitoring accuracy and failure visibility ════════════════════════════════════════════════════

  /** (id, updateTime) of every document monitoring could touch — compared before / after reads. */
  async function writeFingerprint() {
    const parts: string[] = []
    for (const c of ['notificationOutbox', 'emailLogs', 'system', 'eventCancellationProtection', 'events', 'registrations', 'eventServiceAllowances']) {
      const snap = await db.collection(c).get()
      for (const d of snap.docs) parts.push(`${c}/${d.id}@${d.updateTime.toMillis()}`)
    }
    return parts.sort().join('\n')
  }

  it('P1 · repeated monitoring reads create NO writes and leave every outbox record unchanged', async () => {
    const before = await writeFingerprint()
    for (let i = 0; i < 3; i++) { await adminView(); await summary(`${P}-ev-mon4`); await waLogs() }
    const { getOperationsHealth } = await import('@/lib/operations/healthMetrics')
    await getOperationsHealth()
    expect(await writeFingerprint()).toBe(before)
  }, T)

  it('P2 · a monitoring failure: delivery unaffected; health says UNAVAILABLE (not zero); the Super Admin view says so', async () => {
    h.monitorThrows = true
    const slug = `${P}-ev-monfail`
    await seedEvent(slug)
    const a = await seedReg(slug)
    expect(await statusCancel(slug)).toBe(200)
    await drainAll()
    expect(emailsTo(a.email)).toHaveLength(1)                               // the mandatory email went out regardless
    const { getOperationsHealth, evaluateAlerts } = await import('@/lib/operations/healthMetrics')
    const health = await getOperationsHealth()
    expect(health.broadcast.cancellationMonitoringUnavailable).toEqual(['notice_counts'])
    expect(health.broadcast.cancellationEmailsFailed).toBeUndefined()        // absent — never a disguised 0
    expect(health.broadcast.cancellationWhatsAppCapacitySkipped).toBeUndefined()
    expect(health.broadcast.cancellationWhatsAppApproval).toBe('fresh')      // the other category still read
    const alerts = evaluateAlerts(health)
    expect(alerts.filter(x => x.id === 'cancellation_monitoring_unavailable')).toHaveLength(1)
    expect(alerts.some(x => x.id === 'cancellation_emails_failed')).toBe(false)
    const v = await adminView()
    expect(v.status).toBe(200)
    expect(v.body.monitoring).toBeNull()                                    // → "Counts are unavailable"
    expect(v.body.freshness.state).toBe('fresh')
    h.monitorThrows = false
    expect((await getOperationsHealth()).broadcast.cancellationMonitoringUnavailable).toBeUndefined()
  }, T)

  it('P3 · organizer summary failure exposes nothing; another organizer still gets 404 (before any read)', async () => {
    const x = await capacitySkipped('ev-monfail2')
    h.monitorThrows = true
    const own = await summary(x.slug)
    expect(own.status).toBe(500)
    expect(own.body).toEqual({ success: false, error: 'Could not load the cancellation notices. Try again.' })
    const intruder = await summary(x.slug, `${P}-intruder`)
    expect(intruder.status).toBe(404)
    expect(JSON.stringify(intruder.body)).not.toMatch(new RegExp(`${x.slug}|cancelled|whatsapp|email`))
    h.monitorThrows = false
  }, T)

  it('P4 · above the 5,000 scan limit the reason breakdown is marked PARTIAL; exact status counts stay exact', async () => {
    const tag = `${P}-bulk`
    const before = (await adminView()).body.monitoring
    const N = 5003
    for (let i = 0; i < N; i += 450) {
      const w = db.batch()
      for (let j = i; j < Math.min(N, i + 450); j++) {
        w.set(db.collection('notificationOutbox').doc(`zz_${tag}_${String(j).padStart(5, '0')}`), {
          audience: { kind: 'attendee', notification: 'event_cancelled_whatsapp', registrationId: `${tag}-r${j}`, eventSlug: `${tag}-ev`, cancelledAtMs: 1 },
          attendeeMessage: true, status: 'skipped', skipReason: j % 2 ? 'whatsapp_capacity_required' : 'invalid_phone', createdAt: FS.Timestamp.now(),
        })
      }
      await w.commit()
    }
    try {
      const m = (await adminView()).body.monitoring
      expect(m.whatsapp.skipped).toBe(before.whatsapp.skipped + N)          // exact total (count())
      expect(m.breakdown).toMatchObject({ scanned: 5000, limit: 5000, skippedTotal: before.whatsapp.skipped + N, partial: true })
      expect(m.capped).toBe(true)
      // the reasons read 5,000 of them: their sum is the scanned number, below the exact total
      const w = m.whatsapp
      expect(w.skippedCapacity + w.skippedStop + w.blockedPlatform + w.blockedEvent + w.blockedApproval + w.notApplicable).toBe(5000)
      const { evaluateAlerts, getOperationsHealth } = await import('@/lib/operations/healthMetrics')
      const health = await getOperationsHealth()
      expect(health.broadcast.cancellationWhatsAppSkipBreakdownPartial).toBe(true)
      expect(evaluateAlerts(health).find(x => x.id === 'cancellation_whatsapp_capacity_skipped')!.message).toMatch(/^At least \d+ .*partial count/)
    } finally {
      for (let i = 0; i < N; i += 450) {
        const w = db.batch()
        for (let j = i; j < Math.min(N, i + 450); j++) w.delete(db.collection('notificationOutbox').doc(`zz_${tag}_${String(j).padStart(5, '0')}`))
        await w.commit()
      }
    }
    expect((await adminView()).body.monitoring.breakdown.partial).toBe(false)   // back to exact below the limit
  }, T)

  it('RD-E360-P5 · WhatsApp restricted by a Super Admin: the cancellation email goes, no WhatsApp and no charge', async () => {
    await setPlatform(record())
    const slug = `${P}-restricted`
    await seedEvent(slug, { cancelSwitch: true })
    const a = await seedReg(slug)
    await db.doc(`eventAdminControls/${slug}`).set({ serviceRestrictions: { whatsapp: { restricted: true } } })
    await statusCancel(slug)
    await drainAll()
    expect(emailsTo(a.email)).toHaveLength(1)
    expect(waFor(a.phone)).toHaveLength(0)
    expect(await ledger(slug)).toMatchObject({ purchased: 10, consumed: 0 })
    await db.doc(`eventAdminControls/${slug}`).delete()
  }, T)
})
