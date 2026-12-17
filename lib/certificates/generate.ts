// Certificate generation engine — server-only.
// Orchestrates the full pipeline: idempotency check → generate ids/token →
// resolve placeholders → render file → upload → write the certificates record.
//
// Reused by manual single generation (Phase 5) and bulk jobs (Phase 7).

import { generateVerificationToken } from './id'
import { renderCertificatePdf }     from './render'
import {
  findCertificate,
  issueCertificateUnderClaim,
  settleFailedIssuance,
  getCertificate,
  getActiveTemplate,
  getTemplateById,
  recordCertificateRegeneration,
  reserveCertificateId,
  releaseCertificateClaim,

  recordTemplateUsage,
  assertRegistrationEligibleForCertificate,
} from './firestore'

import { reserveServiceUnits, draftIdForEventSlug } from '@/lib/licensing/serviceAllowanceLedger'
import { sendCertificateWhatsApp } from './whatsapp'
import { runAfterResponse } from '@/lib/server/afterResponse'
import { uploadCertificateArtifact, deleteCertificateArtifact } from './artifact'
import { safeFetchBytes, validateEventTemplateUrl, validateGlobalTemplateUrl } from './urlGuard'
import { loadTemplateBytes, templateSourceIdentity } from './templateAsset'
import { layoutHasAttendeePhoto }   from './attendeePhotoLayout'
import { getEmailAppUrl } from '@/lib/email/appUrl'
import { enqueueWebhook }           from '@/lib/integrations/webhooks'
import { crmRecordCertificate }     from '@/lib/crm/service'
import { captureError } from '@/lib/monitoring/sentry'
import { CERTIFICATE_CAPACITY_REQUIRED } from '@/lib/communications/capacity'
import type { PlaceholderContext, PlaceholderKey } from './placeholders'
import type {
  Certificate,
  CertificateInput,
  CertificateType,
  CertificateSource,
  CertificateTemplateDoc,
  CertificateLayout,
} from './types'

/** All the resolved data needed to fill a certificate's placeholders. */
export interface GenerateContextInput {
  eventId:       string
  eventSlug:     string
  organizerUid:  string
  eventName:     string
  eventDate:     string        // pre-formatted, e.g. "15 June 2026"
  eventLocation: string
  organizerName: string
  registrationId: string
  attendeeName:  string
  attendeeEmail: string
  ticketCode:    string
  /** Pass/ticket the attendee registered for — RegistrationDocument.passName. */
  passName:      string
  // Sports / timed-event fields (empty when not applicable)
  bibNumber:     string
  distance:      string
  finishTime:    string
  position:      string
  category:      string
  /**
   * RD-CERT-PHOTO-01 — object-storage key of the attendee photo, or undefined.
   *
   * A KEY, not bytes: every caller already has the registration in hand, so passing the key
   * costs no extra read (no N+1 in bulk), and the bytes are fetched once, here, only when
   * the template actually uses them.
   */
  attendeePhotoKey?: string
  /**
   * Team Registration 2.0 · Phase 7 — set ONLY for one team member's own certificate. `registrationId` stays the
   * parent booking (the financial and eligibility record); `attendeeName` / `ticketCode` / `attendeeEmail` are the
   * member's. The dedup tuple becomes (event, registration, type, member). Absent ⇒ exactly the individual path.
   */
  memberId?: string
}

/**
 * RD-CERT-PHOTO-01 — fetches THIS certificate's attendee photo.
 *
 * Read straight from object storage BY KEY. Never through `loadRenderAssets`, which is keyed
 * by TEMPLATE and shared across every certificate in a batch — a per-registration photo in
 * there would print one attendee's face on another's certificate.
 *
 * No URL is ever constructed and no client-supplied URL is ever accepted; the key goes
 * through the platform-storage abstraction, which applies its own safe-key guard.
 *
 * Never throws. A missing, deleted or unreadable object degrades to "no photo", which is a
 * fully valid certificate; failing issuance over a decorative image would be worse than
 * omitting it. Returns undefined when the layout has no attendeePhoto element, so an event
 * that does not use the feature performs no storage read at all.
 */
