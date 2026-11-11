// RD-REG-DOCS-01 — participant registration documents: the PURE rules (permission, file checks,
// references) and source-level guarantees for the server wiring. End-to-end behaviour against the
// real routes and transactions: tests/emulator/participantDocuments.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  resolveGlobalSwitch, resolveEventSwitch, organizerAllowsUploads, resolveParticipantUploadPermission,
  fileFieldConfig, checkDeclaredFile, sniffDocument, parseDocumentReference, sectionsWithoutFileFields,
  documentsFingerprint, describeFileRules, acceptAttribute, organizerBlockNotice,
} from '@/lib/registrations/participantUploads'
import { decideExistingIntent } from '@/lib/registrations/paymentAttempt'
import {
  assertMimeAllowed, assertSizeAllowed, assertVisibilityAllowed, buildObjectKey, defaultVisibility,
} from '@/features/platform-storage'
import type { FormSection } from '@/components/wizard/registrationFormConfig'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const ON = { enabled: true, status: 'enabled' as const }
const OFF = { enabled: false, status: 'disabled' as const }
const perm = (global: typeof ON | typeof OFF | { enabled: false; status: 'unreadable' }, eventEnabled: boolean, organizerAllow: boolean) =>
  resolveParticipantUploadPermission({ global, eventEnabled, organizerAllow })

describe('three independent controls; effective = global && event && organizer', () => {
  it('1 · all on ⇒ enabled', () => expect(perm(ON, true, true)).toEqual({ adminAllowed: true, enabled: true, blockedBy: null }))
  it('2 · organizer off ⇒ blocked, but the organizer MAY switch it on', () =>
    expect(perm(ON, true, false)).toEqual({ adminAllowed: true, enabled: false, blockedBy: 'organizer_disabled' }))
  it('3 · event off ⇒ blocked, whatever the organizer chose', () =>
    expect(perm(ON, false, true)).toEqual({ adminAllowed: false, enabled: false, blockedBy: 'event_disabled' }))
  it('4 · global off ⇒ blocked everywhere', () =>
    expect(perm(OFF, true, true)).toEqual({ adminAllowed: false, enabled: false, blockedBy: 'platform_disabled' }))
  it('5 · everything off ⇒ blocked, the platform named first', () => expect(perm(OFF, false, false).blockedBy).toBe('platform_disabled'))
  it('6 · missing global document ⇒ ON (the existing upload-switch convention)', () =>
    expect(resolveGlobalSwitch({ ok: true, exists: false })).toEqual(ON))
  it('7 · missing event permission ⇒ NOT granted (no existing event gains the capability)', () => {
    expect(resolveEventSwitch(undefined)).toBe(false)
    expect(resolveEventSwitch({})).toBe(false)
    expect(resolveEventSwitch({ couponsDisabled: true })).toBe(false)
    expect(resolveEventSwitch({ participantUploadsEnabled: 'true' })).toBe(false)
    expect(resolveEventSwitch({ participantUploadsEnabled: true })).toBe(true)
  })
  it('8 · an unreadable or malformed global setting fails CLOSED', () => {
    expect(resolveGlobalSwitch({ ok: false })).toEqual({ enabled: false, status: 'unreadable' })
    expect(resolveGlobalSwitch({ ok: true, exists: true, data: { enabled: 'yes' } })).toEqual({ enabled: false, status: 'unreadable' })
    expect(perm({ enabled: false, status: 'unreadable' }, true, true).blockedBy).toBe('platform_unreadable')
  })
  it('the organizer control is ONLY the published form’s saved allowFileUpload === true', () => {
    expect(organizerAllowsUploads({ registrationForm: { registrationRules: { allowFileUpload: true } } })).toBe(true)
    expect(organizerAllowsUploads({ registrationForm: { registrationRules: {} } })).toBe(false)
    expect(organizerAllowsUploads(null)).toBe(false)
  })
  it('organizer-facing explanations name who restricted it', () => {
    expect(organizerBlockNotice('platform_disabled')).toBe('File uploads are currently disabled by the platform administrator.')
    expect(organizerBlockNotice('event_disabled')).toMatch(/not been enabled for this event by the platform administrator/)
    expect(organizerBlockNotice('organizer_disabled')).toBeNull()
  })
  it('a dedicated document — the general File Uploads switch is not consulted', () => {
    const src = code('lib/registrations/participantUploadsServer.ts')
    expect(code('lib/registrations/participantUploads.ts')).toContain("export const PARTICIPANT_UPLOADS_DOC = 'platformSettings/participantUploads'")
    expect(src).not.toMatch(/uploadControlServer|readUploadControl|UPLOAD_SETTINGS_DOC/)
  })
})

