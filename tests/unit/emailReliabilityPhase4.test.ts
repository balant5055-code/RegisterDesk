// EMAIL-REL-4 — one-time organizer onboarding reminders: pure eligibility and time boundaries, Firebase Auth /
// Firestore mismatch, the window (no backfill, no late catch-up), content (RegisterDesk only, one CTA), the Super
// Admin switch (default off, Super Admin-only change) and the cron wiring.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: (id: string) => ({ id }) }), doc: () => ({}) }, adminAuth: {} }))

import {
  verifyReminderSkip, publishReminderSkip, onboardingWindow, onboardingOutboxId, renderOnboardingEmail, onboardingNotice,
  ONBOARDING_COPY, ONBOARDING_DELAY_MS, firestoreEmailVerified,
} from '@/lib/organizers/onboardingReminders'
import { BUSINESS_CONFIG_DEFAULTS, FEATURE_FLAG_KEYS, resolveSection } from '@/lib/config/businessConfig'
import { CRON_INTERVAL_MS } from '@/lib/operations/healthMetrics'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const H = 3_600_000, D = 24 * H
const NOW = 1_800_000_000_000
const ts = (msv: number) => ({ toMillis: () => msv })
const pending = (o: Record<string, unknown> = {}) => ({ role: 'organizer', email: 'a@example.test', accountStatus: 'pending', emailVerified: false, verification: { email: { verified: false, verifiedAt: null } }, createdAt: ts(NOW - 25 * H), ...o })
const active = (o: Record<string, unknown> = {}) => ({ role: 'organizer', email: 'a@example.test', accountStatus: 'active', emailVerified: true, verification: { email: { verified: true, verifiedAt: ts(NOW - 31 * D) } }, createdAt: ts(NOW - 40 * D), ...o })

describe('verify reminder — eligibility', () => {
  it('due at exactly 24 h after signup, not a millisecond before', () => {
    expect(verifyReminderSkip(pending({ createdAt: ts(NOW - D) }), NOW, false)).toBeNull()
    expect(verifyReminderSkip(pending({ createdAt: ts(NOW - D + 1) }), NOW, false)).toBe('not_due')
  })
  it('never for a verified account — by Firestore OR by Firebase Auth (a stale Firestore record is a mismatch)', () => {
    expect(verifyReminderSkip(pending({ emailVerified: true }), NOW, false)).toBe('already_verified')
    expect(verifyReminderSkip(active(), NOW, true)).toBe('already_verified')
    expect(verifyReminderSkip(pending(), NOW, true)).toBe('auth_verified_mismatch')
  })
  it('a legacy record with no status but never verified qualifies; suspended / banned / deleted / staff do not', () => {
    expect(verifyReminderSkip(pending({ accountStatus: undefined }), NOW, false)).toBeNull()
    expect(verifyReminderSkip(pending({ accountStatus: 'suspended' }), NOW, false)).toBe('account_suspended')
    expect(verifyReminderSkip(pending({ accountStatus: 'banned' }), NOW, false)).toBe('account_banned')
    expect(verifyReminderSkip(null, NOW, false)).toBe('account_deleted')
    expect(verifyReminderSkip(pending(), NOW, null)).toBe('account_deleted')          // no Auth user
    expect(verifyReminderSkip(pending({ role: 'staff' }), NOW, false)).toBe('not_organizer')
  })
  it('once per account; a missing signup time never sends', () => {
    expect(verifyReminderSkip(pending({ onboardingNudges: { verify: { outboxId: 'x' } } }), NOW, false)).toBe('already_sent')
    expect(verifyReminderSkip(pending({ createdAt: null }), NOW, false)).toBe('missing_signup_time')
  })
  it('at delivery: timing and "already sent" are not re-applied, every other rule is', () => {
    expect(verifyReminderSkip(pending({ createdAt: ts(NOW), onboardingNudges: { verify: {} } }), NOW, false, true)).toBeNull()
    expect(verifyReminderSkip(pending(), NOW, true, true)).toBe('auth_verified_mismatch')
  })
})

