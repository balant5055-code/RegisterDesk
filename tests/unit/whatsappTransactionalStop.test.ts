// Phase 5B — transactional WhatsApp STOP enforcement, at the actual send boundary.
//
// The ONE opt-out state is the STOP record `whatsappBroadcastOptOuts/{phoneKey}` (written by the inbound
// webhook, lib/whatsapp/broadcastConsent applyInboundOptCommands). Every transactional sender reads it
// FRESH twice: before reserving any funding, and again immediately before calling Meta.
//
// Driven through the REAL senders (sendWhatsAppConfirmation — also the approval + outbox path —,
// retryWhatsAppConfirmation, sendCertificateWhatsApp) with the provider, funding and acceptance replaced
// by recording stand-ins. Real Firestore, the real retry route, the outbox email and the approval queue:
// tests/emulator/whatsappTransactionalStop.emu.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

type Doc = Record<string, unknown>

let registration: Doc | null = null
let optOut: Doc | null = null
let optOutReadFails = false
let optOutReads = 0
let sends = 0
let afterReserve: null | (() => void) = null

const registrationUpdates: Doc[] = []
const emailLogs: Array<Doc & { __id?: string }> = []
const holds = new Map<string, 'held' | 'released' | 'accepted'>()
const reserves: string[] = []
const releases: string[] = []
const acceptances: string[] = []

const OPT_OUTS = 'whatsappBroadcastOptOuts'

vi.mock('firebase-admin/firestore', () => ({ FieldValue: { serverTimestamp: () => 'TS', delete: () => 'DELETE', increment: (n: number) => n }, Timestamp: { fromMillis: (ms: number) => ({ ms }) } }))
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: {
    collection: (name: string) => ({
      doc: (id?: string) => ({
        id: id ?? 'auto', path: `${name}/${id ?? 'auto'}`,
        get: async () => {
          if (name === 'registrations') return { exists: !!registration, data: () => registration }
          if (name === 'events')        return { exists: true, data: () => ({ pricing: { whatsappEnabled: true } }) }
          if (name === OPT_OUTS) {
            optOutReads++
            if (optOutReadFails) throw new Error('Firestore unavailable')
            return { exists: !!optOut, data: () => optOut }
          }
          return { exists: false, data: () => null }
        },
        set: async (data: Doc) => { if (name === 'emailLogs') emailLogs.push({ ...data, __id: id }) },
      }),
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
vi.mock('@/lib/communications/resolveCommunicationConfig', () => ({
  getCommunicationConfig: async () => ({ whatsapp: { enabled: true, pricePaise: 20, walletChargeAttendeeNotifications: true } }),
}))
vi.mock('@/lib/email-logs/write', () => ({ writeEmailLog: async (input: Doc, opts?: { id?: string }) => { emailLogs.push({ ...input, __id: opts?.id }); return opts?.id ?? 'auto' } }))
vi.mock('@/lib/licensing/serviceAllowanceLedger', () => ({ draftIdForEventSlug: async () => null }))
vi.mock('@/lib/email/appUrl', () => ({ getEmailAppUrl: () => 'https://registerdesk.test' }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureError: () => undefined }))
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
    sendTemplate: async () => { sends++; return { success: true, messageId: `wamid.OK.${sends}`, status: 'accepted' } },
  }),
  hasWhatsAppTemplate: () => true,
  resolveWhatsAppTemplate: (_t: unknown, to: string) => ({ ok: true, message: { to, templateName: 'tpl', languageCode: 'en', bodyParameters: [] } }),
}))
vi.mock('@/lib/whatsapp/funding', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp/funding')>()),
  reserveWhatsAppFunding: async (r: { unitKey: string }) => {
    if (holds.has(r.unitKey)) return { ok: false, reason: 'already_held' }
    holds.set(r.unitKey, 'held'); reserves.push(r.unitKey)
    afterReserve?.()
    return { ok: true, mode: 'allowance', costPaise: 0 }
  },
  releaseWhatsAppFunding: async (k: { unitKey: string }) => {
    if (holds.get(k.unitKey) !== 'held') return false
    holds.set(k.unitKey, 'released'); releases.push(k.unitKey)
    return true
  },
}))
vi.mock('@/lib/whatsapp/acceptance', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp/acceptance')>()),
  withPersistRetry: <T,>(fn: () => Promise<T>) => fn(),
  recordMessageAcceptance: async (i: { wamid: string; funding: { unitKey: string }; registrationPatch?: { patch: Doc } }) => {
    acceptances.push(i.wamid)
    if (holds.get(i.funding.unitKey) === 'held') holds.set(i.funding.unitKey, 'accepted')
    if (i.registrationPatch) registrationUpdates.push(i.registrationPatch.patch)
    return { already: false, chargedPaise: 0, chargeSkipped: false }
  },
}))

