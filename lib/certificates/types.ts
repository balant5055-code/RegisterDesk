// Certificate engine types.
// Safe to import from both client and server — no SDK dependencies.

import type { Job, JobStatus, JobCounts } from '@/lib/jobs/types'
import type { DesignRequestRef } from './designAllowance'

/**
 * Certificate categories supported across every RegisterDesk event family —
 * conferences, workshops, corporate events, marathons, sports, NGOs, Rotary /
 * Lions clubs, community and fundraising events.
 *
 * Widened from the original `participation | completion` pair. The change is
 * backwards-compatible: both original members are still part of the union, so
 * existing templates and records remain valid.
 */
export type CertificateType =
  | 'participation'
  | 'completion'
  | 'achievement'
  | 'winner'
  | 'runner_up'
  | 'volunteer'
  | 'speaker'
  | 'sponsor'
  | 'custom'

/**
 * When certificate generation fires for an event. `manual` is the only trigger
 * wired today; the rest are reserved for automated generation (Phases 5 & 7)
 * and are part of the foundation so settings/data shapes stay stable.
 */
export type CertificateTrigger =
  | 'manual'        // organizer generates on demand
  | 'registration'  // immediately after a successful registration
  | 'approval'      // after the organizer approves a registration
  | 'checkin'       // after attendee check-in
  | 'event_end'     // once the event end time has passed
  | 'results'       // after results / positions are published (sports)

/** Source artefact a template is built from. */
export type TemplateType = 'pdf' | 'png' | 'jpg'

/**
 * Lifecycle status of a certificate.
 *
 * Widened from `generated | emailed` for the Phase 2 data model. Backwards
 * compatible: the MVP only ever writes `generated` / `emailed`, and the new
 * states (`pending`, `revoked`, `failed`) are additive.
 */
export type CertificateStatus =
  | 'pending'     // record exists, file not yet produced (bulk jobs)
  | 'generated'   // file is ready
  | 'emailed'     // delivered to the attendee by email
  | 'revoked'     // invalidated by the organizer (Phase 9)
  | 'replaced'    // a newer certificate (`replacedBy`) took its place: kept with its file and history, never valid again
  | 'failed'      // generation failed

/**
 * certificateTemplates/{eventId}
 *
 * One document per event. Stores organizer-configured certificate settings and
 * design. Written by the organizer via the Certificates tab.
 */
export interface CertificateTemplate {
  eventId:              string
  enabled:              boolean
  type:                 CertificateType      // participation | completion
  // Design
  title:                string               // "Certificate of Participation"
  subtitle:             string               // "This is to certify that"
  issuedBy:             string               // organization / event brand name
  signatoryName:        string
  signatoryDesignation: string
  logoUrl?:             string               // public URL for org logo image
  signatureUrl?:        string               // public URL for signature image
  backgroundUrl?:       string               // public URL for background image
  // Meta
  createdAt:            unknown              // Firestore Timestamp
  updatedAt:            unknown              // Firestore Timestamp
  createdBy:            string               // organizer uid
}

/**
 * certificateRecords/{certificateId}
 *
 * One document per generated certificate. The certificateId is the public
 * capability token used for verification and download.
 */
export interface CertificateRecord {
  certificateId:  string              // "RDC-2026-AB12CD"
  eventId:        string              // draftId (for organizer queries)
  eventSlug:      string
  registrationId: string
  organizerUid:   string              // enables per-organizer queries
  attendeeName:   string
  attendeeEmail:  string
  eventName:      string
  eventDate:      string              // human-readable, e.g. "15 June 2026"
  issuedAt:       unknown             // Firestore Timestamp
  status:         CertificateStatus
  downloadCount:  number
  emailedAt?:     unknown             // Firestore Timestamp
  emailStatus?:   'sent' | 'failed' | 'skipped'
}

/** Serialized for API responses (Timestamps → ISO strings). */
export interface SerializedCertificateRecord
  extends Omit<CertificateRecord, 'issuedAt' | 'emailedAt'> {
  issuedAt:   string
  emailedAt?: string | null
}

/** Audit actions tracked on certificate records. */
export type CertificateAuditAction = 'generated' | 'downloaded' | 'emailed'

/** Shape used to save / update a template from the organizer UI. */
export type CertificateTemplateInput = Omit<
  CertificateTemplate,
  'eventId' | 'createdAt' | 'updatedAt' | 'createdBy'
>

/** Default values for a new template. */
export function defaultTemplateInput(): CertificateTemplateInput {
  return {
    enabled:              false,
    type:                 'participation',
    title:                'Certificate of Participation',
    subtitle:             'This is to certify that',
    issuedBy:             '',
    signatoryName:        '',
    signatoryDesignation: '',
  }
}

// ─── Settings ───────────────────────────────────────────────────────────────

/**
 * certificateSettings/{eventId}
 *
 * One document per event. Holds *operational* configuration — whether
 * certificates are enabled, how/when they are generated, what the public
 * verification page reveals, auto-email behaviour, and download rules.
 *
 * Kept separate from the template (which holds *design*) so an organizer can
 * change operational behaviour without touching the design, and vice-versa.
 * `activeTemplateId` is the link between the two (Phase 4 selects the active
 * template; until then it may be null and the per-event template is used).
 */
export interface CertificateSettings {
  eventId:          string
  enabled:          boolean
  /**
   * Set when an organizer saves the Enable switch. Before this field existed the switch did nothing and every event was
   * created with `enabled: false`, so `false` counts as OFF only together with it (certificatesSwitchedOff).
   */
  enabledSetByOrganizer?: boolean
  defaultType:      CertificateType
  trigger:          CertificateTrigger
  activeTemplateId: string | null      // certificateTemplates doc id, or null

  /**
   * Certificate PROGRAMS assignment (GA-6 S3). Ordered, deterministic rules mapping a
   * participant to a program (template). Optional + additive — when empty/absent, the
   * active template + defaultType are used (single-template events are unchanged).
   */
  assignmentRules?: import('./assignment').AssignmentRule[]

