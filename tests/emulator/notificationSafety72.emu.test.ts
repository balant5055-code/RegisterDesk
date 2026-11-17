// Batch 7.2 — notification safety on REAL Firestore (private emulator project).
//
// Real: the WhatsApp confirmation retry route + library (claim, eligibility, funding holds, acceptance), the logs list,
// the STOP record + inbound STOP/START processing, the organizer WhatsApp sender, the outbox worker, the cancellation-
// email recovery route + module, the cancellation-email delivery and its eligibility.
// Stubbed: the Meta provider (records every send), the email engine (records every email; availability switchable), the
// workspace authorization (records the permission asked for), Sentry. No provider is reachable.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const UID = `ns72-org-${P}`
const OTHER = `ns72-other-${P}`

const h = vi.hoisted(() => ({
  sends: [] as Array<{ to: string; templateName?: string }>,
  emails: [] as Array<{ type: string; to: string }>,
  emailAvailable: true,
  seq: 0,
  afterReserve: null as null | (() => Promise<void>),
  onResolveOrganizer: null as null | (() => Promise<void>),
  consentFails: false,
  permissions: [] as string[],
}))

vi.mock('@/lib/whatsapp', async orig => {
  const real = await orig<typeof import('@/lib/whatsapp')>()
  return {
    ...real,
    getMetaProvider: async () => ({
      phoneNumberId: 'PN', apiVersion: 'v21.0',
      sendTemplate: async (m: { to?: string; templateName?: string }) => {
        h.sends.push({ to: String(m.to), templateName: m.templateName })
        return { success: true, messageId: `wamid.ns72.${P}.${++h.seq}`, status: 'accepted' }
      },
    }),
    hasWhatsAppTemplate: () => true,
    resolveWhatsAppTemplate: (_t: unknown, to: string) => ({ ok: true, message: { to, templateName: 'ns72_confirm', languageCode: 'en', bodyParameters: [] } }),
    // the organizer sender builds its message here — the hook lands a STOP between its two STOP reads
    resolveWhatsAppTemplateByType: (_t: unknown, to: string) => ({ ok: true, message: { to, templateName: 'ns72_org', languageCode: 'en', bodyParameters: [] } }),
  }
})
vi.mock('@/lib/communications/resolveCommunicationConfig', async orig => {
  const real = await orig<typeof import('@/lib/communications/resolveCommunicationConfig')>()
  return { ...real, getCommunicationConfig: async () => { const c = await real.getCommunicationConfig(); return { ...c, whatsapp: { ...c.whatsapp, enabled: true } } } }
})
// The REAL funding, with a hook right after a hold is taken (a cancellation / refund landing mid-retry).
vi.mock('@/lib/whatsapp/funding', async orig => {
  const real = await orig<typeof import('@/lib/whatsapp/funding')>()
  return {
    ...real,
    reserveWhatsAppFunding: async (r: Parameters<typeof real.reserveWhatsAppFunding>[0]) => {
      const out = await real.reserveWhatsAppFunding(r)
      if (out.ok && h.afterReserve) { const f = h.afterReserve; h.afterReserve = null; await f() }
      return out
    },
  }
})
// The REAL STOP record — with a switch that makes the consent READ fail (fail-closed tests), and a hook that runs on the
// organizer sender's first STOP read (a STOP landing between its two reads).
vi.mock('@/lib/whatsapp/broadcastConsent', async orig => {
  const real = await orig<typeof import('@/lib/whatsapp/broadcastConsent')>()
  return {
    ...real,
    isWhatsAppNumberOptedOut: async (phone: string) => {
      if (h.consentFails) throw new Error('consent store unavailable')
      const out = await real.isWhatsAppNumberOptedOut(phone)
      if (h.onResolveOrganizer) { const f = h.onResolveOrganizer; h.onResolveOrganizer = null; await f() }
      return out
    },
  }
})
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => h.emailAvailable,
      send: async (type: string, p: Record<string, unknown>) => { h.emails.push({ type, to: String(p.to) }); return { success: true, messageId: `m_${h.emails.length}` } },
    },
  }
})
vi.mock('@/lib/team/workspace', () => ({
  authorizeWorkspace: async (_req: unknown, permission: string) => { h.permissions.push(permission); return { ok: true, workspaceUid: `ns72-org-${process.pid}`, callerUid: `ns72-member-${process.pid}` } },
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))

const STOP_REASON = 'Not sent — the recipient replied STOP to WhatsApp messages'

describeEmu('Batch 7.2 · notification safety (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let consent: typeof import('@/lib/whatsapp/broadcastConsent')
  let ao: typeof import('@/lib/notifications/attendeeOutbox')
  const D = `ns72-d-${P}`, SLUG = `ns72-ev-${P}`
  let n = 0, wamidSeq = 0

  const phoneFor = (i: number) => `+9198767${String(30000 + i).slice(-5)}`
  const inbound = (phone: string, text: string, atMs = Date.now()) =>
    consent.applyInboundOptCommands([{ wamid: `wamid.in.ns72.${P}.${++wamidSeq}`, from: phone.replace('+', ''), type: 'text', text, metaTimestampMs: atMs }])
  async function reg(over: Record<string, unknown> = {}, slug = SLUG) {
    const i = ++n, id = `ns72-r-${P}-${i}`, phone = phoneFor(i)
    await db.doc(`registrations/${id}`).set({
      id, eventSlug: slug, eventName: 'Safety Run', passId: 'p1', passName: '5K', organizerUid: UID,
      attendee: { name: 'Asha Synthetic', email: `ns72.${P}.${i}@example.test`, phone }, status: 'confirmed', paymentStatus: 'not_required',
      amount: 0, ticketCode: `RD-N${i}`, registeredAt: FS.Timestamp.now(), ...over,
    })
    return { id, phone }
  }
  const regDoc = async (id: string) => (await db.doc(`registrations/${id}`).get()).data() as Record<string, unknown>
  const consumed = async () => ((await db.doc(`eventServiceAllowances/${D}`).get()).data() as { whatsapp: { consumed: number } }).whatsapp.consumed
  const billing = async () => ({
    consumed: await consumed(),
    heldNow:  (await db.collection('whatsappHolds').where('organizerUid', '==', UID).get()).docs.filter(d => d.get('state') !== 'released').length,
    usage:    (await db.collection('communicationUsage').where('organizerUid', '==', UID).get()).size,
    ledger:   (await db.collection('walletTransactions').where('organizerUid', '==', UID).get()).size,
  })
  async function failedLog(r: { id: string; phone: string }) {
    const ref = db.collection('emailLogs').doc(`ns72-log-${P}-${++n}`)
    await ref.set({ organizerUid: UID, channel: 'whatsapp', templateKey: 'registration_confirmation', registrationId: r.id, eventSlug: SLUG, eventName: 'Safety Run', status: 'failed', error: 'old refusal', provider: 'meta', recipientPhone: r.phone, createdAt: FS.Timestamp.now() })
    return ref
  }
  const retryRoute = async (logId: string) => {
    const { POST } = await import('@/app/api/organizer/whatsapp-logs/[logId]/retry/route')
    const res = await POST(new NextRequest(`http://x/api/organizer/whatsapp-logs/${logId}/retry`, { method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: '{}' }), { params: Promise.resolve({ logId }) })
    return { status: res.status, body: await res.json() as { success: boolean; error?: string } }
  }
  const listRow = async (logId: string) => {
    const { GET } = await import('@/app/api/organizer/whatsapp-logs/route')
    const res = await GET(new NextRequest(`http://x/api/organizer/whatsapp-logs?eventSlug=${SLUG}&limit=100`, { headers: { Authorization: 'Bearer t' } }))
    return ((await res.json()) as { logs: Array<{ id: string; retryAvailable: boolean }> }).logs.find(l => l.id === logId)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').includes('private')) throw new Error('private demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    consent = await import('@/lib/whatsapp/broadcastConsent')
    ao = await import('@/lib/notifications/attendeeOutbox')
    await db.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', email: `${UID}@example.test`, name: 'Org' })
    await db.doc(`users/${UID}/eventDrafts/${D}`).set({ status: 'published', lifecycleStatus: 'published', eventDetails: { info: { name: 'Safety Run' }, seo: { urlSlug: SLUG } } })
    await db.doc(`events/${SLUG}`).set({
      uid: UID, draftId: D, slug: SLUG, lifecycleStatus: 'published', pricing: { whatsappEnabled: true },
      eventDetails: { info: { name: 'Safety Run' }, schedule: { startDate: '2099-01-01', startTime: '06:00' }, venue: { type: 'physical', physical: { name: 'Marina', city: 'Chennai' } } },
    })
    await db.doc(`eventServiceAllowances/${D}`).set({ draftId: D, organizerUid: UID, whatsapp: { purchased: 100, consumed: 0, onExhausted: 'block' } })
  }, T)
  beforeEach(() => { h.emailAvailable = true; h.afterReserve = null; h.onResolveOrganizer = null; h.consentFails = false; h.permissions.length = 0 })
  afterAll(async () => {
    for (const c of ['registrations', 'emailLogs', 'notificationOutbox', 'events', 'eventServiceAllowances', 'whatsappHolds', 'communicationUsage', 'whatsappBroadcastOptOuts', 'whatsappConsentAudit', 'whatsappAcceptances']) {
      const snap = await db.collection(c).get()
      for (const d of snap.docs) if (d.id.includes(`ns72`) || JSON.stringify(d.data()).includes(`ns72`)) await d.ref.delete().catch(() => null)
    }
    for (const u of [UID, OTHER]) await db.recursiveDelete(db.doc(`users/${u}`)).catch(() => null)
  }, T)

  // ═══ H-1 · WhatsApp confirmation retry: authoritative registration state ════════════════════════════════════════════
  describe('H-1 · confirmation retry status gate', () => {
    for (const [label, over, reason] of [
      ['CANCELLED', { status: 'cancelled' }, 'registration_cancelled'],
      ['fully REFUNDED', { paymentStatus: 'refunded', amount: 50_000 }, 'payment_refunded'],
      ['refund in progress', { paymentStatus: 'refund_pending', amount: 50_000 }, 'payment_refund_pending'],
      ['rejected', { status: 'rejected' }, 'registration_rejected'],
    ] as const) {
      it(`a ${label} registration: 409, suppressed with the reason + actor, nothing sent, nothing funded or charged`, async () => {
        const r = await reg({ ...over, whatsappStatus: 'failed' })
        const log = await failedLog(r)
        const before = await billing(); const sends0 = h.sends.length
        expect((await listRow(log.id))?.retryAvailable).toBe(false)                    // the list does not offer it
        const res = await retryRoute(log.id)
        expect(res.status).toBe(409)
        expect(h.sends.length).toBe(sends0)
        expect(await billing()).toEqual(before)
        const row = (await log.get()).data()!
        expect(row).toMatchObject({ status: 'skipped', suppressedReason: reason })
        expect(row.retries).toHaveLength(1)
        expect(row.retries[0]).toMatchObject({ by: `ns72-member-${P}`, via: 'whatsapp_retry', outcome: reason })
        expect((await retryRoute(log.id)).status).toBe(409)                             // not claimable again
        expect(h.sends.length).toBe(sends0)
      }, T)
    }

    it('a VALID (confirmed) registration: the retry sends once, charges one unit, records the actor in the history', async () => {
      const r = await reg({ whatsappStatus: 'failed' })
      const log = await failedLog(r)
      expect((await listRow(log.id))?.retryAvailable).toBe(true)
      const c0 = await consumed(); const sends0 = h.sends.length
      const res = await retryRoute(log.id)
      expect(res.status).toBe(200)
      expect(h.sends.length).toBe(sends0 + 1)
      expect(await consumed()).toBe(c0 + 1)
      const row = (await log.get()).data()!
      expect(row).toMatchObject({ status: 'sent' })
      expect(row.retries).toEqual([expect.objectContaining({ by: `ns72-member-${P}`, outcome: 'sent' })])
      expect((await regDoc(r.id)).whatsappStatus).toBe('sent')
    }, T)

    it('cancelled AFTER the claim and funding, BEFORE Meta: the hold is handed back, nothing sent or charged', async () => {
      const r = await reg({ whatsappStatus: 'failed' })
      const log = await failedLog(r)
      const before = await billing(); const sends0 = h.sends.length
      h.afterReserve = async () => { await db.doc(`registrations/${r.id}`).update({ status: 'cancelled' }) }
      const res = await retryRoute(log.id)
      expect(res.status).toBe(409)
      expect(h.afterReserve).toBeNull()                                                 // the hold WAS taken
      expect(h.sends.length).toBe(sends0)
      expect(await billing()).toEqual(before)                                           // released: no unit consumed
      expect((await log.get()).data()).toMatchObject({ status: 'skipped', suppressedReason: 'registration_cancelled' })
    }, T)

    it('refunded AFTER the claim and funding: the same — never charged', async () => {
      const r = await reg({ whatsappStatus: 'failed', amount: 50_000, paymentStatus: 'paid' })
      const log = await failedLog(r)
      const before = await billing(); const sends0 = h.sends.length
      h.afterReserve = async () => { await db.doc(`registrations/${r.id}`).update({ paymentStatus: 'refunded' }) }
      expect((await retryRoute(log.id)).status).toBe(409)
      expect(h.sends.length).toBe(sends0)
      expect(await billing()).toEqual(before)
      expect((await log.get()).data()).toMatchObject({ status: 'skipped', suppressedReason: 'payment_refunded' })
    }, T)

    it('STOP still applies to a valid registration (unchanged); the retry permission is broadcasts', async () => {
      const r = await reg({ whatsappStatus: 'failed' })
      const log = await failedLog(r)
      await inbound(r.phone, 'STOP')
      const sends0 = h.sends.length
      expect((await retryRoute(log.id)).status).toBe(409)
      expect(h.sends.length).toBe(sends0)
      expect((await log.get()).data()).toMatchObject({ status: 'skipped', error: STOP_REASON })
      expect(h.permissions).toContain('broadcasts')
    }, T)

    it('another organizer\'s log row: 403, nothing read for sending', async () => {
      const r = await reg({ whatsappStatus: 'failed' })
      const log = await failedLog(r)
      await log.update({ organizerUid: OTHER })
      const sends0 = h.sends.length
      expect((await retryRoute(log.id)).status).toBe(403)
      expect(h.sends.length).toBe(sends0)
      expect((await log.get()).data()).toMatchObject({ status: 'failed' })              // untouched
    }, T)
  })

  // ═══ M-4 · organizer WhatsApp STOP ══════════════════════════════════════════════════════════════════════════════════
  describe('M-4 · organizer WhatsApp STOP', () => {
    const ORG_PHONE = `+91987679${String(P % 10000).padStart(4, '0')}`
    let orgSend: typeof import('@/lib/notifications/organizerWhatsApp').sendOrganizerWhatsApp
    beforeAll(async () => {
      ;({ sendOrganizerWhatsApp: orgSend } = await import('@/lib/notifications/organizerWhatsApp'))
      await db.doc(`users/${UID}`).set({ mobile: { e164: ORG_PHONE, verified: true } }, { merge: true })
    }, T)
    const send = () => orgSend({ type: 'ORGANIZER_PAYOUT_PROCESSED' as never, organizerUid: UID, variables: { organizerName: 'Org', amount: '₹10' } })
    const orgRows = async () => (await db.collection('emailLogs').where('organizerUid', '==', UID).where('templateKey', '==', 'ORGANIZER_PAYOUT_PROCESSED').get()).docs.map(d => ({ id: d.id, ...d.data() } as Record<string, unknown>))
    // the sender submits the NORMALIZED number (no '+'): compare digits
    const sendsTo = () => h.sends.filter(s => s.to.replace(/\D/g, '') === ORG_PHONE.replace(/\D/g, '')).length
    it('control: with no STOP on the number the organizer message IS sent (so "not sent" below is meaningful)', async () => {
      const s0 = sendsTo()
      await send()
      expect(sendsTo()).toBe(s0 + 1)
    }, T)

    it('opted out (STOP) ⇒ Meta not called, one skip row with the STOP reason; nothing charged (free channel)', async () => {
      await inbound(ORG_PHONE, 'STOP')
      const rows0 = (await orgRows()).length, s0 = sendsTo()
      await send()
      await new Promise(r => setTimeout(r, 200))
      expect(sendsTo()).toBe(s0)
      const rows = await orgRows()
      expect(rows.length).toBe(rows0 + 1)
      expect(rows.find(x => x.status === 'skipped' && x.error === STOP_REASON)).toBeDefined()
      expect(rows.every(x => x.costPaise === 0)).toBe(true)
    }, T)

    it('START / UNSTOP ⇒ sent again (same record); a retry route cannot resend organizer rows', async () => {
      await inbound(ORG_PHONE, 'UNSTOP', Date.now() + 1000)
      const s0 = sendsTo()
      await send()
      expect(sendsTo()).toBe(s0 + 1)
      const skipRow = (await orgRows()).find(x => x.status === 'skipped' && x.error === STOP_REASON)!
      const res = await retryRoute(String(skipRow.id))
      expect(res.status).toBe(422)                                                     // organizer templates are never retryable
      expect(sendsTo()).toBe(s0 + 1)
    }, T)

    it('STOP arriving between the first STOP read and the provider submission ⇒ not sent', async () => {
      const s0 = sendsTo(), rows0 = (await orgRows()).length
      h.onResolveOrganizer = async () => { await inbound(ORG_PHONE, 'STOP', Date.now() + 2000) }
      await send()
      await new Promise(r => setTimeout(r, 200))
      expect(h.onResolveOrganizer).toBeNull()                                          // the first read ran, then STOP landed
      expect(sendsTo()).toBe(s0)
      const rows = await orgRows()
      expect(rows.length).toBe(rows0 + 1)
      expect(rows.filter(x => x.status === 'skipped' && x.error === STOP_REASON).length).toBeGreaterThanOrEqual(2)
      await inbound(ORG_PHONE, 'START', Date.now() + 3000)                             // restore for later tests
    }, T)

    it('the consent lookup FAILING ⇒ fail closed: not sent, a skip row says consent could not be verified', async () => {
      const { ORGANIZER_WA_CONSENT_UNVERIFIED } = await import('@/lib/notifications/organizerWhatsApp')
      const s0 = sendsTo()
      h.consentFails = true
      await send()
      await new Promise(r => setTimeout(r, 200))
      expect(sendsTo()).toBe(s0)
      expect((await orgRows()).find(x => x.status === 'skipped' && x.error === ORGANIZER_WA_CONSENT_UNVERIFIED)).toBeDefined()
    }, T)

    it('attendee transactional STOP is unchanged: a STOP-suppressed attendee retry still refuses while opted out', async () => {
      const r = await reg({ whatsappStatus: 'failed' })
      const log = await failedLog(r)
      await inbound(r.phone, 'STOP')
      h.consentFails = false
      const sends0 = h.sends.length
      expect((await retryRoute(log.id)).status).toBe(409)
      expect(h.sends.length).toBe(sends0)
    }, T)
  })

  // ═══ M-3 · mandatory cancellation email recovery ════════════════════════════════════════════════════════════════════
  describe('M-3 · failed cancellation email recovery', () => {
    const CD = `ns72-cd-${P}`, CSLUG = `ns72-cev-${P}`
    let cancelledAtMs = 0
    let outbox: typeof import('@/lib/notifications/outbox')
    beforeAll(async () => {
      outbox = await import('@/lib/notifications/outbox')
      cancelledAtMs = Date.now() - 60_000
      await db.doc(`users/${UID}/eventDrafts/${CD}`).set({ status: 'published', lifecycleStatus: 'cancelled', eventDetails: { info: { name: 'Cancelled Run' }, seo: { urlSlug: CSLUG } } })
      await db.doc(`events/${CSLUG}`).set({
        uid: UID, draftId: CD, slug: CSLUG, lifecycleStatus: 'cancelled', cancelledAt: FS.Timestamp.fromMillis(cancelledAtMs), cancelReason: 'Venue flooded',
        eventDetails: { info: { name: 'Cancelled Run' }, schedule: { startDate: '2099-01-01' } },
      })
    }, T)
    const stage = async () => {
      const r = await reg({}, CSLUG)
      const id = ao.eventCancelledOutboxId(CSLUG, cancelledAtMs, r.id)
      await ao.createAttendeeNotification(id, { kind: 'attendee', notification: 'event_cancelled', registrationId: r.id, eventSlug: CSLUG, cancelledAtMs })
      return { ...r, oid: id }
    }
    const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown>
    /** Drives the REAL outbox worker until the message stops being due-now (bounded). */
    const deliver = (id: string) => outbox.deliverOutboxMessage(id)
    /** The provider is down for good: the outbox exhausts its attempts and ends 'failed' (attempts fast-forwarded). */
    async function failForGood(id: string) {
      h.emailAvailable = false
      expect(await deliver(id)).toBe('retry')                                          // provider unavailable ⇒ RETRYABLE
      expect(await box(id)).toMatchObject({ status: 'pending', attempts: 1 })
      await db.collection('notificationOutbox').doc(id).update({ attempts: 7, nextAttemptAt: FS.Timestamp.fromMillis(Date.now() - 1) })
      expect(await deliver(id)).toBe('failed')
      expect(await box(id)).toMatchObject({ status: 'failed', attempts: 8 })
      h.emailAvailable = true
    }
    const recover = async (draftId = CD) => {
      const { POST } = await import('@/app/api/organizer/events/[eventId]/cancellation-notices/route')
      const res = await POST(new NextRequest(`http://x/api/organizer/events/${draftId}/cancellation-notices`, { method: 'POST', headers: { Authorization: 'Bearer t' } }), { params: Promise.resolve({ eventId: draftId }) })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }
    const mails = (to: string) => h.emails.filter(e => e.type === 'EVENT_CANCELLED' && e.to === to).length
    const emailOf = async (id: string) => String(((await regDoc(id)).attendee as { email: string }).email)

    it('a FAILED cancellation email (provider down ~a day) is recovered: same message id, delivered ONCE, actor audited', async () => {
      const m = await stage()
      await failForGood(m.oid)
      const to = await emailOf(m.id)
      expect(mails(to)).toBe(0)
      const r = await recover()
      expect(r.status).toBe(200)
      expect(r.body).toMatchObject({ success: true, resent: 1 })
      expect(h.permissions.at(-1)).toBe('broadcasts')
      const armed = await box(m.oid)
      expect(armed).toMatchObject({ status: 'pending', attempts: 0 })
      expect(armed.manualRetries).toEqual([expect.objectContaining({ by: `ns72-member-${P}`, previousStatus: 'failed', previousAttempts: 8 })])
      expect(String(armed.lastError)).toContain('provider unavailable')                 // history kept
      expect(await deliver(m.oid)).toBe('sent')
      expect(mails(to)).toBe(1)
      expect(await box(m.oid)).toMatchObject({ status: 'sent' })
      // a second recovery finds nothing to resend; the delivered email is never sent again
      expect((await recover()).body).toMatchObject({ resent: 0 })
      expect(await deliver(m.oid)).toBe('done')
      expect(mails(to)).toBe(1)
    }, T)

    it('two concurrent recoveries re-arm the message ONCE (one audit entry) and it is delivered once', async () => {
      const m = await stage()
      await failForGood(m.oid)
      const [a, b] = await Promise.all([recover(), recover()])
      expect([a.body.resent, b.body.resent].map(Number).reduce((x, y) => x + y, 0)).toBe(1)
      expect((await box(m.oid)).manualRetries).toHaveLength(1)
      const to = await emailOf(m.id)
      await Promise.all([deliver(m.oid), deliver(m.oid)])
      expect(mails(to)).toBe(1)
    }, T)

    it('provider still unavailable after recovery ⇒ the message stays RETRYABLE (pending, backoff), never dropped', async () => {
      const m = await stage()
      await failForGood(m.oid)
      expect((await recover()).body).toMatchObject({ resent: 1 })
      h.emailAvailable = false
      expect(await deliver(m.oid)).toBe('retry')
      expect(await box(m.oid)).toMatchObject({ status: 'pending', attempts: 1 })
      h.emailAvailable = true
      await db.collection('notificationOutbox').doc(m.oid).update({ nextAttemptAt: FS.Timestamp.fromMillis(Date.now() - 1) })
      expect(await deliver(m.oid)).toBe('sent')
      expect(mails(await emailOf(m.id))).toBe(1)
    }, T)

    it('only FAILED messages are eligible: delivered, unconfirmed, pending and other-cancellation messages are refused', async () => {
      const { rearmFailedCancellationEmail } = await import('@/lib/notifications/cancellationEmailRecovery')
      const sent = await stage(); expect(await deliver(sent.oid)).toBe('sent')
      const unconf = await stage(); await db.collection('notificationOutbox').doc(unconf.oid).update({ status: 'unconfirmed', 'skipped.attendee': 'unconfirmed' })
      const pending = await stage()
      const other = await stage()
      await db.collection('notificationOutbox').doc(other.oid).update({ status: 'failed', 'audience.cancelledAtMs': cancelledAtMs - 5_000 })
      expect(await rearmFailedCancellationEmail(sent.oid, CSLUG, cancelledAtMs, 'x')).toEqual({ kind: 'refused', reason: 'already_delivered' })
      expect(await rearmFailedCancellationEmail(unconf.oid, CSLUG, cancelledAtMs, 'x')).toEqual({ kind: 'refused', reason: 'not_resendable' })
      expect(await rearmFailedCancellationEmail(pending.oid, CSLUG, cancelledAtMs, 'x')).toEqual({ kind: 'refused', reason: 'not_failed' })
      expect(await rearmFailedCancellationEmail(other.oid, CSLUG, cancelledAtMs, 'x')).toEqual({ kind: 'refused', reason: 'other_cancellation' })
      // a failed message whose recipient was already delivered (a crash after the send) is never re-armed
      const crashed = await stage()
      await db.collection('notificationOutbox').doc(crashed.oid).update({ status: 'failed', 'delivered.attendee': true })
      expect(await rearmFailedCancellationEmail(crashed.oid, CSLUG, cancelledAtMs, 'x')).toEqual({ kind: 'refused', reason: 'already_delivered' })
      // and the route recovers none of them
      expect((await recover()).body).toMatchObject({ resent: 0 })
    }, T)

    it('a restored registration (no longer holding a place) is re-armed but delivery re-checks and skips it — no email', async () => {
      const m = await stage()
      await failForGood(m.oid)
      await db.doc(`registrations/${m.id}`).update({ status: 'refunded' })
      expect((await recover()).body).toMatchObject({ resent: 1 })
      expect(await deliver(m.oid)).toBe('skipped')
      expect(mails(await emailOf(m.id))).toBe(0)
    }, T)

    it('tenant isolation: another organizer\'s event is not found; a non-cancelled event is refused; nothing re-armed', async () => {
      const m = await stage()
      await failForGood(m.oid)
      await db.doc(`users/${OTHER}/eventDrafts/ns72-od-${P}`).set({ status: 'published', eventDetails: { seo: { urlSlug: CSLUG } } })
      expect((await recover(`ns72-od-${P}`)).status).toBe(404)                         // not under THIS workspace
      expect((await recover(D)).status).toBe(409)                                       // published, not cancelled
      expect(await box(m.oid)).toMatchObject({ status: 'failed' })
      expect((await recover()).body).toMatchObject({ resent: 1 })
    }, T)

    it('the organizer preference never suppresses the mandatory email (unchanged)', async () => {
      await db.doc(`users/${UID}`).set({ communications: { sendEventCancellation: false } }, { merge: true })
      const m = await stage()
      await failForGood(m.oid)
      expect((await recover()).body).toMatchObject({ resent: 1 })
      expect(await deliver(m.oid)).toBe('sent')
      expect(mails(await emailOf(m.id))).toBe(1)
      await db.doc(`users/${UID}`).set({ communications: { sendEventCancellation: true } }, { merge: true })
    }, T)
  })
})
