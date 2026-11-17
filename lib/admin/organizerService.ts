// Shared organizer account-status mutation (suspend / reactivate / ban).
// Server-only. Single source of truth for the moderation write + audit +
// organizer email, reused by both the organizer admin route and the abuse-report
// action route — no duplicated logic.

import { FieldValue }            from 'firebase-admin/firestore'
import { adminDb, adminAuth }    from '@/lib/firebase/admin'
import { logAdminAction }        from '@/lib/admin/audit'
import { enqueueOutboxMessage, scheduleOutboxDelivery, type OutboxMessageInput } from '@/lib/notifications/outbox'
import type { AdminAuditAction } from '@/lib/admin/audit'
import { resolveAccountStatus }  from '@/lib/admin/organizerTypes'
import type { AccountStatus, AdminOrganizerAction } from '@/lib/admin/organizerTypes'

interface ActionConfig {
  status:         AccountStatus
  audit:          AdminAuditAction
  requiresReason: boolean
}

const ACTION_CONFIG: Record<AdminOrganizerAction, ActionConfig> = {
  suspend:    { status: 'suspended', audit: 'organizer.suspended',   requiresReason: true },
  ban:        { status: 'banned',    audit: 'organizer.banned',      requiresReason: true },
  reactivate: { status: 'active',    audit: 'organizer.reactivated', requiresReason: false },
}

export function organizerActionRequiresReason(action: AdminOrganizerAction): boolean {
  return ACTION_CONFIG[action].requiresReason
}

export interface SetOrganizerStatusResult {
  ok:            boolean
  notFound?:     boolean
  /** The action is not a legal transition from the organizer's current status (D3). */
  invalidTransition?: boolean
  accountStatus: AccountStatus
  /** EMAIL-REL-1 — the organizer's notice is durably queued on the outbox ('not_queued': the queue write failed; logged). */
  notice?: 'queued' | 'not_queued'
}

/**
 * Applies an account-status change to an organizer: updates users/{uid},
 * writes the audit log, and notifies the organizer by email (fire-and-forget).
 */
export async function setOrganizerAccountStatus(
  uid:      string,
  action:   AdminOrganizerAction,
  adminUid: string,
  reason:   string,
): Promise<SetOrganizerStatusResult> {
  const cfg     = ACTION_CONFIG[action]
  const userRef = adminDb.doc(`users/${uid}`)
  const snap    = await userRef.get()
  if (!snap.exists) return { ok: false, notFound: true, accountStatus: 'active' }

  // ── RD-ORGANIZER-SIGNUP-FIX-02 (D3) ────────────────────────────────────────
  // 'pending' is not a moderation state — it means the signup has never verified its
  // email. Reactivating it wrote accountStatus: 'active' while Auth emailVerified stayed
  // false, and because NOTHING anywhere writes 'pending' back, the unverified signup
  // became permanently indistinguishable from a verified organizer and re-entered the
  // default admin list. The only legal way out of 'pending' is POST /api/auth/verify-otp.
  //
  // Suspend and ban stay available: an abusive signup must be stoppable before it
  // verifies, and both of those ARE moderation states with a route back (this guard).
  const current = resolveAccountStatus((snap.data() as { accountStatus?: unknown }).accountStatus)
  if (action === 'reactivate' && current === 'pending') {
    return { ok: false, invalidTransition: true, accountStatus: 'pending' }
  }

  await userRef.update({
    accountStatus:   cfg.status,
    statusReason:    reason || null,
    statusUpdatedAt: FieldValue.serverTimestamp(),
    statusUpdatedBy: adminUid,
    updatedAt:       FieldValue.serverTimestamp(),
  })

  // Kill live sessions on suspend/ban: revoke the organizer's refresh tokens so
  // their cached ID token stops authorizing within the token window (verifyCaller
  // / resolveAdminUid now verify with checkRevoked:true). Best-effort — the status
  // write above is the source of truth and must not be rolled back on an Auth
  // hiccup. Reactivate does not revoke (nothing to kill).
  if (cfg.status !== 'active') {
    await adminAuth.revokeRefreshTokens(uid).catch((err: unknown) =>
      console.error('[moderation] revokeRefreshTokens failed:', { uid, err }),
    )
  }

  void logAdminAction({
    adminUid,
    action:     cfg.audit,
    entityType: 'organizer',
    entityId:   uid,
    ...(reason ? { metadata: { reason } } : {}),
  }).catch((err: unknown) => console.error('[audit] organizer moderation log failed:', err))

  // EMAIL-REL-1 — the organizer's account-status notice goes on the durable outbox, AWAITED before this returns: one
  // message per status change (deterministic id), delivered right after and retried by the ops-alerts cron until it is
  // delivered. It used to be a detached `void` send — a recycled instance dropped it with no trace and no retry. The
  // recipient is resolved at delivery (the account's current address), never taken from the request.
  const notice = accountStatusNotice(uid, action, reason, Date.now())
  const queued = await enqueueOutboxMessage(notice)
  if (queued === 'queued') scheduleOutboxDelivery(notice.id)
  else if (queued === 'failed') console.error('[moderation] account-status notice could not be queued:', { uid, action })

  return { ok: true, accountStatus: cfg.status, notice: queued === 'failed' ? 'not_queued' : 'queued' }
}

/**
 * EMAIL-REL-1 — the account-status notice as an outbox message (plain text: the outbox renders it in the standard
 * RegisterDesk email). Unique per status change. The reactivation copy no longer promises publishing to an account
 * whose email may still be unverified; it says the account is active again.
 *
 * EMAIL-REL-3 — (a) the admin's free-text reason is NOT emailed: it is internal moderation text (an abuse-report
 * resolution is passed through verbatim — lib/admin/reportService) and stays on the user record and the audit row; the
 * notice says what the restriction means and where to ask. (b) It is delivered only while the account is STILL in
 * the announced state (template 'account_status', re-checked at delivery): a suspension lifted before its notice went
 * out is not announced. The `reason` parameter is kept for the callers' signature and is deliberately unused here.
 */
export function accountStatusNotice(uid: string, action: AdminOrganizerAction, _reason: string, atMs: number): OutboxMessageInput {
  const id = `acct-status_${uid}_${action}_${atMs}`.slice(0, 200)
  const status = action === 'reactivate' ? 'active' : action === 'ban' ? 'banned' : 'suspended'
  const base = { id, audience: { kind: 'organizer' as const, organizerUid: uid }, facts: [], template: 'account_status' as const, templateRef: { status } }
  if (action === 'reactivate') {
    return {
      ...base,
      subject: 'Your RegisterDesk account has been reactivated', heading: 'Your account is active again',
      intro: 'Your organizer account has been reactivated. Sign in to continue using RegisterDesk.',
      path: '/dashboard', ctaLabel: 'Open your dashboard',
    }
  }
  const label = action === 'ban' ? 'banned' : 'suspended'
  return {
    ...base,
    subject: `Your RegisterDesk account has been ${label}`, heading: `Your account has been ${label}`,
    intro: `Your organizer account has been ${label}. While your account is ${label}, you cannot publish events or campaigns, request settlements, or send communications. If you believe this is a mistake, please contact support.`,
    path: '/support', ctaLabel: 'Contact support',
  }
}
