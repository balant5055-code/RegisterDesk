// M2-12 — GET /api/certificates/[certificateId]/file: every outcome, through the REAL route and the REAL error presenter
// (lib/certificates/fileErrorResponse). Doubles: Firestore, auth, rate limiting, the legacy fetch, Sentry, and the
// artifact boundary (exists + sign), so storage states — present, missing, unreachable, timed out, malformed — are exact.
//
// Contract pinned here:
//   • fetch / API callers get the SAME status + JSON as before (new reasons get new plain text);
//   • a browser NAVIGATION without credentials gets a static HTML page instead of raw JSON;
//   • every failure is no-store + noindex; nothing internal (key, bucket, signed URL, provider text, id, token) leaks;
//   • a missing storage object is a 404 "file unavailable" — never a 302 onto the provider's XML error;
//   • storage being unreachable / timing out is a 502 — never reported as "missing";
//   • gate ORDER is unchanged, and "no file" is only revealed after the gates.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const CERT_ID = 'RDC-2026-M212AB'
const TOKEN = 'b'.repeat(64)
const KEY = 'events/qa-secret-slug/certificates/RDC-2026-M212AB.pdf'
const BUCKET = 'rd-prod-certificates-bucket'
const SIGNED = `https://acct.r2.cloudflarestorage.com/${BUCKET}/${KEY}?X-Amz-Signature=cafebabe`
const LEGACY = 'https://firebasestorage.googleapis.com/v0/b/rd/o/certificates%2Fgenerated%2FRDC-2026-M212AB.pdf'
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])

const h = vi.hoisted(() => ({
  cert: null as Record<string, unknown> | null,
  settings: null as Record<string, unknown> | null,
  limited: false,
  organizerUid: null as string | null,
  exists: 'yes' as 'yes' | 'no' | 'timeout' | 'credentials' | 'invalid',
  sign: 'ok' as 'ok' | 'throw',
  legacy: 'ok' as 'ok' | 'ssrf' | '404' | '500',
  calls: [] as string[],
  captured: [] as string[],
}))

vi.mock('@/lib/env', () => ({ TICKET_SECRET: 'test-secret-for-m212-certificate-file-errors' }))
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: { verifyIdToken: async (t: string) => { if (h.organizerUid && t === 'org-token') return { uid: h.organizerUid }; throw new Error('bad') } },
}))
vi.mock('@/lib/certificates/firestore', () => ({
  getCertificate: async () => h.cert,
  getSettings: async () => h.settings,
  incrementCertificateDownload: async (id: string) => { h.calls.push(`count:${id}`) },
}))
vi.mock('@/lib/certificates/artifact', async () => {
  const { StorageError } = await import('@/features/platform-storage')
  return {
    certificateArtifactExists: async (key: string) => {
      h.calls.push(`exists:${key}`)
      if (h.exists === 'no') return false
      if (h.exists === 'timeout') throw new StorageError('PROVIDER_ERROR', 'Storage did not answer in time', 'TIMEOUT')
      if (h.exists === 'credentials') throw new StorageError('INVALID_CREDENTIALS', `Access denied for bucket ${BUCKET}`, 'InvalidAccessKeyId')
      if (h.exists === 'invalid') throw new StorageError('INVALID_INPUT', `Unsafe key ${KEY}`)
      return true
    },
    signCertificateArtifact: async (key: string) => {
      h.calls.push(`sign:${key}`)
      if (h.sign === 'throw') throw new Error(`R2 is not configured: ${BUCKET}`)
      return SIGNED
    },
  }
})
vi.mock('@/lib/certificates/urlGuard', async () => {
  const real = await vi.importActual<typeof import('@/lib/certificates/urlGuard')>('@/lib/certificates/urlGuard')
  return {
    validateGeneratedCertificateUrl: () => ({ ok: true }),
    safeFetchBytes: async (url: string) => {
      h.calls.push(`legacy:${url}`)
      if (h.legacy === 'ssrf') throw new real.SsrfBlockedError('host_not_allowed')
      if (h.legacy === '404') throw new Error('fetch_failed:404')
      if (h.legacy === '500') throw new Error('fetch_failed:500')
      return PDF
    },
  }
})
vi.mock('@/lib/monitoring/sentry', () => ({ captureError: (e: unknown) => { h.captured.push(e instanceof Error ? e.message : String(e)) } }))
vi.mock('@/lib/rateLimit', () => ({ getClientIp: () => '203.0.113.7' }))
vi.mock('@/lib/rateLimit/policies', () => ({
  RATE_POLICY: { pdfDownload: { route: 'pdf-download', limit: 30, windowMs: 60_000 } },
  checkPolicy: () => ({ limited: h.limited, retryAfter: 42 }),
}))

