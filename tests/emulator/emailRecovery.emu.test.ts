// EMAIL-DELIV-1 — Super Admin email recovery (lib/email-recovery/server) over REAL Firestore (emulator): the real outbox
// re-arm / lease / delivered marker, the real claim transaction, the real registration eligibility. Stubbed: the email
// ENGINE (every "send" recorded, nothing leaves), the WhatsApp sender, and the SES suppression LOOKUP (injected — no AWS
// call is made). No production service is touched.
//
//   • event search lists only events with failed EMAIL logs; no event ⇒ nothing listed or retried; the listing of ONE event
//     diagnoses every failed email, masks recipients, and says which can be retried and why not;
//   • a dry run checks everything and sends nothing (and records nothing);
//   • a temporary failure is resent ONCE: the log → sent with the admin's retry entry, one audit row; repeating the request
//     or running two at once never sends a second copy;
//   • retry after a temporary failure that fails AGAIN: the log returns to failed and can be retried later, once;
//   • never resent: an address on the RegisterDesk suppression list, on the SES account list, or whose SES status cannot be
//     verified; a hard bounce, a complaint, an ambiguous result; a confirmation the outbox already delivered; a cancelled
//     registration;
//   • bulk: ONE event only (another event's log is refused), de-duplicated, capped, each item decided on its own, with
//     succeeded / failed / skipped counted separately; the recovery retry limit holds; a reveal is audited.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `erc${process.pid}`

