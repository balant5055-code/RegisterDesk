// RD-FIN-505 · the ONE historical wallet repair (lib/finance/repairs/rdFin505Repair.ts), on REAL Firestore (emulator,
// private demo namespace). The production state is reproduced exactly (wallet buckets, the six refunded released rows,
// their refunds + registrations, the two blocked rows, the two refunded-before-release rows, the paid-out history), then:
//   • the dry run is shown to write nothing;
//   • the apply writes exactly: wallet.pendingPaise 24,500 → 75,000, six walletClawbacks, one audit marker;
//   • the UNCHANGED release job (releaseEligibleFunds) then releases both blocked rows, recovers the whole 50,500
//     debt inside its own transactions, and credits exactly 24,500 to available;
//   • reconciliation (verifyOneWallet) reproduces the production mismatch before, and is clean after the repair
//     and after the release;
//   • every refusal path aborts with NO write (whole-database diff).
// The emulator is wiped between tests (fixed production ids are reused) — demo-* projects only.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const PROJECT = process.env.GCLOUD_PROJECT ?? ''
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const DAY = 86_400_000

vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))

const ORG = '6WwbkmjkjecWypPJMGJRncm29f22'
const EVENT = 'noyyal-marathon-2026'
const OTHER_ORG = 'rdfin505-unrelated-organizer'
const HISTORY_SETTLED = 33_226_100
const AFFECTED = [
  { tx: 'ptx_17852641-9f86-4050-91db-45832eeb1eaf', refund: 'rfnd_TQSGKZY5aLVOcO', net: 100 },
  { tx: 'ptx_84a92bee-4734-4794-b1c1-7e19451a036d', refund: 'rfnd_TQSTJUruhUxNJD', net: 100 },
  { tx: 'ptx_c7a7ade0-9d04-4609-b59a-edcb7c0130bd', refund: 'rfnd_TQSTszAp3G87E5', net: 100 },
  { tx: 'ptx_c7d33c80-887f-45b9-9dc8-0fe9c0ae7c55', refund: 'rfnd_TQSLtRVwVrnI0U', net: 100 },
  { tx: 'ptx_d1b07a38-9fe0-4ad1-9602-c6c7c97e3a08', refund: 'rfnd_TQSTc2XQ7HABLX', net: 100 },
  { tx: 'ptx_ca16b54a-2494-4748-bc66-8b12dad4bc33', refund: 'rfnd_TQSMs43Z4W4Ofz', net: 50_000 },
]
const BLOCKED = [
  { tx: 'ptx_ad0274ba-34f4-48d6-9cad-717e37eb1103', net: 50_000, daysAgo: 120 },   // older ⇒ released first
  { tx: 'ptx_454f4f2c-459c-4b1b-8660-58874dd15ca9', net: 25_000, daysAgo: 119 },
]
// refunded BEFORE release (reversal correctly taken from pending) — present in production, not part of the repair
const REFUNDED_UNRELEASED = [
  { tx: 'ptx_51c1c9f4-9ef3-4448-9d74-d53548df712d', net: 10_000 },
  { tx: 'ptx_b67631dd-59c3-4f75-a5d8-7308d1bfff98', net: 10_000 },
]
const regId = (tx: string) => tx.slice('ptx_'.length)
const HISTORY_ROW = 'ptx_rdfin505-history-0001'
// Every released row was paid out. The six affected rows (50,500) are inside that payout; the rest is history.
const HISTORY_NET = HISTORY_SETTLED - 50_500

