// Phase 5A — Meta WhatsApp delivery uncertainty and funding safety.
//
// THE RULE (lib/whatsapp/failureReason isWhatsAppDeliveryUncertain). A failed send is UNCERTAIN — Meta
// may already have accepted and queued the message — when there is no HTTP status (timeout, dropped
// connection, an answer that could not be read) or when Meta answered 5xx (its server failed while
// handling the request, possibly after queueing it). Only a 4xx (incl. 429) is a DEFINITE refusal.
//
//   uncertain ⇒ recorded UNKNOWN (never "failed"), funding hold KEPT for the status webhook / hold sweep,
//               never auto-resent, the manual retry needs the organizer's explicit confirmation;
//   definite  ⇒ recorded FAILED, funding hold RELEASED, a retryable refusal may be resent.
//
// Every sender is exercised through its REAL code with the provider, funding and acceptance replaced
// by faithful stand-ins (their Firestore atomicity is proven on the emulator: closureAcceptance,
// whatsappFundingP2A, whatsappLifecycle).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

type Doc = Record<string, unknown>
type Outcome = 'ok' | 'ok_no_wamid' | 'http500' | 'http503' | 'http502_code1' | 'http503_ratecode' | 'timeout' | 'network' | 'unreadable' | 'throw' | 'r400' | 'r429' | 'r403'

let registration: Doc | null = null
let eventDoc:     Doc | null = null
let walletBalance = 10_000
let outcome: Outcome = 'ok'
let sends = 0

const registrationUpdates: Doc[] = []
const emailLogs: Array<Doc & { __id?: string }> = []
const deductions: number[] = []

vi.mock('firebase-admin/firestore', () => ({ FieldValue: { serverTimestamp: () => 'TS', delete: () => 'DELETE', increment: (n: number) => n } }))
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: {
    doc: (path: string) => ({ path, id: path.split('/').pop() }),
    collection: (name: string) => ({
      doc: (id?: string) => ({
        id: id ?? 'auto', path: `${name}/${id ?? 'auto'}`,
        get: async () => {
          if (name === 'registrations') return { exists: !!registration, data: () => registration }
          if (name === 'events')        return { exists: !!eventDoc,     data: () => eventDoc }
          return { exists: false, data: () => null }
        },
        update: async (patch: Doc) => { if (name === 'registrations') registrationUpdates.push(patch) },
        set:    async (data: Doc) => { if (name === 'emailLogs') emailLogs.push({ ...data, __id: id }) },
      }),
      add: async () => ({ id: 'auto' }),
    }),
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
      get: async (ref: { path?: string }) =>
        ref.path?.startsWith('registrations/') ? { exists: !!registration, data: () => registration } : { exists: false, data: () => ({}) },
      set: (ref: { path?: string; id?: string }, data: Doc) => { if (ref.path?.startsWith('emailLogs/')) emailLogs.push({ ...data, __id: ref.id }) },
      update: (ref: { path?: string }, patch: Doc) => { if (ref.path?.startsWith('registrations/')) registrationUpdates.push(patch) },
      delete: () => {},
    }),
  },
}))
vi.mock('@/lib/firebase/firestore/wallet', () => ({ getWalletBalance: async () => walletBalance, txnDeductWallet: () => {} }))
vi.mock('@/lib/communications/resolveCommunicationConfig', () => ({
  getCommunicationConfig: async () => ({ whatsapp: { enabled: true, pricePaise: 35, walletChargeAttendeeNotifications: true } }),
}))
vi.mock('@/lib/wallet/resolveWalletConfig', () => ({ getWalletConfig: async () => ({ allowNegativeBalance: false }) }))
vi.mock('@/lib/communication/phone', async orig => ({ ...(await orig<typeof import('@/lib/communication/phone')>()), validatePhoneNumber: (p: string) => ({ valid: true, normalizedPhone: p }) }))
vi.mock('@/lib/email-logs/write', () => ({ writeEmailLog: async (input: Doc) => { emailLogs.push(input); return 'log-1' } }))
vi.mock('@/lib/licensing/serviceAllowanceLedger', () => ({ draftIdForEventSlug: async () => null }))
vi.mock('@/lib/organizer/recipients', () => ({ resolveOrganizerRecipients: async () => ({ mobileE164: '+919000000001', email: 'org@x.test', name: 'Org' }) }))
vi.mock('@/lib/email/appUrl', () => ({ getEmailAppUrl: () => 'https://registerdesk.test' }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureError: () => undefined }))