import { GET } from '@/app/api/certificates/[certificateId]/file/route'
import { CERTIFICATE_FILE_ERRORS, certificateErrorPage, wantsHtmlPage } from '@/lib/certificates/fileErrorResponse'

const NAV = { 'sec-fetch-mode': 'navigate', accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }
const FETCH = { 'sec-fetch-mode': 'cors', accept: '*/*' }
const call = (o: { id?: string; query?: string; headers?: Record<string, string> } = {}) =>
  GET(new NextRequest(`http://localhost/api/certificates/${o.id ?? CERT_ID}/file${o.query ?? ''}`, { headers: o.headers ?? FETCH }),
    { params: Promise.resolve({ certificateId: o.id ?? CERT_ID }) })
const base = (o: Record<string, unknown> = {}) => ({
  certificateId: CERT_ID, eventId: 'draft-1', eventSlug: 'qa-secret-slug', organizerUid: 'org-1', status: 'issued',
  verificationToken: TOKEN, attendeeEmail: 'private.person@example.test', attendeeName: 'Private Person', fileKey: KEY, fileUrl: null, ...o,
})
const LEAKS = [KEY, BUCKET, SIGNED, 'r2.cloudflarestorage', 'firebasestorage', 'NoSuchKey', 'R2 is not configured', 'Access denied', 'InvalidAccessKeyId',
  'Unsafe key', 'fetch_failed', 'Blocked URL', 'TIMEOUT', TOKEN, 'private.person@example.test', 'Private Person', 'qa-secret-slug', 'stack', 'at GET']

beforeEach(() => {
  Object.assign(h, { cert: base(), settings: null, limited: false, organizerUid: null, exists: 'yes', sign: 'ok', legacy: 'ok' })
  h.calls.length = 0; h.captured.length = 0
})

/** Asserts the shared failure contract for BOTH caller kinds and returns the JSON body. */
async function expectFailure(status: number, reason: keyof typeof CERTIFICATE_FILE_ERRORS, o: Parameters<typeof call>[0] = {}) {
  const json = await call({ ...o, headers: FETCH })
  expect(json.status).toBe(status)
  expect(json.headers.get('cache-control')).toBe('no-store')
  expect(json.headers.get('x-robots-tag')).toBe('noindex')
  expect(json.headers.get('content-type')).toMatch(/application\/json/)
  const body = await json.json()
  expect(body).toEqual({ error: CERTIFICATE_FILE_ERRORS[reason].json })

  const page = await call({ ...o, headers: NAV })
  expect(page.status).toBe(status)
  expect(page.headers.get('cache-control')).toBe('no-store')
  expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
  const html = await page.text()
  expect(html).toContain(`<h1>${CERTIFICATE_FILE_ERRORS[reason].title}</h1>`)
  expect(html).not.toMatch(/^\s*\{/)                                          // never raw JSON
  for (const s of LEAKS) { expect(html, s).not.toContain(s); expect(JSON.stringify(body), s).not.toContain(s) }
  return body
}

describe('M2-12 · valid downloads are unchanged', () => {
  it('R2 artifact present: checked, then 302 to the signed URL, no-store, counted', async () => {
    const res = await call()
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(SIGNED)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(h.calls).toEqual([`exists:${KEY}`, `sign:${KEY}`, `count:${CERT_ID}`])
  })
  it('a browser navigation gets the same 302 (the page only ever replaces an ERROR)', async () => {
    const res = await call({ headers: NAV })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(SIGNED)
  })
  it('legacy file: 200 application/pdf, inline filename certificate-<id>.pdf, no-store, the stored bytes', async () => {
    h.cert = base({ fileKey: null, fileUrl: LEGACY })
    const res = await call({ headers: NAV })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(res.headers.get('content-disposition')).toBe(`inline; filename="certificate-${CERT_ID}.pdf"`)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF)
  })
  it('the owning organizer (Bearer) still bypasses the attendee gates — and always gets JSON on failure', async () => {
    h.organizerUid = 'org-1'; h.settings = { download: { enabled: false, allowAttendee: false, requireVerification: true } }
    const ok = await call({ headers: { authorization: 'Bearer org-token', ...NAV } })
    expect(ok.status).toBe(302)
    h.exists = 'no'
    const miss = await call({ headers: { authorization: 'Bearer org-token', ...NAV } })
    expect(miss.status).toBe(404)
    expect(miss.headers.get('content-type')).toMatch(/application\/json/)        // the hub's fetch reads { error }
  })
})

