// RD-REG-DOCS-01 · participant documents on a registration form — PURE (client and server safe).
//
// ═══ THE THREE CONTROLS ═══════════════════════════════════════════════════════
//   1. Super Admin, platform-wide      platformSettings/participantUploads { enabled }
//        no document ⇒ ON · enabled false ⇒ OFF · unreadable / malformed ⇒ OFF (fails closed)
//        Independent of the general File Uploads switch (platformSettings/uploads), which keeps
//        governing Media Studio, branding, support attachments and the other upload paths.
//   2. Super Admin, per event          eventAdminControls/{slug}.participantUploadsEnabled
//        only `true` grants: a missing value never gives an existing event a new capability.
//   3. Organizer, per event            registrationForm.registrationRules.allowFileUpload
//        the saved preference; never rewritten when 1 or 2 is off, so it applies again later.
//
// Effective = 1 && 2 && 3, decided on the SERVER from its own reads — never from a browser value.
//
// ═══ A SUBMITTED DOCUMENT ═════════════════════════════════════════════════════
// A File Upload field's value on the form is a REFERENCE `{uploadId}.{token}`. The token is a
// secret only the browser that prepared the upload holds (the server stores its SHA-256), so an
// upload id alone can never attach somebody else's file. On the stored registration the value is
// replaced by the file's (sanitised) name, and the reference lives in `documents[]`.

import type { FormField, FormSection } from '@/components/wizard/registrationFormConfig'

export const PARTICIPANT_UPLOADS_DOC = 'platformSettings/participantUploads'
export const EVENT_ADMIN_CONTROLS_COLLECTION = 'eventAdminControls'
export const REGISTRATION_UPLOADS_COLLECTION = 'registrationUploads'

/** Signed upload URL lifetime. Short: the browser starts the PUT immediately after /prepare. */
export const DOCUMENT_UPLOAD_URL_TTL_SECONDS = 300
/** Signed read URL lifetime for an organizer viewing a document. */
export const DOCUMENT_READ_URL_TTL_SECONDS = 120
/** A verified upload may be attached to a registration within this window. */
export const DOCUMENT_ATTACH_WINDOW_MS = 24 * 60 * 60 * 1000

// ─── File rules ───────────────────────────────────────────────────────────────

export type DocumentKind = 'pdf' | 'jpg' | 'png' | 'webp'

export const DOCUMENT_KINDS: Readonly<Record<DocumentKind, { label: string; mime: string; extensions: readonly string[] }>> = {
  pdf:  { label: 'PDF',  mime: 'application/pdf', extensions: ['pdf'] },
  jpg:  { label: 'JPG',  mime: 'image/jpeg',      extensions: ['jpg', 'jpeg'] },
  png:  { label: 'PNG',  mime: 'image/png',       extensions: ['png'] },
  webp: { label: 'WebP', mime: 'image/webp',      extensions: ['webp'] },
}
export const ALL_DOCUMENT_KINDS = Object.keys(DOCUMENT_KINDS) as DocumentKind[]

const MB = 1024 * 1024
/** Platform ceiling (matches the storage policy for `event-registration-document`). */
export const DOCUMENT_MAX_SIZE_MB = 10
export const DOCUMENT_DEFAULT_SIZE_MB = 5

export interface FileFieldConfig {
  kinds:    DocumentKind[]
  maxBytes: number
  maxSizeMb: number
}

/**
 * The effective rules of one File Upload field, from its saved `validation`
 * (`fileTypes`, `maxSizeMb`). Unknown kinds are ignored, an empty / missing list means every
 * supported kind, and the size is clamped to 1…10 MB (default 5). An old field with no settings
 * therefore gets the defaults — nothing in the saved form is rewritten.
 */
