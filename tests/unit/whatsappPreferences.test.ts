// The organizer WhatsApp preference rule, its wording, and the wiring that a unit test can hold still.
// Sends, credits and routes: tests/emulator/whatsappPreferences.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import {
  broadcastCategory, confirmationPlan, isBroadcastOff, isWhatsAppCategory, ORGANIZER_ALERTS, organizerAlertFor,
  resolvedOrganizerAlerts, resolvedWhatsAppPreferences, STORED_WHATSAPP_CATEGORIES, WHATSAPP_CATEGORIES,
} from '@/lib/whatsapp/notificationPreferences'
import { ORGANIZER_BROADCAST_TEMPLATES } from '@/lib/whatsapp/registry'
import { certificateWhatsAppFact, certificateWhatsAppState, generationFacts } from '@/lib/certificates/generationConfirm'
import { preferenceNote } from '@/components/communications/WhatsAppPreferences'

vi.mock('@/lib/firebase/auth', () => ({ auth: { currentUser: null } }))

const read = (f: string) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n')
const off = (...c: string[]) => ({ whatsappNotifications: { categories: Object.fromEntries(c.map(k => [k, false])) } })

describe('the rule', () => {
  it.each([
    ['free', {}, 'freeConfirmation'], ['zero amount', { amount: 0 }, 'freeConfirmation'], ['paid', { amount: 100 }, 'paidConfirmation'],
    ['approved, free', { approvalWhatsAppState: 'pending' }, 'approvalConfirmation'], ['approved, paid', { approvalWhatsAppState: 'done', amount: 100 }, 'approvalConfirmation'],
  ] as const)('%s booking: the four combinations, and the platform QR switch', (_n, reg, category) => {
    const plan = (event: unknown, qr = true) => confirmationPlan(event, reg, qr)
    expect([plan({}), plan(off('qrTicket')), plan(off(category)), plan(off(category, 'qrTicket'))]).toEqual(['qr_or_text', 'text', 'qr_only', 'none'])
    expect([plan({}, false), plan(off(category), false)]).toEqual(['text', 'none'])
  })
  it('only an explicit false turns something off', () => {
    for (const v of [undefined, null, true, 'false', 0]) expect(confirmationPlan({ whatsappNotifications: { categories: { qrTicket: v, freeConfirmation: v } } }, {}, true)).toBe('qr_or_text')
    expect(resolvedWhatsAppPreferences(null)).toEqual({ ...Object.fromEntries(STORED_WHATSAPP_CATEGORIES.map(c => [c, true])), eventCancellation: false })
    expect(Object.values(resolvedOrganizerAlerts(undefined))).toEqual(ORGANIZER_ALERTS.map(() => true))
  })
  it('every template an organizer can broadcast has its own switch', () => {
    const cats = ORGANIZER_BROADCAST_TEMPLATES.map(t => broadcastCategory({ templateType: t }))
    expect(cats).not.toContain(null)
    expect(new Set(cats).size).toBe(cats.length)
    expect(isBroadcastOff(off('broadcastCustom'), { templateType: 'EVENT_UPDATED', customTemplate: { templateId: 't' } })).toBe(true)
    expect(isBroadcastOff(off('broadcastEventUpdate'), { customTemplate: { templateId: 't' } })).toBe(false)
  })
  it('account alerts and event categories never share a key', () => {
    expect(ORGANIZER_ALERTS.filter(isWhatsAppCategory)).toEqual([])
  })
  it('every type sent to an organizer belongs to an alert', () => {
    const types = new Set<string>()
    for (const dir of ['lib', 'app']) for (const f of readdirSync(dir, { recursive: true }) as string[]) {
      if (!/\.tsx?$/.test(f)) continue
      for (const m of read(`${dir}/${f}`).matchAll(/sendOrganizerWhatsApp\(\{\s*type:\s*(?:NotificationType\.|')(\w+)/g)) types.add(m[1])
    }
    expect(types.size).toBeGreaterThan(0)
    expect([...types].filter(t => !organizerAlertFor(t))).toEqual([])
  })
})

describe('wiring', () => {
  it('every place that sends a WhatsApp template consults a preference, and a new one must too', () => {
    const senders: string[] = []
    for (const dir of ['lib', 'app']) for (const f of readdirSync(dir, { recursive: true }) as string[]) {
      if (/\.tsx?$/.test(f) && /provider\.sendTemplate\(/.test(read(`${dir}/${f}`).replace(/\/\/.*$/gm, ''))) senders.push(`${dir}/${f.replace(/\\/g, '/')}`)
    }
    expect(senders.sort()).toEqual([
      'lib/broadcasts/whatsappJob.ts', 'lib/certificates/whatsapp.ts', 'lib/email-logs/whatsappRetry.ts', 'lib/notifications/organizerWhatsApp.ts',
      'lib/registrations/sendWhatsAppConfirmation.ts', 'lib/whatsapp/eventCancellation.ts', 'lib/whatsapp/memberTicketQr.ts',
    ])
    for (const f of senders) expect([f, /(freshEventForPreferences|isOrganizerAlertOffNow)\(/.test(read(f))]).toEqual([f, true])
  })
  it('email code never consults a WhatsApp preference', () => {
    for (const f of ['lib/registrations/sendConfirmationEmail.ts', 'lib/broadcasts/emailJob.ts', 'lib/certificates/email.ts']) expect(read(f)).not.toContain('notificationPreference')
  })
  it('a browser cannot write the event preferences: the draft field is not one the wizard may write', () => {
    expect(read('firestore.rules')).not.toContain('whatsappNotifications')
  })
})

describe('what the organizer sees', () => {
  it('the certificate confirmation follows the saved preference and never promises a message that is off', () => {
    const p = (eventWhatsApp: boolean, whatsapp: boolean, certificateReady: boolean) => certificateWhatsAppState({ eventWhatsApp, platform: { whatsapp }, categories: { certificateReady } })
    expect([p(true, true, true), p(false, true, true), p(true, false, true), p(true, true, false)]).toEqual(['on', 'off', 'off', 'off'])
    expect([certificateWhatsAppState(null), certificateWhatsAppState({})]).toEqual(['unknown', 'unknown'])
    expect(certificateWhatsAppFact('off', true)).toMatch(/^No WhatsApp message will be sent/)
    expect(certificateWhatsAppFact('unknown', true)).toMatch(/may be sent.*only if.*not guaranteed/)
    expect(generationFacts({ kind: 'all' }, 'off', true).join(' ')).not.toContain('may be sent')
  })
  const response = (o: object = {}) => ({ categories: resolvedWhatsAppPreferences({}), eventWhatsApp: true, cancelled: false, platform: { whatsapp: true, qrTicket: true, teamMemberQr: true, eventCancellation: true }, ...o })
  it('a switch RegisterDesk has not turned on says so; a cancelled event explains its lock', () => {
    expect(WHATSAPP_CATEGORIES.map(c => preferenceNote(c, response())).filter(Boolean)).toEqual([])
    const none = response({ platform: { whatsapp: true, qrTicket: false, teamMemberQr: false, eventCancellation: false } })
    expect(WHATSAPP_CATEGORIES.filter(c => preferenceNote(c, none))).toEqual(['qrTicket', 'teamMemberQr', 'eventCancellation'])
    expect(preferenceNote('eventCancellation', response({ cancelled: true }))).toMatch(/already cancelled/)
  })
  it('every event category and every account alert has a switch on screen', () => {
    const event = read('components/communications/WhatsAppPreferences.tsx'), account = read('components/communications/OrganizerWhatsAppAlerts.tsx')
    for (const c of WHATSAPP_CATEGORIES) expect(event).toContain(`key: '${c}'`)
    for (const a of ORGANIZER_ALERTS) { expect(account).toContain(`key: '${a}'`); expect(event).not.toContain(`key: '${a}'`) }
  })
})
