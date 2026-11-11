// P2.1C — the Super Admin Settlement Queue on REAL Firestore (emulator), through the real routes: complete cursor
// pagination with tied sort values, organizer / event isolation, every filter and combination, India-time boundaries,
// the amount range, the dispute set and its 500 cap, released-row joins (and a missing release record), per-row
// statuses / amounts, failed reads vs a genuine empty result, server-side totals, the nine detail sections (each on its
// own, one failing alone), the event picker, Super Admin only, GET only, and ZERO writes.
// Stubbed: admin identity, Sentry. Seeds its OWN private namespace (collection-wide reads).

import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const DAY = 86_400_000
const HOUR = 3_600_000

const h = vi.hoisted(() => ({ admin: 'p21c-super' as string | null }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => h.admin, resolveSuperAdminUid: async () => h.admin, legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))

type Json = Record<string, unknown>
type M = { valuePaise: number | null; count: number | null; state: string; issues: string[]; unit?: string; currency: string; calculatedAt: string; basis: string }
type Row = {
  id: string; status: string; holdKinds: string[]; release: string; releasedPaise: number | null; clawbackPaise: number | null; state: string; issues: string[]
  organizer: { uid: string | null; name: string | null }; event: { id: string | null; name: string | null }; paidAt: string | null; earliestReleaseAt: string | null
  amounts: { grossPaise: number | null; netPaise: number | null; refundDeductionsPaise: number | null; releasablePaise: number | null; heldPaise: number | null; gatewayFeeBasis: string | null; remaining: { kind: string; paise?: number | null } }
}
type Q = { list: { state: string; rows: Row[]; nextCursor: string | null; error: string | null }; totals: { count: M; net: M }; listIssues: string[]; mode: string; dispute: { read: number; capped: boolean } | null; holdHours: number | null }

