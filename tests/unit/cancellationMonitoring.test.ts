// Phase 5F.3 — cancellation notice monitoring: approval freshness display, status mapping, retry visibility, alerts and
// the authorization / no-write / no-personal-data contracts. Pure + source checks (no Firestore, nothing sent).

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))

import * as P from '@/lib/whatsapp/eventCancellationPolicy'
import * as S from '@/lib/notifications/cancellationNoticeStatus'
import { isWalletSkippedWhatsAppLog } from '@/lib/email-logs/types'
import { WHATSAPP_CAPACITY_REQUIRED } from '@/lib/communications/capacity'
const { evaluateAlerts } = await import('@/lib/operations/healthMetrics')

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const H = 3_600_000
const NOW = Date.parse('2026-11-14T12:00:00.000Z')
const ID = P.cancellationTemplateIdentity()
const rec = (o: Partial<P.EventCancellationWhatsAppConfig> = {}): P.EventCancellationWhatsAppConfig => ({
  enabled: true, templateName: ID.templateName, language: ID.language, version: ID.version, metaTemplateId: '123456789',
  approvalStatus: 'approved', metaStatusRaw: 'APPROVED', verifiedAt: new Date(NOW - H).toISOString(), verifiedBy: 'super1', ...o,
})
const fresh = (raw: unknown, loadFailed = false) => P.approvalFreshness({ loadFailed, parsed: P.parseEventCancellationWhatsApp(raw) }, NOW)

