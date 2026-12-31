// RD-NOTIFY-ADMIN-02 · platform (Super Admin) email delivery tracking (unit, in-memory Firestore stand-in).
//
// The SES MessageId is kept; "accepted" is never "delivered"; SES events move a record forward and never back; the
// diagnosis is taken only from what the record holds; no full recipient address is stored.

import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ docs: new Map<string, Record<string, unknown>>() }))
vi.mock('@/lib/firebase/admin', () => {
  const ref = (path: string) => ({ path, id: path.split('/').pop()! })
  const snap = (path: string) => ({ exists: h.docs.has(path), data: () => h.docs.get(path), ref: ref(path), id: path.split('/').pop()! })
  const merge = (path: string, data: Record<string, unknown>) => h.docs.set(path, { ...(h.docs.get(path) ?? {}), ...data })
  const collection = (name: string) => ({
    doc: (id: string) => ref(`${name}/${id}`),
    where: (field: string, _op: string, value: unknown) => ({
      limit: () => ({
        get: async () => {
          const docs = [...h.docs.entries()].filter(([p, d]) => p.startsWith(`${name}/`) && d[field] === value).map(([p]) => snap(p))
          return { empty: docs.length === 0, docs }
        },
      }),
    }),
  })
  return {
    adminDb: {
      collection,
      runTransaction: async <T>(fn: (t: unknown) => Promise<T>) => fn({
        get: async (r: { path: string }) => snap(r.path),
        set: (r: { path: string }, data: Record<string, unknown>) => merge(r.path, data),
      }),
    },
  }
})

const m = await import('@/lib/notifications/platformEmailDelivery')
const ADMIN = { source: 'outbox' as const, sourceId: 'support-ticket_42', recipientKey: 'admin', recipientEmail: 'admin@registerdesk.in', kind: 'support_ticket', subject: 'Support ticket 42: login' }
const only = () => { const v = [...h.docs.values()]; expect(v).toHaveLength(1); return v[0] }

beforeEach(() => h.docs.clear())

describe('recording an attempt', () => {
  it('provider acceptance is "accepted" (NOT delivered) and keeps the SES MessageId', async () => {
    expect(await m.recordPlatformEmailAttempt(ADMIN, { success: true, messageId: 'ses-1' })).toBe('accepted')
    const d = only()
    expect(d).toMatchObject({ status: 'accepted', providerMessageId: 'ses-1', attempts: 1, recipientKey: 'admin', recipientDomain: 'registerdesk.in', kind: 'support_ticket' })
    expect(d.deliveredAt).toBeUndefined()
    expect(JSON.stringify(d)).not.toContain('admin@registerdesk.in')   // the full address is never stored
  })

  it('distinguishes rejected, suppressed and unknown; a deferral is not an attempt', async () => {
    expect(await m.recordPlatformEmailAttempt(ADMIN, { success: false, error: 'Email rejected by SES', errorDetail: 'name=MessageRejected · message=bad x@y.com' })).toBe('rejected')
    expect(only()).toMatchObject({ status: 'rejected' })
    expect(String(only().error)).not.toMatch(/x@y\.com/)                // diagnostics are masked
    h.docs.clear()
    expect(await m.recordPlatformEmailAttempt(ADMIN, { success: false, error: 'Recipient is suppressed', suppressed: true })).toBe('suppressed')
    h.docs.clear()
    expect(await m.recordPlatformEmailAttempt(ADMIN, { success: false, error: 'Email send timed out', deliveryUnknown: true })).toBe('unknown')
    h.docs.clear()
    expect(await m.recordPlatformEmailAttempt(ADMIN, { success: false, error: 'deferred_deadline', deferred: true } as never)).toBeNull()
    expect(h.docs.size).toBe(0)
    expect(await m.recordPlatformEmailAttempt(ADMIN, null, new Error('boom'))).toBe('rejected')
  })

  it('retries update ONE record (deterministic id), counting attempts', async () => {
    await m.recordPlatformEmailAttempt(ADMIN, { success: false, error: 'SES rate limit exceeded' })
    await m.recordPlatformEmailAttempt(ADMIN, { success: true, messageId: 'ses-2' })
    expect(only()).toMatchObject({ status: 'accepted', attempts: 2, providerMessageId: 'ses-2' })
    expect(m.platformDeliveryId('outbox', 'a/b c', 'admin')).toBe('outbox_a_b_c_admin')
  })

  it('never fails the send it describes (a Firestore failure is swallowed)', async () => {
    const { adminDb } = await import('@/lib/firebase/admin') as unknown as { adminDb: { runTransaction: unknown } }
    const real = adminDb.runTransaction
    adminDb.runTransaction = async () => { throw new Error('unavailable') }
    try { expect(await m.recordPlatformEmailAttempt(ADMIN, { success: true, messageId: 'x' })).toBeNull() }
    finally { adminDb.runTransaction = real }
  })
})

