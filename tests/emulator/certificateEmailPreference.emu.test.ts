// Phase 5E — the organizer's certificate-email preference (users/{uid}.communications.sendCertificateEmails),
// enforced inside the one claim transaction every certificate email passes through. REAL Firestore (emulator).
//
// Real: the claim (claimCertificateEmail), emailCertificate, the organizer send/resend route, the admin resend route,
// the bulk email jobs (createEmailJob + processEmailJobChunk + listCertificatesForDelivery). Stubbed: the email
// transport (records every send), workspace / admin auth, the admin audit log.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const UID = `cert5e-org-${P}`

const h = vi.hoisted(() => ({ sends: [] as Array<{ type: string; p: Record<string, unknown> }> }))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (type: string, p: Record<string, unknown>) => { h.sends.push({ type, p }); return { success: true, messageId: `m_${h.sends.length}` } },
    },
  }
})
vi.mock('@/lib/team/workspace', () => ({ authorizeWorkspace: async () => ({ ok: true, workspaceUid: `cert5e-org-${process.pid}` }) }))
vi.mock('@/lib/admin/auth', () => ({ resolveAdminUid: async () => 'cert5e-admin' }))
vi.mock('@/lib/admin/audit', () => ({ logAdminAction: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureError: () => undefined, flushMonitoring: async () => undefined }))

const OFF_MESSAGE = 'Certificate emails are turned off in the organizer’s communication settings. Nothing was sent.'