// What the REAL provider returns for each Meta outcome (normalizeMetaError / normalizeMetaNetworkError / the
// Phase 5A unreadable-2xx result). Statuses come from Meta's own semantics: 4xx = refused, 5xx = server failure.
function providerResult(): Doc {
  switch (outcome) {
    case 'ok':               return { success: true, messageId: 'wamid.OK', status: 'accepted' }
    case 'ok_no_wamid':      return { success: true, messageId: undefined, status: 'accepted' }
    case 'http500':          return { success: false, error: 'Meta API server error', httpStatus: 500, retriable: true }
    case 'http503':          return { success: false, error: 'Meta API server error', httpStatus: 503, retriable: true }
    case 'http502_code1':    return { success: false, error: 'Meta API error (code 1)', code: 1, httpStatus: 502, retriable: true }
    case 'http503_ratecode': return { success: false, error: 'Meta rate limit exceeded', code: 4, httpStatus: 503, retriable: true }
    case 'timeout':          return { success: false, error: 'Meta API request timed out', retriable: true }
    case 'network':          return { success: false, error: 'Meta API network error', retriable: true }
    case 'unreadable':       return { success: false, error: 'Meta answered, but its response could not be read', retriable: false }
    case 'r400':             return { success: false, error: 'Invalid parameter', code: 100, httpStatus: 400, retriable: false }
    case 'r429':             return { success: false, error: 'Meta rate limit exceeded', code: 130429, httpStatus: 429, retriable: true }
    case 'r403':             return { success: false, error: 'Meta authentication failed', httpStatus: 403, retriable: false }
    case 'throw':            throw new Error('socket hang up')
  }
}
// CERT-P4 — the certificate's own claim (whatsappClaim) is exercised against real Firestore in
// tests/emulator/certificateDelivery.emu.test.ts; here it is always granted as a first attempt, so this file keeps
// testing what it was written for: the hold and log handling around Meta.
vi.mock('@/lib/certificates/whatsappClaim', async orig => ({
  ...(await orig<typeof import('@/lib/certificates/whatsappClaim')>()),
  claimCertificateWhatsApp: async (certificateId: string) => ({ ok: true, claim: { unitKey: `wa_cert_${certificateId}`, certificate: {}, previous: null } }),
  undoWhatsAppClaim: async () => {},
  recordCertificateWhatsApp: async () => {},
}))
vi.mock('@/lib/whatsapp', () => ({
  getMetaProvider: async () => ({
    phoneNumberId: 'PN', apiVersion: 'v21.0',
    sendTemplate: async () => { sends++; return providerResult() },
  }),
  hasWhatsAppTemplate: () => true,
  resolveWhatsAppTemplate: () => ({ ok: true, message: { to: '+919080452223', templateName: 'registration_confirmation', languageCode: 'en', bodyParameters: [] } }),
  resolveWhatsAppTemplateByType: () => ({ ok: true, message: { to: '+919000000001', templateName: 'organizer_notice', languageCode: 'en', bodyParameters: [] } }),
}))