  /** Public verification page (Phase 6) — which fields are shown. */
  verification: {
    enabled:             boolean
    showParticipantName: boolean
    showEventName:       boolean
    showIssueDate:       boolean
    showCertificateType: boolean
  }

  /** Automatic email delivery (Phase 8). Subject/message support placeholders. */
  autoEmail: {
    enabled: boolean
    subject: string
    message: string
  }

  /** The organizer's email switch for this event. Absent ⇒ on. WhatsApp's is the event's `certificateReady` preference. */
  delivery?: { email: boolean }

  /** Download access rules (Phase 5/8). */
  download: {
    enabled:             boolean
    requireVerification: boolean   // require token match before serving the file
    allowAttendee:       boolean   // attendees may self-download their certificate
  }

  createdAt: unknown   // Firestore Timestamp
  updatedAt: unknown   // Firestore Timestamp
  updatedBy: string    // organizer uid
}

/** Shape used to save / update settings from the organizer UI (Phase 3). */
export type CertificateSettingsInput = Omit<
  CertificateSettings,
  'eventId' | 'createdAt' | 'updatedAt' | 'updatedBy'
>

/** Safe defaults for an event that has never configured certificates. */
export function defaultCertificateSettings(): CertificateSettingsInput {
  return {
    enabled:          false,
    defaultType:      'participation',
    trigger:          'manual',
    activeTemplateId: null,
    verification: {
      enabled:             true,
      showParticipantName: true,
      showEventName:       true,
      showIssueDate:       true,
      showCertificateType: true,
    },
    autoEmail: {
      enabled: false,
      subject: 'Your certificate for {{eventName}}',
      // RD-CERT-EMAIL-02 — THIS is the copy recipients actually get. `emailCertificate`
      // resolves `auto.message` first and only falls back to its own constant when an
      // organizer has blanked this, so wording fixed only there would never be seen.
      //
      // The previous text ("verify it any time using the QR code or the link on the
      // certificate") described the old flow, where the certificate arrived as an
      // attachment. It arrives as a link to the Certificate Center now, so the copy names
      // the steps that are actually waiting there.
      message:
        'Hi {{participantName}},\n\n' +
        'Your certificate for {{eventName}} is ready. Click below to verify your ' +
        'details, upload your photo, and download your certificate.\n\n' +
        'Certificate ID: {{certificateId}}',
    },
    download: {
      enabled:             true,
      requireVerification: false,
      allowAttendee:       true,
    },
  }
}

/**
 * A partial settings update (Phase 3 PATCH). Top-level scalars and each nested
 * group may be partially supplied; absent fields are left unchanged by
 * `mergeCertificateSettings`.
 */
export interface CertificateSettingsPatch {
  enabled?:          boolean
  defaultType?:      CertificateType
  trigger?:          CertificateTrigger
  activeTemplateId?: string | null
  verification?:     Partial<CertificateSettings['verification']>
  autoEmail?:        Partial<CertificateSettings['autoEmail']>
  download?:         Partial<CertificateSettings['download']>
  delivery?:         { email: boolean }
  assignmentRules?:  import('./assignment').AssignmentRule[]
}

/**
 * Deep-merges a validated patch onto a base settings value, returning a
 * complete `CertificateSettingsInput`. Pure — nested groups are merged
 * key-by-key so unspecified siblings are preserved.
 */
export function mergeCertificateSettings(
  base:  CertificateSettingsInput,
  patch: CertificateSettingsPatch,
): CertificateSettingsInput {
  return {
    enabled:          patch.enabled          ?? base.enabled,
    ...(patch.enabled !== undefined || base.enabledSetByOrganizer ? { enabledSetByOrganizer: true } : {}),
    defaultType:      patch.defaultType      ?? base.defaultType,
    trigger:          patch.trigger          ?? base.trigger,
    activeTemplateId: patch.activeTemplateId !== undefined ? patch.activeTemplateId : base.activeTemplateId,
    verification: { ...base.verification, ...patch.verification },
    autoEmail:    { ...base.autoEmail,    ...patch.autoEmail },
    download:     { ...base.download,     ...patch.download },
    ...(patch.delivery ?? base.delivery ? { delivery: patch.delivery ?? base.delivery } : {}),
    // Only include the key when a value exists (Firestore rejects `undefined`).
    ...(patch.assignmentRules !== undefined || base.assignmentRules !== undefined
      ? { assignmentRules: patch.assignmentRules ?? base.assignmentRules ?? [] }
      : {}),
  }
}

/** True only when an organizer switched certificates off for this event (see `enabledSetByOrganizer`). */
export function certificatesSwitchedOff(s: Pick<CertificateSettings, 'enabled' | 'enabledSetByOrganizer'> | null | undefined): boolean {
  return !!s && s.enabled === false && s.enabledSetByOrganizer === true
}

/** The ONE wording, wherever generation is refused because the organizer switched certificates off: the API (409),
 *  the eligibility review, reissue, a stopped run, Issue & Bulk and the check-in bulk bar. */
export const CERTIFICATES_SWITCHED_OFF_MESSAGE =
  'Certificates are currently disabled for this event. Please enable Certificates in Settings to generate new certificates.'

/** Strips server-managed metadata from a stored settings doc back to its input shape. */
export function settingsToInput(settings: CertificateSettings): CertificateSettingsInput {
  const { eventId: _e, createdAt: _c, updatedAt: _u, updatedBy: _b, ...input } = settings
  void _e; void _c; void _u; void _b
  return input
}

