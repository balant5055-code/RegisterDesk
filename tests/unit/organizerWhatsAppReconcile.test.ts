// Phase 5A.1 — organizer WhatsApp: Meta callback correlation, webhook reconciliation, and the 5xx copy.
//
// Organizer WhatsApp is FREE (platform → organizer). Before 5A.1 its sends carried no callback data, so
// an UNKNOWN outcome (Meta 5xx, timeout) could never be settled: Meta's status webhook had nothing to
// match. Now every send names the ONE log row it writes (`rd1:org:waorg_…`), and the webhook upgrades
// that exact row — then the ordinary status update advances it (delivered / read / failed).
//
// Driven through the REAL code: sendOrganizerWhatsApp → writeEmailLog, the webhook parser
// (parseWhatsAppStatusEvents), reconcileWhatsAppAcceptance and applyWhatsAppDeliveryStatus — in the
// webhook route's order — over an in-memory Firestore that records every collection touched (the
// "no billing" proof). Real-Firestore transactions: tests/emulator/organizerWhatsAppReconcile.emu.test.ts.
//
// Phase 5A.2 — the row is written PENDING ('queued') before Meta is called, and the provider response
// updates it in a transaction that never overwrites what the webhook already recorded.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

type Doc = Record<string, unknown>
type Outcome = 'ok' | 'http500' | 'http503' | 'timeout' | 'throw' | 'r400'

const DELETE = { __delete: true }
const store = new Map<string, Map<string, Doc>>()      // collection → id → doc
const touched = new Set<string>()                        // every collection read or written
let writes = 0
let outcome: Outcome = 'ok'
const sent: Array<{ callbackData?: string }> = []
// Phase 5A.2 — hooks into the send: what the row looked like when Meta was called, a webhook that
// lands WHILE the send is in flight (before the provider response is persisted), a failing pending write.
const rowAtSend: Array<Doc | null> = []
let during: null | ((callbackData: string) => Promise<void>) = null
let failPending = false

const col = (name: string) => { touched.add(name); if (!store.has(name)) store.set(name, new Map()); return store.get(name)! }
const applyPatch = (cur: Doc, patch: Doc): Doc => {
  const next = { ...cur }
  for (const [k, v] of Object.entries(patch)) { if (v === DELETE) delete next[k]; else next[k] = v }
  return next
}
let autoSeq = 0
function docRef(name: string, id: string) {
  return {
    id, path: `${name}/${id}`, __col: name,
    get: async () => { const d = col(name).get(id); return { exists: !!d, id, data: () => d } },
    set: async (data: Doc) => {
      if (failPending && data.status === 'queued') throw new Error('simulated pending-row write failure')
      writes++; col(name).set(id, { ...data })
    },
    update: async (patch: Doc) => { writes++; const c = col(name).get(id); if (!c) throw new Error('NOT_FOUND'); col(name).set(id, applyPatch(c, patch)) },
  }
}
type Ref = ReturnType<typeof docRef>

vi.mock('firebase-admin/firestore', () => ({
  FieldValue: { serverTimestamp: () => 'TS', delete: () => DELETE, increment: (n: number) => n, arrayUnion: (...a: unknown[]) => a },
  Timestamp: { fromMillis: (ms: number) => ({ ms }), now: () => ({ ms: 0 }) },
}))
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: {
    collection: (name: string) => ({
      doc: (id?: string) => docRef(name, id ?? `auto${++autoSeq}`),
      // '==' (the status updater's wamid lookup) and '<=' on a Timestamp-like { ms } (the 5A.3 sweep).
      where: (field: string, op: string, value: unknown) => ({
        limit: (n: number) => ({
          get: async () => {
            const ms = (v: unknown) => (v && typeof v === 'object' && 'ms' in v ? (v as { ms: number }).ms : NaN)
            const match = (d: Doc) => op === '<=' ? ms(d[field]) <= ms(value) : d[field] === value
            const docs = [...col(name).entries()].filter(([, d]) => match(d)).slice(0, n).map(([id]) => ({ id, ref: docRef(name, id) }))
            return { empty: docs.length === 0, size: docs.length, docs }
          },
        }),
      }),
    }),
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
      get: async (ref: Ref) => ref.get(),
      update: (ref: Ref, patch: Doc) => { writes++; const c = col(ref.__col).get(ref.id); if (!c) throw new Error('NOT_FOUND'); col(ref.__col).set(ref.id, applyPatch(c, patch)) },
      set: (ref: Ref, data: Doc) => { writes++; col(ref.__col).set(ref.id, { ...data }) },
      create: (ref: Ref, data: Doc) => { writes++; col(ref.__col).set(ref.id, { ...data }) },
      delete: () => {},
    }),
  },
}))

function providerResult(): Doc {
  switch (outcome) {
    case 'ok':      return { success: true, messageId: 'wamid.ORG.OK', status: 'accepted' }
    case 'http500': return { success: false, error: 'Meta API server error', httpStatus: 500, retriable: true }
    case 'http503': return { success: false, error: 'Meta API server error', httpStatus: 503, retriable: true }
    case 'timeout': return { success: false, error: 'Meta API request timed out', retriable: true }
    case 'r400':    return { success: false, error: 'Invalid parameter', code: 100, httpStatus: 400, retriable: false }
    case 'throw':   throw new Error('socket hang up')
  }
}
vi.mock('@/lib/whatsapp', () => ({
  getMetaProvider: async () => ({
    phoneNumberId: 'PN', apiVersion: 'v21.0',
    sendTemplate: async (m: { callbackData?: string }) => {
      sent.push({ callbackData: m.callbackData })
      const id = String(m.callbackData).split(':')[2]
      const at = col('emailLogs').get(id)
      rowAtSend.push(at ? { ...at } : null)
      if (during) await during(String(m.callbackData))
      return providerResult()
    },
  }),
  hasWhatsAppTemplate: () => true,
  resolveWhatsAppTemplateByType: () => ({ ok: true, message: { to: '+919000000001', templateName: 'organizer_notice', languageCode: 'en', bodyParameters: [] } }),
}))
vi.mock('@/lib/communications/resolveCommunicationConfig', () => ({
  getCommunicationConfig: async () => ({ whatsapp: { enabled: true, pricePaise: 35 } }),
}))
vi.mock('@/lib/organizer/recipients', () => ({ resolveOrganizerRecipients: async () => ({ mobileE164: '+919000000001', email: 'org@x.test', name: 'Org' }) }))
vi.mock('@/lib/communication/phone', async orig => ({ ...(await orig<typeof import('@/lib/communication/phone')>()), validatePhoneNumber: (p: string) => ({ valid: true, normalizedPhone: p }) }))

