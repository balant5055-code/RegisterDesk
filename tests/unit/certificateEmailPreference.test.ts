// Phase 5E — the organizer's certificate-email preference: the rule, the single enforcement point, and what it must
// never touch. Behaviour on real Firestore (every path, re-enable, bulk jobs, routes):
// tests/emulator/certificateEmailPreference.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
/** A source path relative to the project root, with forward slashes — whatever the checkout folder is called. */
const rel = (f: string) => relative(process.cwd(), f).replace(/\\/g, '/')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const { certificateEmailsDisabled, CERTIFICATE_EMAILS_DISABLED_MESSAGE } = await import('@/lib/certificates/firestore')

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (name === 'node_modules' || name.startsWith('.')) continue
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}
const sources = ['app', 'lib', 'features'].flatMap(d => walk(resolve(process.cwd(), d)))

describe('the preference rule', () => {
  it.each([
    [undefined, false], [null, false], [{}, false], [{ sendCertificateEmails: true }, false],
    [{ sendCertificateEmails: 'false' }, false], [{ sendCertificateEmails: 0 }, false], [{ sendRegistrationConfirmation: false }, false],
    [{ sendCertificateEmails: false }, true],
  ])('communications %j ⇒ disabled=%s (missing ⇒ enabled; only an explicit false disables)', (c, disabled) => {
    expect(certificateEmailsDisabled(c)).toBe(disabled)
  })
  it('the recorded reason says nothing was sent', () => {
    expect(CERTIFICATE_EMAILS_DISABLED_MESSAGE).toBe('Certificate emails are turned off in the organizer’s communication settings. Nothing was sent.')
  })
  it('the settings API still defaults a missing preference to true', () => {
    expect(read('app/api/organizer/settings/route.ts')).toContain('?.sendCertificateEmails        ?? true,')
  })
})

