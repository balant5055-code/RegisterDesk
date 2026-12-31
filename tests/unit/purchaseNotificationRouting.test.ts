// RD-SRCH-NTF WP2 · CP4 — the service-purchase admin email through the outbox, and the purchase classifier.
//
//   • classifyPurchaseAdminEmail: every row of the Revision 13 final status table (legacy claims are NEVER owed again)
//   • purchaseState: the single definition of "handled"
//   • the admin message is a pure function of the order id (references only — no address, no purchase text)
//   • staging: the private recipient mode and the feed-mirror opt-out are for super_admins messages only
//   • the live path: S1 → S2 → S3 (claim + outbox message in ONE transaction); an existing claim is never re-sent

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({
  adminDb: { collection: (c: string) => ({ doc: (id: string) => ({ path: `${c}/${id}`, id }) }) },
  adminAuth: {},
}))

const { classifyPurchaseAdminEmail, purchaseState } = await import('@/lib/notifications/replay')
const { servicePurchaseAdminMessage, servicePurchaseAdminOutboxId, SERVICE_PURCHASE_ADMIN_TEMPLATE } = await import('@/lib/notifications/servicePurchaseAdminNotice')
const { stageOutboxMessage, outboxImmutable } = await import('@/lib/notifications/outbox')

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const legacy = (o: Record<string, unknown>) => ({ orderId: 'o', organizerNoticeId: 'svc_purchase_o', ...o })

describe('classifyPurchaseAdminEmail — Revision 13 final status table', () => {
  it.each([
    ['no claim', null, false, { state: 'owed' }],
    ['queued_outbox v2, message present', { status: 'queued_outbox', schemaVersion: 2 }, true, { state: 'settled_outbox' }],
    ['queued_outbox v2, message absent (provably never attempted)', { status: 'queued_outbox', schemaVersion: 2 }, false, { state: 'owed' }],
    ['v2 with any other status', { status: 'sent', schemaVersion: 2 }, true, { state: 'needs_review', reason: 'legacy_unknown' }],
    ['unknown schema version', { status: 'queued_outbox', schemaVersion: 3 }, true, { state: 'needs_review', reason: 'legacy_unknown' }],
    ['sent, no errors, admins ≥ 1', legacy({ status: 'sent', errors: [], sent: { admins: 2 } }), false, { state: 'settled_delivered' }],
    ['sent, no errors, admins == 0', legacy({ status: 'sent', errors: [], sent: { admins: 0 } }), false, { state: 'needs_review', reason: 'no_admin_recipients' }],
    ['sent with errors (never produced)', legacy({ status: 'sent', errors: ['inbox: x'], sent: { admins: 1 } }), false, { state: 'needs_review', reason: 'legacy_unknown' }],
    ['sent, admins missing', legacy({ status: 'sent', errors: [] }), false, { state: 'needs_review', reason: 'legacy_unknown' }],
    ['sent, admins not a number', legacy({ status: 'sent', errors: [], sent: { admins: '2' } }), false, { state: 'needs_review', reason: 'legacy_unknown' }],
    ['failed, only organizer/inbox errors, admins ≥ 1', legacy({ status: 'failed', errors: ['organizer: notice not queued', 'inbox: down'], sent: { admins: 1 } }), false, { state: 'settled_delivered' }],
    ['failed, no admin errors, admins == 0', legacy({ status: 'failed', errors: ['inbox: down'], sent: { admins: 0 } }), false, { state: 'needs_review', reason: 'no_admin_recipients' }],
    ['failed, an admin error', legacy({ status: 'failed', errors: ['admin x: not sent'], sent: { admins: 2 } }), false, { state: 'needs_review', reason: 'legacy_failed_ambiguous' }],
    ['failed, an unrecognised error prefix', legacy({ status: 'failed', errors: ['something else'], sent: { admins: 2 } }), false, { state: 'needs_review', reason: 'legacy_unknown' }],
    ['failed, admins missing', legacy({ status: 'failed', errors: ['inbox: down'] }), false, { state: 'needs_review', reason: 'legacy_unknown' }],
    ['failed, errors not a list', legacy({ status: 'failed', errors: 'x', sent: { admins: 1 } }), false, { state: 'needs_review', reason: 'legacy_unknown' }],
    ['sending', legacy({ status: 'sending' }), false, { state: 'needs_review', reason: 'legacy_sending' }],
    ['interrupted', legacy({ status: 'interrupted' }), false, { state: 'needs_review', reason: 'interrupted' }],
    ['any other status', legacy({ status: 'weird' }), false, { state: 'needs_review', reason: 'legacy_unknown' }],
    ['very old (no organizerNoticeId), sent, admins ≥ 1', { status: 'sent', errors: [], sent: { admins: 1 } }, false, { state: 'settled_delivered' }],
    ['very old, sent, admins == 0', { status: 'sent', errors: [], sent: { admins: 0 } }, false, { state: 'needs_review', reason: 'no_admin_recipients' }],
    ['very old, status only', { orderId: 'o', status: 'sent' }, false, { state: 'needs_review', reason: 'legacy_unknown' }],
  ])('%s', (_l, claim, outbox, expected) => {
    expect(classifyPurchaseAdminEmail(claim as Record<string, unknown> | null, outbox as boolean)).toEqual(expected)
  })
  it('a legacy claim is NEVER owed (never re-sent), whatever its status', () => {
    for (const status of ['sending', 'sent', 'failed', 'interrupted', 'queued_outbox', 'x']) {
      expect(classifyPurchaseAdminEmail({ status }, false).state).not.toBe('owed')
    }
  })
})

