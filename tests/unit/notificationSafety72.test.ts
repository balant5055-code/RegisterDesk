// Batch 7.2 — notification safety: the pure eligibility rule, and the source contracts that keep each guard where it
// must be (behaviour on real Firestore: tests/emulator/notificationSafety72.emu.test.ts).

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { whatsappConfirmationSkipReason, confirmationSkipReason } from '@/lib/registrations/confirmationEligibility'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
/** Source without comments (contracts are about code, not prose). */
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')

const OK = { status: 'confirmed', paymentStatus: 'not_required', eventSlug: 'e', organizerUid: 'o', attendee: { email: 'a@b.c' }, ticketCode: 'T' }

describe('H-1 · whatsappConfirmationSkipReason — the confirmation rule, for a WhatsApp confirmation', () => {
  it.each([
    [{ ...OK, status: 'cancelled' }, 'registration_cancelled'],
    [{ ...OK, status: 'rejected' }, 'registration_rejected'],
    [{ ...OK, status: 'pending' }, 'registration_pending'],
    [{ ...OK, status: 'waitlisted' }, 'registration_waitlisted'],
    [{ ...OK, paymentStatus: 'refunded', amount: 5000 }, 'payment_refunded'],
    [{ ...OK, paymentStatus: 'refund_pending', amount: 5000 }, 'payment_refund_pending'],
    [{ ...OK, paymentStatus: 'pending', amount: 5000 }, 'payment_incomplete'],
    [{ ...OK, paymentStatus: undefined, amount: 5000 }, 'payment_incomplete'],
    [{ ...OK, eventSlug: '' }, 'registration_incomplete'],
    [{ ...OK, organizerUid: undefined }, 'registration_incomplete'],
    [null, 'registration_missing'],
  ])('refuses %o → %s', (reg, reason) => {
    expect(whatsappConfirmationSkipReason(reg as never)).toBe(reason)
  })
  it('accepts a confirmed, paid / free registration — with or without an email (the message goes to the phone)', () => {
    expect(whatsappConfirmationSkipReason(OK as never)).toBeNull()
    expect(whatsappConfirmationSkipReason({ ...OK, paymentStatus: 'paid', amount: 5000 } as never)).toBeNull()
    expect(whatsappConfirmationSkipReason({ ...OK, attendee: { email: '' }, ticketCode: '' } as never)).toBeNull()
    // the EMAIL rule is unchanged: it still needs the address
    expect(confirmationSkipReason({ ...OK, attendee: { email: '' } } as never)).toBe('registration_incomplete')
  })
})