describe('M2-12 · the eight traced states', () => {
  it('2 · missing storage object → 404 "file unavailable", never signed, reported', async () => {
    h.exists = 'no'
    await expectFailure(404, 'file_missing')
    expect(h.calls.filter(c => c.startsWith('sign:'))).toEqual([])
    expect(h.captured).toContain('certificate artifact missing from storage')
  })
  it('3 · missing certificate record → 404 not found', async () => {
    h.cert = null
    await expectFailure(404, 'not_found')
  })
  it('4 · invalid certificate id → 404 before any lookup', async () => {
    for (const id of ['not-a-cert', 'RDC-2026-abc123', '..', `${CERT_ID}x`]) {
      await expectFailure(404, 'not_found', { id })
    }
    expect(h.calls).toEqual([])
  })
  it('5 · unauthorized (verification required; missing / wrong / foreign token) → 403, never checked or signed', async () => {
    h.settings = { download: { enabled: true, allowAttendee: true, requireVerification: true } }
    for (const query of ['', '?token=wrong', `?token=${'c'.repeat(64)}`]) await expectFailure(403, 'verification_required', { query })
    expect(h.calls).toEqual([])
    const ok = await call({ query: `?token=${TOKEN}` })
    expect(ok.status).toBe(302)
  })
  it('5b · organizer-disabled / restricted downloads → 403 with their own wording', async () => {
    h.settings = { download: { enabled: false, allowAttendee: true, requireVerification: false } }
    await expectFailure(403, 'downloads_disabled')
    h.settings = { download: { enabled: true, allowAttendee: false, requireVerification: false } }
    await expectFailure(403, 'downloads_restricted')
  })
  it('6 · revoked → 410 for everyone, never checked or signed (expiry is not modelled by the existing logic)', async () => {
    h.cert = base({ status: 'revoked' })
    await expectFailure(410, 'revoked')
    h.organizerUid = 'org-1'
    expect((await call({ headers: { authorization: 'Bearer org-token' } })).status).toBe(410)
    expect(h.calls).toEqual([])
  })
  it('7 · storage timeout / provider or credential failure / signing failure → 502, never "missing", no fallback to legacy', async () => {
    for (const exists of ['timeout', 'credentials'] as const) {
      h.exists = exists; h.cert = base({ fileUrl: LEGACY })
      await expectFailure(502, 'storage_unavailable')
    }
    h.exists = 'yes'; h.sign = 'throw'
    await expectFailure(502, 'storage_unavailable')
    expect(h.calls.some(c => c.startsWith('legacy:'))).toBe(false)                 // the superseded file is never served
    expect(h.calls.some(c => c.startsWith('count:'))).toBe(false)
  })
  it('7b · legacy store failures: 5xx → 502; gone (404) or an invalid stored URL → 404 file unavailable', async () => {
    h.cert = base({ fileKey: null, fileUrl: LEGACY })
    h.legacy = '500'; await expectFailure(502, 'storage_unavailable')
    h.legacy = '404'; await expectFailure(404, 'file_missing')
    h.legacy = 'ssrf'; await expectFailure(404, 'file_missing')
  })
  it('8 · invalid / missing storage metadata → 404 file unavailable, storage never touched', async () => {
    for (const fileKey of [42, '   ', { k: KEY }, ['x']]) {
      h.calls.length = 0; h.cert = base({ fileKey, fileUrl: LEGACY })
      await expectFailure(404, 'file_missing')
      expect(h.calls, JSON.stringify(fileKey)).toEqual([])                       // no exists, no sign, no legacy fallback
    }
    h.cert = base({ fileKey: null, fileUrl: null })                               // no artifact at all
    await expectFailure(404, 'file_missing')
    h.cert = base({ fileKey: null, fileUrl: 7 })
    await expectFailure(404, 'file_missing')
    h.exists = 'invalid'; h.cert = base()                                         // storage rejects the key as unsafe
    await expectFailure(404, 'file_missing')
  })
})

