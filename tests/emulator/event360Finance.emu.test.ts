// RD-E360-P4 · Event 360 Finance on REAL Firestore (emulator).
//
//   GET /api/admin/events/[slug]/finance?view=summary|payments|refunds|issues
//
//   • permissions: not a Super Admin ⇒ 403 (an admin the financialGuard does not accept included); 404 / 400
//   • isolation: rows of the same owner's OTHER event, of another owner, and of another owner under THIS slug never
//     appear; a cursor issued for another event or view is refused
//   • pagination: 25 per page through rows written at ONE instant — no loss, no repeats
//   • filters: status family, gateway, date range
//   • classification: failures, holds, reviews, reconciled records; missing / unknown records shown as unknown
//   • summary: counts by status (count() aggregates), obligations via the event-deletion financial guard
//   • privacy: no attendee name, email or phone; gateway references as their last four characters
//   • read cost: `scanned` stays within the documented bound; read-only (no document changed)

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const SUPER = `e360f-super-${P}`
const ADMIN = `e360f-admin-${P}`

const h = vi.hoisted(() => ({ admin: '' as string }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => (h.admin === SUPER || h.admin === ADMIN ? h.admin : null),
  legacyAdminClaimOnly: async () => h.admin === ADMIN,
  resolveSuperAdminUid: async () => (h.admin === SUPER ? h.admin : null),
}))

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const OA = `e360f-ownerA-${P}`, OB = `e360f-ownerB-${P}`
const EA = `e360f-evA-${P}`, EC = `e360f-evC-${P}`, EB = `e360f-evB-${P}`
const NAME = 'Priya Raman', EMAIL = `priya.${P}@example.org`, PHONE = '+919876543210'

