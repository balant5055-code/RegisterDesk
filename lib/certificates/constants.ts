// Certificate module constants — Firestore collections, ID format, labels, limits.
// Safe to import from both client and server — no SDK dependencies.
// Single source of truth: no certificate collection name or enum label should
// be hardcoded anywhere else.

import type {
  CertificateType,
  CertificateTrigger,
  TemplateType,
  CertificateStatus,
  CertificateJobStatus,
  CertificateJobScope,
  RevocationReason,
} from './types'

// ─── Firestore collections ───────────────────────────────────────────────────
//
// The Phase 2 data model uses these four collections. NOTE: the original MVP
// stored generated records in `certificateRecords` (see LEGACY_* below); the
// Phase 2 migration will consolidate those into `certificates`.
export const COLLECTIONS = {
  /** certificateSettings/{eventId} — operational config (Phase 3). */
  SETTINGS: 'certificateSettings',
  /** certificateTemplates/{templateId|eventId} — design (Phase 4). */
  TEMPLATES: 'certificateTemplates',
  /** certificateTemplateVersions/{templateId}_{hash} — immutable designs that were used (templateVersions.ts). */
  TEMPLATE_VERSIONS: 'certificateTemplateVersions',
  /** certificates/{certificateId} — generated certificate records (Phase 5). */
  CERTIFICATES: 'certificates',
  /** certificateJobs/{jobId} — bulk generation jobs (Phase 7). */
  JOBS: 'certificateJobs',
  /** certificateClaims/{claimId} — deterministic idempotency claims (Phase 5). */
  CLAIMS: 'certificateClaims',
  /** certificateZipJobs/{jobId} — asynchronous sharded bulk-ZIP jobs (RD-CERT-ARTIFACT-01). */
  ZIP_JOBS: 'certificateZipJobs',
  /** certificateBackfillJobs/{jobId} — artifact backfill for legacy fileKey=null records. */
  BACKFILL_JOBS: 'certificateBackfillJobs',
  /** certificateGenerationLocks/{eventId} — the event's latest generation job: one runs at a time (generationLock.ts). Server only. */
  GENERATION_LOCKS: 'certificateGenerationLocks',
  /**
   * certificateEmailJobs/{jobId} — asynchronous bulk EMAIL DELIVERY (RD-CERT-EMAIL-BULK).
   *
   * Deliberately separate from JOBS (generation): the two carry different counts and
   * different scopes, and generation no longer sends email as a side effect, so a single
   * collection would make `counts` ambiguous on both surfaces.
   */
  EMAIL_JOBS: 'certificateEmailJobs',
  /** certificateDeliveryTargets/{set}_{n} — exactly which certificates a confirmed delivery covers (deliveryJob.ts). */
  DELIVERY_TARGETS: 'certificateDeliveryTargets',
  /** certificateDeliveryLocks/{eventId} — the one delivery an event may have running. */
  DELIVERY_LOCKS: 'certificateDeliveryLocks',
  /** certificateHistory — append-only lifecycle audit; outlives the certificates it describes (history.ts). */
  HISTORY: 'certificateHistory',
  /**
   * certificateReplacementRequests/{certificateId}~3~{attempt} — an organizer's request for the 3rd design replacement of
   * one certificate, and the Super Admin's decision (lib/certificates/replacementRequests.ts). Server-only: no client rules.
   */
  REPLACEMENT_REQUESTS: 'certificateReplacementRequests',
} as const

export type CertificateCollection = (typeof COLLECTIONS)[keyof typeof COLLECTIONS]

/**
 * Legacy collection from the original certificate MVP — generated records keyed
 * by certificateId. Still read/written by the existing routes. Retained until
 * the Phase 2 data-model migration; do not reference it in new code.
 */
export const LEGACY_CERTIFICATE_RECORDS = 'certificateRecords'

// ─── Certificate ID format ───────────────────────────────────────────────────
// Format: RDC-{YEAR}-{6 random uppercase alphanumerics} (see lib/certificates/id.ts).
export const CERTIFICATE_ID_PREFIX = 'RDC'
export const CERTIFICATE_ID_RANDOM_LEN = 6

// ─── Enum labels (single source of truth for UI) ─────────────────────────────
export const CERTIFICATE_TYPE_LABELS: Record<CertificateType, string> = {
  participation: 'Participation',
  completion:    'Completion',
  achievement:   'Achievement',
  winner:        'Winner',
  runner_up:     'Runner-up',
  volunteer:     'Volunteer',
  speaker:       'Speaker',
  sponsor:       'Sponsor',
  custom:        'Custom',
}

export const CERTIFICATE_TRIGGER_LABELS: Record<CertificateTrigger, string> = {
  manual:       'Manual',
  registration: 'On registration',
  approval:     'On approval',
  checkin:      'On check-in',
  event_end:    'After event ends',
  results:      'After results published',
}