// ════════════════════════════════════════════════════════════════════════════
// PHASE 2 — FINAL DATA MODEL
//
// These are the canonical models for the enterprise certificate system. They
// live alongside the MVP models above (`CertificateTemplate`, `CertificateRecord`)
// which remain fully operational — see the compatibility notes per model.
//
// Collections (see lib/certificates/constants.ts → COLLECTIONS):
//   certificates        → Certificate          (keyed by certificateId)
//   certificateTemplates→ CertificateTemplateDoc(keyed by templateId)
//   certificateJobs     → CertificateJob        (keyed by jobId)
//
// All interfaces here are SDK-free (importable from client + server). Firestore
// `Timestamp` fields are typed `unknown`; use the serialize helpers below for
// API responses.
// ════════════════════════════════════════════════════════════════════════════

/** How a certificate came to be generated. */
export type CertificateSource = CertificateTrigger | 'bulk'

/**
 * Per-send email delivery status for a certificate (Phase 8).
 *
 * `processing` (RD-CERT-EMAIL-IDEMPOTENCY) is a CLAIM, not a report: exactly one sender
 * may hold it, and it is taken inside a transaction BEFORE the provider is called. It ends
 * when `recordCertificateEmail` writes `sent`/`failed`.
 *
 * A `processing` certificate whose lease has expired is the one state the system cannot
 * resolve on its own — see claimCertificateEmail.
 */
export type CertificateEmailStatus = 'pending' | 'processing' | 'sent' | 'delivered' | 'failed'
  /**
   * Phase 5E — SUPPRESSED: the organizer turned certificate emails off
   * (users/{uid}.communications.sendCertificateEmails === false). Nothing was sent. Terminal for every
   * automatic sender (bulk "unsent" / "retry failed" never select it), so re-enabling the preference never
   * resends it on its own; only an explicit Send / Resend may, once the preference allows it.
   */
  | 'skipped'
  /** The provider gave no definite answer: it may have arrived. Only the organizer's reviewed decision sends it again. */
  | 'unknown'

/** The WhatsApp channel of a certificate. `processing` is a claim with a lease, exactly as for email. */
export type CertificateWhatsAppStatus = 'processing' | 'sent' | 'delivered' | 'failed' | 'unknown'

/**
 * Which certificates a delivery run targets. Resolved SERVER-SIDE from this scope — the
 * client never supplies a recipient list, so a 10,000-certificate run is a stored scope
 * rather than 10,000 ids in a request body.
 */
export type CertificateDeliveryScope = 'unsent' | 'failed' | 'selected'

/** Supported revocation reasons (Phase 9). `other` requires a customReason. */
export type RevocationReason =
  | 'duplicate'
  | 'incorrect_result'
  | 'fraudulent_registration'
  | 'participant_disqualified'
  | 'administrative_error'
  | 'requested_by_organizer'
  | 'other'

/** 'correction' — the participant's details were corrected. 'design' — the organizer chose another design. */
export type ReplacementKind = 'correction' | 'design'

export type CertificateHistoryAction = 'issued' | 'reissued' | 'design_replaced' | 'revoked' | 'restored' | 'deleted'
  /** The design replacement allowance (lib/certificates/designAllowance.ts): a request for the 3rd one, and its decision. */
  | 'design_replacement_requested' | 'design_replacement_approved' | 'design_replacement_rejected'

/** certificateHistory — one lifecycle change (lib/certificates/history.ts). Organizer-only; never shown publicly. */
export interface CertificateHistoryEntry {
  action:            CertificateHistoryAction
  certificateId:     string
  /** The first certificate of its chain of replacements: the one whose credit covers them all. */
  rootCertificateId: string
  /** On a replacement: the certificate it took the place of. */
  previousCertificateId?: string
  /** On a design update in place: the design version the certificate had before. */
  previousTemplateVersionId?: string | null
  eventId:           string
  organizerUid:      string
  registrationId:    string
  memberId?:         string
  certificateType:   CertificateType
  participantName:   string
  actorUid:          string | null
  reason?:           string
  changes?:          { label: string; from: string; to: string }[]
  templateVersionId?: string
  jobId?:            string
  /** On a design replacement request or its decision: the request (certificateReplacementRequests). */
  requestId?:        string
  at:                unknown            // Firestore Timestamp (server time)
}

/** Append-only audit entry for a revoke / restore action. */
export interface RevocationHistoryEntry {
  action:       'revoked' | 'restored'
  by:           string            // organizer uid
  at:           string            // ISO 8601 (array-safe — not a Firestore Timestamp)
  reason?:      RevocationReason   // present on `revoked`
  customReason?: string            // present when reason === 'other'
}

/** One entry in a certificate's email delivery history. */
export interface EmailHistoryEntry {
  recipient:  string
  provider:   string            // e.g. "ses"; 'none' for a suppressed attempt (Phase 5E)
  status:     'sent' | 'delivered' | 'failed' | 'skipped' | 'unknown'
  timestamp:  string            // ISO 8601 (array-safe — not a Firestore Timestamp)
  messageId?: string
  error?:     string
  /** Who started the attempt. Absent on a report from the provider and on entries from before it was recorded. */
  actorUid?:  string
  jobId?:     string
}

/** One entry in a certificate's WhatsApp delivery history. No phone number: only its last digits. */
export interface WhatsAppHistoryEntry {
  recipient:  string            // "…1234"
  status:     'sent' | 'delivered' | 'failed' | 'unknown'
  timestamp:  string
  messageId?: string
  error?:     string
  actorUid?:  string
  jobId?:     string
}

/** Schema version stamped on every new-model document, for safe migrations. */
export const CERTIFICATE_SCHEMA_VERSION = 1

// ─── certificateEmailJobs/{jobId} ─────────────────────────────────────────────

/**
 * RD-CERT-EMAIL-BULK — an asynchronous bulk EMAIL DELIVERY job.
 *
 * Separate from CertificateJob (generation) because generation no longer sends email at
 * all: the two have different scopes, different outcomes and different counts, and sharing
 * one document would make `counts` mean two things on two screens.
 *
 * Control fields (jobId/organizerUid/createdBy/status/counts/cursor/lockedUntil/timestamps)
 * are INHERITED from the shared kernel Job — this adds only what delivery needs.
 */
