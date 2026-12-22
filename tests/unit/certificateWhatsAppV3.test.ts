// certificate_ready_v3 — the registry contract, the positional payload, safe values, the fail-closed switch, and proof
// that ticket templates and organizer broadcasts are untouched. End to end (delivery route, retries, STOP, generation):
// tests/emulator/certificateWhatsAppV3.emu.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const flags = vi.hoisted(() => ({ value: { whatsappCertificateV3: false } as Record<string, unknown> | 'throw' }))
vi.mock('@/lib/config/resolveFeatureFlags', () => ({
  getFeatureFlags: async () => { if (flags.value === 'throw') throw new Error('unreadable'); return flags.value },
}))

const { WHATSAPP_TEMPLATE_REGISTRY, ORGANIZER_BROADCAST_TEMPLATES, resolveWhatsAppTemplate } = await import('@/lib/whatsapp/registry')
const { BUSINESS_CONFIG_DEFAULTS, FEATURE_FLAG_KEYS } = await import('@/lib/config/businessConfig')
const tpl = await import('@/lib/certificates/whatsappTemplate')
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

beforeEach(() => { flags.value = { whatsappCertificateV3: false } })

describe('registry · certificate_ready_v3', () => {
  it('2 · exact Meta name, language en, Utility, Active, five variables in Meta order', () => {
    expect(WHATSAPP_TEMPLATE_REGISTRY.CERTIFICATE_READY_V3).toEqual({
      templateName: 'certificate_ready_v3', language: 'en', languages: ['en'], channels: ['whatsapp'],
      requiredVariables: ['attendeeName', 'eventName', 'certificateUrl', 'registrationId', 'organizerName'],
      metaStatus: 'active', category: 'utility', version: 3,
    })
  })

  it('1 · the payload is exactly five text parameters, {{1}}…{{5}} in order', () => {
    const r = resolveWhatsAppTemplate('CERTIFICATE_READY_V3', '919876543210', {
      attendeeName: 'Asha', eventName: 'Bay Marathon', certificateUrl: 'https://registerdesk.in/events/bay/certificates',
      registrationId: 'reg-123', organizerName: 'Chennai Runners',
    })
    expect(r).toEqual({ ok: true, message: {
      to: '919876543210', templateName: 'certificate_ready_v3', languageCode: 'en',
      bodyParameters: ['Asha', 'Bay Marathon', 'https://registerdesk.in/events/bay/certificates', 'reg-123', 'Chennai Runners'].map(text => ({ type: 'text', text })),
    } })
  })

  it('a missing required value is refused before Meta is ever called', () => {
    const r = resolveWhatsAppTemplate('CERTIFICATE_READY_V3', '919876543210', {
      attendeeName: 'Asha', eventName: 'Bay Marathon', certificateUrl: 'https://x/events/bay/certificates', registrationId: ' ', organizerName: 'C',
    })
    expect(r).toMatchObject({ ok: false, missing: ['registrationId'] })
  })

  it('the v2 fallback is unchanged: certificate_ready_v2, en, three variables', () => {
    expect(WHATSAPP_TEMPLATE_REGISTRY.CERTIFICATE_READY).toMatchObject({
      templateName: 'certificate_ready_v2', language: 'en', requiredVariables: ['attendeeName', 'eventName', 'certificateUrl'], metaStatus: 'active',
    })
  })

  it('10 · ticket notification templates are unchanged', () => {
    expect(WHATSAPP_TEMPLATE_REGISTRY.REGISTRATION_CONFIRMATION).toMatchObject({
      templateName: 'registration_confirmation', language: 'en', requiredVariables: ['attendeeName', 'eventName', 'ticketCode'], metaStatus: 'active',
    })
    expect(WHATSAPP_TEMPLATE_REGISTRY.EVENT_TICKET_QR).toMatchObject({
      templateName: 'registerdesk_event_ticket', language: 'en', requiredVariables: ['attendeeName', 'eventName'], headerMedia: 'image', metaStatus: 'active',
    })
  })

  it('organizer broadcasts keep CERTIFICATE_READY (v2); v3 is not an organizer broadcast template', () => {
    expect(ORGANIZER_BROADCAST_TEMPLATES).toContain('CERTIFICATE_READY')
    expect(ORGANIZER_BROADCAST_TEMPLATES as readonly string[]).not.toContain('CERTIFICATE_READY_V3')
  })
})