export const TEMPLATE_TYPE_LABELS: Record<TemplateType, string> = {
  pdf: 'PDF',
  png: 'PNG',
  jpg: 'JPG',
}

export const CERTIFICATE_STATUS_LABELS: Record<CertificateStatus, string> = {
  pending:   'Pending',
  generated: 'Generated',
  emailed:   'Emailed',
  revoked:   'Revoked',
  replaced:  'Replaced',
  failed:    'Failed',
}

export const CERTIFICATE_JOB_STATUS_LABELS: Record<CertificateJobStatus, string> = {
  pending:    'Pending',
  processing: 'Processing',
  completed:  'Completed',
  failed:     'Failed',
  cancelled:  'Cancelled',
}

export const CERTIFICATE_JOB_SCOPE_LABELS: Record<CertificateJobScope, string> = {
  single:     'Single attendee',
  selected:   'Selected attendees',
  checked_in: 'Checked-in attendees',
  all:        'All attendees',
}

export const REVOCATION_REASON_LABELS: Record<RevocationReason, string> = {
  duplicate:                'Duplicate Certificate',
  incorrect_result:         'Incorrect Result',
  fraudulent_registration:  'Fraudulent Registration',
  participant_disqualified: 'Participant Disqualified',
  administrative_error:     'Administrative Error',
  requested_by_organizer:   'Requested By Organizer',
  other:                    'Other',
}

/** Ordered lists for building dropdowns without re-deriving from the maps. */
export const CERTIFICATE_TYPES = Object.keys(CERTIFICATE_TYPE_LABELS) as CertificateType[]
export const REVOCATION_REASONS = Object.keys(REVOCATION_REASON_LABELS) as RevocationReason[]

// ─── Layout / builder (Phase 10) ──────────────────────────────────────────────
export const FONT_FAMILIES = ['helvetica', 'times', 'courier'] as const
export const CURRENT_LAYOUT_VERSION = 1
export const MAX_LAYOUT_ELEMENTS = 100
export const MAX_TEXT_CONTENT_LEN = 1000
export const CERTIFICATE_TRIGGERS = Object.keys(CERTIFICATE_TRIGGER_LABELS) as CertificateTrigger[]
export const TEMPLATE_TYPES = Object.keys(TEMPLATE_TYPE_LABELS) as TemplateType[]

// ─── Template upload (Phase 4) ───────────────────────────────────────────────
export const ALLOWED_TEMPLATE_MIME: Record<TemplateType, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
}

/** Maximum upload size per template type, in bytes. PDFs allow more (25 MB). */
export const TEMPLATE_SIZE_LIMITS: Record<TemplateType, number> = {
  pdf: 25 * 1024 * 1024,
  png: 10 * 1024 * 1024,
  jpg: 10 * 1024 * 1024,
}

/** Largest allowed across all types — used as an upfront fetch guard. */
export const MAX_TEMPLATE_BYTES = Math.max(...Object.values(TEMPLATE_SIZE_LIMITS))

// Storage layout for uploaded template assets. The owning uid is encoded in the
// path so Storage security rules can authorize writes/deletes by comparing it to
// request.auth.uid (same model as event-assets). The server also uses this
// prefix to confirm an uploaded fileUrl belongs to the caller's own folder.
export const CERT_TEMPLATE_STORAGE_ROOT = 'certificates/templates'

export function templateStoragePrefix(uid: string, eventId: string): string {
  return `${CERT_TEMPLATE_STORAGE_ROOT}/${uid}/${eventId}`
}

// ─── Generated certificate files (Phase 5) ────────────────────────────────────
// Written server-side via the Admin SDK (which bypasses Storage rules); served
// through a token-bearing download URL. Stored as:
//   certificates/generated/{eventId}/{certificateId}.pdf
export const CERT_GENERATED_STORAGE_ROOT = 'certificates/generated'

export function generatedCertificatePath(eventId: string, certificateId: string): string {
  return `${CERT_GENERATED_STORAGE_ROOT}/${eventId}/${certificateId}.pdf`
}

// Admin-curated GLOBAL template files (GA-6 S5) — trusted, read-only, platform-owned.
// Served via token download URLs; the renderer trusts this prefix so an imported
// global template renders for any organizer without copying its bytes.
export const CERT_GLOBAL_STORAGE_ROOT = 'certificates/global'

// ─── Bulk generation (Phase 7) ───────────────────────────────────────────────
// Designed to scale to 50,000+ certificates via leased, cursor-paged processing.
export const FIRESTORE_BATCH_LIMIT = 500   // hard Firestore write-batch limit

/** Registrations fetched + processed + committed per page (the resume granularity). */
export const BULK_PAGE_SIZE = 25
/** GA-7C S2: certificates rendered concurrently within a page (bounded worker pool).
 *  Render/upload/Firestore are I/O-bound and parallelize well; distinct registrations
 *  use distinct deterministic claims/ledgers, so there is no duplicate generation.
 *  ~6 in-flight PDFs keeps memory well within the function limit. */