const { sendWhatsAppConfirmation, optedOutLogId } = await import('@/lib/registrations/sendWhatsAppConfirmation')
const { retryWhatsAppConfirmation } = await import('@/lib/email-logs/whatsappRetry')
const { sendCertificateWhatsApp }   = await import('@/lib/certificates/whatsapp')
const consent = await import('@/lib/whatsapp/broadcastConsent')

const STOP_REASON = 'Not sent — the recipient replied STOP to WhatsApp messages'
const PHONE = '+919080452223'
const ARGS = { registrationId: 'reg-1', organizerUid: 'org-1', eventSlug: 'evt-1', attendeeName: 'Asha', eventName: 'Marathon', ticketCode: 'TK-1' }
const RETRY = { registrationId: 'reg-1', organizerUid: 'org-1', eventSlug: 'evt-1', eventName: 'Marathon' }
const CERT = { certificateId: 'cert-1', registrationId: 'reg-1', organizerUid: 'org-1', eventSlug: 'evt-1', attendeeName: 'Asha', eventName: 'Marathon' }
const STOPPED: Doc = { state: 'opted_out', changedAtMs: 1, keyword: 'STOP', source: 'inbound_keyword' }
const status = () => registrationUpdates.at(-1)?.whatsappStatus
const tick = () => new Promise(r => setTimeout(r, 0))
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const nothingFunded = () => { expect(reserves).toEqual([]); expect(releases).toEqual([]); expect(acceptances).toEqual([]) }

beforeEach(() => {
  registration = { status: 'confirmed', eventSlug: 'evt-fixture', organizerUid: 'org-fixture', attendee: { name: 'Asha', phone: PHONE, email: 'a@b.c' }, ticketCode: 'TK-1' }
  optOut = null; optOutReadFails = false; optOutReads = 0; sends = 0; afterReserve = null
  registrationUpdates.length = 0; emailLogs.length = 0; holds.clear()
  reserves.length = 0; releases.length = 0; acceptances.length = 0
})

// ─── The consent source ────────────────────────────────────────────────────────────────────────────

describe('the one STOP record is the source of truth', () => {
  it('a STOP from the inbound wa_id suppresses the number however the registration stored it', async () => {
    // Inbound wa_id has no '+'; the registration stored a formatted number — same phoneKey.
    expect(consent.whatsappPhoneKey('919080452223')).toBe(consent.whatsappPhoneKey('+91 90804 52223'))
    optOut = STOPPED
    expect(await consent.isWhatsAppNumberOptedOut('+91 90804 52223')).toBe(true)
  })
  it('START (state opted_in) and no record both allow transactional sends; no opt-in is required', async () => {
    expect(await consent.isWhatsAppNumberOptedOut(PHONE)).toBe(false)
    optOut = { ...STOPPED, state: 'opted_in', keyword: 'START' }
    expect(await consent.isWhatsAppNumberOptedOut(PHONE)).toBe(false)
  })
  it('the suppression reason is the broadcast STOP wording (one convention)', () => {
    expect(consent.WHATSAPP_OPTED_OUT_REASON).toBe(STOP_REASON)
    expect(consent.WHATSAPP_SKIP_REASONS.opted_out).toBe(STOP_REASON)
  })
  it('a read failure propagates (callers fail closed)', async () => {
    optOutReadFails = true
    await expect(consent.isWhatsAppNumberOptedOut(PHONE)).rejects.toThrow('Firestore unavailable')
  })
})

// ─── Registration confirmation (also the approval + outbox sender) ──────────────────────────────────