describe('purchaseState — the single definition of "handled"', () => {
  const base = {
    order: 'ok' as const, organizerUid: 'u', feedItemExists: true, organizerNoticeExists: true,
    claim: { status: 'queued_outbox', schemaVersion: 2, organizerNoticeId: 'n' } as Record<string, unknown> | null,
    adminOutboxExists: true, reviewItemExists: false,
  }
  it('all three pieces present → handled', () => expect(purchaseState(base).handled).toBe(true))
  it('an unpaid / nothing-bought order owes nothing', () => {
    expect(purchaseState({ ...base, order: 'not_paid', feedItemExists: false, claim: null }).handled).toBe(true)
    expect(purchaseState({ ...base, order: 'skipped', feedItemExists: false, claim: null }).handled).toBe(true)
  })
  it('a missing feed item (S2) or organizer notice (S1) is not handled', () => {
    expect(purchaseState({ ...base, feedItemExists: false })).toMatchObject({ handled: false, feedItem: 'missing' })
    expect(purchaseState({ ...base, organizerNoticeExists: false })).toMatchObject({ handled: false, organizerNotice: 'missing' })
  })
  it('the organizer notice is satisfied by a legacy direct email (no organizerNoticeId) or an order without an organizer', () => {
    expect(purchaseState({ ...base, organizerNoticeExists: false, claim: { status: 'sent', errors: [], sent: { admins: 1 } } }).organizerNotice).toBe('satisfied')
    expect(purchaseState({ ...base, organizerNoticeExists: false, organizerUid: null }).organizerNotice).toBe('satisfied')
  })
  it('an owed email is not handled', () => {
    expect(purchaseState({ ...base, claim: null })).toMatchObject({ handled: false, adminEmail: { state: 'owed' } })
  })
  it('needs_review is handled ONLY once both its marker and its review feed item exist — and is never "delivered"', () => {
    const sending = { status: 'sending', organizerNoticeId: 'n' }
    expect(purchaseState({ ...base, claim: sending }).handled).toBe(false)
    expect(purchaseState({ ...base, claim: { ...sending, review: { state: 'needs_review' } } }).handled).toBe(false)
    expect(purchaseState({ ...base, claim: sending, reviewItemExists: true }).handled).toBe(false)
    const done = purchaseState({ ...base, claim: { ...sending, review: { state: 'resolved' } }, reviewItemExists: true })
    expect(done).toMatchObject({ handled: true, reviewRecorded: true, adminEmail: { state: 'needs_review', reason: 'legacy_sending' } })
  })
})

describe('the admin purchase message — references only', () => {
  const m = servicePurchaseAdminMessage('lic_evt1')
  it('deterministic id, private recipient mode, no feed mirror, delivery-time template', () => {
    expect(m.id).toBe('svc-purchase-admin_lic_evt1')
    expect(servicePurchaseAdminOutboxId('lic_evt1')).toBe(m.id)
    expect(m).toMatchObject({ audience: { kind: 'super_admins' }, template: SERVICE_PURCHASE_ADMIN_TEMPLATE, templateRef: { orderId: 'lic_evt1' }, recipientKeying: 'source', feedMirror: false })
  })
  it('a pure function of the order id: every caller (and the CP5 repair) stages identical immutable content', () => {
    expect(JSON.stringify(outboxImmutable(servicePurchaseAdminMessage('lic_evt1')))).toBe(JSON.stringify(outboxImmutable(m)))
    expect(outboxImmutable(m)).toMatchObject({ recipientKeying: 'source', feedMirror: false, template: SERVICE_PURCHASE_ADMIN_TEMPLATE })
  })
  it('stores no address and no purchase text', () => {
    expect(JSON.stringify(m)).not.toMatch(/@/)
    expect(JSON.stringify(m)).not.toMatch(/₹|paid by|amount/i)
  })
  it('an invalid order id is refused', () => {
    expect(() => servicePurchaseAdminMessage('bad id')).toThrow()
    expect(() => servicePurchaseAdminMessage('x'.repeat(181))).toThrow()
  })
})

