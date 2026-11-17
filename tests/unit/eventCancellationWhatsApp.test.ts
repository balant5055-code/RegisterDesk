// Phase 5F.2 — event cancellation WhatsApp: every gate on its own, the Meta verification decision and flow, ids,
// callbacks and source contracts. All I/O is mocked (no Firestore, no Meta, nothing sent).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const h = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  stored: { communication: {} } as Record<string, unknown>,
  loadFailed: false,
  commEnabled: true,
  provider: true as boolean,
  optedOut: [] as Array<boolean | 'throw'>,
  reserve: { ok: true, mode: 'allowance', costPaise: 0 } as Record<string, unknown>,
  sendResult: { success: true, messageId: 'wamid.1' } as Record<string, unknown>,
  sends: [] as Array<Record<string, unknown>>,
  releases: 0,
  reserveArgs: null as Record<string, unknown> | null,
  accepts: [] as Array<Record<string, unknown>>,
  logs: [] as Array<Record<string, unknown>>,
  updates: [] as Array<{ patch: unknown; ctx: Record<string, unknown> }>,
  audits: [] as Array<Record<string, unknown>>,
  metaList: [] as Array<Record<string, unknown>> | Error,
  metaById: null as null | { ok: true; node: Record<string, unknown> } | { ok: false; error: string; notFound: boolean },
}))

const snap = (data: Record<string, unknown> | undefined) => ({
  exists: data !== undefined, data: () => data, get: (k: string) => data?.[k],
})
vi.mock('@/lib/firebase/admin', () => ({
  adminDb: {
    collection: (c: string) => ({
      doc: (id: string) => ({
        get: async () => snap(h.docs.get(`${c}/${id}`)),
        set: async (v: Record<string, unknown>) => { h.docs.set(`${c}/${id}`, { ...(h.docs.get(`${c}/${id}`) ?? {}), ...v }) },
      }),
    }),
  },
}))
vi.mock('@/lib/config/businessConfigService', () => ({
  businessConfig: {
    getStoredLayer: async () => ({ stored: h.loadFailed ? {} : h.stored, loadFailed: h.loadFailed }),
    updateSection: async (_k: string, patch: unknown, ctx: Record<string, unknown>) => {
      h.updates.push({ patch, ctx })
      const stage = ctx.stageInTransaction as ((t: unknown, i: Record<string, unknown>) => void) | undefined
      const after = { whatsapp: { eventCancellation: (patch as { whatsapp: { eventCancellation: unknown } }).whatsapp.eventCancellation } }
      stage?.({}, { version: 7, before: h.stored.communication, after, db: {} })
      return { version: 7, section: after }
    },
  },
}))
vi.mock('@/lib/admin/audit', () => ({ stageAdminAudit: (_t: unknown, p: Record<string, unknown>) => { h.audits.push(p) } }))
vi.mock('@/lib/communications/resolveCommunicationConfig', () => ({ getCommunicationConfig: async () => ({ whatsapp: { enabled: h.commEnabled, pricePaise: 50 } }) }))
vi.mock('@/lib/licensing/serviceAllowanceLedger', () => ({ draftIdForEventSlug: async () => 'draft1' }))
vi.mock('@/lib/email-logs/write', () => ({ writeEmailLog: async (row: Record<string, unknown>, o?: { id?: string }) => { h.logs.push({ ...row, id: o?.id }); return 'x' } }))
vi.mock('@/lib/notifications', () => ({ NotificationType: { EVENT_CANCELLED: 'EVENT_CANCELLED' } }))
vi.mock('@/lib/whatsapp', async () => {
  const reg = await vi.importActual<typeof import('@/lib/whatsapp/registry')>('@/lib/whatsapp/registry')
  return {
    resolveWhatsAppTemplate: reg.resolveWhatsAppTemplate,
    getMetaProvider: async () => h.provider ? { sendTemplate: async (m: Record<string, unknown>) => { h.sends.push(m); return h.sendResult } } : null,
  }
})
vi.mock('@/lib/whatsapp/acceptance', async () => {
  const real = await vi.importActual<typeof import('@/lib/whatsapp/acceptance')>('@/lib/whatsapp/acceptance')
  return { ...real, recordMessageAcceptance: async (i: Record<string, unknown>) => { h.accepts.push(i); return { already: false, chargedPaise: 0, chargeSkipped: false } }, withPersistRetry: (fn: () => unknown) => fn() }
})
vi.mock('@/lib/whatsapp/funding', () => ({
  reserveWhatsAppFunding: async (r: Record<string, unknown>) => { h.reserveArgs = r; return h.reserve },
  releaseWhatsAppFunding: async () => { h.releases++; return true },
}))
vi.mock('@/lib/whatsapp/broadcastConsent', () => ({
  WHATSAPP_OPTED_OUT_REASON: 'opted out (STOP)',
  isWhatsAppNumberOptedOut: async () => { const v = h.optedOut.shift() ?? false; if (v === 'throw') throw new Error('unavailable'); return v },
}))
vi.mock('@/lib/notifications/attendeeOutbox', () => ({ createAttendeeNotification: async () => 'created' }))
vi.mock('@/lib/whatsappTemplates/metaApi', () => ({
  listMetaTemplatesByName: async () => { if (h.metaList instanceof Error) throw h.metaList; return h.metaList },
  getMetaTemplate: async () => h.metaById ?? { ok: false, error: 'x', notFound: true },
}))

