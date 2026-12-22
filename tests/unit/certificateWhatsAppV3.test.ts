// RD-CERT-WA-V4 (file name kept from v3: the flag is still `whatsappCertificateV3`) — the corrected certificate WhatsApp:
// the registry contracts of certificate_ready_v4 / certificate_ready_v4_no_org, the positional payloads, the
// organisation-name source (never a person), safe values, the fail-closed switch, v3 retired, and proof that ticket
// templates and organizer broadcasts are untouched. End to end (delivery route, retries, STOP, generation):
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
const REG = WHATSAPP_TEMPLATE_REGISTRY as Record<string, unknown>

beforeEach(() => { flags.value = { whatsappCertificateV3: false } })

const URL_ = 'https://registerdesk.in/events/bay/certificates'

describe('registry · certificate_ready_v4 and certificate_ready_v4_no_org', () => {
  it('v4: exact Meta name, en, Utility, five variables in Meta order — {{5}} is the organisation name', () => {
    expect(WHATSAPP_TEMPLATE_REGISTRY.CERTIFICATE_READY_V4).toEqual({
      templateName: 'certificate_ready_v4', language: 'en', languages: ['en'], channels: ['whatsapp'],
      requiredVariables: ['attendeeName', 'eventName', 'certificateUrl', 'registrationId', 'organizationName'],
      metaStatus: 'active', category: 'utility', version: 4,
    })
  })

  it('no-org: exact Meta name, en, Utility, four variables — the same first four, in the same order', () => {
    expect(WHATSAPP_TEMPLATE_REGISTRY.CERTIFICATE_READY_V4_NO_ORG).toEqual({
      templateName: 'certificate_ready_v4_no_org', language: 'en', languages: ['en'], channels: ['whatsapp'],
      requiredVariables: ['attendeeName', 'eventName', 'certificateUrl', 'registrationId'],
      metaStatus: 'active', category: 'utility', version: 4,
    })
  })

  it('certificate_ready_v3 is retired: no registry entry sends it', () => {
    expect(REG.CERTIFICATE_READY_V3).toBeUndefined()
    expect(Object.values(WHATSAPP_TEMPLATE_REGISTRY).map(e => e.templateName)).not.toContain('certificate_ready_v3')
  })

  it('the payloads are exactly five / four text parameters, {{1}}… in order', () => {
    expect(resolveWhatsAppTemplate('CERTIFICATE_READY_V4', '919876543210', {
      attendeeName: 'Asha', eventName: 'Bay Marathon', certificateUrl: URL_, registrationId: 'reg-123', organizationName: 'Chennai Runners Foundation',
    })).toEqual({ ok: true, message: {
      to: '919876543210', templateName: 'certificate_ready_v4', languageCode: 'en',
      bodyParameters: ['Asha', 'Bay Marathon', URL_, 'reg-123', 'Chennai Runners Foundation'].map(text => ({ type: 'text', text })),
    } })
    expect(resolveWhatsAppTemplate('CERTIFICATE_READY_V4_NO_ORG', '919876543210', {
      attendeeName: 'Asha', eventName: 'Bay Marathon', certificateUrl: URL_, registrationId: 'reg-123',
    })).toEqual({ ok: true, message: {
      to: '919876543210', templateName: 'certificate_ready_v4_no_org', languageCode: 'en',
      bodyParameters: ['Asha', 'Bay Marathon', URL_, 'reg-123'].map(text => ({ type: 'text', text })),
    } })
  })

  it('a missing required value is refused before Meta is ever called — a blank organisation never reaches v4', () => {
    expect(resolveWhatsAppTemplate('CERTIFICATE_READY_V4', '919876543210', {
      attendeeName: 'Asha', eventName: 'Bay Marathon', certificateUrl: URL_, registrationId: 'reg-123', organizationName: ' ',
    })).toMatchObject({ ok: false, missing: ['organizationName'] })
    expect(resolveWhatsAppTemplate('CERTIFICATE_READY_V4_NO_ORG', '919876543210', {
      attendeeName: 'Asha', eventName: 'Bay Marathon', certificateUrl: URL_, registrationId: ' ',
    })).toMatchObject({ ok: false, missing: ['registrationId'] })
  })

  it('the v2 fallback is unchanged: certificate_ready_v2, en, three variables, active', () => {
    expect(WHATSAPP_TEMPLATE_REGISTRY.CERTIFICATE_READY).toMatchObject({
      templateName: 'certificate_ready_v2', language: 'en', requiredVariables: ['attendeeName', 'eventName', 'certificateUrl'], metaStatus: 'active',
    })
  })

  it('ticket notification templates are unchanged', () => {
    expect(WHATSAPP_TEMPLATE_REGISTRY.REGISTRATION_CONFIRMATION).toMatchObject({
      templateName: 'registration_confirmation', language: 'en', requiredVariables: ['attendeeName', 'eventName', 'ticketCode'], metaStatus: 'active',
    })
    expect(WHATSAPP_TEMPLATE_REGISTRY.EVENT_TICKET_QR).toMatchObject({
      templateName: 'registerdesk_event_ticket', language: 'en', requiredVariables: ['attendeeName', 'eventName'], headerMedia: 'image', metaStatus: 'active',
    })
  })

  it('organizer broadcasts keep CERTIFICATE_READY (v2); neither v4 template is an organizer broadcast template', () => {
    expect(ORGANIZER_BROADCAST_TEMPLATES).toContain('CERTIFICATE_READY')
    for (const t of ['CERTIFICATE_READY_V4', 'CERTIFICATE_READY_V4_NO_ORG']) expect(ORGANIZER_BROADCAST_TEMPLATES as readonly string[]).not.toContain(t)
  })
})

