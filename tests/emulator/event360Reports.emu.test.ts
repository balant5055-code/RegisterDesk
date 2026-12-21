// RD-E360-P6 · Event 360 Reports on REAL Firestore (emulator).
//
//   GET  /api/admin/events/[slug]/reports?part=facts|daily
//   POST /api/admin/events/[slug]/reports/export  { dataset, format, reason, filters }
//
//   • permissions: not a Super Admin ⇒ 403 everywhere, no file and no audit row; 400 / 404
//   • isolation: the same owner's OTHER event, another owner, and another owner's rows under THIS slug never count or appear
//   • consistency: the report's figures equal the Finance summary, the Settlement Queue, the analytics and the Overview
//   • export: reason required; audited (filters, rows) before release; 503 and no file when the audit write fails
//   • privacy: no attendee name, email, phone or full gateway reference in any answer or file
//   • restrictions: a Governance restriction is reflected in the Overview and the report; the reason is not exported
//   • read cost: facts and daily stay within the documented bound; nothing is written but audit rows

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const SUPER = `e360r-super-${P}`
const ADMIN = `e360r-admin-${P}`

const h = vi.hoisted(() => ({ admin: '' as string, failAudit: false }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => (h.admin === SUPER || h.admin === ADMIN ? h.admin : null),
  legacyAdminClaimOnly: async () => h.admin === ADMIN,
  resolveSuperAdminUid: async () => (h.admin === SUPER ? h.admin : null),
}))
vi.mock('@/lib/admin/audit', async importOriginal => {
  const real = await importOriginal<typeof import('@/lib/admin/audit')>()
  return {
    ...real,
    logAdminAction: async (p: Parameters<typeof real.logAdminAction>[0]) => {
      if (h.failAudit) throw new Error('simulated audit outage')
      return real.logAdminAction(p)
    },
  }
})

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const OA = `e360r-ownerA-${P}`, OB = `e360r-ownerB-${P}`
const EA = `e360r-evA-${P}`, EC = `e360r-evC-${P}`, EB = `e360r-evB-${P}`
const NAME = 'Priya Raman', EMAIL = `priya.${P}@example.org`, PHONE = '+919876543210'
const REASON = 'Monthly review with the organizer'

