// Certificate Firestore operations — server-only.
// All reads and writes go through adminDb (Firebase Admin SDK).

import { FieldValue, FieldPath }  from 'firebase-admin/firestore'
import { adminDb }     from '@/lib/firebase/admin'
import { deleteServerFile } from '@/lib/firebase/storage/admin'
import { validateStorageUrl } from './urlGuard'
import { storage } from '@/features/platform-storage'
import { captureError } from '@/lib/monitoring/sentry'
import { COLLECTIONS, REVOCATION_REASON_LABELS, BULK_PAGE_SIZE } from './constants'
import { Timestamp } from 'firebase-admin/firestore'
import { certificateExclusion } from './eligibility'
import { MAX_DELIVERY_ATTEMPTS } from './delivery'
import { rootCertificateId, stageHistory } from './history'
import { designAllowance, designAllowanceRefusal } from './designAllowance'
import { generateTemplateId, generateCertificateId, certificateClaimId, generateJobId } from './id'
import { txnReadUsage, txnTrimUnits } from '@/lib/licensing/serviceAllowanceLedger'
import { listTemplateVersions, templateVersionRef, txnCaptureVersion } from './templateVersions'
import {
  defaultCertificateSettings,
  mergeCertificateSettings,
  settingsToInput,
  certificateStands,
  CERTIFICATE_SCHEMA_VERSION,
} from './types'
import * as jobKernel from '@/lib/jobs/kernel'
import type { ChunkCommit, LeaseReason, ChunkResult } from '@/lib/jobs/kernel'
// Re-export the generic job types so existing importers of './firestore' keep working.
export type { ChunkCommit, LeaseReason } from '@/lib/jobs/kernel'
import type {
  CertificateTemplate,
  CertificateRecord,
  CertificateTemplateInput,
  CertificateSettings,
  CertificateSettingsInput,
  CertificateSettingsPatch,
  CertificateTemplateDoc,
  CertificateDimensions,
  TemplateType,
  Certificate,
  CertificateInput,
  CertificateType,
  CertificateJob,
  CertificateJobInput,
  EmailHistoryEntry,
  CertificateEmailStatus,
  CertificateDeliveryScope,
  RevocationReason,
  RevocationHistoryEntry,
  ReplacementKind,
  CertificateLayout,
} from './types'

// ─── Service errors ─────────────────────────────────────────────────────────
// Thrown by the service layer; routes map `.code` to an HTTP status.

export type CertificateErrorCode = 'not_found' | 'forbidden' | 'conflict'

export class CertificateServiceError extends Error {
  constructor(public code: CertificateErrorCode, message: string) {
    super(message)
    this.name = 'CertificateServiceError'
  }
}

/** A design replacement the certificate's allowance does not cover (lib/certificates/designAllowance.ts). Nothing changed. */
export class DesignAllowanceError extends CertificateServiceError {
  constructor(message: string) {
    super('conflict', message)
    this.name = 'DesignAllowanceError'
  }
}

/** Thrown when a registration is not eligible to receive a certificate. */
export class CertificateIneligibleError extends Error {
  constructor(public readonly reason: string) {
    super(`Registration is not eligible for a certificate: ${reason}`)
    this.name = 'CertificateIneligibleError'
  }
}

/**
 * Server-side eligibility gate (P7.1). Loads the registration authoritatively and
 * throws CertificateIneligibleError when it must NOT receive a certificate. The rule
 * is certificateExclusion (eligibility.ts). Called at every generation chokepoint so
 * no path can bypass it.
 */
export async function assertRegistrationEligibleForCertificate(registrationId: string): Promise<void> {
  const snap = await adminDb.collection('registrations').doc(registrationId).get()
  if (!snap.exists) throw new CertificateIneligibleError('not_found')
  const excluded = certificateExclusion(snap.data())
  if (excluded) throw new CertificateIneligibleError(excluded)
}

// ─── Template ─────────────────────────────────────────────────────────────────

/** Load the certificate template for an event. Returns null if not configured. */
export async function getTemplate(eventId: string): Promise<CertificateTemplate | null> {
  const snap = await adminDb.collection('certificateTemplates').doc(eventId).get()
  return snap.exists ? (snap.data() as CertificateTemplate) : null
}

/**
 * Create-or-update the certificate template for an event.
 * Only the organizer (createdBy) may save — ownership is enforced by the
 * API route, not here.
 */
export async function saveTemplate(
  eventId: string,
  input:   CertificateTemplateInput,
  uid:     string,
): Promise<void> {
  const ref    = adminDb.collection('certificateTemplates').doc(eventId)
  const exists = (await ref.get()).exists

  if (exists) {
    await ref.update({ ...input, updatedAt: FieldValue.serverTimestamp() })
  } else {
    await ref.set({
      ...input,
      eventId,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      createdBy: uid,
    })
  }
}

// ─── Settings (Phase 3) ───────────────────────────────────────────────────────
// certificateSettings/{eventId} — operational config, separate from the template.
// Ownership is enforced by the API route, not here.

/** Load certificate settings for an event. Returns null if never configured. */
export async function getSettings(eventId: string): Promise<CertificateSettings | null> {
  const snap = await adminDb.collection(COLLECTIONS.SETTINGS).doc(eventId).get()
  return snap.exists ? (snap.data() as CertificateSettings) : null
}

/** Create-or-replace the full settings document. Returns the stored value. */
export async function saveSettings(
  eventId: string,
  settings: CertificateSettingsInput,
  uid:     string,
): Promise<CertificateSettings> {
  const input  = { ...settings, enabledSetByOrganizer: true }   // a full save includes the Enable switch
  const ref    = adminDb.collection(COLLECTIONS.SETTINGS).doc(eventId)
  const exists = (await ref.get()).exists

  if (exists) {
    await ref.update({ ...input, updatedAt: FieldValue.serverTimestamp(), updatedBy: uid })
  } else {
    await ref.set({
      ...input,
      eventId,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: uid,
    })
  }
  return (await ref.get()).data() as CertificateSettings
}

/**
 * Apply a partial update atomically: read current settings (or defaults),
 * deep-merge the patch, and write. Creates the doc if it doesn't exist.
 * Returns the stored value.
 */
export async function patchSettings(
  eventId: string,
  patch:   CertificateSettingsPatch,
  uid:     string,
): Promise<CertificateSettings> {
  const ref = adminDb.collection(COLLECTIONS.SETTINGS).doc(eventId)

  await adminDb.runTransaction(async tx => {
    const snap   = await tx.get(ref)
    const base   = snap.exists
      ? settingsToInput(snap.data() as CertificateSettings)
      : defaultCertificateSettings()
    const merged = mergeCertificateSettings(base, patch)

    if (snap.exists) {
      tx.update(ref, { ...merged, updatedAt: FieldValue.serverTimestamp(), updatedBy: uid })
    } else {
      tx.set(ref, {
        ...merged,
        eventId,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: uid,
      })
    }
  })

  return (await ref.get()).data() as CertificateSettings
}

/**
 * Makes `wanted` the event's active template (null ⇒ none). The template's own `isActive` is what generation reads; the
 * Settings panel used to write only `settings.activeTemplateId`, so its choice had no effect. Both are changed together
 * by activateTemplate / deactivateTemplate. Throws CertificateServiceError for a template that is not this event's.
 */
export async function setActiveTemplate(eventId: string, uid: string, wanted: string | null): Promise<void> {
  const current = (await getActiveTemplate(eventId, uid))?.templateId ?? null
  if (wanted === current) return
  if (wanted) await activateTemplate(eventId, wanted, uid)
  else if (current) await deactivateTemplate(eventId, current, uid)
}

// ─── Templates (Phase 4) ──────────────────────────────────────────────────────
// File-based templates (PDF/PNG/JPG) live in the certificateTemplates collection
// keyed by a random templateId. They always carry `templateType` + `organizerUid`,
// which the legacy eventId-keyed design doc does not — so the two never collide
// and queries scoped by organizerUid only ever return file-based templates.

const templatesCol = () => adminDb.collection(COLLECTIONS.TEMPLATES)

/** Fields the service needs to persist a new template (metadata is server-derived). */
export interface CreateTemplateData {
  eventId:      string
  name:         string
  templateType: TemplateType
  fileUrl?:     string | null
  fileKey?:     string | null
  fileName:     string
  fileSize:     number
  dimensions:   CertificateDimensions | null
  pageCount:    number | null
}

/**
 * The SOURCE field to persist on a template document — exactly one, or none.
 *
 * RD-CERT-TPL-R2. A template's bytes live in exactly one store: `fileKey` (R2, canonical) or
 * the legacy `fileUrl` (Firebase). Callers now pass whichever they have and leave the other
 * absent, so spelling both out in a document literal writes `undefined` — which Firestore
 * REJECTS outright ("Cannot use 'undefined' as a Firestore value"), failing the whole write.
 *
 * The absent field is OMITTED rather than written as null. `templateSourceIdentity` and
 * `loadTemplateBytes` both branch on truthiness, so null would read the same — but a stored
 * `fileUrl: null` next to a real `fileKey` claims the template once had a Firebase render it
 * never had, and `deleteTemplate` reports `fileUrl` back to the client for cleanup. Absent is
 * the only shape that is honest about which store owns the file.
 *
 * ONE function so a fourth document-construction site cannot reintroduce the same crash.
 */
function templateSourceField(
  src: { fileKey?: string | null; fileUrl?: string | null },
): { fileKey: string } | { fileUrl: string } | Record<string, never> {
  if (src.fileKey) return { fileKey: src.fileKey }   // precedence, matching the renderer
  if (src.fileUrl) return { fileUrl: src.fileUrl }
  return {}
}

/** Loads a file-based template by id. Returns null if missing or not a file template. */
export async function getTemplateById(templateId: string): Promise<CertificateTemplateDoc | null> {
  const snap = await templatesCol().doc(templateId).get()
  if (!snap.exists) return null
  const data = snap.data() as Record<string, unknown>
  // Discriminator guard: the legacy design doc has neither field.
  if (typeof data.templateType !== 'string' || typeof data.organizerUid !== 'string') return null
  return data as unknown as CertificateTemplateDoc
}

/** Loads a template and asserts it belongs to the given event + organizer. */
async function requireOwnedTemplate(
  eventId: string,
  templateId: string,
  uid: string,
): Promise<CertificateTemplateDoc> {
  const tpl = await getTemplateById(templateId)
  if (!tpl) throw new CertificateServiceError('not_found', 'Template not found')
  if (tpl.eventId !== eventId || tpl.organizerUid !== uid) {
    throw new CertificateServiceError('forbidden', 'Template does not belong to this event')
  }
  return tpl
}

/** All file-based templates for an event owned by the organizer. */
export async function listTemplates(
  eventId: string,
  organizerUid: string,
): Promise<CertificateTemplateDoc[]> {
  const snap = await templatesCol()
    .where('eventId',      '==', eventId)
    .where('organizerUid', '==', organizerUid)
    .get()
  return snap.docs.map(d => d.data() as CertificateTemplateDoc)
}

/** The single active file-based template for an event, or null. */
export async function getActiveTemplate(
  eventId: string,
  organizerUid: string,
): Promise<CertificateTemplateDoc | null> {
  const snap = await templatesCol()
    .where('eventId',      '==', eventId)
    .where('organizerUid', '==', organizerUid)
    .where('isActive',     '==', true)
    .limit(1)
    .get()
  return snap.empty ? null : (snap.docs[0].data() as CertificateTemplateDoc)
}