// The attempt's FUNDING HOLD (lib/whatsapp/funding): one hold per unit key, released only from 'held'.
const holds = new Map<string, { amount: number; state: 'held' | 'released' | 'accepted' }>()
const released: number[] = []
vi.mock('@/lib/whatsapp/funding', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp/funding')>()),
  reserveWhatsAppFunding: async (r: { unitKey: string; legacyPricePaise: number }) => {
    if (holds.has(r.unitKey)) return { ok: false, reason: 'already_held' }
    if (!(walletBalance >= r.legacyPricePaise)) return { ok: false, reason: 'allowance_required' }
    walletBalance -= r.legacyPricePaise; deductions.push(r.legacyPricePaise)
    holds.set(r.unitKey, { amount: r.legacyPricePaise, state: 'held' })
    return { ok: true, mode: 'legacy', costPaise: r.legacyPricePaise }
  },
  releaseWhatsAppFunding: async (k: { unitKey: string }) => {
    const h = holds.get(k.unitKey)
    if (!h || h.state !== 'held') return false
    h.state = 'released'; walletBalance += h.amount; released.push(h.amount)
    return true
  },
}))
// The ONE acceptance record (send path AND status webhook): settled against the attempt's hold, once per wamid.
const accepted = new Set<string>()
vi.mock('@/lib/whatsapp/acceptance', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp/acceptance')>()),
  withPersistRetry: <T,>(fn: () => Promise<T>) => fn(),
  recordMessageAcceptance: async (i: { wamid: string; funding: { unitKey: string }; log: Doc | null; registrationPatch?: { patch: Doc } }) => {
    if (accepted.has(i.wamid)) return { already: true, chargedPaise: 0, chargeSkipped: false }
    accepted.add(i.wamid)
    const h = holds.get(i.funding.unitKey)
    let chargedPaise = 0
    if (h && h.state === 'held') { h.state = 'accepted'; chargedPaise = h.amount }
    if (i.log) emailLogs.push({ ...i.log, status: 'sent', providerMessageId: i.wamid, costPaise: chargedPaise })
    if (i.registrationPatch) registrationUpdates.push(i.registrationPatch.patch)
    return { already: false, chargedPaise, chargeSkipped: chargedPaise === 0 && !!h }
  },
}))

const { sendWhatsAppConfirmation } = await import('@/lib/registrations/sendWhatsAppConfirmation')
const { retryWhatsAppConfirmation } = await import('@/lib/email-logs/whatsappRetry')
const { acceptConfirmation }        = await import('@/lib/registrations/whatsappConfirmationAcceptance')
const { sendCertificateWhatsApp }   = await import('@/lib/certificates/whatsapp')
const { sendOrganizerWhatsApp }     = await import('@/lib/notifications/organizerWhatsApp')
const fr = await import('@/lib/whatsapp/failureReason')
const { unknownLogId } = await import('@/lib/whatsapp/acceptance')

const ARGS = { registrationId: 'reg-1', organizerUid: 'org-1', eventSlug: 'evt-1', attendeeName: 'Asha', eventName: 'Marathon', ticketCode: 'TK-1' }
const CERT = { certificateId: 'cert-1', registrationId: 'reg-1', organizerUid: 'org-1', eventSlug: 'evt-1', attendeeName: 'Asha', eventName: 'Marathon' }
const status = () => registrationUpdates.at(-1)?.whatsappStatus
const reasonText = () => String(registrationUpdates.at(-1)?.whatsappFailureReason ?? '')
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const tick = () => new Promise(r => setTimeout(r, 0))

beforeEach(() => {
  walletBalance = 10_000; outcome = 'ok'; sends = 0
  registration = { status: 'confirmed', eventSlug: 'evt-fixture', organizerUid: 'org-fixture', attendee: { name: 'Asha', phone: '+919080452223', email: 'a@b.c' }, ticketCode: 'TK-1' }
  eventDoc = { pricing: { whatsappEnabled: true } }
  registrationUpdates.length = 0; emailLogs.length = 0; deductions.length = 0; released.length = 0
  holds.clear(); accepted.clear()
})

const UNCERTAIN: Outcome[] = ['http500', 'http503', 'http502_code1', 'http503_ratecode', 'timeout', 'network', 'unreadable', 'throw']
const DEFINITE:  Outcome[] = ['r400', 'r429', 'r403']
// Phase 5A.1 — a Meta 5xx carries the approved sentence; an outcome with no answer keeps "Delivery status unknown — …".
const SERVER_ERROR_TEXT = 'WhatsApp reported a server error and did not confirm whether the message was delivered.'
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const uncertainText = (o: Outcome): RegExp => o.startsWith('http5') ? new RegExp(`^${escapeRe(SERVER_ERROR_TEXT)}$`) : /^Delivery status unknown — no response from Meta\.$/

