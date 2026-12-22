// The permanent download key never leaves in an organizer-facing certificate record, for the owner or a team member.
// REAL routes and REAL serializer; only the sign-in, the store and the PDF engine are doubled.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const KEY = 'PERMANENT-KEY-aaaaaaaaaaaaaaaaaa'
const h = vi.hoisted(() => ({ caller: 'owner' as 'owner' | 'staff', allowed: true, members: null as null | object[] }))
const stored = { certificateId: 'RDC-2026-AAA111', verificationToken: KEY, eventId: 'd1', organizerUid: 'org', attendeeName: 'Asha Rao', attendeeEmail: 'asha@rd.test', status: 'generated', data: { participantName: 'Asha Rao' }, generatedAt: { toDate: () => new Date(0) } }

vi.mock('@/lib/team/workspace', () => ({
  authorizeWorkspace: async (_r: unknown, permission: string) => h.allowed && permission === 'certificates'
    ? { ok: true, workspaceUid: 'org', callerUid: h.caller === 'owner' ? 'org' : 'staff-1' } : { ok: false, status: 403, error: 'Forbidden' },
}))
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: {
    doc: () => ({ get: async () => ({ exists: true, data: () => ({ eventDetails: { seo: { urlSlug: 'run' }, info: { name: 'Run' } } }) }) }),
    collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => ({ organizerUid: 'org', eventSlug: 'run', status: 'confirmed', ticketCode: 'RD-X', attendee: { name: 'Asha Rao', email: 'asha@rd.test' } }) }) }) }),
  },
}))
vi.mock('@/lib/certificates/firestore', async () => ({
  CertificateServiceError: class extends Error {},
  listEventCertificatesPage: async () => ({ certificates: [stored], hasMore: false, nextCursor: null }),
  revokeCertificate: async () => ({ ...stored, status: 'revoked' }),
  restoreCertificate: async () => stored,
  CertificateIneligibleError: class extends Error {}, getSettings: async () => null, getTemplateById: async () => null,
  getActiveTemplate: async () => ({ templateId: 't', certificateType: 'participation' }),
}))
vi.mock('@/lib/certificates/generate', () => ({
  generateCertificate: async () => ({ certificate: stored, created: true }),
  CertificateInProgressError: class extends Error {}, CertificateTemplateNotDesignedError: class extends Error {}, CertificateAllowanceExhaustedError: class extends Error {},
}))
// No generation job is running for the event (generationLock is covered on real Firestore).
vi.mock('@/lib/certificates/generationLock', () => ({ activeGenerationJob: async () => null, generationInProgressBody: () => ({}) }))
vi.mock('@/lib/certificates/templateVersions', () => ({ ensureTemplateVersion: async () => ({ templateId: 't', versionId: 't_1' }) }))
vi.mock('@/lib/certificates/templateValidation', () => ({ templateDesignIssues: () => [], TEMPLATE_INVALID_CODE: 'x' }))
vi.mock('@/lib/certificates/typeConflict', () => ({ findTypeConflict: async () => null, typeConflictBody: () => ({}) }))
vi.mock('@/lib/certificates/memberCertificates', () => ({ memberCertificateTargets: async () => h.members, memberCertificateInput: (b: object) => b }))
vi.mock('@/lib/config/resolveFeatureFlags', () => ({ getFeatureFlags: async () => ({ certificates: true }) }))

vi.mock('@/lib/rateLimit', () => ({ checkRateLimit: () => ({ limited: false, resetAt: 0 }), getClientIp: () => '10.0.0.1' }))
vi.mock('@/features/race-operations/services/certificateResults', () => ({ resolveCertificateRaceResult: async () => ({}) }))

import { serializeCertificate, type Certificate } from '@/lib/certificates/types'

const ctx = { params: Promise.resolve({ eventId: 'd1' }) }
const post = (body: object) => new NextRequest('http://localhost/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const call = {
  records: async () => (await import('@/app/api/organizer/events/[eventId]/certificates/records/route')).GET(new NextRequest('http://localhost/x'), ctx),
  revoke:  async () => (await import('@/app/api/organizer/events/[eventId]/certificates/revoke/route')).POST(post({ certificateId: stored.certificateId, reason: 'administrative_error' }), ctx),
  restore: async () => (await import('@/app/api/organizer/events/[eventId]/certificates/restore/route')).POST(post({ certificateId: stored.certificateId }), ctx),
  issue:   async () => (await import('@/app/api/organizer/events/[eventId]/certificates/issue/route')).POST(post({ registrationId: 'r1' }), ctx),
}

beforeEach(() => { h.caller = 'owner'; h.allowed = true; h.members = null })

describe.each(['owner', 'staff'] as const)('signed in as %s', caller => {
  it.each(Object.keys(call) as (keyof typeof call)[])('%s returns the certificate without the key', async name => {
    h.caller = caller
    const res = await call[name]()
    const text = await res.text()
    expect(res.status, text).toBeLessThan(300)
    expect(text).toContain(stored.certificateId)           // a real record, not an empty answer
    expect(text).toContain('Asha Rao')
    expect(text).not.toContain(KEY)
    expect(text).not.toContain('verificationToken')
  })

  it('issuing for a team booking: no member’s key either', async () => {
    h.caller = caller; h.members = [{ memberId: 'm1' }, { memberId: 'm2' }]
    const text = await (await call.issue()).text()
    expect(JSON.parse(text).memberCertificates).toHaveLength(2)
    expect(text).not.toContain(KEY)
  })
})

it('a team member without certificate access gets nothing', async () => {
  h.allowed = false
  expect((await call.records()).status).toBe(403)
})

it('only the key is dropped, and the stored record keeps it for the attendee’s own link', () => {
  const out = serializeCertificate(stored as unknown as Certificate)
  expect(out).toMatchObject({ certificateId: stored.certificateId, attendeeEmail: 'asha@rd.test', status: 'generated', data: stored.data, generatedAt: '1970-01-01T00:00:00.000Z' })
  expect('verificationToken' in out).toBe(false)
  expect(stored.verificationToken).toBe(KEY)
})