const { sendOrganizerWhatsApp }       = await import('@/lib/notifications/organizerWhatsApp')
const { reconcileWhatsAppAcceptance } = await import('@/lib/whatsapp/acceptanceRecovery')
const { applyWhatsAppDeliveryStatus } = await import('@/lib/email-logs/whatsappStatus')
const { parseWhatsAppStatusEvents }   = await import('@/lib/whatsapp/webhookStatus')
const { callbackDataFor, parseCallbackData } = await import('@/lib/whatsapp/acceptance')
const fr = await import('@/lib/whatsapp/failureReason')

const SERVER_ERROR_TEXT = 'WhatsApp reported a server error and did not confirm whether the message was delivered.'
const ORG = { type: 'ORGANIZER_PAYOUT_PROCESSED' as never, organizerUid: 'org-1', variables: { organizerName: 'Org' }, eventSlug: 'evt-1', eventName: 'Marathon' }
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

const logs = () => col('emailLogs')
const onlyRow = () => { const all = [...logs().entries()]; expect(all).toHaveLength(1); return { id: all[0][0], row: all[0][1] } }

/** A Meta status webhook body, exactly as Meta shapes it (biz_opaque_callback_data echoed). */
function metaWebhook(wamid: string, status: 'sent' | 'delivered' | 'read' | 'failed', callbackData?: string, ts = 1_763_000_000) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { statuses: [{
      id: wamid, status, timestamp: String(ts), recipient_id: '919000000001',
      ...(callbackData ? { biz_opaque_callback_data: callbackData } : {}),
      ...(status === 'failed' ? { errors: [{ code: 131026, title: 'Message undeliverable', message: 'Receiver is incapable of receiving this message' }] } : {}),
    }] } }] }],
  }
}
/** The webhook route's order for each status event: reconcile the acceptance, then apply the status. */
async function deliverWebhook(body: unknown) {
  const out: Array<{ reconcile: string; applied: number }> = []
  for (const e of parseWhatsAppStatusEvents(body)) {
    const reconcile = await reconcileWhatsAppAcceptance(e)
    const applied = await applyWhatsAppDeliveryStatus(e)
    out.push({ reconcile, applied })
  }
  return out
}
async function sendWith(o: Outcome) {
  outcome = o
  await sendOrganizerWhatsApp(ORG)
  return onlyRow()
}

beforeEach(() => {
  store.clear(); touched.clear(); sent.length = 0; writes = 0; outcome = 'ok'
  rowAtSend.length = 0; during = null; failPending = false
})

// ─── Callback correlation ──────────────────────────────────────────────────────────────────────────

describe('callback correlation — every organizer send names its own log row', () => {
  it('the send carries rd1:org:<logId>, and the outcome row is written under exactly that id', async () => {
    const { id } = await sendWith('http503')
    expect(id).toMatch(/^waorg_[a-f0-9]{32}$/)
    expect(sent).toEqual([{ callbackData: `rd1:org:${id}` }])
  })

  it.each<Outcome>(['ok', 'http503', 'timeout', 'throw', 'r400'])('%s ⇒ the row id always matches the callback (one send, one row)', async (o) => {
    const { id } = await sendWith(o)
    expect(sent[0].callbackData).toBe(`rd1:org:${id}`)
  })

  it('two sends get two different ids — a callback never names someone else’s row', async () => {
    outcome = 'http503'
    await sendOrganizerWhatsApp(ORG); await sendOrganizerWhatsApp(ORG)
    const ids = [...logs().keys()]
    expect(new Set(ids).size).toBe(2)
    expect(sent.map(s => s.callbackData)).toEqual(ids.map(id => `rd1:org:${id}`))
  })

  it('the callback format round-trips, and only a waorg_ row id is accepted', () => {
    expect(callbackDataFor({ kind: 'organizer', logId: 'waorg_abc' })).toBe('rd1:org:waorg_abc')
    expect(parseCallbackData('rd1:org:waorg_abc')).toEqual({ kind: 'organizer', logId: 'waorg_abc' })
    expect(parseCallbackData('rd1:org:someOtherLog')).toBeNull()        // not an organizer row
    expect(parseCallbackData('rd1:org:waorg_a:extra')).toBeNull()
    expect(parseCallbackData('rd1:org:waorg_a/b')).toBeNull()           // unsafe id
    expect(parseCallbackData('rd1:org:')).toBeNull()
  })

  it('the existing callback kinds are unchanged', () => {
    expect(parseCallbackData('rd1:reg:R1:wa_reg_R1')).toEqual({ kind: 'registration', registrationId: 'R1', unitKey: 'wa_reg_R1' })
    expect(parseCallbackData('rd1:bc:J1:r0000001')).toEqual({ kind: 'broadcast', jobId: 'J1', recipientId: 'r0000001' })
    expect(parseCallbackData('rd1:cert:C1:R1')).toEqual({ kind: 'certificate', certificateId: 'C1', registrationId: 'R1' })
  })

  it('the webhook parser extracts the echoed callback and the wamid', () => {
    expect(parseWhatsAppStatusEvents(metaWebhook('wamid.X', 'sent', 'rd1:org:waorg_1'))).toEqual([
      { wamid: 'wamid.X', status: 'sent', timestampMs: 1_763_000_000_000, callbackData: 'rd1:org:waorg_1' },
    ])
  })
})

// ─── Unknown delivery state + copy ─────────────────────────────────────────────────────────────────

describe('unknown delivery state — recorded unknown, never as a definite failure', () => {
  it.each<Outcome>(['http500', 'http503'])('Meta %s ⇒ deliveryUnknown, the approved server-error sentence, diagnostics kept', async (o) => {
    const { row } = await sendWith(o)
    expect(row).toMatchObject({ status: 'failed', deliveryUnknown: true, error: SERVER_ERROR_TEXT, costPaise: 0, channel: 'whatsapp' })
    expect(String(row.providerResponse)).toMatch(/^HTTP 50[03] · /)
    expect(row.providerMessageId).toBeUndefined()
  })

  it.each<Outcome>(['timeout', 'throw'])('%s (no answer at all) ⇒ deliveryUnknown; the sentence does not claim a server error', async (o) => {
    const { row } = await sendWith(o)
    expect(row).toMatchObject({ status: 'failed', deliveryUnknown: true })
    expect(String(row.error)).toBe('Delivery status unknown — no response from Meta.')
  })

  it('a definite 4xx refusal ⇒ failed, no unknown flag', async () => {
    const { row } = await sendWith('r400')
    expect(row).toMatchObject({ status: 'failed', error: 'Invalid parameter' })
    expect(row.deliveryUnknown).toBeUndefined()
  })

  it('success ⇒ sent with the wamid, nothing unknown', async () => {
    const { row } = await sendWith('ok')
    expect(row).toMatchObject({ status: 'sent', providerMessageId: 'wamid.ORG.OK' })
    expect(row.deliveryUnknown).toBeUndefined()
  })
})