describeEmu('P2.1C · Settlement Queue', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let Q_GET: (r: NextRequest) => Promise<Response>
  let D_GET: (r: NextRequest, c: { params: Promise<{ ptxId: string }> }) => Promise<Response>
  let E_GET: (r: NextRequest) => Promise<Response>
  let routes: Array<Record<string, unknown>>

  const q = async (qs = '') => {
    const r = await Q_GET(new NextRequest(`http://localhost/api/admin/finance/settlement-queue${qs ? `?${qs}` : ''}`, { headers: { authorization: 'Bearer t' } }))
    return { status: r.status, body: await r.json() as Q & { error?: string; field?: string }, cache: r.headers.get('cache-control') }
  }
  const d = async (id: string, section: string) => {
    const r = await D_GET(new NextRequest(`http://localhost/api/admin/finance/settlement-queue/${id}?section=${section}`, { headers: { authorization: 'Bearer t' } }), { params: Promise.resolve({ ptxId: id }) })
    return { status: r.status, body: await r.json() as { section: { state: string; data: Json | null; issues: string[] }; error?: string } }
  }
  const ev = async (qs: string) => {
    const r = await E_GET(new NextRequest(`http://localhost/api/admin/finance/settlement-queue/events?${qs}`, { headers: { authorization: 'Bearer t' } }))
    return { status: r.status, body: await r.json() as { events: Array<{ id: string; type: string; name: string }>; truncated: boolean } }
  }
  /** walk every page of a query; returns ids in order */
  const walk = async (qs: string) => {
    const ids: string[] = []
    let cursor: string | null = null, pages = 0
    do {
      const r = await q(`${qs}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      expect(r.status).toBe(200)
      ids.push(...r.body.list.rows.map(x => x.id))
      cursor = r.body.list.nextCursor
      if (++pages > 50) throw new Error('runaway pagination')
    } while (cursor)
    return { ids, pages }
  }

  const T0 = Date.UTC(2026, 9, 15, 6, 0)          // 15 Oct 2026, 11:30 IST
  async function writeAll(docs: Array<[string, Json]>) {
    for (let i = 0; i < docs.length; i += 400) {
      const b = db.batch()
      for (const [path, data] of docs.slice(i, i + 400)) b.set(db.doc(path), data)
      await b.commit()
    }
  }
  const at = (ms: number) => FS.Timestamp.fromMillis(ms)
  const fees = { grossAmountPaise: 10_000, platformFeeBasePaise: 500, platformFeeGstPaise: 90, platformFeeTotalPaise: 590, gatewayFeeEstimatePaise: 236 }
  const ptx = (id: string, org: string, ent: string, o: Json): [string, Json] => [`platformTransactions/ptx_${id}`, {
    id: `ptx_${id}`, organizerUid: org, entityId: ent, entityType: 'event', sourceId: id, sourceType: 'registration',
    status: 'completed', releaseStatus: 'pending', ...fees, gatewayPaymentId: `pay_${id}`, gatewayOrderId: `ord_${id}`,
    createdAt: at(T0), updatedAt: at(T0), ...o,
  }]

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (collection-wide reads)')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    const qm = await import('@/app/api/admin/finance/settlement-queue/route')
    const dm = await import('@/app/api/admin/finance/settlement-queue/[ptxId]/route')
    const em = await import('@/app/api/admin/finance/settlement-queue/events/route')
    Q_GET = qm.GET as never; D_GET = dm.GET as never; E_GET = em.GET as never
    routes = [qm, dm, em] as never

    await writeAll([
      ['users/sq-a', { organizationName: 'Org A', email: 'a@x.test' }], ['users/sq-b', { name: 'Org B person' }],
      ['events/a1', { uid: 'sq-a', eventDetails: { info: { name: 'Event A1' } } }], ['events/a2', { uid: 'sq-a', eventDetails: { info: { name: 'Event A2' } } }],
      ['events/b1', { uid: 'sq-b', eventDetails: { info: { name: 'Event B1' } } }], ['donationCampaigns/ca1', { uid: 'sq-a', campaignDetails: { basics: { title: 'Campaign A' } } }],
      // organizer A — every status and hold kind (several rows share a payment date; two share a net)
      ptx('a_pend_new', 'sq-a', 'a1', { netSettlementPaise: 9_000, paidAt: at(Date.now() - HOUR) }),
      ptx('a_past', 'sq-a', 'a1', { netSettlementPaise: 8_000, paidAt: at(T0) }),
      ptx('a_held_rr', 'sq-a', 'a1', { releaseStatus: 'held', netSettlementPaise: 7_000, paidAt: at(T0), releaseHold: { reason: 'refund_review', refundIds: ['rr1'] }, manualRefund: { reversedNetPaise: 2_000 } }),
      ptx('a_held_appr', 'sq-a', 'a2', { releaseStatus: 'held', netSettlementPaise: 6_000, paidAt: at(T0), approvalHold: { reason: 'awaiting_approval' } }),
      ptx('a_held_int', 'sq-a', 'a2', { releaseStatus: 'held', netSettlementPaise: 5_000, paidAt: at(T0 - DAY), integrityHold: { reason: 'registration_missing' } }),
      ptx('a_held_canc', 'sq-a', 'a2', { releaseStatus: 'held', netSettlementPaise: 5_000, paidAt: at(T0 - 2 * DAY), cancellationHold: { liabilityId: 'a_held_canc', reason: 'cancelled' } }),
      ptx('a_disp', 'sq-a', 'a1', { netSettlementPaise: 4_000, paidAt: at(T0 - 3 * DAY), disputeHolds: { dsp1: { amountPaise: 4_000 } } }),
      ptx('a_rel', 'sq-a', 'a1', { releaseStatus: 'released', netSettlementPaise: 9_000, paidAt: at(T0 - 4 * DAY), gatewayPartialRefund: { reversedNetPaise: 3_600, refundedGrossPaise: 4_000, refundIds: ['rfnd1'] }, gatewayFeeActualPaise: 250, gatewayTaxPaise: 38 }),
      ptx('a_rel_missing', 'sq-a', 'a2', { releaseStatus: 'released', netSettlementPaise: 3_000, paidAt: at(T0 - 5 * DAY) }),
      ptx('a_refunded', 'sq-a', 'a1', { status: 'refunded', netSettlementPaise: 2_000, paidAt: at(T0 - 6 * DAY) }),
      // a reversal CHILD row (no releaseStatus — never a queue row)
      ['platformTransactions/ptx_a_held_rr_partial_r1', { id: 'ptx_a_held_rr_partial_r1', organizerUid: 'sq-a', entityId: 'a1', status: 'refunded', parentTransactionId: 'ptx_a_held_rr', refundId: 'r1', refundMethod: 'manual', netSettlementPaise: -1_000, grossAmountPaise: 0, paidAt: at(T0), createdAt: at(T0) }],
      // organizer B
      ptx('b_1', 'sq-b', 'b1', { netSettlementPaise: 1_000, paidAt: at(T0 + DAY) }),
      ptx('b_2', 'sq-b', 'b1', { netSettlementPaise: 2_000, paidAt: at(T0 + DAY) }),
      ptx('b_3', 'sq-b', 'b1', { netSettlementPaise: 3_000, paidAt: at(T0 + 2 * DAY) }),
      // organizer C — a row with no payment date, a row with no net
      ptx('c_nodate', 'sq-c', 'c1', { netSettlementPaise: 1_500 }),
      ptx('c_nonet', 'sq-c', 'c1', { paidAt: at(T0) }),
      // organizer D — India-time boundaries of 15 Oct 2026
      ptx('d_start', 'sq-d', 'd1', { netSettlementPaise: 100, paidAt: at(Date.UTC(2026, 9, 14, 18, 30)) }),      // 15 Oct 00:00 IST
      ptx('d_in', 'sq-d', 'd1', { netSettlementPaise: 100, paidAt: at(Date.UTC(2026, 9, 15, 18, 29, 59, 999)) }),  // 15 Oct 23:59:59.999 IST
      ptx('d_out', 'sq-d', 'd1', { netSettlementPaise: 100, paidAt: at(Date.UTC(2026, 9, 15, 18, 30)) }),         // 16 Oct 00:00 IST
      // joined / detail records
      ['settlementReleases/rel_a', { transactionId: 'ptx_a_rel', organizerUid: 'sq-a', amountPaise: 5_400, recoveredClawbackPaise: 1_000, creditedAvailablePaise: 4_400, daysHeld: 3, releasedAt: at(T0 - 2 * DAY) }],
      ['paymentDisputes/dsp1', { disputeId: 'dsp1', ptxId: 'ptx_a_disp', organizerUid: 'sq-a', holdActive: true, protection: 'hold', status: 'open', amountPaise: 4_000, exposurePaise: 4_000 }],
      ['registrationRefunds/rr1', { registrationId: 'a_held_rr', status: 'linked', origin: 'organizer', amountPaise: 2_500, createdAt: at(T0) }],
      ['manualRegistrationRefunds/m1', { registrationId: 'a_held_rr', status: 'completed', amountPaise: 2_000, createdAt: at(T0) }],
      ['settlementRequests/sr1', { organizerUid: 'sq-a', status: 'paid', amountPaise: 5_000, requestedAt: at(T0 - DAY), paidAt: at(T0) }],
      ['adminAuditLogs/al1', { entityId: 'a_held_rr', entityType: 'registration', action: 'registration.manual_refund_completed', adminUid: 'adm', actorRole: 'super_admin', reason: 'customer request', createdAt: at(T0) }],
      ['adminAuditLogs/al_other', { entityId: 'unrelated', entityType: 'registration', action: 'x', adminUid: 'adm', createdAt: at(T0) }],
      ['registrationCancellationLiabilities/a_held_canc', { registrationId: 'a_held_canc', status: 'open', payment: { chargedPaise: 5_000 }, refunds: {}, createdAt: at(T0) }],
      ['paymentIntents/ord_a_rel', { registrationId: 'a_rel', status: 'paid', refundOperations: { op1: { operationId: 'op1', kind: 'partial', amountPaise: 4_000, status: 'completed', refundId: 'rfnd1', createdAtMs: T0 } } }],
    ])
  }, T)

  const ALL_ORIGINAL = ['a_pend_new', 'a_past', 'a_held_rr', 'a_held_appr', 'a_held_int', 'a_held_canc', 'a_disp', 'a_rel', 'a_rel_missing', 'a_refunded', 'b_1', 'b_2', 'b_3', 'c_nodate', 'c_nonet', 'd_start', 'd_in', 'd_out'].map(x => `ptx_${x}`)

  it('Q1 · complete pagination: every page walked, no duplicates, value-then-id order across ties; totals over ALL rows', async () => {
    const byDate = await walk('limit=4')
    expect(new Set(byDate.ids).size).toBe(byDate.ids.length)
    expect([...byDate.ids].sort()).toEqual(ALL_ORIGINAL.filter(x => x !== 'ptx_c_nodate').sort())   // no payment date → not in date order
    expect(byDate.ids).not.toContain('ptx_a_held_rr_partial_r1')
    // the three rows paid exactly at T0 (+ c_nonet) come in document-id DESCENDING order
    const tied = byDate.ids.filter(x => ['ptx_a_past', 'ptx_a_held_rr', 'ptx_a_held_appr', 'ptx_c_nonet'].includes(x))
    expect(tied).toEqual(['ptx_c_nonet', 'ptx_a_past', 'ptx_a_held_rr', 'ptx_a_held_appr'])
    expect(byDate.pages).toBe(5)

    const first = await q('limit=4')
    expect(first.cache).toBe('no-store')
    expect(first.body.totals.count).toMatchObject({ state: 'exact', count: 18, unit: 'count', currency: 'INR' })
    expect(first.body.totals.net).toMatchObject({ state: 'incomplete', valuePaise: 65_800, count: 18 })          // c_nonet carries no net
    expect(first.body.totals.net.issues[0]).toMatch(/1 record\(s\) carry no usable amount/)
    expect(first.body.listIssues.join(' ')).toMatch(/1 matching settlement\(s\) have no payment date/)
    expect(typeof first.body.totals.count.calculatedAt).toBe('string')

    const byAmount = await walk('sort=amount&limit=5')
    expect([...byAmount.ids].sort()).toEqual(ALL_ORIGINAL.filter(x => x !== 'ptx_c_nonet').sort())
    const nets = (await q('sort=amount&limit=100')).body
    expect(nets.list.rows.map(r => r.amounts.netPaise)).toEqual([...nets.list.rows.map(r => r.amounts.netPaise)].sort((a, b) => (b as number) - (a as number)))
    expect(nets.listIssues.join(' ')).toMatch(/no usable organizer net/)
  }, T)

  it('Q2 · organizer and event isolation; an impossible pair is an EXACT empty result', async () => {
    const a = await q('organizer=sq-a&limit=100')
    expect(a.body.list.rows).toHaveLength(10)
    expect(a.body.list.rows.every(r => r.organizer.uid === 'sq-a')).toBe(true)
    expect(a.body.totals.count).toMatchObject({ state: 'exact', count: 10 })
    expect(a.body.totals.net).toMatchObject({ state: 'exact', valuePaise: 58_000 })
    const b = await q('event=b1')
    expect(b.body.list.rows.map(r => r.id).sort()).toEqual(['ptx_b_1', 'ptx_b_2', 'ptx_b_3'])
    expect(b.body.totals.net).toMatchObject({ state: 'exact', valuePaise: 6_000 })
    const ab = await q('organizer=sq-a&event=a2')
    expect(ab.body.list.rows.map(r => r.id).sort()).toEqual(['ptx_a_held_appr', 'ptx_a_held_canc', 'ptx_a_held_int', 'ptx_a_rel_missing'])
    const none = await q('organizer=sq-a&event=b1')
    expect(none.body.list).toMatchObject({ state: 'exact', rows: [], nextCursor: null })
    expect(none.body.totals.count).toMatchObject({ state: 'exact', count: 0 })
    expect(none.body.totals.net).toMatchObject({ state: 'exact', valuePaise: 0 })
  }, T)

  it('Q3 · status, held and released filters (and their intersection); a contradiction is refused', async () => {
    const held = await q('held=held&limit=100')
    expect(held.body.list.rows.map(r => r.id).sort()).toEqual(['ptx_a_held_appr', 'ptx_a_held_canc', 'ptx_a_held_int', 'ptx_a_held_rr'])
    const rel = await q('released=released&limit=100')
    expect(rel.body.list.rows.map(r => r.id).sort()).toEqual(['ptx_a_rel', 'ptx_a_rel_missing'])
    const pend = await q('held=not_held&released=not_released&limit=100')
    expect(pend.body.totals.count.count).toBe(12)
    expect(pend.body.list.rows).toHaveLength(11)                                    // c_nodate: counted, not listable by date
    expect(pend.body.list.rows.every(r => !['held', 'released'].includes(r.status))).toBe(true)
    const st = await q('releaseState=held,released&organizer=sq-a&limit=100')
    expect(st.body.list.rows).toHaveLength(6)
    const bad = await q('held=held&released=released')
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ field: 'releaseState' })
  }, T)

  it('Q3b · "Release state" selects the STORED releaseStatus; derived statuses stay visible; the old "status" parameter is refused', async () => {
    const p = await q('releaseState=pending&organizer=sq-a&limit=100')
    expect(p.body.list.rows.map(r => r.id).sort()).toEqual(['ptx_a_disp', 'ptx_a_past', 'ptx_a_pend_new', 'ptx_a_refunded'])
    // the derived Status column still shows what each pending-release row is
    expect(Object.fromEntries(p.body.list.rows.map(r => [r.id, r.status]))).toEqual({
      ptx_a_disp: 'dispute_hold', ptx_a_past: 'past_hold_period', ptx_a_pend_new: 'pending', ptx_a_refunded: 'refunded',
    })
    expect(p.body.totals.count).toMatchObject({ state: 'exact', count: 4 })
    const old = await q('status=held')
    expect(old.status).toBe(400)
    expect(old.body.error).toMatch(/now "releaseState"/)
    expect((await q('releaseState=refunded')).status).toBe(400)                     // a derived status is not a release state
  }, T)

  it('Q4 · India-time date range: 15 Oct IST is [14 Oct 18:30Z, 15 Oct 18:30Z)', async () => {
    const dd = await q('organizer=sq-d&range=custom&from=2026-10-15&to=2026-10-15')
    expect(dd.body.list.rows.map(r => r.id).sort()).toEqual(['ptx_d_in', 'ptx_d_start'])
    expect(dd.body.totals.count).toMatchObject({ state: 'exact', count: 2 })
    expect(dd.body.totals.net).toMatchObject({ state: 'exact', valuePaise: 200 })
    const all = await q('range=custom&from=2026-10-15&to=2026-10-15&limit=100')
    expect(all.body.list.rows.map(r => r.id).sort()).toEqual(['ptx_a_held_appr', 'ptx_a_held_rr', 'ptx_a_past', 'ptx_c_nonet', 'ptx_d_in', 'ptx_d_start'])
    expect(all.body.totals.count.count).toBe(6)
    expect(all.body.totals.net).toMatchObject({ state: 'incomplete', valuePaise: 21_200 })
    const oct16 = await q('organizer=sq-d&range=custom&from=2026-10-16&to=2026-10-16')
    expect(oct16.body.list.rows.map(r => r.id)).toEqual(['ptx_d_out'])
  }, T)

  it('Q5 · amount range in paise, largest first, ties on net broken by id across single-row pages', async () => {
    const w = await walk('min=50&max=70&limit=1')
    expect(w.ids).toEqual(['ptx_a_held_rr', 'ptx_a_held_appr', 'ptx_a_held_int', 'ptx_a_held_canc'])
    expect(w.pages).toBe(4)
    const r = await q('min=50&max=70')
    expect(r.body.totals.count).toMatchObject({ state: 'exact', count: 4 })
    expect(r.body.totals.net).toMatchObject({ state: 'exact', valuePaise: 23_000 })
    expect((await q('min=50.5&max=60')).body.list.rows.map(x => x.id)).toEqual(['ptx_a_held_appr'])   // ₹50.50 = 5,050 paise
  }, T)

  it('Q6 · validation: date + amount refused with a clear message; a cursor from other filters is refused', async () => {
    const both = await q('range=7d&min=10')
    expect(both.status).toBe(400)
    expect(both.body.error).toMatch(/either a date range or an amount range/)
    const a = await q('organizer=sq-a&limit=2')
    const cur = a.body.list.nextCursor as string
    expect(cur).toBeTruthy()
    const other = await q(`organizer=sq-b&limit=2&cursor=${encodeURIComponent(cur)}`)
    expect(other.status).toBe(400)
    expect(other.body.error).toMatch(/different filters/)
    for (const bad of ['limit=101', 'min=abc', 'releaseState=paid', 'status=pending', 'range=custom&from=2026-10-16&to=2026-10-15', 'sort=random', 'organizer=a%2Fb']) {
      expect((await q(bad)).status, bad).toBe(400)
    }
  }, T)

  it('Q7 · each row: derived status, hold kinds, amounts, release join, missing release record, names and period', async () => {
    const rows = new Map((await q('organizer=sq-a&limit=100')).body.list.rows.map(r => [r.id, r]))
    const r = (id: string) => rows.get(`ptx_${id}`)!
    expect(r('a_pend_new')).toMatchObject({ status: 'pending', release: 'not_released', releasedPaise: 0, clawbackPaise: null, state: 'exact', amounts: { grossPaise: 10_000, netPaise: 9_000, heldPaise: 0, gatewayFeeBasis: 'estimated', remaining: { kind: 'paise', paise: 9_000 } } })
    expect(r('a_pend_new').organizer.name).toBe('Org A'); expect(r('a_pend_new').event.name).toBe('Event A1')
    expect(r('a_past').status).toBe('past_hold_period')
    expect(r('a_held_rr')).toMatchObject({ status: 'held', holdKinds: ['refund_review'], amounts: { refundDeductionsPaise: 2_000, releasablePaise: 5_000, heldPaise: 5_000, remaining: { kind: 'paise', paise: 5_000 } } })
    expect(r('a_held_appr').holdKinds).toEqual(['approval'])
    expect(r('a_held_int').holdKinds).toEqual(['integrity'])
    expect(r('a_held_canc').holdKinds).toEqual(['cancellation'])
    expect(r('a_disp')).toMatchObject({ status: 'dispute_hold', holdKinds: ['dispute'], amounts: { heldPaise: 4_000 } })
    expect(r('a_rel')).toMatchObject({ status: 'released', release: 'joined', releasedPaise: 5_400, clawbackPaise: 1_000, state: 'exact', amounts: { refundDeductionsPaise: 3_600, gatewayFeeBasis: 'actual', heldPaise: 0, remaining: { kind: 'organizer_level' } } })
    expect(r('a_rel_missing')).toMatchObject({ status: 'released', release: 'missing', releasedPaise: null, state: 'incomplete' })
    expect(r('a_rel_missing').issues.join(' ')).toMatch(/Release record missing/)
    expect(r('a_refunded')).toMatchObject({ status: 'refunded', amounts: { remaining: { kind: 'not_payable' }, heldPaise: 0 } })
    const p = r('a_past')
    expect(p.paidAt).toBe(new Date(T0).toISOString())
    const holdHours = (await q('organizer=sq-a&limit=1')).body.holdHours as number
    expect(new Date(p.earliestReleaseAt as string).getTime() - T0).toBeCloseTo(holdHours * HOUR, -4)
  }, T)

  it('Q8 · dispute hold: rows from the active dispute holds, filtered and totalled over that set', async () => {
    const r = await q('dispute=only')
    expect(r.body.mode).toBe('dispute')
    expect(r.body.list.rows.map(x => x.id)).toEqual(['ptx_a_disp'])
    expect(r.body.totals.count).toMatchObject({ state: 'exact', count: 1 })
    expect(r.body.totals.net).toMatchObject({ state: 'exact', valuePaise: 4_000 })
    expect(r.body.dispute).toMatchObject({ read: 1, capped: false })
    const b = await q('dispute=only&organizer=sq-b')
    expect(b.body.list.rows).toEqual([]); expect(b.body.totals.count).toMatchObject({ state: 'exact', count: 0 })
    expect((await q('dispute=only&released=released')).body.list.rows).toEqual([])
  }, T)

  it('Q9 · a failed read is FAILED (no rows, no zero totals) — distinct from a genuine empty result; a failed join fails only its rows', async () => {
    const orig = db.collection.bind(db)
    const failing = new Proxy({}, { get: () => () => { throw new Error('9 FAILED_PRECONDITION: The query requires an index (simulated)') } })
    const swap = (name: string) => { (db as unknown as { collection: (n: string) => unknown }).collection = (n: string) => (n === name ? failing : orig(n)) }
    try {
      swap('platformTransactions')
      const f = await q('organizer=sq-a')
      expect(f.status).toBe(200)
      expect(f.body.list).toMatchObject({ state: 'failed', rows: [], nextCursor: null })
      expect(f.body.list.error).toMatch(/FAILED_PRECONDITION/)
      expect(f.body.totals.count).toMatchObject({ state: 'failed', count: null })
      expect(f.body.totals.net).toMatchObject({ state: 'failed', valuePaise: null })
      swap('settlementReleases')
      const j = await q('organizer=sq-a&limit=100')
      const rel = j.body.list.rows.find(x => x.id === 'ptx_a_rel')!
      expect(rel).toMatchObject({ release: 'failed', releasedPaise: null, state: 'failed' })
      expect(j.body.list.rows.find(x => x.id === 'ptx_a_pend_new')!.state).toBe('exact')
      expect(j.body.totals.count.state).toBe('exact')
    } finally { (db as unknown as { collection: unknown }).collection = orig }
    const empty = await q('organizer=sq-nobody')
    expect(empty.body.list).toMatchObject({ state: 'exact', rows: [], error: null })
    expect(empty.body.totals.count).toMatchObject({ state: 'exact', count: 0 })
  }, T)

  it('Q10 · detail: nine independent sections from the existing records; payout context is labelled as not linked', async () => {
    const rr: Record<string, { state: string; data: Json | null; issues: string[] }> = {}
    for (const s of ['breakdown', 'payment', 'refunds', 'partials', 'liabilities', 'holds', 'releases', 'payouts', 'audit']) {
      const r = await d('ptx_a_held_rr', s)
      expect(r.status, s).toBe(200)
      rr[s] = r.body.section
    }
    expect(rr.breakdown).toMatchObject({ state: 'exact' })
    expect((rr.breakdown.data as { row: Row }).row).toMatchObject({ status: 'held', amounts: { releasablePaise: 5_000 } })
    expect(rr.payment.data).toMatchObject({ gatewayPaymentId: 'pay_a_held_rr', sourceId: 'a_held_rr' })
    const sources = (rr.refunds.data as { sources: Array<{ label: string; items: Json[] }> }).sources
    expect(sources.find(s => s.label === 'registration refund records')!.items).toHaveLength(1)
    expect(sources.find(s => s.label === 'manual refunds')!.items[0]).toMatchObject({ amountPaise: 2_000 })
    expect((rr.partials.data as { reversalRows: Json[] }).reversalRows.map(x => x.id)).toEqual(['ptx_a_held_rr_partial_r1'])
    expect(rr.liabilities).toMatchObject({ state: 'exact', data: { liability: null } })
    expect((rr.holds.data as { markers: Json[] }).markers[0]).toMatchObject({ kind: 'releaseHold', reason: 'refund_review' })
    expect(rr.releases).toMatchObject({ state: 'exact', data: { records: [] } })
    expect(rr.payouts.data).toMatchObject({ label: 'Organizer payouts — not linked to this payment.' })
    expect((rr.payouts.data as { requests: Json[] }).requests[0]).toMatchObject({ status: 'paid', amountPaise: 5_000 })
    expect((rr.audit.data as { entries: Json[] }).entries.map(x => x.id)).toEqual(['al1'])

    const miss = await d('ptx_a_rel_missing', 'releases')
    expect(miss.body.section.state).toBe('incomplete')
    expect(miss.body.section.issues.join(' ')).toMatch(/Release record missing/)
    expect((await d('ptx_a_rel_missing', 'breakdown')).body.section.state).toBe('incomplete')
    expect((await d('ptx_a_held_canc', 'liabilities')).body.section.data).toMatchObject({ liability: { status: 'open', chargedPaise: 5_000 } })
    const relRows = (await d('ptx_a_rel', 'releases')).body.section.data as { records: Json[] }
    expect(relRows.records[0]).toMatchObject({ amountPaise: 5_400, recoveredClawbackPaise: 1_000, creditedAvailablePaise: 4_400 })
    expect(((await d('ptx_a_rel', 'partials')).body.section.data as { operations: Json[] }).operations[0]).toMatchObject({ kind: 'partial', amountPaise: 4_000 })
    expect(((await d('ptx_a_disp', 'holds')).body.section.data as { disputes: Json[] }).disputes[0]).toMatchObject({ id: 'dsp1', holdActive: true })

    // one failing source fails ONLY its own section
    const orig = db.collection.bind(db)
    const failing = new Proxy({}, { get: () => () => { throw new Error('simulated read failure') } })
    ;(db as unknown as { collection: (n: string) => unknown }).collection = (n: string) => (n === 'paymentDisputes' ? failing : orig(n))
    try {
      expect((await d('ptx_a_held_rr', 'holds')).body.section.state).toBe('failed')
      expect((await d('ptx_a_held_rr', 'refunds')).body.section.state).toBe('exact')
      expect((await d('ptx_a_held_rr', 'releases')).body.section.state).toBe('exact')
    } finally { (db as unknown as { collection: unknown }).collection = orig }

    expect((await d('ptx_nope', 'breakdown')).status).toBe(404)
    expect((await d('ptx_a_rel', 'everything')).status).toBe(400)
    expect((await d('bad id!', 'breakdown')).status).toBe(400)
  }, T)

  it('Q11 · event picker: one organizer’s events and campaigns, names only', async () => {
    const r = await ev('organizer=sq-a')
    expect(r.status).toBe(200)
    expect(r.body.events.map(e => `${e.type}:${e.id}:${e.name}`)).toEqual(['campaign:ca1:Campaign A', 'event:a1:Event A1', 'event:a2:Event A2'])
    expect(r.body.truncated).toBe(false)
    expect((await ev('organizer=')).status).toBe(400)
  }, T)

  it('S1 · Super Admin only; GET only', async () => {
    h.admin = null
    try {
      expect((await q()).status).toBe(403)
      expect((await d('ptx_a_rel', 'breakdown')).status).toBe(403)
      expect((await ev('organizer=sq-a')).status).toBe(403)
    } finally { h.admin = 'p21c-super' }
    for (const m of routes) {
      expect(typeof m.GET).toBe('function')
      for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(m[verb], verb).toBeUndefined()      // Next answers 405
    }
  }, T)

  it('W1 · the queue, every detail section and the picker write nothing (namespace snapshot before / after)', async () => {
    const cols = ['platformTransactions', 'settlementReleases', 'settlementReleaseAttempts', 'paymentDisputes', 'registrationRefunds', 'manualRegistrationRefunds', 'gatewayRefunds', 'failedRefunds', 'donationRefunds', 'registrationCancellationLiabilities', 'settlementRequests', 'adminAuditLogs', 'paymentIntents', 'organizerRevenueWallets', 'walletClawbacks', 'users', 'events', 'donationCampaigns']
    const snap = async () => {
      const out: Record<string, string[]> = {}
      for (const c of cols) out[c] = (await db.collection(c).get()).docs.map(x => `${x.id}@${x.updateTime.toMillis()}`).sort()
      return JSON.stringify(out)
    }
    const before = await snap()
    for (const qs of ['', 'limit=3', 'sort=amount', 'held=held', 'released=released', 'dispute=only', 'range=30d', 'min=10&max=90', 'organizer=sq-a&event=a1']) await q(qs)
    for (const id of ['ptx_a_held_rr', 'ptx_a_rel', 'ptx_a_disp', 'ptx_a_held_canc']) {
      for (const s of ['breakdown', 'payment', 'refunds', 'partials', 'liabilities', 'holds', 'releases', 'payouts', 'audit']) await d(id, s)
    }
    await ev('organizer=sq-a')
    expect(await snap()).toBe(before)
  }, T)

  it('C1 · more than 500 active dispute holds: the dispute view is a LOWER BOUND, never shown as exact', async () => {
    const docs: Array<[string, Json]> = []
    for (let i = 0; i < 501; i++) docs.push([`paymentDisputes/cap_${String(i).padStart(3, '0')}`, { disputeId: `cap_${i}`, ptxId: 'ptx_a_disp', organizerUid: 'sq-a', holdActive: true, protection: 'hold', status: 'open', amountPaise: 1 }])
    await writeAll(docs)
    const r = await q('dispute=only')
    expect(r.body.dispute).toMatchObject({ read: 500, capped: true })
    expect(r.body.totals.count.state).toBe('lower_bound')
    expect(r.body.totals.net.state).toBe('lower_bound')
    expect(r.body.totals.net.issues.join(' ')).toMatch(/more than 500 active dispute holds/)
  }, T)

  it('T1 · totals and paging with null / malformed amounts or dates: never exact, never silently truncated (P2.1D review)', async () => {
    const day3 = T0 + 3 * DAY                                                         // 18 Oct 2026, 11:30 IST
    await writeAll([
      ptx('e_ok1', 'sq-e', 'e1', { netSettlementPaise: 1_000, paidAt: at(day3) }),
      ptx('e_ok2', 'sq-e', 'e1', { netSettlementPaise: 2_000, paidAt: at(day3) }),   // tie on paidAt
      ptx('e_null', 'sq-e', 'e1', { netSettlementPaise: null, paidAt: at(day3) }),   // null net
      ptx('e_str', 'sq-e', 'e1', { netSettlementPaise: '700', paidAt: at(day3) }),   // malformed net (a string)
      ptx('e_nopaid', 'sq-e', 'e1', { netSettlementPaise: 500, paidAt: null }),      // null payment date
    ])
    // totals: every matching row counted; Σ net over the numeric ones, named INCOMPLETE (orderBy would have passed null and '700')
    const all = await q('organizer=sq-e&limit=100')
    expect(all.body.totals.count).toMatchObject({ state: 'exact', count: 5 })
    expect(all.body.totals.net).toMatchObject({ state: 'incomplete', valuePaise: 3_500 })
    expect(all.body.totals.net.issues.join(' ')).toContain('2 record(s) carry no usable amount')
    // date order lists only rows with a payment date (e_nopaid named, not silently dropped), every page reached
    expect(all.body.list.rows.map(r => r.id).sort()).toEqual(['ptx_e_null', 'ptx_e_ok1', 'ptx_e_ok2', 'ptx_e_str'])
    expect(all.body.listIssues.join(' ')).toMatch(/1 matching settlement\(s\) have no payment date/)
    expect((await walk('organizer=sq-e&limit=1')).ids).toHaveLength(4)
    // amount order: numbers only, largest first, ALL pages (a string sorts above numbers and carries no cursor — before
    // the fix it ended the list after one page)
    const byAmt = await walk('organizer=sq-e&sort=amount&limit=1')
    expect(byAmt.ids).toEqual(['ptx_e_ok2', 'ptx_e_ok1', 'ptx_e_nopaid'])
    expect((await q('organizer=sq-e&sort=amount')).body.listIssues.join(' ')).toMatch(/2 matching settlement\(s\) have no usable organizer net/)
    // a date range (18 Oct IST): Σ net completeness through a SECOND range field
    const dr = await q('organizer=sq-e&range=custom&from=2026-10-18&to=2026-10-18')
    expect(dr.body.totals.count).toMatchObject({ state: 'exact', count: 4 })
    expect(dr.body.totals.net).toMatchObject({ state: 'incomplete', valuePaise: 3_000 })
    // an amount range matches numbers only — complete by construction
    const ar = await q('organizer=sq-e&min=5&max=50')
    expect(ar.body.totals.net).toMatchObject({ state: 'exact', valuePaise: 3_500, count: 3 })
    // a clean organizer stays exact
    expect((await q('organizer=sq-b')).body.totals.net.state).toBe('exact')
  }, T)
})
