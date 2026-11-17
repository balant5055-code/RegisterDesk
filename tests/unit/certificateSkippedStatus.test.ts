// Phase 5E.1 — the organizer's certificate list shows a SKIPPED email (suppressed by the organizer's
// "Certificate emails" setting) as Skipped, with its reason — never as Failed, Sent or Not sent, and never as
// something Retry failed / Send unsent would pick up. Real list API + re-enable flow:
// tests/emulator/certificateEmailPreference.emu.test.ts (5E.1 block).

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const types = await import('@/lib/certificates/types')
const panel = await import('@/components/certificates/hub/RecipientsPanel')
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

const REASON = 'Certificate emails are turned off in the organizer’s communication settings. Nothing was sent.'
const row = (over: Record<string, unknown> = {}) => ({
  certificateId: 'c1', attendeeName: 'Asha', attendeeEmail: 'a@b.c', certificateType: 'participation', status: 'generated',
  emailStatus: null, emailLeaseExpiresAt: null, emailHistory: [], ...over,
}) as never

describe('the skip reason', () => {
  it('is the latest skipped history entry’s reason, only while the certificate is skipped', () => {
    const history = [
      { recipient: 'a@b.c', provider: 'ses', status: 'failed', timestamp: '1', error: 'SMTP 550' },
      { recipient: 'a@b.c', provider: 'none', status: 'skipped', timestamp: '2', error: 'older reason' },
      { recipient: 'a@b.c', provider: 'none', status: 'skipped', timestamp: '3', error: REASON },
    ]
    expect(types.certificateEmailSkipReason({ emailStatus: 'skipped', emailHistory: history as never })).toBe(REASON)
    expect(types.certificateEmailSkipReason({ emailStatus: 'sent', emailHistory: history as never })).toBeNull()
    expect(types.certificateEmailSkipReason({ emailStatus: 'skipped' })).toBeNull()
    expect(types.certificateEmailSkipReason({ emailStatus: 'skipped', emailHistory: [{ status: 'skipped' }] as never })).toBeNull()
  })
})

describe('serializers pass skipped through', () => {
  it('the list serializer keeps emailStatus "skipped" and the history it reads the reason from', () => {
    const s = types.serializeCertificate({ certificateId: 'c1', emailStatus: 'skipped', emailHistory: [{ status: 'skipped', error: REASON }], generatedAt: null, emailedAt: null, revokedAt: null, lastDownloadedAt: null } as never)
    expect(s.emailStatus).toBe('skipped')
    expect(types.certificateEmailSkipReason(s)).toBe(REASON)
  })
  it.each([['sent', 'sent'], ['failed', 'failed'], ['skipped', 'skipped'], [undefined, null], ['weird', null]])
  ('the legacy record mapper: %s ⇒ %s (sent / failed unchanged)', (stored, shown) => {
    const c = types.legacyRecordToCertificate({ certificateId: 'L1', eventId: 'e', organizerUid: 'o', registrationId: 'r', attendeeName: 'A', attendeeEmail: 'a@b.c', eventName: 'E', eventDate: 'd', issuedAt: null, status: 'generated', downloadCount: 0, emailStatus: stored } as never)
    expect(c.emailStatus).toBe(shown)
  })
})

describe('the Recipients panel', () => {
  it('labels: Skipped is its own state — not Failed, Sent or Not sent', () => {
    expect(panel.deliveryLabel(row({ emailStatus: 'skipped' }))).toEqual({ tone: 'gray', text: 'Skipped' })
    expect(panel.deliveryLabel(row({ emailStatus: 'sent' }))).toEqual({ tone: 'green', text: 'Sent' })
    expect(panel.deliveryLabel(row({ emailStatus: 'delivered' }))).toEqual({ tone: 'green', text: 'Delivered' })
    expect(panel.deliveryLabel(row({ emailStatus: 'failed' }))).toEqual({ tone: 'red', text: 'Failed' })
    expect(panel.deliveryLabel(row({ emailStatus: null }))).toEqual({ tone: 'gray', text: 'Not sent' })
  })

  it('filters: skipped is never "unsent" or "failed" (so Send unsent / Retry failed leave it), and has its own filter', () => {
    const s = row({ emailStatus: 'skipped' })
    expect(panel.matchesFilter(s, 'unsent')).toBe(false)
    expect(panel.matchesFilter(s, 'failed')).toBe(false)
    expect(panel.matchesFilter(s, 'sent')).toBe(false)
    expect(panel.matchesFilter(s, 'skipped')).toBe(true)
    expect(panel.matchesFilter(s, 'all')).toBe(true)
    // existing behaviour unchanged
    expect(panel.matchesFilter(row({ emailStatus: 'failed' }), 'unsent')).toBe(true)
    expect(panel.matchesFilter(row({ emailStatus: null }), 'unsent')).toBe(true)
    expect(panel.matchesFilter(row({ emailStatus: 'sent' }), 'sent')).toBe(true)
    expect(panel.matchesFilter(row({ emailStatus: 'skipped' }), 'skipped')).toBe(true)
  })

  it('renders the reason under the badge, offers a Skipped filter option, and no new retry action', () => {
    const src = read('components/certificates/hub/RecipientsPanel.tsx')
    expect(src).toContain('{!revoked && certificateEmailSkipReason(c) && (')
    expect(src).toContain('<option value="skipped">Skipped</option>')
    // Retry failed still targets 'failed' only; the row's manual Resend (intent 'resend') stays available
    expect(src).toContain("onClick={() => startJob('unsent')}")
    expect(src).toContain("api.emailCertificate(c.certificateId, true, 'resend')")
    expect(src.match(/startJob\('failed'\)/g)?.length ?? 0).toBeGreaterThanOrEqual(1)
    expect(src).not.toMatch(/startJob\('skipped'\)|scopeType: 'skipped'/)
  })

  it('enforcement stays in emailCertificate — the panel does not decide eligibility', () => {
    const src = read('components/certificates/hub/RecipientsPanel.tsx')
    expect(src).not.toContain('sendCertificateEmails')
    expect(read('lib/certificates/firestore.ts')).toContain("await tx.get(adminDb.collection('users').doc(cert.organizerUid))")
  })
})
