// Phase 2 correction — GET /api/donations/receipt/[receiptId] safety:
//   • a malformed receipt id is "Receipt not found" BEFORE any database read, token check or rate-limit charge;
//   • on-the-fly PDF generation is throttled per client IP with the existing named policy (RATE_POLICY.pdfDownload);
//   • legitimate access is unchanged: a signed receipt link, the campaign organizer, the authenticated donor.
// Stubbed: the receipt / donation / campaign reads, Firebase ID-token verification and PDF rendering. REAL: the HMAC
// receipt token (lib/donations/receiptToken) and the in-process rate limiter (lib/rateLimit via lib/rateLimit/policies).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({
  receipts: new Map<string, Record<string, unknown>>(),
  donations: new Map<string, Record<string, unknown>>(),
  uids: new Map<string, string>(),       // bearer token → uid
}))
const db = vi.hoisted(() => ({
  getDonationReceipt: vi.fn(async (id: string) => h.receipts.get(id) ?? null),
  getDonation: vi.fn(async (id: string) => h.donations.get(id) ?? null),
  getCampaignBySlug: vi.fn(async () => ({ campaignDetails: { organizer: { name: 'Helping Hands Trust' } } })),
  verifyIdToken: vi.fn(async (t: string) => { const uid = h.uids.get(t); if (!uid) throw new Error('bad token'); return { uid } }),
  generateReceiptPdf: vi.fn(async () => new TextEncoder().encode('%PDF-1.7 test')),
}))
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: { verifyIdToken: db.verifyIdToken } }))
vi.mock('@/lib/firebase/firestore/donations', () => ({ getDonationReceipt: db.getDonationReceipt, getDonation: db.getDonation }))
vi.mock('@/lib/firebase/firestore/campaigns', () => ({ getCampaignBySlug: db.getCampaignBySlug }))
vi.mock('@/lib/donations/receiptPdf', () => ({ generateReceiptPdf: db.generateReceiptPdf }))

import { GET } from '@/app/api/donations/receipt/[receiptId]/route'
import { signReceiptToken } from '@/lib/donations/receiptToken'
import { RATE_POLICY } from '@/lib/rateLimit/policies'

const VALID_ID = 'Abc123XYZ789defGHI45'          // a Firestore auto-id shape: 20 letters / digits
const OTHER_ID = 'zZ9yY8xX7wW6vV5uU4tT'
let ipN = 0
const freshIp = () => `203.0.113.${++ipN}`