describeEmu('RD-FIN-505 · historical ₹505 wallet repair (emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let repair: typeof import('@/lib/finance/repairs/rdFin505Repair')
  let planMod: typeof import('@/lib/finance/repairs/rdFin505RepairPlan')
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let claw: typeof import('@/lib/clawbacks/clawbackService')
  let verifyWallet: typeof import('@/lib/reconciliation/wallets').verifyOneWallet

  const wipe = async () => {
    const r = await fetch(`http://${EMULATOR}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' })
    if (!r.ok) throw new Error(`emulator wipe failed: ${r.status}`)
  }
  /** Every document in the database (top-level collections + their docs), as comparable JSON. */
  const dump = async (): Promise<Record<string, string>> => {
    const out: Record<string, string> = {}
    for (const col of await db.listCollections()) {
      for (const d of (await col.get()).docs) out[d.ref.path] = JSON.stringify(d.data(), (_k, v) => (v && typeof v === 'object' && typeof v.toMillis === 'function' ? `ts:${v.toMillis()}` : v))
    }
    return out
  }
  const wallet = async (uid = ORG) => {
    const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data() ?? {}
    return { pending: w.pendingPaise, available: w.availablePaise, inTransit: w.inTransitPaise, settled: w.settledPaise }
  }
  const orgClawbacks = async (uid = ORG) => (await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).docs
    .map(d => ({ id: d.id, ...d.data() } as Record<string, unknown> & { id: string }))
  const verdict = async (uid = ORG) => verifyWallet(uid, (await db.doc(`organizerRevenueWallets/${uid}`).get()).data()!)
  const releaseRec = async (tx: string) => (await db.collection('settlementReleases').where('transactionId', '==', tx).get()).docs.map(d => d.data())

  /** The production state of 2026-12-10, reproduced. */
  async function seed() {
    const ago = (d: number) => new Date(Date.now() - d * DAY)
    const b = db.batch()
    b.set(db.doc(`organizerRevenueWallets/${ORG}`), { organizerUid: ORG, pendingPaise: 24_500, availablePaise: 0, inTransitPaise: 0, settledPaise: HISTORY_SETTLED })
    b.set(db.doc(`events/${EVENT}`), { uid: ORG, slug: EVENT, lifecycleStatus: 'published' })
    b.set(db.doc('settlementRequests/rdfin505-paid-history'), { organizerUid: ORG, amountPaise: HISTORY_SETTLED, status: 'paid' })
    const row = (id: string, net: number, extra: Record<string, unknown>) => ({
      transactionId: id, type: 'event_registration', organizerUid: ORG, entityId: EVENT, entityType: 'event',
      sourceType: 'registration', sourceId: regId(id), netSettlementPaise: net, grossAmountPaise: net,
      financials: { chargeAmountPaise: net }, gatewayPaymentId: `pay_${regId(id).slice(0, 8)}`, currency: 'INR', ...extra,
    })
    b.set(db.doc(`platformTransactions/${HISTORY_ROW}`), row(HISTORY_ROW, HISTORY_NET, { status: 'completed', releaseStatus: 'released', paidAt: ago(200), releasedAt: ago(190) }))
    b.set(db.doc(`registrations/${regId(HISTORY_ROW)}`), { organizerUid: ORG, eventSlug: EVENT, status: 'confirmed', paymentStatus: 'paid' })
    for (const a of AFFECTED) {
      b.set(db.doc(`platformTransactions/${a.tx}`), row(a.tx, a.net, { status: 'refunded', releaseStatus: 'released', paidAt: ago(150), releasedAt: ago(140) }))
      b.set(db.doc(`registrationRefunds/${a.refund}`), {
        status: 'processed', ledgerReversed: true, registrationId: regId(a.tx), organizerUid: ORG, eventSlug: EVENT,
        gatewayPaymentId: `pay_${regId(a.tx).slice(0, 8)}`, amountPaise: a.net,
      })
      b.set(db.doc(`registrations/${regId(a.tx)}`), { organizerUid: ORG, eventSlug: EVENT, status: 'cancelled', paymentStatus: 'refunded', refundId: a.refund, refundedAt: ago(116) })
    }
    for (const x of BLOCKED) {
      b.set(db.doc(`platformTransactions/${x.tx}`), row(x.tx, x.net, { status: 'completed', releaseStatus: 'pending', paidAt: ago(x.daysAgo) }))
      b.set(db.doc(`registrations/${regId(x.tx)}`), { organizerUid: ORG, eventSlug: EVENT, status: 'confirmed', paymentStatus: 'paid' })
    }
    for (const x of REFUNDED_UNRELEASED) {
      b.set(db.doc(`platformTransactions/${x.tx}`), row(x.tx, x.net, { status: 'refunded', releaseStatus: 'pending', paidAt: ago(118) }))
      b.set(db.doc(`registrations/${regId(x.tx)}`), { organizerUid: ORG, eventSlug: EVENT, status: 'cancelled', paymentStatus: 'refunded' })
    }
    // An UNRELATED organizer: its own wallet, an open clawback and an unreleased (not yet eligible) row.
    b.set(db.doc(`organizerRevenueWallets/${OTHER_ORG}`), { organizerUid: OTHER_ORG, pendingPaise: 9_900, availablePaise: 1_234, inTransitPaise: 0, settledPaise: 0 })
    b.set(db.doc('platformTransactions/ptx_rdfin505-other-1'), {
      organizerUid: OTHER_ORG, entityId: 'other-event', sourceType: 'registration', sourceId: 'rdfin505-other-1', status: 'completed',
      releaseStatus: 'pending', netSettlementPaise: 9_900, paidAt: new Date(),
    })
    b.set(db.doc('walletClawbacks/clawback_ptx_rdfin505-other-0'), {
      clawbackId: 'clawback_ptx_rdfin505-other-0', organizerUid: OTHER_ORG, transactionId: 'ptx_rdfin505-other-0', status: 'open',
      reversalAmountPaise: 777, recoveredAmountPaise: 0, outstandingAmountPaise: 777, reason: 'refund', createdAt: ago(10),
    })
    await b.commit()
  }

  const apply = () => repair.applyRd505Repair('rdfin505-emu-super-admin', 'RD-FIN-505 emulator verification of the historical repair')

  /** Runs a refusal: the apply must abort with `code` in its errors and the database must be byte-identical. */
  async function expectRefused(code: RegExp) {
    const before = await dump()
    const dry = await repair.dryRunRd505Repair()
    expect(dry.ok).toBe(false)
    const r = await apply()
    expect(r.applied).toBe(false)
    if (r.applied) return
    expect(r.errors.some(e => code.test(e)), r.errors.join(' | ')).toBe(true)
    expect(await dump()).toEqual(before)
  }

  beforeAll(async () => {
    if (!PROJECT.startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    repair = await import('@/lib/finance/repairs/rdFin505Repair')
    planMod = await import('@/lib/finance/repairs/rdFin505RepairPlan')
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    claw = await import('@/lib/clawbacks/clawbackService')
    verifyWallet = (await import('@/lib/reconciliation/wallets')).verifyOneWallet
  }, T)
  beforeEach(async () => { await wipe(); await seed() }, T)

  it('0 · the seeded state reproduces production: the release job refuses both blocked rows (INSUFFICIENT); reconciliation shows the pending / available mismatch', async () => {
    const run = await release({ limit: 500 })
    expect(run).toMatchObject({ processed: 0, failures: 2 })
    for (const x of BLOCKED) expect((await db.doc(`platformTransactions/${x.tx}`).get()).get('releaseStatus')).toBe('pending')
    expect(await wallet()).toEqual({ pending: 24_500, available: 0, inTransit: 0, settled: HISTORY_SETTLED })
    const v = await verdict()
    expect(v.status).toBe('mismatch')
    expect(v.mismatches.map(m => [m.field, m.expected, m.actual]).sort()).toEqual([['availablePaise', -50_500, 0], ['pendingPaise', 75_000, 24_500]])
  }, T)

  it('1 · the dry run identifies all six refunds, the ₹505 debt, pending ₹245 → ₹750, net payable ₹245 — and writes NOTHING', async () => {
    const before = await dump()
    const dry = await repair.dryRunRd505Repair()
    expect(await dump()).toEqual(before)
    expect(dry.ok).toBe(true)
    if (!dry.ok) return
    const p = dry.plan
    expect(p.clawbacks.map(c => [c.refundId, c.transactionId, c.amountPaise])).toEqual(AFFECTED.map(a => [a.refund, a.tx, a.net]))
    expect(p.debtPaise).toBe(50_500)
    expect(p.wallet).toEqual({ pendingBeforePaise: 24_500, pendingAfterPaise: 75_000, availablePaise: 0, inTransitPaise: 0, settledPaise: HISTORY_SETTLED })
    expect(p.unreleasedNetPaise).toBe(75_000)
    expect(p.expectedRelease).toEqual({
      steps: [
        { transactionId: BLOCKED[0].tx, releasePaise: 50_000, recoveredPaise: 50_000, creditedPaise: 0 },
        { transactionId: BLOCKED[1].tx, releasePaise: 25_000, recoveredPaise: 500, creditedPaise: 24_500 },
      ],
      recoveredPaise: 50_500, creditedAvailablePaise: 24_500, pendingAfterPaise: 0,
    })
    expect(planMod.formatRd505Plan(dry)).toContain('Net additional organizer payable: 75000 − 50500 = 24500 paise (₹245.00)')
  }, T)

  it('2–6, 10 · apply: +50,500 to pending, exactly six clawbacks (50,500), marker; then the UNCHANGED release job releases both rows, recovers all debt, credits exactly 24,500; reconciliation clean throughout; nothing unrelated touched', async () => {
    const before = await dump()
    const r = await apply()
    expect(r.applied, r.applied ? '' : r.errors.join(' | ')).toBe(true)
    const after = await dump()

    // ── exactly the expected documents changed ──
    const changed = Object.keys({ ...before, ...after }).filter(k => before[k] !== after[k]).sort()
    expect(changed).toEqual([
      `adminAuditLogs/${planMod.RD_FIN_505_MARKER_ID}`,
      `organizerRevenueWallets/${ORG}`,
      ...AFFECTED.map(a => `walletClawbacks/clawback_${a.tx}`),
    ].sort())
    const wBefore = JSON.parse(before[`organizerRevenueWallets/${ORG}`]), wAfter = JSON.parse(after[`organizerRevenueWallets/${ORG}`])
    delete wAfter.updatedAt
    expect(wAfter).toEqual({ ...wBefore, pendingPaise: 75_000 })                        // 2 · only pending moved, by +50,500
    expect(await wallet()).toEqual({ pending: 75_000, available: 0, inTransit: 0, settled: HISTORY_SETTLED })

    // 3 · exactly six clawbacks, each linked to its refund and transaction; 4 · debt exactly 50,500
    const cs = await orgClawbacks()
    expect(cs).toHaveLength(6)
    for (const a of AFFECTED) {
      expect(planMod.repairClawbackId(a.tx)).toBe(claw.clawbackId(a.tx))
      expect(cs.find(c => c.id === claw.clawbackId(a.tx))).toMatchObject({
        clawbackId: claw.clawbackId(a.tx), organizerUid: ORG, transactionId: a.tx, sourceType: 'registration', sourceId: regId(a.tx),
        refundId: a.refund, registrationId: regId(a.tx), eventSlug: EVENT, repairId: planMod.RD_FIN_505_REPAIR_ID,
        reversalAmountPaise: a.net, recoveredAmountPaise: 0, outstandingAmountPaise: a.net, status: 'open', reason: 'refund',
      })
    }
    expect(cs.reduce((s, c) => s + (c.outstandingAmountPaise as number), 0)).toBe(50_500)
    const marker = (await db.doc(`adminAuditLogs/${planMod.RD_FIN_505_MARKER_ID}`).get()).data()!
    expect(marker).toMatchObject({ action: 'clawback.created', entityType: 'clawback', entityId: planMod.RD_FIN_505_REPAIR_ID, adminUid: 'rdfin505-emu-super-admin' })
    expect(marker.metadata).toMatchObject({ repairId: planMod.RD_FIN_505_REPAIR_ID, debtPaise: 50_500, expectedNetPayablePaise: 24_500 })

    // reconciliation is clean immediately after the repair (open debt is wallet-held)
    expect(await verdict()).toEqual({ status: 'clean', mismatches: [], unverifiable: [] })

    // ── 5 · the EXISTING release job, unchanged ──
    const run = await release({ limit: 500 })
    expect(run).toMatchObject({ processed: 2, releasedAmountPaise: 75_000, failures: 0 })
    for (const x of BLOCKED) expect((await db.doc(`platformTransactions/${x.tx}`).get()).get('releaseStatus')).toBe('released')
    expect(await releaseRec(BLOCKED[0].tx)).toEqual([expect.objectContaining({ amountPaise: 50_000, recoveredClawbackPaise: 50_000, creditedAvailablePaise: 0 })])
    expect(await releaseRec(BLOCKED[1].tx)).toEqual([expect.objectContaining({ amountPaise: 25_000, recoveredClawbackPaise: 500, creditedAvailablePaise: 24_500 })])

    // 6 · net payable exactly 24,500; all six debts recovered
    expect(await wallet()).toEqual({ pending: 0, available: 24_500, inTransit: 0, settled: HISTORY_SETTLED })
    const csAfter = await orgClawbacks()
    expect(csAfter).toHaveLength(6)
    for (const c of csAfter) expect(c).toMatchObject({ status: 'recovered', outstandingAmountPaise: 0, recoveredAmountPaise: c.reversalAmountPaise, resolvedBy: 'system' })
    expect(await verdict()).toEqual({ status: 'clean', mismatches: [], unverifiable: [] })

    // a repeated release changes nothing
    await release({ limit: 500 })
    expect(await wallet()).toEqual({ pending: 0, available: 24_500, inTransit: 0, settled: HISTORY_SETTLED })

    // 10 · the unrelated organizer: wallet, row and clawback untouched (its row is not yet eligible)
    expect(await wallet(OTHER_ORG)).toEqual({ pending: 9_900, available: 1_234, inTransit: 0, settled: 0 })
    expect(await orgClawbacks(OTHER_ORG)).toEqual([expect.objectContaining({ id: 'clawback_ptx_rdfin505-other-0', status: 'open', outstandingAmountPaise: 777 })])
    expect((await db.doc('platformTransactions/ptx_rdfin505-other-1').get()).get('releaseStatus')).toBe('pending')
  }, T)

  it('7 · idempotency: a second apply — sequential, concurrent, after the release, or with the marker deleted — never applies again', async () => {
    // concurrent: exactly one of two simultaneous applies commits
    const both = await Promise.allSettled([apply(), apply()])
    const applied = both.filter(x => x.status === 'fulfilled' && x.value.applied).length
    expect(applied).toBe(1)
    expect(await wallet()).toMatchObject({ pending: 75_000 })
    expect(await orgClawbacks()).toHaveLength(6)

    // sequential: refused by the marker, nothing written
    await expectRefused(/^ALREADY_APPLIED/)

    // after the release
    await release({ limit: 500 })
    await expectRefused(/^ALREADY_APPLIED/)
    expect(await wallet()).toEqual({ pending: 0, available: 24_500, inTransit: 0, settled: HISTORY_SETTLED })

    // even if the marker were deleted out of band: the wallet / clawback / row checks still refuse
    await db.doc(`adminAuditLogs/${planMod.RD_FIN_505_MARKER_ID}`).delete()
    await expectRefused(/^(WALLET_pendingPaise_UNEXPECTED|ORGANIZER_HAS_CLAWBACKS|CLAWBACK_ALREADY_EXISTS|BLOCKED_TX_)/)
  }, T)

  it('8a · a missing refund, registration, affected row or blocked row aborts with no write', async () => {
    await db.doc(`registrationRefunds/${AFFECTED[2].refund}`).delete()
    await expectRefused(/^REFUND_MISSING:rfnd_TQSTszAp3G87E5$/)
    await wipe(); await seed()
    await db.doc(`registrations/${regId(AFFECTED[0].tx)}`).delete()
    await expectRefused(/^REGISTRATION_MISSING:/)
    await wipe(); await seed()
    await db.doc(`platformTransactions/${AFFECTED[5].tx}`).delete()
    await expectRefused(/^TX_MISSING:ptx_ca16b54a/)
    await wipe(); await seed()
    await db.doc(`platformTransactions/${BLOCKED[1].tx}`).delete()
    await expectRefused(/^(BLOCKED_TX_MISSING|UNRELEASED_SET_UNEXPECTED)/)
  }, T)

  it('8b · modified records abort with no write (partial refund, unprocessed refund, row not released, refund before release, changed net, extra unreleased row, existing clawback)', async () => {
    const cases: Array<[() => Promise<unknown>, RegExp]> = [
      [() => db.doc(`registrationRefunds/${AFFECTED[5].refund}`).update({ amountPaise: 25_000 }), /^REFUND_NOT_FULL:rfnd_TQSMs43Z4W4Ofz/],
      [() => db.doc(`registrationRefunds/${AFFECTED[1].refund}`).update({ status: 'pending' }), /^REFUND_NOT_PROCESSED:/],
      [() => db.doc(`platformTransactions/${AFFECTED[3].tx}`).update({ releaseStatus: 'pending' }), /^TX_NOT_RELEASED:/],
      [() => db.doc(`registrations/${regId(AFFECTED[4].tx)}`).update({ refundedAt: new Date(Date.now() - 145 * DAY) }), /^REFUND_NOT_AFTER_RELEASE:/],
      [() => db.doc(`platformTransactions/${AFFECTED[0].tx}`).update({ netSettlementPaise: 101 }), /^TX_NET_MISMATCH:/],
      [() => db.doc(`platformTransactions/${AFFECTED[0].tx}`).update({ organizerUid: OTHER_ORG }), /^TX_ORGANIZER_MISMATCH:/],
      [() => db.doc(`platformTransactions/${BLOCKED[0].tx}`).update({ manualRefund: { reversedNetPaise: 1_000 } }), /^BLOCKED_TX_RELEASABLE_MISMATCH:/],
      [() => db.doc(`platformTransactions/${BLOCKED[0].tx}`).update({ releaseStatus: 'released' }), /^BLOCKED_TX_RELEASE_STATUS_UNEXPECTED:/],
      [() => db.doc('platformTransactions/ptx_rdfin505-extra').set({ organizerUid: ORG, entityId: EVENT, status: 'completed', releaseStatus: 'pending', netSettlementPaise: 1_000 }), /^UNRELEASED_SET_UNEXPECTED:/],
      [() => db.doc('walletClawbacks/clawback_ptx_rdfin505-prior').set({ organizerUid: ORG, status: 'waived', outstandingAmountPaise: 5 }), /^ORGANIZER_HAS_CLAWBACKS:/],
      [() => db.doc(`walletClawbacks/clawback_${AFFECTED[2].tx}`).set({ organizerUid: ORG, status: 'recovered', outstandingAmountPaise: 0 }), /^CLAWBACK_ALREADY_EXISTS:/],
    ]
    for (const [mutate, code] of cases) {
      await wipe(); await seed()
      await mutate()
      await expectRefused(code)
    }
  }, T)

  it('9 · unexpected balances abort with no write (pending, available, in transit, settled, wallet missing)', async () => {
    const cases: Array<[Record<string, unknown> | null, RegExp]> = [
      [{ pendingPaise: 24_600 }, /^WALLET_pendingPaise_UNEXPECTED: expected 24500, found 24600$/],
      [{ pendingPaise: 75_000 }, /^WALLET_pendingPaise_UNEXPECTED/],
      [{ availablePaise: 1 }, /^WALLET_availablePaise_UNEXPECTED/],
      [{ inTransitPaise: 500 }, /^WALLET_inTransitPaise_UNEXPECTED/],
      [{ settledPaise: HISTORY_SETTLED + 1 }, /^WALLET_settledPaise_UNEXPECTED/],
      [null, /^WALLET_MISSING$/],
    ]
    for (const [change, code] of cases) {
      await wipe(); await seed()
      const ref = db.doc(`organizerRevenueWallets/${ORG}`)
      if (change) await ref.update(change); else await ref.delete()
      await expectRefused(code)
    }
  }, T)

  it('apply input guards: actor and reason required (no read, no write)', async () => {
    const before = await dump()
    expect(await repair.applyRd505Repair('', 'a valid long reason')).toEqual({ applied: false, errors: ['ACTOR_REQUIRED'] })
    expect((await repair.applyRd505Repair('rdfin505-emu-super-admin', 'short')).applied).toBe(false)
    expect(await dump()).toEqual(before)
  }, T)
})
