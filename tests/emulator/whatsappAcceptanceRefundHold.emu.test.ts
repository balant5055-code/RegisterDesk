// Financial remediation · Phase 1 (P2-10) — a late Meta acceptance never consumes a WhatsApp unit that
// an in-flight licence refund holds — on REAL Firestore.
//
//   • transactional message with no usable hold (recordMessageAcceptance): no refund hold ⇒ funded from
//     the event's units as before; an active hold ⇒ only units beyond it; none left ⇒ recorded UNBILLED
//     (chargeSkipped), never silently free and never from held units;
//   • a unit reserved by the send BEFORE the hold is still consumed by its own acceptance (unchanged);
//   • duplicate acceptance of one wamid is idempotent; concurrent acceptances never take held units;
//   • broadcast late charge-back (prepaid campaign): late_charged without a hold, late_unbilled with one.
// Isolated ids (pid-suffixed); only this suite's documents are touched. No request leaves the process.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const UID = `wrh-org-${P}`
const PRICE = 50

describeEmu('P2-10 · WhatsApp late acceptance respects licence-refund holds', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let acceptance: typeof import('@/lib/whatsapp/acceptance')
  const docs = new Set<string>(), trees = new Set<string>()
  let n = 0

  const ledger = async (d: string) => (await adminDb.doc(`eventServiceAllowances/${d}`).get()).data()!
  const consumed = async (d: string) => Number((await ledger(d)).whatsapp?.consumed ?? 0)

  /** An event ledger with `purchased`/`consumed` WhatsApp units; `held` units on an in-flight licence refund. */
  async function event(o: { purchased: number; consumed?: number; held?: number }) {
    const k = ++n
    const d = `wrh-d${k}-${P}`, slug = `wrh-ev${k}-${P}`
    trees.add(`eventServiceAllowances/${d}`)
    await adminDb.doc(`eventServiceAllowances/${d}`).set({
      draftId: d, organizerUid: UID, whatsapp: { purchased: o.purchased, consumed: o.consumed ?? 0, onExhausted: 'block' },
      ...(o.held ? { refundHold: { orderId: `lic_${d}`, units: { whatsapp: o.held } } } : {}),
    })
    return { d, slug }
  }
  const unitKeyOf = () => `wa_reg_wrh${P}_${++n}`
  const wamid = (tag: string) => { const w = `wamid.wrh.${P}.${++n}.${tag}`; docs.add(`communicationUsage/${acceptance.messageUsageId(w)}`); return w }
  const accept = (e: { d: string; slug: string }, w: string, unitKey = unitKeyOf()) => {
    docs.add(`walletTransactions/whatsapp_${unitKey}`); docs.add(`whatsappHolds/${unitKey}`)
    return acceptance.recordMessageAcceptance({
      organizerUid: UID, eventSlug: e.slug, eventName: 'WRH', wamid: w, templateKey: 'registration_confirmation',
      funding: { draftId: e.d, unitKey, holdLedgerId: `whatsapp_${unitKey}`, legacyPricePaise: PRICE },
      ledgerReferenceId: unitKey, ledgerDescription: 'test', ledgerMetadata: {}, log: null, source: 'webhook',
    })
  }
  const usage = async (w: string) => (await adminDb.doc(`communicationUsage/${acceptance.messageUsageId(w)}`).get()).data()

  async function wipe() {
    for (const p of docs) await adminDb.doc(p).delete().catch(() => null)
    for (const p of trees) await adminDb.recursiveDelete(adminDb.doc(p)).catch(() => null)
    docs.clear(); trees.clear()
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    acceptance = await import('@/lib/whatsapp/acceptance')
  }, T)
  beforeEach(wipe, T)
  afterAll(wipe, T)

  // ── transactional messages ────────────────────────────────────────────────────────────────────
  it('no refund hold · a late acceptance is funded from the event units, exactly as before', async () => {
    const e = await event({ purchased: 5 })
    const w = wamid('nohold')
    expect(await accept(e, w)).toEqual({ already: false, chargedPaise: 0, chargeSkipped: false })
    expect(await consumed(e.d)).toBe(1)
    expect((await usage(w))!.chargeSkipped).toBeUndefined()
  }, T)

  it('active refund hold over every available unit · recorded UNBILLED, no held unit consumed', async () => {
    const e = await event({ purchased: 5, consumed: 1, held: 4 })
    const w = wamid('held')
    expect(await accept(e, w)).toEqual({ already: false, chargedPaise: 0, chargeSkipped: true })
    expect(await consumed(e.d)).toBe(1)
    expect((await usage(w))).toMatchObject({ chargeSkipped: 'no_capacity', costPaise: 0, quantity: 1 })
    expect((await ledger(e.d)).refundHold).toMatchObject({ units: { whatsapp: 4 } })   // the hold is untouched
  }, T)

  it('partial hold · only the units beyond the hold are spendable', async () => {
    const e = await event({ purchased: 5, consumed: 2, held: 2 })                       // spendable = 1
    expect(await accept(e, wamid('p1'))).toMatchObject({ chargeSkipped: false })
    expect(await accept(e, wamid('p2'))).toMatchObject({ chargeSkipped: true })
    expect(await consumed(e.d)).toBe(3)
    expect(5 - (await consumed(e.d))).toBeGreaterThanOrEqual(2)                         // the held 2 are intact
  }, T)

  it('insufficient units (no hold) · recorded unbilled, consumed never exceeds purchased', async () => {
    const e = await event({ purchased: 3, consumed: 3 })
    expect(await accept(e, wamid('none'))).toEqual({ already: false, chargedPaise: 0, chargeSkipped: true })
    expect(await consumed(e.d)).toBe(3)
  }, T)

  it('a unit the send reserved BEFORE the hold is consumed by its own acceptance (unchanged)', async () => {
    const e = await event({ purchased: 5, consumed: 1, held: 4 })
    const unitKey = unitKeyOf()
    await adminDb.doc(`eventServiceAllowances/${e.d}/usage/${unitKey}`).set({ service: 'whatsapp', quantity: 1, source: 'test', createdAt: FS.Timestamp.now() })
    const w = wamid('own')
    expect(await accept(e, w, unitKey)).toEqual({ already: false, chargedPaise: 0, chargeSkipped: false })
    expect(await consumed(e.d)).toBe(1)                                                 // nothing new taken
    expect((await adminDb.doc(`eventServiceAllowances/${e.d}/usage/${unitKey}`).get()).get('acceptedWamid')).toBe(w)
  }, T)

  it('duplicate acceptance of one wamid · idempotent, with and without a hold', async () => {
    for (const held of [0, 4]) {
      const e = await event({ purchased: 5, consumed: 0, held })
      const w = wamid(`dup${held}`), unitKey = unitKeyOf()
      const first = await accept(e, w, unitKey)
      expect(await accept(e, w, unitKey)).toMatchObject({ already: true })
      expect(await accept(e, w, unitKey)).toMatchObject({ already: true })
      expect(first).toMatchObject({ already: false, chargeSkipped: false })              // ≥ 1 spendable either way
      expect(await consumed(e.d)).toBe(1)                                                 // taken once, not per repeat
    }
  }, T)

  it('CONCURRENT · 6 different late acceptances against 2 spendable units: exactly 2 funded, held units never taken', async () => {
    const e = await event({ purchased: 6, consumed: 1, held: 3 })                       // spendable = 2
    const out = await Promise.all([1, 2, 3, 4, 5, 6].map(i => accept(e, wamid(`c${i}`))))
    expect(out.filter(o => !o.chargeSkipped)).toHaveLength(2)
    expect(out.filter(o => o.chargeSkipped)).toHaveLength(4)
    expect(await consumed(e.d)).toBe(3)
    expect(6 - (await consumed(e.d))).toBe(3)                                           // exactly the held units remain
  }, T)

  it('CONCURRENT · one wamid accepted 5 times at once: one record, at most one unit', async () => {
    const e = await event({ purchased: 5, held: 2 })
    const w = wamid('same'), unitKey = unitKeyOf()
    const out = await Promise.all([1, 2, 3, 4, 5].map(() => accept(e, w, unitKey)))
    expect(out.filter(o => !o.already)).toHaveLength(1)
    expect(await consumed(e.d)).toBe(1)
  }, T)

  // ── broadcast late charge-back (prepaid) ──────────────────────────────────────────────────────────
  async function settledPrepaidCampaign(e: { d: string; slug: string }, tag: string) {
    const id = `wrh-bc-${tag}-${P}`, jobId = `wrh-job-${tag}-${P}`
    trees.add(`broadcastCampaigns/${id}`); trees.add(`whatsappBroadcastJobs/${jobId}`)
    docs.add(`walletTransactions/broadcast_late_${id}_r1`); docs.add(`communicationUsage/bc_${id}`)
    docs.add(`eventServiceAllowances/${e.d}/usage/bc_${id}`)
    await adminDb.doc(`broadcastCampaigns/${id}`).set({
      organizerUid: UID, eventSlug: e.slug, eventId: e.slug, eventName: 'WRH', channel: 'whatsapp', status: 'partial',
      fundedBy: 'prepaid_allowance', allowanceDraftId: e.d, billingSettledAt: FS.Timestamp.now(),
      billedUnits: 0, refundedUnits: 1, unknownHeldUnits: 0, successCount: 0, failCount: 1, whatsappJobId: jobId,
    })
    await adminDb.doc(`whatsappBroadcastJobs/${jobId}`).set({ campaignId: id, organizerUid: UID })
    await adminDb.doc(`whatsappBroadcastJobs/${jobId}/recipients/r1`).set({ failureReason: 'TIMEOUT' })
    return { id, jobId }
  }

  it('broadcast · late acceptance after settlement: charged from units without a hold, UNBILLED with one', async () => {
    const free = await event({ purchased: 5, consumed: 1 })
    const a = await settledPrepaidCampaign(free, 'free')
    expect(await acceptance.recordBroadcastAcceptance({ jobId: a.jobId, recipientId: 'r1', wamid: wamid('bcf'), source: 'webhook' })).toBe('late_charged')
    expect(await consumed(free.d)).toBe(2)
    expect(await acceptance.recordBroadcastAcceptance({ jobId: a.jobId, recipientId: 'r1', wamid: wamid('bcf2'), source: 'webhook' })).toBe('already')
    expect(await consumed(free.d)).toBe(2)

    const held = await event({ purchased: 5, consumed: 1, held: 4 })
    const b = await settledPrepaidCampaign(held, 'held')
    expect(await acceptance.recordBroadcastAcceptance({ jobId: b.jobId, recipientId: 'r1', wamid: wamid('bch'), source: 'webhook' })).toBe('late_unbilled')
    expect(await consumed(held.d)).toBe(1)
    expect((await adminDb.doc(`broadcastCampaigns/${b.id}`).get()).data()).toMatchObject({ lateUnbilledUnits: 1, billedUnits: 0 })
  }, T)
})