export const BULK_CONCURRENCY = 6
/** Soft wall-clock budget for a single process() call, in ms. */
export const BULK_TIME_BUDGET_MS = 45_000
/** How long a process() call holds the job lease before another worker may take over. */
export const BULK_LEASE_MS = 120_000
/** Max registrations fetched per `in` query batch (Firestore limit is 30). */
export const FIRESTORE_IN_LIMIT = 30

// ─── RD-CERT-ARTIFACT-01 · persisted PDF artifacts + async sharded ZIP ────────

/**
 * TTL for a signed certificate-artifact URL, in seconds.
 *
 * Deliberately SHORT. A signed URL is minted only after every authorization gate has
 * passed, but once minted it is a bearer credential the server can no longer withdraw —
 * so it necessarily outlives a revocation issued in the same window. 300s bounds that
 * window to something acceptable for an already-issued certificate; the provider would
 * allow up to 24h (SIGNED_URL_MAX_SECONDS) and that would not be.
 */
export const ARTIFACT_SIGNED_URL_TTL_S = 300

/** Max certificates in ONE zip shard. */
export const ZIP_SHARD_MAX_FILES = 500
/**
 * Max bytes in ONE zip shard, checked ALONGSIDE the file count — whichever trips first.
 *
 * Certificate PDFs are NOT a fixed size: `event-certificate` permits up to 25 MB
 * (features/platform-storage/utils/validation.ts), so 500 files could be anywhere from a
 * couple of MB to 12.5 GB. A count-only bound would therefore be a memory bug waiting for
 * a photo-heavy template. 64 MB keeps a shard comfortably inside the 100 MB ceiling that
 * `event-report` (the shard's own asset type) enforces on upload.
 */
/**
 * RD-CERT-SCALE-01 · the size a generated certificate PDF is expected to stay within.
 *
 * A TARGET, not a limit. Nothing rejects, truncates or re-renders a certificate for exceeding
 * it — an attendee being denied their certificate because it is 2.1 MB would be a far worse
 * outcome than a large file. Crossing it emits a structured warning so the cause is visible
 * while it is still cheap to fix.
 *
 * WHY IT MATTERS AT SCALE. Production certificates measured ~5.7 MB average, 8.2 MB peak,
 * because a raster template is embedded at its native resolution (`drawImage` scales the
 * DISPLAY, not the stored bytes). At 10,000 attendees that is ~57 GB of downloads instead of
 * ~15 GB, and roughly six times the wait on congested venue Wi-Fi. The fix is upstream — a
 * JPEG template instead of a full-resolution PNG — which is exactly what this warning points
 * an organizer at. `optimizeTemplateUpload` already does that conversion in the browser.
 */
export const CERTIFICATE_TARGET_MAX_BYTES = 2 * 1024 * 1024

export const ZIP_SHARD_MAX_BYTES = 64 * 1024 * 1024
/**
 * Max certificate bytes held in memory at once while building a shard.
 *
 * The bound is BYTES, not a file count, for the same reason: 16 concurrent 25 MB artifacts
 * is 400 MB and an OOM, while 16 concurrent 20 KB ones is nothing. Fetches are admitted
 * until this budget is exhausted, so a single oversized artifact simply runs alone.
 */
export const ZIP_INFLIGHT_MAX_BYTES = 32 * 1024 * 1024
// ─── RD-CERT-SCALE P2-2 · multipart export beyond one shard ───────────────────

/**
 * Shards whose stored object is confirmed per finalize page.
 *
 * The finalize phase HEAD-checks every shard before the job may complete. Those checks are
 * metadata-only, but they are still network calls inside the chunk's 45s budget, and one of
 * them may escalate into a full shard rebuild. Batching keeps a page's worst case to a
 * handful of rebuilds rather than all 100 of a 50k job's shards at once.
 */
export const ZIP_VERIFY_BATCH = 8

/**
 * Failed certificate ids retained ON the job document.
 *
 * Firestore indexes EVERY array element, and caps a document at 40,000 index entries — two
 * per string element, so an unbounded `failedIds` stops being writable at ~20,000 failures.
 * A 25k or 50k export whose storage is unavailable would therefore fail to record that it
 * failed, which is the one outcome the completeness contract cannot tolerate.
 *
 * So the document keeps a bounded SAMPLE for display, `failedCount` keeps the exact number,
 * and the complete enumeration lives in a per-shard sidecar object in R2 (see failureParts).
 * Nothing is lost; only the copy that has to fit in a document is truncated.
 */
export const ZIP_FAILED_SAMPLE_MAX = 200

/**
 * Runaway backstop on shard count. 50,000 certificates is 100 shards at the file cap; a
 * byte-capped photo-heavy export might reach a few hundred. Four figures means the planner
 * is not advancing and the job should stop rather than grow its document forever.
 */
export const ZIP_MAX_SHARDS = 2000

/** Registrations/certificates paged per backfill chunk. */
export const BACKFILL_PAGE_SIZE = 25