// ─── 1 · the shared rule ────────────────────────────────────────────────────────────────────────────
describe('the shared rule — isWhatsAppDeliveryUncertain', () => {
  it.each([[undefined, true], [null, true], [500, true], [502, true], [503, true], [504, true], [599, true], [400, false], [403, false], [404, false], [429, false]])(
    'HTTP %s ⇒ uncertain %s', (httpStatus, expected) => {
      expect(fr.isWhatsAppDeliveryUncertain({ success: false, httpStatus: httpStatus as number | undefined })).toBe(expected)
    })
  it('a successful send is never uncertain', () => {
    expect(fr.isWhatsAppDeliveryUncertain({ success: true })).toBe(false)
    expect(fr.isWhatsAppDeliveryUncertain({ success: true, httpStatus: 500 })).toBe(false)
  })
  it('the uncertain reason says "unknown" and names the cause, never claiming non-delivery', () => {
    expect(fr.describeUncertainWhatsAppOutcome({ httpStatus: 503, error: 'Meta API server error' })).toBe(SERVER_ERROR_TEXT)
    expect(fr.describeUncertainWhatsAppOutcome({ error: 'Meta API request timed out' })).toBe('Delivery status unknown — no response from Meta.')
  })
  it('auto-resend: only a DEFINITE retryable refusal; a 5xx never, whatever its code', () => {
    expect(fr.mayAutoResendWhatsApp({ httpStatus: 429 })).toBe(true)
    expect(fr.mayAutoResendWhatsApp({ httpStatus: 400, code: 1 })).toBe(true)
    for (const i of [{ httpStatus: 500 }, { httpStatus: 503, code: 4 }, { httpStatus: 502, code: 1 }, { error: 'Meta API request timed out' }, {}]) expect(fr.mayAutoResendWhatsApp(i), JSON.stringify(i)).toBe(false)
    for (const i of [{ httpStatus: 400, code: 100 }, { httpStatus: 403 }]) expect(fr.mayAutoResendWhatsApp(i), JSON.stringify(i)).toBe(false)
  })
  it('the failure LABELS are unchanged (a 5xx is still META_SERVER_ERROR)', () => {
    expect(fr.classifyWhatsAppFailure({ httpStatus: 500 })).toBe('META_SERVER_ERROR')
    expect(fr.classifyWhatsAppFailure({ httpStatus: 400, code: 100 })).toBe('INVALID_RECIPIENT')
  })
})

// ─── 2 · registration confirmation ──────────────────────────────────────────────────────────────────
describe('registration confirmation — uncertain outcomes keep the hold and record UNKNOWN', () => {
  it.each(UNCERTAIN)('%s ⇒ unknown, hold kept, nothing released, the deterministic unknown row written', async (o) => {
    outcome = o
    await sendWhatsAppConfirmation(ARGS)
    expect(status()).toBe('unknown')
    expect(reasonText()).toMatch(uncertainText(o))
    expect(holds.get('wa_reg_reg-1')?.state).toBe('held')
    expect(released).toEqual([])
    expect(deductions).toEqual([35])              // reserved once; neither released nor charged again
    const row = emailLogs.at(-1)!
    expect(row).toMatchObject({ status: 'failed', deliveryUnknown: true })
    expect(row.__id).toBe(unknownLogId('wa_reg_reg-1'))  // the row Meta's webhook upgrades in place
  })
  it.each(DEFINITE)('%s (a definite 4xx refusal) ⇒ failed, hold RELEASED, no unknown flag', async (o) => {
    outcome = o
    await sendWhatsAppConfirmation(ARGS)
    expect(status()).toBe('failed')
    expect(released).toEqual([35])
    expect(holds.get('wa_reg_reg-1')?.state).toBe('released')
    expect(emailLogs.at(-1)?.deliveryUnknown).toBeFalsy()
  })
  it('success ⇒ sent, charged exactly once against the hold', async () => {
    await sendWhatsAppConfirmation(ARGS)
    expect(status()).toBe('sent')
    expect(holds.get('wa_reg_reg-1')?.state).toBe('accepted')
    expect(deductions).toEqual([35]); expect(released).toEqual([])
  })
  it('accepted without a wamid ⇒ unknown, hold kept (unchanged RD-B6 behaviour)', async () => {
    outcome = 'ok_no_wamid'
    await sendWhatsAppConfirmation(ARGS)
    expect(status()).toBe('unknown')
    expect(holds.get('wa_reg_reg-1')?.state).toBe('held')
  })
})

