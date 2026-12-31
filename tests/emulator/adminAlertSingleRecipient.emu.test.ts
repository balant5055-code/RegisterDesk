// RD-NOTIFY-ADMIN-01 · one admin alert = ONE email, to admin@registerdesk.in only — on real Firestore (emulator).
//
// Root cause it guards: every Super Admin alert went to the support inbox AND each ADMIN_UIDS account; the support
// inbox forwards to an admin, so each alert arrived twice (different To: lines). And the critical operations alert
// re-sent the same email whenever an alert flickered (a late cron, a failed health query) or one alert resolved.
//
// The email engine is a recording stub: nothing is sent and no provider is contacted. The support inbox and two
// Super Admin accounts ARE configured (branding stub + ADMIN_UIDS → Auth-emulator users) to prove neither is emailed.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const T = 120_000
const P = `aar${process.pid}`
const ADMIN = 'admin@registerdesk.in'

type Res = { success: boolean; messageId?: string; error?: string; deliveryUnknown?: boolean }
const h = vi.hoisted(() => ({
  sent: [] as { type: string; to: string; subject?: string }[],
  answer: null as null | ((to: string) => Res | null),
  alerts: [] as { id: string; severity: string; message: string }[],
}))

vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), OPS_ALERT_WEBHOOK_URL: '' }))
vi.mock('@/lib/config/resolveBrandingConfig', async () => {
  const { BUSINESS_CONFIG_DEFAULTS } = await import('@/lib/config/businessConfig')
  // the support inbox IS configured — it must no longer receive admin alerts
  return { getBrandingConfig: async () => ({ ...BUSINESS_CONFIG_DEFAULTS.branding, platformName: 'RegisterDesk QA', supportEmail: 'support@rd.test' }) }
})
vi.mock('@/lib/operations/healthMetrics', async orig => ({
  ...(await orig<typeof import('@/lib/operations/healthMetrics')>()),
  getOperationsHealth: async () => ({ generatedAt: '2026-12-22T00:00:00Z' }),
  evaluateAlerts: () => [...h.alerts],
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (type: string, p: { to: string; subject?: string }) => {
        const forced = h.answer?.(p.to)
        if (forced) return forced
        h.sent.push({ type, to: p.to, subject: p.subject })
        return { success: true, messageId: `m-${h.sent.length}` }
      },
    },
  }
})

const HOUR = 60 * 60 * 1000
const crit = (...ids: string[]) => ids.map(id => ({ id, severity: 'critical', message: `${id} is down` }))

