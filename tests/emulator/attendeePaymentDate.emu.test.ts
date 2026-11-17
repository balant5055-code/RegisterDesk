// PAID_AT-2 — the attendee payment date against the REAL Firestore emulator: stored Firestore Timestamps go through
// the REAL list service (listAttendeeRegistrations) and the REAL detail service + response (getAttendeeRegistrationDetail
// → toAttendeeRegistrationResponse). Only the two approved fields leave; payment / gateway identifiers never do.
// PRIVATE namespace (apd<pid>); every document written is deleted in afterAll.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `apd${process.pid}`
const EMAIL = `${P}-a@rd.test`

describeEmu('PAID_AT-2 · attendee payment date (real emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let list: typeof import('@/lib/attendee/data').listAttendeeRegistrations
  let getDetail: typeof import('@/lib/attendee/registrationDetail').getAttendeeRegistrationDetail
  let toResponse: typeof import('@/lib/attendee/registrationDetailResponse').toAttendeeRegistrationResponse
  const written: string[] = []
  const PAID = '2026-11-12T04:30:00.000Z'

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ listAttendeeRegistrations: list } = await import('@/lib/attendee/data'))
    ;({ getAttendeeRegistrationDetail: getDetail } = await import('@/lib/attendee/registrationDetail'))
    ;({ toAttendeeRegistrationResponse: toResponse } = await import('@/lib/attendee/registrationDetailResponse'))
    const reg = (n: number, extra: Record<string, unknown>) => ({
      attendee: { name: 'QA', email: EMAIL }, eventSlug: `${P}-ev`, eventName: 'Run', passId: 'p1', passName: 'General',
      status: 'confirmed', paymentStatus: 'paid', amount: 50_000, ticketCode: `RD-${String(n).padStart(8, 'A')}`,
      paymentId: `pay_${P}_${n}`, paymentOrderId: `order_${P}_${n}`, gatewayRefundedPaise: 0,
      registeredAt: Timestamp.fromMillis(Date.parse('2026-11-11T18:00:00Z') + n * 1000), ...extra,
    })
    const docs: Record<string, Record<string, unknown>> = {
      [`${P}-gw`]:      reg(1, { paidAt: Timestamp.fromMillis(Date.parse(PAID)), paidAtSource: 'gateway_capture' }),
      [`${P}-settle`]:  reg(2, { paidAt: Timestamp.fromMillis(Date.parse(PAID)), paidAtSource: 'settlement' }),
      [`${P}-legacy`]:  reg(3, {}),
      [`${P}-badsrc`]:  reg(4, { paidAt: Timestamp.fromMillis(Date.parse(PAID)), paidAtSource: 'browser_clock' }),
    }
    for (const [id, d] of Object.entries(docs)) { await db.doc(`registrations/${id}`).set(d); written.push(`registrations/${id}`) }
  }, T)

  afterAll(async () => { for (const p of written) await db.doc(p).delete().catch(() => undefined) }, T)

  it('the LIST service projects paidAt + paidAtSource (both or neither) and the same registeredAt normalization', async () => {
    const page = await list(EMAIL, { limit: 20 })
    const by = Object.fromEntries(page.items.map(r => [r.registrationId, r]))
    expect(by[`${P}-gw`]).toMatchObject({ paidAt: PAID, paidAtSource: 'gateway_capture' })
    expect(by[`${P}-settle`]).toMatchObject({ paidAt: PAID, paidAtSource: 'settlement' })
    expect(by[`${P}-legacy`]).toMatchObject({ paidAt: null, paidAtSource: null })
    expect(by[`${P}-badsrc`]).toMatchObject({ paidAt: null, paidAtSource: null })            // an unapproved source is dropped
    expect(by[`${P}-legacy`].registeredAt).toBe(new Date(Date.parse('2026-11-11T18:00:00Z') + 3000).toISOString())
    const json = JSON.stringify(page.items)
    for (const leak of [`pay_${P}`, `order_${P}`, 'paymentId', 'paymentOrderId', 'gatewayRefundedPaise']) expect(json, leak).not.toContain(leak)
  }, T)

  it('the DETAIL response carries the same pair; legacy → null; nothing else of the payment leaves', async () => {
    const gw = toResponse((await getDetail(`${P}-gw`, EMAIL))!)
    const st = toResponse((await getDetail(`${P}-settle`, EMAIL))!)
    const lg = toResponse((await getDetail(`${P}-legacy`, EMAIL))!)
    expect(gw).toMatchObject({ paidAt: PAID, paidAtSource: 'gateway_capture' })
    expect(st).toMatchObject({ paidAt: PAID, paidAtSource: 'settlement' })
    expect(lg).toMatchObject({ paidAt: null, paidAtSource: null })
    for (const r of [gw, st, lg]) {
      const json = JSON.stringify(r)
      for (const leak of [`pay_${P}`, `order_${P}`, 'paymentId', 'paymentOrderId', 'gatewayRefundedPaise', '"paymentStatus"']) expect(json, leak).not.toContain(leak)
    }
  }, T)

  it('ownership is unchanged: another attendee gets nothing (the same null as a missing id)', async () => {
    expect(await getDetail(`${P}-gw`, `${P}-other@rd.test`)).toBeNull()
    expect((await list(`${P}-other@rd.test`, { limit: 20 })).items).toHaveLength(0)
  }, T)
})