type SendResult = { success: boolean; error?: string; deliveryUnknown?: boolean; messageId?: string }
const h = vi.hoisted(() => ({
  sends: [] as Array<{ type: string; to: string; registrationId?: string }>,
  next: [] as SendResult[],
  delayMs: 0,
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (type: string, p: Record<string, unknown>) => {
        if (h.delayMs) await new Promise(r => setTimeout(r, h.delayMs))
        h.sends.push({ type, to: String(p.to), registrationId: p.registrationId as string | undefined })
        return h.next.shift() ?? { success: true, messageId: `ses-${h.sends.length}` }
      },
    },
  }
})
vi.mock('@/lib/registrations/sendWhatsAppConfirmation', () => ({ sendWhatsAppConfirmation: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))

describeEmu('EMAIL-DELIV-1 · Super Admin email recovery', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let rec: typeof import('@/lib/email-recovery/server')
  const OWNER = `${P}-owner`
  const ADMIN = `${P}-admin`
  const EVENT_SLUG = `${P}-ev`
  const SLUG = EVENT_SLUG
  /** One event per state (EMAIL-DELIV-1 event gate). Dates relative to the real clock, in India time. */
  async function seedEvent(tag: string, o: { lifecycleStatus?: string; schedule: Record<string, string>; cancelledAt?: boolean }) {
    const slug = `${P}-ev-${tag}`
    await db.doc(`events/${slug}`).set({
      uid: OWNER, slug, status: 'published', lifecycleStatus: o.lifecycleStatus ?? 'published',
      pricing: { passes: [{ id: 'p1', name: 'General', price: 0, unlimited: true }] },
      eventDetails: { info: { name: `Recovery ${tag}` }, schedule: { timezone: 'Asia/Kolkata', ...o.schedule } },
      ...(o.cancelledAt ? { cancelledAt: Timestamp.now() } : {}),
    })
    cleanup.push(`events/${slug}`)
    return slug
  }
  const istDay = (offsetDays: number) => new Date(Date.now() + 5.5 * 3600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10)
  const REASON = 'Temporary SES throttling on 22 Dec — attendee never got the ticket'
  let n = 0
  const cleanup: string[] = []
  type Ses = Awaited<ReturnType<NonNullable<import('@/lib/email-recovery/server').ResendDeps['sesLookup']>>>
  let sesAnswer: Ses = { state: 'not_suppressed' }
  const lookups: string[] = []
  const deps = { sesLookup: async (email: string) => { lookups.push(email); return sesAnswer } }

  async function seed(o: { error?: string; templateKey?: string; regStatus?: string; deliveryUnknown?: boolean; providerEvent?: Record<string, string>; logStatus?: string; slug?: string } = {}) {
    const i = ++n
    const SLUG = o.slug ?? EVENT_SLUG
    const regId = `${P}-reg-${i}`
    const email = `${P}.attendee${i}@example.test`
    await db.doc(`registrations/${regId}`).set({
      eventSlug: SLUG, organizerUid: OWNER, eventName: 'Recovery Event', passId: 'p1', passName: 'General', status: o.regStatus ?? 'confirmed',
      paymentStatus: 'not_required', amount: 0, ticketCode: `RD-${P.toUpperCase().replace(/[^A-Z0-9]/g, '')}${i}`,
      attendee: { name: `Synthetic ${i}`, email }, createdAt: Timestamp.now(),
    })
    const logRef = db.collection('emailLogs').doc(`${P}-log-${i}`)
    await logRef.set({
      organizerUid: OWNER, eventId: SLUG, eventSlug: SLUG, eventName: 'Recovery Event', templateKey: o.templateKey ?? 'registration_submitted',
      recipientEmail: email, recipientName: `Synthetic ${i}`, subject: 'x', status: o.logStatus ?? 'failed', provider: 'ses', registrationId: regId,
      error: o.error ?? 'SES rate limit exceeded', ...(o.deliveryUnknown ? { deliveryUnknown: true } : {}),
      ...(o.providerEvent ? { providerEvent: o.providerEvent, lastProviderEvent: o.providerEvent.kind } : {}),
      createdAt: Timestamp.fromMillis(Date.now() - i * 1000), updatedAt: Timestamp.now(),
    })
    cleanup.push(`registrations/${regId}`, `emailLogs/${logRef.id}`, `notificationOutbox/reg_confirm_${regId}`, `emailSuppressionList/__platform___${email}`)
    return { regId, email, logId: logRef.id, logRef }
  }
  const logOf = async (id: string) => (await db.doc(`emailLogs/${id}`).get()).data() as Record<string, unknown>
  const audits = async (logId: string) => (await db.collection('emailRecoveryAudit').where('logId', '==', logId).get()).docs.map(d => d.data())
  const sendsTo = (email: string) => h.sends.filter(s => s.to === email).length

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    rec = await import('@/lib/email-recovery/server')
    await db.doc(`events/${SLUG}`).set({
      uid: OWNER, slug: SLUG, status: 'published', lifecycleStatus: 'published',
      pricing: { passes: [{ id: 'p1', name: 'General', price: 0, unlimited: true }] },
      eventDetails: { info: { name: 'Recovery Event' }, schedule: { startDate: '2099-12-31', startTime: '09:00', timezone: 'Asia/Kolkata' } },
    })
    cleanup.push(`events/${SLUG}`)
  }, T)
  beforeEach(() => { h.sends.length = 0; h.next.length = 0; h.delayMs = 0; sesAnswer = { state: 'not_suppressed' }; lookups.length = 0 })
  afterAll(async () => {
    for (const p of cleanup) await db.doc(p).delete().catch(() => null)
    const a = await db.collection('emailRecoveryAudit').where('by', '==', ADMIN).get()
    for (const d of a.docs) await d.ref.delete()
  }, T)

  const resend = (ids: string[], dryRun: boolean, slug = SLUG, reason = REASON) => rec.resendFailedEmails(slug, ids, ADMIN, dryRun ? '' : reason, { dryRun }, deps)

  it('event search: only events with failed EMAIL logs, with their count and name; WhatsApp failures excluded', async () => {
    const ev = await seedEvent('search', { schedule: { startDate: istDay(5) } })
    await seed({ slug: ev }); await seed({ slug: ev })
    const wa = db.collection('emailLogs').doc(`${P}-wa-1`)
    await wa.set({ organizerUid: OWNER, eventSlug: ev, channel: 'whatsapp', status: 'failed', error: 'x', createdAt: Timestamp.now() })
    cleanup.push(`emailLogs/${wa.id}`)
    const { events } = await rec.listEventsWithFailures(`${P}-ev-search`)
    expect(events).toEqual([expect.objectContaining({ eventSlug: ev, eventName: 'Recovery search', failedEmails: 2 })])
    expect((await rec.listEventsWithFailures('Recovery search')).events.map(e => e.eventSlug)).toContain(ev)
  }, T)

  it('no event selected ⇒ nothing listed, nothing retried', async () => {
    await expect(rec.listEventFailedEmails('')).rejects.toThrow('invalid_event')
    const s = await seed()
    await expect(rec.resendFailedEmails('', [s.logId], ADMIN, REASON, { dryRun: false }, deps)).rejects.toThrow('invalid_event')
    expect(h.sends).toHaveLength(0)
    expect((await logOf(s.logId)).status).toBe('failed')
  }, T)

  it('event-wise listing: ONLY the selected event\'s failed emails, diagnosed, masked, with eligibility and why not', async () => {
    const mine = await seedEvent('list', { schedule: { startDate: istDay(5) } })
    const other = await seedEvent('list-other', { schedule: { startDate: istDay(5) } })
    const temp = await seed({ slug: mine })
    const bounced = await seed({ slug: mine, error: 'bounce', providerEvent: { kind: 'bounce', bounceType: 'Permanent', bounceSubType: 'OnAccountSuppressionList', diagnostic: `on the suppression list: ${P}@example.test` } })
    const legacy = await seed({ slug: mine, error: 'bounce' })
    const unsupported = await seed({ slug: mine, templateKey: 'spot_available' })
    const sent = await seed({ slug: mine, logStatus: 'sent' })
    const foreign = await seed({ slug: other })
    const { event, rows, summary, webhook } = await rec.listEventFailedEmails(mine)
    expect(event).toMatchObject({ eventSlug: mine, eventName: 'Recovery list', exists: true, closedReason: null })
    expect(rows.map(r => r.logId).sort()).toEqual([temp.logId, bounced.logId, legacy.logId, unsupported.logId].sort())
    expect(rows.map(r => r.logId)).not.toContain(foreign.logId)
    expect(rows.map(r => r.logId)).not.toContain(sent.logId)
    const row = (id: string) => rows.find(r => r.logId === id)!
    expect(row(temp.logId)).toMatchObject({ eligible: true, blockedReason: null, provider: 'Amazon SES', attendeeName: expect.stringMatching(/^Synthetic/), diagnosis: { category: 'rate_limit', retryable: true } })
    expect(row(temp.logId).recipient).toMatch(/^er•••@example\.test$/)
    expect(row(bounced.logId)).toMatchObject({ eligible: false, diagnosis: { category: 'ses_suppression', errorCode: 'OnAccountSuppressionList', diagnosticAvailable: true } })
    expect(row(bounced.logId).blockedReason).toMatch(/SES suppression/i)
    // a historical generic "bounce" is NOT shown as a confirmed hard bounce, and is blocked
    expect(row(legacy.logId)).toMatchObject({ eligible: false, diagnosis: { category: 'bounce_unknown', categoryLabel: 'Bounce – type unknown', explanation: 'Provider diagnostic not received', permanent: null, diagnosticAvailable: false, diagnostic: 'Failure reason unavailable – provider diagnostic not received' } })
    expect(row(legacy.logId).blockedReason).toMatch(/^Bounce – type unknown: not retried — the provider diagnostic was not received/)
    expect(row(unsupported.logId).blockedReason).toMatch(/not supported/)
    expect(JSON.stringify(rows)).not.toMatch(/[A-Za-z0-9._-]+@example\.test/)    // never a full address
    expect(summary).toMatchObject({ total: 4, eligible: 1, uniqueRecipients: 4, byCategory: { rate_limit: 2, ses_suppression: 1, bounce_unknown: 1 } })
    expect(typeof webhook.configured).toBe('boolean')
  }, T)

  it('listing of a closed event: every row blocked with the event reason', async () => {
    const ended = await seedEvent('list-ended', { schedule: { startDate: istDay(-3), endDate: istDay(-2) } })
    await seed({ slug: ended })
    const { event, rows } = await rec.listEventFailedEmails(ended)
    expect(event.closedReason).toMatch(/ended/)
    expect(rows[0]).toMatchObject({ eligible: false, blockedReason: event.closedReason })
  }, T)

  it('a DRY RUN checks everything (including SES) and sends nothing, records nothing', async () => {
    const s = await seed()
    const [r] = await resend([s.logId], true)
    expect(r).toMatchObject({ outcome: 'eligible', ses: 'not_suppressed' })
    expect(lookups).toEqual([s.email])
    expect(h.sends).toHaveLength(0)
    expect((await logOf(s.logId)).status).toBe('failed')
    expect(await audits(s.logId)).toHaveLength(0)
  }, T)

  it('individual retry: sent ONCE; the same request again — or two at once — never sends a second copy', async () => {
    const s = await seed()
    const [r] = await resend([s.logId], false)
    expect(r.outcome).toBe('sent')
    expect(sendsTo(s.email)).toBe(1)
    const l = await logOf(s.logId)
    expect(l.status).toBe('sent')
    expect((l.retries as Array<Record<string, unknown>>).at(-1)).toMatchObject({ by: ADMIN, via: 'outbox', outcome: 'admin_recovery:sent' })
    const a = await audits(s.logId)
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ action: 'resend', by: ADMIN, outcome: 'sent', reason: REASON, category: 'rate_limit', sesSuppression: 'not_suppressed', selectedEvent: SLUG })
    expect(JSON.stringify(a[0])).not.toContain(s.email)                         // the address only as a hash

    const [again] = await resend([s.logId], false)
    expect(again.outcome).toBe('not_failed')
    expect(sendsTo(s.email)).toBe(1)

    const c = await seed()
    h.delayMs = 300
    const [x, y] = await Promise.all([resend([c.logId], false), resend([c.logId], false)])
    expect([x[0].outcome, y[0].outcome].filter(o => o === 'sent')).toHaveLength(1)
    expect(sendsTo(c.email)).toBe(1)
  }, T)

  it('retry that fails AGAIN: back to failed, later sent once; the recovery retry limit then holds', async () => {
    const s = await seed()
    h.next.push({ success: false, error: 'SES rate limit exceeded' })
    const [r] = await resend([s.logId], false)
    expect(r.outcome).toBe('failed')
    expect(rec.summarizeResults([r])).toEqual({ succeeded: 0, failed: 1, skipped: 0, eligible: 0 })
    expect((await logOf(s.logId)).status).toBe('failed')
    await db.doc(`notificationOutbox/reg_confirm_${s.regId}`).update({ nextAttemptAt: Timestamp.now(), leaseUntil: Timestamp.fromMillis(0) })
    const [r2] = await resend([s.logId], false)
    expect(r2.outcome).toBe('sent')
    expect(sendsTo(s.email)).toBe(2)                                             // one failed attempt + one delivered
    expect(await audits(s.logId)).toHaveLength(2)

    const capped = await seed()
    await capped.logRef.update({ retries: Array.from({ length: rec.MAX_RECOVERY_ATTEMPTS }, () => ({ by: ADMIN, outcome: 'admin_recovery:failed' })) })
    expect((await resend([capped.logId], false))[0].outcome).toBe('retry_limit')
    expect(sendsTo(capped.email)).toBe(0)
  }, T)

  it('suppressed anywhere ⇒ never resent: RegisterDesk list, SES account list, or SES lookup failure', async () => {
    const { suppressEmailPlatformWide } = await import('@/lib/firebase/firestore/emailSuppressionList')
    const ours = await seed()
    await suppressEmailPlatformWide(ours.email, 'bounce', { bounceType: 'Permanent' })
    expect((await resend([ours.logId], false))[0].outcome).toBe('platform_suppressed')

    const sesListed = await seed()
    sesAnswer = { state: 'suppressed', reason: 'BOUNCE', lastUpdated: '2026-12-01T00:00:00.000Z' }
    const [r] = await resend([sesListed.logId], false)
    expect(r.outcome).toBe('ses_suppressed')
    expect(r.message).toContain('BOUNCE')

    const unverifiable = await seed()
    sesAnswer = { state: 'unknown', error: 'SES refused the lookup' }
    expect((await resend([unverifiable.logId], true))[0].outcome).toBe('ses_unverified')     // dry run too
    expect((await resend([unverifiable.logId], false))[0].outcome).toBe('ses_unverified')

    expect(h.sends).toHaveLength(0)
    for (const s of [ours, sesListed, unverifiable]) {
      expect((await logOf(s.logId)).status).toBe('failed')                       // nothing claimed, nothing changed
      expect((await audits(s.logId))[0]).toMatchObject({ by: ADMIN })           // but the refused attempt is recorded
    }
    const still = await db.doc(`emailSuppressionList/__platform___${ours.email}`).get()
    expect(still.exists).toBe(true)                                              // the suppression is never lifted
  }, T)

  it('hard bounce, invalid address, complaint, provider rejection, unknown and "may have been delivered" are never resent; nor a cancelled registration', async () => {
    const hard = await seed({ error: 'bounce', providerEvent: { kind: 'bounce', bounceType: 'Permanent', bounceSubType: 'General' } })
    const invalid = await seed({ error: 'name=BadRequestException · message=Domain contains dot-dot' })
    const complaint = await seed({ error: 'complaint' })
    const rejected = await seed({ error: 'Email rejected by SES' })
    const unknown = await seed({ error: '' })
    const ambiguous = await seed({ error: 'Email delivery failed (InternalFailure)', deliveryUnknown: true })
    const cancelled = await seed({ regStatus: 'cancelled' })
    const generic = await seed({ error: 'bounce' })                            // historical: no type, sub-type or diagnostic
    const out = await resend([generic, hard, invalid, complaint, rejected, unknown, ambiguous, cancelled].map(s => s.logId), false)
    expect(out.map(r => r.outcome)).toEqual(['not_retryable', 'not_retryable', 'not_retryable', 'not_retryable', 'not_retryable', 'not_retryable', 'not_retryable', 'ineligible'])
    expect(out[0].message).toBe('Bounce – type unknown: Provider diagnostic not received')
    expect(out[1].message).toMatch(/^Hard bounce/)
    expect(out[2].message).toMatch(/malformed/)
    expect((await logOf(generic.logId)).status).toBe('failed')
    expect(h.sends).toHaveLength(0)
    expect(lookups).toEqual([cancelled.email])                                   // the diagnosis refuses before any SES call
  }, T)

  it('a confirmation the outbox ALREADY delivered is not sent again (the original row is settled)', async () => {
    const s = await seed()
    await db.doc(`notificationOutbox/reg_confirm_${s.regId}`).set({
      kind: 'attendee', notification: 'registration_confirmation', registrationId: s.regId, status: 'sent', delivered: { attendee: true },
      attempts: 1, createdAt: Timestamp.now(),
    })
    const [r] = await resend([s.logId], false)
    expect(r.outcome).toBe('already_delivered')
    expect(h.sends).toHaveLength(0)
    expect((await logOf(s.logId)).status).toBe('skipped')
  }, T)

  it('event gate: upcoming and ongoing are resent; ended, completed, cancelled and archived never are — dry run included', async () => {
    const slugs = {
      upcoming:  await seedEvent('g-upcoming',  { schedule: { startDate: istDay(5), endDate: istDay(5) } }),
      ongoing:   await seedEvent('g-ongoing',   { schedule: { startDate: istDay(-1), endDate: istDay(1) } }),
      ended:     await seedEvent('g-ended',     { schedule: { startDate: istDay(-3), endDate: istDay(-2) } }),
      completed: await seedEvent('g-completed', { lifecycleStatus: 'completed', schedule: { startDate: istDay(5), endDate: istDay(5) } }),
      cancelled: await seedEvent('g-cancelled', { lifecycleStatus: 'cancelled', schedule: { startDate: istDay(5), endDate: istDay(5) } }),
      archived:  await seedEvent('g-archived',  { lifecycleStatus: 'archived', schedule: { startDate: istDay(5), endDate: istDay(5) } }),
    }
    for (const [k, slug] of Object.entries(slugs)) {
      const s = await seed({ slug })
      const live = k === 'upcoming' || k === 'ongoing'
      lookups.length = 0
      const [dry] = await resend([s.logId], true, slug)
      expect(dry.outcome, k).toBe(live ? 'eligible' : 'event_closed')
      expect(lookups, k).toEqual(live ? [s.email] : [])                          // closed: refused before any SES lookup
      const [real] = await resend([s.logId], false, slug)
      expect(real.outcome, k).toBe(live ? 'sent' : 'event_closed')
      if (!live) {
        expect(real.message, k).toMatch(new RegExp(k))
        expect((await logOf(s.logId)).status, k).toBe('failed')
        expect((await audits(s.logId))[0], k).toMatchObject({ outcome: 'event_closed', by: ADMIN })
      }
      expect(sendsTo(s.email), k).toBe(live ? 1 : 0)
    }
  }, T)

  it('event gate does not replace SES verification: an upcoming event whose SES status cannot be read is still refused', async () => {
    const upcoming = await seedEvent('upcoming-ses', { schedule: { startDate: istDay(5) } })
    const s = await seed({ slug: upcoming })
    sesAnswer = { state: 'unknown', error: 'SES refused the lookup' }
    expect((await resend([s.logId], false, upcoming))[0].outcome).toBe('ses_unverified')
    expect(h.sends).toHaveLength(0)
  }, T)

  it('bulk is restricted to ONE event: a log of another event is refused, even if its id is sent', async () => {
    const other = await seedEvent('bulk-other', { schedule: { startDate: istDay(5) } })
    const mine = await seed(), foreign = await seed({ slug: other })
    const out = await resend([mine.logId, foreign.logId], false)
    expect(out.map(r => [r.logId, r.outcome])).toEqual([[mine.logId, 'sent'], [foreign.logId, 'wrong_event']])
    expect(sendsTo(foreign.email)).toBe(0)
    expect((await logOf(foreign.logId)).status).toBe('failed')
  }, T)

  it('bulk with mixed eligible and ineligible records: each decided on its own; succeeded / failed / skipped counted separately', async () => {
    const a = await seed(), b = await seed(), willFail = await seed()
    const hard = await seed({ error: 'bounce' })
    const sesListed = await seed()
    const ids = [a.logId, a.logId, b.logId, willFail.logId, hard.logId, sesListed.logId, 'no-such-log']
    const dry = await rec.resendFailedEmails(SLUG, ids, ADMIN, '', { dryRun: true }, {
      sesLookup: async e => (e === sesListed.email ? { state: 'suppressed', reason: 'COMPLAINT', lastUpdated: null } : { state: 'not_suppressed' }),
    })
    expect(rec.summarizeResults(dry)).toEqual({ succeeded: 0, failed: 0, skipped: 3, eligible: 3 })
    h.next.push({ success: true, messageId: 'm-a' }, { success: true, messageId: 'm-b' }, { success: false, error: 'SES rate limit exceeded' })
    const out = await rec.resendFailedEmails(SLUG, ids, ADMIN, REASON, { dryRun: false }, {
      sesLookup: async e => (e === sesListed.email ? { state: 'suppressed', reason: 'COMPLAINT', lastUpdated: null } : { state: 'not_suppressed' }),
    })
    expect(out.map(r => [r.logId, r.outcome])).toEqual([
      [a.logId, 'sent'], [b.logId, 'sent'], [willFail.logId, 'failed'], [hard.logId, 'not_retryable'], [sesListed.logId, 'ses_suppressed'], ['no-such-log', 'not_found'],
    ])
    expect(rec.summarizeResults(out)).toEqual({ succeeded: 2, failed: 1, skipped: 3, eligible: 0 })
    expect(sendsTo(a.email)).toBe(1)
    const many = Array.from({ length: rec.BULK_MAX + 10 }, (_, i) => `${P}-missing-${i}`)
    expect(await resend(many, true)).toHaveLength(rec.BULK_MAX)
  }, T)

  it('reveal: the full address of one log of the selected event, audited; never another event\'s', async () => {
    const other = await seedEvent('reveal-other', { schedule: { startDate: istDay(5) } })
    const s = await seed(), foreign = await seed({ slug: other })
    expect(await rec.revealRecipient(SLUG, s.logId, ADMIN, 'Verify before SES review')).toEqual({ ok: true, email: s.email })
    expect(await rec.revealRecipient(SLUG, foreign.logId, ADMIN, 'Verify before SES review')).toMatchObject({ ok: false, status: 404 })
    const a = await audits(s.logId)
    expect(a).toEqual([expect.objectContaining({ action: 'reveal', by: ADMIN, reason: 'Verify before SES review', selectedEvent: SLUG })])
    expect(JSON.stringify(a)).not.toContain(s.email)
    expect(await audits(foreign.logId)).toHaveLength(0)
  }, T)
})