export interface CertificateEmailJob extends Job {
  eventId:   string
  scopeType: CertificateDeliveryScope
  /**
   * Explicit targets for `selected` ONLY; null for `unsent`/`failed`.
   *
   * "Select all matching" therefore persists ZERO ids — the scope IS the selection, so a
   * 10,000-certificate run carries a constant-size payload and is re-resolved server-side
   * on every chunk.
   */
  certificateIds: string[] | null
  /**
   * CERT-P4 — a delivery the organizer confirmed: exactly the certificates (and the channels of each) that were counted
   * on the confirmation, stored apart from this document. A certificate made later is never part of it. Absent ⇒ a job
   * from before, resolved from its scope.
   */
  targetSet?:    string
  channels?:     { email: boolean; whatsapp: boolean }
  /** How many messages the organizer confirmed, per channel. */
  confirmed?:    { email: number; whatsapp: number }
  /** Per channel outcome, added up with the progress: email_sent, whatsapp_failed, … (lib/jobs/kernel commitChunk). */
  results?:      Record<string, number>
  /**
   * Certificates whose previous delivery outcome is UNKNOWN (claimed, then the worker died
   * before recording). Counted separately because it is neither a success nor a failure:
   * it is the one state that needs a human decision, and it must never be auto-retried.
   * Rare by construction, so incrementing it per occurrence costs nothing at scale.
   */
  needsReview:   number
  schemaVersion: number
}

/** Shape used to enqueue a delivery job; the server fills id/status/counts/timestamps. */
export type CertificateEmailJobInput = Pick<CertificateEmailJob,
  'eventId' | 'organizerUid' | 'createdBy' | 'scopeType' | 'certificateIds' | 'targetSet' | 'channels' | 'confirmed'
>

/** Serialized for API responses (Timestamps → ISO strings). */
export interface SerializedCertificateEmailJob
  extends Omit<CertificateEmailJob, 'createdAt' | 'startedAt' | 'updatedAt' | 'completedAt'> {
  createdAt:   string | null
  startedAt:   string | null
  updatedAt:   string | null
  completedAt: string | null
}

export function serializeCertificateEmailJob(j: CertificateEmailJob): SerializedCertificateEmailJob {
  return {
    ...j,
    createdAt:   toIsoString(j.createdAt),
    startedAt:   toIsoString(j.startedAt),
    updatedAt:   toIsoString(j.updatedAt),
    completedAt: toIsoString(j.completedAt),
  }
}

// ─── certificates/{certificateId} ─────────────────────────────────────────────

/**
 * A single generated certificate.
 *
 * Supersedes the MVP `CertificateRecord`. New fields vs the MVP:
 *   verificationToken, certificateType, templateId, fileUrl, fileSize, source,
 *   data (placeholder snapshot for sports/timed vars), revokedAt/By/reason,
 *   jobId, schemaVersion, legacy.
 *
 * No data is migrated in Phase 2 — existing records stay in `certificateRecords`
 * and are read through `legacyRecordToCertificate()` when a unified view is
 * needed.
 */