describe('RD-NOTIFY-ADMIN-01 · admin alerts: one email, one recipient', () => {
  let db: import('firebase-admin/firestore').Firestore
  let auth: import('firebase-admin/auth').Auth
  let outbox: typeof import('@/lib/notifications/outbox')
  let ops: typeof import('@/lib/operations/alertDelivery')
  let featureRequests: typeof import('@/lib/featureRequests/service')
  const STATE = 'operationsMetrics/_alertState'
  const ORG = `${P}-org`
  const adminUids = [`${P}-sa1`, `${P}-sa2`]
  const outboxIds = new Set<string>()
  const recipients = () => h.sent.map(s => s.to)

  const message = (id: string, extra: Record<string, unknown> = {}) => {
    outboxIds.add(id)
    return {
      id, audience: { kind: 'super_admins' }, adminKind: 'support_ticket', subject: `Alert ${id}`, heading: 'Alert', intro: 'Something happened.',
      facts: [{ label: 'When', value: 'now' }], path: '/admin', ctaLabel: 'Open', ...extra,
    } as never
  }

  beforeAll(async () => {
    if (!/^demo-/.test(process.env.GCLOUD_PROJECT ?? '') || !process.env.FIRESTORE_EMULATOR_HOST) throw new Error('emulator only')
    ;({ adminDb: db, adminAuth: auth } = await import('@/lib/firebase/admin') as never)
    outbox = await import('@/lib/notifications/outbox')
    ops = await import('@/lib/operations/alertDelivery')
    featureRequests = await import('@/lib/featureRequests/service')
    // Two real Super Admin accounts with their own login emails — they must NOT be emailed any more.
    for (const [i, uid] of adminUids.entries()) await auth.createUser({ uid, email: `super-admin-${i + 1}-${P}@rd.test` }).catch(() => undefined)
    vi.stubEnv('ADMIN_UIDS', adminUids.join(','))
  }, T)
  beforeEach(async () => {
    h.sent = []; h.answer = null; h.alerts = []
    await db.doc(STATE).delete().catch(() => null)
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    if (!db) return
    await db.doc(STATE).delete().catch(() => null)
    for (const id of outboxIds) {
      await db.doc(`${outbox.NOTIFICATION_OUTBOX}/${id}`).delete().catch(() => null)
      await db.doc(`adminNotifications/${id}`).delete().catch(() => null)
    }
    for (const x of (await db.collection('featureRequests').where('workspaceUid', '==', ORG).get()).docs) await db.recursiveDelete(x.ref)
    for (const x of (await db.collection('featureRequestQuota').where('workspaceUid', '==', ORG).get()).docs) await x.ref.delete()
    for (const uid of adminUids) await auth.deleteUser(uid).catch(() => undefined)
  }, T)

  // ── the outbox: every Super Admin alert kind ────────────────────────────────
  describe('Super Admin outbox alerts', () => {
    const newRequest = (title: string) => featureRequests.createFeatureRequest({
      workspaceUid: ORG, callerUid: ORG,
      input: { title, problem: 'The problem.', proposal: 'The proposal.', eventId: null, eventType: 'all', organizerPriority: 'medium' },
    })

    it('one action → ONE email, to admin@registerdesk.in only (not the support inbox, not each Super Admin)', async () => {
      const { id } = await newRequest(`${P} one`)
      outboxIds.add(`feature-request_${id}`)
      expect(await outbox.deliverOutboxMessage(`feature-request_${id}`)).toBe('sent')
      expect(recipients()).toEqual([ADMIN])
      const doc = (await db.doc(`${outbox.NOTIFICATION_OUTBOX}/feature-request_${id}`).get()).data()!
      expect(Object.keys(doc.delivered ?? {})).toHaveLength(1)
    }, T)

    it('concurrent deliveries of one message (after() + cron, overlapping runs) send ONE email', async () => {
      const { id } = await newRequest(`${P} race`)
      outboxIds.add(`feature-request_${id}`)
      const runs = await Promise.all(Array.from({ length: 6 }, () => outbox.deliverOutboxMessage(`feature-request_${id}`)))
      expect(recipients()).toEqual([ADMIN])
      expect(runs.filter(r => r === 'sent')).toHaveLength(1)
      // and a later drain (the ops-alerts cron) sends nothing more for THIS message. drainOutbox is global, so
      // in a shared emulator project it may also deliver other suites' leftovers — count only this request's.
      await outbox.drainOutbox(50)
      expect(h.sent.filter(s => s.subject === `New feature request: ${P} race`).map(s => s.to)).toEqual([ADMIN])
    }, T)

    it('a re-run of the same occurrence (a retried request or trigger) enqueues once and emails once', async () => {
      const id = `${P}-replay`
      expect(await outbox.enqueueOutboxMessage(message(id))).toBe('queued')
      expect(await outbox.enqueueOutboxMessage(message(id))).toBe('duplicate')
      await outbox.deliverOutboxMessage(id)
      await outbox.deliverOutboxMessage(id)
      expect(recipients()).toEqual([ADMIN])
    }, T)

    it('separate notifications still send separately — even with identical wording', async () => {
      const a = await newRequest(`${P} same title`)
      const b = await newRequest(`${P} same title`)
      for (const r of [a, b]) { outboxIds.add(`feature-request_${r.id}`); await outbox.deliverOutboxMessage(`feature-request_${r.id}`) }
      expect(recipients()).toEqual([ADMIN, ADMIN])
      expect(h.sent[0].subject).toBe(h.sent[1].subject)
    }, T)

    it('the private (source-keyed) recipient mode also has exactly one recipient, keyed "admin"', async () => {
      const id = `${P}-source`
      await outbox.enqueueOutboxMessage(message(id, { recipientKeying: 'source', feedMirror: false }))
      expect(await outbox.deliverOutboxMessage(id)).toBe('sent')
      expect(recipients()).toEqual([ADMIN])
      const doc = (await db.doc(`${outbox.NOTIFICATION_OUTBOX}/${id}`).get()).data()!
      expect(doc.delivered).toEqual({ admin: true })
    }, T)

    it('a definite failure is retried and then sent ONCE; an uncertain result is never re-sent', async () => {
      const failing = `${P}-fail`
      await outbox.enqueueOutboxMessage(message(failing))
      h.answer = () => ({ success: false, error: 'rejected' })
      expect(await outbox.deliverOutboxMessage(failing)).toBe('retry')
      expect(recipients()).toEqual([])
      h.answer = null
      expect(await outbox.deliverOutboxMessage(failing)).toBe('sent')
      expect(await outbox.deliverOutboxMessage(failing)).toBe('done')
      expect(recipients()).toEqual([ADMIN])

      const unsure = `${P}-unsure`
      await outbox.enqueueOutboxMessage(message(unsure))
      h.answer = () => ({ success: false, error: 'timeout', deliveryUnknown: true })
      expect(await outbox.deliverOutboxMessage(unsure)).toBe('unconfirmed')
      h.answer = null
      expect(await outbox.deliverOutboxMessage(unsure)).toBe('done')
      expect(recipients()).toEqual([ADMIN])                        // still only the one from the first message
    }, T)
  })

  // ── the critical operations alert ───────────────────────────────────────────
  describe('critical operations alert', () => {
    const t0 = Date.UTC(2026, 11, 22, 6, 0, 0)
    const run = (t: number) => ops.deliverCriticalAlerts(t)

    it('goes to admin@registerdesk.in only, once, however many runs overlap', async () => {
      h.alerts = crit('failed_refunds')
      const runs = await Promise.all(Array.from({ length: 5 }, () => run(t0)))
      expect(recipients()).toEqual([ADMIN])
      expect(runs.filter(r => r.reason === 'sent')).toHaveLength(1)
    }, T)

    it('an alert that flickers (gone for a run, then back) is NOT emailed again', async () => {
      h.alerts = crit('cron_stale_critical')
      await run(t0)
      h.alerts = []                                                 // a late cron recovered for one tick…
      expect((await run(t0 + 10 * 60_000)).reason).toBe('no_critical')
      h.alerts = crit('cron_stale_critical')                         // …and is late again
      expect((await run(t0 + 20 * 60_000)).reason).toBe('deduped')
      expect(recipients()).toEqual([ADMIN])
    }, T)

    it('one alert resolving does NOT re-send the rest; a NEW alert does send', async () => {
      h.alerts = crit('failed_refunds', 'wallet_mismatch')
      await run(t0)
      h.alerts = crit('wallet_mismatch')                             // one resolved (or its query failed)
      expect((await run(t0 + 10 * 60_000)).reason).toBe('deduped')
      h.alerts = crit('wallet_mismatch', 'licence_refund_failures')  // a genuinely new problem
      expect((await run(t0 + 20 * 60_000)).reason).toBe('sent')
      expect(recipients()).toEqual([ADMIN, ADMIN])
    }, T)

    it('a real resolution (clear for an hour) and a later recurrence DOES alert again; the 6-hour reminder still runs', async () => {
      h.alerts = crit('failed_refunds')
      await run(t0)
      h.alerts = []
      await run(t0 + 10 * 60_000)
      await run(t0 + 10 * 60_000 + ops.ALERT_CLEAR_GRACE_MS)         // clear for the whole grace window
      h.alerts = crit('failed_refunds')
      expect((await run(t0 + 2 * HOUR)).reason).toBe('sent')
      expect((await run(t0 + 2 * HOUR + 10 * 60_000)).reason).toBe('deduped')
      expect((await run(t0 + 8 * HOUR)).reason).toBe('sent')         // reminder: 6 h after the last send
      expect(recipients()).toEqual([ADMIN, ADMIN, ADMIN])
    }, T)

    it('a failed send is retried on the next run, and sent once', async () => {
      h.alerts = crit('failed_refunds')
      h.answer = () => ({ success: false, error: 'rejected' })
      expect((await run(t0)).delivered).toBe(false)
      h.answer = null
      expect((await run(t0 + 10 * 60_000)).reason).toBe('sent')
      expect((await run(t0 + 20 * 60_000)).reason).toBe('deduped')
      expect(recipients()).toEqual([ADMIN])
    }, T)

    // RD-NOTIFY-ADMIN-02 — the critical alert also appears on the Super Admin bell, ONCE per incident; the email attempt
    // is tracked with its SES MessageId as "accepted" (never "delivered" until SES says so).
    it('bell: one item per incident (not per run, retry or reminder); a new incident after a real clear is a new item; the attempt keeps its MessageId', async () => {
      const pe = await import('@/lib/notifications/platformEmailDelivery')
      const tag = `${P}-bell-${Date.now()}`
      const items = async () => (await db.collection('adminNotifications').where('kind', '==', 'ops_critical_alert').get()).docs
        .filter(d => String(d.data().body).includes(tag))
      const tracked: string[] = []
      try {
        h.alerts = crit(tag)
        await Promise.all(Array.from({ length: 3 }, () => run(t0)))
        expect((await run(t0 + 10 * 60_000)).reason).toBe('deduped')
        expect((await run(t0 + 7 * HOUR)).reason).toBe('sent')       // the 6-hour reminder still emails…
        const first = await items()
        expect(first).toHaveLength(1)                                  // …but the bell holds ONE item for the incident
        expect(first[0].data()).toMatchObject({ title: 'Critical operations alert (1)', href: '/admin/platform-monitor', readBy: {} })

        const state = (await db.doc(STATE).get()).data() as { lastEmailClaimId?: string; lastEmailMessageId?: string }
        expect(state.lastEmailMessageId).toMatch(/^m-\d+$/)
        const recId = pe.platformDeliveryId('ops_alert', state.lastEmailClaimId!, 'admin')
        tracked.push(recId)
        expect((await db.doc(`${pe.PLATFORM_EMAIL_DELIVERIES}/${recId}`).get()).data()).toMatchObject({
          source: 'ops_alert', kind: 'ops_critical_alert', status: 'accepted', providerMessageId: state.lastEmailMessageId, recipientDomain: 'registerdesk.in', attempts: 1,
        })

        h.alerts = []
        await run(t0 + 7 * HOUR + 10 * 60_000)
        await run(t0 + 7 * HOUR + 10 * 60_000 + ops.ALERT_CLEAR_GRACE_MS)   // genuinely resolved
        h.alerts = crit(tag)
        expect((await run(t0 + 10 * HOUR)).reason).toBe('sent')
        expect(await items()).toHaveLength(2)                           // a recurrence is a new incident
        tracked.push(pe.platformDeliveryId('ops_alert', ((await db.doc(STATE).get()).data() as { lastEmailClaimId: string }).lastEmailClaimId, 'admin'))
        expect(recipients().every(r => r === ADMIN)).toBe(true)
      } finally {
        for (const d of await items()) await d.ref.delete().catch(() => null)
        for (const id of tracked) await db.doc(`${pe.PLATFORM_EMAIL_DELIVERIES}/${id}`).delete().catch(() => null)
      }
    }, T)

    it('planAlertClear: forgets the set only after the grace window', () => {
      expect(ops.planAlertClear(undefined, t0)).toBeNull()
      expect(ops.planAlertClear({ signature: 'a' }, t0)).toEqual({ emptySince: t0 })
      expect(ops.planAlertClear({ signature: 'a', emptySince: t0 }, t0 + ops.ALERT_CLEAR_GRACE_MS - 1)).toBeNull()
      expect(ops.planAlertClear({ signature: 'a', emptySince: t0 }, t0 + ops.ALERT_CLEAR_GRACE_MS)).toEqual({ signature: '', emptySince: null })
    })
  })
})