/** Creates a new (inactive) template. Activation is an explicit, separate step. */
export async function createTemplate(
  data: CreateTemplateData,
  uid:  string,
): Promise<CertificateTemplateDoc> {
  const templateId = generateTemplateId()
  const ref = templatesCol().doc(templateId)
  await ref.set({
    templateId,
    eventId:       data.eventId,
    organizerUid:  uid,
    name:          data.name,
    templateType:  data.templateType,
    ...templateSourceField(data),
    fileName:      data.fileName,
    fileSize:      data.fileSize,
    dimensions:    data.dimensions,
    pageCount:     data.pageCount,
    isActive:      false,
    schemaVersion: CERTIFICATE_SCHEMA_VERSION,
    createdAt:     FieldValue.serverTimestamp(),
    updatedAt:     FieldValue.serverTimestamp(),
    createdBy:     uid,
  })
  return (await ref.get()).data() as CertificateTemplateDoc
}

/**
 * Duplicates a certificate template as a new INACTIVE program (GA-6 S4). Reuses the
 * source's stored base file (same owner → same organizer-scoped URL, no re-upload) and
 * copies the design/program metadata. No rendering change.
 */
export async function duplicateCertificateTemplate(
  eventId: string,
  templateId: string,
  uid: string,
): Promise<CertificateTemplateDoc | null> {
  const src = await getTemplateById(templateId)
  if (!src || src.eventId !== eventId || src.organizerUid !== uid) return null

  const newId = generateTemplateId()
  const ref = templatesCol().doc(newId)
  const doc: Record<string, unknown> = {
    templateId:   newId,
    eventId,
    organizerUid: uid,
    name:         `${src.name} (Copy)`,
    templateType: src.templateType,
    // RD-CERT-TPL-R2 — the copy points at the SAME stored object; it is not a re-upload.
    // Same one-source rule as createTemplate. deleteTemplate knows about this sharing and
    // will not delete an object another template still references.
    ...templateSourceField(src),
    fileName:     src.fileName,
    fileSize:     src.fileSize,
    dimensions:   src.dimensions ?? null,
    pageCount:    src.pageCount ?? null,
    isActive:     false,
    schemaVersion: CERTIFICATE_SCHEMA_VERSION,
    createdAt:    FieldValue.serverTimestamp(),
    updatedAt:    FieldValue.serverTimestamp(),
    createdBy:    uid,
  }
  if (src.layout)             doc.layout = src.layout
  if (src.certificateType)    doc.certificateType = src.certificateType
  if (src.programDescription) doc.programDescription = src.programDescription
  await ref.set(doc)
  return (await ref.get()).data() as CertificateTemplateDoc
}

/**
 * Imports an admin global template into an event as a new INACTIVE template (GA-6 S5).
 * Reuses the global's stored file URL (no re-upload — the renderer trusts the global
 * prefix) and copies its layout + metadata. Returns the new certificate template.
 */
export async function importGlobalTemplateIntoEvent(
  eventId: string,
  uid: string,
  global: {
    name: string; templateType: TemplateType; fileUrl: string; fileName: string; fileSize: number
    dimensions: CertificateDimensions | null; pageCount: number | null
    layout?: CertificateLayout; certificateType?: CertificateType; description?: string
    category?: string; tags?: string[]; thumbnailUrl?: string
  },
): Promise<CertificateTemplateDoc> {
  const newId = generateTemplateId()
  const ref = templatesCol().doc(newId)
  const doc: Record<string, unknown> = {
    templateId: newId, eventId, organizerUid: uid,
    name: global.name, templateType: global.templateType, fileUrl: global.fileUrl,
    fileName: global.fileName, fileSize: global.fileSize,
    dimensions: global.dimensions ?? null, pageCount: global.pageCount ?? null,
    isActive: false, status: 'draft', schemaVersion: CERTIFICATE_SCHEMA_VERSION,
    createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(), createdBy: uid,
  }
  if (global.layout)          doc.layout = global.layout
  if (global.certificateType) doc.certificateType = global.certificateType
  if (global.description)      doc.programDescription = global.description
  if (global.category)         doc.category = global.category
  if (global.tags?.length)     doc.tags = global.tags
  if (global.thumbnailUrl)     doc.thumbnailUrl = global.thumbnailUrl
  await ref.set(doc)
  return (await ref.get()).data() as CertificateTemplateDoc
}

/**
 * Records that a certificate was generated from a template (GA-6 S5 analytics).
 * Increments usageCount + stamps lastUsedAt. Best-effort, never throws — a metrics
 * write must never fail generation. No new analytics engine: it's one field bump.
 */
/**
 * Records template usage. `count` lets a caller fold a whole batch into ONE write.
 *
 * RD-CERT-SCALE P2-4 — `usageCount` lives on a SINGLE document per template, and Firestore
 * sustains only about one write per second to one document. Bulk generation used to call
 * this once per certificate at concurrency 6, so a 10k run meant 10,000 contended writes on
 * one hot doc. The bulk path now records once per completed job; the meaning of `usageCount`
 * is unchanged — total certificates generated from this template.
 */
export async function recordTemplateUsage(templateId: string, count = 1): Promise<void> {
  if (count <= 0) return
  try {
    await templatesCol().doc(templateId).update({
      usageCount: FieldValue.increment(count),
      lastUsedAt: FieldValue.serverTimestamp(),
    })
  } catch { /* template may be legacy/missing — usage tracking is best-effort */ }
}

/** Sets governance metadata (status / favorite / category / tags / visibility). */
export async function patchTemplateMeta(
  eventId: string,
  templateId: string,
  uid: string,
  patch: Partial<Pick<CertificateTemplateDoc, 'status' | 'favorite' | 'category' | 'tags' | 'visibility' | 'programDescription' | 'certificateType'>>,
): Promise<CertificateTemplateDoc> {
  await requireOwnedTemplate(eventId, templateId, uid)
  const ref = templatesCol().doc(templateId)
  await ref.update({ ...patch, updatedAt: FieldValue.serverTimestamp() })
  return (await ref.get()).data() as CertificateTemplateDoc
}

/** Renames a template. */
export async function renameTemplate(
  eventId: string,
  templateId: string,
  uid: string,
  name: string,
): Promise<CertificateTemplateDoc> {
  await requireOwnedTemplate(eventId, templateId, uid)
  const ref = templatesCol().doc(templateId)
  await ref.update({ name, updatedAt: FieldValue.serverTimestamp() })
  return (await ref.get()).data() as CertificateTemplateDoc
}

/**
 * Saves the builder layout onto a template (Phase 10). Verifies ownership +
 * event. Stamps layoutUpdatedAt. Does not affect already-issued certificates: a design
 * they were issued from is captured as a version first (templateVersions.ts).
 */
export async function saveTemplateLayout(
  eventId: string,
  templateId: string,
  uid: string,
  layout: CertificateLayout,
): Promise<CertificateTemplateDoc> {
  await requireOwnedTemplate(eventId, templateId, uid)
  const ref = templatesCol().doc(templateId)
  const existing = await adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) throw new CertificateServiceError('not_found', 'Template not found')
    const before = snap.data() as CertificateTemplateDoc
    // Certificates issued before versioning point at the template only. Keep the design they were made with.
    const mustKeep = !before.baselineVersionId && !!before.layout?.elements?.length
      && !(await tx.get(certificatesCol().where('templateId', '==', templateId).limit(1))).empty
    const patch = mustKeep ? (await txnCaptureVersion(tx, before)).patch : null
    tx.update(ref, {
      ...patch,
      layout,
      layoutUpdatedAt: FieldValue.serverTimestamp(),
      updatedAt:       FieldValue.serverTimestamp(),
    })
    return before
  })

  // Reclaim image assets dropped from the layout by this save, unless this
  // template's new layout, any other template or any captured version still references
  // them. Never touches the template file. Best-effort — a Storage failure can't fail the save.
  const removed = layoutAssetPaths(existing.layout)
  for (const p of layoutAssetPaths(layout)) removed.delete(p)
  if (removed.size > 0) {
    const others = (await listTemplates(eventId, uid)).filter(t => t.templateId !== templateId)
    const versions = await listTemplateVersions(eventId, uid)
    await deleteUnreferencedPaths(removed, [...others, { fileUrl: existing.fileUrl, layout }, ...versions])
  }

  return (await ref.get()).data() as CertificateTemplateDoc
}

/**
 * Activates a template, enforcing the single-active-per-event rule atomically:
 * deactivates any other active template for the event, activates this one, and
 * syncs certificateSettings.activeTemplateId (creating settings from defaults if
 * they don't exist yet). Ownership/event/existence are verified inside the txn.
 */
export async function activateTemplate(
  eventId: string,
  templateId: string,
  uid: string,
): Promise<CertificateTemplateDoc> {
  const tplRef      = templatesCol().doc(templateId)
  const settingsRef = adminDb.collection(COLLECTIONS.SETTINGS).doc(eventId)

  await adminDb.runTransaction(async tx => {
    // ── reads first ──
    const tplSnap = await tx.get(tplRef)
    if (!tplSnap.exists) throw new CertificateServiceError('not_found', 'Template not found')
    const tpl = tplSnap.data() as Record<string, unknown>
    if (typeof tpl.templateType !== 'string') {
      throw new CertificateServiceError('not_found', 'Template not found')
    }
    if (tpl.eventId !== eventId || tpl.organizerUid !== uid) {
      throw new CertificateServiceError('forbidden', 'Template does not belong to this event')
    }

    const activeSnap = await tx.get(
      templatesCol()
        .where('eventId',      '==', eventId)
        .where('organizerUid', '==', uid)
        .where('isActive',     '==', true),
    )
    const settingsSnap = await tx.get(settingsRef)

    // ── writes ──
    activeSnap.docs.forEach(d => {
      if (d.id !== templateId) tx.update(d.ref, { isActive: false, updatedAt: FieldValue.serverTimestamp() })
    })
    tx.update(tplRef, { isActive: true, updatedAt: FieldValue.serverTimestamp() })

    if (settingsSnap.exists) {
      tx.update(settingsRef, {
        activeTemplateId: templateId,
        updatedAt:        FieldValue.serverTimestamp(),
        updatedBy:        uid,
      })
    } else {
      tx.set(settingsRef, {
        ...defaultCertificateSettings(),
        activeTemplateId: templateId,
        eventId,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: uid,
      })
    }
  })

  return (await tplRef.get()).data() as CertificateTemplateDoc
}

/**
 * Deactivates a template and clears certificateSettings.activeTemplateId if it
 * pointed at this template.
 */
export async function deactivateTemplate(
  eventId: string,
  templateId: string,
  uid: string,
): Promise<CertificateTemplateDoc> {
  const tplRef      = templatesCol().doc(templateId)
  const settingsRef = adminDb.collection(COLLECTIONS.SETTINGS).doc(eventId)

  await adminDb.runTransaction(async tx => {
    const tplSnap = await tx.get(tplRef)
    if (!tplSnap.exists) throw new CertificateServiceError('not_found', 'Template not found')
    const tpl = tplSnap.data() as Record<string, unknown>
    if (typeof tpl.templateType !== 'string') {
      throw new CertificateServiceError('not_found', 'Template not found')
    }
    if (tpl.eventId !== eventId || tpl.organizerUid !== uid) {
      throw new CertificateServiceError('forbidden', 'Template does not belong to this event')
    }
    const settingsSnap = await tx.get(settingsRef)

    tx.update(tplRef, { isActive: false, updatedAt: FieldValue.serverTimestamp() })

    if (settingsSnap.exists && (settingsSnap.data() as CertificateSettings).activeTemplateId === templateId) {
      tx.update(settingsRef, {
        activeTemplateId: null,
        updatedAt:        FieldValue.serverTimestamp(),
        updatedBy:        uid,
      })
    }
  })

  return (await tplRef.get()).data() as CertificateTemplateDoc
}