export interface Certificate {
  certificateId:     string               // public ID, e.g. "RDC-2026-AB12CD"
  verificationToken: string | null        // private capability token (Phase 5)
  eventId:           string               // draftId — organizer/event queries
  eventSlug:         string
  organizerUid:      string
  /** Operator who issued this certificate (attribution). Optional — null/absent
   *  for auto-generated and pre-attribution historical records. */
  issuedBy?:         string | null
  registrationId:    string
  /**
   * Team Registration 2.0 · Phase 7 — set ONLY on one team member's own certificate (registrationMembers/{memberId});
   * `registrationId` is then the parent booking. Absent on every individual / booking-level certificate.
   */
  memberId?:         string
  attendeeName:      string
  attendeeEmail:     string
  eventName:         string
  eventDate:         string               // human-readable, e.g. "15 June 2026"
  certificateType:   CertificateType
  templateId:        string | null        // CertificateTemplateDoc used, if any
  /** The exact immutable design it was issued with (templateVersions.ts). Absent on certificates from before versioning. */
  templateVersionId?: string | null
  /** LEGACY stored asset — a Firebase Storage download URL from the pre-R2 pipeline. */
  fileUrl:           string | null
  /** RD-CERT-ARTIFACT-01 — the canonical PDF's object KEY in platform storage. A KEY,
   *  never a URL: signed URLs expire. `null` ⇒ no persisted artifact (legacy/MVP), which
   *  remains downloadable through the on-demand render fallback. */
  fileKey:           string | null
  fileSize:          number | null        // bytes, when stored
  status:            CertificateStatus
  source:            CertificateSource
  /** Snapshot of placeholder values at generation time (bib, distance, etc.). */
  data:              Record<string, string | number>
  downloadCount:     number
  lastDownloadedAt:  unknown | null       // Firestore Timestamp (Phase 8)
  emailStatus:       CertificateEmailStatus | null
  emailHistory?:     EmailHistoryEntry[]  // append-only delivery log (Phase 8)
  /**
   * RD-CERT-EMAIL-IDEMPOTENCY — expiry of the `processing` claim. Present ONLY while a
   * sender holds the claim; it is what separates "a worker is sending this right now"
   * from "a worker died mid-send". Absent/null ⇒ no claim is held.
   */
  emailLeaseExpiresAt?: unknown | null    // Firestore Timestamp
  /** Delivery attempts made, including the one in flight. Bounds retry loops. */
  emailAttempts?:    number
  /** The provider's id of the latest email: how its delivery report finds this certificate. */
  emailMessageId?:   string | null
  /** The delivery run that last claimed this channel. One run never sends one certificate twice. */
  emailJobId?:       string | null
  // ── WhatsApp: the same shape, independent of email. Absent ⇒ never sent by a delivery (null on new certificates). ──
  whatsappStatus?:   CertificateWhatsAppStatus | null
  whatsappHistory?:  WhatsAppHistoryEntry[]
  whatsappLeaseExpiresAt?: unknown | null
  whatsappAttempts?: number
  whatsappAt?:       unknown | null       // Firestore Timestamp — the latest change of state
  whatsappMessageId?: string | null
  whatsappJobId?:    string | null
  /** The message allowance record of the latest attempt (lib/whatsapp/funding). */
  whatsappUnitKey?:  string | null
  generatedAt:       unknown              // Firestore Timestamp
  emailedAt:         unknown | null
  revokedAt:         unknown | null       // Phase 9
  revokedBy:         string | null        // organizer uid
  revokeReason:      string | null        // resolved human-readable reason text
  revocationHistory?: RevocationHistoryEntry[]   // append-only revoke/restore log
  jobId:             string | null        // owning bulk job (Phase 7), if any
  // ── Replacement (lib/certificates/reissue.ts). Both ends are written in one transaction. ──
  /** On a replaced certificate: the one that took its place. */
  replacedBy?:       string
  replacedAt?:       unknown              // Firestore Timestamp
  /** On a replacement: the certificate it took the place of. */
  replaces?:         string
  replacementKind?:  ReplacementKind
  /** On a replacement: the first certificate of the chain. ITS credit covers every replacement after it. */
  rootCertificateId?: string
  /**
   * RD-CERT-PHOTO-04 — the attendee photo PERSISTED against this certificate.
   *
   * Server-written only, derived from the certificate record; never a browser-supplied key.
   * Distinct from `registration.attendeePhotoKey`, which remains the attendee portal's
   * permanent photo and is untouched by the public Certificate Center. Absent ⇒ no photo,
   * and the certificate renders exactly as it always did.
   */
  attendeePhotoKey?: string
  /**
   * An in-place design update in progress (lib/certificates/reissue.ts): one writer per certificate at a time. It expires by
   * itself, so a request that died midway never blocks the certificate. Server-only; never sent to a browser.
   */
  designUpdateLock?: { owner: string; untilMs: number } | null
  /** The last in-place design update that was saved: lets a request whose answer was lost see that it succeeded. Server-only. */
  designUpdateId?:   string
  /**
   * The design replacement allowance (lib/certificates/designAllowance.ts). Server-written only, in the same transactions
   * as the replacement (commitDesignUpdate) and the Super Admin decision (replacementRequests.ts). Absent ⇒ 0 / none.
   *   designReplacements — in-place design replacements saved; designReplacementGrants — approved extra ones;
   *   designReplacementRequest — the latest approval request, for the organizer's view.
   */
  designReplacements?:       number
  designReplacementGrants?:  number
  designReplacementRequest?: DesignRequestRef | null
  schemaVersion:     number
  /** True only when this object was adapted from a legacy certificateRecord. */
  legacy?:           boolean
}

/** A certificate that can be downloaded, delivered and verified: neither revoked nor replaced by a newer one. */
export const certificateStands = (c: { status?: unknown }): boolean => c.status !== 'revoked' && c.status !== 'replaced'

/** Fields required to create a certificate; the rest are defaulted server-side. */
export type CertificateInput = Pick<Certificate,
  | 'certificateId' | 'verificationToken' | 'eventId' | 'eventSlug'
  | 'organizerUid' | 'issuedBy' | 'registrationId' | 'attendeeName' | 'attendeeEmail'
  | 'eventName' | 'eventDate' | 'certificateType' | 'templateId'
  | 'fileUrl' | 'fileKey' | 'fileSize' | 'source' | 'data' | 'jobId' | 'memberId' | 'templateVersionId'
>

/**
 * Serialized for API responses (Timestamps → ISO strings). WITHOUT `verificationToken`: it is the attendee's permanent
 * download key and never expires, so a team member who received it would keep access after leaving the team.
 */
export interface SerializedCertificate
  extends Omit<Certificate,
    'verificationToken' | 'generatedAt' | 'emailedAt' | 'revokedAt' | 'replacedAt' | 'lastDownloadedAt' | 'emailLeaseExpiresAt' | 'whatsappLeaseExpiresAt' | 'whatsappAt' | 'whatsappUnitKey'> {
  generatedAt:      string | null
  replacedAt?:      string | null
  emailedAt:        string | null
  revokedAt:        string | null
  lastDownloadedAt: string | null
  emailLeaseExpiresAt: string | null
  whatsappLeaseExpiresAt?: string | null
  whatsappAt?:      string | null
}

// ─── certificateTemplates/{templateId} ────────────────────────────────────────

export interface CertificateDimensions {
  width:  number
  height: number
  unit:   'pt' | 'px'
}

// ─── Layout (Phase 10 — drag-and-drop builder design) ─────────────────────────
//
// A layout is resolution-independent: positions and sizes are stored as
// FRACTIONS [0,1] of the reference canvas, with a TOP-LEFT origin (matching the
// builder UI). The renderer maps these onto the actual output and flips the
// origin for pdf-lib. fontSizeFrac is a fraction of canvas height so text scales
// with the canvas. The renderer is forward-tolerant: unknown element types are
// skipped, so the format can evolve safely.

/** Builder-selectable font families (mapped to embedded/standard fonts at render). */
export type FontFamily = 'helvetica' | 'times' | 'courier'

export type LayoutElementType = 'text' | 'image' | 'qr' | 'line'

export interface BaseLayoutElement {
  id:        string
  type:      LayoutElementType
  zIndex:    number
  x:         number            // [0,1] of canvas width  (top-left origin)
  y:         number            // [0,1] of canvas height (top-left origin)
  width?:    number            // [0,1] of canvas width  (box for wrap/fit/align)
  height?:   number            // [0,1] of canvas height
  rotation?: number            // degrees, clockwise
  opacity?:  number            // [0,1]
}