async function loadAttendeePhotoBytes(
  layout: CertificateLayout | null | undefined,
  photoKey: string | undefined,
): Promise<Uint8Array | undefined> {
  if (!photoKey) return undefined
  if (!layoutHasAttendeePhoto(layout)) return undefined
  try {
    const { storage } = await import('@/features/platform-storage')
    const res = await storage.download(photoKey)
    return new Uint8Array(res.body)
  } catch (err) {
    captureError(err, { scope: 'certificate_attendee_photo', area: 'certificate' })
    return undefined
  }
}

export interface GenerateCertificateParams {
  input:           GenerateContextInput
  certificateType: CertificateType
  source:          CertificateSource
  template:        CertificateTemplateDoc
  jobId?:          string | null
  /** Operator who triggered issuance (attribution). Defaults to the workspace
   *  owner (organizerUid) when omitted — e.g. fully automatic generation. */
  issuedBy?:       string | null
  /**
   * Auto-email control. `undefined` (default) ⇒ send iff settings.autoEmail is
   * enabled. `true`/`false` ⇒ explicit override (bulk passes the job's choice).
   */
  email?:          boolean
  /**
   * The operator's one-time choice for THIS generation: only an explicit `true` lets a newly created certificate
   * start its WhatsApp message. It can only restrict: the sender (./whatsapp) still checks the platform, the event,
   * the saved preference, STOP and the message balance.
   */
  sendWhatsApp?:   boolean
  /**
   * Pre-fetched template + asset bytes (R-5). When provided (bulk passes one
   * fetch per chunk), the engine skips fetching. Omit for single generation.
   */
  prefetched?:     RenderAssets
}

export interface GenerateCertificateResult {
  certificate: Certificate
  created:     boolean   // false when an existing certificate was returned (idempotent)
  emailed?:    boolean   // true when an email was sent as part of generation
  charged?:    boolean   // true when the wallet was debited for this certificate (GA-4 S2)
}

function formatToday(): string {
  return new Date().toLocaleDateString('en-IN', {
    day: 'numeric', month: 'long', year: 'numeric',
  })
}

export interface RenderAssets {
  templateBytes: Uint8Array
  assets:        Map<string, Uint8Array>   // image asset bytes by URL
}

/**
 * Fetches the template file plus every distinct image asset referenced by the
 * template's layout — every URL is SSRF-validated (must be a Firebase Storage
 * object inside this event's own folder) and fetched without redirect-following.
 * Bulk processing calls this ONCE per chunk and reuses the result.
 */
export async function loadRenderAssets(
  template: CertificateTemplateDoc,
  layoutOverride?: CertificateLayout | null,
): Promise<RenderAssets> {
  // A template file / asset is valid if it lives under THIS event's own prefix OR the
  // trusted admin-curated global-templates prefix (GA-6 S5 import). Both are Firebase
  // Storage URLs — SSRF-safe. Event ownership is checked first.
  const checkTemplateUrl = (url: string) => {
    const ev = validateEventTemplateUrl(url, template.organizerUid, template.eventId)
    return ev.ok ? ev : validateGlobalTemplateUrl(url)
  }

  // RD-CERT-TPL-R2 — the template's bytes come from whichever store owns them:
  // `fileKey` (R2, canonical) or the legacy `fileUrl` (Firebase, SSRF-guarded exactly as
  // before). The renderer below is unchanged and storage-agnostic — it receives bytes.
  //
  // There is deliberately NO fallback from a present `fileKey` to `fileUrl`: see
  // templateAsset.ts. Layout image assets are untouched and remain Firebase URLs.
  const templateBytes = await loadTemplateBytes(template, checkTemplateUrl)

  const assets = new Map<string, Uint8Array>()
  const elements = (layoutOverride ?? template.layout)?.elements ?? []
  const urls = new Set<string>()
  for (const el of elements) {
    if (el.type === 'image' && el.assetUrl) urls.add(el.assetUrl)
  }
  await Promise.all([...urls].map(async url => {
    // Asset fetch is best-effort: a blocked/failed asset is skipped, not fatal.
    const bytes = await safeFetchBytes(url, checkTemplateUrl(url)).catch(() => null)
    if (bytes) assets.set(url, bytes)
  }))

  return { templateBytes, assets }
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/**
 * When another request owns generation (claim already exists but the file isn't
 * written yet), wait briefly for the certificate record to appear. Returns null
 * if it never does within the window (owner still working, or it failed and
 * released the claim — a later call will regenerate).
 */
async function waitForCertificate(certificateId: string): Promise<Certificate | null> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const cert = await getCertificate(certificateId)
    if (cert) return cert
    await sleep(300)
  }
  return null
}

