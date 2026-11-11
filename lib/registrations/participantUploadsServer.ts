// RD-REG-DOCS-01 · participant documents — SERVER ONLY. Rules and shapes: ./participantUploads.
//
// One module decides, for every step, whether a participant may upload a document:
//   /prepare     before any upload URL exists
//   /complete    before an object is accepted as this upload (a URL issued earlier is not enough)
//   submission   inside the transaction that creates the registration (free / free-via-coupon)
//                and at /create-order before any order exists (paid)
// Each reads the three controls FRESH; a read failure blocks.
//
// Storage goes through @/features/platform-storage only (the established private R2 store with
// short-lived signed URLs). The browser PUTs straight to storage with a signed URL bound to the
// declared type; /complete then checks the REAL size and the REAL leading bytes. A client
// reporting success is never enough.
//
// Logs carry ids and error codes only — never a token, a signed URL, a filename or file bytes.

import crypto from 'crypto'
import { FieldValue, type Transaction, type DocumentSnapshot } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import { isContentTakenDown } from '@/lib/admin/moderation'
import {
  storage, buildObjectKey, generateObjectId, sanitizeOriginalFilename,
} from '@/features/platform-storage'
import { readObjectHead } from '@/lib/uploads/readObjectHead'
import { visibleFieldIds } from './validateFormResponses'
import type { ConditionalRule, FormField, FormSection } from '@/components/wizard/registrationFormConfig'
import {
  PARTICIPANT_UPLOADS_DOC, EVENT_ADMIN_CONTROLS_COLLECTION, REGISTRATION_UPLOADS_COLLECTION,
  DOCUMENT_UPLOAD_URL_TTL_SECONDS, DOCUMENT_ATTACH_WINDOW_MS, DOCUMENT_SNIFF_BYTES,
  PARTICIPANT_UPLOADS_UNAVAILABLE,
  checkDeclaredFile, fileFieldConfig, fileFields, parseDocumentReference, resolveEventSwitch,
  resolveGlobalSwitch, resolveParticipantUploadPermission, organizerAllowsUploads, sniffDocument,
  sectionsWithoutFileFields,
  type GlobalSwitchStatus, type ParticipantUploadPermission, type RegistrationDocumentRecord,
} from './participantUploads'

const globalRef  = () => adminDb.doc(PARTICIPANT_UPLOADS_DOC)
const controlRef = (slug: string) => adminDb.collection(EVENT_ADMIN_CONTROLS_COLLECTION).doc(slug)
const uploadRef  = (id: string) => adminDb.collection(REGISTRATION_UPLOADS_COLLECTION).doc(id)

const iso = (v: unknown): string | null =>
  v && typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null
const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex')
function tokenMatches(token: string, storedHash: unknown): boolean {
  if (typeof storedHash !== 'string' || storedHash.length !== 64) return false
  return crypto.timingSafeEqual(Buffer.from(hashToken(token), 'hex'), Buffer.from(storedHash, 'hex'))
}

// ─── Control 1 · the platform switch ──────────────────────────────────────────

export async function readGlobalParticipantUploads(): Promise<{ enabled: boolean; status: GlobalSwitchStatus }> {
  try {
    const snap = await globalRef().get()
    return resolveGlobalSwitch({ ok: true, exists: snap.exists, data: snap.data() })
  } catch (err) {
    console.error('[participant-uploads] platform switch unreadable — refusing', err instanceof Error ? err.name : typeof err)
    return resolveGlobalSwitch({ ok: false })
  }
}

/** Super Admin only (the route authorizes). The audit row is staged in the SAME transaction. */
export async function setGlobalParticipantUploads(enabled: boolean, adminUid: string, reason: string) {
  return adminDb.runTransaction(async txn => {
    const snap = await txn.get(globalRef())
    const before = resolveGlobalSwitch({ ok: true, exists: snap.exists, data: snap.data() })
    txn.set(globalRef(), { enabled, updatedAt: FieldValue.serverTimestamp(), updatedBy: adminUid, reason }, { merge: true })
    stageAdminAudit(txn, {
      adminUid, actorRole: 'super_admin', action: 'platform.participant_uploads_switch_changed',
      entityType: 'platform_settings', entityId: 'participantUploads', reason, changedFields: ['enabled'],
      before: { enabled: before.enabled, status: before.status }, after: { enabled },
    })
    return { enabled, status: (enabled ? 'enabled' : 'disabled') as GlobalSwitchStatus }
  })
}

// ─── Control 2 · the per-event switch ─────────────────────────────────────────

export interface EventParticipantUploadsSwitch {
  enabled:   boolean
  updatedBy: string | null
  updatedAt: string | null
  reason:    string | null
}

