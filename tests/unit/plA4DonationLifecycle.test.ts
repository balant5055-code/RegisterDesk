// PL-A4 · P1-04…P1-07 — pure identity rules + source contracts of the donation payment lifecycle. The behaviour itself is
// exercised end to end in tests/emulator/plA4DonationLifecycle.emu.test.ts.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { createHash } from 'crypto'
import { donationEventIdentity, isIdentityConflict } from '@/lib/donations/donationWebhookIdentity'
import { providerEventKey } from '@/lib/disputes/disputeDelivery'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const WEBHOOK = read('app/api/razorpay/webhook/route.ts')
const SERVICE = read('lib/donations/donationService.ts')
const CAPTURE = read('lib/donations/capturedDonation.ts')
const VERIFY = read('app/api/donations/verify/route.ts')
const CRON = read('app/api/cron/donation-reconciliation/route.ts')
const fn = (src: string, sig: string) => { const i = src.indexOf(sig); expect(i, sig).toBeGreaterThan(-1); const j = src.indexOf('\nexport ', i + 1); return src.slice(i, j < 0 ? undefined : j) }

describe('P1-04 · event identity (pure)', () => {
  const body = Buffer.from(JSON.stringify({ entity: 'event', event: 'payment.captured', payload: {} }))
  const sha = createHash('sha256').update(body).digest('hex')

  it('the x-razorpay-event-id header is the identity, hashed into the dispute namespace', () => {
    expect(donationEventIdentity(body, 'evt_ABC123')).toEqual({ key: providerEventKey('evt_ABC123'), source: 'provider_event_id', providerEventId: 'evt_ABC123', bodySha256: sha })
    expect(donationEventIdentity(body, '  evt_ABC123 ').providerEventId).toBe('evt_ABC123')
  })
  it('no / unusable header ⇒ the exact-body SHA-256 (never invented, never body.id)', () => {
    for (const h of [null, undefined, '', '   ', 'has space', 'x'.repeat(129), 42]) {
      expect(donationEventIdentity(body, h)).toEqual({ key: sha, source: 'body_sha256', providerEventId: null, bodySha256: sha })
    }
    const withBodyId = Buffer.from(JSON.stringify({ id: 'evt_from_body', event: 'payment.captured' }))
    expect(donationEventIdentity(withBodyId, null).providerEventId).toBeNull()
    expect(donationEventIdentity(withBodyId, null).key).not.toContain('evt_from_body')
  })
  it('the key is document-path safe and the two namespaces never collide', () => {
    const a = donationEventIdentity(body, 'evt_1'), b = donationEventIdentity(body, null)
    for (const k of [a.key, b.key]) expect(k).toMatch(/^[a-f0-9]{64}$/)
    expect(a.key).not.toBe(b.key)
  })
  it('the same provider id with different bytes is a conflict; identical bytes are not', () => {
    const other = Buffer.from('{"event":"payment.captured","payload":{"x":1}}')
    const stored = { bodySha256: donationEventIdentity(body, 'evt_1').bodySha256 }
    expect(isIdentityConflict(stored, donationEventIdentity(body, 'evt_1'))).toBe(false)
    expect(isIdentityConflict(stored, donationEventIdentity(other, 'evt_1'))).toBe(true)
    expect(isIdentityConflict({}, donationEventIdentity(other, 'evt_1'))).toBe(false)
    expect(isIdentityConflict(undefined, donationEventIdentity(other, 'evt_1'))).toBe(false)
  })
})