// ─── Acceptance reconciliation ─────────────────────────────────────────────────────────────────────

describe('acceptance reconciliation — Meta’s webhook settles the unknown row in place', () => {
  it.each<Outcome>(['http503', 'http500', 'timeout', 'throw'])('%s, then Meta reports "sent" ⇒ the SAME row becomes sent with the wamid', async (o) => {
    const { id } = await sendWith(o)
    const r = await deliverWebhook(metaWebhook('wamid.LATE', 'sent', `rd1:org:${id}`))
    expect(r).toEqual([{ reconcile: 'recovered', applied: 1 }])
    const { id: after, row } = onlyRow()                               // no second row
    expect(after).toBe(id)
    expect(row).toMatchObject({ status: 'sent', waStatus: 'sent', providerMessageId: 'wamid.LATE', recoveredFrom: 'webhook' })
    expect(row.deliveryUnknown).toBeUndefined()
    expect(row.error).toBeUndefined()
    expect(row.providerResponse).toBeUndefined()                         // the stale "HTTP 503" is gone
  })

  it('then delivered and read advance it as for any message', async () => {
    const { id } = await sendWith('http503')
    await deliverWebhook(metaWebhook('wamid.LATE', 'sent', `rd1:org:${id}`, 100))
    await deliverWebhook(metaWebhook('wamid.LATE', 'delivered', `rd1:org:${id}`, 101))
    await deliverWebhook(metaWebhook('wamid.LATE', 'read', `rd1:org:${id}`, 102))
    expect(onlyRow().row).toMatchObject({ status: 'delivered', waStatus: 'read', providerMessageId: 'wamid.LATE' })
  })

  it('the FIRST callback Meta sends may be "delivered" — the row is still settled', async () => {
    const { id } = await sendWith('timeout')
    const r = await deliverWebhook(metaWebhook('wamid.LATE', 'delivered', `rd1:org:${id}`))
    expect(r).toEqual([{ reconcile: 'recovered', applied: 1 }])
    expect(onlyRow().row).toMatchObject({ status: 'delivered', waStatus: 'delivered', providerMessageId: 'wamid.LATE' })
  })

  it('a row that was already sent (wamid stored) ⇒ "already"; the status still advances', async () => {
    const { id } = await sendWith('ok')
    const r = await deliverWebhook(metaWebhook('wamid.ORG.OK', 'delivered', `rd1:org:${id}`))
    expect(r).toEqual([{ reconcile: 'already', applied: 1 }])
    expect(onlyRow().row).toMatchObject({ status: 'delivered', providerMessageId: 'wamid.ORG.OK' })
  })
})

// ─── Failure reconciliation ────────────────────────────────────────────────────────────────────────

describe('failure reconciliation — Meta accepted, then reported it undeliverable', () => {
  it('an unknown row ⇒ a DEFINITE failure with Meta’s own reason (no longer unknown)', async () => {
    const { id } = await sendWith('http503')
    const r = await deliverWebhook(metaWebhook('wamid.LATE', 'failed', `rd1:org:${id}`))
    expect(r).toEqual([{ reconcile: 'recovered', applied: 1 }])
    const { row } = onlyRow()
    expect(row).toMatchObject({ status: 'failed', waStatus: 'failed', providerMessageId: 'wamid.LATE' })
    expect(row.error).toBe('Message undeliverable: Receiver is incapable of receiving this message')
    expect(row.providerResponse).toBe('code 131026 · Message undeliverable')
    expect(row.deliveryUnknown).toBeUndefined()
  })

  it('a sent row reported failed ⇒ failed, same row', async () => {
    const { id } = await sendWith('ok')
    await deliverWebhook(metaWebhook('wamid.ORG.OK', 'failed', `rd1:org:${id}`))
    expect(onlyRow().row).toMatchObject({ status: 'failed', waStatus: 'failed', providerMessageId: 'wamid.ORG.OK' })
  })

  it('a delivered message never "fails" afterwards (existing monotonic rule)', async () => {
    const { id } = await sendWith('timeout')
    await deliverWebhook(metaWebhook('wamid.LATE', 'delivered', `rd1:org:${id}`, 100))
    await deliverWebhook(metaWebhook('wamid.LATE', 'failed', `rd1:org:${id}`, 101))
    expect(onlyRow().row).toMatchObject({ status: 'delivered', waStatus: 'delivered' })
  })
})

// ─── Duplicate webhook delivery ────────────────────────────────────────────────────────────────────

describe('duplicate webhook delivery is idempotent', () => {
  it('the same callback delivered three times ⇒ one upgrade, then no writes at all', async () => {
    const { id } = await sendWith('http503')
    const body = metaWebhook('wamid.LATE', 'sent', `rd1:org:${id}`)
    expect(await deliverWebhook(body)).toEqual([{ reconcile: 'recovered', applied: 1 }])
    const snapshot = JSON.stringify(onlyRow().row)
    const before = writes
    expect(await deliverWebhook(body)).toEqual([{ reconcile: 'already', applied: 0 }])
    expect(await deliverWebhook(body)).toEqual([{ reconcile: 'already', applied: 0 }])
    expect(writes).toBe(before)
    expect(JSON.stringify(onlyRow().row)).toBe(snapshot)
  })

  it('a duplicate "failed" after the failure was applied changes nothing', async () => {
    const { id } = await sendWith('timeout')
    const body = metaWebhook('wamid.LATE', 'failed', `rd1:org:${id}`)
    await deliverWebhook(body)
    const snapshot = JSON.stringify(onlyRow().row)
    expect(await deliverWebhook(body)).toEqual([{ reconcile: 'already', applied: 0 }])
    expect(JSON.stringify(onlyRow().row)).toBe(snapshot)
  })

  it('a callback carrying a DIFFERENT wamid for a settled row is refused — one row, one message', async () => {
    const { id } = await sendWith('http503')
    await deliverWebhook(metaWebhook('wamid.FIRST', 'sent', `rd1:org:${id}`))
    const r = await deliverWebhook(metaWebhook('wamid.OTHER', 'sent', `rd1:org:${id}`))
    expect(r).toEqual([{ reconcile: 'conflict', applied: 0 }])
    expect(onlyRow().row.providerMessageId).toBe('wamid.FIRST')
  })
})

