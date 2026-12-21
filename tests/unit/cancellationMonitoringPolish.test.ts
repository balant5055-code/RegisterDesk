// Phase 5F.3.1 — monitoring accuracy, failure visibility and presentation (F1–F10). Pure functions, rendered markup of
// each UI state (react-dom/server — no DOM, no network) and source contracts. Nothing is sent or written.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/firebase/auth', () => ({ auth: { currentUser: null, onAuthStateChanged: () => () => undefined } }))
vi.mock('@/components/ui/ConfirmDialog', () => ({ useConfirm: () => ({ prompt: async () => null, confirm: async () => false }) }))

import * as S from '@/lib/notifications/cancellationNoticeStatus'
const { evaluateAlerts } = await import('@/lib/operations/healthMetrics')
const { MonitoringCounts, PanelSkeleton } = await import('@/app/(admin)/admin/whatsapp-templates/CancellationWhatsAppPanel')
const { CancellationNoticesView } = await import('@/app/(dashboard)/dashboard/events/[eventId]/tabs/CancellationNoticesCard')

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el).replace(/<!-- -->/g, '')
const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim()

const counts = (o: Partial<S.WhatsAppNoticeCounts> = {}): S.WhatsAppNoticeCounts => ({ ...S.emptyWhatsAppNoticeCounts(), ...o })
const monitoring = (wa: Partial<S.WhatsAppNoticeCounts>, breakdown: S.SkipBreakdownCoverage) => ({
  email: { total: 10, pending: 1, sent: 7, failed: 1, unconfirmed: 1, skipped: 0 }, whatsapp: counts(wa), capped: breakdown.partial, breakdown, generatedAt: new Date().toISOString(),
})