describe('duplicate prevention', () => {
  it('a 5xx is sent ONCE: a second confirmation for the same registration finds the hold and does not send', async () => {
    outcome = 'http500'
    await sendWhatsAppConfirmation(ARGS)
    expect(sends).toBe(1)
    outcome = 'ok'
    const again = await sendWhatsAppConfirmation(ARGS)
    expect(again).toBe('already_held')
    expect(sends).toBe(1)
    expect(deductions).toEqual([35])
  })
  it('the manual retry of an UNKNOWN (5xx) confirmation is blocked without the organizer\'s explicit confirmation', async () => {
    outcome = 'http503'
    await sendWhatsAppConfirmation(ARGS)
    registration = { ...registration, whatsappStatus: status() }        // the recorded state
    const r = await retryWhatsAppConfirmation(ARGS)
    expect(r).toMatchObject({ ok: false, reason: 'delivery_unknown' })
    expect(sends).toBe(1)
  })
})

describe('status webhook reconciliation and late acceptance', () => {
  it('after a 5xx, Meta\'s webhook acceptance settles the KEPT hold — charged once, never twice, never free', async () => {
    outcome = 'http500'
    await sendWhatsAppConfirmation(ARGS)
    expect(holds.get('wa_reg_reg-1')?.state).toBe('held')
    // the webhook path replays the SAME acceptance record from the callback data
    const r = await acceptConfirmation({ registrationId: 'reg-1', organizerUid: 'org-1', eventSlug: 'evt-1', eventName: 'Marathon', attendeeName: 'Asha', email: 'a@b.c', phone: '+919080452223', wamid: 'wamid.LATE', draftId: null, writeLog: true, source: 'webhook', unitKey: 'wa_reg_reg-1' } as never)
    expect(r.chargedPaise).toBe(35)
    expect(holds.get('wa_reg_reg-1')?.state).toBe('accepted')
    expect(deductions).toEqual([35]); expect(released).toEqual([])
    expect(status()).toBe('sent')
  })
  it('a webhook replay of the same acceptance is idempotent (no second charge)', async () => {
    outcome = 'timeout'
    await sendWhatsAppConfirmation(ARGS)
    const a = { registrationId: 'reg-1', organizerUid: 'org-1', eventSlug: 'evt-1', eventName: 'Marathon', attendeeName: 'Asha', email: 'a@b.c', phone: '+919080452223', wamid: 'wamid.ONE', draftId: null, writeLog: true, source: 'webhook', unitKey: 'wa_reg_reg-1' }
    await acceptConfirmation(a as never); const second = await acceptConfirmation(a as never)
    expect(second.chargedPaise).toBe(0)
    expect(deductions).toEqual([35])
  })
  it('a DEFINITE refusal releases the hold first; a late acceptance then finds no hold to settle (the existing late-acceptance path decides the charge)', async () => {
    outcome = 'r400'
    await sendWhatsAppConfirmation(ARGS)
    expect(holds.get('wa_reg_reg-1')?.state).toBe('released')
    const r = await acceptConfirmation({ registrationId: 'reg-1', organizerUid: 'org-1', eventSlug: 'evt-1', eventName: 'Marathon', attendeeName: 'Asha', email: 'a@b.c', phone: '+919080452223', wamid: 'wamid.LATE4', draftId: null, writeLog: true, source: 'webhook', unitKey: 'wa_reg_reg-1' } as never)
    expect(r.chargedPaise).toBe(0)
  })
})