/** Raised when a concurrent request owns generation and it isn't ready yet. */
export class CertificateInProgressError extends Error {
  constructor() {
    super('Certificate generation is already in progress')
    this.name = 'CertificateInProgressError'
  }
}

/**
 * RD-EVENT-COMMERCE-02 / RD-COMMS-P1 — raised when the event has no certificate capacity left to
 * cover a NEW certificate (none bought, or used up). Certificates require purchased certificate
 * capacity; there is no wallet or free fallback. Nothing is rendered, stored, recorded or charged.
 */
export class CertificateAllowanceExhaustedError extends Error {
  constructor() {
    super(CERTIFICATE_CAPACITY_REQUIRED)
    this.name = 'CertificateAllowanceExhaustedError'
  }
}

/** Raised when a template carries no builder design and therefore cannot produce a certificate. */
export class CertificateTemplateNotDesignedError extends Error {
  constructor() {
    super('Certificate template must be designed before certificates can be issued.')
    this.name = 'CertificateTemplateNotDesignedError'
  }
}

/**
 * RD-CERT-2E — a template may only produce a certificate once it has a design.
 *
 * The renderer draws the layout and nothing else. Before this guard existed it fell back to a
 * built-in design that stamped the participant's name, certificate id and a QR onto the
 * artwork, so an undesigned template quietly issued certificates carrying attendee data the
 * organizer never placed. Removing that fallback fixes the wrong certificate but would turn it
 * into a BLANK one — a background with no name, no id, no verification route — which is just as
 * unusable and harder to notice.
 *
 * So issuance stops here instead, with a message that names the actual next step. Refusing to
 * issue is recoverable in one click; a blank certificate in an attendee's inbox is not.
 */
export function templateHasDesign(
  template: Pick<CertificateTemplateDoc, 'layout'>,
): boolean {
  return (template.layout?.elements?.length ?? 0) > 0
}

/** Throwing form of `templateHasDesign`, for the issuance paths. */
export function assertTemplateIsDesigned(
  template: Pick<CertificateTemplateDoc, 'layout'>,
): void {
  if (!templateHasDesign(template)) throw new CertificateTemplateNotDesignedError()
}

/** Resolves the full placeholder context for a certificate. */
function buildContext(
  input: GenerateContextInput,
  certificateId: string,
  issueDate: string,
): PlaceholderContext {
  return {
    participantName: input.attendeeName,
    eventName:       input.eventName,
    eventDate:       input.eventDate,
    eventLocation:   input.eventLocation,
    registrationId:  input.registrationId,
    ticketCode:      input.ticketCode,
    passName:        input.passName,
    certificateId,
    issueDate,
    organizerName:   input.organizerName,
    bibNumber:       input.bibNumber,
    distance:        input.distance,
    finishTime:      input.finishTime,
    position:        input.position,
    category:        input.category,
  }
}

/** Snapshot of non-empty resolved placeholder values, stored on the record. */
function snapshotData(context: PlaceholderContext): Record<string, string | number> {
  const out: Record<string, string | number> = {}
  for (const [k, v] of Object.entries(context)) {
    if (v !== '' && v !== null && v !== undefined) out[k] = v as string | number
  }
  return out
}

/**
 * Generates a single certificate. Idempotent over
 * (eventId, registrationId, certificateType): if one already exists it is
 * returned unchanged with `created: false`.
 */