import * as P from '@/lib/whatsapp/eventCancellationPolicy'
import * as W from '@/lib/whatsapp/eventCancellation'
import { parseCallbackData, callbackDataFor } from '@/lib/whatsapp/acceptance'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const ID = P.cancellationTemplateIdentity()
const SLUG = 'run-2099', AT = 1_900_000_000_000, REG = 'r1'
const approvedRecord = (o: Partial<P.EventCancellationWhatsAppConfig> = {}): P.EventCancellationWhatsAppConfig => ({
  enabled: true, templateName: ID.templateName, language: ID.language, version: ID.version, metaTemplateId: '123456789',
  approvalStatus: 'approved', metaStatusRaw: 'APPROVED', verifiedAt: new Date(Date.now() - 60_000).toISOString() /* 5F.2 follow-up: evidence must be < 24 h old */, verifiedBy: 'super1', ...o,
})
const ts = (n: number) => ({ toMillis: () => n })

function seed(o: { record?: unknown; pricing?: Record<string, unknown>; reg?: Record<string, unknown>; ev?: Record<string, unknown> } = {}) {
  h.docs.clear()
  h.stored = { communication: { whatsapp: { eventCancellation: o.record === undefined ? approvedRecord() : o.record } } }
  if (o.record === null) h.stored = { communication: {} }
  h.docs.set(`events/${SLUG}`, { lifecycleStatus: 'cancelled', cancelledAt: ts(AT), uid: 'org1', pricing: o.pricing ?? { whatsappEnabled: true, whatsappCancellationEnabled: true }, eventDetails: { info: { name: 'Run' } }, ...o.ev })
  h.docs.set(`registrations/${REG}`, { eventSlug: SLUG, status: 'confirmed', paymentStatus: 'paid', organizerUid: 'org1', eventName: 'Run', attendee: { name: 'A', email: 'a@example.test', phone: '+91 98765 43210' }, ...o.reg })
}
const deliver = () => W.deliverEventCancelledWhatsApp({ kind: 'attendee', notification: 'event_cancelled_whatsapp', registrationId: REG, eventSlug: SLUG, cancelledAtMs: AT })

beforeEach(() => {
  h.loadFailed = false; h.commEnabled = true; h.provider = true; h.optedOut = []
  h.reserve = { ok: true, mode: 'allowance', costPaise: 0 }; h.sendResult = { success: true, messageId: 'wamid.1' }
  h.reserveArgs = null; h.sends = []; h.releases = 0; h.accepts = []; h.logs = []; h.updates = []; h.audits = []; h.metaList = []; h.metaById = null
  seed()
})

describe('defaults — OFF at both levels', () => {
  it('a missing platform block parses to the OFF default and blocks', () => {
    const p = P.parseEventCancellationWhatsApp(undefined)
    expect(p).toMatchObject({ state: 'absent', config: { enabled: false, approvalStatus: 'unverified' } })
    expect(P.platformGateProblem(p)).toBe('platform_not_configured')
    expect(P.DEFAULT_EVENT_CANCELLATION_WHATSAPP.enabled).toBe(false)
  })
  it('event switch missing / false / non-boolean ⇒ off', () => {
    expect(P.eventGateProblem(undefined)).toBe('event_disabled')
    expect(P.eventGateProblem({ whatsappEnabled: true })).toBe('event_disabled')
    expect(P.eventGateProblem({ whatsappEnabled: true, whatsappCancellationEnabled: false })).toBe('event_disabled')
    expect(P.eventGateProblem({ whatsappEnabled: true, whatsappCancellationEnabled: 'true' })).toBe('event_disabled')
    expect(P.eventGateProblem({ whatsappEnabled: false, whatsappCancellationEnabled: true })).toBe('event_whatsapp_disabled')
    expect(P.eventGateProblem({ whatsappEnabled: true, whatsappCancellationEnabled: true })).toBeNull()
  })
  it('the code defaults carry no cancellation block (existing configuration documents stay off)', async () => {
    const { BUSINESS_CONFIG_DEFAULTS } = await import('@/lib/config/businessConfig')
    expect((BUSINESS_CONFIG_DEFAULTS.communication.whatsapp as { eventCancellation?: unknown }).eventCancellation).toBeUndefined()
  })
})

