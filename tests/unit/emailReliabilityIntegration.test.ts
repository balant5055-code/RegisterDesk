// INTEGRATION (Email Reliability × Combined Release) — the approved decisions as pure rules and source contracts:
// the Registration Confirmations default / legacy / OFF / paid / complimentary matrix, its info explanation, the walk-in
// merge (confirmation staged on success only, never on an idempotent replay) and the Combined Release OTP precedence.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { confirmationPreferenceSkip, confirmationSkipReason } from '@/lib/registrations/confirmationEligibility'
import { decideWalkinPayment } from '@/lib/checkin/walkinPayment'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

describe('Registration Confirmations — default, legacy, OFF, paid, complimentary', () => {
  const comp = decideWalkinPayment({ pricePaise: 50_000, mode: 'complimentary', canComp: true, reason: 'Sponsor guest' })
  const cash = decideWalkinPayment({ pricePaise: 50_000, mode: 'cash', canComp: false, reason: null })
  const free = decideWalkinPayment({ pricePaise: 0, mode: 'free', canComp: false, reason: null })
  const asReg = (p: typeof comp) => {
    if (!p.ok) throw new Error('payment refused')
    return { amount: p.amountPaise, paymentStatus: p.paymentStatus, paymentMethod: p.paymentMethod }
  }
  it('a complimentary walk-in is a FREE registration (no payment collected)', () => {
    expect(asReg(comp)).toMatchObject({ amount: 0, paymentStatus: 'not_required', paymentMethod: 'complimentary' })
  })
  it('default ON and legacy (nothing saved): every walk-in kind is confirmed', () => {
    for (const p of [free, comp, cash]) {
      expect(confirmationPreferenceSkip(undefined, asReg(p))).toBeNull()
      expect(confirmationPreferenceSkip({}, asReg(p))).toBeNull()
      expect(confirmationPreferenceSkip({ sendRegistrationConfirmation: true }, asReg(p))).toBeNull()
    }
  })
  it('explicit OFF: free and complimentary suppressed; paid ALWAYS sent', () => {
    const off = { sendRegistrationConfirmation: false }
    expect(confirmationPreferenceSkip(off, asReg(free))).toBe('organizer_disabled_confirmations')
    expect(confirmationPreferenceSkip(off, asReg(comp))).toBe('organizer_disabled_confirmations')
    expect(confirmationPreferenceSkip(off, asReg(cash))).toBeNull()
  })
  it('the setting never blocks the registration itself: a complimentary walk-in remains confirmation-eligible', () => {
    expect(confirmationSkipReason({ status: 'confirmed', ...asReg(comp), ticketCode: 'T', eventSlug: 'e', organizerUid: 'o', attendee: { email: 'a@b.co' } })).toBeNull()
  })
  it('the setting defaults to ON in the API and the page (no new field, nothing written for existing accounts)', () => {
    expect(src('app/api/organizer/settings/route.ts')).toContain("sendRegistrationConfirmation: (d.communications as Record<string, boolean> | undefined)?.sendRegistrationConfirmation ?? true,")
    expect(src('app/(dashboard)/dashboard/settings/page.tsx')).toContain('const [commReg,  setCommReg]  = useState(true)')
  })
})

describe('the info explanation beside Registration Confirmations', () => {
  const page = src('app/(dashboard)/dashboard/settings/page.tsx')
  it('shows the approved text through the shared InfoTip (hover, keyboard focus, tap), on that toggle only', () => {
    expect(page).toContain("'Controls automatic confirmation emails for free registrations, including complimentary walk-ins. ' +")
    expect(page).toContain("'Paid registration confirmations and tickets are always sent.'")
    expect(page).toContain("info={{ label: 'About registration confirmations', text: REGISTRATION_CONFIRMATIONS_INFO }}")
    expect(page.match(/info=\{\{/g)).toHaveLength(1)
    expect(page).toContain('{info && <InfoTip label={info.label} align="start">{info.text}</InfoTip>}')
  })
  it('InfoTip opens on hover, focus and click/tap, closes on Escape, and names itself for assistive tech', () => {
    const tip = src('components/wallet/InfoTip.tsx')
    for (const s of ['onMouseEnter={() => setOpen(true)}', 'onFocus={() => setOpen(true)}', 'onClick={() => setOpen(o => !o)}', "if (e.key === 'Escape') setOpen(false)", 'aria-label={label}', 'role="tooltip"']) {
      expect(tip).toContain(s)
    }
  })
})

describe('the walk-in merge', () => {
  const w = src('app/api/checkin/walkin/route.ts')
  it('keeps the Combined Release route (payment decision, audit + history in the transaction, idempotency) and adds the staged confirmation', () => {
    for (const s of ['decideWalkinPayment({', 'auditOnCreate: {', 'checkInHistoryOnCreate: {', "...(idempotencyKey ? { idempotencyKey: `walkin_${idempotencyKey}` } : {}),", 'stageConfirmationEmail: true,']) {
      expect(w).toContain(s)
    }
  })
  it('delivers on the success path only — never from the idempotent-replay branch', () => {
    const success = w.indexOf('scheduleAttendeeDelivery(confirmationOutboxId(result.registrationId))')
    const replay = w.indexOf('if (err instanceof IdempotencyHitError) {')
    expect(success).toBeGreaterThan(0)
    expect(success).toBeLessThan(replay)
    expect(w.slice(replay).includes('scheduleAttendeeDelivery')).toBe(false)
  })
})

describe('OTP precedence', () => {
  it('the attendee OTP route is the Combined Release\'s hardened one (shared limits, atomic issuance, deferred send, auth log)', () => {
    const o = src('app/api/attendee/auth/request-otp/route.ts')
    // Attendee Auth Batch E (G2) — the deferred issuance also carries the (optional, validated) event slug.
    for (const s of ["consumeSharedLimit({ scope: 'attendee-otp-request-ip-minute'", 'issueAttendeeOtp(normalized, ip, { eventSlug })', 'after(() => issueOtpIfEligible(normalized, ip, eventSlug))', 'writeAttendeeAuthEmailLog(']) {
      expect(o).toContain(s)
    }
    expect(o).not.toMatch(/runAfterResponse|lastSentAt: new Date\(0\)/)
  })
})