describe('publish reminder — eligibility', () => {
  it('due at exactly 30 days after verification', () => {
    expect(publishReminderSkip(active({ verification: { email: { verified: true, verifiedAt: ts(NOW - 30 * D) } } }), NOW, true, false)).toBeNull()
    expect(publishReminderSkip(active({ verification: { email: { verified: true, verifiedAt: ts(NOW - 30 * D + 1) } } }), NOW, true, false)).toBe('not_due')
  })
  it('suppressed by any submitted / live / previously published event; draft-only qualifies', () => {
    expect(publishReminderSkip(active(), NOW, true, true)).toBe('event_submitted')
    expect(publishReminderSkip(active(), NOW, true, false)).toBeNull()
  })
  it('only an active, verified account; Auth disagreeing with Firestore suppresses it', () => {
    expect(publishReminderSkip(active({ accountStatus: 'pending' }), NOW, true, false)).toBe('not_active')
    expect(publishReminderSkip(active({ accountStatus: 'suspended' }), NOW, true, false)).toBe('account_suspended')
    expect(publishReminderSkip(active({ emailVerified: false, verification: { email: { verified: false } } }), NOW, true, false)).toBe('not_verified')
    expect(publishReminderSkip(active(), NOW, false, false)).toBe('auth_unverified_mismatch')
    expect(publishReminderSkip(active(), NOW, null, false)).toBe('account_deleted')
  })
  it('a verified account with no verification timestamp is never reminded (reported, not guessed)', () => {
    expect(publishReminderSkip(active({ verification: { email: { verified: true, verifiedAt: null } } }), NOW, true, false)).toBe('missing_verified_time')
  })
  it('firestoreEmailVerified reads either record', () => {
    expect(firestoreEmailVerified({ emailVerified: true })).toBe(true)
    expect(firestoreEmailVerified({ verification: { email: { verified: true } } })).toBe(true)
    expect(firestoreEmailVerified({})).toBe(false)
  })
})

describe('the window — no backfill, no late catch-up', () => {
  it('nothing due before the floor (the first enabled run) is in the window', () => {
    const w = onboardingWindow('verify', NOW, NOW)
    expect(w).toEqual({ fromMs: NOW - D, toMs: NOW - D })
    expect(onboardingWindow('publish', NOW + 5 * D, NOW)).toEqual({ fromMs: NOW - 30 * D, toMs: NOW + 5 * D - 30 * D })
  })
  it('a reminder more than its lateness past due is out of the window', () => {
    const w = onboardingWindow('verify', NOW, NOW - 100 * D)
    expect(w.fromMs).toBe(NOW - D - 3 * D)
    expect(onboardingWindow('publish', NOW, 0).fromMs).toBe(NOW - 30 * D - 14 * D)
    expect(ONBOARDING_DELAY_MS).toEqual({ verify: D, publish: 30 * D })
  })
})