export interface TextLayoutElement extends BaseLayoutElement {
  type:        'text'
  content:     string                       // may contain {{placeholder}} tokens
  fontFamily:  FontFamily
  fontSizeFrac: number                      // (0,1] fraction of canvas height
  weight:      'normal' | 'bold'
  italic?:     boolean
  color:       string                       // #RRGGBB
  align:       'left' | 'center' | 'right'
}

/** Semantic role of an image element — drives the builder's upload slots / labels. */
export type ImageRole = 'image' | 'logo' | 'signature' | 'seal'

/**
 * WHERE an image element's bytes come from. Deliberately separate from `role`, which is
 * semantic (logo / signature / seal) and drives labels only.
 *
 *   'static'        — the organizer's uploaded asset at `assetUrl` (the only behaviour that
 *                     existed before RD-CERT-PHOTO-01).
 *   'attendeePhoto' — the attendee's own uploaded photo, resolved PER CERTIFICATE at render
 *                     time from the registration's `attendeePhotoKey`. `assetUrl` is the
 *                     empty string for these: there is no design-time URL to store.
 *
 * ABSENT ⇒ 'static'. Every template saved before this field existed therefore behaves
 * exactly as it always did, with no migration and no layout-version bump.
 */
export type ImageSource = 'static' | 'attendeePhoto'

export interface ImageLayoutElement extends BaseLayoutElement {
  type:     'image'
  /** Must live in the project's Storage bucket. EMPTY for `source: 'attendeePhoto'`, which
   *  has no design-time asset — see ImageSource. */
  assetUrl: string
  fit:      'contain' | 'cover'
  role?:    ImageRole                       // logo / signature / seal / generic image
  source?:  ImageSource                     // absent ⇒ 'static'
}

export interface QrLayoutElement extends BaseLayoutElement {
  type:       'qr'
  source:     'verify'                      // QR encodes the verification URL
  darkColor?: string                        // #RRGGBB (default near-black)
}

export interface LineLayoutElement extends BaseLayoutElement {
  type:      'line'
  color:     string                         // #RRGGBB
  thickness: number                         // [0,1] fraction of canvas height
}

export type LayoutElement =
  | TextLayoutElement
  | ImageLayoutElement
  | QrLayoutElement
  | LineLayoutElement

export interface CertificateLayout {
  version:  number
  canvas:   CertificateDimensions           // reference canvas (= template dimensions)
  elements: LayoutElement[]                 // drawn in ascending zIndex order
}

/**
 * An uploaded certificate template (PDF / PNG / JPG) with its metadata.
 *
 * IMPORTANT — coexistence with the MVP: the MVP also uses the
 * `certificateTemplates` collection, but stores ONE design-config document per
 * event keyed by eventId (the `CertificateTemplate` interface above, which has
 * no `templateId`/`fileUrl`/`templateType`). New file-based templates are keyed
 * by a random `templateId` and always carry `templateId` + `templateType`, so
 * the two never collide by key and can be told apart by field presence.
 * The MVP's `getTemplate(eventId)` only reads the eventId-keyed doc and is
 * unaffected. Phase 4 owns multi-template management and the single-active rule.
 */
/** Template lifecycle status (GA-6 S5). Absent on legacy templates ⇒ treated as 'published'. */
export type CertificateTemplateStatus = 'draft' | 'published' | 'archived'
export const CERTIFICATE_TEMPLATE_STATUSES: readonly CertificateTemplateStatus[] = ['draft', 'published', 'archived']

export interface CertificateTemplateDoc {
  templateId:    string
  eventId:       string
  organizerUid:  string
  name:          string                   // organizer-facing label
  templateType:  TemplateType             // pdf | png | jpg
  /**
   * RD-CERT-TPL-R2 — the CANONICAL template object key in platform storage (R2).
   * A KEY, never a URL: signed URLs expire. Present on every template uploaded after the
   * migration; absent on legacy records.
   */
  fileKey?:      string | null
  /**
   * LEGACY Firebase Storage download URL. Required on pre-migration records and still the
   * only source for them; `null`/absent on new R2 templates. When BOTH are present,
   * `fileKey` wins — see loadTemplateBytes.
   */
  fileUrl?:      string | null
  fileName:      string
  fileSize:      number                    // bytes
  dimensions:    CertificateDimensions | null
  pageCount:     number | null             // PDFs; null for images
  isActive:      boolean                   // at most one active per event (Phase 4)
  // Program metadata (GA-6 S3) — a template doubles as a certificate PROGRAM. Optional
  // + additive; absent for legacy templates (they simply have no declared type/desc).
  certificateType?:    CertificateType      // the type/label this program issues
  programDescription?: string
  // Governance metadata (GA-6 S5) — all optional + additive. Legacy templates have
  // none and behave exactly as before (status defaults to 'published' when absent).
  status?:       CertificateTemplateStatus  // draft | published | archived
  category?:     string
  tags?:         string[]
  visibility?:   'private' | 'shared'        // 'shared' = discoverable by the workspace's team
  favorite?:     boolean
  usageCount?:   number                      // times a certificate was generated from it
  lastUsedAt?:   unknown                     // Firestore Timestamp
  thumbnailUrl?: string
  version?:      number                      // the version number, on a template frozen to one (templateVersions.ts)
  /** Set only on a template frozen to one version; never stored on the template document. */
  versionId?:    string
  versionCount?: number                      // how many versions of this template exist
  /** The first captured design: what certificates from before versioning are rendered with. */
  baselineVersionId?: string
  layout?:       CertificateLayout         // builder design (Phase 10); default layout used when absent
  layoutUpdatedAt?: unknown                // Firestore Timestamp — last layout save
  schemaVersion: number
  createdAt:     unknown                   // Firestore Timestamp
  updatedAt:     unknown                   // Firestore Timestamp
  createdBy:     string                    // organizer uid
}