describeEmu('RD-E360-P6 · Event 360 reports on the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let reports: typeof import('@/app/api/admin/events/[slug]/reports/route').GET
  let exportPOST: typeof import('@/app/api/admin/events/[slug]/reports/export/route').POST
  const paths = new Set<string>()
  let day = ''
  const put = async (p: string, data: Record<string, unknown>) => { paths.add(p); await adminDb.doc(p).set(data) }
  const ctx = (slug: string) => ({ params: Promise.resolve({ slug }) }) as never
  const req = (url: string, body?: unknown) => new NextRequest(`http://x${url}`, {
    headers: { authorization: 'Bearer t', ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  })
  const call = async (slug: string, qs: string, admin = SUPER) => {
    h.admin = admin
    const r = await reports(req(`/api/admin/events/${slug}/reports?${qs}`), ctx(slug))
    return { status: r.status, body: await r.json() as Json, cache: r.headers.get('cache-control') }
  }
  const exportCall = async (slug: string, body: Json, admin = SUPER) => {
    h.admin = admin
    const r = await exportPOST(req(`/api/admin/events/${slug}/reports/export`, body), ctx(slug))
    const bytes = new Uint8Array(await r.arrayBuffer())
    return { status: r.status, headers: r.headers, bytes, text: new TextDecoder().decode(bytes) }
  }
  const csv = (dataset: string, filters: Json = {}, slug = EA) => exportCall(slug, { dataset, format: 'csv', reason: REASON, filters })
  const audits = async () => (await adminDb.collection('adminAuditLogs').where('adminUid', '==', SUPER).get()).docs.map(d => d.data()).filter(d => d.action === 'event.report_export')
  /** Documents returned and aggregate queries run by `f`. */
  const measure = async (f: () => Promise<unknown>) => {
    const n = { docs: 0, aggregates: 0 }
    const q = vi.spyOn(FS.Query.prototype, 'get'), all = vi.spyOn(FS.Firestore.prototype, 'getAll'), agg = vi.spyOn(Object.getPrototypeOf(adminDb.collection('x').count()) as { get: () => Promise<unknown> }, 'get')
    try {
      await f()
      for (const r of q.mock.results) n.docs += Math.max(1, (await r.value as { size: number }).size)
      for (const r of all.mock.results) n.docs += (await r.value as unknown[]).length
      n.aggregates = agg.mock.calls.length
    } finally { q.mockRestore(); all.mockRestore(); agg.mockRestore() }
    return n
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ GET: reports } = await import('@/app/api/admin/events/[slug]/reports/route'))
    ;({ POST: exportPOST } = await import('@/app/api/admin/events/[slug]/reports/export/route'))
    const { dayKey } = await import('@/lib/dashboard/dailyStats')
    day = dayKey(Date.now())
    const at = (min: number) => FS.Timestamp.fromMillis(Date.UTC(2026, 11, 1, 6) + min * 60_000)

    for (const [slug, uid, d] of [[EA, OA, 'dA'], [EC, OA, 'dC'], [EB, OB, 'dB']] as const) {
      await put(`events/${slug}`, { slug, uid, draftId: `${d}-${P}`, lifecycleStatus: 'published', eventDetails: { info: { name: `Run ${slug}` } }, pricing: { passes: [{ id: 'p1', name: '10K' }] } })
    }
    await put(`users/${OA}`, { uid: OA, name: 'Organizer A' })
    const reg = (id: string, o: Json) => put(`registrations/${id}-${P}`, { eventSlug: EA, organizerUid: OA, passId: 'p1', amount: 10_000, attendee: { name: NAME, email: EMAIL, phone: PHONE }, registeredAt: at(1), ...o })
    for (let i = 0; i < 6; i++) await reg(`rA${i}`, { status: 'confirmed', paymentStatus: 'paid', ...(i < 2 ? { checkedIn: true, checkedInAt: at(50) } : {}) })
    await reg('rA6', { status: 'pending', paymentStatus: 'pending' })
    await reg('rA7', { status: 'cancelled', paymentStatus: 'refunded' })
    await reg('rA8', { status: 'rejected', paymentStatus: 'not_required', amount: 0 })
    await reg('rC0', { eventSlug: EC, status: 'confirmed', paymentStatus: 'paid' })
    await reg('rB0', { eventSlug: EB, organizerUid: OB, status: 'confirmed', paymentStatus: 'paid' })
    await reg('rspoof', { organizerUid: OB, status: 'confirmed', paymentStatus: 'paid' })
    await put(`registrationCounters/${EA}`, { eventSlug: EA, totalCount: 6, pendingCount: 1, cancelledCount: 1, rejectedCount: 1, checkedInCount: 2, passCounts: { p1: 6 }, revenuePaise: 60_000, statsVersion: 99 })

    const intent = (id: string, o: Json) => put(`paymentIntents/order_${id}_${P}`, { eventSlug: EA, organizerUid: OA, currency: 'INR', amount: 10_000, provider: 'razorpay', payerEmail: EMAIL, payerName: NAME, createdAt: at(1), ...o })
    for (let i = 0; i < 30; i++) await intent(`Aok${i}`, { status: 'paid', paymentId: `pay_SECRET${i}_${P}`, registrationId: `regA${i}`, provider: i % 2 ? 'cashfree' : 'razorpay', createdAt: at(i), paidAt: at(i) })
    await intent('Acr', { status: 'created', createdAt: at(40) })
    await intent('Afl', { status: 'failed', failureReason: `=cmd declined for ${EMAIL}`, createdAt: at(41) })
    await intent('Cfl', { eventSlug: EC, status: 'failed', amount: 77_700, createdAt: at(42) })
    await intent('spoof', { organizerUid: OB, status: 'failed', amount: 99_900, createdAt: at(43) })
    const refund = (id: string, o: Json) => put(`registrationRefunds/rfnd_${id}_${P}`, { id, eventSlug: EA, organizerUid: OA, amountPaise: 10_000, reason: `asked by ${NAME}`, initiatedBy: 'x', createdAt: at(60), ...o })
    await refund('Aok', { status: 'processed', origin: 'webhook', gatewayPaymentId: `pay_SECRET1_${P}`, processedAt: at(61) })
    await refund('Afail', { status: 'failed', origin: 'admin', failureReason: `rejected ${PHONE}` })
    await refund('Crf', { eventSlug: EC, status: 'failed', amountPaise: 5_550 })

    const ptx = (id: string, o: Json) => put(`platformTransactions/ptx_${id}_${P}`, { entityId: EA, organizerUid: OA, sourceType: 'registration', sourceId: id, status: 'completed', grossAmountPaise: 10_000, platformFeeBasePaise: 400, platformFeeGstPaise: 72, gatewayFeeEstimatePaise: 200, netSettlementPaise: 9_328, paidAt: at(2), ...o })
    for (let i = 0; i < 3; i++) await ptx(`Ap${i}`, { releaseStatus: 'pending' })
    await ptx('Ah', { releaseStatus: 'held' })
    await ptx('Ar', { releaseStatus: 'released' })
    await ptx('C', { entityId: EC, releaseStatus: 'pending', netSettlementPaise: 1_111 })

    const log = (id: string, o: Json) => put(`emailLogs/e360r-${id}-${P}`, { eventId: EA, eventSlug: EA, organizerUid: OA, channel: 'email', templateKey: 't', status: 'sent', recipient: EMAIL, costPaise: 10, createdAt: at(3), ...o })
    await log('1', {}); await log('2', { status: 'delivered' }); await log('3', { status: 'skipped' })
    await log('4', { channel: 'whatsapp', status: 'failed' }); await log('5', { channel: 'whatsapp', status: 'skipped' })
    await log('6', { eventId: EC, eventSlug: EC })
    await put(`certificates/e360r-c1-${P}`, { eventId: EA, eventSlug: EA, organizerUid: OA, attendeeName: NAME, attendeeEmail: EMAIL, downloadCount: 2 })
    await put(`certificates/e360r-c2-${P}`, { eventId: EA, eventSlug: EA, organizerUid: OA, attendeeName: NAME, attendeeEmail: EMAIL })
    await put(`eventServiceAllowances/dA-${P}`, { draftId: `dA-${P}`, organizerUid: OA, whatsapp: { purchased: 100, consumed: 7, onExhausted: 'block' } })
    await put(`eventAdminControls/${EA}`, { serviceRestrictions: { whatsapp: { restricted: true, reason: 'Complaints under review', updatedBy: SUPER, updatedAt: at(70) } } })
    await put(`organizerDailyStats/${OA}__${EA}__${day}`, { organizerUid: OA, eventId: EA, day, confirmed: 6, cancelled: 1, revenuePaise: 60_000, checkedIn: 2 })
    await put(`organizerDailyStats/${OA}__${EC}__${day}`, { organizerUid: OA, eventId: EC, day, confirmed: 500, cancelled: 0, revenuePaise: 5, checkedIn: 0 })
  }, T)

  afterAll(async () => {
    for (const p of paths) await adminDb.doc(p).delete().catch(() => null)
    for (const d of (await adminDb.collection('adminAuditLogs').where('adminUid', '==', SUPER).get()).docs) await d.ref.delete()
  }, T)

  it('permissions: 403 for an organizer and a non-Super admin, with no file and no audit row; 400 / 404; no-store', async () => {
    for (const who of ['organizer', ADMIN]) {
      expect((await call(EA, 'part=facts', who)).status).toBe(403)
      expect((await call(EA, 'part=daily', who)).status).toBe(403)
      const x = await exportCall(EA, { dataset: 'summary', format: 'csv', reason: REASON }, who)
      expect(x.status).toBe(403)
      expect(x.headers.get('content-disposition')).toBeNull()
    }
    expect(await audits()).toHaveLength(0)
    expect((await call('bad/slug', 'part=facts')).status).toBe(400)
    expect((await call(EA, 'part=everything')).status).toBe(400)
    expect((await call(EA, 'part=daily&range=custom&from=2026-12-09&to=2026-12-01')).status).toBe(400)
    expect((await call(`e360r-missing-${P}`, 'part=facts')).status).toBe(404)
    expect((await call(EA, 'part=facts')).cache).toBe('no-store')
  }, T)

  it('facts: this event only, and equal to the Finance summary and the Settlement Queue', async () => {
    const f = (await call(EA, 'part=facts')).body
    expect(f.counts.payments).toEqual({ paid: 30, created: 1, failed: 1, registration_failed: 0 })
    expect(f.counts.refunds).toMatchObject({ processed: 1, failed: 1, linked: 0, reviewOpen: 0 })
    expect(f.settlement).toEqual({
      pending: { count: 3, netPaise: 27_984, exact: true }, held: { count: 1, netPaise: 9_328, exact: true }, released: { count: 1, netPaise: 9_328, exact: true },
    })
    const { GET: finance } = await import('@/app/api/admin/events/[slug]/finance/route')
    const s = await (await finance(req(`/api/admin/events/${EA}/finance?view=summary`), ctx(EA))).json() as Json
    expect({ payments: s.payments, refunds: s.refunds }).toEqual(f.counts)
    expect(s.obligations).not.toBeNull()
    const { GET: queue } = await import('@/app/api/admin/finance/settlement-queue/route')
    const q = await (await queue(req(`/api/admin/finance/settlement-queue?event=${EA}&releaseState=pending`))).json() as Json
    expect([q.totals.count.count, q.totals.net.valuePaise]).toEqual([f.settlement.pending.count, f.settlement.pending.netPaise])
  }, T)

  it('a Governance restriction shows in the Overview and the report; its reason stays out', async () => {
    const { GET: overview } = await import('@/app/api/admin/events/[slug]/360/route')
    h.admin = SUPER
    const o = (await (await overview(req(`/api/admin/events/${EA}/360`), ctx(EA))).json() as Json).overview
    expect(o.restricted).toEqual(['whatsapp'])
    expect((await (await overview(req(`/api/admin/events/${EC}/360`), ctx(EC))).json() as Json).overview.restricted).toEqual([])
    const x = await csv('summary')
    expect(x.text).toContain('Service restrictions,WhatsApp,Restricted by admin')
    expect(x.text).not.toContain('Complaints under review')
    // the counters the Overview shows and the records the report counts agree
    const row = (m: string) => x.text.split('\r\n').find(l => l.includes(m))!.split(',')[2]
    expect([row('Confirmed (successful)'), row('Attendance,Checked in'), row('Registrations,Cancelled')]).toEqual([String(o.counters.totalRegistrations), String(o.counters.checkedIn), String(o.counters.cancelled)])
  }, T)

  it('event report file: the analytics’ own figures in rupees, other events excluded', async () => {
    const x = await csv('summary')
    expect(x.status).toBe(200)
    const lines = x.text.split('\r\n')
    const value = (start: string) => { const l = lines.find(y => y.startsWith(start)); if (!l) throw new Error(`no row ${start}`); return l.slice(start.length + 1).split(',')[0] }
    expect(value('Registrations,All registrations')).toBe('9')
    expect(value('Attendance,Not checked in')).toBe('4')
    expect(value('Attendance,Attendance')).toBe('33')
    expect(value('Money,Gross collected')).toBe('500')
    expect(value('Money,Platform fee')).toBe('20')
    expect(value('Money,GST on platform fee')).toBe('3.6')
    expect(value('Money,Organizer net (ledger)')).toBe('466.4')
    expect(value('Money,Not yet released: organizer net')).toBe('279.84')
    expect(value('WhatsApp and email,Email: attempted')).toBe('2')
    expect(value('WhatsApp and email,Email: skipped')).toBe('1')
    expect(value('WhatsApp and email,WhatsApp: failed')).toBe('1')
    expect(value('Certificates and photos,Certificates generated')).toBe('2')
    expect(value('Certificates and photos,Certificates downloaded')).toBe('1')
    expect(value('Service allowances,WhatsApp messages: used')).toBe('7')
    expect(x.text).toContain('Not yet settled')
    const rows = lines.slice(1, lines.indexOf('')).length
    expect(x.headers.get('x-export-rows')).toBe(String(rows))
    expect(x.text).toContain(`Filters,"Whole event, all time"\r\nRows,${rows}\r\nComplete,Yes`)
  }, T)

  it('daily: this event’s rollup only; the file matches the screen', async () => {
    const d = (await call(EA, 'part=daily&range=7d')).body
    expect(d.days).toHaveLength(7)
    expect(d.days.at(-1)).toEqual({ date: day, confirmed: 6, cancelled: 1, checkedIn: 2, revenuePaise: 60_000 })
    const x = await csv('daily', { range: '7d' })
    expect(x.headers.get('x-export-rows')).toBe('7')
    expect(x.text).toContain(`${day},6,1,2,600`)
    expect(x.text).not.toContain('500')
  }, T)

  it('payment and refund records: every row once, filters honoured, nothing from another event or owner, no personal data', async () => {
    const all = await csv('payments')
    expect(all.headers.get('x-export-rows')).toBe('32')
    expect(all.headers.get('x-export-status')).toBe('COMPLETE')
    expect((await csv('payments', { provider: 'cashfree' })).headers.get('x-export-rows')).toBe('15')
    const failed = await csv('payments', { status: 'failed' })
    expect(failed.headers.get('x-export-rows')).toBe('1')
    expect(failed.text).toContain('Status: Failed · All gateways · All dates')
    const refunds = await csv('refunds')
    expect(refunds.headers.get('x-export-rows')).toBe('2')
    const summary = await csv('summary')
    for (const t of [all.text, failed.text, refunds.text, summary.text]) {
      expect(t).not.toContain(EMAIL); expect(t).not.toContain(PHONE); expect(t).not.toContain(NAME); expect(t).not.toContain('SECRET')
      expect(t).not.toMatch(/(^|,)=cmd/m)
      for (const other of ['777', '999', '55.5']) expect(t).not.toContain(`,${other},`)
    }
    expect((await csv('payments', {}, EB)).headers.get('x-export-rows')).toBe('0')
  }, T)

  it('export: reason and filters checked; audited with filters and rows; no file when the audit write fails; XLSX', async () => {
    const n = (await audits()).length
    expect((await exportCall(EA, { dataset: 'summary', format: 'csv' })).status).toBe(400)
    expect((await exportCall(EA, { dataset: 'summary', format: 'csv', reason: 'short' })).status).toBe(400)
    expect((await exportCall(EA, { dataset: 'registrations', format: 'csv', reason: REASON })).status).toBe(400)
    expect((await exportCall(EA, { dataset: 'summary', format: 'pdf', reason: REASON })).status).toBe(400)
    expect((await csv('summary', { status: 'failed' })).status).toBe(400)
    h.failAudit = true
    const refused = await csv('refunds')
    h.failAudit = false
    expect(refused.status).toBe(503)
    expect(refused.headers.get('content-disposition')).toBeNull()
    expect(refused.text).not.toContain('Refund')
    expect(await audits()).toHaveLength(n)

    const x = await exportCall(EA, { dataset: 'payments', format: 'xlsx', reason: REASON, filters: { status: 'pending' } })
    expect(x.status).toBe(200)
    expect([x.bytes[0], x.bytes[1]]).toEqual([0x50, 0x4b])
    expect(x.headers.get('content-disposition')).toMatch(new RegExp(`${EA}-payments-.*\\.xlsx`))
    const row = (await audits()).find(a => a.metadata.format === 'xlsx')!
    expect(row).toMatchObject({ entityType: 'event', entityId: EA, reason: REASON, metadata: { dataset: 'payments', rowCount: 1, truncated: false, completed: true, organizerUid: OA, filters: 'Status: Pending · All gateways · All dates' } })
    expect(JSON.stringify(row)).not.toContain('order_')
  }, T)

  it('read cost is bounded and does not depend on how many registrations there are; nothing is written by a read', async () => {
    const before = await Promise.all([...paths].map(async p => (await adminDb.doc(p).get()).updateTime?.toMillis()))
    const facts = await measure(() => call(EA, 'part=facts'))
    const daily = await measure(() => call(EA, 'part=daily&range=90d'))
    console.info('[e360-reports] read cost', { facts, daily })
    expect(facts.aggregates).toBeLessThanOrEqual(31)
    expect(facts.docs).toBeLessThanOrEqual(35)
    expect(daily.aggregates).toBe(0)
    expect(daily.docs).toBeLessThanOrEqual(92)
    expect(await Promise.all([...paths].map(async p => (await adminDb.doc(p).get()).updateTime?.toMillis()))).toEqual(before)
  }, T)
})
