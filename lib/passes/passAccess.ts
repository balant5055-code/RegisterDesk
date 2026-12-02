// RD-PASS-ACCESS — the ONE rule for who may SEE a pass and who may REGISTER for it.
//
// Three visibility modes (the pass builder's "Pass Visibility"):
//   public       anyone can discover and book.
//   private      hidden from every public listing; anyone holding the direct link
//                (/events/{slug}/register?passId={id}) may register, subject to the normal gate.
//   invite_only  hidden from every public listing AND the attendee must enter the pass's own invite
//                code. The pass id alone NEVER grants access (S-2). A pass with no code configured
//                refuses every public registration until the organizer sets one (owner, 2026-12-01).
//
// Discoverability (isPubliclyListedPass) and authorization (checkPassInvite) are separate questions.
// The event-wide invite code (accessControl.inviteCode, validateInviteCode) is unchanged and still
// applies on top: an Invite Only pass on an invite-code event needs both codes.
//
// PURE: no I/O. `inviteCode` is a server-only secret — never copy it into page props, client
// payloads or API responses (publicPass() and extractPasses() are allow-lists and leave it out).

export type PassVisibilityMode = 'public' | 'private' | 'invite_only'

interface PassLike {
  status?:     unknown
  name?:       unknown
  visibility?: unknown
  inviteCode?: unknown
}

/** Anything other than the two hidden modes is public — exactly the rule the event page always applied. */
export function passVisibilityMode(p: PassLike | null | undefined): PassVisibilityMode {
  const v = p?.visibility
  return v === 'private' || v === 'invite_only' ? v : 'public'
}

/**
 * G-4 — the ONE "is this pass switched on" rule, the registration gate's: only an explicit
 * `status: 'inactive'` switches a pass off. (The register page used to require `status === 'active'`
 * exactly, so a pass stored without a status was listed on the event page but "not found" on click.)
 */
export function isPassActive(p: PassLike | null | undefined): boolean {
  return !!p && p.status !== 'inactive'
}

const named = (p: PassLike) => typeof p.name === 'string' && p.name.trim().length > 0

/** May this pass appear in ANY public listing (event page, register picker / switcher, discovery prices)? */
export function isPubliclyListedPass(p: PassLike | null | undefined): boolean {
  return !!p && isPassActive(p) && named(p) && passVisibilityMode(p) === 'public'
}

/** An active, named pass hidden from listings (private or invite only). */
export function isHiddenPass(p: PassLike | null | undefined): boolean {
  return !!p && isPassActive(p) && named(p) && passVisibilityMode(p) !== 'public'
}

/** Normalised form of a code: trimmed, case-insensitive. */
export function normalizePassInviteCode(code: unknown): string {
  return typeof code === 'string' ? code.trim().toUpperCase() : ''
}

export const PASS_INVITE_CODE_MIN_LENGTH = 6
export const PASS_INVITE_CODE_MAX_LENGTH = 64
const CODE_SHAPE = /^[A-Z0-9_-]+$/

/** Organizer-side validation of a code being SAVED (null = acceptable). */
export function passInviteCodeProblem(code: unknown): string | null {
  const c = normalizePassInviteCode(code)
  if (!c) return 'Set an invite code for this Invite Only pass.'
  if (c.length < PASS_INVITE_CODE_MIN_LENGTH) return `Use at least ${PASS_INVITE_CODE_MIN_LENGTH} characters.`
  if (c.length > PASS_INVITE_CODE_MAX_LENGTH) return `Use at most ${PASS_INVITE_CODE_MAX_LENGTH} characters.`
  if (!CODE_SHAPE.test(c)) return 'Use letters, numbers, hyphens or underscores only.'
  return null
}

/** Does this pass have a usable invite code configured? (Organizer surfaces show a boolean, never the value.) */
export function passInviteConfigured(p: PassLike | null | undefined): boolean {
  return !!p && passInviteCodeProblem(p.inviteCode) === null
}

export type PassInviteCheck =
  | { ok: true }
  | { ok: false; reason: 'PASS_INVITE_REQUIRED' | 'PASS_INVITE_INVALID' | 'PASS_INVITE_NOT_CONFIGURED'; error: string }

export const PASS_INVITE_MESSAGES = {
  PASS_INVITE_REQUIRED:       'This pass is by invitation only. Enter the invite code you were given.',
  PASS_INVITE_INVALID:        'That invite code is not valid for this pass.',
  PASS_INVITE_NOT_CONFIGURED: 'This pass is by invitation only and is not accepting registrations yet.',
} as const

/** Length-then-constant-time comparison (no Node import: this module is also used by client components). */
function sameCode(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/**
 * S-2 — server-side authorization for ONE pass. Public and Private passes need nothing here.
 * Invite Only: the provided code must equal the pass's configured code; a pass with no valid code
 * configured fails CLOSED. Enforced by submit, create-order, payment settlement and waitlist join.
 */
export function checkPassInvite(pass: PassLike | null | undefined, provided: unknown): PassInviteCheck {
  if (passVisibilityMode(pass) !== 'invite_only') return { ok: true }
  if (!passInviteConfigured(pass)) {
    return { ok: false, reason: 'PASS_INVITE_NOT_CONFIGURED', error: PASS_INVITE_MESSAGES.PASS_INVITE_NOT_CONFIGURED }
  }
  const given = normalizePassInviteCode(provided)
  if (!given) return { ok: false, reason: 'PASS_INVITE_REQUIRED', error: PASS_INVITE_MESSAGES.PASS_INVITE_REQUIRED }
  if (!sameCode(given, normalizePassInviteCode(pass!.inviteCode))) {
    return { ok: false, reason: 'PASS_INVITE_INVALID', error: PASS_INVITE_MESSAGES.PASS_INVITE_INVALID }
  }
  return { ok: true }
}

/**
 * S-1 — the passes a registration page may show: every publicly listed pass, plus the ONE pass the
 * visitor's link names (a Private / Invite Only pass reached by its direct link). No other hidden
 * pass is ever included. Order is preserved.
 */
export function registrationPagePasses<T extends PassLike & { id?: unknown }>(passes: T[], selectedPassId: string | null | undefined): T[] {
  return passes.filter(p => isPubliclyListedPass(p) || (!!selectedPassId && p.id === selectedPassId && isPassActive(p) && named(p)))
}