// ─── Storage cleanup helpers (Phase P1-3) ─────────────────────────────────────
// Builder image assets live under the event's template prefix; the template file
// lives at fileUrl. Both are owned by the template doc, so deleting/editing a
// template must reclaim the Storage objects it no longer references.

/** Storage object paths of a layout's image assets (excludes the template file). */
function layoutAssetPaths(layout?: CertificateLayout | null): Set<string> {
  const paths = new Set<string>()
  for (const el of layout?.elements ?? []) {
    if (el.type === 'image' && el.assetUrl) {
      const c = validateStorageUrl(el.assetUrl)
      if (c.ok && c.objectPath) paths.add(c.objectPath)
    }
  }
  return paths
}

/** Every Storage object a template owns: its file + its layout image assets. */
type StorageOwner = { fileUrl?: string | null; layout?: CertificateLayout | null }   // a template or a captured version
function templateStoragePaths(tpl: StorageOwner): Set<string> {
  const paths = layoutAssetPaths(tpl.layout)
  if (tpl.fileUrl) {
    const c = validateStorageUrl(tpl.fileUrl)
    if (c.ok && c.objectPath) paths.add(c.objectPath)
  }
  return paths
}

/**
 * Deletes Storage objects in `candidates` that NO template in `keep` still
 * references. Best-effort and partial-failure-safe: deleteServerFile never
 * throws (ignoreNotFound + swallow), so one failed delete cannot abort the rest
 * or the caller. Returns the paths attempted for deletion.
 */
async function deleteUnreferencedPaths(
  candidates: Set<string>,
  keep:       StorageOwner[],
): Promise<string[]> {
  if (candidates.size === 0) return []
  const referenced = new Set<string>()
  for (const t of keep) for (const p of templateStoragePaths(t)) referenced.add(p)

  const orphans = [...candidates].filter(p => !referenced.has(p))
  await Promise.all(orphans.map(p => deleteServerFile(p)))
  return orphans
}

/**
 * Deletes a template document and clears settings.activeTemplateId if needed. REFUSED ('conflict') while any
 * certificate was issued with it — revoked ones too, they can be restored — or a job is still using it: both need the
 * design. Both checks are read in the deleting transaction. Otherwise,
 * then reclaims its Storage objects (template file + builder image assets) that
 * no other template for the event still references. Storage cleanup runs after
 * the record is gone and is best-effort, so a Storage hiccup never leaves the
 * Firestore record half-deleted. Returns the deleted fileUrl + reclaimed paths.
 */
export async function deleteTemplate(
  eventId: string,
  templateId: string,
  uid: string,
): Promise<{ fileUrl: string | null; fileKey: string | null; deletedKey: string | null; deletedPaths: string[] }> {
  const tpl = await requireOwnedTemplate(eventId, templateId, uid)
  const tplRef      = templatesCol().doc(templateId)
  const settingsRef = adminDb.collection(COLLECTIONS.SETTINGS).doc(eventId)

  await adminDb.runTransaction(async tx => {
    const [settingsSnap, issued, running] = await Promise.all([
      tx.get(settingsRef),
      tx.get(certificatesCol().where('templateId', '==', templateId).limit(1)),
      tx.get(jobsCol().where('eventId', '==', eventId).where('status', 'in', ['pending', 'processing'])),
    ])
    if (!issued.empty) throw new CertificateServiceError('conflict', 'This template cannot be deleted because certificates were issued with it. To use another design, make another template active.')
    const uses = (j: Partial<CertificateJob>) => j.templateId === templateId || !!j.programs?.versions?.[templateId]
    if (running.docs.some(d => uses(d.data()))) throw new CertificateServiceError('conflict', 'This template cannot be deleted while certificates are being generated with it. Try again when the job has finished.')
    tx.delete(tplRef)
    if (settingsSnap.exists && (settingsSnap.data() as CertificateSettings).activeTemplateId === templateId) {
      tx.update(settingsRef, {
        activeTemplateId: null,
        updatedAt:        FieldValue.serverTimestamp(),
        updatedBy:        uid,
      })
    }
  })

  // The record is now gone; listTemplates returns only the templates to keep. Its captured versions go with it: no
  // certificate uses them. Other templates' versions keep whatever file or image they share (after a duplicate).
  const versions     = await listTemplateVersions(eventId, uid)
  const own          = versions.filter(v => v.templateId === templateId)
  await Promise.all(own.map(v => templateVersionRef(v.versionId).delete().catch(() => null)))
  const remaining    = [...await listTemplates(eventId, uid), ...versions.filter(v => v.templateId !== templateId)]
  const deletedPaths = await deleteUnreferencedPaths(new Set([tpl, ...own].flatMap(t => [...templateStoragePaths(t)])), remaining)

  // RD-CERT-TPL-R2 — an R2-backed template's object is removed here rather than by the
  // client, which has no credentials for it. Same reference guard as the Firebase path: a
  // key another surviving template still points at is left alone (possible after a
  // duplicate, which copies fileKey). Best-effort, matching deleteServerFile's contract —
  // a storage hiccup must not strand the Firestore deletion that already committed.
  let deletedKey: string | null = null
  if (tpl.fileKey) {
    const stillReferenced = remaining.some(t => t.fileKey === tpl.fileKey)
    if (!stillReferenced) {
      await storage.delete(tpl.fileKey)
        .then(() => { deletedKey = tpl.fileKey ?? null })
        .catch(err => captureError(err, {
          scope: 'certificate_template_delete', area: 'certificate', templateId,
        }))
    }
  }

  return { fileUrl: tpl.fileUrl ?? null, fileKey: tpl.fileKey ?? null, deletedKey, deletedPaths }
}

// ─── Certificates (Phase 5 — new `certificates` collection) ────────────────────
// Separate from the legacy `certificateRecords` collection below. Generation
// writes ONLY here; the MVP collection is left untouched (no migration).

const certificatesCol = () => adminDb.collection(COLLECTIONS.CERTIFICATES)

/** Load a generated certificate by its public id (new collection). */
export async function getCertificate(certificateId: string): Promise<Certificate | null> {
  const snap = await certificatesCol().doc(certificateId).get()
  return snap.exists ? (snap.data() as Certificate) : null
}

/** All certificates for an event (new collection), organizer-scoped.
 *  NOTE: unbounded — prefer listEventCertificatesPage / listJobCertificates /
 *  getCertificatesByIds for large events (GA-7C P1-3). Retained for internal
 *  bounded callers. */
export async function listEventCertificates(
  eventId: string,
  organizerUid: string,
): Promise<Certificate[]> {
  const snap = await certificatesCol()
    .where('eventId',      '==', eventId)
    .where('organizerUid', '==', organizerUid)
    .get()
  return snap.docs.map(d => d.data() as Certificate)
}

/**
 * GA-7C P1-3: paginated page of an event's certificates, newest first. Mirrors the
 * registrations-list cursor pattern (orderBy + startAfter(cursorDoc) + limit+1).
 * Requires the composite index (eventId, organizerUid, generatedAt DESC).
 */
export async function listEventCertificatesPage(
  eventId: string,
  organizerUid: string,
  opts: { pageSize: number; cursor?: string | null },
): Promise<{ certificates: Certificate[]; hasMore: boolean; nextCursor: string | null }> {
  const base = certificatesCol()
    .where('eventId',      '==', eventId)
    .where('organizerUid', '==', organizerUid)
    .orderBy('generatedAt', 'desc')
  let q = base.limit(opts.pageSize + 1)
  if (opts.cursor) {
    const cur = await certificatesCol().doc(opts.cursor).get()
    if (cur.exists) q = base.startAfter(cur).limit(opts.pageSize + 1)
  }
  const snap = await q.get()
  const hasMore = snap.size > opts.pageSize
  const docs = hasMore ? snap.docs.slice(0, opts.pageSize) : snap.docs
  return {
    certificates: docs.map(d => d.data() as Certificate),
    hasMore,
    nextCursor: hasMore ? docs[docs.length - 1].id : null,
  }
}

/** One registration's certificates (every type, every member), newest first. Equality only: no index to deploy. */
export async function listRegistrationCertificates(eventId: string, organizerUid: string, registrationId: string): Promise<Certificate[]> {
  const snap = await certificatesCol()
    .where('eventId', '==', eventId).where('organizerUid', '==', organizerUid).where('registrationId', '==', registrationId)
    .limit(MEMBER_TUPLE_SCAN).get()
  const at = (c: Certificate) => (c.generatedAt instanceof Timestamp ? c.generatedAt.toMillis() : 0)
  return snap.docs.map(d => d.data() as Certificate).sort((a, b) => at(b) - at(a))
}

/** Count of an event's certificates (new collection) — aggregation, no doc reads. */
export async function countEventCertificates(eventId: string, organizerUid: string): Promise<number> {
  const snap = await certificatesCol()
    .where('eventId',      '==', eventId)
    .where('organizerUid', '==', organizerUid)
    .count().get()
  return snap.data().count
}

/** Certificates produced by one bulk job (new collection), event + organizer scoped. */
/**
 * RD-CERT-ARTIFACT-01 — how many certificates a source job produced, WITHOUT loading them.
 *
 * The bulk-ZIP enqueue path needs the size to seed `counts.total`, and resolving the whole
 * selection just to call `.length` on it would be an unbounded read on the request path.
 * Same query shape as `listJobCertificates` below, so it needs no additional index.
 */
export async function countJobCertificates(
  eventId: string,
  organizerUid: string,
  jobId: string,
): Promise<number> {
  const snap = await certificatesCol()
    .where('eventId',      '==', eventId)
    .where('organizerUid', '==', organizerUid)
    .where('jobId',        '==', jobId)
    .count().get()
  return snap.data().count
}

export async function listJobCertificates(
  eventId: string,
  organizerUid: string,
  jobId: string,
): Promise<Certificate[]> {
  const snap = await certificatesCol()
    .where('eventId',      '==', eventId)
    .where('organizerUid', '==', organizerUid)
    .where('jobId',        '==', jobId)
    .get()
  return snap.docs.map(d => d.data() as Certificate)
}

/** Certificates by id (new collection), event + organizer scoped via batched getAll. */
export async function getCertificatesByIds(
  eventId: string,
  organizerUid: string,
  ids: string[],
): Promise<Certificate[]> {
  if (ids.length === 0) return []
  const out: Certificate[] = []
  for (let i = 0; i < ids.length; i += 300) {
    const refs = ids.slice(i, i + 300).map(id => certificatesCol().doc(id))
    const snaps = await adminDb.getAll(...refs)
    for (const s of snaps) {
      if (!s.exists) continue
      const c = s.data() as Certificate
      if (c.eventId === eventId && c.organizerUid === organizerUid) out.push(c)
    }
  }
  return out
}

