// EMAIL-REL-4 — the TWO one-time organizer onboarding reminders. Server-only.
//
//   verify   — 24 h after signup, the organizer's email is still unverified        (id onb_verify_{uid})
//   publish  — 30 days after email verification, no event submitted or published   (id onb_publish_{uid})
//
// Each is sent AT MOST ONCE per account, ever. Nothing here repeats, and there is no other reminder.
//
// ═══ HOW WORK IS FOUND (no write to the signup / OTP code) ═══════════════════════════════════════════════
// A reminder is due when its ANCHOR (users.createdAt / users.verification.email.verifiedAt) plus its delay has
// passed. The cron walks each anchor in ascending order from a persisted cursor (system/onboardingReminders), a
// bounded page at a time: a single-field range + document-id order (indexed automatically), so pagination is
// stable and every account is visited once as the window moves forward.
//
//   • NO BACKFILL: the first ENABLED run records `floorMs`; an account whose reminder fell due before that is
//     never reminded by the cron. (A backfill is a separate, approved operation — assessOnboardingBackfill is the
//     read-only count for it.)
//   • NO LATE CATCH-UP: a reminder more than LATENESS past due (an outage, a period with the switch off) is
//     skipped, not sent weeks late.
//
// ═══ EXACTLY ONCE ═══════════════════════════════════════════════════════════════════════════════════════
// Eligibility is decided INSIDE a transaction that re-reads the account (and, for publish, the organizer's events
// and drafts) and the message document, then stages the outbox message AND marks users.onboardingNudges.<kind>
// together. Two cron runs racing on one account: one commits, the other's transaction re-reads the mark and
// stages nothing. The message id is stable (create-only), so a retry can never create a second reminder.
//
// ═══ RE-CHECKED AT DELIVERY ═════════════════════════════════════════════════════════════════════════════
// lib/notifications/organizerNoticeDelivery re-runs the same rules (atDelivery) on the account as it is THEN —
// including the Firebase Auth email_verified flag — so a verification completed, an event submitted, or a
// suspension/ban/deletion between staging and sending settles the message 'skipped'. A failed send stays on the
// outbox's ordinary retry. The address is resolved at delivery (the account's current email).
//
// ═══ THE SWITCH ═════════════════════════════════════════════════════════════════════════════════════════
// featureFlags.organizerOnboardingReminders (Business Configuration; DEFAULT OFF; Super Admin only). Off: no new
// reminder is staged. A message ALREADY staged (minutes before the switch was turned off) is still delivered if
// the account still qualifies — it is a committed, individually re-checked message, not a future reminder.

import { FieldPath, FieldValue, Timestamp, type Transaction } from 'firebase-admin/firestore'
import { adminDb, adminAuth } from '@/lib/firebase/admin'
import { resolveAccountStatus } from '@/lib/admin/organizerTypes'
import { isStaffEmail } from '@/lib/staff/types'
import { ORGANIZER_ROLE } from '@/lib/organizer/identity'
import { emailShell, escHtml } from '@/lib/email/templates/base'
import { organizerNoticeRef, stageOrganizerNotice, scheduleOrganizerNotice, type OrganizerNoticeInput } from '@/lib/notifications/organizerNotice'

export type OnboardingKind = 'verify' | 'publish'
export const ONBOARDING_STATE_DOC = 'system/onboardingReminders'
const HOUR = 3_600_000, DAY = 24 * HOUR
export const ONBOARDING_DELAY_MS: Record<OnboardingKind, number>    = { verify: DAY, publish: 30 * DAY }
/** A reminder this far past due is not sent (no catch-up after an outage or a period switched off). */
export const ONBOARDING_LATENESS_MS: Record<OnboardingKind, number> = { verify: 3 * DAY, publish: 14 * DAY }
const ANCHOR_FIELD: Record<OnboardingKind, string> = { verify: 'createdAt', publish: 'verification.email.verifiedAt' }

