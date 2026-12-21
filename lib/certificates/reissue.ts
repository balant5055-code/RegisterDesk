// Replacing an ISSUED certificate with a new one. Server-only.
//
//   correction — the participant's details were corrected after issue. A new certificate is made with the details as they
//                are now, in the design the old one was issued with. Refused unless something the certificate PRINTS has
//                really changed, so a free reissue can never be used for anything but a correction.
//   design     — the organizer explicitly chose the current design. Same certificate type only: a template made for
//                another type is refused, so a replacement can never become a free certificate of a new type. It is made
//                with exactly the design version the organizer previewed and approved, or not at all.
//
// Both make a NEW certificate (id, verification link, file) and mark the old one `replaced`, in one transaction
// (issueReplacement). The old record, file and history are kept; its id never becomes the new one. No credit is taken:
// the first certificate's credit covers the chain, of which only one is ever valid. Nothing is sent to anyone.

import { adminDb } from '@/lib/firebase/admin'
import { captureError } from '@/lib/monitoring/sentry'
import { getEmailAppUrl } from '@/lib/email/appUrl'
import { isServiceRestricted, ServiceRestrictedError } from '@/lib/events/serviceRestrictionGate'
import type { RegistrationDocument } from '@/lib/registrations/types'
import { deleteCertificateArtifact, uploadCertificateArtifact } from './artifact'
import { CERTIFICATE_TYPE_LABELS } from './constants'
import {
  certificateExclusion, correctedDetails, REPLACEMENT_DESIGN_CHANGED_MESSAGE, REPLACEMENT_NOT_REVIEWED_MESSAGE, type DetailChange,
} from './eligibility'
import { EventCancelledError, isEventCancelled } from './eventGate'
import { CertificateIneligibleError, CertificateServiceError, getActiveTemplate, getCertificate, getSettings, issueReplacement } from './firestore'
import { buildContext, cachedRenderAssets, formatToday, loadAttendeePhotoBytes, snapshotData } from './generate'
import { generateCertificateId, generateVerificationToken } from './id'
import { loadEventContext, participantInput } from './jobs'
import { memberCertificateInput, memberCertificateTargets } from './memberCertificates'
import { extractPlaceholders } from './placeholders'
import { programFor, usableProgramTemplates } from './programs'
import { renderCertificatePdf } from './render'
import { templateDesignIssues } from './templateValidation'
import { ensureTemplateVersion, resolveIssuedTemplate, type VersionedTemplate } from './templateVersions'
import { certificatesSwitchedOff, certificateStands, CERTIFICATES_SWITCHED_OFF_MESSAGE } from './types'
import type { Certificate, CertificateLayout, CertificateTemplateDoc, CertificateType, ReplacementKind } from './types'

/** One design version a replacement would use, as the Preview & approve step shows it. */
export interface ReplacementDesign {
  templateId: string; name: string; versionId: string; version: number; certificateType: CertificateType; count: number; issues: string[]
}

/** The design that would be used is not the version the organizer approved. Nothing was changed. */
export class DesignNotApprovedError extends CertificateServiceError {
  constructor(approved: readonly string[] | undefined) {
    super('conflict', approved?.length ? REPLACEMENT_DESIGN_CHANGED_MESSAGE : REPLACEMENT_NOT_REVIEWED_MESSAGE)
    this.name = 'DesignNotApprovedError'
  }
}

export interface ReplacementPlan {
  certificate: Certificate
  kind:        ReplacementKind
  /** What the new certificate will say differently, limited to what its design prints. */
  changes:     DetailChange[]
  template:    { name: string; version: number | null; versionId: string | null }
  /** What has to be previewed and approved first. Empty for a correction, which keeps the issued design. */
  designs:     ReplacementDesign[]
  /** A photo the attendee added themselves stays with the old certificate. */
  losesPhoto:  boolean
}

interface Prepared extends ReplacementPlan {
  design:  CertificateTemplateDoc & { versionId?: string }
  merged:  Record<string, string>
  base:    Awaited<ReturnType<typeof participantInput>>
  registrationName?: string
}

const conflict = (message: string) => new CertificateServiceError('conflict', message)