/**
 * Idempotency lookup: the existing certificate for a given
 * (eventId, registrationId, certificateType) tuple, or null. A replaced one is
 * history, not the participant's certificate: the one that took its place is.
 */
export async function findCertificate(
  eventId: string,
  registrationId: string,
  certificateType: CertificateType,
  /** Team Registration 2.0 · Phase 7 — one team member's own certificate. */
  memberId?: string | null,
): Promise<Certificate | null> {
  if (memberId) {
    const snap = await certificatesCol()
      .where('eventId',         '==', eventId)
      .where('registrationId',  '==', registrationId)
      .where('certificateType', '==', certificateType)
      .where('memberId',        '==', memberId)
      .limit(MEMBER_TUPLE_SCAN)
      .get()
    return (snap.docs.find(d => d.data().status !== 'replaced')?.data() as Certificate | undefined) ?? null
  }
  // The booking-level certificate: never a member's. (A member-model booking can hold one certificate per member
  // under the same registrationId; those carry `memberId` and are skipped here. Individual registrations have none.)
  const snap = await certificatesCol()
    .where('eventId',         '==', eventId)
    .where('registrationId',  '==', registrationId)
    .where('certificateType', '==', certificateType)
    .limit(MEMBER_TUPLE_SCAN)
    .get()
  const own = snap.docs.find(d => !(d.data() as { memberId?: unknown }).memberId && d.data().status !== 'replaced')
  return own ? (own.data() as Certificate) : null
}

/** Phase 7 — how many records of one (event, registration, type) are read to separate members (a team is ≤ 101) and
 *  the certificates that were replaced. Only the records that exist are read. */
const MEMBER_TUPLE_SCAN = 500

/**
 * Atomically reserves the certificateId for a (eventId, registrationId,
 * certificateType) tuple via a deterministic claim document. Returns the
 * reserved id and whether THIS caller created the claim (`owned: true` ⇒ this
 * caller must generate the file/record; `owned: false` ⇒ a claim already exists).
 *
 * Because the claim id is deterministic and the get-or-create runs inside a
 * transaction, concurrent requests for the same tuple can never both win — one
 * gets `owned: true`, the rest get `owned: false`.
 */
export async function reserveCertificateId(
  eventId: string,
  registrationId: string,
  certificateType: CertificateType,
  /**
   * Financial remediation P2-5 — the allowance ledger this issuance takes its unit from. Stored on the
   * claim (with `state: 'issuing'`) so the stale-claim sweep can find — and verify — the unit of an
   * interrupted issuance. Optional: existing callers are unchanged.
   */
  opts: { allowanceDraftId?: string | null; memberId?: string | null } = {},
): Promise<{ certificateId: string; owned: boolean }> {
  const claimRef = adminDb
    .collection(COLLECTIONS.CLAIMS)
    .doc(certificateClaimId(eventId, registrationId, certificateType, opts.memberId))

  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(claimRef)
    if (snap.exists) {
      return { certificateId: (snap.data() as { certificateId: string }).certificateId, owned: false }
    }
    const certificateId = generateCertificateId()
    tx.set(claimRef, {
      eventId,
      registrationId,
      certificateType,
      certificateId,
      ...(opts.memberId ? { memberId: opts.memberId } : {}),
      state:            'issuing',
      allowanceDraftId: opts.allowanceDraftId ?? null,
      createdAt: FieldValue.serverTimestamp(),
    })
    return { certificateId, owned: true }
  })
}

/** Releases a claim so generation can be retried after a failure. Best-effort. */
export async function releaseCertificateClaim(
  eventId: string,
  registrationId: string,
  certificateType: CertificateType,
  memberId?: string | null,
): Promise<void> {
  await adminDb
    .collection(COLLECTIONS.CLAIMS)
    .doc(certificateClaimId(eventId, registrationId, certificateType, memberId))
    .delete()
    .catch(() => { /* non-fatal */ })
}

// ─── Stale-claim cleanup (Phase P1-4) ─────────────────────────────────────────
// A claim is created when generation reserves a certificateId. On success the
// certificate record is written; on failure releaseCertificateClaim removes it.
// If the process dies in between, the claim is orphaned: no certificate ever
// appears, so reserveCertificateId keeps returning owned:false and that
// (event, registration, type) tuple can never be (re)generated. A TTL sweep
// reclaims such claims.
//
// "Active" = a claim younger than the TTL — generation completes in seconds, so
// a TTL far longer than that can never describe an in-flight generation. Past
// the TTL a claim is vestigial: if its certificate exists, the strongly
// consistent findCertificate fast path already short-circuits generation (so the
// claim is redundant); if it doesn't, the claim is the orphan we must remove.
// Either way it is safe to delete, which also keeps the collection bounded.

/** Claims younger than this are treated as possibly-in-flight and never swept. */
export const CLAIM_TTL_MS = 15 * 60_000  // 15 minutes ≫ any real generation

export interface ClaimSweepResult {
  scanned: number; deleted: number; skipped: number
  /** P2-5 — units released because the stale claim's issuance provably produced no certificate. */
  unitsReleased: number
  /** P2-5 — claims kept, with a review record, because their certificate / unit states contradict. */
  reviewed: number
}

/**
 * Deletes certificateClaims older than `ttlMs`, in a bounded batch. Each delete
 * runs in its own transaction that re-reads the claim and re-checks its age, so
 * the sweep is safe under concurrency with reserveCertificateId /
 * releaseCertificateClaim and with other sweep runs: a claim that was released
 * and recreated (fresh timestamp) since the scan is skipped, never deleted.
 */
export async function sweepStaleCertificateClaims(
  opts: {
    ttlMs?: number; batchSize?: number
    /** Isolation for tests / a scoped manual run: only this event's claims. The cron passes none. */
    scopeEventId?: string
  } = {},
): Promise<ClaimSweepResult> {
  const ttlMs     = opts.ttlMs ?? CLAIM_TTL_MS
  const batchSize = Math.min(Math.max(opts.batchSize ?? 200, 1), 500)
  const cutoffMs  = Date.now() - ttlMs
  const cutoff    = Timestamp.fromMillis(cutoffMs)

  // Range filter on createdAt — served by the automatic single-field index.
  const base = opts.scopeEventId
    ? adminDb.collection(COLLECTIONS.CLAIMS).where('eventId', '==', opts.scopeEventId)
    : adminDb.collection(COLLECTIONS.CLAIMS)
  const snap = await base
    .where('createdAt', '<=', cutoff)
    .limit(batchSize)
    .get()

  let deleted = 0
  let skipped = 0
  let unitsReleased = 0
  let reviewed = 0

  for (const doc of snap.docs) {
    // Financial remediation P2-5 — the claim is decided on EVERY record that could prove what happened:
    // the certificate by its id, any certificate of the same tuple, the unit's usage record, and the
    // claim's own state — all read in ONE transaction with the claim. Issuance writes its certificate
    // only in a transaction that requires this claim (issueCertificateUnderClaim), so once this
    // transaction deletes the claim, no certificate can appear for it later: releasing the unit is then
    // proven safe, never inferred from a missing document or a timeout.
    const outcome = await adminDb.runTransaction(async tx => {
      const fresh = await tx.get(doc.ref)
      if (!fresh.exists) return 'skipped' as const
      const c = fresh.data() as ClaimDoc
      const createdMs = c.createdAt instanceof Timestamp ? c.createdAt.toMillis() : 0
      if (createdMs > cutoffMs) return 'skipped' as const     // recreated since the scan → active
      if (c.reviewRequired === true) return 'review_pending' as const
      const reads = await txnReadIssuance(tx, c)
      const decision = decideStaleClaim(c, reads)
      if (decision.kind === 'review') {
        stageUnitReview(tx, c, reads, decision.reason, 'stale_claim_sweep')
        tx.update(doc.ref, { reviewRequired: true, reviewReason: decision.reason })
        return 'reviewed' as const
      }
      if (decision.kind === 'release') stageUnitRelease(tx, c, reads, 'stale_claim_sweep')
      tx.delete(doc.ref)
      return decision.kind === 'release' ? 'released' as const : 'deleted' as const
    })
    if (outcome === 'released') { deleted++; unitsReleased++ }
    else if (outcome === 'deleted') deleted++
    else if (outcome === 'reviewed') { reviewed++; skipped++ }
    else skipped++
  }

  return { scanned: snap.size, deleted, skipped, unitsReleased, reviewed }
}

// ═══ Financial remediation · Phase 5 (P2-5) — certificate unit integrity ═══════════════════════════
//
// A certificate unit (eventServiceAllowances/{draftId}/usage/cert_{certificateId}) is TAKEN when issuance
// starts and must end in exactly one of:
//   used      — the certificate record exists for this claim's certificateId (it stays consumed for good);
//   released  — issuance provably produced no certificate: given back exactly once, with a release record;
//   review    — the records contradict each other: nothing is released or consumed automatically, the
//               claim is kept (so the tuple cannot mint a second unit), and a review record is written.
// The proof of "no certificate" is the CLAIM GATE: the record can only be created inside a transaction
// that requires this tuple's claim to still name this certificateId (issueCertificateUnderClaim). A
// release deletes that claim in the same transaction, so the two can never both happen — a late or
// delayed issuance (a stalled process, a timed-out commit) is refused instead of overwriting anything.

export const CERTIFICATE_UNIT_RELEASES = 'certificateUnitReleases'
export const CERTIFICATE_UNIT_REVIEWS  = 'certificateUnitReviews'

interface ClaimDoc {
  eventId: string; registrationId: string; certificateType: CertificateType; certificateId: string
  /** Team Registration 2.0 · Phase 7 — a team member's own certificate claim. */
  memberId?: string
  state?: 'issuing' | 'issued'; allowanceDraftId?: string | null
  createdAt?: Timestamp; reviewRequired?: boolean
}

interface IssuanceReads {
  draftId: string | null
  unitKey: string
  recordSameTuple: boolean
  recordOtherTuple: boolean
  /** Another certificate of the SAME tuple under a different id (e.g. a record from before claims existed). */
  tupleHasOtherCertificate: boolean
  usage: { exists: boolean; quantity: number }
}

/** P2-5 — the certificate unit key for a certificateId (unchanged scheme). */
export const certificateUnitKey = (certificateId: string) => `cert_${certificateId}`

async function txnReadIssuance(tx: FirebaseFirestore.Transaction, c: ClaimDoc): Promise<IssuanceReads> {
  // Legacy claims (written before the ledger id was stored) use their draft id — the ledger key.
  const draftId = typeof c.allowanceDraftId === 'string' && c.allowanceDraftId ? c.allowanceDraftId : (c.eventId || null)
  const unitKey = certificateUnitKey(c.certificateId)
  const [rec, tuple] = await Promise.all([
    tx.get(certificatesCol().doc(c.certificateId)),
    tx.get(certificatesCol().where('eventId', '==', c.eventId).where('registrationId', '==', c.registrationId).where('certificateType', '==', c.certificateType).limit(MEMBER_TUPLE_SCAN)),
  ])
  // Phase 7 — the tuple includes the member: another member's certificate under the same booking is NOT this tuple.
  const sameMember = (x: { memberId?: unknown }) => (x.memberId ?? null) === (c.memberId ?? null)
  const r = rec.exists ? rec.data() as { eventId?: unknown; registrationId?: unknown; certificateType?: unknown; memberId?: unknown } : null
  const sameTuple = !!r && r.eventId === c.eventId && r.registrationId === c.registrationId && r.certificateType === c.certificateType && sameMember(r)
  const usage = draftId ? await txnReadUsage(tx, draftId, unitKey) : { exists: false, quantity: 0 }
  return {
    draftId, unitKey, recordSameTuple: sameTuple, recordOtherTuple: !!r && !sameTuple,
    // A replaced certificate says nothing about this claim's unit: its own chain is closed (reissue.ts).
    tupleHasOtherCertificate: tuple.docs.some(d => d.id !== c.certificateId && d.data().status !== 'replaced' && sameMember(d.data() as { memberId?: unknown })), usage,
  }
}

