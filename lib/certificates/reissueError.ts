// A refused replacement, in the organizer's words. Server-only.

import { captureError } from '@/lib/monitoring/sentry'
import { ServiceRestrictedError } from '@/lib/events/serviceRestrictionGate'
import { SERVICE_RESTRICTED_CODE } from '@/lib/events/serviceRestrictions'
import { CertificateTextError } from './certificateText'
import { CERTIFICATE_EXCLUSION_REASONS, DESIGN_NOT_APPROVED_CODE, EVENT_CANCELLED_CODE, type CertificateExclusion } from './eligibility'
import { EventCancelledError } from './eventGate'
import { CertificateIneligibleError, CertificateServiceError, DesignAllowanceError } from './firestore'
import { DESIGN_REPLACEMENT_LIMIT_CODE } from './designAllowance'
import { CertificateImageError } from './render'
import { DesignNotApprovedError } from './reissue'

export function replacementError(err: unknown, ctx: Record<string, string>): { status: number; error: string; code?: string } {
  if (err instanceof DesignNotApprovedError) return { status: 409, error: err.message, code: DESIGN_NOT_APPROVED_CODE }
  if (err instanceof DesignAllowanceError) return { status: 409, error: err.message, code: DESIGN_REPLACEMENT_LIMIT_CODE }
  if (err instanceof CertificateServiceError) return { status: err.code === 'not_found' ? 404 : err.code === 'forbidden' ? 403 : 409, error: err.message }
  if (err instanceof CertificateIneligibleError) {
    const why = CERTIFICATE_EXCLUSION_REASONS[err.reason as CertificateExclusion] ?? 'The registration no longer exists.'
    return { status: 422, error: `This certificate can’t be replaced. ${why}` }
  }
  if (err instanceof ServiceRestrictedError) return { status: 403, error: err.message, code: SERVICE_RESTRICTED_CODE }
  if (err instanceof EventCancelledError)    return { status: 409, error: err.message, code: EVENT_CANCELLED_CODE }
  if (err instanceof CertificateTextError || err instanceof CertificateImageError) return { status: 422, error: err.message }
  captureError(err, { scope: 'certificate_replacement', area: 'certificate', ...ctx })
  return { status: 500, error: 'The new certificate could not be made. The current one is unchanged and still valid.' }
}
