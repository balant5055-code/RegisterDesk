// F7 · "Certificate template missing" — only when it is true, only as information.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  CERTIFICATE_PROMPT_TITLE, certificateSetupState, certificatesTabHref, settingsNameATemplate,
  shouldPromptCertificateSetup, type CertificateSetupInput,
} from '@/lib/dashboard/certificateSetup'

const read  = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const base: CertificateSetupInput = { legacyTemplateExists: false, settings: null, issuedCount: 0, featureEnabled: true }

describe('certificateSetupState', () => {
  it('nothing configured, nothing issued, feature on → prompt', () => {
    expect(certificateSetupState(base)).toBe('not_set_up')
    expect(shouldPromptCertificateSetup(base)).toBe(true)
  })
  it('an active file-based template (settings.activeTemplateId) is configured — the production case', () => {
    expect(certificateSetupState({ ...base, settings: { activeTemplateId: 'tpl_8f2a' } })).toBe('configured')
  })
  it('an assignment rule naming a template is configured', () => {
    const settings = { activeTemplateId: null, assignmentRules: [{ id: 'r1', field: 'passType', op: 'eq', value: 'vip', templateId: 'tpl_vip' }] }
    expect(certificateSetupState({ ...base, settings })).toBe('configured')
  })
  it('the legacy event-keyed design doc still counts', () => {
    expect(certificateSetupState({ ...base, legacyTemplateExists: true })).toBe('configured')
  })
  it('certificates already issued suppress the prompt', () => {
    expect(certificateSetupState({ ...base, issuedCount: 12 })).toBe('in_use')
    expect(shouldPromptCertificateSetup({ ...base, issuedCount: 12 })).toBe(false)
  })
  it('the certificates feature switched off suppresses the prompt', () => {
    expect(certificateSetupState({ ...base, featureEnabled: false })).toBe('feature_off')
  })
  it('unknowns (count or flag unreadable) keep the informational prompt — never an error', () => {
    expect(shouldPromptCertificateSetup({ ...base, issuedCount: null, featureEnabled: null })).toBe(true)
  })
  it('empty or malformed settings do not count as configured', () => {
    expect(settingsNameATemplate({ activeTemplateId: '' })).toBe(false)
    expect(settingsNameATemplate({ activeTemplateId: null, assignmentRules: [] })).toBe(false)
    expect(settingsNameATemplate({ assignmentRules: [{ templateId: '  ' }, null, 'x'] })).toBe(false)
    expect(settingsNameATemplate(null)).toBe(false)
  })
  it('links to the event\'s own Certificates tab', () => {
    expect(certificatesTabHref('draft 1')).toBe('/dashboard/events/draft%201?tab=certificates')
  })
})

describe('the dashboard route uses the rule', () => {
  const ROUTE = strip(read('app/api/organizer/dashboard/route.ts'))
  it('reads certificateSettings alongside the legacy doc, in the same parallel batch', () => {
    expect(ROUTE).toMatch(/certSettingsRefs = certDraftIds\.map\(id => adminDb\.collection\(CERT_COLLECTIONS\.SETTINGS\)\.doc\(id\)\)/)
    expect(ROUTE).toMatch(/certSettingsRefs\.length \? adminDb\.getAll\(\.\.\.certSettingsRefs\)/)
  })
  it('raises the prompt through shouldPromptCertificateSetup, as info, with the new copy', () => {
    expect(ROUTE).toMatch(/shouldPromptCertificateSetup\(\{/)
    expect(ROUTE).toMatch(/type: 'cert_missing', severity: 'info'/)
    expect(ROUTE).toMatch(/title: CERTIFICATE_PROMPT_TITLE/)
    expect(ROUTE).not.toContain("'Certificate template missing'")
    expect(CERTIFICATE_PROMPT_TITLE).toBe('No certificate template yet')
  })
  it('the merged attention list keeps info as info and links per event', () => {
    expect(ROUTE).toMatch(/a\.severity === 'info' \? 'info'/)
    expect(ROUTE).toMatch(/certificatesTabHref\(a\.eventDraftId\)/)
    expect(ROUTE).not.toContain("'/dashboard/communications/certificates'")
  })
  it('issued counts are aggregations, only for events that would otherwise be prompted', () => {
    expect(ROUTE).toMatch(/\.count\(\)\.get\(\)\.then\(s => s\.data\(\)\.count\)\.catch\(\(\) => null\)/)
    expect(ROUTE).toMatch(/certificatesFlag === false \? \[\]/)
  })
  it('certificate generation and retrieval are untouched by this change', () => {
    expect(strip(read('lib/dashboard/certificateSetup.ts'))).not.toMatch(/adminDb|firebase|createCertificate/)
  })
})