export async function readEventParticipantUploads(slug: string): Promise<EventParticipantUploadsSwitch> {
  const snap = await controlRef(slug).get()
  const d = (snap.exists ? snap.data() : {}) as Record<string, unknown>
  return {
    enabled:   resolveEventSwitch(d),
    updatedBy: typeof d.participantUploadsUpdatedBy === 'string' ? d.participantUploadsUpdatedBy : null,
    updatedAt: iso(d.participantUploadsUpdatedAt),
    reason:    typeof d.participantUploadsReason === 'string' ? d.participantUploadsReason : null,
  }
}

/**
 * Super Admin only. Writes ONE field group on `eventAdminControls/{slug}` (merge) — never the
 * event, never the organizer's preference, never another event — plus its audit row, atomically.
 */
export async function setEventParticipantUploads(slug: string, enabled: boolean, adminUid: string, reason: string): Promise<'not_found' | 'unchanged' | 'changed'> {
  const eventRef = adminDb.collection('events').doc(slug)
  return adminDb.runTransaction(async txn => {
    const [eventSnap, ctlSnap] = await Promise.all([txn.get(eventRef), txn.get(controlRef(slug))])
    if (!eventSnap.exists) return 'not_found' as const
    const was = resolveEventSwitch(ctlSnap.data())
    if (was === enabled) return 'unchanged' as const
    txn.set(controlRef(slug), {
      eventSlug: slug, participantUploadsEnabled: enabled, participantUploadsUpdatedBy: adminUid,
      participantUploadsUpdatedAt: FieldValue.serverTimestamp(), participantUploadsReason: reason,
    }, { merge: true })
    stageAdminAudit(txn, {
      adminUid, actorRole: 'super_admin',
      action: enabled ? 'event.participant_uploads_enabled' : 'event.participant_uploads_disabled',
      entityType: 'event', entityId: slug, reason, changedFields: ['participantUploadsEnabled'],
      before: { participantUploadsEnabled: was }, after: { participantUploadsEnabled: enabled },
    })
    return 'changed' as const
  })
}

// ─── Effective permission ─────────────────────────────────────────────────────

/** All three controls, read fresh. `eventData` is the live events/{slug} data the caller holds. */
export async function participantUploadPermission(slug: string, eventData: unknown): Promise<ParticipantUploadPermission> {
  const [global, eventEnabled] = await Promise.all([
    readGlobalParticipantUploads(),
    controlRef(slug).get().then(s => resolveEventSwitch(s.data()), () => false),   // unreadable ⇒ not granted
  ])
  return resolveParticipantUploadPermission({ global, eventEnabled, organizerAllow: organizerAllowsUploads(eventData) })
}

/** The same decision from snapshots already read inside a transaction. */
export function permissionFromSnapshots(globalSnap: DocumentSnapshot, ctlSnap: DocumentSnapshot, eventData: unknown): ParticipantUploadPermission {
  return resolveParticipantUploadPermission({
    global:         resolveGlobalSwitch({ ok: true, exists: globalSnap.exists, data: globalSnap.data() }),
    eventEnabled:   resolveEventSwitch(ctlSnap.data()),
    organizerAllow: organizerAllowsUploads(eventData),
  })
}

// ─── The live event + its field ───────────────────────────────────────────────

const NOT_LIVE = new Set(['cancelled', 'pending_review', 'changes_requested', 'draft', 'unpublished', 'registration_closed', 'completed', 'archived'])

type Fail = { ok: false; status: number; error: string; code: string }
const fail = (status: number, code: string, error: string): Fail => ({ ok: false, status, code, error })

async function liveEvent(slug: string): Promise<{ ok: true; data: Record<string, unknown> } | Fail> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(slug)) return fail(400, 'INVALID_EVENT', 'Invalid event.')
  const snap = await adminDb.collection('events').doc(slug).get()
  if (!snap.exists) return fail(404, 'EVENT_NOT_FOUND', 'Event not found.')
  const data = snap.data() as Record<string, unknown>
  if (isContentTakenDown(data.moderationStatus as never) || NOT_LIVE.has(String(data.lifecycleStatus ?? ''))) {
    return fail(409, 'EVENT_NOT_OPEN', 'This event is not accepting registrations right now.')
  }
  return { ok: true, data }
}

function formSections(eventData: Record<string, unknown>): FormSection[] {
  const form = eventData.registrationForm as { sections?: FormSection[] } | null | undefined
  return Array.isArray(form?.sections) ? form.sections : []
}