describe('SES events', () => {
  it('a Delivery event confirms delivery; a later bounce wins; nothing regresses', async () => {
    await m.recordPlatformEmailAttempt(ADMIN, { success: true, messageId: 'ses-3' })
    expect(await m.applyPlatformEmailEvent('ses-3', { kind: 'delivery', at: '2026-12-31T10:00:00Z' })).toBe(true)
    expect(only()).toMatchObject({ status: 'delivered', deliveredAt: '2026-12-31T10:00:00Z', lastProviderEvent: 'delivery' })
    await m.applyPlatformEmailEvent('ses-3', { kind: 'transient_bounce', bounceType: 'Transient' })
    expect(only().status).toBe('delivered')                                // a soft bounce never downgrades a delivery
    await m.applyPlatformEmailEvent('ses-3', { kind: 'complaint', complaintType: 'abuse' })
    expect(only().status).toBe('complained')
    // a later attempt bookkeeping never overwrites a provider-reported outcome
    await m.recordPlatformEmailAttempt(ADMIN, { success: true, messageId: 'ses-3' })
    expect(only().status).toBe('complained')
  })

  it('the 29-Dec failure: SES gave up on DNS → a temporary bounce, diagnosed as a DNS failure, never resendable', async () => {
    await m.recordPlatformEmailAttempt({ ...ADMIN, source: 'ops_alert', sourceId: 'claim-1', kind: 'ops_critical_alert', subject: '[RegisterDesk] Critical operations alert (2)' },
      { success: true, messageId: 'ses-4' })
    await m.applyPlatformEmailEvent('ses-4', { kind: 'transient_bounce', bounceType: 'Transient', bounceSubType: 'General', diagnostic: 'smtp; 421 4.4.0 Unable to lookup DNS for admin@example.com · 4.4.7 Message expired' })
    const rec = m.toPlatformEmailRecord('x', only())
    expect(rec.status).toBe('soft_bounced')
    expect(rec.providerEvent?.diagnostic).not.toMatch(/admin@example\.com/)
    const d = m.diagnosePlatformEmail(rec)!
    expect(d.category).toBe('dns_failure')
    expect(d.retryable).toBe(false)
    expect(d.permanent).toBe(false)
  })

  it('an unknown MessageId is not a platform email (the webhook falls back to emailLogs)', async () => {
    expect(await m.applyPlatformEmailEvent('nope', { kind: 'delivery' })).toBe(false)
    expect(await m.applyPlatformEmailEvent('', { kind: 'delivery' })).toBe(false)
  })

  it('statusAfterEvent: complained > bounced > delivered > soft_bounced > accepted', () => {
    expect(m.statusAfterEvent('accepted', { kind: 'transient_bounce' })).toBe('soft_bounced')
    expect(m.statusAfterEvent('soft_bounced', { kind: 'delivery' })).toBe('delivered')
    expect(m.statusAfterEvent('delivered', { kind: 'bounce' })).toBe('bounced')
    expect(m.statusAfterEvent('bounced', { kind: 'delivery' })).toBeNull()
    expect(m.statusAfterEvent('complained', { kind: 'bounce' })).toBeNull()
  })
})

describe('diagnosis — nothing guessed', () => {
  it('accepted / delivered have no failure diagnosis; unknown stays unknown', () => {
    const base = { error: '', providerEvent: null }
    expect(m.diagnosePlatformEmail({ ...base, status: 'accepted' })).toBeNull()
    expect(m.diagnosePlatformEmail({ ...base, status: 'delivered' })).toBeNull()
    expect(m.diagnosePlatformEmail({ ...base, status: 'unknown', error: 'Email send timed out' })!.category).toBe('delivery_unknown')
    expect(m.diagnosePlatformEmail({ ...base, status: 'suppressed', error: 'Recipient is suppressed' })!.category).toBe('platform_suppression')
  })
})