describe('one enforcement point that no path can bypass', () => {
  it('the certificate email is sent in exactly one place, and only three callers reach it', () => {
    const senders = sources.filter(f => /NotificationType\.CERTIFICATE_READY/.test(code(readFileSync(f, 'utf8'))) && /notificationEngine\.send\(/.test(code(readFileSync(f, 'utf8'))))
    expect(senders.map(rel)).toEqual(['lib/certificates/email.ts'])
    const callers = sources.filter(f => /emailCertificate\(/.test(code(readFileSync(f, 'utf8')))).map(rel).sort()
    expect(callers).toEqual([
      'app/api/admin/certificates/[certificateId]/resend-email/route.ts',
      'app/api/organizer/events/[eventId]/certificates/email/route.ts',
      'lib/certificates/email.ts',
      'lib/certificates/emailJobs.ts',
    ])
  })

  it('emailCertificate claims before any send, and the claim reads the preference inside its transaction', () => {
    const email = code(read('lib/certificates/email.ts'))
    expect(email.indexOf('await claimCertificateEmail(')).toBeLessThan(email.indexOf('notificationEngine.send('))
    expect(email).toContain("case 'suppressed':")
    const fs = code(read('lib/certificates/firestore.ts'))
    const claim = fs.slice(fs.indexOf('export async function claimCertificateEmail'), fs.indexOf('export async function listCertificatesForDelivery'))
    const pref = claim.indexOf("await tx.get(adminDb.collection('users').doc(cert.organizerUid))")
    expect(pref).toBeGreaterThan(0)
    // every refusal that sends nothing comes first; the preference precedes the claim write
    expect(claim.indexOf("reason: 'busy'")).toBeLessThan(pref)
    expect(claim.indexOf("reason: 'needs_review'")).toBeLessThan(pref)
    expect(claim.indexOf("reason: 'already_sent'")).toBeLessThan(pref)
    expect(claim.indexOf("reason: 'not_failed'")).toBeLessThan(pref)
    expect(pref).toBeLessThan(claim.indexOf("emailStatus:         'processing'"))
  })

  it('bulk "unsent" and "retry failed" never select a skipped certificate (no automatic resend after re-enabling)', () => {
    const fs = code(read('lib/certificates/firestore.ts'))
    expect(fs).toContain("return c.emailStatus == null || c.emailStatus === 'pending' || c.emailStatus === 'failed'")
    expect(fs).toContain("if (scope === 'failed')   return c.emailStatus === 'failed'")
    expect(fs).toContain("if (opts.intent === 'retry_failed' && cert.emailStatus !== 'failed')")
  })

  it('the bulk worker counts a suppressed result as skipped — never as sent, never as a retryable failure', () => {
    expect(code(read('lib/certificates/emailJobs.ts'))).toContain('if (result.skipped) return { ok: true, skipped: true }')
  })

  it('both routes answer a suppression with 409 and the reason — the admin route has no bypass', () => {
    expect(code(read('app/api/organizer/events/[eventId]/certificates/email/route.ts'))).toContain("if (result.reason === 'suppressed') {")
    const admin = code(read('app/api/admin/certificates/[certificateId]/resend-email/route.ts'))
    expect(admin).toContain("if (r.reason === 'suppressed') return NextResponse.json({ error: r.error, suppressed: true }, { status: 409 })")
    expect(admin).toContain('emailCertificate(cert, { force: true, actorUid: adminUid, minGapMs: 60_000 })')
  })
})

describe('what the preference never touches', () => {
  it('certificate generation does not send email (unchanged) and does not read the preference', () => {
    const gen = code(read('lib/certificates/generate.ts'))
    expect(gen).toContain('const emailed = false')
    expect(gen).not.toMatch(/emailCertificate\(|sendCertificateEmails/)
  })
  it('WhatsApp certificate messages do not read it (STOP enforcement unchanged)', () => {
    const wa = code(read('lib/certificates/whatsapp.ts'))
    expect(wa).not.toContain('sendCertificateEmails')
    expect(wa).toContain('isWhatsAppNumberOptedOut(normalizedPhone)')
  })
  it('no download, verification or attendee certificate route reads it', () => {
    const readers = sources.filter(f => /sendCertificateEmails/.test(readFileSync(f, 'utf8'))).map(rel).sort()
    expect(readers).toEqual([
      'app/(dashboard)/dashboard/settings/page.tsx',
      'app/api/organizer/settings/route.ts',
      'lib/certificates/firestore.ts',
      'lib/certificates/types.ts',          // the 'skipped' status's doc comment only
    ])
    expect(code(read('lib/certificates/types.ts'))).not.toContain('sendCertificateEmails')
  })
  it('the email template and its content are unchanged (same notification type, same payload fields)', () => {
    const email = code(read('lib/certificates/email.ts'))
    expect(email).toMatch(/notificationEngine\.send\(NotificationType\.CERTIFICATE_READY, \{\s*to,\s*attendeeName:\s*certificate\.attendeeName,\s*eventName:\s*certificate\.eventName,\s*certificateId: certificate\.certificateId,\s*eventSlug:\s*certificate\.eventSlug,\s*certificateCenterUrl,\s*verifyUrl,\s*subject,\s*message,\s*\}, emailProviderName, \{ eventSlug: certificate\.eventSlug \}\)/)   // RD-E360-P5: names its event, so a Super Admin's email restriction applies
  })
})

describe('the settings toggle copy', () => {
  it('label and help text describe certificate emails only', () => {
    const page = read('app/(dashboard)/dashboard/settings/page.tsx')
    expect(page).toContain('label="Certificate emails"')
    expect(page).toContain(`description="When off, certificate emails are not sent for any of your events. Certificates are still issued, and attendees can still download them from the event's certificate page. WhatsApp certificate messages are not affected."`)
    expect(page).not.toContain('label="Certificate Delivery"')
    expect(page).toContain('checked={commCert}')
  })
})