describe('field rules and file checks (13–17)', () => {
  const cfg = fileFieldConfig({ validation: { fileTypes: ['pdf', 'jpg'], maxSizeMb: 2 } })
  it('an old field with no settings gets the defaults; settings are clamped to 1–10 MB', () => {
    expect(fileFieldConfig({ validation: {} })).toEqual({ kinds: ['pdf', 'jpg', 'png', 'webp'], maxSizeMb: 5, maxBytes: 5 * 1024 * 1024 })
    expect(fileFieldConfig({ validation: { maxSizeMb: 500 } }).maxSizeMb).toBe(10)
    expect(fileFieldConfig({ validation: { maxSizeMb: 0 } }).maxSizeMb).toBe(1)
    expect(fileFieldConfig({ validation: { fileTypes: ['exe', 'svg'] } }).kinds).toHaveLength(4)
    expect(describeFileRules(cfg)).toBe('PDF or JPG · up to 2 MB')
    expect(acceptAttribute(cfg)).toBe('application/pdf,.pdf,image/jpeg,.jpg,.jpeg')
  })
  it('13 · a valid file passes', () => {
    expect(checkDeclaredFile(cfg, { name: 'Proof.PDF', type: 'application/pdf', size: 1000 })).toEqual({ ok: true, kind: 'pdf', mime: 'application/pdf' })
    expect(checkDeclaredFile(cfg, { name: 'p.jpeg', type: 'image/jpeg', size: 1000 }).ok).toBe(true)
  })
  it('14 · an extension not allowed for the field (or none) is refused', () => {
    for (const name of ['p.exe', 'p.png', 'p.svg', 'p', 'p.pdf.exe']) expect(checkDeclaredFile(cfg, { name, type: 'application/pdf', size: 1 }).ok, name).toBe(false)
  })
  it('15 · a declared type that contradicts the extension is refused', () => {
    expect(checkDeclaredFile(cfg, { name: 'p.pdf', type: 'image/jpeg', size: 1 }).ok).toBe(false)
    expect(checkDeclaredFile(cfg, { name: 'p.pdf', type: 'text/html', size: 1 }).ok).toBe(false)
  })
  it('16 · the bytes decide: spoofed signatures are not the declared type', () => {
    expect(sniffDocument(new TextEncoder().encode('%PDF-1.7\n'))).toBe('application/pdf')
    expect(sniffDocument(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(sniffDocument(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png')
    expect(sniffDocument(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp')
    expect(sniffDocument(new TextEncoder().encode('<html><script>'))).toBeNull()
    expect(sniffDocument(new TextEncoder().encode('MZ\x90\0'))).toBeNull()
    expect(sniffDocument(null)).toBeNull()
  })
  it('17 · empty or oversized files are refused', () => {
    expect(checkDeclaredFile(cfg, { name: 'p.pdf', type: 'application/pdf', size: 0 }).ok).toBe(false)
    expect(checkDeclaredFile(cfg, { name: 'p.pdf', type: 'application/pdf', size: 2 * 1024 * 1024 + 1 }).ok).toBe(false)
  })
})

describe('references and forms', () => {
  it('a reference is `{uuid}.{43-char token}`; anything else (typed text, paths) is not a document', () => {
    const id = '0b6f2a10-4c1e-4d7a-9a51-2f7c4d1e9b33', tok = 'A'.repeat(43)
    expect(parseDocumentReference(`${id}.${tok}`)).toEqual({ uploadId: id, token: tok })
    for (const v of ['my-id.pdf', id, `${id}.short`, `../${id}.${tok}`, `${id}.${tok}/x`, '']) expect(parseDocumentReference(v), v).toBeNull()
  })
  it('uploads off ⇒ File Upload fields are left out of the form (never required, never stored)', () => {
    const sections = [{ id: 's', title: 'S', description: '', fields: [{ id: 'a', type: 'text' }, { id: 'b', type: 'file', required: true }] }] as unknown as FormSection[]
    expect(sectionsWithoutFileFields(sections)[0].fields.map(f => f.id)).toEqual(['a'])
    expect(sections[0].fields).toHaveLength(2)                    // the saved form itself is not rewritten
  })
})

describe('payment retries (29)', () => {
  const base = { status: 'created' as const, amount: 100, passId: 'p', attendeeEmail: 'a@b.c', createdAtMs: Date.now(), teamFingerprint: '' }
  const req = { passId: 'p', amountPaise: 100, attendeeEmail: 'a@b.c', nowMs: Date.now(), teamFingerprint: '' }
  it('the same documents reuse the order; a replaced document supersedes it', () => {
    const docs = [{ uploadId: 'u1', fieldId: 'f' }]
    expect(decideExistingIntent({ ...base, documentsFingerprint: documentsFingerprint(docs) }, { ...req, documentsFingerprint: documentsFingerprint(docs) })).toEqual({ kind: 'reuse_order' })
    expect(decideExistingIntent({ ...base, documentsFingerprint: documentsFingerprint(docs) }, { ...req, documentsFingerprint: documentsFingerprint([{ uploadId: 'u2', fieldId: 'f' }]) }))
      .toEqual({ kind: 'supersede', why: 'documents_changed' })
  })
  it('no documents on either side (every existing intent) is unchanged', () => {
    expect(documentsFingerprint(undefined)).toBe('')
    expect(decideExistingIntent(base, req)).toEqual({ kind: 'reuse_order' })
  })
})

describe('storage: the established private store, never public', () => {
  it('a registration document is event-scoped, SIGNED_URL by default and can never be PUBLIC', () => {
    expect(defaultVisibility('event-registration-document')).toBe('SIGNED_URL')
    expect(() => assertVisibilityAllowed('event-registration-document', 'PUBLIC')).toThrow(/cannot be stored with PUBLIC/)
    expect(buildObjectKey({ type: 'event-registration-document', eventSlug: 'kochi-run-YYw3OU', objectId: 'x.pdf' }))
      .toBe('events/kochi-run-YYw3OU/registration-documents/x.pdf')
    expect(() => buildObjectKey({ type: 'event-registration-document', eventSlug: '../x', objectId: 'x.pdf' })).toThrow()
  })
  it('the platform policy allows only PDF / JPEG / PNG / WebP up to 10 MB', () => {
    expect(assertMimeAllowed('event-registration-document', 'application/pdf')).toBe('application/pdf')
    expect(() => assertMimeAllowed('event-registration-document', 'image/svg+xml')).toThrow()
    expect(() => assertMimeAllowed('event-registration-document', 'text/html')).toThrow()
    expect(() => assertSizeAllowed('event-registration-document', 10 * 1024 * 1024 + 1)).toThrow()
  })
})

describe('server wiring (source-level)', () => {
  const srv = code('lib/registrations/participantUploadsServer.ts')
  it('permission is re-read at prepare, at completion and inside the free-registration transaction', () => {
    expect(srv.match(/await participantUploadPermission\(input\.slug, ev\.data\)/g)).toHaveLength(2)   // prepare + complete
    expect(srv).toContain("if (!permissionFromSnapshots(reads.global, reads.control, eventData).enabled) throw new DocumentAttachError('UPLOADS_UNAVAILABLE')")
    const reg = code('lib/firebase/firestore/registrations.ts')
    expect(reg).toContain('const attachReads = input.documents?.length ? await readForAttach(txn, input.eventSlug, input.documents) : null')
    expect(reg).toContain('if (attachReads) assertAttachable(attachReads, input.eventSlug, eventSnap.data(), input.documents!)')
    expect(reg).toContain('if (input.documents?.length) stageAttach(txn, registrationId, input.documents)')
  })
  it('settlement attaches inside its own transaction, gated by the intent (exactly once), never refusing paid money', () => {
    const s = code('lib/payments/settleCapturedRegistration.ts')
    expect(s).toContain('const attachedDocs = attachReads ? attachableForSettlement(attachReads, intent.eventSlug, intent.documents!) : []')
    expect(s).toContain('stageAttach(txn, registrationId, attachedDocs)')
  })
  it('both registration routes resolve documents before validating, and store the cleaned responses', () => {
    for (const p of ['app/api/registrations/submit/route.ts', 'app/api/registrations/create-order/route.ts']) {
      const src = code(p)
      expect(src, p).toContain('const docs = await resolveSubmittedDocuments({')
      expect(src, p).toContain('validateFormResponses({ ...registrationForm, sections: docs.sections }, passId, docs.validationResponses, eligibility)')
      expect(src, p).toContain('formResponses: docs.responses as Record<string, unknown>,')
    }
  })
  it('the token is stored only as a hash and compared in constant time; logs carry no token, URL or filename', () => {
    expect(srv).toContain('tokenHash: hashToken(uploadToken)')
    expect(srv).toContain('crypto.timingSafeEqual(')
    for (const line of srv.split('\n').filter(l => l.includes('console.'))) {
      expect(line).not.toMatch(/token|url|filename|originalFilename/i)
    }
  })
  it('the object key comes from a generated id, never the participant’s filename', () => {
    expect(srv).toContain("buildObjectKey({ type: 'event-registration-document', eventSlug: input.slug, objectId: generateObjectId(check.mime) })")
  })
  it('organizer access: workspace + ownership + listed on this registration + attached to it; audited; 2-minute link', () => {
    const route = code('app/api/organizer/registrations/[registrationId]/documents/[documentId]/route.ts')
    expect(route).toContain("authorizeWorkspace(req, 'registrations')")
    expect(route).toContain('reg.organizerUid !== authz.workspaceUid')
    expect(route).toContain('(reg.documents ?? []).some(d => d.uploadId === documentId)')
    expect(route).toContain("writeAuditEntry(registrationId, 'document_viewed'")
    expect(code('lib/registrations/participantUploads.ts')).toContain('export const DOCUMENT_READ_URL_TTL_SECONDS = 120')
  })
  it('the Super Admin event switch lives on eventAdminControls (never events/{slug}) and is audited in the same transaction', () => {
    expect(srv).toContain("participantUploadsEnabled: enabled, participantUploadsUpdatedBy: adminUid")
    expect(srv).toContain("action: enabled ? 'event.participant_uploads_enabled' : 'event.participant_uploads_disabled'")
    expect(code('app/api/admin/events/[slug]/participant-uploads/route.ts')).toContain('const guard = await requireSuperAdmin(req)')
    expect(code('app/api/admin/settings/participant-uploads/route.ts')).toContain('const gate = await requireSuperAdmin(req)')
  })
})