describe('registration confirmation — STOP at the send boundary', () => {
  it('STOP before the send ⇒ Meta NOT called, nothing reserved or charged, skipped_opted_out + one skipped row', async () => {
    optOut = STOPPED
    await sendWhatsAppConfirmation(ARGS); await tick()
    expect(sends).toBe(0)
    nothingFunded()
    expect(status()).toBe('skipped_opted_out')
    expect(registrationUpdates.at(-1)?.whatsappFailureReason).toBe(STOP_REASON)
    expect(emailLogs).toHaveLength(1)
    expect(emailLogs[0]).toMatchObject({ status: 'skipped', error: STOP_REASON, costPaise: 0, channel: 'whatsapp', templateKey: 'registration_confirmation', __id: optedOutLogId('wa_reg_reg-1') })
  })

  it('STOP lands AFTER the hold, immediately before the Meta call ⇒ the hold is handed back, Meta NOT called', async () => {
    afterReserve = () => { optOut = STOPPED }
    await sendWhatsAppConfirmation(ARGS); await tick()
    expect(sends).toBe(0)
    expect(reserves).toEqual(['wa_reg_reg-1'])
    expect(releases).toEqual(['wa_reg_reg-1'])                       // net zero: reserved, then returned
    expect(holds.get('wa_reg_reg-1')).toBe('released')
    expect(acceptances).toEqual([])
    expect(status()).toBe('skipped_opted_out')
  })

  it('the boundary reads STOP fresh twice per send (before funding, before Meta)', async () => {
    await sendWhatsAppConfirmation(ARGS); await tick()
    expect(optOutReads).toBe(2)
  })

  it('a recorded suppression is the one automatic attempt: a later re-invocation sends nothing, even after START', async () => {
    optOut = STOPPED
    await sendWhatsAppConfirmation(ARGS); await tick()
    registration = { ...registration, whatsappStatus: 'skipped_opted_out' }
    optOut = { ...STOPPED, state: 'opted_in' }
    await sendWhatsAppConfirmation(ARGS); await tick()
    expect(sends).toBe(0)
    nothingFunded()
  })

  it('a duplicate invocation while opted out rewrites the SAME suppression row (deterministic id)', async () => {
    optOut = STOPPED
    await sendWhatsAppConfirmation(ARGS); await sendWhatsAppConfirmation(ARGS); await tick()
    expect(new Set(emailLogs.map(r => r.__id))).toEqual(new Set([optedOutLogId('wa_reg_reg-1')]))
  })

  it('a STOP read failure ⇒ fail closed: nothing sent, nothing held, recorded failed (manually retryable)', async () => {
    optOutReadFails = true
    await sendWhatsAppConfirmation(ARGS); await tick()
    expect(sends).toBe(0)
    nothingFunded()
    expect(status()).toBe('failed')
  })

  it('a STOP read failure at the SECOND check ⇒ the hold is handed back, nothing sent', async () => {
    afterReserve = () => { optOutReadFails = true }
    await sendWhatsAppConfirmation(ARGS); await tick()
    expect(sends).toBe(0)
    expect(releases).toEqual(['wa_reg_reg-1'])
    expect(status()).toBe('failed')
  })

  it('opted in (no STOP, or START) ⇒ unchanged: sent once, accepted once', async () => {
    await sendWhatsAppConfirmation(ARGS); await tick()
    expect(sends).toBe(1)
    expect(acceptances).toEqual(['wamid.OK.1'])
    expect(holds.get('wa_reg_reg-1')).toBe('accepted')
    optOut = { ...STOPPED, state: 'opted_in', keyword: 'START' }
    registration = { status: 'confirmed', eventSlug: 'evt-fixture', organizerUid: 'org-fixture', attendee: { name: 'B', phone: PHONE, email: 'b@c.d' }, ticketCode: 'TK-2' }
    await sendWhatsAppConfirmation({ ...ARGS, registrationId: 'reg-2' }); await tick()
    expect(sends).toBe(2)
  })
})

// ─── Manual retry ──────────────────────────────────────────────────────────────────────────────────