describe('F1 · exact counts vs the bounded reason breakdown', () => {
  it('partial exactly when the exact skipped total exceeds what was read (at the limit with nothing more = exact)', () => {
    expect(S.skipBreakdownCoverage(5000, 5000, 7200)).toMatchObject({ partial: true })
    expect(S.skipBreakdownCoverage(5000, 5000, 5000)).toMatchObject({ partial: false })
    expect(S.skipBreakdownCoverage(312, 5000, 312)).toMatchObject({ partial: false })
  })
  it('reason figures: exact as plain numbers, partial as "≥ n"', () => {
    expect(S.reasonFigure(1234, false)).toBe('1,234')
    expect(S.reasonFigure(1234, true)).toBe('≥ 1,234')
  })
  it('the panel marks a PARTIAL breakdown beside its figures and keeps exact status counts plain', () => {
    const h = text(html(createElement(MonitoringCounts, { m: monitoring({ total: 7200, skipped: 7200, sent: 40, skippedCapacity: 3100, skippedStop: 20, notApplicable: 9, blockedApproval: 4 }, S.skipBreakdownCoverage(5000, 5000, 7200)) })))
    expect(h).toContain('Exact counts')
    expect(h).toContain('Partial — based on the first 5,000 of 7,200 skipped messages; figures are minimums (≥)')
    expect(h).toMatch(/No capacity ≥ 3,100/)
    expect(h).toMatch(/Other reasons ≥ 9/)
    expect(h).toMatch(/WhatsApp skipped 7,200/)                         // the exact total stays exact
    expect(h).toMatch(/WhatsApp sent 40/)
  })
  it('an EXACT breakdown shows plain figures and no partial badge', () => {
    const h = text(html(createElement(MonitoringCounts, { m: monitoring({ total: 12, skipped: 5, skippedCapacity: 2, skippedStop: 1, notApplicable: 1, blockedEvent: 1 }, S.skipBreakdownCoverage(5, 5000, 5)) })))
    expect(h).not.toMatch(/Partial|≥/)
    expect(h).toMatch(/No capacity 2/)
  })
  it('the monitoring module reports coverage from the EXACT skipped count, with the scan limit unchanged', () => {
    const m = code(read('lib/notifications/cancellationMonitoring.ts'))
    expect(m).toContain('const SKIP_SCAN_LIMIT = 5000')
    expect(m).toContain('.limit(SKIP_SCAN_LIMIT).get()')
    expect(m).toContain('const breakdown = skipBreakdownCoverage(skips.size, SKIP_SCAN_LIMIT, wa.skipped)')
    expect(m).toContain('capped: breakdown.partial')
    expect(m).not.toMatch(/\.(set|update|create|add|delete)\(/)
  })
})

describe('F2 / F3 · operations alerts', () => {
  const health = (b: Record<string, unknown>) => ({ financial: {}, webhook: { failedDeliveries: 0 }, dataIntegrity: {}, crons: [], broadcast: { scheduled: 0, sending: 0, failed: 0, stuckSending: 0, ...b } }) as never
  it('a partial capacity figure is disclosed as "at least … partial"; an exact one is not', () => {
    const p = evaluateAlerts(health({ cancellationWhatsAppCapacitySkipped: 3100, cancellationWhatsAppSkipBreakdownPartial: true })).find(a => a.id === 'cancellation_whatsapp_capacity_skipped')!
    expect(p).toMatchObject({ severity: 'warning' })
    expect(p.message).toMatch(/^At least 3100 .* a partial count: the reason breakdown covers only the first 5,000 skipped messages/)
    const e = evaluateAlerts(health({ cancellationWhatsAppCapacitySkipped: 2, cancellationWhatsAppSkipBreakdownPartial: false })).find(a => a.id === 'cancellation_whatsapp_capacity_skipped')!
    expect(e.message).toMatch(/^2 event-cancellation WhatsApp/)
    expect(e.message).not.toMatch(/partial|At least/i)
  })
  it('UNAVAILABLE is reported (one warning naming what), never as zero; no critical noise', () => {
    const a = evaluateAlerts(health({ cancellationMonitoringUnavailable: ['notice_counts', 'platform_setting'] }))
    const u = a.filter(x => x.id === 'cancellation_monitoring_unavailable')
    expect(u).toHaveLength(1)
    expect(u[0]).toMatchObject({ severity: 'warning' })
    expect(u[0].message).toMatch(/cancellation notice counts and the cancellation WhatsApp platform setting — these figures are UNAVAILABLE right now, not zero/)
    expect(a.some(x => x.severity === 'critical' && x.id.startsWith('cancellation_'))).toBe(false)
    expect(evaluateAlerts(health({})).some(x => x.id === 'cancellation_monitoring_unavailable')).toBe(false)
  })
  it('the signals read fail independently, name the category, never throw, and expose no raw error', () => {
    const src = code(read('lib/operations/healthMetrics.ts'))
    const fn = src.slice(src.indexOf('async function cancellationNoticeSignals'), src.indexOf('function heldWalletTopupCount') > 0 ? src.indexOf('// ─── Alert rules') : undefined)
    expect(fn).toMatch(/catch \{\s*unavailable\.push\('notice_counts'\)/)
    expect(fn).toMatch(/catch \{\s*unavailable\.push\('platform_setting'\)/)
    expect(fn).toContain("if (platform.loadFailed) throw new Error('platform setting unreadable')")
    expect(fn).not.toMatch(/err\.message|String\(e/)
    expect(src).toContain('...(cancelSignals ?? {})')
  })
})

describe('F4 / F10 · organizer card states', () => {
  const setting = { eventCancellationWhatsApp: true, eventWhatsApp: true, platformAvailable: true }
  const view = (state: unknown) => html(createElement(CancellationNoticesView, { state: state as never, draftId: 'd1', onRetry: () => undefined }))
  it('loading: a placeholder (aria-busy), no figures', () => {
    const h = view({ kind: 'loading' })
    expect(h).toContain('aria-busy="true"')
    expect(h).toContain('animate-pulse')
    expect(text(h)).not.toMatch(/\d/)
  })
  it('unavailable: says so, offers Try again, and shows NO fabricated zeros', () => {
    const h = view({ kind: 'unavailable' })
    expect(text(h)).toContain('could not be loaded right now. This is not zero')
    expect(text(h)).toContain('Try again')
    expect(text(h)).not.toMatch(/\b0\b|Sent|Pending/)
  })
  it('zero: a cancelled event whose notices total zero says so plainly', () => {
    const z = { total: 0, pending: 0, sent: 0, failed: 0, unconfirmed: 0, skipped: 0 }
    const h = text(view({ kind: 'ready', s: { success: true, published: true, cancelled: true, setting, email: z, whatsapp: counts() } }))
    expect(h).toContain('no cancellation notices were created')
    expect(h).not.toMatch(/Unconfirmed/)
  })
  it('counts: every figure incl. "Other reasons" with its explanation (F5)', () => {
    const h = text(view({ kind: 'ready', s: { success: true, published: true, cancelled: true, setting,
      email: { total: 3, pending: 0, sent: 3, failed: 0, unconfirmed: 0, skipped: 0 },
      whatsapp: counts({ total: 4, sent: 1, skipped: 3, skippedCapacity: 1, skippedStop: 1, notApplicable: 1 }) } }))
    expect(h).toMatch(/Other reasons 1/)
    expect(h).toContain(S.OTHER_SKIP_EXPLANATION)
    expect(h).toMatch(/1 WhatsApp message was not sent because the event had no WhatsApp capacity left/)
  })
  it('RD-E360-P5 · emails a restriction stopped: why, that they are not sent by themselves, and the resend button', () => {
    const at = (restricted: number, failed = 0) => {
      const s = { success: true, published: true, cancelled: true, setting, email: { total: 5, pending: 0, sent: 5 - restricted - failed, failed, unconfirmed: 0, skipped: restricted, restricted }, whatsapp: counts() }
      return text(html(createElement(CancellationNoticesView, { state: { kind: 'ready', s } as never, draftId: 'd1', onRetry: () => undefined, onResendFailed: async () => '' })))
    }
    expect(at(2)).toContain('2 cancellation emails were not sent because RegisterDesk restricted email for this event. They are not sent automatically')
    expect(at(2)).toContain('Resend unsent emails')
    expect(at(0, 1)).toContain('1 cancellation email could not be delivered after repeated attempts')
    expect(at(0, 1)).toContain('Resend failed emails')
    expect(at(0)).not.toMatch(/Resend|restricted/)
  })
  it('hidden (not this workspace’s event / not published) renders nothing', () => {
    expect(view({ kind: 'hidden' })).toBe('')
  })
  it('the card treats 404 as hidden and any other failure as unavailable; ownership stays server-side', () => {
    const c = code(read('app/(dashboard)/dashboard/events/[eventId]/tabs/CancellationNoticesCard.tsx'))
    expect(c).toContain("if (res.status === 404) { setState({ kind: 'hidden' }); return }")
    expect(c).toContain("if (!res.ok || !body?.success) { setState({ kind: 'unavailable' }); return }")
    expect(c).toContain("} catch { setState({ kind: 'unavailable' }) }")
    const r = code(read('app/api/organizer/events/[eventId]/cancellation-notices/route.ts'))
    expect(r).toContain('const slug = await eventSlugForDraft(uid, eventId)')
    expect(r).toContain("{ success: false, error: 'Could not load the cancellation notices. Try again.' }")
  })
  it('the Super Admin panel has a loading placeholder of its footprint', () => {
    const h = html(createElement(PanelSkeleton))
    expect(h).toContain('aria-busy="true"')
    expect(h).toContain('animate-pulse')
  })
  it('the panel distinguishes "could not load" and "counts unavailable" from zero', () => {
    expect(text(html(createElement(MonitoringCounts, { m: null })))).toContain('Counts are unavailable right now — they could not be read (this is not zero)')
    const p = read('app/(admin)/admin/whatsapp-templates/CancellationWhatsAppPanel.tsx')
    expect(p).toContain('could not be loaded. Nothing is shown as zero — try again.')
    expect(p).toContain('if (!s) return <PanelSkeleton />')
  })
})

describe('F5 · uncategorized skip reasons', () => {
  it.each(['invalid_phone', 'registration_cancelled', 'event_not_cancelled', 'some_future_reason', '', null])('%j is "other", never a named category', r => {
    expect(S.skipGroup(r)).toBe('not_applicable')
  })
  it('named + other reasons add up to the skipped total', () => {
    const c = S.tallyNotices([{ status: 'skipped', skipReason: 'whatsapp_capacity_required' }, { status: 'skipped', skipReason: 'opted_out' }, { status: 'skipped', skipReason: 'event_disabled' }, { status: 'skipped', skipReason: 'invalid_phone' }, { status: 'skipped', skipReason: 'brand_new' }])
    expect(c.skippedCapacity + c.skippedStop + c.blockedPlatform + c.blockedEvent + c.blockedApproval + c.notApplicable).toBe(c.skipped)
    expect(c.notApplicable).toBe(2)
  })
})

describe('F6 / F7 · labels and verifier', () => {
  it('stat labels wrap (no truncate) and use full words', () => {
    const p = read('app/(admin)/admin/whatsapp-templates/CancellationWhatsAppPanel.tsx')
    const stat = p.slice(p.indexOf('function Stat('), p.indexOf('const SHELL'))
    expect(stat).not.toContain('truncate')
    expect(stat).toContain('[overflow-wrap:anywhere]')
    expect(p).toContain('label="WhatsApp unconfirmed"')
    expect(p).toContain('label="Email unconfirmed"')
    expect(p).not.toMatch(/label="WA /)
  })
  it('the verifier is shown by NAME (users/{uid}.name only), "(you)" for the viewer, full uid only on hover — never cut', () => {
    const r = code(read('app/api/admin/whatsapp-templates/event-cancellation/route.ts'))
    expect(r).toContain("(await adminDb.collection('users').doc(uid).get()).get('name')")
    expect(r).not.toMatch(/get\('email'\)|\.data\(\)/)
    const p = read('app/(admin)/admin/whatsapp-templates/CancellationWhatsAppPanel.tsx')
    expect(p).toContain("const verifier = verifierUid ? `${s.verifierName ?? 'Super Admin'}${isYou ? ' (you)' : ''}` : null")
    expect(p).toContain('title={`Verified by uid ${verifierUid}`}')
    expect(p).not.toContain('slice(0, 10)')
  })
})

describe('F8 / F9 · one current state per WhatsApp log row', () => {
  const p = (cancellationState: S.CancellationLogState | null, retryOutcome: S.RetryOutcome | null) => S.cancellationRowPresentation({ cancellationState, retryOutcome })
  it.each([
    ['skipped_other', 'sent', 'Sent on retry', 'success'],
    ['skipped_capacity', 'still_no_capacity', 'No capacity', 'warning'],
    ['skipped_other', 'unconfirmed', 'Retried — unconfirmed', 'warning'],
    ['skipped_other', 'not_sent', 'Retried — not sent', 'neutral'],
    ['skipped_other', 'queued', 'Retried — in progress', 'info'],
    ['skipped_capacity', null, 'No capacity', 'warning'],
    ['skipped_stop', null, 'STOP — not sent', 'neutral'],
    ['unconfirmed', null, 'Unconfirmed', 'warning'],
    ['failed', null, 'Failed', 'danger'],
    ['delivered', null, 'Delivered', 'success'],
    ['read', null, 'Read', 'success'],
  ] as const)('%s + retry %s ⇒ pill "%s" (%s)', (state, outcome, pill, tone) => {
    const r = p(state, outcome)!
    expect(r).toMatchObject({ pill, tone })
    if (r.note) expect(r.note.toLowerCase()).not.toContain(r.pill.toLowerCase())   // never the same words twice
  })
  it('a retried-and-sent row never reads "Skipped"; a still-no-capacity row says so in its note', () => {
    expect(p('skipped_other', 'sent')!.pill).not.toMatch(/skipped/i)
    expect(p('skipped_capacity', 'still_no_capacity')!.note).toBe('Retried — capacity still missing; add capacity, then retry')
    expect(p('skipped_capacity', null)!.note).toBe('Retry available after adding capacity')
    expect(p(null, null)).toBeNull()                                      // other templates are untouched
  })
  it('the log client uses one pill + an unclamped note for cancellation rows; other rows unchanged; drawer separates current vs original', () => {
    const c = read('app/(dashboard)/dashboard/communications/whatsapp-logs/WhatsAppLogsClient.tsx')
    expect(c).toContain('{cv ? cv.pill : STATUS_LABELS[status] ?? status}')
    expect(c).toContain("['Status',              cancellationView(log)?.pill ?? STATUS_LABELS[status] ?? status]")
    expect(c).toContain("['Original outcome',    LOG_STATE_LABEL[log.cancellationState]]")
    expect(c).toContain('<div className="mt-1 text-[11px] leading-snug text-muted-foreground line-clamp-2">{reason}</div>')   // non-cancellation rows as before
    expect(c).not.toContain('cancellationNote(')
  })
  it('retry availability still comes from the API (the retry route is the authority)', () => {
    const c = read('app/(dashboard)/dashboard/communications/whatsapp-logs/WhatsAppLogsClient.tsx')
    expect(c).toContain('{log.retryAvailable ? (')
    expect(code(read('lib/notifications/cancellationNoticeStatus.ts'))).not.toMatch(/retryAvailable/)
  })
})
