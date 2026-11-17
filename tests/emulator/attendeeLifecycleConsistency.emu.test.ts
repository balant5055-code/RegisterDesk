// M2-5 — the payment / refund lifecycle state matrix, end to end on the REAL Firestore emulator: every state is seeded
// as real registration + refund documents, read through the REAL list service (listAttendeeRegistrations) and the
// REAL detail service (getAttendeeRegistrationDetail → toAttendeeRegistrationResponse), and BOTH views are rendered.
// For every state the list and the detail must agree (status, amount, refund line, ticket link), the refund history
// must agree with the totals (or the totals are withheld), and ticket validity follows M0.
// PRIVATE namespace (alc<pid>); every document written is deleted in afterAll.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `alc${process.pid}`
const A = `${P}-a@rd.test`
const B = `${P}-b@rd.test`

type Expect = { line: string | null; totals: string; amount: string; status: string; link: boolean; net: string | null; history: string[] }
// state → [registration fields, gateway refund records, manual refund records, expected]
const STATES: Record<string, [Record<string, unknown>, Array<Record<string, unknown>>, Array<Record<string, unknown>>, Expect]> = {
  free:             [{ paymentStatus: 'not_required', amount: 0, paymentProvider: null, paymentId: null }, [], [],
                     { line: null, totals: 'consistent', amount: 'Free', status: 'No payment needed', link: true, net: null, history: [] }],
  paid:             [{}, [], [], { line: null, totals: 'consistent', amount: '₹500', status: 'Paid', link: true, net: null, history: [] }],
  pendingPayment:   [{ status: 'pending_payment', paymentStatus: 'pending' }, [], [],
                     { line: null, totals: 'consistent', amount: '₹500', status: 'Payment pending', link: false, net: null, history: [] }],
  partialGateway:   [{}, [{ status: 'linked', origin: 'webhook', amountPaise: 20_000, reviewRequired: 'partial_refund', reviewOpen: true }], [],
                     { line: 'Refund total unavailable', totals: 'mismatch', amount: '₹500', status: 'Paid', link: true, net: null, history: ['gateway:completed'] }],
  fullGateway:      [{ paymentStatus: 'refunded', refundAmount: 50_000, refundId: 'rf' }, [{ amountPaise: 50_000 }], [],
                     { line: '₹500 refunded', totals: 'consistent', amount: '₹500', status: 'Refunded', link: false, net: '₹0', history: ['gateway:completed'] }],
  pendingGateway:   [{ paymentStatus: 'refund_pending', refundClaim: { paymentId: 'p', amountPaise: 50_000 } }, [{ status: 'linked', origin: 'organizer', processedAt: null, metadata: { gatewayStatus: 'pending' } }], [],
                     { line: null, totals: 'consistent', amount: '₹500', status: 'Refund in progress', link: true, net: null, history: ['gateway:processing'] }],
  failedGateway:    [{ paymentStatus: 'refund_pending', refundClaim: { paymentId: 'p', amountPaise: 50_000 } }, [{ status: 'failed', failedAt: 'T' }], [],
                     // M2-7 · #3 — the claim is still open (status unchanged) but its only attempt failed: both facts are stated
                     { line: 'Last refund attempt failed · request still open', totals: 'consistent', amount: '₹500', status: 'Refund in progress', link: true, net: null, history: ['gateway:failed'] }],
  manualRequested:  [{ paymentStatus: 'refund_pending', refundClaim: { kind: 'manual', amountPaise: 50_000 } }, [], [{ status: 'pending', amountPaise: 50_000 }],
                     { line: null, totals: 'consistent', amount: '₹500', status: 'Refund in progress', link: true, net: null, history: ['manual:requested'] }],
  manualCompleted:  [{ manualRefunds: { refundedPaise: 20_000 } }, [], [{ status: 'completed', amountPaise: 20_000, completedAt: 'T' }],
                     { line: 'Partially refunded · ₹200', totals: 'consistent', amount: '₹500', status: 'Paid', link: true, net: '₹300', history: ['manual:completed'] }],
  manualCancelled:  [{}, [], [{ status: 'cancelled', amountPaise: 50_000 }],
                     { line: null, totals: 'consistent', amount: '₹500', status: 'Paid', link: true, net: null, history: [] }],
  underReview:      [{ gatewayRefundedPaise: 20_000 }, [{ amountPaise: 20_000, reviewRequired: 'failed_after_processed', reviewOpen: true }], [],
                     { line: 'Refund total unavailable', totals: 'mismatch', amount: '₹500', status: 'Paid', link: true, net: null, history: ['gateway:under_review'] }],
  multipleConsistent: [{ gatewayRefundedPaise: 10_000, manualRefunds: { refundedPaise: 5_000 } }, [{ amountPaise: 10_000 }], [{ status: 'completed', amountPaise: 5_000, completedAt: 'T' }],
                     { line: 'Partially refunded · ₹150', totals: 'consistent', amount: '₹500', status: 'Paid', link: true, net: '₹350', history: ['gateway:completed', 'manual:completed'] }],
  multipleMismatch: [{ manualRefunds: { refundedPaise: 5_000 } }, [{ status: 'linked', amountPaise: 10_000 }], [{ status: 'completed', amountPaise: 5_000, completedAt: 'T' }],
                     { line: 'Refund total unavailable', totals: 'mismatch', amount: '₹500', status: 'Paid', link: true, net: null, history: ['gateway:completed', 'manual:completed'] }],
  fullNoRecords:    [{ paymentStatus: 'refunded', refundAmount: 50_000 }, [], [],
                     { line: '₹500 refunded', totals: 'legacy', amount: '₹500', status: 'Refunded', link: false, net: '₹0', history: [] }],
  unknownStatus:    [{ paymentStatus: 'captured' }, [], [],
                     { line: null, totals: 'consistent', amount: '₹500', status: 'Payment status unavailable', link: true, net: null, history: [] }],
  missingAmount:    [{ amount: null }, [], [],
                     { line: null, totals: 'consistent', amount: 'Amount unavailable', status: 'Paid', link: true, net: null, history: [] }],
}