describe('manual retry — can never bypass STOP', () => {
  beforeEach(() => { registration = { ...registration, whatsappStatus: 'failed', whatsappFailureReason: 'old' } })

  it('STOP before the retry ⇒ opted_out, Meta NOT called, nothing reserved; the registration keeps its recorded outcome', async () => {
    optOut = STOPPED
    const r = await retryWhatsAppConfirmation(RETRY, { attemptNonce: 'n1' })
    expect(r).toEqual({ ok: false, reason: 'opted_out', error: STOP_REASON })
    expect(sends).toBe(0)
    nothingFunded()
    expect(registrationUpdates).toEqual([])                          // 'failed' stays — it describes the original
  })

  it('a retry of an UNKNOWN delivery, even with the duplicate-risk confirmation, is still suppressed', async () => {
    registration = { ...registration, whatsappStatus: 'unknown' }
    optOut = STOPPED
    const r = await retryWhatsAppConfirmation(RETRY, { attemptNonce: 'n1', confirmUnknownDelivery: true })
    expect(r).toMatchObject({ ok: false, reason: 'opted_out' })
    expect(sends).toBe(0)
    nothingFunded()
  })

  it('STOP lands after the retry’s hold ⇒ handed back, Meta NOT called', async () => {
    afterReserve = () => { optOut = STOPPED }
    const r = await retryWhatsAppConfirmation(RETRY, { attemptNonce: 'n2' })
    expect(r).toMatchObject({ ok: false, reason: 'opted_out' })
    expect(sends).toBe(0)
    expect(releases).toEqual(['wa_reg_reg-1__r_n2'])
  })

  it('a read failure at the second check hands the hold back and propagates (route: send_failed)', async () => {
    afterReserve = () => { optOutReadFails = true }
    await expect(retryWhatsAppConfirmation(RETRY, { attemptNonce: 'n3' })).rejects.toThrow('Firestore unavailable')
    expect(sends).toBe(0)
    expect(releases).toEqual(['wa_reg_reg-1__r_n3'])
  })

  it('opted in ⇒ the retry sends as before', async () => {
    const r = await retryWhatsAppConfirmation(RETRY, { attemptNonce: 'n4' })
    expect(r).toMatchObject({ ok: true })
    expect(sends).toBe(1)
  })
})

// ─── Certificate ───────────────────────────────────────────────────────────────────────────────────

describe('certificate WhatsApp — STOP at the send boundary', () => {
  it('STOP ⇒ Meta NOT called, nothing reserved; one skipped row per certificate (deterministic)', async () => {
    optOut = STOPPED
    await sendCertificateWhatsApp(CERT); await sendCertificateWhatsApp(CERT); await tick()
    expect(sends).toBe(0)
    nothingFunded()
    expect(new Set(emailLogs.map(r => r.__id))).toEqual(new Set(['waoptout_wa_cert_cert-1']))
    expect(emailLogs[0]).toMatchObject({ status: 'skipped', error: STOP_REASON, costPaise: 0, templateKey: 'certificate_ready' })
  })

  it('STOP after the hold ⇒ handed back, Meta NOT called', async () => {
    afterReserve = () => { optOut = STOPPED }
    await sendCertificateWhatsApp(CERT); await tick()
    expect(sends).toBe(0)
    expect(releases).toEqual(['wa_cert_cert-1'])
    expect(emailLogs.at(-1)).toMatchObject({ status: 'skipped', error: STOP_REASON })
  })

  it('a read failure ⇒ nothing sent, any hold handed back', async () => {
    afterReserve = () => { optOutReadFails = true }
    await sendCertificateWhatsApp(CERT); await tick()
    expect(sends).toBe(0)
    expect(releases).toEqual(['wa_cert_cert-1'])
  })

  it('opted in ⇒ unchanged: sent once', async () => {
    await sendCertificateWhatsApp(CERT); await tick()
    expect(sends).toBe(1)
  })
})

// ─── Wiring: every transactional path goes through a guarded sender ────────────────────────────────