function call(receiptId: string, opts: { token?: string; bearer?: string; ip?: string } = {}) {
  const url = new URL(`http://localhost/api/donations/receipt/${encodeURIComponent(receiptId)}`)
  if (opts.token !== undefined) url.searchParams.set('token', opts.token)
  const headers: Record<string, string> = { 'x-forwarded-for': opts.ip ?? freshIp() }
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`
  return GET(new NextRequest(url, { headers }), { params: Promise.resolve({ receiptId }) })
}
const noBackendTouched = () => {
  expect(db.getDonationReceipt).not.toHaveBeenCalled()
  expect(db.getDonation).not.toHaveBeenCalled()
  expect(db.verifyIdToken).not.toHaveBeenCalled()
  expect(db.generateReceiptPdf).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.clearAllMocks()
  h.receipts.clear(); h.donations.clear(); h.uids.clear()
  h.receipts.set(VALID_ID, {
    receiptNumber: 'RD-2026/0001', donorName: 'Asha Synthetic', donorEmail: 'asha@example.test', campaignTitle: 'Clean Water',
    amountRupees: 500, paidAt: { toDate: () => new Date('2026-11-01T10:00:00Z') }, is80G: false,
    donationId: 'don-1', campaignSlug: 'clean-water', organizerUid: 'org-uid',
  })
  h.donations.set('don-1', { donorUid: 'donor-uid', razorpayPaymentId: 'pay_test_1' })
  h.uids.set('organizer-token', 'org-uid').set('donor-token', 'donor-uid').set('stranger-token', 'someone-else')
})

describe('invalid receipt ids are refused before any database access', () => {
  const bad = ['.', '..', '__name__', 'a'.repeat(19), 'a'.repeat(21), 'abc-def-ghi-jkl-mnop', 'abcdefghijklmnopqrs!',
    'abcdefghijklmnopqrs_', '../../users/abcdefgh', 'Abc123XYZ789defGHI4é', ' bc123XYZ789defGHI45', 'x'.repeat(2000)]
  for (const id of bad) {
    it(`${JSON.stringify(id.length > 30 ? `${id.slice(0, 12)}… (${id.length})` : id)} → 404, nothing read`, async () => {
      const res = await call(id, { token: signReceiptToken(id), bearer: 'organizer-token' })
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'Receipt not found' })
      noBackendTouched()
    })
  }
  it('an empty id → 404, nothing read', async () => {
    const res = await call('', {})
    expect(res.status).toBe(404)
    noBackendTouched()
  })
  it('malformed ids do not consume the client\'s PDF quota', async () => {
    const ip = freshIp()
    for (let i = 0; i < RATE_POLICY.pdfDownload.limit + 5; i++) expect((await call('..', { ip })).status).toBe(404)
    const ok = await call(VALID_ID, { token: signReceiptToken(VALID_ID), ip })
    expect(ok.status).toBe(200)
  })
})

describe('rate limiting — the existing pdfDownload policy, per client IP', () => {
  it(`allows ${RATE_POLICY.pdfDownload.limit} receipt downloads a window, then answers 429 with Retry-After and reads nothing`, async () => {
    const ip = freshIp(), token = signReceiptToken(VALID_ID)
    for (let i = 0; i < RATE_POLICY.pdfDownload.limit; i++) expect((await call(VALID_ID, { token, ip })).status).toBe(200)
    const readsBefore = db.getDonationReceipt.mock.calls.length
    const pdfsBefore = db.generateReceiptPdf.mock.calls.length
    const limited = await call(VALID_ID, { token, ip })
    expect(limited.status).toBe(429)
    expect(await limited.json()).toEqual({ error: 'Too many requests. Please try again later.' })
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1)
    expect(db.getDonationReceipt.mock.calls.length).toBe(readsBefore)
    expect(db.generateReceiptPdf.mock.calls.length).toBe(pdfsBefore)
    // another client is unaffected
    expect((await call(VALID_ID, { token, ip: freshIp() })).status).toBe(200)
  })
  it('the limit is charged before authorization: an unauthenticated flood is throttled too (no ID-token verification past the limit)', async () => {
    const ip = freshIp()
    for (let i = 0; i < RATE_POLICY.pdfDownload.limit; i++) expect((await call(VALID_ID, { bearer: 'stranger-token', ip })).status).toBe(403)
    const verifies = db.verifyIdToken.mock.calls.length
    expect((await call(VALID_ID, { bearer: 'stranger-token', ip })).status).toBe(429)
    expect(db.verifyIdToken.mock.calls.length).toBe(verifies)
  })
  it('uses the shared named policy (RATE_POLICY.pdfDownload) and the existing limiter — no new quota or limiter', () => {
    const route = readFileSync(join(process.cwd(), 'app/api/donations/receipt/[receiptId]/route.ts'), 'utf8')
    expect(route).toContain('checkPolicy(getClientIp(req), RATE_POLICY.pdfDownload)')
    expect(route).not.toMatch(/consumeSharedLimit|checkRateLimit\(|new Map/)
  })
})

describe('legitimate receipt access is unchanged', () => {
  it('a signed receipt link (no login) downloads the PDF', async () => {
    const res = await call(VALID_ID, { token: signReceiptToken(VALID_ID) })
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="receipt-RD-20260001.pdf"')
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('%PDF-1.7 test')
  })
  it('the campaign organizer (Bearer) downloads it', async () => {
    expect((await call(VALID_ID, { bearer: 'organizer-token' })).status).toBe(200)
  })
  it('the authenticated donor (Bearer) downloads it', async () => {
    expect((await call(VALID_ID, { bearer: 'donor-token' })).status).toBe(200)
  })
  it('a token signed for ANOTHER receipt, a forged token, a stranger and no credentials are all 403 — no PDF', async () => {
    for (const r of [
      await call(VALID_ID, { token: signReceiptToken(OTHER_ID) }),
      await call(VALID_ID, { token: 'f'.repeat(64) }),
      await call(VALID_ID, { bearer: 'stranger-token' }),
      await call(VALID_ID, {}),
    ]) expect(r.status).toBe(403)
    expect(db.generateReceiptPdf).not.toHaveBeenCalled()
  })
  it('a well-formed id with a valid link but no receipt is 404 (not 500)', async () => {
    const res = await call(OTHER_ID, { token: signReceiptToken(OTHER_ID) })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Receipt not found' })
  })
})