describe('platform gate + approval binding (pure)', () => {
  const gate = (c: unknown) => P.platformGateProblem(P.parseEventCancellationWhatsApp(c))
  it('switch OFF blocks even with a valid approval', () => expect(gate(approvedRecord({ enabled: false }))).toBe('platform_disabled'))
  it('an approval cannot enable: a valid record + enabled is the ONLY pass', () => expect(gate(approvedRecord())).toBeNull())
  it.each([
    ['unverified', { approvalStatus: 'unverified' }, 'template_unverified'],
    ['rejected', { approvalStatus: 'rejected' }, 'template_rejected'],
    ['pending', { approvalStatus: 'pending' }, 'template_pending'],
    ['wrong name', { templateName: 'event_cancelled_v2' }, 'approval_for_another_template'],
    ['wrong language', { language: 'en' }, 'approval_for_another_language'],
    ['wrong version (stale)', { version: ID.version + 1 }, 'approval_for_another_version'],
    ['no Meta id', { metaTemplateId: '' }, 'approval_without_meta_id'],
    ['no verifier', { verifiedBy: '' }, 'approval_without_verifier'],
    ['future verification time', { verifiedAt: '2999-01-01T00:00:00.000Z' }, 'approval_time_invalid'],
  ])('%s blocks', (_n, o, why) => expect(gate(approvedRecord(o as Partial<P.EventCancellationWhatsAppConfig>))).toBe(why))
  it.each([
    ['not an object', 'on'], ['enabled as string', { ...approvedRecord(), enabled: 'true' }], ['bad Meta id', { ...approvedRecord(), metaTemplateId: 'abc' }],
    ['unknown status', { ...approvedRecord(), approvalStatus: 'active' }], ['bad time', { ...approvedRecord(), verifiedAt: 'yesterday' }],
    ['version as string', { ...approvedRecord(), version: '1' }], ['array', [approvedRecord()]],
  ])('malformed (%s) ⇒ off', (_n, raw) => {
    const p = P.parseEventCancellationWhatsApp(raw)
    expect(p.state).toBe('malformed'); expect(p.config.enabled).toBe(false)
    expect(P.platformGateProblem(p)).toBe('platform_config_malformed')
  })
})

describe('Meta verification decision (pure)', () => {
  const node = (o: Record<string, unknown> = {}) => ({ id: '123456789', name: ID.templateName, language: ID.language, status: 'APPROVED', category: 'UTILITY', ...o })
  it('one exact match, approved, utility, confirmed by id ⇒ approved', () => {
    expect(P.decideVerification(ID, [node(), node({ id: '9', language: 'en' })], node())).toEqual({ kind: 'approved', metaTemplateId: '123456789', metaStatusRaw: 'APPROVED' })
  })
  it.each([
    ['missing', [], node(), 'not_found'],
    ['wrong language only', [node({ language: 'en' })], null, 'not_found'],
    ['ambiguous', [node(), node({ id: '987' })], node(), 'ambiguous'],
    ['rejected', [node({ status: 'REJECTED' })], node({ status: 'REJECTED' }), 'rejected'],
    ['pending', [node({ status: 'PENDING' })], node(), 'pending'],
    ['unknown status', [node({ status: 'WEIRD' })], node(), 'other'],
    ['marketing category', [node({ category: 'MARKETING' })], node(), 'mismatch'],
    ['invalid id', [node({ id: 'x' })], node(), 'mismatch'],
    ['by-id read missing', [node()], null, 'mismatch'],
    ['by-id different id', [node()], node({ id: '555' }), 'mismatch'],
    ['by-id not approved', [node()], node({ status: 'PAUSED' }), 'mismatch'],
    ['by-id wrong name', [node()], node({ name: 'other' }), 'mismatch'],
  ])('%s ⇒ not approved (%s)', (_n, list, byId, status) => {
    const d = P.decideVerification(ID, list as P.MetaTemplateFacts[], byId as P.MetaTemplateFacts | null)
    expect(d).toMatchObject({ kind: 'not_approved', approvalStatus: status })
  })
})

