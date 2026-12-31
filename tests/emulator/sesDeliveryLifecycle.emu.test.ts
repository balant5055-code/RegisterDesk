// EMAIL-DELIV-1 — SES delivery events reach the RIGHT email log and move it correctly, on REAL Firestore (emulator) with
// REAL SNS signature verification (a throwaway key + self-signed certificate made at test time; only the certificate
// download is stubbed). No email is sent: the webhook only reads and writes Firestore.
//
//   • a PERMANENT bounce (incl. OnAccountSuppressionList — the SES suppression DSN) marks THAT message's log failed (error
//     stays 'bounce'), records why (providerEvent), and suppresses the address platform-wide; another log for the same
//     address with a different message id is untouched;
//   • a TRANSIENT bounce records the event, leaves the log 'sent', and suppresses nothing;
//   • a COMPLAINT leaves the log 'sent' (it was delivered), records it, and suppresses the address;
//   • a DELIVERY moves sent → delivered, and never overrides a bounce;
//   • the address fallback (a log with no message id) reaches only a log written around the SES send time — never an
//     older unrelated message to the same person;
//   • a replayed notification changes nothing again.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import crypto from 'crypto'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const hasOpenssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true } catch { return false } })()
const describeEmu = EMULATOR && hasOpenssl ? describe : describe.skip
const T = 120_000
const P = `edl${process.pid}`
const TOPIC = 'arn:aws:sns:ap-south-1:123456789012:ses-notifications'
const CERT_URL = 'https://sns.ap-south-1.amazonaws.com/SimpleNotificationService-0123456789abcdef.pem'