describe('3 · values', () => {
  const base = { attendeeName: 'Asha Raman', eventName: 'Bay Marathon', certificateUrl: 'https://registerdesk.in/events/bay/certificates', registrationId: 'reg-123', organizerName: 'Chennai Runners' }

  it('maps each value to its own position, untouched when already clean', () => {
    expect(tpl.certificateWhatsAppV3Variables(base)).toEqual(base)
  })

  it('missing attendee or organizer names fall back to neutral words', () => {
    for (const blank of [null, undefined, '', '   ', '\n\t']) {
      expect(tpl.certificateWhatsAppV3Variables({ ...base, attendeeName: blank, organizerName: blank })).toMatchObject({
        attendeeName: tpl.ATTENDEE_NAME_FALLBACK, organizerName: tpl.ORGANIZER_NAME_FALLBACK,
      })
    }
    expect([tpl.ATTENDEE_NAME_FALLBACK, tpl.ORGANIZER_NAME_FALLBACK]).toEqual(['Participant', 'Event organiser'])
  })

  it('line breaks, tabs and runs of spaces (refused by Meta) are tidied; very long values are capped', () => {
    const v = tpl.certificateWhatsAppV3Variables({ ...base, attendeeName: ' Ravi\r\n\tKumar     S ', eventName: 'Bay\u2028Marathon', organizerName: 'x'.repeat(500) })
    expect([v.attendeeName, v.eventName, v.organizerName.length]).toEqual(['Ravi Kumar S', 'Bay Marathon', 200])
  })

  it('the organizer name is the one the event shows (eventDetails.organizer.name), or blank', () => {
    expect(tpl.eventOrganizerName({ eventDetails: { organizer: { name: '  Chennai  Runners ' } } })).toBe('Chennai Runners')
    expect([tpl.eventOrganizerName({}), tpl.eventOrganizerName(undefined), tpl.eventOrganizerName({ eventDetails: { organizer: { name: 7 } } })]).toEqual(['', '', ''])
  })
})

describe('the switch · fallback until v3 is verified', () => {
  it('defaults OFF in code, and is a real Business Configuration flag', () => {
    expect(BUSINESS_CONFIG_DEFAULTS.featureFlags.whatsappCertificateV3).toBe(false)
    expect(FEATURE_FLAG_KEYS).toContain('whatsappCertificateV3')
    expect(read('app/(admin)/admin/business-configuration/fields.ts')).toContain("key: 'whatsappCertificateV3'")
  })

  it('fail-closed: on only when the flag is exactly true; an unreadable configuration means v2', async () => {
    flags.value = { whatsappCertificateV3: true };  expect(await tpl.isCertificateWhatsAppV3Enabled()).toBe(true)
    flags.value = { whatsappCertificateV3: 'yes' }; expect(await tpl.isCertificateWhatsAppV3Enabled()).toBe(false)
    flags.value = {};                               expect(await tpl.isCertificateWhatsAppV3Enabled()).toBe(false)
    flags.value = 'throw';                          expect(await tpl.isCertificateWhatsAppV3Enabled()).toBe(false)
  })

  it('the sender keeps the v2 call verbatim and chooses v3 only through the switch', () => {
    const wa = read('lib/certificates/whatsapp.ts')
    expect(wa).toContain('{ attendeeName: args.attendeeName, eventName: args.eventName, certificateUrl }')
    expect(wa).toMatch(/await isCertificateWhatsAppV3Enabled\(\)\s*\?\s*resolveWhatsAppTemplate\(NotificationType\.CERTIFICATE_READY_V3/)
    expect(wa).toContain('registrationId: args.registrationId')
  })
})

describe('9 · no WhatsApp from certificate generation', () => {
  it('only the confirmed-delivery job imports the certificate WhatsApp sender', () => {
    const dir = resolve(process.cwd(), 'lib/certificates')
    const importers = readdirSync(dir).filter(f => f.endsWith('.ts'))
      .filter(f => /from '\.\/whatsapp'|from '@\/lib\/certificates\/whatsapp'/.test(readFileSync(resolve(dir, f), 'utf8')))
    expect(importers).toEqual(['emailJobs.ts'])
  })
})
