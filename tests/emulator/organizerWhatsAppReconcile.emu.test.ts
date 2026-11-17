// Phase 5A.1 — organizer WhatsApp reconciliation on REAL Firestore (emulator).
//
// The organizer sender is real (sendOrganizerWhatsApp → writeEmailLog under the pre-chosen waorg_ id);
// only the Meta provider, the communication config and the recipient lookup are stubbed. The webhook is
// replayed in the route's order: reconcileWhatsAppAcceptance, then applyWhatsAppDeliveryStatus.
// Proves the transactional properties the unit test cannot: concurrent duplicate callbacks settle the
// row exactly once, and nothing billable is ever written.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const UID = `orgwa-${P}`

const h = vi.hoisted(() => ({
  outcome: 'http503' as 'ok' | 'http503' | 'timeout' | 'r400',
  callbacks: [] as string[],
  seq: 0,
  // Phase 5A.2 — runs while the send is in flight (before the provider response is handled).
  during: null as null | ((callbackData: string) => Promise<void>),
  okWamid: null as string | null,
}))

vi.mock('@/lib/whatsapp', async orig => {
  const real = await orig<typeof import('@/lib/whatsapp')>()
  return {
    ...real,
    getMetaProvider: async () => ({
      phoneNumberId: 'PN', apiVersion: 'v21.0',
      sendTemplate: async (m: { callbackData?: string }) => {
        h.callbacks.push(String(m.callbackData))
        if (h.during) await h.during(String(m.callbackData))
        switch (h.outcome) {
          case 'ok':      return { success: true, messageId: h.okWamid ?? `wamid.orgwa.${P}.${++h.seq}`, status: 'accepted' }
          case 'http503': return { success: false, error: 'Meta API server error', httpStatus: 503, retriable: true }
          case 'timeout': return { success: false, error: 'Meta API request timed out', retriable: true }
          case 'r400':    return { success: false, error: 'Invalid parameter', code: 100, httpStatus: 400, retriable: false }
        }
      },
    }),
    hasWhatsAppTemplate: () => true,
    resolveWhatsAppTemplateByType: (_t: unknown, to: string) => ({ ok: true, message: { to, templateName: 'orgwa_test', languageCode: 'en', bodyParameters: [] } }),
  }
})
vi.mock('@/lib/communications/resolveCommunicationConfig', async orig => {
  const real = await orig<typeof import('@/lib/communications/resolveCommunicationConfig')>()
  return { ...real, getCommunicationConfig: async () => { const c = await real.getCommunicationConfig(); return { ...c, whatsapp: { ...c.whatsapp, enabled: true } } } }
})
vi.mock('@/lib/organizer/recipients', () => ({ resolveOrganizerRecipients: async () => ({ mobileE164: '+919876500001', email: 'org@x.test', name: 'Org' }) }))

const SERVER_ERROR_TEXT = 'WhatsApp reported a server error and did not confirm whether the message was delivered.'