describe('identity and content', () => {
  it('stable ids, one per account and reminder', () => {
    expect(onboardingOutboxId('verify', 'u1')).toBe('onb_verify_u1')
    expect(onboardingOutboxId('publish', 'u/1')).toBe('onb_publish_u_1')
    expect(onboardingNotice('verify', 'u1')).toMatchObject({ id: 'onb_verify_u1', template: 'onboarding_verify', organizerUid: 'u1' })
  })
  it('the exact subjects, one call to action, RegisterDesk only (no operating-entity line), email verification only', () => {
    expect(ONBOARDING_COPY.verify.subject).toBe('Complete your RegisterDesk email verification')
    expect(ONBOARDING_COPY.publish.subject).toBe('Ready to publish your first event on RegisterDesk?')
    for (const k of ['verify', 'publish'] as const) {
      const r = renderOnboardingEmail(k, `https://app.example/${k}`)
      expect((r.html.match(/<a href="https:\/\/app\.example/g) ?? []).length).toBe(1)
      expect(r.html).not.toMatch(/VARDHINI|Owned &amp; operated|Owned & operated/i)
      expect(r.html).toContain('RegisterDesk')
    }
    expect(ONBOARDING_COPY.verify.intro).not.toMatch(/KYC|business verification|document/i)
    expect(ONBOARDING_COPY.verify.path).toBe('/verify-email')
    // never claims the organizer has never hosted an event — only that none was submitted here
    expect(ONBOARDING_COPY.publish.intro).toMatch(/have not submitted an event yet/)
    expect(ONBOARDING_COPY.publish.intro).not.toMatch(/never (hosted|run|organi[sz]ed)/i)
  })
})

describe('the Super Admin switch', () => {
  it('is a feature flag, default OFF, and an older stored config without it resolves to off', () => {
    expect(FEATURE_FLAG_KEYS).toContain('organizerOnboardingReminders')
    expect(BUSINESS_CONFIG_DEFAULTS.featureFlags.organizerOnboardingReminders).toBe(false)
    const stored = { ...BUSINESS_CONFIG_DEFAULTS.featureFlags } as Record<string, unknown>
    delete stored.organizerOnboardingReminders
    expect((resolveSection('featureFlags', { featureFlags: stored } as never, undefined) as { organizerOnboardingReminders: boolean }).organizerOnboardingReminders).toBe(false)
  })
  it('only a Super Admin may change it; an unchanged value passes for an ordinary admin', () => {
    const r = src('app/api/admin/business-config/route.ts')
    expect(r).toMatch(/if \(patchedOnboarding !== undefined && !isSuperAdmin\s*&& patchedOnboarding !== \(await businessConfig\.getSection\('featureFlags'\)/)
    expect(r).toContain("code: 'SUPER_ADMIN_REQUIRED'")
  })
  it('off stages nothing (the run returns before any read); a dry run is allowed while off', () => {
    const m = src('lib/organizers/onboardingReminders.ts')
    expect(m).toContain('if (!opts.enabled && !dryRun) return { ...base, durationMs: Date.now() - start }')
    expect(src('app/api/cron/onboarding-reminders/route.ts')).toContain('(await getFeatureFlags()).organizerOnboardingReminders === true')
  })
})

describe('staging and cron contracts', () => {
  it('eligibility and the message are decided in ONE transaction that marks the account too', () => {
    const m = src('lib/organizers/onboardingReminders.ts')
    const fn = m.slice(m.indexOf('export async function stageOnboardingReminder('), m.indexOf('// ─── The cron pass'))
    expect(fn).toContain('const [u, m] = await Promise.all([txn.get(userRef), txn.get(msgRef)])')
    expect(fn).toContain('await hasSubmittedEvent(uid, txn)')
    expect(fn.indexOf("if (m.exists) return 'already_sent'")).toBeLessThan(fn.indexOf('stageOrganizerNotice(txn'))
    expect(fn).toMatch(/stageOrganizerNotice\(txn, onboardingNotice\(kind, uid\)\)\n\s+txn\.update\(userRef, \{ \[`onboardingNudges\.\$\{kind\}`\]/)
    expect(fn.indexOf("if (dryRun) return 'eligible_dry_run'")).toBeLessThan(fn.indexOf('stageOrganizerNotice(txn'))
  })
  it('re-checked at delivery with the same rules', () => {
    const d = src('lib/notifications/organizerNoticeDelivery.ts')
    expect(d).toContain('ob.verifyReminderSkip(user, Date.now(), auth, true)')
    expect(d).toContain('ob.publishReminderSkip(user, Date.now(), auth, submitted, true)')
  })
  it('runs in the existing 10-minute Group B, before the outbox drain, and is monitored', () => {
    const y = src('.github/workflows/cron-recovery.yml')
    expect(y.indexOf('/api/cron/review-deadlines')).toBeLessThan(y.indexOf('/api/cron/onboarding-reminders'))
    expect(y.indexOf('/api/cron/onboarding-reminders')).toBeLessThan(y.indexOf('/api/cron/ops-alerts'))
    expect(CRON_INTERVAL_MS['onboarding-reminders']).toBe(10 * 60_000)
  })
  it('the signup and OTP routes are not modified for this phase', () => {
    expect(src('app/api/auth/verify-otp/route.ts')).not.toMatch(/onboarding/i)
    expect(src('lib/firebase/firestore/index.ts')).not.toMatch(/onboarding/i)
  })
})