describeEmu('EMAIL-DELIV-1 · SES delivery events → the right log, the right state', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let POST: (req: NextRequest) => Promise<Response>
  let key = '', cert = ''
  const realFetch = globalThis.fetch
  const savedTopics = process.env.SES_SNS_TOPIC_ARNS
  const cleanup: string[] = []
  let n = 0

  const SIGNABLE = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
  function notification(event: Record<string, unknown>): Record<string, string> {
    const msg: Record<string, string> = { Type: 'Notification', MessageId: `${P}-${++n}-${crypto.randomUUID()}`, TopicArn: TOPIC, Timestamp: new Date().toISOString(), Message: JSON.stringify(event) }
    cleanup.push(`sesWebhookMessages/${msg.MessageId}`)
    let canonical = ''
    for (const k of SIGNABLE) if (msg[k] !== undefined) canonical += `${k}\n${msg[k]}\n`
    return { ...msg, SignatureVersion: '2', Signature: crypto.createSign('RSA-SHA256').update(canonical, 'utf8').sign(key, 'base64'), SigningCertURL: CERT_URL }
  }
  const post = async (body: unknown) => {
    const res = await POST(new NextRequest('http://localhost/api/webhooks/ses', { method: 'POST', body: JSON.stringify(body) }))
    return { status: res.status, json: await res.json() as Record<string, unknown> }
  }
  const address = (tag: string) => `${P}.${tag}.${++n}@example.test`
  async function seedLog(o: { email: string; status?: string; messageId?: string | null; createdAtMs?: number }) {
    const ref = db.collection('emailLogs').doc(`${P}-log-${++n}`)
    cleanup.push(`emailLogs/${ref.id}`, `emailSuppressionList/__platform___${o.email.toLowerCase()}`, `emailSuppressionList/${P}-org_${o.email.toLowerCase()}`)
    await ref.set({
      organizerUid: `${P}-org`, eventId: `${P}-ev`, eventSlug: `${P}-ev`, eventName: 'Delivery Lifecycle', templateKey: 'registration_submitted',
      recipientEmail: o.email, recipientName: 'Synthetic', subject: 'x', status: o.status ?? 'sent', provider: 'ses', registrationId: `${P}-reg-${n}`,
      ...(o.messageId ? { providerMessageId: o.messageId } : {}),
      createdAt: Timestamp.fromMillis(o.createdAtMs ?? Date.now()), updatedAt: Timestamp.now(),
    })
    return ref
  }
  const log = async (ref: FirebaseFirestore.DocumentReference) => (await ref.get()).data() as Record<string, unknown>
  const platformSuppressed = async (email: string) => (await db.doc(`emailSuppressionList/__platform___${email.toLowerCase()}`).get()).exists
  const bounce = (email: string, messageId: string, bounceType: string, bounceSubType: string, mailTimestamp?: string) => ({
    notificationType: 'Bounce', mail: { messageId, destination: [email], ...(mailTimestamp ? { timestamp: mailTimestamp } : {}) },
    bounce: { bounceType, bounceSubType, timestamp: new Date().toISOString(), bouncedRecipients: [{ emailAddress: email, status: '5.1.1', diagnosticCode: 'Amazon SES did not send the message to this address because it is on the suppression list for your account.' }] },
  })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    const dir = mkdtempSync(join(tmpdir(), 'edl-sns-'))
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '2', '-subj', '/CN=sns.test.invalid'], { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
    key = readFileSync(join(dir, 'k.pem'), 'utf8'); cert = readFileSync(join(dir, 'c.pem'), 'utf8')
    rmSync(dir, { recursive: true, force: true })
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ POST } = await import('@/app/api/webhooks/ses/route') as unknown as { POST: typeof POST })
  }, T)
  beforeEach(() => {
    process.env.SES_SNS_TOPIC_ARNS = TOPIC
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input)
      return url === CERT_URL ? new Response(cert, { status: 200 }) : new Response('', { status: 200 })
    }) as typeof fetch
  })
  afterEach(() => { globalThis.fetch = realFetch })
  afterAll(async () => {
    process.env.SES_SNS_TOPIC_ARNS = savedTopics
    for (const p of cleanup) await db.doc(p).delete().catch(() => null)
  }, T)

  it('OnAccountSuppressionList bounce: THAT message → failed + why; platform-suppressed; the other message untouched', async () => {
    const email = address('suppressed')
    const target = await seedLog({ email, messageId: `${P}-m-target` })
    const other = await seedLog({ email, messageId: `${P}-m-other` })
    const r = await post(notification(bounce(email.toUpperCase(), `${P}-m-target`, 'Permanent', 'OnAccountSuppressionList')))
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ kind: 'Bounce', matched: 1, suppressed: 1 })
    const t = await log(target)
    expect(t).toMatchObject({ status: 'failed', error: 'bounce', lastProviderEvent: 'bounce' })
    expect(t.providerEvent).toMatchObject({ kind: 'bounce', bounceType: 'Permanent', bounceSubType: 'OnAccountSuppressionList' })
    expect(String((t.providerEvent as { diagnostic?: string }).diagnostic)).toContain('suppression list')   // matched case-insensitively
    expect((await log(other)).status).toBe('sent')
    expect(await platformSuppressed(email)).toBe(true)
  }, T)

  it('a replay of the same notification changes nothing again', async () => {
    const email = address('replay')
    const ref = await seedLog({ email, messageId: `${P}-m-replay` })
    const msg = notification(bounce(email, `${P}-m-replay`, 'Permanent', 'General'))
    expect((await post(msg)).json).toMatchObject({ matched: 1 })
    await ref.update({ status: 'sent' })                         // an admin corrected it
    expect((await post(msg)).json).toMatchObject({ duplicate: true })
    expect((await log(ref)).status).toBe('sent')
  }, T)

  it('a TRANSIENT bounce records the event, leaves the log sent and suppresses nothing', async () => {
    const email = address('transient')
    const ref = await seedLog({ email, messageId: `${P}-m-transient` })
    expect((await post(notification(bounce(email, `${P}-m-transient`, 'Transient', 'MailboxFull')))).status).toBe(200)
    expect(await log(ref)).toMatchObject({ status: 'sent', lastProviderEvent: 'transient_bounce', providerEvent: { kind: 'transient_bounce', bounceSubType: 'MailboxFull' } })
    expect(await platformSuppressed(email)).toBe(false)
  }, T)

  it('a COMPLAINT leaves the log sent (it was delivered), records it, and suppresses the address', async () => {
    const email = address('complaint')
    const ref = await seedLog({ email, messageId: `${P}-m-complaint` })
    await post(notification({ notificationType: 'Complaint', mail: { messageId: `${P}-m-complaint` }, complaint: { complaintFeedbackType: 'abuse', complainedRecipients: [{ emailAddress: email }] } }))
    expect(await log(ref)).toMatchObject({ status: 'sent', lastProviderEvent: 'complaint', providerEvent: { kind: 'complaint', complaintType: 'abuse' } })
    expect(await platformSuppressed(email)).toBe(true)
  }, T)

  it('DELIVERY moves sent → delivered, and never overrides a bounce', async () => {
    const ok = await seedLog({ email: address('delivered'), messageId: `${P}-m-delivered` })
    await post(notification({ notificationType: 'Delivery', mail: { messageId: `${P}-m-delivered`, timestamp: new Date().toISOString() }, delivery: { recipients: ['x'] } }))
    expect(await log(ok)).toMatchObject({ status: 'delivered', lastProviderEvent: 'delivery' })
    const bounced = await seedLog({ email: address('bounced'), status: 'failed', messageId: `${P}-m-bounced` })
    await post(notification({ notificationType: 'Delivery', mail: { messageId: `${P}-m-bounced` }, delivery: { recipients: ['x'] } }))
    expect((await log(bounced)).status).toBe('failed')
  }, T)

  it('address fallback reaches only a log written around the SES send — never last week\'s message', async () => {
    const email = address('fallback')
    const sentAt = Date.now()
    const old = await seedLog({ email, messageId: null, createdAtMs: sentAt - 7 * 24 * 3600_000 })
    const current = await seedLog({ email, messageId: null, createdAtMs: sentAt + 2_000 })
    const r = await post(notification(bounce(email, `${P}-m-unlinked`, 'Permanent', 'OnAccountSuppressionList', new Date(sentAt).toISOString())))
    expect(r.json).toMatchObject({ matched: 1 })
    expect((await log(current)).status).toBe('failed')
    expect((await log(old)).status).toBe('sent')

    const lonely = address('fallback-none')
    const stale = await seedLog({ email: lonely, messageId: null, createdAtMs: sentAt - 3 * 24 * 3600_000 })
    const r2 = await post(notification(bounce(lonely, `${P}-m-unlinked2`, 'Permanent', 'General', new Date(sentAt).toISOString())))
    expect(r2.json).toMatchObject({ matched: 0, suppressed: 1 })      // suppression still happens — from SES's own list
    expect((await log(stale)).status).toBe('sent')
  }, T)

  // RD-NOTIFY-ADMIN-02 — a Super Admin email is tracked on its own platform record, matched by the SES MessageId.
  it('a platform (admin) email: matched by MessageId, never by address; DNS expiry → soft-bounced + dns_failure; Delivery → delivered', async () => {
    const pe = await import('@/lib/notifications/platformEmailDelivery')
    const email = address('admin')
    const a = { source: 'ops_alert' as const, sourceId: `${P}-claim-${++n}`, recipientKey: 'admin', recipientEmail: email, kind: 'ops_critical_alert', subject: 'Critical operations alert (2)' }
    const id = pe.platformDeliveryId(a.source, a.sourceId, a.recipientKey)
    cleanup.push(`${pe.PLATFORM_EMAIL_DELIVERIES}/${id}`)
    expect(await pe.recordPlatformEmailAttempt(a, { success: true, messageId: `${P}-m-admin` })).toBe('accepted')
    const near = await seedLog({ email, messageId: null })            // same address, no message id — must stay untouched

    const r = await post(notification({ notificationType: 'Bounce', mail: { messageId: `${P}-m-admin`, destination: [email], timestamp: new Date().toISOString() },
      bounce: { bounceType: 'Transient', bounceSubType: 'General', timestamp: new Date().toISOString(), bouncedRecipients: [{ emailAddress: email, status: '4.4.7', diagnosticCode: 'smtp; 421 4.4.0 Unable to lookup DNS · 4.4.7 Message expired' }] } }))
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ kind: 'Bounce', matched: 0, platform: true })
    expect((await log(near)).status).toBe('sent')
    expect(await platformSuppressed(email)).toBe(false)                // transient: nothing suppressed
    const rec = pe.toPlatformEmailRecord(id, (await db.doc(`${pe.PLATFORM_EMAIL_DELIVERIES}/${id}`).get()).data() as never)
    expect(rec).toMatchObject({ status: 'soft_bounced', providerMessageId: `${P}-m-admin`, attempts: 1 })
    expect(pe.diagnosePlatformEmail(rec)).toMatchObject({ category: 'dns_failure', retryable: false })
    expect(JSON.stringify(rec)).not.toContain(email)                    // the full address is never stored

    const b = { ...a, sourceId: `${P}-claim-${++n}` }
    const id2 = pe.platformDeliveryId(b.source, b.sourceId, b.recipientKey)
    cleanup.push(`${pe.PLATFORM_EMAIL_DELIVERIES}/${id2}`)
    await pe.recordPlatformEmailAttempt(b, { success: true, messageId: `${P}-m-admin2` })
    expect((await post(notification({ notificationType: 'Delivery', mail: { messageId: `${P}-m-admin2` }, delivery: { recipients: [email] } }))).json).toMatchObject({ platform: true })
    expect((await db.doc(`${pe.PLATFORM_EMAIL_DELIVERIES}/${id2}`).get()).data()).toMatchObject({ status: 'delivered', lastProviderEvent: 'delivery' })
  }, T)
})