// ─── 3 · manual retry (organizer-initiated) ─────────────────────────────────────────────────────────
describe('manual retry of a definitely-failed confirmation', () => {
  beforeEach(() => { registration = { ...registration, whatsappStatus: 'failed' } })
  it.each(UNCERTAIN)('the retry hits %s ⇒ send_unknown, its own hold KEPT (not released)', async (o) => {
    outcome = o
    const r = await retryWhatsAppConfirmation(ARGS, { attemptNonce: 'n1' })
    expect(r).toMatchObject({ ok: false, reason: 'send_unknown' })
    expect(String((r as { error: string }).error)).toMatch(uncertainText(o))
    expect(holds.get('wa_reg_reg-1__r_n1')?.state).toBe('held')
    expect(released).toEqual([])
    expect(status()).toBe('unknown')
  })
  it.each(DEFINITE)('the retry hits %s ⇒ send_failed, its hold released', async (o) => {
    outcome = o
    const r = await retryWhatsAppConfirmation(ARGS, { attemptNonce: 'n2' })
    expect(r).toMatchObject({ ok: false, reason: 'send_failed' })
    expect(holds.get('wa_reg_reg-1__r_n2')?.state).toBe('released')
  })
  it('the retry succeeds ⇒ ok, charged once against its own hold (existing retry behaviour)', async () => {
    const r = await retryWhatsAppConfirmation(ARGS, { attemptNonce: 'n3' })
    expect(r).toMatchObject({ ok: true, messageId: 'wamid.OK' })
    expect(holds.get('wa_reg_reg-1__r_n3')?.state).toBe('accepted')
  })
})

// ─── 4 · certificate WhatsApp ───────────────────────────────────────────────────────────────────────
describe('certificate WhatsApp', () => {
  it.each(UNCERTAIN)('%s ⇒ the deterministic UNKNOWN row, hold KEPT', async (o) => {
    outcome = o
    await sendCertificateWhatsApp(CERT); await tick()
    expect(holds.get('wa_cert_cert-1')?.state).toBe('held')
    expect(released).toEqual([])
    const row = emailLogs.at(-1)!
    expect(row).toMatchObject({ status: 'failed', deliveryUnknown: true, templateKey: 'certificate_ready' })
    expect(String(row.error)).toMatch(uncertainText(o))
    expect(row.__id).toBe(unknownLogId('wa_cert_cert-1'))
  })
  it.each(DEFINITE)('%s ⇒ a definite failure row (no unknown flag), hold RELEASED', async (o) => {
    outcome = o
    await sendCertificateWhatsApp(CERT); await tick()
    expect(holds.get('wa_cert_cert-1')?.state).toBe('released')
    expect(emailLogs.at(-1)).toMatchObject({ status: 'failed' })
    expect(emailLogs.at(-1)?.deliveryUnknown).toBeFalsy()
  })
  it('success ⇒ accepted against the hold', async () => {
    await sendCertificateWhatsApp(CERT); await tick()
    expect(holds.get('wa_cert_cert-1')?.state).toBe('accepted')
  })
})