export type IssuanceDecision =
  | { kind: 'used' }                 // the certificate exists: the unit stays consumed
  | { kind: 'release' }              // provably no certificate for this claim, and a unit was taken
  | { kind: 'nothing' }              // provably no certificate, and no unit was taken
  | { kind: 'review'; reason: string }

/** Pure. A stale claim's outcome from its reads (see the header above). */
export function decideStaleClaim(c: Pick<ClaimDoc, 'state'>, r: IssuanceReads): IssuanceDecision {
  if (r.recordSameTuple) return r.usage.exists ? { kind: 'used' } : { kind: 'review', reason: 'certificate_without_unit' }
  if (r.tupleHasOtherCertificate) return r.usage.exists ? { kind: 'review', reason: 'unit_with_certificate_under_other_id' } : { kind: 'nothing' }
  if (c.state === 'issued') return { kind: 'review', reason: 'claim_issued_but_certificate_missing' }
  if (r.draftId === null) return { kind: 'review', reason: 'unit_ledger_unknown' }
  return r.usage.exists ? { kind: 'release' } : { kind: 'nothing' }
}

/** Gives the unit back (exactly once — the usage record is the guard) and records the release. */
function stageUnitRelease(tx: FirebaseFirestore.Transaction, c: ClaimDoc, r: IssuanceReads, by: 'generation_failure' | 'stale_claim_sweep'): void {
  if (!r.draftId || !r.usage.exists) return
  txnTrimUnits(tx, r.draftId, 'certificates', r.unitKey, r.usage, 0)
  tx.set(adminDb.collection(CERTIFICATE_UNIT_RELEASES).doc(c.certificateId), {
    certificateId: c.certificateId, eventId: c.eventId, registrationId: c.registrationId, certificateType: c.certificateType,
    draftId: r.draftId, unitKey: r.unitKey, quantity: r.usage.quantity, releasedBy: by,
    proof: 'claim_deleted_with_release_no_certificate_for_claim', releasedAt: FieldValue.serverTimestamp(),
  })
}

/** A contradiction: nothing is released or consumed; a review record (idempotent per certificateId). */
function stageUnitReview(tx: FirebaseFirestore.Transaction, c: ClaimDoc, r: IssuanceReads, reason: string, by: 'generation_failure' | 'stale_claim_sweep'): void {
  tx.set(adminDb.collection(CERTIFICATE_UNIT_REVIEWS).doc(c.certificateId), {
    certificateId: c.certificateId, eventId: c.eventId, registrationId: c.registrationId, certificateType: c.certificateType,
    draftId: r.draftId, unitKey: r.unitKey, reason, usageExists: r.usage.exists, recordSameTuple: r.recordSameTuple,
    recordOtherTuple: r.recordOtherTuple, tupleHasOtherCertificate: r.tupleHasOtherCertificate,
    state: 'open', detectedBy: by, detectedAt: FieldValue.serverTimestamp(),
  }, { merge: true })
}

export class CertificateClaimLostError extends Error {
  constructor() { super('CERTIFICATE_CLAIM_LOST'); this.name = 'CertificateClaimLostError' }
}

export type FailedIssuanceOutcome = 'issued' | 'released' | 'nothing' | 'not_owned' | 'review'

/**
 * P2-5 — after ANY failure of an owned issuance (render, upload, record write, a timed-out commit):
 * decides, in ONE transaction with the claim, what really happened. A record that committed despite the
 * error ⇒ 'issued' (the unit stays consumed; nothing is deleted). No certificate for this claim ⇒ the unit
 * (if taken) is released and the claim removed — atomically, so no late write can follow. The claim
 * already gone or naming another id ⇒ 'not_owned' (someone else decided; nothing is touched).
 * Contradictions ⇒ 'review'. Throws on a Firestore failure: the caller then leaves everything as it is
 * and the stale-claim sweep decides later, with the same rules.
 */
export async function settleFailedIssuance(args: {
  eventId: string; registrationId: string; certificateType: CertificateType; certificateId: string; memberId?: string | null
}): Promise<FailedIssuanceOutcome> {
  const claimRef = adminDb.collection(COLLECTIONS.CLAIMS).doc(certificateClaimId(args.eventId, args.registrationId, args.certificateType, args.memberId))
  return adminDb.runTransaction<FailedIssuanceOutcome>(async tx => {
    const snap = await tx.get(claimRef)
    const c = snap.exists ? snap.data() as ClaimDoc : null
    if (!c || c.certificateId !== args.certificateId) return 'not_owned'
    const reads = await txnReadIssuance(tx, c)
    if (reads.recordSameTuple) return 'issued'
    const decision = decideStaleClaim(c, reads)
    if (decision.kind === 'review') {
      stageUnitReview(tx, c, reads, decision.reason, 'generation_failure')
      tx.update(claimRef, { reviewRequired: true, reviewReason: decision.reason })
      return 'review'
    }
    if (decision.kind === 'release') stageUnitRelease(tx, c, reads, 'generation_failure')
    tx.delete(claimRef)
    return decision.kind === 'release' ? 'released' : 'nothing'
  })
}

/**
 * Create a generated certificate record. Keyed by certificateId.
 *
 * Uses `.create()` (not `.set()`) so a certificateId collision FAILS LOUD instead
 * of silently overwriting an existing attendee's certificate (RD-EVENT-GA-02D F1).
 * The id is random (RDC-{year}-{6}); the deterministic claim only makes it unique
 * per (event, registration, type) tuple — NOT globally across the flat collection —
 * so at scale a birthday collision with another tuple's id is possible. The single
 * caller (generateCertificate, owned path) only reaches here when no record exists
 * for this tuple, so the only way the doc can already exist is a cross-tuple id
 * collision: rejecting it preserves the existing certificate, and the caller's
 * releaseCertificateClaim + rethrow lets a retry reserve a fresh id.
 */
export async function createCertificate(input: CertificateInput): Promise<Certificate> {
  const ref = certificatesCol().doc(input.certificateId)
  await ref.create(newCertificateDoc(input))
  return (await ref.get()).data() as Certificate
}

/** The stored document of a newly issued certificate (shared by createCertificate and the claim-gated issue). */
function newCertificateDoc(input: CertificateInput): Record<string, unknown> {
  return {
    ...input,
    status:           'generated',
    downloadCount:    0,
    lastDownloadedAt: null,
    emailStatus:       null,
    emailHistory:      [],
    whatsappStatus:    null,   // explicit: a certificate without the field may have been messaged before CERT-P4
    generatedAt:       FieldValue.serverTimestamp(),
    emailedAt:         null,
    revokedAt:         null,
    revokedBy:         null,
    revokeReason:      null,
    revocationHistory: [],
    schemaVersion:     CERTIFICATE_SCHEMA_VERSION,
  }
}

/**
 * Financial remediation P2-5 — creates the certificate record ONLY while this tuple's claim still names
 * `input.certificateId` and is issuing; marks the claim issued in the same transaction. A claim that was
 * released (or swept, or replaced by a newer issuance) refuses the write with CertificateClaimLostError —
 * a stalled or delayed issuance can never create a certificate whose unit was given back, or overwrite a
 * newer result. `create` still fails loud on a certificateId collision.
 */
export async function issueCertificateUnderClaim(input: CertificateInput, certificateType: CertificateType): Promise<Certificate> {
  const ref = certificatesCol().doc(input.certificateId)
  const claimRef = adminDb.collection(COLLECTIONS.CLAIMS).doc(certificateClaimId(input.eventId, input.registrationId, certificateType, input.memberId))
  await adminDb.runTransaction(async tx => {
    const snap = await tx.get(claimRef)
    const c = snap.exists ? snap.data() as ClaimDoc : null
    if (!c || c.certificateId !== input.certificateId || c.reviewRequired === true) throw new CertificateClaimLostError()
    // A certificate never points at a design that is gone (its template was deleted while this one was being made).
    if (input.templateVersionId && !(await tx.get(templateVersionRef(input.templateVersionId))).exists) {
      throw new CertificateServiceError('conflict', 'The certificate template was deleted. Choose another active template.')
    }
    tx.create(ref, newCertificateDoc(input))
    tx.update(claimRef, { state: 'issued', issuedAt: FieldValue.serverTimestamp() })
    stageHistory(tx, input, 'issued', input.issuedBy ?? null, {
      ...(input.templateVersionId ? { templateVersionId: input.templateVersionId } : {}), ...(input.jobId ? { jobId: input.jobId } : {}),
    })
  })
  return (await ref.get()).data() as Certificate
}

/**
 * Puts a new certificate in the place of an issued one, in ONE transaction: the new record, the old one marked
 * `replaced`, the links both ways and the history entry. Either all of it happens or the old certificate stays valid.
 *
 * NO CREDIT: nothing here reads or writes the allowance. The unit taken for the first certificate of the chain
 * (`rootCertificateId`) covers its replacements, and only one certificate of the chain is ever valid. The tuple's claim is
 * removed: it names the old certificate, and findCertificate — not the claim — is what stops a second one from now on.
 */
export async function issueReplacement(args: {
  input: CertificateInput; previousId: string; kind: ReplacementKind; actorUid: string
  reason?: string; changes: { label: string; from: string; to: string }[]
  /** The registration's name the new certificate was rendered from (absent for a team member's certificate). */
  registrationName?: string
}): Promise<{ created: true } | { created: false; replacedBy: string }> {
  const { input, previousId } = args
  const prevRef  = certificatesCol().doc(previousId)
  const claimRef = adminDb.collection(COLLECTIONS.CLAIMS).doc(certificateClaimId(input.eventId, input.registrationId, input.certificateType, input.memberId))
  return adminDb.runTransaction(async tx => {
    const [prevSnap, claimSnap, regSnap, versionSnap] = await Promise.all([
      tx.get(prevRef), tx.get(claimRef), tx.get(adminDb.collection('registrations').doc(input.registrationId)),
      input.templateVersionId ? tx.get(templateVersionRef(input.templateVersionId)) : null,
    ])
    const prev = prevSnap.exists ? prevSnap.data() as Certificate : null
    if (!prev || prev.organizerUid !== input.organizerUid || prev.eventId !== input.eventId) throw new CertificateServiceError('not_found', 'Certificate not found')
    if (prev.status === 'replaced' && prev.replacedBy) return { created: false as const, replacedBy: prev.replacedBy }
    if (!certificateStands(prev)) throw new CertificateServiceError('conflict', 'This certificate is revoked. Restore it before replacing it.')
    const claim = claimSnap.exists ? claimSnap.data() as ClaimDoc : null
    if (claim && (claim.reviewRequired === true || claim.certificateId !== previousId)) {
      throw new CertificateServiceError('conflict', 'This certificate is being worked on right now. Try again in a few minutes.')
    }
    const excluded = certificateExclusion(regSnap.data())
    if (excluded) throw new CertificateIneligibleError(excluded)
    if (args.registrationName !== undefined && regSnap.get('attendee.name') !== args.registrationName) {
      throw new CertificateServiceError('conflict', 'The registration was changed at the same moment. Check the details and try again.')
    }
    if (versionSnap && !versionSnap.exists) throw new CertificateServiceError('conflict', 'The certificate template was deleted. Choose another active template.')

    const root = rootCertificateId(prev)
    tx.create(certificatesCol().doc(input.certificateId), {
      ...newCertificateDoc(input), replaces: previousId, replacementKind: args.kind, rootCertificateId: root,
    })
    tx.update(prevRef, { status: 'replaced', replacedBy: input.certificateId, replacedAt: FieldValue.serverTimestamp() })
    if (claimSnap.exists) tx.delete(claimRef)
    stageHistory(tx, { ...input, rootCertificateId: root }, args.kind === 'correction' ? 'reissued' : 'design_replaced', args.actorUid, {
      previousCertificateId: previousId, changes: args.changes,
      ...(args.reason ? { reason: args.reason } : {}), ...(input.templateVersionId ? { templateVersionId: input.templateVersionId } : {}),
    })
    return { created: true as const }
  })
}

