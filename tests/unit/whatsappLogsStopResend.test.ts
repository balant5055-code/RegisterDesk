// Phase 5B.2 — the WhatsApp Logs list offers Resend on a STOP-suppressed confirmation row from the
// REGISTRATION'S CURRENT number (what the retry claim and the send use), never the number stored on the
// old log row. Driven through the REAL list route (GET) and the real STOP lookup (optedOutPhoneKeys,
// whatsappPhoneKey) over an in-memory Firestore that serves batched getAll reads and can fail them.
// The list is only a UI hint: the retry claim and the send boundary stay authoritative
// (tests/emulator/whatsappTransactionalStop.emu.test.ts).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

type Doc = Record<string, unknown>

const UID = 'organizer-1'
const STOP_REASON = 'Not sent — the recipient replied STOP to WhatsApp messages'
let rows: Doc[] = []
const registrations = new Map<string, Doc>()
const optOuts = new Map<string, Doc>()
let failRegistrationsRead = false
let failOptOutRead = false
const getAllCalls: Array<{ collection: string; count: number }> = []
const singleGets: string[] = []

vi.mock('@/lib/team/workspace', () => ({ authorizeWorkspace: async () => ({ ok: true, workspaceUid: UID }) }))
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: {
    collection: (name: string) => {
      const q = {
        where: () => q, orderBy: () => q, limit: () => q, startAfter: () => q,
        get: async () => ({ docs: rows.map(r => ({ id: r.id as string, data: () => r })) }),
        doc: (id: string) => ({ id, __col: name, get: async () => { singleGets.push(`${name}/${id}`); return { exists: false, data: () => undefined } } }),
      }
      return q
    },
    getAll: async (...refs: Array<{ id: string; __col: string }>) => {
      const col = refs[0]?.__col ?? ''
      getAllCalls.push({ collection: col, count: refs.length })
      if (col === 'registrations' && failRegistrationsRead) throw new Error('registrations unavailable')
      if (col === 'whatsappBroadcastOptOuts' && failOptOutRead) throw new Error('opt-outs unavailable')
      const store = col === 'registrations' ? registrations : optOuts
      return refs.map(r => { const d = store.get(r.id); return { id: r.id, exists: !!d, data: () => d } })
    },
  },
}))

const { GET } = await import('@/app/api/organizer/whatsapp-logs/route')
const { whatsappPhoneKey } = await import('@/lib/whatsapp/broadcastConsent')

// The key the STOP record is stored under — the REAL production function (inbound STOP uses it too).
const key = (phone: string) => whatsappPhoneKey(phone)!
const OLD = '+919080452223', NEW = '+919080459999'
const stop  = (phone: string) => optOuts.set(key(phone), { state: 'opted_out' })
const start = (phone: string) => optOuts.set(key(phone), { state: 'opted_in' })
// Batch 7.2 (H-1) — a CONFIRMED registration (the list offers a confirmation retry only while it is still confirmable)
const reg = (id: string, phone: unknown) => registrations.set(id, { status: 'confirmed', paymentStatus: 'not_required', eventSlug: 'evt-1', organizerUid: UID, attendee: { name: 'Asha', phone } })

const suppressedRow = (over: Doc = {}): Doc => ({
  id: 'waoptout_wa_reg_reg-1', organizerUid: UID, channel: 'whatsapp', eventId: 'evt-1', eventSlug: 'evt-1', eventName: 'Run',
  templateKey: 'registration_confirmation', recipientPhone: OLD, recipientName: 'Asha', status: 'skipped', provider: 'meta',
  registrationId: 'reg-1', costPaise: 0, error: STOP_REASON,
  createdAt: { toDate: () => new Date('2026-11-14T08:00:00Z') }, updatedAt: { toDate: () => new Date('2026-11-14T08:00:00Z') },
  ...over,
})
const list = async () => {
  const res = await GET(new NextRequest('http://x/api/organizer/whatsapp-logs', { headers: { Authorization: 'Bearer t' } }))
  expect(res.status).toBe(200)
  return (await res.json() as { logs: Array<{ id: string; retryAvailable: boolean }> }).logs
}
const resend = async (id = 'waoptout_wa_reg_reg-1') => (await list()).find(l => l.id === id)?.retryAvailable

beforeEach(() => {
  rows = []; registrations.clear(); optOuts.clear()
  failRegistrationsRead = false; failOptOutRead = false; getAllCalls.length = 0; singleGets.length = 0
})

describe('Resend on a STOP-suppressed confirmation follows the registration’s CURRENT number', () => {
  it('phone unchanged, attendee sent START ⇒ Resend appears', async () => {
    rows = [suppressedRow()]; reg('reg-1', OLD); start(OLD)
    expect(await resend()).toBe(true)
  })

  it('phone unchanged, still opted out ⇒ hidden', async () => {
    rows = [suppressedRow()]; reg('reg-1', OLD); stop(OLD)
    expect(await resend()).toBe(false)
  })

  it('phone CHANGED after STOP, the new number never opted out ⇒ Resend appears (the old row number is ignored)', async () => {
    rows = [suppressedRow()]; reg('reg-1', NEW); stop(OLD)
    expect(await resend()).toBe(true)
  })

  it('phone changed, the NEW number has opted out ⇒ hidden (even though the old number sent START)', async () => {
    rows = [suppressedRow()]; reg('reg-1', NEW); start(OLD); stop(NEW)
    expect(await resend()).toBe(false)
  })

  it('a formatted current number is normalised before the lookup (same key as the inbound STOP)', async () => {
    rows = [suppressedRow()]; reg('reg-1', '+91 90804 59999'); stop(NEW)
    expect(await resend()).toBe(false)
    optOuts.clear()
    expect(await resend()).toBe(true)
  })

  it('registration missing ⇒ hidden', async () => {
    rows = [suppressedRow()]
    expect(await resend()).toBe(false)
  })

  it.each([['empty', ''], ['garbage', 'not-a-phone'], ['missing', undefined], ['non-string', 919080452223]])('invalid current phone (%s) ⇒ hidden', async (_l, phone) => {
    rows = [suppressedRow()]; reg('reg-1', phone)
    expect(await resend()).toBe(false)
  })

  it('registration read failure ⇒ hidden (fail closed), the list still loads', async () => {
    rows = [suppressedRow()]; reg('reg-1', NEW); failRegistrationsRead = true
    expect(await resend()).toBe(false)
  })

  it('consent (STOP record) read failure ⇒ hidden (fail closed), the list still loads', async () => {
    rows = [suppressedRow()]; reg('reg-1', NEW); failOptOutRead = true
    expect(await resend()).toBe(false)
  })
})