describe('every transactional send boundary is guarded; nothing else calls Meta for attendees', () => {
  const guarded = ['lib/registrations/sendWhatsAppConfirmation.ts', 'lib/email-logs/whatsappRetry.ts', 'lib/certificates/whatsapp.ts']

  it.each(guarded)('%s re-reads STOP before funding AND immediately before provider.sendTemplate', (file) => {
    const src = read(file)
    const reserve = src.indexOf('await reserveWhatsAppFunding(')
    const send = src.indexOf('provider.sendTemplate(')
    const checks = [...src.matchAll(/isWhatsAppNumberOptedOut\(normalizedPhone\)/g)].map(m => m.index ?? -1)
    expect(checks).toHaveLength(2)
    expect(checks[0]).toBeLessThan(reserve)
    expect(checks[1]).toBeGreaterThan(reserve)
    expect(checks[1]).toBeLessThan(send)
    // nothing that could call Meta sits between the second check and the send
    expect(src.slice(checks[1], send)).not.toMatch(/await (?!giveBack)(?!isWhatsAppNumberOptedOut)\w/)
  })

  it('the attendee senders are the only transactional callers of sendTemplate (+ broadcast job, organizer channel)', () => {
    const callers = ['lib/broadcasts/whatsappJob.ts', 'lib/notifications/organizerWhatsApp.ts', ...guarded]
    for (const f of callers) expect(read(f)).toContain('sendTemplate(')
  })

  it('approval and the outbox reach WhatsApp only through the guarded confirmation sender', () => {
    expect(read('lib/registrations/approvalWhatsApp.ts')).toContain("import { sendWhatsAppConfirmation, recordUnknownOutcome } from './sendWhatsAppConfirmation'")
    expect(read('lib/registrations/sendConfirmationEmail.ts')).toContain('await sendWhatsAppConfirmation({')
    // The email is sent first and independently; WhatsApp runs in `finally` — suppression cannot touch it.
    const d = read('lib/notifications/attendeeDelivery.ts')
    expect(d.indexOf('await sendConfirmationEmailOutcome(args)')).toBeLessThan(d.indexOf('await sendConfirmationWhatsApp(args)'))
  })

  it('webhook recovery and the hold sweep never send (no provider in either)', () => {
    for (const f of ['lib/whatsapp/acceptanceRecovery.ts', 'lib/whatsapp/funding.ts']) {
      expect(read(f)).not.toMatch(/sendTemplate|getMetaProvider/)
    }
  })

  it('the retry route records a suppressed attempt as skipped (not retryable) and answers 409', () => {
    const route = read('app/api/organizer/whatsapp-logs/[logId]/retry/route.ts')
    expect(route).toContain("opted_out:            409,")
    expect(route).toContain("if (!result.ok && result.reason === 'opted_out') {")
    // Batch 7.2 (L-6) — the same suppression write, now with the retry-history entry (who, outcome)
    expect(route).toContain("await logRef.update({ status: 'skipped', error: result.error, updatedAt: FieldValue.serverTimestamp(), ...retryEntry(authz.callerUid, 'opted_out') })")
  })

  it('broadcast STOP is unchanged (still enforced by whatsappBroadcastSendBlock)', () => {
    const src = read('lib/whatsapp/broadcastConsent.ts')
    expect(src).toContain("if (stop.exists && (stop.data() as { state?: unknown }).state === 'opted_out') return 'opted_out'")
    expect(read('lib/broadcasts/whatsappJob.ts')).toContain('whatsappBroadcastSendBlock')
  })
})

// ─── Phase 5B.1 · recoverable suppression after START ─────────────────────────────────────────────