// ─── 5 · platform → organizer WhatsApp (free, no hold, never auto-resent) ─────────────────────────
describe('organizer WhatsApp', () => {
  const ORG = { type: 'ORGANIZER_REGISTERED' as never, organizerUid: 'org-1', variables: { organizerName: 'Org' } }
  it.each(UNCERTAIN)('%s ⇒ logged failed WITH deliveryUnknown and an "unknown" reason; nothing reserved', async (o) => {
    outcome = o
    await sendOrganizerWhatsApp(ORG); await tick()
    expect(emailLogs.at(-1)).toMatchObject({ status: 'failed', deliveryUnknown: true })
    expect(String(emailLogs.at(-1)?.error)).toMatch(uncertainText(o))
    expect(deductions).toEqual([])
  })
  it.each(DEFINITE)('%s ⇒ logged failed, no unknown flag', async (o) => {
    outcome = o
    await sendOrganizerWhatsApp(ORG); await tick()
    expect(emailLogs.at(-1)).toMatchObject({ status: 'failed' })
    expect(emailLogs.at(-1)?.deliveryUnknown).toBeUndefined()
  })
  it('success ⇒ sent', async () => {
    await sendOrganizerWhatsApp(ORG); await tick()
    expect(emailLogs.at(-1)).toMatchObject({ status: 'sent', providerMessageId: 'wamid.OK' })
  })
})

// ─── 6 · the provider and the broadcast job ─────────────────────────────────────────────────────────
describe('the provider: an unreadable 2xx is UNCERTAIN, never a crash or a false success', () => {
  it('returns a failure with no httpStatus (so every sender records it unknown)', async () => {
    const { MetaWhatsAppProvider } = await vi.importActual<typeof import('@/lib/whatsapp/provider')>('@/lib/whatsapp/provider')
    const p = Object.create(MetaWhatsAppProvider.prototype) as InstanceType<typeof MetaWhatsAppProvider>
    Object.assign(p, { phoneNumberId: 'PN', client: { post: async () => ({ ok: true, data: null }) } })
    const r = await p.sendTemplate({ to: '+919000000001', templateName: 't', languageCode: 'en' } as never)
    expect(r).toMatchObject({ success: false })
    expect(r.httpStatus).toBeUndefined()
    expect(fr.isWhatsAppDeliveryUncertain(r)).toBe(true)
    Object.assign(p, { client: { post: async () => ({ ok: true, data: { messages: [{ id: 'wamid.X' }] } }) } })
    expect(await p.sendTemplate({ to: '+919000000001', templateName: 't', languageCode: 'en' } as never)).toMatchObject({ success: true, messageId: 'wamid.X' })
  })
})

describe('the broadcast job (source contract — its Firestore lifecycle is the broadcast emulator suites)', () => {
  const WA = read('lib/broadcasts/whatsappJob.ts')
  it('an uncertain attempt ends the retry loop (5xx included) — only a definite retryable refusal is resent', () => {
    expect(WA).toContain('if (!mayAutoResendWhatsApp({ code, httpStatus, error: errorMsg })) break')
  })
  it('unknown / indeterminate is read from the LAST attempt itself (a 429 then a timeout stays uncertain)', () => {
    expect(WA).toContain('lastAttemptUncertain = isWhatsAppDeliveryUncertain({ httpStatus })')
    expect(WA).toContain('...(status === \'failed\' && attemptsUsed > 0 && lastAttemptUncertain ? { deliveryUnknown: true } : {}),')
    expect(WA).toContain('const transport = attemptsUsed > 0 && lastAttemptUncertain')
    expect(WA).not.toContain('lastHttpStatus')
  })
})

// ─── 7 · financial integrity: nothing about pricing, holds or acceptance changed ───────────────────
describe('financial integrity is untouched', () => {
  it('no sender re-prices, re-reserves or charges differently — only the uncertain/definite decision moved', () => {
    for (const f of ['lib/registrations/sendWhatsAppConfirmation.ts', 'lib/certificates/whatsapp.ts', 'lib/email-logs/whatsappRetry.ts']) {
      const s = read(f)
      expect(s, f).toContain('reserveWhatsAppFunding({')
      expect(s, f).toContain('legacyPricePaise: comm.whatsapp.pricePaise')
      expect(s, f).not.toMatch(/result\.httpStatus === undefined|result\.httpStatus !== undefined/)
    }
  })
  it('the attendee WhatsApp allowance price stays ₹0.20 + 18% GST', () => {
    expect(read('lib/licensing/serviceAllowances.ts')).toMatch(/whatsapp:\s*\{ enabled: true, unitPricePaise: 20,\s*gstRatePercent: 18/)
  })
})