/** How long one in-place design update may hold its certificate. Rendering and one upload take seconds. */
export const DESIGN_UPDATE_LOCK_MS = 120_000

/**
 * Starts an in-place design update (lib/certificates/reissue.ts): the ONLY writer of this certificate's file until it is
 * committed or released. Refused while another update holds it, and for a certificate that is no longer valid. A
 * certificate that already has the target version (another request got there first) is returned as `done`, unclaimed.
 */
export async function claimDesignUpdate(args: {
  certificateId: string; organizerUid: string; eventId: string; owner: string; targetVersionId: string
}): Promise<{ done: true; certificate: Certificate } | { done: false }> {
  const ref = certificatesCol().doc(args.certificateId)
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    const c = snap.exists ? snap.data() as Certificate : null
    if (!c || c.organizerUid !== args.organizerUid || c.eventId !== args.eventId) throw new CertificateServiceError('not_found', 'Certificate not found')
    if (c.status === 'replaced') throw new CertificateServiceError('conflict', 'This certificate was already replaced.')
    if (!certificateStands(c)) throw new CertificateServiceError('conflict', 'This certificate is revoked. Restore it before replacing it.')
    if (c.designUpdateLock && c.designUpdateLock.untilMs > Date.now() && c.designUpdateLock.owner !== args.owner) {
      throw new CertificateServiceError('conflict', 'This certificate is being updated right now. Try again in a minute.')
    }
    if (c.templateVersionId === args.targetVersionId) return { done: true as const, certificate: c }
    // The allowance, from the record (never from the request): 2 free, a 3rd only once approved, nothing agreed after that.
    const refusal = designAllowanceRefusal(designAllowance(c))
    if (refusal) throw new DesignAllowanceError(refusal)
    tx.update(ref, { designUpdateLock: { owner: args.owner, untilMs: Date.now() + DESIGN_UPDATE_LOCK_MS } })
    return { done: false as const }
  })
}

/**
 * Saves an in-place design update, in ONE transaction: the file pointer, the design version, the details printed, the
 * regeneration log and the history entry. Only while this update still holds the certificate and it is still valid; the
 * certificate keeps its ID, verification token, issue date, status and delivery history. NO CREDIT is read or written.
 */
export async function commitDesignUpdate(args: {
  certificateId: string; owner: string; actorUid: string; reason?: string
  fileKey: string; fileSize: number; templateId: string; templateVersionId: string; previousVersionId: string | null
  data: Record<string, string | number>
}): Promise<void> {
  const ref = certificatesCol().doc(args.certificateId)
  await adminDb.runTransaction(async tx => {
    const [snap, versionSnap] = await Promise.all([tx.get(ref), tx.get(templateVersionRef(args.templateVersionId))])
    const c = snap.exists ? snap.data() as Certificate : null
    if (!c) throw new CertificateServiceError('not_found', 'Certificate not found')
    if (c.designUpdateLock?.owner !== args.owner) throw new CertificateServiceError('conflict', 'This certificate was changed at the same moment. Try again.')
    if (!certificateStands(c)) throw new CertificateServiceError('conflict', 'This certificate was revoked or replaced meanwhile. Nothing was changed.')
    if (!versionSnap.exists) throw new CertificateServiceError('conflict', 'The certificate template was deleted. Choose another active template.')
    // Checked again where it is counted: this replacement is one of the free ones, or the one a Super Admin approved.
    const allowance = designAllowance(c)
    const refusal = designAllowanceRefusal(allowance)
    if (refusal) throw new DesignAllowanceError(refusal)
    const grant = allowance.state === 'approved' ? allowance.request?.requestId ?? null : null
    if (grant) {
      const requestRef = adminDb.collection(COLLECTIONS.REPLACEMENT_REQUESTS).doc(grant)
      const r = await tx.get(requestRef)
      if (!r.exists || r.data()?.status !== 'approved' || r.data()?.certificateId !== c.certificateId) {
        throw new DesignAllowanceError('The approval for this replacement could not be confirmed. Nothing was changed.')
      }
      tx.update(requestRef, { status: 'used', usedAt: FieldValue.serverTimestamp(), usedBy: args.actorUid })
    }
    tx.update(ref, {
      fileKey: args.fileKey, fileSize: args.fileSize, templateId: args.templateId, templateVersionId: args.templateVersionId, data: args.data,
      designUpdateLock: FieldValue.delete(), designUpdateId: args.owner,
      designReplacements: FieldValue.increment(1),
      ...(grant ? { 'designReplacementRequest.status': 'used' } : {}),
      regeneratedAt: FieldValue.serverTimestamp(), regenerationCount: FieldValue.increment(1),
      regenerationHistory: FieldValue.arrayUnion({
        at: new Date().toISOString(), templateId: args.templateId, actorUid: args.actorUid,
        design: 'current', templateVersionId: args.templateVersionId, previousVersionId: args.previousVersionId,
      }),
      updatedAt: FieldValue.serverTimestamp(),
    })
    stageHistory(tx, c, 'design_replaced', args.actorUid, {
      templateVersionId: args.templateVersionId, previousTemplateVersionId: args.previousVersionId, ...(args.reason ? { reason: args.reason } : {}),
      ...(grant ? { requestId: grant } : {}),
    })
  })
}

/** Ends an in-place design update that did not commit. Only its own claim; best effort (the claim expires anyway). */
export async function releaseDesignUpdate(certificateId: string, owner: string): Promise<void> {
  const ref = certificatesCol().doc(certificateId)
  await adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (snap.exists && (snap.data() as Certificate).designUpdateLock?.owner === owner) tx.update(ref, { designUpdateLock: FieldValue.delete() })
  }).catch(() => { /* expires by itself */ })
}

/**
 * RD-CERT-ARTIFACT-01 — records the persisted artifact on an EXISTING certificate.
 *
 * Used only by the backfill job and the legacy self-heal path. New certificates carry
 * `fileKey` from `createCertificate`, because the artifact is uploaded BEFORE the record
 * exists — a record must never be created that points at bytes that are not there.
 *
 * `update` (not `set`) so it can never resurrect a deleted certificate.
 */
export async function setCertificateArtifact(
  certificateId: string,
  artifact: { fileKey: string; fileSize: number },
): Promise<void> {
  await certificatesCol().doc(certificateId).update({
    fileKey:  artifact.fileKey,
    fileSize: artifact.fileSize,
  })
}

/**
 * One page of certificates that have no persisted artifact yet, for the backfill job.
 *
 * Ordered by document id and resumed with `startAfter`, matching every other cursor-paged
 * reader in the job system, so an interrupted backfill continues instead of restarting.
 * Always bounded — never an unbounded `.get()`.
 *
 * Filters on `fileKey == null` rather than a `!=` / missing-field query because Firestore
 * cannot index the absence of a field: records written before `fileKey` existed do not have
 * the property at all. The caller therefore re-checks each record and skips any that
 * already carries a key (see backfillJob), which also makes re-runs free.
 */
export async function listCertificatesMissingArtifact(
  cursor: string | null,
  limit:  number,
): Promise<{ certs: Certificate[]; nextCursor: string | null; hasMore: boolean }> {
  let q = certificatesCol().orderBy(FieldPath.documentId())
  if (cursor) q = q.startAfter(cursor)
  const snap = await q.limit(limit).get()
  const certs = snap.docs.map(d => d.data() as Certificate)
  return {
    certs,
    nextCursor: snap.docs.length ? snap.docs[snap.docs.length - 1].id : cursor,
    hasMore:    snap.size === limit,
  }
}

/**
 * Revokes a certificate (Phase 9): sets status `revoked`, stamps
 * revokedAt/By/Reason, and appends an append-only revocationHistory entry.
 * Verifies ownership + event inside the transaction. Idempotent — re-revoking an
 * already-revoked certificate returns it unchanged (no duplicate history).
 */
export async function revokeCertificate(
  eventId: string,
  certificateId: string,
  uid: string,
  reason: RevocationReason,
  customReason?: string,
  /** Who did it, when that is a team member rather than the workspace owner (`uid`). */
  actorUid: string = uid,
): Promise<Certificate> {
  const ref = certificatesCol().doc(certificateId)
  await adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) throw new CertificateServiceError('not_found', 'Certificate not found')
    const cert = snap.data() as Certificate
    if (cert.organizerUid !== uid || cert.eventId !== eventId) {
      throw new CertificateServiceError('forbidden', 'Certificate does not belong to this event')
    }
    if (cert.status === 'revoked') return   // idempotent — no duplicate history
    if (cert.status === 'replaced') throw new CertificateServiceError('conflict', 'This certificate was replaced and is already no longer valid.')

    const reasonText = reason === 'other'
      ? (customReason ?? 'Other')
      : REVOCATION_REASON_LABELS[reason]

    const entry: RevocationHistoryEntry = {
      action: 'revoked',
      by:     actorUid,
      at:     new Date().toISOString(),
      reason,
      ...(customReason ? { customReason } : {}),
    }

    tx.update(ref, {
      status:            'revoked',
      revokedAt:         FieldValue.serverTimestamp(),
      revokedBy:         actorUid,
      revokeReason:      reasonText,
      revocationHistory: FieldValue.arrayUnion(entry),
    })
    stageHistory(tx, cert, 'revoked', actorUid, { reason: reasonText })
  })
  return (await ref.get()).data() as Certificate
}

/**
 * Restores a previously revoked certificate (Phase 9): clears the revoked
 * status (back to `emailed` if it had been emailed, else `generated`), clears
 * revokedAt/By/Reason, and appends a `restored` history entry. The certificate
 * is NOT regenerated and prior history is preserved (append-only).
 */