export const onboardingOutboxId = (kind: OnboardingKind, uid: string) => `onb_${kind}_${uid.replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, 200)

type Rec = Record<string, unknown>
const ms = (v: unknown): number | null => {
  const d = (v as { toMillis?: () => number } | null)?.toMillis?.()
  return typeof d === 'number' && Number.isFinite(d) ? d : null
}

/** Pure: Firestore's own record of the email verification. */
export function firestoreEmailVerified(u: Rec): boolean {
  return u.emailVerified === true || (u.verification as { email?: { verified?: unknown } } | undefined)?.email?.verified === true
}
/** Pure: the anchors. */
export const signupAtMs   = (u: Rec) => ms(u.createdAt)
export const verifiedAtMs = (u: Rec) => ms((u.verification as { email?: { verifiedAt?: unknown } } | undefined)?.email?.verifiedAt)

/** Pure: the account-level rules shared by both reminders (role, staff, moderation, deletion, already nudged). */
function accountSkip(u: Rec | null, kind: OnboardingKind, atDelivery: boolean): string | null {
  if (!u) return 'account_deleted'
  if (u.role !== ORGANIZER_ROLE) return 'not_organizer'
  if (isStaffEmail(typeof u.email === 'string' ? u.email : '')) return 'staff_account'
  if (u.deletedAt || u.deleted === true || u.accountStatus === 'deleted') return 'account_deleted'
  const status = resolveAccountStatus(u.accountStatus)
  if (status === 'suspended' || status === 'banned') return `account_${status}`
  if (!atDelivery && (u.onboardingNudges as Record<string, unknown> | undefined)?.[kind]) return 'already_sent'
  return null
}

/**
 * Pure: may the VERIFY reminder be sent? `authVerified` is Firebase Auth's email_verified (null = no Auth user:
 * deleted). Firestore says unverified but Auth says verified → the Firestore record is stale (the OTP route updates
 * both): never remind — reported as 'auth_verified_mismatch'.
 */
export function verifyReminderSkip(u: Rec | null, nowMs: number, authVerified: boolean | null, atDelivery = false): string | null {
  const a = accountSkip(u, 'verify', atDelivery)
  if (a || !u) return a ?? 'account_deleted'
  const pending = u.accountStatus === 'pending' || (u.accountStatus == null && !firestoreEmailVerified(u))
  if (firestoreEmailVerified(u) || !pending) return 'already_verified'
  if (authVerified === null) return 'account_deleted'
  if (authVerified) return 'auth_verified_mismatch'
  if (atDelivery) return null
  const at = signupAtMs(u)
  if (at === null) return 'missing_signup_time'
  return nowMs - at >= ONBOARDING_DELAY_MS.verify ? null : 'not_due'
}

/** Pure: may the PUBLISH reminder be sent? `submitted` = any submitted / live / previously published event. */
export function publishReminderSkip(u: Rec | null, nowMs: number, authVerified: boolean | null, submitted: boolean, atDelivery = false): string | null {
  const a = accountSkip(u, 'publish', atDelivery)
  if (a || !u) return a ?? 'account_deleted'
  if (resolveAccountStatus(u.accountStatus) !== 'active') return 'not_active'
  if (!firestoreEmailVerified(u)) return 'not_verified'
  if (authVerified === null) return 'account_deleted'
  if (!authVerified) return 'auth_unverified_mismatch'
  if (submitted) return 'event_submitted'
  if (atDelivery) return null
  const at = verifiedAtMs(u)
  if (at === null) return 'missing_verified_time'
  return nowMs - at >= ONBOARDING_DELAY_MS.publish ? null : 'not_due'
}

/** Firebase Auth's email_verified, authoritative at dispatch: null when the Auth user no longer exists. */
export async function authEmailVerified(uid: string): Promise<boolean | null> {
  const s = await authEmailState(uid)
  return s ? s.verified : null
}

/** EMAIL-REL-5 — Firebase Auth's view of the account: the email the OTP verifies, and whether it is verified. */
export async function authEmailState(uid: string): Promise<{ verified: boolean; email: string | null } | null> {
  try {
    const u = await adminAuth.getUser(uid)
    return { verified: u.emailVerified === true, email: typeof u.email === 'string' && u.email ? u.email : null }
  } catch (e) {
    if ((e as { code?: string }).code === 'auth/user-not-found') return null
    throw e
  }
}

/**
 * Has the organizer submitted, published or ever published an event? A live document in `events` exists only once
 * an event is submitted (pending review) or published, and it stays through every later state (changes requested,
 * closed, completed, cancelled, archived) — only a 'draft' lifecycle never counts. A draft whose own status left
 * 'draft' (submitted, published, under review) counts too. Draft-only organizers still qualify.
 */
export async function hasSubmittedEvent(uid: string, txn?: Transaction): Promise<boolean> {
  const evQ = adminDb.collection('events').where('uid', '==', uid).limit(20)
  const drQ = adminDb.collection('users').doc(uid).collection('eventDrafts').where('status', '!=', 'draft').limit(1)
  const [ev, dr] = txn ? await Promise.all([txn.get(evQ), txn.get(drQ)]) : await Promise.all([evQ.get(), drQ.get()])
  return ev.docs.some(d => d.get('lifecycleStatus') !== 'draft') || !dr.empty
}

// ─── Content (RegisterDesk only — no operating-entity line on these product emails) ────────────────────────
export const ONBOARDING_COPY: Record<OnboardingKind, { subject: string; heading: string; intro: string; path: string; ctaLabel: string }> = {
  verify: {
    subject: 'Complete your RegisterDesk email verification',
    heading: 'Verify your email to activate your account',
    intro: 'You started creating a RegisterDesk organizer account, but your email address has not been verified yet. Verify it with the one-time code we send to your inbox — that activates your account so you can start creating events. This is the only reminder we will send.',
    path: '/verify-email', ctaLabel: 'Verify my email',
  },
  publish: {
    subject: 'Ready to publish your first event on RegisterDesk?',
    heading: 'Publish your first event',
    intro: 'Your RegisterDesk organizer account is active, and you have not submitted an event yet. When you are ready, create your event, add its passes and publish it — any drafts you started are saved in your dashboard. This is a one-time reminder.',
    path: '/dashboard/events/new', ctaLabel: 'Create an event',
  },
}

/** Pure: the email (rendered at delivery). */
export function renderOnboardingEmail(kind: OnboardingKind, url: string): { subject: string; html: string } {
  const c = ONBOARDING_COPY[kind]
  const body =
    `<h2 style="margin:0 0 8px;font-size:18px">${escHtml(c.heading)}</h2>` +
    `<p style="margin:0 0 20px">${escHtml(c.intro)}</p>` +
    `<p style="margin:0"><a href="${escHtml(url)}" style="display:inline-block;padding:10px 18px;background:#4f46e5;color:#fff;border-radius:8px;text-decoration:none;font-weight:600">${escHtml(c.ctaLabel)}</a></p>`
  return { subject: c.subject, html: emailShell(c.subject, body, undefined, undefined, { hideOwnershipLine: true }) }
}

export function onboardingNotice(kind: OnboardingKind, uid: string): OrganizerNoticeInput {
  const c = ONBOARDING_COPY[kind]
  return {
    id: onboardingOutboxId(kind, uid), organizerUid: uid, template: kind === 'verify' ? 'onboarding_verify' : 'onboarding_publish',
    templateRef: { kind }, subject: c.subject, heading: c.heading, intro: c.intro, path: c.path, ctaLabel: c.ctaLabel,
  }
}

// ─── Staging (one account) ────────────────────────────────────────────────────────────────────────────────
export type StageOutcome = 'staged' | 'eligible_dry_run' | string

/** Decides ONE account inside a transaction and stages its reminder. Throws only on a Firestore / Auth error. */
export async function stageOnboardingReminder(kind: OnboardingKind, uid: string, nowMs: number, dryRun: boolean): Promise<StageOutcome> {
  const authVerified = await authEmailVerified(uid)
  const userRef = adminDb.collection('users').doc(uid)
  const msgRef = organizerNoticeRef(onboardingOutboxId(kind, uid))
  return adminDb.runTransaction(async txn => {
    const [u, m] = await Promise.all([txn.get(userRef), txn.get(msgRef)])
    const user = u.exists ? u.data() as Rec : null
    const submitted = kind === 'publish' && user ? await hasSubmittedEvent(uid, txn) : false
    const skip = kind === 'verify'
      ? verifyReminderSkip(user, nowMs, authVerified)
      : publishReminderSkip(user, nowMs, authVerified, submitted)
    if (skip) return skip
    if (m.exists) return 'already_sent'
    if (dryRun) return 'eligible_dry_run'
    stageOrganizerNotice(txn, onboardingNotice(kind, uid))
    txn.update(userRef, { [`onboardingNudges.${kind}`]: { stagedAt: FieldValue.serverTimestamp(), outboxId: msgRef.id } })
    return 'staged'
  })
}

// ─── The cron pass ────────────────────────────────────────────────────────────────────────────────────────
type Cursor = { anchorMs: number; uid: string } | null
type State = { floorMs?: number; verify?: Cursor; publish?: Cursor }

export interface KindMetrics { scanned: number; eligible: number; staged: number; failed: number; skipped: Record<string, number>; window: { fromMs: number; toMs: number } }
export interface OnboardingRunMetrics { enabled: boolean; dryRun: boolean; floorMs: number | null; verify: KindMetrics | null; publish: KindMetrics | null; durationMs: number; truncated: boolean }

/** Pure: the anchor window a run walks — [lower, upper] in anchor time. */
export function onboardingWindow(kind: OnboardingKind, nowMs: number, floorMs: number): { fromMs: number; toMs: number } {
  const d = ONBOARDING_DELAY_MS[kind]
  return { fromMs: Math.max(floorMs - d, nowMs - d - ONBOARDING_LATENESS_MS[kind]), toMs: nowMs - d }
}

const stateRef = () => adminDb.doc(ONBOARDING_STATE_DOC)

export async function runOnboardingReminders(opts: { enabled: boolean; dryRun?: boolean; nowMs?: number; batch?: number; budgetMs?: number }): Promise<OnboardingRunMetrics> {
  const start = Date.now()
  const nowMs = opts.nowMs ?? Date.now()
  const dryRun = opts.dryRun === true
  const batch = Math.max(1, Math.min(opts.batch ?? 100, 300))
  const budget = opts.budgetMs ?? 40_000
  const base: OnboardingRunMetrics = { enabled: opts.enabled, dryRun, floorMs: null, verify: null, publish: null, durationMs: 0, truncated: false }
  if (!opts.enabled && !dryRun) return { ...base, durationMs: Date.now() - start }

  // The floor: recorded by the first ENABLED, non-dry run (create-once; a racing run reads the winner's value).
  let state = ((await stateRef().get()).data() ?? {}) as State
  if (state.floorMs === undefined && !dryRun) {
    state = await adminDb.runTransaction(async txn => {
      const s = ((await txn.get(stateRef())).data() ?? {}) as State
      if (s.floorMs !== undefined) return s
      txn.set(stateRef(), { floorMs: nowMs, createdAt: FieldValue.serverTimestamp() }, { merge: true })
      return { ...s, floorMs: nowMs }
    })
  }
  const floorMs = state.floorMs ?? nowMs        // a dry run before the first enabled run: what enabling now would do
  const out: OnboardingRunMetrics = { ...base, floorMs }

  for (const kind of ['verify', 'publish'] as const) {
    const w = onboardingWindow(kind, nowMs, floorMs)
    const m: KindMetrics = { scanned: 0, eligible: 0, staged: 0, failed: 0, skipped: {}, window: w }
    out[kind] = m
    if (w.toMs < w.fromMs) continue
    let cursor: Cursor = state[kind] ?? null
    if (!cursor || cursor.anchorMs < w.fromMs) cursor = null
    const staged: string[] = []
    for (;;) {
      if (Date.now() - start > budget) { out.truncated = true; break }
      let q = adminDb.collection('users')
        .where(ANCHOR_FIELD[kind], '>=', Timestamp.fromMillis(w.fromMs))
        .where(ANCHOR_FIELD[kind], '<=', Timestamp.fromMillis(w.toMs))
        .orderBy(ANCHOR_FIELD[kind], 'asc').orderBy(FieldPath.documentId(), 'asc')
      if (cursor) q = q.startAfter(Timestamp.fromMillis(cursor.anchorMs), cursor.uid)
      const page = await q.limit(batch).get()
      for (const d of page.docs) {
        m.scanned++
        const u = d.data() as Rec
        // cheap pre-filter on the page's own data; the transaction decides authoritatively
        const pre = kind === 'verify' ? verifyReminderSkip(u, nowMs, false) : publishReminderSkip(u, nowMs, true, false)
        let outcome: StageOutcome
        if (pre) outcome = pre
        else {
          try { outcome = await stageOnboardingReminder(kind, d.id, nowMs, dryRun) }
          catch (err) { outcome = 'failed'; console.error('[onboarding-reminders] stage failed', { kind, uid: d.id, err }) }
        }
        if (outcome === 'staged') { m.staged++; m.eligible++; staged.push(onboardingOutboxId(kind, d.id)) }
        else if (outcome === 'eligible_dry_run') m.eligible++
        else if (outcome === 'failed') m.failed++
        else m.skipped[outcome] = (m.skipped[outcome] ?? 0) + 1
        const anchor = ms(kind === 'verify' ? u.createdAt : (u.verification as { email?: { verifiedAt?: unknown } } | undefined)?.email?.verifiedAt)
        // a FAILED account is not passed by the cursor: the page stops there and the next run retries it
        if (outcome === 'failed') break
        if (anchor !== null) cursor = { anchorMs: anchor, uid: d.id }
      }
      if (!dryRun && cursor) await advanceCursor(kind, cursor)
      if (m.failed > 0 || page.size < batch) break
    }
    if (staged.length) scheduleOrganizerNotice(...staged)
  }
  out.durationMs = Date.now() - start
  if ([out.verify, out.publish].some(k => k && k.failed > 0)) {
    console.error('[onboarding-reminders] run had failures', { verify: out.verify?.failed, publish: out.publish?.failed })
  }
  return out
}

/** Moves the cursor forward only (two overlapping runs can never move it back). */
async function advanceCursor(kind: OnboardingKind, c: NonNullable<Cursor>): Promise<void> {
  await adminDb.runTransaction(async txn => {
    const s = ((await txn.get(stateRef())).data() ?? {}) as State
    const cur = s[kind]
    if (cur && (cur.anchorMs > c.anchorMs || (cur.anchorMs === c.anchorMs && cur.uid >= c.uid))) return
    txn.set(stateRef(), { [kind]: c, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
  })
}

// ─── Read-only backfill assessment (existing organizers; writes NOTHING) ─────────────────────────────────────
export interface BackfillAssessment {
  scanned: number; organizers: number; truncated: boolean
  eligibleVerify: number; eligiblePublish: number
  suppressedVerified: number         // the verify reminder does not apply: email already verified
  withSubmittedEvent: number         // the publish reminder does not apply: an event was submitted / published
  suspendedBannedDeleted: number
  missingOrInconsistentVerification: number   // no anchor, or Firestore and Auth disagree, or verified with no timestamp
  alreadyReminded: number
}

export async function assessOnboardingBackfill(opts: { nowMs?: number; maxUsers?: number; checkAuth?: boolean } = {}): Promise<BackfillAssessment> {
  const nowMs = opts.nowMs ?? Date.now()
  const max = Math.max(1, Math.min(opts.maxUsers ?? 5000, 20_000))
  const r: BackfillAssessment = { scanned: 0, organizers: 0, truncated: false, eligibleVerify: 0, eligiblePublish: 0, suppressedVerified: 0, withSubmittedEvent: 0, suspendedBannedDeleted: 0, missingOrInconsistentVerification: 0, alreadyReminded: 0 }
  let last: string | null = null
  for (;;) {
    let q = adminDb.collection('users').where('role', '==', ORGANIZER_ROLE).orderBy(FieldPath.documentId()).limit(500)
    if (last) q = q.startAfter(last)
    const page = await q.get()
    for (const d of page.docs) {
      if (r.scanned >= max) { r.truncated = true; return r }
      r.scanned++
      const u = d.data() as Rec
      if (isStaffEmail(typeof u.email === 'string' ? u.email : '')) continue
      r.organizers++
      const status = resolveAccountStatus(u.accountStatus)
      if (status === 'suspended' || status === 'banned' || u.deletedAt || u.deleted === true) { r.suspendedBannedDeleted++; continue }
      const auth = opts.checkAuth === false ? (firestoreEmailVerified(u) ? true : false) : await authEmailVerified(d.id).catch(() => null)
      if (auth === null) { r.suspendedBannedDeleted++; continue }
      const nudges = (u.onboardingNudges ?? {}) as Record<string, unknown>
      const fsVerified = firestoreEmailVerified(u)
      if (fsVerified !== auth || (fsVerified && verifiedAtMs(u) === null) || (!fsVerified && signupAtMs(u) === null)) r.missingOrInconsistentVerification++
      if (fsVerified || auth) {
        r.suppressedVerified++
        if (nudges.publish) { r.alreadyReminded++; continue }
        const submitted = await hasSubmittedEvent(d.id)
        if (submitted) r.withSubmittedEvent++
        else if (!publishReminderSkip(u, nowMs, auth, false)) r.eligiblePublish++
      } else {
        if (nudges.verify) { r.alreadyReminded++; continue }
        if (!verifyReminderSkip(u, nowMs, auth)) r.eligibleVerify++
      }
    }
    if (page.size < 500) break
    last = page.docs[page.docs.length - 1].id
  }
  return r
}