describeEmu('RD-E360-P4 · Event 360 finance on the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let GET: typeof import('@/app/api/admin/events/[slug]/finance/route').GET
  const paths = new Set<string>()
  const before = new Map<string, number>()
  const put = async (p: string, data: Record<string, unknown>) => { paths.add(p); await adminDb.doc(p).set(Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))) }
  const call = async (slug: string, qs: string, admin = SUPER) => {
    h.admin = admin
    const r = await GET(new NextRequest(`http://x/api/admin/events/${slug}/finance?${qs}`, { headers: { authorization: 'Bearer t' } }), { params: Promise.resolve({ slug }) } as never)
    return { status: r.status, body: await r.json() as Json, cache: r.headers.get('cache-control') }
  }
  const all = async (slug: string, qs: string) => {
    const rows: Json[] = []; let cursor: string | null = null; let pages = 0, scanned = 0
    do {
      const r = await call(slug, `${qs}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      expect(r.status).toBe(200)
      rows.push(...r.body.rows); scanned += r.body.scanned; cursor = r.body.nextCursor; pages++
    } while (cursor && pages < 20)
    return { rows, pages, scanned }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ GET } = await import('@/app/api/admin/events/[slug]/finance/route'))
    const at = (min: number) => FS.Timestamp.fromMillis(Date.UTC(2026, 11, 1, 6) + min * 60_000)
    const SAME = FS.Timestamp.fromMillis(Date.UTC(2026, 11, 2, 6))   // 30 rows at ONE instant
    const pii = { attendee: { name: NAME, email: EMAIL, phone: PHONE }, payerEmail: EMAIL, payerName: NAME }

    await put(`events/${EA}`, { slug: EA, uid: OA, draftId: `dA-${P}` })
    await put(`events/${EC}`, { slug: EC, uid: OA, draftId: `dC-${P}` })
    await put(`events/${EB}`, { slug: EB, uid: OB, draftId: `dB-${P}` })

    // ── payment intents ──
    const intent = (id: string, o: Record<string, unknown>) => put(`paymentIntents/${id}`, { orderId: id, currency: 'INR', ...pii, ...o })
    for (let i = 0; i < 30; i++) await intent(`order_A${String(i).padStart(2, '0')}_${P}`, { eventSlug: EA, organizerUid: OA, status: 'paid', amount: 10000, provider: i % 3 ? 'razorpay' : 'cashfree', paymentId: `pay_A${i}_${P}`, registrationId: `regA${i}-${P}`, createdAt: SAME, paidAt: SAME })
    await intent(`order_Acr1_${P}`, { eventSlug: EA, organizerUid: OA, status: 'created', amount: 20000, provider: 'razorpay', createdAt: at(1) })
    await intent(`order_Acr2_${P}`, { eventSlug: EA, organizerUid: OA, status: 'created', amount: 20000, provider: 'razorpay', createdAt: at(2) })
    await intent(`order_Afl1_${P}`, { eventSlug: EA, organizerUid: OA, status: 'failed', amount: 30000, provider: 'razorpay', failureReason: `declined for ${EMAIL}`, createdAt: at(3) })
    await intent(`order_Afl2_${P}`, { eventSlug: EA, organizerUid: OA, status: 'failed', amount: 30000, provider: 'cashfree', createdAt: FS.Timestamp.fromMillis(Date.UTC(2026, 10, 10)) })
    await intent(`order_Ahold_${P}`, { eventSlug: EA, organizerUid: OA, status: 'registration_failed', amount: 40000, provider: 'razorpay', capturedHold: { holdId: `hold-${P}` }, createdAt: at(5) })
    await intent(`order_Arec_${P}`, { eventSlug: EA, organizerUid: OA, status: 'registration_failed', amount: 40000, provider: 'razorpay', registrationId: `regArec-${P}`, createdAt: at(6) })
    await intent(`order_Aodd_${P}`, { eventSlug: EA, organizerUid: OA, status: 'mystery', amount: 1, provider: 'razorpay', createdAt: at(7) })
    for (let i = 0; i < 5; i++) await intent(`order_C${i}_${P}`, { eventSlug: EC, organizerUid: OA, status: 'failed', amount: 777, provider: 'razorpay', createdAt: at(10 + i) })
    await intent(`order_B1_${P}`, { eventSlug: EB, organizerUid: OB, status: 'failed', amount: 888, provider: 'razorpay', createdAt: at(4) })
    await intent(`order_spoof_${P}`, { eventSlug: EA, organizerUid: OB, status: 'failed', amount: 999, provider: 'razorpay', createdAt: at(4) })

    // ── refund ledger ──
    const refund = (id: string, o: Record<string, unknown>) => put(`registrationRefunds/${id}`, { id, razorpayRefundId: id, initiatedBy: 'x', reason: `requested by ${NAME}`, ...o })
    await refund(`rfnd_Aok_${P}`, { eventSlug: EA, organizerUid: OA, status: 'processed', origin: 'webhook', amountPaise: 10000, gatewayPaymentId: `pay_A1_${P}`, createdAt: at(20), processedAt: at(21) })
    await refund(`rfnd_Aacc_${P}`, { eventSlug: EA, organizerUid: OA, status: 'linked', origin: 'organizer', amountPaise: 10000, metadata: { refundOperationId: 'op1', gatewayStatus: 'pending' }, createdAt: at(22) })
    await refund(`rfnd_Afail_${P}`, { eventSlug: EA, organizerUid: OA, status: 'failed', origin: 'admin', amountPaise: 5000, failureReason: `bank rejected ${PHONE}`, failedAt: at(24), createdAt: at(23) })
    await refund(`rfnd_Arev_${P}`, { eventSlug: EA, organizerUid: OA, status: 'processed', origin: 'webhook', amountPaise: 3000, reviewOpen: true, reviewReasons: ['partial_refund'], createdAt: at(25) })
    await refund(`rfnd_Aclosed_${P}`, { eventSlug: EA, organizerUid: OA, status: 'processed', origin: 'webhook', amountPaise: 2000, reviewOpen: false, reviewClosed: { at: at(27), by: 'sa', reason: 'checked', closedReasons: [] }, createdAt: at(26) })
    await refund(`rfnd_C_${P}`, { eventSlug: EC, organizerUid: OA, status: 'failed', amountPaise: 1, createdAt: at(28) })
    await refund(`rfnd_spoof_${P}`, { eventSlug: EA, organizerUid: OB, status: 'failed', amountPaise: 1, createdAt: at(29) })

    // ── failed refunds / holds ──
    await put(`failedRefunds/fr_Aopen_${P}`, { eventSlug: EA, organizerUid: OA, kind: 'failed_refund', status: 'open', amountPaise: 7000, attendeeEmail: EMAIL, reason: `gateway error for ${EMAIL}`, createdAt: at(30) })
    await put(`failedRefunds/fr_Ahold_${P}`, { eventSlug: EA, organizerUid: OA, kind: 'settlement_hold', status: 'review', amountPaise: 8000, createdAt: at(31) })
    await put(`failedRefunds/fr_Adone_${P}`, { eventSlug: EA, kind: 'failed_refund', status: 'resolved', amountPaise: 9000, createdAt: at(32) })
    await put(`failedRefunds/fr_spoof_${P}`, { eventSlug: EA, organizerUid: OB, kind: 'failed_refund', status: 'open', amountPaise: 1, createdAt: at(33) })

    // ── an unreleased settlement (an outstanding obligation) ──
    await put(`platformTransactions/ptx_regA0-${P}`, { entityId: EA, organizerUid: OA, sourceType: 'registration', sourceId: `regA0-${P}`, status: 'completed', releaseStatus: 'pending', grossAmountPaise: 10000, netSettlementPaise: 9000, paidAt: SAME })

    for (const p of paths) { const s = await adminDb.doc(p).get(); before.set(p, s.updateTime!.toMillis()) }
  }, T)

  afterAll(async () => { for (const p of paths) await adminDb.doc(p).delete().catch(() => null) }, T)

  it('permissions: 403 for an organizer and for a non-Super admin; 400 / 404; no-store', async () => {
    expect((await call(EA, 'view=summary', 'organizer')).status).toBe(403)
    const legacy = await call(EA, 'view=summary', ADMIN)
    expect(legacy.status).toBe(403)
    expect(legacy.body.code).toBe('SUPER_ADMIN_REQUIRED')
    expect((await call('bad/slug', 'view=summary')).status).toBe(400)
    expect((await call(EA, 'view=ledger')).status).toBe(400)
    expect((await call(EA, 'view=payments&status=refunded')).status).toBe(400)
    expect((await call(EA, 'view=payments&from=2026-12-05&to=2026-12-01')).status).toBe(400)
    expect((await call(EA, 'view=refunds&provider=razorpay')).status).toBe(400)
    expect((await call(`e360f-missing-${P}`, 'view=summary')).status).toBe(404)
    expect((await call(EA, 'view=summary')).cache).toBe('no-store')
  }, T)

  it('payments: every row of this event once, across pages, rows at one instant included; others excluded', async () => {
    const first = await call(EA, 'view=payments')
    expect(first.body.rows).toHaveLength(25)
    expect(first.body.scanned).toBeLessThanOrEqual(1000)
    const { rows, pages } = await all(EA, 'view=payments')
    expect(pages).toBe(2)
    expect(rows).toHaveLength(37)                                          // 30 paid + 7 others; not C, B or the spoof
    expect(new Set(rows.map(r => `${r.registrationId}|${r.createdAt}`)).size).toBe(37)
    expect(rows.some(r => r.amountPaise === 777 || r.amountPaise === 888 || r.amountPaise === 999)).toBe(false)
    const s = JSON.stringify(rows)
    for (const raw of [NAME, EMAIL, '9876543210', `order_A00_${P}`, `pay_A1_${P}`]) expect(s).not.toContain(raw)
  }, T)

  it('payments: filters by status family, gateway and date range', async () => {
    const n = async (qs: string) => (await all(EA, `view=payments&${qs}`)).rows
    expect((await n('status=failed')).length).toBe(2)                   // the held capture is 'held', the recovered terminal intent 'succeeded'
    expect((await n('status=held')).map(r => r.cls)).toEqual(['pending_reconciliation'])
    expect((await n('status=pending')).length).toBe(2)
    expect((await n('status=succeeded')).length).toBe(31)                // 30 paid + the recovered terminal intent
    expect((await n('provider=cashfree')).length).toBe(11)                // 10 paid + 1 failed
    expect((await n('from=2026-11-01&to=2026-11-30')).length).toBe(1)    // the November failure only
    const odd = (await all(EA, 'view=payments')).rows.find(r => r.status === 'mystery')
    expect(odd?.cls).toBe('unknown')
  }, T)

  it('cursors: one issued for another event or view is refused', async () => {
    const c = (await call(EA, 'view=payments')).body.nextCursor as string
    expect(c).toBeTruthy()
    expect((await call(EC, `view=payments&cursor=${encodeURIComponent(c)}`)).status).toBe(400)
    expect((await call(EA, `view=refunds&cursor=${encodeURIComponent(c)}`)).status).toBe(400)
    expect((await call(EA, 'view=payments&cursor=garbage!!')).status).toBe(400)
  }, T)

  it('refunds: classified, filtered, isolated, no personal data', async () => {
    const { rows } = await all(EA, 'view=refunds')
    expect(rows).toHaveLength(5)
    const by = Object.fromEntries(rows.map(r => [r.amountPaise === 10000 ? r.origin : r.amountPaise, r.cls]))
    expect(by).toMatchObject({ webhook: 'completed', organizer: 'pending_reconciliation', 5000: 'refund_failed', 3000: 'confirmed_discrepancy', 2000: 'reconciled' })
    expect((await all(EA, 'view=refunds&status=review')).rows.map(r => r.reviewReasons)).toEqual([['partial_refund']])
    expect((await all(EA, 'view=refunds&status=failed')).rows).toHaveLength(1)
    const s = JSON.stringify(rows)
    for (const raw of [NAME, '9876543210', `rfnd_Aok_${P}`, `pay_A1_${P}`]) expect(s).not.toContain(raw)
  }, T)

  it('issues: failures, holds, reviews and reconciled records — this owner and event only', async () => {
    const r = await call(EA, 'view=issues')
    expect(r.status).toBe(200)
    expect(r.body.failedSources).toEqual([])
    const kinds = r.body.issues.map((x: Json) => `${x.source}:${x.cls}`).sort()
    expect(kinds).toEqual([
      'failedRefunds:pending_reconciliation', 'failedRefunds:reconciled', 'failedRefunds:refund_failed',
      'paymentIntents:payment_failed', 'paymentIntents:payment_failed', 'paymentIntents:pending_reconciliation',
      'registrationRefunds:confirmed_discrepancy',
    ])
    expect(r.body.issues[0].cls).toBe('confirmed_discrepancy')            // most severe first
    const s = JSON.stringify(r.body)
    for (const raw of [EMAIL, NAME]) expect(s).not.toContain(raw)
    expect(r.body.issues.some((x: Json) => x.amountPaise === 999 || x.amountPaise === 1)).toBe(false)   // the spoofs
  }, T)

  it('summary: counts by status and the outstanding obligations', async () => {
    const r = await call(EA, 'view=summary')
    expect(r.status).toBe(200)
    expect(r.body.payments).toEqual({ paid: 30, created: 2, failed: 2, registration_failed: 2 })
    expect(r.body.refunds).toEqual({ processed: 3, linked: 1, recorded: 0, unlinked: 0, failed: 1, reviewOpen: 1 })
    expect(r.body.obligations).toEqual([{ code: 'UNRELEASED_REGISTRATION_SETTLEMENTS', label: expect.any(String), count: 1, capped: false }])
    // the same owner's other event has none of event A's records
    const c = await call(EC, 'view=summary')
    expect(c.body.payments).toEqual({ paid: 0, created: 0, failed: 5, registration_failed: 0 })
    expect(c.body.obligations).toEqual([])
  }, T)

  it('missing records: an event with no financial records reads as zero counts and empty lists, not an error', async () => {
    const b = await call(EB, 'view=summary')
    expect(b.body.refunds.processed).toBe(0)
    expect((await call(EB, 'view=refunds')).body.rows).toEqual([])
  }, T)

  it('read-only: nothing changed', async () => {
    for (const [p, t] of before) expect((await adminDb.doc(p).get()).updateTime!.toMillis(), p).toBe(t)
  }, T)
})
