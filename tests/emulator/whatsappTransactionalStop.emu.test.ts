// Phase 5B — transactional WhatsApp STOP enforcement on REAL Firestore (emulator).
//
// Real: the STOP record + inbound command processing (applyInboundOptCommands), the senders, the prepaid
// allowance funding (holds, usage, consumed counts), the acceptance record + webhook recovery, the
// approval queue claim, the attendee outbox delivery (email then WhatsApp), and the manual-retry route.
// Stubbed: the Meta provider (records every send), the email transport (records every email), auth.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const UID = `stop-org-${P}`

const h = vi.hoisted(() => ({
  sends: [] as Array<{ to: string; callbackData?: string }>,
  emails: [] as Array<{ type: string; to: string }>,
  outcome: 'ok' as 'ok' | 'timeout',
  seq: 0,
  afterReserve: null as null | ((unitKey: string) => Promise<void>),
}))

vi.mock('@/lib/whatsapp', async orig => {
  const real = await orig<typeof import('@/lib/whatsapp')>()
  return {
    ...real,
    getMetaProvider: async () => ({
      phoneNumberId: 'PN', apiVersion: 'v21.0',
      sendTemplate: async (m: { to?: string; callbackData?: string }) => {
        h.sends.push({ to: String(m.to), callbackData: m.callbackData })
        if (h.outcome === 'timeout') return { success: false, error: 'Meta API request timed out' }
        return { success: true, messageId: `wamid.stop.${P}.${++h.seq}`, status: 'accepted' }
      },
    }),
    hasWhatsAppTemplate: () => true,
    resolveWhatsAppTemplate: (_t: unknown, to: string) => ({ ok: true, message: { to, templateName: 'stop_test', languageCode: 'en', bodyParameters: [] } }),
  }
})
vi.mock('@/lib/communications/resolveCommunicationConfig', async orig => {
  const real = await orig<typeof import('@/lib/communications/resolveCommunicationConfig')>()
  return { ...real, getCommunicationConfig: async () => { const c = await real.getCommunicationConfig(); return { ...c, whatsapp: { ...c.whatsapp, enabled: true } } } }
})
// The REAL funding, with a hook that runs right after a hold is taken (a STOP landing mid-send).
vi.mock('@/lib/whatsapp/funding', async orig => {
  const real = await orig<typeof import('@/lib/whatsapp/funding')>()
  return {
    ...real,
    reserveWhatsAppFunding: async (r: Parameters<typeof real.reserveWhatsAppFunding>[0]) => {
      const out = await real.reserveWhatsAppFunding(r)
      if (out.ok && h.afterReserve) { const f = h.afterReserve; h.afterReserve = null; await f(r.unitKey) }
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
      isAvailable: () => true,
      send: async (type: string, p: Record<string, unknown>) => { h.emails.push({ type, to: String(p.to) }); return { success: true, messageId: `m_${h.emails.length}` } },
    },
  }
})
vi.mock('@/lib/team/workspace', () => ({ authorizeWorkspace: async () => ({ ok: true, workspaceUid: `stop-org-${process.pid}` }) }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))

const STOP_REASON = 'Not sent — the recipient replied STOP to WhatsApp messages'