// ─── Log lookup safety ─────────────────────────────────────────────────────────────────────────────

describe('log lookup — the callback only ever resolves its own organizer WhatsApp row', () => {
  it('a callback naming a row that was never written writes nothing (and creates nothing)', async () => {
    const r = await deliverWebhook(metaWebhook('wamid.EARLY', 'sent', 'rd1:org:waorg_notwrittenyet'))
    expect(r).toEqual([{ reconcile: 'missing', applied: 0 }])
    expect(logs().size).toBe(0)
  })

  it('a waorg_ id pointing at a non-WhatsApp row is left alone', async () => {
    logs().set('waorg_email', { channel: 'email', status: 'failed' })
    expect(await deliverWebhook(metaWebhook('wamid.Y', 'sent', 'rd1:org:waorg_email'))).toEqual([{ reconcile: 'missing', applied: 0 }])
    expect(logs().get('waorg_email')).toEqual({ channel: 'email', status: 'failed' })
  })

  it('a skipped row (never sent) is left alone', async () => {
    logs().set('waorg_skip', { channel: 'whatsapp', status: 'skipped' })
    expect((await deliverWebhook(metaWebhook('wamid.Y', 'sent', 'rd1:org:waorg_skip')))[0].reconcile).toBe('missing')
    expect(logs().get('waorg_skip')).toEqual({ channel: 'whatsapp', status: 'skipped' })
  })

  it('a callback that is not an organizer reference never reaches the organizer path', async () => {
    const { id } = await sendWith('http503')
    expect((await deliverWebhook(metaWebhook('wamid.Z', 'sent', `rd1:org:${id.replace('waorg_', 'xx_')}`)))[0].reconcile).toBe('no_ref')
    expect(onlyRow().row.deliveryUnknown).toBe(true)
  })
})

// ─── No billing ────────────────────────────────────────────────────────────────────────────────────

