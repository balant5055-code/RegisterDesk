// Immutable certificate DESIGN versions. Server-only.
//
// `certificateTemplateVersions/{templateId}_{hash}` — one document per design that was actually USED (or that an older
// certificate may depend on). It holds everything the renderer needs: the stored file, its type and dimensions, and the
// layout. No code path updates one. The id is derived from the design itself, so capturing the same design again is a
// no-op, and going back to an earlier design finds its earlier version.
//
// The builder autosaves on every pause, so a version is not written per save. It is written:
//   • when a design is first used — before a job, a single certificate or a replacement starts; and
//   • before an edit overwrites a design that existing certificates were issued from.
//
// `baselineVersionId` on the template is its FIRST captured version: the design certificates from before versioning
// (no `templateVersionId`) are rendered with.

import { createHash } from 'crypto'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { COLLECTIONS } from './constants'
import type { Certificate, CertificateTemplateDoc, CertificateTemplateVersionDoc } from './types'

type Design = Pick<CertificateTemplateDoc, 'templateType' | 'fileKey' | 'fileUrl' | 'dimensions' | 'layout'>

/** A template frozen to one version: what every render of a job or certificate uses. */
export type VersionedTemplate = CertificateTemplateDoc & { versionId: string }

const templatesCol = () => adminDb.collection(COLLECTIONS.TEMPLATES)
const versionsCol  = () => adminDb.collection(COLLECTIONS.TEMPLATE_VERSIONS)
export const templateVersionRef = (versionId: string) => versionsCol().doc(versionId)

/** Key-order-independent JSON: Firestore does not return map keys in the order they were written. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') {
    return `{${Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`
  }
  return JSON.stringify(v ?? null)
}

/** PURE — identity of a design: everything that changes what is drawn, and nothing else (not the name or status). */
export function designHash(t: Design): string {
  return createHash('sha256').update(canonical({
    templateType: t.templateType,
    file:         t.fileKey ? `key:${t.fileKey}` : `url:${t.fileUrl ?? ''}`,
    dimensions:   t.dimensions ?? null,
    layout:       t.layout ?? null,
  })).digest('hex').slice(0, 20)
}

export const templateVersionId = (templateId: string, t: Design): string => `${templateId}_${designHash(t)}`

/** The template as it was in `v`. `live` only supplies organizer-facing fields (name, status); it may be gone. */
export function frozenTemplate(v: CertificateTemplateVersionDoc, live?: CertificateTemplateDoc | null): VersionedTemplate {
  return {
    ...(live ?? {
      isActive: false, schemaVersion: 1, createdAt: v.createdAt, updatedAt: v.createdAt, createdBy: v.organizerUid,
      fileName: '', fileSize: 0, pageCount: null, name: v.name,
    }),
    templateId: v.templateId, eventId: v.eventId, organizerUid: v.organizerUid,
    templateType: v.templateType, fileKey: v.fileKey ?? null, fileUrl: v.fileUrl ?? null,
    dimensions: v.dimensions ?? null, layout: v.layout ?? undefined,
    version: v.version, versionId: v.versionId,
  }
}

/**
 * Captures the template's CURRENT design (read here, in the transaction) as a version if it is not one yet, and returns
 * the template frozen to it. Null when the template does not exist.
 */
export async function ensureTemplateVersion(templateId: string): Promise<VersionedTemplate | null> {
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(templatesCol().doc(templateId))
    const t = snap.exists ? snap.data() as CertificateTemplateDoc : null
    if (!t || typeof t.templateType !== 'string' || typeof t.organizerUid !== 'string') return null
    const captured = await txnCaptureVersion(tx, t)
    if (captured.patch) tx.update(snap.ref, captured.patch)
    return frozenTemplate(captured.version, t)
  })
}

/**
 * For a transaction that also writes the template: reads the version of `t`'s design and, when missing, creates it.
 * `patch` is what the caller must write on the template document (null ⇒ nothing). Its one read comes before any write.
 */