describe('batched, no N+1', () => {
  it('a page of many suppressed rows costs ONE registrations getAll and ONE STOP getAll — no per-row reads', async () => {
    rows = Array.from({ length: 25 }, (_, i) => suppressedRow({ id: `waoptout_wa_reg_reg-${i}`, registrationId: `reg-${i}` }))
    for (let i = 0; i < 25; i++) reg(`reg-${i}`, `+9190804${String(50000 + i)}`)
    stop('+919080450003')
    const logs = await list()
    expect(getAllCalls).toEqual([{ collection: 'registrations', count: 25 }, { collection: 'whatsappBroadcastOptOuts', count: 25 }])
    expect(singleGets).toEqual([])
    expect(logs.filter(l => l.retryAvailable).length).toBe(24)
    expect(logs.find(l => l.id === 'waoptout_wa_reg_reg-3')?.retryAvailable).toBe(false)
  })

  it('two rows of the same registration read it once', async () => {
    rows = [suppressedRow(), suppressedRow({ id: 'retry-row' })]; reg('reg-1', NEW)
    await list()
    expect(getAllCalls[0]).toEqual({ collection: 'registrations', count: 1 })
  })

  // Batch 7.2 (H-1) — a failed confirmation row now has its registration read (the same ONE batched read) so a cancelled /
  // refunded one is not offered; still no STOP read without a suppressed row.
  it('a page with no suppressed rows reads only its registrations (one batch) and never the STOP record', async () => {
    rows = [suppressedRow({ status: 'failed', error: 'Invalid parameter' })]
    await list()
    expect(getAllCalls).toEqual([{ collection: 'registrations', count: 1 }])
  })
})

describe('other rows are unchanged', () => {
  it('certificate and broadcast STOP rows never offer Resend and are not even looked up', async () => {
    rows = [
      suppressedRow({ id: 'waoptout_wa_cert_c1', templateKey: 'certificate_ready' }),
      suppressedRow({ id: 'bc-1', templateKey: 'broadcast', campaignId: 'camp-1' }),
    ]
    reg('reg-1', NEW)
    const logs = await list()
    expect(logs.every(l => !l.retryAvailable)).toBe(true)
    expect(getAllCalls).toEqual([])
  })

  it('a STOP row that Meta somehow accepted (has a wamid) is not a suppression', async () => {
    rows = [suppressedRow({ providerMessageId: 'wamid.X' })]; reg('reg-1', NEW)
    expect(await resend()).toBe(false)
    expect(getAllCalls).toEqual([])
  })

  it('failed and wallet-skip rows keep their existing eligibility, without any consent read', async () => {
    rows = [
      suppressedRow({ id: 'f1', status: 'failed', error: 'Invalid parameter' }),
      suppressedRow({ id: 'w1', status: 'skipped', error: 'Insufficient wallet balance' }),
    ]
    reg('reg-1', OLD)                                                       // Batch 7.2 (H-1) — still confirmed
    const logs = await list()
    expect(logs.map(l => [l.id, l.retryAvailable])).toEqual([['f1', true], ['w1', true]])
    expect(getAllCalls).toEqual([{ collection: 'registrations', count: 1 }])   // one registrations read, no STOP read
  })

  it('Batch 7.2 (H-1) — a failed / wallet-skipped confirmation whose registration is cancelled or refunded is NOT offered', async () => {
    rows = [
      suppressedRow({ id: 'f1', status: 'failed', error: 'Invalid parameter' }),
      suppressedRow({ id: 'w1', status: 'skipped', error: 'Insufficient wallet balance', registrationId: 'reg-2' }),
    ]
    registrations.set('reg-1', { status: 'cancelled', eventSlug: 'evt-1', organizerUid: UID, attendee: { phone: OLD } })
    registrations.set('reg-2', { status: 'confirmed', paymentStatus: 'refunded', amount: 50_000, eventSlug: 'evt-1', organizerUid: UID, attendee: { phone: OLD } })
    const logs = await list()
    expect(logs.map(l => [l.id, l.retryAvailable])).toEqual([['f1', false], ['w1', false]])
  })

  it('Batch 7.2 (H-1) — the registrations read failing ⇒ no confirmation retry is offered (fail closed)', async () => {
    rows = [suppressedRow({ id: 'f1', status: 'failed', error: 'Invalid parameter' })]; reg('reg-1', OLD)
    failRegistrationsRead = true
    expect((await list()).map(l => l.retryAvailable)).toEqual([false])
  })

  it('the response shape is unchanged', async () => {
    rows = [suppressedRow()]; reg('reg-1', NEW)
    const res = await GET(new NextRequest('http://x/api/organizer/whatsapp-logs', { headers: { Authorization: 'Bearer t' } }))
    expect(Object.keys(await res.json() as object).sort()).toEqual(['hasMore', 'items', 'logs', 'nextCursor', 'success'])
  })
})
