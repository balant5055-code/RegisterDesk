// RD-REG-DOCS-01 — the registration form builder follows the participant-document permission.
//
// The organizer's Allow File Uploads switch is control 3 of 3: it may be turned ON only while both
// Super Admin controls (the platform Participant Registration File Uploads switch and the event's own
// switch) allow it, and OFF at any time. The builder reads GET /api/organizer/events/{id}/participant-uploads;
// it is display only — the server decides every upload (tests/emulator/participantDocuments.emu.test.ts).

import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/auth', () => ({ auth: { currentUser: null, authStateReady: async () => {} } }))

import {
  availabilityFromStatus, fileUploadGate, UPLOADS_PLATFORM_DISABLED_NOTICE, UPLOADS_EVENT_DISABLED_NOTICE,
  type UploadAvailability,
} from '@/lib/uploads/uploadAvailability'
import { SettingsTab, FieldEditModal, FieldsTab } from '@/components/wizard/RegistrationFormBuilder'
import {
  BLANK_REGISTRATION_RULES, makeBlankField, type FormField, type FormSection, type RegistrationRules,
} from '@/components/wizard/registrationFormConfig'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const noop = () => {}

function settings(uploads: UploadAvailability, allowFileUpload: boolean, onChange = vi.fn()) {
  const rules: RegistrationRules = { ...BLANK_REGISTRATION_RULES, allowFileUpload }
  const html = renderToStaticMarkup(createElement(SettingsTab, { rules, onChange, uploads }))
  const tag = html.match(/<button[^>]*aria-label="Allow File Uploads"[^>]*>/)?.[0] ?? ''
  return { html, tag, onChange, checked: tag.includes('aria-checked="true"'), disabled: /\sdisabled=""/.test(tag) }
}

function modal(field: FormField, isNew: boolean, locked: boolean, notice: string | null) {
  const html = renderToStaticMarkup(createElement(FieldEditModal, {
    field, isNew, onSave: noop, onCancel: noop, fileTypeLocked: locked, fileTypeNotice: notice,
  }))
  const fileOption = html.match(/<option value="file"[^>]*>[^<]*<\/option>/)?.[0] ?? ''
  return { html, fileOption, fileDisabled: fileOption.includes('disabled=""') }
}

const fileField = (): FormField => ({ ...makeBlankField(), id: 'f_doc', label: 'Upload ID', type: 'file' })
const textField = (): FormField => ({ ...makeBlankField(), id: 'f_name', label: 'Full Name', type: 'text' })

describe('reading the permission (organizer route; no new source of truth)', () => {
  it('maps the route answer, failing CLOSED when it is unreadable or the request failed', () => {
    expect(availabilityFromStatus({ adminAllowed: true, blockedBy: null })).toBe('enabled')
    expect(availabilityFromStatus({ adminAllowed: false, blockedBy: 'platform_disabled' })).toBe('disabled')
    expect(availabilityFromStatus({ adminAllowed: false, blockedBy: 'event_disabled' })).toBe('event_disabled')
    expect(availabilityFromStatus({ adminAllowed: false, blockedBy: 'platform_unreadable' })).toBe('unconfirmed')
    expect(availabilityFromStatus(null)).toBe('unconfirmed')
  })
  it('only "enabled" allows; loading is locked without a message; each block says who restricted it', () => {
    expect(fileUploadGate('enabled')).toEqual({ allowed: true, notice: null })
    expect(fileUploadGate('checking')).toEqual({ allowed: false, notice: null })
    expect(fileUploadGate('disabled').notice).toBe('File uploads are currently disabled by the platform administrator.')
    expect(fileUploadGate('event_disabled').notice).toContain('not been enabled for this event')
    expect(fileUploadGate('unconfirmed').allowed).toBe(false)
  })
  it('the hook asks the organizer route for THIS event, signed in', () => {
    const src = code('lib/uploads/uploadAvailability.ts')
    expect(src).toContain('`/api/organizer/events/${encodeURIComponent(eventId)}/participant-uploads`')
    expect(src).toContain('authorization: `Bearer ${token}`')
    expect(code('components/wizard/RegistrationFormBuilder.tsx')).toContain('const uploads    = useUploadAvailability(eventId)')
    expect(code('components/event-builder/steps/Step5View.tsx')).toContain('eventId={(initialData?.draftId as string | null | undefined) ?? null}')
  })
})