describe('verification flow (Meta stubbed, config write mocked)', () => {
  const node = { id: '123456789', name: ID.templateName, language: ID.language, status: 'APPROVED', category: 'UTILITY' }
  it('a FAILED Meta lookup writes nothing (previous state stands)', async () => {
    h.metaList = new Error('timeout')
    const r = await W.verifyCancellationWhatsAppTemplate('super1', 'checking the template')
    expect(r).toMatchObject({ ok: false, code: 'META_UNAVAILABLE' })
    expect(h.updates).toHaveLength(0)
  })
  it('a by-id read that cannot answer writes nothing', async () => {
    h.metaList = [node]; h.metaById = { ok: false, error: 'HTTP 500', notFound: false }
    expect(await W.verifyCancellationWhatsAppTemplate('super1', 'checking the template')).toMatchObject({ ok: false, code: 'META_UNAVAILABLE' })
    expect(h.updates).toHaveLength(0)
  })
  it('unreadable configuration writes nothing', async () => {
    h.loadFailed = true; h.metaList = [node]; h.metaById = { ok: true, node }
    expect(await W.verifyCancellationWhatsAppTemplate('super1', 'checking the template')).toMatchObject({ ok: false, code: 'CONFIG_UNAVAILABLE' })
    expect(h.updates).toHaveLength(0)
  })
  it('approved: the record binds name, language, version, Meta id, status, time and verifier — and does NOT enable', async () => {
    h.stored = { communication: {} }
    h.metaList = [node]; h.metaById = { ok: true, node }
    const r = await W.verifyCancellationWhatsAppTemplate('super1', 'checking the template')
    expect(r.ok).toBe(true)
    const rec = (h.updates[0].patch as { whatsapp: { eventCancellation: P.EventCancellationWhatsAppConfig } }).whatsapp.eventCancellation
    expect(rec).toMatchObject({ enabled: false, templateName: ID.templateName, language: ID.language, version: ID.version, metaTemplateId: '123456789', approvalStatus: 'approved', verifiedBy: 'super1' })
    expect(Date.parse(rec.verifiedAt)).toBeGreaterThan(0)
    expect(h.audits[0]).toMatchObject({ action: 'platform.whatsapp_event_cancellation_verified', actorRole: 'super_admin', entityId: 'communication.whatsapp.eventCancellation' })
  })
  it('a definite non-approval is recorded AND switches the platform off', async () => {
    h.metaList = [{ ...node, status: 'REJECTED' }]; h.metaById = { ok: true, node: { ...node, status: 'REJECTED' } }
    const r = await W.verifyCancellationWhatsAppTemplate('super1', 'checking the template')
    expect(r).toMatchObject({ ok: true, record: { enabled: false, approvalStatus: 'rejected' } })
  })
  it('enabling without a valid approval is refused; disabling is always allowed', async () => {
    h.stored = { communication: { whatsapp: { eventCancellation: approvedRecord({ enabled: false, approvalStatus: 'unverified', metaTemplateId: '' }) } } }
    expect(await W.setCancellationWhatsAppEnabled('super1', true, 'turn it on please')).toMatchObject({ ok: false, code: 'APPROVAL_REQUIRED' })
    h.stored = { communication: { whatsapp: { eventCancellation: approvedRecord({ version: ID.version + 1, enabled: false }) } } }
    expect(await W.setCancellationWhatsAppEnabled('super1', true, 'turn it on please')).toMatchObject({ ok: false, code: 'APPROVAL_REQUIRED' })
    h.stored = { communication: { whatsapp: { eventCancellation: approvedRecord() } } }
    expect(await W.setCancellationWhatsAppEnabled('super1', false, 'turn it off now')).toMatchObject({ ok: true, record: { enabled: false } })
    expect(h.audits.at(-1)).toMatchObject({ action: 'platform.whatsapp_event_cancellation_disabled' })
  })
})