function findFileField(eventData: Record<string, unknown>, fieldId: string): FormField | null {
  return fileFields(formSections(eventData)).find(f => f.id === fieldId) ?? null
}

// ─── /prepare ─────────────────────────────────────────────────────────────────

export type PrepareResult =
  | { ok: true; uploadId: string; uploadToken: string; uploadUrl: string; mimeType: string; expiresIn: number }
  | Fail

export async function prepareDocumentUpload(input: {
  slug: string; fieldId: string; fileName: string; mimeType: string; size: number; uid: string | null
}): Promise<PrepareResult> {
  const ev = await liveEvent(input.slug)
  if (!ev.ok) return ev
  const perm = await participantUploadPermission(input.slug, ev.data)
  if (!perm.enabled) return fail(perm.blockedBy === 'platform_unreadable' ? 503 : 423, 'UPLOADS_UNAVAILABLE', PARTICIPANT_UPLOADS_UNAVAILABLE)

  const field = findFileField(ev.data, input.fieldId)
  if (!field) return fail(400, 'FIELD_NOT_FOUND', 'This form has no such document field.')

  const check = checkDeclaredFile(fileFieldConfig(field), { name: input.fileName, type: input.mimeType, size: input.size })
  if (!check.ok) return fail(input.size > fileFieldConfig(field).maxBytes ? 413 : 415, 'FILE_REJECTED', check.error)
  if (!storage.isConfigured()) return fail(503, 'STORAGE_UNAVAILABLE', 'Document uploads are not available right now.')

  const uploadId = crypto.randomUUID()
  const uploadToken = crypto.randomBytes(32).toString('base64url')
  // The key is built by the server from a generated id — never from the participant's filename.
  const storageKey = buildObjectKey({ type: 'event-registration-document', eventSlug: input.slug, objectId: generateObjectId(check.mime) })
  const now = Date.now()
  await uploadRef(uploadId).create({
    uploadId, eventSlug: input.slug, organizerUid: typeof ev.data.uid === 'string' ? ev.data.uid : null,
    fieldId: field.id, fieldLabel: String(field.label ?? '').slice(0, 120),
    storageKey, mimeType: check.mime, declaredSize: Math.floor(input.size),
    originalFilename: sanitizeOriginalFilename(input.fileName) ?? `document.${check.kind}`,
    tokenHash: hashToken(uploadToken), uid: input.uid ?? null,
    status: 'pending', createdAt: FieldValue.serverTimestamp(), createdAtMs: now,
  })
  const uploadUrl = await storage.generateSignedUrl({ path: storageKey, operation: 'write', mimeType: check.mime, expiresIn: DOCUMENT_UPLOAD_URL_TTL_SECONDS })
  return { ok: true, uploadId, uploadToken, uploadUrl, mimeType: check.mime, expiresIn: DOCUMENT_UPLOAD_URL_TTL_SECONDS }
}

// ─── /complete ────────────────────────────────────────────────────────────────

export type CompleteResult =
  | { ok: true; uploadId: string; reference: string; fileName: string; size: number; mimeType: string }
  | Fail