describe('Form Behaviour · Allow File Uploads (organizer control)', () => {
  it('Super Admin allows + organizer ON: on and usable', () => {
    const r = settings('enabled', true)
    expect(r.checked).toBe(true)
    expect(r.disabled).toBe(false)
    expect(r.html).not.toContain(UPLOADS_PLATFORM_DISABLED_NOTICE)
  })
  it('Super Admin allows + organizer OFF: off and usable', () => {
    const r = settings('enabled', false)
    expect(r.checked).toBe(false)
    expect(r.disabled).toBe(false)
  })
  it('event restricted + saved ON: the saved choice is shown and kept, explained, and can still be turned OFF', () => {
    const r = settings('event_disabled', true)
    expect(r.checked).toBe(true)
    expect(r.disabled).toBe(false)
    expect(r.html).toContain(UPLOADS_EVENT_DISABLED_NOTICE)
    expect(r.html).toContain('Your saved choice (on) is kept')
    expect(r.onChange).not.toHaveBeenCalled()
  })
  it('platform restricted + saved OFF: locked off, explained, nothing written', () => {
    const r = settings('disabled', false)
    expect(r.checked).toBe(false)
    expect(r.disabled).toBe(true)
    expect(r.html).toContain(UPLOADS_PLATFORM_DISABLED_NOTICE)
    expect(r.onChange).not.toHaveBeenCalled()
  })
  it('loading and unconfirmed states never allow switching ON', () => {
    expect(settings('checking', false).disabled).toBe(true)
    expect(settings('unconfirmed', false).disabled).toBe(true)
  })
  it('restriction lifted: the same saved preference works again', () => {
    expect(settings('enabled', true)).toMatchObject({ checked: true, disabled: false })
  })
  it('an ON request is ignored while restricted; the gate never overwrites allowFileUpload', () => {
    const src = code('components/wizard/RegistrationFormBuilder.tsx')
    expect(src).toContain('onChange={v => { if (v && !uploadGate.allowed) return; upd({ allowFileUpload: v }) }}')
    expect(src).toContain('disabled={!uploadGate.allowed && !rules.allowFileUpload}')
    expect(src).not.toMatch(/allowFileUpload:\s*false/)
  })
  it('other settings switches stay usable while uploads are restricted', () => {
    const { html } = settings('disabled', false)
    const switches = html.match(/<button[^>]*role="switch"[^>]*>/g) ?? []
    expect(switches.length).toBeGreaterThan(1)
    expect(switches.filter(t => /\sdisabled=""/.test(t))).toHaveLength(1)
  })
})