describe('delivery — every gate on its own (outcome + nothing sent)', () => {
  const noSend = () => { expect(h.sends).toHaveLength(0); expect(h.accepts).toHaveLength(0) }
  it('all gates pass ⇒ exactly one send, accepted against the prepaid hold', async () => {
    expect(await deliver()).toEqual({ kind: 'sent' })
    expect(h.sends).toHaveLength(1)
    expect(h.sends[0]).toMatchObject({ templateName: ID.templateName, languageCode: ID.language, callbackData: `rd1:evc:${REG}:${AT}` })
    expect(h.accepts[0]).toMatchObject({ templateKey: 'event_cancelled', funding: { draftId: 'draft1', unitKey: P.eventCancelledWhatsAppUnitKey(SLUG, AT, REG), legacyPricePaise: 0 } })
    expect(h.reserveArgs).toMatchObject({ legacyPricePaise: 0, draftId: 'draft1' })
  })
  it.each([
    ['platform switch OFF', () => seed({ record: approvedRecord({ enabled: false }) }), 'platform_disabled'],
    ['platform block missing', () => seed({ record: null }), 'platform_not_configured'],
    ['approval missing', () => seed({ record: approvedRecord({ approvalStatus: 'unverified', metaTemplateId: '' }) }), 'template_unverified'],
    ['Meta status rejected', () => seed({ record: approvedRecord({ approvalStatus: 'rejected' }) }), 'template_rejected'],
    ['wrong template name', () => seed({ record: approvedRecord({ templateName: 'x_y' }) }), 'approval_for_another_template'],
    ['wrong language', () => seed({ record: approvedRecord({ language: 'en' }) }), 'approval_for_another_language'],
    ['wrong version', () => seed({ record: approvedRecord({ version: 99 }) }), 'approval_for_another_version'],
    ['wrong / missing Meta id', () => seed({ record: approvedRecord({ metaTemplateId: '' }) }), 'approval_without_meta_id'],
    ['malformed evidence', () => seed({ record: { ...approvedRecord(), verifiedAt: 'soon' } }), 'platform_config_malformed'],
    ['event switch missing', () => seed({ pricing: { whatsappEnabled: true } }), 'event_disabled'],
    ['event switch OFF', () => seed({ pricing: { whatsappEnabled: true, whatsappCancellationEnabled: false } }), 'event_disabled'],
    ['event WhatsApp OFF', () => seed({ pricing: { whatsappEnabled: false, whatsappCancellationEnabled: true } }), 'event_whatsapp_disabled'],
    ['general WhatsApp switch OFF', () => { h.commEnabled = false }, 'whatsapp_disabled'],
    ['Meta provider not configured', () => { h.provider = false }, 'whatsapp_not_configured'],
    ['invalid phone', () => seed({ reg: { attendee: { name: 'A', email: 'a@example.test', phone: '12' } } }), 'invalid_phone'],
    ['no phone', () => seed({ reg: { attendee: { name: 'A', email: 'a@example.test', phone: '' } } }), 'no_phone'],
    ['refunded', () => seed({ reg: { paymentStatus: 'refunded' } }), 'payment_refunded'],
    ['individually cancelled', () => seed({ reg: { status: 'cancelled' } }), 'registration_cancelled'],
    ['rejected', () => seed({ reg: { status: 'rejected' } }), 'registration_rejected'],
    ['waitlisted', () => seed({ reg: { status: 'waitlisted' } }), 'registration_waitlisted'],
    ['event restored', () => seed({ ev: { lifecycleStatus: 'published' } }), 'event_not_cancelled'],
    ['a later cancellation', () => seed({ ev: { cancelledAt: ts(AT + 1) } }), 'event_not_cancelled'],
  ])('%s ⇒ skipped, nothing sent', async (_n, arrange, reason) => {
    arrange()
    expect(await deliver()).toEqual({ kind: 'skip', reason })
    noSend()
  })
  it('pending (awaiting approval) is eligible', async () => {
    seed({ reg: { status: 'pending' } })
    expect(await deliver()).toEqual({ kind: 'sent' })
  })
  it('unreadable platform configuration ⇒ retryable failure, nothing sent', async () => {
    h.loadFailed = true
    expect(await deliver()).toMatchObject({ kind: 'failed' }); noSend()
  })
  it('STOP opted out (before the hold) ⇒ skipped, no hold, logged', async () => {
    h.optedOut = [true]
    expect(await deliver()).toEqual({ kind: 'skip', reason: 'opted_out' })
    expect(h.reserveArgs).toBeNull(); noSend()
    expect(h.logs[0]).toMatchObject({ status: 'skipped', error: 'opted out (STOP)' })
  })
  it('STOP lookup failure ⇒ fails CLOSED (retryable failure, no hold, nothing sent)', async () => {
    h.optedOut = ['throw']
    expect(await deliver()).toMatchObject({ kind: 'failed', error: 'STOP status could not be read' })
    expect(h.reserveArgs).toBeNull(); noSend()
  })
  it('STOP arriving between the hold and the send ⇒ hold released, nothing sent', async () => {
    h.optedOut = [false, true]
    expect(await deliver()).toEqual({ kind: 'skip', reason: 'opted_out' })
    expect(h.releases).toBe(1); noSend()
  })
  it('STOP lookup failure right before the send ⇒ hold released, retryable failure', async () => {
    h.optedOut = [false, 'throw']
    expect(await deliver()).toMatchObject({ kind: 'failed' })
    expect(h.releases).toBe(1); noSend()
  })
  it('insufficient prepaid capacity ⇒ skipped, nothing sent', async () => {
    h.reserve = { ok: false, reason: 'allowance_required' }
    expect(await deliver()).toEqual({ kind: 'skip', reason: 'whatsapp_capacity_required' }); noSend()
  })
  it('an existing hold for this message ⇒ unknown (never a second send)', async () => {
    h.reserve = { ok: false, reason: 'already_held' }
    expect(await deliver()).toEqual({ kind: 'unknown' }); noSend()
  })
  it('a definite 4xx refusal releases the hold and is retryable', async () => {
    h.sendResult = { success: false, httpStatus: 400, error: 'bad param' }
    expect(await deliver()).toMatchObject({ kind: 'failed' })
    expect(h.releases).toBe(1); expect(h.accepts).toHaveLength(0)
  })
  it.each([
    ['5xx', { success: false, httpStatus: 503, error: 'down' }],
    ['timeout', { success: false, error: 'timeout' }],
    ['accepted without a wamid', { success: true }],
  ])('%s ⇒ unknown: hold KEPT, recorded once, not accepted', async (_n, r) => {
    h.sendResult = r
    expect(await deliver()).toEqual({ kind: 'unknown' })
    expect(h.releases).toBe(0); expect(h.accepts).toHaveLength(0)
    expect(h.docs.get(`emailLogs/waun_${P.eventCancelledWhatsAppUnitKey(SLUG, AT, REG)}`)).toMatchObject({ deliveryUnknown: true, status: 'failed' })
  })
})

