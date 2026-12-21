// RD-E360-P3 · Event 360 attendee management on REAL Firestore (emulator).
//
//   GET  /api/admin/events/[slug]/attendees                         directory (filters, search, cursor, counts)
//   GET  /api/admin/events/[slug]/attendees/[id]                    masked drawer (+ money for a Super Admin)
//   POST /api/admin/events/[slug]/attendees/[id]/reveal             reason → audit row → contact data
//   POST /api/admin/events/[slug]/attendees/export                  reason → build → audit row → file
//
//   • permissions: non-admin 403 everywhere; an admin who is not a Super Admin cannot reveal, export or see money
//   • isolation: another organizer's registrations — even under THIS event's slug — never appear; a cursor or a
//     registration id from another event is refused; message logs of another event are not listed
//   • paging + filters + search: default 25, cursor without loss or repeats, counts from the counter
//   • privacy: no raw contact value in any list / drawer response; reveal and export are audited first, and
//     answer nothing when the audit write fails
//   • read cost: one page reads limit + 1 documents; in-memory filters stay under the scan cap
//   • read-only: registrations are unchanged

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const SUPER = `e360a-super-${P}`
const ADMIN = `e360a-admin-${P}`   // an admin the financialGuard does not treat as Super Admin

const h = vi.hoisted(() => ({ admin: '' as string, failAudit: false }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => (h.admin === SUPER || h.admin === ADMIN ? h.admin : null),
  legacyAdminClaimOnly: async () => false,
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

const ORG_A = `e360a-orgA-${P}`, ORG_B = `e360a-orgB-${P}`
const EV_A = `e360a-evA-${P}`, EV_B = `e360a-evB-${P}`
const VICTIM = `e360a-rA-victim-${P}`
const V_EMAIL = `victim.person.${P}@example.org`
const V_PHONE = '+919876543210'
const V_TICKET = `RD-VX${P}ZZ`

describeEmu('RD-E360-P3 · Event 360 attendees on the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let listGET: typeof import('@/app/api/admin/events/[slug]/attendees/route').GET
  let detailGET: typeof import('@/app/api/admin/events/[slug]/attendees/[registrationId]/route').GET
  let revealPOST: typeof import('@/app/api/admin/events/[slug]/attendees/[registrationId]/reveal/route').POST
  let exportPOST: typeof import('@/app/api/admin/events/[slug]/attendees/export/route').POST
  const paths = new Set<string>()
  const put = async (p: string, data: Record<string, unknown>) => { paths.add(p); await adminDb.doc(p).set(Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))) }
  const before = new Map<string, number>()

  const req = (url: string, init: { method?: string; body?: unknown } = {}) => new NextRequest(`http://x${url}`, {
    method: init.method ?? 'GET', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const list = async (slug: string, qs = '', admin = SUPER) => {
    h.admin = admin
    const r = await listGET(req(`/api/admin/events/${slug}/attendees${qs ? `?${qs}` : ''}`), { params: Promise.resolve({ slug }) } as never)
    return { status: r.status, body: await r.json() as Json }
  }
  const detail = async (slug: string, id: string, admin = SUPER) => {
    h.admin = admin
    const r = await detailGET(req(`/api/admin/events/${slug}/attendees/${id}`), { params: Promise.resolve({ slug, registrationId: id }) } as never)
    return { status: r.status, body: await r.json() as Json }
  }
  const reveal = async (slug: string, id: string, body: unknown, admin = SUPER) => {
    h.admin = admin
    const r = await revealPOST(req(`/api/admin/events/${slug}/attendees/${id}/reveal`, { method: 'POST', body }), { params: Promise.resolve({ slug, registrationId: id }) } as never)
    return { status: r.status, body: await r.json() as Json }
  }
  const exportCall = async (slug: string, body: unknown, admin = SUPER) => {
    h.admin = admin
    const r = await exportPOST(req(`/api/admin/events/${slug}/attendees/export`, { method: 'POST', body }), { params: Promise.resolve({ slug }) } as never)
    const bytes = new Uint8Array(await r.arrayBuffer())
    return { status: r.status, headers: r.headers, bytes, text: new TextDecoder().decode(bytes) }
  }
  const audits = async (action: string) => {
    const s = await adminDb.collection('adminAuditLogs').where('adminUid', '==', SUPER).get()
    return s.docs.map(d => d.data()).filter(d => d.action === action)
  }

  const ts = (i: number) => FS.Timestamp.fromMillis(Date.UTC(2026, 11, 1) + i * 60_000)

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ GET: listGET } = await import('@/app/api/admin/events/[slug]/attendees/route'))
    ;({ GET: detailGET } = await import('@/app/api/admin/events/[slug]/attendees/[registrationId]/route'))
    ;({ POST: revealPOST } = await import('@/app/api/admin/events/[slug]/attendees/[registrationId]/reveal/route'))
    ;({ POST: exportPOST } = await import('@/app/api/admin/events/[slug]/attendees/export/route'))

    const form = { sections: [{ fields: [
      { id: 'f_email', label: 'Alternate email', type: 'email' },
      { id: 'f_size', label: 'T-shirt size', type: 'dropdown' },
      { id: 'f_id', label: 'ID proof', type: 'file' },
    ] }] }
    await put(`events/${EV_A}`, { slug: EV_A, uid: ORG_A, draftId: `dA-${P}`, eventDetails: { info: { name: 'E360A Event A' } }, registrationForm: form,
      pricing: { passes: [{ id: 'p1', name: 'Full' }, { id: 'p2', name: 'Half' }] } })
    await put(`events/${EV_B}`, { slug: EV_B, uid: ORG_B, draftId: `dB-${P}`, eventDetails: { info: { name: 'E360A Event B' } } })
    await put(`registrationCounters/${EV_A}`, { eventSlug: EV_A, totalCount: 26, pendingCount: 2, cancelledCount: 2, rejectedCount: 0, checkedInCount: 6, passCounts: {}, statsVersion: 99 })

    // Event A: 30 registrations, newest first = i 29 … 0.
    for (let i = 0; i < 30; i++) {
      const id = i === 0 ? VICTIM : `e360a-rA-${String(i).padStart(2, '0')}-${P}`
      const status = i >= 1 && i <= 2 ? 'pending' : i >= 3 && i <= 4 ? 'cancelled' : 'confirmed'
      await put(`registrations/${id}`, {
        eventSlug: EV_A, organizerUid: ORG_A, passId: i % 2 ? 'p2' : 'p1', passName: i % 2 ? 'Half' : 'Full', eventName: 'E360A Event A',
        attendee: i === 0
          ? { name: 'Victim Person', email: V_EMAIL, phone: V_PHONE, formResponses: { f_email: `alt.${P}@example.net`, f_size: 'XL', f_id: { name: 'passport-scan.pdf' } } }
          : { name: `Runner ${i}`, email: `runner${i}.${P}@example.com`, phone: `+9190000${String(i).padStart(5, '0')}` },
        status, paymentStatus: i === 5 ? 'refunded' : i === 6 ? 'refund_pending' : 'paid', amount: 50000,
        paymentId: `pay_secret_${i}_${P}`, ticketCode: i === 0 ? V_TICKET : `RD-T${i}X${P}`,
        ticket: i === 0 ? { ticketId: id, qrValue: `RD:${EV_A}:${id}:${V_TICKET}`, qrGeneratedAt: ts(0) } : undefined,
        checkedIn: i < 6, checkedInAt: i < 6 ? ts(100 + i) : undefined, registeredAt: ts(i), updatedAt: ts(i),
        documents: i === 0 ? [{ uploadId: `up-${P}`, fieldId: 'f_id', fieldLabel: 'ID proof', originalFilename: 'passport-scan.pdf', mimeType: 'application/pdf', size: 20480, uploadedAt: '2026-12-01T09:00:00.000Z' }] : undefined,
      } as Record<string, unknown>)
    }
    // A spoof: THIS event's slug, another owner — must never be listed under event A.
    await put(`registrations/e360a-spoof-${P}`, { eventSlug: EV_A, organizerUid: ORG_B, attendee: { name: 'Spoof Row', email: V_EMAIL }, status: 'confirmed', paymentStatus: 'paid', checkedIn: false, registeredAt: ts(500), ticketCode: `RD-SP${P}` })
    // Event B: same email as the victim.
    await put(`registrations/e360a-rB-1-${P}`, { eventSlug: EV_B, organizerUid: ORG_B, attendee: { name: 'Other Event', email: V_EMAIL }, status: 'confirmed', paymentStatus: 'paid', checkedIn: false, registeredAt: ts(1), ticketCode: `RD-B1${P}` })

    // Victim's history.
    await put(`registrations/${VICTIM}/checkinHistory/h1-${P}`, { action: 'CHECK_IN', registrationId: VICTIM, eventSlug: EV_A, organizerUid: ORG_A, operatorUid: null, operatorUnknown: true, workspaceUid: ORG_A, method: 'qr', occurredAt: ts(100), identifierValue: null, reason: null })
    await put(`registrations/${VICTIM}/checkinHistory/h2-${P}`, { action: 'CHECK_IN_UNDO', registrationId: VICTIM, eventSlug: EV_A, organizerUid: ORG_A, operatorUid: null, operatorUnknown: true, workspaceUid: ORG_A, method: 'manual', occurredAt: ts(101), identifierValue: null, reason: 'gate correction' })
    await put(`emailLogs/e360a-l1-${P}`, { registrationId: VICTIM, eventSlug: EV_A, organizerUid: ORG_A, channel: 'email', templateKey: 'registration_confirmation', status: 'sent', recipientEmail: V_EMAIL, createdAt: ts(2) })
    await put(`emailLogs/e360a-l2-${P}`, { registrationId: VICTIM, eventSlug: EV_A, organizerUid: ORG_A, channel: 'whatsapp', templateKey: 'ticket_whatsapp', status: 'failed', waStatus: 'failed', recipientPhone: V_PHONE, error: `bounced for ${V_PHONE}`, createdAt: ts(3) })
    await put(`emailLogs/e360a-l3-${P}`, { registrationId: VICTIM, eventSlug: EV_B, organizerUid: ORG_B, channel: 'email', templateKey: 'foreign', status: 'sent', createdAt: ts(4) })
    await put(`certificates/e360a-c1-${P}`, { certificateId: `RDC-${P}`, eventSlug: EV_A, organizerUid: ORG_A, registrationId: VICTIM, certificateType: 'participation', status: 'issued', generatedAt: ts(200), emailStatus: 'sent', downloadCount: 2, revokedAt: null, emailHistory: [{ status: 'sent', at: ts(201) }] })
    await put(`paymentIntents/order_e360a_${P}`, { registrationId: VICTIM, eventSlug: EV_A, organizerUid: ORG_A, provider: 'razorpay', status: 'paid', amount: 50000, createdAt: ts(0) })
    await put(`registrationRefunds/rfnd_e360a_${P}`, { registrationId: VICTIM, eventSlug: EV_A, organizerUid: ORG_A, amountPaise: 10000, status: 'processed', origin: 'organizer', createdAt: ts(300) })

    for (const p of paths) if (p.startsWith('registrations/') && !p.includes('/checkinHistory/')) {
      const s = await adminDb.doc(p).get(); before.set(p, s.updateTime!.toMillis())
    }
  }, T)

  afterAll(async () => {
    for (const p of paths) await adminDb.doc(p).delete().catch(() => null)
    const a = await adminDb.collection('adminAuditLogs').where('adminUid', '==', SUPER).get()
    for (const d of a.docs) await d.ref.delete().catch(() => null)
  }, T)

  it('permissions: 403 / 400 / 404, and Super-Admin-only reveal and export', async () => {
    expect((await list(EV_A, '', 'organizer')).status).toBe(403)
    expect((await detail(EV_A, VICTIM, 'organizer')).status).toBe(403)
    expect((await reveal(EV_A, VICTIM, { reason: 'Support ticket lookup' }, ADMIN)).status).toBe(403)
    expect((await exportCall(EV_A, { format: 'csv', reason: 'Support ticket lookup' }, ADMIN)).status).toBe(403)
    expect((await list('bad/slug')).status).toBe(400)
    expect((await list(EV_A, 'status=deleted')).status).toBe(400)
    expect((await list(`e360a-missing-${P}`)).status).toBe(404)
    expect((await detail(EV_A, `e360a-rB-1-${P}`)).status).toBe(404)          // another event's registration
    expect((await detail(EV_A, `e360a-spoof-${P}`)).status).toBe(404)         // this slug, another owner
    expect((await reveal(EV_A, `e360a-rB-1-${P}`, { reason: 'Support ticket lookup' })).status).toBe(404)
  }, T)

  it('paging: default 25, cursor without loss or repeats, owner-scoped, counts from the counter', async () => {
    const a = await list(EV_A)
    expect(a.status).toBe(200)
    expect(a.body.rows).toHaveLength(25)
    expect(a.body.scanned).toBe(26)                                            // limit + 1 — the whole read cost
    expect(a.body.counts).toMatchObject({ confirmed: 26, pending: 2, cancelled: 2, checkedIn: 6, total: 30, complete: true })
    expect(a.body.nextCursor).toBeTruthy()
    const b = await list(EV_A, `cursor=${a.body.nextCursor}`)
    expect(b.body.rows).toHaveLength(5)
    expect(b.body.nextCursor).toBeNull()
    expect(b.body.counts).toBeNull()                                           // the counter is read on page 1 only
    const ids = [...a.body.rows, ...b.body.rows].map((r: Json) => r.registrationId)
    expect(new Set(ids).size).toBe(30)
    expect(ids).not.toContain(`e360a-spoof-${P}`)
    expect(ids[0]).toBe(`e360a-rA-29-${P}`)                                    // newest first
    expect((await list(EV_A, `cursor=e360a-rB-1-${P}`)).status).toBe(400)     // a cursor from another event
    expect((await list(EV_A, `cursor=e360a-spoof-${P}`)).status).toBe(400)
  }, T)

  it('filters: registration, payment, refund, pass and check-in — single and combined', async () => {
    const n = async (qs: string) => (await list(EV_A, `${qs}&limit=100`)).body.rows.length
    expect(await n('status=pending')).toBe(2)
    expect(await n('status=cancelled')).toBe(2)
    expect(await n('refund=refunded')).toBe(1)
    expect(await n('refund=refund_pending')).toBe(1)
    expect(await n('payment=paid')).toBe(28)
    expect(await n('passId=p1')).toBe(15)
    expect(await n('checkin=yes')).toBe(6)
    expect(await n('checkin=no')).toBe(24)
    expect(await n('status=confirmed&passId=p2&checkin=no')).toBe(12)          // index on status, rest in memory
    const capped = await list(EV_A, 'checkin=no&limit=25')
    expect(capped.body.rows).toHaveLength(24)
    expect(capped.body.scanned).toBeLessThanOrEqual(31)
  }, T)

  it('search: email, ticket and name — this event only, results masked', async () => {
    const e = await list(EV_A, `q=${encodeURIComponent(V_EMAIL)}`)
    expect(e.body.mode).toBe('search')
    expect(e.body.rows.map((r: Json) => r.registrationId)).toEqual([VICTIM])    // not event B's, not the spoof
    const t = await list(EV_A, `q=${encodeURIComponent(V_TICKET)}`)
    expect(t.body.rows.map((r: Json) => r.registrationId)).toEqual([VICTIM])
    expect((await list(EV_B, `q=${encodeURIComponent(V_TICKET)}`)).body.rows).toHaveLength(0)
    const name = await list(EV_A, 'q=runner%2012')
    expect(name.body.rows.map((r: Json) => r.name)).toEqual(['Runner 12'])
    const s = JSON.stringify([e.body, t.body])
    expect(s).not.toContain(V_EMAIL)
    expect(s).not.toContain('9876543210')
    expect(s).not.toContain(V_TICKET)
  }, T)

  it('drawer: masked, complete histories, other events excluded; money only for a Super Admin', async () => {
    const d = await detail(EV_A, VICTIM)
    expect(d.status).toBe(200)
    const s = JSON.stringify(d.body)
    for (const raw of [V_EMAIL, '9876543210', V_TICKET, `alt.${P}@example.net`, 'passport-scan.pdf', `pay_secret_0_${P}`, `order_e360a_${P}`]) expect(s).not.toContain(raw)
    expect(d.body.ticket).toMatchObject({ qrIssued: true })
    expect(d.body.checkins.map((c: Json) => c.action)).toEqual(['CHECK_IN', 'CHECK_IN_UNDO'])
    expect(d.body.deliveries.map((x: Json) => x.template).sort()).toEqual(['registration_confirmation', 'ticket_whatsapp'])
    expect(d.body.certificates).toHaveLength(1)
    expect(d.body.certificates[0]).toMatchObject({ status: 'issued', downloads: 2 })
    expect(d.body.answers.find((a: Json) => a.fieldId === 'f_size')).toMatchObject({ value: 'XL', masked: false })
    expect(d.body.answers.find((a: Json) => a.fieldId === 'f_email').masked).toBe(true)
    expect(d.body.documents[0]).toMatchObject({ fieldLabel: 'ID proof', mimeType: 'application/pdf' })
    expect(d.body.financial).toBe(true)
    expect(d.body.payment.amountPaise).toBe(50000)
    expect(d.body.payment.intents).toHaveLength(1)
    expect(d.body.payment.refunds[0]).toMatchObject({ amountPaise: 10000, status: 'processed' })
    expect(d.body.payment.paymentRef).toMatch(/^…/)

    const plain = await detail(EV_A, VICTIM, ADMIN)
    expect(plain.status).toBe(200)
    expect(plain.body.financial).toBe(false)
    expect(plain.body.payment).toBeNull()
    expect(JSON.stringify(plain.body)).not.toMatch(/50000|10000|razorpay/)
  }, T)

  it('reveal: reason required; audited first; nothing returned when the audit write fails', async () => {
    expect((await reveal(EV_A, VICTIM, {})).status).toBe(400)
    expect((await reveal(EV_A, VICTIM, { reason: 'too short' })).status).toBe(400)
    expect(await audits('registration.pii_revealed')).toHaveLength(0)

    h.failAudit = true
    const failed = await reveal(EV_A, VICTIM, { reason: 'Support ticket 4411 — ticket email missing' })
    h.failAudit = false
    expect(failed.status).toBe(503)
    expect(JSON.stringify(failed.body)).not.toContain(V_EMAIL)
    expect(await audits('registration.pii_revealed')).toHaveLength(0)

    const ok = await reveal(EV_A, VICTIM, { reason: 'Support ticket 4411 — ticket email missing' })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ email: V_EMAIL, phone: V_PHONE, ticketCode: V_TICKET, audited: true })
    expect(ok.body.documents[0].filename).toBe('passport-scan.pdf')
    const rows = await audits('registration.pii_revealed')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ adminUid: SUPER, entityType: 'registration', entityId: VICTIM, reason: 'Support ticket 4411 — ticket email missing' })
    expect(rows[0].metadata).toMatchObject({ eventSlug: EV_A, registrationId: VICTIM })
    expect(rows[0].createdAt).toBeInstanceOf(FS.Timestamp)
    expect(JSON.stringify(rows[0])).not.toContain(V_EMAIL)
  }, T)

  it('export: reason required, audited with filters + count before the file, masked by default, 503 without a file on audit failure', async () => {
    expect((await exportCall(EV_A, { format: 'csv' })).status).toBe(400)
    expect((await exportCall(EV_A, { format: 'pdf', reason: 'Quarterly attendee review' })).status).toBe(400)

    h.failAudit = true
    const failed = await exportCall(EV_A, { format: 'csv', reason: 'Quarterly attendee review' })
    h.failAudit = false
    expect(failed.status).toBe(503)
    expect(failed.headers.get('x-export-audit')).toBe('failed')
    expect(failed.text).not.toContain('Runner')

    const masked = await exportCall(EV_A, { format: 'csv', reason: 'Quarterly attendee review', filters: { status: 'confirmed', passId: 'p2' } })
    expect(masked.status).toBe(200)
    expect(masked.headers.get('x-export-audit')).toBe('recorded')
    expect(masked.headers.get('x-export-rows')).toBe('13')
    const lines = masked.text.split('\r\n')
    expect(lines).toHaveLength(14)                                             // header + 13
    expect(masked.text).not.toContain('@example.com')
    expect(masked.text).not.toContain('+9190000')
    expect(masked.text).not.toContain('Spoof Row')
    expect(masked.text).toContain('Runner 7')

    const full = await exportCall(EV_A, { format: 'csv', contact: 'full', reason: 'Organizer asked for the start list', filters: { q: V_EMAIL } })
    expect(full.status).toBe(200)
    expect(full.text).toContain(V_EMAIL)
    expect(full.headers.get('x-export-rows')).toBe('1')

    const xlsx = await exportCall(EV_A, { format: 'xlsx', reason: 'Quarterly attendee review' })
    expect(xlsx.status).toBe(200)
    expect(xlsx.bytes[0]).toBe(0x50); expect(xlsx.bytes[1]).toBe(0x4b)       // a ZIP container
    expect(xlsx.headers.get('x-export-rows')).toBe('30')

    const rows = await audits('registration.attendee_export')
    expect(rows).toHaveLength(3)                                               // the failed one wrote nothing
    const m = rows.find(r => r.metadata.rowCount === 13)!
    expect(m).toMatchObject({ entityType: 'event', entityId: EV_A, reason: 'Quarterly attendee review' })
    expect(m.metadata).toMatchObject({ format: 'csv', contact: 'masked', completed: true, truncated: false, filters: { status: 'confirmed', passId: 'p2', searched: false } })
    const f = rows.find(r => r.metadata.contact === 'full')!
    expect(f.metadata.filters.searched).toBe(true)
    expect(JSON.stringify(rows)).not.toContain(V_EMAIL)                         // the search text is never recorded
  }, T)

  it('read-only: no registration changed', async () => {
    for (const [p, t] of before) {
      const s = await adminDb.doc(p).get()
      expect(s.updateTime!.toMillis(), p).toBe(t)
    }
  }, T)
})