describe('P1-04 · webhook route contract', () => {
  const post = WEBHOOK.slice(WEBHOOK.indexOf('export async function POST('))
  it('no longer requires or reads body.id; identity comes from the header after the signature check', () => {
    const code = post.split('\n').filter(l => !l.trim().startsWith('//')).join('\n')   // code only, not comments
    expect(code).not.toMatch(/body\.id/)
    expect(post).not.toMatch(/Missing event id/)
    const sig = post.indexOf('verifyWebhookSignature(rawBody'), id = post.indexOf('donationEventIdentity(rawBody, req.headers.get(PROVIDER_EVENT_ID_HEADER))')
    expect(sig).toBeGreaterThan(-1); expect(id).toBeGreaterThan(sig)
  })
  it('a reused provider id with another body is never processed', () => {
    expect(post).toMatch(/if \(claim === 'conflict'\) \{[\s\S]{0,400}return NextResponse\.json\(\{ received: true \}\)/)
  })
})

describe('P1-05 / P1-06 · guarded state transitions', () => {
  it('completeDonation completes only pending | failed, re-checked inside the transaction', () => {
    expect(SERVICE).toMatch(/COMPLETABLE_DONATION_STATUSES: ReadonlySet<string> = new Set\(\['pending', 'failed'\]\)/)
    const complete = fn(SERVICE, 'export async function completeDonation(')
    const txn = complete.slice(complete.indexOf('adminDb.runTransaction'))
    expect(txn).toMatch(/if \(!COMPLETABLE_DONATION_STATUSES\.has\(data\.status\)\) throw new DonationNotCompletableError\(data\.status\)/)
  })
  it('the receipt and the payment record are written IN the completion transaction (never after it)', () => {
    const complete = fn(SERVICE, 'export async function completeDonation(')
    const txnBody = complete.slice(complete.indexOf('adminDb.runTransaction'), complete.indexOf('if (!outcome.completed)'))
    expect(txnBody).toMatch(/txn\.create\(donationReceiptRef\(receiptId\)/)
    expect(txnBody).toMatch(/txn\.create\(donationPaymentRef\(paymentId\)/)
    expect(complete.slice(complete.indexOf('if (!outcome.completed)'))).not.toMatch(/createDonationReceipt|createDonationPayment\(/)
  })
  it('failDonation is a transaction that only fails initiated | pending — never an unconditional write', () => {
    const fail = fn(SERVICE, 'export async function failDonation(')
    expect(SERVICE).toMatch(/FAILABLE_DONATION_STATUSES: ReadonlySet<string> = new Set\(\['initiated', 'pending'\]\)/)
    expect(fail).toMatch(/adminDb\.runTransaction/)
    expect(fail).toMatch(/if \(!FAILABLE_DONATION_STATUSES\.has\(status\)\) return \{ changed: false, status \}/)
    expect(fail).not.toMatch(/updateDonationStatus\(/)
  })
  it('PL-A4B · an invalid signature in completeDonation throws BEFORE any read or write (no failure, no update)', () => {
    const complete = fn(SERVICE, 'export async function completeDonation(')
    const bad = complete.slice(complete.indexOf('if (!signatureValid)'), complete.indexOf('const donationRef'))
    expect(bad).toMatch(/throw new DonationSignatureError\(\)/)
    expect(bad).not.toMatch(/failDonation|updateDonationStatus|\.update\(|\.set\(|runTransaction/)
  })
  it('the webhook no longer refuses a failed donation, and decides failures inside failDonation', () => {
    expect(WEBHOOK).not.toMatch(/donation_already_failed/)
    expect(WEBHOOK).toMatch(/const r = await failDonation\(donationId, donation\.donationPaymentId, failureReason\)/)
    expect(WEBHOOK).toMatch(/await completeCapturedDonation\(\{\s*donationId, source: 'webhook', flag: true/)
  })
  it('PL-A4B · the browser completes (pending OR failed) only on the gateway\'s own captured record', () => {
    const post = VERIFY.slice(VERIFY.indexOf('export async function POST('))
    expect(post).toMatch(/fetchDonationPayment\(razorpay_payment_id\)/)
    expect(post).toMatch(/judgeVerifiedCapture\(\{ payment: lookup\.value, orderId: donation\.razorpayOrderId, paymentId: razorpay_payment_id, intentAmountPaise: donation\.amountPaise \}\)/)
    expect(post.slice(post.indexOf("if (verdict.kind === 'pending')"), post.indexOf("if (verdict.kind !== 'settle')"))).toMatch(/status: 503/)
    expect(post).not.toMatch(/completeDonation\(/)                                // only through the shared path
    expect(post).toMatch(/await completeCapturedDonation\(\{\s*donationId, source: 'verify', flag: true/)
  })
  it('the shared capture path checks order, amount and INR against the donation record before completing', () => {
    const shared = fn(CAPTURE, 'export async function completeCapturedDonation(')
    const check = shared.indexOf("payment.currency !== 'INR'"), done = shared.indexOf('await completeDonation(')
    expect(check).toBeGreaterThan(-1); expect(done).toBeGreaterThan(check)
    expect(shared.slice(check, done)).toMatch(/payment\.amountPaise !== donation\.amountPaise/)
    expect(shared.slice(check, done)).toMatch(/payment\.orderId !== donation\.razorpayOrderId/)
  })
})

describe('P1-07 · retry and recovery', () => {
  it('a thrown capture / failure / refund handler releases its claim and answers 500 (Razorpay redelivers)', () => {
    expect(WEBHOOK).toMatch(/const RETRYABLE_EVENTS = new Set\(\['payment\.captured', 'payment\.failed', 'refund\.processed', 'refund\.failed'\]\)/)
    const c = WEBHOOK.slice(WEBHOOK.indexOf('} catch (err) {', WEBHOOK.indexOf('export async function POST(')))
    expect(c).toMatch(/if \(RETRYABLE_EVENTS\.has\(eventType\)\) \{\s*await finaliseEvent\(eventId, outcome\.result, outcome\.detail, true\)[\s\S]{0,160}status: 500/)
    expect(WEBHOOK).toMatch(/prev\.result === 'processing' && RETRYABLE_EVENTS\.has\(eventType\)/)
  })
  it('the capture sweep is bounded, gateway-authoritative, never flags, and isolated in the cron', () => {
    const sw = fn(CAPTURE, 'export async function recoverCapturedDonations(')
    expect(sw).toMatch(/\.where\('createdAt', '>=',/)
    expect(sw).toMatch(/\.limit\(limit\)/)
    expect(sw).toMatch(/candidates\.slice\(0, maxLookups\)/)
    expect(sw).toMatch(/if \(Date\.now\(\) >= deadline\) break/)
    expect(sw).toMatch(/provider\.fetchOrderPayments\(orderId\)/)
    expect(sw).toMatch(/source: 'sweep', flag: false/)
    expect(sw).not.toMatch(/refund\(|failDonation|flagSuspiciousPayment/)
    expect(CRON).toMatch(/recoverCapturedDonations\(\)\.catch\(/)
  })
})