export async function completeDocumentUpload(input: { slug: string; uploadId: string; uploadToken: string }): Promise<CompleteResult> {
  if (!/^[0-9a-f-]{36}$/.test(input.uploadId) || !/^[A-Za-z0-9_-]{43}$/.test(input.uploadToken)) return fail(400, 'INVALID_UPLOAD', 'Invalid upload.')
  const snap = await uploadRef(input.uploadId).get()
  const up = snap.data() as Record<string, unknown> | undefined
  // One answer for "no such upload", "another event's upload" and "wrong token": nothing to probe.
  if (!up || up.eventSlug !== input.slug || !tokenMatches(input.uploadToken, up.tokenHash)) return fail(404, 'UPLOAD_NOT_FOUND', 'Upload not found. Please choose the file again.')
  const done = (): CompleteResult => ({
    ok: true, uploadId: input.uploadId, reference: `${input.uploadId}.${input.uploadToken}`,
    fileName: String(up.originalFilename), size: Number(up.size ?? up.declaredSize), mimeType: String(up.mimeType),
  })
  if (up.status === 'ready') return done()                                    // idempotent retry
  if (up.status !== 'pending') return fail(409, 'UPLOAD_CLOSED', 'This upload can no longer be used. Please choose the file again.')

  // Re-checked HERE: an upload URL issued before a Super Admin or the organizer switched uploads
  // off never turns into an accepted document.
  const ev = await liveEvent(input.slug)
  if (!ev.ok) return ev
  const perm = await participantUploadPermission(input.slug, ev.data)
  if (!perm.enabled) return fail(perm.blockedBy === 'platform_unreadable' ? 503 : 423, 'UPLOADS_UNAVAILABLE', PARTICIPANT_UPLOADS_UNAVAILABLE)
  const field = findFileField(ev.data, String(up.fieldId))
  if (!field) return fail(409, 'FIELD_NOT_FOUND', 'This document field is no longer on the form.')

  let meta: { size: number }
  try { meta = await storage.getMetadata(String(up.storageKey)) }
  catch { return fail(409, 'NOT_RECEIVED', 'The file has not finished uploading. Please try again.') }

  const reject = async (code: string, error: string): Promise<Fail> => {
    await uploadRef(input.uploadId).update({ status: 'rejected', rejectedReason: code, updatedAt: FieldValue.serverTimestamp() })
    return fail(422, code, error)
  }
  const cfg = fileFieldConfig(field)
  if (meta.size !== Number(up.declaredSize)) return reject('SIZE_MISMATCH', 'The uploaded file does not match the file you selected. Please choose it again.')
  if (meta.size > cfg.maxBytes) return reject('TOO_LARGE', `This file is larger than ${cfg.maxSizeMb} MB.`)
  const head = await readObjectHead(String(up.storageKey), DOCUMENT_SNIFF_BYTES)
  if (!head) return fail(503, 'NOT_VERIFIED', 'We couldn’t check this file. Please try again.')
  if (sniffDocument(head) !== up.mimeType) return reject('CONTENT_MISMATCH', 'The file’s content does not match its type. Please upload a genuine PDF or image.')

  await uploadRef(input.uploadId).update({ status: 'ready', size: meta.size, verifiedAt: FieldValue.serverTimestamp(), verifiedAtMs: Date.now() })
  up.size = meta.size
  return done()
}

// ─── Submission ───────────────────────────────────────────────────────────────

export class DocumentAttachError extends Error {
  constructor(public readonly code: 'UPLOADS_UNAVAILABLE' | 'DOCUMENT_ALREADY_USED' | 'DOCUMENT_INVALID') { super(code) }
}

export type SubmittedDocuments =
  | {
      ok: true
      /** Responses to STORE: each attached File Upload value replaced by the file's name. */
      responses:  Record<string, string>
      /** Responses to VALIDATE (required checks): references kept, so a supplied file counts. */
      validationResponses: Record<string, string>
      /** The form to validate against: without File Upload fields when uploads are off. */
      sections:   FormSection[]
      documents:  RegistrationDocumentRecord[]
    }
  | Fail

/**
 * Checks every document a submission carries, before anything is written. Effective permission
 * off ⇒ File Upload fields are left out of the form entirely (never required, any value dropped),
 * so the rest of the registration keeps working. On ⇒ each VISIBLE file field's value must be a
 * reference to a verified upload for THIS event and field, presented with its token (and, when
 * prepared signed in, by the same account), not yet attached and still inside the attach window.
 */
export async function resolveSubmittedDocuments(input: {
  slug: string; eventData: Record<string, unknown>; sections: FormSection[]
  conditionalRules: ConditionalRule[] | undefined; passId: string
  responses: Record<string, string>; uid?: string | null
}): Promise<SubmittedDocuments> {
  const files = fileFields(input.sections)
  if (files.length === 0) return { ok: true, responses: input.responses, validationResponses: input.responses, sections: input.sections, documents: [] }

  const perm = await participantUploadPermission(input.slug, input.eventData)
  if (!perm.enabled) {
    const stripped = { ...input.responses }
    for (const f of files) delete stripped[f.id]
    return { ok: true, responses: stripped, validationResponses: stripped, sections: sectionsWithoutFileFields(input.sections), documents: [] }
  }

  const visible = visibleFieldIds(input.sections, input.conditionalRules, input.passId, input.responses)
  const store = { ...input.responses }
  const wanted: { field: FormField; uploadId: string; token: string }[] = []
  for (const f of files) {
    const raw = input.responses[f.id]
    if (!visible.has(f.id) || !raw?.trim()) { delete store[f.id]; continue }
    const ref = parseDocumentReference(raw)
    if (!ref) return fail(400, 'DOCUMENT_INVALID', `Please upload ${f.label || 'the document'} again.`)
    wanted.push({ field: f, ...ref })
  }
  if (new Set(wanted.map(w => w.uploadId)).size !== wanted.length) return fail(400, 'DOCUMENT_INVALID', 'Each document field needs its own file.')

  const snaps = wanted.length ? await adminDb.getAll(...wanted.map(w => uploadRef(w.uploadId))) : []
  const documents: RegistrationDocumentRecord[] = []
  const now = Date.now()
  for (let i = 0; i < wanted.length; i++) {
    const { field, uploadId, token } = wanted[i]
    const up = snaps[i].data() as Record<string, unknown> | undefined
    const again = fail(400, 'DOCUMENT_INVALID', `Please upload ${field.label || 'the document'} again.`)
    if (!up || up.eventSlug !== input.slug || up.fieldId !== field.id || !tokenMatches(token, up.tokenHash)) return again
    if (up.uid && up.uid !== (input.uid ?? null)) return again
    if (up.status === 'attached') return fail(409, 'DOCUMENT_ALREADY_USED', `${field.label || 'This document'} was already used for another registration. Please upload it again.`)
    if (up.status !== 'ready') return again
    if (typeof up.verifiedAtMs !== 'number' || now - up.verifiedAtMs > DOCUMENT_ATTACH_WINDOW_MS) return again
    documents.push({
      uploadId, fieldId: field.id, fieldLabel: String(field.label ?? ''),
      originalFilename: String(up.originalFilename), mimeType: String(up.mimeType), size: Number(up.size),
      uploadedAt: new Date(up.verifiedAtMs).toISOString(),
    })
    store[field.id] = String(up.originalFilename)
  }
  return { ok: true, responses: store, validationResponses: input.responses, sections: input.sections, documents }
}