describe('M2-12 · privacy and ordering', () => {
  it('a record with no file is NOT revealed before the gates: an unverified caller gets 403, not "file unavailable"', async () => {
    h.settings = { download: { enabled: true, allowAttendee: true, requireVerification: true } }
    h.cert = base({ fileKey: null, fileUrl: null })
    await expectFailure(403, 'verification_required')
  })
  it('429 keeps Retry-After, is no-store, and runs before any lookup', async () => {
    h.limited = true
    await expectFailure(429, 'rate_limited')
    expect((await call()).headers.get('retry-after')).toBe('42')
    expect(h.calls).toEqual([])
  })
  it('fetch / API callers keep the exact pre-M2-12 JSON text for every pre-existing reason', () => {
    expect(CERTIFICATE_FILE_ERRORS.not_found.json).toBe('Not found')
    expect(CERTIFICATE_FILE_ERRORS.revoked.json).toBe('This certificate has been revoked')
    expect(CERTIFICATE_FILE_ERRORS.downloads_disabled.json).toBe('Downloads are disabled for this certificate.')
    expect(CERTIFICATE_FILE_ERRORS.downloads_restricted.json).toBe('Downloads are restricted by the organizer.')
    expect(CERTIFICATE_FILE_ERRORS.verification_required.json).toBe('Verification required to download this certificate.')
    expect(CERTIFICATE_FILE_ERRORS.storage_unavailable.json).toBe('Could not read the certificate file')
    expect(CERTIFICATE_FILE_ERRORS.rate_limited.json).toBe('Too many requests. Please try again shortly.')
  })
  it('HTML only for an uncredentialed top-level navigation', () => {
    const r = (h: Record<string, string>) => ({ headers: new Headers(h) })
    expect(wantsHtmlPage(r(NAV))).toBe(true)
    expect(wantsHtmlPage(r({ accept: 'text/html' }))).toBe(true)
    expect(wantsHtmlPage(r(FETCH))).toBe(false)
    expect(wantsHtmlPage(r({}))).toBe(false)
    expect(wantsHtmlPage(r({ ...NAV, authorization: 'Bearer x' }))).toBe(false)
  })
  it('the page is static, accessible copy: lang, title, one h1, a link back — nothing from the request', () => {
    for (const reason of Object.keys(CERTIFICATE_FILE_ERRORS) as Array<keyof typeof CERTIFICATE_FILE_ERRORS>) {
      const html = certificateErrorPage(reason)
      expect(html).toContain('<html lang="en">')
      expect(html).toContain(`<title>${CERTIFICATE_FILE_ERRORS[reason].title} | RegisterDesk</title>`)
      expect(html.match(/<h1>/g)).toHaveLength(1)
      expect(html).toContain('<a href="/attendee/certificates">Go to my certificates</a>')
      expect(html).toContain('<meta name="robots" content="noindex, nofollow">')
      expect(html).not.toMatch(/\$\{|undefined|null/)
    }
  })
})