describeEmu('M2-5 · payment / refund lifecycle consistency (real services, real emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let list: typeof import('@/lib/attendee/data').listAttendeeRegistrations
  let getDetail: typeof import('@/lib/attendee/registrationDetail').getAttendeeRegistrationDetail
  let toResponse: typeof import('@/lib/attendee/registrationDetailResponse').toAttendeeRegistrationResponse
  let view: typeof import('@/lib/attendee/registrationDisplay')
  let Table: typeof import('@/components/attendee/RegistrationList').RegistrationTable
  let Cards: typeof import('@/components/attendee/RegistrationList').RegistrationCards
  let Detail: typeof import('@/components/attendee/RegistrationDetailView').RegistrationDetailView
  const written: string[] = []
  const id = (k: string) => `${P}-${k}`
  const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  const tid = (html: string, t: string) => { const m = html.match(new RegExp(`data-testid="${t}"[^>]*>([\\s\\S]*?)</(span|p)>`)); return m ? text(m[1]) : null }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ listAttendeeRegistrations: list } = await import('@/lib/attendee/data'))
    ;({ getAttendeeRegistrationDetail: getDetail } = await import('@/lib/attendee/registrationDetail'))
    ;({ toAttendeeRegistrationResponse: toResponse } = await import('@/lib/attendee/registrationDetailResponse'))
    view = await import('@/lib/attendee/registrationDisplay')
    ;({ RegistrationTable: Table, RegistrationCards: Cards } = await import('@/components/attendee/RegistrationList'))
    ;({ RegistrationDetailView: Detail } = await import('@/components/attendee/RegistrationDetailView'))
    const put = async (path: string, data: Record<string, unknown>) => { await db.doc(path).set(data); written.push(path) }
    const ts = (v: unknown, i: number) => (v === 'T' ? Timestamp.fromMillis(Date.parse('2026-11-03T10:00:00Z') + i * 60_000) : v)
    let n = 0
    for (const [k, [reg, gws, mans]] of Object.entries(STATES)) {
      n++
      await put(`registrations/${id(k)}`, {
        attendee: { name: 'QA', email: A }, eventSlug: `${P}-ev`, eventName: 'Run', passId: 'p1', passName: 'General', organizerUid: `${P}-ORG`,
        status: 'confirmed', paymentStatus: 'paid', amount: 50_000, paymentProvider: 'razorpay', paymentId: `pay_${P}`, ticketCode: `RD-${String(n).padStart(8, 'C')}`,
        registeredAt: new Date(Date.parse('2026-11-01T10:00:00Z') + n * 1000), ...reg,
      })
      for (const [i, g] of gws.entries()) {
        const rid = `rfnd_${P}_${k}_${i}`
        await put(`registrationRefunds/${rid}`, {
          id: rid, razorpayRefundId: rid, registrationId: id(k), gatewayPaymentId: `pay_${P}`, amountPaise: 10_000, status: 'processed', origin: 'webhook',
          createdAt: Timestamp.fromMillis(Date.parse('2026-11-02T10:00:00Z') + i * 60_000), processedAt: Timestamp.fromMillis(Date.parse('2026-11-02T10:05:00Z') + i * 60_000),
          ...Object.fromEntries(Object.entries(g).map(([f, v]) => [f, ts(v, i)])),
        })
      }
      for (const [i, m] of mans.entries()) {
        const mid = `mr_${P}_${k}_${i}`
        await put(`manualRegistrationRefunds/${mid}`, {
          id: mid, registrationId: id(k), requestedAt: Timestamp.fromMillis(Date.parse('2026-11-02T12:00:00Z') + i * 60_000), recipient: { name: `${P}-RECIPIENT` }, reference: `${P}-UTR`,
          ...Object.fromEntries(Object.entries(m).map(([f, v]) => [f, ts(v, i)])),
        })
      }
    }
    await put(`registrations/${id('b')}`, { attendee: { name: 'B', email: B }, eventSlug: `${P}-ev`, status: 'confirmed', paymentStatus: 'paid', amount: 100, ticketCode: 'RD-BBBBBBBB', registeredAt: new Date() })
  }, T)

  afterAll(async () => { if (db) for (const p of written) await db.recursiveDelete(db.doc(p)).catch(() => null) }, T)

  it('every state: list and detail agree, history and totals agree (or totals are withheld), ticket follows M0', async () => {
    const page = await list(A, { limit: 50 })
    const byId = new Map(page.items.map(r => [r.registrationId, r]))
    for (const [k, [, , , exp]] of Object.entries(STATES)) {
      const item = byId.get(id(k))!
      expect(item, k).toBeTruthy()
      const det = toResponse((await getDetail(id(k), A))!)
      // ── the server values ──
      expect({ k, listLine: item.refundLine, detailLine: det.refunds.line, totals: det.refunds.totals }).toEqual({ k, listLine: exp.line, detailLine: exp.line, totals: exp.totals })
      expect({ k, status: view.paymentStatusView(item.paymentStatus).label, detail: det.paymentStatusLabel }).toEqual({ k, status: exp.status, detail: exp.status })
      expect({ k, link: item.ticketPageUrl !== null, detailLink: det.ticket.pageUrl !== null }).toEqual({ k, link: exp.link, detailLink: exp.link })
      expect({ k, history: det.refunds.history.map(e => `${e.type}:${e.state}`) }).toEqual({ k, history: exp.history })
      // ── what each view RENDERS ──
      const tbl = renderToStaticMarkup(createElement(Table, { items: [item] }))
      const crd = renderToStaticMarkup(createElement(Cards, { items: [item] }))
      const html = renderToStaticMarkup(createElement(Detail, { detail: det }))
      expect({ k, table: tid(tbl, 'refund-line'), cards: tid(crd, 'refund-line'), detail: tid(html, 'payment-refunds') }).toEqual({ k, table: exp.line, cards: exp.line, detail: exp.line })
      expect(text(tbl), k).toContain(exp.amount)
      if (exp.amount === 'Free') expect(html, k).not.toContain('data-testid="payment-amount"')
      else expect(tid(html, 'payment-amount')?.replace(' INR', '').replace('INR', ''), k).toBe(exp.amount)
      expect({ k, net: tid(html, 'payment-net') }).toEqual({ k, net: exp.net })
      // a refund still pending, failed or under review is never called completed anywhere
      for (const h2 of [tbl, crd, html]) {
        expect(h2, k).not.toContain('Invalid Date')
        if (!exp.history.some(x => x.endsWith(':completed'))) expect(text(html), k).not.toContain('Refund completed')
      }
      if (k === 'fullNoRecords') expect(tid(html, 'refund-history-empty'), k).toBe('Details of earlier refunds are not available.')
    }
  }, T)

  it('no refund / payment id, recipient, UTR or organizer value leaves either service; another attendee sees none of it', async () => {
    const page = await list(A, { limit: 50 })
    const blobs = [JSON.stringify(page.items)]
    for (const k of Object.keys(STATES)) blobs.push(JSON.stringify(toResponse((await getDetail(id(k), A))!)))
    for (const blob of blobs) for (const s of [`rfnd_${P}`, `mr_${P}`, `pay_${P}`, `${P}-RECIPIENT`, `${P}-UTR`, `${P}-ORG`]) expect(blob, s).not.toContain(s)
    expect(await getDetail(id('fullGateway'), B)).toBeNull()
    const other = await list(B, { limit: 50 })
    expect(other.items.map(r => r.registrationId)).toEqual([id('b')])
  }, T)
})