describe('organizer WhatsApp stays FREE — no wallet, ledger, hold or usage record', () => {
  const BILLING = ['walletTransactions', 'organizerWallets', 'communicationUsage', 'whatsappFundingHolds', 'serviceAllowanceLedgers', 'registrations', 'certificates', 'whatsappBroadcastJobs']

  it.each<Outcome>(['ok', 'http503', 'timeout', 'r400'])('send (%s) + sent/delivered/failed webhooks touch ONLY emailLogs', async (o) => {
    const { id } = await sendWith(o)
    const wamid = o === 'ok' ? 'wamid.ORG.OK' : 'wamid.LATE'
    await deliverWebhook(metaWebhook(wamid, 'sent', `rd1:org:${id}`, 100))
    await deliverWebhook(metaWebhook(wamid, 'delivered', `rd1:org:${id}`, 101))
    await deliverWebhook(metaWebhook(wamid, 'failed', `rd1:org:${id}`, 102))
    // Batch 7.2 (M-4) — plus the one STOP READ (the number's consent record): never written, never billing
    expect([...touched]).toEqual(['whatsappBroadcastOptOuts', 'emailLogs'])
    for (const c of BILLING) expect(store.has(c), c).toBe(false)
    expect(onlyRow().row.costPaise).toBe(0)
  })

  it('the reconciler sits BEFORE the usage / registration / certificate paths, and imports nothing billable', () => {
    const rec = read('lib/whatsapp/acceptanceRecovery.ts')
    const org = rec.indexOf("if (ref.kind === 'organizer')")
    expect(org).toBeGreaterThan(0)
    expect(org).toBeLessThan(rec.indexOf("collection('communicationUsage')"))
    expect(org).toBeLessThan(rec.indexOf("if (ref.kind === 'broadcast')"))
    const mod = read('lib/notifications/organizerWhatsAppReconcile.ts')
    for (const banned of ['wallet', 'funding', 'Ledger', 'communicationUsage', 'reserve', 'deduct']) {
      expect(mod.split('\n').filter(l => l.startsWith('import')).join('\n')).not.toContain(banned)
    }
    expect(mod).not.toMatch(/collection\('(?!emailLogs)/)
  })

  it('the organizer sender still writes costPaise 0 and imports no funding', () => {
    const src = read('lib/notifications/organizerWhatsApp.ts')
    expect(src).toContain('costPaise:      0')
    expect(src).not.toMatch(/funding|reserveWhatsApp|deductWallet/)
  })
})

// ─── Existing 5xx copy and status ──────────────────────────────────────────────────────────────────

describe('the organizer-facing copy and status for a Meta 5xx', () => {
  it('describeWhatsAppFailure: every 5xx reads the approved sentence, whatever its label', () => {
    expect(fr.describeWhatsAppFailure({ httpStatus: 500 })).toMatchObject({ reason: 'META_SERVER_ERROR', message: SERVER_ERROR_TEXT })
    expect(fr.describeWhatsAppFailure({ httpStatus: 503, code: 4 }).message).toBe(SERVER_ERROR_TEXT)
    expect(fr.describeWhatsAppFailure({ httpStatus: 502, code: 1 }).message).toBe(SERVER_ERROR_TEXT)
    expect(fr.WHATSAPP_SERVER_ERROR_UNCONFIRMED_MESSAGE).toBe(SERVER_ERROR_TEXT)
  })

  it('a definite refusal keeps its own sentence (a "temporary" code on a 4xx, a 429, a 400)', () => {
    expect(fr.describeWhatsAppFailure({ httpStatus: 400, code: 1 }).message).toBe('WhatsApp temporarily failed to process this message.')
    expect(fr.describeWhatsAppFailure({ httpStatus: 429, code: 130429 }).message).not.toBe(SERVER_ERROR_TEXT)
    expect(fr.describeWhatsAppFailure({ httpStatus: 400, code: 131030 }).message).not.toBe(SERVER_ERROR_TEXT)
  })

  it('the stored reason for a 5xx is the same sentence', () => {
    expect(fr.describeUncertainWhatsAppOutcome({ httpStatus: 503, error: 'x' })).toBe(SERVER_ERROR_TEXT)
  })

  it('the logs page labels the state "Unknown" and still lets deliveryUnknown win over status', () => {
    const ui = read('app/(dashboard)/dashboard/communications/whatsapp-logs/WhatsAppLogsClient.tsx')
    expect(ui).toContain("unknown: 'Unknown',")
    expect(ui).toContain("{ value: 'unknown',   label: 'Unknown' },")
    expect(ui).not.toContain("'Status unknown'")
    const fn = ui.slice(ui.indexOf('function effectiveStatus'), ui.indexOf('const STATUS_LABELS'))
    expect(fn.indexOf("if (log.deliveryUnknown) return 'unknown'")).toBeGreaterThan(0)
    expect(fn.indexOf('deliveryUnknown')).toBeLessThan(fn.indexOf("log.status === 'failed'"))
  })

  it('the logs route classifies failed rows with the same describeWhatsAppFailure (5xx ⇒ the approved sentence)', () => {
    const route = read('app/api/organizer/whatsapp-logs/route.ts')
    expect(route).toContain('describeWhatsAppFailure({ code, httpStatus, error: strOrNull(d.error) })')
    expect(route).toContain('failureMessage:    described?.message ?? null')
  })
})

// ─── Phase 5A.2 · the pending row lifecycle ────────────────────────────────────────────────────────

describe('5A.2 · the row is written PENDING before Meta is called', () => {
  it.each<Outcome>(['ok', 'http503', 'timeout', 'throw', 'r400'])('%s ⇒ when Meta is called, the row already exists as queued, with no wamid', async (o) => {
    const { id } = await sendWith(o)
    expect(rowAtSend).toHaveLength(1)
    expect(rowAtSend[0]).toMatchObject({ status: 'queued', channel: 'whatsapp', provider: 'meta', costPaise: 0, organizerUid: 'org-1', waPendingSince: 'TS' })
    expect(rowAtSend[0]?.providerMessageId).toBeUndefined()
    expect(sent[0].callbackData).toBe(`rd1:org:${id}`)
  })

  it.each<[Outcome, Doc]>([
    ['ok',      { status: 'sent', providerMessageId: 'wamid.ORG.OK' }],
    ['http503', { status: 'failed', deliveryUnknown: true, error: SERVER_ERROR_TEXT }],
    ['timeout', { status: 'failed', deliveryUnknown: true, error: 'Delivery status unknown — no response from Meta.' }],
    ['throw',   { status: 'failed', deliveryUnknown: true, error: 'Delivery status unknown — no response from Meta.' }],
    ['r400',    { status: 'failed', error: 'Invalid parameter' }],
  ])('%s ⇒ the provider response UPDATES that same row (one row, never a second)', async (o, expected) => {
    const { row } = await sendWith(o)
    expect(row).toMatchObject(expected)
    if (o === 'r400' || o === 'ok') expect(row.deliveryUnknown).toBeUndefined()
  })

  it('the transport detail of a thrown send is kept in providerResponse', async () => {
    const { row } = await sendWith('throw')
    expect(row.providerResponse).toBe('HTTP - · code - · socket hang up')
  })

  it('a failed pending write does not lose the message’s row: the outcome step creates it under the same id', async () => {
    failPending = true
    const { id, row } = await sendWith('http503')
    expect(rowAtSend).toEqual([null])
    expect(sent[0].callbackData).toBe(`rd1:org:${id}`)
    expect(row).toMatchObject({ status: 'failed', deliveryUnknown: true, error: SERVER_ERROR_TEXT, costPaise: 0, organizerUid: 'org-1', channel: 'whatsapp' })
  })
})

describe('5A.2 · a webhook that lands BEFORE the provider response is persisted', () => {
  // Meta's callback arrives while sendTemplate is still in flight: the webhook runs on the pending row,
  // then the sender's response handling runs afterwards and must not overwrite it.
  const webhookDuringSend = (wamid: string, ...statuses: Array<'sent' | 'delivered' | 'read' | 'failed'>) => {
    const results: Array<Array<{ reconcile: string; applied: number }>> = []
    during = async (cb) => { let ts = 100; for (const s of statuses) results.push(await deliverWebhook(metaWebhook(wamid, s, cb, ts++))) }
    return results
  }

  it.each<Outcome>(['http503', 'http500', 'timeout', 'throw', 'r400'])('%s ⇒ the webhook’s acceptance stands; the late sender response is not applied', async (o) => {
    const results = webhookDuringSend('wamid.EARLY', 'sent')
    const { row } = await sendWith(o)
    expect(results).toEqual([[{ reconcile: 'recovered', applied: 1 }]])
    expect(row).toMatchObject({ status: 'sent', waStatus: 'sent', providerMessageId: 'wamid.EARLY', recoveredFrom: 'webhook' })
    expect(row.deliveryUnknown).toBeUndefined()
    expect(row.error).toBeUndefined()
    expect(row.providerResponse).toBeUndefined()
  })

  it('provider acceptance (same wamid) after an early "delivered" ⇒ stays delivered, not regressed to sent', async () => {
    const results = webhookDuringSend('wamid.ORG.OK', 'sent', 'delivered')
    const { row } = await sendWith('ok')
    expect(results.flat().map(r => r.reconcile)).toEqual(['recovered', 'already'])
    expect(row).toMatchObject({ status: 'delivered', waStatus: 'delivered', providerMessageId: 'wamid.ORG.OK' })
  })

  it('an early "read" survives a late provider TIMEOUT', async () => {
    webhookDuringSend('wamid.EARLY', 'read')
    const { row } = await sendWith('timeout')
    expect(row).toMatchObject({ status: 'delivered', waStatus: 'read', providerMessageId: 'wamid.EARLY' })
    expect(row.deliveryUnknown).toBeUndefined()
  })

  it('an early "failed" (accepted, then undeliverable) survives a late provider 5xx', async () => {
    webhookDuringSend('wamid.EARLY', 'failed')
    const { row } = await sendWith('http503')
    expect(row).toMatchObject({ status: 'failed', waStatus: 'failed', providerMessageId: 'wamid.EARLY', error: 'Message undeliverable: Receiver is incapable of receiving this message' })
    expect(row.deliveryUnknown).toBeUndefined()
  })

  it('duplicate callbacks during the send ⇒ one upgrade, the rest no-ops, one row', async () => {
    const results = webhookDuringSend('wamid.EARLY', 'sent', 'sent', 'sent')
    await sendWith('timeout')
    expect(results.flat()).toEqual([{ reconcile: 'recovered', applied: 1 }, { reconcile: 'already', applied: 0 }, { reconcile: 'already', applied: 0 }])
    expect(onlyRow().row).toMatchObject({ status: 'sent', providerMessageId: 'wamid.EARLY' })
  })

  it('a webhook AFTER the provider response still settles the row (5A.1 behaviour unchanged)', async () => {
    const { id } = await sendWith('timeout')
    expect(onlyRow().row).toMatchObject({ status: 'failed', deliveryUnknown: true })
    expect(await deliverWebhook(metaWebhook('wamid.LATE', 'delivered', `rd1:org:${id}`))).toEqual([{ reconcile: 'recovered', applied: 1 }])
    expect(onlyRow().row).toMatchObject({ status: 'delivered', providerMessageId: 'wamid.LATE' })
  })

  it.each<Outcome>(['ok', 'http503', 'timeout', 'throw', 'r400'])('%s with an in-flight webhook touches ONLY emailLogs (no billing)', async (o) => {
    webhookDuringSend(o === 'ok' ? 'wamid.ORG.OK' : 'wamid.EARLY', 'sent', 'delivered')
    await sendWith(o)
    // Batch 7.2 (M-4) — plus the STOP read
    expect([...touched]).toEqual(['whatsappBroadcastOptOuts', 'emailLogs'])
    expect(onlyRow().row.costPaise).toBe(0)
  })
})

describe('5A.2 · recordOrganizerSendOutcome precedence (direct)', () => {
  const base = { organizerUid: 'org-1', eventId: 'e', eventSlug: 'e', eventName: 'E', templateKey: 'T', recipientEmail: 'o@x', recipientName: 'O', subject: 's', status: 'queued', provider: 'meta', channel: 'whatsapp', recipientPhone: '+919000000001', costPaise: 0 } as const

  it('applies to a pending row; supersedes once the row carries a wamid or is no longer pending; creates a missing row', async () => {
    const { recordOrganizerSendOutcome } = await import('@/lib/notifications/organizerWhatsAppReconcile')
    logs().set('waorg_a', { ...base })
    expect(await recordOrganizerSendOutcome('waorg_a', base, { status: 'failed', error: 'x', deliveryUnknown: true })).toBe('applied')
    expect(logs().get('waorg_a')).toMatchObject({ status: 'failed', deliveryUnknown: true, error: 'x' })
    // A second (replayed) outcome never rewrites a settled row.
    expect(await recordOrganizerSendOutcome('waorg_a', base, { status: 'sent', providerMessageId: 'w' })).toBe('superseded')
    expect(logs().get('waorg_a')).toMatchObject({ status: 'failed' })

    logs().set('waorg_b', { ...base, status: 'sent', providerMessageId: 'wamid.B', waStatus: 'delivered' })
    expect(await recordOrganizerSendOutcome('waorg_b', base, { status: 'failed', error: 'late', deliveryUnknown: true })).toBe('superseded')
    expect(logs().get('waorg_b')).toEqual({ ...base, status: 'sent', providerMessageId: 'wamid.B', waStatus: 'delivered' })

    expect(await recordOrganizerSendOutcome('waorg_c', base, { status: 'sent', providerMessageId: 'wamid.C' })).toBe('created')
    expect(logs().get('waorg_c')).toMatchObject({ status: 'sent', providerMessageId: 'wamid.C', costPaise: 0 })
    expect([...touched]).toEqual(['emailLogs'])
  })
})

describe('5A.2 · communications summary labels read "Unknown" (counts unchanged)', () => {
  it('event Communications tab', () => {
    const src = read('app/(dashboard)/dashboard/events/[eventId]/tabs/CommunicationsTab.tsx')
    expect(src).toContain('<ActivityFigure label="Unknown" value={n(state.unknown)} tone="pending" hint="No answer from the provider — not counted as failed" />')
    expect(src).not.toContain('Status unknown')
  })
  it('admin Communications page', () => {
    const src = read('app/(admin)/admin/communications/PageClient.tsx')
    expect(src).toContain(`<Mini label="Unknown" value={fig(data.messages, 'unknown')} />`)
    expect(src).not.toContain('Status unknown')
  })
  it('WhatsApp Logs page stays consistent', () => {
    const ui = read('app/(dashboard)/dashboard/communications/whatsapp-logs/WhatsAppLogsClient.tsx')
    expect(ui).toContain("unknown: 'Unknown',")
  })
  it('the two wording decisions are the shared constants', () => {
    expect(fr.WHATSAPP_SERVER_ERROR_UNCONFIRMED_MESSAGE).toBe(SERVER_ERROR_TEXT)
    expect(fr.WHATSAPP_NO_RESPONSE_MESSAGE).toBe('Delivery status unknown — no response from Meta.')
    expect(fr.describeUncertainWhatsAppOutcome({ error: 'socket hang up' })).toBe('Delivery status unknown — no response from Meta.')
  })
})

// ─── Phase 5A.3 · stale pending rows ───────────────────────────────────────────────────────────────

describe('5A.3 · the stale-pending sweep marks abandoned pending rows UNKNOWN', () => {
  const NOW = 1_800_000_000_000
  const STALE = 30 * 60_000
  const UNCONFIRMED = 'Delivery status unknown — the send outcome could not be confirmed.'
  const pendingRow = (ageMs: number, over: Doc = {}): Doc => ({
    organizerUid: 'org-1', channel: 'whatsapp', provider: 'meta', status: 'queued', costPaise: 0, templateKey: 'T',
    recipientPhone: '+919000000001', waPendingSince: { ms: NOW - ageMs }, ...over,
  })
  let mod: typeof import('@/lib/notifications/organizerWhatsAppReconcile')
  beforeEach(async () => { mod = await import('@/lib/notifications/organizerWhatsAppReconcile') })

  it('the threshold is the documented 30 minutes and the batch is bounded', () => {
    expect(mod.ORGANIZER_PENDING_STALE_MS).toBe(STALE)
    expect(mod.ORGANIZER_PENDING_SWEEP_LIMIT).toBe(50)
    expect(mod.ORGANIZER_PENDING_FIELD).toBe('waPendingSince')
  })

  it('a stale pending row ⇒ unknown (failed + deliveryUnknown + the unconfirmed reason), never a definite failure', async () => {
    logs().set('waorg_stale', pendingRow(STALE + 1))
    expect(await mod.sweepStaleOrganizerWhatsAppPending(NOW)).toEqual({ scanned: 1, markedUnknown: 1, settled: 0, errored: 0 })
    const row = logs().get('waorg_stale')!
    expect(row).toMatchObject({ status: 'failed', deliveryUnknown: true, error: UNCONFIRMED, pendingSweptAt: 'TS', costPaise: 0 })
    expect(row.waPendingSince).toBeUndefined()
    expect(row.providerMessageId).toBeUndefined()
    // The logs page reads it as Unknown (deliveryUnknown wins) and its sentence says unknown, not failed.
    expect(fr.describeWhatsAppFailure({ error: UNCONFIRMED }).message).toBe('WhatsApp delivery could not be confirmed.')
  })

  it('a FRESH pending row (inside the threshold, or exactly at the edge minus 1 ms) stays queued and untouched', async () => {
    logs().set('waorg_fresh', pendingRow(5 * 60_000))
    logs().set('waorg_edge', pendingRow(STALE - 1))
    const before = JSON.stringify([logs().get('waorg_fresh'), logs().get('waorg_edge')])
    expect(await mod.sweepStaleOrganizerWhatsAppPending(NOW)).toEqual({ scanned: 0, markedUnknown: 0, settled: 0, errored: 0 })
    expect(JSON.stringify([logs().get('waorg_fresh'), logs().get('waorg_edge')])).toBe(before)
  })

  it.each<[string, Doc]>([
    ['sent with a wamid',            { status: 'sent', providerMessageId: 'wamid.S' }],
    ['delivered',                    { status: 'delivered', waStatus: 'delivered', providerMessageId: 'wamid.D' }],
    ['read',                         { status: 'delivered', waStatus: 'read', providerMessageId: 'wamid.R' }],
    ['failed (definite refusal)',    { status: 'failed', error: 'Invalid parameter' }],
    ['already unknown (5xx)',        { status: 'failed', deliveryUnknown: true, error: SERVER_ERROR_TEXT }],
  ])('a SETTLED row (%s) carrying a stray marker keeps its status, wamid and reason — only the marker goes', async (_l, settled) => {
    logs().set('waorg_settled', pendingRow(STALE + 1, settled))
    expect(await mod.sweepStaleOrganizerWhatsAppPending(NOW)).toEqual({ scanned: 1, markedUnknown: 0, settled: 1, errored: 0 })
    const expected = pendingRow(STALE + 1, settled)
    delete expected.waPendingSince
    expect(logs().get('waorg_settled')).toEqual(expected)
  })

  it('a non-organizer row is never marked (only waorg_ rows are eligible)', async () => {
    logs().set('someOtherLog', pendingRow(STALE + 1))
    expect((await mod.sweepStaleOrganizerWhatsAppPending(NOW)).markedUnknown).toBe(0)
    expect(logs().get('someOtherLog')?.status).toBe('queued')
  })

  it('repeated sweeps are idempotent — the second run finds nothing and writes nothing', async () => {
    logs().set('waorg_stale', pendingRow(STALE + 1))
    await mod.sweepStaleOrganizerWhatsAppPending(NOW)
    const snapshot = JSON.stringify(logs().get('waorg_stale'))
    const before = writes
    expect(await mod.sweepStaleOrganizerWhatsAppPending(NOW)).toEqual({ scanned: 0, markedUnknown: 0, settled: 0, errored: 0 })
    expect(await mod.sweepStaleOrganizerWhatsAppPending(NOW + 86_400_000)).toEqual({ scanned: 0, markedUnknown: 0, settled: 0, errored: 0 })
    expect(writes).toBe(before)
    expect(JSON.stringify(logs().get('waorg_stale'))).toBe(snapshot)
  })

  it('the batch is bounded by the limit; the next run continues', async () => {
    for (let i = 0; i < 7; i++) logs().set(`waorg_b${i}`, pendingRow(STALE + 1 + i))
    expect((await mod.sweepStaleOrganizerWhatsAppPending(NOW, 3)).markedUnknown).toBe(3)
    expect((await mod.sweepStaleOrganizerWhatsAppPending(NOW, 3)).markedUnknown).toBe(3)
    expect((await mod.sweepStaleOrganizerWhatsAppPending(NOW, 3)).markedUnknown).toBe(1)
    expect([...logs().values()].every(r => r.deliveryUnknown === true && r.waPendingSince === undefined)).toBe(true)
  })

  it.each(['sent', 'delivered', 'read', 'failed'] as const)('a LATE webhook (%s) after the sweep still settles the row by the established precedence', async (s) => {
    logs().set('waorg_stale', pendingRow(STALE + 1))
    await mod.sweepStaleOrganizerWhatsAppPending(NOW)
    const r = await deliverWebhook(metaWebhook('wamid.LATE', s, 'rd1:org:waorg_stale'))
    expect(r).toEqual([{ reconcile: 'recovered', applied: 1 }])
    const row = logs().get('waorg_stale')!
    expect(row).toMatchObject({ providerMessageId: 'wamid.LATE', waStatus: s, recoveredFrom: 'webhook' })
    expect(row.status).toBe(s === 'read' ? 'delivered' : s)
    if (s !== 'failed') { expect(row.deliveryUnknown).toBeUndefined(); expect(row.error).toBeUndefined() }
    else expect(row.error).toBe('Message undeliverable: Receiver is incapable of receiving this message')
    expect(row.pendingSweptAt).toBe('TS')                                   // the audit trail stays
  })

  it('a LATE sender response after the sweep is applied (better evidence than "no answer recorded")', async () => {
    const base = pendingRow(STALE + 1) as never
    logs().set('waorg_slow', pendingRow(STALE + 1))
    await mod.sweepStaleOrganizerWhatsAppPending(NOW)
    expect(await mod.recordOrganizerSendOutcome('waorg_slow', base, { status: 'sent', providerMessageId: 'wamid.SLOW' })).toBe('applied')
    const row = logs().get('waorg_slow')!
    expect(row).toMatchObject({ status: 'sent', providerMessageId: 'wamid.SLOW', recoveredFrom: 'late_send_response' })
    expect(row.deliveryUnknown).toBeUndefined()
    expect(row.error).toBeUndefined()
    expect(row.pendingSweptAt).toBeUndefined()
    // …and only once: a replayed response does not rewrite it.
    expect(await mod.recordOrganizerSendOutcome('waorg_slow', base, { status: 'failed', error: 'x', deliveryUnknown: true })).toBe('superseded')
  })

  it('a late uncertain sender response after the sweep keeps it unknown, with the more specific reason', async () => {
    logs().set('waorg_slow', pendingRow(STALE + 1))
    await mod.sweepStaleOrganizerWhatsAppPending(NOW)
    expect(await mod.recordOrganizerSendOutcome('waorg_slow', pendingRow(0) as never, { status: 'failed', error: SERVER_ERROR_TEXT, providerResponse: 'HTTP 503 · code - · x', deliveryUnknown: true })).toBe('applied')
    expect(logs().get('waorg_slow')).toMatchObject({ status: 'failed', deliveryUnknown: true, error: SERVER_ERROR_TEXT })
  })

  it('a sweep AFTER a webhook settled the row never regresses it', async () => {
    logs().set('waorg_x', pendingRow(STALE + 1))
    await deliverWebhook(metaWebhook('wamid.X', 'delivered', 'rd1:org:waorg_x'))
    expect(logs().get('waorg_x')?.waPendingSince).toBeUndefined()        // the webhook removed the marker
    expect(await mod.sweepStaleOrganizerWhatsAppPending(NOW)).toEqual({ scanned: 0, markedUnknown: 0, settled: 0, errored: 0 })
    expect(logs().get('waorg_x')).toMatchObject({ status: 'delivered', providerMessageId: 'wamid.X' })
  })

  it('the sender removes the marker when it records the response (a normal send is never swept)', async () => {
    for (const o of ['ok', 'http503', 'timeout', 'throw', 'r400'] as const) {
      store.clear()
      const { row } = await sendWith(o)
      expect(row.waPendingSince, o).toBeUndefined()
      expect(row.pendingSweptAt, o).toBeUndefined()
    }
  })

  it('NO automatic resend and NO billing: the sweep and everything after it touch only emailLogs and call Meta zero times', async () => {
    logs().set('waorg_s1', pendingRow(STALE + 1)); logs().set('waorg_s2', pendingRow(STALE + 5))
    touched.clear()
    await mod.sweepStaleOrganizerWhatsAppPending(NOW)
    await mod.sweepStaleOrganizerWhatsAppPending(NOW)
    await deliverWebhook(metaWebhook('wamid.S1', 'delivered', 'rd1:org:waorg_s1'))
    expect(sent).toEqual([])
    expect([...touched]).toEqual(['emailLogs'])
    const src = read('lib/notifications/organizerWhatsAppReconcile.ts')
    expect(src).not.toMatch(/sendTemplate|getMetaProvider|sendOrganizerWhatsApp|reserveWhatsApp|releaseWhatsApp|walletTransactions|communicationUsage|whatsappHolds/)
  })

  it('the sweep runs on the existing 5-minute WhatsApp cron as its own guarded stage — no new route, no schedule change', () => {
    const route = read('app/api/cron/whatsapp-broadcasts/route.ts')
    expect(route).toContain("import { sweepStaleOrganizerWhatsAppPending } from '@/lib/notifications/organizerWhatsAppReconcile'")
    expect(route).toContain('try { organizerPending = await sweepStaleOrganizerWhatsAppPending() } catch (err) {')
    // after the broadcast settlement stage, scheduled ticks only
    expect(route.indexOf('sweepStaleOrganizerWhatsAppPending()')).toBeGreaterThan(route.indexOf('settlement = await sweepBroadcastSettlements()'))
    const wf = read('.github/workflows/cron-runners.yml')
    expect(wf).toContain('/api/cron/whatsapp-broadcasts')
  })
})

// ─── Phase 5A.3 · broadcast timeout wording ────────────────────────────────────────────────────────

describe('5A.3 · timeout / network uncertainty reads the approved sentence on the logs page', () => {
  const NO_RESPONSE = 'Delivery status unknown — no response from Meta.'
  it.each([
    ['broadcast timeout (raw provider text)',  { error: 'Meta API request timed out' }],
    ['broadcast network failure',              { error: 'Meta API network error' }],
    ['abort / timeout wording',                { error: 'The operation was aborted due to timeout' }],
    ['stored approved sentence',               { error: NO_RESPONSE }],
  ])('%s ⇒ the approved no-response sentence', (_l, input) => {
    expect(fr.describeWhatsAppFailure(input).message).toBe(NO_RESPONSE)
  })

  it('labels (categories) are unchanged — the raw provider text stays the Details', () => {
    expect(fr.describeWhatsAppFailure({ error: 'Meta API request timed out' }).reason).toBe('NETWORK_TIMEOUT')
    expect(fr.describeWhatsAppFailure({ error: 'Meta API network error' }).reason).toBe('NETWORK_ERROR')
    expect(fr.describeWhatsAppFailure({ error: NO_RESPONSE }).reason).toBe('UNKNOWN_ERROR')
    const route = read('app/api/organizer/whatsapp-logs/route.ts')
    expect(route).toContain('error:             strOrNull(d.error),')            // the raw text is still returned
    expect(route).toContain('providerResponse,')
  })

  it('Meta 5xx keeps its own, distinct sentence', () => {
    expect(fr.describeWhatsAppFailure({ httpStatus: 503, error: 'Meta API request timed out' }).message).toBe(SERVER_ERROR_TEXT)
    expect(fr.describeWhatsAppFailure({ httpStatus: 500 }).message).toBe(SERVER_ERROR_TEXT)
    expect(SERVER_ERROR_TEXT).not.toBe(NO_RESPONSE)
  })

  it('definite refusals and other labels keep their sentences', () => {
    expect(fr.describeWhatsAppFailure({ httpStatus: 400, code: 1 }).message).toBe('WhatsApp temporarily failed to process this message.')
    expect(fr.describeWhatsAppFailure({ error: 'Send was interrupted — delivery status unknown' }).message).toBe('WhatsApp delivery could not be confirmed.')
    expect(fr.describeWhatsAppFailure({ httpStatus: 429 }).message).toBe('WhatsApp is temporarily rate-limiting messages. Please try again shortly.')
  })

  it('auto-resend and retry rules are unchanged: transport outcomes are never auto-resent', () => {
    expect(fr.mayAutoResendWhatsApp({ error: 'Meta API request timed out' })).toBe(false)
    expect(fr.mayAutoResendWhatsApp({ error: 'Meta API network error' })).toBe(false)
    expect(fr.mayAutoResendWhatsApp({ httpStatus: 503 })).toBe(false)
    expect(fr.mayAutoResendWhatsApp({ httpStatus: 429 })).toBe(true)
  })
})