export async function generateCertificate(
  params: GenerateCertificateParams,
): Promise<GenerateCertificateResult> {
  const { input, certificateType, source, template } = params
  const { eventId, registrationId } = input
  const memberId = input.memberId || null

  // 0. Eligibility gate (P7.1) — never issue to a cancelled/rejected/refunded
  //    registration. Authoritative server-side check; throws when ineligible.
  await assertRegistrationEligibleForCertificate(registrationId)

  // 1. Fast path — return an already-completed certificate (also covers any
  //    pre-claim records). Strongly consistent Firestore query.
  const existing = await findCertificate(eventId, registrationId, certificateType, memberId)
  if (existing) return { certificate: existing, created: false }

  // 1b. RD-CERT-2E — the template must actually carry a design. Placed AFTER the fast path
  //     on purpose: an already-issued certificate stays retrievable even if its template was
  //     later stripped, so a retry or a re-download never starts failing retroactively. Placed
  //     BEFORE the claim so a refusal does not burn a certificateId that then needs releasing.
  assertTemplateIsDesigned(template)

  // 2. Deterministic claim — atomically reserve the certificateId for this tuple.
  //    Only the caller that creates the claim (`owned`) proceeds to generate.
  //    Financial remediation P2-5 — the claim records the allowance ledger its unit comes from, so an
  //    interrupted issuance can be verified and its unit released by the stale-claim sweep.
  const allowanceDraftId = await draftIdForEventSlug(input.eventSlug)
  const { certificateId, owned } = await reserveCertificateId(eventId, registrationId, certificateType, { allowanceDraftId, memberId })

  if (!owned) {
    // Another request owns generation; wait briefly for its record to appear.
    const cert = await waitForCertificate(certificateId)
    if (cert) return { certificate: cert, created: false }
    throw new CertificateInProgressError()
  }

  // 2b. RD-EVENT-COMMERCE-02 — the event's prepaid certificate allowance. One unit is
  //     reserved for this certificateId BEFORE anything is rendered (so concurrent issuance can
  //     never exceed it) and released if issuance fails. The unit key is the certificateId, so a
  //     retry of the same tuple never takes a second unit.
  //     RD-COMMS-P1 — a certificate REQUIRES certificate capacity: no allowance, an exhausted one
  //     (whatever its stored policy) or no resolvable ledger ⇒ issuance is refused. The wallet
  //     (pay-as-you-go) certificate charge is retired for new issuance.
  const certUnitKey = `cert_${certificateId}`
  let fromAllowance = false
  if (allowanceDraftId) {
    const outcome = await reserveServiceUnits({ draftId: allowanceDraftId, service: 'certificates', unitKey: certUnitKey, source: source })
    fromAllowance = outcome.mode === 'allowance'
  }
  if (!fromAllowance) {
    await releaseCertificateClaim(eventId, registrationId, certificateType, memberId)
    throw new CertificateAllowanceExhaustedError()
  }

  // 3. We own generation. Any failure is SETTLED (settleFailedIssuance): the unit is released only when
  //    the claim proves no certificate was issued for it; a record that committed despite the error is
  //    the success it is; a contradiction is held for review.
  let uploadedFileKey: string | null = null
  try {
    const verificationToken = generateVerificationToken()
    const issueDate         = formatToday()
    const verifyUrl         = `${getEmailAppUrl()}/verify/certificate/${certificateId}`

    // Resolve placeholders.
    const context = buildContext(input, certificateId, issueDate)

    // Render the certificate file from the active template + its layout.
    const { templateBytes, assets } = params.prefetched ?? await loadRenderAssets(template)
    // Fetched OUTSIDE the (template-keyed, batch-shared) render assets — see
    // loadAttendeePhotoBytes. Costs nothing when the layout has no photo element.
    const attendeePhoto = await loadAttendeePhotoBytes(template.layout, input.attendeePhotoKey)
    const pdfBytes = await renderCertificatePdf({
      templateBytes,
      templateType: template.templateType,
      dimensions:   template.dimensions,
      context,
      verifyUrl,
      layout:       template.layout ?? null,
      assets,
      attendeePhoto,
    })

    // ═══ RD-CERT-ARTIFACT-01 · PERSIST THE PDF *BEFORE* THE RECORD ═══════════
    //
    // THE INVARIANT: a certificate record exists ⟹ its artifact exists. Downloads may then
    // serve stored bytes by signed URL instead of re-rendering (~155 ms of CPU each, on a
    // path that barely parallelises), which is what makes 10,000 concurrent downloads a
    // storage problem rather than a rendering queue.
    //
    // ORDER IS THE WHOLE SAFETY STORY, and it is the same ordering the certificate-photo
    // route already proves: write the object, THEN commit the reference. The two failure
    // modes are not symmetric —
    //   • an orphaned object is bounded, sweepable, and OVERWRITTEN by the next retry,
    //     because the key is deterministic;
    //   • a record pointing at bytes that are not there is a permanently broken
    //     certificate that no retry can repair, since `findCertificate` would return it
    //     and generation would never run again.
    //
    // An upload failure therefore throws to the outer catch, which releases the claim and
    // lets the item be counted failed and retried — exactly as a render failure already
    // does. No record is created, nothing is billed, and the tuple stays regenerable.
    const { fileKey, fileSize } = await uploadCertificateArtifact(
      input.eventSlug, certificateId, pdfBytes,
    )
    uploadedFileKey = fileKey

    // Persist the certificate record (new `certificates` collection).
    const certInput: CertificateInput = {
      certificateId,
      verificationToken,
      eventId,
      eventSlug:      input.eventSlug,
      organizerUid:   input.organizerUid,
      issuedBy:       params.issuedBy ?? input.organizerUid,
      registrationId,
      ...(memberId ? { memberId } : {}),   // Phase 7 — written only on a member's own certificate
      attendeeName:   input.attendeeName,
      attendeeEmail:  input.attendeeEmail,
      eventName:      input.eventName,
      eventDate:      input.eventDate,
      certificateType,
      templateId:     template.templateId,
      fileUrl:        null,      // legacy Firebase Storage field — never written any more
      fileKey,                   // the canonical artifact, already uploaded above
      fileSize,
      source,
      // RD-CERT-PHOTO-01 — the photo KEY is snapshotted with the placeholder values so a
      // later re-render reproduces the certificate AS ISSUED, exactly as every other value
      // here does. contextFromSnapshot reads only its known placeholder keys, so this extra
      // entry is inert for text rendering.
      data:           { ...snapshotData(context), ...(input.attendeePhotoKey ? { attendeePhotoKey: input.attendeePhotoKey } : {}) },
      jobId:          params.jobId ?? null,
    }
    // P2-5 — written ONLY while this tuple's claim still names this certificateId (a released, swept or
    // replaced claim refuses it), and the claim is marked issued in the same transaction. If the write
    // fails, the outer catch settles what happened before anything (the artifact included) is removed.
    const certificate: Certificate = await issueCertificateUnderClaim(certInput, certificateType)


    // RD-COMMS-P1 — every NEW certificate is covered by the event's certificate capacity (issuance
    // is refused above otherwise), so issuance never charges the communication balance. The
    // retired pay-as-you-go charge (chargeCertificate, lib/certificates/billing) is kept only for
    // its historical ledger contract; `charged` stays in the result shape for existing callers.
    const charged = false

    // RD-CERT-EMAIL-BULK — GENERATION NO LONGER SENDS EMAIL.
    //
    // Issuing a certificate and delivering it are now separate operations. Sending here
    // made delivery an invisible side effect of generation: it could not be retried
    // without regenerating, its failures were not surfaced anywhere an operator looks,
    // and at bulk scale it charged an unbounded provider wait to the generation budget.
    //
    // Delivery is an explicit action from Recipients — single (…/certificates/email) or
    // bulk (certificateEmailJobs). `settings.autoEmail` is still read there for the
    // subject and message; only the automatic TRIGGER is gone.
    //
    // `emailed` stays in the result shape (always false) so existing callers and the
    // Overview stat keep compiling and reading.
    const emailed = false

    // WhatsApp delivery (GA-4 S2) — after successful generation, and only when the operator asked for it this time.
    // Reuses the Notification/WhatsApp engine + certificate_ready template. Never throws (a
    // delivery problem must not fail generation). Scheduled with after() so it is not frozen
    // with the response (lib/server/afterResponse); outside a request it runs inline.
    // Team Registration 2.0 · Phase 7 — NOT for a member's certificate: the only phone on file is the booking's (the
    // leader's) or one the leader typed for the member — neither is a verified contact of this member
    // (lib/registrations/memberContact.memberWhatsAppDelivery). No message, no charge.
    // Final-audit H3 — member 1 is the booking holder: the booking's phone is THEIR own, so their certificate is sent to
    // it exactly as before members existed (same engine, same consent rules, same charge). No other member's is.
    if (params.sendWhatsApp === true && (!memberId || memberId === `${registrationId}_m1`)) await runAfterResponse(`certificate-whatsapp ${certificateId}`, () => sendCertificateWhatsApp({
      certificateId,
      registrationId,
      organizerUid:  input.organizerUid,
      eventSlug:     input.eventSlug,
      attendeeName:  input.attendeeName,
      eventName:     input.eventName,
    }))

    // Organizer webhook (fire-and-forget; no-op when no webhook configured).
    void enqueueWebhook(input.organizerUid, 'certificate.issued', {
      certificateId, registrationId, eventSlug: input.eventSlug, attendeeName: input.attendeeName,
    }).catch(() => {})

    // Template usage analytics (GA-6 S5) — fire-and-forget, counts one generation.
    //
    // RD-CERT-SCALE P2-4: the BULK path is excluded here and records once per completed job
    // instead (lib/certificates/jobs.ts onComplete). `usageCount` is ONE Firestore document
    // per template, and Firestore sustains ~1 write/s to a single doc — at concurrency 6 a
    // 10k run turned this fire-and-forget line into 10,000 contended writes on one hot
    // document. Manual/single issuance is unchanged: one certificate, one write.
    if (source !== 'bulk') void recordTemplateUsage(template.templateId)

    // CRM certificate activity (fire-and-forget, idempotent).
    crmRecordCertificate({
      organizerUid: input.organizerUid, email: input.attendeeEmail, name: input.attendeeName,
      certificateId, eventSlug: input.eventSlug,
    })

    return { certificate, created: true, emailed, charged }
  } catch (err) {
    // Render/upload/persist failure — alert (same helpers as payment/webhook paths).
    // Retry is unaffected: the claim is still released and the error still re-thrown.
    captureError(err, { scope: 'certificate_generation', area: 'certificate', eventId, registrationId, certificateType })
    // P2-5 — never release on the error alone (a timed-out commit may have issued the certificate):
    // decide from the records, in one transaction with the claim.
    let settled: Awaited<ReturnType<typeof settleFailedIssuance>> | 'unknown'
    try {
      settled = await settleFailedIssuance({ eventId, registrationId, certificateType, certificateId, memberId })
    } catch (e) {
      // Cannot decide now: leave the claim, the unit and the artifact exactly as they are. The stale-claim
      // sweep settles it with the same rules once the claim is old enough (fail closed — never a guess).
      captureError(e, { scope: 'certificate_generation.settle_failed', area: 'certificate', eventId, registrationId, certificateType })
      settled = 'unknown'
    }
    if (settled === 'issued') {
      // The record committed although the call reported an error: the certificate IS issued and its unit
      // is used. Nothing is released or deleted; the caller gets the certificate.
      const cert = await getCertificate(certificateId)
      if (cert) return { certificate: cert, created: true, emailed: false, charged: false }
    }
    // No certificate references the artifact (released / nothing / not ours any more) ⇒ remove it.
    // Best-effort: its key is deterministic, so a failed delete costs storage, never correctness.
    if (uploadedFileKey && (settled === 'released' || settled === 'nothing' || settled === 'not_owned')) {
      await deleteCertificateArtifact(uploadedFileKey)
    }
    throw err
  }
}

