// F7 · Does this event still need a certificate template? — one pure rule for the dashboard.
//
// ═══ THE DEFECT ═══════════════════════════════════════════════════════════════
// The dashboard raised "Certificate template missing" for every published event whose
// `certificateTemplates/{draftId}` document did not exist. That is the LEGACY, event-keyed
// design doc. The current builder stores file-based templates under RANDOM ids and records
// the one in use as `certificateSettings/{draftId}.activeTemplateId` (plus per-program
// `assignmentRules[].templateId`). So an event with a working, active template — and even
// one that had already issued certificates — was still told its template was missing, as a
// WARNING, with a link to a workspace-wide page rather than the event.
//
// ═══ THE RULE ═════════════════════════════════════════════════════════════════
// A template is CONFIGURED when any of these holds:
//   • the legacy design doc exists;
//   • the settings name an active template;
//   • an assignment rule names a template.
// The prompt is SUPPRESSED when certificates were already issued (whatever the template
// state says now, the feature is demonstrably in use) or the certificates feature is off.
// Otherwise it is an INFORMATIONAL nudge — an event can run perfectly without certificates.
//
// Nothing here reads or writes Firestore, generates, or retrieves certificates.

export interface CertificateSettingsLike {
  activeTemplateId?: unknown
  assignmentRules?:  unknown
}

export interface CertificateSetupInput {
  /** `certificateTemplates/{draftId}` exists (legacy event-keyed design doc). */
  legacyTemplateExists: boolean
  /** `certificateSettings/{draftId}` data, or null when absent/unreadable. */
  settings: CertificateSettingsLike | null
  /** Certificates issued for the event; null when the count was not read or failed. */
  issuedCount: number | null
  /** The platform `certificates` feature flag; null when it could not be resolved. */
  featureEnabled: boolean | null
}

export type CertificateSetupState = 'configured' | 'in_use' | 'feature_off' | 'not_set_up'

const nonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

/** Whether the settings document itself points at a template. */
export function settingsNameATemplate(settings: CertificateSettingsLike | null): boolean {
  if (!settings) return false
  if (nonEmptyString(settings.activeTemplateId)) return true
  return Array.isArray(settings.assignmentRules)
    && settings.assignmentRules.some(r => r !== null && typeof r === 'object'
      && nonEmptyString((r as { templateId?: unknown }).templateId))
}

export function certificateSetupState(i: CertificateSetupInput): CertificateSetupState {
  if (i.featureEnabled === false) return 'feature_off'
  if (i.legacyTemplateExists || settingsNameATemplate(i.settings)) return 'configured'
  if (i.issuedCount !== null && i.issuedCount > 0) return 'in_use'
  return 'not_set_up'
}

/** Only `not_set_up` produces a prompt. */
export const shouldPromptCertificateSetup = (i: CertificateSetupInput): boolean =>
  certificateSetupState(i) === 'not_set_up'

export const CERTIFICATE_PROMPT_TITLE = 'No certificate template yet'

/** The event's own Certificates tab — never a workspace-wide page. */
export const certificatesTabHref = (draftId: string): string =>
  `/dashboard/events/${encodeURIComponent(draftId)}?tab=certificates`