describeEmu('Phase 5B · transactional WhatsApp STOP (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let consent: typeof import('@/lib/whatsapp/broadcastConsent')
  let confirm: typeof import('@/lib/registrations/sendWhatsAppConfirmation')
  const docs = new Set<string>()
  const D = `stop-d-${P}`, SLUG = `stop-ev-${P}`
  let n = 0, wamidSeq = 0

  const phoneFor = (i: number) => `+9198766${String(40000 + i).slice(-5)}`
  /** Meta's inbound STOP/START, exactly as the webhook hands it over (wa_id has no '+'). */
  const inbound = (phone: string, text: string, wamid = `wamid.in.${P}.${++wamidSeq}`, atMs = Date.now()) =>
    consent.applyInboundOptCommands([{ wamid, from: phone.replace('+', ''), type: 'text', text, metaTimestampMs: atMs }])
  async function reg(over: Record<string, unknown> = {}) {
    const i = ++n, id = `stop-r-${P}-${i}`, phone = phoneFor(i)
    docs.add(`registrations/${id}`)
    await db.doc(`registrations/${id}`).set({
      id, eventSlug: SLUG, eventName: 'Stop Run', passId: 'p1', passName: '5K', organizerUid: UID,
      attendee: { name: 'Asha Synthetic', email: `a.${P}.${i}@example.test`, phone }, status: 'confirmed', paymentStatus: 'not_required',
      amount: 0, ticketCode: `RD-S${i}`, registeredAt: FS.Timestamp.now(), ...over,
    })
    return { id, phone }
  }
  const regDoc = async (id: string) => (await db.doc(`registrations/${id}`).get()).data() as Record<string, unknown>
  const until = async <X,>(fn: () => Promise<X>, ok: (x: X) => boolean, ms = 5000): Promise<X> => {
    const end = Date.now() + ms
    for (;;) { const x = await fn(); if (ok(x) || Date.now() > end) return x; await new Promise(r => setTimeout(r, 50)) }
  }
  const consumed = async () => ((await db.doc(`eventServiceAllowances/${D}`).get()).data() as { whatsapp: { consumed: number } }).whatsapp.consumed
  const billing = async () => ({
    consumed:   await consumed(),
    heldNow:    (await db.collection('whatsappHolds').where('organizerUid', '==', UID).get()).size,
    usage:      (await db.collection('communicationUsage').where('organizerUid', '==', UID).get()).size,
    ledger:     (await db.collection('walletTransactions').where('organizerUid', '==', UID).get()).size,
    allowanceUsage: (await db.collection(`eventServiceAllowances/${D}/usage`).get()).docs.map(d => String(d.get('state') ?? d.get('holdState') ?? 'present')),
  })
  const logsFor = async (registrationId: string) => (await db.collection('emailLogs').where('registrationId', '==', registrationId).where('channel', '==', 'whatsapp').get()).docs
  const confirmation = (id: string) => confirm.sendWhatsAppConfirmation({ registrationId: id, organizerUid: UID, eventSlug: SLUG, attendeeName: 'Asha Synthetic', eventName: 'Stop Run', ticketCode: 'RD-S' })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    consent = await import('@/lib/whatsapp/broadcastConsent')
    confirm = await import('@/lib/registrations/sendWhatsAppConfirmation')
    await db.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', email: `${UID}@example.test`, name: 'Org' })
    await db.doc(`users/${UID}/eventDrafts/${D}`).set({ status: 'published', lifecycleStatus: 'published', eventDetails: { info: { name: 'Stop Run' }, seo: { urlSlug: SLUG } } })
    await db.doc(`events/${SLUG}`).set({
      uid: UID, draftId: D, slug: SLUG, lifecycleStatus: 'published', pricing: { whatsappEnabled: true },
      eventDetails: { info: { name: 'Stop Run' }, schedule: { startDate: '2099-01-01', startTime: '06:00' }, venue: { type: 'physical', physical: { name: 'Marina', city: 'Chennai' } } },
    })
    await db.doc(`eventServiceAllowances/${D}`).set({ draftId: D, organizerUid: UID, whatsapp: { purchased: 100, consumed: 0, onExhausted: 'block' } })
  }, T)
  afterAll(async () => {
    for (const p of docs) await db.doc(p).delete().catch(() => null)
  }, T)

  it('STOP before the notification exists ⇒ outbox delivery sends the EMAIL, suppresses WhatsApp; nothing funded', async () => {
    const r = await reg()
    expect(await inbound(r.phone, 'stop')).toMatchObject({ applied: 1 })
    const before = await billing(); const sends0 = h.sends.length, emails0 = h.emails.length
    const { deliverAttendeeNotification } = await import('@/lib/notifications/attendeeDelivery')
    const out = await deliverAttendeeNotification({ kind: 'attendee', notification: 'registration_confirmation', registrationId: r.id })
    expect(out.kind).not.toBe('skip')
    expect(h.emails.length).toBe(emails0 + 1)                                   // mandatory email delivered
    expect(h.sends.length).toBe(sends0)                                         // Meta never called
    const d = await until(() => regDoc(r.id), x => x.whatsappStatus !== undefined)
    expect(d).toMatchObject({ whatsappStatus: 'skipped_opted_out', whatsappFailureReason: STOP_REASON, status: 'confirmed', ticketCode: 'RD-S1' })
    const rows = await until(() => logsFor(r.id), x => x.length > 0)
    expect(rows.map(x => x.id)).toEqual([`waoptout_wa_reg_${r.id}`])
    expect(rows[0].data()).toMatchObject({ status: 'skipped', error: STOP_REASON, costPaise: 0 })
    expect(await billing()).toEqual(before)
  }, T)

  it('STOP after the approval was QUEUED, before the worker ran ⇒ the worker suppresses it and closes the queue', async () => {
    const r = await reg({ approvalWhatsAppState: 'queued', approvalWhatsAppAt: FS.Timestamp.now() })
    await inbound(r.phone, 'STOP')
    const before = await billing(); const sends0 = h.sends.length
    const { sendApprovalWhatsApp } = await import('@/lib/registrations/approvalWhatsApp')
    await sendApprovalWhatsApp(r.id)
    expect(h.sends.length).toBe(sends0)
    const d = await until(() => regDoc(r.id), x => x.whatsappStatus !== undefined)
    expect(d).toMatchObject({ approvalWhatsAppState: 'done', whatsappStatus: 'skipped_opted_out', status: 'confirmed' })
    expect(await billing()).toEqual(before)
  }, T)

  it('STOP lands between the hold and the Meta call ⇒ the hold is handed back (consumed unchanged), Meta not called', async () => {
    const r = await reg()
    const c0 = await consumed(); const sends0 = h.sends.length
    h.afterReserve = async () => {
      expect(await consumed()).toBe(c0 + 1)                                   // the unit really was held
      await inbound(r.phone, 'STOP')
    }
    await confirmation(r.id)
    expect(h.sends.length).toBe(sends0)
    expect(await until(consumed, x => x === c0)).toBe(c0)                      // given back
    const d = await until(() => regDoc(r.id), x => x.whatsappStatus !== undefined)
    expect(d.whatsappStatus).toBe('skipped_opted_out')
    expect((await db.collection('communicationUsage').where('organizerUid', '==', UID).get()).size).toBe(0)
  }, T)

  it('a retry can never bypass STOP: the retry route answers 409, records the attempt skipped, sends and funds nothing', async () => {
    const r = await reg({ whatsappStatus: 'failed', whatsappFailureReason: 'old refusal' })
    const logRef = db.collection('emailLogs').doc(`stop-log-${P}-${n}`)
    docs.add(logRef.path)
    await logRef.set({ organizerUid: UID, channel: 'whatsapp', templateKey: 'registration_confirmation', registrationId: r.id, eventSlug: SLUG, eventName: 'Stop Run', status: 'failed', error: 'old refusal', provider: 'meta', recipientPhone: r.phone, createdAt: FS.Timestamp.now() })
    await inbound(r.phone, 'UNSUBSCRIBE')
    const before = await billing(); const sends0 = h.sends.length
    const { POST } = await import('@/app/api/organizer/whatsapp-logs/[logId]/retry/route')
    const res = await POST(new NextRequest(`http://x/api/organizer/whatsapp-logs/${logRef.id}/retry`, { method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: '{}' }), { params: Promise.resolve({ logId: logRef.id }) })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ success: false, error: STOP_REASON })
    expect(h.sends.length).toBe(sends0)
    expect((await logRef.get()).data()).toMatchObject({ status: 'skipped', error: STOP_REASON })
    expect((await regDoc(r.id))).toMatchObject({ whatsappStatus: 'failed', whatsappFailureReason: 'old refusal' })   // untouched
    expect(await billing()).toEqual(before)
    // …and a skipped row is not claimable again
    const again = await POST(new NextRequest(`http://x/api/organizer/whatsapp-logs/${logRef.id}/retry`, { method: 'POST', headers: { Authorization: 'Bearer t' }, body: '{}' }), { params: Promise.resolve({ logId: logRef.id }) })
    expect(again.status).toBe(409)
    expect(h.sends.length).toBe(sends0)
  }, T)

  it('certificate WhatsApp after STOP ⇒ not sent, one skipped row even when generated twice, nothing funded', async () => {
    const r = await reg()
    await inbound(r.phone, 'stop.')
    const before = await billing(); const sends0 = h.sends.length
    const { sendCertificateWhatsApp } = await import('@/lib/certificates/whatsapp')
    const certId = `stop-cert-${P}`
    const args = { certificateId: certId, registrationId: r.id, organizerUid: UID, eventSlug: SLUG, attendeeName: 'Asha', eventName: 'Stop Run' }
    await sendCertificateWhatsApp(args); await sendCertificateWhatsApp(args)
    expect(h.sends.length).toBe(sends0)
    const rows = await until(() => logsFor(r.id), x => x.length > 0)
    expect(rows.map(x => x.id)).toEqual([`waoptout_wa_cert_${certId}`])
    expect(rows[0].data()).toMatchObject({ status: 'skipped', error: STOP_REASON, templateKey: 'certificate_ready', costPaise: 0 })
    expect(await billing()).toEqual(before)
  }, T)

  it('concurrent workers on an opted-out registration ⇒ no send, no hold, ONE suppression row', async () => {
    const r = await reg()
    await inbound(r.phone, 'STOP')
    const before = await billing(); const sends0 = h.sends.length
    await Promise.all([confirmation(r.id), confirmation(r.id), confirmation(r.id)])
    expect(h.sends.length).toBe(sends0)
    const rows = await until(() => logsFor(r.id), x => x.length > 0)
    await new Promise(res => setTimeout(res, 300))
    expect((await logsFor(r.id)).map(x => x.id)).toEqual([`waoptout_wa_reg_${r.id}`])
    expect(rows).toHaveLength(1)
    expect(await billing()).toEqual(before)
  }, T)

  it('a duplicate STOP webhook (same inbound message) is applied once; a later START lifts it and sending resumes normally', async () => {
    const r = await reg()
    const wamid = `wamid.in.${P}.dup`
    expect(await inbound(r.phone, 'STOP', wamid)).toMatchObject({ applied: 1, duplicates: 0 })
    expect(await inbound(r.phone, 'STOP', wamid)).toMatchObject({ applied: 0, duplicates: 1 })
    const key = consent.whatsappPhoneKey(r.phone)!
    expect((await db.collection('whatsappConsentAudit').where('phoneKey', '==', key).get()).size).toBe(1)
    expect(await consent.isWhatsAppNumberOptedOut(r.phone)).toBe(true)

    expect(await inbound(r.phone, 'START', `wamid.in.${P}.start`, Date.now() + 1000)).toMatchObject({ applied: 1 })
    expect(await consent.isWhatsAppNumberOptedOut(r.phone)).toBe(false)
    const c0 = await consumed(); const sends0 = h.sends.length
    await confirmation(r.id)
    expect(h.sends.length).toBe(sends0 + 1)                                    // normal opted-in delivery
    const d = await until(() => regDoc(r.id), x => x.whatsappStatus === 'sent')
    expect(d.whatsappStatus).toBe('sent')
    expect(await consumed()).toBe(c0 + 1)                                       // one unit, settled once
  }, T)

  it('a LATE delivery webhook for an earlier genuine send still settles after a STOP suppressed the retry — no duplicate row', async () => {
    const r = await reg()
    h.outcome = 'timeout'
    await confirmation(r.id)                                                    // genuine send, Meta never answered
    h.outcome = 'ok'
    const unknown = await until(() => regDoc(r.id), x => x.whatsappStatus === 'unknown')
    expect(unknown.whatsappStatus).toBe('unknown')
    const c0 = await consumed()                                                 // the hold is kept for the webhook
    await inbound(r.phone, 'STOP')
    // the organizer's confirmed retry of the unknown message is suppressed
    const { retryWhatsAppConfirmation } = await import('@/lib/email-logs/whatsappRetry')
    const sends0 = h.sends.length
    expect(await retryWhatsAppConfirmation({ registrationId: r.id, organizerUid: UID, eventSlug: SLUG, eventName: 'Stop Run' }, { confirmUnknownDelivery: true, attemptNonce: 'late1' }))
      .toMatchObject({ ok: false, reason: 'opted_out' })
    expect(h.sends.length).toBe(sends0)
    expect(await consumed()).toBe(c0)
    // Meta's webhook for the ORIGINAL message arrives: it is real evidence — settled once, on the kept hold
    const { reconcileWhatsAppAcceptance } = await import('@/lib/whatsapp/acceptanceRecovery')
    const original = h.sends.filter(s => s.callbackData?.includes(r.id)).at(-1)!
    const event = { wamid: `wamid.stop.${P}.late`, status: 'delivered' as const, timestampMs: Date.now(), callbackData: original.callbackData }
    expect(await reconcileWhatsAppAcceptance(event)).toBe('recovered')
    expect(await reconcileWhatsAppAcceptance(event)).toBe('already')
    expect(await consumed()).toBe(c0)                                           // no second unit
    expect((await regDoc(r.id)).whatsappStatus).toBe('sent')
    const rows = await logsFor(r.id)
    expect(rows).toHaveLength(1)                                                // the unknown row was upgraded in place
    expect(rows[0].data()).toMatchObject({ status: 'sent', providerMessageId: event.wamid })
  }, T)

  it('broadcast STOP is unchanged: the broadcast send boundary still reports opted_out', async () => {
    const r = await reg()
    const key = consent.whatsappPhoneKey(r.phone)!
    await db.doc(`registrations/${r.id}`).update({ whatsappBroadcastConsent: { state: 'opted_in', at: FS.Timestamp.now(), source: 'registration_form', version: consent.WHATSAPP_CONSENT_VERSION, phoneHash: key } })
    expect(await consent.whatsappBroadcastSendBlock(r.id, r.phone)).toBeNull()
    await inbound(r.phone, 'STOP')
    expect(await consent.whatsappBroadcastSendBlock(r.id, r.phone)).toBe('opted_out')
  }, T)

  // ─── Phase 5B.1 · recoverable suppression after START ─────────────────────────────────────────────

  const listRow = async (logId: string) => {
    const { GET } = await import('@/app/api/organizer/whatsapp-logs/route')
    const res = await GET(new NextRequest(`http://x/api/organizer/whatsapp-logs?eventSlug=${SLUG}&limit=100`, { headers: { Authorization: 'Bearer t' } }))
    const body = await res.json() as { logs: Array<{ id: string; retryAvailable: boolean; status: string }> }
    return body.logs.find(l => l.id === logId)
  }
  const retryRoute = async (logId: string) => {
    const { POST } = await import('@/app/api/organizer/whatsapp-logs/[logId]/retry/route')
    const res = await POST(new NextRequest(`http://x/api/organizer/whatsapp-logs/${logId}/retry`, { method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: '{}' }), { params: Promise.resolve({ logId }) })
    return { status: res.status, body: await res.json() as { success: boolean; error?: string } }
  }
  /** STOP → the outbox confirmation is suppressed; returns its suppression row id. */
  const suppressedConfirmation = async () => {
    const r = await reg()
    await inbound(r.phone, 'STOP', `wamid.in.${P}.stop.${r.id}`, Date.now())
    const { deliverAttendeeNotification } = await import('@/lib/notifications/attendeeDelivery')
    await deliverAttendeeNotification({ kind: 'attendee', notification: 'registration_confirmation', registrationId: r.id })
    await until(() => regDoc(r.id), x => x.whatsappStatus === 'skipped_opted_out')
    const rowId = `waoptout_wa_reg_${r.id}`
    await until(async () => (await db.doc(`emailLogs/${rowId}`).get()).exists, x => x)
    return { ...r, rowId }
  }

  it('5B.1 · STOP suppresses → START sends NOTHING by itself → a manual retry after START delivers once, on the same row', async () => {
    const r = await suppressedConfirmation()
    expect((await listRow(r.rowId))?.retryAvailable).toBe(false)              // still opted out: no retry offered
    const sends0 = h.sends.length, c0 = await consumed()

    expect(await inbound(r.phone, 'START', `wamid.in.${P}.start.${r.id}`, Date.now() + 1000)).toMatchObject({ applied: 1 })
    await new Promise(res => setTimeout(res, 300))
    expect(h.sends.length).toBe(sends0)                                        // START never sends anything
    expect((await regDoc(r.id)).whatsappStatus).toBe('skipped_opted_out')       // nothing re-queued either
    expect(await consumed()).toBe(c0)

    expect((await listRow(r.rowId))?.retryAvailable).toBe(true)               // now offered
    const res = await retryRoute(r.rowId)
    expect(res.status).toBe(200)
    expect(h.sends.length).toBe(sends0 + 1)
    const row = (await db.doc(`emailLogs/${r.rowId}`).get()).data()!
    expect(row).toMatchObject({ status: 'sent', costPaise: 0 })
    expect(row.providerMessageId).toMatch(/^wamid\.stop\./)
    expect(row.suppressions).toHaveLength(1)                                   // the suppression is kept as history
    expect(row.suppressions[0]).toMatchObject({ reason: STOP_REASON, by: 'manual_retry' })
    expect((await logsFor(r.id)).map(d => d.id)).toEqual([r.rowId])            // no second row
    expect((await regDoc(r.id)).whatsappStatus).toBe('sent')
    expect(await consumed()).toBe(c0 + 1)                                       // one transactional unit, once
    // the STOP and START events themselves are untouched audit history
    const audit = await db.collection('whatsappConsentAudit').where('phoneKey', '==', consent.whatsappPhoneKey(r.phone)).get()
    expect(audit.docs.map(d => d.get('action')).sort()).toEqual(['opt_in', 'opt_out'])
    // a delivered message is never retried again
    expect((await listRow(r.rowId))?.retryAvailable).toBe(false)
    expect((await retryRoute(r.rowId)).status).toBe(409)
    expect(h.sends.length).toBe(sends0 + 1)
  }, T)

  it('5B.1 · STOP again before the manual retry ⇒ not offered, the claim refuses, nothing changes or is charged', async () => {
    const r = await suppressedConfirmation()
    await inbound(r.phone, 'START', `wamid.in.${P}.s1.${r.id}`, Date.now() + 1000)
    expect((await listRow(r.rowId))?.retryAvailable).toBe(true)
    await inbound(r.phone, 'STOP', `wamid.in.${P}.s2.${r.id}`, Date.now() + 2000)
    expect((await listRow(r.rowId))?.retryAvailable).toBe(false)
    const before = JSON.stringify((await db.doc(`emailLogs/${r.rowId}`).get()).data())
    const sends0 = h.sends.length, b0 = await billing()
    const res = await retryRoute(r.rowId)
    expect(res).toMatchObject({ status: 409, body: { success: false, error: STOP_REASON } })
    expect(h.sends.length).toBe(sends0)
    expect(JSON.stringify((await db.doc(`emailLogs/${r.rowId}`).get()).data())).toBe(before)   // untouched
    expect(await billing()).toEqual(b0)
  }, T)

  it('5B.1 · STOP lands after the retry claim, before Meta ⇒ suppressed again with its reason; the hold is returned', async () => {
    const r = await suppressedConfirmation()
    await inbound(r.phone, 'START', `wamid.in.${P}.s3.${r.id}`, Date.now() + 1000)
    const sends0 = h.sends.length, c0 = await consumed()
    h.afterReserve = async () => { await inbound(r.phone, 'STOP', `wamid.in.${P}.s4.${r.id}`, Date.now() + 2000) }
    const res = await retryRoute(r.rowId)
    expect(res).toMatchObject({ status: 409, body: { error: STOP_REASON } })
    expect(h.sends.length).toBe(sends0)
    expect(await until(consumed, x => x === c0)).toBe(c0)
    const row = (await db.doc(`emailLogs/${r.rowId}`).get()).data()!
    expect(row).toMatchObject({ status: 'skipped', error: STOP_REASON })
    expect(row.suppressions).toHaveLength(1)                                   // the first suppression, kept
    expect((await logsFor(r.id)).map(d => d.id)).toEqual([r.rowId])
  }, T)

  it('5B.1 · repeated START is idempotent; still exactly one send after a retry', async () => {
    const r = await suppressedConfirmation()
    const startId = `wamid.in.${P}.rs.${r.id}`
    expect(await inbound(r.phone, 'START', startId, Date.now() + 1000)).toMatchObject({ applied: 1 })
    expect(await inbound(r.phone, 'START', startId, Date.now() + 1000)).toMatchObject({ applied: 0, duplicates: 1 })
    expect(await inbound(r.phone, 'UNSTOP', `wamid.in.${P}.rs2.${r.id}`, Date.now() + 2000)).toMatchObject({ applied: 1 })
    expect(await consent.isWhatsAppNumberOptedOut(r.phone)).toBe(false)
    const sends0 = h.sends.length
    const [a, b] = await Promise.all([retryRoute(r.rowId), retryRoute(r.rowId)])   // a double click
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect(h.sends.length).toBe(sends0 + 1)
    expect((await logsFor(r.id)).map(d => d.id)).toEqual([r.rowId])
  }, T)

  it('5B.1 · a confirmation genuinely delivered meanwhile is never duplicated from a suppressed row', async () => {
    const r = await suppressedConfirmation()
    await inbound(r.phone, 'START', `wamid.in.${P}.d1.${r.id}`, Date.now() + 1000)
    await db.doc(`registrations/${r.id}`).update({ whatsappStatus: 'sent', whatsappMessageId: 'wamid.genuine' })
    const sends0 = h.sends.length
    const res = await retryRoute(r.rowId)
    expect(res.status).toBe(409)
    expect(h.sends.length).toBe(sends0)
    expect((await db.doc(`emailLogs/${r.rowId}`).get()).data()).toMatchObject({ status: 'skipped', error: STOP_REASON })
  }, T)

  it('5B.1 · certificate and broadcast suppression rows are never retryable from the logs (unchanged)', async () => {
    const r = await reg()
    await inbound(r.phone, 'STOP')
    const { sendCertificateWhatsApp } = await import('@/lib/certificates/whatsapp')
    const certId = `stop-cert2-${P}`
    await sendCertificateWhatsApp({ certificateId: certId, registrationId: r.id, organizerUid: UID, eventSlug: SLUG, attendeeName: 'A', eventName: 'Stop Run' })
    await inbound(r.phone, 'START', `wamid.in.${P}.c1.${r.id}`, Date.now() + 1000)
    const certRow = `waoptout_wa_cert_${certId}`
    await until(async () => (await db.doc(`emailLogs/${certRow}`).get()).exists, x => x)
    expect((await listRow(certRow))?.retryAvailable).toBe(false)
    expect((await retryRoute(certRow)).status).toBe(422)
    const bc = db.collection('emailLogs').doc(`stop-bc-${P}`)
    docs.add(bc.path)
    await bc.set({ organizerUid: UID, channel: 'whatsapp', templateKey: 'broadcast', eventSlug: SLUG, registrationId: r.id, status: 'skipped', error: STOP_REASON, recipientPhone: r.phone, createdAt: FS.Timestamp.now() })
    expect((await listRow(bc.id))?.retryAvailable).toBe(false)
    expect((await retryRoute(bc.id)).status).toBe(422)
  }, T)

  // ─── Phase 5B.2 · Resend visibility follows the registration's CURRENT number ─────────────────────

  const otherPhone = (i: number) => `+9198767${String(70000 + i).slice(-5)}`

  it('5B.2 · phone CHANGED after STOP (new number not opted out) ⇒ Resend appears and the retry delivers to the NEW number', async () => {
    const r = await suppressedConfirmation()
    expect((await listRow(r.rowId))?.retryAvailable).toBe(false)              // old number still opted out
    const fresh = otherPhone(n)
    await db.doc(`registrations/${r.id}`).update({ 'attendee.phone': fresh })
    expect((await listRow(r.rowId))?.retryAvailable).toBe(true)               // judged on the current number
    const sends0 = h.sends.length
    expect((await retryRoute(r.rowId)).status).toBe(200)
    expect(h.sends.length).toBe(sends0 + 1)
    expect(h.sends.at(-1)?.to.replace(/\D/g, '')).toBe(fresh.replace(/\D/g, ''))
    expect((await logsFor(r.id)).map(d => d.id)).toEqual([r.rowId])
  }, T)

  it('5B.2 · phone changed and the NEW number has opted out ⇒ hidden, and the claim refuses (old number’s START is irrelevant)', async () => {
    const r = await suppressedConfirmation()
    await inbound(r.phone, 'START', `wamid.in.${P}.o1.${r.id}`, Date.now() + 1000)
    const fresh = otherPhone(n + 50)
    await inbound(fresh, 'STOP', `wamid.in.${P}.o2.${r.id}`, Date.now() + 2000)
    await db.doc(`registrations/${r.id}`).update({ 'attendee.phone': fresh })
    expect((await listRow(r.rowId))?.retryAvailable).toBe(false)
    const sends0 = h.sends.length
    expect(await retryRoute(r.rowId)).toMatchObject({ status: 409, body: { error: STOP_REASON } })
    expect(h.sends.length).toBe(sends0)
  }, T)

  it('5B.2 · missing registration or invalid current number ⇒ hidden', async () => {
    const r = await suppressedConfirmation()
    await inbound(r.phone, 'START', `wamid.in.${P}.m1.${r.id}`, Date.now() + 1000)
    expect((await listRow(r.rowId))?.retryAvailable).toBe(true)
    await db.doc(`registrations/${r.id}`).update({ 'attendee.phone': 'not-a-phone' })
    expect((await listRow(r.rowId))?.retryAvailable).toBe(false)
    await db.doc(`registrations/${r.id}`).delete()
    expect((await listRow(r.rowId))?.retryAvailable).toBe(false)
  }, T)

  it('5B.2 · the registration changes AFTER the list loaded ⇒ the retry claim still checks the latest number and STOP', async () => {
    const r = await suppressedConfirmation()
    await inbound(r.phone, 'START', `wamid.in.${P}.l1.${r.id}`, Date.now() + 1000)
    expect((await listRow(r.rowId))?.retryAvailable).toBe(true)               // the page shows Resend…
    const fresh = otherPhone(n + 80)
    await inbound(fresh, 'STOP', `wamid.in.${P}.l2.${r.id}`, Date.now() + 2000)
    await db.doc(`registrations/${r.id}`).update({ 'attendee.phone': fresh })   // …then the number changes
    const sends0 = h.sends.length, b0 = await billing()
    expect(await retryRoute(r.rowId)).toMatchObject({ status: 409, body: { error: STOP_REASON } })
    expect(h.sends.length).toBe(sends0)
    expect(await billing()).toEqual(b0)
    expect((await db.doc(`emailLogs/${r.rowId}`).get()).data()).toMatchObject({ status: 'skipped', error: STOP_REASON })
  }, T)
})