/** Rebuild the placeholder context from a certificate's stored value snapshot. */
function contextFromSnapshot(data: Record<string, string | number> | undefined, certificateId: string): PlaceholderContext {
  const g = (k: string): string => {
    const v = data?.[k]
    return v === undefined || v === null ? '' : String(v)
  }
  return {
    participantName: g('participantName'), eventName: g('eventName'), eventDate: g('eventDate'),
    eventLocation: g('eventLocation'), registrationId: g('registrationId'), ticketCode: g('ticketCode'),
    certificateId, issueDate: g('issueDate'), organizerName: g('organizerName'),
    bibNumber: g('bibNumber'), distance: g('distance'), finishTime: g('finishTime'),
    position: g('position'), category: g('category'), passName: g('passName'),
  }
}

/**
 * Regenerates an EXISTING certificate in place (GA-4 S2) — re-renders it against the
 * event's CURRENT active template (i.e. after a template/layout update) and OVERWRITES
 * the stored PDF at the same path. The certificateId + verificationToken are preserved,
 * so verification (URL / QR / public page) is unaffected, and NO duplicate record is
 * created. Revoked certificates are never regenerated. Not re-billed (already charged).
 */
/** GA-7C S2: resolve the event's active template + render assets ONCE so a batch
 *  regenerate can reuse them across every certificate (same RenderAssets cache the
 *  bulk generator uses) instead of re-fetching the template file + images per cert. */