describe('values · signed with the organisation, or no sign-off at all', () => {
  const base = { attendeeName: 'Asha Raman', eventName: 'Bay Marathon', certificateUrl: URL_, registrationId: 'reg-123' }

  it('with an organisation name → v4, each value in its own position, untouched when already clean', () => {
    expect(tpl.certificateWhatsAppV4({ ...base, organizationName: 'Chennai Runners Foundation' })).toEqual({
      type: 'CERTIFICATE_READY_V4', variables: { ...base, organizationName: 'Chennai Runners Foundation' },
    })
  })

  it('no organisation name → the no-org template, with NO organisation variable and no placeholder or fallback name', () => {
    for (const blank of [null, undefined, '', '   ', '\n\t']) {
      const r = tpl.certificateWhatsAppV4({ ...base, organizationName: blank })
      expect(r).toEqual({ type: 'CERTIFICATE_READY_V4_NO_ORG', variables: base })
      expect(Object.keys(r.variables)).not.toContain('organizationName')
    }
    expect(Object.keys(tpl)).not.toContain('ORGANIZER_NAME_FALLBACK')                  // no "Event organiser" stand-in any more
  })

  it('a missing attendee name falls back to a neutral word', () => {
    for (const blank of [null, undefined, '', '   ']) {
      expect(tpl.certificateWhatsAppV4({ ...base, attendeeName: blank, organizationName: 'Org' }).variables.attendeeName).toBe(tpl.ATTENDEE_NAME_FALLBACK)
    }
    expect(tpl.ATTENDEE_NAME_FALLBACK).toBe('Participant')
  })

  it('line breaks, tabs and runs of spaces (refused by Meta) are tidied; very long values are capped', () => {
    const r = tpl.certificateWhatsAppV4({ ...base, attendeeName: ' Ravi\r\n\tKumar     S ', eventName: 'Bay\u2028Marathon', organizationName: 'x'.repeat(500) })
    if (r.type !== 'CERTIFICATE_READY_V4') throw new Error('expected v4')
    expect([r.variables.attendeeName, r.variables.eventName, r.variables.organizationName.length]).toEqual(['Ravi Kumar S', 'Bay Marathon', 200])
  })

  it('the organisation name is users/{workspace}.organizationName — never the account holder or the event organiser box', () => {
    expect(tpl.workspaceOrganizationName({ organizationName: '  Chennai  Runners Foundation ', name: 'Ravi Kumar' })).toBe('Chennai Runners Foundation')
    // a workspace with only a personal name has NO organisation name: the unsigned template, not the person
    expect(tpl.workspaceOrganizationName({ name: 'Ravi Kumar', displayName: 'Ravi', email: 'ravi@x.test' })).toBe('')
    expect(tpl.workspaceOrganizationName({ organizationName: '', name: 'Ravi Kumar' })).toBe('')
    expect([tpl.workspaceOrganizationName(undefined), tpl.workspaceOrganizationName(null), tpl.workspaceOrganizationName({ organizationName: 7 })]).toEqual(['', '', ''])
    const wa = read('lib/certificates/whatsapp.ts')
    expect(wa).toContain('workspaceOrganizationName((await adminDb.doc(`users/${args.organizerUid}`).get()).data())')
    expect(wa).not.toMatch(/eventOrganizerName|eventDetails\.organizer|organizer\.name/)
  })
})

describe('the switch · v2 stays the fallback until v4 is verified', () => {
  it('defaults OFF in code, and is the same Business Configuration flag (key kept), relabelled v4', () => {
    expect(BUSINESS_CONFIG_DEFAULTS.featureFlags.whatsappCertificateV3).toBe(false)
    expect(FEATURE_FLAG_KEYS).toContain('whatsappCertificateV3')
    const fields = read('app/(admin)/admin/business-configuration/fields.ts')
    expect(fields).toContain("key: 'whatsappCertificateV3', label: 'Certificate WhatsApp v4'")
    expect(fields).toContain('Turn on only after BOTH v4 templates are approved')
  })

  it('fail-closed: on only when the flag is exactly true; an unreadable configuration means v2', async () => {
    flags.value = { whatsappCertificateV3: true };  expect(await tpl.isCertificateWhatsAppV4Enabled()).toBe(true)
    flags.value = { whatsappCertificateV3: 'yes' }; expect(await tpl.isCertificateWhatsAppV4Enabled()).toBe(false)
    flags.value = {};                               expect(await tpl.isCertificateWhatsAppV4Enabled()).toBe(false)
    flags.value = 'throw';                          expect(await tpl.isCertificateWhatsAppV4Enabled()).toBe(false)
  })

  it('the sender keeps the v2 call verbatim and chooses v4 only through the switch', () => {
    const wa = read('lib/certificates/whatsapp.ts')
    expect(wa).toContain('{ attendeeName: args.attendeeName, eventName: args.eventName, certificateUrl }')
    expect(wa).toMatch(/const v4 = await isCertificateWhatsAppV4Enabled\(\)\s*\?\s*certificateWhatsAppV4\(/)
    expect(wa).toContain('registrationId: args.registrationId')
  })
})

describe('no WhatsApp from certificate generation', () => {
  it('only the confirmed-delivery job imports the certificate WhatsApp sender', () => {
    const dir = resolve(process.cwd(), 'lib/certificates')
    const importers = readdirSync(dir).filter(f => f.endsWith('.ts'))
      .filter(f => /from '\.\/whatsapp'|from '@\/lib\/certificates\/whatsapp'/.test(readFileSync(resolve(dir, f), 'utf8')))
    expect(importers).toEqual(['emailJobs.ts'])
  })
})