export async function restoreCertificate(
  eventId: string,
  certificateId: string,
  uid: string,
  actorUid: string = uid,
): Promise<Certificate> {
  const ref = certificatesCol().doc(certificateId)
  await adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) throw new CertificateServiceError('not_found', 'Certificate not found')
    const cert = snap.data() as Certificate
    if (cert.organizerUid !== uid || cert.eventId !== eventId) {
      throw new CertificateServiceError('forbidden', 'Certificate does not belong to this event')
    }
    if (cert.status === 'replaced') throw new CertificateServiceError('conflict', 'This certificate was replaced. Only the certificate that took its place can be valid.')
    if (cert.status !== 'revoked') return   // idempotent — nothing to restore

    const restoredStatus =
      cert.emailStatus === 'sent' || cert.emailStatus === 'delivered' ? 'emailed' : 'generated'

    const entry: RevocationHistoryEntry = {
      action: 'restored',
      by:     actorUid,
      at:     new Date().toISOString(),
    }

    tx.update(ref, {
      status:            restoredStatus,
      revokedAt:         null,
      revokedBy:         null,
      revokeReason:      null,
      revocationHistory: FieldValue.arrayUnion(entry),
    })
    stageHistory(tx, cert, 'restored', actorUid)
  })
  return (await ref.get()).data() as Certificate
}

/**
 * Appends an email-delivery entry to a certificate's history and updates its
 * emailStatus (Phase 8). The entry's timestamp is an ISO string (Firestore
 * disallows serverTimestamp inside arrayUnion).
 */
export async function recordCertificateEmail(
  certificateId: string,
  entry: EmailHistoryEntry,
  status: CertificateEmailStatus,
): Promise<void> {
  await certificatesCol().doc(certificateId).update({
    emailHistory: FieldValue.arrayUnion(entry),
    emailStatus:  status,
    emailedAt:    FieldValue.serverTimestamp(),
    emailMessageId: entry.messageId ?? null,
    // RD-CERT-EMAIL-IDEMPOTENCY — reaching a terminal status ENDS the claim. Clearing the
    // lease here is what makes `processing` + a live lease mean "in flight" and nothing
    // else; a leftover lease would make a finished send look abandoned.
    emailLeaseExpiresAt: null,
  })
}

/**
 * RD-CERT-EMAIL-IDEMPOTENCY — claims a certificate for ONE email send.
 *
 * ═══ WHY A CLAIM AND NOT A STATUS CHECK ══════════════════════════════════════
 * The previous guard compared `certificate.emailStatus` on an object the caller had
 * already fetched, then sent, then recorded the result. Two senders could both read the
 * same pre-send value and both deliver; and because the status was written only AFTER the
 * provider accepted, a crash in between left no trace, so a retry re-sent. The job runner
 * makes that worse rather than better: it checkpoints per CHUNK, and its own contract
 * (lib/jobs/kernel.ts) is that re-processing a page is safe *because each item is
 * idempotent* — which email was not. A crash could therefore re-send a whole page.
 *
 * This closes both by re-reading the document INSIDE a transaction and taking the claim
 * before the provider is ever called. The transaction is the serialization point, so of
 * two concurrent senders exactly one proceeds.
 *
 * ═══ THE ONE CASE THAT CANNOT BE DECIDED IN CODE ═════════════════════════════
 * `processing` with an EXPIRED lease means one of two things, and the difference is
 * invisible from here:
 *   • the sender died before the provider accepted  → a resend is correct
 *   • the provider accepted and the sender died before recording → a resend DUPLICATES
 * No two-phase commit exists across an HTTP provider and Firestore, so this window is
 * unavoidable. It is therefore reported as `needs_review` and NEVER auto-claimed: the
 * requirement is that an already-delivered certificate is not emailed twice, and only an
 * operator can resolve the ambiguity (the certificate's emailHistory shows the attempt).
 */
/**
 * `resend_after_review` is the ONLY way out of `needs_review`, and it exists because the
 * alternative is a certificate that can never be emailed again.
 *
 * It is deliberately a SEPARATE intent from `resend`: an operator resending a delivered
 * certificate is routine, whereas resending one whose delivery is genuinely unknown is a
 * decision to risk a duplicate. Making them the same value would let a UI "Resend" button
 * silently take that risk. Automatic senders never use it — `send` and `retry_failed`
 * still get `needs_review` — so nothing retries an ambiguous certificate on its own.
 *
 * It is NOT a bypass: it takes the same transactional claim, so a live lease still blocks
 * it and two operators cannot both proceed.
 */
export type EmailClaimIntent = 'send' | 'retry_failed' | 'resend' | 'resend_after_review'

export type EmailClaimResult =
  | { ok: true;  certificate: Certificate }
  /** Phase 5E — `suppressed`: the organizer turned certificate emails off; recorded, nothing claimed or sent. */
  | { ok: false; reason: 'not_found' | 'not_valid' | 'busy' | 'needs_review' | 'already_sent' | 'not_failed' | 'suppressed'
    /** CERT-P4 — the event's email switch is off · this attempt was made already · too many attempts. Nothing is written. */
    | 'channel_off' | 'too_soon' | 'too_many' }

/** Phase 5E — the organizer's preference. Missing / anything but an explicit false ⇒ enabled (existing accounts). */
export function certificateEmailsDisabled(communications: unknown): boolean {
  return !!communications && typeof communications === 'object'
    && (communications as { sendCertificateEmails?: unknown }).sendCertificateEmails === false
}

/** Phase 5E — the reason recorded on a suppressed attempt and returned to whoever asked for the send. */
export const CERTIFICATE_EMAILS_DISABLED_MESSAGE =
  'Certificate emails are turned off in the organizer’s communication settings. Nothing was sent.'

export async function claimCertificateEmail(
  certificateId: string,
  opts: {
    intent: EmailClaimIntent; leaseMs: number
    /** The confirmed delivery asking: it may take one certificate once, whatever is replayed. */
    jobId?: string
    /** A resend repeated within this time is the same request again (a double click, a retried request). */
    minGapMs?: number
  },
): Promise<EmailClaimResult> {
  const ref = certificatesCol().doc(certificateId)

  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return { ok: false as const, reason: 'not_found' as const }
    const cert = snap.data() as Certificate
    // Revoked or replaced since the caller read it: there is nothing valid to deliver, whatever the intent.
    if (!certificateStands(cert)) return { ok: false as const, reason: 'not_valid' as const }

    const now   = Date.now()
    const lease = cert.emailLeaseExpiresAt instanceof Timestamp
      ? cert.emailLeaseExpiresAt.toMillis()
      : 0

    if (cert.emailStatus === 'processing') {
      // Someone is sending right now — never two senders on one certificate. This holds
      // for EVERY intent, including an operator's review decision: it is a claim, not an
      // override, so two operators can never both proceed.
      if (lease > now) return { ok: false as const, reason: 'busy' as const }
    }
    // This run already took it: whatever came of that, replaying the run sends nothing.
    if (opts.jobId && cert.emailJobId === opts.jobId) {
      return { ok: false as const, reason: cert.emailStatus === 'processing' || cert.emailStatus === 'unknown' ? 'needs_review' as const : 'already_sent' as const }
    }
    // The lease expired, or the provider never answered: delivery is genuinely unknown (see the note above). Only an
    // explicit, reviewed operator decision may take it from here; every automatic sender is turned away.
    if ((cert.emailStatus === 'processing' || cert.emailStatus === 'unknown') && opts.intent !== 'resend_after_review') {
      return { ok: false as const, reason: 'needs_review' as const }
    }

    // A delivered certificate is re-sent ONLY on an explicit operator instruction.
    if (cert.emailStatus === 'sent' || cert.emailStatus === 'delivered') {
      if (opts.intent !== 'resend' && opts.intent !== 'resend_after_review') {
        return { ok: false as const, reason: 'already_sent' as const }
      }
    }

    // Only an email that went out counts: a skip (switch or preference off) also stamps emailedAt, and must not block a resend.
    const wentOut = cert.emailStatus === 'sent' || cert.emailStatus === 'delivered' || cert.emailStatus === 'failed'
    const last = wentOut && cert.emailedAt instanceof Timestamp ? cert.emailedAt.toMillis() : 0
    if (opts.minGapMs && now - last < opts.minGapMs && (opts.intent === 'resend' || opts.intent === 'resend_after_review')) {
      return { ok: false as const, reason: 'too_soon' as const }
    }

    // "Retry failed" means exactly that — it must not sweep up never-attempted ones.
    if (opts.intent === 'retry_failed' && cert.emailStatus !== 'failed') {
      return { ok: false as const, reason: 'not_failed' as const }
    }

    const attempts = typeof cert.emailAttempts === 'number' ? cert.emailAttempts : 0
    if (attempts >= MAX_DELIVERY_ATTEMPTS) return { ok: false as const, reason: 'too_many' as const }

    // CERT-P4 — the event's own Email delivery switch: read here for the same reason as the account's, below.
    if (cert.eventId) {
      const settings = await tx.get(adminDb.collection(COLLECTIONS.SETTINGS).doc(cert.eventId))
      if (settings.exists && (settings.data() as Partial<CertificateSettings>).delivery?.email === false) return { ok: false as const, reason: 'channel_off' as const }
    }

    // ── Phase 5E · the organizer's certificate-email preference ─────────────────
    // users/{organizerUid}.communications.sendCertificateEmails — read HERE, inside the one transaction every
    // sender passes through (organizer send/resend, bulk unsent / retry-failed jobs, admin resend, a reviewed
    // resend), so no intent, retry, expired lease or review decision can send past it. Missing ⇒ enabled.
    // Explicit false ⇒ SUPPRESSED: nothing is claimed and the provider is never called. The refusals above come
    // first on purpose — they send nothing either, and a pass over them must not write.
    if (cert.organizerUid) {
      const owner = await tx.get(adminDb.collection('users').doc(cert.organizerUid))
      if (certificateEmailsDisabled(owner.exists ? owner.get('communications') : undefined)) {
        const entry: EmailHistoryEntry = {
          recipient: cert.attendeeEmail ?? '', provider: 'none', status: 'skipped',
          timestamp: new Date().toISOString(), error: CERTIFICATE_EMAILS_DISABLED_MESSAGE,
        }
        // A delivered (or review-pending) certificate keeps its status — that record stays true; the refused
        // attempt is added to its history. Anything else becomes 'skipped' (durable, and never selected by an
        // automatic sender again). A certificate already 'skipped' is left as it is (no repeated entries).
        const keepStatus = cert.emailStatus === 'sent' || cert.emailStatus === 'delivered' || cert.emailStatus === 'processing' || cert.emailStatus === 'unknown'
        if (keepStatus) tx.update(ref, { emailHistory: FieldValue.arrayUnion(entry) })
        else if (cert.emailStatus !== 'skipped') {
          tx.update(ref, {
            emailStatus: 'skipped', emailLeaseExpiresAt: null, emailedAt: FieldValue.serverTimestamp(),
            emailHistory: FieldValue.arrayUnion(entry),
          })
        }
        return { ok: false as const, reason: 'suppressed' as const }
      }
    }

    tx.update(ref, {
      emailStatus:         'processing',
      emailLeaseExpiresAt: Timestamp.fromMillis(now + opts.leaseMs),
      emailAttempts:       attempts + 1,
      emailJobId:          opts.jobId ?? null,
    })

    // The claimed shape, so the caller sends against what it actually reserved.
    return {
      ok: true as const,
      certificate: {
        ...cert,
        emailStatus:         'processing',
        emailAttempts:       attempts + 1,
      } as Certificate,
    }
  })
}