/** certificateTemplateVersions/{versionId} — one immutable design. Written once, never updated (templateVersions.ts). */
export interface CertificateTemplateVersionDoc {
  versionId:    string
  templateId:   string
  eventId:      string
  organizerUid: string
  version:      number                    // 1, 2, 3… per template, for display
  name:         string                    // the template's name when captured
  templateType: TemplateType
  fileKey?:     string | null
  fileUrl?:     string | null
  dimensions:   CertificateDimensions | null
  layout:       CertificateLayout | null
  createdAt:    unknown
}

/** Shape used to create a template; server fills id/timestamps/createdBy. */
export type CertificateTemplateDocInput = Omit<
  CertificateTemplateDoc,
  'templateId' | 'isActive' | 'schemaVersion' | 'createdAt' | 'updatedAt' | 'createdBy'
> & { isActive?: boolean }

/** Serialized for API responses (Timestamps → ISO strings). */
export interface SerializedCertificateTemplateDoc
  extends Omit<CertificateTemplateDoc, 'createdAt' | 'updatedAt' | 'layoutUpdatedAt'> {
  createdAt:        string | null
  updatedAt:        string | null
  layoutUpdatedAt?: string | null
}

// ─── certificateJobs/{jobId} ──────────────────────────────────────────────────

// The certificate job's generic control fields now come from the shared job model
// (ROE-1a). These aliases keep the certificate-namespace names for existing imports.
export type CertificateJobStatus = JobStatus
export type CertificateJobCounts = JobCounts

/** Which attendees a bulk job targets (Phase 7). */
export type CertificateJobScope = 'single' | 'selected' | 'checked_in' | 'all'

/**
 * A bulk certificate generation job. Designed to scale to 50,000+ certificates
 * via chunked, resumable processing — `cursor` (from the generic Job) records the
 * last processed registrationId so a worker can resume after a timeout without
 * redoing work. The generic control fields (jobId/organizerUid/createdBy/status/
 * counts/cursor/error/lockedUntil/timestamps) come from `Job`; the fields below
 * are the certificate-specific payload.
 */
export interface CertificateJob extends Job {
  eventId:         string
  templateId:      string | null          // active template at enqueue time
  /** The design version every certificate of this job is rendered with. Absent only on jobs from before versioning. */
  templateVersionId?: string | null
  templateVersion?:   number | null       // its number, for display
  templateName?:      string | null       // the template's name when the job was created
  /** What happened, per CERTIFICATE (`counts` is per registration). Absent on older jobs. */
  results?:        CertificateJobResults
  /** The first failures, for the organizer. Bounded (JOB_FAILURE_SAMPLE). */
  failures?:       CertificateJobFailure[]
  /** The organizer confirmed issuing only as many as the credits allow. */
  limitToCredits?: boolean
  /**
   * Takeovers after a worker's lease ran out without a commit (a crashed or stopped worker), keyed by that lease's expiry, so
   * two recoverers of the same lapse write one entry (lib/certificates/generationLock claimTakeover). The job's recovery history.
   */
  recoveries?:     Record<string, CertificateJobRecovery>
  /** On hold: taken over repeatedly without any progress. Not resumed again; the event stays locked until it is cancelled. */
  stalled?:        boolean
  certificateType: CertificateType
  scope:           CertificateJobScope
  /** Explicit targets for `single`/`selected`; null for `all`/`checked_in`. */
  registrationIds: string[] | null
  autoEmail:       boolean
  /**
   * "Generate by program" filter (GA-6 S3). When set, a query-scope job issues ONLY to
   * participants matching this rule (evaluated in-memory, O(1) per attendee), using the
   * job's own `templateId` (the program). Absent → every scoped participant (unchanged).
   */
  assignmentFilter?: import('./assignment').AssignmentRule | null
  /**
   * The event's Programs rules, as they were when the job was created, and the design version of each program's template.
   * Each participant gets the program that matches them; nobody matching gets `templateId` + `certificateType`.
   */
  programs?:       JobPrograms | null
  schemaVersion:   number
}

export interface JobPrograms {
  rules:    import('./assignment').AssignmentRule[]
  /** templateId → the version fixed for this job. A rule whose template is not here falls back to the job's own. */
  versions: Record<string, string>
}

/** Per-certificate outcome of a job, added up with the progress (lib/jobs/kernel commitChunk). Absent field ⇒ 0. */
export interface CertificateJobResults {
  created?:          number   // new certificates — each used one credit
  alreadyIssued?:    number   // had this certificate type already: kept, no credit
  alreadyRevoked?:   number   // had one that is revoked: left revoked, no credit
  notEligible?:      number   // cancelled, refunded, not confirmed, or not part of this event
  failed?:           number   // could not be produced
  noCredits?:        number   // no certificate credits were left
  creditsReturned?:  number   // reserved for a certificate that failed, and given back
  creditsRemaining?: number   // left on the event when the job finished
}

export interface CertificateJobFailure { registrationId: string; name: string; reason: string }

/** One takeover of a job whose worker stopped holding its lease. `held` ⇒ it was not resumed (the job is put on hold). */
export interface CertificateJobRecovery { at: number; leaseExpiredAt: number; processed: number; cursor: string | null; action: 'resumed' | 'held' }

/** Shape used to enqueue a job; server fills id/status/counts/timestamps. */
export type CertificateJobInput = Pick<CertificateJob,
  | 'eventId' | 'organizerUid' | 'createdBy' | 'templateId'
  | 'certificateType' | 'scope' | 'registrationIds' | 'autoEmail' | 'assignmentFilter'
  | 'templateVersionId' | 'templateVersion' | 'templateName' | 'limitToCredits' | 'programs'
>

