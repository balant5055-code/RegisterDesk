// OTP email template (Phase 1A).
//
// 1. The ORGANIZER output must stay byte-identical. The golden hashes below were captured
//    from the UNMODIFIED template at commit 9ab4e45, before the attendee variant existed —
//    organizer send-otp passes only { to, name, code } and must keep rendering exactly that.
// 2. The attendee variant carries the approved wording and the CONFIGURED expiry.
// 3. Every digit of a 4–10 digit code is rendered (the old grouping kept only six).

import { describe, it, expect } from 'vitest'
import { createHash } from 'crypto'
import { otpTemplate } from '@/lib/email/templates/otp'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

// Captured from lib/email/templates/otp.ts @ 9ab4e45 (organizer default rendering).
const GOLDEN: Array<{ params: { to: string; name: string; code: string }; subject: string; html: string }> = [
  { params: { to: 'org@rd.test',  name: 'Asha Rao', code: '628419' }, subject: 'Your RegisterDesk verification code', html: '384ca1ba0b81fecc5439a4c4d1d5fb05498cbfa0910624b4a6305be4ac25e695' },
  { params: { to: 'org2@rd.test', name: '<b>X</b>', code: '000001' }, subject: 'Your RegisterDesk verification code', html: 'dfbda7ec6d169d1f206d7c4ea2a93f9c309934c0b74e85e03f83bfda12c420e7' },
]

describe('otpTemplate — organizer output is byte-identical to 9ab4e45', () => {
  for (const g of GOLDEN) {
    it(`organizer default for ${g.params.to}`, () => {
      const out = otpTemplate(g.params)
      expect(out.subject).toBe(g.subject)
      expect(sha(out.html)).toBe(g.html)
    })
  }
})

describe('otpTemplate — attendee sign-in variant', () => {
  const base = { to: 'a@rd.test', name: 'Ravi Kumar', code: '482913', variant: 'attendee_signin' as const }

  it('uses the approved subject and body wording', () => {
    const out = otpTemplate({ ...base, expiresInSeconds: 600 })
    expect(out.subject).toBe('Your RegisterDesk sign-in code')
    expect(out.html).toContain('Use this code to sign in and view your registrations, tickets and certificates.')
  })

  it('carries none of the organizer account wording', () => {
    const { html } = otpTemplate({ ...base, expiresInSeconds: 600 })
    expect(html).not.toContain('activate your account')
    expect(html).not.toContain('create a RegisterDesk account')
    expect(html).not.toContain('Verify your email')
  })

  it.each([
    [600, '10 minutes'], [300, '5 minutes'], [60, '1 minute'], [900, '15 minutes'], [90, '90 seconds'], [45, '45 seconds'],
  ])('states the CONFIGURED lifetime (%i s → "%s") in the expiry note and the preheader', (secs, text) => {
    const { html } = otpTemplate({ ...base, expiresInSeconds: secs })
    expect(html).toContain(`This code expires in <strong>${text}</strong>`)
    expect(html).toContain(`valid for ${text}`)
  })

  it('falls back to the original text only when no lifetime is given', () => {
    expect(otpTemplate(base).html).toContain('This code expires in <strong>10 minutes</strong>')
  })
})

describe('otpTemplate — every digit is rendered for 4..10 digit codes', () => {
  it.each(['4821', '48291', '482913', '4829135', '48291357', '482913570', '4829135702'])('%s', code => {
    const { html } = otpTemplate({ to: 'a@rd.test', name: 'A', code, variant: 'attendee_signin', expiresInSeconds: 600 })
    const box = html.match(/class="code-text">\s*([^<]*?)\s*<\/div>/)?.[1] ?? ''
    expect(box.replace(/&thinsp;·&thinsp;/g, '')).toBe(code)
  })

  it('a six-digit code keeps the original "62 · 84 · 19" grouping', () => {
    const { html } = otpTemplate({ to: 'o@rd.test', name: 'O', code: '628419' })
    expect(html).toContain('62&thinsp;·&thinsp;84&thinsp;·&thinsp;19')
  })
})
