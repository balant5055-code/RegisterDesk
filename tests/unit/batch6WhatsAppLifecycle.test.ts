// RD-B6 · Task 8 — source-level guarantees for the WhatsApp fixes. Behaviour against the real code
// (stubbed Meta / email) is in tests/emulator/whatsappLifecycle.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')

describe('D1 · email and WhatsApp are independent', () => {
  const src = code('lib/registrations/sendConfirmationEmail.ts')
  it('the WhatsApp hand-off is in a `finally` around the WHOLE email path', () => {
    const fn = src.slice(src.indexOf('export async function sendConfirmationEmail('), src.indexOf('async function sendConfirmationEmailOnly('))
    expect(fn).toMatch(/try \{\n\s+await sendConfirmationEmailOnly\(args\)\n\s+\} finally \{\n[\s\S]*await runAfterResponse\(`whatsapp-confirmation \$\{args\.registrationId\}`, \(\) => sendWhatsAppConfirmation\(/)
  })
  it('the email-only path no longer reaches WhatsApp (so its early return cannot skip it)', () => {
    const only = src.slice(src.indexOf('async function sendConfirmationEmailOnly('))
    expect(only).toContain('if (!notificationEngine.isAvailable(NotificationChannel.EMAIL, emailProviderName)) return')
    expect(only).not.toMatch(/sendWhatsAppConfirmation\(/)
  })
})

describe('D3 · accepted without a wamid is UNKNOWN in every transactional sender', () => {
  it('registration confirmation: unknown status + deterministic row (shared with the timeout path)', () => {
    const src = code('lib/registrations/sendWhatsAppConfirmation.ts')
    const i = src.indexOf('if (!result.messageId) {')
    expect(src.slice(i, i + 900)).toContain('await recordUnknownOutcome(args, email, phone, unitKey,')
    expect(src).toContain("if (cur.exists) txn.update(regRef, { whatsappStatus: 'unknown', whatsappFailureReason: reason })")
    expect(src.match(/await recordUnknownOutcome\(/g)).toHaveLength(2)   // timeout + no wamid
  })
  it('certificate: the deterministic unknown row is written and the hold is kept', () => {
    const src = code('lib/certificates/whatsapp.ts')
    const i = src.indexOf('if (!result.messageId) {')
    expect(i).toBeGreaterThan(-1)
    expect(src.slice(i, i + 700)).toContain("doc(unknownLogId(unitKey)).set(")
    expect(src.slice(i, i + 700)).not.toMatch(/giveBack|releaseWhatsAppFunding/)
  })
  it('manual retry: reported as unknown (never delivered / failed), status unknown, hold kept', () => {
    const src = code('lib/email-logs/whatsappRetry.ts')
    const i = src.indexOf('if (!result.messageId) {')
    const block = src.slice(i, i + 500)
    expect(block).toContain("recordStatus(args.registrationId, 'unknown', { reason: error })")
    expect(block).toContain("return { ok: false, reason: 'send_unknown'")
    expect(block).not.toMatch(/giveBack/)
  })
  it('an unknown confirmation is never retried automatically (the retry requires explicit confirmation)', () => {
    expect(code('lib/email-logs/whatsappRetry.ts')).toContain("if (reg.whatsappStatus === 'unknown' && opts?.confirmUnknownDelivery !== true) {")
  })
})

describe('D2 · approval WhatsApp reuses the billed, idempotent sender', () => {
  const src = code('lib/registrations/approvalWhatsApp.ts')
  it('only for a CONFIRMED registration, through sendWhatsAppConfirmation (verified confirmation template)', () => {
    // RD-B11 D2 — checked in the transactional claim (queued → sending); not confirmed ⇒ nothing sent.
    expect(src).toContain("if (reg.status !== 'confirmed') {")
    expect(src).toContain("return { claim: 'claimed' as const, reg }")
    // RD-B11 verification pass — the args are built once (shared with the unknown-outcome writer).
    expect(src).toContain('const outcome = await sendWhatsAppConfirmation(args, { teamDeadlineMs: opts.deadlineMs })')
    expect(src).toContain('ticketCode:   reg.ticketCode,')
    expect(src).not.toMatch(/REGISTRATION_APPROVED|REGISTRATION_REJECTED|registration_rejected/)
  })
  it('no rejection WhatsApp is sent anywhere (its template is unverified)', () => {
    for (const p of ['app/api/organizer/registrations/[registrationId]/reject/route.ts', 'app/api/organizer/registrations/bulk-reject/route.ts', 'lib/registrations/sendRejectionEmail.ts']) {
      expect(code(p), p).not.toMatch(/sendWhatsApp|getMetaProvider|sendTemplate/)
    }
  })
})

describe('policy unchanged', () => {
  it('prepaid price 20 paise + 18% GST; legacy balance funds no new message', () => {
    expect(code('lib/licensing/serviceAllowances.ts')).toContain("whatsapp:     { enabled: true, unitPricePaise: 20,  gstRatePercent: 18,")
    expect(code('lib/communications/capacity.ts')).toContain('export const LEGACY_BALANCE_FUNDS_NEW_WHATSAPP = false')
  })
  // Phase 5F.2 (documented correction) — the event-cancellation WhatsApp switch is a fourth service FLAG and follows the
  // reviewed draft at approval like the other three; still flags only (no price, pass, quantity or balance).
  it('approval copies only the service switches, in the approval transaction', () => {
    const src = code('lib/events/lifecycle.ts')
    expect(src).toContain("export const APPROVAL_SYNCED_SERVICE_FLAGS = ['whatsappEnabled', 'certEnabled', 'smsEnabled', 'whatsappCancellationEnabled'] as const")
    expect(src).toContain("if (typeof v === 'boolean') eventUpdate[`pricing.${flag}`] = v")
  })
})