describe('ids and callbacks', () => {
  it('the WhatsApp outbox id never collides with an email id (slug starting wa_)', () => {
    // the email's id format (lib/notifications/attendeeOutbox.eventCancelledOutboxId): evt_cancel_<slug>_<ms>_<reg>
    expect(P.eventCancelledWhatsAppOutboxId('foo', AT, REG)).not.toBe(`evt_cancel_wa_foo_${AT}_${REG}`)
    expect(P.eventCancelledWhatsAppOutboxId('foo', AT, REG).startsWith('evt_cancel_')).toBe(false)
    expect(P.eventCancelledWhatsAppOutboxId('foo', AT, REG)).toBe(`evt_cancelwa_foo_${AT}_${REG}`)
    expect(P.eventCancelledWhatsAppOutboxId('x'.repeat(250), AT, REG)).toMatch(/^evt_cancelwa_h_[0-9a-f]{40}$/)
  })
  it('deterministic per (event, cancellation, registration); a re-cancellation is a new message', () => {
    expect(P.eventCancelledWhatsAppUnitKey(SLUG, AT, REG)).toBe(P.eventCancelledWhatsAppUnitKey(SLUG, AT, REG))
    expect(P.eventCancelledWhatsAppUnitKey(SLUG, AT + 1, REG)).not.toBe(P.eventCancelledWhatsAppUnitKey(SLUG, AT, REG))
    expect(P.eventCancelledWhatsAppUnitKey(SLUG, AT, REG)).toMatch(/^wa_evc_[0-9a-f]{40}$/)
  })
  it('callback round-trips; malformed ones are refused; other kinds unchanged', () => {
    expect(parseCallbackData(callbackDataFor({ kind: 'event_cancel', registrationId: REG, cancelledAtMs: AT }))).toEqual({ kind: 'event_cancel', registrationId: REG, cancelledAtMs: AT })
    for (const bad of ['rd1:evc:r1', 'rd1:evc:r1:abc', 'rd1:evc:r1:0', 'rd1:evc:r/1:1', 'rd1:evc:r1:1:2', 'rd1:evc:r1:99999999999999999']) expect(parseCallbackData(bad), bad).toBeNull()
    expect(parseCallbackData('rd1:cert:c1:r1')).toEqual({ kind: 'certificate', certificateId: 'c1', registrationId: 'r1' })
    expect(parseCallbackData('rd1:reg:r1')).toEqual({ kind: 'registration', registrationId: 'r1' })
  })
})

describe('source contracts', () => {
  it('the pass stages WhatsApp AFTER the email, with a never-throwing stager loaded lazily', () => {
    const p = code(read('lib/registrations/eventCancellationProtection.ts'))
    expect(p).toMatch(/stageEventCancelledNotice\(d\.id, d\.data\(\), slug, cancelledAtMs\)[\s\S]{0,300}const waNoticeId = await stageWhatsApp\(d\.id, d\.data\(\)\)/)
    expect(p).toMatch(/async function loadCancellationWhatsAppStager[\s\S]{0,400}catch \(err\)[\s\S]{0,200}return async \(\) => null/)
    expect(p).not.toMatch(/sendEventCancellation/)
  })
  it('delivery checks STOP twice (before the hold, before the send) and funds with legacy price 0', () => {
    const w = code(read('lib/whatsapp/eventCancellation.ts'))
    const d = w.slice(w.indexOf('export async function deliverEventCancelledWhatsApp'), w.indexOf('export async function recoverEventCancellationAcceptance'))
    expect(d.match(/isWhatsAppNumberOptedOut\(phone\)/g)).toHaveLength(2)
    expect(d.indexOf('isWhatsAppNumberOptedOut(phone)')).toBeLessThan(d.indexOf('reserveWhatsAppFunding('))
    expect(d.lastIndexOf('isWhatsAppNumberOptedOut(phone)')).toBeGreaterThan(d.indexOf('reserveWhatsAppFunding('))
    expect(d.lastIndexOf('isWhatsAppNumberOptedOut(phone)')).toBeLessThan(d.indexOf('provider.sendTemplate('))
    expect(d).toContain('legacyPricePaise: 0')
    expect(w).not.toMatch(/walletTransactions|broadcastBilling|broadcastPricing|comm.whatsapp.pricePaise/)
  })
  it('nothing in the feature writes a registration, liability, refund, wallet or settlement', () => {
    const w = code(read('lib/whatsapp/eventCancellation.ts'))
    expect(w).not.toMatch(/collection\('(registrations|cancellationLiabilities|refunds|organizerWallets|settlements)'\)\.doc\([^)]*\)\.(set|update|create)/)
    expect(w).not.toMatch(/registrationPatch/)
  })
  it('the generic config POST refuses to change the block and never writes it', () => {
    const r = code(read('app/api/admin/business-config/route.ts'))
    expect(r).toContain("code: 'USE_CANCELLATION_WHATSAPP_SETTINGS'")
    expect(r).toMatch(/getStoredLayer\(\{ fresh: true \}\)[\s\S]{0,1500}body\.patch = \{ \.\.\.\(body\.patch as Record<string, unknown>\), whatsapp: rest \}/)
  })
  it('the platform route is Super Admin only, server-side', () => {
    const r = code(read('app/api/admin/whatsapp-templates/event-cancellation/route.ts'))
    expect(r.match(/const gate = await requireSuperAdmin\(req\)\s*if \(gate\.response\) return gate\.response/g)).toHaveLength(2)
  })
  it('the event switch rides the existing service-flag paths (edit, classification, approval sync, builder)', () => {
    expect(read('lib/events/editing/applyEdit.ts')).toContain("['whatsappEnabled', 'certEnabled', 'smsEnabled', 'whatsappCancellationEnabled'] as const")
    expect(read('lib/events/editing/fieldClassification.ts')).toContain("'whatsappCancellationEnabled',")
    expect(read('lib/events/lifecycle.ts')).toContain("APPROVAL_SYNCED_SERVICE_FLAGS = ['whatsappEnabled', 'certEnabled', 'smsEnabled', 'whatsappCancellationEnabled'] as const")
    expect(read('components/wizard/LicenseServicesStep.tsx')).toContain("whatsappCancellationEnabled: pricing?.whatsappCancellationEnabled === true,")
  })
  it('the 5F.1 email path is untouched by this batch', () => {
    const d = code(read('lib/notifications/attendeeNoticeDelivery.ts'))
    expect(d).toMatch(/if \(!notificationEngine\.isAvailable\(NotificationChannel\.EMAIL, provider\)\) return \{ kind: 'failed', error: 'email provider unavailable for this event' \}/)
    expect(d).not.toMatch(/whatsapp/i)
  })
})