describe('H-1 / L-6 · the WhatsApp confirmation retry: where each guard sits', () => {
  const lib = code('lib/email-logs/whatsappRetry.ts')
  const route = code('app/api/organizer/whatsapp-logs/[logId]/retry/route.ts')

  it('eligibility on the registration just read, BEFORE any funding; re-read after funding and BEFORE Meta (hold handed back)', () => {
    const first = lib.indexOf('const ineligible = whatsappConfirmationSkipReason(')
    const reserve = lib.indexOf('await reserveWhatsAppFunding(')
    const reread = lib.indexOf("adminDb.collection('registrations').doc(args.registrationId).get()", reserve)
    const finalStop = lib.indexOf('isWhatsAppNumberOptedOut(normalizedPhone)', reread)
    const send = lib.indexOf('provider.sendTemplate(')
    expect(first).toBeGreaterThan(0)
    expect(first).toBeLessThan(reserve)
    expect(reread).toBeGreaterThan(reserve)
    expect(reread).toBeLessThan(finalStop)
    expect(finalStop).toBeLessThan(send)
    // the re-read's refusal and its read failure both hand the hold back
    const between = lib.slice(reread, finalStop)
    expect(between.match(/await giveBack\(\)/g)).toHaveLength(2)
    expect(between).toContain("reason: 'registration_ineligible'")
  })

  it('the claim transaction re-checks the registration (never the log row) and keeps ONE claim write', () => {
    const claim = route.slice(route.indexOf('runTransaction'), route.indexOf('if (!claim.ok)'))
    expect(claim).toContain("tx.get(adminDb.collection('registrations').doc(l.registrationId))")
    expect(claim).toContain('whatsappConfirmationSkipReason(')
    expect((claim.match(/tx\.update\(/g) ?? []).length).toBe(1)
  })

  it('every outcome of a confirmation retry appends WHO retried and the outcome to the row (L-6)', () => {
    expect(route).toContain("retries: FieldValue.arrayUnion({ by: by || 'unknown', via: 'whatsapp_retry', outcome, at: new Date() })")
    for (const o of ['claim.ineligible', "'opted_out'", "result.skipReason ?? 'registration_ineligible'", 'result.reason', "'sent'"]) {
      expect(route).toContain(`...retryEntry(authz.callerUid, ${o})`)
    }
  })

  it('a suppressed retry is recorded with a clear reason and answered 409', () => {
    expect(route).toContain('registration_ineligible: 409,')
    expect(route).toMatch(/status: 'skipped', error: claim\.error, suppressedReason: claim\.ineligible/)
    expect(route).toMatch(/status: 'skipped', error: result\.error, suppressedReason: result\.skipReason/)
  })

  it('the logs list mirrors it in ONE batched registrations read (fail closed)', () => {
    const list = code('app/api/organizer/whatsapp-logs/route.ts')
    expect(list.match(/adminDb\.getAll\(/g)).toHaveLength(1)
    expect(list).toContain('&& confirmationEligible(str(d.registrationId))')
    expect(list).toContain('stillOptedOut = null; confirmIneligible = null')
  })
})

describe('M-4 / L-16 · organizer WhatsApp', () => {
  const src = code('lib/notifications/organizerWhatsApp.ts')
  it('STOP is read twice — before anything is prepared and immediately before the provider submission — fail closed', () => {
    const checks = [...src.matchAll(/await organizerStopState\(normalizedPhone\)/g)].map(m => m.index ?? -1)
    const pending = src.indexOf('await createOrganizerPendingRow(')
    const send = src.indexOf('provider.sendTemplate(')
    expect(checks).toHaveLength(2)
    expect(checks[0]).toBeLessThan(src.indexOf('resolveWhatsAppTemplateByType('))
    expect(checks[1]).toBeGreaterThan(src.indexOf('resolveWhatsAppTemplateByType('))
    expect(checks[1]).toBeLessThan(pending)
    expect(pending).toBeLessThan(send)
    // nothing awaited between the second read and the send but the pending row
    expect(src.slice(checks[1], send).match(/await \w+/g)).toEqual(['await organizerStopState', 'await createOrganizerPendingRow'])
    expect(src).toContain("try { return (await isWhatsAppNumberOptedOut(normalizedPhone)) ? 'opted_out' : 'ok' } catch { return 'error' }")
    expect(src).not.toMatch(/funding|reserveWhatsApp|deductWallet/)                     // still a free channel
  })
  it('no console line prints a full phone number (L-16)', () => {
    const consoleCalls = [...src.matchAll(/console\.(info|warn|error|log)\(([\s\S]*?)\)\n/g)].map(m => m[2])
    for (const c of consoleCalls) {
      expect(c).not.toMatch(/\$\{(contact\.phone|normalizedPhone|phone|check\.normalizedPhone)\}/)
    }
    expect(src).toContain(' · Recipient=${maskPhone(normalizedPhone)}')
    expect(src).not.toContain('Original=${contact.phone}')
  })
})

describe('M-3 · cancellation email recovery', () => {
  const mod = code('lib/notifications/cancellationEmailRecovery.ts')
  const route = code('app/api/organizer/events/[eventId]/cancellation-notices/route.ts')
  it('re-arms ONLY failed messages (or ones an email restriction stopped before the provider) of THIS cancellation, in a transaction, with an audited actor — never creates one', () => {
    expect(mod).not.toMatch(/\.(create|set)\(/)
    expect(mod).toContain("if (!restricted && d.status !== 'failed') return { kind: 'refused' as const, reason: 'not_failed' as const }")
    // RD-E360-P5 — the ONE exception: skipped by a Super Admin's email restriction, so the provider was never called
    expect(mod).toContain("const restricted = d.status === 'skipped' && d.skipReason === EMAIL_RESTRICTED_SKIP && d.skipped?.[ATTENDEE_RECIPIENT_KEY] === 'not_applicable'")
    expect(mod).toContain("if (!restricted && d.skipped?.[ATTENDEE_RECIPIENT_KEY] !== undefined) return { kind: 'refused' as const, reason: 'not_resendable' as const }")
    expect(mod).toContain("if (d.delivered?.[ATTENDEE_RECIPIENT_KEY] === true) return { kind: 'refused' as const, reason: 'already_delivered' as const }")
    expect(mod).toContain("a.notification !== 'event_cancelled' || a.eventSlug !== eventSlug || a.cancelledAtMs !== cancelledAtMs")
    expect(mod).toMatch(/manualRetries: FieldValue\.arrayUnion\(\{\s*at: Timestamp\.fromMillis\(now\), by, previousStatus: restricted \? 'skipped' : 'failed'/)
    expect(mod).not.toMatch(/sendEventCancellation|organizerAllows/)                  // mandatory: no preference
  })
  it('POST: broadcasts permission, the workspace\'s OWN draft → its own live event, the CURRENT cancellation only', () => {
    const post = route.slice(route.indexOf('export async function POST'))
    expect(post).toContain("const authz = await authorizeWorkspace(req, 'broadcasts')")
    expect(post).toContain('adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()')
    expect(post).toContain('const slug = await eventSlugForDraft(uid, eventId)')
    expect(post).toContain("ev.get('lifecycleStatus') !== 'cancelled'")
    expect(post).toContain('recoverFailedCancellationEmails(slug, at.toMillis(), authz.callerUid || uid)')
    expect(route).not.toMatch(/collection\('registrations'\)|attendee|recipientPhone|lastError/)   // nothing personal
  })
  it('the organizer card offers "Resend failed emails" only when some failed', async () => {
    const { CancellationNoticesView } = await import('@/app/(dashboard)/dashboard/events/[eventId]/tabs/CancellationNoticesCard')
    const counts = (failed: number) => ({ total: 3, pending: 0, sent: 3 - failed, failed, unconfirmed: 0, skipped: 0 })
    const wa = { total: 0, pending: 0, sent: 0, failed: 0, unconfirmed: 0, skipped: 0, skippedCapacity: 0, skippedStop: 0, blockedPlatform: 0, blockedEvent: 0, blockedApproval: 0, notApplicable: 0 }
    const view = (failed: number) => renderToStaticMarkup(createElement(CancellationNoticesView, {
      state: { kind: 'ready', s: { success: true, published: true, cancelled: true, setting: { eventCancellationWhatsApp: false, eventWhatsApp: false, platformAvailable: true }, email: counts(failed), whatsapp: wa } } as never,
      draftId: 'd1', onRetry: () => undefined, onResendFailed: async () => 'ok',
    }))
    expect(view(2)).toContain('Resend failed emails')
    expect(view(2)).toContain('emails already delivered are never sent twice')
    expect(view(0)).not.toContain('Resend failed emails')
  })
})