/** The variables a design really prints. */
function printedKeys(layout: CertificateLayout | null | undefined): Set<string> {
  return new Set((layout?.elements ?? []).flatMap(el => (el.type === 'text' ? extractPlaceholders(el.content) : [])))
}

async function owned(eventId: string, certificateId: string, uid: string): Promise<Certificate> {
  const c = await getCertificate(certificateId)
  if (!c || c.organizerUid !== uid || c.eventId !== eventId) throw new CertificateServiceError('not_found', 'Certificate not found')
  return c
}

/**
 * Everything that decides whether — and with what — a certificate is replaced. Makes no certificate and no file. (A design
 * never used before gets its version recorded, as before every use of it.) `pinned` — the design a bulk replacement already
 * checked for this certificate.
 */
async function prepare(cert: Certificate, kind: ReplacementKind, pinned?: VersionedTemplate | null): Promise<Prepared> {
  if (cert.status === 'replaced') throw conflict('This certificate was already replaced.')
  if (cert.status === 'revoked')  throw conflict('This certificate is revoked. Restore it before replacing it.')

  const [loaded, settings, restricted, cancelled, regSnap] = await Promise.all([
    loadEventContext(cert.organizerUid, cert.eventId), getSettings(cert.eventId), isServiceRestricted(cert.eventSlug, 'certificates'),
    isEventCancelled(cert.eventSlug), adminDb.collection('registrations').doc(cert.registrationId).get(),
  ])
  if (!loaded.ok) throw conflict('This event is not published.')
  if (restricted) throw new ServiceRestrictedError('certificates')
  if (cancelled)  throw new EventCancelledError()
  if (certificatesSwitchedOff(settings)) throw conflict(CERTIFICATES_SWITCHED_OFF_MESSAGE)

  const reg = regSnap.exists ? { ...(regSnap.data() as RegistrationDocument), id: regSnap.id } : null
  if (!reg || reg.organizerUid !== cert.organizerUid || reg.eventSlug !== loaded.ctx.eventSlug) throw new CertificateIneligibleError('not_found')
  const excluded = certificateExclusion(reg)
  if (excluded) throw new CertificateIneligibleError(excluded)

  let base = await participantInput(reg, cert, loaded.ctx)
  if (cert.memberId) {
    const member = (await memberCertificateTargets(reg.id, reg, { requireAttendance: false }))?.find(m => m.memberId === cert.memberId)
    if (!member) throw conflict('This team member is no longer on the team, so the certificate cannot be replaced.')
    base = memberCertificateInput(base, member)
  }
  if (!base.attendeeName.trim()) throw conflict('The registration has no participant name. Add it, then try again.')

  const design = kind === 'correction' ? (await resolveIssuedTemplate(cert))?.template
    : pinned !== undefined ? pinned
    : await (await currentDesigns(cert.eventId, cert.organizerUid, settings?.assignmentRules))(cert, reg)
  if (!design) {
    throw conflict(kind === 'correction'
      ? 'The design this certificate was issued with is no longer available. Use “Replace with the current design” instead.'
      : 'This event has no active certificate template.')
  }
  const issues = templateDesignIssues(design)
  if (issues.length) throw conflict(issues.join(' '))
  if (kind === 'design' && design.certificateType && design.certificateType !== cert.certificateType) {
    throw conflict(`The template “${design.name}” is for ${CERTIFICATE_TYPE_LABELS[design.certificateType]} certificates. A ${CERTIFICATE_TYPE_LABELS[cert.certificateType]} certificate cannot be replaced with another type — generate that type separately.`)
  }
  if (kind === 'design' && design.versionId && design.versionId === cert.templateVersionId) {
    throw conflict('This certificate already has the current design.')
  }

  const { changes, merged } = correctedDetails(cert.data ?? {}, buildContext(base, cert.certificateId, ''))
  const printed = printedKeys(design.layout)
  const visible = changes.filter(c => printed.has(c.key))
  if (kind === 'correction' && !visible.length) {
    throw conflict('Nothing printed on this certificate has changed. Correct the participant’s registration first, then reissue the certificate.')
  }
  return {
    certificate: cert, kind, changes: visible, design, merged, base, losesPhoto: !!cert.attendeePhotoKey,
    template: { name: design.name, version: design.version ?? null, versionId: design.versionId ?? null },
    designs: kind === 'design' && design.versionId ? [describeDesign({ ...design, versionId: design.versionId }, cert.certificateType)] : [],
    ...(cert.memberId ? {} : { registrationName: reg.attendee.name }),
  }
}