// ═══ 5F.2 follow-up ═════════════════════════════════════════════════════════════════════════════════════════════════

describe('5F.2 follow-up · Meta approval freshness (24 h)', () => {
  const H = 3_600_000
  const ago = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()
  const gate = (verifiedAt: unknown) => P.platformGateProblem(P.parseEventCancellationWhatsApp({ ...approvedRecord(), verifiedAt }))
  it('the limit is 24 hours; fresh evidence passes', () => {
    expect(P.APPROVAL_MAX_AGE_MS).toBe(24 * H)
    expect(gate(ago(60_000))).toBeNull()
    expect(gate(ago(24 * H - 60_000))).toBeNull()
  })
  it('evidence EXPIRES after 24 hours (exact boundary)', () => {
    const t = Date.parse('2026-11-14T00:00:00.000Z')
    const rec = approvedRecord({ verifiedAt: '2026-11-14T00:00:00.000Z' })
    expect(P.approvalProblem(rec, P.cancellationTemplateIdentity(), t + 24 * H)).toBeNull()
    expect(P.approvalProblem(rec, P.cancellationTemplateIdentity(), t + 24 * H + 1)).toBe('approval_stale')
    expect(gate(ago(24 * H + 60_000))).toBe('approval_stale')
    expect(gate(ago(30 * 24 * H))).toBe('approval_stale')
  })
  it('a future timestamp is invalid', () => expect(gate(new Date(Date.now() + 10 * 60_000).toISOString())).toBe('approval_time_invalid'))
  it('a missing timestamp blocks', () => expect(gate('')).toBe('approval_time_invalid'))
  it.each([['text', 'yesterday'], ['number', Date.now()], ['null', null], ['no zone', '2026-11-14T00:00:00']])('a malformed timestamp (%s) blocks', (_n, v) => {
    expect(gate(v)).toBe('platform_config_malformed')
  })
  it('stale evidence blocks delivery: nothing reserved, nothing sent, Meta never asked', async () => {
    seed({ record: approvedRecord({ verifiedAt: ago(25 * H) }) })
    expect(await deliver()).toEqual({ kind: 'skip', reason: 'approval_stale' })
    expect(h.reserveArgs).toBeNull(); expect(h.sends).toHaveLength(0)
    const w = code(read('lib/whatsapp/eventCancellation.ts'))
    const d = w.slice(w.indexOf('export async function deliverEventCancelledWhatsApp'), w.indexOf('export async function recoverEventCancellationAcceptance'))
    expect(d).not.toMatch(/listMetaTemplatesByName|getMetaTemplate|verifyCancellationWhatsAppTemplate/)
  })
  it('stale evidence cannot be used to switch the platform on', async () => {
    h.stored = { communication: { whatsapp: { eventCancellation: approvedRecord({ enabled: false, verifiedAt: ago(25 * H) }) } } }
    expect(await W.setCancellationWhatsAppEnabled('super1', true, 'turn it on please')).toMatchObject({ ok: false, code: 'APPROVAL_REQUIRED' })
    expect(h.updates).toHaveLength(0)
  })
  describe('re-verification never turns sending on', () => {
    const node = { id: '123456789', name: ID.templateName, language: ID.language, status: 'APPROVED', category: 'UTILITY' }
    const verify = async () => { h.metaList = [node]; h.metaById = { ok: true, node }; return W.verifyCancellationWhatsAppTemplate('super1', 'refreshing the evidence') }
    const written = () => (h.updates.at(-1)!.patch as { whatsapp: { eventCancellation: P.EventCancellationWhatsAppConfig } }).whatsapp.eventCancellation
    it('OFF stays OFF (fresh approval recorded, binding preserved)', async () => {
      h.stored = { communication: { whatsapp: { eventCancellation: approvedRecord({ enabled: false, verifiedAt: ago(30 * H) }) } } }
      expect((await verify()).ok).toBe(true)
      expect(written()).toMatchObject({ enabled: false, approvalStatus: 'approved', templateName: ID.templateName, language: ID.language, version: ID.version, metaTemplateId: '123456789' })
      expect(Date.now() - Date.parse(written().verifiedAt)).toBeLessThan(60_000)
    })
    it('ON but LAPSED (stale) ⇒ verification switches it OFF: resuming needs the explicit enable', async () => {
      h.stored = { communication: { whatsapp: { eventCancellation: approvedRecord({ enabled: true, verifiedAt: ago(30 * H) }) } } }
      await verify()
      expect(written().enabled).toBe(false)
    })
    it('ON and still fresh ⇒ the unbroken approval is extended (not a new enablement)', async () => {
      h.stored = { communication: { whatsapp: { eventCancellation: approvedRecord({ enabled: true, verifiedAt: ago(2 * H) }) } } }
      await verify()
      expect(written().enabled).toBe(true)
    })
  })
})

