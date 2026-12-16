// RD-PRIVREG-01 · how often the event-wide invite code has been used — "Max Uses" and "one use per
// email", enforced where the registration is written.
//
// ═══ WHERE THE TRUTH LIVES ═══════════════════════════════════════════════════
// Two documents in `registrationClaims` (server-only in firestore.rules, like the email / phone claims):
//   {slug}_invite_uses_{codeKey}     { uses }                     one per code
//   {slug}_invite_email_{emailKey}   { registrationId, codeKey }  one per email
// They are read and written in the SAME transaction as the registration (createRegistration for free
// passes, settleCapturedRegistration for paid), so a use exists if and only if its registration does,
// and two people racing for the last use conflict on the counter: one commits, the other re-reads and
// is refused. The counter is read only when a maximum is set — an unlimited code keeps it out of the
// read set (a blind increment), exactly as createRegistration treats the capacity counter.
//
// ═══ WHAT COUNTS AS A USE ════════════════════════════════════════════════════
// One self-registration (a team booking is one). Pending registrations count. A retry with the same
// idempotency key returns the first registration and uses nothing. Cancelling frees the EMAIL to
// register again (as it frees the per-email registration claim) but does not give the use back (as a
// cancelled registration does not give a coupon use back). A new code starts from zero.
// Not restoring the use is the owner's confirmed policy, not an omission: docs/RD-PRIVREG-01.md.

import { createHash } from 'node:crypto'
import { FieldValue, type DocumentReference, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { inviteUseLimits, validateInviteCode, type InviteCodeEvent } from './inviteCode'

export type InviteRefusalReason = 'INVITE_CODE_INVALID' | 'INVITE_CODE_EXHAUSTED' | 'INVITE_CODE_ALREADY_USED'

const USE_MESSAGES = {
  INVITE_CODE_EXHAUSTED:    'This invite code has reached its maximum number of uses.',
  INVITE_CODE_ALREADY_USED: 'This email address has already registered with this invite code.',
} as const

export interface InviteRefusal { reason: InviteRefusalReason; error: string; status: 403 | 409 }

/** Thrown inside the registration transaction: nothing is written. */
export class InviteCodeRefusedError extends Error {
  constructor(public readonly refusal: InviteRefusal) {
    super(refusal.error)
    this.name = 'InviteCodeRefusedError'
  }
}

const refuse = (reason: keyof typeof USE_MESSAGES): InviteRefusal => ({ reason, error: USE_MESSAGES[reason], status: 409 })
const digest = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 32)
/** The one email form every registration path stores: trimmed and lower-cased. */
const normalizeEmail = (email: string) => email.trim().toLowerCase()

const claims = () => adminDb.collection('registrationClaims')
// Lower-cased whatever the case rule, so switching "case sensitive" on or off never resets the count.
const codeKeyOf = (code: string) => digest(code.toLowerCase())
const usesRefOf = (slug: string, codeKey: string) => claims().doc(`${slug}_invite_uses_${codeKey}`)
/** The per-email record. Hashed: an email may contain characters a document id cannot. */
export const inviteEmailClaimRef = (slug: string, email: string): DocumentReference =>
  claims().doc(`${slug}_invite_email_${digest(normalizeEmail(email))}`)

export interface InviteUsePlan {
  slug:       string
  codeKey:    string
  usesRef:    DocumentReference
  emailRef:   DocumentReference
  /** False when this email already holds the record for this code (only possible with the rule off). */
  claimEmail: boolean
}

type Read = (ref: DocumentReference) => Promise<DocumentSnapshot>

/** Reads the use records and decides. No writes; works inside or outside a transaction. */
async function decide(
  read: Read, slug: string, event: InviteCodeEvent | null | undefined, email: string,
): Promise<{ plan: InviteUsePlan | null; refusal: InviteRefusal | null }> {
  const limits = inviteUseLimits(event)
  if (!limits) return { plan: null, refusal: null }
  const codeKey  = codeKeyOf(limits.code)
  const usesRef  = usesRefOf(slug, codeKey)
  const emailRef = inviteEmailClaimRef(slug, email)
  const [emailSnap, usesSnap] = await Promise.all([
    read(emailRef),
    limits.maxUses === null ? Promise.resolve(null) : read(usesRef),
  ])

  const usedByEmail = emailSnap.exists && emailSnap.get('codeKey') === codeKey
  const plan: InviteUsePlan = { slug, codeKey, usesRef, emailRef, claimEmail: !usedByEmail }
  if (limits.oneUsePerEmail && usedByEmail) return { plan, refusal: refuse('INVITE_CODE_ALREADY_USED') }
  if (limits.maxUses !== null) {
    const used = usesSnap?.get('uses')
    if ((typeof used === 'number' ? used : 0) >= limits.maxUses) return { plan, refusal: refuse('INVITE_CODE_EXHAUSTED') }
  }
  return { plan, refusal: null }
}

/**
 * READ PHASE of the registration transaction: the code, its time limits and its use limits, all against
 * the event document THIS transaction read. Throws InviteCodeRefusedError; null = no invite code applies.
 */
export async function readInviteUse(
  txn: Transaction, slug: string, event: InviteCodeEvent | null | undefined, email: string, code: string,
): Promise<InviteUsePlan | null> {
  const valid = validateInviteCode(event, code)
  if (!valid.valid) throw new InviteCodeRefusedError({ reason: 'INVITE_CODE_INVALID', error: valid.error, status: 403 })
  const { plan, refusal } = await decide(ref => txn.get(ref), slug, event, email)
  if (refusal) throw new InviteCodeRefusedError(refusal)
  return plan
}

/** WRITE PHASE: record the use with the registration it belongs to. */
export function stageInviteUse(txn: Transaction, plan: InviteUsePlan | null, registrationId: string): void {
  if (!plan) return
  txn.set(plan.usesRef, {
    eventSlug: plan.slug, uses: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true })
  if (plan.claimEmail) {
    txn.set(plan.emailRef, {
      registrationId, eventSlug: plan.slug, codeKey: plan.codeKey, createdAt: FieldValue.serverTimestamp(),
    })
  }
}

/**
 * Before a payment order exists: would this use be refused right now? Avoids charging someone whose
 * registration cannot be completed; the settlement transaction remains the authority.
 */
export async function inviteUseRefusal(
  slug: string, event: InviteCodeEvent | null | undefined, email: string,
): Promise<InviteRefusal | null> {
  return (await decide(ref => ref.get(), slug, event, email)).refusal
}

/** For the form's code check (no email is known yet): has the code reached its maximum? */
export async function inviteCodeExhausted(slug: string, event: InviteCodeEvent | null | undefined): Promise<InviteRefusal | null> {
  const limits = inviteUseLimits(event)
  if (!limits || limits.maxUses === null) return null
  const used = (await usesRefOf(slug, codeKeyOf(limits.code)).get()).get('uses')
  return (typeof used === 'number' ? used : 0) >= limits.maxUses ? refuse('INVITE_CODE_EXHAUSTED') : null
}