const describeDesign = (d: VersionedTemplate, certificateType: CertificateType): ReplacementDesign => ({
  templateId: d.templateId, name: d.name, versionId: d.versionId, version: d.version ?? 1, certificateType, count: 1, issues: templateDesignIssues(d),
})

/**
 * The design each participant would get today: their program's template when it issues the same type, else the active one.
 * Every template is read once, so one batch never sees two versions of it.
 */
async function currentDesigns(eventId: string, organizerUid: string, rules: Parameters<typeof programFor>[0]) {
  const [active, usable] = await Promise.all([getActiveTemplate(eventId, organizerUid), usableProgramTemplates(rules, eventId, organizerUid)])
  const versions = new Map<string, Promise<VersionedTemplate | null>>()
  return async (cert: Certificate, reg: RegistrationDocument): Promise<VersionedTemplate | null> => {
    const p = programFor(rules, reg, { templateId: active?.templateId ?? '', certificateType: cert.certificateType }, id => usable.has(id))
    const id = p.certificateType === cert.certificateType ? p.templateId : active?.templateId
    if (!id) return null
    if (!versions.has(id)) versions.set(id, ensureTemplateVersion(id))
    return versions.get(id)!
  }
}

/**
 * The designs a bulk replacement would use: what has to be approved, and the design fixed for each certificate. Certificates
 * that will be refused anyway (revoked, not eligible, another type, already in this design) need no approval; each still
 * gets its own answer from replaceCertificate.
 */
export async function planDesigns(eventId: string, certificateIds: string[], uid: string): Promise<{
  designs: ReplacementDesign[]; pinned: Map<string, VersionedTemplate | null>
}> {
  const settings = await getSettings(eventId)
  const pick = await currentDesigns(eventId, uid, settings?.assignmentRules)
  const pinned  = new Map<string, VersionedTemplate | null>()
  const designs = new Map<string, ReplacementDesign>()
  const certs = await Promise.all([...new Set(certificateIds)].map(id => getCertificate(id)))
  await Promise.all(certs.map(async cert => {
    if (!cert || cert.organizerUid !== uid || cert.eventId !== eventId || !certificateStands(cert)) return
    const snap = await adminDb.collection('registrations').doc(cert.registrationId).get()
    if (!snap.exists) return
    const reg = { ...(snap.data() as RegistrationDocument), id: snap.id }
    const design = await pick(cert, reg)
    pinned.set(cert.certificateId, design)
    if (!design || certificateExclusion(reg) || design.versionId === cert.templateVersionId) return
    if (design.certificateType && design.certificateType !== cert.certificateType) return
    const key = `${design.versionId}|${cert.certificateType}`
    const seen = designs.get(key)
    if (seen) seen.count++
    else designs.set(key, describeDesign(design, cert.certificateType))
  }))
  return { designs: [...designs.values()], pinned }
}

/** Before a bulk replacement touches anything: every design it would use is an approved version, or nothing is replaced. */
export async function pinApprovedDesigns(
  eventId: string, certificateIds: string[], uid: string, approved: readonly string[] | undefined,
): Promise<Map<string, VersionedTemplate | null>> {
  const { designs, pinned } = await planDesigns(eventId, certificateIds, uid)
  if (designs.some(d => !approved?.includes(d.versionId))) throw new DesignNotApprovedError(approved)
  return pinned
}

/** The design versions a request says the organizer approved. */
export const approvedVersions = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string').slice(0, 200) : []

/** What a replacement would do, for the confirmation dialog. */
export async function planReplacement(eventId: string, certificateId: string, uid: string, kind: ReplacementKind): Promise<ReplacementPlan> {
  const { certificate, changes, template, designs, losesPhoto } = await prepare(await owned(eventId, certificateId, uid), kind)
  return { certificate, kind, changes, template, designs, losesPhoto }
}