describe('5B.1 · a STOP-suppressed row is a manual-retry candidate (never automatic)', () => {
  it('the predicate: skipped + the STOP reason + never accepted', async () => {
    const { isStopSuppressedWhatsAppLog, WHATSAPP_STOP_SKIP_REASON, isWalletSkippedWhatsAppLog } = await import('@/lib/email-logs/types')
    expect(WHATSAPP_STOP_SKIP_REASON).toBe(STOP_REASON)
    expect(consent.WHATSAPP_SKIP_REASONS.opted_out).toBe(WHATSAPP_STOP_SKIP_REASON)       // one source, text unchanged
    expect(isStopSuppressedWhatsAppLog({ status: 'skipped', error: STOP_REASON })).toBe(true)
    expect(isStopSuppressedWhatsAppLog({ status: 'skipped', error: `  ${STOP_REASON}  ` })).toBe(true)
    expect(isStopSuppressedWhatsAppLog({ status: 'skipped', error: STOP_REASON, providerMessageId: 'wamid.X' })).toBe(false)
    expect(isStopSuppressedWhatsAppLog({ status: 'failed', error: STOP_REASON })).toBe(false)
    expect(isStopSuppressedWhatsAppLog({ status: 'sent' })).toBe(false)
    expect(isStopSuppressedWhatsAppLog({ status: 'skipped', error: 'Insufficient wallet balance' })).toBe(false)
    expect(isWalletSkippedWhatsAppLog({ status: 'skipped', error: STOP_REASON })).toBe(false)   // the two stay distinct
  })

  it('START itself never sends or re-queues anything: inbound processing only writes the consent record + audit', () => {
    const src = read('lib/whatsapp/broadcastConsent.ts')
    const fn = src.slice(src.indexOf('export async function applyInboundOptCommands'), src.indexOf('// ─── Eligibility'))
    expect(fn).not.toMatch(/sendWhatsAppConfirmation|retryWhatsAppConfirmation|sendCertificateWhatsApp|sendTemplate|enqueue|outbox/)
    expect([...fn.matchAll(/txn\.(set|create|update)\((\w+)/g)].map(m => m[2])).toEqual(['stateRef', 'auditRef'])
    expect(read('app/api/webhooks/whatsapp/route.ts')).not.toMatch(/sendWhatsAppConfirmation|retryWhatsAppConfirmation/)
  })

  it('the automatic one-attempt guard is unchanged: a suppressed confirmation is never re-sent by a re-invocation after START', async () => {
    registration = { ...registration, whatsappStatus: 'skipped_opted_out' }
    optOut = { ...STOPPED, state: 'opted_in', keyword: 'START' }
    await sendWhatsAppConfirmation(ARGS); await tick()
    expect(sends).toBe(0)
    nothingFunded()
  })

  it('the MANUAL retry of a skipped_opted_out confirmation after START sends once and is accepted once', async () => {
    registration = { ...registration, whatsappStatus: 'skipped_opted_out', whatsappFailureReason: STOP_REASON }
    optOut = { ...STOPPED, state: 'opted_in', keyword: 'START' }
    const r = await retryWhatsAppConfirmation(RETRY, { attemptNonce: 'after-start' })
    expect(r).toMatchObject({ ok: true })
    expect(sends).toBe(1)
    expect(reserves).toEqual(['wa_reg_reg-1__r_after-start'])
    expect(acceptances).toEqual(['wamid.OK.1'])
    expect(optOutReads).toBe(2)                                               // re-read twice at the boundary
  })

  it('the retry route offers / claims a STOP-suppressed row only with the STOP record re-read, and keeps the suppression', () => {
    const route = read('app/api/organizer/whatsapp-logs/[logId]/retry/route.ts')
    expect(route).toContain('const stopSuppressed = isStopSuppressedWhatsAppLog(l)')
    expect(route).toContain("if (regData.whatsappStatus === 'sent') {")
    expect(route).toContain('const stop = key ? await tx.get(adminDb.collection(WHATSAPP_OPT_OUTS).doc(key)) : null')
    expect(route).toContain("suppressions: FieldValue.arrayUnion({ reason: l.error ?? WHATSAPP_OPTED_OUT_REASON, supersededAt: Timestamp.now(), by: 'manual_retry' })")
    // reads happen before the claim write (transaction rule)
    expect(route.indexOf('await tx.get(adminDb.collection(WHATSAPP_OPT_OUTS)')).toBeLessThan(route.indexOf("status: 'queued', updatedAt"))
    const list = read('app/api/organizer/whatsapp-logs/route.ts')
    expect(list).toContain('|| stopRetryable(doc.id))')
    // Phase 5B.2 — keyed by the REGISTRATION'S current number (batched), fail closed on any read failure
    // (behaviour: tests/unit/whatsappLogsStopResend.test.ts).
    expect(list).toContain("adminDb.getAll(...regIds.slice(i, i + 300).map(id => adminDb.collection('registrations').doc(id)))")
    expect(list).toContain('await optedOutPhoneKeys([...suppressedKeys.values()])')
    expect(list).toMatch(/\} catch \{\s*stillOptedOut = null\s*\}/)
  })
})