export async function txnCaptureVersion(
  tx: FirebaseFirestore.Transaction, t: CertificateTemplateDoc,
): Promise<{ version: CertificateTemplateVersionDoc; patch: Record<string, unknown> | null }> {
  const versionId = templateVersionId(t.templateId, t)
  const ref  = templateVersionRef(versionId)
  const have = await tx.get(ref)
  if (have.exists) {
    return { version: have.data() as CertificateTemplateVersionDoc, patch: t.baselineVersionId ? null : { baselineVersionId: versionId } }
  }
  const number = (t.versionCount ?? 0) + 1
  const doc = {
    versionId, templateId: t.templateId, eventId: t.eventId, organizerUid: t.organizerUid,
    version: number, name: t.name ?? '', templateType: t.templateType,
    ...(t.fileKey ? { fileKey: t.fileKey } : t.fileUrl ? { fileUrl: t.fileUrl } : {}),
    dimensions: t.dimensions ?? null, layout: t.layout ?? null,
  }
  tx.create(ref, { ...doc, createdAt: FieldValue.serverTimestamp() })
  return {
    version: { ...doc, createdAt: null },
    patch:   { versionCount: number, ...(t.baselineVersionId ? {} : { baselineVersionId: versionId }) },
  }
}

export async function getTemplateVersion(versionId: string): Promise<CertificateTemplateVersionDoc | null> {
  const snap = await templateVersionRef(versionId).get()
  return snap.exists ? snap.data() as CertificateTemplateVersionDoc : null
}

/** Every captured version of an event's templates (storage cleanup must keep the files and images they use). */
export async function listTemplateVersions(eventId: string, organizerUid: string): Promise<CertificateTemplateVersionDoc[]> {
  const snap = await versionsCol().where('eventId', '==', eventId).where('organizerUid', '==', organizerUid).get()
  return snap.docs.map(d => d.data() as CertificateTemplateVersionDoc)
}

/**
 * The design an ISSUED certificate belongs to — what every later render of it uses.
 *
 *   `exact: true`  the recorded version. If that document is missing the answer is null: a different design is never
 *                  substituted silently.
 *   `exact: false` a certificate from before versioning: the template's first captured design, else the template itself
 *                  (not edited since versioning began), else — as before — the event's active template.
 */
export async function resolveIssuedTemplate(
  cert: Pick<Certificate, 'templateId' | 'templateVersionId' | 'eventId' | 'organizerUid'>,
): Promise<{ template: CertificateTemplateDoc; exact: boolean } | null> {
  if (cert.templateVersionId) {
    const v = await getTemplateVersion(cert.templateVersionId)
    return v ? { template: frozenTemplate(v), exact: true } : null
  }
  const { getTemplateById, getActiveTemplate } = await import('./firestore')
  const t = (cert.templateId ? await getTemplateById(cert.templateId) : null) ?? await getActiveTemplate(cert.eventId, cert.organizerUid)
  if (!t) return null
  const baseline = t.baselineVersionId ? await getTemplateVersion(t.baselineVersionId) : null
  return { template: baseline ? frozenTemplate(baseline, t) : t, exact: false }
}

/**
 * The version a job renders with, fixed once for its whole life. New jobs carry it from the moment they are created; a
 * job created before versioning is pinned by its first chunk.
 */
export async function pinnedJobTemplate(
  job: { jobId: string; templateId: string | null; templateVersionId?: string | null },
): Promise<VersionedTemplate | null> {
  let versionId = job.templateVersionId ?? null
  if (!versionId) {
    if (!job.templateId) return null
    const current = await ensureTemplateVersion(job.templateId)
    if (!current) return null
    const ref = adminDb.collection(COLLECTIONS.JOBS).doc(job.jobId)
    versionId = await adminDb.runTransaction(async tx => {
      const pinned = (await tx.get(ref)).get('templateVersionId') as string | undefined
      if (!pinned) tx.update(ref, { templateVersionId: current.versionId })
      return pinned || current.versionId
    })
  }
  const v = await getTemplateVersion(versionId)
  return v ? frozenTemplate(v) : null
}