/**
 * Replaces one certificate. Safe to repeat: a certificate that was already replaced returns the one that took its place
 * (`created: false`) and changes nothing. A failure at any step leaves the old certificate valid.
 */
export async function replaceCertificate(args: {
  eventId: string; certificateId: string; uid: string; actorUid: string; kind: ReplacementKind; reason?: string
  /** Required for another design: the versions the organizer previewed and approved. */
  approvedVersionIds?: readonly string[]
  /** From pinApprovedDesigns, for a bulk replacement. */
  pinned?: VersionedTemplate | null
}): Promise<{ certificate: Certificate; created: boolean }> {
  const { eventId, certificateId, uid, actorUid, kind } = args
  const old = await owned(eventId, certificateId, uid)
  if (old.status === 'replaced' && old.replacedBy) {
    const now = await getCertificate(old.replacedBy)
    if (now) return { certificate: now, created: false }
  }
  const p = await prepare(old, kind, args.pinned)
  const { design, base } = p
  // The design is read once, above: what is compared here is what is drawn below, whatever happens to the template meanwhile.
  if (kind === 'design' && !(design.versionId && args.approvedVersionIds?.includes(design.versionId))) throw new DesignNotApprovedError(args.approvedVersionIds)

  const newId     = generateCertificateId()
  const context   = { ...p.merged, registrationId: old.registrationId, certificateId: newId, issueDate: formatToday() }
  const photoKey  = typeof old.data?.attendeePhotoKey === 'string' ? old.data.attendeePhotoKey : base.attendeePhotoKey
  const { templateBytes, assets } = await cachedRenderAssets(design)
  const pdf = await renderCertificatePdf({
    templateBytes, assets, context, templateType: design.templateType, dimensions: design.dimensions, layout: design.layout ?? null,
    verifyUrl: `${getEmailAppUrl()}/verify/certificate/${newId}`, attendeePhoto: await loadAttendeePhotoBytes(design.layout, photoKey),
  })

  // The file first, then the records — as for every new certificate.
  const { fileKey, fileSize } = await uploadCertificateArtifact(old.eventSlug, newId, pdf)
  try {
    const r = await issueReplacement({
      previousId: certificateId, kind, actorUid, reason: args.reason, registrationName: p.registrationName,
      changes: p.changes.map(({ label, from, to }) => ({ label, from, to })),
      input: {
        certificateId: newId, verificationToken: generateVerificationToken(), eventId, eventSlug: old.eventSlug, organizerUid: old.organizerUid,
        issuedBy: actorUid, registrationId: old.registrationId, ...(old.memberId ? { memberId: old.memberId } : {}),
        attendeeName: p.merged.participantName, attendeeEmail: base.attendeeEmail || old.attendeeEmail,
        eventName: p.merged.eventName || old.eventName, eventDate: p.merged.eventDate || old.eventDate,
        certificateType: old.certificateType, templateId: design.templateId, ...(design.versionId ? { templateVersionId: design.versionId } : {}),
        fileUrl: null, fileKey, fileSize, source: 'manual', jobId: null,
        data: { ...snapshotData(context), ...(photoKey ? { attendeePhotoKey: photoKey } : {}) },
      },
    })
    if (!r.created) {
      // Another request replaced it first: that one stands, and this file belongs to nothing.
      await deleteCertificateArtifact(fileKey)
      const winner = await getCertificate(r.replacedBy)
      if (!winner) throw conflict('This certificate was already replaced.')
      return { certificate: winner, created: false }
    }
  } catch (err) {
    // A commit can succeed although the call reports an error: the record decides, and the file goes only when it is certain
    // that nothing points at it.
    const made = await getCertificate(newId).catch(() => undefined)
    if (made) return { certificate: made, created: true }
    if (made === null) await deleteCertificateArtifact(fileKey)
    if (!(err instanceof CertificateServiceError || err instanceof CertificateIneligibleError)) {
      captureError(err, { scope: 'certificate_replacement', area: 'certificate', certificateId, eventId })
    }
    throw err
  }
  return { certificate: (await getCertificate(newId))!, created: true }
}