describe('staging rules', () => {
  const batch = () => { const writes: string[] = []; return { writes, w: { create: (r: { path: string }) => { writes.push(r.path) }, set: (r: { path: string }) => { writes.push(r.path) } } } }
  it('the admin purchase message stages the outbox message ONLY (its feed item is purchase-{orderId}, S2)', () => {
    const b = batch()
    stageOutboxMessage(b.w as never, servicePurchaseAdminMessage('lic_evt1'))
    expect(b.writes).toEqual(['notificationOutbox/svc-purchase-admin_lic_evt1'])
  })
  it('an ordinary Super Admin message still stages its feed mirror (unchanged)', () => {
    const b = batch()
    stageOutboxMessage(b.w as never, { id: 'm1', audience: { kind: 'super_admins' }, subject: 's', heading: 'h', intro: 'i', facts: [], path: '/admin', ctaLabel: 'Open' })
    expect(b.writes).toEqual(['notificationOutbox/m1', 'adminNotifications/m1'])
  })
  it('the private mode and the mirror opt-out are refused for any other audience', () => {
    const org = { id: 'm2', audience: { kind: 'organizer' as const, organizerUid: 'u' }, subject: 's', heading: 'h', intro: 'i', facts: [], path: '/d', ctaLabel: 'Open' }
    expect(() => stageOutboxMessage(batch().w as never, { ...org, recipientKeying: 'source' })).toThrow(/super_admins/)
    expect(() => stageOutboxMessage(batch().w as never, { ...org, feedMirror: false })).toThrow(/super_admins/)
  })
})

describe('source contracts', () => {
  const sp = src('lib/notifications/servicePurchase.ts')
  const ob = src('lib/notifications/outbox.ts')
  it('the live path never sends an email itself: S3 enqueues, in the claim transaction, only when the claim is absent', () => {
    expect(sp).not.toMatch(/notificationEngine\.send\(/)
    expect(sp).toMatch(/const s3 = await adminDb\.runTransaction\(async tx => \{[\s\S]{0,200}if \(c\.exists\) return 'duplicate' as const[\s\S]{0,500}tx\.create\(claim, \{[\s\S]{0,600}if \(!o\.exists\) stageOutboxMessage\(tx, message\)/)
    expect(sp).toContain("status: 'queued_outbox', schemaVersion: PURCHASE_CLAIM_SCHEMA_VERSION")
    expect(sp).toContain("if (prior.exists && typeof prior.get('organizerNoticeId') !== 'string') return 'duplicate'")   // legacy honoured
    // CP5 — the notice and feed-item content moved to shared builders (servicePurchaseNoticeInput / servicePurchaseFeedItem,
    // also used by the reconciliation repair); the CALL order inside notifyServicePurchase is S1 → S2 → S3.
    expect(sp.indexOf('await enqueueOrganizerNotice(servicePurchaseNoticeInput(ctx))')).toBeGreaterThan(0)
    expect(sp.indexOf('await enqueueOrganizerNotice(servicePurchaseNoticeInput(ctx))')).toBeLessThan(sp.indexOf('await writeAdminNotification(servicePurchaseFeedItem(ctx))'))   // S1 → S2
    expect(sp.indexOf('await writeAdminNotification(servicePurchaseFeedItem(ctx))')).toBeLessThan(sp.indexOf('const s3 = await adminDb.runTransaction'))   // S2 → S3
  })
  it('the private mode keys delivery by SOURCE and scrubs every recorded reason', () => {
    expect(ob).toContain("else if (d.recipientKeying === 'source' && d.audience.kind === 'super_admins') {")
    expect(ob).toContain('const keyFor = (email: string): string => (sourceKeys ? sourceKeys.get(email) ?? \'unknown\' : mailboxKey(email))')
    expect(ob).toContain('const scrubbed = (msg: string) => (sourceKeys ? scrubPersonalData(msg) : msg)')
    expect(ob).toMatch(/errors\.push\(`\$\{who\(email\)\}: \$\{scrubbed\(res\.error \?\? 'not sent'\)\}`\)/)
    expect(ob).toMatch(/errors\.push\(`\$\{who\(email\)\}: \$\{scrubbed\(e instanceof Error \? e\.message : 'send failed'\)\}`\)/)
    // a recipient already settled when the run read the message is skipped BEFORE the deadline check
    expect(ob).toMatch(/const already = settledOf\(d, email\)\s+if \(already\.delivered \|\| already\.skipped !== undefined\) continue\s+[\s\S]{0,300}if \(deadlineAt !== undefined && Date\.now\(\) \+ OUTBOX_SEND_RESERVE_MS > deadlineAt\)/)
  })
  it('recipient sources: the ONE admin alert inbox under the source key "admin" — the same recipient as superAdminRecipients', () => {
    const r = src('lib/notifications/superAdminRecipients.ts')
    // RD-NOTIFY-ADMIN-02 — both read the validating helper
    expect(r).toContain('return to ? [{ key: ADMIN_ALERT_RECIPIENT_KEY, email: to }] : []')
    expect(r).toContain('return to ? [to] : []')
    expect(src('lib/notifications/adminAlertRecipient.ts')).toContain("export const ADMIN_ALERT_RECIPIENT_KEY = 'admin'")
  })
})