describeEmu('Phase 5A.1 · organizer WhatsApp reconciliation (real Firestore)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let sendOrganizerWhatsApp: typeof import('@/lib/notifications/organizerWhatsApp').sendOrganizerWhatsApp
  let reconcile: typeof import('@/lib/whatsapp/acceptanceRecovery').reconcileWhatsAppAcceptance
  let apply: typeof import('@/lib/email-logs/whatsappStatus').applyWhatsAppDeliveryStatus

  const rows = async () => (await adminDb.collection('emailLogs').where('organizerUid', '==', UID).get()).docs
  const wipe = async () => { for (const d of await rows()) await d.ref.delete() }
  const send = async (o: typeof h.outcome) => {
    h.outcome = o
    await sendOrganizerWhatsApp({ type: 'ORGANIZER_PAYOUT_PROCESSED' as never, organizerUid: UID, variables: { organizerName: 'Org' }, eventSlug: `ev-${P}`, eventName: 'Ev' })
    const all = await rows()
    expect(all).toHaveLength(1)
    return all[0]
  }
  const webhook = async (wamid: string, logId: string, status: 'sent' | 'delivered' | 'read' | 'failed', ts: number) => {
    const event = { wamid, status, timestampMs: ts, callbackData: `rd1:org:${logId}`, ...(status === 'failed' ? { error: 'Message undeliverable: gone', providerResponse: 'code 131026 · Message undeliverable' } : {}) }
    const r = await reconcile(event)
    const applied = await apply(event)
    return { r, applied }
  }
  const billingFor = async (wamid: string) => ({
    usage:  (await adminDb.doc(`communicationUsage/wa_msg_${wamid}`).get()).exists,
    usageByOrg: (await adminDb.collection('communicationUsage').where('organizerUid', '==', UID).get()).size,
    ledger: (await adminDb.collection('walletTransactions').where('organizerUid', '==', UID).get()).size,
    wallet: (await adminDb.doc(`organizerWallets/${UID}`).get()).exists,
  })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ sendOrganizerWhatsApp } = await import('@/lib/notifications/organizerWhatsApp'))
    ;({ reconcileWhatsAppAcceptance: reconcile } = await import('@/lib/whatsapp/acceptanceRecovery'))
    ;({ applyWhatsAppDeliveryStatus: apply } = await import('@/lib/email-logs/whatsappStatus'))
  }, T)
  beforeEach(async () => { h.callbacks.length = 0; h.during = null; h.okWamid = null; await wipe() }, T)
  afterAll(async () => { await wipe() }, T)

  it('5xx ⇒ unknown row under the callback id; Meta "sent" then "delivered" settle THAT row; nothing billed', async () => {
    const row = await send('http503')
    expect(row.id).toMatch(/^waorg_/)
    expect(h.callbacks).toEqual([`rd1:org:${row.id}`])
    expect(row.data()).toMatchObject({ status: 'failed', deliveryUnknown: true, error: SERVER_ERROR_TEXT, costPaise: 0 })

    const wamid = `wamid.orgwa.${P}.late1`
    expect(await webhook(wamid, row.id, 'sent', 1_000)).toEqual({ r: 'recovered', applied: 1 })
    expect(await webhook(wamid, row.id, 'delivered', 2_000)).toEqual({ r: 'already', applied: 1 })

    const after = await rows()
    expect(after).toHaveLength(1)
    const d = after[0].data()
    expect(after[0].id).toBe(row.id)
    expect(d).toMatchObject({ status: 'delivered', waStatus: 'delivered', providerMessageId: wamid, recoveredFrom: 'webhook', costPaise: 0 })
    expect(d.deliveryUnknown).toBeUndefined()
    expect(d.error).toBeUndefined()
    expect(await billingFor(wamid)).toEqual({ usage: false, usageByOrg: 0, ledger: 0, wallet: false })
  }, T)

  it('timeout ⇒ Meta "failed" turns the unknown row into a definite failure with Meta’s reason', async () => {
    const row = await send('timeout')
    const wamid = `wamid.orgwa.${P}.late2`
    expect(await webhook(wamid, row.id, 'failed', 1_000)).toEqual({ r: 'recovered', applied: 1 })
    const d = (await adminDb.doc(`emailLogs/${row.id}`).get()).data()!
    expect(d).toMatchObject({ status: 'failed', waStatus: 'failed', providerMessageId: wamid, error: 'Message undeliverable: gone' })
    expect(d.deliveryUnknown).toBeUndefined()
    expect(await billingFor(wamid)).toEqual({ usage: false, usageByOrg: 0, ledger: 0, wallet: false })
  }, T)

  it('five CONCURRENT duplicate callbacks ⇒ exactly one upgrade, one row, one wamid', async () => {
    const row = await send('http503')
    const wamid = `wamid.orgwa.${P}.dup`
    const event = { wamid, status: 'sent' as const, timestampMs: 1_000, callbackData: `rd1:org:${row.id}` }
    const outcomes = await Promise.all(Array.from({ length: 5 }, () => reconcile(event)))
    expect(outcomes.filter(o => o === 'recovered')).toHaveLength(1)
    expect(outcomes.filter(o => o === 'already')).toHaveLength(4)
    const applied = await Promise.all(Array.from({ length: 3 }, () => apply(event)))
    expect(applied.reduce((a, b) => a + b, 0)).toBe(1)
    const all = await rows()
    expect(all).toHaveLength(1)
    expect(all[0].data()).toMatchObject({ status: 'sent', waStatus: 'sent', providerMessageId: wamid })
  }, T)

  it('a different wamid for an already-settled row is refused; a callback before the row exists writes nothing', async () => {
    const row = await send('http503')
    await webhook(`wamid.orgwa.${P}.first`, row.id, 'sent', 1_000)
    expect((await webhook(`wamid.orgwa.${P}.other`, row.id, 'sent', 2_000)).r).toBe('conflict')
    expect((await adminDb.doc(`emailLogs/${row.id}`).get()).data()?.providerMessageId).toBe(`wamid.orgwa.${P}.first`)

    const ghost = `waorg_ghost${P}`
    expect((await webhook(`wamid.orgwa.${P}.ghost`, ghost, 'sent', 1_000)).r).toBe('missing')
    expect((await adminDb.doc(`emailLogs/${ghost}`).get()).exists).toBe(false)
  }, T)

  it('a successful send already carries its wamid ⇒ the callback is "already" and only the status advances', async () => {
    const row = await send('ok')
    const wamid = String(row.data().providerMessageId)
    expect(row.data()).toMatchObject({ status: 'sent', costPaise: 0 })
    expect(await webhook(wamid, row.id, 'read', 1_000)).toEqual({ r: 'already', applied: 1 })
    expect((await adminDb.doc(`emailLogs/${row.id}`).get()).data()).toMatchObject({ status: 'delivered', waStatus: 'read' })
    expect(await billingFor(wamid)).toEqual({ usage: false, usageByOrg: 0, ledger: 0, wallet: false })
  }, T)

  // ─── Phase 5A.2 · pending row + webhook racing the sender ─────────────────────────────────────────

  it('5A.2 · the PENDING row exists in Firestore when Meta is called', async () => {
    const seen: Array<Record<string, unknown> | undefined> = []
    h.during = async (cb) => { seen.push((await adminDb.doc(`emailLogs/${cb.split(':')[2]}`).get()).data()) }
    const row = await send('timeout')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ status: 'queued', channel: 'whatsapp', organizerUid: UID, costPaise: 0 })
    expect(seen[0]?.providerMessageId).toBeUndefined()
    expect(row.data()).toMatchObject({ status: 'failed', deliveryUnknown: true, error: 'Delivery status unknown — no response from Meta.' })
  }, T)

  it('5A.2 · a webhook fully processed BEFORE the provider response ⇒ the late 5xx response does not overwrite it', async () => {
    const wamid = `wamid.orgwa.${P}.early`
    const results: unknown[] = []
    h.during = async (cb) => { results.push(await webhook(wamid, cb.split(':')[2], 'sent', 1_000)); results.push(await webhook(wamid, cb.split(':')[2], 'delivered', 2_000)) }
    const row = await send('http503')
    expect(results).toEqual([{ r: 'recovered', applied: 1 }, { r: 'already', applied: 1 }])
    const d = row.data()
    expect(d).toMatchObject({ status: 'delivered', waStatus: 'delivered', providerMessageId: wamid, recoveredFrom: 'webhook' })
    expect(d.deliveryUnknown).toBeUndefined()
    expect(d.error).toBeUndefined()
    expect(await billingFor(wamid)).toEqual({ usage: false, usageByOrg: 0, ledger: 0, wallet: false })
  }, T)

  it.each(['timeout', 'http503', 'ok'] as const)('5A.2 · CONCURRENT sender response and webhooks (%s), 6 rounds ⇒ one row, the acceptance always wins', async (o) => {
    for (let round = 0; round < 6; round++) {
      await wipe()
      const wamid = `wamid.orgwa.${P}.race.${o}.${round}`
      h.okWamid = wamid
      let inflight: Promise<unknown>[] = []
      // The webhooks are STARTED while the send is in flight but not awaited: they race the sender's
      // own outcome transaction on the same document.
      h.during = async (cb) => {
        const id = cb.split(':')[2]
        inflight = [webhook(wamid, id, 'sent', 1_000), webhook(wamid, id, 'sent', 1_000), webhook(wamid, id, 'delivered', 2_000)]
        if (round % 2) await new Promise(r => setTimeout(r, round * 3))   // vary the interleaving
      }
      const row = await send(o)
      const raced = await Promise.all(inflight) as Array<{ r: string; applied: number }>
      // At most one webhook performed the upgrade (none when the sender recorded the same wamid first).
      expect(raced.filter(x => x.r === 'recovered').length).toBeLessThanOrEqual(1)
      expect(raced.every(x => x.r === 'recovered' || x.r === 'already')).toBe(true)
      const all = await rows()
      expect(all).toHaveLength(1)
      expect(all[0].id).toBe(row.id)
      const d = all[0].data()
      expect(d).toMatchObject({ status: 'delivered', waStatus: 'delivered', providerMessageId: wamid, costPaise: 0 })
      expect(d.deliveryUnknown).toBeUndefined()
      expect(await billingFor(wamid)).toEqual({ usage: false, usageByOrg: 0, ledger: 0, wallet: false })
    }
  }, T)

  it('5A.2 · a definite refusal with no webhook ⇒ the pending row becomes failed (no unknown flag)', async () => {
    const row = await send('r400')
    expect(row.data()).toMatchObject({ status: 'failed', error: 'Invalid parameter' })
    expect(row.data().deliveryUnknown).toBeUndefined()
  }, T)

  // ─── Phase 5A.3 · stale pending rows (real Timestamps, real transactions) ──────────────────────────

  const UNCONFIRMED = 'Delivery status unknown — the send outcome could not be confirmed.'
  const LATER = () => Date.now() + 31 * 60_000          // a sweep run 31 minutes from now
  /** A pending row exactly as the sender writes it, whose process then "ends" (no outcome recorded). */
  const abandoned = async (tag: string) => {
    const { createOrganizerPendingRow } = await import('@/lib/notifications/organizerWhatsAppReconcile')
    const id = `waorg_${tag}${P}`
    expect(await createOrganizerPendingRow(id, {
      organizerUid: UID, eventId: '', eventSlug: '', eventName: '', templateKey: 'ORGANIZER_PAYOUT_PROCESSED', recipientEmail: 'org@x.test',
      recipientName: 'Org', subject: 's', status: 'queued', provider: 'meta', channel: 'whatsapp', recipientPhone: '+919876500001', costPaise: 0,
    })).toBe(true)
    return id
  }
  const sweep = async (now: number) => (await import('@/lib/notifications/organizerWhatsAppReconcile')).sweepStaleOrganizerWhatsAppPending(now)
  const doc = async (id: string) => (await adminDb.doc(`emailLogs/${id}`).get()).data()!

  it('5A.3 · fresh pending row stays queued; once stale it becomes UNKNOWN; a repeat sweep is a no-op', async () => {
    const id = await abandoned('stale')
    expect((await doc(id)).waPendingSince).toBeTruthy()
    expect(await sweep(Date.now())).toMatchObject({ markedUnknown: 0 })
    expect(await doc(id)).toMatchObject({ status: 'queued' })
    expect(await sweep(LATER())).toMatchObject({ scanned: 1, markedUnknown: 1, errored: 0 })
    const d = await doc(id)
    expect(d).toMatchObject({ status: 'failed', deliveryUnknown: true, error: UNCONFIRMED, costPaise: 0 })
    expect(d.pendingSweptAt).toBeTruthy()
    expect(d.waPendingSince).toBeUndefined()
    const snapshot = JSON.stringify(d)
    expect(await sweep(LATER())).toEqual({ scanned: 0, markedUnknown: 0, settled: 0, errored: 0 })
    expect(JSON.stringify(await doc(id))).toBe(snapshot)
    expect(h.callbacks).toEqual([])                                   // never resent
  }, T)

  it('5A.3 · a normal send leaves no marker, so the sweep never touches it', async () => {
    const row = await send('http503')
    expect(row.data().waPendingSince).toBeUndefined()
    expect(await sweep(LATER())).toMatchObject({ scanned: 0, markedUnknown: 0 })
    expect((await doc(row.id))).toMatchObject({ status: 'failed', deliveryUnknown: true })
  }, T)

  it('5A.3 · a LATE webhook after the sweep settles the row (sent → delivered)', async () => {
    const id = await abandoned('late')
    await sweep(LATER())
    const wamid = `wamid.orgwa.${P}.afterSweep`
    expect(await webhook(wamid, id, 'sent', 1_000)).toEqual({ r: 'recovered', applied: 1 })
    expect(await webhook(wamid, id, 'delivered', 2_000)).toEqual({ r: 'already', applied: 1 })
    const d = await doc(id)
    expect(d).toMatchObject({ status: 'delivered', waStatus: 'delivered', providerMessageId: wamid, recoveredFrom: 'webhook' })
    expect(d.deliveryUnknown).toBeUndefined()
    expect(await billingFor(wamid)).toEqual({ usage: false, usageByOrg: 0, ledger: 0, wallet: false })
  }, T)

  it('5A.3 · CONCURRENT sweeps and a webhook, 6 rounds ⇒ marked at most once, the webhook always wins, one row', async () => {
    for (let round = 0; round < 6; round++) {
      await wipe()
      const id = await abandoned(`race${round}_`)
      const wamid = `wamid.orgwa.${P}.sweeprace.${round}`
      const later = LATER()
      const jobs: Array<Promise<unknown>> = [sweep(later), sweep(later), sweep(later)]
      const hook = (async () => { if (round % 2) await new Promise(r => setTimeout(r, round * 4)); return webhook(wamid, id, 'sent', 1_000) })()
      const [s1, s2, s3, w] = await Promise.all([...jobs, hook]) as [{ markedUnknown: number }, { markedUnknown: number }, { markedUnknown: number }, { r: string }]
      expect(s1.markedUnknown + s2.markedUnknown + s3.markedUnknown).toBeLessThanOrEqual(1)
      expect(w.r).toBe('recovered')
      const all = await rows()
      expect(all).toHaveLength(1)
      const d = all[0].data()
      expect(d).toMatchObject({ status: 'sent', providerMessageId: wamid, costPaise: 0 })
      expect(d.deliveryUnknown).toBeUndefined()
      expect(d.waPendingSince).toBeUndefined()
      expect(await billingFor(wamid)).toEqual({ usage: false, usageByOrg: 0, ledger: 0, wallet: false })
    }
  }, T)

  it('5A.3 · a LATE sender response after the sweep is applied once; a webhook-settled row is never regressed by a sweep', async () => {
    const { recordOrganizerSendOutcome } = await import('@/lib/notifications/organizerWhatsAppReconcile')
    const id = await abandoned('slow')
    await sweep(LATER())
    const base = { organizerUid: UID, eventId: '', eventSlug: '', eventName: '', templateKey: 'T', recipientEmail: 'o@x', recipientName: 'O', subject: 's', status: 'queued' as const, provider: 'meta' as const, channel: 'whatsapp' as const, recipientPhone: '+919876500001', costPaise: 0 }
    expect(await recordOrganizerSendOutcome(id, base, { status: 'sent', providerMessageId: `wamid.orgwa.${P}.slow` })).toBe('applied')
    expect(await recordOrganizerSendOutcome(id, base, { status: 'failed', error: 'x', deliveryUnknown: true })).toBe('superseded')
    const d = await doc(id)
    expect(d).toMatchObject({ status: 'sent', providerMessageId: `wamid.orgwa.${P}.slow`, recoveredFrom: 'late_send_response' })
    expect(d.deliveryUnknown).toBeUndefined()

    const id2 = await abandoned('settledFirst')
    await webhook(`wamid.orgwa.${P}.first2`, id2, 'read', 1_000)
    expect(await sweep(LATER())).toMatchObject({ markedUnknown: 0 })
    expect(await doc(id2)).toMatchObject({ status: 'delivered', waStatus: 'read', providerMessageId: `wamid.orgwa.${P}.first2` })
  }, T)
})