export async function prefetchRegenAssets(
  eventId: string,
  organizerUid: string,
): Promise<{ template: CertificateTemplateDoc; render: RenderAssets } | null> {
  const template = await getActiveTemplate(eventId, organizerUid)
  if (!template) return null
  return { template, render: await loadRenderAssets(template) }
}

// ─── On-demand rendering (download path) ─────────────────────────────────────

/**
 * Template bytes are the expensive part of an on-demand render: the active template is a
 * multi-MB image fetched from Storage, identical for every attendee of an event. Without a
 * cache each download would re-fetch it, which would make on-demand rendering SLOWER than
 * streaming the stored PDF it replaces. Bounded and short-lived: a warm lambda serving a
 * download burst pays the fetch once, and a template edit is picked up within the TTL.
 */
const TEMPLATE_ASSET_TTL_MS = 5 * 60_000
const TEMPLATE_ASSET_MAX    = 8
const _assetCache = new Map<string, { at: number; assets: RenderAssets }>()

async function cachedRenderAssets(template: CertificateTemplateDoc): Promise<RenderAssets> {
  // RD-CERT-TPL-R2 — keyed on the resolved STORAGE SOURCE, not on fileUrl. A template
  // re-uploaded to R2 keeps its templateId while its bytes change; keying on the old field
  // would serve the superseded design from cache until the TTL lapsed.
  const key = `${template.templateId}:${templateSourceIdentity(template)}`
  const hit = _assetCache.get(key)
  if (hit && Date.now() - hit.at < TEMPLATE_ASSET_TTL_MS) return hit.assets

  const assets = await loadRenderAssets(template)
  // Oldest-out when full — a plain bound, not a true LRU; the working set is one template
  // per event being downloaded, so eviction pressure is negligible.
  if (_assetCache.size >= TEMPLATE_ASSET_MAX) {
    const oldest = [..._assetCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) _assetCache.delete(oldest[0])
  }
  _assetCache.set(key, { at: Date.now(), assets })
  return assets
}