describe('File Upload field type', () => {
  it('locked: a NEW field cannot choose File Upload, with the reason shown', () => {
    const r = modal(makeBlankField(), true, true, UPLOADS_PLATFORM_DISABLED_NOTICE)
    expect(r.fileDisabled).toBe(true)
    expect(r.fileOption).toContain('File Upload (unavailable)')
    expect(r.html).toContain('New File Upload fields cannot be added.')
  })
  it('locked: an existing text field cannot be turned into File Upload', () => {
    expect(modal(textField(), false, true, UPLOADS_PLATFORM_DISABLED_NOTICE).fileDisabled).toBe(true)
  })
  it('locked: an EXISTING File Upload field keeps its type (preserved, not rewritten)', () => {
    const r = modal(fileField(), false, true, UPLOADS_PLATFORM_DISABLED_NOTICE)
    expect(r.fileDisabled).toBe(false)
    expect(r.html).toMatch(/<option value="file" selected="">File Upload<\/option>/)
    expect(r.html).toContain('This existing File Upload field is kept as it is.')
  })
  it('allowed: File Upload is available, with accepted types and a maximum size (defaults for an old field)', () => {
    const r = modal(fileField(), false, false, null)
    expect(r.fileDisabled).toBe(false)
    expect(r.html).toContain('Accepted file types')
    expect(r.html.match(/type="checkbox"[^>]*checked=""/g)).toHaveLength(4)                // every kind by default
    expect(r.html).toMatch(/<option value="5" selected="">5 MB<\/option>/)
    expect(r.html).not.toMatch(/<option value="11"/)                                       // platform ceiling 10 MB
  })
  it('a configured field shows its own rules', () => {
    const r = modal({ ...fileField(), validation: { fileTypes: ['pdf'], maxSizeMb: 2 } }, false, false, null)
    expect(r.html.match(/type="checkbox"[^>]*checked=""/g)).toHaveLength(1)
    expect(r.html).toMatch(/<option value="2" selected="">2 MB<\/option>/)
  })
  it('Placeholder Text is hidden for File Upload only; every other type keeps it', () => {
    expect(modal(fileField(), false, false, null).html).not.toContain('Placeholder Text')
    for (const type of ['text', 'textarea', 'email', 'mobile', 'number', 'url', 'dropdown', 'date'] as const) {
      expect(modal({ ...textField(), type }, false, false, null).html, type).toContain('Placeholder Text')
    }
    // Hidden, not cleared: a saved placeholder on an existing File Upload field is kept in the draft.
    const src = code('components/wizard/RegistrationFormBuilder.tsx')
    expect(src).toContain("{draft.type !== 'file' && (")
    expect(src).not.toMatch(/type === 'file'[^\n]*placeholder:\s*''/)
  })
  it('every other field type stays available while uploads are locked', () => {
    const { html } = modal(makeBlankField(), true, true, UPLOADS_PLATFORM_DISABLED_NOTICE)
    expect(html.match(/<option[^>]*disabled=""[^>]*>/g)).toHaveLength(1)
  })
  it('copies are new fields too: duplicating a File Upload field or its section is refused', () => {
    const sections: FormSection[] = [{ id: 's1', title: 'Documents', description: '', fields: [fileField(), textField()] } as FormSection]
    const html = renderToStaticMarkup(createElement(FieldsTab, {
      sections, onAddSection: noop, onRenameSection: noop, onDeleteSection: noop, onDuplicateSection: noop,
      onMoveSection: noop, onAddField: noop, onEditField: noop, onDeleteField: noop, onDuplicateField: noop,
      onMoveField: noop, fileFieldsLocked: true,
    }))
    const btn = (label: string) => html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0] ?? ''
    expect(btn('Duplicate Upload ID')).toMatch(/\sdisabled=""/)
    expect(btn('Duplicate Full Name')).not.toMatch(/\sdisabled=""/)
    expect(btn('Duplicate section')).toMatch(/\sdisabled=""/)
    expect(btn('Edit Upload ID')).not.toBe('')
    expect(btn('Delete Upload ID')).not.toMatch(/\sdisabled=""/)
  })
  it('new File Upload fields need the EFFECTIVE permission (both Super Admin controls AND the organizer switch)', () => {
    const src = code('components/wizard/RegistrationFormBuilder.tsx')
    expect(src).toContain('const fileLocked = !(uploadGate.allowed && form.registrationRules.allowFileUpload)')
    expect(src).toContain("if (fileLocked && field.type === 'file' && !wasFile) return")
    expect(src).toContain("if (fileLocked && src.fields.some(f => f.type === 'file')) return")
    expect(src).toContain("(fileLocked && field.type === 'file') ? undefined : update({")
  })
})

describe('participant form', () => {
  it('a File Upload field renders the document picker (never a text box), or an unavailable note', () => {
    const src = code('app/events/[slug]/register/RegisterClient.tsx')
    expect(src).toContain("if (type === 'file') {\n    return <DocumentUploadField")
    expect(src).not.toContain('NOTE: `file` also lands here')
    expect(src).toContain("docStatus === 'enabled' ? sections : sectionsWithoutFileFields(sections)")
    // Browser QA defect: an upload finishing with the handler captured at file selection wiped every
    // field typed meanwhile. The value write must be functional so a late callback cannot overwrite.
    expect(src).toContain('setValues(prev => ({ ...prev, [id]: val }))')
    expect(src).not.toMatch(/^\s*setValues\(nextValues\)/m)
    const field = code('app/events/[slug]/register/DocumentUploadField.tsx')
    // Mobile: the document box and its actions clear the fixed checkout bar (lg:hidden) when revealed or focused.
    expect(field).toContain("const CLEAR_MOBILE_BAR = 'scroll-mb-[calc(7rem+env(safe-area-inset-bottom))] lg:scroll-mb-0'")
    expect(field.match(/CLEAR_MOBILE_BAR\)/g)?.length).toBe(3)                  // Try again, Choose/Replace, Remove
    expect(field).toContain("boxRef.current?.scrollIntoView({ block: 'nearest'")
    expect(field).toContain('type="file"')
    expect(field).toContain('Document uploads are not available for this event. You can complete your registration without it.')
  })
})