/** Serialized for API responses (Timestamps → ISO strings). */
export interface SerializedCertificateJob
  extends Omit<CertificateJob, 'createdAt' | 'startedAt' | 'updatedAt' | 'completedAt' | 'lockedUntil'> {
  lockedUntil: string | null
  createdAt:   string | null
  startedAt:   string | null
  updatedAt:   string | null
  completedAt: string | null
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Zeroed job counters, optionally seeded with a known total. */
export function defaultJobCounts(total = 0): CertificateJobCounts {
  return { total, processed: 0, succeeded: 0, failed: 0 }
}

/** True when a job scope requires an explicit list of registration IDs. */
export function jobScopeRequiresIds(scope: CertificateJobScope): boolean {
  return scope === 'single' || scope === 'selected'
}

// ─── Serialization (Firestore Timestamp → ISO string) ─────────────────────────

interface TimestampLike { toDate: () => Date }

function isTimestampLike(v: unknown): v is TimestampLike {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { toDate?: unknown }).toDate === 'function'
  )
}

/** Best-effort conversion of a Firestore Timestamp / Date / string to ISO. */
export function toIsoString(v: unknown): string | null {
  if (v === null || v === undefined) return null
  if (isTimestampLike(v)) return v.toDate().toISOString()
  if (v instanceof Date)  return v.toISOString()
  if (typeof v === 'string') return v
  return null
}

/**
 * Phase 5E.1 — why a certificate's email was SKIPPED: the reason recorded on its latest 'skipped' history entry
 * (written by the claim when the organizer's certificate-email setting is off). null when it is not skipped, or no
 * reason was recorded. Pure — reads only what the list already carries.
 */
export function certificateEmailSkipReason(c: { emailStatus?: unknown; emailHistory?: EmailHistoryEntry[] }): string | null {
  if (c.emailStatus !== 'skipped') return null
  const history = Array.isArray(c.emailHistory) ? c.emailHistory : []
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]?.status === 'skipped') return typeof history[i].error === 'string' && history[i].error ? history[i].error as string : null
  }
  return null
}

export function serializeCertificate(c: Certificate): SerializedCertificate {
  const { verificationToken: _permanentKey, replacedAt: _ts, whatsappUnitKey: _unit, designUpdateLock: _lock, designUpdateId: _update, ...record } = c
  void _permanentKey; void _ts; void _unit; void _lock; void _update
  return {
    ...record,
    generatedAt:      toIsoString(c.generatedAt),
    emailedAt:        toIsoString(c.emailedAt),
    revokedAt:        toIsoString(c.revokedAt),
    ...(c.replacedAt ? { replacedAt: toIsoString(c.replacedAt) } : {}),
    lastDownloadedAt: toIsoString(c.lastDownloadedAt),
    // Spread above would otherwise hand the raw Firestore Timestamp to the client.
    emailLeaseExpiresAt: toIsoString(c.emailLeaseExpiresAt ?? null),
    whatsappLeaseExpiresAt: toIsoString(c.whatsappLeaseExpiresAt ?? null),
    whatsappAt:       toIsoString(c.whatsappAt ?? null),
  }
}

export function serializeCertificateTemplateDoc(
  t: CertificateTemplateDoc,
): SerializedCertificateTemplateDoc {
  return {
    ...t,
    createdAt:       toIsoString(t.createdAt),
    updatedAt:       toIsoString(t.updatedAt),
    layoutUpdatedAt: toIsoString(t.layoutUpdatedAt),
  }
}

export function serializeCertificateJob(j: CertificateJob): SerializedCertificateJob {
  return {
    ...j,
    createdAt:   toIsoString(j.createdAt),
    startedAt:   toIsoString(j.startedAt),
    updatedAt:   toIsoString(j.updatedAt),
    completedAt: toIsoString(j.completedAt),
    // The worker's lease, as a time: the panel tells a working run from one waiting to be resumed.
    lockedUntil: toIsoString(j.lockedUntil),
  }
}

// ─── Compatibility adapter (legacy certificateRecords → Certificate) ──────────

/**
 * Adapts a legacy MVP `CertificateRecord` into the new `Certificate` shape so a
 * single read path can present records from both `certificateRecords` (legacy)
 * and `certificates` (new) uniformly. Fields the MVP never stored are filled
 * with safe defaults; `legacy: true` marks the origin.
 *
 * The MVP regenerates its PDF on demand, so `fileUrl` is null — callers that
 * need a file for a legacy record should fall through to the existing
 * on-demand generation path.
 */
export function legacyRecordToCertificate(r: CertificateRecord): Certificate {
  return {
    certificateId:     r.certificateId,
    verificationToken: null,
    eventId:           r.eventId,
    eventSlug:         r.eventSlug,
    organizerUid:      r.organizerUid,
    registrationId:    r.registrationId,
    attendeeName:      r.attendeeName,
    attendeeEmail:     r.attendeeEmail,
    eventName:         r.eventName,
    eventDate:         r.eventDate,
    certificateType:   'participation',   // MVP records carry no per-record type
    templateId:        null,
    fileUrl:           null,              // regenerated on demand by the MVP
    fileKey:           null,              // MVP records have no persisted artifact
    fileSize:          null,
    status:            r.status,
    source:            'manual',
    data:              {},
    downloadCount:     r.downloadCount,
    lastDownloadedAt:  null,
    // Phase 5E.1 — 'skipped' (suppressed by the organizer's certificate-email setting) passes through too, so it is
    // never shown as never-attempted. sent / failed unchanged.
    emailStatus:       r.emailStatus === 'sent' || r.emailStatus === 'failed' || r.emailStatus === 'skipped' ? r.emailStatus : null,
    generatedAt:       r.issuedAt,
    emailedAt:         r.emailedAt ?? null,
    revokedAt:         null,
    revokedBy:         null,
    revokeReason:      null,
    jobId:             null,
    schemaVersion:     CERTIFICATE_SCHEMA_VERSION,
    legacy:            true,
  }
}