describe('5F.2 follow-up · insufficient-capacity recovery (contracts)', () => {
  it('a capacity skip writes ONE deterministic row and reserves nothing beyond the refused attempt', async () => {
    h.reserve = { ok: false, reason: 'allowance_exhausted' }
    expect(await deliver()).toEqual({ kind: 'skip', reason: W.CAPACITY_SKIP_REASON })
    expect(h.logs.at(-1)).toMatchObject({ id: W.capacityLogId(P.eventCancelledWhatsAppUnitKey(SLUG, AT, REG)), status: 'skipped', templateKey: 'event_cancelled' })
    expect(h.sends).toHaveLength(0)
  })
  it('the organizer retry route: cancellation rows are claimable ONLY when skipped for capacity, and reuse the outbox message', () => {
    const r = code(read('app/api/organizer/whatsapp-logs/[logId]/retry/route.ts'))
    expect(r).toContain(`const CANCELLATION_TEMPLATE_KEY = '${W.EVENT_CANCELLED_WHATSAPP_TEMPLATE_KEY}'`)
    expect(r).toMatch(/const cancellation = l\.templateKey === CANCELLATION_TEMPLATE_KEY\s*if \(cancellation && \(!isWalletSkippedWhatsAppLog\(l\) \|\| !l\.registrationId \|\| !l\.eventSlug\)\)/)
    expect(r).toMatch(/if \(l\.organizerUid !== uid\) return[\s\S]{0,700}const cancellation = l\.templateKey === CANCELLATION_TEMPLATE_KEY/)
    // it shares the route's ONE claim write (skipped → queued) — no second write in the claim transaction
    const claimTxn = r.slice(r.indexOf('runTransaction'), r.indexOf('if (!claim.ok)'))
    expect((claimTxn.match(/tx\.update\(/g) ?? []).length).toBe(1)
    expect(claimTxn).toContain('return { ok: true as const, log: l, cancellation }')
    expect(r).toContain("await import('@/lib/whatsapp/eventCancellation')")
    const w = code(read('lib/whatsapp/eventCancellation.ts'))
    const fn = w.slice(w.indexOf('export async function retryEventCancelledWhatsApp'))
    expect(fn).toContain('eventCancelledWhatsAppOutboxId(a.eventSlug, at, a.registrationId)')
    expect(fn).not.toMatch(/createAttendeeNotification|reserveWhatsAppFunding|sendTemplate/)          // no new message, no own reservation / send
    expect(fn).toMatch(/if \(d\.status !== 'skipped' \|\| d\.skipReason !== CAPACITY_SKIP_REASON\) return 'not_capacity_skipped'/)
  })
  it('the confirmation retry path is unchanged for its own rows', () => {
    const r = read('app/api/organizer/whatsapp-logs/[logId]/retry/route.ts')
    expect(r).toContain('if (!cancellation && l.templateKey !== RETRYABLE_WHATSAPP_TEMPLATE_KEY) {')
    expect(r).toContain('const result = await retryWhatsAppConfirmation({')
  })
})