describe('approval freshness (server time)', () => {
  it('fresh: identity binding, verifier, expiry time and time remaining', () => {
    const f = fresh(rec())
    expect(f).toMatchObject({ state: 'fresh', approvalBlocks: false, sendingBlocked: false, problem: null, requiredAction: 'none', lastVerifiedBy: 'super1', evaluatedAt: new Date(NOW).toISOString() })
    expect(f.expiresAt).toBe(new Date(NOW - H + 24 * H).toISOString())
    expect(f.remainingMs).toBe(23 * H)
  })
  it('under six hours left ⇒ expiring (still sending); exactly six hours ⇒ still fresh', () => {
    expect(fresh(rec({ verifiedAt: new Date(NOW - 18 * H).toISOString() })).state).toBe('fresh')
    const f = fresh(rec({ verifiedAt: new Date(NOW - 18 * H - 60_000).toISOString() }))
    expect(f).toMatchObject({ state: 'expiring', sendingBlocked: false })
    expect(f.remainingMs).toBe(6 * H - 60_000)
    expect(P.APPROVAL_EXPIRY_WARNING_MS).toBe(6 * H)
  })
  it('expired ⇒ blocked; last verification kept; Super Admin must verify again', () => {
    const verifiedAt = new Date(NOW - 25 * H).toISOString()
    expect(fresh(rec({ verifiedAt }))).toMatchObject({ state: 'expired', remainingMs: 0, approvalBlocks: true, sendingBlocked: true, problem: 'approval_stale', requiredAction: 'verify_with_meta', lastVerifiedAt: verifiedAt })
  })
  it('a future timestamp ⇒ invalid and blocked', () => {
    expect(fresh(rec({ verifiedAt: new Date(NOW + H).toISOString() }))).toMatchObject({ state: 'invalid', sendingBlocked: true, problem: 'approval_time_invalid' })
  })
  it.each([
    ['missing configuration', undefined, false, 'not_configured'],
    ['malformed configuration', { ...rec(), verifiedAt: 7 }, false, 'malformed'],
    ['unreadable configuration', rec(), true, 'unreadable'],
    ['never verified', rec({ approvalStatus: 'unverified', metaTemplateId: '', verifiedAt: '' }), false, 'not_verified'],
    ['missing verification time', rec({ verifiedAt: '' }), false, 'invalid'],
    ['stale identity (old version)', rec({ version: ID.version + 1 }), false, 'invalid'],
  ])('%s ⇒ a SAFE blocked state', (_n, raw, failed, state) => {
    const f = fresh(raw, failed)
    expect(f.state).toBe(state)
    expect(f.sendingBlocked).toBe(true)
    expect(f.remainingMs).toBe(0)
  })
  it('a valid approval NEVER activates sending: switch off stays blocked, and the view changes nothing', () => {
    const input = Object.freeze(rec({ enabled: false }))
    const f = fresh(input)
    expect(f).toMatchObject({ state: 'fresh', approvalBlocks: false, sendingBlocked: true, problem: 'platform_disabled', requiredAction: 'enable_platform' })
    expect(input.enabled).toBe(false)
    expect(Object.keys(f)).not.toContain('enabled')
    const src = code(read('lib/whatsapp/eventCancellationPolicy.ts'))
    const fn = src.slice(src.indexOf('export function approvalFreshness'), src.indexOf('export function platformGateProblem'))
    expect(fn).not.toMatch(/fetch\(|listMetaTemplatesByName|getMetaTemplate|updateSection|enabled\s*[:=]\s*true/)
  })
})

describe('status mapping', () => {
  it('message kinds are distinguishable', () => {
    expect(S.whatsAppMessageKind('event_cancelled')).toBe('event_cancellation')
    expect(S.whatsAppMessageKind('registration_confirmation')).toBe('registration_confirmation')
    expect(S.whatsAppMessageKind('certificate_ready')).toBe('certificate')
    expect(S.whatsAppMessageKind('broadcast')).toBe('broadcast')
    expect(S.whatsAppMessageKind('refund_success')).toBe('other_transactional')
  })
  it.each([
    ['whatsapp_capacity_required', 'skipped_capacity'], ['opted_out', 'skipped_stop'],
    ['platform_disabled', 'blocked_platform'], ['platform_not_configured', 'blocked_platform'], ['platform_config_malformed', 'blocked_platform'],
    ['platform_config_unreadable', 'blocked_platform'], ['whatsapp_disabled', 'blocked_platform'], ['whatsapp_not_configured', 'blocked_platform'],
    ['event_disabled', 'blocked_event'], ['event_whatsapp_disabled', 'blocked_event'],
    ['approval_stale', 'blocked_approval'], ['approval_for_another_version', 'blocked_approval'], ['template_unverified', 'blocked_approval'], ['template_rejected', 'blocked_approval'],
    ['invalid_phone', 'not_applicable'], ['event_not_cancelled', 'not_applicable'], ['registration_cancelled', 'not_applicable'],
  ])('outbox skip %s ⇒ %s', (reason, state) => expect(S.noticeState('skipped', reason)).toBe(state))
  it('outbox statuses (email and WhatsApp share them): pending/sending ⇒ pending, terminal ones as recorded', () => {
    expect(S.noticeState('pending')).toBe('pending'); expect(S.noticeState('sending')).toBe('pending')
    expect(S.noticeState('sent')).toBe('sent'); expect(S.noticeState('failed')).toBe('failed'); expect(S.noticeState('unconfirmed')).toBe('unconfirmed')
  })
  it('the email capacity skip reason equals the delivery code’s', async () => {
    const W = read('lib/whatsapp/eventCancellation.ts')
    expect(W).toContain(`export const CAPACITY_SKIP_REASON = '${S.CAPACITY_SKIP}'`)
  })
  it('tally: one message = one count, every bucket', () => {
    const c = S.tallyNotices([{ status: 'sent' }, { status: 'pending' }, { status: 'failed' }, { status: 'unconfirmed' },
      { status: 'skipped', skipReason: 'whatsapp_capacity_required' }, { status: 'skipped', skipReason: 'opted_out' }, { status: 'skipped', skipReason: 'approval_stale' }])
    expect(c).toMatchObject({ total: 7, sent: 1, pending: 1, failed: 1, unconfirmed: 1, skipped: 3, skippedCapacity: 1, skippedStop: 1, blockedApproval: 1 })
  })
  it.each([
    [{ status: 'sent' }, 'sent'], [{ status: 'sent', waStatus: 'delivered' }, 'delivered'], [{ status: 'sent', waStatus: 'read' }, 'read'],
    [{ status: 'failed' }, 'failed'], [{ status: 'failed', deliveryUnknown: true }, 'unconfirmed'], [{ status: 'queued' }, 'pending'],
  ])('log row %j ⇒ %s', (row, state) => expect(S.cancellationLogState({ templateKey: 'event_cancelled', ...row }, false, false)).toBe(state))
  it('skipped log rows: capacity vs STOP vs other', () => {
    expect(S.cancellationLogState({ status: 'skipped' }, true, false)).toBe('skipped_capacity')
    expect(S.cancellationLogState({ status: 'skipped' }, false, true)).toBe('skipped_stop')
    expect(S.cancellationLogState({ status: 'skipped' }, false, false)).toBe('skipped_other')
  })
})

describe('capacity retry visibility (mirrors the retry route claim)', () => {
  const capRow = { templateKey: 'event_cancelled', status: 'skipped', error: WHATSAPP_CAPACITY_REQUIRED, registrationId: 'r1', eventSlug: 'e1' }
  const cap = (r: Record<string, unknown>) => isWalletSkippedWhatsAppLog({ status: r.status as string, error: r.error as string })
  it('a capacity-skipped cancellation row ⇒ available', () => {
    expect(cap(capRow)).toBe(true)
    expect(S.cancellationRetryVisibility(capRow, cap(capRow))).toEqual({ available: true, reason: 'capacity_skipped' })
  })
  it.each([
    ['uncertain delivery', { ...capRow, status: 'failed', error: 'x', deliveryUnknown: true }, 'delivery_unknown'],
    ['already accepted', { ...capRow, status: 'sent', error: null, providerMessageId: 'wamid.1' }, 'already_accepted'],
    ['in progress (claimed)', { ...capRow, status: 'queued' }, 'in_progress'],
    ['STOP skip', { ...capRow, error: 'opted out' }, 'not_capacity_skip'],
    ['failed (4xx — the outbox retries it)', { ...capRow, status: 'failed', error: 'refused' }, 'not_capacity_skip'],
    ['retried and superseded', { ...capRow, error: 'Sent on a manual retry after WhatsApp capacity was added.', retryOutcome: 'sent' }, 'not_capacity_skip'],
    ['no registration reference', { ...capRow, registrationId: null }, 'missing_reference'],
    ['another template', { ...capRow, templateKey: 'registration_confirmation' }, 'not_cancellation'],
  ])('%s ⇒ not available (%s)', (_n, row, reason) => {
    expect(S.cancellationRetryVisibility(row as S.LogRowFacts, cap(row as Record<string, unknown>))).toEqual({ available: false, reason })
  })
  it('retry outcomes are read only from the known set', () => {
    for (const o of S.RETRY_OUTCOMES) expect(S.readRetryOutcome(o)).toBe(o)
    expect(S.readRetryOutcome('hacked')).toBeNull(); expect(S.readRetryOutcome(undefined)).toBeNull()
  })
  it('the log list offers retry for cancellation rows ONLY through that rule; the confirmation rule is unchanged', () => {
    const r = code(read('app/api/organizer/whatsapp-logs/route.ts'))
    expect(r).toContain('|| cancelRetry?.available === true')
    expect(r).toContain("const cancelRetry = isCancellation ? cancellationRetryVisibility(cancelFacts, capacitySkip) : null")
    expect(r).toMatch(/&& key === RETRYABLE_TEMPLATE_KEY/)
    // the retry route's claim (the authority) is unchanged from 5F.2: capacity skip + registration + event only
    const claim = code(read('app/api/organizer/whatsapp-logs/[logId]/retry/route.ts'))
    expect(claim).toMatch(/if \(cancellation && \(!isWalletSkippedWhatsAppLog\(l\) \|\| !l\.registrationId \|\| !l\.eventSlug\)\)/)
    expect(claim).toMatch(/if \(l\.organizerUid !== uid\) return/)
  })
  it('every retry settle records a structured outcome', () => {
    const claim = code(read('app/api/organizer/whatsapp-logs/[logId]/retry/route.ts'))
    const fn = claim.slice(claim.indexOf('async function retryCancellation'))
    expect(fn).toContain('retryOutcome: outcome, lastRetryAt: Timestamp.now()')
    for (const o of ['error', 'sent', 'still_no_capacity', 'not_sent', 'queued', 'unconfirmed', 'refused']) expect(fn).toContain(`, '${o}')`)
  })
})

describe('authorization and data exposure', () => {
  it('the organizer event summary: own workspace, own draft path, owner-resolved live event; counts only', () => {
    const r = code(read('app/api/organizer/events/[eventId]/cancellation-notices/route.ts'))
    expect(r).toContain("const authz = await authorizeWorkspace(req, 'events')")
    expect(r).toContain('adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()')
    expect(r).toContain('const slug = await eventSlugForDraft(uid, eventId)')
    expect(r).not.toMatch(/collection\('registrations'\)|attendee|recipientPhone|verifiedBy|metaTemplateId|lastError/)
  })
  it('the Super Admin view stays Super Admin only', () => {
    const r = code(read('app/api/admin/whatsapp-templates/event-cancellation/route.ts'))
    expect(r.match(/const gate = await requireSuperAdmin\(req\)\s*if \(gate\.response\) return gate\.response/g)).toHaveLength(2)
    expect(r).toContain('freshness: approvalFreshness(p)')
  })
  it('monitoring never writes and stores no personal data', () => {
    const m = code(read('lib/notifications/cancellationMonitoring.ts'))
    expect(m).not.toMatch(/\.(set|update|create|add|delete)\(/)
    expect(m).not.toMatch(/\.select\([^)]*(attendee|phone|recipient|name)/)
    expect(m).toMatch(/\.select\('status', 'skipReason'\)/)
  })
})

describe('operations alerts', () => {
  const health = (b: Record<string, unknown>) => ({
    financial: {}, webhook: { failedDeliveries: 0 }, dataIntegrity: {}, crons: [],
    broadcast: { scheduled: 0, sending: 0, failed: 0, stuckSending: 0, ...b },
  }) as never
  it('cancellation email failures and WhatsApp capacity skips are named', () => {
    const a = evaluateAlerts(health({ cancellationEmailsFailed: 2, cancellationEmailsUnconfirmed: 1, cancellationWhatsAppCapacitySkipped: 3, cancellationWhatsAppFailed: 1, cancellationWhatsAppUnconfirmed: 1 }))
    expect(a.find(x => x.id === 'cancellation_emails_failed')?.message).toMatch(/^2 mandatory event-cancellation email/)
    for (const id of ['cancellation_emails_unconfirmed', 'cancellation_whatsapp_capacity_skipped', 'cancellation_whatsapp_failed', 'cancellation_whatsapp_unconfirmed']) expect(a.some(x => x.id === id), id).toBe(true)
  })
  it('approval expiring / blocked are raised only while the platform switch is on', () => {
    expect(evaluateAlerts(health({ cancellationWhatsAppEnabled: true, cancellationWhatsAppApproval: 'expiring', cancellationWhatsAppApprovalRemainingMs: 3 * H })).find(x => x.id === 'cancellation_whatsapp_approval_expiring')).toMatchObject({ severity: 'warning', message: expect.stringContaining('3 h') })
    expect(evaluateAlerts(health({ cancellationWhatsAppEnabled: true, cancellationWhatsAppApproval: 'expired' })).find(x => x.id === 'cancellation_whatsapp_blocked')).toMatchObject({ severity: 'critical' })
    expect(evaluateAlerts(health({ cancellationWhatsAppEnabled: false, cancellationWhatsAppApproval: 'expired' })).some(x => x.id.startsWith('cancellation_whatsapp_'))).toBe(false)
    expect(evaluateAlerts(health({ cancellationWhatsAppEnabled: true, cancellationWhatsAppApproval: 'fresh' })).some(x => x.id.startsWith('cancellation_whatsapp_'))).toBe(false)
  })
  it('older health records (no cancellation fields) raise none of them', () => {
    expect(evaluateAlerts(health({})).some(x => x.id.startsWith('cancellation_'))).toBe(false)
  })
})