// ─── Attaching, inside the transaction that creates the registration ──────────

export interface AttachReads { uploads: DocumentSnapshot[]; global: DocumentSnapshot; control: DocumentSnapshot }

/** READ phase (call alongside the transaction's other reads). */
export async function readForAttach(txn: Transaction, slug: string, documents: ReadonlyArray<{ uploadId: string }>): Promise<AttachReads> {
  const snaps = await txn.getAll(globalRef(), controlRef(slug), ...documents.map(d => uploadRef(d.uploadId)))
  return { global: snaps[0], control: snaps[1], uploads: snaps.slice(2) }
}

function attachable(snap: DocumentSnapshot, slug: string, doc: RegistrationDocumentRecord): boolean {
  const up = snap.data() as Record<string, unknown> | undefined
  return !!up && up.status === 'ready' && up.eventSlug === slug && up.fieldId === doc.fieldId && !up.registrationId
}

/**
 * Free registrations: permission and every document re-checked against the transaction's own
 * reads, so a switch turned off (or a document used by a concurrent submission) after the route's
 * checks refuses the whole registration. Throws DocumentAttachError; writes nothing itself.
 */
export function assertAttachable(reads: AttachReads, slug: string, eventData: unknown, documents: RegistrationDocumentRecord[]): void {
  if (!permissionFromSnapshots(reads.global, reads.control, eventData).enabled) throw new DocumentAttachError('UPLOADS_UNAVAILABLE')
  documents.forEach((d, i) => {
    const up = reads.uploads[i]?.data() as Record<string, unknown> | undefined
    if (up?.status === 'attached') throw new DocumentAttachError('DOCUMENT_ALREADY_USED')
    if (!reads.uploads[i] || !attachable(reads.uploads[i], slug, d)) throw new DocumentAttachError('DOCUMENT_INVALID')
  })
}

/**
 * Paid settlement: the money is already captured, so a document is never a reason to refuse. The
 * submission was checked (permission included) at /create-order; here each document attaches only
 * if it is still unattached and still this event's, so a retry or a second order can never attach
 * the same file twice. Returns the documents to record on the registration.
 */
export function attachableForSettlement(reads: AttachReads, slug: string, documents: RegistrationDocumentRecord[]): RegistrationDocumentRecord[] {
  return documents.filter((d, i) => reads.uploads[i] && attachable(reads.uploads[i], slug, d))
}

/** WRITE phase: marks each upload attached to this registration. */
export function stageAttach(txn: Transaction, registrationId: string, documents: RegistrationDocumentRecord[]): void {
  for (const d of documents) {
    txn.update(uploadRef(d.uploadId), { status: 'attached', registrationId, attachedAt: FieldValue.serverTimestamp() })
  }
}

// ─── Organizer access ─────────────────────────────────────────────────────────

export async function readUploadForRegistration(uploadId: string, registrationId: string, slug: string): Promise<{ storageKey: string; originalFilename: string; mimeType: string } | null> {
  if (!/^[0-9a-f-]{36}$/.test(uploadId)) return null
  const up = (await uploadRef(uploadId).get()).data() as Record<string, unknown> | undefined
  if (!up || up.registrationId !== registrationId || up.eventSlug !== slug || up.status !== 'attached') return null
  return { storageKey: String(up.storageKey), originalFilename: String(up.originalFilename), mimeType: String(up.mimeType) }
}