/**
 * Certificates a delivery run should target, resolved SERVER-SIDE from a scope.
 *
 * The scope — not a client-supplied id list — is what a 10,000-certificate run carries, so
 * the request body stays constant-sized. Status is filtered IN MEMORY over the existing
 * (eventId, organizerUid, generatedAt) index: `emailStatus` is unindexed, and a
 * `where('emailStatus', ...)` would also miss never-attempted certificates, which store
 * the field as null or omit it entirely.
 */
export async function listCertificatesForDelivery(
  eventId: string,
  organizerUid: string,
  scope: CertificateDeliveryScope,
  opts: { certificateIds?: string[]; pageSize?: number; cursor?: string | null } = {},
): Promise<{ certificates: Certificate[]; nextCursor: string | null; hasMore: boolean }> {
  const page = await listEventCertificatesPage(eventId, organizerUid, {
    pageSize: opts.pageSize ?? BULK_PAGE_SIZE,
    cursor:   opts.cursor ?? null,
  })

  const explicit = opts.certificateIds ? new Set(opts.certificateIds) : null
  const certificates = page.certificates.filter(c => {
    // Revoked and replaced certificates are never delivered, on any scope.
    if (!certificateStands(c)) return false
    if (scope === 'selected') return explicit ? explicit.has(c.certificateId) : false
    if (scope === 'failed')   return c.emailStatus === 'failed'
    // 'unsent' — never attempted, or attempted and failed. Deliberately excludes
    // `processing`: that certificate is either in flight or awaiting review.
    return c.emailStatus == null || c.emailStatus === 'pending' || c.emailStatus === 'failed'
  })

  return { certificates, nextCursor: page.nextCursor, hasMore: page.hasMore }
}

/**
 * Records an in-place regeneration (GA-4 S2): updates the stored file pointer +
 * template reference, stamps regeneratedAt, increments the count, and appends an
 * audit entry. The certificateId + verificationToken are UNCHANGED, so the
 * verification URL / QR / ID / public verification keep working.
 */
export async function recordCertificateRegeneration(
  certificateId: string,
  patch: {
    fileKey: string; fileSize: number; templateId: string; templateVersionId?: string
    design?: 'original' | 'current'; previousVersionId?: string | null
  },
  actorUid?: string,
): Promise<void> {
  const entry = {
    at: new Date().toISOString(), templateId: patch.templateId, actorUid: actorUid ?? null,
    ...(patch.design ? { design: patch.design, templateVersionId: patch.templateVersionId ?? null, previousVersionId: patch.previousVersionId ?? null } : {}),
  }
  await certificatesCol().doc(certificateId).update({
    // RD-CERT-ARTIFACT-01 — regeneration overwrites the CANONICAL artifact at the same
    // deterministic key, so downloads immediately serve the new render. `fileUrl` is left
    // untouched: it is the legacy pointer, and a regenerated certificate is no longer served
    // from it. Clearing it would erase provenance for records that still have one.
    fileKey:             patch.fileKey,
    fileSize:            patch.fileSize,
    templateId:          patch.templateId,
    ...(patch.templateVersionId ? { templateVersionId: patch.templateVersionId } : {}),
    regeneratedAt:       FieldValue.serverTimestamp(),
    regenerationCount:   FieldValue.increment(1),
    regenerationHistory: FieldValue.arrayUnion(entry),
    updatedAt:           FieldValue.serverTimestamp(),
  })
}

/** Increments a certificate's download counter and stamps lastDownloadedAt. */
export async function incrementCertificateDownload(certificateId: string): Promise<void> {
  await certificatesCol().doc(certificateId).update({
    downloadCount:    FieldValue.increment(1),
    lastDownloadedAt: FieldValue.serverTimestamp(),
  })
}

// ─── Bulk jobs (Phase 7 — `certificateJobs` collection) ─────────────────────────

const jobsCol = () => adminDb.collection(COLLECTIONS.JOBS)

/** Create a bulk job in `pending` state. `total` seeds the progress denominator.
 *  Delegates the generic scaffold to the shared job kernel; the certificate payload
 *  (`...input`) + schemaVersion are the feature-specific seed. */
export async function createJob(
  input: CertificateJobInput,
  total: number,
): Promise<CertificateJob> {
  return jobKernel.createJob<CertificateJob>(
    COLLECTIONS.JOBS,
    generateJobId(),
    { ...input, schemaVersion: CERTIFICATE_SCHEMA_VERSION },
    total,
  )
}

export async function getJob(jobId: string): Promise<CertificateJob | null> {
  return jobKernel.getJob<CertificateJob>(COLLECTIONS.JOBS, jobId)
}

/**
 * Non-terminal jobs across all organizers/events, for the scheduled driver.
 * `status in [pending, processing]` uses the automatic single-field index — no
 * composite index or orderBy needed.
 */
export async function listActiveJobs(limitN = 25): Promise<CertificateJob[]> {
  return jobKernel.listActiveJobs<CertificateJob>(COLLECTIONS.JOBS, limitN)
}

/** Jobs for an event, newest first (needs the certificateJobs composite index). */
export async function listJobs(
  eventId: string,
  organizerUid: string,
): Promise<CertificateJob[]> {
  const snap = await jobsCol()
    .where('organizerUid', '==', organizerUid)
    .where('eventId',      '==', eventId)
    .orderBy('createdAt', 'desc')
    .get()
  return snap.docs.map(d => d.data() as CertificateJob)
}

/** Attempts to lease a job for processing (delegates to the shared job kernel). */
export async function leaseJob(
  jobId: string,
  leaseMs: number,
): Promise<{ proceed: true; job: CertificateJob } | { proceed: false; reason: LeaseReason }> {
  return jobKernel.leaseJob<CertificateJob>(COLLECTIONS.JOBS, jobId, leaseMs)
}

/** Atomically commits one page of progress (delegates to the shared job kernel). */
export async function commitChunk(jobId: string, c: ChunkCommit): Promise<ChunkResult> {
  return jobKernel.commitChunk(COLLECTIONS.JOBS, jobId, c)
}

/** Marks a job failed (systemic error — not a per-certificate failure). */
export async function failJob(jobId: string, message: string): Promise<void> {
  return jobKernel.failJob(COLLECTIONS.JOBS, jobId, message)
}

/** Requests cancellation. No-op if already completed. Returns the resulting status. */
export async function cancelJob(jobId: string): Promise<CertificateJob['status'] | null> {
  return jobKernel.cancelJob(COLLECTIONS.JOBS, jobId)
}

// ─── Records (legacy MVP — `certificateRecords` collection) ─────────────────────

/** Load a certificate record by its public certificateId. */
export async function getCertificateById(
  certificateId: string,
): Promise<CertificateRecord | null> {
  const snap = await adminDb.collection('certificateRecords').doc(certificateId).get()
  return snap.exists ? (snap.data() as CertificateRecord) : null
}

/** Find the certificate for a specific registration (at most one). */
export async function getCertificateByRegistrationId(
  registrationId: string,
): Promise<CertificateRecord | null> {
  const snap = await adminDb
    .collection('certificateRecords')
    .where('registrationId', '==', registrationId)
    .limit(1)
    .get()
  return snap.empty ? null : (snap.docs[0].data() as CertificateRecord)
}

/** Create a new certificate record. Keyed by certificateId. */
export async function createCertificateRecord(
  record: Omit<CertificateRecord, 'issuedAt' | 'downloadCount' | 'status'>,
): Promise<void> {
  await adminDb.collection('certificateRecords').doc(record.certificateId).set({
    ...record,
    status:        'generated',
    downloadCount:  0,
    issuedAt:       FieldValue.serverTimestamp(),
  })
}

/** Atomically increment download counter. */
export async function incrementDownloadCount(certificateId: string): Promise<void> {
  await adminDb
    .collection('certificateRecords')
    .doc(certificateId)
    .update({ downloadCount: FieldValue.increment(1) })
}

/** Mark a certificate as emailed. */
export async function markCertificateEmailed(
  certificateId: string,
  success:       boolean,
): Promise<void> {
  await adminDb.collection('certificateRecords').doc(certificateId).update({
    status:      'emailed',
    emailStatus: success ? 'sent' : 'failed',
    emailedAt:   FieldValue.serverTimestamp(),
  })
}

/** All certificates for a specific event (organizer-scoped). */
export async function getCertificatesByEventId(
  eventId:     string,
  organizerUid: string,
): Promise<CertificateRecord[]> {
  const snap = await adminDb
    .collection('certificateRecords')
    .where('eventId',      '==', eventId)
    .where('organizerUid', '==', organizerUid)
    .get()
  return snap.docs.map(d => d.data() as CertificateRecord)
}

/** All certificates for an organizer (across all events), newest first in memory. */
export async function getCertificatesByOrganizerUid(
  organizerUid: string,
  limitN = 100,
): Promise<CertificateRecord[]> {
  const snap = await adminDb
    .collection('certificateRecords')
    .where('organizerUid', '==', organizerUid)
    .limit(limitN)
    .get()
  return snap.docs.map(d => d.data() as CertificateRecord)
}

// ─── RD-CERT-SCALE P2-1 · document-id paging for the ZIP worker ───────────────
//
// The ZIP worker used to read EVERY certificate for the event on EVERY chunk and slice the
// array by a numeric offset. At 10k that is 10,000 document reads per shard, and the offset
// cursor silently shifts if the selection changes size between chunks.
//
// These read ONE page, ordered by document id. Document id is chosen deliberately over
// `generatedAt`: Firestore EXCLUDES documents that lack the orderBy field, so ordering a ZIP
// by a timestamp would silently drop any legacy certificate missing it — certificates would
// vanish from the archive with no error. Every document has a name, so id ordering cannot
// skip one. It is also totally ordered, which is what makes shard boundaries exact.
//
// The cursor is the last document id of the previous page: minimal state, and resumable
// after a crash or a deployment without persisting any id array.

/** One page of an event's certificates, ordered by document id. */
export async function listEventCertificatesByIdPage(
  eventId: string,
  organizerUid: string,
  opts: { pageSize: number; cursor?: string | null },
): Promise<{ certificates: Certificate[]; nextCursor: string | null }> {
  let q = certificatesCol()
    .where('eventId',      '==', eventId)
    .where('organizerUid', '==', organizerUid)
    .orderBy(FieldPath.documentId())
  if (opts.cursor) q = q.startAfter(opts.cursor)
  const snap = await q.limit(opts.pageSize).get()
  return {
    certificates: snap.docs.map(d => d.data() as Certificate),
    nextCursor:   snap.size === opts.pageSize ? snap.docs[snap.docs.length - 1].id : null,
  }
}

/** One page of the certificates produced by ONE generation job, ordered by document id. */
export async function listJobCertificatesByIdPage(
  eventId: string,
  organizerUid: string,
  jobId: string,
  opts: { pageSize: number; cursor?: string | null },
): Promise<{ certificates: Certificate[]; nextCursor: string | null }> {
  let q = certificatesCol()
    .where('eventId',      '==', eventId)
    .where('organizerUid', '==', organizerUid)
    .where('jobId',        '==', jobId)
    .orderBy(FieldPath.documentId())
  if (opts.cursor) q = q.startAfter(opts.cursor)
  const snap = await q.limit(opts.pageSize).get()
  return {
    certificates: snap.docs.map(d => d.data() as Certificate),
    nextCursor:   snap.size === opts.pageSize ? snap.docs[snap.docs.length - 1].id : null,
  }
}