/** Test seam — lets a suite assert cold-path behaviour deterministically. */
export function __clearCertificateAssetCache(): void { _assetCache.clear() }

export type OnDemandRender =
  | { ok: true;  bytes: Uint8Array; filename: string }
  | { ok: false; error: 'not_found' | 'revoked' | 'no_template' | 'render_failed' }

/**
 * Renders an EXISTING certificate to PDF bytes WITHOUT touching Storage — the canonical
 * renderer for the download endpoint.
 *
 * Faithful by construction: it reuses `renderCertificatePdf` (the same function generation
 * and regeneration use) over `contextFromSnapshot(existing.data)`, the placeholder snapshot
 * persisted at issuance. Every value on the certificate — participant name, event fields,
 * bib, finish time, position, and crucially `issueDate` — comes from that snapshot, so a
 * re-render never drifts to today's date or to changed registration data.
 *
 * Template resolution PINS to the certificate's own `templateId` when present, falling back
 * to the event's active template only for pre-templateId records. That is deliberately
 * stricter than `regenerateCertificate`, which intentionally re-renders against the CURRENT
 * active template: a download must reproduce what was issued, not adopt a later redesign.
 *
 * Does NOT upload, does NOT write the certificate record, and does NOT base64-encode.
 * Caller owns the bytes; they are garbage-collected once the response is written.
 *
 * ═══ PERSONALIZED RENDER (RD-CERT-PHOTO-02) ══════════════════════════════════
 * `attendeePhotoKeyOverride` swaps ONE input — the photo bytes — for this render only. It is
 * a RENDER-TIME override and nothing else: the certificate record, its id, status, claim,
 * verification token, issuance timestamp and `data` snapshot are all untouched, and no PDF
 * is stored. Two people downloading the same certificate id, one with a photo and one
 * without, get two different files and the SAME issued certificate.
 *
 * It is an object KEY, never a URL. The CALLER is responsible for having proved that the
 * override belongs to this certificate; this function does not authorize, it only renders —
 * the download endpoint's own authorization is unchanged and unweakened by this parameter.
 */