describeEmu('Phase 5E · certificate-email preference (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let email: typeof import('@/lib/certificates/email')
  let store: typeof import('@/lib/certificates/firestore')
  let n = 0
  const EVENT = `cert5e-draft-${P}`, SLUG = `cert5e-ev-${P}`
  const ids: string[] = []

  const setPref = async (v: boolean | undefined) => {
    await db.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', email: `${UID}@example.test`, ...(v === undefined ? {} : { communications: { sendCertificateEmails: v } }) })
  }
  async function cert(over: Record<string, unknown> = {}) {
    const id = `C5E${P}${String(++n).padStart(4, '0')}`
    ids.push(id)
    await db.doc(`certificates/${id}`).set({
      certificateId: id, eventId: EVENT, eventSlug: SLUG, organizerUid: UID, registrationId: `reg-${id}`,
      attendeeName: `Asha ${n}`, attendeeEmail: `asha.${P}.${n}@example.test`, eventName: 'Preference Run',
      status: 'generated', data: { participantName: `Asha ${n}`, eventName: 'Preference Run', certificateId: id },
      generatedAt: FS.Timestamp.fromMillis(Date.now() - n * 1000), downloadCount: 0, ...over,
    })
    // CERT-P4 — a certificate is emailed only while its booking still stands, so each has a confirmed registration.
    await db.doc(`registrations/reg-${id}`).set({ status: 'confirmed', paymentStatus: 'paid', organizerUid: UID, eventId: EVENT })
    return id
  }
  const doc = async (id: string) => (await db.doc(`certificates/${id}`).get()).data() as Record<string, unknown>
  const send = async (id: string, intent?: import('@/lib/certificates/firestore').EmailClaimIntent) =>
    email.emailCertificate((await store.getCertificate(id))!, intent ? { intent } : {})
  const organizerRoute = async (id: string, body: Record<string, unknown> = {}) => {
    const { POST } = await import('@/app/api/organizer/events/[eventId]/certificates/email/route')
    const res = await POST(new NextRequest(`http://x/api/organizer/events/${EVENT}/certificates/email`, { method: 'POST', headers: { Authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ certificateId: id, ...body }) }), { params: Promise.resolve({ eventId: EVENT }) } as never)
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  const adminRoute = async (id: string) => {
    const { POST } = await import('@/app/api/admin/certificates/[certificateId]/resend-email/route')
    const res = await POST(new NextRequest(`http://x/api/admin/certificates/${id}/resend-email`, { method: 'POST', headers: { authorization: 'Bearer a' } }), { params: Promise.resolve({ certificateId: id }) })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  async function runBulk(scopeType: 'unsent' | 'failed' | 'selected', certificateIds?: string[]) {
    const { createEmailJob } = await import('@/lib/certificates/emailJobsStore')
    const { processEmailJobChunk } = await import('@/lib/certificates/emailJobs')
    const job = await createEmailJob({ eventId: EVENT, organizerUid: UID, createdBy: UID, scopeType, ...(certificateIds ? { certificateIds } : {}) } as never, certificateIds?.length ?? 10)
    for (let i = 0; i < 6; i++) { const r = await processEmailJobChunk(job.jobId) as { done?: boolean; status?: string }; if (r?.done || r?.status === 'completed') break }
    return (await db.doc(`certificateEmailJobs/${job.jobId}`).get()).data() as Record<string, unknown>
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    email = await import('@/lib/certificates/email')
    store = await import('@/lib/certificates/firestore')
  }, T)
  beforeEach(async () => {
    h.sends.length = 0
    for (const id of ids.splice(0)) { await db.doc(`certificates/${id}`).delete(); await db.doc(`registrations/reg-${id}`).delete() }
    for (const j of (await db.collection('certificateEmailJobs').where('organizerUid', '==', UID).get()).docs) await j.ref.delete()
  }, T)
  afterAll(async () => {
    for (const id of ids) { await db.doc(`certificates/${id}`).delete().catch(() => null); await db.doc(`registrations/reg-${id}`).delete().catch(() => null) }
    for (const j of (await db.collection('certificateEmailJobs').where('organizerUid', '==', UID).get()).docs) await j.ref.delete()
    await db.doc(`users/${UID}`).delete().catch(() => null)
  }, T)

  it('MISSING preference ⇒ enabled: sent once, with the same template payload as before', async () => {
    await setPref(undefined)
    const id = await cert()
    expect(await send(id)).toMatchObject({ success: true, skipped: false })
    expect(h.sends).toHaveLength(1)
    expect(h.sends[0].type).toBe('CERTIFICATE_READY')
    // The subject is the EXISTING default settings template, resolved exactly as before (unchanged by 5E).
    const { defaultCertificateSettings } = await import('@/lib/certificates/types')
    const { replaceVariables } = await import('@/lib/certificates/placeholders')
    const subject = replaceVariables(defaultCertificateSettings().autoEmail.subject, { eventName: 'Preference Run' } as never)
    expect(subject).toBe('Your certificate for Preference Run')
    expect(h.sends[0].p).toMatchObject({ to: expect.stringContaining('@example.test'), certificateId: id, eventSlug: SLUG, subject })
    expect(String(h.sends[0].p.certificateCenterUrl)).toMatch(new RegExp(`/events/${SLUG}/certificates$`))
    expect((await doc(id)).emailStatus).toBe('sent')
  }, T)

  it('explicit TRUE ⇒ sent', async () => {
    await setPref(true)
    const id = await cert()
    expect((await send(id)).success).toBe(true)
    expect(h.sends).toHaveLength(1)
  }, T)

  it('explicit FALSE ⇒ suppressed: no provider call, durable "skipped" with an explanatory history entry', async () => {
    await setPref(false)
    const id = await cert()
    expect(await send(id)).toEqual({ success: false, skipped: true, error: OFF_MESSAGE, reason: 'suppressed' })
    expect(h.sends).toEqual([])
    const d = await doc(id)
    expect(d).toMatchObject({ emailStatus: 'skipped', emailLeaseExpiresAt: null })
    expect(d.emailHistory).toEqual([expect.objectContaining({ status: 'skipped', provider: 'none', error: OFF_MESSAGE })])
    expect(d.emailAttempts ?? 0).toBe(0)                                        // nothing was claimed
    // a repeated attempt adds no further entries
    await send(id); await send(id, 'resend')
    expect(((await doc(id)).emailHistory as unknown[]).length).toBe(1)
  }, T)

  it('FALSE suppresses EVERY path: bulk unsent, retry-failed, selected, organizer send/resend, reviewed resend, admin force', async () => {
    await setPref(false)
    const pending = await cert(), failed = await cert({ emailStatus: 'failed' })
    const sent = await cert({ emailStatus: 'sent' })
    const review = await cert({ emailStatus: 'processing', emailLeaseExpiresAt: FS.Timestamp.fromMillis(Date.now() - 60_000) })
    await runBulk('unsent')
    await runBulk('failed')
    await runBulk('selected', [pending, failed])
    expect((await organizerRoute(pending)).status).toBe(409)
    expect(await organizerRoute(sent, { resend: true })).toMatchObject({ status: 409, body: { success: false, suppressed: true, error: OFF_MESSAGE } })
    expect((await organizerRoute(review, { intent: 'resend_after_review' })).status).toBe(409)
    expect(await adminRoute(sent)).toMatchObject({ status: 409, body: { suppressed: true, error: OFF_MESSAGE } })
    expect(h.sends).toEqual([])                                                 // the provider was never called
    expect((await doc(pending)).emailStatus).toBe('skipped')
    expect((await doc(failed)).emailStatus).toBe('skipped')
    expect((await doc(sent)).emailStatus).toBe('sent')                          // a delivered record stays true…
    expect((await doc(sent)).emailHistory).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'skipped' })]))   // …with the refusal logged
    expect((await doc(review)).emailStatus).toBe('processing')                  // still awaiting review (outcome unknown)
  }, T)

  it('an IN-FLIGHT send (live lease) is reported busy, not overwritten by suppression', async () => {
    await setPref(false)
    const id = await cert({ emailStatus: 'processing', emailLeaseExpiresAt: FS.Timestamp.fromMillis(Date.now() + 60_000) })
    expect(await send(id)).toMatchObject({ reason: 'busy' })
    expect((await doc(id)).emailStatus).toBe('processing')
  }, T)

  it('after RE-ENABLING: skipped certificates are never resent automatically; an explicit Send / Resend may send them', async () => {
    await setPref(false)
    const a = await cert(), b = await cert(), c = await cert()
    await runBulk('unsent')
    for (const id of [a, b, c]) expect((await doc(id)).emailStatus).toBe('skipped')
    await setPref(true)
    // automatic: bulk "unsent" and "retry failed" pass them by
    const listed = await store.listCertificatesForDelivery(EVENT, UID, 'unsent')
    expect(listed.certificates.map(x => x.certificateId)).not.toEqual(expect.arrayContaining([a]))
    await runBulk('unsent')
    await runBulk('failed')
    expect(await send(a, 'retry_failed')).toMatchObject({ reason: 'not_failed' })
    expect(h.sends).toEqual([])
    // explicit organizer action
    expect(await organizerRoute(a)).toMatchObject({ status: 200, body: { success: true } })
    expect((await organizerRoute(b, { resend: true })).status).toBe(200)
    expect(await adminRoute(c)).toMatchObject({ status: 200 })
    expect(h.sends).toHaveLength(3)
    for (const id of [a, b, c]) expect((await doc(id)).emailStatus).toBe('sent')
  }, T)

  it('eligible certificates keep the existing delivery rules (retry-failed, already-sent idempotency)', async () => {
    await setPref(true)
    const failed = await cert({ emailStatus: 'failed' })
    const job = await runBulk('failed')
    expect(h.sends).toHaveLength(1)
    expect((await doc(failed)).emailStatus).toBe('sent')
    expect(job.status).toBe('completed')
    expect(await send(failed)).toMatchObject({ success: true, skipped: true, reason: 'already_sent' })
    expect(h.sends).toHaveLength(1)
  }, T)

  it('turning emails off never touches the certificate itself (issued, downloadable record unchanged apart from email fields)', async () => {
    await setPref(false)
    const id = await cert()
    const before = await doc(id)
    await send(id)
    const after = await doc(id)
    for (const k of ['status', 'certificateId', 'eventId', 'eventSlug', 'attendeeName', 'attendeeEmail', 'data', 'downloadCount', 'registrationId']) {
      expect(after[k], k).toEqual(before[k])
    }
  }, T)

  // ─── Phase 5E.1 · the organizer's list shows Skipped and why ──────────────────────────────────────

  const list = async () => {
    await db.doc(`users/${UID}/eventDrafts/${EVENT}`).set({ status: 'published' }, { merge: true })
    const { GET } = await import('@/app/api/organizer/events/[eventId]/certificates/records/route')
    const res = await GET(new NextRequest(`http://x/api/organizer/events/${EVENT}/certificates/records?limit=50`, { headers: { Authorization: 'Bearer t' } }), { params: Promise.resolve({ eventId: EVENT }) } as never)
    expect(res.status).toBe(200)
    return (await res.json() as { certificates: Array<Record<string, unknown>> }).certificates
  }

  it('5E.1 · a suppressed certificate reaches the list API as "skipped" with its reason; sent and failed are unchanged', async () => {
    await setPref(true)
    const sent = await cert(); await send(sent)
    const failed = await cert({ emailStatus: 'failed' })
    await setPref(false)
    const skipped = await cert(); await send(skipped)
    const rows = await list()
    const row = (id: string) => rows.find(r => r.certificateId === id)!
    expect(row(skipped).emailStatus).toBe('skipped')
    const { certificateEmailSkipReason } = await import('@/lib/certificates/types')
    expect(certificateEmailSkipReason(row(skipped) as never)).toBe(OFF_MESSAGE)
    expect(row(sent).emailStatus).toBe('sent')
    expect(row(failed).emailStatus).toBe('failed')
    expect(certificateEmailSkipReason(row(sent) as never)).toBeNull()
    // the panel's own states on the API rows (CERT-P4: lib/certificates/delivery is shared by list, filter and review)
    const { emailState, DELIVERY_STATE_LABEL } = await import('@/lib/certificates/delivery')
    expect([row(skipped), row(sent), row(failed)].map(r => DELIVERY_STATE_LABEL[emailState(r as never)])).toEqual(['Skipped', 'Sent', 'Failed'])
  }, T)

  it('5E.1 · a skipped certificate is not picked up by Retry failed / Send unsent; a manual Resend after re-enabling sends it and the list shows Sent', async () => {
    await setPref(false)
    const id = await cert(); await send(id)
    await setPref(true)
    await runBulk('failed'); await runBulk('unsent')
    expect(h.sends).toEqual([])
    expect((await list()).find(r => r.certificateId === id)?.emailStatus).toBe('skipped')
    expect((await organizerRoute(id, { resend: true })).status).toBe(200)       // the row's Resend action
    expect(h.sends).toHaveLength(1)
    expect((await list()).find(r => r.certificateId === id)?.emailStatus).toBe('sent')
  }, T)
})