export function fileFieldConfig(field: Pick<FormField, 'validation'>): FileFieldConfig {
  const v = (field.validation ?? {}) as { fileTypes?: unknown; maxSizeMb?: unknown }
  const listed = Array.isArray(v.fileTypes)
    ? ALL_DOCUMENT_KINDS.filter(k => (v.fileTypes as unknown[]).includes(k))
    : []
  const kinds = listed.length > 0 ? listed : [...ALL_DOCUMENT_KINDS]
  const raw = typeof v.maxSizeMb === 'number' && Number.isFinite(v.maxSizeMb) ? Math.floor(v.maxSizeMb) : DOCUMENT_DEFAULT_SIZE_MB
  const maxSizeMb = Math.min(DOCUMENT_MAX_SIZE_MB, Math.max(1, raw))
  return { kinds, maxSizeMb, maxBytes: maxSizeMb * MB }
}

/** "PDF, JPG or PNG · up to 5 MB" */
export function describeFileRules(cfg: FileFieldConfig): string {
  const labels = cfg.kinds.map(k => DOCUMENT_KINDS[k].label)
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} or ${labels[labels.length - 1]}` : labels[0]
  return `${list} · up to ${cfg.maxSizeMb} MB`
}

/** The `accept` attribute for the file picker. */
export function acceptAttribute(cfg: FileFieldConfig): string {
  return cfg.kinds.flatMap(k => [DOCUMENT_KINDS[k].mime, ...DOCUMENT_KINDS[k].extensions.map(e => `.${e}`)]).join(',')
}

export type FileCheck = { ok: true; kind: DocumentKind; mime: string } | { ok: false; error: string }

/**
 * The checks that need no bytes: extension, declared type, their agreement, and size. Run in the
 * browser for a fast answer and AGAIN on the server at /prepare (the authoritative copy).
 */
export function checkDeclaredFile(cfg: FileFieldConfig, file: { name: string; type: string; size: number }): FileCheck {
  const dot = file.name.lastIndexOf('.')
  const ext = dot === -1 ? '' : file.name.slice(dot + 1).toLowerCase()
  const allowed = describeFileRules(cfg)
  const byExt = cfg.kinds.find(k => DOCUMENT_KINDS[k].extensions.includes(ext))
  if (!byExt) return { ok: false, error: `This file type is not accepted. Allowed: ${allowed}.` }
  const mime = (file.type ?? '').split(';')[0].trim().toLowerCase().replace('image/jpg', 'image/jpeg')
  if (mime !== DOCUMENT_KINDS[byExt].mime) return { ok: false, error: `This file does not look like a ${DOCUMENT_KINDS[byExt].label} file. Allowed: ${allowed}.` }
  if (!Number.isFinite(file.size) || file.size <= 0) return { ok: false, error: 'This file is empty.' }
  if (file.size > cfg.maxBytes) return { ok: false, error: `This file is larger than ${cfg.maxSizeMb} MB.` }
  return { ok: true, kind: byExt, mime }
}

/** Leading bytes needed by `sniffDocument`. */
export const DOCUMENT_SNIFF_BYTES = 16

/** What a stored document ACTUALLY is, from its first bytes — never from its name or claim. */
export function sniffDocument(b: Uint8Array | null): string | null {
  if (!b || b.length < 4) return null
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'application/pdf'          // %PDF
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
      && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png'
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
      && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'           // RIFF....WEBP
  return null
}

// ─── Permission ───────────────────────────────────────────────────────────────

export type GlobalSwitchStatus = 'enabled' | 'disabled' | 'unreadable'

/** Control 1 from its document read. The same rule as the general uploads switch. */
export function resolveGlobalSwitch(read: { ok: true; exists: boolean; data?: unknown } | { ok: false }): { enabled: boolean; status: GlobalSwitchStatus } {
  if (!read.ok) return { enabled: false, status: 'unreadable' }
  if (!read.exists) return { enabled: true, status: 'enabled' }
  const v = (read.data as { enabled?: unknown } | null | undefined)?.enabled
  if (v === true) return { enabled: true, status: 'enabled' }
  if (v === false) return { enabled: false, status: 'disabled' }
  return { enabled: false, status: 'unreadable' }
}

/** Control 2: only an explicit `true` on the event's admin-controls document grants. */
export function resolveEventSwitch(controls: unknown): boolean {
  return (controls as { participantUploadsEnabled?: unknown } | null | undefined)?.participantUploadsEnabled === true
}

/** Control 3, from the live event's published form. */
export function organizerAllowsUploads(eventData: unknown): boolean {
  const form = (eventData as { registrationForm?: { registrationRules?: { allowFileUpload?: unknown } } } | null | undefined)?.registrationForm
  return form?.registrationRules?.allowFileUpload === true
}

export type ParticipantUploadBlock = 'platform_disabled' | 'platform_unreadable' | 'event_disabled' | 'organizer_disabled'

export interface ParticipantUploadPermission {
  /** Controls 1 && 2 — what the organizer is ALLOWED to switch on. */
  adminAllowed: boolean
  /** Controls 1 && 2 && 3 — whether participants may upload now. */
  enabled:      boolean
  /** The first control that blocks, or null. */
  blockedBy:    ParticipantUploadBlock | null
}

export function resolveParticipantUploadPermission(input: {
  global:         { enabled: boolean; status: GlobalSwitchStatus }
  eventEnabled:   boolean
  organizerAllow: boolean
}): ParticipantUploadPermission {
  const blockedBy: ParticipantUploadBlock | null =
    !input.global.enabled ? (input.global.status === 'unreadable' ? 'platform_unreadable' : 'platform_disabled')
    : !input.eventEnabled ? 'event_disabled'
    : !input.organizerAllow ? 'organizer_disabled'
    : null
  const adminAllowed = input.global.enabled && input.eventEnabled
  return { adminAllowed, enabled: adminAllowed && input.organizerAllow, blockedBy }
}

export const PARTICIPANT_UPLOADS_UNAVAILABLE = 'Document uploads are not available for this event right now.'

/** The organizer-facing reason the Allow File Uploads switch is locked. */
export function organizerBlockNotice(block: ParticipantUploadBlock | null): string | null {
  switch (block) {
    case 'platform_disabled':   return 'File uploads are currently disabled by the platform administrator.'
    case 'platform_unreadable': return 'We couldn’t confirm whether file uploads are available, so file upload settings are locked for now. Reload the page to check again.'
    case 'event_disabled':      return 'Participant document uploads have not been enabled for this event by the platform administrator. Contact RegisterDesk support to request access.'
    default:                    return null
  }
}

// ─── Form helpers ─────────────────────────────────────────────────────────────

/** The form with every File Upload field removed — used when participant uploads are off, so a
 *  required document field never blocks a registration it cannot be satisfied in. */
export function sectionsWithoutFileFields(sections: FormSection[]): FormSection[] {
  return sections.map(s => ({ ...s, fields: s.fields.filter(f => f.type !== 'file') }))
}

export function fileFields(sections: FormSection[]): FormField[] {
  return sections.flatMap(s => s.fields).filter(f => f.type === 'file')
}

const REF_RE = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/

/** Parses `{uploadId}.{token}`; null for anything else (a legacy typed value included). */
export function parseDocumentReference(value: string | null | undefined): { uploadId: string; token: string } | null {
  const m = REF_RE.exec((value ?? '').trim())
  return m ? { uploadId: m[1], token: m[2] } : null
}

/** What a registration (and a payment intent) stores per attached document. No storage key. */
export interface RegistrationDocumentRecord {
  uploadId:         string
  fieldId:          string
  fieldLabel:       string
  originalFilename: string
  mimeType:         string
  size:             number
  /** ISO-8601, when the upload was verified. */
  uploadedAt:       string
}

/** Stable fingerprint of the documents a checkout carries (payment-attempt reuse). */
export function documentsFingerprint(docs: ReadonlyArray<{ uploadId: string; fieldId: string }> | null | undefined): string {
  if (!docs || docs.length === 0) return ''
  return [...docs].map(d => `${d.fieldId}:${d.uploadId}`).sort().join('|')
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB'
  if (bytes < MB) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / MB).toFixed(1)} MB`
}
