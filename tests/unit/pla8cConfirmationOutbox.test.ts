// PL-A8C — free-registration + approval confirmations on the durable attendee outbox: pure helpers + source contracts.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: () => ({}) }) }, adminAuth: {} }))
import { readAttendeeAudience, confirmationOutboxId, attendeeOutboxDoc } from '@/lib/notifications/attendeeOutbox'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const REG = src('lib/firebase/firestore/registrations.ts')
const fnOf = (s: string, start: string, end: string) => s.slice(s.indexOf(start), s.indexOf(end, s.indexOf(start)))

describe('the approval notification kind', () => {
  it('is a deliverable, references-only audience under the SAME confirmation id', () => {
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'registration_approved', registrationId: 'r1' }))
      .toEqual({ kind: 'attendee', notification: 'registration_approved', registrationId: 'r1' })
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'registration_approved' })).toBeNull()
    expect(confirmationOutboxId('r1')).toBe('reg_confirm_r1')
    const d = attendeeOutboxDoc({ kind: 'attendee', notification: 'registration_approved', registrationId: 'r1' })
    expect(Object.keys(d.audience as object).sort()).toEqual(['kind', 'notification', 'registrationId'])
  })
})

describe('createRegistration — opt-in staging inside the registration transaction', () => {
  const fn = fnOf(REG, 'export async function createRegistration(', '// ─── Ownership resolution')
  it('reads the message before any write, only when opted in and not pending', () => {
    const read = fn.indexOf('const confirmOutboxSnap = input.stageConfirmationEmail && input.approvalMode !== \'manual\'')
    expect(read).toBeGreaterThan(0)
    expect(read).toBeLessThan(fn.indexOf('txn.set('))
  })
  it('stages only for a confirmed registration, right after the registration write, with the idempotent replay thrown first', () => {
    expect(fn).toMatch(/txn\.set\(regRef, regDoc\)[\s\S]{0,700}if \(!isPending && confirmOutboxSnap\) \{\n\s+stageAttendeeNotification\(txn, confirmationOutboxId\(registrationId\), confirmOutboxSnap,/)
    expect(fn.indexOf('throw new IdempotencyHitError')).toBeLessThan(fn.indexOf('stageAttendeeNotification('))
  })
  it('the F-01 deletion-gate read batch is untouched', () => {
    expect(fn).toContain('...claimReads, deletionGate ? txn.get(deletionGate) : Promise.resolve(null)])')
  })
})

describe('approveRegistration — staged with the confirmation', () => {
  const fn = fnOf(REG, 'export async function approveRegistration(', '\n}\n')
  it('reads the message with the registration, refuses a non-pending one before any write, stages after the confirm write', () => {
    expect(fn).toContain('const [regSnap, confirmOutboxSnap] = await Promise.all([txn.get(regRef), txn.get(confirmRef)])')
    expect(fn.indexOf("throw new NotPendingError()")).toBeLessThan(fn.indexOf('txn.update(regRef'))
    expect(fn).toMatch(/approvalWhatsAppState: 'queued',[\s\S]{0,700}stageAttendeeNotification\(txn, confirmRef\.id, confirmOutboxSnap,\n\s+\{ kind: 'attendee', notification: 'registration_approved', registrationId \}\)/)
  })
  it('rejection never stages one', () => {
    expect(fnOf(REG, 'export async function rejectRegistration(', '\n}\n')).not.toMatch(/stageAttendeeNotification|attendeeOutbox/)
  })
})

describe('routes deliver the staged message; no inline / fire-and-forget confirmation remains', () => {
  it('submit opts in and delivers through the outbox', () => {
    const s = src('app/api/registrations/submit/route.ts')
    expect(s).toContain('stageConfirmationEmail: true,')
    expect(s).toMatch(/deliverAttendeeNow\(confirmationOutboxId\(result\.registrationId\)\)/)
    expect(s).not.toMatch(/sendConfirmationEmail\(/)
  })
  it('single approve + bulk approve schedule delivery; neither sends the email itself', () => {
    const one = src('app/api/organizer/registrations/[registrationId]/approve/route.ts')
    expect(one).toContain('scheduleAttendeeDelivery(confirmationOutboxId(registrationId))')
    expect(one).not.toMatch(/sendApprovalEmail\(/)
    const bulk = src('app/api/organizer/registrations/bulk-approve/route.ts')
    expect(bulk).toContain('scheduleAttendeeDelivery(...eligible.map(e => confirmationOutboxId(e.id)))')
    expect(bulk).not.toMatch(/sendBulkApprovalEmails|notificationEngine\.send/)
  })
  it('walk-in and import do not opt in (they never sent a confirmation)', () => {
    expect(src('app/api/checkin/walkin/route.ts')).not.toContain('stageConfirmationEmail')
    expect(src('lib/registrations/importJob.ts')).not.toContain('stageConfirmationEmail')
  })
  it('the approval delivery renders the approval template and leaves WhatsApp to the approval queue', () => {
    const d = src('lib/notifications/attendeeDelivery.ts')
    expect(d).toMatch(/if \(a\.notification === 'registration_approved'\) return sendApprovalEmailOutcome\(a\.registrationId\)/)
    expect(d.indexOf("if (a.notification === 'registration_approved')")).toBeLessThan(d.indexOf('sendConfirmationWhatsApp(args)'))
  })
})