export async function renderCertificateOnDemand(
  certificateId: string,
  /** `withoutPhoto` wins over everything: the photo is neither read nor drawn. */
  opts?: { attendeePhotoKeyOverride?: string; withoutPhoto?: boolean },
): Promise<OnDemandRender> {
  const existing = await getCertificate(certificateId)
  if (!existing) return { ok: false, error: 'not_found' }
  if (existing.status === 'revoked') return { ok: false, error: 'revoked' }

  const template = existing.templateId
    ? (await getTemplateById(existing.templateId)) ?? await getActiveTemplate(existing.eventId, existing.organizerUid)
    : await getActiveTemplate(existing.eventId, existing.organizerUid)
  // A template stripped of its design after issuance would re-render as a bare background —
  // the same silent-blank outcome the issuance guard exists to prevent. Reported through the
  // existing `no_template` code, which every caller already handles, rather than a new one.
  if (!template || !templateHasDesign(template)) return { ok: false, error: 'no_template' }

  try {
    const { templateBytes, assets } = await cachedRenderAssets(template)
    // The photo comes from the SNAPSHOT — a download must reproduce what was issued —
    // unless the caller supplied a verified override for this one render. Either way it is
    // fetched OUTSIDE cachedRenderAssets, which is keyed by template and SHARED across
    // certificates: putting attendee bytes in there would leak one person's photo onto the
    // next person's certificate.
    const snapshotKey = typeof existing.data?.attendeePhotoKey === 'string' ? existing.data.attendeePhotoKey : undefined
    const attendeePhoto = await loadAttendeePhotoBytes(
      template.layout,
      opts?.withoutPhoto ? undefined : opts?.attendeePhotoKeyOverride || snapshotKey,
    )
    const bytes = await renderCertificatePdf({
      templateBytes,
      templateType: template.templateType,
      dimensions:   template.dimensions,
      context:      contextFromSnapshot(existing.data, certificateId),
      verifyUrl:    `${getEmailAppUrl()}/verify/certificate/${certificateId}`,
      layout:       template.layout ?? null,
      assets,
      attendeePhoto,
    })
    return { ok: true, bytes, filename: `certificate-${certificateId}.pdf` }
  } catch (err) {
    captureError(err, { scope: 'certificate_on_demand_render', area: 'certificate', certificateId })
    return { ok: false, error: 'render_failed' }
  }
}

export async function regenerateCertificate(
  certificateId: string,
  opts?: { actorUid?: string; prefetched?: { template: CertificateTemplateDoc; render: RenderAssets } },
): Promise<{ ok: true; certificate: Certificate } | { ok: false; error: string }> {
  const existing = await getCertificate(certificateId)
  if (!existing) return { ok: false, error: 'not_found' }
  if (existing.status === 'revoked') return { ok: false, error: 'revoked' }

  // GA-7C S2: reuse a caller-supplied template + render-asset cache when provided
  // (batch regenerate), falling back to a per-cert fetch for the single-cert path —
  // identical rendering either way.
  const template = opts?.prefetched?.template ?? await getActiveTemplate(existing.eventId, existing.organizerUid)
  // Same rule as the on-demand path: a regeneration must not quietly replace a good artifact
  // with a bare background.
  if (!template || !templateHasDesign(template)) return { ok: false, error: 'no_active_template' }

  const verifyUrl = `${getEmailAppUrl()}/verify/certificate/${certificateId}`
  const context   = contextFromSnapshot(existing.data, certificateId)
  const { templateBytes, assets } = opts?.prefetched?.render ?? await loadRenderAssets(template)
  // Regeneration re-renders against the CURRENT template but the SAME data — that is its
  // documented contract — so it uses the SNAPSHOTTED photo, not the live registration.
  // Without this, regenerating would silently strip the photo off a certificate that was
  // issued with one, and overwrite the stored artifact with the photo-less version.
  const attendeePhoto = await loadAttendeePhotoBytes(
    template.layout,
    typeof existing.data?.attendeePhotoKey === 'string' ? existing.data.attendeePhotoKey : undefined,
  )
  const pdfBytes = await renderCertificatePdf({
    templateBytes,
    templateType: template.templateType,
    dimensions:   template.dimensions,
    context,
    verifyUrl,
    layout:       template.layout ?? null,
    assets,
    attendeePhoto,
  })

  const { fileKey, fileSize } = await uploadCertificateArtifact(existing.eventSlug, certificateId, pdfBytes)
  await recordCertificateRegeneration(certificateId, { fileKey, fileSize, templateId: template.templateId }, opts?.actorUid)

  return { ok: true, certificate: { ...existing, fileKey, fileSize, templateId: template.templateId } }
}

// Re-export for callers that want the placeholder key type without a second import.
export type { PlaceholderKey }
