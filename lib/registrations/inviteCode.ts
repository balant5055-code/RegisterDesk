// RD-PRIVREG-01 · the EVENT-WIDE invite code (accessControl.type === 'invite_code') — the one pure rule.
//
// Used by the form pre-check (validate-invite-code), /submit, create-order, createRegistration and
// payment settlement, always against the event document the caller has just read. (The Invite Only
// pass's OWN code is a separate rule: lib/passes/passAccess · checkPassInvite.)
//
// ═══ TIME ════════════════════════════════════════════════════════════════════
// "Code Expiry" is a DATE the organizer picks; the code works through the END of that day in the
// EVENT's timezone. It used to be parsed as `new Date('YYYY-MM-DD')` — 00:00 UTC, i.e. 05:30 IST on
// the very day it should still work. Times are compared as local date-times in the event timezone
// (lib/registrations/salesWindow, the registration gate's own method), so a 23- or 25-hour day at a
// daylight-saving change needs no offset arithmetic. "Expire after event start" uses the same clock.
//
// PURE: no I/O. The code is a secret — never log it or put it in a response, a page or an email.

import { nowLocalInTz, windowKey } from './salesWindow'
import { eventTimezone } from '@/lib/pricing/earlyBird'

interface InviteCodeConfig {
  code?:             unknown
  caseSensitive?:    unknown
  expiresAt?:        unknown   // 'YYYY-MM-DD' or ''
  maxUses?:          unknown   // the builder stores a numeric string, '' = unlimited
  oneUsePerEmail?:   unknown
  expireAfterStart?: unknown
}

/** The parts of an event document these rules read. */
export interface InviteCodeEvent {
  accessControl?: unknown
  eventDetails?:  unknown
}

const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?$/

/** The stored invite-code settings, or null when the event does not use an invite code. */
function inviteCodeConfig(event: InviteCodeEvent | null | undefined): InviteCodeConfig | null {
  const ac = event?.accessControl as { type?: unknown; inviteCode?: unknown } | null | undefined
  if (ac?.type !== 'invite_code') return null
  return (ac.inviteCode ?? {}) as InviteCodeConfig
}

export function eventRequiresInviteCode(event: InviteCodeEvent | null | undefined): boolean {
  return inviteCodeConfig(event) !== null
}

/** True once the code's own expiry has passed. No expiry (or an unreadable one) never expires. */
function pastExpiry(expiresAt: unknown, nowLocal: string, now: Date): boolean {
  const value = typeof expiresAt === 'string' ? expiresAt.trim() : ''
  if (!value) return false
  if (LOCAL_DATE_TIME.test(value)) return nowLocal > windowKey(value, 'end')
  const instant = new Date(value).getTime()          // a value with an explicit offset / Z is an instant
  return !Number.isNaN(instant) && now.getTime() > instant
}

/** True from the event's start. No start time ⇒ from the start of that day; no start date ⇒ never. */
function pastEventStart(event: InviteCodeEvent | null | undefined, nowLocal: string): boolean {
  const schedule = (event?.eventDetails as { schedule?: { startDate?: unknown; startTime?: unknown } } | null | undefined)?.schedule
  const date = typeof schedule?.startDate === 'string' ? schedule.startDate.trim().slice(0, 10) : ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const time = typeof schedule?.startTime === 'string' ? schedule.startTime.trim().slice(0, 5) : ''
  return nowLocal >= windowKey(/^\d{2}:\d{2}$/.test(time) ? `${date}T${time}` : date, 'start')
}

/**
 * The code itself and its time limits. Events with no invite code are always valid. The use limits
 * (maximum uses, one use per email) need stored state: lib/registrations/inviteCodeUse.
 */
export function validateInviteCode(
  event:        InviteCodeEvent | null | undefined,
  providedCode: string,
  now:          Date = new Date(),
): { valid: true } | { valid: false; error: string } {
  const cfg = inviteCodeConfig(event)
  if (!cfg) return { valid: true }

  // Configured as invite_code but no code stored — block registration
  if (typeof cfg.code !== 'string' || !cfg.code) {
    return { valid: false, error: 'This event is not accepting registrations.' }
  }

  const matches = cfg.caseSensitive
    ? cfg.code === providedCode
    : cfg.code.toLowerCase() === providedCode.toLowerCase()
  if (!matches) return { valid: false, error: 'Invalid invite code. Please check and try again.' }

  const nowLocal = nowLocalInTz(eventTimezone(event) ?? 'UTC', now)
  if (pastExpiry(cfg.expiresAt, nowLocal, now) || (cfg.expireAfterStart === true && pastEventStart(event, nowLocal))) {
    return { valid: false, error: 'This invite code has expired.' }
  }
  return { valid: true }
}

export interface InviteUseLimits {
  /** null = unlimited. */
  maxUses:        number | null
  oneUsePerEmail: boolean
  /** The configured code, for deriving its use records. Never leaves the server. */
  code:           string
}

/** The use limits in force, or null when the event has no usable invite code. */
export function inviteUseLimits(event: InviteCodeEvent | null | undefined): InviteUseLimits | null {
  const cfg = inviteCodeConfig(event)
  if (!cfg || typeof cfg.code !== 'string' || !cfg.code) return null
  const raw = typeof cfg.maxUses === 'string' ? cfg.maxUses.trim() : cfg.maxUses
  const n   = raw === '' || raw === null || raw === undefined ? NaN : Number(raw)
  return {
    maxUses:        Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null,
    oneUsePerEmail: cfg.oneUsePerEmail === true,
    code:           cfg.code,
  }
}
